import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { workerOwner } from "./claim.js";
import type { Context } from "./context.js";
import { halt, readControl } from "./control.js";
import { withCheckSpend } from "./ticket-check-store.js";
import { capReason, failuresInRow, usageToday } from "./guardrails.js";
import { clip, errorMessage, log } from "./log.js";
import { currentRun, runScope, type RunScope } from "./run-context.js";
import { db } from "./db.js";
import { queueReview } from "./supervisor/review.js";

export type RunKind = "ticket" | "fix" | "chat" | "staging";
export type RunStatus = "running" | "review" | "done" | "failed" | "stopped" | "question";

export interface RunMeta {
  kind: RunKind;
  ticket: string;
  repo: string;
  pr: string | null;
  reason?: string;
  parent?: string | null;
}

export interface RunRecord extends RunMeta {
  id: string;
  owner: string;
  pid: number;
  startedAt: string;
  endedAt: string | null;
  status: RunStatus;
  costUsd: number;
  detail: string;
  reason: string;
  heartbeat?: string | null;
}

export interface RunOutcome {
  status: Exclude<RunStatus, "running">;
  detail: string;
  pr?: string | null;
}

export class StopError extends Error {
  constructor(
    message: string,
    readonly costUsd = 0,
  ) {
    super(message);
    this.name = "StopError";
  }
}

const active = new Map<string, RunScope>();
const finishListeners = new Set<() => void>();

export function onRunFinish(listener: () => void): () => void {
  finishListeners.add(listener);
  return () => finishListeners.delete(listener);
}

function notifyRunFinished(): void {
  for (const listener of finishListeners) {
    try {
      listener();
    } catch (err) {
      log("runs.listener_error", { error: errorMessage(err) });
    }
  }
}

const UPSERT = `insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, heartbeat, parent)
values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
on conflict(id) do update set pr = excluded.pr, ended_at = excluded.ended_at, status = excluded.status, cost_usd = excluded.cost_usd, detail = excluded.detail`;

export function activeRuns(): number {
  return active.size;
}

export function activeTickets(): Set<string> {
  const out = new Set<string>();
  for (const scope of active.values()) out.add(scope.ticket.trim().toUpperCase());
  return out;
}

const reserved = new Set<string>();

export function reserveTicket(ticket: string): () => void {
  const key = ticket.trim().toUpperCase();
  reserved.add(key);
  return () => reserved.delete(key);
}

export function reservedNotStarted(): number {
  const live = activeTickets();
  let count = 0;
  for (const key of reserved) if (!live.has(key)) count += 1;
  return count;
}

export interface WaitingRun extends RunMeta {
  since: string;
  canCancel: boolean;
}

interface Waiter extends WaitingRun {
  cancel: AbortController;
}

const waiting: Waiter[] = [];

export function waitingRuns(): WaitingRun[] {
  return waiting.map(({ cancel: _cancel, ...run }) => run);
}

export function busySlots(): number {
  const othersWaiting = waiting.filter((w) => w.kind !== "ticket").length;
  return active.size + reservedNotStarted() + othersWaiting;
}

export function cancelWaiting(ticket: string): boolean {
  const key = ticket.trim().toUpperCase();
  const found = waiting.find((w) => w.canCancel && w.ticket.toUpperCase() === key);
  if (!found) return false;
  found.cancel.abort();
  leaveLine(found);
  log("run.wait_cancelled", { kind: found.kind, ticket: found.ticket });
  return true;
}

function leaveLine(waiter: Waiter): void {
  const at = waiting.indexOf(waiter);
  if (at >= 0) waiting.splice(at, 1);
}

function isWaitingToWork(key: string): boolean {
  return waiting.some((w) => w.kind !== "staging" && w.ticket.toUpperCase() === key);
}

export function isTicketActive(ticket: string): boolean {
  const key = ticket.trim().toUpperCase();
  return reserved.has(key) || activeTickets().has(key) || isWaitingToWork(key);
}

export function saveRun(r: RunRecord): void {
  db().prepare(UPSERT).run(r.id, r.kind, r.ticket, r.repo, r.pr, r.owner, r.pid, r.startedAt, r.endedAt, r.status, r.costUsd, r.detail, r.reason, r.startedAt, r.parent ?? null);
}

