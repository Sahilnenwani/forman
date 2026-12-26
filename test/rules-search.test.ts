import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordStream } from "../src/actions.js";
import { createDashboard } from "../src/dashboard/server.js";
import { addJournal } from "../src/journal.js";
import { checkRules, hashText, RulesConflict, saveRules } from "../src/rules-file.js";
import { runScope } from "../src/run-context.js";
import { saveRun, searchRuns, type RunRecord } from "../src/runs.js";
import { statePath } from "../src/state.js";

const TOKEN = "dashboard-secret-token";

function run(id: string, ticket: string, repo = "Acme-Inc/shop-core"): RunRecord {
  return { id, kind: "ticket", ticket, repo, pr: null, owner: "me", pid: process.pid, startedAt: new Date().toISOString(), endedAt: null, status: "done", costUsd: 0, detail: "", reason: "" };
}

function rulesCopy(): string {
  const path = join(mkdtempSync(join(tmpdir(), "tw-rules-")), "worker.rules.yml");
  copyFileSync(resolve("test/fixtures/worker.rules.yml"), path);
  return path;
}

function withLimit(path: string, from: string, to: string): string {
  const text = readFileSync(path, "utf8");
  expect(text).toContain(from);
  return text.replace(from, to);
}

describe("searchRuns", () => {
  it("finds runs by ticket, repo, decisions and commands", () => {
    saveRun(run("aaaa0001", "ENG-100"));
    saveRun(run("aaaa0002", "ENG-200", "Acme-Inc/shop_web_app"));
    addJournal({ run: "aaaa0001", ticket: "ENG-100", kind: "decision", text: "Keep archived visits out", why: "billing ignores them", source: "agent" });
    runScope.run({ id: "aaaa0002", ticket: "ENG-200", abort: new AbortController(), costUsd: 0 }, () => {
      recordStream(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npx vitest run src/export.test.ts" } }] } }));
    });
    expect(searchRuns("eng-100").map((r) => r.id)).toEqual(["aaaa0001"]);
    expect(searchRuns("web_app").map((r) => r.id)).toEqual(["aaaa0002"]);
    expect(searchRuns("archived").map((r) => r.id)).toEqual(["aaaa0001"]);
    expect(searchRuns("billing").map((r) => r.id)).toEqual(["aaaa0001"]);
    expect(searchRuns("export.test").map((r) => r.id)).toEqual(["aaaa0002"]);
  });

  it("needs every word to match and treats wildcards as text", () => {
    saveRun(run("bbbb0001", "ENG-300"));
    saveRun(run("bbbb0002", "ENG-301", "Acme-Inc/shop_web_app"));
    expect(searchRuns("ENG-30 web_app").map((r) => r.id)).toEqual(["bbbb0002"]);
    expect(searchRuns("%")).toEqual([]);
    expect(searchRuns("ENG_3")).toEqual([]);
    expect(searchRuns("   ")).toEqual([]);
  });
});

describe("rule book check and save", () => {
  it("reports bad YAML and bad values", () => {
    const path = rulesCopy();
    expect(checkRules(path, "limits: [").errors[0]).toMatch(/^not valid YAML/);
    const bad = checkRules(path, withLimit(path, "maxRunsPerDay: 10", "maxRunsPerDay: lots"));
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(" ")).toContain("guardrails.maxRunsPerDay");
  });

  it("lists what changes", () => {
    const path = rulesCopy();
    const result = checkRules(path, withLimit(path, "maxRunsPerDay: 10", "maxRunsPerDay: 4"));
    expect(result).toEqual({ ok: true, errors: [], changes: [{ path: "guardrails.maxRunsPerDay", from: "10", to: "4" }] });
    expect(checkRules(path, readFileSync(path, "utf8")).changes).toEqual([]);
  });

  it("saves the text as written and keeps a backup", () => {
    const path = rulesCopy();
    const before = readFileSync(path, "utf8");
    const next = withLimit(path, "maxRunsPerDay: 10", "maxRunsPerDay: 4  # lowered");
    const saved = saveRules(path, next, hashText(before));
    expect(saved.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(next);
    expect(saved.hash).toBe(hashText(next));
    const backups = readdirSync(statePath("rules-history"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(statePath("rules-history"), backups[0] ?? ""), "utf8")).toBe(before);
  });

  it("refuses a save over a newer file and never writes an invalid one", () => {
    const path = rulesCopy();
    const before = readFileSync(path, "utf8");
    expect(() => saveRules(path, before, "stale")).toThrow(RulesConflict);
    const invalid = saveRules(path, "limits: [", hashText(before));
    expect(invalid.ok).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(existsSync(statePath("rules-history"))).toBe(false);
  });
});

describe("dashboard search and rule book routes", () => {
  let server: Server | null = null;

  afterEach(async () => {
    const s = server;
    server = null;
    if (s) await new Promise<void>((done) => s.close(() => done()));
  });

  async function start(rulesPath: string): Promise<number> {
    const s = createDashboard({ host: "127.0.0.1", port: 0, token: TOKEN, rulesPath, configPath: resolve("test/fixtures/worker.config.yml") });
    server = s;
    await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
    return (s.address() as AddressInfo).port;
  }

  function call(port: number, method: string, path: string, body?: object, token = TOKEN): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}` };
    if (body) Object.assign(headers, { "content-type": "application/json", "x-dashboard-token": token });
    return new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> }));
      });
      req.on("error", fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }

  it("searches all runs", async () => {
    saveRun(run("cccc0001", "ENG-555"));
    const port = await start(rulesCopy());
    const found = await call(port, "GET", "/api/runs?q=ENG-555");
    expect(found.status).toBe(200);
    expect((found.json as unknown as RunRecord[]).map((r) => r.id)).toEqual(["cccc0001"]);
    expect((await call(port, "GET", `/api/runs?q=${"x".repeat(201)}`)).status).toBe(400);
  });

  it("reads, checks and saves the rule book with the token", async () => {
    const path = rulesCopy();
    const port = await start(path);
    const current = await call(port, "GET", "/api/rules");
    expect(current.json).toMatchObject({ file: "worker.rules.yml", hash: hashText(readFileSync(path, "utf8")) });
    const text = String(current.json.text).replace("maxRunsPerDay: 10", "maxRunsPerDay: 3");
    expect((await call(port, "POST", "/api/rules/check", { text }, "wrong-token-value")).status).toBe(401);
    const checked = await call(port, "POST", "/api/rules/check", { text });
    expect(checked.json.changes).toEqual([{ path: "guardrails.maxRunsPerDay", from: "10", to: "3" }]);
    expect((await call(port, "POST", "/api/rules", { text, base: "stale" })).status).toBe(409);
    const saved = await call(port, "POST", "/api/rules", { text, base: current.json.hash });
    expect(saved.json.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(text);
    const state = await call(port, "GET", "/api/state");
    expect((state.json.guardrails as { maxRunsPerDay: number }).maxRunsPerDay).toBe(3);
  });
});
