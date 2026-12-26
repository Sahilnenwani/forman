import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { buildDiagramFromArchitecture, isV2ArchDiagram, renderArchDiagramSvg } from "./arch-diagram.js";
import { db } from "./db.js";
import { secretHits } from "./gates.js";

export const SUGGESTION_CATEGORIES = [
  "architecture",
  "database",
  "patterns",
  "naming",
  "complexity",
  "conditions",
  "testing",
  "security",
] as const;

export type SuggestionCategory = (typeof SUGGESTION_CATEGORIES)[number];
export type SuggestionSeverity = "high" | "medium" | "low";
export type SuggestionStatus = "open" | "accepted" | "dismissed";

export const MAX_SVG_BYTES = 140 * 1024;
const MAX_SUGGESTIONS = 25;

export const suggestionItemSchema = z.object({
  category: z.enum(SUGGESTION_CATEGORIES).catch("architecture"),
  severity: z.enum(["high", "medium", "low"]).catch("medium"),
  title: z.string().trim().min(1).max(200),
  currentState: z.string().trim().max(800).optional().default(""),
  recommendation: z.string().trim().min(1).max(1200),
  files: z.array(z.string().trim().min(1).max(200)).max(15).optional().default([]),
});

export type SuggestionInput = z.infer<typeof suggestionItemSchema>;

export interface RepoSuggestion {
  id: number;
  repo: string;
  category: SuggestionCategory;
  severity: SuggestionSeverity;
  title: string;
  currentState: string;
  recommendation: string;
  files: string[];
  status: SuggestionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface RepoArchitecture {
  repo: string;
  github: string;
  sha: string;
  base: string;
  version: number;
  overview: string;
  architectureMd: string;
  databaseMd: string;
  patternsMd: string;
  hasDiagram: boolean;
  diagramSvg: string;
  areas: Record<string, string>;
  builtAt: string;
  updatedAt: string;
  suggestions: RepoSuggestion[];
}

export interface RepoArchitectureSummary {
  repo: string;
  github: string;
  sha: string;
  base: string;
  version: number;
  hasDiagram: boolean;
  builtAt: string;
  updatedAt: string;
  openSuggestions: number;
  acceptedSuggestions: number;
}

interface ArchRow {
  repo: string;
  github: string;
  sha: string;
  base: string;
  version: number;
  overview: string;
  architecture_md: string;
  database_md: string;
  patterns_md: string;
  diagram_svg: string;
  areas_json: string;
  built_at: string;
  updated_at: string;
}

interface SuggestionRow {
  id: number;
  repo: string;
  category: string;
  severity: string;
  title: string;
  current_state: string;
  recommendation: string;
  files_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export function sanitizeSvg(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_SVG_BYTES) return "";
  const start = trimmed.search(/<svg[\s>]/i);
  const end = trimmed.toLowerCase().lastIndexOf("</svg>");
  if (start < 0 || end <= start) return "";
  let svg = trimmed.slice(start, end + 6);
  svg = svg
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<(iframe|object|embed|link|meta)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(iframe|object|embed|link|meta)[^>]*\/?>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:xlink:)?href\s*=\s*(?:"(?!#)[^"]*"|'(?!#)[^']*')/gi, "")
    .replace(/javascript:/gi, "");
  const lines = svg.split("\n").map((text, i) => ({ file: "diagram.svg", line: i + 1, text }));
  if (secretHits(lines).length > 0) throw new Error("diagram.svg holds what looks like a secret, so the architecture was not saved");
  return svg;
}

export function parseSuggestionsJson(raw: string): SuggestionInput[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const lines = trimmed.split("\n").map((text, i) => ({ file: "suggestions.json", line: i + 1, text }));
  if (secretHits(lines).length > 0) throw new Error("suggestions.json holds what looks like a secret, so the architecture was not saved");
  try {
    const data: unknown = JSON.parse(trimmed);
    const list = Array.isArray(data) ? data : (data as { suggestions?: unknown })?.suggestions;
    if (!Array.isArray(list)) return [];
    const parsed: SuggestionInput[] = [];
    for (const item of list.slice(0, MAX_SUGGESTIONS)) {
      const res = suggestionItemSchema.safeParse(item);
      if (res.success) parsed.push(res.data);
    }
    return parsed;
  } catch {
    return [];
  }
}