function save(record: RunRecord): void {
  try {
    saveRun(record);
  } catch (err) {
    log("runs.write_error", { error: errorMessage(err) });
  }
}

interface RunRow {
  id: string;
  kind: RunKind;
  ticket: string;
  repo: string;
  pr: string | null;
  owner: string;
  pid: number;
  started_at: string;
  ended_at: string | null;
  status: RunStatus;
  cost_usd: number;
  detail: string;
  reason: string | null;
  heartbeat: string | null;
  parent: string | null;
}

function fromRow(row: RunRow): RunRecord {
  return {
    id: row.id,
    kind: row.kind,
    ticket: row.ticket,
    repo: row.repo,
    pr: row.pr,
    owner: row.owner,
    pid: row.pid,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    status: row.status,
    costUsd: row.cost_usd,
    detail: row.detail,
    reason: row.reason ?? "",
    heartbeat: row.heartbeat ?? null,
    parent: row.parent ?? null,
  };
}

export function loadRuns(limit = 1000): RunRecord[] {
  const rows = db().prepare("select * from runs order by started_at desc, rowid desc limit ?").all(limit) as unknown as RunRow[];
  return rows.map(fromRow);
}

export function lastFixRun(pr: string): RunRecord | null {
  const row = db().prepare("select * from runs where kind = 'fix' and pr = ? order by started_at desc, rowid desc limit 1").get(pr) as unknown as RunRow | undefined;
  return row ? fromRow(row) : null;
}

export function ticketRunFor(ticket: string, pr: string): RunRecord | null {
  const rows = db().prepare("select * from runs where kind = 'ticket' and ticket = ? and pr is not null order by started_at desc, rowid desc limit 20").all(ticket) as unknown as RunRow[];
  const row = rows.find((r) => (r.pr ?? "").split(" ").includes(pr));
  return row ? fromRow(row) : null;
}

export function roundsOf(parent: string): RunRecord[] {
  const rows = db().prepare("select * from runs where parent = ? order by started_at, rowid").all(parent) as unknown as RunRow[];
  return rows.map(fromRow);
}

export function runsInReview(): RunRecord[] {
  const rows = db().prepare("select * from runs where status = 'review' order by started_at").all() as unknown as RunRow[];
  return rows.map(fromRow);
}

export function pullsOpenedHere(): Set<string> {
  const rows = db().prepare("select distinct pr from runs where kind in ('ticket', 'chat') and pr is not null and pr != ''").all() as { pr: string }[];
  return new Set(rows.flatMap((r) => r.pr.split(" ")).filter((url) => url.length > 0));
}

export function runsTrackingPrs(limit = 100): RunRecord[] {
  const rows = db()
    .prepare("select * from runs where parent is null and pr is not null and pr != '' and status in ('review', 'done') order by started_at desc limit ?")
    .all(limit) as unknown as RunRow[];
  return rows.map(fromRow);
}

export function endReview(id: string, status: "done" | "stopped", detail: string): void {
  db().prepare("update runs set status = ?, detail = ? where id = ? and status = 'review'").run(status, clip(detail, 500), id);
}

export function updateRunReview(id: string, status: "done" | "stopped", detail: string): void {
  db().prepare("update runs set status = ?, detail = ? where id = ? and status in ('review', 'done')").run(status, clip(detail, 500), id);
}

export function reopenReview(id: string, detail: string): void {
  db().prepare("update runs set status = 'review', detail = ? where id = ? and status = 'done'").run(clip(detail, 500), id);
}

export function promoteRunToReview(id: string, pr: string, detail: string, repo?: string): void {
  if (repo) {
    db()
      .prepare("update runs set status = 'review', pr = ?, detail = ?, repo = ? where id = ? and status in ('failed', 'stopped', 'review', 'done', 'question')")
      .run(pr, clip(detail, 500), repo, id);
    return;
  }
  db()
    .prepare("update runs set status = 'review', pr = ?, detail = ? where id = ? and status in ('failed', 'stopped', 'review', 'done', 'question')")
    .run(pr, clip(detail, 500), id);
}

