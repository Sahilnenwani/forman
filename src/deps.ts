import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentEnv } from "./engine/env.js";
import { execRaw, type ExecResult } from "./exec.js";
import { githubBasic } from "./git-remote.js";
import { wrapHeavyTools } from "./heavy.js";
import { NODE_LOCKFILES } from "./lockfiles.js";
import { clip, log } from "./log.js";
import { canShareDeps, HASH_FILE, isShared, linkSharedDeps, matchesStore, publishDeps, setAside } from "./shared-deps.js";
import { getSecret } from "./vault.js";
import { listBareRepoDirs, listRepoPoolSlots, repoKeyFromBareDir, withRepoLock } from "./worktree.js";

export interface DepsOptions {
  timeoutMs?: number;
  privatePackages?: boolean;
}

const INSTALL_TIMEOUT_MS = 4 * 60_000;
const NPM_LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"];
const BUN_LOCKFILES = ["bun.lock", "bun.lockb"];
const NPM_WITHOUT_LOCKFILE = "npm install --no-package-lock";

export function depsEnv(token: string | null): NodeJS.ProcessEnv {
  const env = agentEnv();
  if (token) {
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_CONFIG_COUNT = "3";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${githubBasic(token)}`;
    env.GIT_CONFIG_KEY_1 = "url.https://github.com/.insteadOf";
    env.GIT_CONFIG_VALUE_1 = "ssh://git@github.com/";
    env.GIT_CONFIG_KEY_2 = "url.https://github.com/.insteadOf";
    env.GIT_CONFIG_VALUE_2 = "git@github.com:";
  }
  return env;
}

export function installCommandsFor(repoDir: string): string[] {
  const yarnLock = join(repoDir, "yarn.lock");
  if (existsSync(yarnLock)) {
    const head = readFileSync(yarnLock, "utf8").slice(0, 300);
    if (/yarn lockfile v1/i.test(head)) return ["yarn install --frozen-lockfile", "yarn install"];
    return ["yarn install --immutable", "yarn install"];
  }
  if (existsSync(join(repoDir, "pnpm-lock.yaml"))) return ["pnpm install --frozen-lockfile", "pnpm install"];
  if (NPM_LOCKFILES.some((name) => existsSync(join(repoDir, name)))) return ["npm ci", "npm install"];
  if (BUN_LOCKFILES.some((name) => existsSync(join(repoDir, name)))) return ["bun install --frozen-lockfile", NPM_WITHOUT_LOCKFILE];
  return [NPM_WITHOUT_LOCKFILE];
}

export function binRunnerFor(repoDir: string): string {
  if (existsSync(join(repoDir, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoDir, "pnpm-lock.yaml"))) return "pnpm exec";
  return "npx";
}

export function depsFingerprint(repoDir: string): string {
  const h = createHash("sha256");
  const pkg = join(repoDir, "package.json");
  if (existsSync(pkg)) h.update(readFileSync(pkg));
  for (const name of NODE_LOCKFILES) {
    const p = join(repoDir, name);
    if (existsSync(p)) {
      h.update(name);
      h.update(readFileSync(p));
    }
  }
  return h.digest("hex").slice(0, 16);
}

export interface DepsResult {
  ok: boolean;
  error: string;
}

function warmHit(nodeModules: string, hashPath: string, want: string): boolean {
  if (!existsSync(nodeModules) || !existsSync(hashPath)) return false;
  try {
    return readFileSync(hashPath, "utf8").trim() === want;
  } catch {
    return false;
  }
}

interface Tree {
  repoDir: string;
  nodeModules: string;
  hashPath: string;
  want: string;
}

function treeOf(repoDir: string): Tree {
  const nodeModules = join(repoDir, "node_modules");
  return { repoDir, nodeModules, hashPath: join(nodeModules, HASH_FILE), want: depsFingerprint(repoDir) };
}

export async function ensureRepoDeps(repoDir: string, opts: DepsOptions = {}): Promise<DepsResult> {
  if (!existsSync(join(repoDir, "package.json"))) return { ok: true, error: "" };
  const result = await readyDeps(treeOf(repoDir), opts);
  if (result.ok) wrapHeavyTools(join(repoDir, "node_modules"));
  return result;
}

async function readyDeps(tree: Tree, opts: DepsOptions): Promise<DepsResult> {
  const { repoDir, nodeModules, want } = tree;
  const share = canShareDeps(repoDir);
  const warm = warmHit(nodeModules, tree.hashPath, want);
  if (warm && matchesStore(nodeModules, want)) return ready("deps.warm_hit", tree);
  if (share && (await linkSharedDeps(repoDir, want))) return ready("deps.linked", tree);
  if (warm) return ready("deps.warm_hit", tree);
  rmSync(tree.hashPath, { force: true });
  if (!share && !isShared(nodeModules)) return installKeepingLockfiles(tree, opts);
  return installFresh(tree, opts, share);
}

function ready(event: string, tree: Tree): DepsResult {
  log(event, { repoDir: tree.repoDir, fingerprint: tree.want });
  return { ok: true, error: "" };
}

async function installFresh(tree: Tree, opts: DepsOptions, share: boolean): Promise<DepsResult> {
  const aside = setAside(tree.nodeModules);
  const result = await installKeepingLockfiles(tree, opts).catch(async (err: unknown) => {
    await aside.restore();
    throw err;
  });
  if (!result.ok) {
    await aside.restore();
    return result;
  }
  await aside.drop();
  if (share) await publishDeps(tree.repoDir, tree.want);
  return result;
}

const sharingTried = new Set<string>();

async function shareIdleTree(repoDir: string, opts: DepsOptions): Promise<void> {
  if (!existsSync(join(repoDir, "package.json")) || !canShareDeps(repoDir)) return;
  const tree = treeOf(repoDir);
  if (!warmHit(tree.nodeModules, tree.hashPath, tree.want) || matchesStore(tree.nodeModules, tree.want)) return;
  if (await linkSharedDeps(repoDir, tree.want)) return;
  if (sharingTried.has(tree.want)) return;
  sharingTried.add(tree.want);
  const result = await installFresh(tree, opts, true);
  if (!result.ok) log("deps.share_failed", { repoDir, fingerprint: tree.want, error: result.error });
}

export async function shareIdleDeps(isBusy: () => boolean, optsFor: (repoKey: string) => DepsOptions = () => ({})): Promise<void> {
  for (const bareDir of listBareRepoDirs()) {
    const repoKey = repoKeyFromBareDir(bareDir);
    if (!repoKey) continue;
    for (const slotDir of listRepoPoolSlots(repoKey)) {
      if (isBusy()) return;
      await withRepoLock(bareDir, () => shareIdleTree(slotDir, optsFor(repoKey)));
    }
  }
}

async function installKeepingLockfiles(tree: Tree, opts: DepsOptions): Promise<DepsResult> {
  const lockfiles = snapshotLockfiles(tree.repoDir);
  try {
    return await installDeps(tree, opts);
  } finally {
    restoreLockfiles(lockfiles);
  }
}

function snapshotLockfiles(repoDir: string): Array<{ path: string; body: Buffer }> {
  return NODE_LOCKFILES.map((name) => join(repoDir, name))
    .filter((path) => existsSync(path))
    .map((path) => ({ path, body: readFileSync(path) }));
}

function restoreLockfiles(lockfiles: Array<{ path: string; body: Buffer }>): void {
  for (const { path, body } of lockfiles) {
    try {
      if (!existsSync(path) || !readFileSync(path).equals(body)) writeFileSync(path, body);
    } catch (err) {
      log("deps.lockfile_restore_failed", { path, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

const NEEDS_LOGIN = /could not read Username|Authentication failed|Permission denied \(publickey\)|Repository not found/i;

function installError(res: ExecResult, opts: DepsOptions): string {
  const output = (res.stderr || res.stdout || `exit ${res.code}`).trim();
  const text = clip(output, 500);
  if (opts.privatePackages || !NEEDS_LOGIN.test(output)) return text;
  return `${text}\nIf this repo installs packages from private GitHub repos, set privatePackages: true for it in worker.config.yml.`;
}

async function installDeps(tree: Tree, opts: DepsOptions): Promise<DepsResult> {
  const { repoDir, nodeModules, hashPath, want } = tree;
  const commands = installCommandsFor(repoDir);
  const env = depsEnv(opts.privatePackages ? getSecret("GITHUB_TOKEN") : null);
  const timeoutMs = Math.min(opts.timeoutMs ?? INSTALL_TIMEOUT_MS, 5 * 60_000);
  let lastError = "";
  for (const cmd of commands) {
    log("deps.install_start", { repoDir, cmd });
    const res = await execRaw("sh", ["-c", cmd], { cwd: repoDir, env, timeoutMs });
    if (res.code === 0 && !res.stopped && existsSync(nodeModules)) {
      try {
        writeFileSync(hashPath, `${want}\n`, "utf8");
      } catch {
        /* ignore */
      }
      log("deps.installed", { repoDir, cmd });
      return { ok: true, error: "" };
    }
    lastError = installError(res, opts);
    log("deps.install_retry", { repoDir, cmd, code: res.code, error: lastError });
    if (res.stopped) break;
  }
  log("deps.install_failed", { repoDir, error: lastError });
  return { ok: false, error: lastError };
}
