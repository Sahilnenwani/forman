import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { actionsForRun, findAction, MAX_ACTION_TEXT, recordStream, trimLogs, trimLogsDaily } from "../src/actions.js";
import { createDashboard } from "../src/dashboard/server.js";
import { db } from "../src/db.js";
import { streamSteps } from "../src/engine/stream.js";
import { recentEvents, storeEvent } from "../src/log.js";
import { runScope } from "../src/run-context.js";
import { saveRun } from "../src/runs.js";

function assistant(content: unknown[]): string {
  return JSON.stringify({ type: "assistant", message: { content } });
}

function user(content: unknown[]): string {
  return JSON.stringify({ type: "user", message: { content } });
}

function inRun<T>(id: string, fn: () => T): T {
  return runScope.run({ id, ticket: "ENG-1", abort: new AbortController(), costUsd: 0 }, fn);
}

const BASH_CALL = assistant([{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "npm test", description: "Run tests" } }]);

describe("streamSteps", () => {
  it("reads tool calls and messages from assistant events", () => {
    const line = assistant([
      { type: "text", text: "Looking at the tests first." },
      { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "src/a.ts" } },
      { type: "text", text: "   " },
    ]);
    expect(streamSteps(line)).toEqual([
      { kind: "say", text: "Looking at the tests first." },
      { kind: "call", id: "tu_1", tool: "Read", input: { file_path: "src/a.ts" } },
    ]);
  });

  it("reads tool results with string and array content", () => {
    const line = user([
      { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
      { type: "tool_result", tool_use_id: "tu_2", content: [{ type: "text", text: "a" }, { type: "image" }], is_error: true },
      { type: "text", text: "ignored" },
    ]);
    expect(streamSteps(line)).toEqual([
      { kind: "result", id: "tu_1", output: "ok", isError: false },
      { kind: "result", id: "tu_2", output: "a\n[image]", isError: true },
    ]);
  });

  it("ignores other events and bad lines", () => {
    expect(streamSteps("not json")).toEqual([]);
    expect(streamSteps(JSON.stringify({ type: "result", result: "done" }))).toEqual([]);
    expect(streamSteps(JSON.stringify({ type: "system", message: { content: [] } }))).toEqual([]);
  });
});

describe("recordStream", () => {
  it("records nothing outside a run", () => {
    recordStream(BASH_CALL);
    expect(db().prepare("select count(*) as n from actions").get()).toEqual({ n: 0 });
  });

  it("pairs a call with its result", () => {
    inRun("r1", () => {
      recordStream(BASH_CALL);
      recordStream(user([{ type: "tool_result", tool_use_id: "tu_1", content: "2 passed", is_error: false }]));
    });
    const [action] = actionsForRun("r1");
    expect(action).toMatchObject({ kind: "call", tool: "Bash", summary: "npm test", isError: false, hasOutput: true });
    expect(action?.doneAt).not.toBeNull();
    const full = findAction(action?.id ?? 0);
    expect(full?.output).toBe("2 passed");
    expect(JSON.parse(full?.input ?? "{}")).toEqual({ command: "npm test", description: "Run tests" });
  });

  it("keeps a call open until its result arrives and marks errors", () => {
    inRun("r2", () => recordStream(BASH_CALL));
    expect(actionsForRun("r2")[0]).toMatchObject({ hasOutput: false, doneAt: null });
    inRun("r2", () => recordStream(user([{ type: "tool_result", tool_use_id: "tu_1", content: "exit 1", is_error: true }])));
    expect(actionsForRun("r2")[0]).toMatchObject({ hasOutput: true, isError: true });
  });

  it("does not attach a result to another run's call", () => {
    inRun("r3", () => recordStream(BASH_CALL));
    inRun("r4", () => recordStream(user([{ type: "tool_result", tool_use_id: "tu_1", content: "x" }])));
    expect(actionsForRun("r3")[0]?.hasOutput).toBe(false);
  });

  it("records what the agent says in full", () => {
    const text = `First line\n${"word ".repeat(200)}`;
    inRun("r5", () => recordStream(assistant([{ type: "text", text }])));
    const [action] = actionsForRun("r5");
    expect(action?.kind).toBe("say");
    expect(action?.summary.length).toBeLessThan(400);
    expect(findAction(action?.id ?? 0)?.input).toBe(text);
  });

  it("removes secrets and caps long output", () => {
    process.env.GITHUB_TOKEN = "ghp_secretvalue123";
    try {
      const call = assistant([{ type: "tool_use", id: "tu_9", name: "Bash", input: { command: "echo ghp_secretvalue123" } }]);
      inRun("r6", () => {
        recordStream(call);
        recordStream(user([{ type: "tool_result", tool_use_id: "tu_9", content: `ghp_secretvalue123 ${"x".repeat(MAX_ACTION_TEXT)}` }]));
      });
      const [action] = actionsForRun("r6");
      const full = findAction(action?.id ?? 0);
      expect(action?.summary).toBe("echo [GITHUB_TOKEN]");
      expect(full?.input).not.toContain("ghp_secretvalue123");
      expect(full?.output).not.toContain("ghp_secretvalue123");
      expect(full?.output).toMatch(/\[cut: \d+ more characters\]$/);
    } finally {
      delete process.env.GITHUB_TOKEN;
    }
  });
});