export function closeSupersededQuestionRuns(): number {
  const rows = db()
    .prepare(
      `select p.id as parent_id, p.pr as parent_pr, c.pr as child_pr
       from runs p
       join runs c on c.parent = p.id
       where p.status = 'question' and c.status = 'done' and c.pr is not null and c.pr != ''
       order by c.started_at desc, c.rowid desc`,
    )
    .all() as Array<{ parent_id: string; parent_pr: string | null; child_pr: string }>;
  const seen = new Set<string>();
  const now = new Date().toISOString();
  for (const r of rows) {
    if (seen.has(r.parent_id)) continue;
    seen.add(r.parent_id);
    const urls = [...new Set([...(r.parent_pr ?? "").split(" "), ...r.child_pr.split(" ")].filter(Boolean))].join(" ");
    promoteRunToReview(r.parent_id, urls, "PR opened (rework)");
    db()
      .prepare(
        "update questions set status = 'answered', answer = coalesce(answer, 'Resolved via rework PR'), answered_at = coalesce(answered_at, ?), answered_by = coalesce(answered_by, 'foreman'), via = coalesce(via, 'dashboard') where run = ? and status = 'open'",
      )
      .run(now, r.parent_id);
  }
  return seen.size;
}

export type ManualRunStatus = "done" | "review" | "stopped" | "failed";

export function setRunStatus(id: string, status: ManualRunStatus, detail?: string): RunRecord | null {
  const now = new Date().toISOString();
  if (detail !== undefined && detail.trim().length > 0) {
    db()
      .prepare("update runs set status = ?, detail = ?, ended_at = coalesce(ended_at, ?) where id = ? and status != 'running'")
      .run(status, clip(detail.trim(), 500), now, id);
  } else {
    db()
      .prepare("update runs set status = ?, ended_at = coalesce(ended_at, ?) where id = ? and status != 'running'")
      .run(status, now, id);
  }
  return findRun(id);
}

export function updateRunRepo(id: string, repo: string): void {
  db().prepare("update runs set repo = ? where id = ?").run(repo, id);
}

export function sumPullCostUsd(prUrl: string, since = ""): number {
  if (!prUrl) return 0;
  try {
    const row = db()
      .prepare("select coalesce(sum(cost_usd), 0) as total from runs where pr is not null and instr(pr, ?) > 0 and started_at >= ?")
      .get(prUrl, since) as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  } catch {
    return 0;
  }
}

export function findRun(id: string): RunRecord | null {
  const row = db().prepare("select * from runs where id = ?").get(id) as unknown as RunRow | undefined;
  return row ? fromRow(row) : null;
}

const AUTO_HALT_BY = "guardrail";

export function stopReason(): string | null {
  const control = readControl();
  const run = currentRun();
  const haltStopsThis = control.halted && (!run || control.by !== AUTO_HALT_BY);
  if (haltStopsThis) return `the worker is halted${control.reason ? ` (${control.reason})` : ""}`;
  if (!run) return null;
  if (run.stopNote) return run.stopNote;
  if (run.abort.signal.aborted || control.stopRuns.includes(run.id)) return "this run was stopped from the dashboard";
  return null;
}

export function checkpoint(costUsd = 0): void {
  const reason = stopReason();
  if (reason) throw new StopError(reason, costUsd);
}

export function failure(err: unknown): RunOutcome {
  if (err instanceof StopError) return { status: "stopped", detail: err.message };
  if (currentRun()?.abort.signal.aborted) return { status: "stopped", detail: stopReason() ?? "stopped" };
  return { status: "failed", detail: errorMessage(err) };
}

export function guardrailBlock(ctx: Context, now = new Date()): string | null {
  try {
    return capReason(ctx.rules.guardrails, withCheckSpend(usageToday(loadRuns(), now)));
  } catch (err) {
    return `the run ledger could not be read: ${errorMessage(err)}`;
  }
}

async function settle(work: () => Promise<RunOutcome>): Promise<RunOutcome> {
  try {
    return await work();
  } catch (err) {
    return failure(err);
  }
}

