import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { db, firstTime } from "./db.js";
import { log } from "./log.js";
import { statePath } from "./state.js";

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const GITHUB_BLOB_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i;
const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[?::1\]?|172\.(1[6-9]|2\d|3[01])\.)/i;

export const MAX_SKILL_BYTES = 128 * 1024;

export const skillInputSchema = z.object({
  name: z.string().trim().toLowerCase().regex(SKILL_NAME_RE, "use 1 to 64 lowercase letters, digits, hyphens, or underscores"),
  description: z.string().trim().min(1, "description is required").max(600),
  content: z.string().trim().min(1, "skill markdown content is required").max(MAX_SKILL_BYTES),
  enabled: z.boolean().default(false),
  scope: z.string().trim().min(1).max(120).default("global"),
  sourceUrl: z.string().trim().max(500).optional().default(""),
});

export type SkillInput = z.infer<typeof skillInputSchema>;

export interface SkillRecord {
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  scope: string;
  sourceUrl: string;
  updatedAt: string;
  sizeBytes: number;
}

interface SkillRow {
  name: string;
  description: string;
  content: string;
  enabled: number;
  scope: string;
  source_url: string;
  updated_at: string;
}

export function skillsDir(): string {
  return statePath("skills");
}

function toRecord(row: SkillRow): SkillRecord {
  return {
    name: row.name,
    description: row.description,
    content: row.content,
    enabled: row.enabled === 1,
    scope: row.scope || "global",
    sourceUrl: row.source_url || "",
    updatedAt: row.updated_at,
    sizeBytes: Buffer.byteLength(row.content, "utf8"),
  };
}

export function listSkills(): SkillRecord[] {
  const rows = db().prepare("select * from skills order by name").all() as unknown as SkillRow[];
  return rows.map(toRecord);
}

export function findSkill(name: string): SkillRecord | null {
  const row = db().prepare("select * from skills where name = ?").get(name.trim().toLowerCase()) as unknown as SkillRow | undefined;
  return row ? toRecord(row) : null;
}

export function syncSkillFiles(): string | null {
  const dir = skillsDir();
  const enabled = listSkills().filter((s) => s.enabled);
  if (enabled.length === 0) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    return null;
  }
  mkdirSync(dir, { recursive: true });
  const wanted = new Set(enabled.map((s) => s.name));
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!wanted.has(entry.name)) rmSync(join(dir, entry.name), { recursive: true, force: true });
  }
  for (const skill of enabled) {
    const sub = join(dir, skill.name);
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "SKILL.md"), skill.content);
  }
  return dir;
}

export function saveSkill(input: SkillInput): SkillRecord {
  const now = new Date().toISOString();
  db()
    .prepare(
      "insert into skills (name, description, content, enabled, scope, source_url, updated_at) values (?, ?, ?, ?, ?, ?, ?) on conflict(name) do update set description = excluded.description, content = excluded.content, enabled = excluded.enabled, scope = excluded.scope, source_url = excluded.source_url, updated_at = excluded.updated_at",
    )
    .run(input.name, input.description, input.content, input.enabled ? 1 : 0, input.scope || "global", input.sourceUrl || "", now);
  syncSkillFiles();
  return findSkill(input.name)!;
}

export function toggleSkill(name: string, enabled: boolean): SkillRecord | null {
  const normalized = name.trim().toLowerCase();
  const res = db().prepare("update skills set enabled = ?, updated_at = ? where name = ?").run(enabled ? 1 : 0, new Date().toISOString(), normalized);
  if (Number(res.changes) === 0) return null;
  syncSkillFiles();
  return findSkill(normalized);
}

export function deleteSkill(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  const res = db().prepare("delete from skills where name = ?").run(normalized);
  if (Number(res.changes) === 0) return false;
  syncSkillFiles();
  return true;
}

function matchesRepos(scope: string, repos: string[]): boolean {
  if (!scope || scope === "global") return true;
  const target = scope.toLowerCase();
  return repos.some((r) => r.toLowerCase() === target);
}

export function enabledSkillsForRepos(repos: string[]): SkillRecord[] {
  return listSkills().filter((s) => s.enabled && matchesRepos(s.scope, repos));
}

export function skillsCatalogText(repos: string[]): string {
  const active = enabledSkillsForRepos(repos).sort((a, b) => Number(b.name === "build-and-review") - Number(a.name === "build-and-review") || a.name.localeCompare(b.name));
  if (active.length === 0) return "";
  const dir = syncSkillFiles() ?? skillsDir();
  const lines = active.map((s) => {
    const tag = s.name === "build-and-review" ? " **[PRIMARY PLAYBOOK — read first]**" : "";
    return `- \`${s.name}\` (\`${join(dir, s.name, "SKILL.md")}\`)${tag}: ${s.description}`;
  });
  return [
    "## Available skills",
    "",
    "Read the primary playbook first and any other skill whose description matches your task before editing code. Skip skills that do not apply.",
    "",
    ...lines,
  ].join("\n");
}

function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function nameFromUrl(url: string): string {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const last = parts.at(-1) ?? "";
    if (/^skill\.md$/i.test(last) && parts.length >= 2) return sanitizeSlug(parts.at(-2) ?? "");
    return sanitizeSlug(last.replace(/\.md$/i, ""));
  } catch {
    return "";
  }
}

