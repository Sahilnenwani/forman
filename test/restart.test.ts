import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { requestStop, resume } from "../src/control.js";
import type { EngineTask } from "../src/engine/engine.js";
import { Git } from "../src/git.js";
import { Notify } from "../src/notifier/registry.js";
import { currentRun } from "../src/run-context.js";
import { runTicket } from "../src/runner.js";
import { loadRuns, stopWithNote } from "../src/runs.js";
import { runStagingVerification } from "../src/staging.js";
import { createStagingCheck, finishStagingCheck } from "../src/staging-store.js";
import type { Ticket } from "../src/types.js";
import { watchAll } from "../src/watcher.js";
import { botReview, FakeEngine, FakeGitHub, FakeTracker, git, reviewThread, writeResult } from "./fakes.js";

vi.mock("../src/orchestrator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/orchestrator.js")>();
  const offline = async (): Promise<never> => {
    throw new Error("offline");
  };
  return { ...actual, routeTicketWork: (...args: Parameters<typeof actual.routeTicketWork>) => actual.routeTicketWork(args[0], args[1], args[2], args[3], args[4], offline) };
});

vi.mock("../src/staging.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/staging.js")>()),
  runStagingVerification: vi.fn(),
}));

const ticket: Ticket = {
  id: "t1", identifier: "ENG-88", title: "Show summary after a drop", description: "Do it",
  status: "Todo", assigneeId: "me", labels: ["foreman", "ShopCore", "Bug"], estimate: 2, url: "https://linear/ENG-88",
};
const approve = { verdict: "approve", reviewedFiles: ["a.txt", "b.txt"] };
const serious = { verdict: "revise", reviewedFiles: ["a.txt", "b.txt"], issues: [{ file: "a.txt", line: 1, severity: "high", problem: "Drops the note", fix: "Keep it" }] };

type Step = object | "crash" | ((task: EngineTask) => void);

let root: string;
let github: FakeGitHub;
let phases: string[];
let builds: number;
let fixes: number;
let script: Record<string, Step>;

function makeRemote(): string {
  const dir = mkdtempSync(join(tmpdir(), "tw-restart-"));
  const remote = join(dir, "Acme-Inc", "shop-core.git");
  const seed = join(dir, "seed");
  mkdirSync(remote, { recursive: true });
  mkdirSync(seed);
  git(remote, "init", "--bare", "-b", "dev");
  git(seed, "init", "-b", "dev");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "init");
  git(seed, "push", remote, "dev");
  return dir;
}

function build(task: EngineTask): void {
  builds += 1;
  writeFileSync(join(task.cwd, "a.txt"), `build ${builds}\n`);
  writeFileSync(join(task.cwd, "b.txt"), `helper ${builds}\n`);
  writeResult(task, { status: "done", summary: "Show summary after a drop.", scope: "checkout", why: "w", changes: [`Built version ${builds}`], tests: ["t"], tddRedObserved: "failed first" });
}

function patch(task: EngineTask): void {
  fixes += 1;
  writeFileSync(join(task.cwd, "a.txt"), `patch ${fixes}\n`);
  writeResult(task, { status: "done", fixed: [`patch ${fixes}`], skipped: [], tests: ["t"] });
}

function reviewReply(task: EngineTask, phase: string): void {
  const step = script[phase] ?? approve;
  if (step === "crash") throw new Error("ran out of budget");
  writeFileSync(join(task.outDir, phase === "final-review-gaps" ? "final-review-gaps.json" : "final-review.json"), JSON.stringify(step));
}

function act(task: EngineTask): void {
  const phase = task.phase ?? "execute";
  phases.push(phase);
  const step = script[phase];
  if (typeof step === "function") return step(task);
  if (phase.startsWith("final-review")) return reviewReply(task, phase);
  if (step === "crash") throw new Error("ran out of budget");
  if (phase === "plan" || phase === "fix-audit") return writeFileSync(join(task.outDir, "plan.json"), JSON.stringify(step ?? { status: "ready", approachVerdict: "keep" }));
  if (phase === "fix-execute") return patch(task);
  build(task);
}

function context(): Context {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  const tracker = new FakeTracker([ticket]);
  return {
    config: loadWorkerConfig(resolve("test/fixtures/worker.config.yml")),
    rules: { ...rules, notifiers: [], maps: { ...rules.maps, enabled: false }, limits: { ...rules.limits, fixRounds: 6, costCapUsd: 50 } },
    tracker,
    github,
    git: new Git("unused", { authorName: "foreman", authorEmail: "tw@x" }, `file://${root}`),
    engine: new FakeEngine(act, "claude-code", 0.01),
    notify: new Notify([], tracker),
    baseDir: mkdtempSync(join(tmpdir(), "tw-restart-base-")),
    runId: "run1",
  };
}

