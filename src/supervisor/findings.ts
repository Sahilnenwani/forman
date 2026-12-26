import { db } from "../db.js";
import { SEVERITY_RANK, type Severity, type Signal } from "./signals.js";

export type Taken = "flagged" | "stopped";
export type Label = "valid" | "false_alarm";

export interface Finding {
  id: number;
  run: string;
  ticket: string;
  signal: string;
  severity: Severity;
  reason: string;
  firstAction: number | null;
  lastAction: number | null;
  count: number;
  taken: Taken;
  label: Label | null;
  at: string;
  updatedAt: string;
}

interface FindingRow {
  id: number;
  run: string;
  ticket: string;
  signal: string;
  key: string;
  severity: Severity;
  reason: string;
  first_action: number | null;
  last_action: number | null;
  count: number;
  taken: Taken;
  label: Label | null;
  at: string;
  updated_at: string;
}

export interface Upserted {
  finding: Finding;
  fresh: boolean;
  escalated: boolean;
}

function fromRow(row: FindingRow): Finding {
  return {
    id: row.id,
    run: row.run,
    ticket: row.ticket,
    signal: row.signal,
    severity: row.severity,
    reason: row.reason,
    firstAction: row.first_action,
    lastAction: row.last_action,
    count: row.count,
    taken: row.taken,
    label: row.label,
    at: row.at,
    updatedAt: row.updated_at,
  };
}

function existing(run: string, signal: string, key: string): FindingRow | undefined {
  return db().prepare("select * from findings where run = ? and signal = ? and key = ?").get(run, signal, key) as unknown as FindingRow | undefined;
}

function insert(run: string, ticket: string, s: Signal, now: string): void {
  db()
    .prepare("insert into findings (run, ticket, signal, key, severity, reason, first_action, last_action, count, at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(run, ticket, s.signal, s.key, s.severity, s.reason, s.firstId, s.lastId, s.count, now, now);
}

function unchanged(row: FindingRow, s: Signal): boolean {
  return row.last_action === s.lastId && row.count === s.count && row.severity === s.severity && row.reason === s.reason;
}

function update(row: FindingRow, s: Signal, now: string): void {
  const severity = SEVERITY_RANK[s.severity] > SEVERITY_RANK[row.severity] ? s.severity : row.severity;
  db()
    .prepare("update findings set severity = ?, reason = ?, last_action = ?, count = ?, updated_at = ? where id = ?")
    .run(severity, s.reason, s.lastId, s.count, now, row.id);
}

export function upsertFinding(run: string, ticket: string, s: Signal, now = new Date().toISOString()): Upserted {
  const before = existing(run, s.signal, s.key);
  if (!before) insert(run, ticket, s, now);
  else if (!unchanged(before, s)) update(before, s, now);
  const after = existing(run, s.signal, s.key) as FindingRow;
  const escalated = before !== undefined && SEVERITY_RANK[after.severity] > SEVERITY_RANK[before.severity];
  return { finding: fromRow(after), fresh: before === undefined, escalated };
}

export function markTaken(id: number, taken: Taken): void {
  db().prepare("update findings set taken = ? where id = ?").run(taken, id);
}

export function findingsForRun(run: string): Finding[] {
  const rows = db().prepare("select * from findings where run = ? order by id desc").all(run) as unknown as FindingRow[];
  return rows.map(fromRow);
}

export function findFinding(id: number): Finding | null {
  const row = db().prepare("select * from findings where id = ?").get(id) as unknown as FindingRow | undefined;
  return row ? fromRow(row) : null;
}

export function labelFinding(id: number, label: Label | null): Finding | null {
  db().prepare("update findings set label = ? where id = ?").run(label, id);
  return findFinding(id);
}

export interface RunHealth {
  severity: Severity;
  open: number;
  stopped: boolean;
}

export function healthForRuns(runs: string[]): Record<string, RunHealth> {
  if (runs.length === 0) return {};
  const marks = runs.map(() => "?").join(",");
  const rows = db()
    .prepare(`select * from findings where run in (${marks}) and (label is null or label != 'false_alarm')`)
    .all(...runs) as unknown as FindingRow[];
  const out: Record<string, RunHealth> = {};
  for (const row of rows) {
    const now = out[row.run] ?? { severity: "info", open: 0, stopped: false };
    if (SEVERITY_RANK[row.severity] > SEVERITY_RANK[now.severity]) now.severity = row.severity;
    now.open += row.label === null ? 1 : 0;
    now.stopped ||= row.taken === "stopped";
    out[row.run] = now;
  }
  return out;
}
