import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureRepoDeps } from "../src/deps.js";
import { agentEnv, engineEnv } from "../src/engine/env.js";
import { execRaw } from "../src/exec.js";
import { canShareDeps } from "../src/shared-deps.js";
import { statePath } from "../src/state.js";

const TOKEN = "ghp_child_env_token_123456";
const saved = { ...process.env };

function useEnv(vars: Record<string, string>): void {
  Object.assign(process.env, vars);
}

function repoWith(pkg: Record<string, unknown>): string {
  mkdirSync(statePath("worktrees"), { recursive: true });
  const dir = mkdtempSync(join(statePath("worktrees"), "repo-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", ...pkg }));
  writeFileSync(join(dir, "yarn.lock"), "__metadata:\n  version: 8\n");
  return dir;
}

function fakeYarn(body: string): string {
  const bin = mkdtempSync(join(tmpdir(), "foreman-bin-"));
  const seen = join(bin, "env.log");
  writeFileSync(join(bin, "yarn"), `#!/bin/sh\nenv > "${seen}"\n${body}\n`, { mode: 0o755 });
  useEnv({ PATH: `${bin}:${saved.PATH ?? ""}` });
  return seen;
}

beforeEach(() => useEnv({ FOREMAN_DB_KEY: "child-env-master-key-1234", GITHUB_TOKEN: TOKEN }));

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe("what child processes can see", () => {
  it("passes only known names, so a new secret is private by default", () => {
    useEnv({ AWS_SECRET_ACCESS_KEY: "aws", NPM_TOKEN: "npm", DATABASE_URL: "postgres://x", GIT_SSH_COMMAND: "ssh -i key", STAGING_DOTENV: "A=1", E2E_USER_PASSWORD: "p" });
    const env = agentEnv();
    for (const key of ["AWS_SECRET_ACCESS_KEY", "NPM_TOKEN", "DATABASE_URL", "GIT_SSH_COMMAND", "STAGING_DOTENV", "E2E_USER_PASSWORD", "FOREMAN_DB_KEY", "GITHUB_TOKEN"]) {
      expect([key, env[key]]).toEqual([key, undefined]);
    }
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME).toBe(process.env.HOME);
  });

  it("keeps settings with a known prefix but not the ones that look like keys", () => {
    useEnv({ ANTHROPIC_BASE_URL: "https://proxy.example.com", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_CUSTOM_HEADERS: "x: y", CLAUDE_CODE_USE_BEDROCK: "1", LC_ALL: "C", https_proxy: "http://proxy:3128" });
    const env = agentEnv();
    expect(env).toMatchObject({ ANTHROPIC_BASE_URL: "https://proxy.example.com", CLAUDE_CODE_USE_BEDROCK: "1", LC_ALL: "C", https_proxy: "http://proxy:3128" });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
  });

  it("passes extra names on request, but never Foreman's own keys", () => {
    useEnv({ FOREMAN_PASS_ENV: "AWS_REGION, ANTHROPIC_AUTH_TOKEN GITHUB_TOKEN FOREMAN_DB_KEY", AWS_REGION: "eu-west-1", ANTHROPIC_AUTH_TOKEN: "t" });
    const env = engineEnv();
    expect(env.AWS_REGION).toBe("eu-west-1");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("t");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.FOREMAN_DB_KEY).toBeUndefined();
  });

  it("uses the same limits when a caller gives no environment", async () => {
    const res = await execRaw("sh", ["-c", "env"]);
    expect(res.stdout).toContain("PATH=");
    expect(res.stdout).not.toContain("child-env-master-key-1234");
    expect(res.stdout).not.toContain(TOKEN);
  });
});

describe("installs", () => {
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");

  it("does not give install scripts the GitHub login", async () => {
    const seen = fakeYarn("mkdir -p node_modules");
    expect((await ensureRepoDeps(repoWith({}))).ok).toBe(true);
    expect(readFileSync(seen, "utf8")).not.toContain(basic);
  });

  it("gives it only to a repo that asks for private packages", async () => {
    const seen = fakeYarn("mkdir -p node_modules");
    expect((await ensureRepoDeps(repoWith({}), { privatePackages: true })).ok).toBe(true);
    expect(readFileSync(seen, "utf8")).toContain(`GIT_CONFIG_VALUE_0=AUTHORIZATION: basic ${basic}`);
  });

  it("says which setting is missing when a private package needs the login", async () => {
    fakeYarn('echo "fatal: could not read Username for https://github.com" >&2; exit 1');
    expect((await ensureRepoDeps(repoWith({}))).error).toContain("privatePackages: true");
  });

  it("does not run a planted profile file", async () => {
    const home = mkdtempSync(join(tmpdir(), "foreman-home-"));
    writeFileSync(join(home, ".profile"), `touch "${join(home, "ran")}"\n`);
    fakeYarn("mkdir -p node_modules");
    useEnv({ HOME: home });
    await ensureRepoDeps(repoWith({}));
    expect(() => readFileSync(join(home, "ran"))).toThrow();
  });

  it("shares packages only when prepare does nothing but set up husky", () => {
    for (const prepare of ["husky", "husky install", "husky install .config/husky", "husky || true"]) {
      expect([prepare, canShareDeps(repoWith({ scripts: { prepare } }))]).toEqual([prepare, true]);
    }
    for (const prepare of ["husky && node steal.js", "husky; curl x", "husky install && tsc", "husky-evil"]) {
      expect([prepare, canShareDeps(repoWith({ scripts: { prepare } }))]).toEqual([prepare, false]);
    }
  });
});
