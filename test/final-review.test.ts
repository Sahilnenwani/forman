import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditBlocks, auditOf, auditSection, issuesToFix, mergeReviews, needsFix, unreadFiles } from "../src/audit.js";
import { latestAudit } from "../src/audit-store.js";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import type { EngineTask } from "../src/engine/engine.js";
import { Git } from "../src/git.js";
import { Notify } from "../src/notifier/registry.js";
import { finalReviewSchema } from "../src/result.js";
import { runTicket } from "../src/runner.js";
import type { Ticket } from "../src/types.js";
import { watchAll } from "../src/watcher.js";
import { botReview, FakeEngine, FakeGitHub, FakeTracker, git, writeResult } from "./fakes.js";

vi.mock("../src/orchestrator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/orchestrator.js")>();
  const offline = async (): Promise<never> => {
    throw new Error("offline");
  };
  return { ...actual, routeTicketWork: (...args: Parameters<typeof actual.routeTicketWork>) => actual.routeTicketWork(args[0], args[1], args[2], args[3], args[4], offline) };
});

const review = (over: object = {}) => finalReviewSchema.parse({ verdict: "approve", ...over });
const high = { file: "a.txt", line: 1, severity: "high", problem: "Drops the note", fix: "Keep it" };
const notMet = { text: "Shows after a drop", status: "not_met", evidence: "no code path" };

describe("final review rules", () => {
  it("finds changed files the reviewer did not read, without lockfiles or path tricks", () => {
    const changed = ["src/a.ts", "src/b.ts", "web/yarn.lock", "src/index.ts", "index.ts"];
    expect(unreadFiles(changed, ["./src/a.ts", "/work/repo/src/index.ts", "b.ts"])).toEqual(["src/b.ts"]);
    expect(unreadFiles(["index.ts"], ["src/index.ts"])).toEqual(["index.ts"]);
  });

  it("treats a requirement that is not met as work even when the verdict is approve", () => {
    expect(needsFix(review())).toBe(false);
    expect(needsFix(review({ issues: [{ ...high, severity: "medium" }] }))).toBe(false);
    const missed = review({ requirements: [notMet] });
    expect(needsFix(missed)).toBe(true);
    expect(issuesToFix(missed)[0]?.problem).toContain("Shows after a drop");
    const audit = auditOf(missed, []);
    expect(auditBlocks(audit)).toBe(true);
    expect(auditSection(audit).match(/Shows after a drop/g)).toHaveLength(1);
  });

  it("keeps the worst verdict and risk when a second pass reads the rest", () => {
    const merged = mergeReviews(review({ risk: "low", reviewedFiles: ["a"] }), review({ verdict: "revise", risk: "high", riskReason: "data", issues: [high], reviewedFiles: ["b"] }));
    expect(merged).toMatchObject({ verdict: "revise", risk: "high", riskReason: "data", reviewedFiles: ["a", "b"] });
    expect(merged.issues).toHaveLength(1);
  });

  it("accepts an old style reply and says nothing on the PR when there is nothing to say", () => {
    expect(auditSection(auditOf(review(), []))).toBe("");
  });
});

const ticket: Ticket = {
  id: "t1", identifier: "ENG-77", title: "Show summary after a drop", description: "Do it",
  status: "Todo", assigneeId: "me", labels: ["foreman", "ShopCore", "Bug"], estimate: 2, url: "https://linear/ENG-77",
};
let root: string;
let github: FakeGitHub;
let phases: string[];

function makeRemote(): string {
  const dir = mkdtempSync(join(tmpdir(), "tw-audit-"));
  const remote = join(dir, "Acme-Inc", "shop-core.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "--bare", "-b", "dev");
  const seed = join(dir, "seed");
  mkdirSync(seed);
  git(seed, "init", "-b", "dev");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "init");
  git(seed, "push", remote, "dev");
  return dir;
}

function context(engine: FakeEngine): Context {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  const tracker = new FakeTracker([ticket]);
  return {
    config: loadWorkerConfig(resolve("test/fixtures/worker.config.yml")),
    rules: { ...rules, notifiers: [], maps: { ...rules.maps, enabled: false } },
    tracker,
    github,
    git: new Git("unused", { authorName: "foreman", authorEmail: "tw@x" }, `file://${root}`),
    engine,
    notify: new Notify([], tracker),
    baseDir: mkdtempSync(join(tmpdir(), "tw-audit-base-")),
    runId: "run1",
  };
}

type Reply = object | "crash";

