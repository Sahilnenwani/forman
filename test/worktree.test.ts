import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { Git } from "../src/git.js";
import { openStatus, savePrStatus } from "../src/pr-status.js";
import { runScope } from "../src/run-context.js";
import { saveRun } from "../src/runs.js";
import {
  activeWorktreeTickets,
  bareRepoPath,
  listRepoPoolSlots,
  listTicketWorktreeDirs,
  MAX_WARM_POOL_SLOTS,
  safeRepoKey,
  sameDeviceAsPool,
  ticketWorktreeRoot,
  worktreeIncludesDir,
} from "../src/worktree.js";
import { git } from "./fakes.js";

function makeRemote(repos = ["shop-core"]): string {
  const root = mkdtempSync(join(tmpdir(), "tw-wt-remote-"));
  for (const repo of repos) {
    const remote = join(root, "Acme-Inc", `${repo}.git`);
    mkdirSync(remote, { recursive: true });
    git(remote, "init", "--bare", "-b", "dev");
    const seed = join(root, `seed-${repo}`);
    mkdirSync(seed, { recursive: true });
    git(seed, "init", "-b", "dev");
    writeFileSync(join(seed, ".gitignore"), "node_modules/\n.venv/\n");
    writeFileSync(join(seed, "a.txt"), "one\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "init");
    git(seed, "push", remote, "dev");
  }
  return root;
}

function makeGit(remoteRoot: string): Git {
  return new Git("unused", { authorName: "foreman", authorEmail: "tw@x" }, `file://${remoteRoot}`, ["main", "dev"]);
}

describe("warm pool device check", () => {
  it("treats a folder in the state volume as poolable even before the pool folder exists", () => {
    const dir = join(process.env.FOREMAN_STATE!, "worktrees", "ENG-1", "repo");
    mkdirSync(dir, { recursive: true });
    expect(sameDeviceAsPool(dir)).toBe(true);
  });
});

describe("saving unpushed work", () => {
  it("pins uncommitted changes to a wip ref even when the run was stopped", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "foreman-wip-"));
    git(repoDir, "init", "-q", "-b", "main");
    writeFileSync(join(repoDir, "a.txt"), "one\n");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-q", "-m", "base");
    const start = git(repoDir, "rev-parse", "HEAD");
    const g = new Git("unused", { authorName: "foreman", authorEmail: "tw@x" });
    const ws = { root: repoDir, repoDir, outDir: repoDir, repo: "x/y" };
    expect(await g.saveWip(ws, start, "refs/foreman/wip/ENG-1/run1")).toBeNull();
    writeFileSync(join(repoDir, "b.txt"), "agent work\n");
    const abort = new AbortController();
    abort.abort();
    const sha = await runScope.run({ id: "run1", ticket: "ENG-1", abort, costUsd: 0 }, () => g.saveWip(ws, start, "refs/foreman/wip/ENG-1/run1"));
    expect(sha).toBeTruthy();
    expect(git(repoDir, "rev-parse", "refs/foreman/wip/ENG-1/run1")).toBe(sha);
    expect(git(repoDir, "show", "refs/foreman/wip/ENG-1/run1:b.txt")).toBe("agent work");
  });
});