export function parseSkillMarkdown(raw: string, fallbackName = ""): { name: string; description: string; content: string } {
  const trimmed = raw.trim();
  let name = sanitizeSlug(fallbackName);
  let description = "";
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(trimmed);
  if (fm?.[1]) {
    try {
      const parsed = parseYaml(fm[1]) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.name === "string" && parsed.name.trim()) name = sanitizeSlug(parsed.name);
        if (typeof parsed.description === "string" && parsed.description.trim()) description = parsed.description.trim().replace(/\s+/g, " ");
      }
    } catch {
      description = "";
    }
  }
  if (!description) {
    const body = fm ? trimmed.slice(fm[0].length) : trimmed;
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find((l) => l.length > 0);
    description = (firstLine ?? "Imported skill").slice(0, 240);
  }
  return { name, description: description.slice(0, 600), content: trimmed };
}

export function normalizeSkillUrl(input: string): string {
  const raw = input.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Enter a valid https:// URL to a SKILL.md file");
  }
  if (parsed.protocol !== "https:") throw new Error("Only https:// skill URLs are allowed");
  if (PRIVATE_HOST_RE.test(parsed.hostname)) throw new Error("Local or private network URLs are not allowed");
  const gh = GITHUB_BLOB_RE.exec(raw);
  if (gh) return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}/${gh[4]}`;
  return raw;
}

async function readCapped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_SKILL_BYTES) throw new Error(`Skill file exceeds ${Math.round(MAX_SKILL_BYTES / 1024)} KB limit`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function fetchSkillFromUrl(inputUrl: string): Promise<{ name: string; description: string; content: string; sourceUrl: string }> {
  const fetchUrl = normalizeSkillUrl(inputUrl);
  const res = await fetch(fetchUrl, {
    headers: { Accept: "text/plain, text/markdown, */*" },
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`Could not fetch skill (${res.status} ${res.statusText})`);
  const text = await readCapped(res);
  if (!text.trim()) throw new Error("Fetched skill file is empty");
  const parsed = parseSkillMarkdown(text, nameFromUrl(inputUrl));
  return { ...parsed, sourceUrl: inputUrl.trim() };
}

const DEFAULT_ENABLED_SKILLS = new Set(["build-and-review", "diagnosing-bugs", "resolving-merge-conflicts", "codebase-design"]);

function readSeededSet(marker: string): Set<string> {
  if (!existsSync(marker)) return new Set();
  const raw = readFileSync(marker, "utf8").trim();
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return new Set(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return new Set(["diagnosing-bugs", "resolving-merge-conflicts", "codebase-design", "code-review", "research"]);
  }
  return new Set();
}

interface BundledSkill {
  name: string;
  description: string;
  content: string;
  hash: string;
}

interface SeededRow {
  content: string;
  seed_hash: string;
}

function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readBundledSkills(bundledDir: string): BundledSkill[] {
  const found: BundledSkill[] = [];
  for (const entry of readdirSync(bundledDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(bundledDir, entry.name, "SKILL.md");
    if (!existsSync(file)) continue;
    const parsed = parseSkillMarkdown(readFileSync(file, "utf8"), entry.name);
    if (!SKILL_NAME_RE.test(parsed.name)) continue;
    found.push({ ...parsed, hash: contentHash(parsed.content) });
  }
  return found;
}

function insertBundledSkill(skill: BundledSkill, now: string): boolean {
  const enabled = DEFAULT_ENABLED_SKILLS.has(skill.name) ? 1 : 0;
  const res = db()
    .prepare("insert or ignore into skills (name, description, content, enabled, scope, source_url, updated_at, seed_hash) values (?, ?, ?, ?, 'global', '', ?, ?)")
    .run(skill.name, skill.description, skill.content, enabled, now, skill.hash);
  return Number(res.changes) > 0;
}

function storeSeedHash(name: string, hash: string): void {
  db().prepare("update skills set seed_hash = ? where name = ?").run(hash, name);
}

function overwriteSeededSkill(skill: BundledSkill, now: string): void {
  db()
    .prepare("update skills set description = ?, content = ?, seed_hash = ?, updated_at = ? where name = ?")
    .run(skill.description, skill.content, skill.hash, now, skill.name);
  log("skill_reseeded", { skill: skill.name });
}

function keepEditedSkill(skill: BundledSkill, reason: string): void {
  if (!firstTime(`skill-seed-kept:${skill.name}:${skill.hash}`)) return;
  log("skill_seed_kept_dashboard_edit", { skill: skill.name, reason });
}

function refreshLegacySkill(skill: BundledSkill, row: SeededRow): void {
  if (row.content === skill.content) storeSeedHash(skill.name, skill.hash);
  else keepEditedSkill(skill, "no seed hash stored and the body differs from the bundled file");
}

function refreshSeededSkill(skill: BundledSkill, now: string): void {
  const row = db().prepare("select content, seed_hash from skills where name = ?").get(skill.name) as SeededRow | undefined;
  if (!row) return;
  if (!row.seed_hash) return refreshLegacySkill(skill, row);
  if (row.seed_hash === skill.hash) return;
  if (contentHash(row.content) === row.seed_hash) overwriteSeededSkill(skill, now);
  else keepEditedSkill(skill, "edited on the dashboard");
}

export function seedBundledSkills(bundledDir: string): number {
  const marker = statePath("skills.seeded");
  if (!existsSync(bundledDir)) {
    syncSkillFiles();
    return 0;
  }
  const alreadySeeded = readSeededSet(marker);
  let added = 0;
  const now = new Date().toISOString();
  for (const skill of readBundledSkills(bundledDir)) {
    if (alreadySeeded.has(skill.name)) {
      refreshSeededSkill(skill, now);
      continue;
    }
    alreadySeeded.add(skill.name);
    if (insertBundledSkill(skill, now)) added += 1;
  }
  writeFileSync(marker, JSON.stringify([...alreadySeeded].sort(), null, 2));
  syncSkillFiles();
  return added;
}
