import { db } from "../db.js";
import { PULL_URL, knownPrs, type KnownPr, type Severity } from "../pr-facts.js";
import { prUrls } from "../pr-status.js";
import { groupRuns, shownRun, type GroupedRun } from "../run-groups.js";
import { loadRuns, type RunRecord } from "../runs.js";

export interface PrRow {
  pr: string;
  repo: string;
  state: string;
  author: string | null;
  createdAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  additions: number | null;
  deletions: number | null;
  syncedAt: string;
  error: string | null;
  checksError: string | null;
}

export interface Comment {
  pr: string;
  repo: string;
  author: string;
  bot: boolean;
  severity: Severity;
  category: string;
  path: string;
  at: string;
  count: number;
  thread: boolean;
  resolved: boolean;
  outdated: boolean;
}

export interface ReviewRow {
  pr: string;
  author: string;
  bot: boolean;
  state: string;
  at: string;
}

export interface CheckRow {
  pr: string;
  sha: string;
  name: string;
  conclusion: string;
  startedAt: string | null;
  completedAt: string | null;
  pushedAt: string | null;
}

export interface Data {
  repos: string[];
  repo: string | null;
  runs: RunRecord[];
  groups: GroupedRun[];
  prs: PrRow[];
  comments: Comment[];
  reviews: ReviewRow[];
  checks: CheckRow[];
  known: KnownPr[];
  reposOf: (run: { repo: string; pr: string | null }) => string[];
  fullRepo: (name: string) => string;
}

function select<T>(sql: string): T[] {
  return db().prepare(sql).all() as unknown as T[];
}

function prRows(): PrRow[] {
  return select<PrRow>(
    `select pr, repo, state, author, created_at as createdAt, merged_at as mergedAt, closed_at as closedAt,
     additions, deletions, synced_at as syncedAt, error, checks_error as checksError from pr_facts`,
  );
}

type Flagged<T> = Omit<T, "bot" | "resolved" | "outdated"> & { bot: number; resolved: number; outdated: number };

function threadComments(): Comment[] {
  const rows = select<Flagged<Comment>>(
    `select c.pr, p.repo, c.author, c.is_bot as bot, c.severity, c.category, c.path, c.created_at as at, c.resolved, c.outdated
     from review_comments c join pr_facts p on p.pr = c.pr`,
  );
  return rows.map((r) => ({ ...r, bot: r.bot === 1, count: 1, thread: true, resolved: r.resolved === 1, outdated: r.outdated === 1 }));
}

function nitpickComments(): Comment[] {
  const rows = select<{ pr: string; repo: string; author: string; bot: number; at: string; count: number }>(
    `select r.pr, p.repo, r.author, r.is_bot as bot, r.submitted_at as at, r.nitpicks as count
     from pr_reviews r join pr_facts p on p.pr = r.pr where r.nitpicks > 0`,
  );
  return rows.map((r) => ({ ...r, bot: r.bot === 1, severity: "nitpick", category: "", path: "", thread: false, resolved: false, outdated: false }));
}

function reviewRows(): ReviewRow[] {
  const rows = select<{ pr: string; author: string; bot: number; state: string; at: string }>("select pr, author, is_bot as bot, state, submitted_at as at from pr_reviews");
  return rows.map((r) => ({ ...r, bot: r.bot === 1 }));
}

function checkRows(): CheckRow[] {
  return select<CheckRow>("select pr, sha, name, conclusion, started_at as startedAt, completed_at as completedAt, pushed_at as pushedAt from pr_checks");
}

function names(joined: string): string[] {
  return joined.split(",").map((n) => n.trim()).filter((n) => n.length > 0);
}

function repoNames(runs: RunRecord[], prs: PrRow[], known: KnownPr[]): { repos: string[]; fullRepo: (name: string) => string } {
  const staged = select<{ repo: string }>("select distinct repo from staging_checks").map((r) => r.repo);
  const seen = [...runs.flatMap((r) => names(r.repo)), ...staged, ...prs.map((p) => p.repo), ...known.map((k) => k.repo)];
  const full = new Map(seen.filter((n) => n.includes("/")).map((n) => [n.split("/")[1] ?? n, n]));
  const fullRepo = (name: string): string => (name.includes("/") ? name : (full.get(name) ?? name));
  return { repos: [...new Set(seen.filter(Boolean).map(fullRepo))].sort(), fullRepo };
}

export function loadData(asked: string | null): Data {
  const all = loadRuns(-1);
  const prs = prRows();
  const known = knownPrs();
  const { repos, fullRepo } = repoNames(all, prs, known);
  const repo = asked && repos.includes(asked) ? asked : null;
  const reposOf = (run: { repo: string; pr: string | null }): string[] => {
    const fromPrs = prUrls(run.pr).map((url) => PULL_URL.exec(url)?.[1] ?? "");
    return [...new Set([...names(run.repo).map(fullRepo), ...fromPrs].filter(Boolean))];
  };
  const runMatches = (run: { repo: string; pr: string | null }): boolean => repo === null || reposOf(run).includes(repo);
  const rowMatches = (row: { repo: string }): boolean => repo === null || row.repo === repo;
  const mine = prs.filter(rowMatches);
  const urls = new Set(mine.map((p) => p.pr));
  return {
    repos,
    repo,
    runs: all.filter(runMatches).map(shownRun),
    groups: groupRuns(all).filter((g) => [g.self, ...g.rounds].some(runMatches)),
    prs: mine,
    comments: [...threadComments(), ...nitpickComments()].filter(rowMatches),
    reviews: reviewRows().filter((r) => urls.has(r.pr)),
    checks: checkRows().filter((c) => urls.has(c.pr)),
    known: known.filter(rowMatches),
    reposOf,
    fullRepo,
  };
}
