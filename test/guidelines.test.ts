import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkerConfig } from "../src/config.js";
import { createDashboard } from "../src/dashboard/server.js";
import { composeGuidelines, readGuidelines, repoNameFor, saveGuidelines, UnknownScope } from "../src/guidelines.js";
import { hashText, RulesConflict } from "../src/rules-file.js";
import { statePath } from "../src/state.js";

const TOKEN = "dashboard-secret-token";

function workDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tw-guide-"));
  copyFileSync(resolve("test/fixtures/worker.config.yml"), join(dir, "worker.config.yml"));
  writeFileSync(join(dir, "guidelines.md"), "Global rules\n");
  return dir;
}

describe("coding rules files", () => {
  it("composes global then repo rules and skips an empty repo file", () => {
    const dir = workDir();
    const config = loadWorkerConfig(join(dir, "worker.config.yml"));
    expect(composeGuidelines(config, dir, "shop-core")).toBe("Global rules");
    saveGuidelines(config, dir, "shop-core", "Pulse rules\n", hashText(""));
    expect(composeGuidelines(config, dir, "shop-core")).toBe("Global rules\n\n## Rules for shop-core\n\nPulse rules");
    expect(composeGuidelines(config, dir, "shop-checks")).toBe("Global rules");
    expect(composeGuidelines(config, dir, null)).toBe("Global rules");
    expect(repoNameFor(config, "Acme-Inc/shop-core")).toBe("shop-core");
    expect(repoNameFor(config, "Acme-Inc/unknown")).toBeNull();
  });

  it("refuses unknown scopes and stale saves, and backs up the old text", () => {
    const dir = workDir();
    const config = loadWorkerConfig(join(dir, "worker.config.yml"));
    expect(() => readGuidelines(config, dir, "../worker.config")).toThrow(UnknownScope);
    expect(() => readGuidelines(config, dir, "api_server")).toThrow(UnknownScope);
    expect(() => saveGuidelines(config, dir, "global", "x", hashText("stale"))).toThrow(RulesConflict);
    const before = existsSync(statePath("guidelines-history")) ? readdirSync(statePath("guidelines-history")).length : 0;
    const saved = saveGuidelines(config, dir, "global", "New global\n", hashText("Global rules\n"));
    expect(saved.hash).toBe(hashText("New global\n"));
    expect(readFileSync(join(dir, "guidelines.md"), "utf8")).toBe("New global\n");
    expect(readdirSync(statePath("guidelines-history"))).toHaveLength(before + 1);
  });
});

describe("dashboard coding rules routes", () => {
  let server: Server | null = null;

  afterEach(async () => {
    const s = server;
    server = null;
    if (s) await new Promise<void>((done) => s.close(() => done()));
  });

  async function start(dir: string): Promise<number> {
    const s = createDashboard({ host: "127.0.0.1", port: 0, token: TOKEN, rulesPath: resolve("test/fixtures/worker.rules.yml"), configPath: join(dir, "worker.config.yml") });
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

  it("reads global and repo rules with the scope list", async () => {
    const port = await start(workDir());
    const global = await call(port, "GET", "/api/guidelines");
    expect(global.status).toBe(200);
    expect(global.json.text).toBe("Global rules\n");
    expect(global.json.scopes).toEqual(["global", "shop-core", "shop_web_app", "shop-stream", "shop-checks", "dashboard-service"]);
    const repo = await call(port, "GET", "/api/guidelines?scope=shop-core");
    expect(repo.json).toMatchObject({ scope: "shop-core", text: "", file: "guidelines/shop-core.md" });
    expect((await call(port, "GET", "/api/guidelines?scope=..%2Fworker.config")).status).toBe(404);
    expect((await call(port, "GET", "/api/guidelines?scope=api_server")).status).toBe(404);
  });

  it("saves a repo file with the token and refuses bad saves", async () => {
    const dir = workDir();
    const port = await start(dir);
    const big = "x".repeat(10_000);
    const saved = await call(port, "POST", "/api/guidelines", { scope: "shop-core", text: big, base: hashText("") });
    expect(saved.status).toBe(200);
    expect(readFileSync(join(dir, "guidelines", "shop-core.md"), "utf8")).toBe(big);
    expect((await call(port, "POST", "/api/guidelines", { scope: "shop-core", text: "y", base: hashText("") })).status).toBe(409);
    expect((await call(port, "POST", "/api/guidelines", { scope: "nope", text: "y", base: hashText("") })).status).toBe(404);
    expect((await call(port, "POST", "/api/guidelines", { scope: "global", text: "y", base: hashText("Global rules\n") }, "wrong-token-value")).status).toBe(401);
    expect((await call(port, "POST", "/api/guidelines", { scope: "global", text: "x".repeat(70_000), base: hashText("Global rules\n") })).status).toBe(413);
    expect(readFileSync(join(dir, "guidelines.md"), "utf8")).toBe("Global rules\n");
  });
});