function parseAreas(raw: string): Record<string, string> {
  try {
    const val = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(val)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function parseFiles(raw: string): string[] {
  try {
    const val = JSON.parse(raw) as unknown;
    return Array.isArray(val) ? val.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function toSuggestion(row: SuggestionRow): RepoSuggestion {
  return {
    id: row.id,
    repo: row.repo,
    category: (SUGGESTION_CATEGORIES.includes(row.category as SuggestionCategory) ? row.category : "architecture") as SuggestionCategory,
    severity: (row.severity === "high" || row.severity === "low" ? row.severity : "medium") as SuggestionSeverity,
    title: row.title,
    currentState: row.current_state,
    recommendation: row.recommendation,
    files: parseFiles(row.files_json),
    status: (row.status === "accepted" || row.status === "dismissed" ? row.status : "open") as SuggestionStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listRepoSuggestions(repo: string): RepoSuggestion[] {
  const rows = db()
    .prepare("select * from repo_arch_suggestions where repo = ? order by case status when 'open' then 0 when 'accepted' then 1 else 2 end, case severity when 'high' then 0 when 'medium' then 1 else 2 end, id desc")
    .all(repo) as unknown as SuggestionRow[];
  return rows.map(toSuggestion);
}

function suggestionKey(category: string, title: string): string {
  return `${category.toLowerCase()}::${title.trim().toLowerCase().replace(/\s+/g, " ")}`;
}

function mergeSuggestions(repo: string, incoming: SuggestionInput[], now: string): void {
  if (incoming.length === 0) return;
  const existing = db()
    .prepare("select id, category, title, status from repo_arch_suggestions where repo = ?")
    .all(repo) as unknown as { id: number; category: string; title: string; status: string }[];
  const byKey = new Map(existing.map((e) => [suggestionKey(e.category, e.title), e]));

  for (const item of incoming) {
    const key = suggestionKey(item.category, item.title);
    const prev = byKey.get(key);
    if (prev) {
      if (prev.status === "open") {
        db()
          .prepare("update repo_arch_suggestions set severity = ?, current_state = ?, recommendation = ?, files_json = ?, updated_at = ? where id = ?")
          .run(item.severity, item.currentState, item.recommendation, JSON.stringify(item.files), now, prev.id);
      }
      continue;
    }
    db()
      .prepare(
        "insert into repo_arch_suggestions (repo, category, severity, title, current_state, recommendation, files_json, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)",
      )
      .run(repo, item.category, item.severity, item.title, item.currentState, item.recommendation, JSON.stringify(item.files), now, now);
  }
}

export interface SaveArchitectureInput {
  repo: string;
  github: string;
  sha: string;
  base: string;
  overview: string;
  architectureMd?: string;
  databaseMd?: string;
  patternsMd?: string;
  diagramSvg?: string;
  areas?: Record<string, string>;
  suggestions?: SuggestionInput[];
  builtAt?: string;
}

export function saveRepoArchitecture(input: SaveArchitectureInput): RepoArchitecture {
  const existing = db().prepare("select version, diagram_svg, built_at from repo_architectures where repo = ?").get(input.repo) as
    | { version: number; diagram_svg: string; built_at: string }
    | undefined;
  const now = new Date().toISOString();
  const version = existing ? existing.version + 1 : 1;
  const builtAt = input.builtAt ?? now;
  const diagramSvg = input.diagramSvg && input.diagramSvg.length > 0 ? input.diagramSvg : existing?.diagram_svg ?? "";

  db()
    .prepare(
      `insert into repo_architectures
        (repo, github, sha, base, version, overview, architecture_md, database_md, patterns_md, diagram_svg, areas_json, built_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(repo) do update set
        github = excluded.github,
        sha = excluded.sha,
        base = excluded.base,
        version = excluded.version,
        overview = excluded.overview,
        architecture_md = excluded.architecture_md,
        database_md = excluded.database_md,
        patterns_md = excluded.patterns_md,
        diagram_svg = excluded.diagram_svg,
        areas_json = excluded.areas_json,
        built_at = excluded.built_at,
        updated_at = excluded.updated_at`,
    )
    .run(
      input.repo,
      input.github,
      input.sha,
      input.base,
      version,
      input.overview,
      input.architectureMd ?? "",
      input.databaseMd ?? "",
      input.patternsMd ?? "",
      diagramSvg,
      JSON.stringify(input.areas ?? {}),
      builtAt,
      now,
    );

  if (input.suggestions) mergeSuggestions(input.repo, input.suggestions, now);
  return getRepoArchitecture(input.repo)!;
}

export function getRepoArchitecture(repo: string): RepoArchitecture | null {
  const row = db().prepare("select * from repo_architectures where repo = ?").get(repo) as unknown as ArchRow | undefined;
  if (!row) return null;
  return {
    repo: row.repo,
    github: row.github,
    sha: row.sha,
    base: row.base,
    version: row.version,
    overview: row.overview,
    architectureMd: row.architecture_md,
    databaseMd: row.database_md,
    patternsMd: row.patterns_md,
    hasDiagram: row.diagram_svg.length > 0 || row.overview.length > 0 || row.architecture_md.length > 0,
    diagramSvg: row.diagram_svg,
    areas: parseAreas(row.areas_json),
    builtAt: row.built_at,
    updatedAt: row.updated_at,
    suggestions: listRepoSuggestions(row.repo),
  };
}

export function getRepoDiagramSvg(repo: string): string | null {
  const arch = getRepoArchitecture(repo);
  if (!arch) return null;
  if (isV2ArchDiagram(arch.diagramSvg)) return arch.diagramSvg;
  const generated = sanitizeSvg(renderArchDiagramSvg(buildDiagramFromArchitecture(arch)));
  if (!generated) return arch.diagramSvg || null;
  db().prepare("update repo_architectures set diagram_svg = ? where repo = ?").run(generated, repo);
  return generated;
}

export function listRepoArchitectures(): RepoArchitectureSummary[] {
  const rows = db()
    .prepare("select repo, github, sha, base, version, length(diagram_svg) as svg_len, built_at, updated_at from repo_architectures order by repo")
    .all() as unknown as { repo: string; github: string; sha: string; base: string; version: number; svg_len: number; built_at: string; updated_at: string }[];
  const counts = db()
    .prepare("select repo, status, count(*) as n from repo_arch_suggestions group by repo, status")
    .all() as unknown as { repo: string; status: string; n: number }[];
  const countMap = new Map<string, { open: number; accepted: number }>();
  for (const c of counts) {
    const entry = countMap.get(c.repo) ?? { open: 0, accepted: 0 };
    if (c.status === "open") entry.open = c.n;
    if (c.status === "accepted") entry.accepted = c.n;
    countMap.set(c.repo, entry);
  }
  return rows.map((r) => {
    const c = countMap.get(r.repo) ?? { open: 0, accepted: 0 };
    return {
      repo: r.repo,
      github: r.github,
      sha: r.sha,
      base: r.base,
      version: r.version,
      hasDiagram: r.svg_len > 0,
      builtAt: r.built_at,
      updatedAt: r.updated_at,
      openSuggestions: c.open,
      acceptedSuggestions: c.accepted,
    };
  });
}

export function findSuggestion(id: number): RepoSuggestion | null {
  const row = db().prepare("select * from repo_arch_suggestions where id = ?").get(id) as unknown as SuggestionRow | undefined;
  return row ? toSuggestion(row) : null;
}

export function setSuggestionStatus(id: number, status: SuggestionStatus): RepoSuggestion | null {
  const res = db()
    .prepare("update repo_arch_suggestions set status = ?, updated_at = ? where id = ?")
    .run(status, new Date().toISOString(), id);
  if (Number(res.changes) === 0) return null;
  return findSuggestion(id);
}

export function adoptedSuggestionsText(repo: string): string {
  const accepted = listRepoSuggestions(repo).filter((s) => s.status === "accepted");
  if (accepted.length === 0) return "";
  const lines = accepted.map((s) => `- [${s.category}] ${s.title}: ${s.recommendation}`);
  return `### Adopted architecture improvements for ${repo}\nFollow these user-approved improvements whenever you touch the relevant area:\n${lines.join("\n")}`;
}

export function hydrateArchitectureFromDisk(repo: string, github: string, dir: string): RepoArchitecture | null {
  const existing = getRepoArchitecture(repo);
  if (existing) return existing;
  const readmePath = join(dir, "README.md");
  const metaPath = join(dir, "map.json");
  if (!existsSync(readmePath) || !existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { sha?: string; base?: string; builtAt?: string };
    if (!meta.sha) return null;
    const readOpt = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
    const core = new Set(["README.md", "architecture.md", "database.md", "patterns.md"]);
    const areas: Record<string, string> = {};
    for (const file of readdirSync(dir)) {
      if (file.endsWith(".md") && !core.has(file)) areas[file] = readOpt(file);
    }
    const svgRaw = readOpt("diagram.svg");
    const suggestionsRaw = readOpt("suggestions.json");
    return saveRepoArchitecture({
      repo,
      github,
      sha: meta.sha,
      base: meta.base ?? "main",
      overview: readOpt("README.md"),
      architectureMd: readOpt("architecture.md"),
      databaseMd: readOpt("database.md"),
      patternsMd: readOpt("patterns.md"),
      diagramSvg: svgRaw ? sanitizeSvg(svgRaw) : "",
      areas,
      suggestions: suggestionsRaw ? parseSuggestionsJson(suggestionsRaw) : [],
      builtAt: meta.builtAt,
    });
  } catch {
    return null;
  }
}

export function syncArchitectureToDisk(arch: RepoArchitecture, dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), arch.overview);
  if (arch.architectureMd) writeFileSync(join(dir, "architecture.md"), arch.architectureMd);
  if (arch.databaseMd) writeFileSync(join(dir, "database.md"), arch.databaseMd);
  if (arch.patternsMd) writeFileSync(join(dir, "patterns.md"), arch.patternsMd);
  if (arch.diagramSvg) writeFileSync(join(dir, "diagram.svg"), arch.diagramSvg);
  for (const [name, content] of Object.entries(arch.areas)) {
    if (name.endsWith(".md")) writeFileSync(join(dir, name), content);
  }
  writeFileSync(join(dir, "map.json"), JSON.stringify({ sha: arch.sha, base: arch.base, builtAt: arch.builtAt }, null, 2));
}
