import { clearStartProblem, noteStartProblem } from "./start-problems.js";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { auditBlocks, auditOf, auditSection, fixedButUnchecked, issuesToFix, mergeReviews, missedAudit, needsFix, unreadFiles, type FinalAudit } from "./audit.js";
import { saveAudit } from "./audit-store.js";
import { listChatMessages } from "./chat-store.js";
import { claim, type Claim } from "./claim.js";
import { crossCheck, type CrossReview } from "./cross-review.js";
import type { ResolvedEffort, WorkerConfig } from "./config.js";
import type { Context } from "./context.js";
import { readControl } from "./control.js";
import { ensureRepoDeps } from "./deps.js";
import type { Reviewer } from "./engine/reviewer.js";
import { execRaw } from "./exec.js";
import { runGates, secretHits, type GateFindings } from "./gates.js";
import { diffProblems, type DiffStat } from "./guardrails.js";
import type { Access } from "./engine/access.js";
import type { EngineResult, EngineTask } from "./engine/engine.js";
import { repoWorkspace, type Mark, type Workspace } from "./git.js";
import { holdWork, releaseHold } from "./holds.js";
import { clip, errorMessage, log } from "./log.js";
import { gaveUpLine, joinRepos, signOff } from "./markers.js";
import { branchName, prTitle, prType } from "./naming.js";
import { buildTicketRoute, fallbackFor, mapsEffort, planToolsFor, resolveExecutorAfterPlan, reviewEffort, routeTicketWork, routeVerifyRetry, type PhaseChoice, type TicketRoute, type TriageResult } from "./orchestrator.js";
import { gatesSection, prBody } from "./pr-body.js";
import { architectFixPrompt, finalReviewPrompt, planPrompt, reviewFixPrompt, reviewGapsPrompt, siblingReviewNote, ticketPrompt, verifyFixPrompt, type CheckFailure, type RepoFolder, type ReviewNote, type TicketPromptExtra } from "./prompts.js";
import { runInstructions } from "./repo-instructions.js";
import { recordOptIn } from "./approvals.js";
import { addJournal, JOURNAL_FILE, journalForTicket, JournalTail, journalFromResult } from "./journal.js";
import { agreedRepos, askQuestion, questionThreads } from "./questions.js";
import { isListed, othersRepos, switchQuestion, switchTargets } from "./repo-switch.js";
import { createEngine } from "./engine/engine.js";
import { createReviewer } from "./engine/reviewer.js";
import { composeRunGuidelines, repoNameFor } from "./guidelines.js";
import { rulesForTicket } from "./rules-file.js";
import { mapGuidelines, prepareMaps, type MapTarget } from "./repo-map.js";
import { recordModelPhase } from "./model-phases.js";
import { addRunCost, currentRun, noteRunTask } from "./run-context.js";
import { checkpoint, failure, guardrailBlock, loadRuns, StopError, takeRestart, takeStoppedCheck, updateRunRepo, withRun, type RunOutcome } from "./runs.js";
import { finalReviewSchema, planResultSchema, readResult, ticketResultSchema, type AgentQuestion, type FinalReviewResult, type FixResult, type PlanResult, type SwitchNote, type TicketResult } from "./result.js";
import { formatStagingPrSection, runStagingVerification } from "./staging.js";
import { finishStagingCheck, type StagingCheckRecord } from "./staging-store.js";
import { saveTicketInfo } from "./ticket-info.js";
import { trustedPulls } from "./trust.js";
import type { Ticket } from "./types.js";
import { verify, type VerifyReport } from "./verify.js";

export type RepoConfig = WorkerConfig["repos"][number];

interface Clone {
  repo: RepoConfig;
  ws: Workspace;
  base: string;
}

interface Checkout extends Clone {
  start: string;
}

interface RepoReport {
  name: string;
  report: VerifyReport;
  gates: GateFindings;
}

const GATES = "Foreman gates";
const NO_GATES: GateFindings = { fix: [], flag: [] };

interface RepoReview {
  name: string;
  review: CrossReview;
}

interface Work {
  result: TicketResult;
  costUsd: number;
  reports: RepoReport[];
  reviews: RepoReview[];
  unreviewed: string[];
  stagingChecks: StagingCheckRecord[];
  audit: FinalAudit | null;
}

export class PartialPullsError extends Error {
  constructor(readonly opened: string[], repo: string, branch: string, cause: unknown) {
    super(`opened ${opened.join(", ")} but could not open the PR for ${repo} from its pushed branch ${branch}: ${errorMessage(cause)}`);
    this.name = "PartialPullsError";
  }
}

function findRepo(ctx: Context, name: string): RepoConfig {
  const repo = ctx.config.repos.find((r) => r.name === name);
  if (!repo) throw new Error(`Repo ${name} is not in worker.config.yml`);
  return repo;
}

function findRepos(ctx: Context, names: string[]): RepoConfig[] {
  const unique = [...new Set(names)];
  if (unique.length === 0) throw new Error("No repo was given for the run");
  const repos = unique.map((name) => findRepo(ctx, name));
  return repos.filter((r, i) => repos.findIndex((o) => o.github.toLowerCase() === r.github.toLowerCase()) === i);
}

function firstOf<T>(items: T[]): T {
  const first = items[0];
  if (first === undefined) throw new Error("the run has no repo");
  return first;
}

function ticketNumber(identifier: string): string {
  return identifier.split("-").pop() ?? identifier;
}

async function freeInAll(ctx: Context, wss: Workspace[], branch: string): Promise<boolean> {
  for (const ws of wss) {
    if (await ctx.git.remoteBranchExists(ws, branch)) return false;
  }
  return true;
}

export async function freeBranch(ctx: Context, wss: Workspace[], base: string, identifier: string): Promise<string> {
  for (const candidate of ownBranches(base, identifier)) {
    if (await freeInAll(ctx, wss, candidate)) return candidate;
  }
  throw new Error(`Branch ${base} already exists on the remote`);
}

function ownBranches(wanted: string, identifier: string): string[] {
  const num = ticketNumber(identifier);
  return [
    wanted,
    `${wanted}-${num}`,
    `${wanted}-${num}-2`,
    `${wanted}-${num}-3`,
    `${wanted}-${num}-4`,
    `${wanted}-${num}-5`,
    `${wanted}-${num}-6`,
  ];
}

async function pickBranch(ctx: Context, wss: Workspace[], wanted: string, ticket: Ticket, held: Claim): Promise<{ branch: string; force: boolean }> {
  const previous = held.previousBranch;
  if (previous && ownBranches(wanted, ticket.identifier).includes(previous) && (await freeInAll(ctx, wss, previous))) {
    return { branch: previous, force: false };
  }
  return { branch: await freeBranch(ctx, wss, wanted, ticket.identifier), force: false };
}

export function costOf(err: unknown): number {
  const cost = (err as { costUsd?: unknown }).costUsd;
  return typeof cost === "number" ? cost : 0;
}

function modelOf(err: unknown): string | undefined {
  const model = (err as { model?: unknown }).model;
  return typeof model === "string" ? model : undefined;
}

export interface EngineTaskOverride {
  model?: string | null;
  fallbackModel?: string | null;
  effort?: ResolvedEffort | null;
  allowedTools?: string[];
  access?: Access;
  phase?: string;
  extraEnv?: Record<string, string>;
  extraDirs?: string[];
  timeoutMs?: number;
  stallMs?: number;
}

export function engineRun(ctx: Context, ws: Workspace, prompt: string, budgetUsd: number, override?: EngineTaskOverride): Promise<EngineResult> {
  return agentRun(ctx, [ws], prompt, budgetUsd, override);
}

async function agentRun(ctx: Context, wss: Workspace[], prompt: string, budgetUsd: number, override?: EngineTaskOverride): Promise<EngineResult> {
  checkpoint();
  const tail = new JournalTail(join(firstOf(wss).outDir, JOURNAL_FILE), currentRun()?.ticket ?? "").start();
  const reposLabel = [...new Set(wss.map((w) => w.repo).filter(Boolean))].join(",");
  const modelLabel = override?.model || ctx.rules.engines[ctx.engine.name]?.model || ctx.engine.name;
  const effortLabel = override?.effort || "";
  const phaseLabel = override?.phase || "execute";
  const run = await startEngine(ctx, wss, prompt, budgetUsd, override)
    .catch((err: unknown) => {
      recordModelPhase({
        repo: reposLabel,
        phase: phaseLabel,
        model: modelOf(err) ?? modelLabel,
        effort: effortLabel,
        costUsd: costOf(err),
        summary: `failed: ${clip(errorMessage(err), 160)}`,
      });
      addRunCost(costOf(err));
      checkpoint(costOf(err));
      throw err;
    })
    .finally(() => tail.stop());
  recordModelPhase({
    repo: reposLabel,
    phase: phaseLabel,
    model: run.model ?? modelLabel,
    effort: effortLabel,
    costUsd: run.costUsd,
    summary: "completed",
  });
  addRunCost(run.costUsd);
  checkpoint(run.costUsd);
  return run;
}

