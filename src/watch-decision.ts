import type { Thread } from "./github/client.js";
import type { NoticeKind } from "./notifier/notifier.js";

export interface PrComment {
  author: string;
  body: string;
  url: string;
  at: string;
}

export interface CiFailure {
  name: string;
  url: string;
  summary: string;
  checkRunId: number | null;
  jobId: number | null;
  onBase?: boolean;
}

export interface PrSnapshot {
  threads: Thread[];
  comments: PrComment[];
  failed: CiFailure[];
  ciPending: boolean;
  conflictBase?: string | null;
}

export interface Handled {
  seenAt: string | null;
  ciSha: string | null;
  conflictSha?: string | null;
  ciTried?: boolean;
}

export interface NewWork {
  threads: Thread[];
  comments: PrComment[];
  failed: CiFailure[];
  conflictBase?: string | null;
  conflictFiles?: string[];
}

export interface WatchState {
  headSha: string;
  reviewedHead: boolean;
  headAgeHours: number;
  ciPending: boolean;
  open: number;
  reasons: string[];
  rounds: number;
  spentUsd: number;
  notified: Set<string>;
  failingOnBase?: string[];
  hasConflict?: boolean;
  conflictRounds?: number;
}

export interface WatchLimits {
  fixRounds: number;
  conflictRounds: number;
  costCapUsd: number;
  reviewWaitHours: number;
}

export type WatchAction = { kind: "wait" } | { kind: "fix"; round: number; reasons: string[] } | { kind: "notify"; notice: NoticeKind };

export function notifiedKey(kind: string, sha: string): string {
  return `${kind}:${sha}`;
}

const EXPLICIT_NON_BLOCKING = /\bnon[- ]blocking\b|🧹\s*nitpick|^\s*(?:[-*•]\s*)?(?:\*\*|__)?nit(?:pick)?\b(?:\*\*|__)?\s*[:)—-]|\[(?:non[- ]blocking|nit(?:pick)?)\]/im;
const BOT_NON_BLOCKING = /^\s*(?:[-*•]\s*)?(?:\*\*|__)?(?:suggestion|optional|minor|fyi)\b(?:\*\*|__)?\s*[:)—-]|\[(?:suggestion|optional|minor)\]/im;
const KNOWN_REVIEW_BOT = /(?:^github-actions(?:\[bot\])?$|^coderabbitai(?:\[bot\])?$|^claude(?:\[bot\])?$|\[bot\]$)/i;

export function isNonBlockingBotThread(t: Thread): boolean {
  const fromBot = t.firstIsBot === true || KNOWN_REVIEW_BOT.test(t.author);
  if (fromBot) {
    if (!t.lastIsBot) return false;
    return EXPLICIT_NON_BLOCKING.test(t.body) || BOT_NON_BLOCKING.test(t.body);
  }
  const latest = t.lastBody || t.body;
  return EXPLICIT_NON_BLOCKING.test(t.body) && EXPLICIT_NON_BLOCKING.test(latest);
}

export function splitThreads(threads: Thread[], ignoreNonBlocking = true): { blocking: Thread[]; nonBlocking: Thread[] } {
  if (!ignoreNonBlocking) return { blocking: threads, nonBlocking: [] };
  const blocking: Thread[] = [];
  const nonBlocking: Thread[] = [];
  for (const t of threads) {
    if (isNonBlockingBotThread(t)) nonBlocking.push(t);
    else blocking.push(t);
  }
  return { blocking, nonBlocking };
}

export function blockingThreads(threads: Thread[], ignoreNonBlocking = true): Thread[] {
  return splitThreads(threads, ignoreNonBlocking).blocking;
}

function after(at: string, seenAt: string | null): boolean {
  return seenAt === null || Date.parse(at) > Date.parse(seenAt);
}

function threadIsNew(t: Thread, seenAt: string | null): boolean {
  return after(t.createdAt, seenAt) || (!t.lastIsBot && after(t.lastAt, seenAt));
}

function newFailures(failed: CiFailure[], handled: Handled, headSha: string): CiFailure[] {
  if (handled.ciSha === headSha) return [];
  if (!handled.ciTried) return failed;
  return failed.filter((f) => !f.onBase);
}

