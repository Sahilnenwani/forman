import { readControl } from "./control.js";
import { db } from "./db.js";
import { log } from "./log.js";

export interface Hold {
  key: string;
  ticket: string;
  pr: string | null;
  reason: string;
  since: string;
  lastAt: string;
}

const STALE_HOLD_MS = 24 * 60 * 60 * 1000;

function causeOf(reason: string): string {
  return reason.split(":")[0] ?? reason;
}

function holdKey(ticket: string, pr: string | null): string {
  return pr ?? `ticket:${ticket}`;
}

function findHold(key: string): Hold | null {
  const row = db().prepare("select key, ticket, pr, reason, since, last_at as lastAt from holds where key = ?").get(key) as Hold | undefined;
  return row ?? null;
}

export function holdWork(ticket: string, pr: string | null, reason: string, now = new Date()): void {
  const key = holdKey(ticket, pr);
  const before = findHold(key);
  const sameCause = before !== null && causeOf(before.reason) === causeOf(reason);
  if (!sameCause) log("guard.blocked", { ticket, ...(pr ? { pr } : {}), reason });
  if (readControl().halted) return;
  const at = now.toISOString();
  db()
    .prepare("insert into holds (key, ticket, pr, reason, since, last_at) values (?, ?, ?, ?, ?, ?) on conflict(key) do update set reason = excluded.reason, last_at = excluded.last_at")
    .run(key, ticket, pr, reason, at, at);
}

export function releaseHold(ticket: string, pr: string | null): void {
  const key = holdKey(ticket, pr);
  const hold = findHold(key);
  if (!hold) return;
  db().prepare("delete from holds where key = ?").run(key);
  log("guard.released", { ticket, ...(pr ? { pr } : {}), since: hold.since });
}

export function activeHolds(now = new Date()): Hold[] {
  const cutoff = new Date(now.getTime() - STALE_HOLD_MS).toISOString();
  return db().prepare("select key, ticket, pr, reason, since, last_at as lastAt from holds where last_at >= ? order by since").all(cutoff) as unknown as Hold[];
}
