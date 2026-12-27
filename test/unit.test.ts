import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimLine, claimRunId, isWorkerText, marker, markerTexts, readMarkers, signOff, withoutMarkers } from "../src/markers.js";
import { branchName, prTitle, slugify } from "../src/naming.js";
import { db, DB_FILE } from "../src/db.js";
import { findRun, saveRun } from "../src/runs.js";
import { blockingThreads, decideWatch, isNonBlockingBotThread, newWork, reasonsFor, watermark, type PrSnapshot, type WatchState } from "../src/watch-decision.js";
import { reviewThread } from "./fakes.js";
import { excerpt, factDetails, leftToDo, openStatus, reviewEnd, type PrFacts, type PrStatus } from "../src/pr-status.js";
import type { PullState } from "../src/github/client.js";

describe("naming", () => {
  it("builds a short kebab branch and drops ticket ids and brackets", () => {
    expect(branchName("fix", "[Checkout] ENG-12 Summary not shown after a drop (iframe)")).toBe("fix/summary-not-shown-after-drop");
  });

  it("pads a one word title", () => {
    expect(slugify("Refactor")).toBe("refactor-change");
  });

  it("formats the title with optional scope and no full stop", () => {
    expect(prTitle("fix", "checkout", "Show summary after a drop.", "ENG-1")).toBe("fix(checkout): Show summary after a drop (ENG-1)");
    expect(prTitle("feat", null, "Add export", "ENG-2")).toBe("feat: Add export (ENG-2)");
  });
});

describe("markers", () => {
  it("round trips fields", () => {
    const text = `hello\n${marker({ round: 2, cost: "1.5000", sha: "abc" })}`;
    expect(readMarkers(text)).toEqual([{ round: "2", cost: "1.5000", sha: "abc" }]);
  });

  it("signs off in plain words and reads it back", () => {
    expect(signOff("Handed over")).toBe("_Foreman · Handed over_");
    expect(signOff("Approval request", "ab12cd34")).toBe("_Foreman · Approval request · ref ab12cd34_");
    expect(readMarkers(`Ship it?\n\n${signOff("Approval request", "ab12cd34")}`)).toEqual([{ question: "ab12cd34", kind: "approval" }]);
    expect(readMarkers(`Go.\n\n${signOff("Approved", "ab12cd34")}`)).toEqual([{ answer: "ab12cd34", decision: "approve" }]);
    expect(readMarkers(`Please add tax.\n\n${signOff("Handed over")}`)).toEqual([{ answer: "", decision: "handed" }]);
    expect(readMarkers(`PASS\n\n${signOff("Staging check", 12)}`)).toEqual([{ staging: "12" }]);
  });

  it("still reads the sign-off after Linear rewrites the italics", () => {
    for (const line of ["*Foreman · Rejected · ref ab12cd34*", "Foreman · Rejected · ref ab12cd34", "_Foreman · Rejected · ref ab12cd34_\n"]) {
      expect(readMarkers(`No.\n\n${line}`)).toEqual([{ answer: "ab12cd34", decision: "reject" }]);
      expect(withoutMarkers(`No.\n\n${line}`)).toBe("No.");
      expect(isWorkerText(`No.\n\n${line}`)).toBe(true);
    }
  });

  it("does not take a person's words for a sign-off", () => {
    for (const text of ["Foreman · Approved looks odd", "> _Foreman · Approved · ref ab12cd34_\n\nWhat is this?", "I asked Foreman · Handed over"]) {
      expect(readMarkers(text)).toEqual([]);
      expect(withoutMarkers(text)).toBe(text);
    }
  });

  it("keeps old hidden marks working next to the sign-off", () => {
    const old = marker({ staging: 12 });
    expect(withoutMarkers(`Done\n\n${old}`)).toBe("Done");
    expect(markerTexts(`Done\n\n${old}`)).toEqual([old]);
    expect(markerTexts(`Done\n\n${signOff("Staging check", 12)}`)).toEqual([signOff("Staging check", 12)]);
  });

  it("reads a claim run id", () => {
    expect(claimRunId(claimLine("ab12cd34"))).toBe("ab12cd34");
    expect(claimRunId("unrelated")).toBeNull();
  });
});

