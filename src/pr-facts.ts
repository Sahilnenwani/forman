import type { Context } from "./context.js";
import { db } from "./db.js";
import { botLogin, type PullCheck, type PullFacts } from "./github/client.js";
import { errorMessage, log } from "./log.js";

export const PULL_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/;

export type Severity = "critical" | "major" | "minor" | "nitpick" | "blocking" | "suggestion" | "unlabelled";

const CODERABBIT = "coderabbitai";
const OPEN_STALE_MS = 30 * 60 * 1000;
const ERROR_STALE_MS = 24 * 60 * 60 * 1000;

const LABELS: Record<string, Severity> = { critical: "critical", major: "major", minor: "minor", trivial: "nitpick", nitpick: "nitpick" };
const WRAPPED = /^(\*\*|_)(.+)\1$/;
const REVIEW_BOT_LABEL = /^(?:\*\*)?\s*(blocking|suggestion)\b(?:\s*\([^)]*\))?\s*(?:\*\*)?\s*:/i;

function headline(body: string): string {
  const plain = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<picture>[\s\S]*?<\/picture>/g, "")
    .replace(/<\/?(?:sub|sup|img|br)\b[^>]*>/g, "");
  return plain.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
}

function labelOf(segment: string): Severity | null {
  const inner = WRAPPED.exec(segment.trim())?.[2];
  if (!inner) return null;
  return LABELS[inner.replace(/[^a-z ]/gi, "").trim().toLowerCase()] ?? null;
}

export function severityOf(body: string): Severity {
  const line = headline(body);
  const own = REVIEW_BOT_LABEL.exec(line)?.[1];
  if (own) return own.toLowerCase() as Severity;
  return line.split(/[·|]/).map(labelOf).find((s) => s !== null) ?? "unlabelled";
}

export function categoryOf(body: string): string {
  const [first = "", second = ""] = headline(body).split("·");
  if (!labelOf(first)) return "";
  return /^\*\*(.+)\*\*$/.exec(second.trim())?.[1]?.trim() ?? "";
}

const SUMMARY = /<summary>([\s\S]*?)<\/summary>/g;
const BADGE_COUNT = /<img[^>]*alt="Nitpick"[^>]*>(?:\s*<\/picture>)?(?:\s*<\/sub>)*\s*(\d+)/g;
const OLD_COUNT = /Nitpick comments\s*\((\d+)\)/gi;

function summed(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].reduce((sum, m) => sum + Number(m[1]), 0);
}

export function nitpicksIn(body: string): number {
  return [...body.matchAll(SUMMARY)].reduce((sum, m) => sum + summed(m[1] ?? "", BADGE_COUNT) + summed(m[1] ?? "", OLD_COUNT), 0);
}

export interface KnownPr {
  url: string;
  repo: string;
  ticket: string;
}

export function knownPrs(): KnownPr[] {
  const rows = db()
    .prepare(
      `select pr, ticket, started_at as at from runs where pr is not null and pr != ''
       union all select pr, ticket, at from pr_status
       order by at`,
    )
    .all() as { pr: string; ticket: string }[];
  const found = new Map<string, KnownPr>();
  for (const row of rows) {
    for (const url of row.pr.split(/[\s,]+/)) {
      const repo = PULL_URL.exec(url)?.[1];
      if (repo) found.set(url, { url, repo, ticket: row.ticket });
    }
  }
  return [...found.values()];
}

interface SyncRow {
  pr: string;
  state: string;
  synced_at: string;
  error: string | null;
  checks_error: string | null;
}

function isDue(row: SyncRow | undefined, now: number): boolean {
  if (!row) return true;
  const age = now - Date.parse(row.synced_at);
  if (row.state === "OPEN" && age > OPEN_STALE_MS) return true;
  return (row.error !== null || row.checks_error !== null) && age > ERROR_STALE_MS;
}

function duePrs(now: Date, limit: number): KnownPr[] {
  const rows = db().prepare("select pr, state, synced_at, error, checks_error from pr_facts").all() as unknown as SyncRow[];
  const synced = new Map(rows.map((r) => [r.pr, r]));
  const at = (pr: KnownPr): string => synced.get(pr.url)?.synced_at ?? "";
  return knownPrs()
    .filter((pr) => isDue(synced.get(pr.url), now.getTime()))
    .sort((a, b) => at(a).localeCompare(at(b)))
    .slice(0, limit);
}

