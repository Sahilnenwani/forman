import { share } from "../insights.js";
import type { Severity } from "../pr-facts.js";
import type { CheckRow, Comment } from "./load.js";
import type { SeverityCounts } from "./types.js";

const SERIOUS = new Set<Severity>(["critical", "major", "blocking"]);
const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

export type Result = "passed" | "failed" | "other";

export function resultOf(check: CheckRow): Result {
  if (check.conclusion === "success") return "passed";
  return FAILED.has(check.conclusion) ? "failed" : "other";
}

export function passShare(checks: CheckRow[]): number | null {
  const results = checks.map(resultOf);
  const passed = results.filter((r) => r === "passed").length;
  const failed = results.filter((r) => r === "failed").length;
  return share(passed, passed + failed);
}

export function total(comments: Comment[]): number {
  return comments.reduce((sum, c) => sum + c.count, 0);
}

export function serious(comments: Comment[]): number {
  return total(comments.filter((c) => SERIOUS.has(c.severity)));
}

export function severities(comments: Comment[]): SeverityCounts {
  const counts: SeverityCounts = { critical: 0, major: 0, minor: 0, nitpick: 0, blocking: 0, suggestion: 0, unlabelled: 0 };
  for (const c of comments) counts[c.severity] += c.count;
  return counts;
}

export function prCount(rows: { pr: string }[]): number {
  return new Set(rows.map((r) => r.pr)).size;
}

export function grouped<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const found = out.get(key(item));
    if (found) found.push(item);
    else out.set(key(item), [item]);
  }
  return out;
}

export function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