function startRecord(meta: RunMeta, id: string): RunRecord {
  return {
    ...meta,
    id,
    owner: workerOwner(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    endedAt: null,
    status: "running",
    costUsd: 0,
    detail: "",
    reason: meta.reason ?? "",
  };
}

const SLOT_POLL_MS = 2000;

function runLimit(ctx: Context): number {
  return Math.max(1, ctx.rules.limits.maxConcurrentRuns);
}

function mustWaitForSlot(ctx: Context, ahead: number): boolean {
  if (currentRun() || active.size + ahead < runLimit(ctx)) return false;
  return !readControl().halted;
}

async function takeSlot(ctx: Context, meta: RunMeta, scope: RunScope, canCancel: boolean): Promise<boolean> {
  if (!mustWaitForSlot(ctx, waiting.length)) {
    active.set(scope.id, scope);
    return true;
  }
  const waiter: Waiter = { ...meta, since: new Date().toISOString(), canCancel, cancel: new AbortController() };
  waiting.push(waiter);
  log("run.waiting_for_slot", { kind: meta.kind, ticket: meta.ticket, active: active.size, limit: runLimit(ctx), position: waiting.length });
  const { signal } = waiter.cancel;
  while (!signal.aborted && mustWaitForSlot(ctx, waiting.indexOf(waiter))) {
    await sleep(SLOT_POLL_MS, undefined, { signal }).catch(() => undefined);
  }
  leaveLine(waiter);
  if (signal.aborted) return false;
  active.set(scope.id, scope);
  return true;
}

export const CANCELLED_BEFORE_START = "cancelled before it started";

export async function withRun(ctx: Context, meta: RunMeta, work: () => Promise<RunOutcome>, opts: { canCancel?: boolean } = {}): Promise<RunOutcome> {
  const scope: RunScope = { id: randomUUID().slice(0, 8), ticket: meta.ticket, abort: new AbortController(), costUsd: 0 };
  if (!(await takeSlot(ctx, meta, scope, opts.canCancel ?? false))) {
    notifyRunFinished();
    return { status: "stopped", detail: CANCELLED_BEFORE_START };
  }
  const record = startRecord(meta, scope.id);
  save(record);
  const outcome = await runScope.run(scope, async () => {
    log("run.start", { kind: meta.kind, ticket: meta.ticket, repo: meta.repo, reason: meta.reason ?? "" });
    return settle(work);
  });
  active.delete(scope.id);
  const ended: RunRecord = {
    ...record,
    status: outcome.status,
    detail: clip(outcome.detail, 500),
    pr: outcome.pr ?? record.pr,
    costUsd: Math.round(scope.costUsd * 10_000) / 10_000,
    endedAt: new Date().toISOString(),
  };
  save(ended);
  runScope.run(scope, () => log("run.end", { status: ended.status, costUsd: ended.costUsd, detail: ended.detail }));
  queueReviewSafely(scope);
  if (ended.status === "failed" && ended.kind !== "staging" && ended.kind !== "chat") await autoHalt(ctx, ended);
  notifyRunFinished();
  return outcome;
}

function queueReviewSafely(scope: RunScope): void {
  try {
    queueReview(scope.id, scope.task ?? null);
  } catch (err) {
    log("supervisor.review_error", { run: scope.id, error: errorMessage(err) });
  }
}

async function autoHalt(ctx: Context, last: RunRecord): Promise<void> {
  const limit = ctx.rules.guardrails.haltAfterFailures;
  if (limit === 0 || readControl().halted) return;
  const count = failuresInRow(loadRuns());
  if (count < limit) return;
  const reason = `${count} runs failed in a row, the last one: ${clip(last.detail, 160)}`;
  halt(reason, AUTO_HALT_BY);
  log("guard.auto_halt", { reason });
  await ctx.notify.send({
    kind: "halted",
    ticket: last.ticket,
    ticketId: null,
    title: "Foreman halted itself",
    url: "",
    detail: `${reason}. Resume from the dashboard once it is fixed.`,
  });
}

export function abortStopped(): void {
  const control = readControl();
  const haltStopsRuns = control.halted && control.by !== AUTO_HALT_BY;
  for (const [id, scope] of active) {
    if (scope.abort.signal.aborted) continue;
    if (!haltStopsRuns && !control.stopRuns.includes(id)) continue;
    scope.abort.abort();
    runScope.run(scope, () => log("control.stop_ack", { halted: control.halted }));
  }
}

export function liveRuns(): RunScope[] {
  return [...active.values()];
}

function stoppedByPerson(run: RunScope): boolean {
  const control = readControl();
  return control.halted || control.stopRuns.includes(run.id);
}

function liftStop(run: RunScope): string {
  const why = run.stopNote ?? "the supervisor stopped it";
  delete run.stopNote;
  run.startOver = false;
  run.liftedStops = (run.liftedStops ?? 0) + 1;
  run.abort = new AbortController();
  run.taskStartedAt = new Date().toISOString();
  return why;
}

export function takeRestart(): string | null {
  const run = currentRun();
  if (!run?.startOver || run.restarted || stoppedByPerson(run)) return null;
  run.restarted = true;
  return liftStop(run);
}

export function takeStoppedCheck(): string | null {
  const run = currentRun();
  if (!run?.stopNote || stoppedByPerson(run)) return null;
  return liftStop(run);
}

export function stopWithNote(id: string, note: string, startOver = false): boolean {
  const scope = active.get(id);
  if (!scope || scope.abort.signal.aborted) return false;
  scope.stopNote = note;
  scope.startOver = startOver;
  scope.abort.abort();
  runScope.run(scope, () => log("control.stop_ack", { by: "supervisor", note }));
  return true;
}

const HEARTBEAT_MS = 15_000;
const DEAD_AFTER_MS = 60_000;

export function beatLiveRuns(now = new Date()): void {
  const stmt = db().prepare("update runs set heartbeat = ? where id = ? and status = 'running'");
  for (const id of active.keys()) stmt.run(now.toISOString(), id);
}

function safeBeat(): void {
  try {
    beatLiveRuns();
  } catch (err) {
    log("runs.heartbeat_error", { error: errorMessage(err) });
  }
}

export function watchControl(intervalMs = 2000): () => void {
  const timer = setInterval(abortStopped, intervalMs);
  const beat = setInterval(safeBeat, HEARTBEAT_MS);
  const orphans = setInterval(() => {
    try {
      closeOrphanRuns();
    } catch (err) {
      log("runs.orphan_error", { error: errorMessage(err) });
    }
  }, DEAD_AFTER_MS);
  timer.unref();
  beat.unref();
  orphans.unref();
  return () => {
    clearInterval(timer);
    clearInterval(beat);
    clearInterval(orphans);
  };
}

export function isDeadRun(run: RunRecord, now = Date.now()): boolean {
  if (run.status !== "running" || active.has(run.id)) return false;
  if (run.owner === workerOwner() && run.pid !== process.pid && !pidAlive(run.pid)) return true;
  const last = Date.parse(run.heartbeat ?? "");
  return Number.isNaN(last) || now - last > DEAD_AFTER_MS;
}

export function closeDeadRun(run: RunRecord, detail: string, status: RunStatus = "failed"): void {
  save({ ...run, status, endedAt: new Date().toISOString(), detail });
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code === "EPERM";
  }
}

