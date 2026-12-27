import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { attentionItems, type AttentionItem } from "../src/attention.js";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { halt } from "../src/control.js";
import { activeHolds, holdWork, releaseHold } from "../src/holds.js";
import { insights } from "../src/insights.js";
import { recentEvents } from "../src/log.js";
import { savePrStatus, prStatuses, type LeftItem, type PrStatus } from "../src/pr-status.js";
import { saveQuestion } from "../src/questions.js";
import { checkTicketRules, rulesForTicket } from "../src/rules-file.js";
import { groupRuns } from "../src/run-groups.js";
import { loadRuns, saveRun, type RunRecord } from "../src/runs.js";
import { createStagingCheck, finishStagingCheck } from "../src/staging-store.js";
import { statePath } from "../src/state.js";
import { watchAll } from "../src/watcher.js";

const RULES = resolve("test/fixtures/worker.rules.yml");
const NOW = new Date("2026-12-20T12:00:00.000Z");
const REPO = "Acme-Inc/shop-core";

function hoursAgo(n: number): string {
  return new Date(NOW.getTime() - n * 3_600_000).toISOString();
}

function url(n: number): string {
  return `https://github.com/${REPO}/pull/${n}`;
}

function run(id: string, ticket: string, over: Partial<RunRecord> = {}): RunRecord {
  return { id, kind: "ticket", ticket, repo: REPO, pr: null, owner: "me", pid: process.pid, startedAt: hoursAgo(10), endedAt: hoursAgo(9), status: "review", costUsd: 2, detail: "", reason: "", parent: null, ...over };
}

function status(n: number, ticket: string, over: Partial<PrStatus> = {}): PrStatus {
  return { pr: url(n), repo: REPO, ticket, at: hoursAgo(5), state: "open", ready: false, left: [], ...over };
}

function yours(text: string): LeftItem {
  return { who: "you", text };
}

function items(): AttentionItem[] {
  return attentionItems(groupRuns(loadRuns()), NOW);
}

function kinds(): string[] {
  return items().map((i) => `${i.kind}:${i.ticket}`);
}

function eventCount(name: string): number {
  return recentEvents(null).filter((e) => e.event === name).length;
}

describe("held work", () => {
  it("logs once per cause and keeps the first time it was held", () => {
    holdWork("ENG-1", url(1), "daily spend cap reached: $25.17 of $25", new Date(hoursAgo(8)));
    holdWork("ENG-1", url(1), "daily spend cap reached: $58.68 of $25", new Date(hoursAgo(1)));
    expect(eventCount("guard.blocked")).toBe(1);
    expect(activeHolds(NOW)).toMatchObject([{ since: hoursAgo(8), lastAt: hoursAgo(1), reason: "daily spend cap reached: $58.68 of $25" }]);
    holdWork("ENG-1", url(1), "daily run cap reached: 30 of 30 runs", NOW);
    expect(eventCount("guard.blocked")).toBe(2);
  });

  it("releases once and forgets holds that nobody refreshed for a day", () => {
    holdWork("ENG-1", null, "daily run cap reached: 1 of 1 runs", new Date(hoursAgo(30)));
    expect(activeHolds(NOW)).toEqual([]);
    releaseHold("ENG-1", null);
    releaseHold("ENG-1", null);
    expect(eventCount("guard.released")).toBe(1);
  });

  it("does not record a hold while Foreman is halted", () => {
    halt("stop", "test");
    holdWork("ENG-1", url(1), "the worker is halted (stop)", NOW);
    expect(activeHolds(NOW)).toEqual([]);
  });
});

describe("attentionItems", () => {
  it("ranks questions, merges, held work, blockers and failures", () => {
    saveRun(run("aaaaaaaa", "ENG-1", { pr: url(1) }));
    saveRun(run("bbbbbbbb", "ENG-2", { pr: url(2) }));
    saveRun(run("cccccccc", "ENG-3", { pr: url(3) }));
    saveRun(run("dddddddd", "ENG-4", { status: "failed", detail: "tests failed" }));
    saveRun(run("eeeeeeee", "ENG-5", { status: "question" }));
    savePrStatus(status(1, "ENG-1", { left: [yours("Needs an approving review"), yours("The PR is a draft")] }));
    savePrStatus(status(2, "ENG-2", { ready: true }));
    savePrStatus(status(3, "ENG-3", { left: [yours("Fix round limit reached")] }));
    holdWork("ENG-3", url(3), "daily run cap reached: 10 of 10 runs", NOW);
    saveQuestion({ id: "12345678", run: "eeeeeeee", ticket: "ENG-5", ticketId: "t5", kind: "clarify", text: "Which one?", options: [], askedAt: hoursAgo(3) });
    expect(kinds()).toEqual(["question:ENG-5", "merge:ENG-2", "held:ENG-3", "blocked:ENG-1", "failed:ENG-4"]);
    expect(items().find((i) => i.kind === "blocked")?.more).toEqual(["The PR is a draft"]);
  });

  it("leaves out work the agent is on, replaced failures and PRs with nothing for you", () => {
    saveRun(run("aaaaaaaa", "ENG-1", { pr: url(1), status: "running", startedAt: new Date().toISOString(), endedAt: null }));
    savePrStatus(status(1, "ENG-1", { left: [yours("Needs an approving review")] }));
    saveRun(run("bbbbbbbb", "ENG-2", { status: "failed" }));
    saveRun(run("cccccccc", "ENG-2", { startedAt: hoursAgo(2), endedAt: hoursAgo(1), pr: url(2) }));
    savePrStatus(status(2, "ENG-2", { left: [{ who: "wait", text: "CI is still running" }] }));
    expect(kinds()).toEqual([]);
  });

  it("shows a failed staging check until a newer one passes", () => {
    const at = new Date();
    const make = (result: "failed" | "passed") => {
      const check = createStagingCheck({ ticket: "ENG-9", run: null, pr: null, repo: REPO, phase: "after_merge", targetUrl: "https://stg.example.com" });
      finishStagingCheck(check.id, { status: result, summary: `it ${result}`, details: { checks: [], consoleErrors: [], networkErrors: [] }, screenshots: [], costUsd: 0 });
    };
    make("failed");
    expect(attentionItems([], at).map((i) => i.text)).toEqual(["it failed"]);
    make("passed");
    expect(attentionItems([], at)).toEqual([]);
  });

  it("keeps the time a PR started waiting on you across polls", () => {
    savePrStatus(status(1, "ENG-1", { left: [yours("Needs an approving review")] }));
    savePrStatus(status(1, "ENG-1", { at: hoursAgo(1), left: [yours("Needs an approving review")] }));
    expect(items()[0]?.since).toBe(hoursAgo(5));
    savePrStatus(status(1, "ENG-1", { at: NOW.toISOString(), left: [], ready: true }));
    expect(prStatuses([url(1)])[0]?.since).toBe(NOW.toISOString());
  });
});