const OUT_OF_BUDGET = /error_max_budget_usd/;

function cheaperModel(err: unknown, override: EngineTaskOverride): string | null {
  const next = override.fallbackModel;
  if (!next || next === override.model) return null;
  return OUT_OF_BUDGET.test(errorMessage(err)) ? next : null;
}

export async function thinkRun(ctx: Context, wss: Workspace[], prompt: string, budgetUsd: number, override: EngineTaskOverride): Promise<EngineResult> {
  try {
    return await agentRun(ctx, wss, prompt, budgetUsd, override);
  } catch (err) {
    const model = cheaperModel(err, override);
    if (model === null) throw err;
    const spentUsd = costOf(err);
    log("orchestrator.budget_retry", { phase: override.phase, from: override.model, to: model, spentUsd });
    const retry = await agentRun(ctx, wss, prompt, budgetUsd, { ...override, model, fallbackModel: null }).catch((again: Error) => {
      throw Object.assign(again, { costUsd: costOf(again) + spentUsd });
    });
    return { ...retry, costUsd: retry.costUsd + spentUsd };
  }
}

function agentCwd(wss: Workspace[]): string {
  const first = firstOf(wss);
  return wss.length === 1 ? first.repoDir : first.root;
}

function runGuidelines(ctx: Context, wss: Workspace[]): string {
  const names = wss.map((ws) => repoNameFor(ctx.config, ws.repo)).filter((name): name is string => name !== null);
  const maps = mapGuidelines(ctx, mapRepos(ctx, wss));
  return [composeRunGuidelines(ctx.config, ctx.baseDir, names), maps].filter((part) => part.length > 0).join("\n\n");
}

function mapRepos(ctx: Context, wss: Workspace[]): Array<{ name: string; ws: Workspace }> {
  return wss.flatMap((ws) => {
    const name = repoNameFor(ctx.config, ws.repo);
    return name === null ? [] : [{ name, ws }];
  });
}

function mapTargets(checkouts: Checkout[]): MapTarget[] {
  return checkouts.map((c) => ({ name: c.repo.name, github: c.repo.github, ws: c.ws, start: c.start, base: c.base }));
}

function startEngine(ctx: Context, wss: Workspace[], prompt: string, budgetUsd: number, override?: EngineTaskOverride): Promise<EngineResult> {
  const repoDirs = wss.map((ws) => ws.repoDir);
  const task: EngineTask = {
    cwd: agentCwd(wss),
    repoDirs,
    outDir: firstOf(wss).outDir,
    prompt,
    guidelines: runGuidelines(ctx, wss),
    repoInstructions: runInstructions(repoDirs),
    budgetUsd,
    timeoutMs: ctx.rules.limits.engineTimeoutMinutes * 60_000,
    stallMs: ctx.rules.limits.stallMinutes * 60_000,
    ...(override ?? {}),
  };
  noteRunTask(task);
  return ctx.engine.run(task);
}

export class QuestionError extends Error {
  constructor(readonly question: AgentQuestion) {
    super(`the agent asked a question: ${question.text}`);
    this.name = "QuestionError";
  }
}

export class NotNeededError extends Error {
  constructor(readonly reason: string) {
    super(`no changes needed: ${reason}`);
    this.name = "NotNeededError";
  }
}

export class SwitchRepoError extends Error {
  constructor(
    readonly targetRepos: string[],
    readonly reason: string,
    readonly note: SwitchNote | null,
  ) {
    super(`switch repo to ${targetRepos.join(", ")}: ${reason}`);
    this.name = "SwitchRepoError";
  }
}

function checkedResult(path: string, ticket: string, allowQuestion: boolean): TicketResult {
  const result = readResult(path, ticketResultSchema);
  journalFromResult(ticket, result);
  if (result.status === "blocked") throw new Error(`agent stopped: ${result.blockedReason ?? "no reason given"}`);
  if (result.status === "not_needed") throw new NotNeededError(result.notNeededReason?.trim() || result.understanding || "verified no code change is needed");
  if (result.status === "switch_repo") {
    throw new SwitchRepoError(result.targetRepos, result.understanding || result.blockedReason || "fix belongs in another repo", result.switchNote);
  }
  if (result.status === "question") return askedResult(result, allowQuestion);
  if (result.summary.trim().length === 0) throw new Error("agent gave no summary");
  return result;
}

function askedResult(result: TicketResult, allowQuestion: boolean): never {
  if (!allowQuestion) throw new Error("agent asked a question while fixing failing checks");
  if (!result.question) throw new Error("agent chose to ask but wrote no question");
  throw new QuestionError(result.question);
}

function workspaces(checkouts: Checkout[]): Workspace[] {
  return checkouts.map((c) => c.ws);
}

function baseOf(checkouts: Checkout[]): string {
  return [...new Set(checkouts.map((c) => c.base))].join(" or ");
}

function folders(checkouts: Checkout[]): RepoFolder[] {
  return checkouts.map((c) => ({ folder: c.repo.name, github: c.repo.github }));
}

function resultFile(checkouts: Checkout[]): string {
  return join(firstOf(checkouts).ws.outDir, "result.json");
}

function planFile(checkouts: Checkout[]): string {
  return join(firstOf(checkouts).ws.outDir, "plan.json");
}

function useOrchestrator(ctx: Context): boolean {
  return ctx.rules.orchestrator.enabled && ctx.engine.name === "claude-code";
}

function overrideFor(choice: PhaseChoice, phase: string, allowedTools?: string[]): EngineTaskOverride {
  return {
    model: choice.model,
    fallbackModel: choice.fallbackModel,
    effort: choice.effort,
    phase,
    ...(allowedTools ? { allowedTools, access: "report" } : {}),
  };
}

function checkPlanOutcome(plan: PlanResult, ticket: string): void {
  if (plan.historyFindings.trim()) {
    addJournal({ ticket, kind: "understanding", text: `History check: ${plan.historyFindings}`, why: plan.understanding, by: "orchestrator", source: "foreman" });
  }
  if (plan.rootCause.trim()) {
    addJournal({ ticket, kind: "understanding", text: `Root cause: ${plan.rootCause}`, why: plan.purpose, by: "orchestrator", source: "foreman" });
  }
  if (plan.status === "blocked") throw new Error(`agent stopped: ${plan.blockedReason ?? "no reason given"}`);
  if (plan.status === "not_needed") throw new NotNeededError(plan.notNeededReason?.trim() || plan.historyFindings || plan.understanding || "verified no code change is needed");
  if (plan.status === "switch_repo") {
    throw new SwitchRepoError(plan.targetRepos, plan.understanding || plan.historyFindings || "fix belongs in another repo", plan.switchNote);
  }
  if (plan.status === "question") {
    if (!plan.question) throw new Error("planner chose to ask but wrote no question");
    throw new QuestionError(plan.question);
  }
}

