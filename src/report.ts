import type { Decision } from "./types.js";

function head(d: Decision): string {
  if (d.picked) return `PICK  ${d.ticket.identifier} -> ${d.repo}`;
  const repos = d.repos.length > 0 ? d.repos.join(", ") : "no repo";
  return `SKIP  ${d.ticket.identifier} -> ${repos}`;
}

function line(d: Decision): string {
  const reasons = d.reasons.map((r) => `        ${r}`).join("\n");
  return `${head(d)}  ${d.ticket.title}\n${reasons}`;
}

export function formatDecisions(decisions: Decision[]): string {
  const picked = decisions.filter((d) => d.picked).length;
  const ordered = [...decisions.filter((d) => d.picked), ...decisions.filter((d) => !d.picked)];
  const body = ordered.map(line).join("\n");
  return `${body}\n\n${picked} picked, ${decisions.length - picked} skipped`;
}
