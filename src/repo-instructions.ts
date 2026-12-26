import { basename, join } from "node:path";
import { readInside } from "./safe-read.js";

const FILES = ["CLAUDE.md", "AGENTS.md"];
const MAX_CHARS = 20_000;

function readIfPresent(repoDir: string, name: string): string | null {
  try {
    return readInside(repoDir, join(repoDir, name)).toString("utf8");
  } catch {
    return null;
  }
}

export function repoInstructions(repoDir: string): string {
  const parts = FILES.map((name) => {
    const text = readIfPresent(repoDir, name);
    return text === null ? null : `# ${name}\n${text.trim()}`;
  }).filter((p): p is string => p !== null);
  return parts.join("\n\n").slice(0, MAX_CHARS);
}

function folderInstructions(repoDir: string): string {
  const text = repoInstructions(repoDir);
  return text.length === 0 ? "" : `## Folder ${basename(repoDir)}\n\n${text}`;
}

export function runInstructions(repoDirs: string[]): string {
  if (repoDirs.length === 1) return repoInstructions(repoDirs[0] ?? "");
  return repoDirs.map(folderInstructions).filter((p) => p.length > 0).join("\n\n");
}
