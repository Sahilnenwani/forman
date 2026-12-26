import { mkdirSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { db } from "../src/db.js";
import { ClaudeCodeEngine } from "../src/engine/claude-code.js";
import type { EngineTask } from "../src/engine/engine.js";
import { StartRefused } from "../src/manual.js";
import { createMyTickets } from "../src/my-tickets.js";
import { savePrStatus, type PrStatus } from "../src/pr-status.js";
import { saveRun } from "../src/runs.js";
import { clearStartProblem, noteStartProblem } from "../src/start-problems.js";
import { saveCheck, savedCheck, withCheckSpend } from "../src/ticket-check-store.js";
import { checkPrompt, contentKey, ourRepoNames, parseCheck } from "../src/ticket-check.js";
import type { Ticket } from "../src/types.js";

const ANSWER = {
  verdict: "foreman",
  summary: "The date is wrong.",
  why: "One helper formats it.",
  repos: ["shop-core"],
  outsideRepos: [],
  files: ["shop-core/src/date.ts"],
  plan: ["Fix the helper", "Add a test"],
  questions: [],
  confidence: "high",
};

const OURS = ourRepoNames(loadWorkerConfig("test/fixtures/worker.config.yml"));

const PEOPLE = [
  { id: "me-id", name: "Me", recent: [] },
  { id: "p-1", name: "Noor Example", recent: ["Order extraction misses discounts"] },
  { id: "p-2", name: "Sam Example", recent: [] },
];

function ticket(identifier: string, extra: Partial<Ticket> = {}): Ticket {
  return { id: `id-${identifier}`, identifier, title: `Title ${identifier}`, description: "Body", url: "https://linear.app/x", status: "Todo", labels: [], estimate: 1, assigneeId: "me-id", ...extra } as Ticket;
}

function setup(tickets: Ticket[], answer: object | ((task: EngineTask) => object) = ANSWER) {
  const rules = loadRules("test/fixtures/worker.rules.yml");
  const removed: string[] = [];
  const tasks: EngineTask[] = [];
  const statuses: string[] = [];
  const tracker = {
    resolveUser: async () => "me-id",
    openTickets: async () => tickets,
    getTicket: async (id: string) => tickets.find((t) => t.identifier === id)!,
    comments: vi.fn(async () => [] as unknown[]),
    people: async () => PEOPLE,
    comment: vi.fn(async (_id: string, _body: string) => {}),
    setAssignee: vi.fn(async (_id: string, _person: string) => {}),
    setStatus: async (_id: string, _team: string, status: string) => void statuses.push(status),
  };
  const ctx = {
    config: loadWorkerConfig("test/fixtures/worker.config.yml"),
    rules,
    tracker,
    github: { openPulls: async () => [], trustedAuthors: async (_repo: string, logins: string[]) => new Set(logins) },
    git: {
      baseBranch: async () => "dev",
      checkoutWorktree: async (ws: { repoDir: string }) => void mkdirSync(ws.repoDir, { recursive: true }),
      removeWorktree: async (dir: string) => void removed.push(dir),
    },
    engine: {
      name: "claude-code",
      run: async (task: EngineTask) => {
        tasks.push(task);
        const body = typeof answer === "function" ? answer(task) : answer;
        return { output: JSON.stringify(body), costUsd: 0.25 };
      },
    },
  } as unknown as Context;
  const start = vi.fn(async (id: string, repos: string[], _notes?: string) => ({ started: id, repos }));
  const starting = new Set<string>();
  const control = createMyTickets(() => ctx, { start: start as never, isStarting: (id) => starting.has(id) });
  return { control, ctx, tracker, tasks, removed, statuses, start, starting };
}

async function startOf(control: ReturnType<typeof setup>["control"], id = "ENG-1") {
  return (await control.list(false)).tickets.find((t) => t.ticket === id)?.start;
}

async function settled(control: ReturnType<typeof setup>["control"]) {
  await vi.waitFor(async () => {
    const view = await control.list(false);
    expect(view.tickets.every((t) => t.progress === null)).toBe(true);
  });
  return control.list(false);
}

function saved(t: Ticket, extra: object = {}) {
  saveCheck({ ticket: t.identifier, contentKey: contentKey(t), result: parseCheck(JSON.stringify({ ...ANSWER, ...extra }), OURS), costUsd: 0.2, model: "sonnet" });
}

beforeEach(() => {
  clearStartProblem("ENG-1");
  for (const table of ["ticket_checks", "model_phases", "runs", "run_queue", "pr_status"]) db().prepare(`delete from ${table}`).run();
});

describe("sorting a ticket", () => {
  it("keeps a Foreman verdict only when every repo is one of ours", () => {
    expect(parseCheck(JSON.stringify({ ...ANSWER, repos: ["Acme-Inc/shop-core"] }), OURS)).toMatchObject({ verdict: "foreman", repos: ["shop-core"] });
    expect(parseCheck(JSON.stringify({ ...ANSWER, repos: ["shop-core", "catalog-api"] }), OURS)).toMatchObject({ verdict: "other", outsideRepos: ["catalog-api"] });
    expect(parseCheck(JSON.stringify({ ...ANSWER, outsideRepos: ["infra-cloud"] }), OURS).verdict).toBe("other");
    expect(parseCheck(JSON.stringify({ ...ANSWER, repos: [] }), OURS).verdict).toBe("me");
  });

  it("refuses an answer it cannot read", () => {
    expect(() => parseCheck("I think Foreman can do it", OURS)).toThrow(/usable answer/);
    expect(() => parseCheck(JSON.stringify({ ...ANSWER, verdict: "maybe" }), OURS)).toThrow(/usable answer/);
  });

  it("changes the key only when the ticket text or labels change", () => {
    const t = ticket("ENG-1", { labels: ["a", "b"] });
    expect(contentKey({ ...t, labels: ["b", "a"], status: "Backlog" })).toBe(contentKey(t));
    expect(contentKey({ ...t, description: "Other" })).not.toBe(contentKey(t));
  });

  it("tells the agent which repos it could not read", () => {
    expect(checkPrompt(ticket("ENG-1"), [], [], ["kiosk"])).toContain("could not be opened, so say so if the ticket depends on them: kiosk");
  });
});

describe("the read only agent", () => {
  it("cannot accept edits or use write tools", () => {
    const engine = new ClaudeCodeEngine({ model: "sonnet", fallbackModel: null, effort: "auto", allowedTools: ["Edit", "Bash(npm:*)"], bare: "never" });
    const task = { cwd: "/tmp/r", outDir: "/tmp/o", prompt: "p", guidelines: "", repoInstructions: "", budgetUsd: 1, timeoutMs: 1000, stallMs: 1000, allowedTools: ["Read"] };
    const args = engine.args({ ...task, access: "read" }, false);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(args.slice(args.indexOf("--disallowedTools"))).toEqual(expect.arrayContaining(["Bash", "Edit", "Write"]));
    expect(args).not.toContain("Bash(npm:*)");
    const normal = engine.args(task, false);
    expect(normal[normal.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(normal).not.toContain("Bash");
    expect(normal).not.toContain("--settings");
  });
});

describe("checking tickets", () => {
  it("runs a read only agent, saves the answer and cleans up", async () => {
    const { control, tasks, removed } = setup([ticket("ENG-1"), ticket("ENG-2")]);
    await control.check(["ENG-1", "eng-2"]);
    const view = await settled(control);
    expect(view.tickets.map((t) => t.group)).toEqual(["foreman", "foreman"]);
    expect(tasks[0]).toMatchObject({ access: "read", allowedTools: ["Read", "Glob", "Grep"], budgetUsd: 1 });
    const folders = removed.length;
    expect(folders).toBeGreaterThan(0);
    expect(folders).toBeLessThanOrEqual(OURS.length * 2);
  });

  it("treats every configured repo as ours unless the config names a shorter list", () => {
    const config = loadWorkerConfig("test/fixtures/worker.config.yml");
    expect(ourRepoNames(config)).toEqual(config.repos.map((r) => r.name));
    const only = ourRepoNames({ ...config, myTicketRepos: ["shop-core"] });
    expect(parseCheck(JSON.stringify({ ...ANSWER, repos: ["shop_web_app"] }), only)).toMatchObject({ verdict: "other", outsideRepos: ["shop_web_app"] });
  });

  it("counts the cost in today's spend and not as a run", async () => {
    const { control } = setup([ticket("ENG-1")]);
    await control.check(["ENG-1"]);
    await settled(control);
    const day = new Date().toISOString().slice(0, 10);
    expect(withCheckSpend({ day, runs: 3, spentUsd: 1 } as never)).toMatchObject({ runs: 3, spentUsd: 1.25 });
  });

  it("shows a failed check and keeps the ticket unsorted", async () => {
    const { control } = setup([ticket("ENG-1")], { verdict: "nope" });
    await control.check(["ENG-1"]);
    const [row] = (await settled(control)).tickets;
    expect(row).toMatchObject({ group: null, check: null });
    expect(row?.error).toMatch(/usable answer/);
  });

  it("refuses tickets that are not mine and checks past the daily limit", async () => {
    const { control, ctx } = setup([ticket("ENG-1")]);
    await expect(control.check(["ENG-9"])).rejects.toThrow(/not an open ticket assigned to you/);
    ctx.rules.guardrails.dailyCostCapUsd = 0.1;
    await control.check(["ENG-1"]);
    await settled(control);
    await expect(control.check(["ENG-1"])).rejects.toBeInstanceOf(StartRefused);
  });

  it("marks a ticket as changed after its text changes", async () => {
    const t = ticket("ENG-1");
    saved(t);
    const { control } = setup([{ ...t, description: "New text" }]);
    expect((await control.list(false)).tickets[0]?.stale).toBe(true);
  });
});

describe("reading a ticket", () => {
  it("gives the description and comments of my own ticket only", async () => {
    const { control, tracker } = setup([ticket("ENG-1", { description: "Steps to repeat" })]);
    tracker.comments.mockResolvedValue([{ id: "c-1", body: "Seen again", createdAt: "2026-12-20T10:00:00.000Z" }]);
    expect(await control.details("eng-1")).toEqual({
      ticket: "ENG-1",
      description: "Steps to repeat",
      comments: [{ id: "c-1", author: null, body: "Seen again", createdAt: "2026-12-20T10:00:00.000Z" }],
    });
    expect(tracker.comments).toHaveBeenCalledWith("id-ENG-1");
    await expect(control.details("ENG-2")).rejects.toThrow(StartRefused);
    expect(tracker.comments).toHaveBeenCalledTimes(1);
  });
});

describe("tickets Foreman already has a PR for", () => {
  const pull: PrStatus = { pr: "https://github.com/acme/web/pull/7", repo: "acme/web", ticket: "ENG-1", at: "2026-12-23T15:00:00.000Z", state: "open", ready: true, left: [] };
  const openPrs = async (control: ReturnType<typeof setup>["control"]) => (await control.list(false)).tickets[0]?.openPrs;

  it("shows the open PR even when Linear still says In Progress", async () => {
    savePrStatus(pull);
    const { control } = setup([ticket("ENG-1", { status: "In Progress" })]);
    expect(await openPrs(control)).toEqual([{ url: pull.pr, ready: true }]);
  });

  it("lets a ticket start again once its PR is merged or closed", async () => {
    const { control } = setup([ticket("ENG-1")]);
    for (const state of ["merged", "closed"] as const) {
      savePrStatus({ ...pull, state, ready: false });
      expect(await openPrs(control)).toEqual([]);
    }
  });

  it("counts a new PR the watcher has not looked at yet", async () => {
    const at = new Date().toISOString();
    saveRun({ id: "run-1", kind: "ticket", ticket: "ENG-1", repo: "acme/web", pr: pull.pr, owner: "o", pid: 1, startedAt: at, endedAt: at, status: "review", costUsd: 1, detail: "PR opened", reason: "" });
    const { control } = setup([ticket("ENG-1", { status: "In Progress" })]);
    expect(await openPrs(control)).toEqual([{ url: pull.pr, ready: false }]);
  });
});

describe("approving", () => {
  const approve = { notes: "Keep it small", moveStatus: false };

  it("starts Foreman with the checked repos, my notes and the plan", async () => {
    const t = ticket("ENG-1");
    saved(t);
    const { control, start, statuses } = setup([t]);
    await control.approve("ENG-1", approve);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect(start).toHaveBeenCalledWith("ENG-1", ["shop-core"], expect.stringMatching(/^Keep it small[\s\S]*1\. Fix the helper/));
    expect(statuses).toEqual([]);
  });

  it("moves a Backlog ticket only when told to, and puts it back if the start is refused", async () => {
    const t = ticket("ENG-1", { status: "Backlog" });
    saved(t);
    const { control, start, statuses } = setup([t]);
    await expect(control.approve("ENG-1", approve)).rejects.toThrow(/Backlog/);
    expect(statuses).toEqual([]);
    start.mockRejectedValueOnce(new StartRefused("halted"));
    await control.approve("ENG-1", { ...approve, moveStatus: true });
    await vi.waitFor(async () => expect(await startOf(control)).toEqual({ stage: "claiming", error: "halted" }));
    expect(statuses).toEqual(["Todo", "Backlog"]);
  });

  it("answers at once and shows each step while it starts", async () => {
    const t = ticket("ENG-1");
    saved(t);
    const { control, ctx } = setup([t]);
    let release = () => {};
    ctx.github = { openPulls: () => new Promise((done) => (release = () => done([]))), trustedAuthors: async (_repo: string, logins: string[]) => new Set(logins) } as never;
    expect(await control.approve("ENG-1", approve)).toEqual({ starting: "ENG-1" });
    expect(await startOf(control)).toEqual({ stage: "checking", error: null });
    await expect(control.approve("ENG-1", approve)).rejects.toThrow(/already running/);
    await vi.waitFor(async () => {
      release();
      expect(await startOf(control)).toBeNull();
    });
  });

  it("shows why a start failed after it was accepted, and clears it on the next try", async () => {
    const t = ticket("ENG-1");
    saved(t);
    const { control, starting } = setup([t]);
    starting.add("ENG-1");
    expect(await startOf(control)).toEqual({ stage: "claiming", error: null });
    starting.clear();
    noteStartProblem("ENG-1", "the connection dropped");
    expect(await startOf(control)).toEqual({ stage: "claiming", error: "the connection dropped" });
    await control.approve("ENG-1", approve);
    await vi.waitFor(async () => expect(await startOf(control)).toBeNull());
  });

  it("refuses unchecked, changed, moved away and other team tickets", async () => {
    const list = ["ENG-1", "ENG-2", "ENG-3", "PRO-4"].map((id) => ticket(id));
    const { control, start } = setup(list);
    await expect(control.approve("ENG-1", approve)).rejects.toThrow(/not been checked/);
    saved({ ...list[1]!, title: "Old title" });
    await expect(control.approve("ENG-2", approve)).rejects.toThrow(/changed on Linear/);
    saved(list[2]!);
    await control.move("ENG-3", "me");
    await expect(control.approve("ENG-3", approve)).rejects.toThrow(/not in the Foreman group/);
    saved(list[3]!);
    await expect(control.approve("PRO-4", approve)).rejects.toThrow(/another team/);
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses a ticket moved to Foreman by hand when it needs an outside repo", async () => {
    const t = ticket("ENG-1");
    saved(t, { outsideRepos: ["catalog-api"] });
    const { control } = setup([t]);
    await control.move("ENG-1", "foreman");
    await expect(control.approve("ENG-1", approve)).rejects.toThrow(/catalog-api/);
  });
});

describe("answering what the agent needs", () => {
  it("saves the answers, checks again with them, and passes them to Foreman", async () => {
    const t = ticket("ENG-1");
    saved(t, { verdict: "me", confidence: "low", confidenceWhy: "The queue is not chosen.", needs: [{ ask: "Which queue?", options: ["Table", "Redis"] }] });
    const { control, tasks, start } = setup([t]);
    expect((await control.list(false)).tickets[0]?.check).toMatchObject({ confidenceWhy: "The queue is not chosen.", needs: [{ ask: "Which queue?", why: "", options: ["Table", "Redis"] }] });
    await control.answer("ENG-1", [{ ask: "Which queue?", answer: "Table" }]);
    const [row] = (await settled(control)).tickets;
    expect(tasks[0]?.prompt).toContain("Q: Which queue?\nA: Table");
    expect(row).toMatchObject({ group: "foreman", answers: [{ ask: "Which queue?", answer: "Table" }] });
    await control.approve("ENG-1", { notes: "", moveStatus: false });
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]?.[2]).toContain("Which queue?\nAnswer: Table");
  });

  it("replaces an earlier answer to the same question", async () => {
    const { control } = setup([ticket("ENG-1")]);
    await control.answer("ENG-1", [{ ask: "Which queue?", answer: "Redis" }]);
    await settled(control);
    await control.answer("ENG-1", [{ ask: "Which queue?", answer: "Table" }]);
    await settled(control);
    expect(savedCheck("ENG-1")?.answers).toEqual([{ ask: "Which queue?", answer: "Table" }]);
  });
});

describe("handing a ticket over", () => {
  it("gives the agent other people with their recent work, and suggests only an exact name", async () => {
    const list = [ticket("ENG-1"), ticket("ENG-2")];
    saved(list[1]!, { verdict: "other", assignee: "Noor" });
    const { control, tasks } = setup(list, { ...ANSWER, verdict: "other", assignee: "noor example", assigneeWhy: "Did the last one." });
    await control.check(["ENG-1"]);
    const view = await settled(control);
    expect(tasks[0]?.prompt).toContain("Noor Example: Order extraction misses discounts");
    expect(tasks[0]?.prompt).not.toContain("Me: ");
    expect(view.people.map((p) => p.name)).toEqual(["Noor Example", "Sam Example"]);
    expect(view.tickets.map((t) => t.suggested?.id ?? null)).toEqual(["p-1", null]);
  });

  it("posts the comment, assigns, and drops the ticket from my list", async () => {
    const { control, tracker } = setup([ticket("ENG-1"), ticket("ENG-2")]);
    await expect(control.assign("ENG-1", { assigneeId: "me-id", comment: "x" })).rejects.toThrow(/not an active user/);
    expect(await control.assign("ENG-1", { assigneeId: "p-1", comment: " Needs the model team. " })).toEqual({ ticket: "ENG-1", assignee: "Noor Example" });
    expect(tracker.comment).toHaveBeenCalledWith("id-ENG-1", "Needs the model team.");
    expect(tracker.setAssignee).toHaveBeenCalledWith("id-ENG-1", "p-1");
    expect((await control.list(false)).tickets.map((t) => t.ticket)).toEqual(["ENG-2"]);
  });

  it("keeps the ticket and does not post the comment twice when assigning fails", async () => {
    const { control, tracker } = setup([ticket("ENG-1")]);
    tracker.setAssignee.mockRejectedValueOnce(new Error("Linear is down"));
    const input = { assigneeId: "p-1", comment: "Needs the model team." };
    await expect(control.assign("ENG-1", input)).rejects.toThrow(/comment was posted, but ENG-1 was not assigned/);
    expect((await control.list(false)).tickets).toHaveLength(1);
    await control.assign("ENG-1", input);
    expect(tracker.comment).toHaveBeenCalledTimes(1);
  });
});
