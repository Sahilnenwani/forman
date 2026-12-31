import type { IssueComment, Thread } from "./github/client.js";
import { readMarkers } from "./markers.js";
import type { Handled, NewWork } from "./watch-decision.js";

type Mark = Record<string, string>;

interface Round {
  comment: IssueComment;
  mark: Mark;
}

export interface RoundHistory {
  handled: Handled;
  lastAt: string | null;
  failedRound: string | null;
  failedCount: number;
  summaries: string[];
  freshMarks: Mark[];
  struck: string[];
  spentSince: string;
  restartSha: string | null;
  stuckAt: string | null;
  fullReviews: number;
  failedReviews: number;
  reviewedAt: string | null;
  changedSinceReview: boolean;
}

export interface FixJob {
  round: number;
  reasons: string[];
  work: NewWork;
  mergeBaseSha?: string;
  seen: string | null;
  history: RoundHistory;
  strikes?: string[];
  fullReview?: Thread[];
}

export function handledFields(job: FixJob, start: string): Mark {
  const out: Mark = {};
  if (job.seen) out.seen = job.seen;
  if (job.work.failed.length > 0) out.ci = start;
  if (job.work.conflictBase) out.conflict = start;
  return out;
}

export function numbered(title: string, items: string[]): string {
  if (items.length === 0) return "";
  return `${title}\n${items.map((item, i) => `${i + 1}. ${item}`).join("\n")}`;
}

export function packFiles(files: string[]): string {
  return files.map(encodeURIComponent).join(",");
}

function unpackFiles(packed: string | undefined): string[] {
  return (packed ?? "").split(",").filter((f) => f.length > 0).map(decodeURIComponent);
}

function roundsOf(comments: IssueComment[]): Round[] {
  return comments.flatMap((comment) => {
    const mark = readMarkers(comment.body).find((m) => m.round);
    return mark ? [{ comment, mark }] : [];
  });
}

function lastIndex(rounds: Round[], test: (mark: Mark) => boolean): number {
  return rounds.map((r) => test(r.mark)).lastIndexOf(true);
}

function statusOf(mark: Mark): string {
  if (mark.restart) return "started over";
  if (mark.stuck) return "asked a person";
  if (mark.review && !mark.failed) return "full review";
  return mark.failed ? "FAILED" : "pushed";
}

function summaryOf({ comment, mark }: Round): string {
  const text = comment.body.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim().slice(0, 320);
  return `Round ${mark.round} (${statusOf(mark)}): ${text}`;
}

function handledIn(rounds: Round[]): Handled {
  const done = rounds.filter((r) => !r.mark.failed && !r.mark.stuck).at(-1);
  return {
    seenAt: done ? (done.mark.seen ?? done.comment.createdAt) : null,
    ciSha: done?.mark.ci ?? null,
    conflictSha: done?.mark.conflict ?? null,
    ciTried: rounds.some((r) => Boolean(r.mark.ci)),
  };
}

function changedCode(mark: Mark): boolean {
  return !(mark.failed || mark.stuck || mark.noreview || mark.review);
}

function reviewFacts(rounds: Round[]): Pick<RoundHistory, "reviewedAt" | "changedSinceReview"> {
  const at = lastIndex(rounds, (m) => Boolean(m.review && !m.failed));
  const review = rounds[at];
  const later = rounds.slice(at + 1);
  return {
    reviewedAt: review?.comment.createdAt ?? null,
    changedSinceReview: Boolean(review?.mark.again) || later.some((r) => changedCode(r.mark)),
  };
}

export function roundHistory(comments: IssueComment[]): RoundHistory {
  const all = roundsOf(comments);
  const resetAt = lastIndex(all, (m) => Boolean(m.restart || m.stuck));
  const restartAt = lastIndex(all, (m) => Boolean(m.restart));
  const reset = all[resetAt];
  const fresh = all.slice(resetAt + 1).map((r) => r.mark);
  const last = all.at(-1);
  return {
    handled: handledIn(all),
    lastAt: last?.comment.createdAt ?? null,
    failedRound: last?.mark.failed ? (last.mark.round ?? null) : null,
    failedCount: fresh.filter((m) => m.failed && !m.review).length,
    summaries: all.slice(Math.max(0, restartAt)).map(summaryOf),
    freshMarks: fresh,
    struck: fresh.flatMap((m) => unpackFiles(m.strikes)),
    spentSince: reset?.mark.restart ?? reset?.comment.createdAt ?? "",
    restartSha: all[restartAt]?.mark.sha ?? null,
    stuckAt: last?.mark.stuck ? last.comment.createdAt : null,
    fullReviews: fresh.filter((m) => m.review && !m.failed).length,
    failedReviews: fresh.filter((m) => m.review && m.failed).length,
    ...reviewFacts(all.slice(restartAt + 1)),
  };
}
