import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Context } from "./context.js";
import type { Reviewer } from "./engine/reviewer.js";
import type { Workspace } from "./git.js";
import { secretHits } from "./gates.js";
import { composeRunGuidelines, repoNameFor } from "./guidelines.js";
import { addJournal } from "./journal.js";
import { errorMessage, log } from "./log.js";
import { recordModelPhase } from "./model-phases.js";
import { crossReviewPrompt, type ReviewNote } from "./prompts.js";
import { mapGuidelines } from "./repo-map.js";
import { checkpoint, StopError } from "./runs.js";
import type { Ticket } from "./types.js";

const MAX_FINDINGS = 10;

export interface CrossReview {
  reviewer: string;
  rounds: number;
  open: ReviewNote[];
  error: string | null;
}

export type ReviewFix = (notes: ReviewNote[]) => Promise<string | null>;

const findingSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive().nullable().catch(null),
  severity: z.enum(["high", "medium"]).catch("medium"),
  problem: z.string().min(1),
  fix: z.string().catch(""),
});

const reviewSchema = z.object({ findings: z.array(findingSchema) });

export function parseReview(text: string): ReviewNote[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("the reviewer did not reply with JSON");
  const parsed = reviewSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
  if (!parsed.success) throw new Error("the reviewer's JSON is not in the asked shape");
  return parsed.data.findings.slice(0, MAX_FINDINGS);
}

async function restoreTree(ctx: Context, ws: Workspace, head: string): Promise<void> {
  const moved = (await ctx.git.head(ws)) !== head;
  if (!moved && (await ctx.git.isClean(ws))) return;
  await ctx.git.resetHard(ws, head);
  throw new Error("the reviewer changed files, its changes were thrown away");
}

function reviewContext(ctx: Context, ws: Workspace): string {
  const name = repoNameFor(ctx.config, ws.repo);
  const rules = composeRunGuidelines(ctx.config, ctx.baseDir, name ? [name] : []);
  const maps = name ? mapGuidelines(ctx, [{ name, ws }]) : "";
  return [rules, maps].filter((p) => p.length > 0).join("\n\n").slice(0, 10_000);
}

async function reviewPrompt(ctx: Context, ws: Workspace, ticket: Ticket, start: string, earlier: ReviewNote[]): Promise<string> {
  if (secretHits(await ctx.git.addedLines(ws, start)).length > 0) throw new Error("the change adds a secret, so it was not sent for review");
  const diff = await ctx.git.diffText(ws, start);
  const max = ctx.rules.crossReview.maxDiffChars;
  return crossReviewPrompt(ticket, diff.slice(0, max), diff.length > max, earlier, reviewContext(ctx, ws));
}

async function callReviewer(ctx: Context, reviewer: Reviewer, ws: Workspace, prompt: string): Promise<string> {
  const head = await ctx.git.head(ws);
  const limits = ctx.rules.crossReview;
  try {
    return await reviewer.review({ cwd: ws.repoDir, prompt, timeoutMs: limits.timeoutMinutes * 60_000, stallMs: ctx.rules.limits.stallMinutes * 60_000 });
  } finally {
    await restoreTree(ctx, ws, head);
  }
}

function recordReview(ws: Workspace, ticket: Ticket, reviewer: string, round: number, notes: ReviewNote[]): void {
  writeFileSync(join(ws.outDir, `review-${round}.json`), JSON.stringify({ reviewer, round, findings: notes }, null, 2));
  recordModelPhase({
    ticket: ticket.identifier,
    repo: ws.repo,
    phase: `cross-review-${round}`,
    model: reviewer,
    summary: `Round ${round}: ${notes.length} finding${notes.length === 1 ? "" : "s"}`,
  });
  addJournal({ ticket: ticket.identifier, kind: "review", text: `Round ${round}: ${notes.length} findings`, by: reviewer, source: "foreman" });
  for (const n of notes) {
    const where = n.line === null ? n.file : `${n.file}:${n.line}`;
    addJournal({ ticket: ticket.identifier, kind: "finding", text: `(${n.severity}) ${where}: ${n.problem}`, why: n.fix, by: reviewer, source: "foreman" });
  }
  log("review.round", { ticket: ticket.identifier, reviewer, round, findings: notes.length });
}

async function askReviewer(ctx: Context, reviewer: Reviewer, ws: Workspace, ticket: Ticket, start: string, earlier: ReviewNote[], round: number): Promise<ReviewNote[]> {
  checkpoint();
  const prompt = await reviewPrompt(ctx, ws, ticket, start, earlier);
  const notes = parseReview(await callReviewer(ctx, reviewer, ws, prompt));
  recordReview(ws, ticket, reviewer.name, round, notes);
  checkpoint();
  return notes;
}

async function safeAsk(ctx: Context, reviewer: Reviewer, ws: Workspace, ticket: Ticket, start: string, earlier: ReviewNote[], round: number): Promise<ReviewNote[] | string> {
  try {
    return await askReviewer(ctx, reviewer, ws, ticket, start, earlier, round);
  } catch (err) {
    if (err instanceof StopError) throw err;
    log("review.failed", { ticket: ticket.identifier, reviewer: reviewer.name, round, error: errorMessage(err) });
    return errorMessage(err);
  }
}

function verdictText(review: CrossReview): string {
  if (review.error) return `Review did not finish: ${review.error}`;
  if (review.open.length === 0) return `No open problems after ${review.rounds} rounds`;
  return `${review.open.length} problems still open after ${review.rounds} rounds`;
}

export async function crossCheck(ctx: Context, reviewer: Reviewer, ws: Workspace, ticket: Ticket, start: string, fix: ReviewFix, overBudget: () => boolean): Promise<CrossReview> {
  const review = await reviewLoop(ctx, reviewer, ws, ticket, start, fix, overBudget);
  addJournal({ ticket: ticket.identifier, kind: "verdict", text: verdictText(review), by: reviewer.name, source: "foreman" });
  return review;
}

async function reviewLoop(ctx: Context, reviewer: Reviewer, ws: Workspace, ticket: Ticket, start: string, fix: ReviewFix, overBudget: () => boolean): Promise<CrossReview> {
  const done = (rounds: number, open: ReviewNote[], error: string | null): CrossReview => ({ reviewer: reviewer.name, rounds, open, error });
  const fixRounds = ctx.rules.crossReview.fixRounds;
  let earlier: ReviewNote[] = [];
  for (let round = 1; round <= fixRounds; round++) {
    const asked = await safeAsk(ctx, reviewer, ws, ticket, start, earlier, round);
    if (typeof asked === "string") return done(round - 1, earlier, asked);
    if (asked.length === 0 || overBudget()) return done(round, asked, null);
    const failed = await fix(asked);
    if (failed) return done(round, asked, `the fix round failed: ${failed}`);
    earlier = asked;
  }
  const last = await safeAsk(ctx, reviewer, ws, ticket, start, earlier, fixRounds + 1);
  if (typeof last === "string") return done(fixRounds, earlier, last);
  return done(fixRounds + 1, last, null);
}
