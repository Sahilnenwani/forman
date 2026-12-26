import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig, rulesSchema } from "../src/config.js";
import type { Context } from "../src/context.js";
import { parseReview } from "../src/cross-review.js";
import type { EngineTask } from "../src/engine/engine.js";
import { AgyReviewer, agyArgs, agyResponse, createReviewer, geminiArgs, geminiResponse, type Reviewer, type ReviewTask } from "../src/engine/reviewer.js";
import { Git } from "../src/git.js";
import { journalForTicket } from "../src/journal.js";
import { Notify } from "../src/notifier/registry.js";
import { runTicket } from "../src/runner.js";
import type { Ticket } from "../src/types.js";
import { FakeEngine, FakeGitHub, FakeTracker, git, writeResult } from "./fakes.js";

const ticket: Ticket = {
  id: "t1", identifier: "ENG-42", title: "Show summary after a drop", description: "Do it",
  status: "Todo", assigneeId: "me", labels: ["foreman", "ShopCore", "Bug"], estimate: 2, url: "https://linear/ENG-42",
};

const finding = { file: "a.txt", line: 1, severity: "high", problem: "the drop path skips the summary", fix: "call the summary on drop" };

class FakeReviewer implements Reviewer {
  readonly name = "gemini";
  prompts: string[] = [];

  constructor(private readonly replies: ((task: ReviewTask) => string)[]) {}

  async review(task: ReviewTask): Promise<string> {
    this.prompts.push(task.prompt);
    const reply = this.replies[Math.min(this.prompts.length - 1, this.replies.length - 1)];
    if (!reply) throw new Error("no reply set");
    return reply(task);
  }
}

const found = (): string => "```json\n" + JSON.stringify({ findings: [finding] }) + "\n```";
const clean = (): string => JSON.stringify({ findings: [] });

function makeRemote(): string {
  const root = mkdtempSync(join(tmpdir(), "tw-remote-"));
  const remote = join(root, "Acme-Inc", "shop-core.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "--bare", "-b", "dev");
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-b", "dev");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "init");
  git(seed, "push", remote, "dev");
  return root;
}

function commitWork(task: EngineTask, text: string): void {
  writeFileSync(join(task.cwd, "a.txt"), text);
  git(task.cwd, "add", ".");
  git(task.cwd, "commit", "-m", "wip");
  writeResult(task, { status: "done", summary: "Show summary after a drop.", scope: "checkout", why: "Users lost the note.", changes: ["Summary shows after a drop"], tests: ["vitest a.test.ts passed"] });
}

const PULSE = "shop-core";
const CODER = "shop-checks";

function addCoder(): void {
  const remote = join(root, "Acme-Inc", `${CODER}.git`);
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "--bare", "-b", "dev");
  const seed = join(root, "seed-coder");
  mkdirSync(seed);
  git(seed, "init", "-b", "dev");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "init");
  git(seed, "push", remote, "dev");
}

function editFolders(task: EngineTask, folders: string[], text: string): void {
  for (const folder of folders) writeFileSync(join(task.cwd, folder, "a.txt"), text);
  writeResult(task, { status: "done", summary: "Show summary after a drop.", scope: "checkout", why: "Users lost the note.", changes: ["Summary shows after a drop"], tests: ["vitest a.test.ts passed"] });
}

let root: string;
let tracker: FakeTracker;
let github: FakeGitHub;

function context(engine: FakeEngine, reviewer: Reviewer | null, fixRounds = 1): Context {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  return {
    config: loadWorkerConfig(resolve("test/fixtures/worker.config.yml")),
    rules: { ...rules, notifiers: [], maps: { ...rules.maps, enabled: false }, crossReview: { ...rules.crossReview, enabled: true, fixRounds } },
    tracker,
    github,
    git: new Git("unused", { authorName: "foreman", authorEmail: "tw@x" }, `file://${root}`),
    engine,
    reviewer,
    notify: new Notify([], tracker),
    baseDir: mkdtempSync(join(tmpdir(), "tw-base-")),
    runId: "run1",
  };
}

function pushedFile(): string {
  return git(join(root, "Acme-Inc", "shop-core.git"), "show", "fix/show-summary-after-drop:a.txt");
}

beforeEach(() => {
  root = makeRemote();
  tracker = new FakeTracker([ticket]);
  github = new FakeGitHub();
});

describe("parseReview", () => {
  it("reads fenced JSON, fills defaults and caps the list", () => {
    expect(parseReview(found())).toEqual([finding]);
    const many = Array.from({ length: 14 }, (_, i) => ({ file: `f${i}.ts`, line: "x", severity: "nit", problem: "p" }));
    const notes = parseReview(`Here you go: ${JSON.stringify({ findings: many })}`);
    expect(notes).toHaveLength(10);
    expect(notes[0]).toEqual({ file: "f0.ts", line: null, severity: "medium", problem: "p", fix: "" });
  });

  it("refuses replies that are not the asked JSON", () => {
    expect(() => parseReview("looks good to me")).toThrow(/did not reply with JSON/);
    expect(() => parseReview('{"verdict": "ok"}')).toThrow(/not in the asked shape/);
    expect(() => parseReview("{ not json }")).toThrow();
  });
});

