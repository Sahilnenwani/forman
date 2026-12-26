import { agentEnv } from "../engine/env.js";
import { execRaw } from "../exec.js";

export interface ClaudeLogin {
  state: "in" | "out" | "missing" | "unknown";
  method: string;
}

export const CLAUDE_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
const CHECK_TIMEOUT_MS = 20_000;

function loginEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = agentEnv();
  for (const key of CLAUDE_KEYS) if (env[key]) out[key] = env[key];
  return out;
}

export function readClaudeLogin(stdout: string): ClaudeLogin {
  try {
    const data = JSON.parse(stdout) as { loggedIn?: unknown; authMethod?: unknown };
    if (typeof data.loggedIn !== "boolean") return { state: "unknown", method: "" };
    return { state: data.loggedIn ? "in" : "out", method: typeof data.authMethod === "string" ? data.authMethod : "" };
  } catch {
    return { state: "unknown", method: "" };
  }
}

function isNotInstalled(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

export async function claudeLogin(env: NodeJS.ProcessEnv): Promise<ClaudeLogin> {
  try {
    const res = await execRaw("claude", ["auth", "status"], { env: loginEnv(env), timeoutMs: CHECK_TIMEOUT_MS });
    return readClaudeLogin(res.stdout);
  } catch (err) {
    return { state: isNotInstalled(err) ? "missing" : "unknown", method: "" };
  }
}
