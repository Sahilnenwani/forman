import { db } from "./db.js";
import { claimRunId, readClaim, type ClaimFields } from "./markers.js";
import type { TicketComment } from "./types.js";

type Fields = Record<string, string>;

function asFields(runId: string, fields: ClaimFields): Fields {
  const base: Fields = { claim: runId, owner: fields.owner, repo: fields.repo, attempt: String(fields.attempt), heartbeat: fields.heartbeat };
  return fields.branch === null ? base : { ...base, branch: fields.branch };
}

function upsert(commentId: string, runId: string, data: Fields): void {
  db()
    .prepare("insert into claims (comment, run, data) values (?, ?, ?) on conflict(comment) do update set data = excluded.data")
    .run(commentId, runId, JSON.stringify(data));
}

export function saveClaim(commentId: string, runId: string, fields: ClaimFields): void {
  upsert(commentId, runId, asFields(runId, fields));
}

function storedClaim(commentId: string): Fields | null {
  const row = db().prepare("select data from claims where comment = ?").get(commentId) as { data: string } | undefined;
  return row ? (JSON.parse(row.data) as Fields) : null;
}

export function claimOf(c: TicketComment): Fields | null {
  return storedClaim(c.id) ?? (c.outsider ? null : readClaim(c.body));
}

export function endClaim(c: TicketComment): void {
  const fields = claimOf(c);
  if (fields) upsert(c.id, fields.claim ?? "", { ...fields, ended: "1" });
}

export function claimEnded(c: TicketComment): boolean {
  return claimOf(c)?.ended === "1";
}

export function claimIdOf(c: TicketComment): string | null {
  return storedClaim(c.id)?.claim ?? (c.outsider ? null : claimRunId(c.body));
}
