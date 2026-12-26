import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { db } from "./db.js";
import { clearSecret, registerSecret } from "./log.js";
import { CLASSIC_TOKEN_PAGE, LINEAR_KEY_PAGE } from "./onboarding/links.js";

export type SecretGroup = "integrations" | "models" | "notifications" | "staging" | "custom" | "dashboard";

export interface SecretSpec {
  key: string;
  label: string;
  group: SecretGroup;
  description: string;
  secret: boolean;
  page?: string;
  multiline?: boolean;
  custom?: boolean;
}

export const VAULT_SPECS: SecretSpec[] = [
  { key: "LINEAR_API_KEY", label: "Linear API key", group: "integrations", description: "Reads tickets, statuses, and posts comments in Linear.", secret: true, page: LINEAR_KEY_PAGE },
  { key: "GITHUB_TOKEN", label: "GitHub token", group: "integrations", description: "Clones repos, pushes branches, opens PRs, and reads CI/reviews.", secret: true, page: CLASSIC_TOKEN_PAGE },
  { key: "CLAUDE_CODE_OAUTH_TOKEN", label: "Claude Code OAuth token", group: "models", description: "Authenticates Claude Code on your Claude plan.", secret: true },
  { key: "ANTHROPIC_API_KEY", label: "Anthropic API key", group: "models", description: "Optional API-key billing for Claude Code and Supervisor.", secret: true },
  { key: "OPENAI_API_KEY", label: "OpenAI API key", group: "models", description: "Authenticates Codex CLI when using Codex.", secret: true },
  { key: "GEMINI_API_KEY", label: "Gemini API key", group: "models", description: "Authenticates Gemini CLI for cross-review.", secret: true },
  { key: "SLACK_WEBHOOK_URL", label: "Slack webhook URL", group: "notifications", description: "Sends Foreman alerts and PR notices to Slack.", secret: true },
  { key: "SMTP_URL", label: "SMTP URL", group: "notifications", description: "SMTP connection string for email notifications.", secret: true },
  { key: "EMAIL_FROM", label: "Email from", group: "notifications", description: "Sender address for email alerts.", secret: false },
  { key: "EMAIL_TO", label: "Email to", group: "notifications", description: "Recipient address for email alerts.", secret: false },
  { key: "STAGING_BASE_URL", label: "Staging base URL", group: "staging", description: "Optional override for the deployed staging frontend URL (otherwise uses the repo's configured baseUrl).", secret: false },
  { key: "STAGING_DOTENV", label: "Staging .env file", group: "staging", description: "Paste KEY=VALUE lines (API URLs, feature flags, extra test accounts, etc.) injected during staging verification.", secret: true, multiline: true },
  { key: "E2E_USER_EMAIL", label: "Primary E2E email", group: "staging", description: "Default test account email used by Playwright staging verification (or define it in Staging .env / Custom variables).", secret: false },
  { key: "E2E_USER_PASSWORD", label: "Primary E2E password", group: "staging", description: "Default test account password used by Playwright staging verification.", secret: true },
  { key: "DASHBOARD_TOKEN", label: "Dashboard unlock token", group: "dashboard", description: "Optional separate unlock token; defaults to FOREMAN_DB_KEY if unset.", secret: true },
];

