import { db } from "./db.js";
import { redact } from "./log.js";

export type ChatRole = "user" | "assistant";
export type ChatMode = "ask" | "rework" | "staging";
export type ChatPending = "queued" | "working";

export interface ChatMessageMeta {
  model?: string;
  effort?: string;
  pr?: string | null;
  sha?: string | null;
  stagingCheckId?: number;
  stagingStatus?: string;
  targetUrl?: string;
  screenshots?: Array<{ file: string; caption: string }>;
  error?: string;
  pending?: ChatPending;
}

export interface ChatMessage {
  id: number;
  ticket: string;
  run: string | null;
  role: ChatRole;
  mode: ChatMode;
  text: string;
  meta: ChatMessageMeta;
  costUsd: number;
  at: string;
}

interface ChatRow {
  id: number;
  ticket: string;
  run: string | null;
  role: ChatRole;
  mode: ChatMode;
  text: string;
  meta_json: string;
  cost_usd: number;
  at: string;
}

function parseMeta(raw: string): ChatMessageMeta {
  try {
    return JSON.parse(raw) as ChatMessageMeta;
  } catch {
    return {};
  }
}

function toMessage(row: ChatRow): ChatMessage {
  return {
    id: row.id,
    ticket: row.ticket,
    run: row.run,
    role: row.role,
    mode: row.mode,
    text: row.text,
    meta: parseMeta(row.meta_json),
    costUsd: row.cost_usd,
    at: row.at,
  };
}

export function addChatMessage(input: {
  ticket: string;
  run?: string | null;
  role: ChatRole;
  mode: ChatMode;
  text: string;
  meta?: ChatMessageMeta;
  costUsd?: number;
}): ChatMessage {
  const now = new Date().toISOString();
  const res = db()
    .prepare("insert into chat_messages (ticket, run, role, mode, text, meta_json, cost_usd, at) values (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(input.ticket.toUpperCase(), input.run ?? null, input.role, input.mode, redact(input.text), redact(JSON.stringify(input.meta ?? {})), input.costUsd ?? 0, now);
  const row = db().prepare("select * from chat_messages where id = ?").get(Number(res.lastInsertRowid)) as unknown as ChatRow;
  return toMessage(row);
}

export function listChatMessages(ticket: string): ChatMessage[] {
  const rows = db()
    .prepare("select * from chat_messages where ticket = ? order by id asc limit 200")
    .all(ticket.toUpperCase()) as unknown as ChatRow[];
  return rows.map(toMessage);
}

export function setChatPending(id: number, pending: ChatPending | null): void {
  const row = db().prepare("select meta_json from chat_messages where id = ?").get(id) as unknown as Pick<ChatRow, "meta_json"> | undefined;
  if (!row) return;
  const { pending: _before, ...meta } = parseMeta(row.meta_json);
  const next: ChatMessageMeta = pending ? { ...meta, pending } : meta;
  db().prepare("update chat_messages set meta_json = ? where id = ?").run(JSON.stringify(next), id);
}

export function pendingChatMessages(): ChatMessage[] {
  const rows = db()
    .prepare("select * from chat_messages where role = 'user' and meta_json like '%\"pending\"%' order by id asc")
    .all() as unknown as ChatRow[];
  return rows.map(toMessage).filter((m) => m.meta.pending !== undefined);
}

export function chatCountByTicket(): Record<string, number> {
  const rows = db().prepare("select ticket, count(*) as n from chat_messages group by ticket").all() as unknown as Array<{ ticket: string; n: number }>;
  const out: Record<string, number> = {};
  for (const r of rows) out[r.ticket] = r.n;
  return out;
}