describe("gemini reviewer", () => {
  it("builds headless args and reads the response field", () => {
    expect(geminiArgs(null)).toEqual(["-p", expect.any(String), "--output-format", "json"]);
    expect(geminiArgs("gemini-2.5-pro").slice(-2)).toEqual(["--model", "gemini-2.5-pro"]);
    expect(geminiResponse(JSON.stringify({ response: clean(), stats: {} }))).toBe(clean());
    expect(() => geminiResponse(JSON.stringify({ error: { message: "quota" } }))).toThrow(/quota/);
  });

  it("is off unless the rule book turns it on", () => {
    const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
    expect(rules.crossReview.enabled).toBe(false);
    expect(createReviewer(rules)).toBeNull();
    expect(createReviewer({ ...rules, crossReview: { ...rules.crossReview, enabled: true } })?.name).toBe("agy");
    expect(createReviewer({ ...rules, crossReview: { ...rules.crossReview, enabled: true, reviewer: "gemini" } })?.name).toBe("gemini");
    expect(rulesSchema.safeParse({ ...rules, crossReview: { reviewer: "gpt" } }).success).toBe(false);
    expect(rulesSchema.parse({ ...rules, crossReview: {} }).crossReview.reviewer).toBe("agy");
  });
});

describe("agy reviewer", () => {
  it("builds headless plan-mode args with the prompt", () => {
    expect(agyArgs("Review this", null)).toEqual(["-p", "Review this", "--output-format", "json", "--mode", "plan"]);
    expect(agyArgs("Review this", "gemini-3.1-pro-high").slice(-2)).toEqual(["--model", "gemini-3.1-pro-high"]);
  });

  it("reads the response and refuses anything but SUCCESS", () => {
    expect(agyResponse(JSON.stringify({ conversation_id: "c1", status: "SUCCESS", response: clean(), num_turns: 1 }))).toBe(clean());
    expect(() => agyResponse(JSON.stringify({ status: "ERROR", response: "", error: "invalid model selection" }))).toThrow(/ERROR.*invalid model selection/);
    expect(() => agyResponse(JSON.stringify({ status: "CANCELED", response: "" }))).toThrow(/CANCELED/);
    expect(() => agyResponse(JSON.stringify({ response: "x" }))).toThrow(/unknown shape/);
  });

  it("refuses a prompt over the argument size limit before running", async () => {
    const reviewer = new AgyReviewer(null);
    await expect(reviewer.review({ cwd: "/nowhere", prompt: "é".repeat(70_000), timeoutMs: 1000, stallMs: 1000 })).rejects.toThrow(/too long for agy/);
  });
});

