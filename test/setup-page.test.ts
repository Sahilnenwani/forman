import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpenCode } from "../src/dashboard/open-code.js";
import { createDashboard, isLoopback, type DashboardOptions } from "../src/dashboard/server.js";
import type { SetupControl, SetupStatus } from "../src/onboarding/status.js";

const TOKEN = "dashboard-secret-token";
const SPENT = "this link was already used or is too old";

interface Reply {
  status: number;
  body: string;
}

let server: Server | null = null;

afterEach(async () => {
  const s = server;
  server = null;
  if (s) await new Promise<void>((done) => s.close(() => done()));
});

const STATUS: SetupStatus = {
  finished: false,
  steps: [{ id: "rules", title: "Confirm which tickets to take", done: false, detail: "Check the rules." }],
  pick: { team: "ENG", statuses: ["Todo"], assignee: "me", requiredLabels: ["foreman"], maxEstimate: 3, allowNoEstimate: false, requireDescription: true },
  autoPick: false,
  runsInDocker: false,
  checks: null,
};

function fakeSetup(calls: string[]): SetupControl {
  return {
    status: () => STATUS,
    check: async () => {
      calls.push("check");
      return { ...STATUS, checks: { at: "2026-01-01T00:00:00.000Z", results: [] } };
    },
    confirm: (autoPick) => {
      calls.push(`confirm ${autoPick}`);
      return { ...STATUS, finished: true, autoPick };
    },
    forgetChecks: () => {
      calls.push("forget");
    },
  };
}

async function start(extra: Partial<DashboardOptions> = {}): Promise<number> {
  const s = createDashboard({
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    rulesPath: resolve("test/fixtures/worker.rules.yml"),
    configPath: resolve("test/fixtures/worker.config.yml"),
    ...extra,
  });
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
      res.on("end", () => done({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

function post(port: number, path: string, body: object, extra: Record<string, string> = {}): Promise<Reply> {
  return call(port, "POST", path, { "content-type": "application/json", ...extra }, JSON.stringify(body));
}

function authed(port: number, path: string, body: object): Promise<Reply> {
  return post(port, path, body, { "x-dashboard-token": TOKEN });
}

function withCode(): { openCode: OpenCode; code: string } {
  const openCode = new OpenCode();
  return { openCode, code: openCode.create() };
}

describe("setup routes", () => {
  it("returns null without setup and 409 for writes", async () => {
    const port = await start();
    const read = await call(port, "GET", "/api/setup");
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toBeNull();
    expect((await authed(port, "/api/setup/check", {})).status).toBe(409);
    expect((await authed(port, "/api/setup/confirm", { autoPick: true })).status).toBe(409);
  });

  it("returns the status and serves the script", async () => {
    const port = await start({ setup: fakeSetup([]) });
    expect(JSON.parse((await call(port, "GET", "/api/setup")).body)).toEqual(STATUS);
    expect((await call(port, "GET", "/setup.js")).status).toBe(200);
  });

  it("refuses a cross-site read", async () => {
    const port = await start({ setup: fakeSetup([]) });
    expect((await call(port, "GET", "/api/setup", { "sec-fetch-site": "cross-site" })).status).toBe(403);
  });

  it("needs the token to check or confirm", async () => {
    const calls: string[] = [];
    const port = await start({ setup: fakeSetup(calls) });
    expect((await post(port, "/api/setup/check", {})).status).toBe(401);
    expect((await post(port, "/api/setup/confirm", { autoPick: true })).status).toBe(401);
    expect(calls).toEqual([]);
    expect((await authed(port, "/api/setup/check", {})).status).toBe(200);
    const confirmed = await authed(port, "/api/setup/confirm", { autoPick: false });
    expect(JSON.parse(confirmed.body).finished).toBe(true);
    expect(calls).toEqual(["check", "confirm false"]);
  });

  it("clears the last check when a setting is saved, not on other writes", async () => {
    const calls: string[] = [];
    const port = await start({ setup: fakeSetup(calls) });
    expect((await authed(port, "/api/settings/secrets", {})).status).toBe(400);
    expect(calls).toEqual([]);
    expect((await authed(port, "/api/settings/secrets", { key: "LINEAR_API_KEY", clear: true })).status).toBe(200);
    expect(calls).toEqual(["forget"]);
  });

  it("rejects an autoPick that is not a boolean", async () => {
    const calls: string[] = [];
    const port = await start({ setup: fakeSetup(calls) });
    expect((await authed(port, "/api/setup/confirm", { autoPick: "yes" })).status).toBe(400);
    expect((await authed(port, "/api/setup/confirm", {})).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("keeps the existing token errors", async () => {
    const port = await start({ setup: fakeSetup([]) });
    const wrong = await post(port, "/api/setup/check", {}, { "x-dashboard-token": "wrong" });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toContain("wrong dashboard token");
  });

  it("says controls are off when no token is set", async () => {
    const port = await start({ token: null, setup: fakeSetup([]) });
    const reply = await post(port, "/api/setup/check", {});
    expect(reply.status).toBe(403);
    expect(reply.body).toContain("controls are off");
  });
});

describe("one-time open link", () => {
  it("knows which hosts are loopback", () => {
    expect(["127.0.0.1", "localhost", "::1"].every(isLoopback)).toBe(true);
    expect(["0.0.0.0", "::", "worker.lan"].some(isLoopback)).toBe(false);
  });

  it("gives the token once", async () => {
    const { openCode, code } = withCode();
    const port = await start({ openCode });
    const first = await post(port, "/api/open", { code });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toEqual({ token: TOKEN });
    const second = await post(port, "/api/open", { code });
    expect(second.status).toBe(401);
    expect(second.body).toContain(SPENT);
  });

  it("limits wrong codes", async () => {
    const { openCode, code } = withCode();
    const port = await start({ openCode });
    for (let i = 0; i < 30; i++) expect((await post(port, "/api/open", { code: "wrong" })).status).toBe(401);
    expect((await post(port, "/api/open", { code })).status).toBe(429);
  });

  it("does not use up the code on a refused request", async () => {
    const { openCode, code } = withCode();
    const port = await start({ openCode });
    expect((await post(port, "/api/open", { code }, { origin: "http://attacker.example" })).status).toBe(403);
    expect((await post(port, "/api/open", { code }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(port, "/api/open", { code }, { "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await post(port, "/api/open", { code }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(port, "/api/open", { code }, { "sec-fetch-site": "same-origin" })).status).toBe(200);
  });

  it("is missing on a public address", async () => {
    const { openCode, code } = withCode();
    const port = await start({ openCode, host: "0.0.0.0" });
    expect((await post(port, "/api/open", { code })).status).toBe(404);
    expect(openCode.claim(code)).toBe(true);
  });

  it("is missing without a code store", async () => {
    const port = await start();
    expect((await post(port, "/api/open", { code: "anything" })).status).toBe(404);
  });
});
