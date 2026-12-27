import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordOptIn, recordReviews } from "../src/approvals.js";
import { claimCount } from "../src/claim.js";
import type { Context } from "../src/context.js";
import { journalForRun, journalForTicket, journalFromResult, JournalTail, parseAgentLine } from "../src/journal.js";
import { runScope } from "../src/run-context.js";
import { GAVE_UP } from "../src/markers.js";
import { answerQuestion, findQuestion, lastAnswerIndex, openQuestions, pendingQuestion, questionBody, questionThreads, saveQuestion, syncQuestions } from "../src/questions.js";
import type { Review } from "../src/github/client.js";
import type { Ticket, TicketComment } from "../src/types.js";
import { LinearCommentNotifier } from "../src/notifier/linear-comment.js";
import { FakeTracker } from "./fakes.js";

const ticket: Ticket = {
  id: "t1", identifier: "ENG-7", title: "Fix it", description: "", status: "Todo", assigneeId: "me", labels: ["foreman"], estimate: 1, url: "https://linear/ENG-7",
};

function comment(body: string, n: number): TicketComment {
  return { id: `c${n}`, body, createdAt: new Date(Date.UTC(2026, 10, 29, 10, n)).toISOString() };
}

function inRun<T>(id: string, work: () => T): T {
  return runScope.run({ id, ticket: "ENG-7", abort: new AbortController(), costUsd: 0 }, work);
}

function trackerContext(tracker: FakeTracker): Context {
  return { tracker, rules: { pick: { requiredLabels: ["foreman"] } } } as unknown as Context;
}

describe("agent journal lines", () => {
  it("keeps valid lines and drops junk, unknown kinds and huge lines", () => {
    expect(parseAgentLine('{"kind":"decision","text":"Use the cache","why":"faster"}')).toEqual({ kind: "decision", text: "Use the cache", why: "faster" });
    expect(parseAgentLine('{"kind":"approval","text":"I approve myself"}')).toBeNull();
    expect(parseAgentLine('{"kind":"decision","text":"  "}')).toBeNull();
    expect(parseAgentLine("not json")).toBeNull();
    expect(parseAgentLine(JSON.stringify({ kind: "note", text: "x".repeat(9000) }))).toBeNull();
  });

  it("tails the file into the run, waits for a full line, and redacts secrets", () => {
    process.env.GITHUB_TOKEN = "ghp_supersecretvalue";
    const dir = mkdtempSync(join(tmpdir(), "fm-journal-"));
    const path = join(dir, "journal.jsonl");
    writeFileSync(path, "stale line from an earlier try\n");
    inRun("aaaa0001", () => {
      const tail = new JournalTail(path, "ENG-7").start();
      appendFileSync(path, '{"kind":"understanding","text":"The summary is lost after a drop"}\n{"kind":"decision","text":"Keep token ghp_supersecretvalue out"');
      tail.drain(false);
      expect(journalForRun("aaaa0001").map((e) => e.kind)).toEqual(["understanding"]);
      appendFileSync(path, ',"why":"safety"}\n');
      tail.stop();
    });
    const entries = journalForRun("aaaa0001");
    expect(entries.map((e) => e.kind)).toEqual(["understanding", "decision"]);
    expect(entries[1]?.text).toBe("Keep token [GITHUB_TOKEN] out");
    expect(entries.every((e) => e.source === "agent")).toBe(true);
    delete process.env.GITHUB_TOKEN;
  });

  it("fills from the result only the kinds the live file did not write", () => {
    inRun("aaaa0002", () => {
      journalFromResult("ENG-7", { understanding: "u", purpose: "p", decisions: [{ text: "d1", why: "w" }] });
      journalFromResult("ENG-7", { understanding: "u2", purpose: "p2", decisions: [{ text: "d2", why: "" }] });
    });
    expect(journalForRun("aaaa0002").map((e) => `${e.kind}:${e.text}`)).toEqual(["understanding:u", "purpose:p", "decision:d1"]);
  });
});

describe("question threads on Linear", () => {
  const asked = (id: string, n: number, kind = "clarify") => comment(questionBody(id, "run1", { kind: kind as "clarify", text: "Which screen?", options: ["A", "B"] }), n);

  it("pairs a question with the next human comment and ignores foreman comments", () => {
    const comments = [comment("foreman: claimed (run r1)", 0), asked("11111111", 1), comment("foreman: claimed (run r2)", 2), comment("Screen A please", 3)];
    const [thread] = questionThreads(comments);
    expect(thread).toMatchObject({ id: "11111111", question: "Which screen?\n\n1. A\n2. B", answer: "Screen A please", decision: null, answerIndex: 3 });
    expect(pendingQuestion(comments)).toBeNull();
    expect(pendingQuestion(comments.slice(0, 3))?.id).toBe("11111111");
  });

  it("does not read Taken up or the owner tag as an answer", () => {
    const comments = [asked("11111111", 0), comment("Taken up", 1), comment(`https://linear.app/acme/profiles/dana ${GAVE_UP}`, 2)];
    expect(pendingQuestion(comments)?.id).toBe("11111111");
  });

  it("reads a dashboard answer marker with its decision", () => {
    const comments = [asked("22222222", 0, "approval"), comment("foreman: answer from the dashboard to question 22222222\n\nRejected. Too risky\n\n<!-- foreman answer=22222222 decision=reject -->", 1)];
    expect(questionThreads(comments)[0]).toMatchObject({ decision: "reject", answer: "Rejected. Too risky" });
  });

  it("lets a dashboard decision override an earlier free text reply", () => {
    const comments = [asked("77777777", 0, "approval"), comment("sounds fine", 1), comment("foreman: answer from the dashboard to question 77777777\n\nRejected. no\n\n<!-- foreman answer=77777777 decision=reject -->", 2)];
    expect(questionThreads(comments)[0]).toMatchObject({ decision: "reject", answerIndex: 2 });
  });

  it("does not take a Linear notice comment as the answer", async () => {
    const tracker = new FakeTracker([ticket]);
    await tracker.comment("t1", questionBody("88888888", "run1", { kind: "clarify", text: "Which?", options: [] }));
    const notifier = new LinearCommentNotifier(tracker);
    await notifier.send({ kind: "question", ticket: "ENG-7", ticketId: "t1", title: "Fix it", url: "", detail: "Which?" });
    await notifier.send({ kind: "failed", ticket: "ENG-7", ticketId: "t1", title: "Fix it", url: "", detail: "boom" });
    expect(tracker.posted).toHaveLength(2);
    expect(pendingQuestion(tracker.history)?.id).toBe("88888888");
  });

  it("counts claims only after the last answer", () => {
    const claim = (n: number) => comment(`foreman: claimed (run r${n})`, n);
    const comments = [claim(0), claim(1), asked("33333333", 2), comment("go ahead", 3), claim(4)];
    expect(lastAnswerIndex(comments)).toBe(3);
    expect(claimCount(comments)).toBe(1);
    expect(lastAnswerIndex([claim(0)])).toBe(-1);
  });
});