describe("shared bare repo and per-ticket worktrees", () => {
  it("isolates parallel tickets on one shared bare repo without branch lock conflicts", async () => {
    const remoteRoot = makeRemote(["shop-core"]);
    const g = makeGit(remoteRoot);

    const ws1 = await g.createTicketWorkspace("ENG-101", "Acme-Inc/shop-core", "shop-core");
    const ws2 = await g.createTicketWorkspace("ENG-102", "Acme-Inc/shop-core", "shop-core");

    await g.checkoutWorktree(ws1, "Acme-Inc/shop-core", "dev", { detach: true });
    await g.checkoutWorktree(ws2, "Acme-Inc/shop-core", "dev", { detach: true });

    await g.checkoutNew(ws1, "feat/ticket-101");
    await g.checkoutNew(ws2, "feat/ticket-102");

    writeFileSync(join(ws1.repoDir, "a.txt"), "from-101\n");
    writeFileSync(join(ws2.repoDir, "a.txt"), "from-102\n");

    const start1 = await g.head(ws1);
    const start2 = await g.head(ws2);
    expect(await g.squashSince(ws1, start1, "feat: 101")).toBe(true);
    expect(await g.squashSince(ws2, start2, "feat: 102")).toBe(true);
    await g.push(ws1, "feat/ticket-101", await g.head(ws1));
    await g.push(ws2, "feat/ticket-102", await g.head(ws2));

    expect(existsSync(bareRepoPath("Acme-Inc/shop-core"))).toBe(true);
    expect(readFileSync(join(ws1.repoDir, "a.txt"), "utf8")).toBe("from-101\n");
    expect(readFileSync(join(ws2.repoDir, "a.txt"), "utf8")).toBe("from-102\n");

    await g.cleanup(ws1);
    await g.cleanup(ws2);
    expect(existsSync(ws1.outDir)).toBe(false);
    expect(existsSync(ws1.repoDir)).toBe(true);
  });

  it("reuses worktree across follow-ups, resets dirty files, deletes stray files, and preserves caches", async () => {
    const remoteRoot = makeRemote(["shop-core"]);
    const g = makeGit(remoteRoot);

    const ws1 = await g.createTicketWorkspace("ENG-201", "Acme-Inc/shop-core", "shop-core");
    await g.checkoutWorktree(ws1, "Acme-Inc/shop-core", "dev", { detach: true });
    await g.checkoutNew(ws1, "feat/reuse-me");
    const start = await g.head(ws1);
    writeFileSync(join(ws1.repoDir, "a.txt"), "round-1\n");
    await g.squashSince(ws1, start, "feat: round 1");
    await g.push(ws1, "feat/reuse-me", await g.head(ws1));

    mkdirSync(join(ws1.repoDir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(ws1.repoDir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    mkdirSync(join(ws1.repoDir, ".venv"), { recursive: true });
    writeFileSync(join(ws1.repoDir, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    writeFileSync(join(ws1.repoDir, "stray-untracked.tmp"), "junk\n");
    writeFileSync(join(ws1.repoDir, "a.txt"), "dirty-uncommitted\n");
    await g.cleanup(ws1);

    const ws2 = await g.createTicketWorkspace("ENG-201", "Acme-Inc/shop-core", "shop-core");
    expect(ws2.repoDir).toBe(ws1.repoDir);
    await g.checkoutWorktree(ws2, "Acme-Inc/shop-core", "feat/reuse-me");

    expect(readFileSync(join(ws2.repoDir, "a.txt"), "utf8")).toBe("round-1\n");
    expect(existsSync(join(ws2.repoDir, "stray-untracked.tmp"))).toBe(false);
    expect(existsSync(join(ws2.repoDir, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(existsSync(join(ws2.repoDir, ".venv", "pyvenv.cfg"))).toBe(true);
    expect(await g.isClean(ws2)).toBe(true);
    await g.cleanup(ws2);
  });

  it("self-heals a corrupted worktree directory cleanly", async () => {
    const remoteRoot = makeRemote(["shop-core"]);
    const g = makeGit(remoteRoot);

    const ws = await g.createTicketWorkspace("ENG-301", "Acme-Inc/shop-core", "shop-core");
    mkdirSync(ws.repoDir, { recursive: true });
    writeFileSync(join(ws.repoDir, ".git"), "gitdir: /nonexistent/broken/path\n");

    await g.checkoutWorktree(ws, "Acme-Inc/shop-core", "dev", { detach: true });
    expect(readFileSync(join(ws.repoDir, "a.txt"), "utf8")).toBe("one\n");
    expect(await g.isClean(ws)).toBe(true);
    await g.cleanup(ws);
  });

  it("removes repo worktrees, deletes dangling local ticket branches, and prunes inactive tickets", async () => {
    const remoteRoot = makeRemote(["shop-core", "shop_web_app"]);
    const g = makeGit(remoteRoot);

    const keepRun = await g.createTicketWorkspace("ENG-401", "Acme-Inc/shop-core", "shop-core");
    await g.checkoutWorktree(keepRun, "Acme-Inc/shop-core", "dev", { detach: true });
    await g.checkoutNew(keepRun, "feat/keep-401");

    const keepPr = await g.createTicketWorkspace("ENG-402", "Acme-Inc/shop-core", "shop-core");
    await g.checkoutWorktree(keepPr, "Acme-Inc/shop-core", "dev", { detach: true });
    await g.checkoutNew(keepPr, "feat/keep-402");

    const stale = await g.createTicketWorkspace("ENG-403", "Acme-Inc/shop-core", "shop-core");
    await g.checkoutWorktree(stale, "Acme-Inc/shop-core", "dev", { detach: true });
    await g.checkoutNew(stale, "feat/stale-403");
    const stale2 = await g.createTicketWorkspace("ENG-403", "Acme-Inc/shop_web_app", "shop_web_app");
    await g.checkoutWorktree(stale2, "Acme-Inc/shop_web_app", "dev", { detach: true });

    db().prepare("delete from runs").run();
    db().prepare("delete from pr_status").run();
    saveRun({
      id: "aaaa0001",
      kind: "ticket",
      ticket: "ENG-401",
      repo: "Acme-Inc/shop-core",
      status: "review",
      startedAt: new Date().toISOString(),
      endedAt: null,
      costUsd: 0.1,
      detail: "PR opened",
      pr: "https://github.com/Acme-Inc/shop-core/pull/1",
      owner: "test",
      pid: process.pid,
      heartbeat: null,
      parent: null,
      reason: "",
    });
    savePrStatus(
      openStatus("https://github.com/Acme-Inc/shop-core/pull/2", "Acme-Inc/shop-core", "ENG-402", {
        threads: 0,
        failed: [],
        ciPending: false,
        reviewedHead: true,
        reviewers: [],
        bots: new Set(),
        pull: { state: "OPEN", draft: false, mergeState: "CLEAN", reviewDecision: "", changesBy: [] },
      }),
    );

    const active = activeWorktreeTickets();
    expect(active.has("ENG-401")).toBe(true);
    expect(active.has("ENG-402")).toBe(true);
    expect(active.has("ENG-403")).toBe(false);

    const pruned = await g.pruneWorktrees(active);
    expect(pruned.removed).toEqual(["ENG-403"]);
    expect(existsSync(ticketWorktreeRoot("ENG-403"))).toBe(false);
    expect(existsSync(ticketWorktreeRoot("ENG-401"))).toBe(true);
    expect(existsSync(ticketWorktreeRoot("ENG-402"))).toBe(true);

    const bareBranches = git(bareRepoPath("Acme-Inc/shop-core"), "branch", "--list");
    expect(bareBranches).not.toContain("feat/stale-403");

    await g.removeTicketRepo("ENG-401", "shop-core");
    expect(existsSync(ticketWorktreeRoot("ENG-401"))).toBe(false);
    expect(listTicketWorktreeDirs()).toEqual(["ENG-402"]);

    await g.cleanupTicket("ENG-402");
    expect(listTicketWorktreeDirs()).toEqual([]);
  });

  it("recycles cleaned worktrees into a bounded warm pool and leases warm node_modules to new tickets", async () => {
    const remoteRoot = makeRemote(["shop-core"]);
    const g = makeGit(remoteRoot);
    const repoKey = safeRepoKey("Acme-Inc/shop-core");

    const wsA = await g.createTicketWorkspace("ENG-501", "Acme-Inc/shop-core", "shop-core");
    await g.checkoutWorktree(wsA, "Acme-Inc/shop-core", "dev", { detach: true });
    await g.checkoutNew(wsA, "feat/pool-501");
    mkdirSync(join(wsA.repoDir, "node_modules", "cached-lib"), { recursive: true });
    writeFileSync(join(wsA.repoDir, "node_modules", "cached-lib", "index.js"), "export const warm = true;\n");
    writeFileSync(join(wsA.repoDir, "stray-temp.log"), "delete-me\n");
    writeFileSync(join(wsA.repoDir, "a.txt"), "dirty-501\n");

    await g.cleanupTicket("ENG-501");
    expect(existsSync(ticketWorktreeRoot("ENG-501"))).toBe(false);
    expect(listRepoPoolSlots(repoKey)).toHaveLength(1);
    expect(git(bareRepoPath("Acme-Inc/shop-core"), "branch", "--list")).not.toContain("feat/pool-501");

    const wsB = await g.createTicketWorkspace("ENG-502", "Acme-Inc/shop-core", "shop-core");
    await g.checkoutWorktree(wsB, "Acme-Inc/shop-core", "dev", { detach: true });
    expect(listRepoPoolSlots(repoKey)).toHaveLength(0);
    expect(readFileSync(join(wsB.repoDir, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(wsB.repoDir, "stray-temp.log"))).toBe(false);
    expect(existsSync(join(wsB.repoDir, "node_modules", "cached-lib", "index.js"))).toBe(true);
    expect(await g.isClean(wsB)).toBe(true);

    const extra = ["ENG-503", "ENG-504", "ENG-505"];
    for (const id of extra) {
      const ws = await g.createTicketWorkspace(id, "Acme-Inc/shop-core", "shop-core");
      await g.checkoutWorktree(ws, "Acme-Inc/shop-core", "dev", { detach: true });
    }
    await g.cleanupTicket("ENG-502");
    for (const id of extra) await g.cleanupTicket(id);
    expect(listRepoPoolSlots(repoKey)).toHaveLength(MAX_WARM_POOL_SLOTS);
  });

  it("propagates safe .worktreeinclude files from state without allowing path traversal", async () => {
    const remoteRoot = makeRemote(["shop-core"]);
    const seed = join(remoteRoot, "seed-shop-core");
    writeFileSync(join(seed, ".worktreeinclude"), "# local config\n.env.local\n../escape.txt\n");
    git(seed, "add", ".worktreeinclude");
    git(seed, "commit", "-m", "add worktreeinclude");
    git(seed, "push", join(remoteRoot, "Acme-Inc", "shop-core.git"), "dev");

    const repoKey = safeRepoKey("Acme-Inc/shop-core");
    const incDir = join(worktreeIncludesDir(), repoKey);
    mkdirSync(incDir, { recursive: true });
    writeFileSync(join(incDir, ".env.local"), "LOCAL_FLAG=1\n");

    const g = makeGit(remoteRoot);
    const ws = await g.createTicketWorkspace("ENG-601", "Acme-Inc/shop-core", "shop-core");
    await g.checkoutWorktree(ws, "Acme-Inc/shop-core", "dev", { detach: true });
    expect(readFileSync(join(ws.repoDir, ".env.local"), "utf8")).toBe("LOCAL_FLAG=1\n");
    expect(existsSync(join(ws.root, "escape.txt"))).toBe(false);
    await g.cleanupTicket("ENG-601");
  });
});
