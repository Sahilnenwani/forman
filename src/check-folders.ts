import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerConfig } from "./config.js";
import type { Context } from "./context.js";
import type { Workspace } from "./git.js";
import { errorMessage, log } from "./log.js";
import { ourRepoNames, ourRepos, type CheckFolder } from "./ticket-check.js";
import { repoFolderName } from "./worktree.js";

export interface CheckFolders {
  root: string;
  outDir: string;
  folders: CheckFolder[];
  unread: string[];
}

export interface FolderPool {
  use<T>(work: (folders: CheckFolders) => Promise<T>): Promise<T>;
}

async function openRepo(ctx: Context, root: string, outDir: string, repo: WorkerConfig["repos"][number]): Promise<CheckFolder> {
  const folder = repoFolderName(repo.github, repo.name);
  const ws: Workspace = { root, repo: repo.github, repoDir: join(root, folder), outDir, author: ctx.config.git, persistent: false };
  const branch = await ctx.git.baseBranch(repo.github, ctx.rules.pr.baseBranch);
  await ctx.git.checkoutWorktree(ws, repo.github, branch, { detach: true });
  return { repo: repo.name, folder, branch, about: repo.about ?? "" };
}

async function openFolders(ctx: Context): Promise<CheckFolders> {
  const root = await mkdtemp(join(tmpdir(), "foreman-check-"));
  const outDir = join(root, "out");
  await mkdir(outDir, { recursive: true });
  const folders: CheckFolder[] = [];
  for (const repo of ourRepos(ctx.config)) {
    try {
      folders.push(await openRepo(ctx, root, outDir, repo));
    } catch (err) {
      log("tickets.repo_unread", { repo: repo.name, error: errorMessage(err) });
    }
  }
  const opened = new Set(folders.map((f) => f.repo.toLowerCase()));
  const all = { root, outDir, folders, unread: ourRepoNames(ctx.config).filter((name) => !opened.has(name.toLowerCase())) };
  if (folders.length > 0) return all;
  await closeFolders(ctx, all);
  throw new Error("none of your repos could be opened");
}

async function closeFolders(ctx: Context, opened: CheckFolders): Promise<void> {
  for (const f of opened.folders) await ctx.git.removeWorktree(join(opened.root, f.folder)).catch(() => undefined);
  await rm(opened.root, { recursive: true, force: true }).catch(() => undefined);
}

export function createFolderPool(current: () => Context): FolderPool {
  let shared: Promise<CheckFolders> | null = null;
  let users = 0;

  const release = async (mine: Promise<CheckFolders>): Promise<void> => {
    users -= 1;
    if (users > 0) return;
    shared = null;
    const opened = await mine.catch(() => null);
    if (opened) await closeFolders(current(), opened);
  };

  return {
    async use(work) {
      users += 1;
      shared ??= openFolders(current());
      const mine = shared;
      try {
        return await work(await mine);
      } finally {
        await release(mine);
      }
    },
  };
}
