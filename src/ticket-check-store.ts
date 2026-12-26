import { db } from "./db.js";
import type { Usage } from "./guardrails.js";
import { errorMessage, log } from "./log.js";
import { ticketCheckSchema, type TicketAnswer, type TicketCheck, type TicketGroup } from "./ticket-check-schema.js";

export const CHECK_PHASE = "ticket-check";
const MAX_ANSWERS = 20;

export interface SavedCheck {
  ticket: string;
  contentKey: string;
  result: TicketCheck | null;
  choice: TicketGroup | null;
  costUsd: number;
  model: string;
  checkedAt: string | null;
  answers: TicketAnswer[];
}

interface CheckRow {
  ticket: string;
  content_key: string;
  result: string | null;
  choice: TicketGroup | null;
  cost_usd: number;
  model: string;
  checked_at: string | null;
  answers: string;
}

function parseResult(row: CheckRow): TicketCheck | null {
  if (!row.result) return null;
  try {
    return ticketCheckSchema.parse(JSON.parse(row.result));
  } catch (err) {
    log("tickets.check_unreadable", { ticket: row.ticket, error: errorMessage(err) });
    return null;
  }
}

function fromRow(row: CheckRow): SavedCheck {
  return {
    ticket: row.ticket,
    contentKey: row.content_key,
    result: parseResult(row),
    choice: row.choice,
    costUsd: row.cost_usd,
    model: row.model,
    checkedAt: row.checked_at,
    answers: JSON.parse(row.answers) as TicketAnswer[],
  };
}

export function savedChecks(): Map<string, SavedCheck> {
  const rows = db().prepare("select * from ticket_checks").all() as unknown as CheckRow[];
  return new Map(rows.map((row) => [row.ticket, fromRow(row)]));
}

export function savedCheck(ticket: string): SavedCheck | null {
  const row = db().prepare("select * from ticket_checks where ticket = ?").get(ticket) as unknown as CheckRow | undefined;
  return row ? fromRow(row) : null;
}

export function saveCheck(input: { ticket: string; contentKey: string; result: TicketCheck; costUsd: number; model: string }): void {
  db()
    .prepare(
      `insert into ticket_checks (ticket, content_key, result, cost_usd, model, checked_at) values (?, ?, ?, ?, ?, ?)
       on conflict(ticket) do update set content_key = excluded.content_key, result = excluded.result,
         cost_usd = excluded.cost_usd, model = excluded.model, checked_at = excluded.checked_at`,
    )
    .run(input.ticket, input.contentKey, JSON.stringify(input.result), input.costUsd, input.model, new Date().toISOString());
}

export function saveChoice(ticket: string, choice: TicketGroup | null): void {
  db()
    .prepare("insert into ticket_checks (ticket, choice) values (?, ?) on conflict(ticket) do update set choice = excluded.choice")
    .run(ticket, choice);
}

export function saveAnswers(ticket: string, given: TicketAnswer[]): void {
  const kept = (savedCheck(ticket)?.answers ?? []).filter((old) => !given.some((a) => a.ask === old.ask));
  const answers = [...kept, ...given].slice(-MAX_ANSWERS);
  db()
    .prepare("insert into ticket_checks (ticket, answers) values (?, ?) on conflict(ticket) do update set answers = excluded.answers")
    .run(ticket, JSON.stringify(answers));
}

export function withCheckSpend(usage: Usage): Usage {
  const row = db()
    .prepare("select coalesce(sum(cost_usd), 0) as total from model_phases where phase = ? and substr(at, 1, 10) = ?")
    .get(CHECK_PHASE, usage.day) as { total: number };
  return { ...usage, spentUsd: usage.spentUsd + row.total };
}
