import { db, firstTime } from "./db.js";
import { streamSteps, toolDetail, type StreamStep } from "./engine/stream.js";
import { errorMessage, log, redact } from "./log.js";
import { currentRun } from "./run-context.js";

export const MAX_ACTION_TEXT = 20_000;
export const MAX_ACTIONS_SHOWN = 1000;
export const MAX_SUMMARY = 300;

export interface ActionSummary {
  id: number;
  run: string;
  at: string;
  kind: "call" | "say";
  tool: string;
  summary: string;
  isError: boolean;
  hasOutput: boolean;
  doneAt: string | null;
}

export interface ActionRecord extends ActionSummary {
  input: string;
  output: string | null;
}

interface ActionRow {
  id: number;
  run: string;
  at: string;
  kind: "call" | "say";
  tool: string;
  summary: string;
  input: string;
  output: string | null;
  is_error: number;
  done_at: string | null;
}

export function capText(text: string, max = MAX_ACTION_TEXT): string {
  const clean = redact(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}\n[cut: ${clean.length - max} more characters]`;
}

function summaryOf(step: Extract<StreamStep, { kind: "call" }>): string {
  const detail = toolDetail(step.input, MAX_SUMMARY);
  if (detail) return detail;
  return capText(JSON.stringify(step.input ?? {}), MAX_SUMMARY);
}

function saveCall(run: string, at: string, step: Extract<StreamStep, { kind: "call" }>): void {
  db()
    .prepare("insert into actions (run, at, kind, tool, tool_use_id, summary, input) values (?, ?, 'call', ?, ?, ?, ?)")
    .run(run, at, step.tool, step.id, summaryOf(step), capText(JSON.stringify(step.input ?? {}, null, 2)));
}

function saveSay(run: string, at: string, text: string): void {
  db()
    .prepare("insert into actions (run, at, kind, tool, summary, input) values (?, ?, 'say', '', ?, ?)")
    .run(run, at, capText(text.replace(/\s+/g, " ").trim(), MAX_SUMMARY), capText(text));
}

function saveResult(run: string, at: string, step: Extract<StreamStep, { kind: "result" }>): void {
  db()
    .prepare("update actions set output = ?, is_error = ?, done_at = ? where run = ? and tool_use_id = ? and output is null")
    .run(capText(step.output), step.isError ? 1 : 0, at, run, step.id);
}

function saveStep(run: string, at: string, step: StreamStep): void {
  if (step.kind === "call") saveCall(run, at, step);
  else if (step.kind === "say") saveSay(run, at, step.text);
  else saveResult(run, at, step);
}

export function recordLine(line: string): void {
  const run = currentRun()?.id;
  if (!run || line.trim().length === 0) return;
  try {
    saveSay(run, new Date().toISOString(), line);
  } catch (err) {
    console.error(`could not write the action log: ${errorMessage(err)}`);
  }
}

export function recordStream(line: string): void {
  const run = currentRun()?.id;
  if (!run) return;
  const at = new Date().toISOString();
  try {
    for (const step of streamSteps(line)) saveStep(run, at, step);
  } catch (err) {
    console.error(`could not write the action log: ${errorMessage(err)}`);
  }
}

function toSummary(row: ActionRow): ActionSummary {
  return { id: row.id, run: row.run, at: row.at, kind: row.kind, tool: row.tool, summary: row.summary, isError: row.is_error === 1, hasOutput: row.output !== null, doneAt: row.done_at };
}

export function actionsForRun(run: string): ActionSummary[] {
  const rows = db()
    .prepare("select * from (select * from actions where run = ? order by id desc limit ?) order by id")
    .all(run, MAX_ACTIONS_SHOWN) as unknown as ActionRow[];
  return rows.map(toSummary);
}

export function findAction(id: number): ActionRecord | null {
  const row = db().prepare("select * from actions where id = ?").get(id) as unknown as ActionRow | undefined;
  if (!row) return null;
  return { ...toSummary(row), input: row.input, output: row.output };
}

function fence(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const mark = "`".repeat(longest + 1);
  return `${mark}\n${text}\n${mark}`;
}

function transcriptStep(row: ActionRow): string {
  if (row.kind === "say") return `**Agent** (${row.at})\n\n${row.input}`;
  const head = `**${row.tool}** (${row.at}) ${row.summary}\n\n${fence(row.input)}`;
  if (row.output === null) return `${head}\n\nNo output yet.`;
  return `${head}\n\n${row.is_error === 1 ? "Error" : "Output"}:\n\n${fence(row.output)}`;
}

export function transcriptForRun(run: string, title: string): string {
  const rows = db().prepare("select * from actions where run = ? order by id").all(run) as unknown as ActionRow[];
  const steps = rows.map(transcriptStep);
  if (steps.length === 0) steps.push("No agent output recorded for this run.");
  return [`# ${title}`, ...steps].join("\n\n") + "\n";
}

const DAY_MS = 86_400_000;

export function trimLogs(keepDays: number, now = Date.now()): { actions: number; events: number } {
  const cutoff = new Date(now - keepDays * DAY_MS).toISOString();
  const actions = db().prepare("delete from actions where at < ?").run(cutoff).changes;
  const events = db().prepare("delete from events where at < ?").run(cutoff).changes;
  return { actions: Number(actions), events: Number(events) };
}

export function trimLogsDaily(keepDays: number, now = Date.now()): void {
  if (!firstTime(`trim:${new Date(now).toISOString().slice(0, 10)}`)) return;
  try {
    const removed = trimLogs(keepDays, now);
    if (removed.actions + removed.events > 0) log("logs.trimmed", { keepDays, ...removed });
  } catch (err) {
    log("logs.trim_error", { error: errorMessage(err) });
  }
}
