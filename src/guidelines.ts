import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { WorkerConfig } from "./config.js";
import { hashText, RulesConflict } from "./rules-file.js";
import { statePath } from "./state.js";
import { skillsCatalogText } from "./skills-store.js";
import { GLOBAL_LESSONS, lessonsText } from "./supervisor/lessons.js";

export const GLOBAL_SCOPE = "global";
export const MAX_GUIDELINES_TEXT = 64 * 1024;

export interface GuidelinesText {
  scope: string;
  text: string;
  hash: string;
  file: string;
}

export class UnknownScope extends Error {}

export function guidelinesPath(config: WorkerConfig, baseDir: string, scope: string): string {
  if (scope === GLOBAL_SCOPE) return resolve(baseDir, config.guidelinesFile);
  const repo = config.repos.find((r) => r.name === scope);
  if (!repo) throw new UnknownScope(`no repo named ${scope}`);
  return resolve(baseDir, config.repoGuidelinesDir, `${repo.name}.md`);
}

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function readGuidelines(config: WorkerConfig, baseDir: string, scope: string): GuidelinesText {
  const path = guidelinesPath(config, baseDir, scope);
  const text = readOrEmpty(path);
  return { scope, text, hash: hashText(text), file: `${basename(dirname(path))}/${basename(path)}` };
}

export function repoNameFor(config: WorkerConfig, github: string): string | null {
  return config.repos.find((r) => r.github === github)?.name ?? null;
}

function repoSection(repo: string, text: string): string {
  if (text.trim().length === 0) return "";
  return `## Rules for ${repo}\n\n${text.trim()}`;
}

function lessonScopes(config: WorkerConfig, repos: string[]): string[] {
  const githubs = repos.map((name) => config.repos.find((r) => r.name === name)?.github).filter((g): g is string => Boolean(g));
  return [...githubs, GLOBAL_LESSONS];
}

export function composeGuidelines(config: WorkerConfig, baseDir: string, repo: string | null): string {
  return composeRunGuidelines(config, baseDir, repo ? [repo] : []);
}

export function composeRunGuidelines(config: WorkerConfig, baseDir: string, repos: string[]): string {
  const global = readOrEmpty(guidelinesPath(config, baseDir, GLOBAL_SCOPE)).trim();
  const locals = repos.map((repo) => repoSection(repo, readOrEmpty(guidelinesPath(config, baseDir, repo))));
  const lessons = lessonsText(lessonScopes(config, repos));
  const skills = skillsCatalogText(repos);
  return [global, ...locals, skills, lessons].filter((part) => part.length > 0).join("\n\n");
}

function backup(path: string, scope: string): void {
  if (!existsSync(path)) return;
  const dir = statePath("guidelines-history");
  mkdirSync(dir, { recursive: true });
  copyFileSync(path, join(dir, `${scope}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`));
}

function writeBeside(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function saveGuidelines(config: WorkerConfig, baseDir: string, scope: string, text: string, baseHash: string): GuidelinesText {
  if (text.length > MAX_GUIDELINES_TEXT) throw new RangeError(`the rules are over ${MAX_GUIDELINES_TEXT} characters`);
  const path = guidelinesPath(config, baseDir, scope);
  if (hashText(readOrEmpty(path)) !== baseHash) throw new RulesConflict("these rules changed since you opened them, reload them first");
  backup(path, scope);
  writeBeside(path, text);
  return readGuidelines(config, baseDir, scope);
}
