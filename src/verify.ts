import { agentEnv } from "./engine/env.js";
import { execRaw } from "./exec.js";

export interface VerifyFailure {
  command: string;
  output: string;
}

export interface VerifyReport {
  commands: string[];
  failures: VerifyFailure[];
}

const TAIL_CHARS = 3000;

function tail(text: string): string {
  return text.trim().slice(-TAIL_CHARS);
}

async function runOne(command: string, cwd: string, timeoutMs: number): Promise<VerifyFailure | null> {
  const res = await execRaw("sh", ["-c", command], { cwd, env: agentEnv(), timeoutMs });
  if (res.code === 0 && res.stopped === null) return null;
  return { command, output: tail(`${res.stdout}\n${res.stderr}`) };
}

export async function verify(commands: string[], cwd: string, timeoutMs: number): Promise<VerifyReport> {
  const failures: VerifyFailure[] = [];
  for (const command of commands) {
    const failure = await runOne(command, cwd, timeoutMs);
    if (failure) failures.push(failure);
  }
  return { commands, failures };
}