const SPEC_MAP = new Map(VAULT_SPECS.map((s) => [s.key, s]));
const CUSTOM_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const RESERVED_CUSTOM_KEYS = new Set(["PATH", "HOME", "USER", "SHELL", "PWD", "ENV", "BASH_ENV", "PYTHONPATH", "NODE_PATH", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED"]);
const RESERVED_PREFIXES = /^(FOREMAN|LD|DYLD|GIT)_/;
const VAULT_SALT = "foreman-vault-v1";
const PREFIX = "v1:";

export function isValidCustomKey(key: string): boolean {
  return CUSTOM_KEY_PATTERN.test(key) && !RESERVED_CUSTOM_KEYS.has(key) && !RESERVED_PREFIXES.test(key);
}

function specFor(key: string): SecretSpec | null {
  const builtin = SPEC_MAP.get(key);
  if (builtin) return builtin;
  if (!isValidCustomKey(key)) return null;
  return {
    key,
    label: key,
    group: "custom",
    description: "Custom encrypted environment variable injected into staging verification.",
    secret: true,
    custom: true,
  };
}

export class VaultError extends Error {}

let cachedMaster: { raw: string; key: Buffer } | null = null;
let version = 0;

export function vaultVersion(): number {
  return version;
}

function masterSecret(env: NodeJS.ProcessEnv = process.env): { raw: string; source: "FOREMAN_DB_KEY" | "DASHBOARD_TOKEN" } | null {
  const dbKey = env.FOREMAN_DB_KEY?.trim();
  if (dbKey) return { raw: dbKey, source: "FOREMAN_DB_KEY" };
  const dash = env.DASHBOARD_TOKEN?.trim();
  if (dash) return { raw: dash, source: "DASHBOARD_TOKEN" };
  return null;
}

export function vaultStatus(env: NodeJS.ProcessEnv = process.env): { ready: boolean; keySource: "FOREMAN_DB_KEY" | "DASHBOARD_TOKEN" | null } {
  const m = masterSecret(env);
  return { ready: m !== null, keySource: m?.source ?? null };
}

function derivedKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const m = masterSecret(env);
  if (!m) throw new VaultError("Set FOREMAN_DB_KEY in .env to enable the encrypted vault");
  if (cachedMaster && cachedMaster.raw === m.raw) return cachedMaster.key;
  const key = scryptSync(m.raw, VAULT_SALT, 32);
  cachedMaster = { raw: m.raw, key };
  return key;
}

export function encryptText(plain: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = derivedKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptText(blob: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!blob.startsWith(PREFIX)) return null;
  const parts = blob.slice(PREFIX.length).split(":");
  if (parts.length !== 3) return null;
  try {
    const key = derivedKey(env);
    const iv = Buffer.from(parts[0]!, "base64");
    const tag = Buffer.from(parts[1]!, "base64");
    const enc = Buffer.from(parts[2]!, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function maskHint(value: string, isSecret = true): string {
  if (!value) return "";
  if (!isSecret) return value.length > 48 ? `${value.slice(0, 45)}...` : value;
  if (value.length >= 10) return `••••${value.slice(-4)}`;
  return "••••";
}

interface SecretRow {
  key: string;
  value_enc: string;
  hint: string;
  updated_at: string;
}

function readRow(key: string): SecretRow | undefined {
  return db().prepare("select key, value_enc, hint, updated_at from secrets where key = ?").get(key) as unknown as SecretRow | undefined;
}

export function getSecret(key: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (masterSecret(env)) {
    const row = readRow(key);
    if (row) {
      const value = decryptText(row.value_enc, env);
      if (value !== null) {
        const spec = SPEC_MAP.get(key);
        if (spec?.secret !== false && !spec?.multiline) registerSecret(key, value);
        return value;
      }
    }
  }
  const fromEnv = env[key];
  return fromEnv && fromEnv.length > 0 ? fromEnv : null;
}

export function setSecret(key: string, value: string, env: NodeJS.ProcessEnv = process.env): void {
  const normalized = key.trim();
  const spec = specFor(normalized);
  if (!spec) throw new VaultError(`invalid key "${key}", use uppercase letters, numbers, and underscores (e.g. MY_STAGING_VAR)`);
  const trimmed = value.trim();
  if (!trimmed) throw new VaultError(`value for ${normalized} cannot be empty`);
  const enc = encryptText(trimmed, env);
  const hint = maskHint(trimmed, spec.secret);
  const now = new Date().toISOString();
  db()
    .prepare("insert into secrets (key, value_enc, hint, updated_at) values (?, ?, ?, ?) on conflict(key) do update set value_enc = excluded.value_enc, hint = excluded.hint, updated_at = excluded.updated_at")
    .run(normalized, enc, hint, now);
  if (spec.secret && !spec.multiline) registerSecret(normalized, trimmed);
  version += 1;
}

export function deleteSecret(key: string): void {
  const normalized = key.trim();
  if (!specFor(normalized)) throw new VaultError(`invalid key: ${key}`);
  db().prepare("delete from secrets where key = ?").run(normalized);
  clearSecret(normalized);
  version += 1;
}

export function getCustomSecrets(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!masterSecret(env)) return {};
  const rows = db().prepare("select key, value_enc from secrets").all() as unknown as { key: string; value_enc: string }[];
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (SPEC_MAP.has(row.key) || !isValidCustomKey(row.key)) continue;
    const val = decryptText(row.value_enc, env);
    if (val) {
      registerSecret(row.key, val);
      out[row.key] = val;
    }
  }
  return out;
}

export interface SecretStatus {
  key: string;
  label: string;
  group: SecretGroup;
  description: string;
  secret: boolean;
  page?: string;
  multiline?: boolean;
  set: boolean;
  source: "vault" | "env" | "none";
  hint: string;
  updatedAt: string | null;
  envPresent: boolean;
  locked: boolean;
}

function rowStatus(spec: SecretSpec, row: SecretRow | undefined, envVal: string, hasMaster: boolean, env: NodeJS.ProcessEnv): SecretStatus {
  const envPresent = envVal.length > 0;
  if (!row) {
    return { ...spec, set: envPresent, source: envPresent ? "env" : "none", hint: envPresent ? maskHint(envVal, spec.secret) : "", updatedAt: null, envPresent, locked: false };
  }
  const readable = hasMaster && decryptText(row.value_enc, env) !== null;
  if (readable) {
    return { ...spec, set: true, source: "vault", hint: row.hint, updatedAt: row.updated_at, envPresent, locked: false };
  }
  return {
    ...spec,
    set: envPresent,
    source: envPresent ? "env" : "none",
    hint: envPresent ? maskHint(envVal, spec.secret) : row.hint,
    updatedAt: row.updated_at,
    envPresent,
    locked: true,
  };
}

export function listSecretStatus(env: NodeJS.ProcessEnv = process.env): SecretStatus[] {
  const rows = db().prepare("select key, value_enc, hint, updated_at from secrets").all() as unknown as SecretRow[];
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const hasMaster = masterSecret(env) !== null;
  const builtIn = VAULT_SPECS.map((spec) => rowStatus(spec, byKey.get(spec.key), env[spec.key] ?? "", hasMaster, env));
  const custom = rows
    .filter((r) => !SPEC_MAP.has(r.key) && isValidCustomKey(r.key))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((r) => rowStatus(specFor(r.key)!, r, env[r.key] ?? "", hasMaster, env));
  return [...builtIn, ...custom];
}

export function importEnvSecrets(overwrite = false, env: NodeJS.ProcessEnv = process.env): { imported: string[]; skipped: string[] } {
  derivedKey(env);
  const imported: string[] = [];
  const skipped: string[] = [];
  for (const spec of VAULT_SPECS) {
    const val = env[spec.key]?.trim();
    if (!val) continue;
    if (!overwrite && readRow(spec.key)) {
      skipped.push(spec.key);
      continue;
    }
    setSecret(spec.key, val, env);
    imported.push(spec.key);
  }
  return { imported, skipped };
}

export function hydrateVaultRedactions(env: NodeJS.ProcessEnv = process.env): void {
  if (!masterSecret(env)) return;
  const rows = db().prepare("select key, value_enc from secrets").all() as unknown as { key: string; value_enc: string }[];
  for (const row of rows) {
    const spec = specFor(row.key);
    if (!spec?.secret || spec.multiline) continue;
    const val = decryptText(row.value_enc, env);
    if (val) registerSecret(row.key, val);
  }
}
