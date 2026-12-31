import { spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { WorkerConfig } from "./config.js";
import type { Context } from "./context.js";
import { binRunnerFor, ensureRepoDeps } from "./deps.js";
import { agentEnv } from "./engine/env.js";
import { execRaw } from "./exec.js";
import { fence } from "./fence.js";
import type { Workspace } from "./git.js";
import type { CheckRun, CommitStatus, IssueComment } from "./github/client.js";
import { takeTurn } from "./heavy.js";
import { addJournal } from "./journal.js";
import { clip, errorMessage, log, registerSecret } from "./log.js";
import { signOff } from "./markers.js";
import { fallbackFor } from "./orchestrator.js";
import { previewHostsFor, previewUrlIn, type PreviewHost, type PreviewSettings } from "./preview-host.js";
import { SAFETY } from "./prompts.js";
import { readResult } from "./result.js";
import { currentRun } from "./run-context.js";
import { engineRun } from "./runner.js";
import {
  createStagingCheck,
  finishStagingCheck,
  safeShotName,
  stagingShotsDir,
  type StagingCheckRecord,
  type StagingDetails,
  type StagingPhase,
  type StagingScreenshot,
} from "./staging-store.js";
import type { Ticket } from "./types.js";
import { getCustomSecrets, getSecret } from "./vault.js";

export type RepoConfig = WorkerConfig["repos"][number];

const STAGING_CRED_KEYS = [
  "E2E_USER_EMAIL",
  "E2E_USER_PASSWORD",
];

const STAGING_AGENT_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Write",
  "Bash(npm:*)",
  "Bash(yarn:*)",
  "Bash(pnpm:*)",
  "Bash(npx:*)",
  "Bash(node:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
];

const URL_PROBE_MS = 6_000;
const VITE_WARM_MS = 20_000;
const MIN_AGENT_MS = 60_000;
const DEFAULT_PLAYWRIGHT_MODULES = "/opt/foreman-playwright/node_modules";

class StagingStopped extends Error {}

function throwIfStopped(): void {
  const run = currentRun();
  if (run?.abort.signal.aborted) throw new StagingStopped(run.stopNote || "stopped by a stop request");
}

function playwrightModulesDir(repoDir: string): string | null {
  const bundled = process.env.FOREMAN_PLAYWRIGHT_MODULES || DEFAULT_PLAYWRIGHT_MODULES;
  for (const dir of [bundled, join(repoDir, "node_modules")]) {
    if (existsSync(join(dir, "playwright", "package.json"))) return dir;
  }
  return null;
}

function linkPlaywright(shotsDir: string, repoDir: string): string | null {
  const target = playwrightModulesDir(repoDir);
  if (!target) return null;
  const link = join(shotsDir, "node_modules");
  try {
    rmSync(link, { force: true });
    symlinkSync(target, link, "dir");
    return link;
  } catch (err) {
    log("staging.playwright_link_failed", { shotsDir, target, error: errorMessage(err) });
    return null;
  }
}

function unlinkPlaywright(link: string | null): void {
  if (!link) return;
  try {
    rmSync(link, { force: true });
  } catch {
    /* ignore */
  }
}

async function prepareRepo(repoDir: string, repo: RepoConfig, timeoutMs: number): Promise<void> {
  const deps = await ensureRepoDeps(repoDir, { timeoutMs, privatePackages: repo.privatePackages });
  throwIfStopped();
  if (!deps.ok) throw new Error(`installing dependencies failed: ${deps.error || "unknown error"}`);
}

function errorCost(err: unknown): number {
  const cost = (err as { costUsd?: unknown } | null)?.costUsd;
  return typeof cost === "number" && Number.isFinite(cost) ? cost : 0;
}

export async function isUrlReachable(url: string, timeoutMs = URL_PROBE_MS): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 5174;
      srv.close(() => resolve(port));
    });
  });
}

async function viteWarm(repoDir: string): Promise<void> {
  const prepared = join(repoDir, "node_modules", ".vite", "deps", "_metadata.json");
  const deadline = Date.now() + VITE_WARM_MS;
  while (!existsSync(prepared) && Date.now() < deadline) await sleep(250, undefined, { ref: false });
}

