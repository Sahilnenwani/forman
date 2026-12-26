import { agentStats, successShare } from "./analytics/agent.js";
import { githubStats } from "./analytics/github.js";
import { loadData, type Data } from "./analytics/load.js";
import { DAY_MS, periodFor, within, type Period, type Span } from "./analytics/period.js";
import { mergedIn, processStats } from "./analytics/process.js";
import { reviewStats } from "./analytics/reviews.js";
import { passShare, prCount, serious, sum, total } from "./analytics/stats.js";
import { ticketRows } from "./analytics/tickets.js";
import type { Analytics, Overview } from "./analytics/types.js";
import { median, share } from "./insights.js";

export type { Analytics } from "./analytics/types.js";

const DEFAULT_DAYS = 30;
const ALLOWED_DAYS = [0, 7, 14, 30, 90];

export function parseDays(raw: string | null): number {
  return ALLOWED_DAYS.find((d) => String(d) === raw) ?? DEFAULT_DAYS;
}

function overview(data: Data, span: Span): Overview {
  const runs = data.runs.filter((r) => within(span, r.startedAt));
  const merged = mergedIn(data.groups, span).map((m) => m.merged);
  const comments = data.comments.filter((c) => within(span, c.at));
  const spentUsd = sum(runs.map((r) => r.costUsd));
  return {
    mergedTickets: merged.length,
    spentUsd,
    costPerTicketUsd: share(sum(merged.map((m) => m.costUsd)), merged.length),
    medianHoursToMerge: median(merged.map((m) => m.hours)),
    reviewComments: total(comments),
    seriousComments: serious(comments),
    commentsPerPr: share(total(comments), prCount(comments)),
    checkPassShare: passShare(data.checks.filter((c) => within(span, c.completedAt))),
    runSuccessShare: successShare(runs),
    reworkShare: share(sum(runs.filter((r) => r.kind === "fix").map((r) => r.costUsd)), spentUsd),
  };
}

function starts(data: Data): string[] {
  return [...data.runs.map((r) => r.startedAt), ...data.prs.flatMap((p) => p.createdAt ?? [])].sort();
}

function previous(data: Data, period: Period): Overview | null {
  const first = data.runs.map((r) => r.startedAt).sort()[0];
  if (!period.previous || !first || Date.parse(first) >= period.previous.from + DAY_MS) return null;
  return overview(data, period.previous);
}

function coverage(data: Data): Analytics["coverage"] {
  return {
    runsSince: data.runs.map((r) => r.startedAt).sort()[0] ?? null,
    prsKnown: data.known.length,
    prsSynced: data.prs.filter((p) => p.error === null).length,
    prsFailed: data.prs.filter((p) => p.error !== null).length,
    prsWithoutChecks: data.prs.filter((p) => p.checksError !== null).length,
    lastSyncAt: data.prs.map((p) => p.syncedAt).sort().at(-1) ?? null,
  };
}

export function analytics(query: { days?: number; repo?: string | null } = {}, now = new Date()): Analytics {
  const days = parseDays(String(query.days));
  const data = loadData(query.repo ?? null);
  const period = periodFor(days, starts(data)[0] ?? null, now);
  return {
    days,
    repo: data.repo,
    repos: data.repos,
    bucket: period.bucket,
    coverage: coverage(data),
    overview: { current: overview(data, period.current), previous: previous(data, period) },
    reviews: reviewStats(data.comments, period),
    github: githubStats(data, period),
    agent: agentStats(data, period),
    process: processStats(data, period),
    tickets: ticketRows(data, period),
  };
}
