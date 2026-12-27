import { attentionItems } from "./attention.js";
import { auditBlocks } from "./audit.js";
import { latestAudit } from "./audit-store.js";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { addChatMessage } from "./chat-store.js";
import type { Context } from "./context.js";
import { readControl } from "./control.js";
import { ensureRepoDeps } from "./deps.js";
import { hasSeen, markSeen } from "./db.js";
import { holdWork, releaseHold } from "./holds.js";
import type { Mark, Workspace } from "./git.js";
import { botLogin, type CheckRun, type CommitStatus, type IssueComment, type Pull, type PullState, type Review, type Thread } from "./github/client.js";
import type { GateFindings } from "./gates.js";
import { errorMessage, log } from "./log.js";
import { marker, readMarkers } from "./markers.js";
import type { NoticeKind } from "./notifier/notifier.js";
import { recordReviews } from "./approvals.js";
import { addJournal, journalFromResult } from "./journal.js";
import { planToolsFor, routeFixWork, type FixRoute, type PhaseChoice } from "./orchestrator.js";
import { fixPlanPrompt, fixPrompt, type FixPromptContext } from "./prompts.js";
import { fixResultSchema, planResultSchema, readResult, type FixResult, type PlanResult } from "./result.js";
import { contextForTicket, costOf, engineRun, guardFixDiff, runVerify, startBlock, type EngineTaskOverride, type RepoConfig } from "./runner.js";
import { groupRuns } from "./run-groups.js";
import { activeRuns, checkpoint, endReview, isTicketActive, lastFixRun, liveRuns, loadRuns, reopenReview, runsTrackingPrs, StopError, sumPullCostUsd, ticketRunFor, updateRunReview, withRun, type RunOutcome, type RunRecord } from "./runs.js";
import { PULL_URL, syncPrFacts } from "./pr-facts.js";
import { allPrsMerged, closedStatus, factDetails, openPrStatuses, openStatus, prStatuses, prUrls, reviewEnd, savePrStatus, type PrStatus } from "./pr-status.js";
import { formatStagingLinearComment, resolveStagingBaseUrl, runStagingVerification } from "./staging.js";
import { howToTestSteps, qaComment } from "./qa-handoff.js";
import { openOwnPulls, trustedTalk } from "./trust.js";
import type { Ticket } from "./types.js";
import { getTicketInfo, saveTicketInfo } from "./ticket-info.js";
import { syncTicketOwners } from "./ticket-owners.js";
import type { VerifyReport } from "./verify.js";
import { repoFolderName } from "./worktree.js";
import { decideWatch, newWork, roundCap, notifiedKey, reasonsFor, splitThreads, watermark, type CiFailure, type Handled, type NewWork, type PrComment, type PrSnapshot, type WatchState } from "./watch-decision.js";

export interface WatchOptions {
  dry?: boolean;
}

interface Loaded {
  state: WatchState;
  work: NewWork;
  seen: string | null;
  history: RoundHistory;
  snap: PrSnapshot;
  pullState: PullState;
  bots: Set<string>;
  nonBlockingThreads: Thread[];
}

