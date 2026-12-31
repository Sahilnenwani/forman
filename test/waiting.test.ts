import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createChatControl, type ChatControl } from "../src/chat.js";
import { addChatMessage, listChatMessages, setChatPending } from "../src/chat-store.js";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { halt, resume } from "../src/control.js";
import { groupRuns } from "../src/run-groups.js";
import { busySlots, CANCELLED_BEFORE_START, cancelWaiting, isTicketActive, loadRuns, waitingRuns, withRun, type RunOutcome } from "../src/runs.js";
import { FakeGitHub, FakeTracker } from "./fakes.js";

const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
const REPO = config.repos[0]!.github;

function context(maxConcurrentRuns = 1): Context {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  return {
    config,
    rules: { ...rules, limits: { ...rules.limits, maxConcurrentRuns } },
    tracker: new FakeTracker([]),
    github: new FakeGitHub(),
    engine: { name: "fake" },
    notify: { send: async () => undefined },
    git: {
      baseBranch: async () => "main",
      createTicketWorkspace: async () => {
        throw new Error("disk is full");
      },
    },
  } as unknown as Context;
}

interface Held {
  finish: () => void;
  done: Promise<RunOutcome>;
}

const held: Held[] = [];

async function holdSlot(ctx: Context, ticket: string): Promise<Held> {
  let finish = () => undefined as void;
  const started = new Promise<void>((begun) => {
    const done = withRun(ctx, { kind: "ticket", ticket, repo: REPO, pr: null }, async () => {
      const wait = new Promise<void>((free) => (finish = free));
      begun();
      await wait;
      return { status: "done", detail: "" };
    });
    held.push({ finish: () => finish(), done });
  });
  await started;
  return held.at(-1)!;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
}

async function finishedTicketRun(ctx: Context, ticket: string): Promise<string> {
  await withRun(ctx, { kind: "ticket", ticket, repo: REPO, pr: null }, async () => ({ status: "done", detail: "" }));
  return loadRuns().find((r) => r.ticket === ticket)!.id;
}

function lastReply(ticket: string): string {
  return listChatMessages(ticket).filter((m) => m.role === "assistant").at(-1)?.text ?? "";
}

afterEach(async () => {
  for (const h of held.splice(0)) {
    h.finish();
    await h.done;
  }
  await until(() => waitingRuns().length === 0);
  resume();
});

describe("waiting for a slot", () => {
  it("lets waiting work in first come, first served", async () => {
    const ctx = context();
    const first = await holdSlot(ctx, "SHOP-1");
    const order: string[] = [];
    const follow = (ticket: string) =>
      withRun(ctx, { kind: "chat", ticket, repo: REPO, pr: null }, async () => {
        order.push(ticket);
        return { status: "done", detail: "" };
      });
    const later = [follow("SHOP-2"), follow("SHOP-3"), follow("SHOP-4")];
    expect(waitingRuns().map((w) => w.ticket)).toEqual(["SHOP-2", "SHOP-3", "SHOP-4"]);
    first.finish();
    await Promise.all(later);
    expect(order).toEqual(["SHOP-2", "SHOP-3", "SHOP-4"]);
  });

  it("never lets more runs in than the limit when several wait", async () => {
    const ctx = context(2);
    const holders = [await holdSlot(ctx, "SHOP-5"), await holdSlot(ctx, "SHOP-6")];
    let live = 0;
    let most = 0;
    const later = ["SHOP-7", "SHOP-8", "SHOP-9", "SHOP-10"].map((ticket) =>
      withRun(ctx, { kind: "fix", ticket, repo: REPO, pr: null }, async () => {
        live += 1;
        most = Math.max(most, live);
        await new Promise((r) => setTimeout(r, 30));
        live -= 1;
        return { status: "done", detail: "" };
      }),
    );
    holders.forEach((h) => h.finish());
    await Promise.all(later);
    expect(most).toBe(2);
  });

  it("counts a waiting follow-up as a taken slot, so a queued ticket cannot jump ahead", async () => {
    const ctx = context();
    await holdSlot(ctx, "SHOP-11");
    const follow = withRun(ctx, { kind: "chat", ticket: "SHOP-12", repo: REPO, pr: null }, async () => ({ status: "done", detail: "" }));
    expect(busySlots()).toBe(2);
    expect(isTicketActive("SHOP-12")).toBe(true);
    held[0]!.finish();
    await follow;
    expect(busySlots()).toBe(0);
  });

  it("cancels only work that may be cancelled, and leaves no run behind", async () => {
    const ctx = context();
    await holdSlot(ctx, "SHOP-13");
    let ran = false;
    const work = async (): Promise<RunOutcome> => {
      ran = true;
      return { status: "done", detail: "" };
    };
    const chat = withRun(ctx, { kind: "chat", ticket: "SHOP-14", repo: REPO, pr: null }, work, { canCancel: true });
    const auto = withRun(ctx, { kind: "fix", ticket: "SHOP-15", repo: REPO, pr: null }, async () => ({ status: "done", detail: "" }));
    expect(cancelWaiting("SHOP-15")).toBe(false);
    expect(cancelWaiting("SHOP-14")).toBe(true);
    expect(await chat).toEqual({ status: "stopped", detail: CANCELLED_BEFORE_START });
    expect(ran).toBe(false);
    expect(loadRuns().some((r) => r.ticket === "SHOP-14")).toBe(false);
    held[0]!.finish();
    expect((await auto).status).toBe("done");
  });
});

