import { readFileSync } from "node:fs";
import type { Rules } from "../config.js";
import { db } from "../db.js";
import { errorMessage, log } from "../log.js";
import type { RunScope } from "../run-context.js";
import { splitRepos } from "../markers.js";
import { liveRuns, stopWithNote } from "../runs.js";
import { isMissing, statePath, writeAtomic } from "../state.js";
import { markTaken, upsertFinding, type Finding } from "./findings.js";
import { runJudge, type JudgeFn, type Verdict } from "./judge.js";
import { GLOBAL_LESSONS, learn, lessonsForScopes } from "./lessons.js";
import { backfillReviews, finishReview, lessonScope, nextPendingReview, reviewTask, runFacts, runReview, type ReviewFn, type ReviewResult } from "./review.js";
import { detect, type CallRow, type Signal } from "./signals.js";

type Settings = Rules["supervisor"];

export interface SupervisorStatus {
  mode: Settings["mode"];
  heartbeat: string;
  day: string;
  judgeCalls: number;
  judgeCostUsd: number;
  reviewCalls: number;
  reviewCostUsd: number;
  watching: number;
}

type Use = "judge" | "review";

interface RunWatch {
  task: string;
  judgedAt: number;
  judgedAtMs: number;
  calls: number;
  badVerdicts: number;
  countedUpTo: number;
  busy: boolean;
}

interface ActionRow {
  id: number;
  tool: string;
  input: string;
  output: string | null;
  is_error: number;
  done_at: string | null;
}

const FILE = "supervisor.json";
const watches = new Map<string, RunWatch>();
let ticking = false;
let reviewing = false;

