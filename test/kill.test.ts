import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRules } from "../src/config.js";
import type { Context } from "../src/context.js";
import { halt, requestStop, resume } from "../src/control.js";
import { logActivity } from "../src/engine/claude-code.js";
import { execRaw } from "../src/exec.js";
import { currentRun } from "../src/run-context.js";
import { abortStopped, checkpoint, loadRuns, pidAlive, stopReason, watchControl, withRun } from "../src/runs.js";
import { recentEvents } from "../src/log.js";

function context(): Context {
  return { rules: loadRules(resolve("test/fixtures/worker.rules.yml")), notify: { send: async () => undefined } } as unknown as Context;
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

function sleepingAgent(onPid: (pid: number) => void, onStart: (runId: string) => void): () => Promise<{ status: "done"; detail: string }> {
  return async () => {
    onStart(currentRun()!.id);
    await execRaw("sh", ["-c", "sleep 30 & echo $!; wait"], { onLine: (line) => onPid(Number(line)) });
    checkpoint();
    return { status: "done", detail: "finished" };
  };
}

describe("kill switch on a real process", () => {
  it("halt kills the agent and its children through the control watcher", async () => {
    let child = 0;
    const unwatch = watchControl(50);
    const began = Date.now();
    const outcome = await withRun(context(), { kind: "ticket", ticket: "ENG-1", repo: "a/b", pr: null }, sleepingAgent((pid) => (child = pid), () => setTimeout(() => halt("test halt", "test"), 200)));
    unwatch();
    expect(outcome.status).toBe("stopped");
    expect(Date.now() - began).toBeLessThan(5000);
    expect(child).toBeGreaterThan(0);
    expect(await gone(child)).toBe(true);
    expect(loadRuns()[0]?.status).toBe("stopped");
  });

  it("an automatic halt after failures lets a live run finish but still reports the halt outside runs", async () => {
    const outcome = await withRun(context(), { kind: "ticket", ticket: "ENG-3", repo: "a/b", pr: null }, async () => {
      halt("3 runs failed in a row", "guardrail");
      abortStopped();
      expect(currentRun()!.abort.signal.aborted).toBe(false);
      checkpoint();
      return { status: "done", detail: "finished" };
    });
    expect(outcome.status).toBe("done");
    expect(stopReason()).toContain("the worker is halted");
    resume();
  });

  it("a run of any kind waits for a free slot when the run limit is reached", async () => {
    const ctx = context();
    ctx.rules = { ...ctx.rules, limits: { ...ctx.rules.limits, maxConcurrentRuns: 1 } };
    const order: string[] = [];
    let finishFirst = () => undefined as void;
    const first = withRun(ctx, { kind: "ticket", ticket: "ENG-4", repo: "a/b", pr: null }, async () => {
      order.push("first start");
      await new Promise<void>((done) => (finishFirst = done));
      order.push("first end");
      return { status: "done", detail: "" };
    });
    const second = withRun(ctx, { kind: "staging", ticket: "ENG-5", repo: "a/b", pr: null }, async () => {
      order.push("second start");
      return { status: "done", detail: "" };
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(order).toEqual(["first start"]);
    finishFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first start", "first end", "second start"]);
  });

  it("a per-run stop kills only that run", async () => {
    let child = 0;
    const began = Date.now();
    const outcome = await withRun(
      context(),
      { kind: "ticket", ticket: "ENG-2", repo: "a/b", pr: null },
      sleepingAgent((pid) => (child = pid), (id) => setTimeout(() => {
        requestStop(id);
        abortStopped();
      }, 200)),
    );
    expect(outcome).toMatchObject({ status: "stopped", detail: "this run was stopped from the dashboard" });
    expect(Date.now() - began).toBeLessThan(5000);
    expect(await gone(child)).toBe(true);
  });
});

describe("activity events the page reads", () => {
  it("logs tool calls with tool and text fields", () => {
    logActivity(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/a.ts" } }] } }));
    expect(recentEvents(null).at(-1)).toMatchObject({ event: "agent.tool", tool: "Edit", text: "src/a.ts" });
  });

  it("has every limit the page shows", () => {
    const limits = loadRules(resolve("test/fixtures/worker.rules.yml")).limits;
    for (const key of ["costCapUsd", "engineTimeoutMinutes", "stallMinutes", "verifyRetries", "fixRounds", "maxAttempts"]) {
      expect(typeof limits[key as keyof typeof limits]).toBe("number");
    }
  });
});
