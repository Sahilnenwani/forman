import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unreadFiles } from "../src/audit.js";
import type { Context } from "../src/context.js";
import { installCommandsFor } from "../src/deps.js";
import { isLockfile } from "../src/lockfiles.js";
import type { PreviewSettings } from "../src/preview-host.js";
import { devServerCommand, findPreviewUrl, stagingVerifyPrompt } from "../src/staging.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "foreman-generic-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function commentFrom(login: string, body: string) {
  return { login, isBot: true, body, createdAt: "", url: "" };
}

function findWith(parts: { statuses?: unknown[]; comments?: unknown[] }, settings?: PreviewSettings) {
  const github = { checkRuns: async () => [], statuses: async () => parts.statuses ?? [], comments: async () => parts.comments ?? [] };
  return findPreviewUrl({ github } as unknown as Context, "acme/web", "sha", settings, 7);
}

describe("preview links from other hosts", () => {
  const vercel = commentFrom("vercel[bot]", "| web | [Preview](https://web-git-fix-acme.vercel.app) | https://vercel.com/acme/web |");
  const netlify = commentFrom("netlify[bot]", "Deploy Preview: https://deploy-preview-7--acme.netlify.app/");

  it("finds Vercel and Netlify links with no settings", async () => {
    expect(await findWith({ comments: [vercel] })).toBe("https://web-git-fix-acme.vercel.app");
    expect(await findWith({ comments: [netlify] })).toBe("https://deploy-preview-7--acme.netlify.app");
    expect(await findWith({ statuses: [{ context: "netlify/acme/deploy-preview", state: "success", url: "https://deploy-preview-7--acme.netlify.app" }] })).toBe("https://deploy-preview-7--acme.netlify.app");
  });

  it("does not take one host's link from another host's bot", async () => {
    expect(await findWith({ comments: [commentFrom("netlify[bot]", "https://evil.vercel.app")] })).toBeNull();
    expect(await findWith({ comments: [commentFrom("someone[bot]", "https://evil.vercel.app")] })).toBeNull();
  });

  it("keeps to the named host when one is set", async () => {
    expect(await findWith({ comments: [vercel] }, { previewCheckName: "Cloudflare Pages" })).toBeNull();
    expect(await findWith({ comments: [vercel] }, { previewCheckName: "Vercel" })).toBe("https://web-git-fix-acme.vercel.app");
  });

  it("uses a custom host only from its own bot and domain", async () => {
    const settings = { previewCheckName: "Preview", previewBot: "deployer[bot]", previewDomain: "preview.example.com" };
    expect(await findWith({ comments: [commentFrom("deployer[bot]", "https://pr-7.preview.example.com/home")] }, settings)).toBe("https://pr-7.preview.example.com/home");
    expect(await findWith({ comments: [commentFrom("deployer[bot]", "https://pr-7.previewXexample.com")] }, settings)).toBeNull();
    expect(await findWith({ comments: [commentFrom("vercel[bot]", "https://pr-7.preview.example.com")] }, settings)).toBeNull();
  });

  it("does not cut a longer address down to a known domain", async () => {
    expect(await findWith({ comments: [commentFrom("vercel[bot]", "https://web.vercel.app.evil.example/x")] })).toBeNull();
  });
});

describe("local dev server command", () => {
  it("uses the repo's package manager", () => {
    const tail = "vite --mode staging --host 127.0.0.1 --port 4100 --strictPort";
    expect(devServerCommand(dir, 4100)).toBe(`npx ${tail}`);
    writeFileSync(join(dir, "pnpm-lock.yaml"), "");
    expect(devServerCommand(dir, 4100)).toBe(`pnpm exec ${tail}`);
    writeFileSync(join(dir, "yarn.lock"), "");
    expect(devServerCommand(dir, 4100)).toBe(`yarn ${tail}`);
  });

  it("uses the configured command with the port filled in", () => {
    expect(devServerCommand(dir, 4100, "python manage.py runserver 127.0.0.1:{port}")).toBe("python manage.py runserver 127.0.0.1:4100");
  });
});

describe("staging prompt", () => {
  const opts = {
    ticket: { id: "t", identifier: "ENG-1", title: "T", description: "", status: "Todo", assigneeId: null, owner: null, labels: [], estimate: 1, url: "" },
    phase: "before_merge" as const,
    baseUrl: "http://localhost:4100",
    targetLabel: "local dev server",
    shotsDir: "/tmp/shots",
    resultPath: "/tmp/result.json",
    hasAuthState: false,
  };

  it("does not send an app without login to a login form", () => {
    expect(stagingVerifyPrompt({ ...opts, needsLogin: false })).toContain("This app needs no login.");
    expect(stagingVerifyPrompt(opts)).toContain("E2E_USER_EMAIL");
  });
});

describe("lockfiles", () => {
  it("never leaves a new lockfile in a repo that has none", () => {
    expect(installCommandsFor(dir)).toEqual(["npm install --no-package-lock"]);
    writeFileSync(join(dir, "bun.lock"), "");
    expect(installCommandsFor(dir)).toEqual(["bun install --frozen-lockfile", "npm install --no-package-lock"]);
  });

  it("knows lockfiles of other languages", () => {
    expect(["poetry.lock", "api/uv.lock", "Cargo.lock", "go.sum", "web/yarn.lock"].every(isLockfile)).toBe(true);
    expect(isLockfile("src/lock.ts")).toBe(false);
    expect(unreadFiles(["poetry.lock", "app/main.py"], [])).toEqual(["app/main.py"]);
  });
});