interface CiState {
  failed: CiFailure[];
  pending: boolean;
  finishedApps: string[];
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out"]);
const FAILED_STATES = new Set(["failure", "error"]);
const COMMENT_REVIEW_STATES = new Set(["CHANGES_REQUESTED", "COMMENTED"]);

interface WorkerPull {
  repo: string;
  pull: Pull;
  ticket: string;
}

function ticketOf(pull: Pull): string | null {
  return readMarkers(pull.body).find((m) => m.ticket)?.ticket ?? null;
}

async function repoPulls(ctx: Context, repo: string): Promise<WorkerPull[]> {
  const found: WorkerPull[] = [];
  for (const pull of await openOwnPulls(ctx.github, repo)) {
    const ticket = ticketOf(pull);
    if (ticket) found.push({ repo, pull, ticket });
  }
  return found;
}

async function workerPulls(ctx: Context): Promise<WorkerPull[]> {
  const found: WorkerPull[] = [];
  const failures: unknown[] = [];
  for (const repo of ctx.config.repos) {
    try {
      found.push(...(await repoPulls(ctx, repo.github)));
    } catch (err) {
      failures.push(err);
      log("watcher.repo_error", { repo: repo.github, error: errorMessage(err) });
    }
  }
  if (failures.length > 0 && failures.length === ctx.config.repos.length) throw failures[0];
  return found;
}

function sumCost(markers: Record<string, string>[]): number {
  return markers.reduce((sum, m) => sum + (Number(m.cost) || 0), 0);
}

function fromForeman(body: string): boolean {
  return readMarkers(body).length > 0 || body.trimStart().startsWith("foreman:");
}

export function prComments(comments: IssueComment[], reviews: Review[]): PrComment[] {
  const issue = comments
    .filter((c) => !c.isBot && c.body.trim().length > 0 && !fromForeman(c.body))
    .map((c) => ({ author: c.login, body: c.body, url: c.url, at: c.createdAt }));
  const bodies = reviews
    .filter((r) => {
      if (r.body.trim().length === 0 || r.submittedAt.length === 0 || fromForeman(r.body)) return false;
      if (!r.isBot) return COMMENT_REVIEW_STATES.has(r.state);
      return r.state === "CHANGES_REQUESTED";
    })
    .map((r) => ({ author: r.login, body: r.body, url: r.url, at: r.submittedAt }));
  return [...issue, ...bodies];
}

function checkFailures(runs: CheckRun[]): CiFailure[] {
  return runs.filter((r) => r.status === "completed" && FAILED_CONCLUSIONS.has(r.conclusion ?? "")).map((r) => ({ name: r.name, url: r.url, summary: r.summary, checkRunId: r.id, jobId: r.jobId }));
}

function statusFailures(statuses: CommitStatus[]): CiFailure[] {
  return statuses.filter((s) => FAILED_STATES.has(s.state)).map((s) => ({ name: s.context, url: s.url, summary: s.description, checkRunId: null, jobId: null }));
}

async function baseFailureNames(ctx: Context, wp: WorkerPull): Promise<Set<string>> {
  const base = wp.pull.baseRef || ctx.rules.pr.baseBranch;
  try {
    const [runs, statuses] = await Promise.all([ctx.github.checkRuns(wp.repo, base), ctx.github.statuses(wp.repo, base)]);
    return new Set([...checkFailures(runs), ...statusFailures(statuses)].map((f) => f.name));
  } catch (err) {
    log("watcher.base_ci_error", { pr: wp.pull.url, base, error: errorMessage(err) });
    return new Set();
  }
}

async function markBaseFailures(ctx: Context, wp: WorkerPull, failed: CiFailure[]): Promise<CiFailure[]> {
  if (failed.length === 0) return failed;
  const onBase = await baseFailureNames(ctx, wp);
  return failed.map((f) => (onBase.has(f.name) ? { ...f, onBase: true } : f));
}

async function loadCi(ctx: Context, wp: WorkerPull): Promise<CiState> {
  try {
    const [runs, statuses] = await Promise.all([ctx.github.checkRuns(wp.repo, wp.pull.headSha), ctx.github.statuses(wp.repo, wp.pull.headSha)]);
    const pending = runs.some((r) => r.status !== "completed") || statuses.some((s) => s.state === "pending");
    const finishedApps = runs.filter((r) => r.status === "completed").map((r) => r.app);
    const failed = await markBaseFailures(ctx, wp, [...checkFailures(runs), ...statusFailures(statuses)]);
    return { failed, pending, finishedApps };
  } catch (err) {
    log("watcher.ci_error", { pr: wp.pull.url, error: errorMessage(err) });
    return { failed: [], pending: false, finishedApps: [] };
  }
}

interface RoundHistory {
  handled: Handled;
  lastAt: string | null;
  failedRound: string | null;
  failedCount: number;
  summaries: string[];
}

function roundMarker(c: IssueComment): Record<string, string> | null {
  return readMarkers(c.body).find((m) => m.round) ?? null;
}

function roundHistory(comments: IssueComment[]): RoundHistory {
  const rounds = comments.filter((c) => roundMarker(c) !== null);
  const done = rounds.filter((c) => !roundMarker(c)?.failed).at(-1);
  const last = rounds.at(-1);
  const m = done ? roundMarker(done) : null;
  const lastMarker = last ? roundMarker(last) : null;
  const failedCount = rounds.filter((c) => Boolean(roundMarker(c)?.failed)).length;
  const summaries = rounds.map((c) => {
    const rm = roundMarker(c);
    const num = rm?.round ?? "?";
    const status = rm?.failed ? "FAILED" : "pushed";
    const text = c.body.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim().slice(0, 320);
    return `Round ${num} (${status}): ${text}`;
  });
  return {
    handled: { seenAt: done ? (m?.seen ?? done.createdAt) : null, ciSha: m?.ci ?? null, conflictSha: m?.conflict ?? null, ciTried: rounds.some((c) => Boolean(roundMarker(c)?.ci)) },
    lastAt: last?.createdAt ?? null,
    failedRound: lastMarker?.failed ? (lastMarker.round ?? null) : null,
    failedCount,
    summaries,
  };
}

async function resolveOutdatedThreads(ctx: Context, threads: Thread[], seenAt: string | null): Promise<Thread[]> {
  if (!seenAt) return threads;
  const seenMs = Date.parse(seenAt);
  const kept: Thread[] = [];
  for (const t of threads) {
    const staleBot = Boolean(t.id && t.isOutdated && t.lastIsBot && Date.parse(t.createdAt) <= seenMs);
    if (!staleBot || !t.id) {
      kept.push(t);
      continue;
    }
    try {
      await ctx.github.replyThread(t.id, "Resolved: code was updated in an earlier fix round.");
      await ctx.github.resolveThread(t.id);
      log("watcher.thread_resolved_outdated", { thread: t.id, path: t.path });
    } catch (err) {
      log("watcher.thread_reply_error", { thread: t.id, error: errorMessage(err) });
      kept.push(t);
    }
  }
  return kept;
}

async function loadState(ctx: Context, wp: WorkerPull, dry: boolean): Promise<Loaded> {
  const { repo, pull } = wp;
  const bots = new Set(ctx.rules.review.botLogins.map(botLogin));
  const [allReviews, allComments, allThreads, headDate, pullState] = await Promise.all([
    ctx.github.reviews(repo, pull.number),
    ctx.github.comments(repo, pull.number),
    ctx.github.unresolvedThreads(repo, pull.number),
    ctx.github.commitDate(repo, pull.headSha),
    ctx.github.pullState(repo, pull.number),
  ]);
  const { reviews, comments, threads: rawThreads } = await trustedTalk(ctx.github, repo, { reviews: allReviews, comments: allComments, threads: allThreads });
  const history = roundHistory(comments);
  const handled = history.handled;
  const { blocking, nonBlocking } = splitThreads(rawThreads, ctx.rules.review.ignoreNonBlocking);
  const threads = dry ? blocking : await resolveOutdatedThreads(ctx, blocking, handled.seenAt);
  const ci = await loadCi(ctx, wp);
  if (!dry) recordReviews(wp.ticket, pull.url, reviews, bots);
  const commentMarkers = comments.flatMap((c) => readMarkers(c.body));
  const roundMarkers = commentMarkers.filter((m) => m.round);
  const conflictBase = pullState.mergeState === "DIRTY" ? (pull.baseRef || ctx.rules.pr.baseBranch) : null;
  const snap: PrSnapshot = { threads, comments: prComments(comments, reviews), failed: ci.failed, ciPending: ci.pending, conflictBase };
  const work = newWork(snap, handled, pull.headSha);
  const activeChangers = new Set(pullState.changesBy.map(botLogin));
  const openChangeRequests = reviews.filter(
    (r) => r.state === "CHANGES_REQUESTED" && r.commitId === pull.headSha && r.body.trim().length > 0 && activeChangers.has(botLogin(r.login)),
  ).length;
  const state: WatchState = {
    headSha: pull.headSha,
    reviewedHead: reviews.some((r) => bots.has(botLogin(r.login)) && r.commitId === pull.headSha) || ci.finishedApps.some((a) => bots.has(botLogin(a))),
    headAgeHours: (Date.now() - headDate.getTime()) / 3_600_000,
    ciPending: ci.pending,
    open: threads.length + ci.failed.length + openChangeRequests + (conflictBase ? 1 : 0),
    reasons: reasonsFor(work, handled.seenAt, pull.headSha),
    rounds: roundMarkers.length,
    spentUsd: Math.max(sumPullCostUsd(pull.url), sumCost(readMarkers(pull.body)) + sumCost(roundMarkers)),
    notified: new Set(commentMarkers.filter((m) => m.notified && m.sha).map((m) => notifiedKey(m.notified ?? "", m.sha ?? ""))),
    failingOnBase: ci.failed.filter((f) => f.onBase).map((f) => f.name),
    hasConflict: Boolean(conflictBase),
    conflictRounds: roundMarkers.filter((m) => m.conflict).length,
  };
  return { state, work, seen: watermark(snap), history, snap, pullState, bots, nonBlockingThreads: nonBlocking };
}

async function ticketId(ctx: Context, identifier: string): Promise<string | null> {
  return ctx.tracker.getTicket(identifier).then((t) => t.id).catch(() => null);
}

function baseFailureNote(names: string[]): string {
  if (names.length === 0) return "";
  return ` These checks also fail on the base branch: ${names.join(", ")}.`;
}

function githubHandoffText(kind: NoticeKind, state: WatchState): string {
  const openLabel = `${state.open} open item${state.open === 1 ? "" : "s"} remaining`;
  if (kind === "cost-cap-reached" || kind === "fix-cap-reached") {
    const roundsLabel = `${state.rounds} update round${state.rounds === 1 ? "" : "s"}`;
    return `Paused further updates after ${roundsLabel} (${openLabel}). Needs manual review.${baseFailureNote(state.failingOnBase ?? [])}`;
  }
  return `Needs manual review (${openLabel}).${baseFailureNote(state.failingOnBase ?? [])}`;
}

async function notifyPull(ctx: Context, wp: WorkerPull, kind: NoticeKind, state: WatchState): Promise<void> {
  const roundsLabel = `${state.rounds} review round${state.rounds === 1 ? "" : "s"}`;
  const openLabel = `${state.open} open item${state.open === 1 ? "" : "s"}`;
  const notifyDetail = `${roundsLabel}, ${openLabel} remaining`;
  await ctx.notify.send({ kind, ticket: wp.ticket, ticketId: await ticketId(ctx, wp.ticket), title: wp.pull.title, url: wp.pull.url, detail: notifyDetail });
  const ghText = githubHandoffText(kind, state);
  await ctx.github.addComment(wp.repo, wp.pull.number, `${ghText}\n\n${marker({ notified: kind, sha: state.headSha })}`);
}

function numbered(title: string, items: string[]): string {
  if (items.length === 0) return "";
  return `${title}\n${items.map((item, i) => `${i + 1}. ${item}`).join("\n")}`;
}

interface FixJob {
  round: number;
  reasons: string[];
  work: NewWork;
  mergeBaseSha?: string;
  seen: string | null;
  failedRounds: number;
  priorRounds: string[];
}

function handledFields(job: FixJob, start: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (job.seen) out.seen = job.seen;
  if (job.work.failed.length > 0) out.ci = start;
  if (job.work.conflictBase) out.conflict = start;
  return out;
}

function roundComment(job: FixJob, result: FixResult, _costUsd: number, sha: string, start: string, note: string, failed = false): string {
  const mark = failed
    ? marker({ round: job.round, sha, failed: 1 })
    : marker({ round: job.round, sha, ...handledFields(job, start) });
  const shortSha = sha ? sha.slice(0, 7) : "";
  const heading = failed
    ? "Could not push follow-up changes."
    : shortSha
      ? `Updated in \`${shortSha}\`.`
      : "Follow-up update complete.";
  const parts = [
    heading,
    note,
    numbered("Changes:", result.fixed),
    numbered("Left as is:", result.skipped),
    numbered("Checks:", result.tests),
    mark,
  ];
  return parts.filter((p) => p.length > 0).join("\n\n");
}

function failedRoundComment(round: number, reason: string, _costUsd: number, sha: string): string {
  return `Follow-up update could not complete: ${reason}\n\n${marker({ round, sha, failed: 1 })}`;
}

function holdNote(report: VerifyReport, gates: GateFindings): string {
  const parts: string[] = [];
  if (report.failures.length > 0) {
    const failed = report.failures.map((f) => `\`${f.command}\``).join(", ");
    parts.push(`Not pushed because checks failed (${failed}).`);
  }
  if (gates.fix.length > 0) {
    parts.push(`Not pushed because required checks did not pass (${gates.fix.slice(0, 5).join("; ")}).`);
  }
  return parts.join("\n");
}

function threadReplyBody(explicit: FixResult["threadReplies"][number] | undefined, short: string | null): string {
  if (!explicit) return short ? `Addressed in ${short}.` : "Already addressed in current code.";
  if (explicit.action === "fixed") return short ? `Fixed in ${short}: ${explicit.reply}` : `Already addressed: ${explicit.reply}`;
  return explicit.reply;
}

async function replyToThreads(ctx: Context, threads: Thread[], result: FixResult, sha: string | null): Promise<void> {
  const short = sha ? sha.slice(0, 7) : null;
  const byIndex = new Map(result.threadReplies.map((r) => [r.n, r]));
  const autoResolveAll = Boolean(short && result.threadReplies.length === 0 && result.fixed.length > 0 && result.skipped.length === 0);
  for (let i = 0; i < threads.length; i++) {
    const t = threads[i];
    if (!t?.id) continue;
    const explicit = byIndex.get(i + 1);
    if (!explicit && !autoResolveAll) continue;
    const isFixed = explicit ? explicit.action === "fixed" : true;
    const body = threadReplyBody(explicit, short);
    try {
      await ctx.github.replyThread(t.id, body);
      if (isFixed) await ctx.github.resolveThread(t.id);
    } catch (err) {
      log("watcher.thread_reply_error", { thread: t.id, error: errorMessage(err) });
    }
  }
}

function repoConfig(ctx: Context, github: string): RepoConfig | null {
  return ctx.config.repos.find((r) => r.github === github) ?? null;
}

async function checkFix(ctx: Context, wp: WorkerPull, ws: Workspace): Promise<VerifyReport> {
  const repo = repoConfig(ctx, wp.repo);
  if (!repo) return { commands: [], failures: [] };
  return runVerify(ws, repo);
}

async function ciDetail(ctx: Context, wp: WorkerPull, f: CiFailure): Promise<CiFailure> {
  const parts = [f.summary];
  if (f.checkRunId !== null) parts.push(...(await ctx.github.checkAnnotations(wp.repo, f.checkRunId).catch(() => [])));
  if (f.jobId !== null) parts.push(await ctx.github.jobLogTail(wp.repo, f.jobId).catch(() => ""));
  return { ...f, summary: parts.filter((p) => p.length > 0).join("\n\n") };
}

async function withCiDetail(ctx: Context, wp: WorkerPull, work: NewWork): Promise<NewWork> {
  const failed = await Promise.all(work.failed.map((f) => ciDetail(ctx, wp, f)));
  return { ...work, failed };
}

interface FixCommit extends Mark {
  committed: boolean;
  diffBase: string;
}

async function commitFix(ctx: Context, wp: WorkerPull, job: FixJob, ws: Workspace, start: string): Promise<FixCommit> {
  if (await ctx.git.isMerging(ws)) {
    const base = job.work.conflictBase;
    const msg = base ? `merge: resolve conflicts with ${base} (${wp.ticket})` : `fix: address review findings round ${job.round} (${wp.ticket})`;
    const committed = await ctx.git.finishMerge(ws, msg);
    return { ws, sha: await ctx.git.head(ws), committed, diffBase: job.mergeBaseSha ?? start };
  }
  const committed = await ctx.git.squashSince(ws, start, `fix: address review findings round ${job.round} (${wp.ticket})`);
  return { ws, sha: await ctx.git.head(ws), committed, diffBase: start };
}

function fixOverride(choice: PhaseChoice, phase: string, allowedTools?: string[]): EngineTaskOverride {
  return {
    model: choice.model,
    fallbackModel: choice.fallbackModel,
    effort: choice.effort,
    phase,
    ...(allowedTools ? { allowedTools, access: "report" } : {}),
  };
}

async function buildFixPromptContext(ctx: Context, wp: WorkerPull, job: FixJob, approachAudit: boolean): Promise<FixPromptContext> {
  const baseBranch = wp.pull.baseRef || ctx.rules.pr.baseBranch;
  let ticketTitle = getTicketInfo(wp.ticket)?.title || wp.pull.title;
  let ticketDescription = "";
  const full = await ctx.tracker.getTicket(wp.ticket).catch(() => null);
  if (full) {
    ticketTitle = full.title || ticketTitle;
    ticketDescription = full.description || "";
  }
  return {
    baseBranch,
    ticketTitle,
    ticketDescription,
    priorRounds: job.priorRounds,
    failedRounds: job.failedRounds,
    approachAudit,
  };
}

async function runFixPlan(
  ctx: Context,
  wp: WorkerPull,
  job: FixJob,
  work: NewWork,
  ws: Workspace,
  route: FixRoute,
  budgetUsd: number,
  fixCtx: FixPromptContext,
): Promise<{ plan: PlanResult | null; costUsd: number }> {
  if (!route.usePlan || !route.plan) return { plan: null, costUsd: 0 };
  const planPath = join(ws.outDir, "plan.json");
  const planCap = route.complexity === "complex" ? 1.5 : 1.0;
  const planBudget = Math.min(planCap, Math.max(0.4, Number((budgetUsd * ctx.rules.orchestrator.planBudgetShare).toFixed(2))));
  const tools = planToolsFor(ctx.rules.engines["claude-code"]?.allowedTools ?? []);
  log("orchestrator.phase", {
    ticket: wp.ticket,
    phase: route.approachAudit ? "fix-approach-audit" : "fix-plan",
    round: job.round,
    model: route.plan.model,
    effort: route.plan.effort,
    complexity: route.complexity,
  });
  let costUsd = 0;
  try {
    const run = await engineRun(ctx, ws, fixPlanPrompt(wp.ticket, work, planPath, job.round, fixCtx), planBudget, fixOverride(route.plan, route.approachAudit ? "fix-audit" : "fix-plan", tools));
    costUsd = run.costUsd;
    const plan = readResult(planPath, planResultSchema);
    if (plan.rootCause.trim()) {
      addJournal({ ticket: wp.ticket, kind: "understanding", text: `Root cause (round ${job.round}): ${plan.rootCause}`, why: plan.purpose, by: "orchestrator", source: "foreman" });
    }
    if (plan.approachVerdict) {
      addJournal({
        ticket: wp.ticket,
        kind: "decision",
        text: `Approach audit (round ${job.round}): ${plan.approachVerdict}`,
        why: plan.approachAuditReason || plan.approachCheck,
        by: "orchestrator",
        source: "foreman",
      });
    }
    return { plan, costUsd };
  } catch (err) {
    if (err instanceof StopError) throw err;
    log("orchestrator.plan_fallback", { ticket: wp.ticket, round: job.round, error: errorMessage(err), fallbackModel: route.execute.model });
    return { plan: null, costUsd: costUsd + costOf(err) };
  }
}

function fixExecutorChoice(route: FixRoute, plan: PlanResult | null): PhaseChoice {
  if (!plan) return { ...route.execute, effort: "high" };
  return route.execute;
}

async function runFixAgent(ctx: Context, wp: WorkerPull, job: FixJob, work: NewWork, ws: Workspace, resultPath: string, budgetUsd: number): Promise<{ costUsd: number; blockedReason: string | null }> {
  if (!ctx.rules.orchestrator.enabled || ctx.engine.name !== "claude-code") {
    const fixCtx = await buildFixPromptContext(ctx, wp, job, job.round >= 2 || job.failedRounds >= 2);
    const run = await engineRun(ctx, ws, fixPrompt(wp.ticket, work, resultPath, job.round, undefined, fixCtx), budgetUsd);
    return { costUsd: run.costUsd, blockedReason: null };
  }
  const route = routeFixWork(work, job.round, ctx.rules, job.failedRounds);
  const fixCtx = await buildFixPromptContext(ctx, wp, job, route.approachAudit);
  const auditTag = route.approachAudit ? " + approach audit" : "";
  const summary = route.plan
    ? `Orchestrator fix round ${job.round} (${route.complexity}${auditTag}): plan with ${route.plan.model} (${route.plan.effort}), execute with ${route.execute.model} (${route.execute.effort})`
    : `Orchestrator fix round ${job.round} (${route.complexity}): execute directly with ${route.execute.model} (${route.execute.effort})`;
  addJournal({ ticket: wp.ticket, kind: "decision", text: summary, why: route.reason, by: "orchestrator", source: "foreman" });

  const planned = await runFixPlan(ctx, wp, job, work, ws, route, budgetUsd, fixCtx);
  if (planned.plan?.approachVerdict === "escalate" || planned.plan?.status === "blocked") {
    const reason = planned.plan.approachAuditReason || planned.plan.blockedReason || "approach audit recommends human decision";
    return { costUsd: planned.costUsd, blockedReason: `approach audit escalated to human: ${reason}` };
  }
  const execChoice = route.usePlan ? fixExecutorChoice(route, planned.plan) : route.execute;
  const remaining = Math.max(0.4, budgetUsd - planned.costUsd);
  log("orchestrator.phase", { ticket: wp.ticket, phase: "fix-execute", round: job.round, model: execChoice.model, effort: execChoice.effort, planned: Boolean(planned.plan) });
  const run = await engineRun(ctx, ws, fixPrompt(wp.ticket, work, resultPath, job.round, planned.plan ?? undefined, fixCtx), remaining, fixOverride(execChoice, "fix-execute"));
  return { costUsd: planned.costUsd + run.costUsd, blockedReason: null };
}

async function applyFix(ctx: Context, wp: WorkerPull, job: FixJob, ws: Workspace, start: string, budgetUsd: number): Promise<string> {
  const resultPath = join(ws.outDir, "result.json");
  const work = await withCiDetail(ctx, wp, job.work);
  const run = await runFixAgent(ctx, wp, job, work, ws, resultPath, budgetUsd);
  if (run.blockedReason !== null) {
    await ctx.git.abortMerge(ws).catch(() => undefined);
    return failedRoundComment(job.round, `agent stopped: ${run.blockedReason}`, run.costUsd, start);
  }
  const result = readResult(resultPath, fixResultSchema);
  journalFromResult(wp.ticket, result);
  if (result.status === "blocked") {
    await ctx.git.abortMerge(ws).catch(() => undefined);
    return failedRoundComment(job.round, `agent stopped: ${result.blockedReason ?? "no reason given"}`, run.costUsd, start);
  }
  const fix = await commitFix(ctx, wp, job, ws, start);
  const { committed } = fix;
  const repoLabel = repoConfig(ctx, wp.repo)?.name ?? wp.repo;
  const gates: GateFindings = committed ? await guardFixDiff(ctx, fix, fix.diffBase, repoLabel) : { fix: [], flag: [] };
  const report = committed ? await checkFix(ctx, wp, ws) : { commands: [], failures: [] };
  const held = committed && (report.failures.length > 0 || gates.fix.length > 0);
  if (held) await ctx.git.resetHard(ws, start).catch(() => undefined);
  const pushed = committed && !held;
  checkpoint();
  if (pushed) await ctx.git.push(ws, wp.pull.headRef, fix.sha);
  const sha = pushed ? fix.sha : start;
  if (!held) await replyToThreads(ctx, job.work.threads, result, pushed ? sha : null);
  log("watcher.round", { pr: wp.pull.url, round: job.round, committed, pushed, held, costUsd: run.costUsd });
  return roundComment(job, result, run.costUsd, sha, start, holdNote(report, gates), held);
}

async function applyCleanMerge(ctx: Context, wp: WorkerPull, job: FixJob, ws: Workspace, start: string): Promise<string> {
  const base = job.work.conflictBase ?? ctx.rules.pr.baseBranch;
  const committed = await ctx.git.finishMerge(ws, `merge: sync with ${base} (${wp.ticket})`);
  const merged = { ws, sha: await ctx.git.head(ws) };
  const repoLabel = repoConfig(ctx, wp.repo)?.name ?? wp.repo;
  const gates: GateFindings = committed ? await guardFixDiff(ctx, merged, job.mergeBaseSha ?? start, repoLabel) : { fix: [], flag: [] };
  const report = committed ? await checkFix(ctx, wp, ws) : { commands: [], failures: [] };
  const held = committed && (report.failures.length > 0 || gates.fix.length > 0);
  if (held) await ctx.git.resetHard(ws, start).catch(() => undefined);
  const pushed = committed && !held;
  checkpoint();
  if (pushed) await ctx.git.push(ws, wp.pull.headRef, merged.sha);
  const sha = pushed ? merged.sha : start;
  const result: FixResult = fixResultSchema.parse({
    status: "done",
    blockedReason: null,
    understanding: `Synced branch with origin/${base} cleanly.`,
    purpose: `Clear merge conflicts with ${base}.`,
    decisions: [],
    fixed: [`Merged origin/${base} with no manual conflict edits needed.`],
    skipped: [],
    threadReplies: [],
    tests: report.commands.filter((c) => !report.failures.some((f) => f.command === c)),
  });
  log("watcher.round", { pr: wp.pull.url, round: job.round, committed, pushed, held, costUsd: 0, cleanMerge: true });
  return roundComment(job, result, 0, sha, start, holdNote(report, gates), held);
}

async function roundBody(ctx: Context, wp: WorkerPull, job: FixJob, ws: Workspace, start: string, budgetUsd: number, cleanMergeOnly: boolean): Promise<{ body: string; outcome: RunOutcome }> {
  try {
    const body = cleanMergeOnly ? await applyCleanMerge(ctx, wp, job, ws, start) : await applyFix(ctx, wp, job, ws, start, budgetUsd);
    return { body, outcome: { status: "done", detail: `review fix round ${job.round}`, pr: wp.pull.url } };
  } catch (err) {
    if (err instanceof StopError) throw err;
    await ctx.git.abortMerge(ws).catch(() => undefined);
    const body = failedRoundComment(job.round, errorMessage(err), costOf(err), start);
    return { body, outcome: { status: "failed", detail: errorMessage(err), pr: wp.pull.url } };
  }
}

async function fixRound(ctx: Context, wp: WorkerPull, job: FixJob, state: WatchState): Promise<RunOutcome> {
  const folder = repoFolderName(wp.repo, repoConfig(ctx, wp.repo)?.name);
  const ws = await ctx.git.createTicketWorkspace(wp.ticket, wp.repo, folder);
  try {
    await ctx.git.checkoutWorktree(ws, wp.repo, wp.pull.headRef);
    const start = await ctx.git.head(ws);
    if (start !== wp.pull.headSha) throw new Error("branch moved while cloning, retry next pass");
    await ensureRepoDeps(ws.repoDir, repoConfig(ctx, wp.repo) ?? {});
    let activeJob = job;
    let cleanMergeOnly = false;
    if (job.work.conflictBase) {
      const mergeBaseSha = await ctx.git.fetchBranch(ws, job.work.conflictBase);
      const merge = await ctx.git.startMerge(ws, job.work.conflictBase, mergeBaseSha);
      activeJob = { ...job, mergeBaseSha, work: { ...job.work, conflictFiles: merge.conflicted } };
      cleanMergeOnly = merge.clean && job.work.threads.length === 0 && job.work.comments.length === 0 && job.work.failed.length === 0;
      log("watcher.merge_started", { pr: wp.pull.url, base: job.work.conflictBase, clean: merge.clean, conflicted: merge.conflicted });
    }
    const budgetUsd = ctx.rules.limits.costCapUsd - state.spentUsd;
    const { body, outcome } = await roundBody(ctx, wp, activeJob, ws, start, budgetUsd, cleanMergeOnly);
    await ctx.github.addComment(wp.repo, wp.pull.number, body);
    return outcome;
  } finally {
    await ctx.git.abortMerge(ws).catch(() => undefined);
    await ctx.git.cleanup(ws);
  }
}

function retryNote(wp: WorkerPull, history: RoundHistory): string | null {
  if (history.failedRound !== null) return `Retry: fix round ${history.failedRound} failed, so its items are tried again`;
  const lastRoundAt = history.lastAt;
  const prev = lastFixRun(wp.pull.url);
  if (!prev || liveRuns().some((r) => r.id === prev.id)) return null;
  if (lastRoundAt !== null && Date.parse(prev.startedAt) <= Date.parse(lastRoundAt)) return null;
  const how = prev.status === "running" ? "was cut off" : `ended as ${prev.status}`;
  const why = prev.detail ? `: ${prev.detail}` : "";
  return `Retry: fix run ${prev.id} ${how} before it posted a result${why}`;
}

async function startFix(ctx: Context, wp: WorkerPull, job: FixJob, state: WatchState): Promise<void> {
  if (isTicketActive(wp.ticket)) {
    log("watcher.skip_active", { pr: wp.pull.url, ticket: wp.ticket });
    return;
  }
  if (activeRuns() >= ctx.rules.limits.maxConcurrentRuns) {
    log("watcher.at_capacity", { pr: wp.pull.url, active: activeRuns(), limit: ctx.rules.limits.maxConcurrentRuns });
    return;
  }
  const blocked = startBlock(ctx);
  if (blocked) {
    holdWork(wp.ticket, wp.pull.url, blocked);
    return;
  }
  releaseHold(wp.ticket, wp.pull.url);
  const reason = job.reasons.join("; ");
  log("watcher.trigger", { pr: wp.pull.url, round: job.round, reasons: job.reasons });
  const parentRun = ticketRunFor(wp.ticket, wp.pull.url);
  if (parentRun?.status === "done") reopenReview(parentRun.id, `follow-up round ${job.round} started`);
  const parent = parentRun?.id ?? null;
  await withRun(ctx, { kind: "fix", ticket: wp.ticket, repo: wp.repo, pr: wp.pull.url, reason, parent }, () => fixRound(ctx, wp, job, state));
}

function canPromoteDraft(ctx: Context, ticket: string, pull: PullState, loaded: Loaded): boolean {
  if (!pull.draft || !pull.id || ctx.rules.pr.draft) return false;
  if (auditBlocks(latestAudit(ticket))) return false;
  if (pull.mergeState === "DIRTY" || pull.changesBy.length > 0) return false;
  return loaded.snap.threads.length === 0 && loaded.snap.failed.length === 0 && !loaded.snap.ciPending && loaded.state.reviewedHead;
}

async function watchPull(ctx: Context, wp: WorkerPull, opts: WatchOptions): Promise<void> {
  const tctx = contextForTicket(ctx, wp.ticket);
  const loaded = await loadState(tctx, wp, opts.dry === true);
  const { state } = loaded;
  const action = decideWatch(state, tctx.rules.limits);
  log("watcher.decide", { pr: wp.pull.url, action: action.kind, open: state.open, rounds: state.rounds, reasons: state.reasons, dry: opts.dry === true });
  if (opts.dry) return;
  await recordStatus(tctx, wp, loaded).catch((err: unknown) => log("watcher.status_error", { pr: wp.pull.url, error: errorMessage(err) }));
  if (action.kind === "notify") await notifyPull(tctx, wp, action.notice, state);
  if (action.kind !== "fix") {
    releaseHold(wp.ticket, wp.pull.url);
    return;
  }
  const retry = retryNote(wp, loaded.history);
  const reasons = retry ? [retry, ...action.reasons] : action.reasons;
  await startFix(
    tctx,
    wp,
    {
      round: action.round,
      reasons,
      work: loaded.work,
      seen: loaded.seen,
      failedRounds: loaded.history.failedCount,
      priorRounds: loaded.history.summaries,
    },
    state,
  );
}

function capNote(ctx: Context, state: WatchState): string | null {
  if (state.open === 0) return null;
  const cap = roundCap(state, ctx.rules.limits);
  if (cap.reached) {
    const label = cap.setting === "conflictRounds" ? "Conflict update" : "Fix round";
    return `${label} limit reached (${cap.used}/${cap.max}). Raise limits.${cap.setting} in the Rules tab or finish manually`;
  }
  if (state.spentUsd >= ctx.rules.limits.costCapUsd) {
    return `PR spend cap reached ($${state.spentUsd.toFixed(2)}/$${ctx.rules.limits.costCapUsd.toFixed(2)}). Raise limits.costCapUsd in the Rules tab or finish manually`;
  }
  return null;
}

async function cleanupClosedRepo(ctx: Context, ticket: string, repo: string): Promise<void> {
  const folder = repoFolderName(repo, repoConfig(ctx, repo)?.name);
  await ctx.git.removeTicketRepo(ticket, folder).catch((err: unknown) => log("worktree.cleanup_error", { ticket, repo, error: errorMessage(err) }));
}

async function recordStatus(ctx: Context, wp: WorkerPull, loaded: Loaded): Promise<void> {
  let pull = loaded.pullState;
  if (pull.state !== "OPEN") {
    savePrStatus(closedStatus(wp.pull.url, wp.repo, wp.ticket, pull));
    await cleanupClosedRepo(ctx, wp.ticket, wp.repo);
    return;
  }
  if (canPromoteDraft(ctx, wp.ticket, pull, loaded) && pull.id) {
    try {
      await ctx.github.markPullReady(pull.id);
      pull = { ...pull, draft: false };
      log("watcher.pr_ready", { pr: wp.pull.url, ticket: wp.ticket });
    } catch (err) {
      log("watcher.pr_ready_error", { pr: wp.pull.url, error: errorMessage(err) });
    }
  }
  const { snap, state, work, bots, nonBlockingThreads } = loaded;
  const details = factDetails(snap, pull.changesBy, nonBlockingThreads);
  const cappedReason = capNote(ctx, state);
  const pendingReviewers = new Set(work.comments.map((c) => botLogin(c.author)));
  const facts = { threads: snap.threads.length, failed: snap.failed.map((f) => f.name), ciPending: snap.ciPending, reviewedHead: state.reviewedHead, reviewers: [...bots], bots, pull, details, cappedReason, pendingReviewers };
  savePrStatus(openStatus(wp.pull.url, wp.repo, wp.ticket, facts));
}

const PULL_NUMBER = /(\d+)$/;

function pullRef(url: string): { repo: string; number: number } | null {
  const repo = prStatuses([url])[0]?.repo ?? PULL_URL.exec(url)?.[1];
  const number = Number(PULL_NUMBER.exec(url)?.[1] ?? 0);
  if (!repo || number === 0) return null;
  return { repo, number };
}

async function refreshUnwatched(ctx: Context, url: string, ticket: string): Promise<void> {
  const ref = pullRef(url);
  if (!ref) return;
  const pull = await ctx.github.pullState(ref.repo, ref.number);
  if (pull.state !== "OPEN") {
    savePrStatus(closedStatus(url, ref.repo, ticket, pull));
    await cleanupClosedRepo(ctx, ticket, ref.repo);
  }
}

function qaMoveKey(runId: string): string {
  return `qa-move:${runId}`;
}

function qaHandoffKey(runId: string): string {
  return `qa-handoff:${runId}`;
}

function qaHandoffDoneKey(runId: string): string {
  return `qa-handoff-done:${runId}`;
}

function postStagingKey(run: RunRecord): string {
  const target = (run.pr || run.id).trim();
  return `staging-post:${run.ticket.toUpperCase()}:${target}`;
}

const pendingPostStaging = new Set<string>();

function stagingReposForRun(ctx: Context, run: RunRecord): Array<{ repo: RepoConfig; baseUrl: string }> {
  const tokens = run.repo
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out: Array<{ repo: RepoConfig; baseUrl: string }> = [];
  for (const repo of ctx.config.repos) {
    if (!repo.staging?.enabled || !repo.staging.afterMerge) continue;
    const matches = tokens.includes(repo.name.toLowerCase()) || tokens.includes(repo.github.toLowerCase());
    if (!matches) continue;
    const baseUrl = resolveStagingBaseUrl(repo);
    if (baseUrl) out.push({ repo, baseUrl });
  }
  return out;
}

function schedulePostMergeStaging(ctx: Context, run: RunRecord): void {
  const tctx = contextForTicket(ctx, run.ticket);
  if (!tctx.rules.staging.enabled || !tctx.rules.staging.afterMerge || tctx.engine.name !== "claude-code") return;
  const key = postStagingKey(run);
  const legacyKey = `staging-post:${run.id}`;
  if (hasSeen(key) || hasSeen(legacyKey) || pendingPostStaging.has(key)) return;
  const targets = stagingReposForRun(tctx, run);
  if (targets.length === 0) {
    markSeen(key);
    return;
  }
  pendingPostStaging.add(key);
  const delaySec = tctx.rules.staging.postMergeDelaySeconds;
  log("staging.post_merge_scheduled", { run: run.id, ticket: run.ticket, delaySec, targets: targets.map((t) => `${t.repo.name}@${t.baseUrl}`) });
  void (async () => {
    try {
      if (delaySec > 0) await sleep(delaySec * 1000);
      if (readControl().halted) return;
      const ticket = await tctx.tracker.getTicket(run.ticket);
      markSeen(key);
      for (const { repo, baseUrl } of targets) {
        await withRun(
          tctx,
          { kind: "staging", ticket: run.ticket, repo: repo.github, pr: run.pr, reason: `Post-merge staging check on ${baseUrl}`, parent: run.id },
          async () => {
            const ws = await tctx.git.createWorkspace(repo.github);
            try {
              const base = await tctx.git.baseBranch(repo.github, tctx.rules.pr.baseBranch);
              await tctx.git.checkoutWorktree(ws, repo.github, base, { detach: true });
              const check = await runStagingVerification(tctx, {
                ticket,
                repo,
                ws,
                phase: "after_merge",
                prUrl: run.pr,
                targetUrl: baseUrl,
              });
              addChatMessage({
                ticket: run.ticket,
                run: run.id,
                role: "assistant",
                mode: "staging",
                text: `Post-merge staging verification (${check.status}) on ${baseUrl}:\n${check.summary}`,
                meta: { stagingCheckId: check.id, stagingStatus: check.status, targetUrl: baseUrl, screenshots: check.screenshots },
                costUsd: check.costUsd,
              });
              if (tctx.rules.staging.postMergeCommentLinear && check.status !== "skipped") {
                await tctx.tracker.comment(ticket.id, formatStagingLinearComment(check)).catch((err: unknown) => {
                  log("staging.linear_comment_error", { ticket: run.ticket, error: errorMessage(err) });
                });
              }
              return { status: check.status === "failed" ? "failed" : "done", detail: `staging ${check.status}: ${check.summary}` };
            } finally {
              await tctx.git.removeWorktree(ws.repoDir).catch(() => undefined);
              await tctx.git.cleanup(ws).catch(() => undefined);
            }
          },
        );
      }
    } catch (err) {
      log("staging.post_merge_error", { run: run.id, ticket: run.ticket, error: errorMessage(err) });
    } finally {
      pendingPostStaging.delete(key);
    }
  })();
}

function needsPrRefresh(run: RunRecord, urls: string[], statuses: PrStatus[]): boolean {
  if (run.status === "review") return true;
  if (statuses.length < urls.length) return true;
  return statuses.some((s) => s.state === "open");
}

function preQaStatuses(ctx: Context): Set<string> {
  return new Set([ctx.rules.statuses.done, ctx.rules.statuses.working, ...ctx.rules.pick.statuses].map((s) => s.toLowerCase()));
}

const DEPLOY_WAIT_MS = 3 * 24 * 60 * 60 * 1000;

function sourceStatuses(ctx: Context): Set<string> {
  const deployed = ctx.rules.statuses.deployed;
  return deployed ? new Set([deployed.toLowerCase()]) : preQaStatuses(ctx);
}

function mergedAt(run: RunRecord): number {
  const times = prStatuses(prUrls(run.pr)).map((s) => Date.parse(s.at)).filter((t) => Number.isFinite(t));
  return times.length > 0 ? Math.max(...times) : 0;
}

function waitingForDeploy(ctx: Context, run: RunRecord, current: string): boolean {
  if (!ctx.rules.statuses.deployed || !preQaStatuses(ctx).has(current)) return false;
  return Date.now() - mergedAt(run) < DEPLOY_WAIT_MS;
}

async function moveToQaOnMerge(ctx: Context, run: RunRecord): Promise<void> {
  const target = ctx.rules.statuses.merged;
  if (!target || hasSeen(qaMoveKey(run.id))) return;
  const ticket = await ctx.tracker.getTicket(run.ticket);
  saveTicketInfo(ticket);
  const from = ticket.status;
  const current = from.toLowerCase();
  if (waitingForDeploy(ctx, run, current)) return;
  if (current === target.toLowerCase() || !sourceStatuses(ctx).has(current)) {
    markSeen(qaMoveKey(run.id));
    return;
  }
  await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, target);
  saveTicketInfo(ticket, target);
  markSeen(qaHandoffKey(run.id));
  markSeen(qaMoveKey(run.id));
  log("watcher.moved_to_qa", { run: run.id, ticket: run.ticket, from, to: target });
}