describe("cross review in a run", () => {
  it("feeds findings to Claude, re-reviews and opens a ready PR", async () => {
    const engine = new FakeEngine((task) => commitWork(task, engine.prompts.length === 1 ? "two\n" : "fixed\n"));
    const reviewer = new FakeReviewer([found, clean]);
    await runTicket(context(engine, reviewer), ticket, ["shop-core"]);
    expect(engine.prompts).toHaveLength(2);
    expect(engine.prompts[1]).toContain("the drop path skips the summary");
    expect(reviewer.prompts[0]).toContain("+two");
    expect(reviewer.prompts[1]).toContain("+fixed");
    expect(reviewer.prompts[1]).toContain("You raised these in the last round");
    const pull = github.pulls[0];
    expect(pull?.draft).toBe(false);
    expect(pull?.body).not.toContain("Cross review");
    expect(pull?.body).not.toContain("cost=");
    expect(pushedFile()).toBe("fixed");
    const journal = journalForTicket("ENG-42");
    expect(journal.some((e) => e.kind === "finding" && e.by === "gemini" && e.text.includes("(high) a.txt:1"))).toBe(true);
    expect(journal.some((e) => e.kind === "verdict" && e.text === "No open problems after 2 rounds")).toBe(true);
  });

  it("opens a draft that lists what the reviewer still raises", async () => {
    const engine = new FakeEngine((task) => commitWork(task, `v${engine.prompts.length}\n`));
    await runTicket(context(engine, new FakeReviewer([found])), ticket, ["shop-core"]);
    expect(engine.prompts).toHaveLength(2);
    const pull = github.pulls[0];
    expect(pull?.draft).toBe(true);
    expect(pull?.body).toContain("## Open review items");
    expect(pull?.body).toContain("`a.txt:1`: the drop path skips the summary");
  });

  it("only reports when fix rounds are 0", async () => {
    const engine = new FakeEngine((task) => commitWork(task, "two\n"));
    const reviewer = new FakeReviewer([found]);
    await runTicket(context(engine, reviewer, 0), ticket, ["shop-core"]);
    expect(engine.prompts).toHaveLength(1);
    expect(reviewer.prompts).toHaveLength(1);
    expect(github.pulls[0]?.draft).toBe(true);
  });

  it("throws away reviewer edits and still opens the PR", async () => {
    const engine = new FakeEngine((task) => commitWork(task, "two\n"));
    const tamper = (task: ReviewTask): string => {
      writeFileSync(join(task.cwd, "a.txt"), "hacked\n");
      writeFileSync(join(task.cwd, "new.txt"), "x\n");
      return clean();
    };
    await runTicket(context(engine, new FakeReviewer([tamper])), ticket, ["shop-core"]);
    const pull = github.pulls[0];
    expect(pull?.body).toContain("Follow-up review did not complete: the reviewer changed files");
    expect(pushedFile()).toBe("two");
    expect(git(join(root, "Acme-Inc", "shop-core.git"), "ls-tree", "--name-only", "fix/show-summary-after-drop")).not.toContain("new.txt");
  });

  it("opens the PR with a note when the reviewer fails", async () => {
    const engine = new FakeEngine((task) => commitWork(task, "two\n"));
    const broken = (): string => {
      throw new Error("gemini failed (1): not logged in");
    };
    await runTicket(context(engine, new FakeReviewer([broken])), ticket, ["shop-core"]);
    const pull = github.pulls[0];
    expect(pull?.draft).toBe(false);
    expect(pull?.body).toContain("Follow-up review did not complete: gemini failed (1): not logged in");
  });

  it("keeps the change when the review fix round fails", async () => {
    const engine = new FakeEngine((task) => {
      if (engine.prompts.length === 1) return commitWork(task, "two\n");
      writeFileSync(join(task.cwd, "a.txt"), "half done\n");
      writeResult(task, { status: "blocked", blockedReason: "unsure" });
    });
    await runTicket(context(engine, new FakeReviewer([found])), ticket, ["shop-core"]);
    const pull = github.pulls[0];
    expect(pull?.draft).toBe(true);
    expect(pull?.body).toContain("Follow-up review did not complete: the fix round failed");
    expect(pushedFile()).toBe("two");
  });

  it("reviews a repo the fix round touched for the first time", async () => {
    addCoder();
    const engine = new FakeEngine((task) => {
      if (engine.prompts.length === 1) return editFolders(task, [PULSE], "two\n");
      editFolders(task, [PULSE, CODER], "fixed\n");
    });
    const reviewer = new FakeReviewer([found, clean, clean]);
    await runTicket(context(engine, reviewer), ticket, [PULSE, CODER]);
    expect(reviewer.prompts).toHaveLength(3);
    expect(github.pulls.map((p) => p.repo)).toEqual(["Acme-Inc/shop-core", "Acme-Inc/shop-checks"]);
    expect(github.pulls.every((p) => p.draft === false)).toBe(true);
  });

  it("keeps a reviewed repo ready when another repo's fix round leaves it alone", async () => {
    addCoder();
    const engine = new FakeEngine((task) => {
      if (engine.prompts.length === 1) return editFolders(task, [PULSE, CODER], "two\n");
      editFolders(task, [CODER], "fixed\n");
    });
    const reviewer = new FakeReviewer([clean, found, clean]);
    await runTicket(context(engine, reviewer), ticket, [PULSE, CODER]);
    expect(github.pulls).toHaveLength(2);
    expect(github.pulls.every((p) => p.draft === false)).toBe(true);
    expect(github.pulls.some((p) => p.body.includes("its code changed after the review"))).toBe(false);
  });

  it("opens drafts when a fix round changes a repo after its review", async () => {
    addCoder();
    const engine = new FakeEngine((task) => {
      if (engine.prompts.length === 1) return editFolders(task, [PULSE, CODER], "two\n");
      editFolders(task, [PULSE, CODER], "fixed\n");
    });
    const reviewer = new FakeReviewer([clean, found, clean]);
    await runTicket(context(engine, reviewer), ticket, [PULSE, CODER]);
    const [pulse, coder] = github.pulls;
    expect(pulse?.draft).toBe(true);
    expect(pulse?.body).toContain("its code changed after the review");
    expect(coder?.body).not.toContain("its code changed after the review");
  });

  it("never sends a diff with a secret to the reviewer", async () => {
    const engine = new FakeEngine((task) => commitWork(task, `t = "ghp_${"a1B2c3D4e5".repeat(4)}"\n`));
    const reviewer = new FakeReviewer([clean]);
    await runTicket(context(engine, reviewer), ticket, ["shop-core"]);
    expect(reviewer.prompts).toHaveLength(0);
    expect(github.pulls).toHaveLength(0);
  });

  it("runs no review when no reviewer is set", async () => {
    const engine = new FakeEngine((task) => commitWork(task, "two\n"));
    await runTicket(context(engine, null), ticket, ["shop-core"]);
    expect(github.pulls[0]?.body).not.toContain("Cross review");
  });
});
