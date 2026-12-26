import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { db } from "../src/db.js";
import { allPrsMerged, factDetails, openStatus, prStatuses, savePrStatus } from "../src/pr-status.js";
import { findRun, withRun } from "../src/runs.js";
import { getTicketInfo } from "../src/ticket-info.js";
import type { Ticket } from "../src/types.js";
import { prComments, watchAll } from "../src/watcher.js";

const REPO = "Acme-Inc/shop_web_app";
const PR_URL = `https://github.com/${REPO}/pull/999`;

function ticket(identifier: string, status: string): Ticket {
  return {
    id: `id-${identifier}`,
    identifier,
    title: `Fix ${identifier}`,
    description: "Details",
    status,
    assigneeId: "u1",
    creatorId: "qa-owner",
    owner: { name: "Alex", email: "alex@example.com", url: "https://linear.app/u1" },
    labels: ["foreman"],
    estimate: 2,
    url: `https://linear.app/acme/issue/${identifier}`,
  };
}

function makeCtx(tickets: Map<string, Ticket>, prState: "OPEN" | "MERGED" | "CLOSED") {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
  const moves: { ticketId: string; team: string; status: string }[] = [];
  const assigns: { ticketId: string; assigneeId: string | null }[] = [];
  const comments: { ticketId: string; body: string }[] = [];
  const ctx = {
    rules,
    config,
    runId: "test1234",
    tracker: {
      async getTicket(id: string) {
        const found = tickets.get(id);
        if (!found) throw new Error(`missing ticket ${id}`);
        return found;
      },
      async setAssignee(ticketId: string, assigneeId: string | null) {
        assigns.push({ ticketId, assigneeId });
        for (const t of tickets.values()) {
          if (t.id === ticketId) t.assigneeId = assigneeId;
        }
      },
      async comment(ticketId: string, body: string) {
        comments.push({ ticketId, body });
        return { id: `c${comments.length}`, body, createdAt: new Date().toISOString() };
      },
      async setStatus(ticketId: string, team: string, status: string) {
        moves.push({ ticketId, team, status });
        for (const t of tickets.values()) {
          if (t.id === ticketId) t.status = status;
        }
      },
    },
    github: {
      trustedAuthors: async (_repo: string, logins: string[]) => new Set(logins),
      async openPulls() {
        return [];
      },
      async pullBody() {
        return "## What\nFix\n\n## How to test\n1. Open the checkout and place an order. Expect: the note shows a HIGH label.\n\n## Tests\nvitest";
      },
      async pullState() {
        return {
          id: "PR_1",
          state: prState,
          draft: false,
          mergeState: prState === "MERGED" ? "CLEAN" : "UNKNOWN",
          changesBy: [],
        };
      },
    },
    git: {
      async removeTicketRepo() {},
      async cleanupTicket() {},
    },
    notify: {
      async send() {},
    },
  } as unknown as Context;
  return { ctx, moves, assigns, comments };
}

beforeEach(() => {
  db().exec("delete from runs; delete from pr_status; delete from seen; delete from ticket_info; delete from events;");
});

