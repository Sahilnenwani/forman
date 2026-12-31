import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { addChatMessage, listChatMessages, pendingChatMessages, setChatPending, type ChatMessage, type ChatMode } from "./chat-store.js";
import type { WorkerConfig } from "./config.js";
import type { Context } from "./context.js";
import { readControl } from "./control.js";
import { ensureRepoDeps } from "./deps.js";
import { fence } from "./fence.js";
import type { Mark, Workspace } from "./git.js";
import type { Pull } from "./github/client.js";
import { addJournal, journalForTicket } from "./journal.js";
import { clip, errorMessage, log } from "./log.js";
import { marker, pullMarker } from "./markers.js";
import { formatModelPhasesBlock, recordModelPhase } from "./model-phases.js";
import { branchName, prTitle, prType } from "./naming.js";
import { fallbackFor, planToolsFor, resolvePhaseEffort, slotEffort } from "./orchestrator.js";
import { prStatuses, prUrls } from "./pr-status.js";
import { SAFETY } from "./prompts.js";
import { agreedRepos, answerQuestion, questionsForRun } from "./questions.js";
import { runInstructions } from "./repo-instructions.js";
import { othersRepos, resolveTargetRepoNames, switchReply, switchTargets } from "./repo-switch.js";
import { planResultSchema, readResult } from "./result.js";
import { contextForTicket, engineRun, freeBranch, guardFixDiff, isPushBranchRejected, runVerify } from "./runner.js";
import { currentRun } from "./run-context.js";
import { CANCELLED_BEFORE_START, cancelWaiting, checkpoint, isTicketActive, liveRuns, loadRuns, promoteRunToReview, StopError, updateRunRepo, waitingRuns, withRun, type RunOutcome, type RunRecord } from "./runs.js";
import { findPreviewUrl, resolveStagingBaseUrl, runStagingVerification } from "./staging.js";
import { stagingChecksForTicket, type StagingCheckRecord } from "./staging-store.js";
import { getTicketInfo, saveTicketInfo } from "./ticket-info.js";
import { openOwnPulls, pullForTicket } from "./trust.js";
import type { Ticket } from "./types.js";
import { repoFolderName } from "./worktree.js";

type RepoConfig = WorkerConfig["repos"][number];

export interface ChatWaiting {
  since: string;
  ahead: number;
  running: string[];
}

export interface ChatState {
  ticket: string;
  busy: boolean;
  activeMode: ChatMode | null;
  waiting: ChatWaiting | null;
  runId: string | null;
  since: string | null;
  messages: ChatMessage[];
  stagingChecks: StagingCheckRecord[];
}

export interface ChatSendInput {
  mode: ChatMode;
  message: string;
  runId?: string | null;
}

export interface ChatControl {
  state(ticket: string): ChatState;
  send(ticket: string, input: ChatSendInput): Promise<{ accepted: boolean; message: ChatMessage; state: ChatState }>;
  cancel(ticket: string): ChatState;
  resumePending(): void;
}

interface ActiveChat {
  mode: ChatMode;
  messageId: number;
  runId: string | null;
  since: string;
}

interface ChatRequest {
  ticket: string;
  mode: ChatMode;
  text: string;
  messageId: number;
  parentRun: RunRecord | null;
  history: ChatMessage[];
}

const MODE_NAME: Record<ChatMode, string> = { ask: "Answer", rework: "Rework", staging: "Staging check" };
const DEFAULT_STAGING_TEXT = "Run staging verification for this ticket";
const CUT_OFF = "Foreman restarted while this was in progress, so it was cut off. Check the PR for anything already pushed, then send it again.";
const HALTED_AT_START = "Foreman restarted and is halted, so this did not start. Resume Foreman, then send it again.";

function waitingChat(ticket: string): ChatWaiting | null {
  const line = waitingRuns();
  const at = line.findIndex((w) => w.canCancel && w.ticket.toUpperCase() === ticket);
  const mine = line[at];
  if (!mine) return null;
  return { since: mine.since, ahead: at, running: [...new Set(liveRuns().map((r) => r.ticket))] };
}

function stoppedText(mode: ChatMode, detail: string): string {
  if (detail === CANCELLED_BEFORE_START) return `${MODE_NAME[mode]} cancelled before it started. Nothing was changed.`;
  return `${MODE_NAME[mode]} stopped: ${detail}.`;
}

export class ChatRefused extends Error {}

const ASK_GIT_COMMANDS = ["status", "diff", "log", "show"];

export function askTools(folders: string[]): string[] {
  const prefixes = ["git", ...folders.map((folder) => `git -C ${folder}`)];
  const git = prefixes.flatMap((prefix) => ASK_GIT_COMMANDS.map((command) => `Bash(${prefix} ${command}:*)`));
  return ["Read", "Glob", "Grep", ...git];
}

const reworkResultSchema = z.object({
  status: z.enum(["done", "blocked", "not_needed", "switch_repo"]),
  blockedReason: z.string().nullable().default(null),
  notNeededReason: z.string().nullable().default(null),
  targetRepos: z.array(z.string().trim().min(1)).default([]),
  reply: z.string().default(""),
  changes: z.array(z.string()).default([]),
  tests: z.array(z.string()).default([]),
});

interface ChatSwitch {
  ticket: string;
  parentRun: RunRecord | null;
  from: RepoConfig;
  asked: string[];
  reason: string;
  switched: boolean;
}

function replyInsteadOfSwitch(ctx: Context, s: ChatSwitch): string | null {
  const targets = switchTargets(ctx.config, s.asked);
  const elsewhere = targets.unknown.length > 0 || targets.repos.some((r) => r.name !== s.from.name);
  if (!elsewhere) return null;
  const known = s.parentRun ? reposForRun(ctx, s.parentRun).map((r) => r.github) : [];
  const others = othersRepos(ctx.config, targets, [...agreedRepos(s.ticket), ...known, s.from.github]);
  if (!s.switched && others.length === 0) return null;
  return switchReply(targets, s.from, others, s.reason);
}

export function pickRepoFromMessage(repos: RepoConfig[], text: string): RepoConfig | null {
  const lower = text.toLowerCase();
  if (!lower.trim()) return null;
  const direct = repos.filter((r) => {
    const slug = r.github.split("/").pop()?.toLowerCase() ?? "";
    const compactName = r.name.toLowerCase().replace(/[-_]/g, "");
    const spacedName = r.name.toLowerCase().replace(/[-_]/g, " ");
    return (
      lower.includes(r.name.toLowerCase()) ||
      lower.includes(r.github.toLowerCase()) ||
      (slug.length > 0 && lower.includes(slug)) ||
      (compactName.length >= 6 && lower.includes(compactName)) ||
      (spacedName.length >= 6 && lower.includes(spacedName))
    );
  });
  if (direct.length === 1) return direct[0] ?? null;
  if (/\b(?:frontend|front-end|front end|web app|iframe)\b/i.test(lower)) {
    const fe = repos.filter((r) => /frontend/i.test(r.name) || /frontend/i.test(r.github) || r.staging?.kind === "frontend");
    if (fe.length === 1) return fe[0] ?? null;
  }
  return null;
}

