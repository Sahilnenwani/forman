import type { Context } from "./context.js";
import { ensureRepoDeps } from "./deps.js";
import type { BranchCommit, Workspace } from "./git.js";
import type { Pull, Thread } from "./github/client.js";
import { addJournal } from "./journal.js";
import { errorMessage, log } from "./log.js";
import { marker, markReply } from "./markers.js";
import { PULL_URL } from "./pr-facts.js";
import { restartNotes } from "./prompts.js";
import { handledFields, numbered, type FixJob } from "./round-history.js";
import { currentRun } from "./run-context.js";
import { guardFixDiff, rebuildFromTicket, type Rebuilt, type RepoConfig } from "./runner.js";
import { checkpoint, findRun, StopError, ticketRunFor, type RunOutcome } from "./runs.js";
import { isBotThread } from "./watch-decision.js";

const FIX_SUBJECT = "fix: address review findings round";
const REBUILD_SUBJECT = "fix: rebuild from the ticket";
const OWN_SUBJECTS = [FIX_SUBJECT, REBUILD_SUBJECT, "merge: sync with", "merge: resolve conflicts with"];

export interface OwnPull {
  repo: string;
  pull: Pull;
  ticket: string;
}

export interface RoundResult {
  body: string;
  outcome: RunOutcome;
}

export class StartOver extends Error {
  constructor(
    readonly reason: string,
    readonly advice = "",
  ) {
    super(`start over: ${reason}`);
    this.name = "StartOver";
  }
}

export function fixSubject(round: number, ticket: string): string {
  return `${FIX_SUBJECT} ${round} (${ticket})`;
}

export function pullBase(ctx: Context, own: OwnPull): string {
  return own.pull.baseRef || ctx.rules.pr.baseBranch;
}

export async function branchStart(ctx: Context, own: OwnPull, ws: Workspace): Promise<string> {
  const base = pullBase(ctx, own);
  await ctx.git.fetchBranch(ws, base);
  return ctx.git.mergeBase(ws, base);
}

export interface FindingCheck {
  strikes: string[];
  missed: number;
}

interface PlacedThread extends Thread {
  line: number;
}

function placed(threads: Thread[]): PlacedThread[] {
  return threads.filter((t): t is PlacedThread => isBotThread(t) && t.line !== null);
}

async function writtenBy(ctx: Context, ws: Workspace, thread: PlacedThread, commits: BranchCommit[]): Promise<number> {
  const sha = await ctx.git.blameLine(ws, thread.path, thread.line).catch(() => "");
  return commits.findIndex((c) => c.sha === sha);
}

export async function checkFindings(ctx: Context, own: OwnPull, job: FixJob, ws: Workspace): Promise<FindingCheck> {
  const threads = placed(job.work.threads);
  if (threads.length === 0) return { strikes: [], missed: 0 };
  try {
    const since = job.history.restartSha ?? (await branchStart(ctx, own, ws));
    const commits = await ctx.git.branchCommits(ws, since);
    const authors = await Promise.all(threads.map((t) => writtenBy(ctx, ws, t, commits)));
    const inFixes = threads.filter((_, i) => commits[authors[i] ?? -1]?.subject.startsWith(FIX_SUBJECT));
    const missed = authors.filter((at) => at > 0).length;
    if (missed > 0) noteMissed(own.ticket, missed, threads.length);
    return { strikes: [...new Set(inFixes.map((t) => t.path))], missed };
  } catch (err) {
    log("restart.check_error", { pr: own.pull.url, error: errorMessage(err) });
    return { strikes: [], missed: 0 };
  }
}

function noteMissed(ticket: string, missed: number, total: number): void {
  addJournal({
    ticket,
    kind: "note",
    text: `Reviewer check: ${missed} of ${total} new findings are in code the reviewer had already read in an earlier round`,
    why: "the earlier review missed them, so Foreman reads the whole pull request itself before it calls it ready",
    by: "foreman",
    source: "foreman",
  });
}

export function repeatedFiles(check: FindingCheck, job: FixJob): string[] {
  return check.strikes.filter((file) => job.history.struck.includes(file));
}

function fileList(files: string[]): string {
  return files.map((f) => `\`${f}\``).join(", ");
}

export function brokeAgain(files: string[]): StartOver {
  return new StartOver(`the fixes themselves keep breaking ${fileList(files)}: this is the second time a review found a bug in code that a fix round wrote there`);
}

async function otherPeoplesCommits(ctx: Context, ws: Workspace, from: string): Promise<string[]> {
  const later = (await ctx.git.branchCommits(ws, from)).slice(0, -1);
  return later.filter((c) => !OWN_SUBJECTS.some((own) => c.subject.startsWith(own))).map((c) => c.subject);
}

export function siblingPulls(own: OwnPull): string[] {
  const urls = ticketRunFor(own.ticket, own.pull.url)?.pr?.split(" ") ?? [];
  return urls.filter((url) => url !== own.pull.url && PULL_URL.test(url));
}

export function repoOf(url: string): string {
  return PULL_URL.exec(url)?.[1] ?? url;
}

export function repoFor(ctx: Context, github: string): RepoConfig {
  const repo = ctx.config.repos.find((r) => r.github === github);
  if (!repo) throw new Error(`${github} is not in Foreman's list of repos`);
  return repo;
}

interface NewVersion {
  sha: string;
  built: Rebuilt;
}

