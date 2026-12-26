import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { ensureRepoDeps } from "../src/deps.js";
import { engineError } from "../src/engine/engine.js";
import { runScope, type RunScope } from "../src/run-context.js";
import { runStagingVerification, stagingVerifyPrompt, type StagingRunOpts } from "../src/staging.js";
import { stagingShotsDir } from "../src/staging-store.js";
import { statePath } from "../src/state.js";

const saved: Record<string, string | undefined> = {};
const temps: string[] = [];
let server: Server | null = null;
let baseUrl = "";

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fakePlaywrightModules(): string {
  const dir = tempDir("foreman-pw-");
  mkdirSync(join(dir, "playwright"), { recursive: true });
  writeFileSync(join(dir, "playwright", "package.json"), JSON.stringify({ name: "playwright" }));
  return dir;
}

function shotsDirIn(prompt: string): string {
  const dir = /saved directly inside `([^`]+)`/.exec(prompt)?.[1];
  if (!dir) throw new Error("staging prompt names no shots folder");
  return dir;
}

type EngineRun = (task: { prompt: string }) => Promise<{ costUsd: number; output: string }>;

function stagingCtx(run: EngineRun): Context {
  const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  return { rules, config, baseDir: resolve("."), engine: { name: "claude-code", run } } as unknown as Context;
}

function stagingOpts(repoDir: string): StagingRunOpts {
  const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
  const repo = config.repos.find((r) => r.name === "shop_web_app")!;
  return {
    ticket: { id: "t1", identifier: "ENG-9200", title: "Mic pill", description: "", status: "Todo", assigneeId: null, owner: null, labels: [], estimate: 1, url: "" },
    repo,
    ws: { root: repoDir, repoDir, outDir: repoDir, repo: repo.github, author: { authorName: "a", authorEmail: "a@b.c" } },
    phase: "before_merge",
    targetUrl: baseUrl,
  };
}

function inRun<T>(fn: () => Promise<T>, abort = new AbortController()): Promise<T> {
  const scope: RunScope = { id: "run-staging-test", ticket: "ENG-9200", abort, costUsd: 0 };
  return runScope.run(scope, fn);
}

beforeEach(async () => {
  setEnv({ E2E_USER_EMAIL: "qa@example.com", E2E_USER_PASSWORD: "pw" });
  server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete saved[k];
  }
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = null;
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("staging verification run", () => {
  it("keeps saved screenshots and cost when the agent hits the time limit", async () => {
    setEnv({ FOREMAN_PLAYWRIGHT_MODULES: fakePlaywrightModules() });
    const repoDir = tempDir("foreman-repo-");
    let seenTimeout = 0;
    const ctx = stagingCtx(async (task) => {
      seenTimeout = (task as unknown as { timeoutMs: number }).timeoutMs;
      const shotsDir = shotsDirIn(task.prompt);
      writeFileSync(join(shotsDir, "01-mic-pill.png"), "png");
      throw engineError("claude-code failed: stopped after the time limit", 0.42);
    });
    const check = await inRun(() => runStagingVerification(ctx, stagingOpts(repoDir)));
    expect(check.status).toBe("failed");
    expect(check.summary).toBe("Staging verification error: claude-code failed: stopped after the time limit");
    expect(check.screenshots).toEqual([{ file: "01-mic-pill.png", caption: "01 mic pill" }]);
    expect(check.costUsd).toBeCloseTo(0.42);
    expect(seenTimeout).toBeGreaterThan(5 * 60_000);
  });

  it("runs an app without login on its own dev command", async () => {
    setEnv({ FOREMAN_PLAYWRIGHT_MODULES: fakePlaywrightModules(), E2E_USER_EMAIL: undefined, E2E_USER_PASSWORD: undefined });
    const repoDir = tempDir("foreman-repo-");
    writeFileSync(join(repoDir, "serve.cjs"), "require('http').createServer((q, r) => r.end('own server')).listen(Number(process.argv[2]), '127.0.0.1');");
    let page = "";
    let prompt = "";
    const ctx = stagingCtx(async (task) => {
      prompt = task.prompt;
      const url = /http:\/\/localhost:(\d+)/.exec(task.prompt)?.[1];
      page = await (await fetch(`http://127.0.0.1:${url}`)).text();
      return { costUsd: 0, output: "" };
    });
    const opts = stagingOpts(repoDir);
    const staging = { ...opts.repo.staging!, needsLogin: false, devCommand: "node serve.cjs {port}" };
    await inRun(() => runStagingVerification(ctx, { ...opts, targetUrl: null, repo: { ...opts.repo, staging } }));
    expect(page).toBe("own server");
    expect(prompt).toContain("This app needs no login.");
  });

  it("links Playwright into the shots folder for the agent and removes the link afterwards", async () => {
    const modules = fakePlaywrightModules();
    setEnv({ FOREMAN_PLAYWRIGHT_MODULES: modules });
    const repoDir = tempDir("foreman-repo-");
    let prompt = "";
    let linkedDuringRun = false;
    const ctx = stagingCtx(async (task) => {
      prompt = task.prompt;
      const shotsDir = shotsDirIn(task.prompt);
      linkedDuringRun = existsSync(join(shotsDir, "node_modules", "playwright", "package.json"));
      writeFileSync(join(shotsDir, "01-footer.png"), "png");
      return { costUsd: 0.1, output: "" };
    });
    const check = await inRun(() => runStagingVerification(ctx, stagingOpts(repoDir)));
    expect(linkedDuringRun).toBe(true);
    expect(check.summary).toBe("Staging verification error: the agent did not write its result file");
    expect(check.screenshots).toEqual([{ file: "01-footer.png", caption: "01 footer" }]);
    expect(prompt).toMatch(/you have about \d+ minutes in total/);
    expect(prompt).not.toContain("60 seconds");
    expect(prompt).toContain('`import { chromium } from "playwright"` already resolves from');
    expect(existsSync(join(stagingShotsDir(check.id), "node_modules"))).toBe(false);
    expect(lstatSync(join(modules, "playwright")).isDirectory()).toBe(true);
  });

  it("removes the login session the check saved, and keeps one that was already there", async () => {
    setEnv({ FOREMAN_PLAYWRIGHT_MODULES: fakePlaywrightModules() });
    const sessionAfterRun = async (before: string | null) => {
      const repoDir = tempDir("foreman-repo-");
      const file = join(repoDir, "e2e", ".auth", "user.json");
      mkdirSync(join(repoDir, "e2e", ".auth"), { recursive: true });
      if (before) writeFileSync(file, before);
      const ctx = stagingCtx(async () => {
        if (!before) writeFileSync(file, "{}");
        return { costUsd: 0, output: "" };
      });
      await inRun(() => runStagingVerification(ctx, stagingOpts(repoDir)));
      return existsSync(file);
    };
    expect(await sessionAfterRun(null)).toBe(false);
    expect(await sessionAfterRun("{}")).toBe(true);
  });

  it("records a failed check when the shots folder cannot be created", async () => {
    setEnv({ FOREMAN_PLAYWRIGHT_MODULES: fakePlaywrightModules() });
    const repoDir = tempDir("foreman-repo-");
    const shotsRoot = statePath("staging-shots");
    rmSync(shotsRoot, { recursive: true, force: true });
    writeFileSync(shotsRoot, "not a folder");
    let engineCalled = false;
    const ctx = stagingCtx(async () => {
      engineCalled = true;
      return { costUsd: 0, output: "" };
    });
    try {
      const check = await inRun(() => runStagingVerification(ctx, stagingOpts(repoDir)));
      expect(engineCalled).toBe(false);
      expect(check.status).toBe("failed");
      expect(check.summary).toContain("Staging verification error:");
      expect(check.details.error).toBeTruthy();
    } finally {
      rmSync(shotsRoot, { force: true });
    }
  });

  it("does not give the staging agent the Edit tool", async () => {
    setEnv({ FOREMAN_PLAYWRIGHT_MODULES: fakePlaywrightModules() });
    const repoDir = tempDir("foreman-repo-");
    let tools: string[] = [];
    const ctx = stagingCtx(async (task) => {
      tools = (task as unknown as { allowedTools: string[] }).allowedTools;
      return { costUsd: 0, output: "" };
    });
    await inRun(() => runStagingVerification(ctx, stagingOpts(repoDir)));
    expect(tools.length).toBeGreaterThan(0);
    expect(tools).toContain("Write");
    expect(tools).not.toContain("Edit");
    expect(tools).not.toContain("NotebookEdit");
  });

  it("reports a stop instead of starting the check when the run was stopped during setup", async () => {
    const repoDir = tempDir("foreman-repo-");
    let engineCalled = false;
    const ctx = stagingCtx(async () => {
      engineCalled = true;
      return { costUsd: 0, output: "" };
    });
    const abort = new AbortController();
    abort.abort();
    const check = await inRun(() => runStagingVerification(ctx, stagingOpts(repoDir)), abort);
    expect(engineCalled).toBe(false);
    expect(check.status).toBe("failed");
    expect(check.summary).toBe("Staging check stopped before it finished (stop requested).");
  });

  it("fails with the install error instead of starting the app when dependencies cannot install", async () => {
    const repoDir = tempDir("foreman-repo-");
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    writeFileSync(join(repoDir, "yarn.lock"), "__metadata:\n  version: 8\n");
    let engineCalled = false;
    const ctx = stagingCtx(async () => {
      engineCalled = true;
      return { costUsd: 0, output: "" };
    });
    ctx.rules.staging.timeoutMinutes = 0.0005;
    const check = await inRun(() => runStagingVerification(ctx, stagingOpts(repoDir)));
    expect(engineCalled).toBe(false);
    expect(check.status).toBe("failed");
    expect(check.summary).toContain("Staging verification error: installing dependencies failed:");
  });
});

