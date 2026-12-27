import { db } from "./db.js";
import type { Ticket } from "./types.js";

export interface TicketInfo {
  ticket: string;
  linearId: string;
  title: string;
  status: string;
  url: string;
  labels: string[];
  estimate: number | null;
  assignee: string | null;
  assigneeId: string | null;
  updatedAt: string;
}

export interface Assignee {
  id: string | null;
  name: string | null;
}

interface TicketInfoRow {
  ticket: string;
  linear_id: string;
  title: string;
  status: string;
  url: string;
  labels: string;
  estimate: number | null;
  assignee: string | null;
  assignee_id: string | null;
  updated_at: string;
}

function parseLabels(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function fromRow(row: TicketInfoRow): TicketInfo {
  return {
    ticket: row.ticket,
    linearId: row.linear_id,
    title: row.title,
    status: row.status,
    url: row.url,
    labels: parseLabels(row.labels),
    estimate: row.estimate ?? null,
    assignee: row.assignee ?? null,
    assigneeId: row.assignee_id ?? null,
    updatedAt: row.updated_at,
  };
}

export function saveTicketInfo(ticket: Ticket, overrideStatus?: string, overrideAssignee?: Assignee): TicketInfo {
  const now = new Date().toISOString();
  const status = overrideStatus ?? ticket.status;
  const assignee = overrideAssignee ?? { id: ticket.assigneeId, name: ticket.owner?.name ?? null };
  db()
    .prepare(
      `insert into ticket_info (ticket, linear_id, title, status, url, labels, estimate, assignee, assignee_id, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(ticket) do update set
         linear_id = excluded.linear_id,
         title = excluded.title,
         status = excluded.status,
         url = excluded.url,
         labels = excluded.labels,
         estimate = excluded.estimate,
         assignee = excluded.assignee,
         assignee_id = excluded.assignee_id,
         updated_at = excluded.updated_at`,
    )
    .run(
      ticket.identifier,
      ticket.id,
      ticket.title,
      status,
      ticket.url,
      JSON.stringify(ticket.labels),
      ticket.estimate,
      assignee.name,
      assignee.id,
      now,
    );
  return {
    ticket: ticket.identifier,
    linearId: ticket.id,
    title: ticket.title,
    status,
    url: ticket.url,
    labels: ticket.labels,
    estimate: ticket.estimate,
    assignee: assignee.name,
    assigneeId: assignee.id,
    updatedAt: now,
  };
}

export function setCachedTicketStatus(ticket: string, status: string): void {
  const now = new Date().toISOString();
  db()
    .prepare(
      `insert into ticket_info (ticket, status, updated_at)
       values (?, ?, ?)
       on conflict(ticket) do update set status = excluded.status, updated_at = excluded.updated_at`,
    )
    .run(ticket, status, now);
}

export function getTicketInfo(ticket: string): TicketInfo | null {
  const row = db().prepare("select * from ticket_info where ticket = ?").get(ticket) as TicketInfoRow | undefined;
  return row ? fromRow(row) : null;
}

export function ticketInfoMap(tickets: string[]): Record<string, TicketInfo> {
  const unique = [...new Set(tickets.filter((t) => t.length > 0))];
  const out: Record<string, TicketInfo> = {};
  const stmt = db().prepare("select * from ticket_info where ticket = ?");
  for (const ticket of unique) {
    const row = stmt.get(ticket) as TicketInfoRow | undefined;
    if (row) out[ticket] = fromRow(row);
  }
  return out;
}