function seedQuestion(id: string, tracker: FakeTracker, kind: "clarify" | "approval" = "approval"): Promise<TicketComment> {
  saveQuestion({ id, run: "bbbb0001", ticket: "ENG-7", ticketId: "t1", kind, text: "Drop the old table?", options: [], askedAt: new Date().toISOString() });
  return tracker.comment("t1", questionBody(id, "bbbb0001", { kind, text: "Drop the old table?", options: [] }));
}

describe("syncing questions both ways", () => {
  it("marks a question answered from a Linear reply, without treating it as approval", async () => {
    const tracker = new FakeTracker([ticket]);
    await seedQuestion("44444444", tracker);
    await tracker.comment("t1", "yes do it");
    await syncQuestions(trackerContext(tracker));
    expect(findQuestion("44444444")).toMatchObject({ status: "answered", answer: "yes do it", decision: null, via: "linear", posted: true });
    expect(openQuestions()).toHaveLength(0);
    expect(journalForTicket("ENG-7").at(-1)).toMatchObject({ kind: "approval", source: "linear", text: "yes do it" });
  });

  it("posts a dashboard answer to Linear once", async () => {
    const tracker = new FakeTracker([ticket]);
    await seedQuestion("55555555", tracker);
    expect(answerQuestion("55555555", { answer: "fine", decision: "approve", by: "dashboard", via: "dashboard" })).toBe(true);
    expect(answerQuestion("55555555", { answer: "again", decision: "reject", by: "dashboard", via: "dashboard" })).toBe(false);
    await syncQuestions(trackerContext(tracker));
    await syncQuestions(trackerContext(tracker));
    const posted = tracker.posted.filter((b) => b.includes("_Foreman · Approved · ref 55555555_"));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("Approved. fine");
    expect(questionThreads(tracker.history)[0]).toMatchObject({ decision: "approve" });
    expect(findQuestion("55555555")?.posted).toBe(true);
  });

  it("does not post twice when the answer marker is already on Linear", async () => {
    const tracker = new FakeTracker([ticket]);
    await seedQuestion("66666666", tracker);
    answerQuestion("66666666", { answer: "ok", decision: null, by: "dashboard", via: "dashboard" });
    await tracker.comment("t1", "<!-- foreman answer=66666666 -->");
    const before = tracker.posted.length;
    await syncQuestions(trackerContext(tracker));
    expect(tracker.posted).toHaveLength(before);
    expect(findQuestion("66666666")?.posted).toBe(true);
  });
});

describe("approvals", () => {
  const review = (id: number | null, login: string, state: string): Review => ({ id, login, commitId: "abc", state, body: "", isBot: login.endsWith("[bot]"), submittedAt: "", url: "" });

  it("journals human approvals once and skips bots and comments", () => {
    const reviews = [review(1, "alice", "APPROVED"), review(2, "coderabbitai[bot]", "APPROVED"), review(3, "bob", "COMMENTED"), review(4, "bob", "CHANGES_REQUESTED"), review(null, "eve", "APPROVED")];
    recordReviews("ENG-7", "https://github.com/x/y/pull/1", reviews, new Set(["coderabbitai"]));
    recordReviews("ENG-7", "https://github.com/x/y/pull/1", reviews, new Set(["coderabbitai"]));
    expect(journalForTicket("ENG-7").map((e) => e.text)).toEqual(["alice approved the pull request", "bob requested changes on the pull request"]);
  });

  it("journals who opted the ticket in and who it is assigned to", async () => {
    const tracker = new FakeTracker([ticket]);
    tracker.optInFacts = {
      assignee: "Sam",
      labelsAdded: [
        { label: "foreman", by: "Ana", at: "2026-11-28T10:00:00Z" },
        { label: "Bug", by: "Ana", at: "2026-11-28T10:01:00Z" },
        { label: "foreman", by: "Lee", at: "2026-11-29T10:00:00Z" },
      ],
    };
    await recordOptIn(trackerContext(tracker), ticket);
    expect(journalForTicket("ENG-7").map((e) => `${e.kind}:${e.by}`)).toEqual(["approval:Lee", "note:"]);
  });

  it("notes when Linear history could not be read", async () => {
    const tracker = new FakeTracker([ticket]);
    tracker.optInFacts = new Error("field history not found");
    await recordOptIn(trackerContext(tracker), ticket);
    expect(journalForTicket("ENG-7")[0]?.text).toContain("field history not found");
  });
});