async function recentGitCommits(repoDir: string): Promise<string[]> {
  const res = await execRaw("git", ["log", "-n", "12", "--oneline"], { cwd: repoDir, timeoutMs: 8000 }).catch(() => null);
  if (!res || res.code !== 0) return [];
  return res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

async function buildPreviousHistory(ctx: Context, checkouts: Checkout[], ticket: Ticket): Promise<string> {
  const sections: string[] = [];
  const upper = ticket.identifier.toUpperCase();
  const activeId = currentRun()?.id ?? null;

  try {
    const pastRuns = loadRuns()
      .filter((r) => r.ticket.toUpperCase() === upper && r.id !== activeId)
      .slice(0, 6);
    if (pastRuns.length > 0) {
      const lines = pastRuns.map((r) => `- ${r.startedAt.slice(0, 16)} [${r.kind}/${r.status}]${r.pr ? ` PR: ${r.pr}` : ""}${r.detail ? ` — ${clip(r.detail, 220)}` : ""}`);
      sections.push(`Prior Foreman runs for ${ticket.identifier}:\n${lines.join("\n")}`);
    }
  } catch {
  }

  try {
    const journal = journalForTicket(ticket.identifier).slice(-8);
    if (journal.length > 0) {
      const lines = journal.map((j) => `- [${j.kind}] ${clip(j.text, 220)}${j.why ? ` (${clip(j.why, 120)})` : ""}`);
      sections.push(`Prior journal notes:\n${lines.join("\n")}`);
    }
  } catch {
  }

  try {
    const chat = listChatMessages(ticket.identifier).slice(-6);
    if (chat.length > 0) {
      const lines = chat.map((m) => `- [${m.role}/${m.mode}] ${clip(m.text, 240)}`);
      sections.push(`Prior dashboard chat:\n${lines.join("\n")}`);
    }
  } catch {
  }

  for (const c of checkouts) {
    const pulls = await ctx.github.recentPulls(c.repo.github, 25).then((found) => trustedPulls(ctx.github, c.repo.github, found)).catch(() => []);
    const related = pulls.filter(
      (p) => p.title.toUpperCase().includes(upper) || p.body.toUpperCase().includes(upper) || p.headRef.toLowerCase().includes(ticketNumber(ticket.identifier)),
    );
    const chosen = related.length > 0 ? related.slice(0, 6) : pulls.slice(0, 6);
    if (chosen.length > 0) {
      const heading = related.length > 0 ? `Matching PRs in ${c.repo.github}:` : `Recent PRs in ${c.repo.github}:`;
      const lines = chosen.map((p) => {
        const st = p.mergedAt ? `merged ${p.mergedAt.slice(0, 10)}` : p.state;
        return `- #${p.number} (${st}) ${p.title} [${p.headRef}]`;
      });
      sections.push(`${heading}\n${lines.join("\n")}`);
    }
    const commits = await recentGitCommits(c.ws.repoDir);
    if (commits.length > 0) {
      sections.push(`Recent commits on ${c.repo.name} (${c.base}):\n${commits.map((l) => `- ${l}`).join("\n")}`);
    }
  }

  return sections.join("\n\n");
}

async function runPlanPhase(
  ctx: Context,
  checkouts: Checkout[],
  ticket: Ticket,
  comments: Awaited<ReturnType<Context["tracker"]["comments"]>>,
  route: TicketRoute,
  extra: TicketPromptExtra,
  mustPlan: boolean,
): Promise<{ plan: PlanResult | null; costUsd: number }> {
  const path = planFile(checkouts);
  const webSearch = ctx.rules.orchestrator.webSearchEnabled;
  const prompt = planPrompt(ticket, comments, path, baseOf(checkouts), questionThreads(comments), folders(checkouts), { ...extra, webSearch });
  const tools = planToolsFor(ctx.rules.engines["claude-code"]?.allowedTools ?? [], webSearch);
  log("orchestrator.phase", { ticket: ticket.identifier, phase: "plan", model: route.plan.model, effort: route.plan.effort, complexity: route.complexity, webSearch });
  let costUsd = 0;
  try {
    const run = await thinkRun(ctx, workspaces(checkouts), prompt, route.planBudgetUsd, overrideFor(route.plan, "plan", tools));
    costUsd = run.costUsd;
    const plan = readResult(path, planResultSchema);
    for (const c of checkouts) await ctx.git.resetHard(c.ws, c.start).catch(() => undefined);
    if (plan.webResearch.trim()) {
      addJournal({ ticket: ticket.identifier, kind: "note", text: `Web research: ${clip(plan.webResearch, 400)}`, why: "start architect research", by: "orchestrator", source: "foreman" });
    }
    checkPlanOutcome(plan, ticket.identifier);
    return { plan, costUsd };
  } catch (err) {
    if (err instanceof StopError || err instanceof QuestionError || err instanceof NotNeededError || err instanceof SwitchRepoError) throw err;
    const msg = errorMessage(err);
    if (mustPlan || msg.startsWith("agent stopped:")) throw err;
    for (const c of checkouts) await ctx.git.resetHard(c.ws, c.start).catch(() => undefined);
    log("orchestrator.plan_fallback", { ticket: ticket.identifier, error: msg, fallbackModel: route.execute.model });
    return { plan: null, costUsd: costUsd + costOf(err) };
  }
}

interface WorkBrief {
  userNotes?: string;
  restart?: string;
  reviewNotes?: string;
}

async function runAgent(
  ctx: Context,
  checkouts: Checkout[],
  ticket: Ticket,
  attempt: number,
  brief: WorkBrief,
): Promise<{ result: TicketResult; costUsd: number; route: TicketRoute | null; plan: PlanResult | null }> {
  const resultPath = resultFile(checkouts);
  const comments = await ctx.tracker.comments(ticket.id);
  const answers = questionThreads(comments);
  const history = await buildPreviousHistory(ctx, checkouts, ticket);
  const availableRepos = ctx.config.repos.map((r) => ({ name: r.name, github: r.github, about: r.about }));
  const extra: TicketPromptExtra = { ...brief, history, availableRepos };
  if (!useOrchestrator(ctx)) {
    const prompt = ticketPrompt(ticket, comments, resultPath, baseOf(checkouts), answers, folders(checkouts), undefined, extra);
    const run = await agentRun(ctx, workspaces(checkouts), prompt, ctx.rules.limits.costCapUsd);
    return { result: checkedResult(resultPath, ticket.identifier, true), costUsd: run.costUsd, route: null, plan: null };
  }

  const route = await routeTicketWork(ticket, comments, checkouts.length, ctx.rules, attempt);
  if (route.triageCostUsd > 0) {
    addRunCost(route.triageCostUsd);
    checkpoint(route.triageCostUsd);
  }
  const finalTag = ctx.rules.orchestrator.finalReviewEnabled ? `, final review with ${route.plan.model}` : "";
  addJournal({
    ticket: ticket.identifier,
    kind: "decision",
    text: `Orchestrator (${route.complexity}): plan with ${route.plan.model} (${route.plan.effort}), execute with ${route.execute.model} (${route.execute.effort})${finalTag}`,
    why: `${route.reason} (${route.by})`,
    by: "orchestrator",
    source: "foreman",
  });

  const planned = await runPlanPhase(ctx, checkouts, ticket, comments, route, extra, Boolean(brief.restart));
  const spent = route.triageCostUsd + planned.costUsd;
  const execChoice = planned.plan ? resolveExecutorAfterPlan(route, planned.plan, ctx.rules) : { ...route.execute, effort: "high" as const };
  if (planned.plan && execChoice.model !== route.execute.model) {
    addJournal({
      ticket: ticket.identifier,
      kind: "decision",
      text: `Escalated execution to ${execChoice.model} (${execChoice.effort})`,
      why: "planner marked pathClear=false",
      by: "orchestrator",
      source: "foreman",
    });
  }
  const remaining = Math.max(0.5, ctx.rules.limits.costCapUsd - spent);
  log("orchestrator.phase", {
    ticket: ticket.identifier,
    phase: "execute",
    model: execChoice.model,
    effort: execChoice.effort,
    planned: Boolean(planned.plan),
    pathClear: planned.plan?.pathClear ?? false,
  });
  const prompt = ticketPrompt(ticket, comments, resultPath, baseOf(checkouts), answers, folders(checkouts), planned.plan ?? undefined, extra);
  const run = await agentRun(ctx, workspaces(checkouts), prompt, remaining, overrideFor(execChoice, "execute"));
  return { result: checkedResult(resultPath, ticket.identifier, true), costUsd: spent + run.costUsd, route, plan: planned.plan };
}

export async function runVerify(ws: Workspace, repo: RepoConfig): Promise<VerifyReport> {
  const report = await verify(repo.verify, ws.repoDir, repo.verifyTimeoutMinutes * 60_000);
  checkpoint();
  return report;
}

function throwProblems(ctx: Context, stat: DiffStat): void {
  const problems = diffProblems(ctx.rules.guardrails, stat);
  if (problems.length > 0) throw new Error(`guardrail: the change ${problems.join("; ")}`);
}

async function guardDiff(ctx: Context, ws: Workspace, base: string, head: string): Promise<void> {
  throwProblems(ctx, await ctx.git.diffStat(ws, base, head));
}

export async function guardFixDiff(ctx: Context, { ws, sha: head }: Mark, base: string, repoName: string): Promise<GateFindings> {
  await guardDiff(ctx, ws, base, head);
  if (!ctx.rules.guardrails.gates) return NO_GATES;
  const added = await ctx.git.addedLines(ws, base, head);
  const hits = secretHits(added);
  if (hits.length > 0) throw new Error(`guardrail: ${repoName} still adds a secret, so nothing was pushed (${hits.map((h) => h.split(" ")[0]).join(", ")})`);
  const findings = await runGates({
    files: await ctx.git.nameStatus(ws, base, head),
    added,
    before: (path) => ctx.git.fileAt(ws, base, path),
    after: (path) => ctx.git.fileAt(ws, head, path),
  });
  if (findings.fix.length + findings.flag.length > 0) log("gates.found", { repo: repoName, fix: findings.fix.map(gateWhere), flag: findings.flag });
  return findings;
}

interface Pushable extends Checkout {
  sha: string;
}

async function pushables(ctx: Context, changed: Checkout[]): Promise<Pushable[]> {
  const out: Pushable[] = [];
  for (const c of changed) out.push({ ...c, sha: await ctx.git.head(c.ws) });
  return out;
}

async function guardDiffs(ctx: Context, changed: Pushable[]): Promise<void> {
  const total: DiffStat = { files: [], lines: 0 };
  for (const c of changed) {
    const stat = await ctx.git.diffStat(c.ws, c.start, c.sha);
    total.files.push(...stat.files);
    total.lines += stat.lines;
  }
  throwProblems(ctx, total);
  await guardSecrets(ctx, changed);
}

async function guardSecrets(ctx: Context, changed: Pushable[]): Promise<void> {
  if (!ctx.rules.guardrails.gates) return;
  for (const c of changed) {
    const hits = secretHits(await ctx.git.addedLines(c.ws, c.start, c.sha));
    if (hits.length > 0) throw new Error(`guardrail: ${c.repo.name} still adds a secret, so nothing was pushed (${hits.map((h) => h.split(" ")[0]).join(", ")})`);
  }
}

async function gatesOf(ctx: Context, c: Checkout): Promise<GateFindings> {
  if (!ctx.rules.guardrails.gates) return NO_GATES;
  const findings = await runGates({
    files: await ctx.git.nameStatus(c.ws, c.start),
    added: await ctx.git.addedLines(c.ws, c.start),
    before: (path) => ctx.git.fileAt(c.ws, c.start, path),
    after: (path) => ctx.git.fileAt(c.ws, "HEAD", path),
  });
  if (findings.fix.length + findings.flag.length > 0) log("gates.found", { repo: c.repo.name, fix: findings.fix.map(gateWhere), flag: findings.flag });
  return findings;
}

function gateWhere(finding: string): string {
  return finding.split(" (")[0] ?? finding;
}

async function squashAll(ctx: Context, checkouts: Checkout[], message: string): Promise<Checkout[]> {
  const changed: Checkout[] = [];
  for (const c of checkouts) {
    if (await ctx.git.squashSince(c.ws, c.start, message)) changed.push(c);
  }
  return changed;
}

async function verifyAll(ctx: Context, changed: Checkout[]): Promise<RepoReport[]> {
  const reports: RepoReport[] = [];
  for (const c of changed) reports.push({ name: c.repo.name, report: await runVerify(c.ws, c.repo), gates: await gatesOf(ctx, c) });
  return reports;
}

async function settle(ctx: Context, checkouts: Checkout[]): Promise<RepoReport[]> {
  return verifyAll(ctx, await squashAll(ctx, checkouts, "wip"));
}

async function marksOf(ctx: Context, checkouts: Checkout[]): Promise<Mark[]> {
  const marks: Mark[] = [];
  for (const c of checkouts) marks.push({ ws: c.ws, sha: await ctx.git.head(c.ws) });
  return marks;
}

async function resetTo(ctx: Context, marks: Mark[]): Promise<void> {
  for (const m of marks) await ctx.git.resetHard(m.ws, m.sha);
}

function hasFailures(work: Work): boolean {
  return work.reports.some((r) => r.report.failures.length > 0 || r.gates.fix.length > 0);
}

function flagged(work: Work): boolean {
  return work.reports.some((r) => r.gates.flag.length > 0);
}

function allFailures(r: RepoReport): CheckFailure[] {
  if (r.gates.fix.length === 0) return r.report.failures;
  return [...r.report.failures, { command: GATES, output: r.gates.fix.join("\n") }];
}

function reportFailures(r: RepoReport, labelled: boolean): CheckFailure[] {
  if (!labelled) return allFailures(r);
  return allFailures(r).map((f) => ({ ...f, repo: r.name }));
}

function failuresOf(work: Work, checkouts: Checkout[]): CheckFailure[] {
  return work.reports.flatMap((r) => reportFailures(r, checkouts.length > 1));
}

async function retryOnce(ctx: Context, checkouts: Checkout[], ticket: Ticket, work: Work, attempt: number): Promise<Work> {
  const resultPath = resultFile(checkouts);
  const prompt = verifyFixPrompt(ticket.identifier, failuresOf(work, checkouts), resultPath, baseOf(checkouts), folders(checkouts), attempt);
  let override: EngineTaskOverride | undefined;
  if (useOrchestrator(ctx)) {
    const choice = routeVerifyRetry(ctx.rules, attempt);
    log("orchestrator.phase", { ticket: ticket.identifier, phase: "verify-retry", attempt, model: choice.model, effort: choice.effort });
    override = overrideFor(choice, "verify-retry");
  }
  const run = await agentRun(ctx, workspaces(checkouts), prompt, ctx.rules.limits.costCapUsd - work.costUsd, override);
  return { ...work, result: checkedResult(resultPath, ticket.identifier, false), costUsd: work.costUsd + run.costUsd };
}

async function fixUntilGreen(ctx: Context, checkouts: Checkout[], ticket: Ticket, first: Work): Promise<Work> {
  let work = first;
  for (let i = 0; i < ctx.rules.limits.verifyRetries && hasFailures(work); i++) {
    if (work.costUsd >= ctx.rules.limits.costCapUsd) break;
    const before = await marksOf(ctx, checkouts);
    try {
      work = await retryOnce(ctx, checkouts, ticket, work, i + 1);
    } catch (err) {
      if (err instanceof StopError) throw err;
      log("runner.verify_retry_failed", { ticket: ticket.identifier, error: errorMessage(err) });
      await resetTo(ctx, before);
      return { ...work, costUsd: work.costUsd + costOf(err) };
    }
    work = { ...work, reports: await settle(ctx, checkouts) };
  }
  return work;
}

async function fixReview(ctx: Context, checkouts: Checkout[], ticket: Ticket, work: Work, notes: ReviewNote[]): Promise<{ work: Work; error: string | null }> {
  const resultPath = resultFile(checkouts);
  const prompt = reviewFixPrompt(ticket.identifier, ctx.reviewer?.name ?? "reviewer", notes, resultPath, baseOf(checkouts), folders(checkouts));
  const before = await marksOf(ctx, checkouts);
  let override: EngineTaskOverride | undefined;
  if (useOrchestrator(ctx)) {
    const model = ctx.rules.orchestrator.executeModel;
    const effort = ctx.rules.orchestrator.effort === "auto" ? "high" : ctx.rules.orchestrator.effort;
    override = overrideFor({ model, fallbackModel: fallbackFor(model, ctx.rules.engines["claude-code"]?.fallbackModel ?? null), effort }, "cross-review-fix");
  }
  try {
    const run = await agentRun(ctx, workspaces(checkouts), prompt, ctx.rules.limits.costCapUsd - work.costUsd, override);
    const next = { ...work, result: checkedResult(resultPath, ticket.identifier, false), costUsd: work.costUsd + run.costUsd };
    const checked = { ...next, reports: await settle(ctx, checkouts) };
    return { work: await fixUntilGreen(ctx, checkouts, ticket, checked), error: null };
  } catch (err) {
    if (err instanceof StopError) throw err;
    log("runner.review_fix_failed", { ticket: ticket.identifier, error: errorMessage(err) });
    await resetTo(ctx, before);
    return { work: { ...work, costUsd: work.costUsd + costOf(err) }, error: errorMessage(err) };
  }
}

function inFolder(note: ReviewNote, folder: string): ReviewNote {
  return { ...note, file: `${folder}/${note.file}` };
}

function notesFor(notes: ReviewNote[], target: Checkout, checkouts: Checkout[]): ReviewNote[] {
  if (checkouts.length < 2) return notes;
  return notes.map((n) => inFolder(n, target.repo.name));
}

async function reviewRepo(ctx: Context, reviewer: Reviewer, checkouts: Checkout[], ticket: Ticket, target: Checkout, held: { work: Work }): Promise<RepoReview> {
  const fix = async (notes: ReviewNote[]): Promise<string | null> => {
    const out = await fixReview(ctx, checkouts, ticket, held.work, notesFor(notes, target, checkouts));
    held.work = out.work;
    return out.error;
  };
  const review = await crossCheck(ctx, reviewer, target.ws, ticket, target.start, fix, () => held.work.costUsd >= ctx.rules.limits.costCapUsd);
  return { name: target.repo.name, review };
}

function changedOf(work: Work, checkouts: Checkout[]): Checkout[] {
  return checkouts.filter((c) => work.reports.some((r) => r.name === c.repo.name));
}

function nextToReview(work: Work, checkouts: Checkout[], reviewed: Map<string, string>): Checkout | undefined {
  return changedOf(work, checkouts).find((c) => !reviewed.has(c.repo.name));
}

async function movedSinceReview(ctx: Context, work: Work, checkouts: Checkout[], reviewed: Map<string, string>): Promise<string[]> {
  const moved: string[] = [];
  for (const c of changedOf(work, checkouts)) {
    if (reviewed.get(c.repo.name) !== (await ctx.git.tree(c.ws))) moved.push(c.repo.name);
  }
  return moved;
}

async function reviewAndFix(ctx: Context, checkouts: Checkout[], ticket: Ticket, first: Work): Promise<Work> {
  const reviewer = ctx.reviewer;
  if (!reviewer) return first;
  const held = { work: first };
  const reviews: RepoReview[] = [];
  const reviewed = new Map<string, string>();
  for (let target = nextToReview(first, checkouts, reviewed); target; target = nextToReview(held.work, checkouts, reviewed)) {
    reviews.push(await reviewRepo(ctx, reviewer, checkouts, ticket, target, held));
    reviewed.set(target.repo.name, await ctx.git.tree(target.ws));
  }
  const unreviewed = await movedSinceReview(ctx, held.work, checkouts, reviewed);
  if (unreviewed.length > 0) log("runner.changed_after_review", { ticket: ticket.identifier, repos: unreviewed });
  return { ...held.work, reviews, unreviewed };
}

export function mapperContext(ctx: Context): Context {
  const model = ctx.rules.maps.model;
  if (!model || ctx.engine.name !== "claude-code") return ctx;
  const base = ctx.rules.engines["claude-code"];
  const rules = {
    ...ctx.rules,
    engines: {
      ...ctx.rules.engines,
      "claude-code": { model, fallbackModel: base?.fallbackModel ?? null, effort: base?.effort ?? "auto", bare: base?.bare ?? "auto", allowedTools: base?.allowedTools ?? [], command: base?.command ?? [] },
    },
  };
  return { ...ctx, engine: createEngine(rules) };
}

function stagingFailureText(check: StagingCheckRecord): string {
  const parts = [`Staging verification failed on ${check.targetUrl}: ${check.summary}`];
  const bad = check.details.checks.filter((c) => c.status === "failed");
  for (const c of bad) parts.push(`- ${c.name}: ${c.detail}`);
  if (check.details.consoleErrors.length > 0) parts.push(`Console errors:\n${check.details.consoleErrors.slice(0, 5).join("\n")}`);
  if (check.details.networkErrors.length > 0) parts.push(`Network errors:\n${check.details.networkErrors.slice(0, 5).join("\n")}`);
  if (check.details.smokeOutput) parts.push(`Smoke output:\n${check.details.smokeOutput}`);
  return parts.join("\n");
}

const STAGING_STOPPED = "The staging test was stopped before it finished, so this change was not checked on staging.";

async function checkOnStaging(ctx: Context, checkouts: Checkout[], ticket: Ticket, target: Checkout): Promise<StagingCheckRecord> {
  await squashAll(ctx, checkouts, "wip");
  const finishedWork = await marksOf(ctx, checkouts);
  const check = await runStagingVerification(ctx, { ticket, repo: target.repo, ws: target.ws, phase: "before_merge", targetUrl: null });
  const stopped = takeStoppedCheck();
  checkpoint(check.costUsd);
  await resetTo(ctx, finishedWork);
  if (!stopped) return check;
  log("staging.stopped_check", { id: check.id, ticket: ticket.identifier, reason: stopped });
  const details = { ...check.details, error: stopped, stopped: true };
  return finishStagingCheck(check.id, { ...check, status: "skipped", summary: STAGING_STOPPED, details }) ?? check;
}

async function verifyBeforeMergeStaging(ctx: Context, checkouts: Checkout[], ticket: Ticket, first: Work): Promise<Work> {
  if (!ctx.rules.staging.enabled || !ctx.rules.staging.beforeMerge || ctx.engine.name !== "claude-code") return first;
  let work = first;
  const targets = changedOf(work, checkouts).filter((c) => c.repo.staging?.enabled && c.repo.staging.beforeMerge);
  if (targets.length === 0) return work;

  const checks: StagingCheckRecord[] = [];
  for (const target of targets) {
    let check = await checkOnStaging(ctx, checkouts, ticket, target);
    work = { ...work, costUsd: work.costUsd + check.costUsd };
    if (check.status === "failed" && work.costUsd < ctx.rules.limits.costCapUsd) {
      const before = await marksOf(ctx, checkouts);
      const failureNote: CheckFailure = { command: "staging-verification", output: stagingFailureText(check), repo: checkouts.length > 1 ? target.repo.name : undefined };
      try {
        const resultPath = resultFile(checkouts);
        const prompt = verifyFixPrompt(ticket.identifier, [failureNote], resultPath, baseOf(checkouts), folders(checkouts), 2);
        const choice = routeVerifyRetry(ctx.rules, 1);
        const run = await agentRun(ctx, workspaces(checkouts), prompt, Math.max(0.5, ctx.rules.limits.costCapUsd - work.costUsd), overrideFor(choice, "staging-fix"));
        const next = { ...work, result: checkedResult(resultPath, ticket.identifier, false), costUsd: work.costUsd + run.costUsd };
        work = await fixUntilGreen(ctx, checkouts, ticket, { ...next, reports: await settle(ctx, checkouts) });
        check = await checkOnStaging(ctx, checkouts, ticket, target);
        work = { ...work, costUsd: work.costUsd + check.costUsd };
      } catch (err) {
        if (err instanceof StopError) throw err;
        log("runner.staging_fix_failed", { ticket: ticket.identifier, error: errorMessage(err) });
        await resetTo(ctx, before);
        work = { ...work, costUsd: work.costUsd + costOf(err) };
      }
    }
    checks.push(check);
  }
  return { ...work, stagingChecks: checks };
}

const MIN_REVIEW_USD = 0.35;

interface AuditJob {
  ctx: Context;
  checkouts: Checkout[];
  ticket: Ticket;
  route: TicketRoute;
  plan: PlanResult | null;
  look: ReviewLook;
}

interface ReviewLook {
  notes?: string;
  budgetShare?: number;
}

function auditBudget(job: AuditJob, spentUsd: number): number {
  const left = job.ctx.rules.limits.costCapUsd - spentUsd;
  if (left < MIN_REVIEW_USD) return 0;
  return Math.min(job.route.complexity === "complex" ? 1.5 : 1.0, Math.max(MIN_REVIEW_USD, Number((left * (job.look.budgetShare ?? 0.4)).toFixed(2))));
}

async function changedFiles(ctx: Context, checkouts: Checkout[]): Promise<string[]> {
  const out: string[] = [];
  for (const c of checkouts) {
    const changes = await ctx.git.nameStatus(c.ws, c.start);
    const files = changes.filter((change) => change.status !== "D").map((change) => change.path);
    out.push(...files.map((f) => (checkouts.length < 2 ? f : `${c.repo.name}/${f}`)));
  }
  return out;
}

async function runReviewer(job: AuditJob, prompt: string, path: string, phase: string, budget: number, spent: { usd: number }): Promise<FinalReviewResult> {
  const { ctx, checkouts, route, ticket } = job;
  const webSearch = ctx.rules.orchestrator.webSearchEnabled;
  const tools = planToolsFor(ctx.rules.engines["claude-code"]?.allowedTools ?? [], webSearch);
  const reviewer = { ...route.plan, effort: reviewEffort(ctx.rules, route.complexity) };
  log("orchestrator.phase", { ticket: ticket.identifier, phase, model: reviewer.model, effort: reviewer.effort, webSearch });
  rmSync(path, { force: true });
  const before = await marksOf(ctx, checkouts);
  try {
    const run = await thinkRun(ctx, workspaces(checkouts), prompt, budget, overrideFor(reviewer, phase, tools));
    spent.usd += run.costUsd;
  } catch (err) {
    spent.usd += costOf(err);
    throw err;
  } finally {
    await resetTo(ctx, before);
  }
  return readResult(path, finalReviewSchema);
}

async function coverGaps(job: AuditJob, first: FinalReviewResult, changed: string[], spentUsd: number, spent: { usd: number }): Promise<FinalReviewResult> {
  const { ctx, checkouts, ticket } = job;
  const missing = unreadFiles(changed, first.reviewedFiles);
  const budget = auditBudget(job, spentUsd + spent.usd);
  if (missing.length === 0 || budget === 0) return first;
  const path = join(firstOf(checkouts).ws.outDir, "final-review-gaps.json");
  try {
    const prompt = reviewGapsPrompt(ticket, path, baseOf(checkouts), missing, folders(checkouts));
    return mergeReviews(first, await runReviewer(job, prompt, path, "final-review-gaps", budget, spent));
  } catch (err) {
    if (err instanceof StopError) throw err;
    log("orchestrator.review_gaps_failed", { ticket: ticket.identifier, missing: missing.length, error: errorMessage(err) });
    return first;
  }
}

function recordReview(job: AuditJob, phase: string, review: FinalReviewResult, unread: string[], costUsd: number): void {
  const { ticket, route } = job;
  const title = phase === "final-review" ? "Final architect review" : "Second architect review";
  addJournal({
    ticket: ticket.identifier,
    kind: "decision",
    text: `${title} (${route.plan.model}): ${review.verdict} (approach=${review.approachGood ? "good" : "flawed"}, tdd=${review.tddVerified ? "ok" : "weak"})`,
    why: review.summary,
    by: "orchestrator",
    source: "foreman",
  });
  log("orchestrator.final_review", {
    ticket: ticket.identifier,
    phase,
    model: route.plan.model,
    verdict: review.verdict,
    approachGood: review.approachGood,
    tddVerified: review.tddVerified,
    issues: review.issues.length,
    requirements: review.requirements.length,
    risk: review.risk,
    unread: unread.length,
    costUsd,
  });
}

async function reviewBranch(job: AuditJob, work: Work, phase: string): Promise<{ work: Work; review: FinalReviewResult | null }> {
  const { ctx, checkouts, ticket, plan } = job;
  const budget = auditBudget(job, work.costUsd);
  if (budget === 0) return { work: { ...work, audit: missedAudit("skipped", "the run was close to its cost limit") }, review: null };
  const path = join(firstOf(checkouts).ws.outDir, "final-review.json");
  const spent = { usd: 0 };
  try {
    const prompt = finalReviewPrompt(ticket, path, baseOf(checkouts), folders(checkouts), plan ?? undefined, work.result.tddRedObserved, ctx.rules.orchestrator.webSearchEnabled, job.look.notes);
    const changed = await changedFiles(ctx, checkouts);
    const first = await runReviewer(job, prompt, path, phase, budget, spent);
    const review = await coverGaps(job, first, changed, work.costUsd, spent);
    const unread = unreadFiles(changed, review.reviewedFiles);
    recordReview(job, phase, review, unread, spent.usd);
    return { work: { ...work, costUsd: work.costUsd + spent.usd, audit: auditOf(review, unread) }, review };
  } catch (err) {
    if (err instanceof StopError) throw err;
    log("orchestrator.final_review_failed", { ticket: ticket.identifier, phase, error: errorMessage(err) });
    return { work: { ...work, costUsd: work.costUsd + spent.usd, audit: missedAudit("failed", errorMessage(err)) }, review: null };
  }
}

async function architectFix(job: AuditJob, work: Work, review: FinalReviewResult): Promise<{ work: Work; changed: boolean }> {
  const { ctx, checkouts, ticket, route } = job;
  const before = await marksOf(ctx, checkouts);
  const resultPath = resultFile(checkouts);
  const verdict = review.verdict === "redesign" ? "redesign" : "revise";
  const prompt = architectFixPrompt(ticket.identifier, verdict, review.summary, issuesToFix(review), resultPath, baseOf(checkouts), folders(checkouts));
  const choice = { ...route.execute, effort: verdict === "redesign" ? ("high" as const) : route.execute.effort };
  try {
    const run = await agentRun(ctx, workspaces(checkouts), prompt, Math.max(0.5, ctx.rules.limits.costCapUsd - work.costUsd), overrideFor(choice, "architect-fix"));
    const next = { ...work, result: checkedResult(resultPath, ticket.identifier, false), costUsd: work.costUsd + run.costUsd };
    const fixed = await fixUntilGreen(ctx, checkouts, ticket, { ...next, reports: await settle(ctx, checkouts) });
    const after = await marksOf(ctx, checkouts);
    return { work: fixed, changed: after.some((m, i) => m.sha !== before[i]?.sha) };
  } catch (err) {
    if (err instanceof StopError) throw err;
    log("orchestrator.architect_fix_failed", { ticket: ticket.identifier, error: errorMessage(err) });
    await resetTo(ctx, before);
    return { work: { ...work, costUsd: work.costUsd + costOf(err) }, changed: false };
  }
}

export function hasFinalReview(ctx: Context): boolean {
  return useOrchestrator(ctx) && ctx.rules.orchestrator.finalReviewEnabled;
}

async function architectFinalReview(ctx: Context, checkouts: Checkout[], ticket: Ticket, first: Work, route: TicketRoute | null, plan: PlanResult | null, look: ReviewLook = {}): Promise<Work> {
  if (!hasFinalReview(ctx) || !route) return first;
  const job: AuditJob = { ctx, checkouts, ticket, route, plan, look };
  const opening = await reviewBranch(job, first, "final-review");
  if (!opening.review || !needsFix(opening.review)) return opening.work;
  if (opening.work.costUsd >= ctx.rules.limits.costCapUsd) return opening.work;
  const fixed = await architectFix(job, opening.work, opening.review);
  if (!fixed.changed) return fixed.work;
  const closing = await reviewBranch(job, fixed.work, "final-review-recheck");
  if (closing.review || !opening.work.audit) return closing.work;
  return { ...closing.work, audit: fixedButUnchecked(opening.work.audit, closing.work.audit?.reason ?? "") };
}

async function treesOf(ctx: Context, checkouts: Checkout[]): Promise<string> {
  const trees: string[] = [];
  for (const c of checkouts) trees.push(await ctx.git.tree(c.ws));
  return trees.join(" ");
}

async function closeAudit(ctx: Context, checkouts: Checkout[], ticket: Ticket, work: Work, reviewedTrees: string): Promise<Work> {
  if (!work.audit) return work;
  const moved = work.audit.status === "done" && (await treesOf(ctx, checkouts)) !== reviewedTrees;
  const audit = { ...work.audit, changedAfter: work.audit.changedAfter || moved };
  saveAudit(currentRun()?.id ?? ctx.runId, ticket.identifier, audit);
  return { ...work, audit };
}

async function doWork(ctx: Context, checkouts: Checkout[], ticket: Ticket, attempt: number, brief: WorkBrief): Promise<Work> {
  const mapCtx = mapperContext(ctx);
  await prepareMaps(ctx, mapTargets(checkouts), (ws, prompt, budget) => engineRun(mapCtx, ws, prompt, budget, { effort: mapsEffort(ctx.rules) }));
  const { result, costUsd, route, plan } = await runAgent(ctx, checkouts, ticket, attempt, brief);
  const reports = await settle(ctx, checkouts);
  if (reports.length === 0) throw new Error("agent made no code change");
  const green = await fixUntilGreen(ctx, checkouts, ticket, { result, costUsd, reports, reviews: [], unreviewed: [], stagingChecks: [], audit: null });
  const audited = await architectFinalReview(ctx, checkouts, ticket, green, route, plan, { notes: brief.reviewNotes });
  const reviewedTrees = await treesOf(ctx, checkouts);
  const staged = await verifyBeforeMergeStaging(ctx, checkouts, ticket, audited);
  const reviewed = await reviewAndFix(ctx, checkouts, ticket, staged);
  return closeAudit(ctx, checkouts, ticket, reviewed, reviewedTrees);
}

export interface Rebuilt {
  result: TicketResult;
  body: string;
  problem: string | null;
}

function failingChecks(work: Work): string | null {
  const failed = work.reports.flatMap((r) => [...r.report.failures.map((f) => f.command), ...r.gates.fix]);
  return failed.length > 0 ? `these checks still fail: ${failed.slice(0, 5).join("; ")}` : null;
}

function reviewProblem(work: Work): string | null {
  if (!auditBlocks(work.audit)) return null;
  const open = work.audit?.openIssues.find((i) => i.severity === "high")?.problem;
  const missing = work.audit?.requirements.find((r) => r.status === "not_met")?.text;
  return `the final review still found a serious problem: ${open ?? missing ?? "see the review"}`;
}

export async function rebuildFromTicket(ctx: Context, checkout: Checkout, ticket: Ticket, restart: string, related: string[]): Promise<Rebuilt> {
  const work = await doWork(ctx, [checkout], ticket, 1, { restart, reviewNotes: siblingReviewNote(related) });
  return { result: work.result, body: bodyFor(ticket, work, checkout, related, true), problem: failingChecks(work) ?? reviewProblem(work) };
}

export interface PullReview {
  problem: string | null;
  unchecked: boolean;
  changes: string[];
  tests: string[];
}

function openPullAsWork(repo: RepoConfig): Work {
  const result = ticketResultSchema.parse({ status: "done", understanding: "", purpose: "", decisions: [], changes: [], tests: [] });
  const report = { name: repo.name, report: { commands: [], failures: [] }, gates: { fix: [], flag: [] } };
  return { result, costUsd: 0, reports: [report], reviews: [], unreviewed: [], stagingChecks: [], audit: null };
}

export async function reviewWholePull(ctx: Context, checkout: Checkout, ticket: Ticket, notes: string, budgetUsd: number): Promise<PullReview> {
  const limited = { ...ctx, rules: { ...ctx.rules, limits: { ...ctx.rules.limits, costCapUsd: budgetUsd } } };
  const triage: TriageResult = { complexity: "standard", reason: "last full review before the pull request is called ready", by: "heuristic", costUsd: 0 };
  const before = openPullAsWork(checkout.repo);
  const work = await architectFinalReview(limited, [checkout], ticket, before, buildTicketRoute(triage, limited.rules, budgetUsd), null, { notes, budgetShare: 0.7 });
  if (work.audit?.status !== "done") throw new Error(`the full review did not finish: ${work.audit?.reason ?? "it did not run"}`);
  const failing = failingChecks(work);
  if (failing) throw new Error(failing);
  const problem = reviewProblem(work);
  if (!problem) await closeAudit(limited, [checkout], ticket, work, await treesOf(limited, [checkout]));
  const changed = work.result !== before.result;
  return { problem, unchecked: work.audit.changedAfter, changes: changed ? work.result.changes : [], tests: changed ? work.result.tests : [] };
}

async function cloneAll(ctx: Context, root: Workspace, repos: RepoConfig[]): Promise<Clone[]> {
  const clones: Clone[] = [];
  for (const repo of repos) {
    const ws = repoWorkspace(root, repo.github, repo.name);
    const preferred = ctx.rules.pr.baseBranch;
    const base = await ctx.git.baseBranch(repo.github, preferred);
    if (base !== preferred) log("runner.base_fallback", { repo: repo.github, wanted: preferred, using: base });
    await ctx.git.checkoutWorktree(ws, repo.github, base, { detach: true });
    await ensureRepoDeps(ws.repoDir, repo);
    clones.push({ repo, ws, base });
  }
  return clones;
}

async function branchAll(ctx: Context, clones: Clone[], branch: string): Promise<Checkout[]> {
  const checkouts: Checkout[] = [];
  for (const c of clones) {
    await ctx.git.checkoutNew(c.ws, branch);
    checkouts.push({ ...c, start: await ctx.git.head(c.ws) });
  }
  return checkouts;
}

const PUSH_BRANCH_REJECTED = /(?:GH013|Cannot force-push|non-fast-forward|fetch first|remote rejected|already exists)/i;

export function isPushBranchRejected(err: unknown): boolean {
  return PUSH_BRANCH_REJECTED.test(errorMessage(err));
}

async function pushAll(
  ctx: Context,
  changed: Pushable[],
  branch: string,
  wanted: string,
  ticket: Ticket,
  lease: Claim["lease"],
): Promise<string> {
  try {
    await ctx.git.pushAll(changed, branch);
    return branch;
  } catch (err) {
    if (!isPushBranchRejected(err)) throw err;
    const fallback = await freeBranch(ctx, changed.map((c) => c.ws), wanted, ticket.identifier);
    log("runner.push_branch_fallback", { ticket: ticket.identifier, from: branch, to: fallback });
    await lease.setBranch(fallback);
    await ctx.git.pushAll(changed, fallback);
    return fallback;
  }
}

function reportFor(work: Work, name: string): VerifyReport {
  return work.reports.find((r) => r.name === name)?.report ?? { commands: [], failures: [] };
}

function gatesFor(work: Work, name: string): GateFindings {
  return work.reports.find((r) => r.name === name)?.gates ?? NO_GATES;
}

function reviewFor(work: Work, name: string): CrossReview | null {
  return work.reviews.find((r) => r.name === name)?.review ?? null;
}

function stagingFor(work: Work, name: string): string {
  const check = work.stagingChecks.find((c) => c.repo === name);
  return check ? formatStagingPrSection(check) : "";
}

function bodyFor(ticket: Ticket, work: Work, target: Checkout, related: string[], first: boolean): string {
  const cost = first ? work.costUsd : 0;
  const gates = gatesSection(gatesFor(work, target.repo.name));
  const staging = stagingFor(work, target.repo.name);
  const body = [prBody(ticket, work.result, cost, reportFor(work, target.repo.name), reviewFor(work, target.repo.name), related), auditSection(work.audit), staging, gates].filter(Boolean).join("\n\n");
  if (!work.unreviewed.includes(target.repo.name)) return body;
  return `${body}\n\nThis PR is a draft because its code changed after the review, while another repo's review notes were being fixed. Review it by hand.`;
}

function unresolved(work: Work): boolean {
  return work.reviews.some((r) => r.review.open.length > 0);
}

async function createPulls(ctx: Context, ticket: Ticket, changed: Checkout[], work: Work, title: string, branch: string): Promise<string[]> {
  const failing = hasFailures(work);
  const draft = ctx.rules.pr.draft || failing || flagged(work) || unresolved(work) || auditBlocks(work.audit) || work.unreviewed.length > 0;
  checkpoint();
  const urls: string[] = [];
  for (const [i, target] of changed.entries()) {
    const related = changed.filter((c) => c !== target).map((c) => c.repo.github);
    const body = bodyFor(ticket, work, target, related, i === 0);
    const pull = await ctx.github.createPull(target.repo.github, { title, body, head: branch, base: target.base, draft }).catch((err: unknown) => {
      if (urls.length === 0) throw err;
      throw new PartialPullsError(urls, target.repo.github, branch, err);
    });
    log("runner.pr_opened", { ticket: ticket.identifier, pr: pull.url, costUsd: work.costUsd, checksFailing: failing });
    urls.push(pull.url);
  }
  return urls;
}

function repoNameForPullUrl(repos: RepoConfig[], url: string): string | null {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url);
  if (!match?.[1]) return null;
  const gh = match[1].toLowerCase();
  return repos.find((r) => r.github.toLowerCase() === gh)?.name ?? null;
}

