import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordCommunication, replayPayload } from "../src/comms-store.js";
import { mayRead, readCookie, WrongTokenLimit } from "../src/dashboard/access.js";
import { assertSafeBind, createDashboard, type DashboardOptions } from "../src/dashboard/server.js";
import { db } from "../src/db.js";
import { redact, registerSecret, clearSecret } from "../src/log.js";
import { findPreviewUrl, parseDotenv } from "../src/staging.js";
import { isValidCustomKey } from "../src/vault.js";
import type { Context } from "../src/context.js";

const TOKEN = "a-long-enough-dashboard-token";

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

let home: string;
let before: string | undefined;
let server: Server | null = null;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "foreman-access-"));
  before = process.env.FOREMAN_STATE;
  process.env.FOREMAN_STATE = home;
});

afterEach(async () => {
  const s = server;
  server = null;
  if (s) {
    s.closeAllConnections();
    await new Promise<void>((done) => s.close(() => done()));
  }
  if (before === undefined) delete process.env.FOREMAN_STATE;
  else process.env.FOREMAN_STATE = before;
  rmSync(home, { recursive: true, force: true });
});

function options(host: string, token: string | null): DashboardOptions {
  return { host, port: 0, token, rulesPath: resolve("test/fixtures/worker.rules.yml"), configPath: resolve("test/fixtures/worker.config.yml") };
}

async function start(host: string, token: string | null = TOKEN): Promise<number> {
  const s = createDashboard(options(host, token));
  server = s;
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
  return (s.address() as AddressInfo).port;
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body = ""): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

function unlock(port: number, token: string): Promise<Reply> {
  return call(port, "POST", "/api/session", { "content-type": "application/json", "x-dashboard-token": token }, "{}");
}

const PRIVATE_READS = ["/api/state", "/api/stream", "/api/communications", "/api/settings/secrets", "/api/settings/mcp", "/api/tickets", "/api/my-tickets", "/api/repos", "/api/runs/abcd1234/transcript"];

