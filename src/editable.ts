import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { WorkerConfig } from "./config.js";

const RULES_FILE = "worker.rules.yml";

export function editableDir(): string {
  return resolve(process.env.FOREMAN_CONFIG ?? ".");
}

export function rulesPath(): string {
  return resolve(editableDir(), RULES_FILE);
}

function seed(shippedDir: string, name: string): void {
  const from = resolve(shippedDir, name);
  const to = resolve(editableDir(), name);
  if (existsSync(to) || !existsSync(from)) return;
  cpSync(from, to, { recursive: true });
}

export function seedEditable(config: Pick<WorkerConfig, "guidelinesFile" | "repoGuidelinesDir">, shippedDir = "."): void {
  if (editableDir() === resolve(shippedDir)) return;
  mkdirSync(editableDir(), { recursive: true });
  for (const name of [RULES_FILE, config.guidelinesFile, config.repoGuidelinesDir]) seed(shippedDir, name);
}