async function cleanupTicketWorktrees(ctx: Context, ticketId: string, repos: RepoConfig[], kept: Set<string>): Promise<void> {
  if (kept.size === 0) {
    await ctx.git.cleanupTicket(ticketId).catch((err: unknown) => log("worktree.cleanup_error", { ticket: ticketId, error: errorMessage(err) }));
    return;
  }
  for (const repo of repos) {
    if (kept.has(repo.name)) continue;
    await ctx.git.removeTicketRepo(ticketId, repo.name).catch((err: unknown) => log("worktree.cleanup_error", { ticket: ticketId, repo: repo.name, error: errorMessage(err) }));
  }
}

async function saveWipAll(ctx: Context, ticket: Ticket, checkouts: Checkout[], kept: Set<string>): Promise<void> {
  const ref = `refs/foreman/wip/${ticket.identifier}/${ctx.runId}`;
  for (const c of checkouts) {
    if (kept.has(c.repo.name)) continue;
    try {
      const sha = await ctx.git.saveWip(c.ws, c.start, ref);
      if (sha) log("run.wip_saved", { ticket: ticket.identifier, repo: c.repo.name, ref, sha });
    } catch (err) {
      log("run.wip_save_error", { ticket: ticket.identifier, repo: c.repo.name, error: errorMessage(err) });
    }
  }
}

