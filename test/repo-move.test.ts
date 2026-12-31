import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createChatControl } from "../src/chat.js";
import { listChatMessages } from "../src/chat-store.js";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import type { EngineTask } from "../src/engine/engine.js";
import { Git } from "../src/git.js";
import { manualStart } from "../src/manual.js";
import { Notify } from "../src/notifier/registry.js";
import { answerQuestion, openQuestions } from "../src/questions.js";
import { findRun, loadRuns } from "../src/runs.js";
import { runTicket } from "../src/runner.js";
import type { Ticket } from "../src/types.js";
import { FakeEngine, FakeGitHub, FakeTracker, git, writeResult } from "./fakes.js";

const CORE = "shop-core";
const CHECKS = "shop-checks";
const STREAM = "shop-stream";
const DASHBOARD = "dashboard-service";
const MINE = [CORE, CHECKS, STREAM];
const FOUND = "The total is built in the export job.";

const ticket: Ticket = {
  id: "t1", identifier: "SHOP-7", title: "Fix the total", description: "Do it", status: "Todo", assigneeId: "me", labels: ["foreman", "Bug"], estimate: 1, url: "https://linear/SHOP-7",
};

let root: string;
let tracker: FakeTracker;
let github: FakeGitHub;

function addRemote(repo: string): void {
  const remote = join(root, "Acme-Inc", `${repo}.git`);
  const seed = join(root, `seed-${repo}`);
  mkdirSync(remote, { recursive: true });
  mkdirSync(seed);
  git(remote, "init", "--bare", "-b", "dev");
  git(seed, "init", "-b", "dev");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "init");
  git(seed, "push", remote, "dev");
}

function context(act: (task: EngineTask) => void, myTicketRepos = MINE): Context {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  return {
    config: { ...loadWorkerConfig(resolve("test/fixtures/worker.config.yml")), myTicketRepos },
    rules: { ...rules, notifiers: [], maps: { ...rules.maps, enabled: false } },
    tracker,
    github,
    git: new Git("unused", { authorName: "foreman", authorEmail: "tw@x" }, `file://${root}`),
    engine: new FakeEngine(act),
    notify: new Notify([], tracker),
    baseDir: mkdtempSync(join(tmpdir(), "tw-base-")),
    runId: "run1",
  };
}

function moveTo(targetRepos: string[], switchNote: object | null = null) {
  return (task: EngineTask) => writeResult(task, { status: "switch_repo", targetRepos, switchNote, understanding: FOUND });
}

function fix(task: EngineTask): void {
  writeFileSync(join(task.cwd, "a.txt"), "two\n");
  writeResult(task, { status: "done", summary: "fix the total", why: "Wrong total", changes: ["Total is right"], tests: ["passed"] });
}

function inTurn(...steps: ((task: EngineTask) => void)[]): (task: EngineTask) => void {
  let n = 0;
  return (task) => steps[Math.min(n++, steps.length - 1)]!(task);
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
}

function lastRun() {
  return loadRuns().at(-1)!;
}

function onlyQuestion() {
  expect(openQuestions()).toHaveLength(1);
  return openQuestions()[0]!;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tw-remote-"));
  [CORE, CHECKS, STREAM, DASHBOARD].forEach(addRemote);
  tracker = new FakeTracker([ticket]);
  github = new FakeGitHub();
});

describe("when the fix belongs in another repo", () => {
  it("asks who should do it when the repo is somebody else's, and names who works there", async () => {
    github.authors["Acme-Inc/dashboard-service"] = ["Sam Lee", "Ana Cruz", "Maya"];
    await runTicket(context(moveTo([DASHBOARD], { small: true, comment: "Please round the export total." })), ticket, [CORE]);
    const q = onlyQuestion();
    expect(lastRun().status).toBe("question");
    expect(github.pulls).toHaveLength(0);
    expect(q.kind).toBe("approval");
    expect(q.text).toContain("The fix belongs in dashboard-service, which is not one of your repos.");
    expect(q.text).toContain("Assign this ticket to the person who owns it (recent changes there are by Sam Lee and Ana Cruz).");
    expect(q.text).toContain("It looks like a small change, so you can also approve and I do it in dashboard-service.");
    expect(q.text).toContain(FOUND);
    expect(q.service).toEqual({ name: DASHBOARD, repo: "Acme-Inc/dashboard-service", comment: "Please round the export total.", move: { repos: ["Acme-Inc/dashboard-service"], small: true, yours: false } });
    expect(tracker.posted.at(-1)).toContain("which is not one of your repos");
  });

  it("does not call the change small when the agent did not say so", async () => {
    await runTicket(context(moveTo([DASHBOARD])), ticket, [CORE]);
    const { text, service } = onlyQuestion();
    expect(text).not.toContain("small change");
    expect(text).toContain("If you want me to do it in dashboard-service instead, approve.");
    expect(service?.comment).toBe(FOUND);
  });

  it("moves once by itself between your own repos, then asks before a second move", async () => {
    await runTicket(context(inTurn(moveTo([CHECKS]), moveTo([STREAM]))), ticket, [CORE]);
    const q = onlyQuestion();
    expect(lastRun()).toMatchObject({ status: "question", repo: "Acme-Inc/shop-checks" });
    expect(q.text).toContain("The fix belongs in shop-stream, and I already checked shop-core and shop-checks. Should I continue in shop-stream?");
    expect(q.service?.move).toEqual({ repos: ["Acme-Inc/shop-stream"], small: false, yours: true });
  });

  it("asks when the second repo is somebody else's, as in the run that was marked failed", async () => {
    await runTicket(context(inTurn(moveTo([CHECKS]), moveTo([DASHBOARD], { small: true, comment: "" }))), ticket, [CORE]);
    expect(lastRun().status).toBe("question");
    expect(onlyQuestion().service?.move).toMatchObject({ yours: false, small: true });
  });

  it("asks about a repo Foreman does not know, and when no repo is named", async () => {
    await runTicket(context(moveTo(["acme/pricing"])), ticket, [CORE]);
    const unknown = onlyQuestion();
    expect(unknown.text).toContain("The fix belongs in pricing, which is not one of your repos.");
    expect(unknown.service?.move).toEqual({ repos: ["acme/pricing"], small: false, yours: false });

    answerQuestion(unknown.id, { answer: "", decision: "reject", by: "dashboard", via: "dashboard" });
    const other = { ...ticket, id: "t2", identifier: "SHOP-8", url: "https://linear/SHOP-8" };
    tracker = new FakeTracker([other]);
    await runTicket(context(moveTo([])), other, [CORE]);
    expect(onlyQuestion()).toMatchObject({ service: null });
    expect(onlyQuestion().text).toContain("I could not tell which repo it belongs in");
  });

  it("still fails when the agent asks to move to the repo it is already in", async () => {
    await runTicket(context(moveTo([CORE])), ticket, [CORE]);
    expect(openQuestions()).toHaveLength(0);
    expect(lastRun().status).toBe("failed");
  });

  it("treats every configured repo as yours when myTicketRepos is empty", async () => {
    await runTicket(context(inTurn(moveTo([DASHBOARD]), fix), []), ticket, [CORE]);
    expect(openQuestions()).toHaveLength(0);
    expect(github.pulls[0]?.repo).toBe("Acme-Inc/dashboard-service");
  });
});

