import { db } from "../db.js";
import { median, mergedTicket, type Merged } from "../insights.js";
import { prUrls } from "../pr-status.js";
import type { GroupedRun } from "../run-groups.js";
import type { Data } from "./load.js";
import { HOUR_MS, within, type Period, type Span } from "./period.js";
import type { ProcessStats, StagingCounts } from "./types.js";

const ROUND_LABELS = ["0", "1", "2", "3", "4+"];

export interface MergedGroup {
  group: GroupedRun;
  merged: Merged;
}

export function mergedIn(groups: GroupedRun[], span: Span): MergedGroup[] {
  return groups.flatMap((group) => {
    const merged = mergedTicket(group);
    return merged && within(span, merged.at) ? [{ group, merged }] : [];
  });
}

export function fixRounds(group: GroupedRun): number {
  return group.rounds.filter((r) => r.kind === "fix").length;
}

function firstPrAt(group: GroupedRun, created: Map<string, string>): string | null {
  return prUrls(group.pr).flatMap((url) => created.get(url) ?? []).sort()[0] ?? null;
}

function hoursBetween(from: string | null, to: string | null): number[] {
  if (!from || !to) return [];
  return [Math.max(0, Date.parse(to) - Date.parse(from)) / HOUR_MS];
}

function funnel(started: GroupedRun[]): ProcessStats["funnel"] {
  const opened = started.filter((g) => prUrls(g.pr).length > 0);
  return { started: started.length, prOpened: opened.length, merged: opened.filter((g) => mergedTicket(g) !== null).length };
}

function rounds(merged: MergedGroup[]): ProcessStats["rounds"] {
  const last = ROUND_LABELS.length - 1;
  const counts = merged.map((m) => Math.min(fixRounds(m.group), last));
  return ROUND_LABELS.map((label, i) => ({ rounds: label, tickets: counts.filter((c) => c === i).length }));
}

interface QuestionRow {
  run: string | null;
  ticket: string;
  status: string;
  askedAt: string;
  answeredAt: string | null;
}

function questions(data: Data, span: Span): ProcessStats["questions"] {
  const rows = db().prepare("select run, ticket, status, asked_at as askedAt, answered_at as answeredAt from questions").all() as unknown as QuestionRow[];
  const ids = new Set(data.runs.map((r) => r.id));
  const tickets = new Set(data.runs.map((r) => r.ticket));
  const asked = rows.filter((q) => {
    if (!within(span, q.askedAt)) return false;
    if (data.repo === null) return true;
    return q.run ? ids.has(q.run) : tickets.has(q.ticket);
  });
  const answered = asked.filter((q) => q.status === "answered");
  return {
    asked: asked.length,
    answered: answered.length,
    waiting: asked.filter((q) => q.status === "open").length,
    medianHoursToAnswer: median(answered.flatMap((q) => hoursBetween(q.askedAt, q.answeredAt))),
  };
}

function staging(data: Data, span: Span): ProcessStats["staging"] {
  const rows = db().prepare("select repo, phase, status, started_at as startedAt from staging_checks").all() as unknown as { repo: string; phase: string; status: string; startedAt: string }[];
  const mine = rows.filter((r) => within(span, r.startedAt) && (data.repo === null || data.fullRepo(r.repo) === data.repo));
  const counts = (phase: string): StagingCounts => {
    const statuses = mine.filter((r) => r.phase === phase).map((r) => r.status);
    const count = (status: string): number => statuses.filter((s) => s === status).length;
    return { passed: count("passed"), failed: count("failed"), skipped: count("skipped") };
  };
  return { beforeMerge: counts("before_merge"), afterMerge: counts("after_merge") };
}

export function processStats(data: Data, period: Period): ProcessStats {
  const span = period.current;
  const created = new Map(data.prs.flatMap((p) => (p.createdAt ? [[p.pr, p.createdAt] as const] : [])));
  const started = data.groups.filter((g) => g.kind === "ticket" && within(span, g.startedAt));
  const merged = mergedIn(data.groups, span);
  return {
    funnel: funnel(started),
    medianHoursToPr: median(started.flatMap((g) => hoursBetween(g.startedAt, firstPrAt(g, created)))),
    medianHoursPrToMerge: median(merged.flatMap((m) => hoursBetween(firstPrAt(m.group, created), m.merged.at))),
    medianHoursToMerge: median(merged.map((m) => m.merged.hours)),
    rounds: rounds(merged),
    questions: questions(data, span),
    staging: staging(data, span),
  };
}