export function closeOrphanRuns(startup = false): void {
  const me = workerOwner();
  for (const run of loadRuns()) {
    const ownedAtBoot = startup && run.status === "running" && !active.has(run.id) && run.owner === me;
    if (ownedAtBoot || isDeadRun(run)) closeDeadRun(run, "the worker process ended before this run finished");
  }
  if (startup) closeSupersededQuestionRuns();
}

const MAX_SEARCH_TERMS = 5;
const MAX_SEARCH_RESULTS = 200;

function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const TERM_MATCH = `(
  r.id like ? escape '\\' or r.ticket like ? escape '\\' or r.repo like ? escape '\\' or coalesce(r.pr, '') like ? escape '\\'
  or r.status like ? escape '\\' or r.kind like ? escape '\\' or r.detail like ? escape '\\'
  or exists (select 1 from journal j where (j.run = r.id or (j.run is null and j.ticket = r.ticket)) and (j.text like ? escape '\\' or j.why like ? escape '\\'))
  or exists (select 1 from questions q where q.run = r.id and (q.text like ? escape '\\' or coalesce(q.answer, '') like ? escape '\\'))
  or exists (select 1 from actions a where a.run = r.id and a.summary like ? escape '\\')
)`;
const TERM_PARAMS = 12;

export function searchRuns(query: string): RunRecord[] {
  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TERMS);
  if (terms.length === 0) return [];
  const where = terms.map(() => TERM_MATCH).join(" and ");
  const params = terms.flatMap((t) => Array<string>(TERM_PARAMS).fill(likeTerm(t)));
  const rows = db()
    .prepare(`select r.* from runs r where ${where} order by r.started_at desc, r.rowid desc limit ?`)
    .all(...params, MAX_SEARCH_RESULTS) as unknown as RunRow[];
  return rows.map(fromRow);
}
