import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedEffort } from "../config.js";
import { engineEnv } from "../engine/env.js";
import { isResultLine, readStreamResult } from "../engine/stream.js";
import { execRaw } from "../exec.js";

export interface Ask {
  model: string;
  effort?: ResolvedEffort;
  budgetUsd: number;
  timeoutSeconds: number;
  system: string;
  prompt: string;
}

export interface Answer {
  text: string | null;
  costUsd: number;
  problem?: string;
}

export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[cut]` : text;
}

export function modelArgs(model: string, budgetUsd: number, system: string, effort?: ResolvedEffort): string[] {
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources", "project",
    "--tools", "",
    "--model", model,
  ];
  if (effort) args.push("--effort", effort);
  args.push("--max-budget-usd", budgetUsd.toFixed(2), "--system-prompt", system);
  return args;
}

export function firstJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function hasClaudeOAuth(env: NodeJS.ProcessEnv): boolean {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  const home = env.HOME || homedir();
  return existsSync(join(home, ".claude", ".credentials.json"));
}

function askEnv(): NodeJS.ProcessEnv {
  const env = engineEnv(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);
  if (hasClaudeOAuth(env)) delete env.ANTHROPIC_API_KEY;
  return { ...env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" };
}

async function inEmptyDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "foreman-judge-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function askModel(ask: Ask): Promise<Answer> {
  const res = await inEmptyDir((cwd) =>
    execRaw("claude", modelArgs(ask.model, ask.budgetUsd, ask.system, ask.effort), {
      cwd,
      env: askEnv(),
      input: ask.prompt,
      timeoutMs: ask.timeoutSeconds * 1000,
      keepLine: isResultLine,
    }),
  );
  const out = readStreamResult(res.stdout);
  const costUsd = out?.costUsd ?? 0;
  if (res.code !== 0 || !out || out.isError) return { text: null, costUsd, problem: `claude exited ${res.code}: ${clipText(out?.result ?? res.stderr, 300)}` };
  return { text: out.result, costUsd };
}
