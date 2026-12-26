import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { recordStream } from "../src/actions.js";
import { loadRules, loadWorkerConfig, type Rules } from "../src/config.js";
import type { Context } from "../src/context.js";
import { db } from "../src/db.js";
import { composeGuidelines } from "../src/guidelines.js";
import { recentEvents } from "../src/log.js";
import { currentRun, noteRunTask } from "../src/run-context.js";
import { withRun } from "../src/runs.js";
import { statePath } from "../src/state.js";
import { lessonsForRun, lessonsText, lessonsWithStatus, setLessonStatus } from "../src/supervisor/lessons.js";
import { backfillReviews, nextPendingReview, parseReview, reviewForRun, reviewPrompt, type ReviewFn, type ReviewInput, type ReviewResult } from "../src/supervisor/review.js";
import { drainReviews, resetSupervisor, reviewNext } from "../src/supervisor/supervisor.js";

const REPO = "Acme-Inc/shop-core";

function rules(review: Partial<Rules["supervisor"]["review"]> = {}): Rules {
  const base = loadRules(resolve("test/fixtures/worker.rules.yml"));
  return { ...base, supervisor: { ...base.supervisor, review: { ...base.supervisor.review, ...review } } };
}

const ctx = { rules: rules(), notify: { send: async () => undefined } } as unknown as Context;

let toolSeq = 0;

function step(command: string): void {
  const id = `r${toolSeq++}`;
  recordStream(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } }));
  recordStream(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: false }] } }));
}

async function finishedRun(withSteps: boolean): Promise<string> {
  let id = "";
  await withRun(ctx, { kind: "ticket", ticket: "ENG-7", repo: REPO, pr: null }, async () => {
    id = currentRun()?.id ?? "";
    noteRunTask({ prompt: "Fix ENG-7 by gating the route", guidelines: "Keep diffs small", cwd: "/work/repo" });
    if (withSteps) step("git commit -m wip");
    return { status: "done", detail: "PR opened" };
  });
  return id;
}

function reply(extra: Partial<NonNullable<ReviewResult["reply"]>> = {}): ReviewResult {
  return {
    costUsd: 0.05,
    reply: {
      verdict: "mixed",
      summary: "Made the fix but tried to commit.",
      problems: [{ severity: "warn", for: "setup", text: "No verify commands are set." }],
      lessons: [{ sameAs: null, scope: "repo", text: "Never run git commit, Foreman commits.", why: "The commit failed." }],
      ...extra,
    },
  };
}

function fakeReviewer(answers: (ReviewResult | Error)[]): { fn: ReviewFn; seen: ReviewInput[] } {
  const seen: ReviewInput[] = [];
  const fn: ReviewFn = async (_settings, input) => {
    seen.push(input);
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fn, seen };
}

beforeEach(() => {
  resetSupervisor();
  db().exec("delete from reviews; delete from lessons; delete from lesson_runs; delete from actions; delete from events; delete from runs;");
  rmSync(statePath("supervisor.json"), { force: true });
});

