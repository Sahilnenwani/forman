import { db } from "./db.js";

export interface QueuedRun {
  id: number;
  ticket: string;
  repos: string[];
  reason: string;
  notes: string;
  queuedAt: string;
}

interface QueueRow {
  id: number;
  ticket: string;
  repos: string;
  reason: string;
  notes?: string;
  queued_at: string;
}

function normalizeTicket(ticket: string): string {
  return ticket.trim().toUpperCase();
}

function parseRepos(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function fromRow(row: QueueRow): QueuedRun {
  return {
    id: row.id,
    ticket: row.ticket,
    repos: parseRepos(row.repos),
    reason: row.reason ?? "",
    notes: row.notes ?? "",
    queuedAt: row.queued_at,
  };
}

export function listQueue(): QueuedRun[] {
  const rows = db().prepare("select * from run_queue order by id asc").all() as unknown as QueueRow[];
  return rows.map(fromRow);
}

export function queuePosition(ticket: string): number | null {
  const key = normalizeTicket(ticket);
  const idx = listQueue().findIndex((q) => q.ticket === key);
  return idx >= 0 ? idx + 1 : null;
}

export function isQueued(ticket: string): boolean {
  const key = normalizeTicket(ticket);
  return Boolean(db().prepare("select 1 from run_queue where ticket = ?").get(key));
}

export function enqueueRun(ticket: string, repos: string[], reason = "", notes = ""): { item: QueuedRun; position: number } {
  const key = normalizeTicket(ticket);
  const now = new Date().toISOString();
  const cleanNotes = notes.trim().slice(0, 4000);
  db()
    .prepare("insert into run_queue (ticket, repos, reason, notes, queued_at) values (?, ?, ?, ?, ?)")
    .run(key, JSON.stringify(repos), reason, cleanNotes, now);
  const list = listQueue();
  const idx = list.findIndex((q) => q.ticket === key);
  const item = list[idx] ?? { id: 0, ticket: key, repos, reason, notes: cleanNotes, queuedAt: now };
  return { item, position: idx >= 0 ? idx + 1 : list.length };
}

export function removeQueued(ticket: string): boolean {
  const key = normalizeTicket(ticket);
  const res = db().prepare("delete from run_queue where ticket = ?").run(key);
  return Number(res.changes) > 0;
}

export function clearQueue(): number {
  const res = db().prepare("delete from run_queue").run();
  return Number(res.changes);
}
