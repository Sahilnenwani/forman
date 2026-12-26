import { readFileSync } from "node:fs";
import { z } from "zod";
import type { WorkerConfig } from "./config.js";
import type { GitHubApi, OrgRepo } from "./github/client.js";
import { errorMessage, log } from "./log.js";
import { isMissing, statePath, writeAtomic } from "./state.js";

type RepoConfig = WorkerConfig["repos"][number];

export interface RepoChoice {
  name: string;
  github: string;
  source: "config" | "github";
  description: string;
  readOnly?: boolean;
  excluded?: boolean;
}

export interface RepoList {
  repos: RepoChoice[];
  note: string;
}

export interface RepoCatalog {
  list(config: WorkerConfig, github: GitHubApi): Promise<RepoList>;
  listAll?(config: WorkerConfig, github: GitHubApi): Promise<RepoList>;
}

const SAVED_FILE = "manual-repos.json";
const CACHE_MS = 10 * 60 * 1000;
const DEFAULT_VERIFY_MINUTES = 20;
const savedSchema = z.array(
  z.object({
    name: z.string().regex(/^[\w][\w.-]*$/).refine((n) => n.toLowerCase() !== "out"),
    github: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    allowExcluded: z.boolean().optional(),
  }),
);

type SavedRepo = z.infer<typeof savedSchema>[number];

function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function owners(config: WorkerConfig): string[] {
  return [...new Set(config.repos.map((r) => r.github.split("/")[0] ?? "").filter((o) => o.length > 0))];
}

function allowed(config: WorkerConfig, repo: SavedRepo): boolean {
  const owner = repo.github.split("/")[0] ?? "";
  if (!owners(config).some((o) => sameText(o, owner))) return false;
  if (!repo.allowExcluded && config.excludedRepos.some((e) => sameText(e.name, repo.name))) return false;
  return !config.repos.some((r) => sameText(r.name, repo.name) || sameText(r.github, repo.github));
}

function savedRepos(): SavedRepo[] {
  try {
    const entries = z.array(z.unknown()).parse(JSON.parse(readFileSync(statePath(SAVED_FILE), "utf8")));
    return entries.flatMap((e) => {
      const entry = savedSchema.element.safeParse(e);
      if (!entry.success) log("repos.saved_entry_dropped", { entry: JSON.stringify(e).slice(0, 200) });
      return entry.success ? [entry.data] : [];
    });
  } catch (err) {
    if (!isMissing(err)) log("repos.saved_invalid", { error: errorMessage(err) });
    return [];
  }
}

function toRepoConfig(repo: SavedRepo): RepoConfig {
  return { name: repo.name, github: repo.github, about: "", labels: [], verify: [], verifyTimeoutMinutes: DEFAULT_VERIFY_MINUTES, privatePackages: false };
}

export function withSavedRepos(config: WorkerConfig): WorkerConfig {
  const extra = savedRepos().filter((r) => allowed(config, r));
  if (extra.length === 0) return config;
  return { ...config, repos: [...config.repos, ...extra.map(toRepoConfig)] };
}

export function saveRepo(repo: RepoChoice): void {
  const saved = savedRepos();
  const entry: SavedRepo = repo.excluded ? { name: repo.name, github: repo.github, allowExcluded: true } : { name: repo.name, github: repo.github };
  const idx = saved.findIndex((r) => sameText(r.github, repo.github));
  if (idx >= 0) {
    if (saved[idx]?.allowExcluded || !entry.allowExcluded) return;
    const updated = [...saved];
    updated[idx] = entry;
    writeAtomic(SAVED_FILE, JSON.stringify(updated, null, 2));
    return;
  }
  writeAtomic(SAVED_FILE, JSON.stringify([...saved, entry], null, 2));
}

function describe(repo: RepoConfig, found: OrgRepo[]): string {
  if (repo.about) return repo.about;
  return found.find((f) => sameText(f.github, repo.github))?.description ?? "";
}

function configChoices(config: WorkerConfig, found: OrgRepo[] = []): RepoChoice[] {
  return config.repos.map((r) => ({ name: r.name, github: r.github, source: "config", description: describe(r, found) }));
}

function githubChoices(config: WorkerConfig, found: OrgRepo[]): RepoChoice[] {
  return found
    .filter((r) => r.canPush && !r.archived)
    .map((r): RepoChoice => ({ name: r.name, github: r.github, source: "github", description: r.description }))
    .filter((r) => savedSchema.element.safeParse(r).success && allowed(config, r))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function attachableGithubChoices(config: WorkerConfig, found: OrgRepo[]): RepoChoice[] {
  const knownOwners = owners(config);
  const excludedNames = new Set(config.excludedRepos.map((e) => e.name.toLowerCase()));
  return found
    .filter((r) => !r.archived)
    .filter((r) => {
      const owner = r.github.split("/")[0] ?? "";
      if (!knownOwners.some((o) => sameText(o, owner))) return false;
      if (config.repos.some((c) => sameText(c.name, r.name) || sameText(c.github, r.github))) return false;
      return savedSchema.element.safeParse({ name: r.name, github: r.github }).success;
    })
    .map((r): RepoChoice => {
      const excluded = excludedNames.has(r.name.toLowerCase());
      return {
        name: r.name,
        github: r.github,
        source: "github",
        description: r.description,
        ...(r.canPush ? {} : { readOnly: true }),
        ...(excluded ? { excluded: true } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function repoCatalog(): RepoCatalog {
  let cache: { key: string; at: number; found: OrgRepo[] } | null = null;

  async function found(config: WorkerConfig, github: GitHubApi): Promise<OrgRepo[]> {
    const key = owners(config).join(",");
    if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.found;
    const lists = await Promise.all(owners(config).map((o) => github.orgRepos(o)));
    cache = { key, at: Date.now(), found: lists.flat() };
    return cache.found;
  }

  async function list(config: WorkerConfig, github: GitHubApi): Promise<RepoList> {
    try {
      const repos = await found(config, github);
      return { repos: [...configChoices(config, repos), ...githubChoices(config, repos)], note: "" };
    } catch (err) {
      log("repos.list_error", { error: errorMessage(err) });
      return { repos: configChoices(config), note: `Could not list the GitHub repos: ${errorMessage(err)}` };
    }
  }

  async function listAll(config: WorkerConfig, github: GitHubApi): Promise<RepoList> {
    try {
      const repos = await found(config, github);
      return { repos: [...configChoices(config, repos), ...attachableGithubChoices(config, repos)], note: "" };
    } catch (err) {
      log("repos.list_error", { error: errorMessage(err) });
      return { repos: configChoices(config), note: `Could not list the GitHub repos: ${errorMessage(err)}` };
    }
  }

  return { list, listAll };
}
