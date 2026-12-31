import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { manualStart } from "../src/manual.js";
import { clearQueue, enqueueRun, listQueue } from "../src/queue-store.js";
import { searchFilter } from "../src/tracker/linear.js";
import type { Ticket } from "../src/types.js";
import { FakeGitHub, FakeTracker } from "./fakes.js";

function ticket(n: number, status: string, extra: Partial<Ticket> = {}): Ticket {
  return { id: `t${n}`, identifier: `ENG-${n}`, title: `Ticket ${n}`, description: "", status, assigneeId: "me", labels: [], estimate: 1, url: `https://linear/ENG-${n}`, ...extra };
}

const ready = ticket(20, "Todo");
const backlog = ticket(21, "Backlog");
const review = ticket(22, "In Review");
const merged = ticket(23, "Merged");
const otherTeam = ticket(24, "Backlog", { identifier: "OPS-24" });
const theirs = ticket(25, "Todo", { title: "Fix the invoice total", assigneeId: "sam" });

const busyTheirs = ticket(26, "In Progress", { title: "Fix the refund total", assigneeId: "sam" });
const busyMine = ticket(27, "In Progress", { title: "Fix the refund email" });

class SearchTracker extends FakeTracker {
  moves: string[] = [];
  searches: string[] = [];
  open: Ticket[] | Error = [ready, backlog, review, merged, otherTeam];

  constructor(private readonly known: Ticket[]) {
    super(known);
  }

  override async candidates(): Promise<Ticket[]> {
    return [ready];
  }

  async openTickets(): Promise<Ticket[]> {
    if (this.open instanceof Error) throw this.open;
    return this.open;
  }

  async searchTickets(query: string, team: string, limit: number): Promise<Ticket[]> {
    this.searches.push(`${team}:${query}`);
    return this.known.filter((t) => t.title.toLowerCase().includes(query.toLowerCase())).slice(0, limit);
  }

  override async setStatus(id: string, team: string, status: string): Promise<void> {
    this.moves.push(`${id} to ${status}`);
    await super.setStatus(id, team, status);
  }
}

function setup(maxConcurrentRuns = 0): { ctx: Context; tracker: SearchTracker } {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  const tracker = new SearchTracker([ready, backlog, review, merged, otherTeam, theirs, busyTheirs, busyMine]);
  const ctx = {
    config: loadWorkerConfig(resolve("test/fixtures/worker.config.yml")),
    rules: { ...rules, statuses: { ...rules.statuses, merged: "Merged" }, limits: { ...rules.limits, maxConcurrentRuns } },
    tracker,
    github: new FakeGitHub(),
    runId: "run1",
  } as unknown as Context;
  return { ctx, tracker };
}

beforeEach(() => clearQueue());

describe("the start window list", () => {
  it("shows tickets ready to start first, then the other open ones with the move they need", async () => {
    const { ctx } = setup();
    const list = await manualStart(() => ctx).list();
    expect(list.map((c) => [c.ticket, c.status, c.moveTo])).toEqual([
      ["ENG-20", "Todo", null],
      ["ENG-21", "Backlog", "Todo"],
      ["ENG-22", "In Review", "Todo"],
    ]);
  });

  it("still lists the ready tickets when the open ones cannot be loaded", async () => {
    const { ctx, tracker } = setup();
    tracker.open = new Error("Linear is slow");
    expect((await manualStart(() => ctx).list()).map((c) => c.ticket)).toEqual(["ENG-20"]);
  });

  it("asks for paid repo suggestions for the ready tickets only, or for the one ticket asked about", async () => {
    const { ctx } = setup();
    const asked: string[][] = [];
    const manual = manualStart(() => ctx, {
      picks: async (tickets) => {
        asked.push(tickets.map((t) => t.identifier));
        return {};
      },
    });
    await manual.list();
    await manual.picks();
    await manual.picks("ENG-21");
    expect(asked).toEqual([["ENG-20"], ["ENG-21"]]);
  });
});

