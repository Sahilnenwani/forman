import { readFileSync, writeFileSync } from "node:fs";
import { isSeq, parseDocument } from "yaml";
import { loadRules, loadWorkerConfig, rulesSchema, workerConfigSchema, type WorkerConfig } from "../config.js";
import type { OwnRepo } from "../github/client.js";
import { errorMessage } from "../log.js";
import { saveYaml, toYaml } from "./files.js";
import type { GitHubSetupApi } from "./keys-step.js";
import { CLASSIC_TOKEN_PAGE } from "./links.js";
import { yesNo, type Prompt } from "./prompt.js";
import { isExampleRepo } from "./status.js";
import { suggestVerify } from "./verify-commands.js";

export interface ReposStepDeps {
  prompt: Prompt;
  github: GitHubSetupApi;
  configPath: string;
  rulesPath: string;
}

interface RepoEntry {
  name: string;
  github: string;
  about: string;
  verify: string[];
}

type Resolved = { repo: OwnRepo } | { problem: string };

const SHOWN = 30;

function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

async function listRepos(d: ReposStepDeps, configured: string[]): Promise<OwnRepo[]> {
  let mine: OwnRepo[] = [];
  try {
    mine = await d.github.myRepos();
  } catch (err) {
    d.prompt.say(`Could not list your repos (${errorMessage(err)}).`);
  }
  const open = mine.filter((r) => r.canPush && !r.archived && !configured.some((c) => sameRepo(c, r.github)));
  const shown = open.slice(0, SHOWN);
  shown.forEach((repo, i) => d.prompt.say(`  ${i + 1}. ${repo.github}`));
  if (open.length > SHOWN) d.prompt.say(`and ${open.length - SHOWN} more, type owner/name for those`);
  if (open.length === 0) d.prompt.say("No repos to list. Type owner/name to add one.");
  return shown;
}

async function openByName(d: ReposStepDeps, entry: string): Promise<Resolved> {
  try {
    const repo = await d.github.repo(entry);
    if (repo.archived) return { problem: `${entry} is archived, so it cannot take pull requests.` };
    if (!repo.canPush) return { problem: `Your token cannot push to ${entry}, so Foreman cannot open pull requests there.` };
    return { repo };
  } catch {
    return { problem: `Could not open ${entry}. Check the spelling and that your token can see it.` };
  }
}

async function resolveEntry(d: ReposStepDeps, entry: string, shown: OwnRepo[], configured: string[]): Promise<Resolved> {
  if (/^\d+$/.test(entry)) {
    const repo = shown[Number(entry) - 1];
    return repo ? { repo } : { problem: `${entry} is not a number in the list.` };
  }
  if (configured.some((c) => sameRepo(c, entry))) return { problem: `${entry} is already set up.` };
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(entry)) return { problem: `"${entry}" is not a list number or owner/name.` };
  return openByName(d, entry);
}

async function pickRepos(d: ReposStepDeps, configured: string[]): Promise<OwnRepo[]> {
  const shown = await listRepos(d, configured);
  for (;;) {
    const raw = (await d.prompt.line("Repos to add (numbers or owner/name, separated by commas, Enter to skip): ")).trim();
    const entries = raw.split(/[\s,]+/).filter((e) => e.length > 0);
    const picked = new Map<string, OwnRepo>();
    const problems: string[] = [];
    for (const entry of entries) {
      const result = await resolveEntry(d, entry, shown, configured);
      if ("problem" in result) problems.push(result.problem);
      else picked.set(result.repo.github.toLowerCase(), result.repo);
    }
    if (problems.length === 0) return [...picked.values()];
    for (const problem of problems) d.prompt.say(problem);
    d.prompt.say("Type the whole list again.");
  }
}

function cleanName(raw: string): string {
  return raw.replace(/[^\w.-]+/g, "-").replace(/^[^\w]+/, "");
}

