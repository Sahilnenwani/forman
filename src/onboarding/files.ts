import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isSeq, parseDocument, type Document } from "yaml";
import type { z } from "zod";
import { errorMessage } from "../log.js";
import { isMissing } from "../state.js";
import { envValue, setEnvValue } from "./env-file.js";

const MASTER_KEYS = ["FOREMAN_DB_KEY", "DASHBOARD_TOKEN"];
const ENV_KEYS = [...MASTER_KEYS, "LINEAR_API_KEY", "GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];

export const envPath = (folder: string): string => join(folder, ".env");
export const configPath = (folder: string): string => join(folder, "worker.config.yml");

function writeFailure(path: string, err: unknown): Error {
  return new Error(`Could not write ${path} (${errorMessage(err)}). Check that you are allowed to change files there.`);
}

function createIfMissing(path: string, content: () => string, mode = 0o644): boolean {
  if (existsSync(path)) return false;
  const text = content();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { flag: "wx", mode });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw writeFailure(path, err);
  }
}

export function toYaml(doc: Document): string {
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

function emptyConfig(example: string): string {
  const doc = parseDocument(example);
  doc.set("repos", doc.createNode([]));
  doc.set("excludedRepos", doc.createNode([]));
  return toYaml(doc);
}

function hasMasterKey(env: NodeJS.ProcessEnv): boolean {
  return MASTER_KEYS.some((key) => env[key]?.trim());
}

function createEnvFile(folder: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return createIfMissing(envPath(folder), () => readFileSync(join(folder, ".env.example"), "utf8"), 0o600);
  } catch (err) {
    if (hasMasterKey(env)) return false;
    throw err;
  }
}

function shownPath(folder: string, path: string, name: string): string {
  return resolve(folder, name) === resolve(path) ? name : path;
}

export function createMissingFiles(folder: string, rulesPath: string, env: NodeJS.ProcessEnv): string[] {
  const example = (name: string) => readFileSync(join(folder, name), "utf8");
  const made: string[] = [];
  if (createEnvFile(folder, env)) made.push(".env");
  if (createIfMissing(configPath(folder), () => emptyConfig(example("worker.config.example.yml")))) made.push("worker.config.yml");
  if (createIfMissing(rulesPath, () => example("worker.rules.example.yml"))) made.push(shownPath(folder, rulesPath, "worker.rules.yml"));
  return made;
}

function readEnvText(folder: string): string {
  try {
    return readFileSync(envPath(folder), "utf8");
  } catch (err) {
    if (isMissing(err)) return "";
    throw err;
  }
}

export function loadSavedEnv(folder: string, env: NodeJS.ProcessEnv): void {
  const text = readEnvText(folder);
  for (const key of ENV_KEYS) {
    const saved = envValue(text, key);
    if (saved && !env[key]) env[key] = saved;
  }
}

export function saveEnvValue(folder: string, env: NodeJS.ProcessEnv, key: string, value: string): void {
  const path = envPath(folder);
  const text = setEnvValue(readEnvText(folder), key, value);
  try {
    writeFileSync(path, text, { mode: 0o600 });
  } catch (err) {
    throw writeFailure(path, err);
  }
  env[key] = value;
}

export function ensureMasterKey(folder: string, env: NodeJS.ProcessEnv): boolean {
  if (hasMasterKey(env)) return false;
  for (const key of MASTER_KEYS) saveEnvValue(folder, env, key, randomBytes(24).toString("hex"));
  return true;
}

export interface YamlChange {
  path: string[];
  value: unknown;
}

function valueAt(data: unknown, path: string[]): unknown {
  return path.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], data);
}

function listNode(doc: Document, old: unknown, value: unknown[]): unknown {
  const flow = isSeq(old) && old.flow === true;
  const node = doc.createNode(value, { flow });
  if (isSeq(old)) Object.assign(node, { comment: old.comment, commentBefore: old.commentBefore });
  return node;
}

function apply(doc: Document, { path, value }: YamlChange): void {
  if (Array.isArray(value)) doc.setIn(path, listNode(doc, doc.getIn(path, true), value));
  else doc.setIn(path, value);
}

export function saveYaml(path: string, schema: z.ZodTypeAny, changes: YamlChange[]): void {
  const doc = parseDocument(readFileSync(path, "utf8"));
  const current = schema.parse(doc.toJS());
  const different = changes.filter((c) => !isDeepStrictEqual(valueAt(current, c.path), c.value));
  if (different.length === 0) return;
  for (const change of different) apply(doc, change);
  schema.parse(doc.toJS());
  writeFileSync(path, toYaml(doc));
}
