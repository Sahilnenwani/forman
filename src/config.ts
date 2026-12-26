import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const repoStagingSchema = z.object({
  enabled: z.boolean().default(false),
  kind: z.enum(["frontend", "backend"]).default("frontend"),
  baseUrl: z.string().default(""),
  beforeMerge: z.boolean().default(true),
  afterMerge: z.boolean().default(true),
  smokeCommand: z.string().default(""),
  previewCheckName: z.string().trim().default(""),
  previewBot: z.string().trim().default(""),
  previewDomain: z.string().trim().default(""),
  devCommand: z.string().trim().default(""),
  needsLogin: z.boolean().default(true),
  notes: z.string().default(""),
  secrets: z.array(z.string()).default([]),
});

const repoSchema = z.object({
  name: z.string().regex(/^[\w][\w.-]*$/, "use letters, numbers, dots, dashes or underscores").refine((n) => n.toLowerCase() !== "out", "out is reserved"),
  github: z.string(),
  about: z.string().default(""),
  labels: z.array(z.string()).default([]),
  verify: z.array(z.string()).default([]),
  verifyTimeoutMinutes: z.number().positive().default(20),
  privatePackages: z.boolean().default(false),
  staging: repoStagingSchema.optional(),
});

const excludedRepoSchema = z.object({
  name: z.string(),
  labels: z.array(z.string()).default([]),
  reason: z.string(),
});

export const workerConfigSchema = z.object({
  guidelinesFile: z.string(),
  repoGuidelinesDir: z.string().default("guidelines"),
  git: z.object({ authorName: z.string(), authorEmail: z.string() }),
  repos: z.array(repoSchema),
  excludedRepos: z.array(excludedRepoSchema).default([]),
  myTicketRepos: z.array(z.string()).default([]),
});