async function openPulls(ctx: Context, ticket: Ticket, repos: RepoConfig[], held: Claim, brief: WorkBrief): Promise<string[]> {
  const first = firstOf(repos);
  const base = await ctx.git.createTicketWorkspace(ticket.identifier, first.github, first.name);
  const kept = new Set<string>();
  let checkouts: Checkout[] = [];
  try {
    const clones = await cloneAll(ctx, base, repos);
    const type = prType(ticket, ctx.rules.pr);
    const wanted = branchName(type, ticket.title);
    const { branch } = await pickBranch(ctx, clones.map((c) => c.ws), wanted, ticket, held);
    checkouts = await branchAll(ctx, clones, branch);
    await held.lease.setBranch(branch);
    const work = await doWork(ctx, checkouts, ticket, held.attempt, brief);
    const title = prTitle(type, work.result.scope, work.result.summary, ticket.identifier);
    const changed = await pushables(ctx, await squashAll(ctx, checkouts, title));
    if (changed.length === 0) throw new Error("agent made no code change");
    await guardDiffs(ctx, changed);
    checkpoint();
    const pushedBranch = await pushAll(ctx, changed, branch, wanted, ticket, held.lease);
    const urls = await createPulls(ctx, ticket, changed, work, title, pushedBranch);
    for (const c of changed) kept.add(c.repo.name);
    return urls;
  } catch (err) {
    if (err instanceof PartialPullsError) {
      for (const url of err.opened) {
        const name = repoNameForPullUrl(repos, url);
        if (name) kept.add(name);
      }
    }
    await saveWipAll(ctx, ticket, checkouts, kept);
    throw err;
  } finally {
    await ctx.git.cleanup(base);
    await cleanupTicketWorktrees(ctx, ticket.identifier, repos, kept);
  }
}

