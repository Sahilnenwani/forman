import { db } from "./db.js";
import { prStatuses, prUrls, type PrStatus } from "./pr-status.js";
import { findRun, isDeadRun, type RunRecord } from "./runs.js";

export interface RoundSummary {
  id: string;
  kind?: RunRecord["kind"];
  status: RunRecord["status"];
  startedAt: string;
  endedAt: string | null;
  costUsd: number;
  reason: string;
  detail: string;
  repo: string;
  pr: string | null;
}

export interface GroupedRun extends RunRecord {
  self: RoundSummary;
  rounds: RoundSummary[];
  remaining: PrStatus[];
  liveRound: string | null;
}

export function shownRun(run: RunRecord): RunRecord {
  if (isDeadRun(run)) return { ...run, status: "failed", detail: "the worker process is gone" };
  return run;
}

const CHILD_KINDS = new Set<RunRecord["kind"]>(["fix", "chat", "staging"]);

function isChildKind(kind: RunRecord["kind"]): boolean {
  return CHILD_KINDS.has(kind);
}

function belongsTo(round: RunRecord, parent: RunRecord): boolean {
  if (!isChildKind(round.kind) || parent.kind !== "ticket" || round.ticket !== parent.ticket) return false;
  if (round.parent) return round.parent === parent.id;
  return round.pr !== null && prUrls(parent.pr).includes(round.pr) && round.startedAt >= parent.startedAt;
}

function summary(run: RunRecord): RoundSummary {
  const r = shownRun(run);
  return { id: r.id, kind: r.kind, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, costUsd: r.costUsd, reason: r.reason, detail: r.detail, repo: r.repo, pr: r.pr };
}

function grouped(parent: RunRecord, rounds: RunRecord[]): GroupedRun {
  const shown = shownRun(parent);
  const list = rounds.map(summary);
  const live = list.filter((r) => r.status === "running").at(-1)?.id ?? null;
  const costUsd = list.reduce((sum, r) => sum + r.costUsd, shown.costUsd);
  const status = live ? "running" : shown.status;
  return { ...shown, status, costUsd, self: summary(parent), rounds: list, remaining: prStatuses(prUrls(parent.pr)), liveRound: live };
}

function parentIn(round: RunRecord, tickets: RunRecord[]): RunRecord | null {
  return tickets.find((t) => belongsTo(round, t)) ?? null;
}

export function groupRuns(runs: RunRecord[]): GroupedRun[] {
  const tickets = runs.filter((r) => r.kind === "ticket");
  const rounds = new Map<string, RunRecord[]>();
  const loose: RunRecord[] = [];
  for (const run of runs) {
    const parent = isChildKind(run.kind) ? parentIn(run, tickets) : null;
    if (parent) rounds.set(parent.id, [...(rounds.get(parent.id) ?? []), run]);
    else loose.push(run);
  }
  return loose.map((run) => grouped(run, (rounds.get(run.id) ?? []).sort(byStart)));
}

function byStart(a: RunRecord, b: RunRecord): number {
  return a.startedAt.localeCompare(b.startedAt);
}

function fixRunsFor(ticket: string): RunRecord[] {
  const ids = db().prepare("select id from runs where kind in ('fix', 'chat', 'staging') and ticket = ? order by started_at").all(ticket) as { id: string }[];
  return ids.map((r) => findRun(r.id)).filter((r): r is RunRecord => r !== null);
}

function parentOf(run: RunRecord): RunRecord {
  if (!isChildKind(run.kind)) return run;
  const byLink = run.parent ? findRun(run.parent) : null;
  if (byLink) return byLink;
  const ids = db().prepare("select id from runs where kind = 'ticket' and ticket = ? and pr is not null order by started_at desc").all(run.ticket) as { id: string }[];
  const match = ids.map((r) => findRun(r.id)).find((t) => t !== null && belongsTo(run, t));
  return match ?? run;
}

export function groupFor(id: string): GroupedRun | null {
  const run = findRun(id);
  if (!run) return null;
  const parent = parentOf(run);
  const rounds = parent.kind === "ticket" ? fixRunsFor(parent.ticket).filter((r) => belongsTo(r, parent)) : [];
  return grouped(parent, rounds);
}

export function groupIds(group: GroupedRun): string[] {
  return [group.id, ...group.rounds.map((r) => r.id)];
}