async function assignToCreator(ctx: Context, ticket: Ticket): Promise<boolean> {
  if (!ctx.rules.statuses.handToCreator) return false;
  if (!ticket.creatorId || ticket.creatorId === ticket.assigneeId || !ctx.tracker.setAssignee) return false;
  await ctx.tracker.setAssignee(ticket.id, ticket.creatorId);
  return true;
}

async function qaCommentFor(ctx: Context, run: RunRecord): Promise<string> {
  const urls = prUrls(run.pr);
  const steps: string[] = [];
  for (const url of urls) {
    const ref = pullRef(url);
    if (ref) steps.push(...howToTestSteps(await ctx.github.pullBody(ref.repo, ref.number)));
  }
  return qaComment(ctx.rules.pr.baseBranch, steps, urls, ctx.rules.statuses.handToCreator);
}

async function handOffToOwner(ctx: Context, run: RunRecord): Promise<void> {
  if (!hasSeen(qaHandoffKey(run.id)) || hasSeen(qaHandoffDoneKey(run.id))) return;
  const ticket = await ctx.tracker.getTicket(run.ticket);
  const body = await qaCommentFor(ctx, run);
  const assigned = await assignToCreator(ctx, ticket);
  await ctx.tracker.comment(ticket.id, body);
  markSeen(qaHandoffDoneKey(run.id));
  log("watcher.qa_handoff", { run: run.id, ticket: run.ticket, assigned });
}

