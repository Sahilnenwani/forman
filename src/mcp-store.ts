import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { db } from "./db.js";
import { clearSecret, registerSecret } from "./log.js";
import { decryptText, encryptText, maskHint, vaultStatus } from "./vault.js";

export type McpTransport = "stdio" | "http" | "sse";

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

export const mcpServerInputSchema = z.object({
  name: z.string().trim().regex(NAME_RE, "use 1 to 48 letters, digits, hyphens, or underscores"),
  enabled: z.boolean().default(true),
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.string().trim().max(300).optional().default(""),
  args: z.array(z.string().max(400)).max(50).optional().default([]),
  url: z.string().trim().max(500).optional().default(""),
  secrets: z.record(z.string().trim().min(1).max(120), z.string().max(4000)).optional().default({}),
  removeSecrets: z.array(z.string().max(120)).max(50).optional().default([]),
});

export type McpServerInput = z.infer<typeof mcpServerInputSchema>;

export interface McpServerView {
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command: string;
  args: string[];
  url: string;
  secretKeys: { key: string; hint: string }[];
  updatedAt: string;
}

interface McpRow {
  name: string;
  enabled: number;
  transport: McpTransport;
  config_json: string;
  secrets_enc: string | null;
  updated_at: string;
}

interface StoredConfig {
  command?: string;
  args?: string[];
  url?: string;
  secretHints?: Record<string, string>;
}

function parseConfig(raw: string): StoredConfig {
  try {
    return JSON.parse(raw) as StoredConfig;
  } catch {
    return {};
  }
}

function decryptSecrets(enc: string | null, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!enc || !vaultStatus(env).ready) return {};
  const plain = decryptText(enc, env);
  if (!plain) return {};
  try {
    return JSON.parse(plain) as Record<string, string>;
  } catch {
    return {};
  }
}

function toView(row: McpRow): McpServerView {
  const cfg = parseConfig(row.config_json);
  const hints = cfg.secretHints ?? {};
  const secretKeys = Object.entries(hints)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, hint]) => ({ key, hint }));
  return {
    name: row.name,
    enabled: row.enabled === 1,
    transport: row.transport,
    command: cfg.command ?? "",
    args: cfg.args ?? [],
    url: cfg.url ?? "",
    secretKeys,
    updatedAt: row.updated_at,
  };
}

export function listMcpServers(): McpServerView[] {
  const rows = db().prepare("select * from mcp_servers order by name").all() as unknown as McpRow[];
  return rows.map(toView);
}

export function findMcpServer(name: string): McpServerView | null {
  const row = db().prepare("select * from mcp_servers where name = ?").get(name) as unknown as McpRow | undefined;
  return row ? toView(row) : null;
}

function validateTransportFields(input: McpServerInput): void {
  if (input.transport === "stdio") {
    if (!input.command) throw new Error("command is required for stdio MCP servers");
    return;
  }
  if (!/^https?:\/\/\S+$/i.test(input.url)) throw new Error("url must start with http:// or https://");
}

export function saveMcpServer(input: McpServerInput, env: NodeJS.ProcessEnv = process.env): McpServerView {
  validateTransportFields(input);
  const existing = db().prepare("select * from mcp_servers where name = ?").get(input.name) as unknown as McpRow | undefined;
  const mergedSecrets = existing ? decryptSecrets(existing.secrets_enc, env) : {};
  for (const key of input.removeSecrets) {
    delete mergedSecrets[key];
    clearSecret(`MCP_${input.name}_${key}`);
  }
  for (const [k, v] of Object.entries(input.secrets)) {
    const trimmed = v.trim();
    if (trimmed) mergedSecrets[k] = trimmed;
  }

  const secretKeys = Object.keys(mergedSecrets);
  const secretsEnc = secretKeys.length > 0 ? encryptText(JSON.stringify(mergedSecrets), env) : null;
  const secretHints: Record<string, string> = {};
  for (const [k, v] of Object.entries(mergedSecrets)) {
    secretHints[k] = maskHint(v, true);
    registerSecret(`MCP_${input.name}_${k}`, v);
  }

  const cfg: StoredConfig =
    input.transport === "stdio"
      ? { command: input.command, args: input.args, secretHints }
      : { url: input.url, secretHints };
  const now = new Date().toISOString();
  db()
    .prepare(
      "insert into mcp_servers (name, enabled, transport, config_json, secrets_enc, updated_at) values (?, ?, ?, ?, ?, ?) on conflict(name) do update set enabled = excluded.enabled, transport = excluded.transport, config_json = excluded.config_json, secrets_enc = excluded.secrets_enc, updated_at = excluded.updated_at",
    )
    .run(input.name, input.enabled ? 1 : 0, input.transport, JSON.stringify(cfg), secretsEnc, now);
  return findMcpServer(input.name)!;
}