export function newWork(snap: PrSnapshot, handled: Handled, headSha: string): NewWork {
  const conflictBase = snap.conflictBase && handled.conflictSha !== headSha ? snap.conflictBase : null;
  return {
    threads: snap.threads.filter((t) => threadIsNew(t, handled.seenAt)),
    comments: snap.comments.filter((c) => after(c.at, handled.seenAt)),
    failed: newFailures(snap.failed, handled, headSha),
    ...(conflictBase ? { conflictBase } : {}),
  };
}

export function watermark(snap: PrSnapshot): string | null {
  const times = [...snap.threads.flatMap((t) => [t.createdAt, t.lastAt]), ...snap.comments.map((c) => c.at)].filter((t) => !Number.isNaN(Date.parse(t)));
  if (times.length === 0) return null;
  return new Date(Math.max(...times.map((t) => Date.parse(t)))).toISOString();
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function countBy<T>(items: T[], key: (item: T) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of items) out.set(key(item), (out.get(key(item)) ?? 0) + 1);
  return out;
}

function threadReasons(threads: Thread[], seenAt: string | null): string[] {
  const findings = threads.filter((t) => after(t.createdAt, seenAt));
  const replies = threads.filter((t) => !after(t.createdAt, seenAt));
  return [
    ...[...countBy(findings, (t) => t.author)].map(([who, n]) => `${who || "someone"} left ${plural(n, "new review comment")}`),
    ...[...countBy(replies, (t) => t.lastAuthor)].map(([who, n]) => `${who || "someone"} replied on ${plural(n, "review thread")}`),
  ];
}

export function reasonsFor(work: NewWork, seenAt: string | null, headSha: string): string[] {
  const out = threadReasons(work.threads, seenAt);
  for (const [who, n] of countBy(work.comments, (c) => c.author)) out.push(`${who || "someone"} posted ${plural(n, "new PR comment")}`);
  if (work.failed.length > 0) out.push(`CI failed on ${headSha.slice(0, 7)}: ${work.failed.map((f) => f.name).join(", ")}`);
  if (work.conflictBase) out.push(`Merge conflict with ${work.conflictBase}`);
  return out;
}

function notifyOnce(state: WatchState, notice: NoticeKind): WatchAction {
  if (state.notified.has(notifiedKey(notice, state.headSha))) return { kind: "wait" };
  return { kind: "notify", notice };
}

function settling(state: WatchState, limits: WatchLimits): boolean {
  return (!state.reviewedHead || state.ciPending) && state.headAgeHours < limits.reviewWaitHours;
}

function idle(state: WatchState): WatchAction {
  if (!state.reviewedHead) return notifyOnce(state, "no-review");
  if (state.ciPending) return { kind: "wait" };
  if (state.open === 0) return notifyOnce(state, "ready");
  return notifyOnce(state, "left-open");
}

export interface RoundCap {
  reached: boolean;
  used: number;
  max: number;
  setting: "conflictRounds" | "fixRounds";
}

export function roundCap(state: WatchState, limits: Pick<WatchLimits, "fixRounds" | "conflictRounds">): RoundCap {
  const conflicts = state.conflictRounds ?? 0;
  if (state.hasConflict) return { reached: conflicts >= limits.conflictRounds, used: conflicts, max: limits.conflictRounds, setting: "conflictRounds" };
  const fixes = state.rounds - conflicts;
  return { reached: fixes >= limits.fixRounds, used: fixes, max: limits.fixRounds, setting: "fixRounds" };
}

export function decideWatch(state: WatchState, limits: WatchLimits): WatchAction {
  if (settling(state, limits)) return { kind: "wait" };
  if (state.reasons.length === 0) return idle(state);
  if (roundCap(state, limits).reached) return notifyOnce(state, "fix-cap-reached");
  if (state.spentUsd >= limits.costCapUsd) return notifyOnce(state, "cost-cap-reached");
  return { kind: "fix", round: state.rounds + 1, reasons: state.reasons };
}
