import { execRaw, type ExecResult } from "../exec.js";
import { engineError, type EffortLevel, type Engine, type EngineResult, type EngineTask, type ResolvedEffort } from "./engine.js";
import { deniedTools, permissionMode, settingsArgs } from "./access.js";
import { engineEnv } from "./env.js";
import { withMcpConfigFile } from "../mcp-store.js";
import { syncSkillFiles } from "../skills-store.js";
import { log } from "../log.js";
import { recordStream } from "../actions.js";
import { isResultLine, readStreamResult, startedModel, streamActivity } from "./stream.js";

export type BareMode = "auto" | "always" | "never";

export interface ClaudeCodeSettings {
  model: string | null;
  fallbackModel: string | null;
  effort?: EffortLevel;
  allowedTools: string[];
  bare: BareMode;
}

export function useBare(mode: BareMode, env: NodeJS.ProcessEnv): boolean {
  if (mode === "always") return true;
  if (mode === "never") return false;
  return Boolean(env.ANTHROPIC_API_KEY);
}

function cliLoadsRepoFiles(task: EngineTask, bare: boolean): boolean {
  return !bare && (task.repoDirs?.length ?? 1) < 2;
}

export function systemPrompt(task: EngineTask, bare: boolean): string {
  if (cliLoadsRepoFiles(task, bare) || task.repoInstructions.length === 0) return task.guidelines;
  return `${task.repoInstructions}\n\n${task.guidelines}`;
}

const STOP_TEXT: Record<NonNullable<ExecResult["stopped"]>, string> = {
  stall: "stopped after no output for too long",
  timeout: "stopped after the time limit",
  aborted: "stopped by a stop request",
};

export function logActivity(line: string): void {
  for (const a of streamActivity(line)) log(a.kind === "tool" ? "agent.tool" : "agent.say", { tool: a.tool, text: a.text });
  recordStream(line);
}

function failureDetail(res: ExecResult, fallback: string): string {
  if (res.stopped) return STOP_TEXT[res.stopped];
  return fallback || res.stderr.slice(-1000);
}

function resolveEffort(taskEffort: ResolvedEffort | null | undefined, settingEffort: EffortLevel | undefined): ResolvedEffort | null {
  if (taskEffort !== undefined) return taskEffort;
  if (!settingEffort || settingEffort === "auto") return null;
  return settingEffort;
}

export class ClaudeCodeEngine implements Engine {
  readonly name = "claude-code";

  constructor(private readonly settings: ClaudeCodeSettings) {}

  args(task: EngineTask, bare: boolean, mcpConfigPath: string | null = null, skillsDirPath: string | null = null): string[] {
    const model = task.model !== undefined ? task.model : this.settings.model;
    const fallbackModel = task.fallbackModel !== undefined ? task.fallbackModel : this.settings.fallbackModel;
    const effort = resolveEffort(task.effort, this.settings.effort);
    const allowedTools = task.allowedTools ?? this.settings.allowedTools;
    const access = task.access ?? "build";
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", permissionMode(access),
      "--no-session-persistence",
      "--strict-mcp-config",
      "--max-budget-usd", task.budgetUsd.toFixed(2),
      "--append-system-prompt", systemPrompt(task, bare),
      "--add-dir", task.outDir,
    ];
    if (skillsDirPath) args.push("--add-dir", skillsDirPath);
    for (const dir of task.extraDirs ?? []) args.push("--add-dir", dir);
    if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);
    args.push(...(bare ? ["--bare"] : ["--setting-sources", "project"]));
    args.push(...settingsArgs(access));
    if (model) args.push("--model", model);
    if (fallbackModel && fallbackModel !== model) args.push("--fallback-model", fallbackModel);
    if (effort) args.push("--effort", effort);
    args.push("--disallowedTools", ...deniedTools(access));
    if (allowedTools.length > 0) args.push("--allowedTools", ...allowedTools);
    return args;
  }

  async run(task: EngineTask): Promise<EngineResult> {
    const env = { ...engineEnv(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]), ...(task.extraEnv ?? {}) };
    const bare = useBare(this.settings.bare, env);
    const activeSkillsDir = syncSkillFiles();
    let model: string | undefined;
    const onLine = (line: string): void => {
      model ??= startedModel(line) ?? undefined;
      logActivity(line);
    };
    const res = await withMcpConfigFile((mcpFile) =>
      execRaw("claude", this.args(task, bare, mcpFile, activeSkillsDir), {
        cwd: task.cwd,
        env,
        input: task.prompt,
        timeoutMs: task.timeoutMs,
        stallMs: task.stallMs,
        onLine,
        keepLine: isResultLine,
        signal: task.signal,
      }),
    );
    const out = readStreamResult(res.stdout);
    const costUsd = out?.costUsd ?? 0;
    if (res.code !== 0 || !out || out.isError || res.stopped) {
      throw engineError(`claude-code failed: ${failureDetail(res, out?.result || out?.subtype || "")}`, costUsd, model);
    }
    return { costUsd, output: out.result, model };
  }
}