export function toggleMcpServer(name: string, enabled: boolean): McpServerView | null {
  const res = db().prepare("update mcp_servers set enabled = ?, updated_at = ? where name = ?").run(enabled ? 1 : 0, new Date().toISOString(), name);
  if (Number(res.changes) === 0) return null;
  return findMcpServer(name);
}

export function deleteMcpServer(name: string): boolean {
  const existing = db().prepare("select config_json from mcp_servers where name = ?").get(name) as unknown as { config_json: string } | undefined;
  if (existing) {
    for (const key of Object.keys(parseConfig(existing.config_json).secretHints ?? {})) clearSecret(`MCP_${name}_${key}`);
  }
  const res = db().prepare("delete from mcp_servers where name = ?").run(name);
  return Number(res.changes) > 0;
}

function buildClaudeEntry(row: McpRow, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const cfg = parseConfig(row.config_json);
  const secrets = decryptSecrets(row.secrets_enc, env);
  if (row.transport === "stdio") {
    const entry: Record<string, unknown> = { type: "stdio", command: cfg.command ?? "", args: cfg.args ?? [] };
    if (Object.keys(secrets).length > 0) entry.env = secrets;
    return entry;
  }
  const entry: Record<string, unknown> = { type: row.transport, url: cfg.url ?? "" };
  if (Object.keys(secrets).length > 0) entry.headers = secrets;
  return entry;
}

export function hydrateMcpRedactions(env: NodeJS.ProcessEnv = process.env): void {
  if (!vaultStatus(env).ready) return;
  const rows = db().prepare("select name, secrets_enc from mcp_servers where secrets_enc is not null").all() as unknown as { name: string; secrets_enc: string }[];
  for (const row of rows) {
    for (const [k, v] of Object.entries(decryptSecrets(row.secrets_enc, env))) {
      registerSecret(`MCP_${row.name}_${k}`, v);
    }
  }
}

const MCP_TEMP_PREFIX = "foreman-mcp-";
const MCP_TEMP_MAX_AGE_MS = 24 * 60 * 60_000;

function isOwnLeftover(path: string, cutoffMs: number): boolean {
  const info = statSync(path, { throwIfNoEntry: false });
  return info !== undefined && info.uid === process.getuid?.() && info.mtimeMs < cutoffMs;
}

export function sweepMcpConfigFiles(nowMs = Date.now()): string[] {
  const leftovers = readdirSync(tmpdir())
    .filter((name) => name.startsWith(MCP_TEMP_PREFIX))
    .map((name) => join(tmpdir(), name))
    .filter((path) => isOwnLeftover(path, nowMs - MCP_TEMP_MAX_AGE_MS));
  for (const path of leftovers) rmSync(path, { recursive: true, force: true });
  return leftovers;
}

export async function withMcpConfigFile<T>(fn: (filePath: string | null) => Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  const rows = db().prepare("select * from mcp_servers where enabled = 1 order by name").all() as unknown as McpRow[];
  if (rows.length === 0) return fn(null);
  const mcpServers: Record<string, unknown> = {};
  for (const row of rows) mcpServers[row.name] = buildClaudeEntry(row, env);
  const dir = mkdtempSync(join(tmpdir(), MCP_TEMP_PREFIX));
  const file = join(dir, "mcp.json");
  try {
    writeFileSync(file, JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
    return await fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
