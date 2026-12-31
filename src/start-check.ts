import { openPullFor } from "./claim.js";
import type { Context } from "./context.js";
import { findQuestion, pendingQuestion } from "./questions.js";
import type { Ticket } from "./types.js";

export class StartRefused extends Error {}

export const TICKET_ID = /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,7}$/;

const LIVE_STATUSES = ["Deployed in Production"];

function same(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function isStartStatus(ctx: Context, status: string): boolean {
  return ctx.rules.pick.statuses.some((s) => same(s, status));
}

export function isOtherTeam(ctx: Context, id: string): boolean {
  return !id.toUpperCase().startsWith(`${ctx.rules.pick.team.toUpperCase()}-`);
}

export function isInFlow(ctx: Context, status: string): boolean {
  const { done, merged, deployed } = ctx.rules.statuses;
  return [done, merged, deployed, ...LIVE_STATUSES].some((s) => Boolean(s) && same(s as string, status));
}

export function refuseWrongPlace(ctx: Context, ticket: Ticket, moveStatus: boolean): void {
  const id = ticket.identifier;
  if (isOtherTeam(ctx, id)) throw new StartRefused(`Foreman works on ${ctx.rules.pick.team} tickets only, and ${id} is on another team`);
  if (!isStartStatus(ctx, ticket.status) && !moveStatus) throw new StartRefused(`${id} is in "${ticket.status}". Foreman starts from ${ctx.rules.pick.statuses[0]}.`);
}

export function isTakenByOther(ctx: Context, ticket: Ticket, me: string | null): boolean {
  if (!me || !ticket.assigneeId || ticket.assigneeId === me) return false;
  return same(ticket.status, ctx.rules.statuses.working);
}

export const TAKEN_BY_OTHER = "someone else is working on it";

async function refuseTaken(ctx: Context, ticket: Ticket): Promise<void> {
  const me = await ctx.tracker.resolveUser(ctx.rules.pick.assignee ?? "me");
  if (isTakenByOther(ctx, ticket, me)) throw new StartRefused(`${ticket.identifier} is in "${ticket.status}" and ${TAKEN_BY_OTHER}. Assign it to yourself first.`);
}

export async function refuseUnstartable(ctx: Context, ticket: Ticket, repos: string[]): Promise<void> {
  await refuseTaken(ctx, ticket);
  const id = ticket.identifier;
  const githubs = ctx.config.repos.filter((r) => repos.includes(r.name)).map((r) => r.github);
  const waiting = pendingQuestion(await ctx.tracker.comments(ticket.id));
  if (waiting && findQuestion(waiting.id)?.status !== "answered") throw new StartRefused(`${id} has a question waiting for your answer`);
  const open = await openPullFor(ctx, githubs, id);
  if (open) throw new StartRefused(`${id} already has an open Foreman PR: ${open}`);
}