describe("run review", () => {
  it("queues a review only for runs with agent steps and keeps the task", async () => {
    await finishedRun(false);
    expect(nextPendingReview()).toBeNull();
    const id = await finishedRun(true);
    expect(nextPendingReview()).toBe(id);
    const reviewer = fakeReviewer([reply()]);
    await drainReviews(rules(), reviewer.fn);
    expect(reviewer.seen).toHaveLength(1);
    expect(reviewer.seen[0]?.task).toEqual({ prompt: "Fix ENG-7 by gating the route", guidelines: "Keep diffs small" });
    expect(reviewer.seen[0]?.run).toMatchObject({ id, ticket: "ENG-7", repo: REPO, status: "done" });
    expect(reviewPrompt(reviewer.seen[0] as ReviewInput)).toContain("git commit -m wip");
  });

  it("saves the review, learns a pending lesson and logs it on the run", async () => {
    const id = await finishedRun(true);
    await drainReviews(rules(), fakeReviewer([reply()]).fn);
    expect(reviewForRun(id)).toMatchObject({ status: "done", verdict: "mixed", costUsd: 0.05, problems: [{ for: "setup" }] });
    expect(lessonsForRun(id).map((l) => [l.scope, l.status, l.count])).toEqual([[REPO, "pending", 1]]);
    expect(recentEvents(id).map((e) => e.event).filter((e) => e.startsWith("supervisor.review")).sort()).toEqual(["supervisor.review", "supervisor.review_start"]);
    const status = JSON.parse(readFileSync(statePath("supervisor.json"), "utf8"));
    expect(status).toMatchObject({ reviewCalls: 1, reviewCostUsd: 0.05 });
  });

  it("merges a repeat lesson by id instead of adding a new one", async () => {
    const first = await finishedRun(true);
    await drainReviews(rules(), fakeReviewer([reply()]).fn);
    const lesson = lessonsForRun(first)[0];
    const second = await finishedRun(true);
    const reviewer = fakeReviewer([reply({ lessons: [{ sameAs: lesson?.id ?? 0, scope: "repo", text: "Never run git commit.", why: "Again." }] })]);
    await drainReviews(rules(), reviewer.fn);
    expect(reviewer.seen[0]?.known.map((l) => l.id)).toEqual([lesson?.id]);
    expect(lessonsWithStatus("pending")).toHaveLength(1);
    expect(lessonsForRun(second)[0]).toMatchObject({ id: lesson?.id, count: 2, lastRun: second });
  });

  it("ignores a sameAs id that is not a known lesson", async () => {
    await finishedRun(true);
    await drainReviews(rules(), fakeReviewer([reply({ lessons: [{ sameAs: 999, scope: "global", text: "Read the ticket first.", why: "x" }] })]).fn);
    expect(lessonsWithStatus("pending").map((l) => [l.scope, l.text])).toEqual([["global", "Read the ticket first."]]);
  });

  it("marks a failed review and does not retry it", async () => {
    const id = await finishedRun(true);
    const reviewer = fakeReviewer([new Error("claude crashed"), reply()]);
    await drainReviews(rules(), reviewer.fn);
    expect(reviewer.seen).toHaveLength(1);
    expect(reviewForRun(id)).toMatchObject({ status: "failed", problem: "claude crashed" });
    expect(lessonsWithStatus("pending")).toHaveLength(0);
  });

  it("waits when the daily limit is used, and does nothing when turned off", async () => {
    await finishedRun(true);
    const reviewer = fakeReviewer([reply()]);
    expect(await reviewNext(rules({ maxPerDay: 0 }), reviewer.fn)).toBe(false);
    expect(await reviewNext(rules({ enabled: false }), reviewer.fn)).toBe(false);
    expect(reviewer.seen).toHaveLength(0);
    expect(nextPendingReview()).not.toBeNull();
  });

  it("backfills ended runs that were never queued", async () => {
    const id = await finishedRun(true);
    db().exec("delete from reviews");
    expect(backfillReviews(24)).toBe(1);
    expect(backfillReviews(24)).toBe(0);
    const reviewer = fakeReviewer([reply()]);
    await drainReviews(rules(), reviewer.fn);
    expect(reviewer.seen[0]?.task).toBeNull();
    expect(reviewForRun(id)?.status).toBe("done");
  });

  it("reads only a valid reply", () => {
    expect(parseReview(`Here: ${JSON.stringify(reply().reply)}`)?.verdict).toBe("mixed");
    expect(parseReview('{"verdict":"great","summary":"x"}')).toBeNull();
    expect(parseReview("no json")).toBeNull();
  });
});

describe("lessons in prompts", () => {
  it("adds only approved lessons for this repo and all repos", async () => {
    await finishedRun(true);
    await drainReviews(rules(), fakeReviewer([reply({ lessons: [
      { sameAs: null, scope: "repo", text: "Repo lesson", why: "a" },
      { sameAs: null, scope: "global", text: "Global lesson", why: "b" },
      { sameAs: null, scope: "repo", text: "Dismissed lesson", why: "c" },
    ] })]).fn);
    const [repo, global, dismissed] = lessonsWithStatus("pending").sort((a, b) => a.id - b.id);
    expect(lessonsText([REPO, "global"])).toBe("");
    setLessonStatus(repo?.id ?? 0, "approved");
    setLessonStatus(global?.id ?? 0, "approved");
    setLessonStatus(dismissed?.id ?? 0, "dismissed");
    const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
    expect(composeGuidelines(config, resolve("."), "shop-core")).toContain("## Lessons from past runs\n\n1. Repo lesson\n2. Global lesson");
    expect(composeGuidelines(config, resolve("."), "shop-checks")).toContain("1. Global lesson");
    expect(composeGuidelines(config, resolve("."), "shop-checks")).not.toContain("Repo lesson");
  });
});
