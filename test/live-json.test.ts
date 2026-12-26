import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { halt } from "../src/control.js";
import { LiveJson } from "../src/dashboard/live-json.js";
import { createDashboard } from "../src/dashboard/server.js";
import { log } from "../src/log.js";
import { saveSchedule } from "../src/health.js";
import { stateDir, statePath, writeAtomic } from "../src/state.js";

const TOKEN = "dashboard-secret-token";
let server: Server | null = null;

afterEach(async () => {
  const s = server;
  server = null;
  if (s) await new Promise<void>((done) => s.close(() => done()));
});

async function start(): Promise<string> {
  const s = createDashboard({ host: "127.0.0.1", port: 0, token: TOKEN, rulesPath: resolve("test/fixtures/worker.rules.yml"), configPath: resolve("test/fixtures/worker.config.yml") });
  server = s;
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

function read(url: string, etag: string | null = null): Promise<Response> {
  return fetch(url, etag ? { headers: { "If-None-Match": etag } } : {});
}

function source(value: object) {
  return { value, ignoring: value };
}

describe("LiveJson", () => {
  const at = 1_800_000_000_000;

  it("builds once while nothing changes, and again after a database or file change", () => {
    const live = new LiveJson();
    mkdirSync(stateDir(), { recursive: true });
    const file = statePath("watched.json");
    const build = vi.fn(() => source({ a: 1 }));
    const get = () => live.read("x", [file], "", build, at);
    get();
    get();
    expect(build).toHaveBeenCalledTimes(1);
    log("test.event", {});
    get();
    expect(build).toHaveBeenCalledTimes(2);
    writeFileSync(file, "one");
    get();
    expect(build).toHaveBeenCalledTimes(3);
    get();
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("builds again after 15 seconds and when cleared", () => {
    const live = new LiveJson();
    const build = vi.fn(() => source({ a: 1 }));
    live.read("x", [], "", build, at);
    live.read("x", [], "", build, at + 15_000);
    expect(build).toHaveBeenCalledTimes(2);
    live.clear();
    live.read("x", [], "", build, at + 15_000);
    expect(build).toHaveBeenCalledTimes(3);
  });
});

describe("unchanged replies", () => {
  it.each(["/api/state", "/api/analyzer", "/app.js", "/"])("answers 304 for %s when the browser already has it", async (path) => {
    const base = await start();
    const first = await read(base + path);
    const etag = first.headers.get("etag");
    expect(first.status).toBe(200);
    expect((await first.text()).length).toBeGreaterThan(0);
    const second = await read(base + path, etag);
    expect(second.status).toBe(304);
    expect(await second.text()).toBe("");
    expect(second.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("never lets the browser store state on disk", async () => {
    const base = await start();
    expect((await read(`${base}/api/state`)).headers.get("cache-control")).toBe("no-store");
    expect((await read(`${base}/app.js`)).headers.get("cache-control")).toBe("no-cache");
  });

  it("sends the new state as soon as the schedule or the halt switch changes", async () => {
    const base = await start();
    const first = await read(`${base}/api/state`);
    saveSchedule(new Date("2027-01-01T00:00:00.000Z"), false);
    const second = await read(`${base}/api/state`, first.headers.get("etag"));
    expect(second.status).toBe(200);
    expect(((await second.json()) as { schedule: { nextAt: string } }).schedule.nextAt).toBe("2027-01-01T00:00:00.000Z");
    halt("test", "test");
    expect((await read(`${base}/api/state`, second.headers.get("etag"))).status).toBe(200);
  });

  it("does not resend state when only the supervisor heartbeat moved", async () => {
    const base = await start();
    const status = { mode: "stop", heartbeat: "2026-12-24T10:00:00.000Z", day: "2026-12-24", judgeCalls: 0, judgeCostUsd: 0, reviewCalls: 0, reviewCostUsd: 0, watching: 0 };
    writeAtomic("supervisor.json", JSON.stringify(status));
    const first = await read(`${base}/api/state`);
    writeAtomic("supervisor.json", JSON.stringify({ ...status, heartbeat: "2026-12-24T10:00:20.000Z" }));
    expect((await read(`${base}/api/state`, first.headers.get("etag"))).status).toBe(304);
    writeAtomic("supervisor.json", JSON.stringify({ ...status, judgeCalls: 1 }));
    expect((await read(`${base}/api/state`, first.headers.get("etag"))).status).toBe(200);
  });
});
