import { db } from "./db.js";
import { botLogin, type PullState, type Thread } from "./github/client.js";
import type { CiFailure, PrComment, PrSnapshot } from "./watch-decision.js";

export type Who = "agent" | "you" | "wait";

export interface LeftDetail {
  title: string;
  by: string;
  text: string;
  url: string;
}

export interface LeftItem {
  who: Who;
  text: string;
  details?: LeftDetail[];
}

export interface FactDetails {
  threads: LeftDetail[];
  failed: LeftDetail[];
  requests: Record<string, LeftDetail>;
  nonBlocking?: LeftDetail[];
}

export interface PrStatus {
  pr: string;
  repo: string;
  ticket: string;
  at: string;
  state: "open" | "merged" | "closed";
  ready: boolean;
  left: LeftItem[];
  nonBlocking?: LeftDetail[];
  since?: string;
}

export interface PrFacts {
  threads: number;
  failed: string[];
  ciPending: boolean;
  reviewedHead: boolean;
  reviewers: string[];
  bots: Set<string>;
  pull: PullState;
  details?: FactDetails;
  fullReviewDue?: boolean;
  cappedReason?: string | null;
  pendingReviewers?: Set<string>;
}

const MAX_TEXT = 280;
const MAX_DETAILS = 10;

export function excerpt(body: string): string {
  const plain = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<details>[\s\S]*?<\/details>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/[*`]/g, "")
    .replace(/(^|\s)_|_(?=\s|$)/gm, "$1")
    .replace(/^\s*[#>]+\s*/gm, "");
  const text = plain.split("\n").map((l) => l.trim()).filter((l) => l.length > 0).join(" ");
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function threadDetail(t: Thread): LeftDetail {
  const title = t.line === null ? t.path : `${t.path}:${t.line}`;
  const by = t.lastAuthor && t.lastAuthor !== t.author ? `${t.author}, last reply by ${t.lastAuthor}` : t.author;
  return { title, by, text: excerpt(t.body), url: t.url };
}

function ciDetail(f: CiFailure): LeftDetail {
  return { title: f.name, by: "CI check", text: excerpt(f.summary) || "The check gave no summary. Open it to see the log.", url: f.url };
}

function latestBy(comments: PrComment[], login: string): PrComment | undefined {
  const target = botLogin(login);
  return comments.filter((c) => botLogin(c.author) === target && c.body.trim().length > 0).at(-1);
}

function requestDetails(comments: PrComment[], logins: string[]): Record<string, LeftDetail> {
  const out: Record<string, LeftDetail> = {};
  for (const login of logins) {
    const c = latestBy(comments, login);
    if (c) out[login] = { title: "Latest comment", by: login, text: excerpt(c.body), url: c.url };
  }
  return out;
}

export function factDetails(snap: PrSnapshot, changesBy: string[], nonBlockingThreads: Thread[] = []): FactDetails {
  const nonBlocking = nonBlockingThreads.slice(0, MAX_DETAILS).map(threadDetail);
  return {
    threads: snap.threads.map(threadDetail),
    failed: snap.failed.map(ciDetail),
    requests: requestDetails(snap.comments, changesBy),
    ...(nonBlocking.length > 0 ? { nonBlocking } : {}),
  };
}

function withDetails(item: LeftItem, details: LeftDetail[] | undefined): LeftItem {
  if (!details || details.length === 0) return item;
  return { ...item, details: details.slice(0, MAX_DETAILS) };
}

const MERGEABLE = new Set(["CLEAN", "HAS_HOOKS"]);

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function checkItems(f: PrFacts): LeftItem[] {
  const out: LeftItem[] = [];
  const owner: Who = f.cappedReason ? "you" : "agent";
  if (f.cappedReason) out.push({ who: "you", text: f.cappedReason });
  if (f.threads > 0) out.push(withDetails({ who: owner, text: `${plural(f.threads, "review thread")} still open` }, f.details?.threads));
  if (f.failed.length > 0) out.push(withDetails({ who: owner, text: `CI failing: ${f.failed.join(", ")}` }, f.details?.failed));
  if (f.fullReviewDue && !f.cappedReason) out.push({ who: "agent", text: "Foreman reads the whole change once more before it is ready" });
  if (f.ciPending) out.push({ who: "wait", text: "CI is still running" });
  if (!f.reviewedHead) out.push({ who: "wait", text: `Waiting for ${f.reviewers.join(", ") || "the review bot"} to review the latest commit` });
  return out;
}

function changeRequest(f: PrFacts, login: string): LeftItem {
  const norm = botLogin(login);
  if (f.pendingReviewers?.has(norm)) {
    return { who: f.cappedReason ? "you" : "agent", text: `${login} requested changes in a review comment` };
  }
  if (f.bots.has(norm) || norm === "github-actions") return { who: "wait", text: `${login} requested changes and has to review again` };
  return { who: "you", text: `${login} requested changes and has to approve or dismiss them` };
}

function changeRequests(f: PrFacts): LeftItem[] {
  return f.pull.changesBy.map((login) => {
    const latest = f.details?.requests[login];
    return withDetails(changeRequest(f, login), latest ? [latest] : undefined);
  });
}

function mergeItems(f: PrFacts, explained: boolean): LeftItem[] {
  const out: LeftItem[] = [];
  if (f.pull.draft) out.push({ who: "you", text: "The PR is a draft" });
  if (f.pull.mergeState === "DIRTY") out.push({ who: f.cappedReason ? "you" : "agent", text: "Merge conflict with the base branch" });
  if (f.pull.mergeState === "BEHIND") out.push({ who: "you", text: "The branch is behind the base branch" });
  if (f.pull.reviewDecision === "REVIEW_REQUIRED") out.push({ who: "you", text: "Needs an approving review" });
  if (f.pull.mergeState === "UNKNOWN") out.push({ who: "wait", text: "GitHub is still checking if it can merge" });
  if (out.length === 0 && !explained && !MERGEABLE.has(f.pull.mergeState)) out.push({ who: "you", text: `GitHub still blocks the merge (${f.pull.mergeState.toLowerCase()})` });
  return out;
}

export function leftToDo(f: PrFacts): LeftItem[] {
  const before = [...checkItems(f), ...changeRequests(f)];
  return [...before, ...mergeItems(f, before.length > 0)];
}

export function closedStatus(pr: string, repo: string, ticket: string, pull: PullState): PrStatus {
  const state = pull.state === "MERGED" ? "merged" : "closed";
  return { pr, repo, ticket, at: new Date().toISOString(), state, ready: false, left: [] };
}

export function openStatus(pr: string, repo: string, ticket: string, facts: PrFacts): PrStatus {
  const left = leftToDo(facts);
  const nonBlocking = facts.details?.nonBlocking ?? [];
  return {
    pr,
    repo,
    ticket,
    at: new Date().toISOString(),
    state: "open",
    ready: left.length === 0 && MERGEABLE.has(facts.pull.mergeState),
    left,
    ...(nonBlocking.length > 0 ? { nonBlocking } : {}),
  };
}

function turnOf(s: PrStatus): string {
  if (s.state !== "open") return s.state;
  if (s.ready) return "merge";
  return s.left.some((item) => item.who === "you") ? "you" : "agent";
}

function turnSince(s: PrStatus): string {
  const before = prStatuses([s.pr])[0];
  if (!before || turnOf(before) !== turnOf(s)) return s.at;
  return before.since ?? before.at;
}

export function savePrStatus(s: PrStatus): void {
  const data: PrStatus = { ...s, since: turnSince(s) };
  db()
    .prepare("insert into pr_status (pr, ticket, at, data) values (?, ?, ?, ?) on conflict(pr) do update set ticket = excluded.ticket, at = excluded.at, data = excluded.data")
    .run(s.pr, s.ticket, s.at, JSON.stringify(data));
}

export function prStatuses(urls: string[]): PrStatus[] {
  const stmt = db().prepare("select data from pr_status where pr = ?");
  const out: PrStatus[] = [];
  for (const url of urls) {
    const row = stmt.get(url) as { data: string } | undefined;
    if (row) out.push(JSON.parse(row.data) as PrStatus);
  }
  return out;
}

export function openPrStatuses(limit = 100): PrStatus[] {
  const rows = db().prepare("select data from pr_status order by at desc limit ?").all(limit) as Array<{ data: string }>;
  const out: PrStatus[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.data) as PrStatus;
      if (parsed.state === "open") out.push(parsed);
    } catch {
      continue;
    }
  }
  return out;
}

export function prUrls(pr: string | null): string[] {
  return (pr ?? "").split(" ").filter((u) => u.length > 0);
}

export type ReviewEnd = { status: "done" | "stopped"; detail: string } | null;

export function allPrsMerged(urls: string[], statuses: PrStatus[]): boolean {
  return urls.length > 0 && statuses.length === urls.length && statuses.every((s) => s.state !== "open") && statuses.some((s) => s.state === "merged");
}

export function reviewEnd(urls: string[], statuses: PrStatus[]): ReviewEnd {
  if (urls.length === 0 || statuses.length < urls.length) return null;
  if (statuses.some((s) => s.state === "open" && !s.ready)) return null;
  if (statuses.every((s) => s.state === "closed")) return { status: "stopped", detail: `${plural(urls.length, "PR")} closed without merging` };
  const merged = statuses.filter((s) => s.state === "merged").length;
  const ready = statuses.filter((s) => s.ready).length;
  const parts = [merged > 0 ? `${plural(merged, "PR")} merged` : "", ready > 0 ? `${plural(ready, "PR")} ready to merge` : ""].filter(Boolean);
  return { status: "done", detail: parts.join(", ") };
}
