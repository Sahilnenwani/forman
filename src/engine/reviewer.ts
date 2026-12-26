import { z } from "zod";
import type { Rules } from "../config.js";
import { execRaw } from "../exec.js";
import { log } from "../log.js";
import { agentEnv, engineEnv } from "./env.js";

export interface ReviewTask {
  cwd: string;
  prompt: string;
  timeoutMs: number;
  stallMs: number;
}

export interface Reviewer {
  name: string;
  review(task: ReviewTask): Promise<string>;
}

const geminiOutput = z.object({
  response: z.string().nullable().optional(),
  error: z.object({ message: z.string() }).nullable().optional(),
});

const ASK = "Review the code change described on standard input. Reply with the JSON object it asks for and nothing else.";

export function geminiArgs(model: string | null): string[] {
  const args = ["-p", ASK, "--output-format", "json"];
  if (model) args.push("--model", model);
  return args;
}

export function geminiResponse(stdout: string): string {
  const parsed = geminiOutput.safeParse(JSON.parse(stdout));
  if (!parsed.success) throw new Error("gemini printed JSON in an unknown shape");
  if (parsed.data.error) throw new Error(`gemini failed: ${parsed.data.error.message}`);
  return parsed.data.response ?? "";
}

const agyOutput = z.object({
  status: z.string(),
  response: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});

const MAX_AGY_PROMPT_BYTES = 120_000;

export function agyArgs(prompt: string, model: string | null): string[] {
  const args = ["-p", prompt, "--output-format", "json", "--mode", "plan"];
  if (model) args.push("--model", model);
  return args;
}

export function agyResponse(stdout: string): string {
  const parsed = agyOutput.safeParse(JSON.parse(stdout));
  if (!parsed.success) throw new Error("agy printed JSON in an unknown shape");
  if (parsed.data.status !== "SUCCESS") throw new Error(`agy failed (${parsed.data.status}): ${parsed.data.error ?? "no error message"}`);
  return parsed.data.response ?? "";
}

export class AgyReviewer implements Reviewer {
  readonly name = "agy";

  constructor(private readonly model: string | null) {}

  async review(task: ReviewTask): Promise<string> {
    if (Buffer.byteLength(task.prompt) > MAX_AGY_PROMPT_BYTES) throw new Error("the review prompt is too long for agy, lower crossReview.maxDiffChars");
    const res = await execRaw("agy", agyArgs(task.prompt, this.model), {
      cwd: task.cwd,
      env: agentEnv(),
      timeoutMs: task.timeoutMs,
      stallMs: task.stallMs,
    });
    if (res.stopped) throw new Error(`agy stopped (${res.stopped}): ${res.stderr.slice(-500)}`);
    log("review.agy_done", { bytes: res.stdout.length, code: res.code });
    if (res.stdout.trim().length === 0) throw new Error(`agy failed (${res.code}): ${res.stderr.slice(-500)}`);
    return agyResponse(res.stdout);
  }
}

export class GeminiReviewer implements Reviewer {
  readonly name = "gemini";

  constructor(private readonly model: string | null) {}

  async review(task: ReviewTask): Promise<string> {
    const res = await execRaw("gemini", geminiArgs(this.model), {
      cwd: task.cwd,
      env: engineEnv(["GEMINI_API_KEY"]),
      input: task.prompt,
      timeoutMs: task.timeoutMs,
      stallMs: task.stallMs,
    });
    if (res.code !== 0 || res.stopped) throw new Error(`gemini failed (${res.stopped ?? res.code}): ${res.stderr.slice(-500)}`);
    log("review.gemini_done", { bytes: res.stdout.length });
    return geminiResponse(res.stdout);
  }
}

export function createReviewer(rules: Rules): Reviewer | null {
  if (!rules.crossReview.enabled) return null;
  if (rules.crossReview.reviewer === "gemini") return new GeminiReviewer(rules.crossReview.model);
  return new AgyReviewer(rules.crossReview.model);
}