describe("insights", () => {
  it("adds up merges, cost and rework for the window", () => {
    saveRun(run("aaaaaaaa", "ENG-1", { pr: url(1), costUsd: 3 }));
    saveRun(run("bbbbbbbb", "ENG-1", { kind: "fix", parent: "aaaaaaaa", pr: url(1), costUsd: 1, startedAt: hoursAgo(8), endedAt: hoursAgo(7) }));
    saveRun(run("cccccccc", "ENG-2", { pr: url(2), costUsd: 2 }));
    savePrStatus(status(1, "ENG-1", { state: "merged", at: hoursAgo(4) }));
    savePrStatus(status(2, "ENG-2", { state: "merged", at: hoursAgo(2) }));
    const runs = loadRuns();
    const out = insights(runs, groupRuns(runs), NOW);
    expect(out.days).toHaveLength(14);
    expect(out.days.at(-1)).toEqual({ day: "2026-12-20", merged: 2, spentUsd: 6 });
    expect(out.current).toMatchObject({ mergedTickets: 2, costPerTicketUsd: 3, medianHoursToMerge: 7, cleanShare: 0.5 });
    expect(out.current.reworkShare).toBeCloseTo(1 / 6);
    expect(out.previous).toBeNull();
  });
});

describe("caps shared by the whole worker", () => {
  it("come from the global rules even when a ticket has an older copy", () => {
    const text = readFileSync(RULES, "utf8").replace(/dailyCostCapUsd: .*/, "dailyCostCapUsd: 1").replace(/maxRunsPerDay: .*/, "maxRunsPerDay: 1").replace(/fixRounds: .*/, "fixRounds: 2");
    mkdirSync(statePath("ticket-rules"), { recursive: true });
    writeFileSync(statePath("ticket-rules/ENG-7.yml"), text);
    const global = loadRules(RULES);
    const rules = rulesForTicket(global, "ENG-7");
    expect(rules.guardrails.dailyCostCapUsd).toBe(global.guardrails.dailyCostCapUsd);
    expect(rules.guardrails.maxRunsPerDay).toBe(global.guardrails.maxRunsPerDay);
    expect(rules.limits.fixRounds).toBe(2);
    expect(checkTicketRules(RULES, "ENG-7", text).diffsFromGlobal.map((d) => d.path)).toEqual(["limits.fixRounds"]);
  });
});

describe("watchAll", () => {
  it("reads who owns every waiting ticket, also those this Foreman never ran", async () => {
    savePrStatus(status(1, "ENG-1", { ready: true }));
    const named = vi.fn(async (_names: string[]) => []);
    const github = { trustedAuthors: async (_repo: string, logins: string[]) => new Set(logins), openPulls: async () => [], pullState: async () => ({ state: "OPEN" }) };
    const tracker = { resolveUser: async () => "u-me", ticketsNamed: named };
    const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
    const ctx = { rules: loadRules(RULES), config, runId: "test1234", github, tracker } as unknown as Context;
    await watchAll(ctx, { dry: true });
    expect(named).not.toHaveBeenCalled();
    await watchAll(ctx);
    expect(named).toHaveBeenCalledWith(["ENG-1"]);
  });

  it("checks the other repos when one of them cannot be read", async () => {
    const asked: string[] = [];
    const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
    const broken = config.repos[0]?.github;
    const github = {
      trustedAuthors: async (_repo: string, logins: string[]) => new Set(logins),
      async openPulls(repo: string) {
        asked.push(repo);
        if (repo === broken) throw new Error("fetch failed");
        return [];
      },
    };
    await watchAll({ rules: loadRules(RULES), config, runId: "test1234", github, tracker: {} } as unknown as Context);
    expect(asked).toEqual(config.repos.map((r) => r.github));
    expect(eventCount("watcher.repo_error")).toBe(1);
    const down = { async openPulls() { throw new Error("fetch failed"); } };
    await expect(watchAll({ rules: loadRules(RULES), config, runId: "test1234", github: down, tracker: {} } as unknown as Context)).rejects.toThrow("fetch failed");
  });
});
