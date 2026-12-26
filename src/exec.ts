import { spawn, type ChildProcess } from "node:child_process";
import { agentEnv } from "./engine/env.js";
import { currentRun } from "./run-context.js";

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  stallMs?: number;
  onLine?: (line: string) => void;
  keepLine?: (line: string) => boolean;
  signal?: AbortSignal;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  stopped: "timeout" | "stall" | "aborted" | null;
}

export const MAX_OUTPUT = 20 * 1024 * 1024;
const KILL_GRACE_MS = 10_000;
const ABORT_GRACE_MS = 3_000;
const REAP_GRACE_MS = 1_500;

const live = new Set<ChildProcess>();

export function killAllChildren(): void {
  for (const child of live) signalGroup(child, "SIGKILL");
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

function reapGroup(child: ChildProcess): void {
  signalGroup(child, "SIGTERM");
  setTimeout(() => signalGroup(child, "SIGKILL"), REAP_GRACE_MS).unref();
}

function stop(child: ChildProcess, why: NonNullable<ExecResult["stopped"]>): void {
  const aborted = why === "aborted";
  signalGroup(child, aborted ? "SIGTERM" : "SIGINT");
  setTimeout(() => signalGroup(child, "SIGKILL"), aborted ? ABORT_GRACE_MS : KILL_GRACE_MS).unref();
}

function lineSplitter(onLine: ((line: string) => void) | undefined): (chunk: string) => void {
  let rest = "";
  return (chunk) => {
    if (!onLine) return;
    const parts = (rest + chunk).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) if (line.trim().length > 0) onLine(line);
  };
}

interface Output {
  add: (chunk: string) => void;
  text: () => string;
}

function wholeOutput(): Output {
  let text = "";
  return {
    add: (chunk) => {
      if (text.length < MAX_OUTPUT) text += chunk;
    },
    text: () => text,
  };
}

function chosenLines(keepLine: (line: string) => boolean): Output {
  const kept: string[] = [];
  let rest = "";
  const take = (line: string) => {
    if (keepLine(line)) kept.push(line);
  };
  return {
    add: (chunk) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop() ?? "";
      parts.forEach(take);
    },
    text: () => {
      take(rest);
      rest = "";
      return kept.join("\n");
    },
  };
}

export function execRaw(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const hasInput = opts.input !== undefined && opts.input.length > 0;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? agentEnv(),
      stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
      detached: true,
    });
    live.add(child);
    const stdout = opts.keepLine ? chosenLines(opts.keepLine) : wholeOutput();
    let stderr = "";
    let stopped: ExecResult["stopped"] = null;
    const halt = (why: NonNullable<ExecResult["stopped"]>) => {
      if (stopped) return;
      stopped = why;
      stop(child, why);
    };
    const timer = opts.timeoutMs ? setTimeout(() => halt("timeout"), opts.timeoutMs) : undefined;
    let stallTimer = opts.stallMs ? setTimeout(() => halt("stall"), opts.stallMs) : undefined;
    const touch = () => {
      if (!opts.stallMs) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => halt("stall"), opts.stallMs);
    };
    const signal = opts.signal ?? currentRun()?.abort.signal;
    const onAbort = () => halt("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const feed = lineSplitter(opts.onLine);
    let exitGrace: NodeJS.Timeout | undefined;
    const cleanup = () => {
      live.delete(child);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      clearTimeout(stallTimer);
      clearTimeout(exitGrace);
    };
    child.stdout?.on("data", (d: Buffer) => {
      touch();
      const text = d.toString();
      stdout.add(text);
      feed(text);
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString();
    });
    child.on("exit", () => {
      exitGrace = setTimeout(() => reapGroup(child), 2000);
      exitGrace.unref();
    });
    child.on("error", (err) => {
      cleanup();
      reapGroup(child);
      reject(err);
    });
    child.on("close", (code) => {
      cleanup();
      reapGroup(child);
      if (stopped) stderr += `\nstopped: ${stopped}`;
      resolve({ code: code ?? 1, stdout: stdout.text(), stderr, stopped });
    });
    if (hasInput && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(opts.input);
    }
  });
}

export async function exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<string> {
  const res = await execRaw(cmd, args, opts);
  if (res.code !== 0) {
    throw new Error(`${cmd} ${args[0] ?? ""} failed (${res.code}): ${res.stderr.trim().slice(-1000)}`);
  }
  return res.stdout;
}
