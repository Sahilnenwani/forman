import { db } from "./db.js";
import { currentRun } from "./run-context.js";

const REDACTED = [
  "FOREMAN_DB_KEY",
  "LINEAR_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SLACK_WEBHOOK_URL",
  "SMTP_URL",
  "DASHBOARD_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "E2E_USER_PASSWORD",
];
const MIN_SECRET_LENGTH = 8;
const dynamicSecrets = new Map<string, string>();

export function registerSecret(name: string, value: string): void {
  if (value.length >= MIN_SECRET_LENGTH) dynamicSecrets.set(name, value);
  else dynamicSecrets.delete(name);
}

export function clearSecret(name: string): void {
  dynamicSecrets.delete(name);
}

export type EventRecord = Record<string, unknown> & { id: number; at: string; event: string; run: string | null };

function hide(text: string, name: string, value: string): string {
  const escaped = JSON.stringify(value).slice(1, -1);
  return text.split(value).join(`[${name}]`).split(escaped).join(`[${name}]`);
}

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of REDACTED) {
    const value = env[name];
    if (value && value.length >= MIN_SECRET_LENGTH) out = hide(out, name, value);
  }
  for (const [name, value] of dynamicSecrets) {
    if (value.length >= MIN_SECRET_LENGTH) out = hide(out, name, value);
  }
  return out;
}

export function clip(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

export function storeEvent(at: string, event: string, run: string | null, line: string): void {
  db().prepare("insert into events (at, event, run, data) values (?, ?, ?, ?)").run(at, event, run, line);
}

function runField(fields: Record<string, unknown>): string | null {
  return typeof fields.run === "string" ? fields.run : null;
}

function shortValue(value: unknown): string {
  return clip(typeof value === "string" ? value : JSON.stringify(value));
}

export function readableLine(line: string): string {
  const { at, event, ...fields } = JSON.parse(line) as Record<string, unknown>;
  const shown = Object.entries(fields).filter(([, value]) => value !== null && value !== undefined);
  return [new Date(String(at)).toTimeString().slice(0, 8), String(event), ...shown.map(([key, value]) => `${key}=${shortValue(value)}`)].join("  ");
}

function printLine(line: string): void {
  console.log(process.stdout.isTTY ? readableLine(line) : line);
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
  const at = new Date().toISOString();
  const run = currentRun()?.id ?? runField(fields);
  const line = redact(JSON.stringify({ at, event, run, ...fields }));
  printLine(line);
  try {
    storeEvent(at, event, run, line);
  } catch (err) {
    console.error(`could not write the event log: ${errorMessage(err)}`);
  }
}

function parsed(row: { id: number; data: string }): EventRecord | null {
  try {
    return { ...(JSON.parse(row.data) as EventRecord), id: row.id };
  } catch {
    return null;
  }
}

function rowsToEvents(rows: { id: number; data: string }[]): EventRecord[] {
  return rows.map(parsed).filter((e): e is EventRecord => e !== null);
}

export function recentEvents(runId: string | null, limit = 400): EventRecord[] {
  const sql = runId === null ? "select id, data from events order by id desc limit ?" : "select id, data from events where run = ? order by id desc limit ?";
  const args = runId === null ? [limit] : [runId, limit];
  const rows = db().prepare(sql).all(...args) as unknown as { id: number; data: string }[];
  return rowsToEvents(rows.reverse());
}

export function eventsAfter(id: number, limit = 500): EventRecord[] {
  const rows = db().prepare("select id, data from events where id > ? order by id limit ?").all(id, limit) as unknown as { id: number; data: string }[];
  return rowsToEvents(rows);
}

export function lastEventId(): number {
  const row = db().prepare("select coalesce(max(id), 0) as id from events").get() as { id: number };
  return row.id;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