function repoName(github: string, taken: Set<string>): string {
  const [owner = "", name = ""] = github.split("/");
  const usable = (candidate: string) => candidate !== "" && candidate.toLowerCase() !== "out" && !taken.has(candidate.toLowerCase());
  const long = cleanName(`${owner}-${name}`);
  const found = [cleanName(name), long].find(usable);
  if (found) return found;
  const base = long || "repo";
  let n = 2;
  while (!usable(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

async function askAbout(d: ReposStepDeps, repo: OwnRepo, several: boolean): Promise<string> {
  const described = repo.description.trim();
  if (described || !several) return described;
  return (await d.prompt.line(`What is in ${repo.github}? One line, helps send tickets to the right repo: `)).trim();
}

async function askVerify(d: ReposStepDeps, repo: OwnRepo): Promise<string[]> {
  const suggested = await suggestVerify(d.github, repo.github);
  const shown = suggested.join(", ") || "none";
  const raw = (await d.prompt.line(`Checks to run before each pull request in ${repo.github} [${shown}]: `)).trim();
  const word = raw.toLowerCase();
  if (word === "" || word === "y" || word === "yes") return suggested;
  if (word === "none" || word === "n" || word === "no") return [];
  return raw.split(",").map((c) => c.trim()).filter((c) => c.length > 0);
}

async function warnAboutChecks(d: ReposStepDeps, repo: string): Promise<void> {
  try {
    if (await d.github.canReadChecks(repo)) return;
    d.prompt.say(`This token cannot read CI checks on ${repo}, so Foreman will not see failed checks on its pull requests.`);
    d.prompt.say(`A classic token with the repo scope can: ${CLASSIC_TOKEN_PAGE}`);
  } catch (err) {
    d.prompt.say(`Could not check CI access on ${repo} (${errorMessage(err)}).`);
  }
}

async function describeRepos(d: ReposStepDeps, picks: OwnRepo[], config: WorkerConfig): Promise<RepoEntry[]> {
  const kept = config.repos.filter((r) => !isExampleRepo(r.github));
  const taken = new Set([...kept, ...config.excludedRepos].map((r) => r.name.toLowerCase()));
  const several = kept.length + picks.length > 1;
  const entries: RepoEntry[] = [];
  d.prompt.say("For the checks, press Enter to accept, type none, or type your own commands separated by commas.");
  for (const repo of picks) {
    const name = repoName(repo.github, taken);
    taken.add(name.toLowerCase());
    const about = await askAbout(d, repo, several);
    const verify = await askVerify(d, repo);
    await warnAboutChecks(d, repo.github);
    entries.push({ name, github: repo.github, about, verify });
  }
  return entries;
}

function addRepos(path: string, entries: RepoEntry[]): void {
  const doc = parseDocument(readFileSync(path, "utf8"));
  const current = workerConfigSchema.parse(doc.toJS()).repos;
  const repos = doc.get("repos");
  if (!isSeq(repos)) throw new Error(`${path} needs a repos list.`);
  repos.flow = false;
  for (let i = current.length - 1; i >= 0; i--) {
    if (isExampleRepo(current[i]!.github)) repos.delete(i);
  }
  for (const entry of entries) repos.add(doc.createNode(entry));
  workerConfigSchema.parse(doc.toJS());
  writeFileSync(path, toYaml(doc));
}

function mostCommon(values: string[]): string {
  const count = (value: string) => values.filter((v) => v === value).length;
  return values.reduce((best, value) => (count(value) > count(best) ? value : best));
}

async function askBranch(d: ReposStepDeps, usual: string): Promise<string> {
  d.prompt.say("All pull requests go into one branch. A repo without that branch uses its own default branch.");
  for (;;) {
    const raw = (await d.prompt.line(`Open pull requests into which branch? [${usual}]: `)).trim();
    if (raw === "" || raw.toLowerCase() === "y") return usual;
    if (!/[\s~^:?*[\\]/.test(raw)) return raw;
    d.prompt.say("That is not a branch name.");
  }
}

export async function reposStep(d: ReposStepDeps): Promise<void> {
  const config = loadWorkerConfig(d.configPath);
  const configured = config.repos.filter((r) => !isExampleRepo(r.github)).map((r) => r.github);
  if (configured.length > 0) {
    d.prompt.say(`Repos already set up: ${configured.join(", ")}`);
    if (!(await yesNo(d.prompt, "Add another repo?", false))) return;
  }
  const picks = await pickRepos(d, configured);
  if (picks.length === 0) {
    d.prompt.say("No repos added. You can add them later: run setup again.");
    return;
  }
  const entries = await describeRepos(d, picks, config);
  const firstRepos = configured.length === 0;
  const usual = firstRepos ? mostCommon(picks.map((r) => r.defaultBranch)) : loadRules(d.rulesPath).pr.baseBranch;
  const branch = await askBranch(d, usual);
  addRepos(d.configPath, entries);
  saveYaml(d.rulesPath, rulesSchema, [{ path: ["pr", "baseBranch"], value: branch }]);
  d.prompt.say(`Added ${entries.map((e) => e.name).join(", ")}.`);
}