const remote = () => join(root, "Acme-Inc", "shop-core.git");
const lastComment = () => github.commentsPosted.at(-1) ?? "";
const file = (name: string) => git(remote(), "show", `${github.pulls[0]!.headRef}:${name}`);
const subjects = () => git(remote(), "log", "--format=%s", github.pulls[0]!.headRef).split("\n");

function botsReadHead(): void {
  const pull = github.pulls[0]!;
  pull.headSha = git(remote(), "rev-parse", pull.headRef);
  github.reviewList = [botReview(pull.headSha)];
}

async function pass(ctx: Context): Promise<string[]> {
  botsReadHead();
  phases = [];
  await watchAll(ctx);
  return phases;
}

let found = 0;

async function findingRound(ctx: Context, path = "a.txt"): Promise<string[]> {
  found += 1;
  const at = new Date(Date.now() + found * 1000).toISOString();
  github.threads = [{ ...reviewThread(`Still wrong ${found}`, at, `T_${found}`), path }];
  const ran = await pass(ctx);
  github.threads = [];
  return ran;
}

function optionalRemark(): void {
  github.threads = [reviewThread("**Suggestion (not blocking):** left and right become one", new Date(Date.now() - 1000).toISOString())];
}

function stagedContext(stop: (run: string) => void): Context {
  vi.mocked(runStagingVerification).mockImplementation(async (_ctx, opts) => {
    writeFileSync(join(opts.ws.repoDir, "shots.spec.ts"), "for screenshots\n");
    const run = currentRun()!;
    stop(run.id);
    const check = createStagingCheck({ ticket: ticket.identifier, run: run.id, pr: null, repo: opts.repo.name, phase: opts.phase, targetUrl: "local" });
    return finishStagingCheck(check.id, { status: "failed", summary: "stopped", details: { checks: [], consoleErrors: [], networkErrors: [] }, screenshots: [], costUsd: 0.2 })!;
  });
  const ctx = context();
  const staging = ctx.config.repos.find((r) => r.staging)!.staging;
  return { ...ctx, config: { ...ctx.config, repos: ctx.config.repos.map((r) => (r.name === "shop-core" ? { ...r, staging } : r)) } };
}

async function opened(): Promise<Context> {
  const ctx = context();
  await runTicket(ctx, ticket, ["shop-core"]);
  return ctx;
}

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  root = makeRemote();
  github = new FakeGitHub();
  phases = [];
  builds = 0;
  fixes = 0;
  script = {};
});

describe("before a pull request is called ready", () => {
  it("lets its own reviewer judge optional remarks instead of patching them", async () => {
    const ctx = await opened();
    optionalRemark();
    expect(await pass(ctx)).toEqual(["final-review"]);
    expect(lastComment()).toContain("Nothing left to fix");
    expect(lastComment()).toContain("Optional remarks checked against the code: 1");
    await pass(ctx);
    expect(lastComment()).toContain("notified=ready");
  });

  it("reads the whole change when the first review never finished, and fixes what it finds", async () => {
    script = { "final-review": "crash" };
    const ctx = await opened();
    expect(github.pulls[0]!.body).toContain("The final review did not finish");
    script = { "final-review": serious };
    expect(await pass(ctx)).toEqual(["final-review", "architect-fix", "final-review-recheck"]);
    expect(file("a.txt")).toBe("build 2");
    expect(github.pulls[0]!.body).not.toContain("did not finish");
    expect(github.commentsPosted.join("\n")).not.toContain("notified=ready");
    await pass(ctx);
    expect(lastComment()).toContain("notified=ready");
  });

  it("asks a person when the review cannot finish twice, and goes on only after a person replies", async () => {
    script = { "final-review": "crash" };
    const ctx = await opened();
    await pass(ctx);
    expect(lastComment()).toContain("It is tried once more");
    await pass(ctx);
    expect(lastComment()).toContain("this needs a decision from a person");
    const asked = github.commentsPosted.length;
    script = {};
    expect(await pass(ctx)).toEqual([]);
    expect(github.commentsPosted).toHaveLength(asked);
    github.people = [{ body: "Try the review again", login: "maya", isBot: false, createdAt: new Date(Date.now() + 60_000).toISOString(), url: "c" }];
    expect((await pass(ctx)).length).toBeGreaterThan(0);
  });

  it("reads the change again after a fix round pushed code", async () => {
    const ctx = await opened();
    expect(await findingRound(ctx)).toEqual(["fix-execute"]);
    expect(await pass(ctx)).toEqual(["final-review"]);
    await pass(ctx);
    expect(lastComment()).toContain("notified=ready");
  });
});

