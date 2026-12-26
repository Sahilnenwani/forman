import { allPrsMerged, prUrls } from "./pr-status.js";
import type { GroupedRun } from "./run-groups.js";
import type { RunRecord } from "./runs.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface DayPoint {
  day: string;
  merged: number;
  spentUsd: number;
}

export interface Outcome {
  mergedTickets: number;
  spentUsd: number;
  costPerTicketUsd: number | null;
  medianHoursToMerge: number | null;
  cleanShare: number | null;
  reworkShare: number | null;
}

export interface Insights {
  days: DayPoint[];
  current: Outcome;
  previous: Outcome | null;
}

export interface Merged {
  at: string;
  costUsd: number;
  hours: number;
  clean: boolean;
}

function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

export function mergedTicket(group: GroupedRun): Merged | null {
  if (group.kind !== "ticket" || !allPrsMerged(prUrls(group.pr), group.remaining)) return null;
  const at = group.remaining.filter((s) => s.state === "merged").map((s) => s.since ?? s.at).sort().at(-1);
  if (!at) return null;
  const hours = Math.max(0, Date.parse(at) - Date.parse(group.startedAt)) / HOUR_MS;
  return { at, costUsd: group.costUsd, hours, clean: !group.rounds.some((r) => r.kind === "fix") };
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const high = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return high;
  return ((sorted[mid - 1] ?? 0) + high) / 2;
}

export function share(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

function sumCost(items: { costUsd: number }[]): number {
  return items.reduce((sum, item) => sum + item.costUsd, 0);
}

function outcome(runs: RunRecord[], merged: Merged[]): Outcome {
  const spentUsd = sumCost(runs);
  return {
    mergedTickets: merged.length,
    spentUsd,
    costPerTicketUsd: share(sumCost(merged), merged.length),
    medianHoursToMerge: median(merged.map((m) => m.hours)),
    cleanShare: share(merged.filter((m) => m.clean).length, merged.length),
    reworkShare: share(sumCost(runs.filter((r) => r.kind === "fix")), spentUsd),
  };
}

function dayStamps(now: Date, count: number, endOffset = 0): string[] {
  return Array.from({ length: count }, (_, i) => dayOf(new Date(now.getTime() - (count - 1 - i + endOffset) * DAY_MS).toISOString()));
}

export function insights(runs: RunRecord[], groups: GroupedRun[], now = new Date(), span = 14): Insights {
  const merged = groups.map(mergedTicket).filter((m): m is Merged => m !== null);
  const current = dayStamps(now, span);
  const previous = new Set(dayStamps(now, span, span));
  const inCurrent = new Set(current);
  const outcomeFor = (days: Set<string>): Outcome =>
    outcome(
      runs.filter((r) => days.has(dayOf(r.startedAt))),
      merged.filter((m) => days.has(dayOf(m.at))),
    );
  const hasHistory = runs.some((r) => previous.has(dayOf(r.startedAt)));
  return {
    days: current.map((day) => ({
      day,
      merged: merged.filter((m) => dayOf(m.at) === day).length,
      spentUsd: sumCost(runs.filter((r) => dayOf(r.startedAt) === day)),
    })),
    current: outcomeFor(inCurrent),
    previous: hasHistory ? outcomeFor(previous) : null,
  };
}