const limits = { fixRounds: 3, conflictRounds: 5, costCapUsd: 5, reviewWaitHours: 2 };

function state(over: Partial<WatchState> = {}): WatchState {
  return { headSha: "s", reviewedHead: true, headAgeHours: 0, ciPending: false, open: 2, reasons: ["x left 2 new review comments"], rounds: 0, spentUsd: 1, notified: new Set(), ...over };
}

describe("decideWatch", () => {
  it("waits for a review and for CI on the head commit", () => {
    expect(decideWatch(state({ reviewedHead: false }), limits)).toEqual({ kind: "wait" });
    expect(decideWatch(state({ ciPending: true }), limits)).toEqual({ kind: "wait" });
  });

  it("flags a missing review after the wait", () => {
    expect(decideWatch(state({ reviewedHead: false, headAgeHours: 3, reasons: [] }), limits)).toEqual({ kind: "notify", notice: "no-review" });
  });

  it("acts on new work once the wait is over even without a review", () => {
    expect(decideWatch(state({ reviewedHead: false, headAgeHours: 3 }), limits)).toEqual({ kind: "fix", round: 1, reasons: ["x left 2 new review comments"] });
  });

  it("reports ready once per head commit", () => {
    expect(decideWatch(state({ open: 0, reasons: [] }), limits)).toEqual({ kind: "notify", notice: "ready" });
    expect(decideWatch(state({ open: 0, reasons: [], notified: new Set(["ready:s"]) }), limits)).toEqual({ kind: "wait" });
  });

  it("asks for a person when handled items stay open", () => {
    expect(decideWatch(state({ reasons: [] }), limits)).toEqual({ kind: "notify", notice: "left-open" });
  });

  it("fixes until the round cap, then notifies", () => {
    expect(decideWatch(state({ rounds: 2 }), limits)).toEqual({ kind: "fix", round: 3, reasons: ["x left 2 new review comments"] });
    expect(decideWatch(state({ rounds: 3 }), limits)).toEqual({ kind: "notify", notice: "fix-cap-reached" });
  });

  it("stops at the cost cap", () => {
    expect(decideWatch(state({ spentUsd: 5 }), limits)).toEqual({ kind: "notify", notice: "cost-cap-reached" });
  });
});

