import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRules } from "../src/config.js";
import { ClaudeCodeEngine } from "../src/engine/claude-code.js";
import {
  buildTicketRoute,
  heuristicTicketComplexity,
  planToolsFor,
  mapsEffort,
  resolveExecutorAfterPlan,
  reviewEffort,
  routeFixWork,
  routeVerifyRetry,
  triageEffort,
  triageTicket,
} from "../src/orchestrator.js";
import { finalReviewSchema, planResultSchema } from "../src/result.js";
import { architectFixPrompt, finalReviewPrompt, fixPlanPrompt, fixPrompt, planPrompt } from "../src/prompts.js";
import { readModelSettings, saveModelSettings } from "../src/rules-file.js";
import { modelArgs } from "../src/supervisor/ask.js";
import type { Ticket } from "../src/types.js";
import type { NewWork } from "../src/watch-decision.js";

function sampleTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "t-1",
    identifier: "ENG-3000",
    title: "Fix checkout panel state",
    description: "Ensure the checkout panel updates when switching tabs.",
    status: "Todo",
    assigneeId: "me",
    owner: null,
    labels: ["foreman"],
    estimate: 2,
    url: "https://linear.app/issue/ENG-3000",
    ...overrides,
  };
}

function defaultRules() {
  return loadRules(resolve("test/fixtures/worker.rules.yml"));
}

describe("ClaudeCodeEngine model and effort flags", () => {
  it("applies per-task model, fallback, effort, and tools overrides", () => {
    const engine = new ClaudeCodeEngine({
      model: "sonnet",
      fallbackModel: null,
      effort: "auto",
      allowedTools: ["Read", "Edit", "Write", "Bash(npm:*)"],
      bare: "never",
    });

    const baseTask = {
      cwd: "/tmp/repo",
      outDir: "/tmp/out",
      prompt: "hi",
      guidelines: "rules",
      repoInstructions: "",
      budgetUsd: 2,
      timeoutMs: 60_000,
      stallMs: 10_000,
    };

    const defaultArgs = engine.args(baseTask, false);
    expect(defaultArgs).toContain("--model");
    expect(defaultArgs[defaultArgs.indexOf("--model") + 1]).toBe("sonnet");
    expect(defaultArgs).not.toContain("--effort");

    const planArgs = engine.args(
      { ...baseTask, model: "fable", fallbackModel: "opus", effort: "xhigh", allowedTools: ["Read", "Glob", "Write"] },
      false,
    );
    expect(planArgs[planArgs.indexOf("--model") + 1]).toBe("fable");
    expect(planArgs[planArgs.indexOf("--fallback-model") + 1]).toBe("opus");
    expect(planArgs[planArgs.indexOf("--effort") + 1]).toBe("xhigh");
    const toolsIdx = planArgs.indexOf("--allowedTools");
    expect(planArgs.slice(toolsIdx + 1)).toEqual(["Read", "Glob", "Write"]);
  });

  it("passes explicit engine effort setting and skips identical fallback model", () => {
    const engine = new ClaudeCodeEngine({
      model: "opus",
      fallbackModel: "opus",
      effort: "high",
      allowedTools: [],
      bare: "always",
    });
    const args = engine.args(
      { cwd: "/tmp/r", outDir: "/tmp/o", prompt: "p", guidelines: "g", repoInstructions: "", budgetUsd: 1, timeoutMs: 1000, stallMs: 1000 },
      true,
    );
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args).not.toContain("--fallback-model");
  });

  it("includes --effort in askModel args when provided", () => {
    const withEffort = modelArgs("haiku", 0.05, "sys", "low");
    expect(withEffort[withEffort.indexOf("--effort") + 1]).toBe("low");
    const withoutEffort = modelArgs("haiku", 0.05, "sys");
    expect(withoutEffort).not.toContain("--effort");
  });
});

