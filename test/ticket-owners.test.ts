import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "../src/attention.js";
import { getTicketInfo, saveTicketInfo, setCachedTicketStatus } from "../src/ticket-info.js";
import { syncTicketOwners, withOwners } from "../src/ticket-owners.js";
import { LinearTracker } from "../src/tracker/linear.js";
import type { Tracker } from "../src/tracker/tracker.js";
import type { Ticket } from "../src/types.js";

function ticket(identifier: string, assignee: string | null): Ticket {
  return {
    id: `id-${identifier}`,
    identifier,
    title: `Title of ${identifier}`,
    description: "",
    status: "In Progress",
    assigneeId: assignee,
    creatorId: null,
    owner: assignee ? { name: `Name ${assignee}`, email: `${assignee}@example.com`, url: "" } : null,
    labels: [],
    estimate: null,
    url: `https://linear.app/x/issue/${identifier}`,
  };
}

function item(name: string | null): AttentionItem {
  return { key: `merge:${name}`, kind: "merge", ticket: name, run: null, pr: null, text: "", more: [], since: "2026-12-20T12:00:00.000Z", ref: null };
}

function tracker(tickets: Ticket[], me = "u-me") {
  return { resolveUser: vi.fn(async () => me), ticketsNamed: vi.fn(async () => tickets) } as unknown as Tracker;
}

function owners(...names: (string | null)[]) {
  return withOwners(names.map(item)).map((i) => i.owner);
}

afterEach(() => vi.unstubAllGlobals());

describe("ticket owners", () => {
  it("tells my tickets from other people's and names the owner", async () => {
    await syncTicketOwners(tracker([ticket("ENG-1", "u-me"), ticket("ENG-2", "u-other")]), ["ENG-1", "ENG-2"]);
    expect(withOwners([item("ENG-1"), item("ENG-2")])).toMatchObject([
      { owner: "me", ownerName: "Name u-me" },
      { owner: "other", ownerName: "Name u-other" },
    ]);
    expect(getTicketInfo("ENG-2")?.title).toBe("Title of ENG-2");
  });

  it("follows a ticket that is reassigned", async () => {
    await syncTicketOwners(tracker([ticket("ENG-1", "u-me")]), ["ENG-1"]);
    await syncTicketOwners(tracker([ticket("ENG-1", "u-other")]), ["ENG-1"]);
    expect(owners("ENG-1")).toEqual(["other"]);
  });

  it("follows a Linear key that now belongs to someone else", async () => {
    const tickets = [ticket("ENG-1", "u-me")];
    await syncTicketOwners(tracker(tickets), ["ENG-1"]);
    await syncTicketOwners(tracker(tickets, "u-new"), ["ENG-1"]);
    expect(owners("ENG-1")).toEqual(["other"]);
  });

  it("says unknown when the ticket was never read, has no assignee, or I am not known", async () => {
    saveTicketInfo(ticket("ENG-1", "u-other"));
    expect(owners("ENG-1")).toEqual(["unknown"]);
    await syncTicketOwners(tracker([ticket("ENG-2", null)]), ["ENG-2"]);
    setCachedTicketStatus("ENG-3", "In Progress");
    expect(owners("ENG-1", "ENG-2", "ENG-3", "ENG-4", null)).toEqual(["other", "unknown", "unknown", "unknown", null]);
  });

  it("keeps the last known owners when Linear cannot be reached", async () => {
    await syncTicketOwners(tracker([ticket("ENG-1", "u-me")]), ["ENG-1"]);
    const down = { resolveUser: async () => { throw new Error("Linear is down"); }, ticketsNamed: async () => [] } as unknown as Tracker;
    await expect(syncTicketOwners(down, ["ENG-1"])).rejects.toThrow("Linear is down");
    expect(owners("ENG-1")).toEqual(["me"]);
  });

  it("asks for each ticket once and asks nothing for an empty list", async () => {
    const t = tracker([]);
    await syncTicketOwners(t, []);
    expect(t.resolveUser).not.toHaveBeenCalled();
    await syncTicketOwners(t, ["ENG-1", "ENG-1"]);
    expect(t.ticketsNamed).toHaveBeenCalledWith(["ENG-1"]);
  });
});

describe("LinearTracker.ticketsNamed", () => {
  it("reads tickets from several teams in one request", async () => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } })));
    vi.stubGlobal("fetch", fetched);
    await new LinearTracker("key").ticketsNamed(["ENG-1", "OPS-7", "ENG-2", "not a ticket"]);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetched.mock.calls[0]?.[1].body)).variables.filter).toEqual({
      or: [
        { team: { key: { eq: "ENG" } }, number: { in: [1, 2] } },
        { team: { key: { eq: "OPS" } }, number: { in: [7] } },
      ],
    });
  });

  it("asks nothing when no name is a ticket", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    expect(await new LinearTracker("key").ticketsNamed(["nope"])).toEqual([]);
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("Needs you on the Today page", () => {
  const source = readFileSync("src/dashboard/public/today.js", "utf8");
  const attention = [
    { key: "a", kind: "merge", ticket: "ENG-1", owner: "me" },
    { key: "b", kind: "merge", ticket: "ENG-2", owner: "other" },
    { key: "c", kind: "merge", ticket: "ENG-3", owner: "unknown" },
    { key: "lessons", kind: "lessons", ticket: null, owner: null },
  ];

  function page(saved: Record<string, string> = {}) {
    const context = createContext({ localStorage: { getItem: (key: string) => saved[key] ?? null }, state: { attention } });
    runInContext(source, context);
    return (code: string) => JSON.parse(runInContext(`JSON.stringify(${code})`, context) as string) as unknown;
  }

  it("starts on my tickets and keeps unknown owners and items with no ticket", () => {
    const read = page();
    expect(read("splitAttention(state).active.map((i) => i.key)")).toEqual(["a", "c", "lessons"]);
    expect(read("urgentCount(state)")).toBe(2);
  });

  it("shows everyone's tickets when that was chosen", () => {
    const read = page({ foreman_needs_scope: "all" });
    expect(read("splitAttention(state).active.map((i) => i.key)")).toEqual(["a", "b", "c", "lessons"]);
    expect(read("urgentCount(state)")).toBe(3);
  });
});