describe("new PR work", () => {
  const old = reviewThread("old", "2026-01-01T00:00:00.000Z");
  const fresh = reviewThread("fresh", "2026-01-03T00:00:00.000Z");
  const humanReply = { ...old, lastAuthor: "alex", lastBody: "Not needed", lastAt: "2026-01-03T00:00:00.000Z", lastIsBot: false };
  const botReply = { ...old, lastAuthor: "coderabbitai", lastBody: "Thanks", lastAt: "2026-01-03T00:00:00.000Z", lastIsBot: true };
  const failed = { name: "test", url: "", summary: "", checkRunId: null, jobId: null };
  const snap: PrSnapshot = { threads: [old, fresh, humanReply, botReply], comments: [{ author: "ali", body: "b", url: "", at: "2026-01-04T00:00:00.000Z" }], failed: [failed], ciPending: false };
  const seenAt = "2026-01-02T00:00:00.000Z";

  it("keeps only items after the last round, counting human replies but not bot replies", () => {
    const work = newWork(snap, { seenAt, ciSha: null }, "abcdef12");
    expect(work.threads.map((t) => t.lastBody)).toEqual(["fresh", "Not needed"]);
    expect(reasonsFor(work, seenAt, "abcdef12")).toEqual(["coderabbitai left 1 new review comment", "alex replied on 1 review thread", "ali posted 1 new PR comment", "CI failed on abcdef1: test"]);
  });

  it("skips CI failures already handed to a round on the same commit", () => {
    expect(newWork(snap, { seenAt, ciSha: "abcdef12" }, "abcdef12").failed).toEqual([]);
    expect(newWork(snap, { seenAt, ciSha: "abcdef12" }, "99999999").failed).toHaveLength(1);
  });

  it("gives a check that also fails on the base one round, then stops asking for it", () => {
    const both = { ...snap, failed: [{ ...failed, onBase: true }, { ...failed, name: "lint" }] };
    expect(newWork(both, { seenAt, ciSha: null }, "a").failed.map((f) => f.name)).toEqual(["test", "lint"]);
    expect(newWork(both, { seenAt, ciSha: "old", ciTried: true }, "a").failed.map((f) => f.name)).toEqual(["lint"]);
  });

  it("treats everything as new before the first round and marks the latest time seen", () => {
    expect(newWork(snap, { seenAt: null, ciSha: null }, "a").threads).toHaveLength(4);
    expect(watermark(snap)).toBe("2026-01-04T00:00:00.000Z");
  });

  it("ignores non-blocking bot suggestions unless a human replies, and triggers on merge conflicts", () => {
    const nonBlocking = { ...reviewThread("Suggestion (non-blocking): rename this variable"), author: "github-actions", firstIsBot: true, lastIsBot: true };
    const nitWithHuman = { ...nonBlocking, lastAuthor: "alex", lastBody: "Please rename it", lastIsBot: false };
    const blocking = { ...reviewThread("Bug: null pointer dereference"), author: "github-actions", firstIsBot: true, lastIsBot: true };
    expect(isNonBlockingBotThread(nonBlocking)).toBe(true);
    expect(isNonBlockingBotThread(nitWithHuman)).toBe(false);
    expect(blockingThreads([nonBlocking, nitWithHuman, blocking])).toEqual([nitWithHuman, blocking]);
    const conflictSnap: PrSnapshot = { threads: [], comments: [], failed: [], ciPending: false, conflictBase: "dev" };
    const w = newWork(conflictSnap, { seenAt: null, ciSha: null, conflictSha: null }, "abc1234");
    expect(w.conflictBase).toBe("dev");
    expect(reasonsFor(w, null, "abc1234")).toEqual(["Merge conflict with dev"]);
    expect(newWork(conflictSnap, { seenAt: null, ciSha: null, conflictSha: "abc1234" }, "abc1234").conflictBase).toBeUndefined();
  });
});

describe("runs table upgrade", () => {
  it("adds the new columns to an old database and puts ticket runs with a PR back in review once", () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-db-"));
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const oldDb = new DatabaseSync(join(dir, DB_FILE));
    oldDb.exec("create table runs (id text primary key, kind text not null, ticket text not null, repo text not null, pr text, owner text not null, pid integer not null, started_at text not null, ended_at text, status text not null, cost_usd real not null default 0, detail text not null default '')");
    const old = oldDb.prepare("insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, status) values (?, ?, 'ENG-1', 'a/b', ?, 'me', 1, '2026-01-01', 'done')");
    old.run("withpr00", "ticket", "https://github.com/a/b/pull/1");
    old.run("nopr0000", "ticket", null);
    old.run("fixrun00", "fix", "https://github.com/a/b/pull/1");
    oldDb.close();
    const before = process.env.FOREMAN_STATE;
    process.env.FOREMAN_STATE = dir;
    try {
      db();
      saveRun({ id: "up9rade0", kind: "fix", ticket: "ENG-1", repo: "a/b", pr: null, owner: "me", pid: 1, startedAt: new Date().toISOString(), endedAt: null, status: "running", costUsd: 0, detail: "", reason: "CI failed" });
      expect(findRun("up9rade0")?.reason).toBe("CI failed");
      expect([findRun("withpr00")?.status, findRun("nopr0000")?.status, findRun("fixrun00")?.status]).toEqual(["review", "done", "done"]);
    } finally {
      if (before === undefined) delete process.env.FOREMAN_STATE;
      else process.env.FOREMAN_STATE = before;
    }
  });
});