describe("dependency install", () => {
  it("drops a stale warm-cache hash before installing so a killed install never looks warm", async () => {
    const repoDir = tempDir("foreman-repo-");
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    writeFileSync(join(repoDir, "yarn.lock"), "__metadata:\n  version: 8\n");
    mkdirSync(join(repoDir, "node_modules"));
    const hashPath = join(repoDir, "node_modules", ".foreman-deps-hash");
    writeFileSync(hashPath, "stale\n");
    const result = await ensureRepoDeps(repoDir, { timeoutMs: 30 });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("stopped: timeout");
    expect(existsSync(hashPath)).toBe(false);
    expect(result.error.match(/stopped: timeout/g)).toHaveLength(1);
  });

  it("puts the lockfile back when a fallback install rewrites it, and stops after a timeout", async () => {
    const bin = tempDir("foreman-bin-");
    const calls = join(bin, "calls.log");
    writeFileSync(
      join(bin, "yarn"),
      `#!/bin/sh\necho "$*" >> "${calls}"\nif [ "$1" = "install" ] && [ "$2" = "--immutable" ]; then exit 1; fi\necho "rewritten" > yarn.lock\nmkdir -p node_modules\n`,
      { mode: 0o755 },
    );
    setEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` });
    const repoDir = tempDir("foreman-repo-");
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    writeFileSync(join(repoDir, "yarn.lock"), "__metadata:\n  version: 8\n");
    const result = await ensureRepoDeps(repoDir);
    expect(result).toEqual({ ok: true, error: "" });
    expect(readFileSync(join(repoDir, "yarn.lock"), "utf8")).toBe("__metadata:\n  version: 8\n");
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["install --immutable", "install"]);
  });

  it("reports nothing to install for a folder without package.json", async () => {
    expect(await ensureRepoDeps(tempDir("foreman-repo-"))).toEqual({ ok: true, error: "" });
  });
});

describe("staging prompt", () => {
  it("falls back to the old import hint when no Playwright could be linked", () => {
    const dir = tempDir("foreman-shots-");
    const prompt = stagingVerifyPrompt({
      ticket: { id: "t1", identifier: "ENG-9200", title: "x", description: "", status: "Todo", assigneeId: null, owner: null, labels: [], estimate: 1, url: "" },
      phase: "before_merge",
      baseUrl: "http://127.0.0.1:1",
      targetLabel: "local vite --mode staging",
      shotsDir: dir,
      resultPath: join(dir, "result.json"),
      hasAuthState: false,
    });
    expect(prompt).toContain("import `chromium` from `playwright` (or `@playwright/test`).");
    expect(prompt).not.toContain("already resolves from");
    expect(prompt).not.toContain("Notes about this app");
  });

  it("passes on the owner's notes about the app from the config", () => {
    const prompt = stagingVerifyPrompt({
      ticket: { id: "t1", identifier: "ENG-9200", title: "x", description: "", status: "Todo", assigneeId: null, owner: null, labels: [], estimate: 1, url: "" },
      phase: "before_merge",
      baseUrl: "http://127.0.0.1:1",
      targetLabel: "local",
      shotsDir: "/tmp/shots",
      resultPath: "/tmp/shots/result.json",
      hasAuthState: false,
      repoNotes: "Skip the welcome tour with skipTour().\n",
    });
    expect(prompt).toContain("Notes about this app from its owner:\nSkip the welcome tour with skipTour().\n");
  });
});
