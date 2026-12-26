import type { Rules } from "../config.js";
import type { Ticket } from "../types.js";

type PickRules = Rules["pick"];

function lower(values: string[]): Set<string> {
  return new Set(values.map((v) => v.toLowerCase()));
}

function statusReason(ticket: Ticket, rules: PickRules): string | null {
  if (lower(rules.statuses).has(ticket.status.toLowerCase())) return null;
  return `status is "${ticket.status}", wants ${rules.statuses.join(" or ")}`;
}

function assigneeReason(ticket: Ticket, meId: string | null): string | null {
  if (meId === null) return null;
  if (ticket.assigneeId === meId) return null;
  return "not assigned to you";
}

function requiredLabelReasons(ticket: Ticket, rules: PickRules): string[] {
  const has = lower(ticket.labels);
  return rules.requiredLabels
    .filter((label) => !has.has(label.toLowerCase()))
    .map((label) => `missing label "${label}"`);
}

function skipLabelReasons(ticket: Ticket, rules: PickRules): string[] {
  const skip = lower(rules.skipLabels);
  return ticket.labels
    .filter((label) => skip.has(label.toLowerCase()))
    .map((label) => `has skip label "${label}"`);
}

function estimateReason(ticket: Ticket, rules: PickRules): string | null {
  if (rules.maxEstimate === null) return null;
  if (ticket.estimate === null) return rules.allowNoEstimate ? null : "no estimate";
  if (ticket.estimate <= rules.maxEstimate) return null;
  return `estimate ${ticket.estimate} is over ${rules.maxEstimate}`;
}

function descriptionReason(ticket: Ticket, rules: PickRules): string | null {
  if (!rules.requireDescription) return null;
  if (ticket.description.trim().length > 0) return null;
  return "empty description";
}

export function ruleFailures(ticket: Ticket, rules: PickRules, meId: string | null): string[] {
  const single = [
    statusReason(ticket, rules),
    assigneeReason(ticket, meId),
    estimateReason(ticket, rules),
    descriptionReason(ticket, rules),
  ].filter((r): r is string => r !== null);
  return [...single, ...requiredLabelReasons(ticket, rules), ...skipLabelReasons(ticket, rules)];
}