describe("searching for any ticket", () => {
  it("finds a ticket that is not in the list and says it is somebody else's", async () => {
    const { ctx, tracker } = setup();
    const found = await manualStart(() => ctx).search!(" invoice ");
    expect(found.note).toBe("");
    expect(found.tickets).toMatchObject([{ ticket: "ENG-25", startable: true, moveTo: null, assignedToOther: true }]);
    expect(tracker.searches).toEqual(["ENG:invoice"]);
  });

  it("explains an ID from another team without asking the tracker", async () => {
    const { ctx, tracker } = setup();
    const found = await manualStart(() => ctx).search!("ops-24");
    expect(found).toEqual({ tickets: [], note: "Foreman works on ENG tickets only, and OPS-24 is on another team." });
    expect(tracker.searches).toEqual([]);
  });

  it("marks a found ticket that is already queued", async () => {
    const { ctx } = setup();
    enqueueRun("ENG-25", ["shop-core"], "manual");
    const [found] = (await manualStart(() => ctx).search!("invoice")).tickets;
    expect(found).toMatchObject({ startable: false, reasons: ["queued (#1)"] });
  });

  it("looks up an ID in any state, a bare number by ID or title, and words in open tickets", () => {
    const team = { team: { key: { eq: "ENG" } } };
    expect(searchFilter("eng-15", "ENG")).toEqual({ ...team, number: { eq: 15 } });
    expect(searchFilter("15", "ENG")).toEqual({ ...team, or: [{ number: { eq: 15 } }, { title: { containsIgnoreCase: "15" } }] });
    const words = searchFilter("invoice  total", "ENG") as { and: unknown[]; state: unknown };
    expect(words.and).toEqual(["invoice", "total"].map((w) => ({ or: [{ title: { containsIgnoreCase: w } }, { description: { containsIgnoreCase: w } }] })));
    expect(words.state).toEqual({ type: { nin: ["completed", "canceled", "duplicate"] } });
  });
});

describe("starting a ticket that is not in the start status", () => {
  it("refuses without the move and changes nothing", async () => {
    const { ctx, tracker } = setup();
    await expect(manualStart(() => ctx).start("ENG-21", ["shop-core"])).rejects.toThrow('ENG-21 is in "Backlog". Foreman starts from Todo.');
    expect(tracker.moves).toEqual([]);
    expect(listQueue()).toEqual([]);
  });

  it("moves it first, then starts or queues it", async () => {
    const { ctx, tracker } = setup();
    expect(await manualStart(() => ctx).start("ENG-21", ["shop-core"], "", true)).toMatchObject({ started: "ENG-21", queued: true });
    expect(tracker.moves).toEqual(["t21 to Todo"]);
  });

  it("does not move a ticket that already starts from its status", async () => {
    const { ctx, tracker } = setup();
    await manualStart(() => ctx).start("ENG-20", ["shop-core"], "", true);
    expect(tracker.moves).toEqual([]);
  });

  it("leaves the status alone when the repo or the ticket is refused", async () => {
    const { ctx, tracker } = setup();
    const manual = manualStart(() => ctx);
    await expect(manual.start("ENG-21", ["not-a-repo"], "", true)).rejects.toThrow("not one Foreman can push to");
    await expect(manual.start("OPS-24", ["shop-core"], "", true)).rejects.toThrow("Foreman works on ENG tickets only");
    expect(tracker.moves).toEqual([]);
  });

  it("blocks a ticket in progress with somebody else, but not my own", async () => {
    const { ctx, tracker } = setup();
    const manual = manualStart(() => ctx);
    const found = (await manual.search!("refund")).tickets;
    expect(found.map((c) => [c.ticket, c.startable, c.reasons])).toEqual([
      ["ENG-26", false, ["someone else is working on it"]],
      ["ENG-27", true, []],
    ]);
    await expect(manual.start("ENG-26", ["shop-core"], "", true)).rejects.toThrow("someone else is working on it");
    expect(tracker.moves).toEqual([]);
    await manual.start("ENG-27", ["shop-core"], "", true);
    expect(tracker.moves).toEqual(["t27 to Todo"]);
  });

  it("puts the old status back when it cannot be queued after the move", async () => {
    const { ctx, tracker } = setup();
    const move = tracker.setStatus.bind(tracker);
    tracker.setStatus = async (id, team, status) => {
      await move(id, team, status);
      if (status === "Todo") enqueueRun("ENG-21", ["shop-core"], "manual");
    };
    await expect(manualStart(() => ctx).start("ENG-21", ["shop-core"], "", true)).rejects.toThrow();
    expect(tracker.moves).toEqual(["t21 to Todo", "t21 to Backlog"]);
  });
});