describe("after you answered", () => {
  async function asked(repo = DASHBOARD): Promise<{ id: string; run: string }> {
    await runTicket(context(moveTo([repo])), ticket, [CORE]);
    const q = onlyQuestion();
    tracker.advance(5 * 60 * 1000);
    return { id: q.id, run: q.run! };
  }

  it("does not ask again about a move you approved", async () => {
    const { id } = await asked();
    answerQuestion(id, { answer: "", decision: "approve", by: "dashboard", via: "dashboard", posted: true });
    await runTicket(context(inTurn(moveTo([DASHBOARD]), fix)), ticket, [CORE]);
    expect(openQuestions()).toHaveLength(0);
    expect(github.pulls.map((p) => p.repo)).toEqual(["Acme-Inc/dashboard-service"]);
  });

  it("asks again when you only replied to keep working here", async () => {
    const { id } = await asked();
    answerQuestion(id, { answer: "Look again here", decision: null, by: "dashboard", via: "dashboard", posted: true });
    await runTicket(context(moveTo([DASHBOARD])), ticket, [CORE]);
    expect(onlyQuestion().service?.move?.repos).toEqual(["Acme-Inc/dashboard-service"]);
  });

  it("moves the run to the agreed repo after a reply on Linear", async () => {
    const { id, run } = await asked();
    answerQuestion(id, { answer: "yes please", decision: null, by: "linear", via: "linear" });
    const ctx = context(fix);
    await manualStart(() => ctx).resumeQuestion!(run, "Answer: yes please");
    await until(() => github.pulls.length === 1 && loadRuns().every((r) => r.status !== "running"));
    expect(github.pulls[0]?.repo).toBe("Acme-Inc/dashboard-service");
    const [prompt] = (ctx.engine as FakeEngine).prompts;
    expect(prompt).toContain("yes please");
    expect(prompt).toContain('return status "blocked" with that reason');
  });

  it("never opens a repo that is not configured because of a Linear reply", async () => {
    const { id, run } = await asked("acme/pricing");
    answerQuestion(id, { answer: "yes please", decision: null, by: "linear", via: "linear" });
    const ctx = context(fix);
    await manualStart(() => ctx).resumeQuestion!(run, "Answer: yes please");
    await until(() => github.pulls.length === 1 && loadRuns().every((r) => r.status !== "running"));
    expect(findRun(run)?.repo).toBe("Acme-Inc/shop-core");
    expect(github.pulls[0]?.repo).toBe("Acme-Inc/shop-core");
  });
});

describe("a rework from the chat", () => {
  function chatMove(targetRepos: string[]) {
    return (task: EngineTask) => writeFileSync(join(task.outDir, "chat-rework-result.json"), JSON.stringify({ status: "switch_repo", targetRepos, reply: FOUND }));
  }

  async function rework(act: (task: EngineTask) => void): Promise<{ reply: string; calls: number }> {
    const ctx = context(act);
    await createChatControl(() => ctx).send("SHOP-7", { mode: "rework", message: "In shop-core, fix the total" });
    await until(() => loadRuns().some((r) => r.kind === "chat" && r.status !== "running"));
    const reply = listChatMessages("SHOP-7").filter((m) => m.role === "assistant").at(-1)?.text ?? "";
    return { reply, calls: (ctx.engine as FakeEngine).prompts.length };
  }

  it("answers in the chat instead of working in somebody else's repo", async () => {
    const { reply, calls } = await rework(chatMove([DASHBOARD]));
    expect(calls).toBe(1);
    expect(reply).toContain("The fix belongs in dashboard-service, which is not one of your repos, so I changed nothing.");
    expect(reply).toContain('or tell me "do it in dashboard-service" and I do it.');
    expect(loadRuns().find((r) => r.kind === "chat")?.status).toBe("done");
  });

  it("moves once between your own repos, then answers in the chat", async () => {
    const { reply, calls } = await rework(inTurn(chatMove([CHECKS]), chatMove([STREAM])));
    expect(calls).toBe(2);
    expect(reply).toContain("The fix belongs in shop-stream, not in shop-checks, so I changed nothing here.");
  });
});
