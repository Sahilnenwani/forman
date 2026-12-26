import { db } from "../db.js";
import { median, share } from "../insights.js";
import { clip } from "../log.js";
import type { RunKind, RunRecord, RunStatus } from "../runs.js";
import type { Data } from "./load.js";
import { within, type Period, type Span } from "./period.js";
import { grouped, sum } from "./stats.js";
import type { AgentStats, KindCounts } from "./types.js";

const KINDS: RunKind[] = ["ticket", "fix", "staging", "chat"];
const SUCCEEDED = new Set<RunStatus>(["done", "review"]);
const TOP_TOOLS = 12;
const TOP_FAILURES = 8;
const MAX_DETAIL = 217;
const IN_RUNS = "in (select value from json_each(?))";

const TRIGGERS: { kind: string; pattern: RegExp }[] = [
  { kind: "reviewComments", pattern: /^\S+ left \d+ new review comment/ },
  { kind: "prComments", pattern: /^\S+ posted \d+ new PR comment/ },
  { kind: "replies", pattern: /^\S+ replied on \d+ review thread/ },
  { kind: "checks", pattern: /^CI failed on / },
  { kind: "conflict", pattern: /^Merge conflict with / },
];

export function successShare(runs: RunRecord[]): number | null {
  const finished = runs.filter((r) => r.status !== "running");
  return share(finished.filter((r) => SUCCEEDED.has(r.status)).length, finished.length);
}

function minutes(run: RunRecord): number[] {
  if (run.status === "running" || !run.endedAt) return [];
  return [Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 60_000];
}

function kindRow(kind: RunKind, runs: RunRecord[]): AgentStats["kinds"][number] {
  const own = runs.filter((r) => r.kind === kind);
  const done = own.filter((r) => SUCCEEDED.has(r.status)).length;
  const failed = own.filter((r) => r.status === "failed").length;
  const stopped = own.filter((r) => r.status === "stopped").length;
  return {
    kind,
    runs: own.length,
    done,
    failed,
    stopped,
    other: own.length - done - failed - stopped,
    costUsd: sum(own.map((r) => r.costUsd)),
    medianMinutes: median(own.flatMap(minutes)),
  };
}

function buckets(runs: RunRecord[], period: Period, value: (run: RunRecord) => number): ({ day: string } & KindCounts)[] {
  const byBucket = grouped(runs, (r) => period.keyOf(r.startedAt));
  return period.keys.map((day) => {
    const row = { day, ticket: 0, fix: 0, staging: 0, chat: 0 };
    for (const run of byBucket.get(day) ?? []) row[run.kind] += value(run);
    return row;
  });
}

function query<T>(sql: string, ids: string): T[] {
  return db().prepare(sql).all(ids) as unknown as T[];
}

function models(ids: string): AgentStats["models"] {
  return query(`select model, count(*) as calls, sum(cost_usd) as costUsd from model_phases where run_id ${IN_RUNS} group by model order by costUsd desc`, ids);
}

function phases(ids: string): AgentStats["phases"] {
  return query(`select phase, model, count(*) as calls, sum(cost_usd) as costUsd from model_phases where run_id ${IN_RUNS} group by phase, model order by costUsd desc`, ids);
}

function tools(ids: string): AgentStats["tools"] {
  return query(`select tool, count(*) as calls, sum(is_error) as errors from actions where kind = 'call' and run ${IN_RUNS} group by tool order by calls desc limit ${TOP_TOOLS}`, ids);
}

function failures(runs: RunRecord[]): AgentStats["failures"] {
  const failed = runs.filter((r) => r.status === "failed").sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return [...grouped(failed, (r) => clip(r.detail, MAX_DETAIL))]
    .map(([detail, list]) => ({ detail, count: list.length, lastRun: list[0]?.id ?? "", ticket: list[0]?.ticket ?? "", at: list[0]?.startedAt ?? "" }))
    .sort((a, b) => b.count - a.count || b.at.localeCompare(a.at))
    .slice(0, TOP_FAILURES);
}

function triggersOf(reason: string): string[] {
  const parts = reason.split("; ");
  const found = TRIGGERS.filter((t) => parts.some((p) => t.pattern.test(p))).map((t) => t.kind);
  return found.length > 0 ? found : ["other"];
}

function triggers(runs: RunRecord[]): AgentStats["triggers"] {
  const kinds = runs.filter((r) => r.kind === "fix").flatMap((r) => triggersOf(r.reason));
  return [...grouped(kinds, (k) => k)].map(([kind, list]) => ({ kind, count: list.length })).sort((a, b) => b.count - a.count);
}

function verdicts(ids: string): AgentStats["verdicts"] {
  const out = { good: 0, mixed: 0, poor: 0 };
  const rows = query<{ verdict: keyof typeof out; n: number }>(`select verdict, count(*) as n from reviews where verdict is not null and run ${IN_RUNS} group by verdict`, ids);
  for (const row of rows) out[row.verdict] = row.n;
  return out;
}

function signals(ids: string): AgentStats["signals"] {
  const out = { info: 0, watch: 0, warn: 0, stop: 0, stoppedRuns: 0 };
  const rows = query<{ severity: "info" | "watch" | "warn" | "stop"; n: number }>(`select severity, count(*) as n from findings where run ${IN_RUNS} group by severity`, ids);
  for (const row of rows) out[row.severity] = row.n;
  const stopped = query<{ n: number }>(`select count(distinct run) as n from findings where taken = 'stopped' and run ${IN_RUNS}`, ids);
  out.stoppedRuns = stopped[0]?.n ?? 0;
  return out;
}

interface Block {
  reason: string;
  pr: string | null;
  ticket: string | null;
  day: string;
}

function guardBlocks(data: Data, span: Span): AgentStats["guardBlocks"] {
  const rows = db()
    .prepare(
      `select distinct json_extract(data, '$.reason') as reason, json_extract(data, '$.pr') as pr,
       json_extract(data, '$.ticket') as ticket, substr(at, 1, 10) as day
       from events where event = 'guard.blocked' and at >= ? and at <= ?`,
    )
    .all(new Date(span.from).toISOString(), new Date(span.to).toISOString()) as unknown as Block[];
  const tickets = new Set(data.runs.map((r) => r.ticket));
  const mine = rows.filter((b) => {
    if (data.repo === null) return true;
    if (b.pr) return b.pr.includes(`github.com/${data.repo}/pull/`);
    return tickets.has(b.ticket ?? "");
  });
  return [...grouped(mine, (b) => String(b.reason ?? "").split(":")[0] ?? "")]
    .map(([kind, list]) => ({ kind, count: new Set(list.map((b) => `${b.pr ?? b.ticket} ${b.day}`)).size }))
    .sort((a, b) => b.count - a.count);
}

export function agentStats(data: Data, period: Period): AgentStats {
  const runs = data.runs.filter((r) => within(period.current, r.startedAt));
  const ids = JSON.stringify(runs.map((r) => r.id));
  return {
    runs: runs.length,
    costUsd: sum(runs.map((r) => r.costUsd)),
    successShare: successShare(runs),
    medianMinutes: median(runs.flatMap(minutes)),
    kinds: KINDS.map((kind) => kindRow(kind, runs)),
    buckets: buckets(runs, period, () => 1),
    costBuckets: buckets(runs, period, (r) => r.costUsd),
    models: models(ids),
    phases: phases(ids),
    tools: tools(ids),
    failures: failures(runs),
    triggers: triggers(runs),
    verdicts: verdicts(ids),
    signals: signals(ids),
    guardBlocks: guardBlocks(data, period.current),
  };
}
