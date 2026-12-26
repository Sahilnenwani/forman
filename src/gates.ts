import { NODE_LOCKFILES } from "./lockfiles.js";

export interface FileChange {
  status: "A" | "M" | "D" | "R" | "C" | "T";
  path: string;
  oldPath: string | null;
  kind?: "link" | "submodule";
}

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

export interface GateInput {
  files: FileChange[];
  added: AddedLine[];
  before: (path: string) => Promise<string | null>;
  after: (path: string) => Promise<string | null>;
}

export interface GateFindings {
  fix: string[];
  flag: string[];
}

interface LineRule {
  id: string;
  pattern: RegExp;
  testsOnly: boolean;
  message: string;
}

const SECRET_RULES: Array<{ id: string; pattern: RegExp }> = [
  { id: "private-key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { id: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { id: "slack-token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "openai-key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}|\bsk-proj-[A-Za-z0-9_-]{40,}/ },
  { id: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "stripe-live-key", pattern: /\b[rs]k_live_[0-9A-Za-z]{20,}/ },
  { id: "linear-key", pattern: /\blin_api_[A-Za-z0-9]{32,}/ },
];

const LINE_RULES: LineRule[] = [
  {
    id: "test-skip",
    pattern: /(?<![.\w])(?:it|test|describe|context|suite)\.(?:skip|only)\s*\(|(?<![.\w])(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip|\bt\.Skip(?:Now|f)?\s*\(|^\s*@(?:Disabled|Ignore)\b/,
    testsOnly: true,
    message: "skips a test or runs only some tests",
  },
  {
    id: "lint-disable",
    pattern: /eslint-disable|@ts-ignore|@ts-nocheck|biome-ignore|#\s*noqa\b|#\s*type:\s*ignore|#\s*pylint:\s*disable|\/\/\s*nolint\b|rubocop:disable/,
    testsOnly: false,
    message: "turns off a lint or type check",
  },
];

const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go|rb|exs|dart|cc|cpp)$|_spec\.rb$/i;
const TEST_CLASS_FILE = /(?:^|[/a-z0-9_])Tests?\.(?:java|kt|cs|swift|php|scala)$/;
const RUST_FILE = /\.rs$/;
const TEST_CASES = [
  /(?<![.\w])(?:it|test)(?:\.each\s*\([^)]*\))?\s*\(/g,
  /^\s*(?:async\s+)?def\s+test_/gm,
  /^func\s+Test[A-Z_]/gm,
  /^\s*(?:it|test|specify|scenario)\s+["']/gm,
  /^\s*#\[(?:\w+::)*(?:test|rstest)\b/gm,
  /^\s*@(?:Parameterized|Repeated)?Test\b/gm,
  /^\s*\[(?:Fact|Theory|Test|TestCase|TestMethod)\b/gm,
  /^\s*(?:public\s+)?function\s+test\w*\s*\(/gm,
  /^\s*func\s+test\w+\s*\(/gm,
];
const CHECK_CONFIG = /(?:^|\/)(?:tsconfig[^/]*\.json|\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|vitest\.workspace\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s(?:on)?|\.pre-commit-config\.ya?ml|pytest\.ini|\.prettierrc[^/]*|biome\.jsonc?|\.?ruff\.toml|mypy\.ini|tox\.ini|\.flake8|\.pylintrc|pyrightconfig\.json|\.golangci\.ya?ml|\.coveragerc|\.rubocop\.ya?ml|\.?clippy\.toml|phpunit\.xml(?:\.dist)?|phpstan\.neon(?:\.dist)?)$/i;
const PYTHON_SETTINGS = /(?:^|\/)(?:pyproject\.toml|setup\.cfg)$/;
const PYTHON_CHECK_SECTION = /^\[(?:tool[.:])?(?:ruff|mypy|pytest|coverage|pylint|flake8|pyright|black|isort)\b/;
const DEPENDENCY_KEYS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path) || TEST_CLASS_FILE.test(path);
}

function mayHoldTests(path: string): boolean {
  return isTestFile(path) || RUST_FILE.test(path);
}

export function testCount(text: string): number {
  return TEST_CASES.reduce((sum, pattern) => sum + (text.match(pattern) ?? []).length, 0);
}

function where(a: AddedLine): string {
  return `${a.file}:${a.line}`;
}

export function secretHits(added: AddedLine[]): string[] {
  const hits: string[] = [];
  for (const a of added) {
    const rule = SECRET_RULES.find((r) => r.pattern.test(a.text));
    if (rule) hits.push(`${where(a)} adds what looks like a secret (${rule.id}). Remove it and read it from the environment instead.`);
  }
  return hits;
}

function lineHits(added: AddedLine[]): string[] {
  const hits: string[] = [];
  for (const a of added) {
    if (SECRET_RULES.some((r) => r.pattern.test(a.text))) continue;
    const rule = LINE_RULES.find((r) => (!r.testsOnly || isTestFile(a.file)) && r.pattern.test(a.text));
    if (rule) hits.push(`${where(a)} ${rule.message} (${rule.id}): ${a.text.trim().slice(0, 120)}`);
  }
  return hits;
}

function deletedTests(files: FileChange[]): string[] {
  return files.filter((f) => f.status === "D" && isTestFile(f.path)).map((f) => `${f.path} is a test file and was deleted.`);
}

async function droppedTests(input: GateInput): Promise<string[]> {
  const out: string[] = [];
  for (const f of input.files.filter((c) => (c.status === "M" || c.status === "R") && mayHoldTests(c.path))) {
    const old = await input.before(f.oldPath ?? f.path);
    const now = await input.after(f.path);
    if (old === null || now === null) continue;
    const was = testCount(old);
    const is = testCount(now);
    if (is < was) out.push(`${f.path} has ${is} test cases, it had ${was}.`);
  }
  return out;
}

function configNote(f: FileChange): string {
  return `${f.path} sets how code is checked and was changed.`;
}

function changedConfigs(files: FileChange[]): string[] {
  return files.filter((f) => CHECK_CONFIG.test(f.path) || (f.oldPath !== null && CHECK_CONFIG.test(f.oldPath))).map(configNote);
}

function pythonCheckSettings(text: string | null): string {
  let inside = false;
  const kept = (text ?? "").split("\n").filter((line) => {
    if (line.startsWith("[")) inside = PYTHON_CHECK_SECTION.test(line);
    return inside && line.trim() !== "";
  });
  return kept.join("\n");
}

async function changedPythonChecks(input: GateInput): Promise<string[]> {
  const out: string[] = [];
  for (const f of input.files.filter((c) => PYTHON_SETTINGS.test(c.path))) {
    const old = pythonCheckSettings(await input.before(f.oldPath ?? f.path));
    const now = pythonCheckSettings(await input.after(f.path));
    if (old !== now) out.push(configNote(f));
  }
  return out;
}

function linkedElsewhere(files: FileChange[]): string[] {
  const live = files.filter((f) => f.status !== "D");
  return [
    ...live.filter((f) => f.kind === "submodule").map((f) => `${f.path} points at a commit in another repository, and that code was not checked.`),
    ...live.filter((f) => f.kind === "link").map((f) => `${f.path} is a link to another file.`),
  ];
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function section(pkg: Record<string, unknown> | null, key: string): Record<string, unknown> {
  const value = pkg?.[key];
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function dependencyNames(pkg: Record<string, unknown> | null): Set<string> {
  return new Set(DEPENDENCY_KEYS.flatMap((key) => Object.keys(section(pkg, key))));
}

function folderOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut + 1);
}

function lockChanged(files: FileChange[], folder: string): boolean {
  return files.some((f) => NODE_LOCKFILES.some((lock) => f.path === `${folder}${lock}` || f.path === lock));
}

async function packageFindings(input: GateInput, f: FileChange): Promise<string[]> {
  const old = parseJson(await input.before(f.oldPath ?? f.path));
  const now = parseJson(await input.after(f.path));
  if (now === null) return [];
  const out: string[] = [];
  if (JSON.stringify(section(old, "scripts")) !== JSON.stringify(section(now, "scripts"))) out.push(`${f.path} changes its scripts.`);
  const had = dependencyNames(old);
  const added = [...dependencyNames(now)].filter((name) => !had.has(name));
  if (added.length > 0 && !lockChanged(input.files, folderOf(f.path))) out.push(`${f.path} adds ${added.join(", ")} but no lockfile changed. Check each package is real and install it so the lockfile pins it.`);
  return out;
}

async function packageChanges(input: GateInput): Promise<string[]> {
  const out: string[] = [];
  for (const f of input.files.filter((c) => c.status !== "D" && /(?:^|\/)package\.json$/.test(c.path))) out.push(...(await packageFindings(input, f)));
  return out;
}

export async function runGates(input: GateInput): Promise<GateFindings> {
  const fix = [...secretHits(input.added), ...lineHits(input.added)];
  const flag = [...deletedTests(input.files), ...(await droppedTests(input)), ...changedConfigs(input.files), ...(await changedPythonChecks(input)), ...linkedElsewhere(input.files), ...(await packageChanges(input))];
  return { fix, flag };
}

const FILE_KINDS: Record<string, FileChange["kind"]> = { "120000": "link", "160000": "submodule" };

export function parseRawChanges(raw: string): FileChange[] {
  const parts = raw.split("\0");
  const out: FileChange[] = [];
  for (let i = 0; i < parts.length; ) {
    const [oldMode = "", newMode = "", , , code = ""] = (parts[i] ?? "").replace(/^:/, "").split(" ");
    if (!code) break;
    const status = code.charAt(0) as FileChange["status"];
    const paired = status === "R" || status === "C";
    const oldPath = paired ? (parts[i + 1] ?? null) : null;
    const path = parts[i + (paired ? 2 : 1)] ?? "";
    const kind = FILE_KINDS[status === "D" ? oldMode : newMode];
    out.push({ status, path, oldPath, ...(kind ? { kind } : {}) });
    i += paired ? 3 : 2;
  }
  return out;
}

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

function unquoted(name: string): string {
  if (!name.startsWith('"')) return name;
  return name.slice(1, name.lastIndexOf('"')).replace(/\\([0-7]{3}|.)/g, (_all, code: string) => {
    if (/^[0-7]{3}$/.test(code)) return String.fromCharCode(parseInt(code, 8));
    return ESCAPES[code] ?? code;
  });
}

function addedFile(header: string): string {
  const name = unquoted(header.replace(/\t$/, ""));
  if (name === "/dev/null") return "";
  return name.startsWith("b/") ? name.slice(2) : name;
}

interface Hunk {
  line: number;
  removed: number;
  added: number;
}

function hunkOf(row: string): Hunk | null {
  const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
  return m ? { removed: Number(m[1] ?? 1), line: Number(m[2]), added: Number(m[3] ?? 1) } : null;
}

export function countChangedLines(patch: string): number {
  return patch.split("\n").reduce((sum, row) => {
    const hunk = hunkOf(row);
    return hunk ? sum + hunk.added + hunk.removed : sum;
  }, 0);
}

function readHunkRow(hunk: Hunk, row: string, file: string, out: AddedLine[]): void {
  if (row.startsWith("\\")) return;
  if (row.startsWith("-")) {
    hunk.removed--;
    return;
  }
  if (row.startsWith("+")) out.push({ file, line: hunk.line, text: row.slice(1) });
  else hunk.removed--;
  hunk.added--;
  hunk.line++;
}

export function parseAddedLines(patch: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file = "";
  let hunk: Hunk | null = null;
  for (const row of patch.split("\n")) {
    if (hunk && (hunk.added > 0 || hunk.removed > 0)) readHunkRow(hunk, row, file, out);
    else if (row.startsWith("+++ ")) file = addedFile(row.slice(4));
    else hunk = hunkOf(row);
  }
  return out;
}