async function postGaveUp(ctx: Context, ticket: Ticket, err: unknown): Promise<void> {
  if (err instanceof StopError) return;
  const fresh = await ctx.tracker.getTicket(ticket.id).catch(() => ticket);
  await ctx.tracker.comment(ticket.id, gaveUpLine(fresh.owner?.url ?? null)).catch(() => undefined);
}

async function fail(ctx: Context, ticket: Ticket, err: unknown): Promise<void> {
  const reason = failure(err).detail;
  log("runner.failed", { ticket: ticket.identifier, error: reason });
  const labels = ctx.rules.pick.requiredLabels;
  await postGaveUp(ctx, ticket, err);
  await ctx.tracker.removeLabels(ticket.id, labels).catch(() => undefined);
  const back = ctx.rules.pick.statuses[0];
  if (back) {
    await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, back).catch(() => undefined);
    saveTicketInfo(ticket, back);
  }
  await ctx.notify.send({ kind: "failed", ticket: ticket.identifier, ticketId: ticket.id, title: ticket.title, url: ticket.url, detail: reason });
}

async function finish(ctx: Context, ticket: Ticket, urls: string[]): Promise<void> {
  const [url = "", ...others] = urls;
  await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, ctx.rules.statuses.done);
  saveTicketInfo(ticket, ctx.rules.statuses.done);
  await ctx.notify.send({ kind: "opened", ticket: ticket.identifier, ticketId: ticket.id, title: ticket.title, url, detail: others.join(" ") });
}

