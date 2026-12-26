import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { db } from "./db.js";
import { readInside } from "./safe-read.js";
import { statePath } from "./state.js";

const REPO_NAME_PART = /^[\w][\w.-]*$/;
const TICKET_KEY = /^[A-Z0-9][A-Z0-9._-]{0,63}$/;

export const PRESERVED_CACHE_EXCLUDES = [
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".turbo",
  ".vite",
  ".cache",
  ".pnpm-store",
  ".yarn/cache",
  "target",
  "vendor",
];

export const MAX_WARM_POOL_SLOTS = 3;

export function cleanWorktreeArgs(): string[] {
  return ["clean", "-fd", ...PRESERVED_CACHE_EXCLUDES.flatMap((entry) => ["-e", entry])];
}

export function reposDir(): string {
  return statePath("repos");
}

export function worktreesDir(): string {
  return statePath("worktrees");
}

export function worktreePoolDir(): string {
  return statePath("worktree-pool");
}

function existingAncestor(dir: string): string {
  let current = resolve(dir);
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  return current;
}

export function sameDeviceAsPool(dir: string): boolean {
  try {
    return statSync(existingAncestor(dir)).dev === statSync(existingAncestor(worktreePoolDir())).dev;
  } catch {
    return false;
  }
}

export function worktreeIncludesDir(): string {
  return statePath("worktree-includes");
}

export function repoPoolDir(repoKey: string): string {
  return join(worktreePoolDir(), repoKey);
}

export function repoKeyFromBareDir(bareDir: string): string | null {
  const name = basename(bareDir);
  if (!name.endsWith(".git")) return null;
  const key = name.slice(0, -4);
  return key.length > 0 && !key.includes("..") ? key : null;
}

export function listRepoPoolSlots(repoKey: string): string[] {
  const dir = repoPoolDir(repoKey);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^slot-\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
    .map((name) => join(dir, name));
}

export function nextFreePoolSlot(repoKey: string, maxSlots = MAX_WARM_POOL_SLOTS): string | null {
  const dir = repoPoolDir(repoKey);
  for (let i = 1; i <= maxSlots; i++) {
    const candidate = join(dir, `slot-${i}`);
    if (!existsSync(candidate)) return candidate;
  }
  return null;
}

export function hasWarmCache(repoDir: string): boolean {
  return PRESERVED_CACHE_EXCLUDES.some((entry) => existsSync(join(repoDir, entry)));
}

export function parseWorktreeInclude(repoDir: string): string[] {
  const file = join(repoDir, ".worktreeinclude");
  if (!existsSync(file)) return [];
  try {
    return readInside(repoDir, file)
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .filter((rel) => !rel.startsWith("/") && !rel.split(/[\\/]/).includes(".."));
  } catch {
    return [];
  }
}

export function safeRepoKey(repo: string): string {
  const trimmed = repo.trim();
  if (!trimmed || trimmed.includes("..")) throw new Error(`Invalid repo identifier: ${JSON.stringify(repo)}`);
  return trimmed.replace(/[^A-Za-z0-9._-]/g, "__");
}

export function safeTicketKey(ticket: string): string {
  const normalized = ticket.trim().toUpperCase();
  if (!TICKET_KEY.test(normalized) || normalized.includes("..")) {
    throw new Error(`Invalid ticket identifier for worktree: ${JSON.stringify(ticket)}`);
  }
  return normalized;
}

export function bareRepoPath(repo: string): string {
  return join(reposDir(), `${safeRepoKey(repo)}.git`);
}

export function ticketWorktreeRoot(ticket: string): string {
  return join(worktreesDir(), safeTicketKey(ticket));
}

export function repoFolderName(repo: string, configuredName?: string): string {
  if (configuredName && REPO_NAME_PART.test(configuredName) && configuredName.toLowerCase() !== "out") {
    return configuredName;
  }
  const last = repo.split("/").filter(Boolean).at(-1) ?? "repo";
  const cleaned = last.replace(/\.git$/i, "").replace(/[^A-Za-z0-9._-]/g, "-");
  if (REPO_NAME_PART.test(cleaned) && cleaned.toLowerCase() !== "out") return cleaned;
  return "repo";
}

const repoLocks = new Map<string, Promise<unknown>>();

export async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const tail = prev.then(() => gate);
  repoLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  }
}

export function readWorktreeGitDir(repoDir: string): string | null {
  const dotGit = join(repoDir, ".git");
  try {
    if (!statSync(dotGit).isFile()) return null;
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!match?.[1]) return null;
    return resolve(repoDir, match[1].trim());
  } catch {
    return null;
  }
}

export function parentBareFromGitDir(gitDir: string): string | null {
  const parent = dirname(gitDir);
  if (basename(parent) !== "worktrees") return null;
  return dirname(parent);
}

export function listTicketWorktreeDirs(): string[] {
  const dir = worktreesDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

export function listBareRepoDirs(): string[] {
  const dir = reposDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".git"))
    .map((entry) => join(dir, entry.name));
}

function addSafeTicket(set: Set<string>, value: unknown): void {
  if (typeof value !== "string") return;
  try {
    set.add(safeTicketKey(value));
  } catch {
    return;
  }
}

export function activeWorktreeTickets(): Set<string> {
  const active = new Set<string>();
  const runRows = db()
    .prepare("select distinct ticket from runs where status in ('running', 'review')")
    .all() as unknown as { ticket: string }[];
  for (const row of runRows) addSafeTicket(active, row.ticket);

  const prRows = db()
    .prepare("select distinct ticket from pr_status where json_extract(data, '$.state') = 'open'")
    .all() as unknown as { ticket: string }[];
  for (const row of prRows) addSafeTicket(active, row.ticket);
  return active;
}
