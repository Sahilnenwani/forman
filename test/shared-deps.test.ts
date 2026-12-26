import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { depsFingerprint, ensureRepoDeps, shareIdleDeps } from "../src/deps.js";
import { canShareDeps, pruneSharedDeps } from "../src/shared-deps.js";
import { statePath } from "../src/state.js";

const DAY = 86_400_000;
const path = process.env.PATH;
let calls = "";

function fakeYarn(body: string): void {
  const bin = mkdtempSync(join(tmpdir(), "foreman-bin-"));
  calls = join(bin, "calls.log");
  writeFileSync(join(bin, "yarn"), `#!/bin/sh\necho "$*" >> "${calls}"\n${body}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path ?? ""}`;
}

const INSTALL = `mkdir -p node_modules/left node_modules/.bin .yarn
echo "code" > node_modules/left/index.js
echo "state" > node_modules/.yarn-state.yml
echo "installed" > .yarn/install-state.gz
ln -sf ../left/index.js node_modules/.bin/left`;

function installs(): number {
  return existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0;
}

function repoAt(dir: string, version = "1.0.0", extra: Record<string, unknown> = {}): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version, ...extra }));
  writeFileSync(join(dir, "yarn.lock"), "__metadata:\n  version: 8\n");
  return dir;
}

function ticketRepo(ticket: string, version?: string, extra?: Record<string, unknown>): string {
  return repoAt(join(statePath("worktrees"), ticket, "app"), version, extra);
}

function inode(repoDir: string, file: string): number {
  return statSync(join(repoDir, "node_modules", file)).ino;
}

function warmTree(repoDir: string): string {
  mkdirSync(join(repoDir, "node_modules", "left"), { recursive: true });
  writeFileSync(join(repoDir, "node_modules", "left", "index.js"), "old\n");
  writeFileSync(join(repoDir, "node_modules", ".foreman-deps-hash"), `${depsFingerprint(repoDir)}\n`);
  return repoDir;
}

beforeEach(() => fakeYarn(INSTALL));

afterEach(() => {
  process.env.PATH = path;
});

describe("shared dependencies", () => {
  it("installs once and links the same files into the next ticket", async () => {
    const first = ticketRepo("ENG-1");
    const second = ticketRepo("ENG-2");
    expect((await ensureRepoDeps(first)).ok).toBe(true);
    expect((await ensureRepoDeps(second)).ok).toBe(true);
    expect(installs()).toBe(1);
    expect(inode(second, "left/index.js")).toBe(inode(first, "left/index.js"));
    expect(readFileSync(join(second, "node_modules", ".bin", "left"), "utf8")).toBe("code\n");
    expect(readFileSync(join(second, ".yarn", "install-state.gz"), "utf8")).toBe("installed\n");
  });

  it("does nothing on the second call for the same ticket", async () => {
    const repo = ticketRepo("ENG-1");
    await ensureRepoDeps(repo);
    const before = statSync(join(repo, "node_modules")).ino;
    await ensureRepoDeps(repo);
    expect(statSync(join(repo, "node_modules")).ino).toBe(before);
    expect(installs()).toBe(1);
  });

  it("keeps shared files read only and gives each ticket its own package manager notes", async () => {
    const first = ticketRepo("ENG-1");
    const second = ticketRepo("ENG-2");
    await ensureRepoDeps(first);
    await ensureRepoDeps(second);
    expect(statSync(join(second, "node_modules", "left", "index.js")).mode & 0o222).toBe(0);
    expect(inode(second, ".yarn-state.yml")).not.toBe(inode(first, ".yarn-state.yml"));
    writeFileSync(join(second, "node_modules", ".yarn-state.yml"), "changed\n");
    expect(readFileSync(join(first, "node_modules", ".yarn-state.yml"), "utf8")).toBe("state\n");
  });

  it("goes back to the shared files when an agent changed the packages and undid the package file", async () => {
    const repo = ticketRepo("ENG-1");
    await ensureRepoDeps(repo);
    writeFileSync(join(repo, "node_modules", ".yarn-state.yml"), "another version\n");
    writeFileSync(join(repo, "node_modules", "added.js"), "extra\n");
    await ensureRepoDeps(repo);
    expect(existsSync(join(repo, "node_modules", "added.js"))).toBe(false);
    expect(installs()).toBe(1);
  });

  it("installs again when the package file differs", async () => {
    await ensureRepoDeps(ticketRepo("ENG-1", "1.0.0"));
    await ensureRepoDeps(ticketRepo("ENG-2", "2.0.0"));
    expect(installs()).toBe(2);
  });

  it("keeps the ticket's own caches when its files are swapped for shared ones", async () => {
    await ensureRepoDeps(ticketRepo("ENG-1"));
    const second = warmTree(ticketRepo("ENG-2"));
    mkdirSync(join(second, "node_modules", ".vite"));
    writeFileSync(join(second, "node_modules", ".vite", "deps"), "mine\n");
    await ensureRepoDeps(second);
    expect(installs()).toBe(1);
    expect(readFileSync(join(second, "node_modules", "left", "index.js"), "utf8")).toBe("code\n");
    expect(readFileSync(join(second, "node_modules", ".vite", "deps"), "utf8")).toBe("mine\n");
  });

  it("uses a warm unshared tree as it is when nothing is stored yet", async () => {
    const repo = warmTree(ticketRepo("ENG-1"));
    expect((await ensureRepoDeps(repo)).ok).toBe(true);
    expect(installs()).toBe(0);
    expect(readFileSync(join(repo, "node_modules", "left", "index.js"), "utf8")).toBe("old\n");
  });

  it("puts the old tree back when a fresh install fails", async () => {
    fakeYarn("mkdir -p node_modules/half; exit 1");
    const repo = warmTree(ticketRepo("ENG-1"));
    writeFileSync(join(repo, "yarn.lock"), "__metadata:\n  version: 9\n");
    expect((await ensureRepoDeps(repo)).ok).toBe(false);
    expect(readdirSync(join(repo, "node_modules"))).toEqual(["left"]);
    expect(readdirSync(statePath("deps-store"))).toEqual([]);
  });

  it("leaves repos alone when their installs write their own files", () => {
    expect(canShareDeps(ticketRepo("ENG-1"))).toBe(true);
    expect(canShareDeps(ticketRepo("ENG-2", "1.0.0", { scripts: { prepare: "husky install" } }))).toBe(true);
    expect(canShareDeps(ticketRepo("ENG-3", "1.0.0", { workspaces: ["packages/*"] }))).toBe(false);
    expect(canShareDeps(ticketRepo("ENG-4", "1.0.0", { scripts: { postinstall: "node build.js" } }))).toBe(false);
    expect(canShareDeps(ticketRepo("ENG-5", "1.0.0", { dependencies: { a: "file:../a" } }))).toBe(false);
  });
});