describe("a rework that has to wait", () => {
  async function waitingRework(ticket: string): Promise<{ chat: ChatControl; parent: string }> {
    const ctx = context();
    const parent = await finishedTicketRun(ctx, ticket);
    await holdSlot(ctx, `${ticket}9`);
    const chat = createChatControl(() => ctx);
    await chat.send(ticket, { mode: "rework", message: "use the shared name", runId: parent });
    await until(() => chat.state(ticket).waiting !== null);
    return { chat, parent };
  }

  it("says what it waits for and names the run it belongs to", async () => {
    const { chat, parent } = await waitingRework("SHOP-20");
    expect(chat.state("SHOP-20")).toMatchObject({ busy: true, activeMode: "rework", runId: null, waiting: { ahead: 0, running: ["SHOP-209"] } });
    expect(waitingRuns()).toMatchObject([{ kind: "chat", ticket: "SHOP-20", parent, canCancel: true, reason: "use the shared name" }]);
  });

  it("can be cancelled before it starts and says so in the chat", async () => {
    const { chat } = await waitingRework("SHOP-21");
    chat.cancel("SHOP-21");
    await until(() => !chat.state("SHOP-21").busy);
    expect(lastReply("SHOP-21")).toBe("Rework cancelled before it started. Nothing was changed.");
    expect(() => chat.cancel("SHOP-21")).toThrow("nothing is waiting");
  });

  it("starts by itself when the slot frees up, and never fails silently", async () => {
    const { chat, parent } = await waitingRework("SHOP-22");
    held[0]!.finish();
    await until(() => !chat.state("SHOP-22").busy);
    expect(lastReply("SHOP-22")).toContain("disk is full");
    const group = groupRuns(loadRuns()).find((r) => r.id === parent)!;
    expect(group.rounds).toHaveLength(1);
  });
});

describe("chat work after a restart", () => {
  function leftOver(ticket: string, mode: "ask" | "rework", pending: "queued" | "working"): void {
    const message = addChatMessage({ ticket, run: null, role: "user", mode, text: "use the shared name", meta: {} });
    setChatPending(message.id, pending);
  }

  it("starts a rework again when it had only been waiting", async () => {
    const ctx = context();
    await finishedTicketRun(ctx, "SHOP-30");
    leftOver("SHOP-30", "rework", "queued");
    const chat = createChatControl(() => ctx);
    chat.resumePending();
    expect(chat.state("SHOP-30").busy).toBe(true);
    await until(() => !chat.state("SHOP-30").busy);
    expect(lastReply("SHOP-30")).toContain("disk is full");
  });

  it("reports half done work as cut off instead of running it twice", () => {
    leftOver("SHOP-31", "rework", "working");
    leftOver("SHOP-32", "ask", "queued");
    const chat = createChatControl(() => context());
    chat.resumePending();
    expect(chat.state("SHOP-31").busy).toBe(false);
    expect(lastReply("SHOP-31")).toContain("it was cut off");
    expect(lastReply("SHOP-32")).toContain("it was cut off");
    chat.resumePending();
    expect(listChatMessages("SHOP-31")).toHaveLength(2);
  });

  it("starts nothing while Foreman is halted", () => {
    leftOver("SHOP-33", "rework", "queued");
    halt("stopped by hand", "test");
    const chat = createChatControl(() => context());
    chat.resumePending();
    expect(chat.state("SHOP-33").busy).toBe(false);
    expect(lastReply("SHOP-33")).toContain("this did not start");
  });
});
