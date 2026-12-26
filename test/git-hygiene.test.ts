import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execRaw } from "../src/exec.js";
import { Git, staleWipRefs, type Mark, type Workspace } from "../src/git.js";
import { bareRepoPath } from "../src/worktree.js";
import { git } from "./fakes.js";

function makeRemote(repos: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "tw-hygiene-remote-"));
  for (const repo of repos) {
    const remote = join(root, "Acme-Inc", `${repo}.git`);
    mkdirSync(remote, { recursive: true });
    git(remote, "init", "--bare", "-b", "dev");
    const seed = join(root, `seed-${repo}`);
    mkdirSync(seed, { recursive: true });
    git(seed, "init", "-b", "dev");
    writeFileSync(join(seed, "a.txt"), "one\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "init");
    git(seed, "push", remote, "dev");
  }
  return root;
}

function makeGit(root: string): Git {
  return new Git("unused", { authorName: "foreman", authorEmail: "tw@x" }, `file://${root}`, ["main", "dev"]);
}

async function branchWorkspace(g: Git, repo: string, branch: string, file: string) {
  const ws = await g.createTicketWorkspace("ENG-900", `Acme-Inc/${repo}`, repo);
  await g.checkoutWorktree(ws, `Acme-Inc/${repo}`, "dev", { detach: true });
  await g.checkoutNew(ws, branch);
  writeFileSync(join(ws.repoDir, file), "change\n");
  git(ws.repoDir, "add", "-A");
  git(ws.repoDir, "commit", "-m", "work");
  return ws;
}

async function marks(g: Git, ...wss: Workspace[]): Promise<Mark[]> {
  return Promise.all(wss.map(async (ws) => ({ ws, sha: await g.head(ws) })));
}

function remoteBranches(root: string, repo: string): string {
  return git(join(root, "Acme-Inc", `${repo}.git`), "branch", "--list");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
}

describe("process group cleanup", () => {
  it("kills a grandchild with redirected stdio once the command finishes", async () => {
    const res = await execRaw("sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { timeoutMs: 10_000 });
    const pid = Number(res.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    try {
      expect(await waitDead(pid, 4000)).toBe(true);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });
});

describe("pushing to several repos", () => {
  it("removes the branch it created in other repos when one push is rejected", async () => {
    const root = makeRemote(["repo-a", "repo-b"]);
    const g = makeGit(root);
    const wsA = await branchWorkspace(g, "repo-a", "feat/x", "a.txt");
    const wsB = await branchWorkspace(g, "repo-b", "feat/x", "b.txt");
    const other = mkdtempSync(join(tmpdir(), "tw-hygiene-other-"));
    git(other, "clone", "-q", join(root, "Acme-Inc", "repo-b.git"), "c");
    const clone = join(other, "c");
    git(clone, "checkout", "-q", "-b", "feat/x");
    writeFileSync(join(clone, "z.txt"), "z\n");
    git(clone, "add", "-A");
    git(clone, "commit", "-m", "someone else");
    git(clone, "push", "-q", "origin", "feat/x");

    await expect(g.pushAll(await marks(g, wsA, wsB), "feat/x")).rejects.toThrow();
    expect(remoteBranches(root, "repo-a")).not.toContain("feat/x");
    expect(remoteBranches(root, "repo-b")).toContain("feat/x");
  });

  it("keeps the branch when every push succeeds", async () => {
    const root = makeRemote(["repo-a", "repo-b"]);
    const g = makeGit(root);
    const wsA = await branchWorkspace(g, "repo-a", "feat/y", "a.txt");
    const wsB = await branchWorkspace(g, "repo-b", "feat/y", "b.txt");
    await g.pushAll(await marks(g, wsA, wsB), "feat/y");
    expect(remoteBranches(root, "repo-a")).toContain("feat/y");
    expect(remoteBranches(root, "repo-b")).toContain("feat/y");
  });
});

describe("pruning wip refs", () => {
  it("lists only wip refs older than 14 days", () => {
    const now = 2_000_000_000;
    const day = 86_400;
    const out = [
      `refs/foreman/wip/ENG-1/old ${now - 15 * day}`,
      `refs/foreman/wip/ENG-1/new ${now - 13 * day}`,
      `refs/heads/dev ${now - 99 * day}`,
    ].join("\n");
    expect(staleWipRefs(out, now)).toEqual(["refs/foreman/wip/ENG-1/old"]);
  });

  it("deletes old wip refs from the bare repos during the per-pass prune", async () => {
    const root = makeRemote(["repo-a"]);
    const g = makeGit(root);
    const ws = await g.createTicketWorkspace("ENG-901", "Acme-Inc/repo-a", "repo-a");
    await g.checkoutWorktree(ws, "Acme-Inc/repo-a", "dev", { detach: true });
    const bare = bareRepoPath("Acme-Inc/repo-a");
    const tree = git(bare, "rev-parse", "refs/remotes/origin/dev^{tree}").trim();
    const make = (date: string) =>
      execFileSync("git", ["commit-tree", tree, "-m", "wip"], {
        cwd: bare,
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
      }).trim();
    git(bare, "update-ref", "refs/foreman/wip/ENG-1/old", make("2020-01-01T00:00:00Z"));
    git(bare, "update-ref", "refs/foreman/wip/ENG-1/new", make(new Date().toISOString()));

    await g.pruneWorktrees(new Set());

    const refs = git(bare, "for-each-ref", "--format=%(refname)", "refs/foreman/wip/");
    expect(refs).toBe("refs/foreman/wip/ENG-1/new");
  });
});
