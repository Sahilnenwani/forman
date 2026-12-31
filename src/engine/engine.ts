import type { EffortLevel, ResolvedEffort, Rules } from "../config.js";
import type { Access } from "./access.js";
import { ClaudeCodeEngine } from "./claude-code.js";
import { CommandEngine } from "./command.js";

export type { EffortLevel, ResolvedEffort };

export interface EngineTask {
  cwd: string;
  outDir: string;
  prompt: string;
  guidelines: string;
  repoInstructions: string;
  repoDirs?: string[];
  budgetUsd: number;
  timeoutMs: number;
  stallMs: number;
  model?: string | null;
  fallbackModel?: string | null;
  effort?: ResolvedEffort | null;
  allowedTools?: string[];
  phase?: string;
  extraEnv?: Record<string, string>;
  extraDirs?: string[];
  access?: Access;
  signal?: AbortSignal;
}

export interface EngineResult {
  costUsd: number;
  output: string;
  model?: string;
}

export interface Engine {
  name: string;
  run(task: EngineTask): Promise<EngineResult>;
}

export function engineError(message: string, costUsd: number, model?: string): Error {
  return Object.assign(new Error(message), { costUsd, model });
}

export function createEngine(rules: Rules): Engine {
  const settings = rules.engines[rules.engine];
  if (rules.engine === "claude-code") {
    return new ClaudeCodeEngine({
      model: settings?.model ?? null,
      fallbackModel: settings?.fallbackModel ?? null,
      effort: settings?.effort ?? "auto",
      allowedTools: settings?.allowedTools ?? [],
      bare: settings?.bare ?? "auto",
    });
  }
  if (settings && settings.command.length > 0) return new CommandEngine(rules.engine, settings.command);
  throw new Error(`Engine "${rules.engine}" needs a command under engines.${rules.engine}.command in worker.rules.yml`);
}