function today(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function readSupervisor(): SupervisorStatus | null {
  try {
    return JSON.parse(readFileSync(statePath(FILE), "utf8")) as SupervisorStatus;
  } catch (err) {
    if (isMissing(err) || err instanceof SyntaxError) return null;
    throw err;
  }
}

function currentStatus(mode: Settings["mode"], now: Date): SupervisorStatus {
  const saved = readSupervisor();
  const sameDay = saved?.day === today(now);
  return {
    mode,
    heartbeat: now.toISOString(),
    day: today(now),
    judgeCalls: sameDay ? saved.judgeCalls : 0,
    judgeCostUsd: sameDay ? saved.judgeCostUsd : 0,
    reviewCalls: sameDay ? (saved.reviewCalls ?? 0) : 0,
    reviewCostUsd: sameDay ? (saved.reviewCostUsd ?? 0) : 0,
    watching: watches.size,
  };
}

function saveStatus(status: SupervisorStatus): void {
  writeAtomic(FILE, JSON.stringify(status));
}

function roundCost(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

function addUse(mode: Settings["mode"], use: Use, calls: number, costUsd: number): void {
  const status = currentStatus(mode, new Date());
  if (use === "judge") {
    saveStatus({ ...status, judgeCalls: status.judgeCalls + calls, judgeCostUsd: roundCost(status.judgeCostUsd + costUsd) });
    return;
  }
  saveStatus({ ...status, reviewCalls: status.reviewCalls + calls, reviewCostUsd: roundCost(status.reviewCostUsd + costUsd) });
}

function callRows(run: string, since = ""): CallRow[] {
  const rows = db()
    .prepare("select id, tool, input, output, is_error, done_at from actions where run = ? and kind = 'call' and at >= ? order by id")
    .all(run, since) as unknown as ActionRow[];
  return rows.map((r) => ({ id: r.id, tool: r.tool, input: r.input, output: r.output, isError: r.is_error === 1, done: r.done_at !== null }));
}

const WRONG_PATH_SIGNALS = new Set(["repeat", "failing", "cycle", "no-edits"]);

function onWrongPath(signal: Signal): boolean {
  return WRONG_PATH_SIGNALS.has(signal.signal) || (signal.signal === "judge" && signal.key === "off_track");
}

function perAttempt(run: RunScope, signal: Signal): Signal {
  return run.liftedStops ? { ...signal, key: `${signal.key} after stop ${run.liftedStops}` } : signal;
}

function stopRun(settings: Settings, run: RunScope, finding: Finding, startOver: boolean): void {
  if (settings.mode !== "stop") return;
  if (!stopWithNote(run.id, `the supervisor stopped this run: ${finding.reason}`, startOver)) return;
  markTaken(finding.id, "stopped");
  log("supervisor.stopped", { run: run.id, ticket: run.ticket, finding: finding.id, reason: finding.reason });
}

function record(settings: Settings, run: RunScope, signal: Signal): Finding | null {
  const { finding, fresh, escalated } = upsertFinding(run.id, run.ticket, perAttempt(run, signal));
  if (!fresh && !escalated) return null;
  log("supervisor.finding", { run: run.id, ticket: run.ticket, signal: signal.signal, severity: finding.severity, reason: finding.reason });
  if (finding.severity === "stop") stopRun(settings, run, finding, onWrongPath(signal));
  return finding;
}

function watchOf(run: string, task = ""): RunWatch {
  const existing = watches.get(run);
  if (existing && existing.task === task) return existing;
  const fresh = { task, judgedAt: 0, judgedAtMs: 0, calls: existing?.calls ?? 0, badVerdicts: 0, countedUpTo: 0, busy: false };
  watches.set(run, fresh);
  return fresh;
}

function summarizeStep(row: CallRow | undefined): string {
  if (!row) return "starting";
  const compact = row.input.replace(/\s+/g, " ").trim().slice(0, 120);
  const state = !row.done ? "running" : row.isError ? "error" : "done";
  return `${row.tool} (${state}): ${compact}`;
}

function logLiveActivity(run: RunScope, rows: CallRow[], done: number): void {
  const latest = rows.at(-1);
  log("supervisor.activity", {
    run: run.id,
    ticket: run.ticket,
    steps: rows.length,
    done,
    lastTool: latest?.tool ?? null,
    summary: summarizeStep(latest),
  });
}

function judgeDue(settings: Settings, watch: RunWatch, done: number, flagged: boolean): boolean {
  const judge = settings.judge;
  if (!judge.enabled || watch.busy || watch.calls >= judge.maxPerRun) return false;
  if (currentStatus(settings.mode, new Date()).judgeCalls >= judge.maxPerDay) return false;
  if (flagged && done > 0) return true;
  return routineCheckDue(judge, watch, done);
}

function routineCheckDue(judge: Settings["judge"], watch: RunWatch, done: number): boolean {
  if (done < judge.startAfterCalls) return false;
  if (watch.calls === 0) return true;
  if (done - watch.judgedAt >= judge.everyCalls) return true;
  const everyMs = (judge.everySeconds ?? 20) * 1000;
  return done > watch.judgedAt && watch.judgedAtMs > 0 && Date.now() - watch.judgedAtMs >= everyMs;
}

function verdictSignals(verdict: Verdict, rows: CallRow[], minConfidence: number, badVerdicts: number): Signal[] {
  const first = rows.slice(-20)[0]?.id ?? 0;
  const last = rows.at(-1)?.id ?? 0;
  const base = { firstId: first, lastId: last, count: 1 };
  const out: Signal[] = [];
  if (verdict.status !== "on_track" && verdict.confidence >= minConfidence) {
    const rule = verdict.rule ? ` Rule: ${verdict.rule}` : "";
    const shouldStop = verdict.status === "rule_broken" || verdict.shouldStop === true || badVerdicts >= 2;
    const severity: Signal["severity"] = shouldStop ? "stop" : "warn";
    out.push({ ...base, signal: "judge", key: verdict.status, severity, reason: `${verdict.reason}${rule}` });
  }
  if (verdict.tip) out.push({ ...base, signal: "tip", key: "tip", severity: "info", reason: verdict.tip });
  return out;
}

function countVerdict(watch: RunWatch, verdict: Verdict, minConfidence: number, lastId: number): void {
  if (verdict.status === "on_track") {
    watch.badVerdicts = 0;
    return;
  }
  if (verdict.confidence < minConfidence || lastId <= watch.countedUpTo) return;
  watch.badVerdicts += 1;
  watch.countedUpTo = lastId;
}

async function judgeRun(settings: Settings, run: RunScope, rows: CallRow[], flags: string[], judge: JudgeFn): Promise<void> {
  const task = run.taskStartedAt;
  const watch = watchOf(run.id, task);
  watch.busy = true;
  watch.calls++;
  watch.judgedAt = rows.filter((r) => r.done).length;
  watch.judgedAtMs = Date.now();
  try {
    addUse(settings.mode, "judge", 1, 0);
    const { verdict, costUsd, problem } = await judge(settings.judge, { ticket: run.ticket, task: run.task, rows, flags });
    addUse(settings.mode, "judge", 0, costUsd);
    if (!verdict) log("supervisor.judge_empty", { run: run.id, problem: problem ?? "no verdict" });
    if (!verdict || run.abort.signal.aborted) return;
    if (run.taskStartedAt !== task) {
      log("supervisor.verdict_stale", { run: run.id, ticket: run.ticket, status: verdict.status });
      return;
    }
    countVerdict(watch, verdict, settings.judge.minConfidence, rows.at(-1)?.id ?? 0);
    log("supervisor.verdict", {
      run: run.id,
      ticket: run.ticket,
      status: verdict.status,
      confidence: verdict.confidence,
      shouldStop: Boolean(verdict.shouldStop),
      badVerdicts: watch.badVerdicts,
    });
    for (const signal of verdictSignals(verdict, rows, settings.judge.minConfidence, watch.badVerdicts)) {
      record(settings, run, signal);
    }
  } catch (err) {
    log("supervisor.judge_error", { run: run.id, error: errorMessage(err) });
  } finally {
    watch.busy = false;
  }
}

export function checkRun(settings: Settings, rules: Rules, run: RunScope, judge: JudgeFn = runJudge): Promise<void> | null {
  if (run.abort.signal.aborted) return null;
  const rows = callRows(run.id, run.taskStartedAt);
  const done = rows.filter((r) => r.done).length;
  logLiveActivity(run, rows, done);
  const limits = { ...settings, blockedPaths: rules.guardrails.blockedPaths, cwd: run.task?.cwd ?? null, repoDirs: run.task?.repoDirs ?? [] };
  const fresh = detect(rows, limits).map((s) => record(settings, run, s)).filter((f): f is Finding => f !== null);
  if (run.abort.signal.aborted) return null;
  if (!judgeDue(settings, watchOf(run.id, run.taskStartedAt), done, fresh.length > 0)) return null;
  return judgeRun(settings, run, rows, fresh.map((f) => f.reason), judge);
}

function forgetEnded(live: RunScope[]): void {
  const ids = new Set(live.map((r) => r.id));
  for (const id of watches.keys()) if (!ids.has(id)) watches.delete(id);
}

export function tick(rules: Rules, judge: JudgeFn = runJudge): Promise<void>[] {
  const settings = rules.supervisor;
  if (ticking) return [];
  ticking = true;
  try {
    const live = settings.mode === "off" ? [] : liveRuns();
    forgetEnded(live);
    const pending = live.map((run) => checkRun(settings, rules, run, judge)).filter((p): p is Promise<void> => p !== null);
    saveStatus(currentStatus(settings.mode, new Date()));
    return pending;
  } catch (err) {
    log("supervisor.error", { error: errorMessage(err) });
    return [];
  } finally {
    ticking = false;
  }
}

async function askReviewer(rules: Rules, reviewer: ReviewFn, input: Parameters<ReviewFn>[1]): Promise<ReviewResult> {
  try {
    return await reviewer(rules.supervisor.review, input);
  } catch (err) {
    return { reply: null, costUsd: 0, problem: errorMessage(err) };
  }
}

async function reviewOne(rules: Rules, run: string, reviewer: ReviewFn): Promise<void> {
  const facts = runFacts(run);
  if (!facts) return finishReview(run, { reply: null, costUsd: 0, problem: "the run record is missing" });
  const known = lessonsForScopes([...splitRepos(facts.repo), GLOBAL_LESSONS]);
  const mode = rules.supervisor.mode;
  log("supervisor.review_start", { run, ticket: facts.ticket });
  addUse(mode, "review", 1, 0);
  const result = await askReviewer(rules, reviewer, { run: facts, task: reviewTask(run), known });
  addUse(mode, "review", 0, result.costUsd);
  finishReview(run, result);
  const learned = (result.reply?.lessons ?? []).map((l) => learn(run, lessonScope(facts, l.scope), l, known));
  log("supervisor.review", { run, ticket: facts.ticket, verdict: result.reply?.verdict ?? null, lessons: learned.map((l) => l.id), costUsd: result.costUsd, problem: result.problem ?? null });
}

function reviewAllowed(rules: Rules): boolean {
  const settings = rules.supervisor.review;
  if (rules.supervisor.mode === "off" || !settings.enabled) return false;
  return currentStatus(rules.supervisor.mode, new Date()).reviewCalls < settings.maxPerDay;
}

export async function reviewNext(rules: Rules, reviewer: ReviewFn = runReview): Promise<boolean> {
  if (reviewing) return false;
  reviewing = true;
  try {
    if (!reviewAllowed(rules)) return false;
    backfillReviews(rules.supervisor.review.lookbackHours);
    const run = nextPendingReview();
    if (!run) return false;
    await reviewOne(rules, run, reviewer);
    return true;
  } catch (err) {
    log("supervisor.review_error", { error: errorMessage(err) });
    return false;
  } finally {
    reviewing = false;
  }
}

export async function drainReviews(rules: Rules, reviewer: ReviewFn = runReview): Promise<void> {
  let more = true;
  while (more) more = await reviewNext(rules, reviewer);
}

export function startSupervisor(rules: () => Rules): () => void {
  const seconds = rules().supervisor.checkSeconds;
  const timer = setInterval(() => {
    void tick(rules());
    void reviewNext(rules());
  }, seconds * 1000);
  timer.unref();
  log("supervisor.start", { mode: rules().supervisor.mode, everySeconds: seconds });
  return () => clearInterval(timer);
}

export function resetSupervisor(): void {
  watches.clear();
  ticking = false;
  reviewing = false;
}
