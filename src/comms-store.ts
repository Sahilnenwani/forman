import { AsyncLocalStorage } from "node:async_hooks";
import type { OutboundCategory, OutboundMode, OutboundPolicy } from "./config.js";
import { db } from "./db.js";
import { clip, redact } from "./log.js";
import { currentRun } from "./run-context.js";

export type CommPlatform = "github" | "linear" | "slack" | "email";
export type CommStatus = "sent" | "pending" | "rejected";

export interface CommunicationRecord {
  id: number;
  at: string;
  runId: string | null;
  ticket: string;
  platform: CommPlatform;
  action: string;
  target: string;
  url: string;
  body: string;
  status: CommStatus;
  category: string;
}

interface CommRow {
  id: number;
  at: string;
  run_id: string | null;
  ticket: string;
  platform: string;
  action: string;
  target: string;
  url: string;
  body: string;
  status?: string;
  category?: string;
  payload_json?: string;
}

const TICKET_PATTERN = /\b([A-Z]{2,10}-\d+)\b/;
const HIDDEN_MARKER = /\s*<!--\s*foreman\b[^>]*-->\s*/g;
const replayBypass = new AsyncLocalStorage<boolean>();
let policyProvider: (() => OutboundPolicy) | null = null;

export function setOutboundPolicyProvider(provider: (() => OutboundPolicy) | null): void {
  policyProvider = provider;
}

export function outboundModeFor(category: OutboundCategory): OutboundMode {
  if (!policyProvider) return "auto";
  try {
    return policyProvider()[category] ?? "approve";
  } catch {
    return "approve";
  }
}

export function isReplayBypassActive(): boolean {
  return replayBypass.getStore() === true;
}

export function withReplayBypass<T>(fn: () => Promise<T>): Promise<T> {
  return replayBypass.run(true, fn);
}

export function stripForemanMarkers(text: string): string {
  return text.replace(HIDDEN_MARKER, "\n").trim();
}

export function extractForemanMarkers(text: string): string[] {
  const matches = text.match(/<!--\s*foreman\b[^>]*-->/g);
  return matches ? [...matches] : [];
}

function inferTicket(explicit?: string | null, ...texts: string[]): string {
  if (explicit && explicit.trim()) return explicit.trim().toUpperCase();
  const active = currentRun()?.ticket;
  if (active && active.trim()) return active.trim().toUpperCase();
  for (const t of texts) {
    const match = TICKET_PATTERN.exec(t);
    if (match?.[1]) return match[1].toUpperCase();
  }
  return "";
}

function toRecord(row: CommRow): CommunicationRecord {
  const status = row.status === "pending" || row.status === "rejected" ? row.status : "sent";
  return {
    id: row.id,
    at: row.at,
    runId: row.run_id,
    ticket: row.ticket,
    platform: row.platform as CommPlatform,
    action: row.action,
    target: row.target,
    url: row.url,
    body: row.body,
    status,
    category: row.category ?? "",
  };
}

export interface RecordCommInput {
  platform: CommPlatform;
  action: string;
  target?: string;
  url?: string;
  body?: string;
  ticket?: string | null;
  runId?: string | null;
  status?: CommStatus;
  category?: OutboundCategory | "";
  payload?: unknown;
}

export function recordCommunication(input: RecordCommInput): CommunicationRecord | null {
  try {
    const run = currentRun();
    const at = new Date().toISOString();
    const cleanBody = clip(redact(stripForemanMarkers(input.body ?? "")), 8000);
    const target = clip(input.target ?? "", 240);
    const url = clip(input.url ?? "", 500);
    const ticket = inferTicket(input.ticket, target, cleanBody, url);
    const runId = input.runId ?? run?.id ?? null;
    const status: CommStatus = input.status ?? "sent";
    const category = input.category ?? "";
    const payloadJson = input.payload !== undefined ? redact(JSON.stringify(input.payload)) : "";
    const res = db()
      .prepare(
        "insert into communications (at, run_id, ticket, platform, action, target, url, body, status, category, payload_json) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(at, runId, ticket, input.platform, input.action, target, url, cleanBody, status, category, payloadJson);
    return {
      id: Number(res.lastInsertRowid),
      at,
      runId,
      ticket,
      platform: input.platform,
      action: input.action,
      target,
      url,
      body: cleanBody,
      status,
      category,
    };
  } catch {
    return null;
  }
}

export function findCommunication(id: number): CommunicationRecord | null {
  const row = db().prepare("select * from communications where id = ?").get(id) as unknown as CommRow | undefined;
  return row ? toRecord(row) : null;
}

export function replayPayload(id: number): string {
  const row = db().prepare("select payload_json from communications where id = ?").get(id) as unknown as Pick<CommRow, "payload_json"> | undefined;
  return row?.payload_json ?? "";
}

export function markCommunicationSent(id: number, updatedBody?: string): CommunicationRecord | null {
  const existing = findCommunication(id);
  if (!existing) return null;
  const body = updatedBody !== undefined ? clip(stripForemanMarkers(updatedBody), 8000) : existing.body;
  const at = new Date().toISOString();
  db().prepare("update communications set status = 'sent', body = ?, at = ? where id = ?").run(body, at, id);
  return findCommunication(id);
}

export function markCommunicationRejected(id: number): CommunicationRecord | null {
  const existing = findCommunication(id);
  if (!existing) return null;
  db().prepare("update communications set status = 'rejected' where id = ?").run(id);
  return findCommunication(id);
}

export function pendingCommunications(limit = 100): CommunicationRecord[] {
  const rows = db()
    .prepare("select * from communications where status = 'pending' order by id desc limit ?")
    .all(limit) as unknown as CommRow[];
  return rows.map(toRecord);
}

export function communicationsForTicket(ticket: string, limit = 150): CommunicationRecord[] {
  const key = ticket.trim().toUpperCase();
  if (!key) return [];
  const rows = db()
    .prepare("select * from communications where upper(ticket) = ? order by id desc limit ?")
    .all(key, limit) as unknown as CommRow[];
  return rows.map(toRecord);
}

export function recentCommunications(opts: { ticket?: string; platform?: string; status?: string; limit?: number } = {}): CommunicationRecord[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (opts.ticket?.trim()) {
    clauses.push("upper(ticket) = ?");
    params.push(opts.ticket.trim().toUpperCase());
  }
  if (opts.platform?.trim()) {
    clauses.push("platform = ?");
    params.push(opts.platform.trim().toLowerCase());
  }
  if (opts.status?.trim()) {
    clauses.push("status = ?");
    params.push(opts.status.trim().toLowerCase());
  }
  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const limit = Math.max(1, Math.min(opts.limit ?? 150, 500));
  params.push(limit);
  const rows = db().prepare(`select * from communications ${where} order by id desc limit ?`).all(...params) as unknown as CommRow[];
  return rows.map(toRecord);
}
