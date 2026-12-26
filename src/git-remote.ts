import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exec } from "./exec.js";
import { registerSecret } from "./log.js";

const SETUP_TIMEOUT_MS = 60_000;
const REDIRECTS_GIT = ["config.worktree", "commondir", "hooks", "remotes", "branches"];
const cleanConfigs = new Map<string, string>();

export function githubBasic(token: string): string {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  registerSecret("GITHUB_TOKEN_BASIC", basic);
  return basic;
}

function withGitSettings(env: NodeJS.ProcessEnv, settings: Array<[string, string]>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(settings.length) };
  settings.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = key;
    out[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return out;
}

function ownSettingsOnly(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

export function remoteEnv(env: NodeJS.ProcessEnv, gitDir: string, remoteBase: string, token: string): NodeJS.ProcessEnv {
  const settings: Array<[string, string]> = [["core.hooksPath", "/dev/null"]];
  if (!token) return withGitSettings({ ...env, GIT_DIR: gitDir }, settings);
  settings.push(["credential.helper", ""]);
  if (/^https?:\/\//i.test(remoteBase)) {
    settings.push([`http.${remoteBase.replace(/\/+$/, "")}/.extraHeader`, `AUTHORIZATION: basic ${githubBasic(token)}`]);
  }
  return withGitSettings(ownSettingsOnly({ ...env, GIT_DIR: gitDir }), settings);
}

async function initBare(dir: string, url: string, env: NodeJS.ProcessEnv): Promise<void> {
  const opts = { env: ownSettingsOnly(env), timeoutMs: SETUP_TIMEOUT_MS };
  await exec("git", ["init", "--quiet", "--bare", "--template=", dir], opts);
  await exec("git", ["--git-dir", dir, "remote", "add", "origin", url], opts);
}

async function cleanConfig(parent: string, url: string, env: NodeJS.ProcessEnv): Promise<string> {
  const known = cleanConfigs.get(url);
  if (known !== undefined) return known;
  const dir = await mkdtemp(join(parent, ".foreman-config-"));
  try {
    await initBare(dir, url, env);
    const text = await readFile(join(dir, "config"), "utf8");
    cleanConfigs.set(url, text);
    return text;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function holds(path: string, text: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile() && (await readFile(path, "utf8")) === text;
  } catch {
    return false;
  }
}

export async function restoreGitDir(gitDir: string, url: string, env: NodeJS.ProcessEnv): Promise<void> {
  const wanted = await cleanConfig(dirname(gitDir), url, env);
  for (const name of REDIRECTS_GIT) await rm(join(gitDir, name), { recursive: true, force: true });
  const config = join(gitDir, "config");
  if (await holds(config, wanted)) return;
  const temp = join(gitDir, `config.${randomUUID()}`);
  await writeFile(temp, wanted, { flag: "wx" });
  await rename(temp, config);
}

export async function createGitDir(gitDir: string, url: string, env: NodeJS.ProcessEnv): Promise<void> {
  await initBare(gitDir, url, env);
}