describe("log retention", () => {
  const DAY = 86_400_000;

  function oldAction(run: string, at: string): void {
    db().prepare("insert into actions (run, at, kind, tool, summary, input) values (?, ?, 'call', 'Bash', 's', '{}')").run(run, at);
  }

  it("removes actions and events older than the limit and keeps newer ones", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    oldAction("old", new Date(now - 40 * DAY).toISOString());
    oldAction("new", new Date(now - 2 * DAY).toISOString());
    storeEvent(new Date(now - 40 * DAY).toISOString(), "run.start", "old", "{}");
    storeEvent(new Date(now - 2 * DAY).toISOString(), "run.start", "new", "{}");
    expect(trimLogs(30, now)).toEqual({ actions: 1, events: 1 });
    expect(actionsForRun("old")).toEqual([]);
    expect(actionsForRun("new")).toHaveLength(1);
    expect(recentEvents("new")).toHaveLength(1);
  });

  it("trims once a day", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    trimLogsDaily(30, now);
    oldAction("old", new Date(now - 40 * DAY).toISOString());
    trimLogsDaily(30, now);
    expect(actionsForRun("old")).toHaveLength(1);
    trimLogsDaily(30, now + DAY);
    expect(actionsForRun("old")).toEqual([]);
  });
});

describe("dashboard action routes", () => {
  let server: Server | null = null;

  afterEach(async () => {
    const s = server;
    server = null;
    if (s) await new Promise<void>((done) => s.close(() => done()));
  });

  async function start(): Promise<number> {
    const s = createDashboard({ host: "127.0.0.1", port: 0, token: null, rulesPath: resolve("test/fixtures/worker.rules.yml"), configPath: resolve("test/fixtures/worker.config.yml") });
    server = s;
    await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
    return (s.address() as AddressInfo).port;
  }

  function get(port: number, path: string): Promise<{ status: number; body: string }> {
    return new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: text }));
      });
      req.on("error", fail);
      req.end();
    });
  }

  it("lists summaries on the run and serves full detail on demand", async () => {
    saveRun({ id: "abcd1234", kind: "ticket", ticket: "ENG-7", repo: "o/r", pr: null, owner: "me", pid: process.pid, startedAt: new Date().toISOString(), endedAt: null, status: "running", costUsd: 0, detail: "", reason: "" });
    inRun("abcd1234", () => {
      recordStream(BASH_CALL);
      recordStream(user([{ type: "tool_result", tool_use_id: "tu_1", content: "all good" }]));
    });
    const port = await start();
    const detail = JSON.parse((await get(port, "/api/runs/abcd1234")).body) as { actions: Array<Record<string, unknown>> };
    expect(detail.actions).toHaveLength(1);
    expect(detail.actions[0]).not.toHaveProperty("output");
    const full = await get(port, `/api/actions/${String(detail.actions[0]?.id)}`);
    expect(full.status).toBe(200);
    expect(JSON.parse(full.body)).toMatchObject({ run: "abcd1234", tool: "Bash", output: "all good" });
    expect((await get(port, "/api/actions/999999")).status).toBe(404);
    expect((await get(port, "/api/actions/abc")).status).toBe(404);
  });
});