describe("PR merge tracking and QA transition", () => {
  it("waits for Ready for Deployment, then moves to In QA Review, assigns the creator and comments once", async () => {
    const tickets = new Map([["ENG-2839", ticket("ENG-2839", "In PR Review")]]);
    const { ctx, moves, assigns, comments } = makeCtx(tickets, "MERGED");
    let runId = "";
    await withRun(ctx, { kind: "ticket", ticket: "ENG-2839", repo: REPO, pr: PR_URL }, async () => {
      return { status: "done", detail: "1 PR ready to merge", pr: PR_URL };
    });
    const row = db().prepare("select id from runs where ticket = 'ENG-2839'").get() as { id: string };
    runId = row.id;
    savePrStatus({ pr: PR_URL, repo: REPO, ticket: "ENG-2839", at: new Date().toISOString(), state: "open", ready: true, left: [] });

    await watchAll(ctx);

    expect(prStatuses([PR_URL])[0]?.state).toBe("merged");
    expect(findRun(runId)?.detail).toBe("1 PR merged");
    expect(moves).toEqual([]);
    expect(comments).toEqual([]);

    tickets.get("ENG-2839")!.status = "Ready for Deployment";
    await watchAll(ctx);
    expect(moves).toEqual([{ ticketId: "id-ENG-2839", team: "ENG", status: "In QA Review" }]);
    expect(getTicketInfo("ENG-2839")?.status).toBe("In QA Review");
    expect(assigns).toEqual([{ ticketId: "id-ENG-2839", assigneeId: "qa-owner" }]);
    expect(comments).toEqual([
      {
        ticketId: "id-ENG-2839",
        body: "Fixed and merged to dev, ready for QA.\n\nTo test, open the checkout and place an order. Expect: the note shows a HIGH label.",
      },
    ]);

    tickets.get("ENG-2839")!.status = "QA failed";
    await watchAll(ctx);
    expect(moves).toHaveLength(1);
    expect(assigns).toHaveLength(1);
    expect(comments).toHaveLength(1);
  });

  it("gives up waiting for Ready for Deployment three days after the merge", async () => {
    const tickets = new Map([["ENG-2841", ticket("ENG-2841", "In PR Review")]]);
    const { ctx, moves, comments } = makeCtx(tickets, "MERGED");
    await withRun(ctx, { kind: "ticket", ticket: "ENG-2841", repo: REPO, pr: PR_URL }, async () => {
      return { status: "done", detail: "1 PR ready to merge", pr: PR_URL };
    });
    const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    savePrStatus({ pr: PR_URL, repo: REPO, ticket: "ENG-2841", at: old, state: "merged", ready: true, left: [] });

    await watchAll(ctx);
    tickets.get("ENG-2841")!.status = "Ready for Deployment";
    await watchAll(ctx);

    expect(moves).toEqual([]);
    expect(comments).toEqual([]);
  });

  it("skips the assign when the creator already owns the ticket", async () => {
    const owned = { ...ticket("ENG-2842", "Ready for Deployment"), creatorId: "u1" };
    const tickets = new Map([["ENG-2842", owned]]);
    const { ctx, moves, assigns, comments } = makeCtx(tickets, "MERGED");
    await withRun(ctx, { kind: "ticket", ticket: "ENG-2842", repo: REPO, pr: PR_URL }, async () => {
      return { status: "done", detail: "1 PR ready to merge", pr: PR_URL };
    });
    savePrStatus({ pr: PR_URL, repo: REPO, ticket: "ENG-2842", at: new Date().toISOString(), state: "open", ready: true, left: [] });

    await watchAll(ctx);

    expect(moves).toHaveLength(1);
    expect(assigns).toEqual([]);
    expect(comments).toHaveLength(1);
  });

  it("moves the ticket but keeps its owner when handToCreator is off", async () => {
    const tickets = new Map([["ENG-2843", ticket("ENG-2843", "Ready for Deployment")]]);
    const { ctx, moves, assigns, comments } = makeCtx(tickets, "MERGED");
    ctx.rules.statuses.handToCreator = false;
    await withRun(ctx, { kind: "ticket", ticket: "ENG-2843", repo: REPO, pr: PR_URL }, async () => {
      return { status: "done", detail: "1 PR ready to merge", pr: PR_URL };
    });
    savePrStatus({ pr: PR_URL, repo: REPO, ticket: "ENG-2843", at: new Date().toISOString(), state: "open", ready: true, left: [] });

    await watchAll(ctx);

    expect(moves).toHaveLength(1);
    expect(assigns).toEqual([]);
    expect(comments[0]?.body).toMatch(/^Fixed and merged to dev\.\n/);
  });

  it("leaves the ticket alone after a merge when no merged status is set", async () => {
    const tickets = new Map([["ENG-2844", ticket("ENG-2844", "In PR Review")]]);
    const { ctx, moves, assigns, comments } = makeCtx(tickets, "MERGED");
    ctx.rules.statuses.merged = null;
    ctx.rules.statuses.deployed = null;
    await withRun(ctx, { kind: "ticket", ticket: "ENG-2844", repo: REPO, pr: PR_URL }, async () => {
      return { status: "done", detail: "1 PR ready to merge", pr: PR_URL };
    });
    savePrStatus({ pr: PR_URL, repo: REPO, ticket: "ENG-2844", at: new Date().toISOString(), state: "open", ready: true, left: [] });

    await watchAll(ctx);

    expect([moves, assigns, comments]).toEqual([[], [], []]);
  });

  it("does not move an already-Done ticket backwards to QA on merge", async () => {
    const tickets = new Map([["ENG-2800", ticket("ENG-2800", "Done")]]);
    const { ctx, moves } = makeCtx(tickets, "MERGED");
    await withRun(ctx, { kind: "ticket", ticket: "ENG-2800", repo: REPO, pr: PR_URL }, async () => {
      return { status: "done", detail: "1 PR ready to merge", pr: PR_URL };
    });
    savePrStatus({ pr: PR_URL, repo: REPO, ticket: "ENG-2800", at: new Date().toISOString(), state: "open", ready: true, left: [] });

    await watchAll(ctx);

    expect(prStatuses([PR_URL])[0]?.state).toBe("merged");
    expect(moves).toEqual([]);
    expect(getTicketInfo("ENG-2800")?.status).toBe("Done");
  });

  it("checks multi-PR merged completeness accurately", () => {
    const a = "https://github.com/org/a/pull/1";
    const b = "https://github.com/org/b/pull/2";
    expect(allPrsMerged([a, b], [{ pr: a, repo: "org/a", ticket: "ENG-1", at: "", state: "merged", ready: false, left: [] }])).toBe(false);
    expect(
      allPrsMerged(
        [a, b],
        [
          { pr: a, repo: "org/a", ticket: "ENG-1", at: "", state: "merged", ready: false, left: [] },
          { pr: b, repo: "org/b", ticket: "ENG-1", at: "", state: "open", ready: true, left: [] },
        ],
      ),
    ).toBe(false);
    expect(
      allPrsMerged(
        [a, b],
        [
          { pr: a, repo: "org/a", ticket: "ENG-1", at: "", state: "merged", ready: false, left: [] },
          { pr: b, repo: "org/b", ticket: "ENG-1", at: "", state: "merged", ready: false, left: [] },
        ],
      ),
    ).toBe(true);
    expect(allPrsMerged([a], [{ pr: a, repo: "org/a", ticket: "ENG-1", at: "", state: "closed", ready: false, left: [] }])).toBe(false);
  });

  it("picks up bot CHANGES_REQUESTED review bodies and attaches them to Merge checklist", () => {
    const reviews = [
      { id: 1, login: "github-actions[bot]", isBot: true, state: "COMMENTED", commitId: "abc", body: "Walkthrough summary", submittedAt: "2026-12-06T10:00:00Z", url: "https://github.com/org/r/pull/1#r1" },
      { id: 2, login: "github-actions[bot]", isBot: true, state: "CHANGES_REQUESTED", commitId: "abc", body: "1. CheckoutPanel.tsx:900 still shows Offline while paused.", submittedAt: "2026-12-06T10:05:00Z", url: "https://github.com/org/r/pull/1#r2" },
      { id: 3, login: "coderabbitai[bot]", isBot: true, state: "APPROVED", commitId: "abc", body: "Looks good", submittedAt: "2026-12-06T10:06:00Z", url: "https://github.com/org/r/pull/1#r3" },
    ];
    const picked = prComments([], reviews);
    expect(picked).toHaveLength(1);
    expect(picked[0]?.author).toBe("github-actions[bot]");
    expect(picked[0]?.body).toContain("CheckoutPanel.tsx:900");

    const pull = { id: "PR_1", state: "OPEN" as const, draft: false, mergeState: "BLOCKED" as const, reviewDecision: "CHANGES_REQUESTED" as const, changesBy: ["github-actions"] };
    const snap = { threads: [], comments: picked, failed: [], ciPending: false };
    const details = factDetails(snap, pull.changesBy);
    expect(details.requests["github-actions"]?.text).toContain("CheckoutPanel.tsx:900");

    const status = openStatus("https://github.com/org/r/pull/1", "org/r", "ENG-2795", {
      threads: 0,
      failed: [],
      ciPending: false,
      reviewedHead: true,
      reviewers: ["github-actions"],
      bots: new Set(["github-actions"]),
      pull,
      details,
      pendingReviewers: new Set(["github-actions"]),
    });
    expect(status.ready).toBe(false);
    expect(status.left[0]).toMatchObject({ who: "agent", text: "github-actions requested changes in a review comment" });
    expect(status.left[0]?.details?.[0]?.text).toContain("CheckoutPanel.tsx:900");
  });
});