async function qaOnMerge(ctx: Context, run: RunRecord): Promise<void> {
  await moveToQaOnMerge(ctx, run);
  await handOffToOwner(ctx, run);
}

async function settleReview(ctx: Context, run: RunRecord, watched: Set<string>, since: string): Promise<void> {
  const urls = prUrls(run.pr);
  if (urls.length === 0) return;
  const before = prStatuses(urls);
  if (needsPrRefresh(run, urls, before)) {
    for (const url of urls.filter((u) => !watched.has(u))) await refreshUnwatched(ctx, url, run.ticket);
    const allStatuses = prStatuses(urls);
    const current = allStatuses.filter((s) => s.state !== "open" || s.at >= since);
    const end = reviewEnd(urls, current);
    if (run.status === "review") {
      if (!end) return;
      endReview(run.id, end.status, end.detail);
      await ctx.git.cleanupTicket(run.ticket).catch((err: unknown) => log("worktree.cleanup_error", { ticket: run.ticket, error: errorMessage(err) }));
      log("watcher.review_end", { run: run.id, ticket: run.ticket, status: end.status, detail: end.detail });
    } else if (end && (end.status !== run.status || end.detail !== run.detail)) {
      updateRunReview(run.id, end.status, end.detail);
      await ctx.git.cleanupTicket(run.ticket).catch((err: unknown) => log("worktree.cleanup_error", { ticket: run.ticket, error: errorMessage(err) }));
      log("watcher.pr_merged", { run: run.id, ticket: run.ticket, status: end.status, detail: end.detail });
    }
    if (allPrsMerged(urls, allStatuses)) {
      await qaOnMerge(ctx, run).catch((err: unknown) => log("watcher.qa_move_error", { run: run.id, ticket: run.ticket, error: errorMessage(err) }));
      schedulePostMergeStaging(ctx, run);
    }
    return;
  }
  if (allPrsMerged(urls, before)) {
    await qaOnMerge(ctx, run).catch((err: unknown) => log("watcher.qa_move_error", { run: run.id, ticket: run.ticket, error: errorMessage(err) }));
    schedulePostMergeStaging(ctx, run);
  }
}

