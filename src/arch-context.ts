import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { db } from "./db.js";
import { secretHits } from "./gates.js";

export const CONTEXT_FILE = "context.md";
export const CLEANUP_FILE = "cleanup.json";
export const MAX_CONTEXT_FILE_BYTES = 256 * 1024;
export const MAX_CONTEXT_TOTAL_BYTES = 640 * 1024;
const ALL_REPOS = "";
const MAX_NAME = 120;
const MAX_ITEMS = 60;

export class ContextRefused extends Error {}

export interface ContextFile {
  id: number;
  repo: string | null;
  name: string;
  bytes: number;
  addedAt: string;
}

export interface ContextFileText extends ContextFile {
  hash: string;
  content: string;
}

interface ContextRow {
  id: number;
  repo: string;
  name: string;
  content: string;
  bytes: number;
  hash: string;
  added_at: string;
}

const text = (max: number) => z.string().trim().transform((s) => s.slice(0, max));
const optionalText = (max: number) => text(max).catch("").default("");
const itemList = <T extends z.ZodTypeAny>(item: T) => z.array(item).transform((list) => list.slice(0, MAX_ITEMS)).default([]);

const cleanupSchema = z.object({
  files: itemList(z.object({ name: text(MAX_NAME), used: z.enum(["all", "part", "none"]).catch("part"), summary: optionalText(400) })),
  duplicates: itemList(z.object({ topic: text(300), sources: z.array(text(200)).default([]), kept: optionalText(400) })),
  conflicts: itemList(z.object({ claim: text(500), source: optionalText(200), correct: text(500), evidence: optionalText(300) })),
  unverified: itemList(z.object({ claim: text(500), source: optionalText(200), reason: optionalText(300) })),
});

export type CleanupReport = z.infer<typeof cleanupSchema>;

export interface SavedCleanup extends CleanupReport {
  repo: string;
  version: number;
  fileIds: number[];
  createdAt: string;
}

function toFile(row: ContextRow): ContextFileText {
  return { id: row.id, repo: row.repo || null, name: row.name, bytes: row.bytes, addedAt: row.added_at, hash: row.hash, content: row.content };
}

function scopeName(repo: string | null): string {
  return repo ?? "all repos";
}

function safeName(raw: string): string {
  const name = basename(raw.replaceAll("\\", "/")).replace(/[^\w. ()-]+/g, "_").trim().slice(0, MAX_NAME);
  if (!name || /^\.+$/.test(name)) throw new ContextRefused("the file needs a name");
  return name;
}

function secretLines(name: string, content: string): number[] {
  return content.split("\n").flatMap((line, i) => (secretHits([{ file: name, line: i + 1, text: line }]).length > 0 ? [i + 1] : []));
}

function checkContent(name: string, content: string): void {
  if (!content.trim()) throw new ContextRefused(`${name} is empty`);
  if (/[\u0000\uFFFD]/.test(content)) throw new ContextRefused(`${name} is not a plain text file. Save it as .md or .txt first`);
  if (Buffer.byteLength(content, "utf8") > MAX_CONTEXT_FILE_BYTES) throw new ContextRefused(`${name} is over ${MAX_CONTEXT_FILE_BYTES / 1024} KB. Split it into smaller files`);
  const lines = secretLines(name, content);
  if (lines.length > 0) throw new ContextRefused(`${name} holds what looks like a secret on line ${lines.slice(0, 5).join(", ")}. Remove it and upload again`);
}

function allRows(): ContextFileText[] {
  return (db().prepare("select * from arch_context_files order by id").all() as unknown as ContextRow[]).map(toFile);
}

function reaches(file: ContextFile, repo: string | null): boolean {
  return repo === null || file.repo === null || file.repo === repo;
}

function checkRoom(files: ContextFileText[], repo: string | null, bytes: number): void {
  const repos = repo === null ? [...new Set(files.map((f) => f.repo))] : [repo];
  for (const r of repos.length > 0 ? repos : [null]) {
    const used = files.filter((f) => f.repo === null || f.repo === r).reduce((sum, f) => sum + f.bytes, 0);
    if (used + bytes > MAX_CONTEXT_TOTAL_BYTES) throw new ContextRefused(`${scopeName(r)} would hold over ${MAX_CONTEXT_TOTAL_BYTES / 1024} KB of context. Remove a file first`);
  }
}

