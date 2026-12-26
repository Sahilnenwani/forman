import type { CrossReview } from "./cross-review.js";
import type { GateFindings } from "./gates.js";
import { marker } from "./markers.js";
import type { ReviewNote } from "./prompts.js";
import type { TicketResult } from "./result.js";
import type { Ticket } from "./types.js";
import type { VerifyReport } from "./verify.js";

function numbered(items: string[]): string {
  return items.map((item, i) => `${i + 1}. ${item}`).join("\n");
}

function testsSection(result: TicketResult): string {
  const ran = numbered(result.tests);
  if (result.notRun.length === 0) return `## Tests\n${ran}`;
  return `## Tests\n${ran}\n\nNot run: ${result.notRun.join("; ")}`;
}

function checkLine(command: string, report: VerifyReport): string {
  const failed = report.failures.some((f) => f.command === command);
  return `\`${command}\` ${failed ? "failed" : "passed"}`;
}

function codeBlock(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}\n${text}\n${ticks}`;
}

function failureDetails(report: VerifyReport): string {
  return report.failures.map((f) => `<details><summary>${f.command}</summary>\n\n${codeBlock(f.output)}\n</details>`).join("\n");
}

export function checksSection(report: VerifyReport): string {
  if (report.commands.length === 0) return "";
  const lines = numbered(report.commands.map((c) => checkLine(c, report)));
  if (report.failures.length === 0) return `## Checks\n${lines}`;
  return `## Checks\n${lines}\n\nThis PR is a draft because these checks still fail.\n\n${failureDetails(report)}`;
}

export function gatesSection(gates: GateFindings): string {
  const parts: string[] = [];
  if (gates.fix.length > 0) parts.push(`Open checks before ready:\n${numbered(gates.fix)}`);
  if (gates.flag.length > 0) parts.push(`Items to double-check in review:\n${numbered(gates.flag)}`);
  return parts.length > 0 ? `## Review notes\n${parts.join("\n\n")}` : "";
}

function noteLine(n: ReviewNote): string {
  const where = n.line === null ? n.file : `${n.file}:${n.line}`;
  return `(${n.severity}) \`${where}\`: ${n.problem}`;
}

function reviewFailed(review: CrossReview, error: string): string {
  const head = `## Open review items\nFollow-up review did not complete: ${error}`;
  if (review.open.length === 0) return head;
  return `${head}\n\nItems still open:\n${numbered(review.open.map(noteLine))}`;
}

export function reviewSection(review: CrossReview): string {
  if (review.error) return reviewFailed(review, review.error);
  if (review.open.length === 0) return "";
  return `## Open review items\nThis PR is a draft with open review items to check before merging:\n\n${numbered(review.open.map(noteLine))}`;
}

function relatedLine(related: string[]): string {
  return `Related PR on the same branch in ${related.join(", ")}.`;
}

export function prBody(ticket: Ticket, result: TicketResult, _costUsd: number, report: VerifyReport, review: CrossReview | null = null, related: string[] = []): string {
  const parts = [`## What\n${result.why}\n\n${numbered(result.changes)}`, testsSection(result)];
  const checks = checksSection(report);
  if (checks) parts.push(checks);
  if (review) {
    const rev = reviewSection(review);
    if (rev) parts.push(rev);
  }
  if (result.howToTest.length > 0) parts.push(`## How to test\n${numbered(result.howToTest)}`);
  if (related.length > 0) parts.push(relatedLine(related));
  if (ticket.url) parts.push(`Linear: [${ticket.identifier}](${ticket.url})`);
  parts.push(marker({ ticket: ticket.identifier }));
  return parts.join("\n\n");
}
