import type { Rules } from "../config.js";
import { db } from "../db.js";
import { lessonsWithStatus, type Lesson, type LessonStatus } from "./lessons.js";
import type { Problem, ReviewStatus } from "./review.js";
import { readSupervisor, type SupervisorStatus } from "./supervisor.js";

const REVIEWING_WINDOW_MS = 10 * 60_000;
const MIN_STALE_MS = 120_000;
const REVIEWS_SHOWN = 30;
const CHECKS_SHOWN = 20;
const SETUP_FROM_REVIEWS = 3;

export type AnalyzerState = "off" | "asleep" | "reviewing" | "watching" | "queued" | "idle";

interface RunRef {
  run: string;
  ticket: string;
}

export interface Reading {
  steps: number;
  messages: number;
  events: number;
  notes: number;
}

export interface ReviewEntry extends RunRef {
  repo: string;
  status: ReviewStatus;
  at: string;
  doneAt: string | null;
  costUsd: number;
  verdict: string | null;
  summary: string;
  problems: Problem[];
  problem: string | null;
  read: Reading;
  lessons: number;
}

interface ReviewEntryRow extends RunRef, Reading {
  repo: string;
  status: ReviewStatus;
  at: string;
  done_at: string | null;
  cost_usd: number;
  verdict: string | null;
  summary: string;
  problems: string;
  problem: string | null;
  lessons: number;
}

function readColumns(run: string): string {
  return `(select count(*) from actions a where a.run = ${run} and a.kind = 'call') as steps,
  (select count(*) from actions a where a.run = ${run} and a.kind = 'say') as messages,
  (select count(*) from events e where e.run = ${run} and e.event not like 'agent.%' and e.event not like 'supervisor.review%') as events,
  (select count(*) from journal j where j.run = ${run}) as notes`;
}

const REVIEWS_SQL = `
select v.run, r.ticket, r.repo, v.status, v.at, v.done_at, v.cost_usd, v.verdict, v.summary, v.problems, v.problem,
  ${readColumns("v.run")},
  (select count(*) from lesson_runs l where l.run = v.run) as lessons
from reviews v join runs r on r.id = v.run
order by (v.status = 'pending') desc, coalesce(v.done_at, v.at) desc
limit ?`;

const READ_SQL = `select ${readColumns("r.id")} from runs r where r.id = ?`;

const REVIEWING_SQL = `
select v.run, r.ticket, max(e.at) as since
from reviews v
join runs r on r.id = v.run
join events e on e.run = v.run and e.event = 'supervisor.review_start' and e.at >= v.at
where v.status = 'pending' and e.at >= ?
group by v.run
order by since desc
limit 1`;

function count(sql: string): number {
  return (db().prepare(sql).get() as { n: number }).n;
}

function entry(row: ReviewEntryRow): ReviewEntry {
  return {
    run: row.run,
    ticket: row.ticket,
    repo: row.repo,
    status: row.status,
    at: row.at,
    doneAt: row.done_at,
    costUsd: row.cost_usd,
    verdict: row.verdict,
    summary: row.summary,
    problems: JSON.parse(row.problems) as Problem[],
    problem: row.problem,
    read: { steps: row.steps, messages: row.messages, events: row.events, notes: row.notes },
    lessons: row.lessons,
  };
}

export function readForRun(run: string): Reading {
  const row = db().prepare(READ_SQL).get(run) as unknown as Reading | undefined;
  return row ?? { steps: 0, messages: 0, events: 0, notes: 0 };
}

function reviews(): ReviewEntry[] {
  return (db().prepare(REVIEWS_SQL).all(REVIEWS_SHOWN) as unknown as ReviewEntryRow[]).map(entry);
}

function lessonRuns(lesson: number): RunRef[] {
  return db()
    .prepare("select r.id as run, r.ticket from lesson_runs l join runs r on r.id = l.run where l.lesson = ? order by r.started_at desc")
    .all(lesson) as unknown as RunRef[];
}

