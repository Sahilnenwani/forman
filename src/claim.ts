import { hostname } from "node:os";
import type { Context } from "./context.js";
import { Lease } from "./lease.js";
import { log } from "./log.js";
import { claimIdOf, claimOf, saveClaim } from "./claim-store.js";
import { joinRepos, readMarkers, sameRepos, TAKEN_UP } from "./markers.js";
import { findQuestion, lastAnswerIndex, pendingQuestion } from "./questions.js";
import { noteStartProblem } from "./start-problems.js";
import { saveTicketInfo } from "./ticket-info.js";
import { openOwnPulls } from "./trust.js";
import type { Ticket, TicketComment } from "./types.js";

export interface Claim {
  lease: Lease;
  attempt: number;
  previousBranch: string | null;
}

const CLAIM_RACE_WINDOW_MS = 2 * 60 * 1000;

async function openPullIn(ctx: Context, repo: string, identifier: string): Promise<string | null> {
  const pulls = await openOwnPulls(ctx.github, repo);
  const match = pulls.find((p) => readMarkers(p.body).some((m) => m.ticket === identifier));
  return match?.url ?? null;
}

export async function openPullFor(ctx: Context, repos: string[], identifier: string): Promise<string | null> {
  for (const repo of repos) {
    const url = await openPullIn(ctx, repo, identifier);
    if (url) return url;
  }
  return null;
}

async function stillPickable(ctx: Context, ticket: Ticket): Promise<boolean> {
  const fresh = await ctx.tracker.getTicket(ticket.id);
  const statuses = ctx.rules.pick.statuses.map((s) => s.toLowerCase());
  return statuses.includes(fresh.status.toLowerCase());
}

function raceClaimId(c: TicketComment): string | null {
  const id = claimIdOf(c);
  if (id !== null) return id;
  return !c.outsider && c.body.trim() === TAKEN_UP ? `other-${c.id}` : null;
}

async function wonClaim(ctx: Context, ticket: Ticket, claimedAt: string, pending: boolean): Promise<boolean> {
  const since = new Date(claimedAt).getTime() - CLAIM_RACE_WINDOW_MS;
  const claims = (await ctx.tracker.comments(ticket.id))
    .filter((c) => new Date(c.createdAt).getTime() >= since)
    .map(raceClaimId)
    .filter((id): id is string => id !== null);
  if (pending) return claims.length === 0 || claims[0] === ctx.runId;
  return claims[0] === ctx.runId;
}

export function workerOwner(): string {
  return process.env.FOREMAN_OWNER ?? hostname();
}

export function previousBranch(comments: TicketComment[], repo: string): string | null {
  const claims = comments.map(claimOf).filter((m): m is Record<string, string> => m !== null && sameRepos(m.repo ?? "", repo) && Boolean(m.branch));
  return claims.at(-1)?.branch ?? null;
}

export function claimCount(comments: TicketComment[]): number {
  const after = lastAnswerIndex(comments);
  return comments.filter((c, i) => i > after && claimIdOf(c) !== null).length;
}

export async function claim(ctx: Context, ticket: Ticket, repos: string[]): Promise<Claim | null> {
  if (!(await stillPickable(ctx, ticket))) {
    noteStartProblem(ticket.identifier, `the ticket is no longer in ${ctx.rules.pick.statuses[0]} on Linear`);
    log("claim.skip", { ticket: ticket.identifier, reason: "status changed" });
    return null;
  }
  const existing = await openPullFor(ctx, repos, ticket.identifier);
  if (existing) {
    noteStartProblem(ticket.identifier, `it already has an open Foreman PR: ${existing}`);
    log("claim.skip", { ticket: ticket.identifier, reason: "open PR exists", pr: existing });
    return null;
  }
  const earlier = [...(await ctx.tracker.comments(ticket.id))];
  const waiting = pendingQuestion(earlier);
  if (waiting && findQuestion(waiting.id)?.status !== "answered") {
    noteStartProblem(ticket.identifier, "it has a question waiting for your answer");
    log("claim.skip", { ticket: ticket.identifier, reason: "waiting for an answer", question: waiting.id });
    return null;
  }
  const repo = joinRepos(repos);
  const previous = previousBranch(earlier, repo);
  const fields = { owner: workerOwner(), repo, attempt: claimCount(earlier) + 1, heartbeat: new Date().toISOString(), branch: null };
  await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, ctx.rules.statuses.working);
  saveTicketInfo(ticket, ctx.rules.statuses.working);
  const posted = await ctx.tracker.comment(ticket.id, TAKEN_UP);
  saveClaim(posted.id, ctx.runId, fields);
  if (!(await wonClaim(ctx, ticket, posted.createdAt, posted.id.startsWith("pending-")))) {
    noteStartProblem(ticket.identifier, "another worker took the ticket first");
    log("claim.lost", { ticket: ticket.identifier });
    return null;
  }
  const lease = new Lease(ctx, posted.id, fields);
  lease.start();
  return { lease, attempt: fields.attempt, previousBranch: previous };
}