function latestTicketRun(ticket: string, runId?: string | null): RunRecord | null {
  const runs = loadRuns();
  if (runId) {
    const exact = runs.find((r) => r.id === runId);
    if (exact) return exact;
  }
  const upper = ticket.toUpperCase();
  return runs.find((r) => r.ticket.toUpperCase() === upper && r.kind === "ticket") ?? runs.find((r) => r.ticket.toUpperCase() === upper) ?? null;
}

export function reposForTicket(ctx: Context, ticket: string, run: RunRecord | null): RepoConfig[] {
  const upper = ticket.toUpperCase();
  const sourceRuns = run && run.repo.trim().length > 0
    ? [run]
    : loadRuns().filter((r) => r.ticket.toUpperCase() === upper);
  const tokens = new Set<string>();
  for (const r of sourceRuns) {
    for (const part of r.repo.split(/[,\s]+/)) {
      const clean = part.trim().toLowerCase();
      if (clean) tokens.add(clean);
    }
    for (const url of prUrls(r.pr)) {
      const m = /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/i.exec(url);
      if (m?.[1]) tokens.add(m[1].toLowerCase());
    }
  }
  const matched = ctx.config.repos.filter(
    (r) => tokens.has(r.name.toLowerCase()) || tokens.has(r.github.toLowerCase()),
  );
  return matched.length > 0 ? matched : ctx.config.repos.slice(0, 1);
}

function reposForRun(ctx: Context, run: RunRecord | null): RepoConfig[] {
  if (!run) return ctx.config.repos.slice(0, 1);
  return reposForTicket(ctx, run.ticket, run);
}

interface ResolvedTarget {
  repo: RepoConfig;
  pull: Pull | null;
  prUrl: string | null;
  isMerged: boolean;
}

async function resolveAllTargets(
  ctx: Context,
  ticket: string,
  run: RunRecord | null,
  messageHint?: string,
): Promise<ResolvedTarget[]> {
  const hinted = messageHint ? pickRepoFromMessage(ctx.config.repos, messageHint) : null;
  const baseCandidates = reposForTicket(ctx, ticket, run);
  const candidates = hinted
    ? [hinted, ...baseCandidates.filter((r) => r.name.toLowerCase() !== hinted.name.toLowerCase())]
    : baseCandidates;

  const upper = ticket.toUpperCase();
  const allPrUrls = [
    ...new Set([
      ...prUrls(run?.pr ?? null),
      ...loadRuns()
        .filter((r) => r.ticket.toUpperCase() === upper)
        .flatMap((r) => prUrls(r.pr)),
    ]),
  ];
  const statusByUrl = new Map(prStatuses(allPrUrls).map((s) => [s.pr, s]));

  const out: ResolvedTarget[] = [];
  for (const repo of candidates) {
    const repoUrls = allPrUrls.filter((u) => u.toLowerCase().includes(`/${repo.github.toLowerCase()}/pull/`));
    const open = await openOwnPulls(ctx.github, repo.github).catch(() => []);
    const matchedPull = pullForTicket(open, allPrUrls, ticket);
    const prUrl = matchedPull?.url ?? repoUrls[0] ?? null;
    const st = prUrl ? statusByUrl.get(prUrl) : undefined;
    out.push({ repo, pull: matchedPull, prUrl, isMerged: st?.state === "merged" });
  }
  return out;
}

async function resolveTarget(
  ctx: Context,
  ticket: string,
  run: RunRecord | null,
  preferStaging = false,
  messageHint?: string,
): Promise<ResolvedTarget | null> {
  const hinted = messageHint ? pickRepoFromMessage(ctx.config.repos, messageHint) : null;
  const baseCandidates = reposForRun(ctx, run);
  const candidates = hinted
    ? [hinted, ...baseCandidates.filter((r) => r.name.toLowerCase() !== hinted.name.toLowerCase())]
    : baseCandidates;
  const ordered = preferStaging ? [...candidates].sort((a, b) => Number(Boolean(b.staging?.enabled)) - Number(Boolean(a.staging?.enabled))) : candidates;
  const urls = prUrls(run?.pr ?? null);
  const statuses = prStatuses(urls);
  const isMerged = statuses.length > 0 && statuses.every((s) => s.state === "merged");

  if (hinted && !baseCandidates.some((r) => r.name.toLowerCase() === hinted.name.toLowerCase())) {
    const open = await openOwnPulls(ctx.github, hinted.github).catch(() => []);
    const matchedPull = pullForTicket(open, urls, ticket);
    if (matchedPull) return { repo: hinted, pull: matchedPull, prUrl: matchedPull.url, isMerged: false };
    return { repo: hinted, pull: null, prUrl: null, isMerged: false };
  }

  for (const repo of ordered) {
    const open = await openOwnPulls(ctx.github, repo.github).catch(() => []);
    const matchedPull = pullForTicket(open, urls, ticket);
    if (matchedPull) return { repo, pull: matchedPull, prUrl: matchedPull.url, isMerged: false };
  }
  const first = ordered[0];
  if (!first) return null;
  return { repo: first, pull: null, prUrl: urls[0] ?? null, isMerged };
}

async function loadTicketObj(ctx: Context, ticketId: string): Promise<Ticket> {
  try {
    return await ctx.tracker.getTicket(ticketId);
  } catch {
    const cached = getTicketInfo(ticketId);
    return {
      id: cached?.linearId || ticketId,
      identifier: ticketId,
      title: cached?.title || ticketId,
      description: "",
      status: cached?.status || "",
      assigneeId: null,
      owner: null,
      labels: cached?.labels ?? [],
      estimate: cached?.estimate ?? null,
      url: cached?.url || "",
    };
  }
}

function historyBlock(messages: ChatMessage[]): string {
  const recent = messages.slice(-10);
  if (recent.length === 0) return "(none)";
  return fence(recent.map((m) => `[${m.role} (${m.mode})]: ${clip(m.text, 1200)}`).join("\n\n"));
}

function journalBlock(ticket: string): string {
  const entries = journalForTicket(ticket).slice(-15);
  if (entries.length === 0) return "(none)";
  return fence(entries.map((e) => `- [${e.kind}] ${e.text}${e.why ? ` (${e.why})` : ""}`).join("\n"));
}

function runSummaryBlock(run: RunRecord | null): string {
  if (!run) return "none";
  const detail = run.detail ? ` — ${clip(run.detail, 500)}` : "";
  return fence(`${run.status}${detail}`);
}