export function devServerCommand(repoDir: string, port: number, custom = ""): string {
  if (custom) return custom.replaceAll("{port}", String(port));
  return `${binRunnerFor(repoDir)} vite --mode staging --host 127.0.0.1 --port ${port} --strictPort`;
}

async function withLocalStagingServer<T>(
  repoDir: string,
  stagingVars: Record<string, string>,
  devCommand: string,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const endTurn = await takeTurn();
  try {
    throwIfStopped();
    return await serveLocally(repoDir, stagingVars, devCommand, (baseUrl) => {
      if (devCommand) endTurn();
      else void viteWarm(repoDir).then(endTurn);
      return fn(baseUrl);
    });
  } finally {
    endTurn();
  }
}

async function serveLocally<T>(
  repoDir: string,
  stagingVars: Record<string, string>,
  devCommand: string,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const port = await freePort();
  const baseUrl = `http://localhost:${port}`;
  const env = { ...agentEnv(), ...stagingVars };
  delete env.E2E_BASE_URL;
  const child = spawn("sh", ["-c", devServerCommand(repoDir, port, devCommand)], {
    cwd: repoDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let logs = "";
  const collect = (d: Buffer) => {
    if (logs.length < 4000) logs += d.toString();
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  let exited: number | null = null;
  child.on("exit", (code) => {
    exited = code ?? 1;
  });

  const killServer = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    setTimeout(() => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, 1500).unref();
  };

  try {
    const probeUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    let ready = false;
    let lastErr = "";
    while (Date.now() < deadline) {
      throwIfStopped();
      if (exited !== null) throw new Error(`the local dev server exited (${exited}): ${logs.trim().slice(-500)}`);
      try {
        const res = await fetch(probeUrl, { signal: AbortSignal.timeout(1500) });
        if (res.status < 500) {
          ready = true;
          break;
        }
        lastErr = `HTTP ${res.status}`;
      } catch (err) {
        lastErr = errorMessage(err);
      }
      await sleep(250);
    }
    if (!ready) {
      throw new Error(`the local dev server did not become ready on ${baseUrl} (${lastErr || "timeout"}): ${logs.trim().slice(-500)}`);
    }
    log("staging.server_ready", { baseUrl });
    return await fn(baseUrl);
  } finally {
    killServer();
  }
}

const NO_LOGIN = { ran: false, ok: true, output: "" };

async function runAuthSetup(
  repoDir: string,
  stagingVars: Record<string, string>,
  timeoutMs: number,
): Promise<{ ran: boolean; ok: boolean; output: string }> {
  if (!existsSync(join(repoDir, "e2e", "auth.setup.ts"))) return NO_LOGIN;
  const env = { ...agentEnv(), ...stagingVars };
  const res = await execRaw("sh", ["-c", "npx playwright test e2e/auth.setup.ts --project=setup"], {
    cwd: repoDir,
    env,
    timeoutMs: Math.min(timeoutMs, 60_000),
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  return { ran: true, ok: res.code === 0 && !res.stopped, output: clip(combined.split("\n").slice(-30).join("\n"), 2000) };
}

async function changedFilesSummary(repoDir: string, base: string): Promise<string> {
  const res = await execRaw("git", ["diff", "--stat", `origin/${base}...HEAD`], { cwd: repoDir, timeoutMs: 10_000 }).catch(() => null);
  if (!res || res.code !== 0) return "";
  return clip(res.stdout.trim(), 1500);
}

const SECRET_NAME = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH/i;

export const stagingResultSchema = z.object({
  status: z.enum(["passed", "failed"]),
  summary: z.string().default(""),
  checks: z
    .array(
      z.object({
        name: z.string().trim().min(1),
        status: z.enum(["passed", "failed"]),
        detail: z.string().default(""),
      }),
    )
    .default([]),
  consoleErrors: z.array(z.string()).default([]),
  networkErrors: z.array(z.string()).default([]),
  screenshots: z
    .array(
      z.object({
        file: z.string().trim().min(1),
        caption: z.string().default(""),
      }),
    )
    .default([]),
});

export type StagingAgentResult = z.infer<typeof stagingResultSchema>;

export function resolveStagingBaseUrl(repo: RepoConfig): string {
  return getSecret("STAGING_BASE_URL")?.trim() || repo.staging?.baseUrl.trim() || "";
}

export function parseDotenv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val.length > 0) out[key] = val;
  }
  for (const [key, val] of Object.entries(out)) {
    if (SECRET_NAME.test(key)) registerSecret(`STAGING_DOTENV_${key}`, val);
  }
  return out;
}

export interface StagingEnv {
  env: Record<string, string>;
  serverEnv: Record<string, string>;
  hasCreds: boolean;
  missing: string[];
  hasDotenv: boolean;
}

function pick(from: Record<string, string>, keep: (key: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(from).filter(([key, val]) => val && keep(key)));
}

function stagingLogin(): Record<string, string> {
  const pairs = STAGING_CRED_KEYS.map((key) => [key, getSecret(key) ?? ""] as const);
  return pick(Object.fromEntries(pairs), () => true);
}

export function buildStagingEnv(targetUrl: string | null, secretNames: string[] = []): StagingEnv {
  const isTestValue = (key: string) => key.startsWith("E2E_");
  const isAllowed = (key: string) => isTestValue(key) || secretNames.includes(key);
  const dotenv = parseDotenv(getSecret("STAGING_DOTENV") ?? "");
  const shared: Record<string, string> = {
    ...pick(process.env as Record<string, string>, isTestValue),
    ...pick(getCustomSecrets(), isAllowed),
    ...stagingLogin(),
    ...pick(process.env as Record<string, string>, (key) => key === "PLAYWRIGHT_BROWSERS_PATH"),
  };
  const env = { ...pick(dotenv, (key) => isAllowed(key) || !SECRET_NAME.test(key)), ...shared };
  const serverEnv = { ...dotenv, ...shared };
  delete env.E2E_BASE_URL;
  delete serverEnv.E2E_BASE_URL;
  if (targetUrl) env.E2E_BASE_URL = targetUrl;
  const missing = STAGING_CRED_KEYS.filter((key) => !env[key]);
  return { env, serverEnv, hasCreds: missing.length === 0, missing, hasDotenv: Object.keys(dotenv).length > 0 };
}

async function previewSignals(ctx: Context, githubRepo: string, headSha: string): Promise<{ checks: CheckRun[]; statuses: CommitStatus[] }> {
  const [checks, statuses] = await Promise.all([
    ctx.github.checkRuns(githubRepo, headSha).catch(() => []),
    ctx.github.statuses(githubRepo, headSha).catch(() => []),
  ]);
  return { checks, statuses };
}

function previewFromChecks(host: PreviewHost, checks: CheckRun[], statuses: CommitStatus[]): string | null {
  const isPreview = (name: string) => name.toLowerCase().includes(host.name.toLowerCase());
  const app = host.bot.replace(/\[bot\]$/, "");
  const fromChecks = checks.filter((c) => c.app === app && isPreview(c.name)).flatMap((c) => [c.summary, c.url]);
  const fromStatuses = statuses.filter((s) => isPreview(s.context)).map((s) => s.url);
  return previewUrlIn([...fromChecks, ...fromStatuses], host.domain);
}

function previewFromComments(host: PreviewHost, comments: IssueComment[]): string | null {
  const fromBot = comments.filter((c) => c.isBot && c.login === host.bot).map((c) => c.body);
  return previewUrlIn(fromBot.reverse(), host.domain);
}

function firstFound(hosts: PreviewHost[], find: (host: PreviewHost) => string | null): string | null {
  return hosts.map(find).find((url) => url !== null) ?? null;
}

export async function findPreviewUrl(
  ctx: Context,
  githubRepo: string,
  headSha: string,
  settings?: PreviewSettings,
  prNumber?: number,
): Promise<string | null> {
  const hosts = previewHostsFor(settings);
  try {
    const { checks, statuses } = await previewSignals(ctx, githubRepo, headSha);
    const found = firstFound(hosts, (host) => previewFromChecks(host, checks, statuses));
    if (found || !prNumber) return found;
    const comments = await ctx.github.comments(githubRepo, prNumber).catch(() => []);
    return firstFound(hosts, (host) => previewFromComments(host, comments));
  } catch (err) {
    log("staging.preview_lookup_error", { repo: githubRepo, error: errorMessage(err) });
    return null;
  }
}

function loginNote(hasAuthState: boolean, needsLogin: boolean): string {
  if (hasAuthState) {
    return `Authenticated session is ALREADY saved at \`e2e/.auth/user.json\`: pass \`storageState: "e2e/.auth/user.json"\` to \`browser.newContext()\` (do NOT re-implement login).`;
  }
  if (!needsLogin) return "This app needs no login.";
  return "Use `process.env.E2E_USER_EMAIL` and `process.env.E2E_USER_PASSWORD` if login is needed.";
}

export function stagingVerifyPrompt(opts: {
  ticket: Ticket;
  phase: StagingPhase;
  baseUrl: string;
  targetLabel: string;
  shotsDir: string;
  resultPath: string;
  hasAuthState: boolean;
  diffStat?: string;
  userFocus?: string;
  playwrightLinked?: boolean;
  minutesLeft?: number;
  repoNotes?: string;
  needsLogin?: boolean;
}): string {
  const focus = opts.userFocus ? `\nUser focus / instructions:\n${opts.userFocus}\n` : "";
  const diff = opts.diffStat ? `\nFiles changed on this branch:\n${fence(opts.diffStat)}\n` : "";
  const importNote = opts.playwrightLinked
    ? `\`import { chromium } from "playwright"\` already resolves from \`${opts.shotsDir}\` (Foreman links a Playwright install there whose Chromium is already downloaded). Do not search for other Playwright copies, do not use absolute import paths or createRequire, and do not run \`playwright install\`. Run the script with \`node ${opts.shotsDir}/verify.mjs\`.`
    : `import \`chromium\` from \`playwright\` (or \`@playwright/test\`).`;
  const timeNote = opts.minutesLeft
    ? `you have about ${opts.minutesLeft} minutes in total; rerun verify.mjs only to fix a screenshot that failed the visual self-check`
    : "keep this focused; rerun verify.mjs only to fix a screenshot that failed the visual self-check";
  const repoNotes = opts.repoNotes?.trim() ? `\nNotes about this app from its owner:\n${opts.repoNotes.trim()}\n` : "";
  const authNote = loginNote(opts.hasAuthState, opts.needsLogin !== false);

  return `You are verifying ONLY the specific case changed by Linear ticket ${opts.ticket.identifier} (${opts.phase.replace("_", " ")}).

${SAFETY}

Server status:
- The app is ALREADY RUNNING and ready at \`${opts.baseUrl}\` (also set in \`process.env.E2E_BASE_URL\`, target: ${opts.targetLabel}).
- Do NOT start a dev server yourself.
- ${authNote}
${focus}${repoNotes}${diff}
STRICT SCOPE RULES (${timeNote}):
1. TEST ONLY THE EXACT FEATURE/BUG CASE FOR THIS TICKET. Do NOT run the repo's full smoke or end to end suites, and do NOT test unrelated pages or flows.
2. NEVER modify, create, or delete any tracked repository source files, and never run git commit or git push.
3. NEVER print, echo, or save credentials or tokens.
4. Test the real UI behavior end-to-end — do NOT fake the outcome or stub the specific API endpoint whose backend fix is being verified. However, for headless browser prerequisites that a headless machine physically cannot perform (such as using a camera or microphone, or being framed by another site), you MAY use the repo's own end to end helpers if it has any, or create test items directly through the UI while letting the actual feature UI/state/APIs run for real.
5. **Focused screenshots for EVERY affected area are REQUIRED (saved directly inside \`${opts.shotsDir}\`).** You may run one matching end to end spec from the repo as a supporting check, AND you MUST still run a small Playwright script at \`${opts.shotsDir}/verify.mjs\` (writable via --add-dir) that exercises every visible UI requirement in the ticket and captures **one dedicated, pinpointed PNG screenshot for EACH affected area, surface, and key state** (for example: if the ticket affects two pages, or multiple tabs/cards/modals/rows, or both populated and empty/error states, capture a separate PNG for EACH one — do NOT stop at 1 screenshot when multiple areas or states are affected). Never skip screenshots just because an existing spec passed, and never mark a check \`"passed"\` unless you actually asserted or observed it.
   - In \`${opts.shotsDir}/verify.mjs\`, ${importNote} Launch headless Chromium with \`--disable-features=LocalNetworkAccessChecks\`. Only when the feature uses the camera or microphone, also pass \`--use-fake-ui-for-media-stream\` and \`--use-fake-device-for-media-stream\`, and give the context \`permissions: ["microphone", "camera"]\`.
   - Create a context with \`baseURL: process.env.E2E_BASE_URL\`, \`reducedMotion: "reduce"\`, and an appropriate \`viewport\` (use \`{ width: 480, height: 860 }\` when testing a narrow or embedded panel, or \`{ width: 1280, height: 800 }\` for full web pages)${opts.hasAuthState ? `, plus \`storageState: "e2e/.auth/user.json"\`` : ""}.
   - Dismiss or skip any onboarding, tour or permission modal (e.g. with the repo's own helper or by clicking Close/Dismiss) if one appears before interacting with the page.
   - Navigate directly to EACH exact screen, tab, card, or modal affected by this ticket (use \`timeout: 20_000\`, \`waitUntil: "domcontentloaded"\`), exercise ONLY the changed behavior, assert every UI change works, and record any \`console.error\` / \`pageerror\` / failed \`>= 500\` API calls.
   - Use real ids from the app's own API or a real UUID (\`crypto.randomUUID()\`) for any id the flow needs. Never invent id strings, because staging APIs reject them.
   - **Pinpoint framing & callout highlight for every screenshot:**
     1. Make sure the exact affected tab, card, drawer, or field is ACTUALLY open and visible on screen, then call \`scrollIntoViewIfNeeded()\` on the changed element.
     2. Temporarily highlight the exact changed element(s) with a clean callout ring (\`el.style.outline = "3px solid #f97316"; el.style.outlineOffset = "2px"; el.style.borderRadius = "6px";\`) right before capturing so a human immediately sees what changed (remove the outline before moving to the next state).
     3. Wait ~400 ms after the UI settles, then screenshot the **tight enclosing card or panel** (\`await container.screenshot({ path: ..., animations: "disabled" })\`) — NEVER take a wide \`1280x800\` full-page screenshot of a page that is mostly empty white space around a small panel!
     4. Save every PNG into \`${opts.shotsDir}\` with a descriptive filename (e.g. \`01-panel-new-label.png\`, \`02-list-new-label.png\`, \`03-empty-state.png\`) and list ALL of them in \`screenshots\` with accurate captions.
   - **Visual self-check (MANDATORY):** After running \`verify.mjs\`, inspect EVERY saved PNG in \`${opts.shotsDir}\` using the \`Read\` tool. If ANY screenshot shows the wrong tab, huge blank white space, clipped text, or does not clearly pinpoint the verified change, fix \`verify.mjs\` and retake it before writing \`${opts.resultPath}\`.
   - Wrap everything in \`try { ... } finally { await browser.close(); }\` and end with \`process.exit(0)\` (or \`process.exit(1)\` on error).
6. Write \`${opts.resultPath}\` as JSON in this exact shape:
{
  "status": "passed" or "failed",
  "summary": "concise plain summary of the exact ticket case verified",
  "checks": [{ "name": "short check name", "status": "passed" or "failed", "detail": "what was observed" }],
  "consoleErrors": ["any console.error or pageerror messages"],
  "networkErrors": ["any failed API requests"],
  "screenshots": [{ "file": "verified-case.png", "caption": "what the screenshot shows" }]
}

<ticket id="${opts.ticket.identifier}">
Title: ${fence(opts.ticket.title)}

${fence(clip(opts.ticket.description, 3500))}
</ticket>`;
}

export function collectValidShots(shotsDir: string, claimed: StagingScreenshot[]): StagingScreenshot[] {
  const valid: StagingScreenshot[] = [];
  const seen = new Set<string>();
  for (const s of claimed) {
    const safe = safeShotName(s.file);
    if (!safe || seen.has(safe)) continue;
    if (!existsSync(join(shotsDir, safe))) continue;
    seen.add(safe);
    valid.push({ file: safe, caption: s.caption || safe });
  }
  if (existsSync(shotsDir)) {
    for (const entry of readdirSync(shotsDir).sort()) {
      const safe = safeShotName(entry);
      if (!safe || seen.has(safe)) continue;
      seen.add(safe);
      valid.push({ file: safe, caption: safe.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ") });
    }
  }
  return valid;
}

async function runSmokeCommand(
  command: string,
  cwd: string,
  stagingVars: Record<string, string>,
  timeoutMs: number,
): Promise<{ passed: boolean; output: string }> {
  const env = { ...agentEnv(), ...stagingVars };
  if (!stagingVars.E2E_BASE_URL) delete env.E2E_BASE_URL;
  const res = await execRaw("sh", ["-c", command], { cwd, env, timeoutMs });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const tail = combined.split("\n").slice(-50).join("\n");
  return { passed: res.code === 0 && !res.stopped, output: clip(tail, 4000) };
}

export interface StagingRunOpts {
  ticket: Ticket;
  repo: RepoConfig;
  ws: Workspace;
  phase: StagingPhase;
  prUrl?: string | null;
  targetUrl?: string | null;
  userFocus?: string;
  runSmoke?: boolean;
}

interface StagingSkip {
  summary: string;
  missing: string[];
}

function stagingSkipReason(
  staged: ReturnType<typeof buildStagingEnv>,
  effectiveTargetUrl: string | null,
  repo: RepoConfig,
  repoDir: string,
): StagingSkip | null {
  if (!staged.hasCreds && repo.staging?.needsLogin !== false) {
    return { summary: `Skipped staging test: add ${staged.missing.join(", ")} in Settings -> Keys & Vault.`, missing: staged.missing };
  }
  if (!effectiveTargetUrl && !repo.staging?.devCommand && !staged.hasDotenv && !existsSync(join(repoDir, ".env.staging"))) {
    return {
      summary: "Skipped local staging test: add your app's staging .env file (STAGING_DOTENV) in Settings -> Keys & Vault.",
      missing: ["STAGING_DOTENV"],
    };
  }
  return null;
}

function recordStagingSkip(recordId: number, ticket: string, summary: string, missing: string[]): StagingCheckRecord {
  const skipped = finishStagingCheck(recordId, {
    status: "skipped",
    summary,
    details: { checks: [], consoleErrors: [], networkErrors: [], error: summary },
    screenshots: [],
    costUsd: 0,
  })!;
  log("staging.skipped", { id: recordId, ticket, missing });
  return skipped;
}

export async function runStagingVerification(ctx: Context, opts: StagingRunOpts): Promise<StagingCheckRecord> {
  let effectiveTargetUrl = opts.targetUrl ?? null;
  let fallbackNote = "";
  if (effectiveTargetUrl && !(await isUrlReachable(effectiveTargetUrl))) {
    log("staging.url_unreachable_fallback", { ticket: opts.ticket.identifier, unreachableUrl: effectiveTargetUrl });
    fallbackNote = `${effectiveTargetUrl} was unreachable from the container, so running locally against live staging backends.`;
    effectiveTargetUrl = null;
  }

  const targetLabel = effectiveTargetUrl || "local dev server";
  const record = createStagingCheck({
    ticket: opts.ticket.identifier,
    run: currentRun()?.id ?? null,
    pr: opts.prUrl ?? null,
    repo: opts.repo.name,
    phase: opts.phase,
    targetUrl: targetLabel,
  });
  log("staging.started", { id: record.id, ticket: opts.ticket.identifier, repo: opts.repo.name, phase: opts.phase, targetUrl: targetLabel });

  let env: Record<string, string> = {};
  const sessionFile = join(opts.ws.repoDir, "e2e", ".auth", "user.json");
  const hadSession = existsSync(sessionFile);
  let shotsDir = "";
  const resultPath = join(opts.ws.outDir, `staging-result-${record.id}.json`);
  const timeoutMs = ctx.rules.staging.timeoutMinutes * 60_000;
  const deadline = Date.now() + timeoutMs;
  let playwrightLink: string | null = null;

  let costUsd = 0;
  let details: StagingDetails = { checks: [], consoleErrors: [], networkErrors: [] };
  let screenshots: StagingScreenshot[] = [];
  let status: "passed" | "failed" = "passed";
  let summary = "";

  const executeAgainstUrl = async (liveBaseUrl: string) => {
    const liveEnv = { ...env, E2E_BASE_URL: liveBaseUrl };
    const auth = opts.repo.staging?.needsLogin === false ? NO_LOGIN : await runAuthSetup(opts.ws.repoDir, liveEnv, timeoutMs);
    throwIfStopped();
    log("staging.auth_setup", { id: record.id, ticket: opts.ticket.identifier, ran: auth.ran, ok: auth.ok });
    if (auth.ran && !auth.ok) {
      status = "failed";
      summary = "Staging login (auth.setup.ts) failed — check E2E_USER_EMAIL, E2E_USER_PASSWORD, and STAGING_DOTENV backend URLs.";
      details = {
        checks: [{ name: "Staging login (auth.setup.ts)", status: "failed", detail: clip(auth.output, 600) }],
        consoleErrors: [],
        networkErrors: [],
        error: summary,
      };
      return;
    }

    if (opts.runSmoke === true && opts.repo.staging?.smokeCommand) {
      const smoke = await runSmokeCommand(opts.repo.staging.smokeCommand, opts.ws.repoDir, liveEnv, Math.min(timeoutMs, 3 * 60_000));
      throwIfStopped();
      details.smokePassed = smoke.passed;
      details.smokeOutput = smoke.output;
      if (!smoke.passed) status = "failed";
    }

    if (ctx.engine.name === "claude-code") {
      const diffStat = await changedFilesSummary(opts.ws.repoDir, ctx.rules.pr.baseBranch);
      const hasAuthState = existsSync(sessionFile);
      const prompt = stagingVerifyPrompt({
        ticket: opts.ticket,
        phase: opts.phase,
        baseUrl: liveBaseUrl,
        targetLabel,
        shotsDir,
        resultPath,
        hasAuthState,
        diffStat,
        userFocus: [fallbackNote, opts.userFocus].filter(Boolean).join("\n") || undefined,
        playwrightLinked: playwrightLink !== null,
        repoNotes: opts.repo.staging?.notes,
        needsLogin: opts.repo.staging?.needsLogin,
        minutesLeft: Math.max(1, Math.floor((deadline - Date.now()) / 60_000)),
      });
      const model = ctx.rules.orchestrator.executeModel;
      const run = await engineRun(ctx, opts.ws, prompt, ctx.rules.staging.budgetUsd, {
        model,
        fallbackModel: fallbackFor(model, ctx.rules.engines["claude-code"]?.fallbackModel ?? null),
        effort: ctx.rules.orchestrator.effort === "auto" ? "medium" : ctx.rules.orchestrator.effort,
        allowedTools: STAGING_AGENT_TOOLS,
        phase: "staging",
        extraEnv: liveEnv,
        extraDirs: [shotsDir],
        timeoutMs: Math.max(MIN_AGENT_MS, deadline - Date.now()),
        stallMs: 2 * 60_000,
      }).catch((err: unknown) => {
        costUsd = errorCost(err);
        screenshots = collectValidShots(shotsDir, []);
        throw err;
      });
      costUsd = run.costUsd;
      screenshots = collectValidShots(shotsDir, []);
      const parsed = readResult(resultPath, stagingResultSchema);
      screenshots = collectValidShots(shotsDir, parsed.screenshots);
      const authItem = auth.ran ? [{ name: "Staging login", status: "passed" as const, detail: `Signed in against ${targetLabel}` }] : [];
      details = {
        checks: [...authItem, ...parsed.checks],
        consoleErrors: parsed.consoleErrors,
        networkErrors: parsed.networkErrors,
        smokePassed: details.smokePassed,
        smokeOutput: details.smokeOutput,
      };
      status = parsed.status === "failed" || details.smokePassed === false ? "failed" : "passed";
      summary = parsed.summary || (status === "passed" ? "Ticket case verified on staging." : "Ticket case failed on staging.");
    } else {
      summary = "Staging auth check passed.";
      details.checks = [{ name: "Staging login", status: "passed", detail: summary }];
    }
  };

  try {
    const staged = buildStagingEnv(effectiveTargetUrl, opts.repo.staging?.secrets);
    env = staged.env;
    shotsDir = stagingShotsDir(record.id);
    const skip = stagingSkipReason(staged, effectiveTargetUrl, opts.repo, opts.ws.repoDir);
    if (skip) return recordStagingSkip(record.id, opts.ticket.identifier, skip.summary, skip.missing);
    await prepareRepo(opts.ws.repoDir, opts.repo, timeoutMs);
    playwrightLink = linkPlaywright(shotsDir, opts.ws.repoDir);
    if (effectiveTargetUrl) {
      await executeAgainstUrl(effectiveTargetUrl);
    } else {
      await withLocalStagingServer(opts.ws.repoDir, staged.serverEnv, opts.repo.staging?.devCommand ?? "", executeAgainstUrl);
    }
  } catch (err) {
    status = "failed";
    const msg = errorMessage(err);
    const stopped = err instanceof StagingStopped || currentRun()?.abort.signal.aborted === true;
    summary = stopped ? `Staging check stopped before it finished (${currentRun()?.stopNote || "stop requested"}).` : `Staging verification error: ${msg}`;
    details = { ...details, error: msg };
  } finally {
    unlinkPlaywright(playwrightLink);
    if (!hadSession) rmSync(sessionFile, { force: true });
  }

  const finished = finishStagingCheck(record.id, { status, summary, details, screenshots, costUsd })!;
  log("staging.completed", { id: finished.id, ticket: opts.ticket.identifier, phase: opts.phase, status: finished.status, shots: screenshots.length, costUsd });
  addJournal({
    ticket: opts.ticket.identifier,
    kind: "note",
    text: `Staging verification (${opts.phase.replace("_", " ")} on ${targetLabel}): ${finished.status} — ${finished.summary}`,
    why: screenshots.length > 0 ? `${screenshots.length} screenshot(s) captured` : "",
    by: "staging",
    source: "foreman",
  });
  return finished;
}

export function formatStagingPrSection(check: StagingCheckRecord): string {
  if (check.status === "skipped" && !check.details.stopped) return "";
  const lines = [`## Staging verification`, `- Status: **${check.status}** (\`${check.targetUrl}\`)`, `- Summary: ${check.summary}`];
  for (const c of check.details.checks.slice(0, 6)) {
    lines.push(`- [${c.status === "passed" ? "x" : " "}] ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
  }
  if (check.details.consoleErrors.length > 0) lines.push(`- Console errors: ${check.details.consoleErrors.length}`);
  if (check.details.networkErrors.length > 0) lines.push(`- Network errors: ${check.details.networkErrors.length}`);
  return lines.join("\n");
}

export function formatStagingLinearComment(check: StagingCheckRecord): string {
  const icon = check.status === "passed" ? "PASS" : check.status === "failed" ? "FAIL" : "SKIPPED";
  const lines = [
    `Post-merge staging verification **${icon}** on ${check.targetUrl}`,
    "",
    check.summary,
  ];
  if (check.details.checks.length > 0) {
    lines.push("");
    for (const c of check.details.checks.slice(0, 8)) {
      lines.push(`- ${c.status === "passed" ? "✓" : "✗"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
    }
  }
  if (check.details.consoleErrors.length > 0) {
    lines.push("", `Console errors (${check.details.consoleErrors.length}): ${check.details.consoleErrors.slice(0, 3).join("; ")}`);
  }
  if (check.details.networkErrors.length > 0) {
    lines.push("", `Network errors (${check.details.networkErrors.length}): ${check.details.networkErrors.slice(0, 3).join("; ")}`);
  }
  lines.push("", signOff("Staging check", check.id));
  return lines.join("\n");
}