function openedDetail(urls: string[]): string {
  return urls.length === 1 ? "PR opened" : `${urls.length} PRs opened`;
}

async function questionRounds(ctx: Context, ticket: Ticket): Promise<number> {
  return questionThreads(await ctx.tracker.comments(ticket.id)).length;
}

async function ask(ctx: Context, ticket: Ticket, question: AgentQuestion): Promise<RunOutcome> {
  const max = ctx.rules.limits.maxQuestionRounds;
  const rounds = await questionRounds(ctx, ticket);
  if (rounds >= max) {
    const err = new Error(`the agent still had a question after ${rounds} rounds of answers, this needs a human`);
    await fail(ctx, ticket, err);
    return failure(err);
  }
  const id = await askQuestion(ctx, ticket, currentRun()?.id ?? ctx.runId, question);
  const back = ctx.rules.pick.statuses[0];
  if (back) {
    await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, back);
    saveTicketInfo(ticket, back);
  }
  await ctx.notify.send({ kind: "question", ticket: ticket.identifier, ticketId: ticket.id, title: ticket.title, url: ticket.url, detail: question.text });
  return { status: "question", detail: `asked question ${id}: ${question.text}` };
}

async function finishNotNeeded(ctx: Context, ticket: Ticket, reason: string): Promise<RunOutcome> {
  log("runner.not_needed", { ticket: ticket.identifier, reason });
  addJournal({ ticket: ticket.identifier, kind: "decision", text: `No code changes needed: ${reason}`, why: "verified against codebase and history before editing", by: "foreman", source: "foreman" });
  await ctx.tracker
    .comment(ticket.id, `Checked the current codebase and history: no code changes are needed.\n\n${reason}\n\n${signOff("No change needed")}`)
    .catch(() => undefined);
  await ctx.tracker.removeLabels(ticket.id, ctx.rules.pick.requiredLabels).catch(() => undefined);
  const back = ctx.rules.pick.statuses[0];
  if (back) {
    await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, back).catch(() => undefined);
    saveTicketInfo(ticket, back);
  }
  return { status: "done", detail: `No changes needed: ${clip(reason, 420)}` };
}