interface AskCheckout {
  target: ResolvedTarget;
  ws: Workspace;
  folder: string;
  base: string;
}

export function askPrompt(
  ticket: Ticket,
  checkouts: Array<{ repo: string; github: string; folder: string; base: string; prUrl: string | null; branch: string | null }>,
  parentRun: RunRecord | null,
  history: ChatMessage[],
  question: string,
): string {
  const multi = checkouts.length > 1;
  const repoLines = checkouts.map((c) => {
    const diffCmd = multi ? `git -C ${c.folder} diff origin/${c.base}...HEAD` : `git diff origin/${c.base}...HEAD`;
    const refNote = c.branch ? `branch \`${c.branch}\` (base \`${c.base}\`)` : `base \`${c.base}\``;
    const pathNote = multi ? `folder \`${c.folder}/\`` : "current directory";
    return `- ${c.repo} (${c.github}): ${pathNote}, ${refNote}, PR: ${c.prUrl ?? "none"}, diff command: \`${diffCmd}\``;
  });
  const intro = multi
    ? `You are answering a developer's question about Linear ticket ${ticket.identifier} across ALL ${checkouts.length} checked-out repositories listed below.`
    : `You are answering a developer's question about Linear ticket ${ticket.identifier} in this repository.`;

  return `${intro}

${SAFETY}

Rules:
- Read-only mode: do NOT modify any files, do NOT run builds or tests, and do NOT commit or push.
- Inspect the real code and git diff in ${multi ? "ALL checked-out repositories below" : "this repository"} to give a grounded, concise, plain-language answer.
- Cite exact file paths and symbols you verified. Never guess or make up code you did not read.
- Never print secrets.

<checked_out_repos>
${repoLines.join("\n")}
</checked_out_repos>

<ticket id="${ticket.identifier}">
Title: ${fence(ticket.title)}
Latest run: ${runSummaryBlock(parentRun)}
${fence(clip(ticket.description, 2500))}
</ticket>

<run_journal>
${journalBlock(ticket.identifier)}
</run_journal>

<model_history>
${fence(formatModelPhasesBlock(ticket.identifier))}
</model_history>

<recent_chat>
${historyBlock(history)}
</recent_chat>

<user_question>
${fence(question)}
</user_question>`;
}

function chatAvailableReposBlock(repos: RepoConfig[], current: RepoConfig): string {
  const others = repos.filter((r) => r.name.toLowerCase() !== current.name.toLowerCase());
  if (others.length === 0) return "";
  const lines = others.map((r) => `- ${r.name} (${r.github})${r.about ? `: ${r.about}` : ""}`);
  return `\n\n<available_repos>\nCurrently checked out: ${current.name} (${current.github}).\nOther configured repositories:\n${lines.join("\n")}\nIf this change actually belongs in one of those other repositories instead of ${current.name}, set "status": "switch_repo" and "targetRepos": ["<repo_name>"]. Foreman then switches there, or asks the user first.\n</available_repos>`;
}

function reworkPlanPrompt(
  ticket: Ticket,
  base: string,
  isNewPr: boolean,
  parentRun: RunRecord | null,
  history: ChatMessage[],
  instruction: string,
  planPath: string,
  repos: RepoConfig[],
  currentRepo: RepoConfig,
  mergedPrUrl: string | null = null,
): string {
  let scopeLine: string;
  if (mergedPrUrl) {
    scopeLine = `The previous PR (${mergedPrUrl}) was already merged into ${base}. You are planning a follow-up fix on a fresh branch from ${base} in ${currentRepo.name} for Linear ticket ${ticket.identifier}. Inspect the current code on ${base} (which already contains the merged PR) and plan the exact fix the developer asked for.`;
  } else if (isNewPr) {
    scopeLine = `You are planning a fresh implementation on a new branch from ${base} in ${currentRepo.name} for Linear ticket ${ticket.identifier} (previous run: ${runSummaryBlock(parentRun)}).`;
  } else {
    scopeLine = `You are planning a developer-requested rework on the open pull request branch in ${currentRepo.name} for Linear ticket ${ticket.identifier} (base branch: ${base}).`;
  }
  return `${scopeLine}

${SAFETY}

IMPORTANT: Read-only planning phase. Do NOT edit repo files or run tests/commits. Write ONLY ${planPath} as JSON:
{
  "status": "ready", "not_needed", "switch_repo", or "blocked",
  "blockedReason": null or "reason",
  "notNeededReason": null or "if status is not_needed, evidence proving no repo needs code changes",
  "targetRepos": ["if status is switch_repo, exact repo name from <available_repos>"],
  "understanding": "what the user is asking to change",
  "rootCause": "relevant code paths verified in this branch",
  "purpose": "what the updated code must do",
  "decisions": [{ "text": "design choice", "why": "reason" }],
  "patternsToMatch": ["house patterns to match"],
  "steps": [{ "file": "path/in/repo", "change": "exact edit to make" }],
  "tests": ["tests and checks to run"],
  "edgeCases": ["edge cases to check"],
  "pathClear": true or false,
  "executorModel": "sonnet" or "opus"
}${chatAvailableReposBlock(repos, currentRepo)}

<ticket id="${ticket.identifier}">
Title: ${fence(ticket.title)}
Latest run: ${runSummaryBlock(parentRun)}
${fence(clip(ticket.description, 2500))}
</ticket>

<recent_chat>
${historyBlock(history)}
</recent_chat>

<user_rework_request>
${fence(instruction)}
</user_rework_request>`;
}

