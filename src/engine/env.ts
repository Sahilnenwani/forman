import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { statePath } from "../state.js";
import { getSecret } from "../vault.js";

export const SECRET_ENV = [
  "FOREMAN_DB_KEY",
  "LINEAR_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SLACK_WEBHOOK_URL",
  "SMTP_URL",
  "EMAIL_FROM",
  "EMAIL_TO",
  "DASHBOARD_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "E2E_USER_EMAIL",
  "E2E_USER_PASSWORD",
];

const PASSED = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR",
  "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP", "CI",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "GIT_SSL_CAINFO", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  "NODE_OPTIONS", "MALLOC_ARENA_MAX", "VITEST_MAX_WORKERS", "JEST_WORKERS",
  "YARN_CACHE_FOLDER", "PNPM_STORE_DIR", "PIP_CACHE_DIR", "UV_CACHE_DIR",
  "PLAYWRIGHT_BROWSERS_PATH", "FOREMAN_PLAYWRIGHT_MODULES", "DISABLE_AUTOUPDATER",
]);
const PASSED_ANY_CASE = new Set(["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "NPM_CONFIG_CACHE", "NPM_CONFIG_REGISTRY"]);
const PASSED_PREFIXES = ["LC_", "XDG_", "COREPACK_", "CLAUDE_", "ANTHROPIC_"];
const LOOKS_SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|KEY|CUSTOM_HEADERS)$/i;

function isPassed(name: string): boolean {
  if (PASSED.has(name) || PASSED_ANY_CASE.has(name.toUpperCase())) return true;
  return PASSED_PREFIXES.some((p) => name.startsWith(p)) && !LOOKS_SECRET.test(name);
}

function extraNames(): Set<string> {
  const names = (process.env.FOREMAN_PASS_ENV ?? "").split(/[,\s]+/).filter(Boolean);
  return new Set(names.filter((name) => !SECRET_ENV.includes(name)));
}

function passedEnv(): NodeJS.ProcessEnv {
  const extra = extraNames();
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => isPassed(name) || extra.has(name)));
}

function sharedCacheDir(name: string): string {
  const dir = join(statePath("pkg-cache"), name);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return dir;
  }
  return dir;
}

export function agentEnv(): NodeJS.ProcessEnv {
  const env = passedEnv();
  if (!env.VITEST_MAX_WORKERS) env.VITEST_MAX_WORKERS = "2";
  if (!env.JEST_WORKERS) env.JEST_WORKERS = "2";
  if (!env.NODE_OPTIONS) env.NODE_OPTIONS = "--max-old-space-size=1536";
  if (!env.YARN_CACHE_FOLDER) env.YARN_CACHE_FOLDER = sharedCacheDir("yarn");
  if (!env.npm_config_cache) env.npm_config_cache = sharedCacheDir("npm");
  if (!env.PNPM_STORE_DIR) env.PNPM_STORE_DIR = sharedCacheDir("pnpm");
  if (!env.COREPACK_HOME) env.COREPACK_HOME = sharedCacheDir("corepack");
  if (!env.PIP_CACHE_DIR) env.PIP_CACHE_DIR = sharedCacheDir("pip");
  if (!env.UV_CACHE_DIR) env.UV_CACHE_DIR = sharedCacheDir("uv");
  return env;
}

export function engineEnv(allow: string[] = []): NodeJS.ProcessEnv {
  const env = agentEnv();
  for (const key of allow) {
    const val = getSecret(key);
    if (val) env[key] = val;
  }
  return env;
}
