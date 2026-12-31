import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { db } from "../src/db.js";
import { GitHub, type PullRef } from "../src/github/client.js";
import { prStatuses, savePrStatus } from "../src/pr-status.js";
import { findRun, withRun } from "../src/runs.js";
import type { Ticket } from "../src/types.js";
import { watchAll, watchMerges } from "../src/watcher.js";

const REPO = "acme/shop-web";
const FIRST = `https://github.com/${REPO}/pull/1`;
const SECOND = `https://github.com/${REPO}/pull/2`;

interface Setup {
  ctx: Context;
  tickets: Map<string, Ticket>;
  states: Map<string, string>;
  moves: string[];
  comments: string[];
  cleaned: string[];
  asked: PullRef[][];
}

function ticket(identifier: string, status: string): Ticket {
  return {
    id: `id-${identifier}`,
    identifier,
    title: `Fix ${identifier}`,
    description: "Details",
    status,
    assigneeId: "u1",
    creatorId: "qa-owner",
    owner: { name: "Sam Lee", email: "sam@example.com", url: "https://linear.app/u1" },
    labels: [],
    estimate: 2,
    url: `https://linear.app/acme/issue/${identifier}`,
  };
}

function setup(): Setup {
  const tickets = new Map(["ENG-1", "ENG-2"].map((id) => [id, ticket(id, "Ready for Deployment")]));
  const states = new Map([
    [FIRST, "OPEN"],
    [SECOND, "OPEN"],
  ]);
  const moves: string[] = [];
  const comments: string[] = [];
  const cleaned: string[] = [];
  const asked: PullRef[][] = [];
  const ctx = {
    rules: loadRules(resolve("test/fixtures/worker.rules.yml")),
    config: loadWorkerConfig(resolve("test/fixtures/worker.config.yml")),
    runId: "test1234",
    tracker: {
      getTicket: async (id: string) => tickets.get(id),
      setAssignee: async () => undefined,
      comment: async (ticketId: string) => comments.push(ticketId),
      setStatus: async (ticketId: string, _team: string, status: string) => {
        moves.push(`${ticketId} ${status}`);
        for (const t of tickets.values()) if (t.id === ticketId) t.status = status;
      },
    },
    github: {
      trustedAuthors: async (_repo: string, logins: string[]) => new Set(logins),
      openPulls: async () => [],
      pullBody: async () => "## How to test\n1. Open the cart. Expect: it opens.",
      pullState: async (_repo: string, number: number) => ({ id: "PR", state: states.get(number === 1 ? FIRST : SECOND), draft: false, mergeState: "CLEAN", reviewDecision: "", changesBy: [] }),
      pullStates: async (pulls: PullRef[]) => {
        asked.push(pulls);
        return new Map(pulls.map((p) => [p.url, states.get(p.url)]));
      },
    },
    git: { removeTicketRepo: async () => undefined, cleanupTicket: async (id: string) => cleaned.push(id) },
    notify: { send: async () => undefined },
  } as unknown as Context;
  return { ctx, tickets, states, moves, comments, cleaned, asked };
}

async function openedPr(ctx: Context, id: string, pr: string): Promise<string> {
  await withRun(ctx, { kind: "ticket", ticket: id, repo: REPO, pr }, async () => ({ status: "review", detail: "1 PR open", pr }));
  savePrStatus({ pr, repo: REPO, ticket: id, at: new Date().toISOString(), state: "open", ready: false, left: [] });
  return (db().prepare("select id from runs where ticket = ? and pr = ?").get(id, pr) as { id: string }).id;
}

function heldFix(ctx: Context, id: string, pr: string, parent: string): { finish: () => Promise<void> } {
  let release = (): void => undefined;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const run = withRun(ctx, { kind: "fix", ticket: id, repo: REPO, pr, parent }, async () => {
    await held;
    return { status: "done", detail: "fixed" };
  });
  return {
    finish: async () => {
      release();
      await run;
    },
  };
}