describe("idle clean up", () => {
  function poolSlot(name: string): string {
    mkdirSync(join(statePath("repos"), "Org__app.git"), { recursive: true });
    return warmTree(repoAt(join(statePath("worktree-pool"), "Org__app", name)));
  }

  it("moves idle pool folders onto one shared copy", async () => {
    const one = poolSlot("slot-1");
    const two = poolSlot("slot-2");
    await shareIdleDeps(() => false);
    expect(installs()).toBe(1);
    expect(inode(two, "left/index.js")).toBe(inode(one, "left/index.js"));
  });

  it("does not touch anything while a ticket is running", async () => {
    const one = poolSlot("slot-1");
    await shareIdleDeps(() => true);
    expect(installs()).toBe(0);
    expect(readFileSync(join(one, "node_modules", "left", "index.js"), "utf8")).toBe("old\n");
  });

  it("removes stored copies nobody uses after a week and leftovers after an hour", async () => {
    const repo = ticketRepo("ENG-1");
    await ensureRepoDeps(repo);
    const used = depsFingerprint(repo);
    const store = statePath("deps-store");
    for (const name of ["unused", ".tmp-dead"]) mkdirSync(join(store, name));
    const now = Date.now();
    const old = new Date(now - 8 * DAY);
    utimesSync(join(store, used), old, old);
    expect(await pruneSharedDeps(now + 2 * 3_600_000)).toEqual([".tmp-dead"]);
    expect(await pruneSharedDeps(now + 8 * DAY)).toEqual(["unused"]);
    expect(readdirSync(store)).toEqual([used]);
  });

  it("never removes a stored copy while a ticket is linking from it", async () => {
    const first = ticketRepo("ENG-1");
    await ensureRepoDeps(first);
    const stored = join(statePath("deps-store"), depsFingerprint(first));
    rmSync(first, { recursive: true, force: true });
    const old = new Date(Date.now() - 8 * DAY);
    utimesSync(stored, old, old);
    const second = ticketRepo("ENG-2");
    const [linked, removed] = await Promise.all([ensureRepoDeps(second), pruneSharedDeps()]);
    expect(linked.ok).toBe(true);
    expect(removed).toEqual([]);
    expect(installs()).toBe(1);
    expect(readFileSync(join(second, "node_modules", "left", "index.js"), "utf8")).toBe("code\n");
  });
});
