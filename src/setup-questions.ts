import type { Rules } from "./config.js";

type Pick = Rules["pick"];

export interface Catalog {
  statuses: string[];
  labels: string[];
}

export interface Question {
  key: keyof Pick;
  ask: string;
  show: (pick: Pick) => string;
  parse: (raw: string) => Pick[keyof Pick];
  check?: (value: Pick[keyof Pick], catalog: Catalog | null) => string | null;
}

function list(raw: string): string[] {
  if (raw.trim().toLowerCase() === "none") return [];
  return raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

function showList(values: string[]): string {
  return values.length > 0 ? values.join(", ") : "none";
}

function yesNo(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === "y" || v === "yes") return true;
  if (v === "n" || v === "no") return false;
  throw new Error("answer yes or no");
}

function positiveInt(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error("enter a whole number of 1 or more");
  return n;
}

function estimate(raw: string): number | null {
  if (raw.trim().toLowerCase() === "any") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error('enter a number, or "any"');
  return n;
}

function assignee(raw: string): string | null {
  const v = raw.trim();
  if (v.toLowerCase() === "anyone") return null;
  if (v === "me" || v.includes("@")) return v;
  throw new Error('enter "me", an email, or "anyone"');
}

function unknown(values: string[], known: string[] | undefined, kind: string): string | null {
  if (!known) return null;
  const set = new Set(known.map((k) => k.toLowerCase()));
  const missing = values.filter((v) => !set.has(v.toLowerCase()));
  if (missing.length === 0) return null;
  return `not a Linear ${kind}: ${missing.join(", ")}`;
}

export const QUESTIONS: Question[] = [
  { key: "team", ask: "Linear team key", show: (p) => p.team, parse: (r) => r.trim() },
  {
    key: "statuses",
    ask: "Pick tickets in which statuses (comma separated)",
    show: (p) => showList(p.statuses),
    parse: list,
    check: (v, c) => {
      if ((v as string[]).length === 0) return "give at least one status";
      return unknown(v as string[], c?.statuses, "status");
    },
  },
  { key: "assignee", ask: 'Assigned to ("me", an email, or "anyone")', show: (p) => p.assignee ?? "anyone", parse: assignee },
  {
    key: "requiredLabels",
    ask: 'Opt-in labels a ticket must have (comma separated, or "none")',
    show: (p) => showList(p.requiredLabels),
    parse: list,
    check: (v, c) => unknown(v as string[], c?.labels, "label"),
  },
  {
    key: "skipLabels",
    ask: 'Labels that mean skip (comma separated, or "none")',
    show: (p) => showList(p.skipLabels),
    parse: list,
    check: (v, c) => unknown(v as string[], c?.labels, "label"),
  },
  { key: "maxEstimate", ask: 'Highest estimate to pick (a number, or "any")', show: (p) => String(p.maxEstimate ?? "any"), parse: estimate },
  { key: "allowNoEstimate", ask: "Pick tickets with no estimate (yes/no)", show: (p) => (p.allowNoEstimate ? "yes" : "no"), parse: yesNo },
  { key: "requireDescription", ask: "Skip tickets with an empty description (yes/no)", show: (p) => (p.requireDescription ? "yes" : "no"), parse: yesNo },
  { key: "maxTicketsPerRun", ask: "Most tickets to start per pass", show: (p) => String(p.maxTicketsPerRun), parse: positiveInt },
];

export function answer(q: Question, raw: string, catalog: Catalog | null): { value: Pick[keyof Pick] } | { error: string } {
  try {
    const value = q.parse(raw);
    const problem = q.check?.(value, catalog) ?? null;
    if (problem) return { error: problem };
    return { value };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function needsSetup(rules: Rules, usingFixtures: boolean): boolean {
  return !rules.confirmed && !usingFixtures;
}