async function syncMissingTicketInfo(ctx: Context, runs: RunRecord[]): Promise<void> {
  const seen = new Set<string>();
  let fetched = 0;
  for (const run of runs) {
    if (fetched >= 8) return;
    if (seen.has(run.ticket)) continue;
    seen.add(run.ticket);
    if (getTicketInfo(run.ticket)) continue;
    fetched++;
    await ctx.tracker
      .getTicket(run.ticket)
      .then((t) => saveTicketInfo(t))
      .catch((err: unknown) => log("watcher.ticket_info_error", { ticket: run.ticket, error: errorMessage(err) }));
  }
}

async function settleReviews(ctx: Context, watched: Set<string>, since: string): Promise<void> {
  const refreshed = new Set<string>(watched);
  const runs = runsTrackingPrs();
  for (const run of runs) {
    await settleReview(ctx, run, refreshed, since).catch((err: unknown) => log("watcher.review_error", { run: run.id, error: errorMessage(err) }));
    for (const url of prUrls(run.pr)) refreshed.add(url);
  }
  for (const stale of openPrStatuses()) {
    if (refreshed.has(stale.pr)) continue;
    refreshed.add(stale.pr);
    await refreshUnwatched(ctx, stale.pr, stale.ticket).catch((err: unknown) => log("watcher.stale_pr_error", { pr: stale.pr, error: errorMessage(err) }));
  }
  await syncMissingTicketInfo(ctx, runs);
}

async function syncOwners(ctx: Context, pulls: WorkerPull[]): Promise<void> {
  const waiting = attentionItems(groupRuns(loadRuns())).flatMap((item) => item.ticket ?? []);
  await syncTicketOwners(ctx.tracker, [...pulls.map((wp) => wp.ticket), ...waiting]);
}

export async function watchAll(ctx: Context, opts: WatchOptions = {}): Promise<void> {
  const since = new Date().toISOString();
  const pulls = await workerPulls(ctx);
  if (!opts.dry) await syncOwners(ctx, pulls).catch((err: unknown) => log("watcher.owner_error", { error: errorMessage(err) }));
  for (const wp of pulls) {
    if (readControl().halted) {
      log("watcher.halted");
      return;
    }
    await watchPull(ctx, wp, opts).catch((err: unknown) => log("watcher.error", { pr: wp.pull.url, error: errorMessage(err) }));
  }
  if (opts.dry) return;
  await settleReviews(ctx, new Set(pulls.map((wp) => wp.pull.url)), since);
  if (readControl().halted) return;
  await syncPrFacts(ctx).catch((err: unknown) => log("analytics.sync_error", { error: errorMessage(err) }));
}