function reworkExecPrompt(
  ticket: Ticket,
  base: string,
  isNewPr: boolean,
  parentRun: RunRecord | null,
  history: ChatMessage[],
  instruction: string,
  resultPath: string,
  planText: string,
  repos: RepoConfig[],
  currentRepo: RepoConfig,
  mergedPrUrl: string | null = null,
): string {
  const planSection = planText ? `\n<architect_plan>\n${fence(planText)}\n</architect_plan>\n` : "";
  let intro: string;
  if (mergedPrUrl) {
    intro = `The previous PR (${mergedPrUrl}) was already merged into ${base}. You are on a fresh follow-up branch from ${base} in ${currentRepo.name} for Linear ticket ${ticket.identifier}. Apply the developer's requested follow-up fix cleanly against the merged code on ${base}, update or add tests, and verify typecheck, lint, and touched tests pass. Foreman will commit, push the fresh branch, and open a follow-up PR.`;
  } else if (isNewPr) {
    intro = `You are on a fresh branch from ${base} in ${currentRepo.name} for Linear ticket ${ticket.identifier} (previous run: ${runSummaryBlock(parentRun)}). Implement the ticket cleanly following the developer's instructions below, update or add tests, and verify typecheck, lint, and touched tests pass. Foreman will commit, push the fresh branch, and open a new PR.`;
  } else {
    intro = `You are on the open pull request branch in ${currentRepo.name} for Linear ticket ${ticket.identifier} (base branch: ${base}). Apply the developer's requested changes cleanly, update or add tests, and verify typecheck, lint, and touched tests pass.`;
  }
  return `${intro}

${SAFETY}

Rules:
- Match existing repo house patterns. Add zero unnecessary comments.
- Do NOT push, and do NOT run git merge, git rebase, or git reset. Foreman commits and pushes after checks pass.
- If the fix belongs in another repository listed in <available_repos>, leave files untouched and return status "switch_repo" with "targetRepos". If no repo needs code changes, return status "not_needed".
- Write ${resultPath} as JSON:
{
  "status": "done", "not_needed", "switch_repo", or "blocked",
  "blockedReason": null or "reason",
  "notNeededReason": null or "reason if no changes needed",
  "targetRepos": ["repo name if switch_repo"],
  "reply": "clear concise reply to the user explaining what you changed and verified",
  "changes": ["one line per change made"],
  "tests": ["checks you ran and that passed"]
}${chatAvailableReposBlock(repos, currentRepo)}
${planSection}
<ticket id="${ticket.identifier}">
Title: ${fence(ticket.title)}
${fence(clip(ticket.description, 2500))}
</ticket>

<recent_chat>
${historyBlock(history)}
</recent_chat>

<user_rework_request>
${fence(instruction)}
</user_rework_request>`;
}

export function reworkPrBody(
  ticket: Ticket,
  _instruction: string,
  result: z.infer<typeof reworkResultSchema>,
  mergedPrUrl: string | null = null,
): string {
  const what = result.changes.length > 0 ? result.changes.map((c, i) => `${i + 1}. ${c}`).join("\n") : `1. ${result.reply || ticket.title}`;
  const tests = result.tests.length > 0 ? result.tests.map((t, i) => `${i + 1}. ${t}`).join("\n") : "1. Verified checks pass";
  const link = ticket.url ? `[${ticket.identifier}](${ticket.url})` : ticket.identifier;
  const followUp = mergedPrUrl ? `\nFollow-up to: ${mergedPrUrl}` : "";
  return `## What\n\n${what}\n\n## Tests\n\n${tests}\n\nLinear: ${link}${followUp}\n\n${pullMarker(ticket.identifier)}`;
}

function formatPlanSummary(plan: z.infer<typeof planResultSchema>): string {
  const lines: string[] = [];
  if (plan.rootCause) lines.push(`Verified paths: ${plan.rootCause}`);
  if (plan.steps.length > 0) {
    lines.push("Steps:");
    plan.steps.forEach((s, i) => lines.push(`${i + 1}. ${s.file}: ${s.change}`));
  }
  if (plan.tests.length > 0) lines.push(`Tests: ${plan.tests.join("; ")}`);
  if (plan.edgeCases.length > 0) lines.push(`Edge cases: ${plan.edgeCases.join("; ")}`);
  return lines.join("\n");
}

