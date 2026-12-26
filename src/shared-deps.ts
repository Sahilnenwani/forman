import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { exec } from "./exec.js";
import { errorMessage, log } from "./log.js";
import { statePath } from "./state.js";
import { listTicketWorktreeDirs, sameDeviceAsPool, withRepoLock, worktreePoolDir, worktreesDir } from "./worktree.js";

export const HASH_FILE = ".foreman-deps-hash";
const SHARED_MARK = ".foreman-shared";
const LOCKFILES = ["yarn.lock", "pnpm-lock.yaml", "package-lock.json"];
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
const TICKET_CACHES = [".vite", ".cache"];
const NOT_STORED = [...TICKET_CACHES, ".vite-temp", ".tmp", ".foreman", SHARED_MARK];
const PACKAGE_NOTES = [".yarn-integrity", ".yarn-state.yml", ".package-lock.json", ".modules.yaml"];
const YARN_STATE = "install-state.gz";
const KEEP_UNUSED_MS = 7 * 86_400_000;
const LEFTOVER_MS = 3_600_000;
const LINK_TIMEOUT_MS = 120_000;

interface PackageFile {
  workspaces?: unknown;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function storeDir(): string {
  return statePath("deps-store");
}

function entryDir(fingerprint: string): string {
  return join(storeDir(), fingerprint);
}

function scratchDir(): string {
  const dir = join(storeDir(), `.tmp-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function remove(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true });
}

function readPackage(repoDir: string): PackageFile | null {
  try {
    return JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8")) as PackageFile;
  } catch {
    return null;
  }
}

const HUSKY_PREPARE = /^husky(?: install(?: [\w./-]+)?)?(?: \|\| (?:true|exit 0))?$/;

function hasLocalPackages(pkg: PackageFile): boolean {
  const specs = Object.values({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies });
  return specs.some((spec) => /^(file|link|portal|workspace):/.test(spec));
}

export function canShareDeps(repoDir: string): boolean {
  const pkg = readPackage(repoDir);
  if (!pkg || pkg.workspaces || hasLocalPackages(pkg)) return false;
  if (INSTALL_SCRIPTS.some((name) => pkg.scripts?.[name])) return false;
  if (pkg.scripts?.prepare && !HUSKY_PREPARE.test(pkg.scripts.prepare)) return false;
  return LOCKFILES.some((name) => existsSync(join(repoDir, name))) && sameDeviceAsPool(repoDir);
}

export function isShared(nodeModules: string): boolean {
  return existsSync(join(nodeModules, SHARED_MARK));
}

function sameFile(a: string, b: string): boolean {
  return existsSync(a) === existsSync(b) && (!existsSync(a) || readFileSync(a).equals(readFileSync(b)));
}

export function matchesStore(nodeModules: string, fingerprint: string): boolean {
  const stored = join(entryDir(fingerprint), "node_modules");
  if (!isShared(nodeModules)) return false;
  return !existsSync(stored) || PACKAGE_NOTES.every((name) => sameFile(join(stored, name), join(nodeModules, name)));
}

function markShared(nodeModules: string, fingerprint: string): void {
  writeFileSync(join(nodeModules, SHARED_MARK), `${fingerprint}\n`);
}

async function linkTree(from: string, to: string): Promise<void> {
  await exec("cp", ["-al", from, to], { timeoutMs: LINK_TIMEOUT_MS });
}

async function ownRootFiles(source: string, target: string): Promise<void> {
  const names = readdirSync(target).filter((name) => name.startsWith(".") && name !== ".bin");
  for (const name of names) {
    await remove(join(target, name));
    if (NOT_STORED.includes(name)) continue;
    cpSync(join(source, name), join(target, name), { recursive: true });
    await exec("chmod", ["-R", "u+w", join(target, name)], { timeoutMs: LINK_TIMEOUT_MS });
  }
}

async function makeReadOnly(nodeModules: string): Promise<void> {
  await exec("find", [nodeModules, "-type", "f", "-exec", "chmod", "a-w", "{}", "+"], { timeoutMs: LINK_TIMEOUT_MS });
}

function copyYarnState(from: string, toDir: string): void {
  if (!existsSync(from)) return;
  mkdirSync(toDir, { recursive: true });
  cpSync(from, join(toDir, YARN_STATE));
}

async function buildEntry(repoDir: string, fingerprint: string, draft: string): Promise<void> {
  const nodeModules = join(repoDir, "node_modules");
  const stored = join(draft, "node_modules");
  await linkTree(nodeModules, stored);
  await ownRootFiles(nodeModules, stored);
  await makeReadOnly(stored);
  copyYarnState(join(repoDir, ".yarn", YARN_STATE), draft);
  renameSync(draft, entryDir(fingerprint));
  markShared(nodeModules, fingerprint);
}

export async function publishDeps(repoDir: string, fingerprint: string): Promise<void> {
  await withRepoLock(`deps:${fingerprint}`, async () => {
    if (existsSync(entryDir(fingerprint))) return;
    const draft = scratchDir();
    try {
      await buildEntry(repoDir, fingerprint, draft);
      log("deps.shared", { repoDir, fingerprint });
    } catch (err) {
      await remove(draft);
      log("deps.share_failed", { repoDir, fingerprint, error: errorMessage(err) });
    }
  });
}

export interface SetAside {
  drop: () => Promise<void>;
  restore: () => Promise<void>;
}

export function setAside(nodeModules: string): SetAside {
  if (!existsSync(nodeModules)) return { drop: async () => undefined, restore: () => remove(nodeModules) };
  const dir = scratchDir();
  const old = join(dir, "node_modules");
  renameSync(nodeModules, old);
  return {
    drop: async () => {
      keepTicketCaches(old, nodeModules);
      await remove(dir);
    },
    restore: async () => {
      await remove(nodeModules);
      renameSync(old, nodeModules);
      await remove(dir);
    },
  };
}

function keepTicketCaches(from: string, to: string): void {
  for (const name of TICKET_CACHES) {
    if (existsSync(join(from, name)) && !existsSync(join(to, name))) renameSync(join(from, name), join(to, name));
  }
}

async function swapIn(fresh: string, nodeModules: string): Promise<void> {
  const aside = setAside(nodeModules);
  try {
    renameSync(fresh, nodeModules);
  } catch (err) {
    await aside.restore();
    throw err;
  }
  await aside.drop();
}

async function linkFrom(entry: string, repoDir: string, fingerprint: string, scratch: string): Promise<void> {
  const copy = join(scratch, "node_modules");
  await linkTree(join(entry, "node_modules"), copy);
  await ownRootFiles(join(entry, "node_modules"), copy);
  markShared(copy, fingerprint);
  await swapIn(copy, join(repoDir, "node_modules"));
  copyYarnState(join(entry, YARN_STATE), join(repoDir, ".yarn"));
  utimesSync(entry, new Date(), new Date());
}

export async function linkSharedDeps(repoDir: string, fingerprint: string): Promise<boolean> {
  return withRepoLock(`deps:${fingerprint}`, async () => {
    if (!existsSync(entryDir(fingerprint))) return false;
    const scratch = scratchDir();
    try {
      await linkFrom(entryDir(fingerprint), repoDir, fingerprint, scratch);
      return true;
    } catch (err) {
      log("deps.link_failed", { repoDir, fingerprint, error: errorMessage(err) });
      return false;
    } finally {
      await remove(scratch);
    }
  });
}

function childDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name));
}

function fingerprintsInUse(): Set<string> {
  const roots = [...childDirs(worktreePoolDir()), ...listTicketWorktreeDirs().map((name) => join(worktreesDir(), name))];
  const hashFiles = roots.flatMap(childDirs).map((repoDir) => join(repoDir, "node_modules", HASH_FILE));
  return new Set(hashFiles.filter((path) => existsSync(path)).map((path) => readFileSync(path, "utf8").trim()));
}

function isSpent(name: string, used: Set<string>, nowMs: number): boolean {
  if (used.has(name)) return false;
  const limit = name.startsWith(".") ? LEFTOVER_MS : KEEP_UNUSED_MS;
  return nowMs - statSync(join(storeDir(), name)).mtimeMs > limit;
}

async function takeOut(name: string, nowMs: number): Promise<boolean> {
  const path = join(storeDir(), name);
  if (!existsSync(path) || !isSpent(name, fingerprintsInUse(), nowMs)) return false;
  const scratch = scratchDir();
  renameSync(path, join(scratch, "gone"));
  await remove(scratch);
  return true;
}

export async function pruneSharedDeps(nowMs = Date.now()): Promise<string[]> {
  if (!existsSync(storeDir())) return [];
  const used = fingerprintsInUse();
  const spent = readdirSync(storeDir()).filter((name) => isSpent(name, used, nowMs));
  const removed: string[] = [];
  for (const name of spent) {
    if (await withRepoLock(`deps:${name}`, () => takeOut(name, nowMs))) removed.push(name);
  }
  if (removed.length > 0) log("deps.store_pruned", { removed });
  return removed;
}
