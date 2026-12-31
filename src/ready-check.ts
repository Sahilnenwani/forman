import { markRead, saysUnread } from "./audit.js";
import type { Context } from "./context.js";
import type { Workspace } from "./git.js";
import type { Thread } from "./github/client.js";
import { errorMessage, log } from "./log.js";
import { marker } from "./markers.js";
import { secondLookNotes } from "./prompts.js";
import { askPerson, branchStart, fixSubject, pullBase, repoFor, repoOf, siblingPulls, StartOver, startOver, type OwnPull, type RoundResult } from "./restart.js";
import { handledFields, numbered, type FixJob, type RoundHistory } from "./round-history.js";
import { guardFixDiff, hasFinalReview, reviewWholePull, type PullReview } from "./runner.js";
import { checkpoint, StopError } from "./runs.js";
import { isBotThread, type ReadyCheck } from "./watch-decision.js";

const MAX_FULL_REVIEWS = 2;

export function optionalRemarks(threads: Thread[]): Thread[] {
  return threads.filter((t) => isBotThread(t) && t.lastIsBot);
}

export function readyCheck(ctx: Context, own: OwnPull, history: RoundHistory, optional: Thread[]): ReadyCheck {
  if (!hasFinalReview(ctx)) return "done";
  const { reviewedAt } = history;
  const neverRead = reviewedAt === null && saysUnread(own.pull.body);
  const newRemarks = optionalRemarks(optional).some((t) => reviewedAt === null || Date.parse(t.createdAt) > Date.parse(reviewedAt));
  if (!neverRead && !newRemarks && !history.changedSinceReview) return "done";
  return history.fullReviews < MAX_FULL_REVIEWS ? "due" : "used-up";
}

async function pushReviewFixes(ctx: Context, own: OwnPull, job: FixJob, ws: Workspace, start: string): Promise<string> {
  const changed = await ctx.git.squashSince(ws, start, fixSubject(job.round, own.ticket));
  if (!changed) return start;
  const sha = await ctx.git.head(ws);
  await guardFixDiff(ctx, { ws, sha }, start, repoFor(ctx, own.repo).name);
  checkpoint();
  await ctx.git.push(ws, own.pull.headRef, sha);
  return sha;
}

async function markFinished(ctx: Context, own: OwnPull): Promise<void> {
  if (!saysUnread(own.pull.body)) return;
  await ctx.github.updatePullBody(own.repo, own.pull.number, markRead(own.pull.body)).catch((err: unknown) => log("ready_check.body_error", { pr: own.pull.url, error: errorMessage(err) }));
}

function reviewComment(job: FixJob, review: PullReview, sha: string, start: string): string {
  const changed = sha !== start;
  const remarks = job.fullReview?.length ?? 0;
  const again: Record<string, number> = review.unchecked ? { again: 1 } : {};
  return [
    changed ? `Updated in \`${sha.slice(0, 7)}\`. Read the whole change once more before calling it ready, and fixed what was left.` : "Read the whole change once more before calling it ready. Nothing left to fix.",
    remarks > 0 ? `Optional remarks checked against the code: ${remarks}.` : "",
    changed ? numbered("Changes:", review.changes) : "",
    changed ? numbered("Checks:", review.tests) : "",
    marker({ round: job.round, sha, review: 1, ...again, ...handledFields(job, start) }),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

async function readWholePull(ctx: Context, own: OwnPull, job: FixJob, ws: Workspace, start: string, budgetUsd: number): Promise<RoundResult> {
  const repo = repoFor(ctx, own.repo);
  const ticket = await ctx.tracker.getTicket(own.ticket);
  const from = await branchStart(ctx, own, ws);
  const notes = secondLookNotes({ optional: job.fullReview ?? [], priorRounds: job.history.summaries, siblings: siblingPulls(own).map(repoOf) });
  const review = await reviewWholePull(ctx, { repo, ws, base: pullBase(ctx, own), start: from }, ticket, notes, budgetUsd);
  if (review.problem) throw new StartOver(review.problem);
  const sha = await pushReviewFixes(ctx, own, job, ws, start);
  await markFinished(ctx, own);
  log("ready_check.done", { pr: own.pull.url, round: job.round, changed: sha !== start });
  return { body: reviewComment(job, review, sha, start), outcome: { status: "done", detail: "read the whole change before calling it ready", pr: own.pull.url } };
}

function unfinished(ctx: Context, own: OwnPull, job: FixJob, start: string, err: unknown): Promise<RoundResult> | RoundResult {
  const why = errorMessage(err);
  if (job.history.failedReviews > 0) return askPerson(ctx, own, job, start, "the last full review could not finish twice in a row, so nobody has read the whole change", `The error was: ${why}.`);
  const body = `The last full review could not finish: ${why}. It is tried once more.\n\n${marker({ round: job.round, sha: start, review: 1, failed: 1 })}`;
  return { body, outcome: { status: "failed", detail: why, pr: own.pull.url } };
}

export async function fullReviewRound(ctx: Context, own: OwnPull, job: FixJob, ws: Workspace, start: string, budgetUsd: number): Promise<RoundResult> {
  try {
    return await readWholePull(ctx, own, job, ws, start, budgetUsd);
  } catch (err) {
    if (err instanceof StopError) throw err;
    if (err instanceof StartOver) return startOver(ctx, own, job, ws, start, err);
    return unfinished(ctx, own, job, start, err);
  }
}