beforeEach(() => {
  db().exec("delete from runs; delete from pr_status; delete from seen; delete from ticket_info; delete from events;");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("quick merge check", () => {
  it("hands a merged ticket to QA while a fix round is still running on another PR", async () => {
    const s = setup();
    const merged = await openedPr(s.ctx, "ENG-1", FIRST);
    const other = await openedPr(s.ctx, "ENG-2", SECOND);
    const fix = heldFix(s.ctx, "ENG-2", SECOND, other);
    s.states.set(FIRST, "MERGED");

    await watchMerges(s.ctx);

    expect(findRun(merged)).toMatchObject({ status: "done", detail: "1 PR merged" });
    expect(prStatuses([FIRST])[0]?.state).toBe("merged");
    expect(s.moves).toEqual(["id-ENG-1 In QA Review"]);
    expect(s.comments).toEqual(["id-ENG-1"]);
    expect(findRun(other)?.status).toBe("review");
    await fix.finish();
  });

  it("asks about all open PRs in one request and leaves open ones alone", async () => {
    const s = setup();
    const first = await openedPr(s.ctx, "ENG-1", FIRST);
    await openedPr(s.ctx, "ENG-2", SECOND);

    await watchMerges(s.ctx);

    expect(s.asked.map((pulls) => pulls.map((p) => p.number).sort())).toEqual([[1, 2]]);
    expect(findRun(first)?.status).toBe("review");
    expect([s.moves, s.comments, s.cleaned]).toEqual([[], [], []]);
  });

  it("leaves a ticket alone while a run works on it, then picks it up", async () => {
    const s = setup();
    const opened = await openedPr(s.ctx, "ENG-1", FIRST);
    const fix = heldFix(s.ctx, "ENG-1", FIRST, opened);
    s.states.set(FIRST, "MERGED");

    await watchMerges(s.ctx);
    expect([s.moves, s.cleaned]).toEqual([[], []]);

    await fix.finish();
    await watchMerges(s.ctx);
    expect(s.moves).toEqual(["id-ENG-1 In QA Review"]);
    expect(s.cleaned).toEqual(["ENG-1"]);
  });

  it("hands over as soon as the deploy moves the ticket, without waiting for a full pass", async () => {
    const s = setup();
    s.tickets.get("ENG-1")!.status = "In PR Review";
    await openedPr(s.ctx, "ENG-1", FIRST);
    s.states.set(FIRST, "MERGED");

    await watchMerges(s.ctx);
    expect(prStatuses([FIRST])[0]?.state).toBe("merged");
    expect(s.moves).toEqual([]);

    s.tickets.get("ENG-1")!.status = "Ready for Deployment";
    await watchMerges(s.ctx);
    await watchMerges(s.ctx);
    expect(s.moves).toEqual(["id-ENG-1 In QA Review"]);
    expect(s.comments).toEqual(["id-ENG-1"]);
  });

  it("comments once when the quick check and a full pass see the merge together", async () => {
    const s = setup();
    await openedPr(s.ctx, "ENG-1", FIRST);
    s.states.set(FIRST, "MERGED");

    await Promise.all([watchAll(s.ctx), watchMerges(s.ctx), watchMerges(s.ctx)]);

    expect(s.moves).toEqual(["id-ENG-1 In QA Review"]);
    expect(s.comments).toEqual(["id-ENG-1"]);
  });

  it("stops a review when its PR is closed without merging", async () => {
    const s = setup();
    const run = await openedPr(s.ctx, "ENG-1", FIRST);
    s.states.set(FIRST, "CLOSED");

    await watchMerges(s.ctx);

    expect(findRun(run)).toMatchObject({ status: "stopped", detail: "1 PR closed without merging" });
    expect([s.moves, s.comments]).toEqual([[], []]);
  });
});

describe("pullStates", () => {
  it("reads many PRs at once and skips a repo it cannot open", async () => {
    const sent: { variables: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      const reply = { data: { p0: { pullRequest: { state: "MERGED" } }, p1: null }, errors: [{ message: "Could not resolve to a Repository" }] };
      return new Response(JSON.stringify(reply), { status: 200 });
    });

    const states = await new GitHub("token").pullStates([
      { url: FIRST, repo: REPO, number: 1 },
      { url: "https://github.com/acme/pricing/pull/7", repo: "acme/pricing", number: 7 },
    ]);

    expect([...states]).toEqual([[FIRST, "MERGED"]]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.variables).toEqual({ owner0: "acme", name0: "shop-web", number0: 1, owner1: "acme", name1: "pricing", number1: 7 });
  });
});
