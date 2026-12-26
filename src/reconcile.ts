import { claimCount, openPullFor } from "./claim.js";
import type { Context } from "./context.js";
import { errorMessage, log } from "./log.js";
import { claimEnded, claimOf, endClaim } from "./claim-store.js";
import { gaveUpLine, isWorkerText, splitRepos } from "./markers.js";
import type { Ticket, TicketComment } from "./types.js";

interface ClaimState {
  last: TicketComment;
  repo: string | null;
  heartbeatMs: number;
  attempts: number;
}

function heartbeatOf(c: TicketComment): number {
  const beat = claimOf(c)?.heartbeat;
  const ms = beat ? Date.parse(beat) : NaN;
  return Number.isNaN(ms) ? Date.parse(c.createdAt) : ms;
}

function lastWorkerComment(comments: TicketComment[]): TicketComment | null {
  return comments.filter((c) => isWorkerText(c.body)).at(-1) ?? null;
}

export function claimState(comments: TicketComment[]): ClaimState | null {
  const last = lastWorkerComment(comments);
  if (!last || claimOf(last) === null || claimEnded(last)) return null;
  const claims = comments.filter((c) => claimOf(c) !== null);
  const repo = claims.map((c) => claimOf(c)?.repo).filter((r): r is string => Boolean(r)).at(-1) ?? null;
  return { last, repo, heartbeatMs: Math.max(...claims.map(heartbeatOf)), attempts: claimCount(comments) };
}

function sameStatus(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function hasOptIn(ctx: Context, ticket: Ticket): boolean {
  const labels = new Set(ticket.labels.map((l) => l.toLowerCase()));
  return ctx.rules.pick.requiredLabels.every((l) => labels.has(l.toLowerCase()));
}

async function backToPick(ctx: Context, ticket: Ticket): Promise<void> {
  const back = ctx.rules.pick.statuses[0];
  if (back) await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, back);
}

async function release(ctx: Context, ticket: Ticket, state: ClaimState): Promise<void> {
  endClaim(state.last);
  const max = ctx.rules.limits.maxAttempts;
  if (state.attempts < max) {
    log("reconcile.released", { ticket: ticket.identifier, attempts: state.attempts });
    return backToPick(ctx, ticket);
  }
  log("reconcile.needs_human", { ticket: ticket.identifier, attempts: state.attempts });
  await ctx.tracker.removeLabels(ticket.id, ctx.rules.pick.requiredLabels);
  await ctx.tracker.comment(ticket.id, gaveUpLine((await ctx.tracker.getTicket(ticket.id)).owner?.url ?? null));
  await backToPick(ctx, ticket);
}

async function reconcileTicket(ctx: Context, ticket: Ticket, now: number): Promise<void> {
  const state = claimState(await ctx.tracker.comments(ticket.id));
  if (!state) return;
  if (state.repo) {
    const url = await openPullFor(ctx, splitRepos(state.repo), ticket.identifier);
    if (url) {
      log("reconcile.pr_found", { ticket: ticket.identifier, pr: url });
      endClaim(state.last);
      return ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, ctx.rules.statuses.done);
    }
  }
  if (now - state.heartbeatMs < ctx.rules.limits.leaseMinutes * 60_000) return;
  await release(ctx, ticket, state);
}

export async function reconcile(ctx: Context, now = Date.now()): Promise<void> {
  const working = ctx.rules.statuses.working;
  const tickets = await ctx.tracker.candidates({ ...ctx.rules.pick, statuses: [working] }, null);
  for (const ticket of tickets.filter((t) => sameStatus(t.status, working) && hasOptIn(ctx, t))) {
    await reconcileTicket(ctx, ticket, now).catch((err: unknown) => log("reconcile.error", { ticket: ticket.identifier, error: errorMessage(err) }));
  }
}

export async function reclaim(ctx: Context, identifier: string): Promise<void> {
  const ticket = await ctx.tracker.getTicket(identifier);
  if (!sameStatus(ticket.status, ctx.rules.statuses.working)) {
    throw new Error(`${identifier} is in ${ticket.status}, not ${ctx.rules.statuses.working}; nothing to reclaim`);
  }
  const state = claimState(await ctx.tracker.comments(ticket.id));
  if (state) endClaim(state.last);
  await ctx.git.cleanupTicket(identifier).catch((err: unknown) => log("worktree.cleanup_error", { ticket: identifier, error: errorMessage(err) }));
  await backToPick(ctx, ticket);
  log("reclaim", { ticket: identifier });
}
