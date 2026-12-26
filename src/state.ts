import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function stateDir(): string {
  return resolve(process.env.FOREMAN_STATE ?? ".worker-state");
}

export function statePath(name: string): string {
  return join(stateDir(), name);
}

export function dayStamp(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function writeAtomic(name: string, text: string): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = statePath(`${name}.${process.pid}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, statePath(name));
}

export function isMissing(err: unknown): boolean {
  return (err as { code?: unknown }).code === "ENOENT";
}