export function addContextFile(input: { repo: string | null; name: string; content: string }): { file: ContextFile; replaced: boolean } {
  const name = safeName(input.name);
  const content = input.content.replace(/^\uFEFF/, "");
  checkContent(name, content);
  const hash = createHash("sha256").update(content.replace(/\r\n/g, "\n").trim()).digest("hex");
  const files = allRows();
  const twin = files.find((f) => f.hash === hash && reaches(f, input.repo));
  if (twin) throw new ContextRefused(`${name} is an exact copy of ${twin.name}, already attached to ${scopeName(twin.repo)}`);
  const old = files.find((f) => f.name === name && f.repo === input.repo);
  const bytes = Buffer.byteLength(content, "utf8");
  checkRoom(files.filter((f) => f.id !== old?.id), input.repo, bytes);
  if (old) removeContextFile(old.id);
  const addedAt = new Date().toISOString();
  const res = db()
    .prepare("insert into arch_context_files (repo, name, content, bytes, hash, added_at) values (?, ?, ?, ?, ?, ?)")
    .run(input.repo ?? ALL_REPOS, name, content, bytes, hash, addedAt);
  return { file: { id: Number(res.lastInsertRowid), repo: input.repo, name, bytes, addedAt }, replaced: old !== undefined };
}

export function removeContextFile(id: number): boolean {
  return Number(db().prepare("delete from arch_context_files where id = ?").run(id).changes) > 0;
}

export function contextFilesFor(repo: string): ContextFileText[] {
  return allRows().filter((f) => reaches(f, repo));
}

function filesWithoutText(repo: string): ContextFile[] {
  const rows = db().prepare("select id, repo, name, bytes, added_at from arch_context_files where repo in (?, ?) order by id").all(repo, ALL_REPOS) as unknown as ContextRow[];
  return rows.map((r) => ({ id: r.id, repo: r.repo || null, name: r.name, bytes: r.bytes, addedAt: r.added_at }));
}

export function writeContextFiles(files: ContextFileText[], dir: string): string[] {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return files.map((f) => {
    const name = `${f.id}-${f.name}`;
    writeFileSync(join(dir, name), f.content);
    return name;
  });
}

export function parseCleanup(raw: string): CleanupReport | null {
  try {
    const parsed = cleanupSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveCleanup(repo: string, version: number, fileIds: number[], report: CleanupReport): void {
  const body = JSON.stringify(report, null, 1);
  if (secretLines(CLEANUP_FILE, body).length > 0) throw new Error("the cleanup report holds what looks like a secret, so it was not saved");
  db()
    .prepare(
      `insert into arch_cleanups (repo, version, file_ids, report, created_at) values (?, ?, ?, ?, ?)
       on conflict(repo) do update set version = excluded.version, file_ids = excluded.file_ids, report = excluded.report, created_at = excluded.created_at`,
    )
    .run(repo, version, JSON.stringify(fileIds), body, new Date().toISOString());
}

export function readCleanup(repo: string): SavedCleanup | null {
  const row = db().prepare("select * from arch_cleanups where repo = ?").get(repo) as
    | { repo: string; version: number; file_ids: string; report: string; created_at: string }
    | undefined;
  const report = row ? parseCleanup(row.report) : null;
  if (!row || !report) return null;
  return { ...report, repo, version: row.version, fileIds: JSON.parse(row.file_ids) as number[], createdAt: row.created_at };
}

export function contextOverview(repo: string) {
  const cleanup = readCleanup(repo);
  const used = new Set(cleanup?.fileIds ?? []);
  const files = filesWithoutText(repo).map((file) => ({ ...file, usedIn: used.has(file.id) ? (cleanup?.version ?? null) : null }));
  return { files, cleanup, waiting: files.filter((f) => f.usedIn === null).length, maxFileBytes: MAX_CONTEXT_FILE_BYTES, maxTotalBytes: MAX_CONTEXT_TOTAL_BYTES };
}
