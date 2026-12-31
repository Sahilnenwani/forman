import { isLockfile } from "./lockfiles.js";
import type { ReviewNote } from "./prompts.js";
import type { FinalReviewResult } from "./result.js";

export type AuditRisk = "low" | "medium" | "high";
export type AuditRequirement = FinalReviewResult["requirements"][number];

export interface FinalAudit {
  status: "done" | "failed" | "skipped";
  reason: string;
  verdict: FinalReviewResult["verdict"] | null;
  summary: string;
  risk: AuditRisk | null;
  riskReason: string;
  requirements: AuditRequirement[];
  openIssues: ReviewNote[];
  unread: string[];
  changedAfter: boolean;
}

const VERDICT_RANK = { approve: 0, revise: 1, redesign: 2 };
const RISK_RANK = { low: 0, medium: 1, high: 2 };
const REQUIREMENT_LABEL = { met: "Met", not_met: "Not met", untested: "Not tested" };
const MAX_LISTED = 20;

function names(read: string, file: string): boolean {
  const path = read.trim().replace(/^\.\//, "");
  if (path === file) return true;
  return path.startsWith("/") && path.endsWith(`/${file}`);
}

export function unreadFiles(changed: string[], read: string[]): string[] {
  return changed.filter((file) => !isLockfile(file) && !read.some((r) => names(r, file)));
}

function unmet(review: FinalReviewResult): AuditRequirement[] {
  return review.requirements.filter((r) => r.status === "not_met");
}

export function needsFix(review: FinalReviewResult): boolean {
  if (unmet(review).length > 0 || review.issues.some((i) => i.severity === "high")) return true;
  if (review.verdict === "approve") return false;
  return review.issues.length > 0 || !review.approachGood || !review.tddVerified;
}

function requirementNote(r: AuditRequirement): ReviewNote {
  return { file: "(ticket requirement)", line: null, severity: "high", problem: `Requirement not met: ${r.text}`, fix: r.evidence || "Make the change do what the ticket asks here, with a test that proves it." };
}

function approachNote(review: FinalReviewResult): ReviewNote {
  return {
    file: "(branch diff)",
    line: null,
    severity: "high",
    problem: review.summary || "Approach or TDD verification was insufficient",
    fix: "Replace the flawed approach cleanly and add concrete failing-first tests.",
  };
}

function openIssues(review: FinalReviewResult): ReviewNote[] {
  const unexplained = review.issues.length === 0 && unmet(review).length === 0 && needsFix(review);
  return unexplained ? [approachNote(review)] : review.issues;
}

export function issuesToFix(review: FinalReviewResult): ReviewNote[] {
  return [...openIssues(review), ...unmet(review).map(requirementNote)];
}

function higherRisk(a: AuditRisk | null, b: AuditRisk | null): AuditRisk | null {
  if (a === null) return b;
  if (b === null) return a;
  return RISK_RANK[b] > RISK_RANK[a] ? b : a;
}

function joined(parts: string[]): string {
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))].join(" ");
}

export function mergeReviews(first: FinalReviewResult, extra: FinalReviewResult): FinalReviewResult {
  const risk = higherRisk(first.risk, extra.risk);
  return {
    verdict: VERDICT_RANK[extra.verdict] > VERDICT_RANK[first.verdict] ? extra.verdict : first.verdict,
    summary: joined([first.summary, extra.summary]),
    approachGood: first.approachGood && extra.approachGood,
    tddVerified: first.tddVerified && extra.tddVerified,
    issues: [...first.issues, ...extra.issues],
    requirements: first.requirements.length > 0 ? first.requirements : extra.requirements,
    risk,
    riskReason: risk === first.risk ? first.riskReason : extra.riskReason,
    reviewedFiles: [...new Set([...first.reviewedFiles, ...extra.reviewedFiles])],
  };
}

export function auditOf(review: FinalReviewResult, unread: string[]): FinalAudit {
  return {
    status: "done",
    reason: "",
    verdict: review.verdict,
    summary: review.summary,
    risk: review.risk,
    riskReason: review.riskReason,
    requirements: review.requirements,
    openIssues: openIssues(review),
    unread,
    changedAfter: false,
  };
}

export function missedAudit(status: "failed" | "skipped", reason: string): FinalAudit {
  return { status, reason, verdict: null, summary: "", risk: null, riskReason: "", requirements: [], openIssues: [], unread: [], changedAfter: false };
}

function uncheckedAfterFix(r: AuditRequirement): AuditRequirement {
  if (r.status !== "not_met") return r;
  return { ...r, status: "untested", evidence: "Changed after the review and not checked again." };
}

export function fixedButUnchecked(audit: FinalAudit, reason: string): FinalAudit {
  return { ...audit, reason, openIssues: [], requirements: audit.requirements.map(uncheckedAfterFix), changedAfter: true };
}

export function auditBlocks(audit: FinalAudit | null): boolean {
  if (!audit) return false;
  return audit.openIssues.some((i) => i.severity === "high") || audit.requirements.some((r) => r.status === "not_met");
}

function numbered(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).map((item, i) => `${i + 1}. ${item}`);
  if (items.length > MAX_LISTED) shown.push(`\nand ${items.length - MAX_LISTED} more`);
  return shown.join("\n");
}

function requirementLine(r: AuditRequirement): string {
  const head = `**${REQUIREMENT_LABEL[r.status]}**: ${r.text}`;
  return r.evidence ? `${head} (${r.evidence})` : head;
}

function issueLine(n: ReviewNote): string {
  const where = n.line === null ? n.file : `${n.file}:${n.line}`;
  return `(${n.severity}) \`${where}\`: ${n.problem}`;
}

const UNFINISHED_REVIEW = "The final review did not finish, so read this change by hand.";
const EDITED_AFTER_REVIEW = "Code changed after this review, so the last edits were not covered by it.";
const FINISHED_LATER = "The final review finished after this pull request was opened. Its result is in the comments below.";

export function saysUnread(body: string): boolean {
  return body.includes(UNFINISHED_REVIEW) || body.includes(EDITED_AFTER_REVIEW);
}

export function markRead(body: string): string {
  return body.replace(UNFINISHED_REVIEW, FINISHED_LATER).replace(EDITED_AFTER_REVIEW, FINISHED_LATER);
}

function reviewParts(audit: FinalAudit): string[] {
  const parts: string[] = [];
  if (audit.risk) parts.push(`Risk: ${audit.risk}.${audit.riskReason ? ` ${audit.riskReason}` : ""}`);
  if (audit.openIssues.length > 0) parts.push(`Still open:\n${numbered(audit.openIssues.map(issueLine))}`);
  if (audit.unread.length > 0) parts.push(`Not covered by the review, please read these by hand:\n${numbered(audit.unread.map((f) => `\`${f}\``))}`);
  if (audit.changedAfter) parts.push(EDITED_AFTER_REVIEW);
  if (auditBlocks(audit)) parts.push("This PR stays a draft until a person has checked the open points above and marks it ready.");
  return parts;
}

export function auditSection(audit: FinalAudit | null): string {
  if (!audit) return "";
  if (audit.status !== "done") return `## Final review\n${UNFINISHED_REVIEW}`;
  const parts: string[] = [];
  if (audit.requirements.length > 0) parts.push(`## Requirements\n${numbered(audit.requirements.map(requirementLine))}`);
  const review = reviewParts(audit);
  if (review.length > 0) parts.push(`## Final review\n${review.join("\n\n")}`);
  return parts.join("\n\n");
}