async function settleError(ctx: Context, ticket: Ticket, err: unknown): Promise<RunOutcome> {
  if (err instanceof NotNeededError) return finishNotNeeded(ctx, ticket, err.reason);
  if (err instanceof QuestionError) {
    return ask(ctx, ticket, err.question).catch(async (inner: unknown) => {
      await fail(ctx, ticket, inner);
      return failure(inner);
    });
  }
  await fail(ctx, ticket, err);
  if (err instanceof PartialPullsError) return { ...failure(err), pr: err.opened.join(" ") };
  return failure(err);
}

function sameRepoSet(a: RepoConfig[], b: RepoConfig[]): boolean {
  if (a.length !== b.length) return false;
  const names = new Set(a.map((r) => r.name.toLowerCase()));
  return b.every((r) => names.has(r.name.toLowerCase()));
}

function errorReason(err: unknown): string {
  return err instanceof SwitchRepoError ? err.reason : errorMessage(err);
}

function githubsOf(visited: RepoConfig[][]): string[] {
  return visited.flat().map((r) => r.github);
}

function reposToSwitchTo(ctx: Context, ticket: Ticket, err: SwitchRepoError, visited: RepoConfig[][]): RepoConfig[] | null {
  const targets = switchTargets(ctx.config, err.targetRepos);
  const allKnown = targets.repos.length > 0 && targets.unknown.length === 0;
  if (!allKnown || visited.some((v) => sameRepoSet(v, targets.repos))) return null;
  const agreed = agreedRepos(ticket.identifier);
  if (targets.repos.every((r) => isListed(r, agreed))) return targets.repos;
  const others = othersRepos(ctx.config, targets, [...agreed, ...githubsOf(visited)]);
  return visited.length === 1 && others.length === 0 ? targets.repos : null;
}

async function switchAsQuestion(ctx: Context, ticket: Ticket, err: unknown, visited: RepoConfig[][]): Promise<unknown> {
  if (!(err instanceof SwitchRepoError)) return err;
  const targets = switchTargets(ctx.config, err.targetRepos);
  if (targets.unknown.length === 0 && sameRepoSet(visited.at(-1) ?? [], targets.repos)) return err;
  const others = othersRepos(ctx.config, targets, [...agreedRepos(ticket.identifier), ...githubsOf(visited)]);
  const checked = [...new Set(visited.flat())];
  return new QuestionError(switchQuestion(targets, checked, others, err, await ownersOf(ctx, others[0]?.github)));
}

async function ownersOf(ctx: Context, github: string | undefined): Promise<string[]> {
  if (!github?.includes("/")) return [];
  const people = await ctx.github.recentAuthors(github).catch((err: unknown) => {
    log("runner.owners_error", { repo: github, error: errorMessage(err) });
    return [];
  });
  return people.slice(0, 2);
}

function recordSwitch(ticket: Ticket, from: RepoConfig[], to: RepoConfig[], reason: string): string {
  const fromNames = from.map((r) => r.name).join(", ");
  const toNames = to.map((r) => r.name).join(", ");
  log("runner.switch_repo", { ticket: ticket.identifier, from: fromNames, to: toNames, reason });
  addJournal({ ticket: ticket.identifier, kind: "decision", text: `Switched repository from ${fromNames} to ${toNames}`, why: reason, by: "orchestrator", source: "foreman" });
  const activeId = currentRun()?.id;
  if (activeId) updateRunRepo(activeId, joinRepos(to.map((r) => r.github)));
  return `Already checked ${fromNames}: ${reason}. Now work in ${toNames}.`;
}

function recordRestart(ticket: Ticket, why: string): string {
  log("runner.start_over", { ticket: ticket.identifier, why });
  addJournal({ ticket: ticket.identifier, kind: "decision", text: "Threw the work away and started again from a clean copy", why, by: "supervisor", source: "foreman" });
  return `An earlier attempt at this ticket was stopped and thrown away: ${why}. The code here is a clean copy, none of that attempt is left. Work out the cause again from the ticket, and do not go down the same path.`;
}

async function workTicket(ctx: Context, ticket: Ticket, initialRepos: RepoConfig[], held: Claim, initialNotes?: string): Promise<RunOutcome> {
  let repos = initialRepos;
  let userNotes = initialNotes;
  let restart: string | undefined;
  log("runner.start", { ticket: ticket.identifier, repo: joinRepos(repos.map((r) => r.github)), attempt: held.attempt, hasNotes: Boolean(userNotes?.trim()) });
  if (userNotes?.trim()) {
    addJournal({ ticket: ticket.identifier, kind: "decision", text: `Manual start instructions: ${clip(userNotes.trim(), 500)}`, why: "provided by developer when starting run", by: "user", source: "dashboard" });
  }
  await recordOptIn(ctx, ticket);
  let urls: string[] = [];
  const visited = [initialRepos];
  try {
    for (;;) {
      try {
        urls = await openPulls(ctx, ticket, repos, held, { userNotes, restart });
        break;
      } catch (err) {
        const stopped = err instanceof PartialPullsError ? null : takeRestart();
        if (stopped) {
          restart = recordRestart(ticket, stopped);
          continue;
        }
        const next = err instanceof SwitchRepoError ? reposToSwitchTo(ctx, ticket, err, visited) : null;
        if (!next) return settleError(ctx, ticket, await switchAsQuestion(ctx, ticket, err, visited));
        userNotes = [userNotes?.trim(), recordSwitch(ticket, repos, next, errorReason(err))].filter(Boolean).join("\n\n");
        visited.push(next);
        repos = next;
      }
    }
  } finally {
    held.lease.stop();
  }
  await finish(ctx, ticket, urls).catch((err: unknown) => log("runner.finish_error", { ticket: ticket.identifier, error: errorMessage(err) }));
  return { status: urls.length > 0 ? "review" : "done", detail: openedDetail(urls), pr: urls.join(" ") };
}

export interface RunTicketOptions {
  userNotes?: string;
}

export function startBlock(ctx: Context): string | null {
  const control = readControl();
  if (control.halted) return `the worker is halted (${control.reason || "no reason given"})`;
  return guardrailBlock(ctx);
}

export function contextForTicket(ctx: Context, ticket: string): Context {
  const rules = rulesForTicket(ctx.rules, ticket);
  if (rules === ctx.rules) return ctx;
  const rebuildEngine = ctx.engine.name === "claude-code" || ctx.engine.name === "codex";
  return {
    ...ctx,
    rules,
    engine: rebuildEngine ? createEngine(rules) : ctx.engine,
    reviewer: rebuildEngine ? createReviewer(rules) : ctx.reviewer,
  };
}

export async function runTicket(ctx: Context, ticket: Ticket, repoNames: string[], opts?: RunTicketOptions): Promise<void> {
  const tctx = contextForTicket(ctx, ticket.identifier);
  const repos = findRepos(tctx, repoNames);
  const blocked = startBlock(tctx);
  if (blocked) {
    holdWork(ticket.identifier, null, blocked);
    noteStartProblem(ticket.identifier, blocked);
    return;
  }
  releaseHold(ticket.identifier, null);
  clearStartProblem(ticket.identifier);
  const githubs = repos.map((r) => r.github);
  const held = await claim(tctx, ticket, githubs);
  if (!held) return;
  const notes = opts?.userNotes?.trim() || "";
  const reason = notes ? clip(notes, 180) : "";
  await withRun(tctx, { kind: "ticket", ticket: ticket.identifier, repo: joinRepos(githubs), pr: null, reason }, () => workTicket(tctx, ticket, repos, held, notes || undefined));
}