describe("orchestrator triage and routing", () => {
  it("classifies simple, standard, and complex tickets from signals", () => {
    const simple = heuristicTicketComplexity(
      sampleTicket({ title: "Update tooltip wording", description: "Change button tooltip copy.", estimate: 1 }),
      [],
      1,
    );
    expect(simple.complexity).toBe("simple");

    const standard = heuristicTicketComplexity(sampleTicket({ estimate: 2 }), [], 1);
    expect(standard.complexity).toBe("standard");

    const multiRepo = heuristicTicketComplexity(sampleTicket({ estimate: 1 }), [], 2);
    expect(multiRepo.complexity).toBe("complex");
    expect(multiRepo.hardComplex).toBe(true);

    const raceBug = heuristicTicketComplexity(
      sampleTicket({ title: "Intermittent websocket reconnect race condition", estimate: 2 }),
      [],
      1,
    );
    expect(raceBug.complexity).toBe("complex");

    const retry = heuristicTicketComplexity(sampleTicket({ estimate: 1 }), [], 1, 2);
    expect(retry.complexity).toBe("complex");
    expect(retry.hardComplex).toBe(true);
  });

  it("uses triage model and refuses to downgrade hard-complex tickets", async () => {
    const rules = defaultRules();
    const res = await triageTicket(sampleTicket(), [], 2, rules, 1, async () => ({
      text: '{"complexity":"simple","reason":"looks small"}',
      costUsd: 0.01,
    }));
    expect(res.complexity).toBe("complex");
    expect(res.by).toBe("model");
    expect(res.costUsd).toBe(0.01);

    const fallback = await triageTicket(
      sampleTicket({ title: "Memory leak in audio buffer" }),
      [],
      1,
      rules,
      1,
      async () => {
        throw new Error("network error");
      },
    );
    expect(fallback.complexity).toBe("complex");
    expect(fallback.by).toBe("heuristic");
  });

  it("uses large models only for planning and keeps code execution on sonnet until 2+ failures", () => {
    const rules = defaultRules();
    const standardRoute = buildTicketRoute({ complexity: "standard", reason: "feature", by: "model", costUsd: 0.01 }, rules, 5, 1);
    expect(standardRoute.plan).toEqual({ model: "opus", fallbackModel: "sonnet", effort: "high" });
    expect(standardRoute.execute).toEqual({ model: "sonnet", fallbackModel: null, effort: "medium" });

    const complexAttempt1 = buildTicketRoute({ complexity: "complex", reason: "race condition", by: "model", costUsd: 0.01 }, rules, 5, 1);
    expect(complexAttempt1.plan).toEqual({ model: "fable", fallbackModel: "opus", effort: "xhigh" });
    expect(complexAttempt1.execute).toEqual({ model: "sonnet", fallbackModel: null, effort: "high" });

    const complexAttempt2 = buildTicketRoute({ complexity: "complex", reason: "retry 1", by: "model", costUsd: 0.01 }, rules, 5, 2);
    expect(complexAttempt2.execute.model).toBe("sonnet");

    const complexAttempt3 = buildTicketRoute({ complexity: "complex", reason: "retry 2", by: "model", costUsd: 0.01 }, rules, 5, 3);
    expect(complexAttempt3.execute.model).toBe("opus");

    const complexAttempt4 = buildTicketRoute({ complexity: "complex", reason: "retry 3", by: "model", costUsd: 0.01 }, rules, 5, 4);
    expect(complexAttempt4.execute.model).toBe("fable");

    const unclearPlan = planResultSchema.parse({ status: "ready", pathClear: false, executorModel: "opus" });
    expect(resolveExecutorAfterPlan(complexAttempt1, unclearPlan, rules).model).toBe("sonnet");
  });

  it("honors explicit effort override across phases", () => {
    const rules = defaultRules();
    rules.orchestrator.effort = "max";
    const route = buildTicketRoute({ complexity: "simple", reason: "copy", by: "heuristic", costUsd: 0 }, rules, 5);
    expect(route.plan.effort).toBe("max");
    expect(route.execute.effort).toBe("max");
  });

  it("never gives a thinking model low effort on Auto, and covers review, triage and maps", () => {
    const rules = defaultRules();
    const simple = buildTicketRoute({ complexity: "simple", reason: "copy", by: "heuristic", costUsd: 0 }, rules, 5);
    expect(simple.plan).toMatchObject({ model: "opus", effort: "medium" });
    expect(reviewEffort(rules, "simple")).toBe("medium");
    expect(reviewEffort(rules, "standard")).toBe("high");
    expect(reviewEffort(rules, "complex")).toBe("high");
    expect(triageEffort(rules)).toBe("low");
    expect(mapsEffort(rules)).toBe("medium");
  });

  it("uses each model's own effort before the shared default", () => {
    const rules = defaultRules();
    rules.orchestrator.effort = "medium";
    rules.orchestrator.planEffort = "max";
    rules.orchestrator.complexEffort = "low";
    rules.orchestrator.triageEffort = "high";
    const standard = buildTicketRoute({ complexity: "standard", reason: "x", by: "heuristic", costUsd: 0 }, rules, 5);
    expect(standard.plan.effort).toBe("max");
    expect(standard.execute.effort).toBe("medium");
    const complex = buildTicketRoute({ complexity: "complex", reason: "x", by: "heuristic", costUsd: 0 }, rules, 5);
    expect(complex.plan).toMatchObject({ model: "fable", effort: "low" });
    expect(reviewEffort(rules, "complex")).toBe("low");
    expect(reviewEffort(rules, "standard")).toBe("max");
    expect(triageEffort(rules)).toBe("high");
    rules.orchestrator.executeEffort = "xhigh";
    expect(buildTicketRoute({ complexity: "simple", reason: "x", by: "heuristic", costUsd: 0 }, rules, 5).execute.effort).toBe("xhigh");
    expect(routeVerifyRetry(rules, 3)).toMatchObject({ model: "fable", effort: "low" });
  });

  it("escalates verify retries and PR fix execution only after 2+ small-model failures", () => {
    const rules = defaultRules();
    expect(routeVerifyRetry(rules, 1)).toMatchObject({ model: "sonnet", effort: "high" });
    expect(routeVerifyRetry(rules, 2)).toMatchObject({ model: "opus", effort: "high" });
    expect(routeVerifyRetry(rules, 3)).toMatchObject({ model: "fable", effort: "high" });

    const thread = (id: string) => ({
      id,
      path: "a.ts",
      line: 10,
      body: "Fix edge case",
      url: "u",
      author: "github-actions",
      firstIsBot: true,
      createdAt: "",
      lastAuthor: "github-actions",
      lastBody: "Fix edge case",
      lastAt: "",
      lastIsBot: true,
    });

    const fiveCommentsWork: NewWork = {
      threads: [thread("t1"), thread("t2"), thread("t3"), thread("t4"), thread("t5")],
      comments: [],
      failed: [],
      conflictBase: null,
    };
    const round1Comments = routeFixWork(fiveCommentsWork, 1, rules);
    expect(round1Comments.usePlan).toBe(false);
    expect(round1Comments.approachAudit).toBe(false);
    expect(round1Comments.execute).toMatchObject({ model: "sonnet", effort: "medium" });

    const round2Comments = routeFixWork(fiveCommentsWork, 2, rules);
    expect(round2Comments.usePlan).toBe(true);
    expect(round2Comments.approachAudit).toBe(true);
    expect(round2Comments.plan).toMatchObject({ model: "opus", effort: "high" });
    expect(round2Comments.execute).toMatchObject({ model: "sonnet", effort: "medium" });

    const oneFileConflict: NewWork = { threads: [], comments: [], failed: [], conflictBase: "dev", conflictFiles: ["a.ts"] };
    const conflictFix = routeFixWork(oneFileConflict, 1, rules);
    expect(conflictFix.usePlan).toBe(true);
    expect(conflictFix.approachAudit).toBe(false);
    expect(conflictFix.plan).toMatchObject({ model: "opus", effort: "high" });
    expect(conflictFix.execute).toMatchObject({ model: "sonnet", effort: "medium" });

    const multiConflict: NewWork = { threads: [], comments: [], failed: [], conflictBase: "dev", conflictFiles: ["a.ts", "b.ts", "c.ts"] };
    const complexFix = routeFixWork(multiConflict, 1, rules);
    expect(complexFix.usePlan).toBe(true);
    expect(complexFix.plan).toMatchObject({ model: "fable", effort: "xhigh" });
    expect(complexFix.execute).toMatchObject({ model: "sonnet", effort: "high" });

    const round3Audit = routeFixWork(fiveCommentsWork, 3, rules, 0);
    expect(round3Audit.usePlan).toBe(true);
    expect(round3Audit.approachAudit).toBe(true);
    expect(round3Audit.plan).toMatchObject({ model: "fable", effort: "xhigh" });
    expect(round3Audit.execute).toMatchObject({ model: "sonnet", effort: "high" });

    const round3AfterTwoFailures = routeFixWork(fiveCommentsWork, 3, rules, 2);
    expect(round3AfterTwoFailures.usePlan).toBe(true);
    expect(round3AfterTwoFailures.approachAudit).toBe(true);
    expect(round3AfterTwoFailures.plan).toMatchObject({ model: "fable", effort: "xhigh" });
    expect(round3AfterTwoFailures.execute).toMatchObject({ model: "opus", effort: "high" });

    const auditPrompt = fixPlanPrompt("ENG-3111", fiveCommentsWork, "/tmp/plan.json", 3, {
      baseBranch: "dev",
      ticketTitle: "Paracetamol 1 g four times a day flagged too high",
      ticketDescription: "4 g/day should not be flagged too high",
      priorRounds: ["Round 1 (pushed): Updated prompt wording", "Round 2 (pushed): Added single-dose exception"],
      failedRounds: 0,
      approachAudit: true,
    });
    expect(auditPrompt).toContain("MANDATORY APPROACH AUDIT");
    expect(auditPrompt).toContain("<original_ticket id=\"ENG-3111\">");
    expect(auditPrompt).toContain("<prior_rounds count=\"2\">");
    expect(auditPrompt).toContain("git diff origin/dev...HEAD");

    const redesignPlan = planResultSchema.parse({
      status: "ready",
      understanding: "Stacked prompt clauses caused contradictory rules",
      rootCause: "Symptom patching on prompts/current.json",
      approachCheck: "Replace stacked exceptions with one concise invariant",
      approachVerdict: "redesign",
      approachAuditReason: "3 rounds piled contradictory clauses on the same line",
    });
    const execPrompt = fixPrompt("ENG-3111", fiveCommentsWork, "/tmp/result.json", 3, redesignPlan, {
      baseBranch: "dev",
      ticketTitle: "Paracetamol 1 g four times a day flagged too high",
      priorRounds: ["Round 1 (pushed): Updated prompt wording"],
      approachAudit: true,
    });
    expect(execPrompt).toContain("Approach audit verdict: REDESIGN");
    expect(execPrompt).toContain("Do NOT bolt another band-aid");
  });

  it("restricts planning tools to read-only inspection plus Write and optional web research", () => {
    const tools = planToolsFor(["Read", "Edit", "Write", "Glob", "Grep", "Bash(git diff:*)", "Bash(git commit:*)", "Bash(npm:*)"]);
    expect(tools).toEqual(["Read", "Write", "Glob", "Grep", "Bash(git diff:*)"]);
    expect(tools).not.toContain("Edit");
    expect(tools).not.toContain("Bash(npm:*)");
    expect(tools).not.toContain("Bash(git commit:*)");

    const withWeb = planToolsFor(["Read", "Edit", "Write", "Glob"], true);
    expect(withWeb).toContain("WebSearch");
    expect(withWeb).toContain("WebFetch");
    expect(withWeb).not.toContain("Edit");

    const sample = {
      id: "t-1",
      identifier: "ENG-1",
      title: "Fix discount boundary",
      description: "Orders over $100 get 10% off",
      status: "Todo",
      assigneeId: null,
      labels: [],
      estimate: 2,
      url: "",
    };
    const startPrompt = planPrompt(sample, [], "/tmp/plan.json", "dev", [], [], { webSearch: true });
    expect(startPrompt).toContain("TDD Verification Contract");
    expect(startPrompt).toContain("tddCases");
    expect(startPrompt).toContain("invariants");
    expect(startPrompt).toContain("WebSearch");

    const review = finalReviewSchema.parse({
      verdict: "redesign",
      summary: "Patched UI symptom instead of fixing normalizer",
      approachGood: false,
      tddVerified: false,
      issues: [{ file: "src/a.ts", line: 10, severity: "high", problem: "Symptom patch", fix: "Normalize at boundary" }],
    });
    const endPrompt = finalReviewPrompt(sample, "/tmp/final-review.json", "dev", [], undefined, "test failed before fix", true);
    expect(endPrompt).toContain("FINAL END-OF-RUN QUALITY & APPROACH GATE");
    expect(endPrompt).toContain("TDD & Test Integrity");
    expect(endPrompt).toContain("WebSearch");

    const fixText = architectFixPrompt("ENG-1", "redesign", review.summary, review.issues, "/tmp/result.json", "dev");
    expect(fixText).toContain("REDESIGN");
    expect(fixText).toContain("Normalize at boundary");
  });
});