export const EFFORT_LEVELS = ["auto", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export type ResolvedEffort = Exclude<EffortLevel, "auto">;
export const effortSchema = z.enum(EFFORT_LEVELS);

export const outboundModeSchema = z.enum(["auto", "approve"]);
export type OutboundMode = z.infer<typeof outboundModeSchema>;

export const outboundSchema = z
  .object({
    githubPrComment: outboundModeSchema.default("auto"),
    githubReviewReply: outboundModeSchema.default("auto"),
    linearComment: outboundModeSchema.default("auto"),
    linearQuestion: outboundModeSchema.default("auto"),
    linearStaging: outboundModeSchema.default("auto"),
    linearStatus: outboundModeSchema.default("auto"),
    slackNotify: outboundModeSchema.default("auto"),
  })
  .prefault({});

export type OutboundPolicy = z.infer<typeof outboundSchema>;
export type OutboundCategory = keyof OutboundPolicy;

export const notifyEventsSchema = z
  .object({
    opened: z.boolean().default(true),
    ready: z.boolean().default(true),
    question: z.boolean().default(true),
    failed: z.boolean().default(true),
    needsHelp: z.boolean().default(true),
    halted: z.boolean().default(true),
  })
  .prefault({});

export type NotifyEvents = z.infer<typeof notifyEventsSchema>;

export const rulesSchema = z.object({
  confirmed: z.boolean().default(false),
  tracker: z.string(),
  engine: z.string(),
  notifiers: z.array(z.string()).default([]),
  pick: z.object({
    team: z.string(),
    statuses: z.array(z.string()).min(1),
    assignee: z.string().nullable().default(null),
    requiredLabels: z.array(z.string()).default([]),
    skipLabels: z.array(z.string()).default([]),
    maxEstimate: z.number().nullable().default(null),
    allowNoEstimate: z.boolean().default(false),
    requireDescription: z.boolean().default(true),
    maxTicketsPerRun: z.number().int().positive().default(1),
  }),
  routing: z.object({ allowMultiRepo: z.boolean().default(false), autoRoute: z.boolean().default(true) }),
  statuses: z.object({ working: z.string(), done: z.string(), merged: z.string().nullable().default(null), deployed: z.string().nullable().default(null), handToCreator: z.boolean().default(true) }),
  limits: z.object({
    fixRounds: z.number().int().positive(),
    conflictRounds: z.number().int().min(0).default(5),
    costCapUsd: z.number().positive(),
    engineTimeoutMinutes: z.number().positive(),
    reviewWaitHours: z.number().positive(),
    stallMinutes: z.number().positive().default(10),
    verifyRetries: z.number().int().min(0).default(2),
    leaseMinutes: z.number().positive().default(15),
    maxAttempts: z.number().int().positive().default(3),
    maxQuestionRounds: z.number().int().min(0).default(3),
    keepLogsDays: z.number().int().positive().default(30),
    maxConcurrentRuns: z.number().int().min(1).max(10).default(2),
  }),
  guardrails: z
    .object({
      dailyCostCapUsd: z.number().positive().nullable().default(25),
      maxRunsPerDay: z.number().int().positive().nullable().default(10),
      haltAfterFailures: z.number().int().min(0).default(3),
      maxFilesChanged: z.number().int().positive().default(40),
      maxLinesChanged: z.number().int().positive().default(2000),
      blockedPaths: z.array(z.string()).default([".github/**", "**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/id_rsa*", ".husky/**"]),
      protectedBranches: z.array(z.string()).default(["main", "master", "dev"]),
      gates: z.boolean().default(true),
    })
    .prefault({}),
  pr: z.object({
    baseBranch: z.string(),
    draft: z.boolean().default(false),
    typeByLabel: z.record(z.string(), z.string()).default({}),
    defaultType: z.string(),
  }),
  review: z.object({ botLogins: z.array(z.string()).min(1), ignoreNonBlocking: z.boolean().default(true) }),
  watch: z.object({ pollSeconds: z.number().int().min(30).default(120) }).prefault({}),
  schedule: z
    .object({
      autoPick: z.boolean().nullable().default(null),
      intervalMinutes: z.number().int().min(1).max(1440).nullable().default(null),
      activeHours: z
        .string()
        .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/)
        .nullable()
        .default(null),
    })
    .prefault({}),
  maps: z
    .object({
      enabled: z.boolean().default(true),
      model: z.string().nullable().default(null),
      refreshCommits: z.number().int().positive().default(30),
      costCapUsd: z.number().positive().default(3),
    })
    .prefault({}),
  repoPicker: z
    .object({
      model: z.string().default("sonnet"),
    })
    .prefault({}),
  orchestrator: z
    .object({
      enabled: z.boolean().default(true),
      triageModel: z.string().default("haiku"),
      planModel: z.string().default("opus"),
      complexModel: z.string().default("fable"),
      executeModel: z.string().default("sonnet"),
      effort: effortSchema.default("auto"),
      triageEffort: effortSchema.default("auto"),
      planEffort: effortSchema.default("auto"),
      complexEffort: effortSchema.default("auto"),
      executeEffort: effortSchema.default("auto"),
      planBudgetShare: z.number().min(0.1).max(0.6).default(0.35),
      finalReviewEnabled: z.boolean().default(true),
      webSearchEnabled: z.boolean().default(true),
    })
    .prefault({}),
  staging: z
    .object({
      enabled: z.boolean().default(true),
      beforeMerge: z.boolean().default(true),
      afterMerge: z.boolean().default(true),
      postMergeCommentLinear: z.boolean().default(true),
      postMergeDelaySeconds: z.number().int().min(0).max(600).default(90),
      timeoutMinutes: z.number().positive().default(12),
      budgetUsd: z.number().positive().default(1.5),
    })
    .prefault({}),
  outbound: outboundSchema,
  notifyEvents: notifyEventsSchema,
  crossReview: z
    .object({
      enabled: z.boolean().default(false),
      reviewer: z.enum(["agy", "gemini"]).default("agy"),
      model: z.string().nullable().default(null),
      fixRounds: z.number().int().min(0).max(3).default(1),
      timeoutMinutes: z.number().positive().default(15),
      maxDiffChars: z.number().int().positive().default(100_000),
    })
    .prefault({}),
  supervisor: z
    .object({
      mode: z.enum(["off", "watch", "stop"]).default("stop"),
      checkSeconds: z.number().int().min(5).default(20),
      repeatWarn: z.number().int().min(2).default(3),
      repeatStop: z.number().int().min(3).default(5),
      cycleRepeats: z.number().int().min(2).default(3),
      callsWithoutEdit: z.number().int().positive().default(40),
      judge: z
        .object({
          enabled: z.boolean().default(true),
          model: z.string().default("haiku"),
          startAfterCalls: z.number().int().min(0).default(5),
          everyCalls: z.number().int().positive().default(10),
          everySeconds: z.number().int().min(10).default(20),
          maxPerRun: z.number().int().min(0).default(20),
          maxPerDay: z.number().int().min(0).default(250),
          minConfidence: z.number().min(0).max(1).default(0.9),
          budgetUsd: z.number().positive().default(0.25),
          timeoutSeconds: z.number().int().positive().default(120),
        })
        .prefault({}),
      review: z
        .object({
          enabled: z.boolean().default(true),
          model: z.string().default("sonnet"),
          maxPerDay: z.number().int().min(0).default(20),
          budgetUsd: z.number().positive().default(0.5),
          timeoutSeconds: z.number().int().positive().default(240),
          lookbackHours: z.number().int().min(0).default(24),
        })
        .prefault({}),
    })
    .prefault({}),
  engines: z
    .record(
      z.string(),
      z.object({
        model: z.string().nullable().default(null),
        fallbackModel: z.string().nullable().default(null),
        effort: effortSchema.default("auto"),
        bare: z.enum(["auto", "always", "never"]).default("auto"),
        allowedTools: z.array(z.string()).default([]),
        command: z.array(z.string()).default([]),
      }),
    )
    .default({}),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export type Rules = z.infer<typeof rulesSchema>;

function readConfig(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const example = basename(path).replace(/\.yml$/, ".example.yml");
    throw new Error(`${path} is missing. Copy ${example} to ${basename(path)} and edit it.`);
  }
}

function loadYaml<S extends z.ZodTypeAny>(path: string, schema: S): z.output<S> {
  return schema.parse(parse(readConfig(path)));
}

export function loadWorkerConfig(path: string): WorkerConfig {
  return loadYaml(path, workerConfigSchema);
}

export function loadRules(path: string): Rules {
  return loadYaml(path, rulesSchema);
}
