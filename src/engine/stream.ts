import { clip, redact } from "../log.js";

export interface StreamResult {
  result: string;
  isError: boolean;
  costUsd: number;
  subtype: string;
  turns: number;
}

interface ResultEvent {
  type?: string;
  subtype?: string;
  result?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  num_turns?: number;
  model?: string;
}

function parseLine(line: string): ResultEvent | null {
  try {
    return JSON.parse(line) as ResultEvent;
  } catch {
    return null;
  }
}

const START_EVENT = /"subtype"\s*:\s*"init"/;

export function startedModel(line: string): string | null {
  if (!START_EVENT.test(line)) return null;
  const event = parseLine(line);
  return event?.type === "system" && event.subtype === "init" ? (event.model ?? null) : null;
}

const RESULT_EVENT = /"type"\s*:\s*"result"/;

export function isResultLine(line: string): boolean {
  return RESULT_EVENT.test(line);
}

export function readStreamResult(stdout: string): StreamResult | null {
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const event = parseLine(lines[i] ?? "");
    if (event?.type !== "result") continue;
    return {
      result: event.result ?? "",
      isError: event.is_error === true,
      costUsd: event.total_cost_usd ?? 0,
      subtype: event.subtype ?? "",
      turns: event.num_turns ?? 0,
    };
  }
  return null;
}

export interface Activity {
  kind: "tool" | "say";
  tool: string;
  text: string;
}

interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  text?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface AssistantEvent {
  type?: string;
  message?: { content?: ContentBlock[] };
}

const DETAIL_KEYS = ["command", "file_path", "path", "pattern", "url", "description"];

export function toolDetail(input: Record<string, unknown> | undefined, max = 200): string {
  for (const key of DETAIL_KEYS) {
    const value = input?.[key];
    if (typeof value === "string" && value.length > 0) return clip(redact(value), max);
  }
  return "";
}

function blockActivity(block: ContentBlock): Activity | null {
  if (block.type === "tool_use") return { kind: "tool", tool: block.name ?? "unknown", text: toolDetail(block.input) };
  if (block.type === "text" && block.text && block.text.trim().length > 0) return { kind: "say", tool: "", text: clip(block.text) };
  return null;
}

export function streamActivity(line: string): Activity[] {
  let event: AssistantEvent;
  try {
    event = JSON.parse(line) as AssistantEvent;
  } catch {
    return [];
  }
  if (event.type !== "assistant") return [];
  return (event.message?.content ?? []).map(blockActivity).filter((a): a is Activity => a !== null);
}

export type StreamStep =
  | { kind: "call"; id: string; tool: string; input: Record<string, unknown> | undefined }
  | { kind: "say"; text: string }
  | { kind: "result"; id: string; output: string; isError: boolean };

function parseEvent(line: string): AssistantEvent | null {
  try {
    return JSON.parse(line) as AssistantEvent;
  } catch {
    return null;
  }
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(partText).join("\n");
}

function partText(part: { type?: string; text?: string } | null): string {
  if (part?.type === "text" && typeof part.text === "string") return part.text;
  return `[${part?.type ?? "unknown"}]`;
}

function assistantStep(block: ContentBlock): StreamStep | null {
  if (block.type === "tool_use") return { kind: "call", id: block.id ?? "", tool: block.name ?? "unknown", input: block.input };
  if (block.type === "text" && block.text && block.text.trim().length > 0) return { kind: "say", text: block.text };
  return null;
}

function userStep(block: ContentBlock): StreamStep | null {
  if (block.type !== "tool_result" || !block.tool_use_id) return null;
  return { kind: "result", id: block.tool_use_id, output: resultText(block.content), isError: block.is_error === true };
}

function stepPicker(type: string | undefined): ((block: ContentBlock) => StreamStep | null) | null {
  if (type === "assistant") return assistantStep;
  if (type === "user") return userStep;
  return null;
}

export function streamSteps(line: string): StreamStep[] {
  const event = parseEvent(line);
  const blocks = event?.message?.content;
  if (!Array.isArray(blocks)) return [];
  const pick = stepPicker(event?.type);
  if (!pick) return [];
  return blocks.map(pick).filter((s): s is StreamStep => s !== null);
}