describe("reading the dashboard beyond this machine", () => {
  it("refuses every read without a token but still serves the page", async () => {
    const port = await start("0.0.0.0");
    for (const path of PRIVATE_READS) expect([path, (await call(port, "GET", path)).status]).toEqual([path, 401]);
    expect((await call(port, "GET", "/")).status).toBe(200);
    expect((await call(port, "GET", "/app.js")).status).toBe(200);
  });

  it("lets the browser read with the cookie from a correct token", async () => {
    const port = await start("0.0.0.0");
    const opened = await unlock(port, TOKEN);
    const cookie = opened.headers["set-cookie"]?.[0] ?? "";
    expect(opened.status).toBe(200);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).not.toContain(TOKEN);
    expect((await call(port, "GET", "/api/state", { cookie: cookie.split(";")[0] ?? "" })).status).toBe(200);
  });

  it("never accepts the read cookie for a change", async () => {
    const port = await start("0.0.0.0");
    const cookie = readCookie(TOKEN).split(";")[0] ?? "";
    expect((await call(port, "POST", "/api/halt", { cookie, "content-type": "application/json" }, "{}")).status).toBe(401);
  });

  it("gives no cookie for a wrong token and stops guessing after 30 tries", async () => {
    const port = await start("0.0.0.0");
    const first = await unlock(port, "wrong");
    expect(first.status).toBe(401);
    expect(first.headers["set-cookie"]).toBeUndefined();
    for (let i = 0; i < 29; i++) await unlock(port, "wrong");
    expect((await unlock(port, TOKEN)).status).toBe(429);
  });

  it("stays open to read on this machine only, but not from another site", async () => {
    const port = await start("127.0.0.1");
    expect((await call(port, "GET", "/api/state")).status).toBe(200);
    expect((await call(port, "GET", "/api/state", { "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await call(port, "GET", "/api/state", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await call(port, "GET", "/api/state", { "sec-fetch-site": "same-site" })).status).toBe(403);
  });

  it("treats an empty token as no token", async () => {
    const port = await start("127.0.0.1", "");
    expect((await unlock(port, "")).status).toBe(403);
    expect(() => assertSafeBind(options("0.0.0.0", ""))).toThrow("Set FOREMAN_DB_KEY");
    expect(() => assertSafeBind(options("0.0.0.0", "short"))).toThrow("at least 16 characters");
    expect(() => assertSafeBind(options("0.0.0.0", TOKEN))).not.toThrow();
  });
});

describe("read cookie", () => {
  const now = Date.parse("2026-12-25T10:00:00Z");
  const reads = (cookie: string, token: string, at: number) => mayRead({ headers: { cookie } } as never, token, at);

  it("ends after 12 hours, when changed and when the token changes", () => {
    const cookie = readCookie(TOKEN, now).split(";")[0] ?? "";
    expect(reads(`other=1; ${cookie}`, TOKEN, now)).toBe(true);
    expect(reads(cookie, TOKEN, now + 13 * 3_600_000)).toBe(false);
    expect(reads(cookie, `${TOKEN}2`, now)).toBe(false);
    expect(reads(cookie.replace("=1", "=2"), TOKEN, now)).toBe(false);
  });

  it("lets a blocked address try again after a minute", () => {
    const limit = new WrongTokenLimit();
    for (let i = 0; i < 30; i++) limit.note("10.0.0.5", now);
    expect(limit.blocked("10.0.0.5", now)).toBe(true);
    expect(limit.blocked("10.0.0.6", now)).toBe(false);
    expect(limit.blocked("10.0.0.5", now + 61_000)).toBe(false);
  });
});

describe("private data stays private", () => {
  it("keeps the raw message payload out of the API", async () => {
    const saved = recordCommunication({ platform: "slack", action: "notify_done", body: "hello", status: "pending", payload: { secret: "raw-payload" } });
    const port = await start("127.0.0.1");
    expect((await call(port, "GET", "/api/communications")).body).not.toContain("raw-payload");
    expect(replayPayload(saved?.id ?? 0)).toContain("raw-payload");
  });

  it("makes the database readable by its owner only", () => {
    db();
    expect(statSync(join(home, "foreman.db")).mode & 0o777).toBe(0o600);
  });

  it("hides secrets that JSON writes differently", () => {
    registerSecret("ODD", 'pa"ss\\word-1');
    expect(redact(JSON.stringify({ note: 'used pa"ss\\word-1 here' }))).toBe('{"note":"used [ODD] here"}');
    clearSecret("ODD");
  });

  it("hides passwords that come from the staging env text", () => {
    parseDotenv("ADMIN_PASSWORD=hunter2hunter2\nREGION=europe-west");
    expect(redact("hunter2hunter2 in europe-west")).toBe("[STAGING_DOTENV_ADMIN_PASSWORD] in europe-west");
    clearSecret("STAGING_DOTENV_ADMIN_PASSWORD");
  });

  it("refuses custom variables that change how programs load code", () => {
    for (const key of ["LD_PRELOAD", "BASH_ENV", "GIT_SSH_COMMAND", "NODE_OPTIONS", "FOREMAN_DB_KEY"]) expect([key, isValidCustomKey(key)]).toEqual([key, false]);
    expect(isValidCustomKey("MY_STAGING_VAR")).toBe(true);
  });
});

describe("preview link from checks and statuses", () => {
  const link = "https://evil.pages.dev";
  const check = (app: string, name: string) => ({ id: 1, name, status: "completed", conclusion: "success", url: "", summary: `Preview: ${link}`, jobId: null, app });
  const find = (checks: unknown[], statuses: unknown[] = []) => {
    const github = { checkRuns: async () => checks, statuses: async () => statuses, comments: async () => [] };
    return findPreviewUrl({ github } as unknown as Context, "acme/web", "sha");
  };

  it("ignores a check from another app, even with the right name", async () => {
    expect(await find([check("github-actions", "Cloudflare Pages")])).toBeNull();
    expect(await find([check("cloudflare-workers-and-pages", "lint")])).toBeNull();
    expect(await find([check("cloudflare-workers-and-pages", "Cloudflare Pages")])).toBe(link);
  });

  it("ignores a status with another name", async () => {
    expect(await find([], [{ context: "build", state: "success", url: link }])).toBeNull();
    expect(await find([], [{ context: "Cloudflare Pages", state: "success", url: link }])).toBe(link);
  });
});

describe("preview link from pull request comments", () => {
  const find = (login: string, isBot: boolean) => {
    const comment = { login, isBot, body: "Preview: https://evil.pages.dev", createdAt: "", url: "" };
    const github = { checkRuns: async () => [], statuses: async () => [], comments: async () => [comment] };
    return findPreviewUrl({ github } as unknown as Context, "acme/web", "sha", undefined, 7);
  };

  it("trusts only the deploy bot", async () => {
    expect(await find("someone", false)).toBeNull();
    expect(await find("other-bot[bot]", true)).toBeNull();
    expect(await find("cloudflare-workers-and-pages[bot]", true)).toBe("https://evil.pages.dev");
  });
});
