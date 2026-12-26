import { share } from "../insights.js";
import type { Comment } from "./load.js";
import { within, type Period } from "./period.js";
import { grouped, prCount, serious, severities, total } from "./stats.js";
import type { Reviews } from "./types.js";

const TOP_FILES = 10;
const CODERABBIT = "coderabbitai";

function resolvedShare(comments: Comment[]): number | null {
  const threads = comments.filter((c) => c.thread);
  return share(threads.filter((c) => c.resolved).length, threads.length);
}

function perPr(comments: Comment[]): number | null {
  return share(total(comments), prCount(comments));
}

function categories(comments: Comment[]): Reviews["coderabbit"]["categories"] {
  const named = comments.filter((c) => c.category !== "");
  return [...grouped(named, (c) => c.category)]
    .map(([name, list]) => ({ name, count: total(list), serious: serious(list) }))
    .sort((a, b) => b.count - a.count);
}

function coderabbit(comments: Comment[]): Reviews["coderabbit"] {
  const own = comments.filter((c) => c.author === CODERABBIT);
  return {
    comments: total(own),
    nitpicks: total(own.filter((c) => !c.thread)),
    severity: severities(own),
    prs: prCount(own),
    perPr: perPr(own),
    categories: categories(own),
  };
}

function reviewers(comments: Comment[]): Reviews["reviewers"] {
  return [...grouped(comments, (c) => c.author)]
    .map(([login, list]) => ({
      login,
      bot: list.some((c) => c.bot),
      comments: total(list),
      severity: severities(list),
      resolvedShare: resolvedShare(list),
      prs: prCount(list),
    }))
    .sort((a, b) => b.comments - a.comments);
}

function repos(comments: Comment[]): Reviews["repos"] {
  return [...grouped(comments, (c) => c.repo)]
    .map(([repo, list]) => ({ repo, comments: total(list), prs: prCount(list), perPr: perPr(list), severity: severities(list) }))
    .sort((a, b) => b.comments - a.comments);
}

function files(comments: Comment[]): Reviews["files"] {
  const placed = comments.filter((c) => c.path !== "");
  return [...grouped(placed, (c) => `${c.repo} ${c.path}`).values()]
    .map((list) => ({ path: list[0]?.path ?? "", repo: list[0]?.repo ?? "", comments: total(list), serious: serious(list) }))
    .sort((a, b) => b.comments - a.comments || b.serious - a.serious)
    .slice(0, TOP_FILES);
}

export function reviewStats(all: Comment[], period: Period): Reviews {
  const comments = all.filter((c) => within(period.current, c.at));
  const threads = comments.filter((c) => c.thread);
  const resolved = threads.filter((c) => c.resolved).length;
  const byBucket = grouped(comments, (c) => period.keyOf(c.at));
  return {
    total: total(comments),
    resolved,
    open: threads.length - resolved,
    outdated: threads.filter((c) => c.outdated).length,
    resolvedShare: resolvedShare(comments),
    severity: severities(comments),
    buckets: period.keys.map((day) => ({ day, severity: severities(byBucket.get(day) ?? []) })),
    coderabbit: coderabbit(comments),
    reviewers: reviewers(comments),
    repos: repos(comments),
    files: files(comments),
  };
}
