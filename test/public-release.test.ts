import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import { clearSecret, registerSecret } from "../src/log.js";
import { sweepMcpConfigFiles } from "../src/mcp-store.js";
import type { Notice } from "../src/notifier/notifier.js";
import { SlackNotifier } from "../src/notifier/slack.js";
import { checksSection } from "../src/pr-body.js";
import { fetchSkillFromUrl, MAX_SKILL_BYTES } from "../src/skills-store.js";

let server: Server | null = null;

afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = null;
});

async function slackBody(notice: Notice): Promise<string> {
  let body = "";
  server = createServer((req, res) => {
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => res.setHeader("Content-Type", "application/json").end("{}"));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const addr = server.address();
  await new SlackNotifier(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`).send(notice);
  return (JSON.parse(body) as { text: string }).text;
}

describe("example settings", () => {
  it("load as they are, with pick-up off until the user confirms", () => {
    const rules = loadRules(resolve("worker.rules.example.yml"));
    expect(rules.confirmed).toBe(false);
    expect(rules.orchestrator.webSearchEnabled).toBe(false);
    expect(rules.statuses).toMatchObject({ merged: null, deployed: null, handToCreator: false });
    expect(rules.guardrails.blockedPaths).toEqual(expect.arrayContaining(["**/CLAUDE.md", "**/AGENTS.md"]));
    expect(loadWorkerConfig(resolve("worker.config.example.yml")).repos.length).toBeGreaterThan(0);
  });

  it("say which example to copy when a settings file is missing", () => {
    expect(() => loadWorkerConfig("/nowhere/worker.config.yml")).toThrow("/nowhere/worker.config.yml is missing. Copy worker.config.example.yml to worker.config.yml and edit it.");
  });
});

describe("text that leaves Foreman", () => {
  it("escapes Slack markup and hides secrets", async () => {
    registerSecret("PROBE_SECRET", "probe-secret-value");
    const text = await slackBody({ kind: "error", ticket: "ENG-1", title: "<!channel> & <https://evil.example|click>", url: null, detail: "failed with probe-secret-value" } as unknown as Notice);
    clearSecret("PROBE_SECRET");
    expect(text).toContain("&lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;");
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("failed with [PROBE_SECRET]");
  });

  it("keeps check output inside its code block even when it has backticks", () => {
    const section = checksSection({ commands: ["npm test"], failures: [{ command: "npm test", output: "a\n```\n@everyone\n````" }] } as never);
    expect(section).toContain("\n`````\na\n```\n@everyone\n````\n`````\n");
  });
});

describe("skill download", () => {
  it("stops at the size limit", async () => {
    vi.stubGlobal("fetch", async () => new Response("a".repeat(MAX_SKILL_BYTES + 1)));
    await expect(fetchSkillFromUrl("https://example.com/SKILL.md")).rejects.toThrow("exceeds 128 KB limit");
    vi.unstubAllGlobals();
  });
});

describe("leftover MCP settings", () => {
  it("removes only folders older than a day", () => {
    const old = mkdtempSync(join(tmpdir(), "foreman-mcp-"));
    const fresh = mkdtempSync(join(tmpdir(), "foreman-mcp-"));
    const other = join(tmpdir(), `foreman-keep-${process.pid}`);
    mkdirSync(other);
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    for (const dir of [old, other]) utimesSync(dir, twoDaysAgo, twoDaysAgo);
    expect(sweepMcpConfigFiles()).toContain(old);
    expect([existsSync(old), existsSync(fresh), existsSync(other)]).toEqual([false, true, true]);
    for (const dir of [fresh, other]) rmSync(dir, { recursive: true, force: true });
  });
});
