import { existsSync, realpathSync } from "node:fs";
import { cp, mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { WorkerConfig } from "./config.js";
import { agentEnv } from "./engine/env.js";
import type { DiffStat } from "./guardrails.js";
import { exec, execRaw, MAX_OUTPUT } from "./exec.js";
import { countChangedLines, parseAddedLines, parseRawChanges, type AddedLine, type FileChange } from "./gates.js";
import { createGitDir, remoteEnv, restoreGitDir } from "./git-remote.js";
import { errorMessage, log } from "./log.js";
import type { TicketOwner } from "./types.js";
import { isAlwaysProtected } from "./protected-branches.js";
import {
  bareRepoPath,
  cleanWorktreeArgs,
  hasWarmCache,
  listBareRepoDirs,
  listRepoPoolSlots,
  listTicketWorktreeDirs,
  nextFreePoolSlot,
  parentBareFromGitDir,
  parseWorktreeInclude,
  readWorktreeGitDir,
  repoFolderName,
  repoKeyFromBareDir,
  reposDir,
  sameDeviceAsPool,
  safeRepoKey,
  safeTicketKey,
  ticketWorktreeRoot,
  withRepoLock,
  worktreeIncludesDir,
} from "./worktree.js";

const GIT_LOCAL_TIMEOUT_MS = 5 * 60_000;
const GIT_NETWORK_TIMEOUT_MS = 10 * 60_000;
const WIP_REF_PREFIX = "refs/foreman/wip/";
const WIP_MAX_AGE_SECONDS = 14 * 24 * 60 * 60;
const NEVER_ABORTED = new AbortController().signal;

export interface Workspace {
  root: string;
  repo: string;
  repoDir: string;
  outDir: string;
  author?: WorkerConfig["git"];
  ticket?: string;
  persistent?: boolean;
}

export interface BranchCommit {
  sha: string;
  subject: string;
}

export interface Mark {
  ws: Workspace;
  sha: string;
}

export function ownerAuthor(owner: TicketOwner | null | undefined): WorkerConfig["git"] | undefined {
  if (!owner?.name || !owner.email) return undefined;
  return { authorName: owner.name, authorEmail: owner.email };
}

function gitEnv(author: WorkerConfig["git"]): NodeJS.ProcessEnv {
  return {
    ...agentEnv(),
    GIT_AUTHOR_NAME: author.authorName,
    GIT_AUTHOR_EMAIL: author.authorEmail,
    GIT_COMMITTER_NAME: author.authorName,
    GIT_COMMITTER_EMAIL: author.authorEmail,
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
}

const MEDIA_FILES = [
  "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "icns", "bmp", "tif", "tiff", "heic",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "m4a", "webm", "ogg", "wav", "mov", "pdf", "zip", "gz", "lockb",
].map((ext) => `glob,icase)**/*.${ext}`);
const ONLY_MEDIA = MEDIA_FILES.map((p) => `:(${p}`);
const NOT_MEDIA = [":(top)", ...MEDIA_FILES.map((p) => `:(exclude,${p}`)];
const PLAIN_PATCH = ["-p", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--submodule=short", "--ignore-submodules=none", "--src-prefix=a/", "--dst-prefix=b/"];

const FOLDER_NAME = /^[\w][\w.-]*$/;
const WORKTREE_BRANCH_LOCKED = /already (?:checked out|used by worktree)/i;

export function repoWorkspace(base: Workspace, repo: string, folder: string): Workspace {
  const repoDir = join(base.root, folder);
  if (!FOLDER_NAME.test(folder) || folder.toLowerCase() === "out") throw new Error(`Repo name ${JSON.stringify(folder)} can't be used as a folder name`);
  return {
    root: base.root,
    repo,
    repoDir,
    outDir: base.outDir,
    author: base.author,
    ticket: base.ticket,
    persistent: base.persistent,
  };
}

function depthArgs(remoteBase: string): string[] {
  return /^https?:\/\//i.test(remoteBase) ? ["--depth", "200"] : [];
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

export class Git {
  constructor(
    private readonly token: string,
    private readonly author: WorkerConfig["git"],
    private readonly remoteBase = "https://github.com",
    private readonly protectedBranches: string[] = [],
  ) {}

  private run(dir: string, args: string[], author = this.author): Promise<string> {
    return exec("git", args, { cwd: dir, env: gitEnv(author), timeoutMs: GIT_LOCAL_TIMEOUT_MS });
  }

  private async runRemote(repo: string, args: string[]): Promise<string> {
    const gitDir = bareRepoPath(repo);
    const env = gitEnv(this.author);
    await restoreGitDir(gitDir, this.remoteUrl(repo), env);
    return exec("git", args, { cwd: gitDir, env: remoteEnv(env, gitDir, this.remoteBase, this.token), timeoutMs: GIT_NETWORK_TIMEOUT_MS });
  }

  private async diffTree(ws: Workspace, base: string, head: string, format: string[], paths: string[]): Promise<string> {
    const out = await this.run(ws.repoDir, ["-c", "core.quotePath=false", "diff-tree", "-r", ...format, base, head, "--", ...paths]);
    if (out.length >= MAX_OUTPUT) throw new Error("guardrail: the change is too large to check");
    return out;
  }

  private remoteUrl(repo: string): string {
    return `${this.remoteBase}/${repo}.git`;
  }

  private isProtected(branch: string): boolean {
    return isAlwaysProtected(branch) || this.protectedBranches.includes(branch);
  }

  private async isBareRepoValid(bareDir: string): Promise<boolean> {
    if (!existsSync(join(bareDir, "HEAD"))) return false;
    try {
      return (await this.run(bareDir, ["rev-parse", "--is-bare-repository"])).trim() === "true";
    } catch {
      return false;
    }
  }

  private async ensureGitDir(repo: string): Promise<string> {
    const bareDir = bareRepoPath(repo);
    const url = this.remoteUrl(repo);
    const env = gitEnv(this.author);
    await mkdir(reposDir(), { recursive: true });
    if (existsSync(join(bareDir, "HEAD"))) await restoreGitDir(bareDir, url, env);
    if (await this.isBareRepoValid(bareDir)) return bareDir;
    await rm(bareDir, { recursive: true, force: true });
    await createGitDir(bareDir, url, env);
    return bareDir;
  }

  private async ensureBareRepo(repo: string, branch: string): Promise<string> {
    const bareDir = await this.ensureGitDir(repo);
    await this.runRemote(repo, ["fetch", "--prune", "--no-recurse-submodules", ...depthArgs(this.remoteBase), "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    return bareDir;
  }

  private async isLinkedWorktree(repoDir: string, bareDir: string): Promise<boolean> {
    const gitDir = readWorktreeGitDir(repoDir);
    if (!gitDir) return false;
    const parentBare = parentBareFromGitDir(gitDir);
    if (!parentBare || !samePath(parentBare, bareDir)) return false;
    try {
      return (await this.run(repoDir, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
    } catch {
      return false;
    }
  }

  private async abortInProgressOps(repoDir: string): Promise<void> {
    for (const cmd of [["merge", "--abort"], ["rebase", "--abort"], ["cherry-pick", "--abort"]]) {
      await this.run(repoDir, cmd).catch(() => undefined);
    }
  }

  private async switchWorktreeRef(repoDir: string, branch: string, detach: boolean): Promise<void> {
    const target = `refs/remotes/origin/${branch}`;
    if (detach) {
      await this.run(repoDir, ["checkout", "--force", "--detach", target]);
      return;
    }
    try {
      await this.run(repoDir, ["checkout", "--force", "-B", branch, target]);
    } catch (err) {
      if (!WORKTREE_BRANCH_LOCKED.test(errorMessage(err))) throw err;
      log("worktree.branch_fallback", { dir: repoDir, branch });
      await this.run(repoDir, ["checkout", "--force", "--detach", target]);
    }
  }

  private async resetExistingWorktree(repoDir: string, branch: string, detach: boolean): Promise<void> {
    await this.abortInProgressOps(repoDir);
    await this.switchWorktreeRef(repoDir, branch, detach);
    await this.run(repoDir, ["reset", "--hard", `refs/remotes/origin/${branch}`]);
    await this.run(repoDir, cleanWorktreeArgs());
  }

  private async createFreshWorktree(repoDir: string, bareDir: string, branch: string, detach: boolean): Promise<void> {
    await rm(repoDir, { recursive: true, force: true });
    await this.run(bareDir, ["worktree", "prune", "--expire=now"]).catch(() => undefined);
    const target = `refs/remotes/origin/${branch}`;
    if (detach) {
      await this.run(bareDir, ["worktree", "add", "--force", "--detach", repoDir, target]);
      return;
    }
    try {
      await this.run(bareDir, ["worktree", "add", "--force", "-B", branch, repoDir, target]);
    } catch (err) {
      if (!WORKTREE_BRANCH_LOCKED.test(errorMessage(err))) throw err;
      log("worktree.branch_fallback", { dir: repoDir, branch });
      await this.run(bareDir, ["worktree", "add", "--force", "--detach", repoDir, target]);
    }
  }

  private async currentBranch(repoDir: string): Promise<string | null> {
    try {
      const name = (await this.run(repoDir, ["symbolic-ref", "--short", "HEAD"])).trim();
      return name || null;
    } catch {
      return null;
    }
  }

  async createWorkspace(repo: string, author?: WorkerConfig["git"]): Promise<Workspace> {
    const root = await mkdtemp(join(tmpdir(), "foreman-"));
    const outDir = join(root, "out");
    await mkdir(outDir);
    return { root, repo, repoDir: join(root, "repo"), outDir, author, persistent: false };
  }

  async createTicketWorkspace(ticket: string, repo: string, folder?: string, author?: WorkerConfig["git"]): Promise<Workspace> {
    const key = safeTicketKey(ticket);
    const root = ticketWorktreeRoot(key);
    await mkdir(root, { recursive: true });
    const outDir = await mkdtemp(join(tmpdir(), "foreman-out-"));
    const repoDir = join(root, repoFolderName(repo, folder));
    return { root, repo, repoDir, outDir, author, ticket: key, persistent: true };
  }

  private async applyWorktreeIncludes(repoDir: string, repoKey: string): Promise<void> {
    const entries = parseWorktreeInclude(repoDir);
    if (entries.length === 0) return;
    const base = join(worktreeIncludesDir(), repoKey);
    if (!existsSync(base)) return;
    for (const rel of entries) {
      const src = join(base, rel);
      const dst = join(repoDir, rel);
      if (!existsSync(src) || existsSync(dst)) continue;
      await mkdir(dirname(dst), { recursive: true });
      await cp(src, dst, { recursive: true }).catch(() => undefined);
    }
  }

  private async acquireWarmSlot(ws: Workspace, repo: string, bareDir: string, branch: string, detach: boolean): Promise<boolean> {
    if (!ws.persistent) return false;
    const repoKey = safeRepoKey(repo);
    for (const slotDir of listRepoPoolSlots(repoKey)) {
      if (!(await this.isLinkedWorktree(slotDir, bareDir))) {
        await rm(slotDir, { recursive: true, force: true }).catch(() => undefined);
        await this.run(bareDir, ["worktree", "prune", "--expire=now"]).catch(() => undefined);
        continue;
      }
      try {
        await rm(ws.repoDir, { recursive: true, force: true });
        await mkdir(dirname(ws.repoDir), { recursive: true });
        await this.run(bareDir, ["worktree", "move", slotDir, ws.repoDir]);
        await this.resetExistingWorktree(ws.repoDir, branch, detach);
        await this.applyWorktreeIncludes(ws.repoDir, repoKey);
        log("worktree.leased", {
          ticket: ws.ticket ?? null,
          repo,
          branch,
          slot: basename(slotDir),
          warmCache: hasWarmCache(ws.repoDir),
        });
        return true;
      } catch (err) {
        log("worktree.lease_fallback", { ticket: ws.ticket ?? null, repo, slot: basename(slotDir), reason: errorMessage(err) });
        if (existsSync(slotDir) && !(await this.isLinkedWorktree(slotDir, bareDir))) {
          await rm(slotDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }
    return false;
  }

  private async recycleToPool(repoDir: string, bareDir: string): Promise<boolean> {
    const repoKey = repoKeyFromBareDir(bareDir);
    if (!repoKey) return false;
    const slotDir = nextFreePoolSlot(repoKey);
    if (!slotDir) return false;
    if (!sameDeviceAsPool(repoDir)) return false;
    if (!(await this.isLinkedWorktree(repoDir, bareDir))) return false;
    try {
      const branch = await this.currentBranch(repoDir);
      await this.abortInProgressOps(repoDir);
      await this.run(repoDir, ["checkout", "--force", "--detach", "HEAD"]);
      await this.run(repoDir, cleanWorktreeArgs());
      await mkdir(dirname(slotDir), { recursive: true });
      await this.run(bareDir, ["worktree", "move", repoDir, slotDir]);
      if (branch && !this.isProtected(branch)) {
        await this.run(bareDir, ["branch", "-D", branch]).catch(() => undefined);
      }
      log("worktree.pooled", { repoKey, slot: basename(slotDir), warmCache: hasWarmCache(slotDir) });
      return true;
    } catch (err) {
      log("worktree.pool_skip", { repoKey, dir: repoDir, reason: errorMessage(err) });
      return false;
    }
  }

  async checkoutWorktree(ws: Workspace, repo: string, branch: string, opts: { detach?: boolean } = {}): Promise<void> {
    const detach = opts.detach === true;
    await withRepoLock(bareRepoPath(repo), async () => {
      const bareDir = await this.ensureBareRepo(repo, branch);
      if (await this.isLinkedWorktree(ws.repoDir, bareDir)) {
        try {
          await this.resetExistingWorktree(ws.repoDir, branch, detach);
          await this.applyWorktreeIncludes(ws.repoDir, safeRepoKey(repo));
          log("worktree.reused", { ticket: ws.ticket ?? null, repo, branch });
          return;
        } catch (err) {
          log("worktree.recreate", { ticket: ws.ticket ?? null, repo, branch, reason: errorMessage(err) });
        }
      }
      if (await this.acquireWarmSlot(ws, repo, bareDir, branch, detach)) return;
      await this.createFreshWorktree(ws.repoDir, bareDir, branch, detach);
      await this.applyWorktreeIncludes(ws.repoDir, safeRepoKey(repo));
      log("worktree.created", { ticket: ws.ticket ?? null, repo, branch });
    });
  }

  async fetchBranch(ws: Workspace, branch: string): Promise<string> {
    await this.runRemote(ws.repo, ["fetch", "--no-recurse-submodules", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    return (await this.run(ws.repoDir, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`])).trim();
  }

  async conflictedFiles(ws: Workspace): Promise<string[]> {
    const out = await this.run(ws.repoDir, ["diff", "--name-only", "--diff-filter=U"]);
    return out
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  async isMerging(ws: Workspace): Promise<boolean> {
    const res = await execRaw("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: ws.repoDir, env: gitEnv(ws.author ?? this.author), timeoutMs: 30_000 });
    return res.code === 0;
  }

  async abortMerge(ws: Workspace): Promise<void> {
    await this.run(ws.repoDir, ["merge", "--abort"]).catch(() => undefined);
  }

  async startMerge(ws: Workspace, base: string, sha?: string): Promise<{ clean: boolean; conflicted: string[] }> {
    const message = ["-m", `Merge remote-tracking branch 'origin/${base}'`];
    const res = await execRaw("git", ["merge", "--no-commit", "--no-ff", ...message, sha ?? `origin/${base}`], {
      cwd: ws.repoDir,
      env: gitEnv(ws.author ?? this.author),
      timeoutMs: 120_000,
    });
    if (res.code === 0) return { clean: true, conflicted: [] };
    const conflicted = await this.conflictedFiles(ws);
    if (conflicted.length > 0) return { clean: false, conflicted };
    await this.abortMerge(ws);
    throw new Error(`git merge origin/${base} failed (${res.code}): ${(res.stderr || res.stdout).trim().slice(-500)}`);
  }

  async finishMerge(ws: Workspace, message: string): Promise<boolean> {
    await this.run(ws.repoDir, ["add", "-A"]);
    const remaining = await this.conflictedFiles(ws);
    if (remaining.length > 0) throw new Error(`unresolved merge conflicts remain in ${remaining.join(", ")}`);
    const cached = await this.run(ws.repoDir, ["diff", "--cached", "--text", "--no-color", "--no-ext-diff", "--no-textconv"]);
    if (/^\+(?:<{7}\s|={7}$|>{7}\s)/m.test(cached)) {
      throw new Error("conflict markers (<<<<<<< / ======= / >>>>>>>) still exist in staged changes");
    }
    await this.run(ws.repoDir, ["commit", "--no-verify", "-m", message], ws.author);
    return true;
  }

  async baseBranch(repo: string, preferred: string): Promise<string> {
    await withRepoLock(bareRepoPath(repo), () => this.ensureGitDir(repo));
    if (await this.remoteHas(repo, preferred)) return preferred;
    const head = await this.runRemote(repo, ["ls-remote", "--symref", "origin", "HEAD"]);
    const found = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head)?.[1];
    if (!found) throw new Error(`${repo} has no ${preferred} branch and no default branch`);
    return found;
  }

  private async remoteHas(repo: string, branch: string): Promise<boolean> {
    const ref = `refs/heads/${branch}`;
    const out = await this.runRemote(repo, ["ls-remote", "origin", ref]);
    return out.split("\n").some((line) => line.endsWith(`\t${ref}`));
  }

  remoteBranchExists(ws: Workspace, branch: string): Promise<boolean> {
    return this.remoteHas(ws.repo, branch);
  }

  async checkoutNew(ws: Workspace, branch: string): Promise<void> {
    try {
      await this.run(ws.repoDir, ["checkout", "-B", branch]);
    } catch (err) {
      if (!WORKTREE_BRANCH_LOCKED.test(errorMessage(err))) throw err;
      log("worktree.branch_fallback", { dir: ws.repoDir, branch });
      await this.run(ws.repoDir, ["checkout", "--detach"]);
    }
  }

  async head(ws: Workspace): Promise<string> {
    return (await this.run(ws.repoDir, ["rev-parse", "HEAD"])).trim();
  }

  async tree(ws: Workspace): Promise<string> {
    return (await this.run(ws.repoDir, ["rev-parse", "HEAD^{tree}"])).trim();
  }

  async mergeBase(ws: Workspace, base: string): Promise<string> {
    return (await this.run(ws.repoDir, ["merge-base", `refs/remotes/origin/${base}`, "HEAD"])).trim();
  }

  async branchCommits(ws: Workspace, since: string): Promise<BranchCommit[]> {
    const out = await this.run(ws.repoDir, ["log", "--first-parent", "--no-merges", "--format=%H %s", `${since}..HEAD`]);
    return out
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => ({ sha: line.slice(0, line.indexOf(" ")), subject: line.slice(line.indexOf(" ") + 1) }));
  }

  async blameLine(ws: Workspace, path: string, line: number): Promise<string> {
    const out = await this.run(ws.repoDir, ["blame", "-l", "-s", "-L", `${line},${line}`, "HEAD", "--", path]);
    return (out.split(" ")[0] ?? "").replace(/^\^/, "");
  }

  async squashSince(ws: Workspace, sha: string, message: string): Promise<boolean> {
    await this.run(ws.repoDir, ["add", "-A"]);
    await this.run(ws.repoDir, ["reset", "--soft", sha]);
    const staged = await this.run(ws.repoDir, ["diff", "--cached", "--name-only"]);
    if (staged.trim().length === 0) return false;
    await this.run(ws.repoDir, ["commit", "--no-verify", "-m", message], ws.author);
    return true;
  }

  async saveWip(ws: Workspace, start: string, ref: string): Promise<string | null> {
    const run = (args: string[]) =>
      exec("git", args, { cwd: ws.repoDir, env: gitEnv(ws.author ?? this.author), timeoutMs: GIT_LOCAL_TIMEOUT_MS, signal: NEVER_ABORTED });
    await run(["add", "-A"]);
    const staged = (await run(["diff", "--cached", "--name-only"])).trim();
    if (staged) await run(["commit", "--no-verify", "-m", "foreman wip"]);
    const head = (await run(["rev-parse", "HEAD"])).trim();
    if (head === start) return null;
    await run(["update-ref", ref, head]);
    return head;
  }

  async resetHard(ws: Workspace, sha: string): Promise<void> {
    await this.run(ws.repoDir, ["reset", "--hard", sha]);
    await this.run(ws.repoDir, cleanWorktreeArgs());
  }

  async diffStat(ws: Workspace, base: string, head = "HEAD"): Promise<DiffStat> {
    const patch = await this.diffTree(ws, base, head, [...PLAIN_PATCH, "-U0", "--no-renames"], NOT_MEDIA);
    return { files: await this.changedNames(ws, base, head, [":(top)"]), lines: countChangedLines(patch) };
  }

  private async changedNames(ws: Workspace, base: string, head: string, paths: string[]): Promise<string[]> {
    const out = await this.diffTree(ws, base, head, ["--name-only", "--no-renames", "-z", "--ignore-submodules=none"], paths);
    return out.split("\0").filter((p) => p.length > 0);
  }

  async diffText(ws: Workspace, base: string, head = "HEAD"): Promise<string> {
    const patch = await this.diffTree(ws, base, head, [...PLAIN_PATCH, "-M"], NOT_MEDIA);
    const media = await this.changedNames(ws, base, head, ONLY_MEDIA);
    return [patch, ...media.map((p) => `Media file changed: ${p}\n`)].join("");
  }

  async nameStatus(ws: Workspace, base: string, head = "HEAD"): Promise<FileChange[]> {
    return parseRawChanges(await this.diffTree(ws, base, head, ["--raw", "-M", "-z", "--ignore-submodules=none"], [":(top)"]));
  }

  async addedLines(ws: Workspace, base: string, head = "HEAD"): Promise<AddedLine[]> {
    return parseAddedLines(await this.diffTree(ws, base, head, [...PLAIN_PATCH, "-U0", "-M"], NOT_MEDIA));
  }

  async fileAt(ws: Workspace, rev: string, path: string): Promise<string | null> {
    return this.run(ws.repoDir, ["show", `${rev}:${path}`]).catch(() => null);
  }

  async hasCommit(ws: Workspace, sha: string): Promise<boolean> {
    return this.run(ws.repoDir, ["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
  }

  async commitsSince(ws: Workspace, sha: string): Promise<number> {
    return Number((await this.run(ws.repoDir, ["rev-list", "--count", `${sha}..HEAD`])).trim());
  }

  async filesSince(ws: Workspace, sha: string): Promise<string[]> {
    const out = await this.run(ws.repoDir, ["diff", "--name-only", "-z", sha, "HEAD"]);
    return out.split("\0").filter((p) => p.length > 0);
  }

  async isClean(ws: Workspace): Promise<boolean> {
    return (await this.run(ws.repoDir, ["status", "--porcelain"])).trim().length === 0;
  }

  async push(ws: Workspace, branch: string, sha: string, force = false): Promise<void> {
    if (this.isProtected(branch)) throw new Error(`guardrail: refusing to push to protected branch ${branch}`);
    const flags = ["--no-verify", "--no-recurse-submodules", ...(force ? ["--force"] : [])];
    await this.runRemote(ws.repo, ["push", ...flags, "origin", `${sha}:refs/heads/${branch}`]);
  }

  async deleteRemoteBranch(ws: Workspace, branch: string): Promise<void> {
    if (this.isProtected(branch)) throw new Error(`guardrail: refusing to delete protected branch ${branch}`);
    await this.runRemote(ws.repo, ["push", "--no-verify", "--no-recurse-submodules", "origin", `:refs/heads/${branch}`]);
  }

  async pushAll(marks: Mark[], branch: string): Promise<void> {
    const created: Workspace[] = [];
    try {
      for (const { ws, sha } of marks) {
        const existed = await this.remoteBranchExists(ws, branch);
        await this.push(ws, branch, sha);
        if (!existed) created.push(ws);
      }
    } catch (err) {
      await this.rollbackPushes(created, branch);
      throw err;
    }
  }

  private async rollbackPushes(created: Workspace[], branch: string): Promise<void> {
    for (const ws of created) {
      await this.deleteRemoteBranch(ws, branch).catch((err: unknown) => {
        log("git.rollback_push_error", { repo: ws.repoDir, branch, error: errorMessage(err) });
      });
    }
  }

  async cleanup(ws: Workspace): Promise<void> {
    if (ws.persistent) {
      await rm(ws.outDir, { recursive: true, force: true });
      return;
    }
    await rm(ws.root, { recursive: true, force: true });
    if (ws.outDir && !ws.outDir.startsWith(ws.root)) {
      await rm(ws.outDir, { recursive: true, force: true });
    }
  }

  async removeWorktree(repoDir: string): Promise<void> {
    if (!existsSync(repoDir)) return;
    const gitDir = readWorktreeGitDir(repoDir);
    const bareDir = gitDir ? parentBareFromGitDir(gitDir) : null;

    await withRepoLock(bareDir ?? repoDir, async () => {
      if (bareDir && existsSync(bareDir) && (await this.recycleToPool(repoDir, bareDir))) {
        return;
      }
      const branch = bareDir && existsSync(repoDir) ? await this.currentBranch(repoDir) : null;
      if (bareDir && existsSync(bareDir)) {
        await this.run(bareDir, ["worktree", "remove", "--force", repoDir]).catch(() => undefined);
      }
      await rm(repoDir, { recursive: true, force: true });
      if (bareDir && existsSync(bareDir)) {
        await this.run(bareDir, ["worktree", "prune", "--expire=now"]).catch(() => undefined);
        if (branch && !this.isProtected(branch)) {
          await this.run(bareDir, ["branch", "-D", branch]).catch(() => undefined);
        }
      }
    });
  }

  async removeTicketRepo(ticket: string, folder: string): Promise<void> {
    const root = ticketWorktreeRoot(ticket);
    await this.removeWorktree(join(root, folder));
    if (!existsSync(root)) return;
    const left = await readdir(root).catch(() => []);
    if (left.length === 0) await rm(root, { recursive: true, force: true });
  }

  async cleanupTicket(ticket: string): Promise<void> {
    const root = ticketWorktreeRoot(ticket);
    if (!existsSync(root)) return;
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) await this.removeWorktree(join(root, entry.name));
    }
    await rm(root, { recursive: true, force: true });
    log("worktree.cleaned", { ticket: safeTicketKey(ticket) });
  }

  async pruneWorktrees(keepTickets: Set<string>): Promise<{ removed: string[]; prunedRepos: number }> {
    const keep = new Set<string>();
    for (const t of keepTickets) {
      try {
        keep.add(safeTicketKey(t));
      } catch {
        continue;
      }
    }
    const removed: string[] = [];
    for (const dirName of listTicketWorktreeDirs()) {
      const normalized = dirName.toUpperCase();
      if (keep.has(normalized)) continue;
      await this.cleanupTicket(dirName).catch((err: unknown) => {
        log("worktree.prune_error", { ticket: dirName, error: errorMessage(err) });
      });
      removed.push(dirName);
    }
    const bareDirs = listBareRepoDirs();
    for (const bareDir of bareDirs) {
      await withRepoLock(bareDir, async () => {
        const repoKey = repoKeyFromBareDir(bareDir);
        if (repoKey) {
          for (const slotDir of listRepoPoolSlots(repoKey)) {
            if (!(await this.isLinkedWorktree(slotDir, bareDir))) {
              await rm(slotDir, { recursive: true, force: true }).catch(() => undefined);
            }
          }
        }
        await this.run(bareDir, ["worktree", "prune", "--expire=now"]).catch(() => undefined);
        await this.pruneWipRefs(bareDir);
      });
    }
    if (removed.length > 0) log("worktree.pruned", { removed, prunedRepos: bareDirs.length });
    return { removed, prunedRepos: bareDirs.length };
  }

  async pruneWipRefs(bareDir: string, nowMs = Date.now()): Promise<string[]> {
    try {
      const out = await this.run(bareDir, ["for-each-ref", "--format=%(refname) %(committerdate:unix)", WIP_REF_PREFIX]);
      const stale = staleWipRefs(out, Math.floor(nowMs / 1000));
      for (const ref of stale) await this.run(bareDir, ["update-ref", "-d", ref]);
      if (stale.length > 0) log("worktree.wip_pruned", { bareDir, count: stale.length });
      return stale;
    } catch (err) {
      log("worktree.wip_prune_error", { bareDir, error: errorMessage(err) });
      return [];
    }
  }
}

export function staleWipRefs(forEachRefOutput: string, nowSeconds: number): string[] {
  const stale: string[] = [];
  for (const line of forEachRefOutput.split("\n")) {
    const [ref, date] = line.trim().split(" ");
    const committed = Number(date);
    if (!ref?.startsWith(WIP_REF_PREFIX) || !Number.isFinite(committed)) continue;
    if (nowSeconds - committed > WIP_MAX_AGE_SECONDS) stale.push(ref);
  }
  return stale;
}
