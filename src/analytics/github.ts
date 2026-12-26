import { median, share } from "../insights.js";
import type { CheckRow, Data, PrRow, ReviewRow } from "./load.js";
import { HOUR_MS, within, type Period, type Span } from "./period.js";
import { grouped, passShare, resultOf } from "./stats.js";
import type { GithubStats } from "./types.js";

const TOP_CHECKS = 20;

function hours(from: string, to: string): number {
  return Math.max(0, Date.parse(to) - Date.parse(from)) / HOUR_MS;
}

function countState(reviews: ReviewRow[], state: string): number {
  return reviews.filter((r) => r.state === state).length;
}

function verdicts(reviews: ReviewRow[]): GithubStats["verdicts"] {
  return {
    approved: countState(reviews, "APPROVED"),
    changesRequested: countState(reviews, "CHANGES_REQUESTED"),
    commented: countState(reviews, "COMMENTED"),
    dismissed: countState(reviews, "DISMISSED"),
  };
}

function reviewers(reviews: ReviewRow[]): GithubStats["reviewers"] {
  return [...grouped(reviews, (r) => r.author)]
    .map(([login, list]) => {
      const { approved, changesRequested, commented } = verdicts(list);
      return { login, bot: list.some((r) => r.bot), approved, changesRequested, commented };
    })
    .sort((a, b) => b.approved + b.changesRequested + b.commented - (a.approved + a.changesRequested + a.commented));
}

function seconds(check: CheckRow): number[] {
  if (!check.startedAt || !check.completedAt) return [];
  return [Math.max(0, Date.parse(check.completedAt) - Date.parse(check.startedAt)) / 1000];
}

function checkTable(checks: CheckRow[]): GithubStats["checks"] {
  return [...grouped(checks, (c) => c.name)]
    .map(([name, list]) => {
      const results = list.map(resultOf);
      const count = (result: string): number => results.filter((r) => r === result).length;
      return {
        name,
        runs: list.length,
        passed: count("passed"),
        failed: count("failed"),
        other: count("other"),
        passShare: passShare(list),
        medianSeconds: median(list.flatMap(seconds)),
      };
    })
    .sort((a, b) => b.failed - a.failed || b.runs - a.runs)
    .slice(0, TOP_CHECKS);
}

function checkBuckets(checks: CheckRow[], period: Period): GithubStats["checkBuckets"] {
  const byBucket = grouped(checks, (c) => period.keyOf(c.completedAt ?? ""));
  return period.keys.map((day) => {
    const results = (byBucket.get(day) ?? []).map(resultOf);
    return { day, passed: results.filter((r) => r === "passed").length, failed: results.filter((r) => r === "failed").length };
  });
}

function firstPush(checks: CheckRow[]): CheckRow[] {
  const oldest = [...checks].sort((a, b) => (a.pushedAt ?? "").localeCompare(b.pushedAt ?? ""))[0];
  return checks.filter((c) => c.sha === oldest?.sha);
}

function firstPushPassShare(checks: CheckRow[], span: Span): number | null {
  const firsts = [...grouped(checks, (c) => c.pr).values()].map(firstPush).filter((list) => list.some((c) => within(span, c.completedAt)));
  return share(firsts.filter((list) => list.every((c) => resultOf(c) !== "failed")).length, firsts.length);
}

function hoursToFirstReview(pr: PrRow, reviews: ReviewRow[], span: Span): number[] {
  const first = reviews.filter((r) => r.author !== pr.author).map((r) => r.at).sort()[0];
  if (!pr.createdAt || !first || !within(span, first)) return [];
  return [hours(pr.createdAt, first)];
}

function prStats(prs: PrRow[], reviews: ReviewRow[], span: Span): GithubStats["prs"] {
  const opened = prs.filter((p) => within(span, p.createdAt));
  const merged = prs.filter((p) => within(span, p.mergedAt));
  const byPr = grouped(reviews, (r) => r.pr);
  return {
    opened: opened.length,
    merged: merged.length,
    closed: prs.filter((p) => p.state === "CLOSED" && within(span, p.closedAt)).length,
    medianHoursToMerge: median(merged.flatMap((p) => (p.createdAt && p.mergedAt ? [hours(p.createdAt, p.mergedAt)] : []))),
    medianHoursToFirstReview: median(prs.flatMap((p) => hoursToFirstReview(p, byPr.get(p.pr) ?? [], span))),
    medianLinesChanged: median(opened.map((p) => (p.additions ?? 0) + (p.deletions ?? 0))),
  };
}

export function githubStats(data: Data, period: Period): GithubStats {
  const reviews = data.reviews.filter((r) => within(period.current, r.at));
  const checks = data.checks.filter((c) => within(period.current, c.completedAt));
  return {
    verdicts: verdicts(reviews),
    reviewers: reviewers(reviews),
    checkRuns: checks.length,
    checkPassShare: passShare(checks),
    firstPushPassShare: firstPushPassShare(data.checks, period.current),
    checks: checkTable(checks),
    checkBuckets: checkBuckets(checks, period),
    prs: prStats(data.prs, data.reviews, period.current),
  };
}