describe("what is left on a PR", () => {
  const pull: PullState = { state: "OPEN", draft: false, mergeState: "CLEAN", reviewDecision: "", changesBy: [] };
  const facts = (over: Partial<PrFacts> = {}): PrFacts => ({ threads: 0, failed: [], ciPending: false, reviewedHead: true, reviewers: ["coderabbitai"], bots: new Set(["coderabbitai"]), pull, ...over });
  const status = (state: PrStatus["state"], ready: boolean): PrStatus => ({ pr: "", repo: "", ticket: "", at: "", state, ready, left: [] });

  it("is ready only when nothing is left and GitHub can merge", () => {
    expect(openStatus("u", "r", "ENG-1", facts()).ready).toBe(true);
    const blocked = openStatus("u", "r", "ENG-1", facts({ pull: { ...pull, mergeState: "BLOCKED" } }));
    expect(blocked).toMatchObject({ ready: false, left: [{ who: "you", text: "GitHub still blocks the merge (blocked)" }] });
    expect(openStatus("u", "r", "ENG-1", facts({ ciPending: true })).ready).toBe(false);
  });

  it("says who acts on each item", () => {
    const left = leftToDo(facts({ threads: 2, failed: ["test"], reviewedHead: false, pull: { ...pull, mergeState: "BLOCKED", changesBy: ["coderabbitai", "alice"] } }));
    expect(left).toEqual([
      { who: "agent", text: "2 review threads still open" },
      { who: "agent", text: "CI failing: test" },
      { who: "wait", text: "Waiting for coderabbitai to review the latest commit" },
      { who: "wait", text: "coderabbitai requested changes and has to review again" },
      { who: "you", text: "alice requested changes and has to approve or dismiss them" },
    ]);
    expect(leftToDo(facts({ pull: { ...pull, mergeState: "DIRTY" } }))).toEqual([{ who: "agent", text: "Merge conflict with the base branch" }]);
  });

  it("names each failed check and quotes each open comment", () => {
    const snap: PrSnapshot = {
      threads: [{ ...reviewThread("_⚠️ Potential issue_ | _🟠 Major_\n\n**Guard the null user.**\n\n<details><summary>Fix</summary>diff</details>\n<!-- fingerprint -->"), lastAuthor: "alice" }],
      comments: [{ author: "github-actions", body: "Blocking: tests fail on parse_user", url: "https://github.com/c/1", at: "2026-01-01T00:00:00Z" }],
      failed: [{ name: "Typecheck and unit tests", url: "https://github.com/run/1", summary: "", checkRunId: 1, jobId: null }],
      ciPending: false,
    };
    const left = leftToDo(facts({ threads: 1, failed: ["Typecheck and unit tests"], pull: { ...pull, changesBy: ["github-actions"] }, details: factDetails(snap, ["github-actions"]) }));
    expect(left[0]?.details).toEqual([{ title: "a.txt:1", by: "coderabbitai, last reply by alice", text: "⚠️ Potential issue | 🟠 Major Guard the null user.", url: "u" }]);
    expect(left[1]?.details?.[0]).toMatchObject({ title: "Typecheck and unit tests", by: "CI check", url: "https://github.com/run/1" });
    expect(left[2]?.details?.[0]).toMatchObject({ by: "github-actions", text: "Blocking: tests fail on parse_user" });
    expect(excerpt("x".repeat(400))).toHaveLength(280);
  });

  it("ends the review only when every PR is merged, ready or closed", () => {
    expect(reviewEnd([], [])).toBeNull();
    expect(reviewEnd(["a", "b"], [status("merged", false)])).toBeNull();
    expect(reviewEnd(["a", "b"], [status("merged", false), status("open", false)])).toBeNull();
    expect(reviewEnd(["a", "b"], [status("merged", false), status("open", true)])).toEqual({ status: "done", detail: "1 PR merged, 1 PR ready to merge" });
    expect(reviewEnd(["a"], [status("closed", false)])).toEqual({ status: "stopped", detail: "1 PR closed without merging" });
  });
});