describe("starting over", () => {
  it("rebuilds from the ticket when fixes break the same file twice, and asks a person if it happens again", async () => {
    const ctx = await opened();
    await findingRound(ctx);
    expect(await findingRound(ctx)).toEqual(["fix-audit", "fix-execute"]);
    expect(await findingRound(ctx)).not.toContain("fix-execute");
    expect(lastComment()).toContain("Started over in");
    expect(file("a.txt")).toBe("build 2");
    expect(file("b.txt")).toBe("helper 2");
    expect(subjects()).toContain("fix: address review findings round 2 (ENG-88)");
    expect(github.pulls[0]!.body).toContain("Built version 2");
    for (let i = 0; i < 3; i += 1) await findingRound(ctx);
    expect(lastComment()).toContain("this needs a decision from a person");
    expect(lastComment()).toContain("already started over once");
    expect(builds).toBe(2);
  });

  it("does not count findings in code that no fix round wrote", async () => {
    const ctx = await opened();
    for (let i = 0; i < 4; i += 1) await findingRound(ctx, "b.txt");
    expect(fixes).toBe(4);
    expect(builds).toBe(1);
  });

  it("asks instead of dropping a commit someone else made", async () => {
    const ctx = await opened();
    await findingRound(ctx);
    const clone = join(root, "maya");
    git(root, "clone", "-b", github.pulls[0]!.headRef, remote(), clone);
    writeFileSync(join(clone, "c.txt"), "mine\n");
    git(clone, "add", ".");
    git(clone, "commit", "-m", "Add my own case");
    git(clone, "push");
    await findingRound(ctx);
    await findingRound(ctx);
    expect(lastComment()).toContain("Add my own case");
    expect(file("c.txt")).toBe("mine");
    expect(builds).toBe(1);
  });

  it("never patches when the approach check could not finish, and rebuilds when it says the design is wrong", async () => {
    const ctx = await opened();
    await findingRound(ctx);
    script = { "fix-audit": "crash" };
    expect(await findingRound(ctx)).not.toContain("fix-execute");
    expect(lastComment()).toContain("the approach check did not finish");
    script = { "fix-audit": { status: "ready", approachVerdict: "redesign", approachAuditReason: "Match on the code, not on the words" } };
    expect(await findingRound(ctx)).not.toContain("fix-execute");
    expect(lastComment()).toContain("Started over in");
    expect(lastComment()).toContain("What had to be different: Match on the code, not on the words");
    expect(fixes).toBe(1);
  });

  it("throws the work away once when the supervisor stops a run on the wrong path", async () => {
    let stops = 0;
    script = {
      execute: (task) => {
        build(task);
        if (stops > 0) return;
        stops += 1;
        writeFileSync(join(task.cwd, "wrong.txt"), "wrong path\n");
        stopWithNote(currentRun()!.id, "it is editing the wrong screen", true);
      },
    };
    await opened();
    expect(builds).toBe(2);
    expect(file("a.txt")).toBe("build 2");
    expect(git(remote(), "ls-tree", "--name-only", github.pulls[0]!.headRef)).not.toContain("wrong.txt");
    expect(loadRuns()[0]?.status).toBe("review");
  });

  it("keeps the finished work when the supervisor stops only the staging test", async () => {
    await runTicket(stagedContext((run) => stopWithNote(run, "it added a file for screenshots")), ticket, ["shop-core"]);
    expect(builds).toBe(1);
    expect(file("a.txt")).toBe("build 1");
    expect(git(remote(), "ls-tree", "--name-only", github.pulls[0]!.headRef)).not.toContain("shots.spec.ts");
    expect(github.pulls[0]!.body).toContain("this change was not checked on staging");
    expect(phases).not.toContain("staging-fix");
    expect(loadRuns()[0]?.status).toBe("review");
  });

  it("ends the run when a person stops it during the staging test", async () => {
    await runTicket(stagedContext((run) => {
      requestStop(run);
      stopWithNote(run, "it added a file for screenshots");
    }), ticket, ["shop-core"]);
    expect(github.pulls).toHaveLength(0);
    expect(loadRuns()[0]?.status).toBe("stopped");
    resume();
  });
});
