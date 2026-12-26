import { db } from "../db.js";
import { mergedTicket } from "../insights.js";
import { prUrls } from "../pr-status.js";
import type { GroupedRun } from "../run-groups.js";
import { ticketInfoMap } from "../ticket-info.js";
import type { Data } from "./load.js";
import { within, type Period } from "./period.js";
import { fixRounds } from "./process.js";
import { grouped, resultOf, serious, sum, total } from "./stats.js";
import type { TicketRow } from "./types.js";

const MAX_TICKETS = 200;

function latestStaging(): Map<string, TicketRow["staging"]> {
  const rows = db()
    .prepare("select ticket, status from staging_checks where status in ('passed', 'failed', 'skipped') and phase != 'manual' order by id")
    .all() as unknown as { ticket: string; status: TicketRow["staging"] }[];
  return new Map(rows.map((r) => [r.ticket, r.status]));
}

function activeAt(group: GroupedRun, period: Period): string[] {
  const starts = [group.startedAt, ...group.rounds.map((r) => r.startedAt)];
  return [...starts, mergedTicket(group)?.at ?? null].filter((at): at is string => within(period.current, at));
}

function stateOf(groups: GroupedRun[], prs: string[], data: Data): TicketRow["state"] {
  if (groups.some((g) => mergedTicket(g) !== null)) return "merged";
  const synced = data.prs.filter((p) => p.state === "CLOSED").map((p) => p.pr);
  const reported = groups.flatMap((g) => g.remaining).filter((s) => s.state === "closed").map((s) => s.pr);
  const closed = new Set([...synced, ...reported]);
  return prs.some((url) => !closed.has(url)) ? "open" : "none";
}

function ticketRow(ticket: string, groups: GroupedRun[], at: string, data: Data): Omit<TicketRow, "title" | "staging"> {
  const newest = [...groups].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const main = newest.find((g) => g.kind === "ticket") ?? newest[0];
  const runs = groups.flatMap((g) => [g.self, ...g.rounds]);
  const prs = [...new Set(runs.flatMap((r) => prUrls(r.pr)))];
  const comments = data.comments.filter((c) => prs.includes(c.pr));
  return {
    ticket,
    runId: main?.id ?? "",
    repos: [...new Set(runs.flatMap(data.reposOf))].sort(),
    prs,
    state: stateOf(groups, prs, data),
    costUsd: sum(groups.map((g) => g.costUsd)),
    rounds: sum(groups.map(fixRounds)),
    comments: total(comments),
    serious: serious(comments),
    failedChecks: data.checks.filter((c) => prs.includes(c.pr) && resultOf(c) === "failed").length,
    hoursToMerge: newest.map(mergedTicket).find((m) => m !== null)?.hours ?? null,
    at,
  };
}

export function ticketRows(data: Data, period: Period): TicketRow[] {
  const active = [...grouped(data.groups, (g) => g.ticket)]
    .flatMap(([ticket, groups]) => {
      const at = groups.flatMap((g) => activeAt(g, period)).sort().at(-1);
      return at ? [{ ticket, groups, at }] : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, MAX_TICKETS);
  const info = ticketInfoMap(active.map((a) => a.ticket));
  const staging = latestStaging();
  return active.map(({ ticket, groups, at }) => ({
    ...ticketRow(ticket, groups, at, data),
    title: info[ticket]?.title ?? "",
    staging: staging.get(ticket.toUpperCase()) ?? null,
  }));
}
