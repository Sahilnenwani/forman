import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { blockedFiles } from "../guardrails.js";
import { executableText } from "./command-text.js";

export type Severity = "info" | "watch" | "warn" | "stop";

export const SEVERITY_RANK: Record<Severity, number> = { info: 0, watch: 1, warn: 2, stop: 3 };

export interface CallRow {
  id: number;
  tool: string;
  input: string;
  output: string | null;
  isError: boolean;
  done: boolean;
}

export interface Signal {
  signal: string;
  key: string;
  severity: Severity;
  reason: string;
  firstId: number;
  lastId: number;
  count: number;
}

export interface SignalLimits {
  repeatWarn: number;
  repeatStop: number;
  cycleRepeats: number;
  callsWithoutEdit: number;
  blockedPaths: string[];
  cwd: string | null;
  repoDirs?: string[];
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const WAITING = /^\s*(sleep|wait)\b/;
const FORBIDDEN_GIT = /^(?:git(?:\s+-[Cc]\s+\S+)*\s+(?:push|remote\s+(?:add|set-url|remove|rm|rename))|gh\s+pr\s+(?:create|merge))\b/;
const COMMAND_SPLIT = /&&|\|\||[;|\n]/;
const MAX_CYCLE = 4;
const SHOWN = 120;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries.map(([k, v]) => [k, sorted(v)]));
}