function scripted(replies: Record<string, Reply>, costUsd = 0.1): FakeEngine {
  return new FakeEngine((task: EngineTask) => {
    const phase = task.phase ?? "execute";
    phases.push(phase);
    if (phase === "plan") throw new Error("no plan");
    if (phase.startsWith("final-review")) {
      const reply = replies[phase] ?? { verdict: "approve", reviewedFiles: ["a.txt"] };
      if (reply === "crash") throw new Error("reviewer crashed");
      const file = phase === "final-review-gaps" ? "final-review-gaps.json" : "final-review.json";
      writeFileSync(join(task.outDir, file), JSON.stringify(reply));
      writeFileSync(join(task.cwd, "a.txt"), "reviewer must not edit\n");
      return;
    }
    writeFileSync(join(task.cwd, "a.txt"), `${phase}\n`);
    writeResult(task, { status: "done", summary: "Show summary after a drop.", scope: "checkout", why: "w", changes: ["c"], tests: ["t"], tddRedObserved: "failed first" });
  }, "claude-code", costUsd);
}

const run = async (replies: Record<string, Reply>, costUsd?: number) => {
  await runTicket(context(scripted(replies, costUsd)), ticket, ["shop-core"]);
  return github.pulls[0]!;
};
const reviewPhases = () => phases.filter((p) => p.startsWith("final-review") || p === "architect-fix");

beforeEach(() => {
  root = makeRemote();
  github = new FakeGitHub();
  phases = [];
});

describe("final review in a run", () => {
  it("records a clean review, lists the requirements on the PR and opens it ready", async () => {
    const pull = await run({ "final-review": { verdict: "approve", risk: "low", reviewedFiles: ["a.txt"], requirements: [{ text: "Shows after a drop", status: "met", evidence: "a.test.ts" }] } });
    expect(reviewPhases()).toEqual(["final-review"]);
    expect(pull.draft).toBe(false);
    expect(pull.body).toContain("**Met**: Shows after a drop (a.test.ts)");
    expect(latestAudit("ENG-77")).toMatchObject({ status: "done", verdict: "approve", unread: [], changedAfter: false });
    expect(git(join(root, "Acme-Inc", "shop-core.git"), "show", `${pull.headRef}:a.txt`)).not.toContain("reviewer");
  });

  it("sends the reviewer back once for a file it did not read, then names it on the PR", async () => {
    const pull = await run({ "final-review": { verdict: "approve" }, "final-review-gaps": { verdict: "approve" } });
    expect(reviewPhases()).toEqual(["final-review", "final-review-gaps"]);
    expect(pull.body).toContain("Not covered by the review");
    expect(pull.body).toContain("`a.txt`");
    expect(pull.draft).toBe(false);
  });

  it("fixes a missed requirement and reviews the fix once", async () => {
    const pull = await run({ "final-review": { verdict: "approve", reviewedFiles: ["a.txt"], requirements: [notMet] } });
    expect(reviewPhases()).toEqual(["final-review", "architect-fix", "final-review-recheck"]);
    expect(pull.draft).toBe(false);
    expect(latestAudit("ENG-77")?.openIssues).toEqual([]);
  });

  it("holds the PR as a draft when the fix did not settle a serious point, even once CI is clean", async () => {
    const bad = { verdict: "revise", reviewedFiles: ["a.txt"], issues: [high] };
    const engine = scripted({ "final-review": bad, "final-review-recheck": bad });
    const ctx = context(engine);
    await runTicket(ctx, ticket, ["shop-core"]);
    const pull = github.pulls[0]!;
    expect(reviewPhases()).toEqual(["final-review", "architect-fix", "final-review-recheck"]);
    expect(pull.draft).toBe(true);
    expect(pull.body).toContain("(high) `a.txt:1`: Drops the note");
    pull.headSha = git(join(root, "Acme-Inc", "shop-core.git"), "rev-parse", pull.headRef);
    github.reviewList = [botReview(pull.headSha)];
    github.mergeState = { id: "PR_1", state: "OPEN", draft: true, mergeState: "CLEAN", reviewDecision: "", changesBy: [] };
    await watchAll(ctx);
    expect(github.readyPulls).toEqual([]);
  });

  it("says the fix was not reviewed again when the second review crashes", async () => {
    const pull = await run({ "final-review": { verdict: "revise", reviewedFiles: ["a.txt"], issues: [high] }, "final-review-recheck": "crash" });
    expect(pull.draft).toBe(false);
    expect(pull.body).toContain("Code changed after this review");
    expect(latestAudit("ENG-77")).toMatchObject({ status: "done", changedAfter: true, openIssues: [] });
  });

  it("does not pass a crashed review off as a clean one", async () => {
    const pull = await run({ "final-review": "crash" });
    expect(pull.body).toContain("The final review did not finish");
    expect(latestAudit("ENG-77")).toMatchObject({ status: "failed", verdict: null });
  });

  it("records a review skipped for lack of budget", async () => {
    await run({}, 4.8);
    expect(reviewPhases()).toEqual([]);
    expect(latestAudit("ENG-77")?.status).toBe("skipped");
  });
});
