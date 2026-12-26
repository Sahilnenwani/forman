import type { Rules } from "./config.js";
import type { Ticket } from "./types.js";

const MAX_WORDS = 5;
const MIN_WORDS = 2;
const FILLER = new Set(["a", "an", "the"]);

export function prType(ticket: Ticket, pr: Rules["pr"]): string {
  const byLabel = new Map(Object.entries(pr.typeByLabel).map(([k, v]) => [k.toLowerCase(), v]));
  const match = ticket.labels.map((l) => byLabel.get(l.toLowerCase())).find((t) => t !== undefined);
  return match ?? pr.defaultType;
}

export function slugify(title: string): string {
  const words = title
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\b[a-z]+-\d+\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0 && !FILLER.has(w));
  const picked = words.slice(0, MAX_WORDS);
  if (picked.length < MIN_WORDS) picked.push("change");
  return picked.join("-");
}

export function branchName(type: string, title: string): string {
  return `${type}/${slugify(title)}`;
}

function cleanSummary(summary: string): string {
  return summary.trim().replace(/\s+/g, " ").replace(/[.\s]+$/, "");
}

export function prTitle(type: string, scope: string | null, summary: string, identifier: string): string {
  const prefix = scope ? `${type}(${scope})` : type;
  return `${prefix}: ${cleanSummary(summary)} (${identifier})`;
}
