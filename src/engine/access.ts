import { tmpdir } from "node:os";
import { join } from "node:path";
import { stateDir } from "../state.js";

export type Access = "build" | "report" | "inspect" | "read";

interface AccessRule {
  permissionMode: "acceptEdits" | "default";
  denied: string[];
  repoHooks: boolean;
}

const CHANGE_TOOLS = ["Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task"];
const GIT_FILE_ESCAPES = ["Bash(git *--output*)", "Bash(git *--no-index*)"];

const RULES: Record<Access, AccessRule> = {
  build: { permissionMode: "acceptEdits", denied: [], repoHooks: true },
  report: { permissionMode: "acceptEdits", denied: ["NotebookEdit", ...GIT_FILE_ESCAPES], repoHooks: false },
  inspect: { permissionMode: "default", denied: [...CHANGE_TOOLS, ...GIT_FILE_ESCAPES], repoHooks: false },
  read: { permissionMode: "default", denied: ["Bash", ...CHANGE_TOOLS], repoHooks: false },
};

const SECRET_STATE = ["foreman.db*", "config/**", "control.json"];
const FOREMAN_STATE = [
  ...SECRET_STATE,
  "manual-repos.json",
  "repos/**",
  "product/**",
  "skills/**",
  "ticket-rules/**",
  "rules-history/**",
  "guidelines-history/**",
  "worktree-includes/**",
];

function fileRule(tool: "Read" | "Edit", path: string): string {
  return `${tool}(/${path})`;
}

function foremanFiles(): string[] {
  return [
    fileRule("Read", "/proc/**"),
    fileRule("Read", join(process.cwd(), ".env*")),
    fileRule("Read", join(tmpdir(), "foreman-mcp-*/**")),
    ...SECRET_STATE.map((name) => fileRule("Read", join(stateDir(), name))),
    ...FOREMAN_STATE.map((name) => fileRule("Edit", join(stateDir(), name))),
  ];
}

export function permissionMode(access: Access): string {
  return RULES[access].permissionMode;
}

export function deniedTools(access: Access): string[] {
  return [...RULES[access].denied, ...foremanFiles()];
}

export function settingsArgs(access: Access): string[] {
  return RULES[access].repoHooks ? [] : ["--settings", JSON.stringify({ disableAllHooks: true })];
}
