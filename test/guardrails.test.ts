import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRules } from "../src/config.js";
import { halt, readControl, requestStop, resume } from "../src/control.js";
import { streamActivity } from "../src/engine/stream.js";
import { Git } from "../src/git.js";
import { blockedFiles, capReason, diffProblems, failuresInRow, globToRegExp, usageToday } from "../src/guardrails.js";
import { redact } from "../src/log.js";
import type { RunRecord } from "../src/runs.js";
import { stateDir, statePath } from "../src/state.js";
import type { Workspace } from "../src/git.js";

const guardrails = loadRules(resolve("test/fixtures/worker.rules.yml")).guardrails;

function run(status: RunRecord["status"], startedAt = new Date().toISOString(), costUsd = 0): RunRecord {
  return { id: "abcd0123", kind: "ticket", ticket: "ENG-1", repo: "a/b", pr: null, owner: "me", pid: 1, startedAt, endedAt: null, status, costUsd, detail: "", reason: "" };
}

describe("blocked path globs", () => {
  it("matches secrets and CI files at any depth, case-insensitively", () => {
    const files = [".github/workflows/ci.yml", "app/.env", ".env", ".ENV.local", "certs/server.pem", "deep/a/id_rsa.pub", ".husky/pre-commit", "src/env.ts", "src/key.ts", "docs/github.md"];
    expect(blockedFiles(guardrails.blockedPaths, files)).toEqual([".github/workflows/ci.yml", "app/.env", ".env", ".ENV.local", "certs/server.pem", "deep/a/id_rsa.pub", ".husky/pre-commit"]);
  });

  it("keeps a single star inside one folder", () => {
    expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/x/a.ts")).toBe(false);
  });

  it("treats regex characters in a glob as plain text", () => {
    expect(globToRegExp("a+b(c).txt").test("a+b(c).txt")).toBe(true);
    expect(globToRegExp("a+b(c).txt").test("aab(c)xtxt")).toBe(false);
  });
});

describe("diff limits", () => {
  it("passes a small clean change", () => {
    expect(diffProblems(guardrails, { files: ["src/a.ts"], lines: 10 })).toEqual([]);
  });

  it("names every limit a change breaks", () => {
    const files = Array.from({ length: 41 }, (_, i) => `src/f${i}.ts`).concat(".github/workflows/x.yml");
    const problems = diffProblems(guardrails, { files, lines: 2001 });
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain(".github/workflows/x.yml");
  });
});

describe("daily caps", () => {
  it("counts failures in a row, skipping stopped runs and ending at a success", () => {
    expect(failuresInRow([run("failed"), run("stopped"), run("failed"), run("done"), run("failed")])).toBe(2);
    expect(failuresInRow([run("stopped"), run("stopped")])).toBe(0);
  });

  it("ignores $0 setup, clone, and orphan failures in failuresInRow", () => {
    const cloneFail = { ...run("failed", undefined, 0), detail: "git clone failed: Acme-Inc/kiosk has no dev branch" };
    const orphanFail = { ...run("failed", undefined, 0), detail: "the worker process ended before this run finished" };
    const paidFail = { ...run("failed", undefined, 0.25), detail: "git clone failed" };
    expect(failuresInRow([cloneFail, orphanFail, cloneFail])).toBe(0);
    expect(failuresInRow([cloneFail, paidFail])).toBe(1);
  });

  it("only counts today's runs toward spend and the run cap, excluding $0 infra crashes", () => {
    const now = new Date("2026-11-30T12:00:00Z");
    const crash = { ...run("failed", "2026-11-30T11:00:00Z", 0), detail: "the worker process ended before this run finished" };
    const usage = usageToday([run("done", "2026-11-30T10:00:00Z", 3), crash, run("done", "2026-11-29T23:00:00Z", 40)], now);
    expect(usage).toMatchObject({ runs: 1, spentUsd: 3 });
  });

  it("blocks at the spend cap, then at the run cap", () => {
    const base = { day: "2026-11-30", failuresInRow: 0 };
    expect(capReason(guardrails, { ...base, spentUsd: 25, runs: 0 })).toContain("spend cap");
    expect(capReason(guardrails, { ...base, spentUsd: 1, runs: 10 })).toContain("run cap");
    expect(capReason(guardrails, { ...base, spentUsd: 1, runs: 9 })).toBeNull();
    expect(capReason({ ...guardrails, dailyCostCapUsd: null, maxRunsPerDay: null }, { ...base, spentUsd: 999, runs: 999 })).toBeNull();
  });
});

describe("kill switch file", () => {
  it("is open when missing and round trips halt, stop and resume", () => {
    expect(readControl().halted).toBe(false);
    halt("too many PRs", "dashboard");
    expect(readControl()).toMatchObject({ halted: true, reason: "too many PRs", by: "dashboard" });
    requestStop("abcd0123");
    expect(readControl().stopRuns).toEqual(["abcd0123"]);
    expect(resume().halted).toBe(false);
    expect(readControl().stopRuns).toEqual([]);
  });

  it("treats an unreadable control file as halted", () => {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(statePath("control.json"), "{not json");
    expect(readControl().halted).toBe(true);
    writeFileSync(statePath("control.json"), JSON.stringify({ halted: "yes" }));
    expect(readControl().halted).toBe(true);
  });
});

describe("agent activity", () => {
  it("turns tool calls and text into activity rows", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }, { type: "text", text: "Tests pass." }, { type: "text", text: "  " }] },
    });
    expect(streamActivity(line)).toEqual([
      { kind: "tool", tool: "Bash", text: "npm test" },
      { kind: "say", tool: "", text: "Tests pass." },
    ]);
  });

  it("ignores other events and broken lines", () => {
    expect(streamActivity(JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "x" }] } }))).toEqual([]);
    expect(streamActivity("not json")).toEqual([]);
  });

  it("redacts secrets from logged text", () => {
    expect(redact("token ghp_1234567890 used", { GITHUB_TOKEN: "ghp_1234567890" })).toBe("token [GITHUB_TOKEN] used");
    expect(redact("short abc", { GITHUB_TOKEN: "abc" })).toBe("short abc");
  });
});

describe("protected branches", () => {
  it("refuses to push to a protected branch before running git", async () => {
    const g = new Git("t", { authorName: "a", authorEmail: "a@b" }, "file:///nowhere", ["dev", "main"]);
    const ws = { root: "/nowhere", repoDir: "/nowhere" } as Workspace;
    await expect(g.push(ws, "dev", "HEAD")).rejects.toThrow("protected branch dev");
    await expect(g.push(ws, "main", "HEAD", true)).rejects.toThrow("protected branch main");
  });
});
