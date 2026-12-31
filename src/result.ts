import { dirname } from "node:path";
import { z } from "zod";
import { readInside, UnsafePathError } from "./safe-read.js";

const selfReviewSchema = z
  .object({
    patternsMatched: z.string().default(""),
    familyChecked: z.string().default(""),
    commentsTrimmed: z.boolean().default(false),
    edgeCasesChecked: z.array(z.string()).default([]),
  })
  .prefault({});

const notes = {
  understanding: z.string().default(""),
  purpose: z.string().default(""),
  decisions: z.array(z.object({ text: z.string(), why: z.string().default("") })).default([]),
  selfReview: selfReviewSchema,
};

const clippedString = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .transform((s) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s));

export const neededServiceSchema = z.object({
  name: clippedString(120),
  repo: z.string().trim().max(200).default(""),
  comment: z.string().trim().max(4000).default(""),
});

const repoMoveSchema = z.object({
  repos: z.array(z.string().trim().min(1)).min(1),
  small: z.boolean().default(false),
  yours: z.boolean().default(false),
});

export const savedServiceSchema = neededServiceSchema.extend({ move: repoMoveSchema.optional() });

export type NeededService = z.infer<typeof savedServiceSchema>;

const switchNoteSchema = z.object({
  small: z.boolean().default(false),
  comment: z.string().trim().max(4000).default(""),
});

export type SwitchNote = z.infer<typeof switchNoteSchema>;

const switchTo = {
  targetRepos: z.array(z.string().trim().min(1)).default([]),
  switchNote: switchNoteSchema.nullable().default(null).catch(null),
};

export const questionSchema = z.object({
  kind: z.enum(["clarify", "approval"]),
  text: clippedString(2000),
  options: z
    .array(z.string().trim().transform((s) => (s.length > 500 ? `${s.slice(0, 499).trimEnd()}…` : s)))
    .transform((arr) => arr.filter((s) => s.length > 0).slice(0, 6))
    .default([]),
  service: neededServiceSchema.nullable().default(null).catch(null),
});

export const ticketResultSchema = z.object({
  status: z.enum(["done", "blocked", "question", "not_needed", "switch_repo"]),
  question: questionSchema.nullable().default(null),
  ...notes,
  blockedReason: z.string().nullable().default(null),
  notNeededReason: z.string().nullable().default(null),
  ...switchTo,
  summary: z.string().default(""),
  scope: z.string().nullable().default(null),
  why: z.string().default(""),
  changes: z.array(z.string()).default([]),
  tests: z.array(z.string()).default([]),
  tddRedObserved: z.string().default(""),
  notRun: z.array(z.string()).default([]),
  howToTest: z.array(z.string()).default([]),
});

export const threadReplySchema = z.object({
  n: z.number().int().positive(),
  action: z.enum(["fixed", "skipped"]),
  reply: clippedString(4000),
});

export const fixResultSchema = z.object({
  status: z.enum(["done", "blocked"]),
  ...notes,
  blockedReason: z.string().nullable().default(null),
  fixed: z.array(z.string()).default([]),
  skipped: z.array(z.string()).default([]),
  tests: z.array(z.string()).default([]),
  threadReplies: z.array(threadReplySchema).default([]),
});

export const planStepSchema = z.object({
  file: z.string().trim().min(1),
  change: z.string().trim().min(1),
});

export const planResultSchema = z.object({
  status: z.enum(["ready", "blocked", "question", "not_needed", "switch_repo"]),
  question: questionSchema.nullable().default(null),
  blockedReason: z.string().nullable().default(null),
  notNeededReason: z.string().nullable().default(null),
  ...switchTo,
  historyFindings: z.string().default(""),
  understanding: z.string().default(""),
  rootCause: z.string().default(""),
  approachCheck: z.string().default(""),
  approachVerdict: z.enum(["keep", "redesign", "escalate"]).nullable().default(null),
  approachAuditReason: z.string().default(""),
  purpose: z.string().default(""),
  decisions: z.array(z.object({ text: z.string(), why: z.string().default("") })).default([]),
  patternsToMatch: z.array(z.string()).default([]),
  steps: z.array(planStepSchema).default([]),
  tddCases: z.array(z.string()).default([]),
  invariants: z.array(z.string()).default([]),
  requirements: z.array(z.string()).default([]),
  webResearch: z.string().default(""),
  tests: z.array(z.string()).default([]),
  edgeCases: z.array(z.string()).default([]),
  pathClear: z.boolean().default(true),
  executorModel: z.enum(["sonnet", "opus", "fable"]).nullable().default(null),
});

export const finalReviewIssueSchema = z.object({
  file: z.string().trim().min(1),
  line: z.number().int().positive().nullable().default(null),
  severity: z.enum(["high", "medium"]).default("high"),
  problem: z.string().trim().min(1),
  fix: z.string().trim().min(1),
});

export const finalRequirementSchema = z.object({
  text: z.string().trim().min(1),
  status: z.enum(["met", "not_met", "untested"]).catch("untested"),
  evidence: z.string().default(""),
});

export const finalReviewSchema = z.object({
  verdict: z.enum(["approve", "revise", "redesign"]),
  summary: z.string().default(""),
  approachGood: z.boolean().default(true),
  tddVerified: z.boolean().default(true),
  issues: z.array(finalReviewIssueSchema).default([]),
  requirements: z.array(finalRequirementSchema).default([]),
  risk: z.enum(["low", "medium", "high"]).nullable().catch(null).default(null),
  riskReason: z.string().default(""),
  reviewedFiles: z.array(z.string()).default([]),
});

export type TicketResult = z.infer<typeof ticketResultSchema>;
export type FixResult = z.infer<typeof fixResultSchema>;
export type PlanResult = z.infer<typeof planResultSchema>;
export type FinalReviewResult = z.infer<typeof finalReviewSchema>;
export type AgentQuestion = Omit<z.infer<typeof questionSchema>, "service"> & { service: NeededService | null };

export function readResult<S extends z.ZodTypeAny>(path: string, schema: S): z.output<S> {
  let raw: string;
  try {
    raw = readInside(dirname(path), path).toString("utf8");
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    throw new Error("the agent did not write its result file");
  }
  return schema.parse(JSON.parse(raw));
}
