import type { Rules } from "./config.js";
import type { RunRecord } from "./runs.js";
import { dayStamp } from "./state.js";

export type Guardrails = Rules["guardrails"];

export interface Usage {
  day: string;
  spentUsd: number;
  runs: number;
  failuresInRow: number;
}

export interface DiffStat {
  files: string[];
  lines: number;
}

const INFRA_FAILURE = /(?:the worker process ended|branch moved while cloning|git clone|has no .+ branch|is not in worker\.config\.yml|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|HTTP (?:429|5\d\d))/i;

export function isInfraFailure(run: RunRecord): boolean {
  return run.costUsd === 0 && INFRA_FAILURE.test(run.detail);
}

export function failuresInRow(newestFirst: RunRecord[]): number {
  let count = 0;
  for (const run of newestFirst) {
    if (run.kind === "staging" || run.kind === "chat") continue;
    if (run.status === "done" || run.status === "review") return count;
    if (run.status === "failed" && !isInfraFailure(run)) count++;
  }
  return count;
}

export function usageToday(newestFirst: RunRecord[], now = new Date()): Usage {
  const day = dayStamp(now);
  const today = newestFirst.filter((r) => r.startedAt.slice(0, 10) === day);
  return {
    day,
    spentUsd: today.reduce((sum, r) => sum + r.costUsd, 0),
    runs: today.filter((r) => !isInfraFailure(r)).length,
    failuresInRow: failuresInRow(newestFirst),
  };
}

export function capReason(g: Guardrails, usage: Usage): string | null {
  if (g.dailyCostCapUsd !== null && usage.spentUsd >= g.dailyCostCapUsd) {
    return `daily spend cap reached: $${usage.spentUsd.toFixed(2)} of $${g.dailyCostCapUsd}`;
  }
  if (g.maxRunsPerDay !== null && usage.runs >= g.maxRunsPerDay) {
    return `daily run cap reached: ${usage.runs} of ${g.maxRunsPerDay} runs`;
  }
  return null;
}

function globToken(glob: string, i: number): [string, number] {
  if (glob.startsWith("**/", i)) return ["(?:.*/)?", 3];
  if (glob.startsWith("**", i)) return [".*", 2];
  const ch = glob.charAt(i);
  if (ch === "*") return ["[^/]*", 1];
  if (ch === "?") return ["[^/]", 1];
  return [ch.replace(/[.+^${}()|[\]\\]/g, "\\$&"), 1];
}

export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; ) {
    const [part, used] = globToken(glob, i);
    out += part;
    i += used;
  }
  return new RegExp(`^${out}$`, "i");
}

export function blockedFiles(patterns: string[], files: string[]): string[] {
  const matchers = patterns.map(globToRegExp);
  return files.filter((file) => matchers.some((m) => m.test(file)));
}

const ALWAYS_BLOCKED = ["**/.claude/settings*.json", "**/.claude/hooks/**", "**/.mcp.json", "**/.gitmodules"];

export function diffProblems(g: Guardrails, stat: DiffStat): string[] {
  const problems: string[] = [];
  const blocked = blockedFiles([...ALWAYS_BLOCKED, ...g.blockedPaths], stat.files);
  if (blocked.length > 0) problems.push(`touches blocked paths (${blocked.slice(0, 5).join(", ")})`);
  if (stat.files.length > g.maxFilesChanged) problems.push(`changes ${stat.files.length} files, the limit is ${g.maxFilesChanged}`);
  if (stat.lines > g.maxLinesChanged) problems.push(`changes ${stat.lines} lines, the limit is ${g.maxLinesChanged}`);
  return problems;
}
