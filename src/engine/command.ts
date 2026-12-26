import { recordLine } from "../actions.js";
import { execRaw } from "../exec.js";
import { clip, log } from "../log.js";
import { engineError, type Engine, type EngineResult, type EngineTask } from "./engine.js";
import { engineEnv } from "./env.js";

export function commandArgs(template: string[], outDir: string): string[] {
  return template.map((part) => part.replaceAll("{outDir}", outDir));
}

export function commandInput(task: EngineTask): string {
  return [task.repoInstructions, task.guidelines, task.prompt].filter((p) => p.length > 0).join("\n\n");
}

export class CommandEngine implements Engine {
  constructor(
    readonly name: string,
    private readonly template: string[],
  ) {}

  async run(task: EngineTask): Promise<EngineResult> {
    const [cmd, ...rest] = commandArgs(this.template, task.outDir);
    if (!cmd) throw new Error(`Engine "${this.name}" has an empty command`);
    log("engine.no_budget", { engine: this.name, note: "cost is not reported, only the time limits apply" });
    const res = await execRaw(cmd, rest, {
      cwd: task.cwd,
      env: engineEnv(["OPENAI_API_KEY"]),
      input: commandInput(task),
      timeoutMs: task.timeoutMs,
      stallMs: task.stallMs,
      onLine: (line) => {
        log("agent.out", { text: clip(line) });
        recordLine(line);
      },
    });
    if (res.code !== 0 || res.stopped) {
      throw engineError(`${this.name} failed (${res.stopped ?? res.code}): ${res.stderr.slice(-1000)}`, 0);
    }
    return { costUsd: 0, output: res.stdout.slice(-4000) };
  }
}