describe("orchestrator and effort settings persistence", () => {
  it("reads defaults and persists effort and orchestrator model settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-orch-"));
    try {
      const rulesFile = join(dir, "worker.rules.yml");
      copyFileSync(resolve("test/fixtures/worker.rules.yml"), rulesFile);

      const initial = readModelSettings(rulesFile);
      expect(initial).toMatchObject({
        effort: "auto",
        orchestratorEnabled: true,
        orchestratorTriageModel: "haiku",
        orchestratorPlanModel: "opus",
        orchestratorComplexModel: "fable",
        orchestratorExecuteModel: "sonnet",
        orchestratorEffort: "auto",
        orchestratorTriageEffort: "auto",
        orchestratorPlanEffort: "auto",
        orchestratorComplexEffort: "auto",
        orchestratorExecuteEffort: "auto",
      });

      const saved = saveModelSettings(
        rulesFile,
        {
          ...initial,
          effort: "high",
          orchestratorEffort: "xhigh",
          orchestratorPlanModel: "fable",
          orchestratorPlanEffort: "high",
          orchestratorExecuteEffort: "medium",
        },
        initial.hash,
      );
      expect(saved).toMatchObject({
        effort: "high",
        orchestratorEffort: "xhigh",
        orchestratorPlanModel: "fable",
      });
      expect(readModelSettings(rulesFile)).toMatchObject({
        effort: "high",
        orchestratorEffort: "xhigh",
        orchestratorPlanModel: "fable",
        orchestratorPlanEffort: "high",
        orchestratorExecuteEffort: "medium",
        orchestratorComplexEffort: "auto",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