function iso(value: string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

function transaction(work: () => void): void {
  const conn = db();
  conn.exec("begin immediate");
  try {
    work();
    conn.exec("commit");
  } catch (err) {
    conn.exec("rollback");
    throw err;
  }
}

function writePull(pr: KnownPr, facts: PullFacts, checksError: string | null, now: Date): void {
  db()
    .prepare(
      `insert or replace into pr_facts (pr, ticket, repo, state, author, created_at, merged_at, closed_at, additions, deletions, files, synced_at, error, checks_error)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)`,
    )
    .run(pr.url, pr.ticket, pr.repo, facts.state, botLogin(facts.author), iso(facts.createdAt), iso(facts.mergedAt), iso(facts.closedAt), facts.additions, facts.deletions, facts.files, now.toISOString(), checksError);
}

function writeReviews(url: string, facts: PullFacts): void {
  db().prepare("delete from pr_reviews where pr = ?").run(url);
  const insert = db().prepare("insert or replace into pr_reviews (id, pr, author, is_bot, state, submitted_at, nitpicks) values (?, ?, ?, ?, ?, ?, ?)");
  for (const r of facts.reviews) {
    const author = botLogin(r.author);
    const nitpicks = author === CODERABBIT ? nitpicksIn(r.body) : 0;
    insert.run(r.id, url, author, Number(r.isBot), r.state, iso(r.submittedAt), nitpicks);
  }
}

function writeThreads(url: string, facts: PullFacts): void {
  db().prepare("delete from review_comments where pr = ?").run(url);
  const insert = db().prepare("insert or replace into review_comments (id, pr, author, is_bot, severity, category, path, url, created_at, resolved, outdated) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const t of facts.threads) {
    insert.run(t.id, url, botLogin(t.author), Number(t.isBot), severityOf(t.body), categoryOf(t.body), t.path, t.url, iso(t.createdAt), Number(t.isResolved), Number(t.isOutdated));
  }
}

function latestPerName(checks: PullCheck[]): PullCheck[] {
  const sorted = [...checks].sort((a, b) => (a.completedAt ?? "").localeCompare(b.completedAt ?? ""));
  return [...new Map(sorted.map((c) => [`${c.sha} ${c.name}`, c])).values()];
}

function writeChecks(url: string, checks: PullCheck[]): void {
  db().prepare("delete from pr_checks where pr = ?").run(url);
  const insert = db().prepare("insert into pr_checks (pr, sha, name, app, conclusion, started_at, completed_at, pushed_at) values (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const c of latestPerName(checks)) {
    insert.run(url, c.sha, c.name, c.app, c.conclusion, iso(c.startedAt), iso(c.completedAt), iso(c.pushedAt));
  }
}

function writeError(pr: KnownPr, error: string, now: Date): void {
  db()
    .prepare(
      `insert into pr_facts (pr, ticket, repo, state, synced_at, error) values (?, ?, ?, 'UNKNOWN', ?, ?)
       on conflict(pr) do update set synced_at = excluded.synced_at, error = excluded.error`,
    )
    .run(pr.url, pr.ticket, pr.repo, now.toISOString(), error);
}

interface CheckResult {
  rows: PullCheck[];
  error: string | null;
}

async function fetchChecks(ctx: Context, pr: KnownPr, number: number): Promise<CheckResult> {
  try {
    return { rows: await ctx.github.pullChecks(pr.repo, number), error: null };
  } catch (err) {
    log("analytics.checks_error", { pr: pr.url, error: errorMessage(err) });
    return { rows: [], error: errorMessage(err) };
  }
}

async function syncOne(ctx: Context, pr: KnownPr, now: Date): Promise<void> {
  const number = Number(pr.url.split("/").at(-1));
  const facts = await ctx.github.pullFacts(pr.repo, number);
  const checks = await fetchChecks(ctx, pr, number);
  transaction(() => {
    writePull(pr, facts, checks.error, now);
    writeReviews(pr.url, facts);
    writeThreads(pr.url, facts);
    if (checks.error === null) writeChecks(pr.url, checks.rows);
  });
}

async function trySync(ctx: Context, pr: KnownPr, now: Date): Promise<boolean> {
  try {
    await syncOne(ctx, pr, now);
    return true;
  } catch (err) {
    log("analytics.sync_error", { pr: pr.url, error: errorMessage(err) });
    writeError(pr, errorMessage(err), now);
    return false;
  }
}

export async function syncPrFacts(ctx: Context, limit = 12, now = new Date()): Promise<void> {
  let count = 0;
  for (const pr of duePrs(now, limit)) {
    const done = await trySync(ctx, pr, now).catch((err: unknown) => {
      log("analytics.sync_error", { pr: pr.url, error: errorMessage(err) });
      return false;
    });
    if (done) count++;
  }
  if (count > 0) log("analytics.synced", { count });
}
