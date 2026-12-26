import type { FinalAudit } from "./audit.js";
import { db } from "./db.js";

export interface SavedAudit extends FinalAudit {
  runId: string;
  at: string;
}

interface AuditRow {
  run_id: string;
  at: string;
  data: string;
}

export function saveAudit(runId: string, ticket: string, audit: FinalAudit): void {
  db()
    .prepare("insert into final_audits (run_id, ticket, at, data) values (?, ?, ?, ?) on conflict(run_id) do update set at = excluded.at, data = excluded.data")
    .run(runId, ticket.trim().toUpperCase(), new Date().toISOString(), JSON.stringify(audit));
}

export function latestAudit(ticket: string): SavedAudit | null {
  const row = db().prepare("select run_id, at, data from final_audits where ticket = ? order by at desc limit 1").get(ticket.trim().toUpperCase()) as AuditRow | undefined;
  if (!row) return null;
  return { ...(JSON.parse(row.data) as FinalAudit), runId: row.run_id, at: row.at };
}
