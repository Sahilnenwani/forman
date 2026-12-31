import type { WorkerConfig } from "./config.js";
import type { AgentQuestion, SwitchNote } from "./result.js";
import { ourRepoNames } from "./ticket-check.js";

type RepoConfig = WorkerConfig["repos"][number];

export interface SwitchRequest {
  targetRepos: string[];
  reason: string;
  note: SwitchNote | null;
}

interface Named {
  name: string;
  github: string;
}

export interface SwitchTargets {
  repos: RepoConfig[];
  unknown: Named[];
}

function lastPart(name: string): string {
  return name.trim().split("/").pop() ?? name;
}

function configuredRepo(config: WorkerConfig, asked: string): RepoConfig | undefined {
  const wanted = asked.trim().toLowerCase();
  return config.repos.find((r) => [r.name, r.github, lastPart(r.github)].some((n) => n.toLowerCase() === wanted));
}

export function switchTargets(config: WorkerConfig, asked: string[]): SwitchTargets {
  const repos = new Set<RepoConfig>();
  const unknown = new Map<string, Named>();
  for (const raw of asked.map((a) => a.trim()).filter(Boolean)) {
    const repo = configuredRepo(config, raw);
    if (repo) repos.add(repo);
    else unknown.set(raw.toLowerCase(), { name: lastPart(raw), github: raw });
  }
  return { repos: [...repos], unknown: [...unknown.values()] };
}

export function resolveTargetRepoNames(config: WorkerConfig, asked: string[]): string[] {
  return switchTargets(config, asked).repos.map((r) => r.name);
}

export function isListed(repo: Named, githubs: string[]): boolean {
  return githubs.some((g) => g.toLowerCase() === repo.github.toLowerCase());
}

function isOurs(config: WorkerConfig, repo: Named): boolean {
  return ourRepoNames(config).some((name) => name.toLowerCase() === repo.name.toLowerCase());
}

export function othersRepos(config: WorkerConfig, targets: SwitchTargets, allowed: string[]): Named[] {
  return [...targets.repos.filter((r) => !isOurs(config, r) && !isListed(r, allowed)), ...targets.unknown];
}

function names(repos: Named[]): string {
  return repos.map((r) => r.name).join(" and ");
}

function ownerHint(people: string[]): string {
  return people.length > 0 ? ` (recent changes there are by ${people.join(" and ")})` : "";
}

function ownText(targets: SwitchTargets, checked: Named[]): string {
  const rest = checked.filter((c) => !isListed(c, targets.repos.map((r) => r.github)));
  const where = names(targets.repos);
  const found = rest.length > 0 ? `The fix belongs in ${where}, and I already checked ${names(rest)}.` : `The fix needs ${where}.`;
  return `${found} Should I continue in ${where}?`;
}

function othersText(others: Named[], small: boolean, people: string[]): string {
  const where = names(others);
  const offer = small ? `It looks like a small change, so you can also approve and I do it in ${where}.` : `If you want me to do it in ${where} instead, approve.`;
  return `The fix belongs in ${where}, which is not one of your repos. Assign this ticket to the person who owns it${ownerHint(people)}. ${offer}`;
}

function unnamedQuestion(checked: Named[], reason: string): AgentQuestion {
  const text = `The fix does not belong in ${names(checked)}, but I could not tell which repo it belongs in. Pick the repo for me, or assign this ticket to the person who knows.\n\nWhat I found: ${reason}`;
  return { kind: "approval", text, options: [], service: null };
}

export function switchQuestion(targets: SwitchTargets, checked: Named[], others: Named[], request: SwitchRequest, people: string[]): AgentQuestion {
  const yours = others.length === 0;
  const all = [...targets.repos, ...targets.unknown];
  const main = others[0] ?? all[0];
  if (!main) return unnamedQuestion(checked, request.reason);
  const small = request.note?.small ?? false;
  const ask = yours ? ownText(targets, checked) : othersText(others, small, people);
  return {
    kind: "approval",
    text: `${ask}\n\nWhat I found: ${request.reason}`,
    options: [],
    service: {
      name: main.name,
      repo: main.github,
      comment: request.note?.comment || request.reason,
      move: { repos: all.map((r) => r.github), small, yours },
    },
  };
}

export function switchReply(targets: SwitchTargets, from: Named, others: Named[], reason: string): string {
  const where = names([...targets.repos, ...targets.unknown]);
  const found = `\n\nWhat I found: ${reason}`;
  if (others.length === 0) return `The fix belongs in ${where}, not in ${from.name}, so I changed nothing here. Tell me "do it in ${where}" and I continue there.${found}`;
  const owner = `The fix belongs in ${names(others)}, which is not one of your repos, so I changed nothing. Assign the ticket to the person who owns it`;
  if (targets.unknown.length > 0) return `${owner}, or add ${names(targets.unknown)} to the run and ask me again.${found}`;
  return `${owner}, or tell me "do it in ${names(others)}" and I do it.${found}`;
}