export function createChatControl(currentContext: () => Context): ChatControl {
  const active = new Map<string, ActiveChat>();

  function state(rawTicket: string): ChatState {
    const ticket = rawTicket.trim().toUpperCase();
    const current = active.get(ticket);
    return {
      ticket,
      busy: current !== undefined,
      activeMode: current?.mode ?? null,
      waiting: current ? waitingChat(ticket) : null,
      runId: current?.runId ?? null,
      since: current?.since ?? null,
      messages: listChatMessages(ticket),
      stagingChecks: stagingChecksForTicket(ticket),
    };
  }

  function markWorking(ticket: string): void {
    const current = active.get(ticket);
    if (!current) return;
    current.runId = currentRun()?.id ?? null;
    current.since = new Date().toISOString();
    setChatPending(current.messageId, "working");
  }

  function noteIfStopped(ticket: string, mode: ChatMode, parentRun: RunRecord | null, outcome: RunOutcome): void {
    if (outcome.status !== "stopped") return;
    addChatMessage({ ticket, run: parentRun?.id ?? null, role: "assistant", mode, text: stoppedText(mode, outcome.detail), meta: { error: outcome.detail } });
    log("chat.stopped", { ticket, mode, detail: outcome.detail });
  }

  function reportFailure({ ticket, mode, parentRun }: Pick<ChatRequest, "ticket" | "mode" | "parentRun">, err: unknown): void {
    const msg = errorMessage(err);
    addChatMessage({ ticket, run: parentRun?.id ?? null, role: "assistant", mode, text: `${MODE_NAME[mode]} failed: ${msg}`, meta: { error: msg } });
    log("chat.error", { ticket, mode, error: msg });
  }

  function tellingCrashes(request: Pick<ChatRequest, "ticket" | "mode" | "parentRun">, work: () => Promise<RunOutcome>): () => Promise<RunOutcome> {
    return async () => {
      try {
        return await work();
      } catch (err) {
        if (!(err instanceof StopError)) reportFailure(request, err);
        throw err;
      }
    };
  }

  async function runAsk(ctx: Context, ticketId: string, question: string, parentRun: RunRecord | null, history: ChatMessage[]): Promise<void> {
    const tctx = contextForTicket(ctx, ticketId);
    const ticket = await loadTicketObj(tctx, ticketId);
    const targets = await resolveAllTargets(tctx, ticketId, parentRun, question);
    const model = tctx.rules.orchestrator.enabled ? tctx.rules.orchestrator.planModel : (tctx.rules.engines["claude-code"]?.model ?? "opus");
    const effort = resolvePhaseEffort(slotEffort(tctx.rules, "plan"), "plan", "simple");
    const fallbackModel = fallbackFor(model, tctx.rules.engines["claude-code"]?.fallbackModel ?? null);

    let rootDir: string | null = null;
    const checkouts: AskCheckout[] = [];
    try {
      if (targets.length === 0) throw new Error("No repository is associated with this ticket yet.");
      rootDir = await mkdtemp(join(tmpdir(), "foreman-ask-"));
      const outDir = join(rootDir, "out");
      await mkdir(outDir, { recursive: true });

      for (const target of targets) {
        const folder = repoFolderName(target.repo.github, target.repo.name);
        const ws: Workspace = {
          root: rootDir,
          repo: target.repo.github,
          repoDir: join(rootDir, folder),
          outDir,
          author: tctx.config.git,
          persistent: false,
        };
        const base = target.pull?.baseRef || (await tctx.git.baseBranch(target.repo.github, tctx.rules.pr.baseBranch));
        const ref = target.pull ? target.pull.headRef : base;
        await tctx.git.checkoutWorktree(ws, target.repo.github, ref, { detach: true });
        checkouts.push({ target, ws, folder, base });
      }

      const repoDirs = checkouts.map((c) => c.ws.repoDir);
      const cwd = checkouts.length === 1 ? checkouts[0]!.ws.repoDir : rootDir;
      const prompt = askPrompt(
        ticket,
        checkouts.map((c) => ({
          repo: c.target.repo.name,
          github: c.target.repo.github,
          folder: c.folder,
          base: c.base,
          prUrl: c.target.prUrl,
          branch: c.target.pull?.headRef ?? null,
        })),
        parentRun,
        history,
        question,
      );
      const res = await tctx.engine.run({
        cwd,
        repoDirs,
        extraDirs: repoDirs,
        outDir,
        prompt,
        guidelines: "",
        repoInstructions: runInstructions(repoDirs),
        budgetUsd: 1.5,
        timeoutMs: 5 * 60_000,
        stallMs: tctx.rules.limits.stallMinutes * 60_000,
        model,
        fallbackModel,
        effort,
        allowedTools: askTools(checkouts.flatMap((c) => [c.folder, c.ws.repoDir])),
        access: "inspect",
        phase: "chat-ask",
      });
      const repoList = checkouts.map((c) => c.target.repo.github).join(", ");
      const prList = checkouts.map((c) => c.target.prUrl).filter((u): u is string => Boolean(u)).join(", ") || null;
      recordModelPhase({
        ticket: ticketId,
        runId: parentRun?.id ?? null,
        repo: repoList,
        phase: "chat-ask",
        model,
        effort,
        costUsd: res.costUsd,
        summary: clip(question, 160),
      });
      const replyText = res.output.trim() || "I inspected the code but did not produce a text reply.";
      addChatMessage({
        ticket: ticketId,
        run: parentRun?.id ?? null,
        role: "assistant",
        mode: "ask",
        text: replyText,
        meta: { model, effort, pr: prList },
        costUsd: res.costUsd,
      });
      log("chat.reply", { ticket: ticketId, mode: "ask", model, effort, repos: checkouts.length, costUsd: res.costUsd });
    } catch (err) {
      addChatMessage({
        ticket: ticketId,
        run: parentRun?.id ?? null,
        role: "assistant",
        mode: "ask",
        text: `Could not answer: ${errorMessage(err)}`,
        meta: { error: errorMessage(err) },
      });
      log("chat.error", { ticket: ticketId, mode: "ask", error: errorMessage(err) });
    } finally {
      for (const c of checkouts) {
        await tctx.git.removeWorktree(c.ws.repoDir).catch(() => undefined);
      }
      if (rootDir) await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function checkoutReworkTarget(
    tctx: Context,
    ws: Awaited<ReturnType<Context["git"]["createTicketWorkspace"]>>,
    repo: RepoConfig,
    target: ResolvedTarget,
    ticket: Ticket,
  ): Promise<{ branch: string; wanted: string; base: string; isNewPr: boolean; type: string }> {
    const type = prType(ticket, tctx.rules.pr);
    if (target.pull) {
      await tctx.git.checkoutWorktree(ws, repo.github, target.pull.headRef);
      await ensureRepoDeps(ws.repoDir, repo);
      return {
        branch: target.pull.headRef,
        wanted: target.pull.headRef,
        base: target.pull.baseRef || tctx.rules.pr.baseBranch,
        isNewPr: false,
        type,
      };
    }
    const base = await tctx.git.baseBranch(repo.github, tctx.rules.pr.baseBranch);
    await tctx.git.checkoutWorktree(ws, repo.github, base, { detach: true });
    const wanted = target.isMerged ? branchName(type, `${ticket.title} followup`) : branchName(type, ticket.title);
    const branch = await freeBranch(tctx, [ws], wanted, ticket.identifier);
    await tctx.git.checkoutNew(ws, branch);
    await ensureRepoDeps(ws.repoDir, repo);
    return { branch, wanted, base, isNewPr: true, type };
  }

  async function pushReworkBranch(
    tctx: Context,
    { ws, sha }: Mark,
    branch: string,
    wanted: string,
    ticket: Ticket,
    isNewPr: boolean,
  ): Promise<string> {
    try {
      await tctx.git.push(ws, branch, sha);
      return branch;
    } catch (err) {
      if (!isNewPr || !isPushBranchRejected(err)) throw err;
      const fallback = await freeBranch(tctx, [ws], wanted, ticket.identifier);
      log("chat.rework_branch_fallback", { ticket: ticket.identifier, from: branch, to: fallback });
      await tctx.git.push(ws, fallback, sha);
      return fallback;
    }
  }

  async function buildSwitchedTarget(
    tctx: Context,
    ticketId: string,
    fromRepo: RepoConfig,
    requestedRepos: string[],
    reason: string,
  ): Promise<ResolvedTarget | null> {
    const nextName = resolveTargetRepoNames(tctx.config, requestedRepos).find((n) => n.toLowerCase() !== fromRepo.name.toLowerCase());
    const nextRepo = nextName ? tctx.config.repos.find((r) => r.name === nextName) : undefined;
    if (!nextRepo) return null;
    log("chat.rework_switch_repo", { ticket: ticketId, from: fromRepo.name, to: nextRepo.name, reason });
    addJournal({ ticket: ticketId, kind: "decision", text: `Switched rework repo from ${fromRepo.name} to ${nextRepo.name}`, why: reason, by: "chat", source: "dashboard" });
    const activeId = currentRun()?.id;
    if (activeId) updateRunRepo(activeId, nextRepo.github);
    const open = await openOwnPulls(tctx.github, nextRepo.github).catch(() => []);
    const matchedPull = pullForTicket(open, [], ticketId);
    return { repo: nextRepo, pull: matchedPull, prUrl: matchedPull?.url ?? null, isMerged: false };
  }

  function askAboutRepo(ticketId: string, parentRun: RunRecord | null, text: string, meta: ChatMessage["meta"], costUsd: number): RunOutcome {
    addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text, meta, costUsd });
    log("chat.reply", { ticket: ticketId, mode: "rework", otherRepo: true });
    return { status: "done", detail: clip(text, 420) };
  }

  async function runRework(ctx: Context, ticketId: string, instruction: string, parentRun: RunRecord | null, history: ChatMessage[]): Promise<void> {
    const tctx = contextForTicket(ctx, ticketId);
    const initialTarget = await resolveTarget(tctx, ticketId, parentRun, false, instruction);
    if (!initialTarget) {
      addChatMessage({
        ticket: ticketId,
        run: parentRun?.id ?? null,
        role: "assistant",
        mode: "rework",
        text: "No repository found for this ticket.",
        meta: { error: "no repo" },
      });
      log("chat.reply", { ticket: ticketId, mode: "rework", error: "no repo" });
      return;
    }

    const ticket = await loadTicketObj(tctx, ticketId);

    const outcome = await withRun(
      tctx,
      { kind: "chat", ticket: ticketId, repo: initialTarget.repo.github, pr: initialTarget.pull?.url ?? null, reason: clip(instruction, 120), parent: parentRun?.id ?? null },
      tellingCrashes({ ticket: ticketId, mode: "rework", parentRun }, async () => {
        markWorking(ticketId);
        let target = initialTarget;
        let currentInstruction = instruction;
        let totalCost = 0;
        let switched = false;

        for (;;) {
          const repo = target.repo;
          const folder = repoFolderName(repo.github, repo.name);
          const ws = await tctx.git.createTicketWorkspace(ticketId, repo.github, folder);
          let prUrl = target.pull?.url ?? null;
          let switchTo: { target: ResolvedTarget; reason: string } | null = null;
          try {
            const { branch, wanted, base, isNewPr, type } = await checkoutReworkTarget(tctx, ws, repo, target, ticket);
            const mergedPrUrl = !target.pull && target.isMerged ? target.prUrl : null;
            const start = await tctx.git.head(ws);
            let planSummary = "";
            const execModel = tctx.rules.orchestrator.executeModel;
            const configuredFallback = tctx.rules.engines["claude-code"]?.fallbackModel ?? null;

            if (tctx.rules.orchestrator.enabled && tctx.engine.name === "claude-code") {
              const planPath = join(ws.outDir, "chat-plan.json");
              const planModel = tctx.rules.orchestrator.planModel;
              const planEffort = resolvePhaseEffort(slotEffort(tctx.rules, "plan"), "plan", "standard");
              try {
                const planRun = await engineRun(
                  tctx,
                  ws,
                  reworkPlanPrompt(ticket, base, isNewPr, parentRun, history, currentInstruction, planPath, tctx.config.repos, repo, mergedPrUrl),
                  1.2,
                  {
                    model: planModel,
                    fallbackModel: fallbackFor(planModel, configuredFallback),
                    effort: planEffort,
                    allowedTools: planToolsFor(tctx.rules.engines["claude-code"]?.allowedTools ?? []),
                    access: "report",
                    phase: "chat-plan",
                  },
                );
                totalCost += planRun.costUsd;
                const parsedPlan = readResult(planPath, planResultSchema);
                await tctx.git.resetHard(ws, start).catch(() => undefined);
                if (parsedPlan.status === "switch_repo") {
                  const reason = parsedPlan.understanding || parsedPlan.historyFindings || "fix belongs in another repo";
                  const msg = replyInsteadOfSwitch(tctx, { ticket: ticketId, parentRun, from: repo, asked: parsedPlan.targetRepos, reason, switched });
                  if (msg) return askAboutRepo(ticketId, parentRun, msg, { model: planModel, pr: prUrl }, totalCost);
                  const next = await buildSwitchedTarget(tctx, ticketId, repo, parsedPlan.targetRepos, reason);
                  if (next) switchTo = { target: next, reason };
                }
                if (!switchTo && parsedPlan.status === "not_needed") {
                  const msg = parsedPlan.notNeededReason || parsedPlan.understanding || "No code changes are needed.";
                  addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text: msg, meta: { model: planModel, pr: prUrl }, costUsd: totalCost });
                  log("chat.reply", { ticket: ticketId, mode: "rework", notNeeded: true });
                  return { status: "done", detail: `no changes needed: ${msg}` };
                }
                if (!switchTo && parsedPlan.status === "blocked") {
                  const msg = parsedPlan.blockedReason || "blocked during planning";
                  addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text: `Stopped: ${msg}`, meta: { model: planModel, pr: prUrl, error: msg }, costUsd: totalCost });
                  log("chat.reply", { ticket: ticketId, mode: "rework", blocked: true });
                  return { status: "failed", detail: msg };
                }
                if (!switchTo) planSummary = formatPlanSummary(parsedPlan);
              } catch (err) {
                if (err instanceof StopError) throw err;
                await tctx.git.resetHard(ws, start).catch(() => undefined);
              }
            }

            if (switchTo) {
              switched = true;
              currentInstruction = `${instruction}\n\nAlready checked ${repo.name}: ${switchTo.reason}. Now check and fix in ${switchTo.target.repo.name}.`;
              target = switchTo.target;
              continue;
            }

            const resultPath = join(ws.outDir, "chat-rework-result.json");
            const execEffort = resolvePhaseEffort(slotEffort(tctx.rules, "execute"), "execute", "standard");
            const execRun = await engineRun(
              tctx,
              ws,
              reworkExecPrompt(ticket, base, isNewPr, parentRun, history, currentInstruction, resultPath, planSummary, tctx.config.repos, repo, mergedPrUrl),
              Math.max(1, tctx.rules.limits.costCapUsd - totalCost),
              {
                model: execModel,
                fallbackModel: fallbackFor(execModel, configuredFallback),
                effort: execEffort,
                phase: "chat-rework",
              },
            );
            totalCost += execRun.costUsd;
            const result = readResult(resultPath, reworkResultSchema);
            if (result.status === "switch_repo") {
              const reason = result.reply || "fix belongs in another repo";
              const msg = replyInsteadOfSwitch(tctx, { ticket: ticketId, parentRun, from: repo, asked: result.targetRepos, reason, switched });
              if (msg) return askAboutRepo(ticketId, parentRun, msg, { model: execModel, effort: execEffort, pr: prUrl }, totalCost);
              const next = await buildSwitchedTarget(tctx, ticketId, repo, result.targetRepos, reason);
              if (next) {
                switched = true;
                currentInstruction = `${instruction}\n\nAlready checked ${repo.name}: ${reason}. Now check and fix in ${next.repo.name}.`;
                target = next;
                continue;
              }
            }
            if (result.status === "not_needed") {
              const msg = result.notNeededReason || result.reply || "No code changes were needed.";
              addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text: msg, meta: { model: execModel, effort: execEffort, pr: prUrl }, costUsd: totalCost });
              log("chat.reply", { ticket: ticketId, mode: "rework", notNeeded: true });
              return { status: "done", detail: `no changes needed: ${msg}` };
            }
            if (result.status === "blocked") {
              const msg = result.blockedReason || "blocked";
              addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text: `Could not apply rework: ${msg}`, meta: { model: execModel, pr: prUrl, error: msg }, costUsd: totalCost });
              log("chat.reply", { ticket: ticketId, mode: "rework", blocked: true });
              return { status: "failed", detail: msg };
            }

            const commitMsg = isNewPr
              ? prTitle(mergedPrUrl ? "fix" : type, null, result.changes[0] || ticket.title, ticketId)
              : `fix: address rework request (${ticketId})`;
            const committed = await tctx.git.squashSince(ws, start, commitMsg);
            if (!committed) {
              const msg = result.reply || "No code changes were needed.";
              addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text: msg, meta: { model: execModel, effort: execEffort, pr: prUrl }, costUsd: totalCost });
              log("chat.reply", { ticket: ticketId, mode: "rework", committed: false });
              return { status: "done", detail: "no changes made" };
            }

            const sha = await tctx.git.head(ws);
            const gates = await guardFixDiff(tctx, { ws, sha }, start, repo.name);
            const report = await runVerify(ws, repo);
            if (report.failures.length > 0 || gates.fix.length > 0) {
              await tctx.git.resetHard(ws, start).catch(() => undefined);
              const failedList = [...report.failures.map((f) => f.command), ...gates.fix].join("; ");
              const msg = `Not pushed because checks failed: ${failedList}`;
              addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text: msg, meta: { model: execModel, effort: execEffort, pr: prUrl, error: failedList }, costUsd: totalCost });
              log("chat.reply", { ticket: ticketId, mode: "rework", held: true });
              return { status: "failed", detail: msg };
            }

            checkpoint();
            const pushedBranch = await pushReworkBranch(tctx, { ws, sha }, branch, wanted, ticket, isNewPr);
            const shortSha = sha.slice(0, 7);
            const changesList = result.changes.length > 0 ? `\n\nChanges:\n${result.changes.map((c) => `- ${c}`).join("\n")}` : "";
            const checksList = result.tests.length > 0 ? `\n\nChecks:\n${result.tests.map((t) => `- ${t}`).join("\n")}` : "";

            let prNumber: number;
            if (target.pull) {
              prNumber = target.pull.number;
              prUrl = target.pull.url;
              await tctx.github
                .addComment(repo.github, prNumber, `Updated in \`${shortSha}\`.${changesList}\n\n${marker({ chat: 1, sha: shortSha })}`)
                .catch(() => undefined);
              if (parentRun && (parentRun.status === "failed" || parentRun.status === "stopped" || parentRun.status === "question")) {
                const combinedPrs = [...new Set([...prUrls(parentRun.pr), prUrl])].join(" ");
                const combinedRepos = [...new Set([...parentRun.repo.split(/,\s*/).filter(Boolean), repo.github])].join(", ");
                promoteRunToReview(parentRun.id, combinedPrs, `PR #${prNumber} updated (rework)`, combinedRepos);
                for (const q of questionsForRun(parentRun.id)) {
                  if (q.status === "open") {
                    answerQuestion(q.id, { answer: `Resolved via rework (PR #${prNumber})`, decision: null, by: "foreman", via: "dashboard" });
                  }
                }
              }
            } else {
              const opened = await tctx.github.createPull(repo.github, {
                title: commitMsg,
                body: reworkPrBody(ticket, currentInstruction, result, mergedPrUrl),
                head: pushedBranch,
                base,
                draft: tctx.rules.pr.draft,
              });
              prNumber = opened.number;
              prUrl = opened.url;
              if (parentRun) {
                const combinedPrs = [...new Set([...prUrls(parentRun.pr), prUrl])].join(" ");
                const combinedRepos = [...new Set([...parentRun.repo.split(/,\s*/).filter(Boolean), repo.github])].join(", ");
                promoteRunToReview(parentRun.id, combinedPrs, mergedPrUrl ? "Follow-up PR opened (rework)" : "PR opened (rework)", combinedRepos);
                for (const q of questionsForRun(parentRun.id)) {
                  if (q.status === "open") {
                    answerQuestion(q.id, { answer: `Resolved via rework (PR #${prNumber})`, decision: null, by: "foreman", via: "dashboard" });
                  }
                }
              }
              await tctx.tracker.setStatus(ticket.id, tctx.rules.pick.team, tctx.rules.statuses.done).catch(() => undefined);
              saveTicketInfo(ticket, tctx.rules.statuses.done);
              await tctx.notify.send({
                kind: "opened",
                ticket: ticket.identifier,
                ticketId: ticket.id,
                title: ticket.title,
                url: prUrl,
                detail: mergedPrUrl ? `Opened follow-up PR #${prNumber} in ${repo.name} after rework.` : `Opened PR #${prNumber} in ${repo.name} from rework.`,
              });
            }

            const defaultReply = isNewPr
              ? `Pushed fresh branch \`${pushedBranch}\` (${shortSha}) in \`${repo.name}\` and opened PR #${prNumber}: ${prUrl}`
              : `Pushed rework commit ${shortSha} to PR #${prNumber}.`;
            const openedNote = isNewPr && result.reply ? `\n\nOpened PR #${prNumber} in \`${repo.name}\` on \`${pushedBranch}\`: ${prUrl}` : "";
            const followUpNote = mergedPrUrl ? `\n\nThe earlier PR is already merged (${mergedPrUrl}), so this went into a new one.` : "";
            const replyText = `${result.reply || defaultReply}${openedNote}${followUpNote}${changesList}${checksList}`;

            addJournal({ ticket: ticketId, kind: "decision", text: `Reworked in ${repo.name} (${shortSha}): ${clip(instruction, 200)}`, why: result.changes.join("; "), by: "chat", source: "dashboard" });
            addChatMessage({
              ticket: ticketId,
              run: parentRun?.id ?? null,
              role: "assistant",
              mode: "rework",
              text: replyText,
              meta: { model: execModel, effort: execEffort, pr: prUrl, sha: shortSha },
              costUsd: totalCost,
            });
            log("chat.reply", { ticket: ticketId, mode: "rework", repo: repo.name, sha: shortSha, pr: prUrl, costUsd: totalCost });
            return { status: "done", pr: prUrl, detail: isNewPr ? `opened PR #${prNumber} in ${repo.name}` : `pushed ${shortSha} to PR #${prNumber}` };
          } catch (err) {
            if (err instanceof StopError) throw err;
            const msg = errorMessage(err);
            addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "rework", text: `Rework failed: ${msg}`, meta: { pr: prUrl, error: msg } });
            log("chat.error", { ticket: ticketId, mode: "rework", error: msg });
            return { status: "failed", detail: msg };
          } finally {
            await tctx.git.cleanup(ws);
          }
        }
      }),
      { canCancel: true },
    );
    noteIfStopped(ticketId, "rework", parentRun, outcome);
  }

  async function runStagingFromChat(ctx: Context, ticketId: string, focus: string, parentRun: RunRecord | null): Promise<void> {
    const tctx = contextForTicket(ctx, ticketId);
    const target = await resolveTarget(tctx, ticketId, parentRun, true);
    if (!target) {
      addChatMessage({
        ticket: ticketId,
        run: parentRun?.id ?? null,
        role: "assistant",
        mode: "staging",
        text: "No repository found for this ticket to test on staging.",
        meta: { error: "no repo" },
      });
      log("chat.reply", { ticket: ticketId, mode: "staging", error: "no repo" });
      return;
    }

    const repo = target.repo;
    const ticket = await loadTicketObj(tctx, ticketId);

    const outcome = await withRun(
      tctx,
      { kind: "staging", ticket: ticketId, repo: repo.github, pr: target.prUrl, reason: clip(focus || "Staging verification", 120), parent: parentRun?.id ?? null },
      tellingCrashes({ ticket: ticketId, mode: "staging", parentRun }, async () => {
        markWorking(ticketId);
        const ws = await tctx.git.createWorkspace(repo.github);
        try {
          let targetUrl: string | null = null;
          if (target.pull) {
            await tctx.git.checkoutWorktree(ws, repo.github, target.pull.headRef, { detach: true });
            targetUrl = await findPreviewUrl(tctx, repo.github, target.pull.headSha, repo.staging, target.pull.number);
          } else {
            const base = await tctx.git.baseBranch(repo.github, tctx.rules.pr.baseBranch);
            await tctx.git.checkoutWorktree(ws, repo.github, base, { detach: true });
            targetUrl = resolveStagingBaseUrl(repo) || null;
          }

          const check = await runStagingVerification(tctx, {
            ticket,
            repo,
            ws,
            phase: target.pull ? "before_merge" : "after_merge",
            prUrl: target.prUrl,
            targetUrl,
            userFocus: focus || undefined,
          });
          const checkLines = check.details.checks.map((c) => `- ${c.status === "passed" ? "✓" : "✗"} ${c.name}${c.detail ? `: ${c.detail}` : ""}`).join("\n");
          const replyText = [
            `Staging verification **${check.status.toUpperCase()}** on \`${check.targetUrl}\``,
            check.summary,
            checkLines,
          ]
            .filter(Boolean)
            .join("\n\n");

          addChatMessage({
            ticket: ticketId,
            run: parentRun?.id ?? null,
            role: "assistant",
            mode: "staging",
            text: replyText,
            meta: {
              stagingCheckId: check.id,
              stagingStatus: check.status,
              targetUrl: check.targetUrl,
              screenshots: check.screenshots,
              pr: target.prUrl,
            },
            costUsd: check.costUsd,
          });
          log("chat.reply", { ticket: ticketId, mode: "staging", status: check.status, stagingCheckId: check.id });
          return { status: check.status === "failed" ? "failed" : "done", detail: `staging ${check.status}: ${check.summary}` };
        } catch (err) {
          if (err instanceof StopError) throw err;
          const msg = errorMessage(err);
          addChatMessage({ ticket: ticketId, run: parentRun?.id ?? null, role: "assistant", mode: "staging", text: `Staging check failed: ${msg}`, meta: { error: msg } });
          log("chat.error", { ticket: ticketId, mode: "staging", error: msg });
          return { status: "failed", detail: msg };
        } finally {
          await tctx.git.removeWorktree(ws.repoDir).catch(() => undefined);
          await tctx.git.cleanup(ws).catch(() => undefined);
        }
      }),
      { canCancel: true },
    );
    noteIfStopped(ticketId, "staging", parentRun, outcome);
  }

  async function handle(request: ChatRequest): Promise<void> {
    const { ticket, mode, text, parentRun, history } = request;
    const ctx = { ...currentContext(), runId: randomUUID().slice(0, 8) };
    if (mode === "ask") {
      markWorking(ticket);
      return runAsk(ctx, ticket, text, parentRun, history);
    }
    if (mode === "rework") return runRework(ctx, ticket, text, parentRun, history);
    return runStagingFromChat(ctx, ticket, text === DEFAULT_STAGING_TEXT ? "" : text, parentRun);
  }

  async function launch(request: ChatRequest): Promise<void> {
    active.set(request.ticket, { mode: request.mode, messageId: request.messageId, runId: null, since: new Date().toISOString() });
    try {
      await handle(request);
    } catch (err) {
      reportFailure(request, err);
    } finally {
      active.delete(request.ticket);
      setChatPending(request.messageId, null);
    }
  }

  function cancel(rawTicket: string): ChatState {
    const ticket = rawTicket.trim().toUpperCase();
    if (!active.has(ticket) || !cancelWaiting(ticket)) throw new ChatRefused(`nothing is waiting for ${ticket}. If it already started, use Stop`);
    return state(ticket);
  }

  function closePending(message: ChatMessage, text: string): void {
    setChatPending(message.id, null);
    addChatMessage({ ticket: message.ticket, run: message.run, role: "assistant", mode: message.mode, text, meta: { error: "restarted" } });
    log("chat.cut_off", { ticket: message.ticket, mode: message.mode, message: message.id });
  }

  function resumeMessage(message: ChatMessage): void {
    const all = listChatMessages(message.ticket);
    const answered = all.some((m) => m.id > message.id && m.role === "assistant" && m.mode === message.mode);
    if (answered) return setChatPending(message.id, null);
    if (message.mode === "ask" || message.meta.pending === "working") return closePending(message, CUT_OFF);
    if (readControl().halted) return closePending(message, HALTED_AT_START);
    log("chat.resumed", { ticket: message.ticket, mode: message.mode, message: message.id });
    void launch({
      ticket: message.ticket,
      mode: message.mode,
      text: message.text,
      messageId: message.id,
      parentRun: latestTicketRun(message.ticket, message.run),
      history: all.filter((m) => m.id < message.id),
    });
  }

  function resumePending(): void {
    pendingChatMessages().forEach(resumeMessage);
  }

  async function send(rawTicket: string, input: ChatSendInput): Promise<{ accepted: boolean; message: ChatMessage; state: ChatState }> {
    const ticket = rawTicket.trim().toUpperCase();
    const text = input.message.trim();
    if (!text && input.mode !== "staging") throw new ChatRefused("enter a message");
    if (text.length > 4000) throw new ChatRefused("message is too long (max 4000 chars)");
    if (active.has(ticket)) throw new ChatRefused(`a ${active.get(ticket)?.mode} request is already running for ${ticket}`);
    if (input.mode !== "ask") {
      if (readControl().halted) throw new ChatRefused("Foreman is halted. Resume before running rework or staging checks");
      if (isTicketActive(ticket)) throw new ChatRefused(`${ticket} already has an active run in progress`);
    }

    const parentRun = latestTicketRun(ticket, input.runId);
    const history = listChatMessages(ticket);
    const displayMsg = text || DEFAULT_STAGING_TEXT;
    const savedUserMsg = addChatMessage({
      ticket,
      run: parentRun?.id ?? null,
      role: "user",
      mode: input.mode,
      text: displayMsg,
      meta: { pending: "queued" },
    });

    log("chat.started", { ticket, mode: input.mode, run: parentRun?.id ?? null });
    void launch({ ticket, mode: input.mode, text: displayMsg, messageId: savedUserMsg.id, parentRun, history });

    return { accepted: true, message: savedUserMsg, state: state(ticket) };
  }

  return { state, send, cancel, resumePending };
}
