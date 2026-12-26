import type { Severity } from "../pr-facts.js";
import type { RunKind } from "../runs.js";

export type SeverityCounts = Record<Severity, number>;

export interface Overview {
  mergedTickets: number;
  spentUsd: number;
  costPerTicketUsd: number | null;
  medianHoursToMerge: number | null;
  reviewComments: number;
  seriousComments: number;
  commentsPerPr: number | null;
  checkPassShare: number | null;
  runSuccessShare: number | null;
  reworkShare: number | null;
}

export interface Reviews {
  total: number;
  resolved: number;
  open: number;
  outdated: number;
  resolvedShare: number | null;
  severity: SeverityCounts;
  buckets: { day: string; severity: SeverityCounts }[];
  coderabbit: { comments: number; nitpicks: number; severity: SeverityCounts; prs: number; perPr: number | null; categories: { name: string; count: number; serious: number }[] };
  reviewers: { login: string; bot: boolean; comments: number; severity: SeverityCounts; resolvedShare: number | null; prs: number }[];
  repos: { repo: string; comments: number; prs: number; perPr: number | null; severity: SeverityCounts }[];
  files: { path: string; repo: string; comments: number; serious: number }[];
}

export interface GithubStats {
  verdicts: { approved: number; changesRequested: number; commented: number; dismissed: number };
  reviewers: { login: string; bot: boolean; approved: number; changesRequested: number; commented: number }[];
  checkRuns: number;
  checkPassShare: number | null;
  firstPushPassShare: number | null;
  checks: { name: string; runs: number; passed: number; failed: number; other: number; passShare: number | null; medianSeconds: number | null }[];
  checkBuckets: { day: string; passed: number; failed: number }[];
  prs: { opened: number; merged: number; closed: number; medianHoursToMerge: number | null; medianHoursToFirstReview: number | null; medianLinesChanged: number | null };
}

export type KindCounts = Record<RunKind, number>;

export interface AgentStats {
  runs: number;
  costUsd: number;
  successShare: number | null;
  medianMinutes: number | null;
  kinds: { kind: RunKind; runs: number; done: number; failed: number; stopped: number; other: number; costUsd: number; medianMinutes: number | null }[];
  buckets: ({ day: string } & KindCounts)[];
  costBuckets: ({ day: string } & KindCounts)[];
  models: { model: string; calls: number; costUsd: number }[];
  phases: { phase: string; model: string; calls: number; costUsd: number }[];
  tools: { tool: string; calls: number; errors: number }[];
  failures: { detail: string; count: number; lastRun: string; ticket: string; at: string }[];
  triggers: { kind: string; count: number }[];
  verdicts: { good: number; mixed: number; poor: number };
  signals: { info: number; watch: number; warn: number; stop: number; stoppedRuns: number };
  guardBlocks: { kind: string; count: number }[];
}

export interface StagingCounts {
  passed: number;
  failed: number;
  skipped: number;
}

export interface ProcessStats {
  funnel: { started: number; prOpened: number; merged: number };
  medianHoursToPr: number | null;
  medianHoursPrToMerge: number | null;
  medianHoursToMerge: number | null;
  rounds: { rounds: string; tickets: number }[];
  questions: { asked: number; answered: number; waiting: number; medianHoursToAnswer: number | null };
  staging: { beforeMerge: StagingCounts; afterMerge: StagingCounts };
}

export interface TicketRow {
  ticket: string;
  title: string;
  runId: string;
  repos: string[];
  prs: string[];
  state: "merged" | "open" | "none";
  costUsd: number;
  rounds: number;
  comments: number;
  serious: number;
  failedChecks: number;
  staging: "passed" | "failed" | "skipped" | null;
  hoursToMerge: number | null;
  at: string;
}

export interface Analytics {
  days: number;
  repo: string | null;
  repos: string[];
  bucket: "day" | "week";
  coverage: { runsSince: string | null; prsKnown: number; prsSynced: number; prsFailed: number;
    prsWithoutChecks: number; lastSyncAt: string | null };
  overview: { current: Overview; previous: Overview | null };
  reviews: Reviews;
  github: GithubStats;
  agent: AgentStats;
  process: ProcessStats;
  tickets: TicketRow[];
}