function lessons(status: LessonStatus): (Lesson & { runs: RunRef[] })[] {
  return lessonsWithStatus(status).map((l) => ({ ...l, runs: lessonRuns(l.id) }));
}

function reviewingNow(now: Date): (RunRef & { since: string }) | null {
  const since = new Date(now.getTime() - REVIEWING_WINDOW_MS).toISOString();
  const row = db().prepare(REVIEWING_SQL).get(since) as unknown as (RunRef & { since: string }) | undefined;
  return row ?? null;
}

function awake(status: SupervisorStatus | null, rules: Rules, now: Date): boolean {
  if (!status) return false;
  const stale = Math.max(rules.supervisor.checkSeconds * 3000, MIN_STALE_MS);
  return now.getTime() - Date.parse(status.heartbeat) < stale;
}

function stateOf(rules: Rules, isAwake: boolean, reviewing: boolean, live: number, queued: number): AnalyzerState {
  if (rules.supervisor.mode === "off") return "off";
  if (!isAwake) return "asleep";
  if (reviewing) return "reviewing";
  if (live > 0) return "watching";
  if (queued > 0) return "queued";
  return "idle";
}

function nowState(rules: Rules, status: SupervisorStatus | null, now: Date) {
  const reviewing = reviewingNow(now);
  const pending = count("select count(*) as n from reviews where status = 'pending'");
  const queued = Math.max(0, pending - (reviewing ? 1 : 0));
  const live = count("select count(*) as n from runs where status = 'running'");
  return {
    state: stateOf(rules, awake(status, rules, now), reviewing !== null, live, queued),
    reviewing,
    queued,
    live,
    heartbeat: status?.heartbeat ?? null,
  };
}

function today(rules: Rules, status: SupervisorStatus | null, now: Date): unknown {
  const used = status?.day === now.toISOString().slice(0, 10) ? status : null;
  const { judge, review } = rules.supervisor;
  return {
    reviews: used?.reviewCalls ?? 0,
    maxReviews: review.maxPerDay,
    checks: used?.judgeCalls ?? 0,
    maxChecks: judge.maxPerDay,
    costUsd: (used?.reviewCostUsd ?? 0) + (used?.judgeCostUsd ?? 0),
  };
}

function totals(): unknown {
  return {
    reviewed: count("select count(*) as n from reviews where status = 'done'"),
    checks: count("select count(*) as n from events where event = 'supervisor.verdict'"),
    flags: count("select count(*) as n from findings"),
  };
}

function checks(): unknown[] {
  const rows = db().prepare("select id, data from events where event = 'supervisor.verdict' order by id desc limit ?").all(CHECKS_SHOWN) as unknown as { id: number; data: string }[];
  return rows.map((row) => {
    const data = JSON.parse(row.data) as { at: string; run: string; ticket: string; status: string; confidence: number };
    return { id: row.id, at: data.at, run: data.run, ticket: data.ticket, status: data.status, confidence: data.confidence };
  });
}

function setupProblems(list: ReviewEntry[]): unknown[] {
  const recent = list.filter((r) => r.status === "done").slice(0, SETUP_FROM_REVIEWS);
  return recent.flatMap((r) => r.problems.filter((p) => p.for === "setup").map((p) => ({ run: r.run, ticket: r.ticket, severity: p.severity, text: p.text })));
}

export function analyzerOverview(rules: Rules, now = new Date()) {
  const status = readSupervisor();
  const list = reviews();
  const { mode, checkSeconds, judge, review } = rules.supervisor;
  return {
    settings: { mode, checkSeconds, judge: judge.enabled, judgeStart: judge.startAfterCalls, judgeEvery: judge.everyCalls, review: review.enabled },
    now: nowState(rules, status, now),
    today: today(rules, status, now),
    totals: totals(),
    lessons: { pending: lessons("pending"), approved: lessons("approved"), dismissed: lessons("dismissed") },
    reviews: list,
    setup: setupProblems(list),
    checks: checks(),
  };
}
