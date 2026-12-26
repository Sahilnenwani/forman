import type { Rules, WorkerConfig } from "./config.js";
import { useBare } from "./engine/claude-code.js";
import { errorMessage } from "./log.js";
import { missingSecrets } from "./notifier/registry.js";
import { CLAUDE_KEYS, type ClaudeLogin } from "./onboarding/claude-login.js";
import { CLASSIC_TOKEN_PAGE, LINEAR_KEY_PAGE } from "./onboarding/links.js";
import { isExampleRepo, rulesAccepted } from "./onboarding/status.js";

export interface DoctorDeps {
  rules: Rules;
  config: WorkerConfig;
  env: NodeJS.ProcessEnv;
  catalog(team: string): Promise<{ statuses: string[]; labels: string[] }>;
  canPush(repo: string): Promise<boolean>;
  canReadChecks(repo: string): Promise<boolean>;
  cliVersion(command: string): Promise<string>;
  claudeLogin(): Promise<ClaudeLogin>;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

function pass(name: string, detail: string): Check {
  return { name, ok: true, detail };
}

function note(name: string, detail: string, fix: string): Check {
  return { name, ok: true, detail, fix };
}

function failed(name: string, detail: string, fix: string): Check {
  return { name, ok: false, detail, fix };
}

export function runsInDocker(env: NodeJS.ProcessEnv): boolean {
  return env.FOREMAN_RUN_IN === "docker";
}

export function setupCommand(env: NodeJS.ProcessEnv): string {
  return runsInDocker(env) ? "docker compose run --rm setup" : "npm run setup";
}

function missingFrom(wanted: string[], have: string[]): string[] {
  const known = new Set(have.map((h) => h.toLowerCase()));
  return wanted.filter((w) => !known.has(w.toLowerCase()));
}

const KEY_PAGES: Record<string, string> = {
  LINEAR_API_KEY: `make a personal API key at ${LINEAR_KEY_PAGE}`,
  GITHUB_TOKEN: `make a token at ${CLASSIC_TOKEN_PAGE}`,
};

function keyCheck(key: string, env: NodeJS.ProcessEnv): Check {
  if (env[key]) return pass(key, "set");
  return failed(key, "not set", `First ${KEY_PAGES[key]}. Then run ${setupCommand(env)}, or save it on the dashboard under Settings, Keys & Vault.`);
}

function rulesCheck(d: DoctorDeps): Check {
  if (rulesAccepted(d.rules)) return pass("pick rules", "confirmed");
  return failed("pick rules", "not confirmed yet", `Run ${setupCommand(d.env)}, or confirm them on the dashboard's Today page.`);
}

function badKeyFix(key: string, env: NodeJS.ProcessEnv): string {
  return `If the key is old or was removed, ${KEY_PAGES[key]}. Then run ${setupCommand(env)}, or save it on the dashboard under Settings, Keys & Vault.`;
}

function statusCheck(d: DoctorDeps, known: string[]): Check {
  const { pick, statuses } = d.rules;
  const missing = missingFrom([...pick.statuses, statuses.working, statuses.done], known);
  if (missing.length === 0) return pass("linear statuses", `all found in ${pick.team}`);
  return failed("linear statuses", `missing: ${missing.join(", ")}`, `Pick statuses that team ${pick.team} has: run ${setupCommand(d.env)}, or change them on the Rules page.`);
}

function labelCheck(d: DoctorDeps, known: string[]): Check {
  const missing = missingFrom([...d.rules.pick.requiredLabels, ...d.config.repos.flatMap((r) => r.labels)], known);
  if (missing.length === 0) return pass("linear labels", "all found");
  return failed("linear labels", `missing: ${missing.join(", ")}`, `Create them in Linear under team ${d.rules.pick.team}, Settings, Labels. Or take them out of worker.rules.yml and worker.config.yml.`);
}

async function linearChecks(d: DoctorDeps): Promise<Check[]> {
  if (!d.env.LINEAR_API_KEY) return [];
  try {
    const catalog = await d.catalog(d.rules.pick.team);
    return [statusCheck(d, catalog.statuses), labelCheck(d, catalog.labels)];
  } catch (err) {
    return [failed("linear", errorMessage(err), badKeyFix("LINEAR_API_KEY", d.env))];
  }
}

async function readChecksNote(d: DoctorDeps, repo: string): Promise<Check | null> {
  const readable = await d.canReadChecks(repo).catch(() => true);
  if (readable) return null;
  return note(
    `github ${repo}`,
    "can push, but this token cannot read CI checks here, so Foreman will not see failed checks on its pull requests",
    `Use a classic token with the repo scope: ${CLASSIC_TOKEN_PAGE}`,
  );
}

async function repoCheck(d: DoctorDeps, repo: string): Promise<Check> {
  const name = `github ${repo}`;
  if (isExampleRepo(repo)) return failed(name, "this is the example repo", `Run ${setupCommand(d.env)} to pick your own.`);
  try {
    if (await d.canPush(repo)) return (await readChecksNote(d, repo)) ?? pass(name, "can push");
    return failed(name, "the token cannot push to this repo", "Give the token write access to it (Contents, Pull requests and Issues).");
  } catch (err) {
    return failed(name, errorMessage(err), "Check the repo name in worker.config.yml and that the token may see this repo.");
  }
}

async function repoChecks(d: DoctorDeps): Promise<Check[]> {
  if (d.config.repos.length === 0) return [failed("repos", "no repos yet", `Run ${setupCommand(d.env)} to pick them from a list.`)];
  if (!d.env.GITHUB_TOKEN) return [];
  return Promise.all(d.config.repos.map((r) => repoCheck(d, r.github)));
}

function engineBinary(rules: Rules): string | null {
  if (rules.engine === "claude-code") return "claude";
  return rules.engines[rules.engine]?.command[0] ?? null;
}

function installFix(binary: string): string {
  if (binary === "claude") return "Install it: npm install -g @anthropic-ai/claude-code";
  return `Install ${binary}, or change the engine in worker.rules.yml.`;
}

async function engineCheck(d: DoctorDeps): Promise<Check> {
  const name = `engine ${d.rules.engine}`;
  const binary = engineBinary(d.rules);
  if (!binary) return failed(name, `no command under engines.${d.rules.engine}.command`, "Add the command in worker.rules.yml.");
  try {
    return pass(name, (await d.cliVersion(binary)).trim());
  } catch (err) {
    if (binary === "claude" && runsInDocker(d.env)) return pass(name, "not on this computer, the Docker image has it");
    return failed(name, `${binary} did not run: ${errorMessage(err)}`, installFix(binary));
  }
}

function reviewerAuth(binary: string, env: NodeJS.ProcessEnv): string {
  if (binary === "agy") return "uses your agy login";
  return env.GEMINI_API_KEY ? "GEMINI_API_KEY is set" : "no GEMINI_API_KEY, uses your gemini login";
}

async function reviewerCheck(d: DoctorDeps): Promise<Check | null> {
  const cross = d.rules.crossReview;
  if (!cross.enabled) return null;
  const binary = cross.reviewer;
  try {
    return pass(`reviewer ${binary}`, `${(await d.cliVersion(binary)).trim()}, ${reviewerAuth(binary, d.env)}`);
  } catch (err) {
    return failed(`reviewer ${binary}`, `${binary} did not run: ${errorMessage(err)}`, `Install ${binary}, or turn off crossReview in worker.rules.yml.`);
  }
}

const AUTH = "claude auth";

function tokenCheck(env: NodeJS.ProcessEnv): Check {
  const key = CLAUDE_KEYS.find((k) => env[k]);
  if (key) return pass(AUTH, `${key} is set, the first run shows whether it works`);
  return failed(AUTH, "no Claude login for Docker", `Run claude setup-token to make one. Then run ${setupCommand(env)}, or save it on the dashboard under Settings, Keys & Vault.`);
}

async function loginCheck(d: DoctorDeps): Promise<Check | null> {
  const login = await d.claudeLogin();
  if (login.state === "missing") return null;
  if (login.state === "out") return failed(AUTH, "Claude Code is not signed in", "Run claude in a terminal and sign in.");
  if (login.state === "unknown") return pass(AUTH, "uses your Claude login, its state could not be read");
  return pass(AUTH, "signed in, your local hooks and plugins also run");
}

async function authCheck(d: DoctorDeps): Promise<Check | null> {
  if (d.rules.engine !== "claude-code") return null;
  const bare = useBare(d.rules.engines["claude-code"]?.bare ?? "auto", d.env);
  if (bare && !d.env.ANTHROPIC_API_KEY) return failed(AUTH, "bare mode needs ANTHROPIC_API_KEY", "Save that key, or set engines.claude-code.bare to auto in worker.rules.yml.");
  if (bare) return pass(AUTH, "bare mode with ANTHROPIC_API_KEY, your local hooks and plugins are skipped");
  if (runsInDocker(d.env) || d.env.CLAUDE_CODE_OAUTH_TOKEN) return tokenCheck(d.env);
  return loginCheck(d);
}

function notifierChecks(rules: Rules, env: NodeJS.ProcessEnv): Check[] {
  return rules.notifiers.map((name) => {
    const missing = missingSecrets(name, env);
    return missing.length === 0 ? pass(`notify ${name}`, "ready") : failed(`notify ${name}`, `disabled, missing ${missing.join(", ")}`, `Add the missing keys on the dashboard under Settings, Keys & Vault, or take ${name} out of notifiers in worker.rules.yml.`);
  });
}

export async function runDoctor(d: DoctorDeps): Promise<Check[]> {
  const keys = ["LINEAR_API_KEY", "GITHUB_TOKEN"].map((key) => keyCheck(key, d.env));
  const [linear, repos, engine, auth, reviewer] = await Promise.all([linearChecks(d), repoChecks(d), engineCheck(d), authCheck(d), reviewerCheck(d)]);
  const optional = [auth, reviewer].filter((c): c is Check => c !== null);
  return [...keys, ...linear, ...repos, engine, ...optional, rulesCheck(d), ...notifierChecks(d.rules, d.env)];
}

function mark(check: Check): string {
  if (!check.ok) return "FAIL";
  return check.fix ? "note" : "ok  ";
}

function formatCheck(check: Check): string {
  const line = `${mark(check)} ${check.name}: ${check.detail}`;
  return check.fix ? `${line}\n     ${check.fix}` : line;
}

export function formatChecks(checks: Check[]): string {
  return checks.map(formatCheck).join("\n");
}