async function buildAgain(ctx: Context, own: OwnPull, job: FixJob, ws: Workspace, start: string, cause: StartOver): Promise<NewVersion> {
  if (job.history.restartSha) throw new Error("it was already started over once and the same kind of problem came back");
  const repo = repoFor(ctx, own.repo);
  await ctx.git.abortMerge(ws).catch(() => undefined);
  await ctx.git.resetHard(ws, start);
  const from = await branchStart(ctx, own, ws);
  const others = await otherPeoplesCommits(ctx, ws, from);
  if (others.length > 0) throw new Error(`the branch also has changes Foreman did not make in a fix round (${others.slice(0, 3).join("; ")}), and starting over would drop them`);
  const ticket = await ctx.tracker.getTicket(own.ticket);
  addJournal({ ticket: own.ticket, kind: "decision", text: `Starting over from a clean copy instead of fix round ${job.round}`, why: cause.reason, by: "orchestrator", source: "foreman" });
  await ctx.git.resetHard(ws, from);
  await ensureRepoDeps(ws.repoDir, repo);
  const siblings = siblingPulls(own);
  const notes = restartNotes({ reason: cause.reason, advice: cause.advice, priorRounds: job.history.summaries, work: job.work, siblings });
  const built = await rebuildFromTicket(ctx, { repo, ws, base: pullBase(ctx, own), start: from }, ticket, notes, siblings.map(repoOf));
  if (built.problem) throw new Error(`the new version is not good enough to push, ${built.problem}`);
  const committed = await ctx.git.squashSince(ws, start, `${REBUILD_SUBJECT} after repeated review findings (${own.ticket})`);
  if (!committed) throw new Error("the new version came out the same as the old one");
  const sha = await ctx.git.head(ws);
  await guardFixDiff(ctx, { ws, sha }, from, repo.name);
  checkpoint();
  await ctx.git.push(ws, own.pull.headRef, sha);
  return { sha, built };
}

async function answerThread(ctx: Context, thread: Thread, short: string): Promise<void> {
  if (!thread.id) return;
  try {
    await ctx.github.replyThread(thread.id, markReply(`The whole change was built again from the ticket in ${short}, so this code is replaced.`));
    if (isBotThread(thread) && thread.lastIsBot) await ctx.github.resolveThread(thread.id);
  } catch (err) {
    log("restart.thread_error", { thread: thread.id, error: errorMessage(err) });
  }
}

async function tellReviewers(ctx: Context, own: OwnPull, threads: Thread[], { sha, built }: NewVersion): Promise<void> {
  await ctx.github.updatePullBody(own.repo, own.pull.number, built.body).catch((err: unknown) => log("restart.body_error", { pr: own.pull.url, error: errorMessage(err) }));
  for (const thread of threads) await answerThread(ctx, thread, sha.slice(0, 7));
}

function runStart(): string {
  const id = currentRun()?.id;
  return (id ? findRun(id)?.startedAt : null) ?? new Date().toISOString();
}

function restartComment(job: FixJob, start: string, { sha, built }: NewVersion, cause: StartOver): string {
  const fields = handledFields({ ...job, work: { ...job.work, conflictBase: null } }, start);
  return [
    `Started over in \`${sha.slice(0, 7)}\`.`,
    `Why: ${cause.reason}. So the whole change was built again from the ticket instead of being patched once more.`,
    cause.advice ? `What had to be different: ${cause.advice}` : "",
    numbered("What the new version does:", built.result.changes),
    numbered("Checks:", built.result.tests),
    marker({ round: job.round, sha, restart: runStart(), ...fields }),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

export async function askPerson(ctx: Context, own: OwnPull, job: FixJob, start: string, reason: string, why: string): Promise<RoundResult> {
  log("restart.stuck", { pr: own.pull.url, reason, why });
  addJournal({ ticket: own.ticket, kind: "decision", text: "Stopped and asked a person on the pull request", why: `${reason}. ${why}`, by: "orchestrator", source: "foreman" });
  const ticketId = await ctx.tracker.getTicket(own.ticket).then((t) => t.id).catch(() => null);
  await ctx.notify
    .send({ kind: "stuck", ticket: own.ticket, ticketId, title: own.pull.title, url: own.pull.url, detail: `${reason}. ${why}` })
    .catch((err: unknown) => log("restart.notice_error", { pr: own.pull.url, error: errorMessage(err) }));
  const body = [
    "Stopped, this needs a decision from a person.",
    `What went wrong: ${reason}.`,
    why,
    "Reply here with how you want it done, or finish it by hand. Nothing more is pushed until then.",
    marker({ round: job.round, sha: start, stuck: 1 }),
  ].join("\n\n");
  return { body, outcome: { status: "stopped", detail: "asked a person on the pull request", pr: own.pull.url } };
}

export async function startOver(ctx: Context, own: OwnPull, job: FixJob, ws: Workspace, start: string, cause: StartOver): Promise<RoundResult> {
  log("restart.begin", { pr: own.pull.url, round: job.round, reason: cause.reason });
  try {
    const version = await buildAgain(ctx, own, job, ws, start, cause);
    await tellReviewers(ctx, own, job.work.threads, version);
    log("restart.pushed", { pr: own.pull.url, round: job.round, sha: version.sha });
    return { body: restartComment(job, start, version, cause), outcome: { status: "done", detail: `started over in ${version.sha.slice(0, 7)}`, pr: own.pull.url } };
  } catch (err) {
    if (err instanceof StopError) throw err;
    return askPerson(ctx, own, job, start, cause.reason, `It was not started over because ${errorMessage(err)}.`);
  }
}