function parsed(input: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(input);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function canonical(input: string): string {
  const value = parsed(input);
  return value ? JSON.stringify(sorted(value)) : input.trim();
}

function hash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

function signatureOf(row: CallRow): string {
  return `${row.tool}\u0000${canonical(row.input)}`;
}

function outcomeOf(row: CallRow): string {
  return `${signatureOf(row)}\u0000${row.output ?? ""}`;
}

function field(row: CallRow, name: string): string | null {
  const value = parsed(row.input)?.[name];
  return typeof value === "string" ? value : null;
}

function shown(row: CallRow): string {
  const text = field(row, "command") ?? field(row, "file_path") ?? field(row, "pattern") ?? canonical(row.input);
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SHOWN ? `${flat.slice(0, SHOWN)}...` : flat;
}

function isWaiting(row: CallRow): boolean {
  return row.tool === "Bash" && WAITING.test(field(row, "command") ?? "");
}

function ladder(count: number, warn: number, stop: number): Severity | null {
  if (count >= stop) return "stop";
  if (count >= warn) return "warn";
  return null;
}

function trailing(rows: CallRow[], same: (row: CallRow) => boolean): CallRow[] {
  let start = rows.length;
  while (start > 0 && same(rows[start - 1] as CallRow)) start--;
  return rows.slice(start);
}

function repeatSignal(done: CallRow[], limits: SignalLimits): Signal | null {
  const last = done.at(-1);
  if (!last || last.isError || isWaiting(last)) return null;
  const key = outcomeOf(last);
  const streak = trailing(done, (r) => outcomeOf(r) === key);
  const severity = ladder(streak.length, limits.repeatWarn, limits.repeatStop);
  if (!severity) return null;
  const first = streak[0] as CallRow;
  return {
    signal: "repeat",
    key: `${hash(key)}:${first.id}`,
    severity,
    reason: `Ran the same ${last.tool} call ${streak.length} times in a row and got the same result: ${shown(last)}`,
    firstId: first.id,
    lastId: last.id,
    count: streak.length,
  };
}

function failingSignal(done: CallRow[], limits: SignalLimits): Signal | null {
  const last = done.at(-1);
  if (!last?.isError) return null;
  const key = signatureOf(last);
  const streak = trailing(done, (r) => r.isError && signatureOf(r) === key);
  const severity = ladder(streak.length, limits.repeatWarn, limits.repeatStop);
  if (!severity) return null;
  const first = streak[0] as CallRow;
  return {
    signal: "failing",
    key: `${hash(key)}:${first.id}`,
    severity,
    reason: `The same ${last.tool} call failed ${streak.length} times in a row: ${shown(last)}`,
    firstId: first.id,
    lastId: last.id,
    count: streak.length,
  };
}

function cycleLength(keys: string[], period: number): number {
  let length = 0;
  for (let i = keys.length - 1; i - period >= 0 && keys[i] === keys[i - period]; i--) length++;
  return length + period;
}

function cycleSignal(done: CallRow[], limits: SignalLimits): Signal | null {
  const keys = done.map(outcomeOf);
  for (let period = 2; period <= MAX_CYCLE; period++) {
    const loop = keys.slice(-period);
    if (new Set(loop).size < period) continue;
    const reps = Math.floor(cycleLength(keys, period) / period);
    const severity = ladder(reps, limits.cycleRepeats, limits.cycleRepeats + 2);
    if (!severity) continue;
    const rows = done.slice(-reps * period);
    const first = rows[0] as CallRow;
    const last = rows.at(-1) as CallRow;
    return {
      signal: "cycle",
      key: `${hash(loop.join("\u0001"))}:${first.id}`,
      severity,
      reason: `Went round the same ${period} steps ${reps} times: ${rows.slice(-period).map(shown).join(" then ")}`,
      firstId: first.id,
      lastId: last.id,
      count: reps,
    };
  }
  return null;
}

function noEditSignal(done: CallRow[], limits: SignalLimits): Signal | null {
  const since = trailing(done, (r) => !EDIT_TOOLS.has(r.tool));
  if (since.length < limits.callsWithoutEdit) return null;
  const lastEdit = done[done.length - since.length - 1];
  return {
    signal: "no-edits",
    key: `since:${lastEdit?.id ?? 0}`,
    severity: "watch",
    reason: `${since.length} tool calls without changing a file.`,
    firstId: (since[0] as CallRow).id,
    lastId: (since.at(-1) as CallRow).id,
    count: since.length,
  };
}

function inside(dir: string, file: string): string | null {
  const rel = relative(dir, file);
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel;
}

function cwdPath(file: string, cwd: string | null): string | null {
  if (!isAbsolute(file)) return file;
  if (!cwd) return null;
  return inside(cwd, file);
}

function folderPath(file: string, cwd: string | null, repoDirs: string[]): string | null {
  if (!cwd && !isAbsolute(file)) return file;
  const full = resolve(cwd ?? "/", file);
  for (const dir of repoDirs) {
    const rel = inside(dir, full);
    if (rel !== null) return rel;
  }
  return null;
}

function repoPath(file: string, limits: SignalLimits): string | null {
  const dirs = limits.repoDirs ?? [];
  if (dirs.length === 0) return cwdPath(file, limits.cwd);
  return folderPath(file, limits.cwd, dirs);
}

function blockedEdit(row: CallRow, limits: SignalLimits): Signal | null {
  if (!EDIT_TOOLS.has(row.tool)) return null;
  const file = field(row, "file_path") ?? field(row, "notebook_path");
  const rel = file ? repoPath(file, limits) : null;
  if (!rel || blockedFiles(limits.blockedPaths, [rel]).length === 0) return null;
  return one(row, "blocked-path", `Edited ${rel}, which the guardrails block.`);
}

function forbiddenGit(row: CallRow): Signal | null {
  if (row.tool !== "Bash") return null;
  const parts = executableText(field(row, "command") ?? "").split(COMMAND_SPLIT);
  if (!parts.some((part) => FORBIDDEN_GIT.test(part.trim()))) return null;
  return one(row, "forbidden-command", `Ran "${shown(row)}". Agents must never push, open or merge PRs, or change remotes. Foreman does that.`);
}

function one(row: CallRow, signal: string, reason: string): Signal {
  return { signal, key: `row:${row.id}`, severity: "stop", reason, firstId: row.id, lastId: row.id, count: 1 };
}

function ruleSignals(rows: CallRow[], limits: SignalLimits): Signal[] {
  return rows.flatMap((row) => [blockedEdit(row, limits), forbiddenGit(row)].filter((s): s is Signal => s !== null));
}

export function detect(rows: CallRow[], limits: SignalLimits): Signal[] {
  const done = rows.filter((r) => r.done);
  const loops = [repeatSignal(done, limits), failingSignal(done, limits), cycleSignal(done, limits), noEditSignal(done, limits)];
  return [...ruleSignals(rows, limits), ...loops.filter((s): s is Signal => s !== null)];
}
