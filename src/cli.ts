import { clearProblem, isWithinActiveHours, reportProblem, saveSchedule } from "./health.js";
import { trimLogsDaily } from "./actions.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createChatControl } from "./chat.js";
import { approveAndSendCommunication, rejectCommunication } from "./comms-replay.js";
import { setOutboundPolicyProvider } from "./comms-store.js";
import { loadRules, loadWorkerConfig, type Rules, type WorkerConfig } from "./config.js";
import type { Context } from "./context.js";
import { shareIdleDeps } from "./deps.js";
import { readControl } from "./control.js";
import { OpenCode } from "./dashboard/open-code.js";
import { dashboardOptions, isLoopback, startDashboard, type DashboardOptions, type RepoAnalyzerControl, type ScheduleControl, type TicketTrackerControl } from "./dashboard/server.js";
import { editableDir, rulesPath, seedEditable } from "./editable.js";
import { createEngine } from "./engine/engine.js";
import { createReviewer } from "./engine/reviewer.js";
import { Git } from "./git.js";
import { GitHub } from "./github/client.js";
import { formatChecks, runDoctor, runsInDocker, setupCommand, type Check } from "./doctor.js";
import { protectedBranches } from "./protected-branches.js";
import { exec, killAllChildren } from "./exec.js";
import { errorMessage, log } from "./log.js";
import { createQuestionChoices } from "./question-choices.js";
import { answerNote, syncQuestions, wasHandedOver } from "./questions.js";
import { reclaim, reconcile } from "./reconcile.js";
import { manualStart, type ManualStart } from "./manual.js";
import { hydrateMcpRedactions, sweepMcpConfigFiles } from "./mcp-store.js";
import { enqueueRun, isQueued } from "./queue-store.js";
import { repoPicker } from "./repo-picker.js";
import { hydrateAllDiskMaps, prepareMaps } from "./repo-map.js";
import { createMyTickets } from "./my-tickets.js";
import { withSavedRepos } from "./repo-catalog.js";
import { createMapQueue } from "./map-queue.js";
import { missingSecrets, Notify } from "./notifier/registry.js";
import { formatDecisions } from "./report.js";
import { engineRun, mapperContext, runTicket } from "./runner.js";
import { mapsEffort } from "./orchestrator.js";
import { claudeLogin } from "./onboarding/claude-login.js";
import { createSetupControl } from "./onboarding/control.js";
import { addressToOpen, planBeforeConfig, planBeforeWork, startError, startsManually, type StartFacts, type StartPlan } from "./onboarding/first-run.js";
import { createPrompt, yesNo } from "./onboarding/prompt.js";
import type { SetupControl } from "./onboarding/status.js";
import { confirmRules } from "./rules-file.js";
import { busySlots, closeOrphanRuns, isTicketActive, reserveTicket, watchControl } from "./runs.js";
import { select } from "./selector/select.js";
import { drainReviews, startSupervisor } from "./supervisor/supervisor.js";
import { runSetup } from "./setup.js";
import { pruneSharedDeps } from "./shared-deps.js";
import { seedBundledSkills } from "./skills-store.js";
import { closeOrphanStagingChecks } from "./staging-store.js";
import { saveTicketInfo } from "./ticket-info.js";
import { FixtureTracker } from "./tracker/fixture.js";
import { LinearTracker } from "./tracker/linear.js";
import type { Tracker, TrackerUser } from "./tracker/tracker.js";
import { getSecret, hydrateVaultRedactions, VAULT_SPECS, vaultVersion } from "./vault.js";
import { watchAll, watchMerges } from "./watcher.js";
import { activeWorktreeTickets, safeRepoKey } from "./worktree.js";

const MERGE_CHECK_MS = 30_000;

interface Args {
  command: string;
  target: string | null;
  fixtures: string | null;
  intervalSec: number;
  dashboard: boolean;
  manual: boolean;
  dry: boolean;
}

function parseArgs(argv: string[]): Args {
  const [command = "dry-run", ...rest] = argv;
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? (rest[i + 1] ?? null) : null;
  };
  const target = rest[0] && !rest[0].startsWith("--") ? rest[0] : null;
  return { command, target, fixtures: flag("--fixtures"), intervalSec: Number(flag("--interval") ?? 600), dashboard: rest.includes("--dashboard"), manual: rest.includes("--manual"), dry: rest.includes("--dry") };
}

function requiredSecret(name: string, allowMissing = false): string {
  const value = getSecret(name);
  if (value) return value;
  if (allowMissing) return "";
  throw new Error(`${name} is not set. Run ${setupCommand(process.env)}, or save it on the dashboard under Settings, Keys & Vault.`);
}

function makeTracker(args: Args, allowMissing = false): Tracker {
  if (args.fixtures) return new FixtureTracker(resolve(args.fixtures));
  return new LinearTracker(requiredSecret("LINEAR_API_KEY", allowMissing));
}

const configPath = (): string => resolve("worker.config.yml");

function loadFiles(): { config: WorkerConfig; rules: Rules } {
  return { config: withSavedRepos(loadWorkerConfig(configPath())), rules: loadRules(rulesPath()) };
}

function activeNotifiers(configured: string[]): string[] {
  const names = new Set(configured);
  if (!names.has("email") && missingSecrets("email").length === 0) names.add("email");
  if (!names.has("slack") && missingSecrets("slack").length === 0) names.add("slack");
  return [...names];
}

function makeContext(config: WorkerConfig, rules: Rules, tracker: Tracker, allowMissing = false): Context {
  const token = requiredSecret("GITHUB_TOKEN", allowMissing);
  return {
    config,
    rules,
    tracker,
    github: new GitHub(token),
    git: new Git(token, config.git, undefined, protectedBranches(rules)),
    engine: createEngine(rules),
    reviewer: createReviewer(rules),
    notify: new Notify(activeNotifiers(rules.notifiers), tracker, rules.notifyEvents),
    baseDir: editableDir(),
    runId: randomUUID().slice(0, 8),
  };
}

const autoRepoPicker = repoPicker();

async function dryRun(args: Args): Promise<void> {
  const { config, rules } = loadFiles();
  console.log(formatDecisions(await select(makeTracker(args), rules, config, autoRepoPicker)));
}

function halted(): boolean {
  const control = readControl();
  if (control.halted) log("pass.halted", { reason: control.reason, by: control.by });
  return control.halted;
}

function leftWithTeammate(ctx: Context, ticket: string): boolean {
  const { assignee, requiredLabels } = ctx.rules.pick;
  return assignee === null && requiredLabels.length === 0 && wasHandedOver(ticket);
}

async function pickAndRun(ctx: Context): Promise<Promise<void>> {
  const decisions = await select(ctx.tracker, ctx.rules, ctx.config, autoRepoPicker);
  const picked = decisions.filter(
    (d): d is Extract<typeof d, { picked: true }> => d.picked && !isTicketActive(d.ticket.identifier) && !isQueued(d.ticket.identifier) && !leftWithTeammate(ctx, d.ticket.identifier),
  );
  log("select", { picked: picked.map((d) => d.ticket.identifier), seen: decisions.length });
  const limit = Math.max(1, ctx.rules.limits.maxConcurrentRuns);
  const available = Math.max(0, limit - busySlots());
  const immediate = picked.slice(0, available);
  const overflow = picked.slice(available);
  for (const d of overflow) {
    const repos = d.repos ?? [d.repo];
    const { position } = enqueueRun(d.ticket.identifier, repos, "auto");
    log("queue.enqueued", { ticket: d.ticket.identifier, repos, position, reason: "auto" });
  }
  const runs = immediate.map((d) => {
    const release = reserveTicket(d.ticket.identifier);
    return runTicket({ ...ctx, runId: randomUUID().slice(0, 8) }, d.ticket, d.repos ?? [d.repo])
      .catch((err: unknown) => log("pick.run_error", { ticket: d.ticket.identifier, error: errorMessage(err) }))
      .finally(release);
  });
  return Promise.all(runs).then(() => undefined);
}

function missingKeys(): string[] {
  return ["LINEAR_API_KEY", "GITHUB_TOKEN"].filter((k) => !getSecret(k));
}

async function pass(ctx: Context, manual = false, starter?: ManualStart, background = false): Promise<void> {
  if (halted()) return;
  const missing = missingKeys();
  if (missing.length > 0) throw new Error(`Missing keys: ${missing.join(", ")}. Run ${setupCommand(process.env)}, or save them on the dashboard under Settings, Keys & Vault.`);
  trimLogsDaily(ctx.rules.limits.keepLogsDays);
  await ctx.git.pruneWorktrees(activeWorktreeTickets()).catch((err: unknown) => log("worktree.prune_error", { error: errorMessage(err) }));
  await pruneSharedDeps().catch((err: unknown) => log("deps.prune_error", { error: errorMessage(err) }));
  await reconcile(ctx).catch((err: unknown) => log("reconcile.error", { error: errorMessage(err) }));
  const newlyAnswered = await syncQuestions(ctx).catch((err: unknown) => {
    log("question.sync_error", { error: errorMessage(err) });
    return [];
  });
  if (starter?.resumeQuestion) {
    for (const q of newlyAnswered) {
      if (!q.run || isTicketActive(q.ticket) || isQueued(q.ticket)) continue;
      await starter.resumeQuestion(q.run, answerNote(q.decision, q.answer)).catch((err: unknown) => log("question.resume_error", { question: q.id, ticket: q.ticket, error: errorMessage(err) }));
    }
  }
  const picked = manual ? null : await pickAndRun(ctx);
  if (picked && !background) await picked;
  if (halted()) return;
  await watchAll(ctx);
  const repoFor = (key: string) => ctx.config.repos.find((r) => safeRepoKey(r.github) === key) ?? {};
  await shareIdleDeps(() => halted() || busySlots() > 0, repoFor).catch((err: unknown) => log("deps.share_error", { error: errorMessage(err) }));
}

function liveContext(args: Args, allowMissing = false): Context {
  if (args.fixtures) throw new Error("--fixtures only works with dry-run");
  const { config, rules } = loadFiles();
  if (args.dry) return makeContext(config, rules, makeTracker(args, allowMissing), allowMissing);
  closeOrphanRuns();
  watchControl();
  return makeContext(config, rules, makeTracker(args, allowMissing), allowMissing);
}

function resolveDashboardToken(): string | null {
  return getSecret("DASHBOARD_TOKEN")?.trim() || process.env.FOREMAN_DB_KEY?.trim() || null;
}

async function analyzeRepo(ctx: Context, name: string): Promise<string | null> {
  const repo = ctx.config.repos.find((r) => r.name === name);
  if (!repo) return `unknown repository: ${name}`;
  const ws = await ctx.git.createWorkspace(repo.github);
  try {
    const base = await ctx.git.baseBranch(repo.github, ctx.rules.pr.baseBranch);
    await ctx.git.checkoutWorktree(ws, repo.github, base, { detach: true });
    const start = await ctx.git.head(ws);
    const mapCtx = mapperContext(ctx);
    const target = { name: repo.name, github: repo.github, ws, start, base };
    const failures = await prepareMaps(ctx, [target], (w, prompt, budget) => engineRun(mapCtx, w, prompt, budget, { effort: mapsEffort(ctx.rules) }), true);
    return failures.get(repo.name) ?? null;
  } finally {
    await ctx.git.removeWorktree(ws.repoDir).catch(() => undefined);
    await ctx.git.cleanup(ws).catch(() => undefined);
  }
}

function createRepoAnalyzer(current: () => Context): RepoAnalyzerControl {
  const queue = createMapQueue((name) => analyzeRepo(current(), name));
  return {
    analyzing: queue.analyzing,
    waiting: queue.waiting,
    errorFor: queue.errorFor,
    analyze: async (name) => {
      if (!current().config.repos.some((r) => r.name === name)) throw new Error(`unknown repository: ${name}`);
      queue.add(name);
      return { started: name };
    },
  };
}

function createTicketTracker(current: () => Context): TicketTrackerControl {
  let cached: { team: string; at: number; list: string[] } | null = null;
  let cachedUsers: { team: string; at: number; list: TrackerUser[] } | null = null;
  const fallback = (ctx: Context): string[] => {
    const raw = [...ctx.rules.pick.statuses, ctx.rules.statuses.working, ctx.rules.statuses.done, ctx.rules.statuses.merged, ctx.rules.statuses.deployed].filter((s): s is string => Boolean(s));
    return [...new Set(raw)];
  };
  return {
    async statuses() {
      const ctx = current();
      const team = ctx.rules.pick.team;
      if (cached && cached.team === team && Date.now() - cached.at < 5 * 60_000) return cached.list;
      const list = ctx.tracker.listStatuses ? await ctx.tracker.listStatuses(team).catch(() => fallback(ctx)) : fallback(ctx);
      cached = { team, at: Date.now(), list };
      return list;
    },
    async users() {
      const ctx = current();
      const team = ctx.rules.pick.team;
      if (cachedUsers && cachedUsers.team === team && Date.now() - cachedUsers.at < 5 * 60_000) return cachedUsers.list;
      const list = ctx.tracker.listUsers ? await ctx.tracker.listUsers(team).catch(() => []) : [];
      cachedUsers = { team, at: Date.now(), list };
      return list;
    },
    async getTicket(identifier: string) {
      const ctx = current();
      const ticket = await ctx.tracker.getTicket(identifier);
      return saveTicketInfo(ticket);
    },
    async setStatus(identifier: string, status: string) {
      const ctx = current();
      const ticket = await ctx.tracker.getTicket(identifier);
      await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, status);
      return saveTicketInfo(ticket, status);
    },
    async setAssignee(identifier: string, assigneeId: string | null) {
      const ctx = current();
      if (!ctx.tracker.setAssignee) throw new Error("tracker does not support assigning tickets");
      const ticket = await ctx.tracker.getTicket(identifier);
      const users = await this.users();
      const matched = assigneeId ? users.find((u) => u.id === assigneeId) : null;
      await ctx.tracker.setAssignee(ticket.id, assigneeId);
      return saveTicketInfo(ticket, undefined, { id: assigneeId, name: matched?.name ?? null });
    },
  };
}

function setupControl(current?: () => Context, scheduler?: ScheduleControl): SetupControl {
  const files = () => current?.() ?? loadFiles();
  return createSetupControl({
    config: () => files().config,
    rules: () => files().rules,
    hasKey: (name) => getSecret(name) !== null,
    autoPick: (rules) => !startsManually(rules, scheduler?.defaultManual ?? false),
    runsInDocker: runsInDocker(process.env),
    checks: () => systemChecks(files()),
    saveConfirmed: (autoPick) => confirmRules(rulesPath(), autoPick),
    onConfirmed: () => scheduler?.reschedule(),
  });
}

function oneTimeCode(opts: DashboardOptions): { openCode: OpenCode; code: string } | null {
  if (!process.stdout.isTTY || !isLoopback(opts.host) || !resolveDashboardToken()) return null;
  const openCode = new OpenCode();
  return { openCode, code: openCode.create() };
}

function printDashboard(url: string, code?: string): void {
  console.log(`Dashboard on ${addressToOpen(url, process.env)}`);
  if (!code) return;
  console.log(`\n  Open this link, it unlocks the dashboard once and works for 10 minutes:\n  ${url.split(" ")[0]}/#open=${code}\n`);
}

async function dashboard(manual?: ManualStart, current?: () => Context, scheduler?: ScheduleControl): Promise<void> {
  const opts = dashboardOptions(process.env, rulesPath(), configPath());
  const archAnalyzer = current ? createRepoAnalyzer(current) : undefined;
  const ticketTracker = current ? createTicketTracker(current) : undefined;
  const chat = current ? createChatControl(current) : undefined;
  const myTickets = current && manual ? createMyTickets(current, manual) : undefined;
  const questionChoices = current && manual ? createQuestionChoices(current, manual) : undefined;
  const comms = current
    ? {
        approve: (id: number, body?: string) => approveAndSendCommunication(id, current(), body),
        reject: (id: number) => rejectCommunication(id),
      }
    : undefined;
  const oneTime = oneTimeCode(opts);
  const setup = setupControl(current, scheduler);
  const url = await startDashboard({ ...opts, setup, openCode: oneTime?.openCode, resolveToken: resolveDashboardToken, guidelinesDir: editableDir(), manual, archAnalyzer, ticketTracker, scheduler, chat, comms, myTickets, questionChoices });
  printDashboard(url, oneTime?.code);
  chat?.resumePending();
}

let lastVaultVersion = -1;

function reloadRules(ctx: Context, args: Args, allowMissing = false): Context {
  try {
    const rules = loadRules(rulesPath());
    const v = vaultVersion();
    const rulesChanged = JSON.stringify(rules) !== JSON.stringify(ctx.rules);
    const vaultChanged = v !== lastVaultVersion;
    if (!rulesChanged && !vaultChanged) return ctx;
    lastVaultVersion = v;
    if (rulesChanged) log("rules.reloaded", {});
    if (vaultChanged) log("vault.reloaded", {});
    const tracker = vaultChanged ? makeTracker(args, allowMissing) : ctx.tracker;
    return makeContext(ctx.config, rules, tracker, allowMissing);
  } catch (err) {
    log("rules.invalid", { error: errorMessage(err), keeping: "the last good rules" });
    return ctx;
  }
}

async function checkedPass(ctx: Context, manual: boolean, starter?: ManualStart): Promise<void> {
  try {
    await pass({ ...ctx, runId: randomUUID().slice(0, 8) }, manual, starter, true);
    clearProblem();
  } catch (err) {
    log("pass.error", { error: errorMessage(err) });
    reportProblem(errorMessage(err));
  }
}

async function checkedWatch(ctx: Context): Promise<void> {
  if (halted()) return;
  await watchAll({ ...ctx, runId: randomUUID().slice(0, 8) }).catch((err: unknown) => log("watcher.poll_error", { error: errorMessage(err) }));
}

async function watchMergesForever(current: () => Context): Promise<never> {
  let lastError = "";
  for (;;) {
    await sleep(MERGE_CHECK_MS);
    try {
      if (missingKeys().length === 0) await watchMerges({ ...current(), runId: randomUUID().slice(0, 8) });
      lastError = "";
    } catch (err) {
      const error = errorMessage(err);
      if (error !== lastError) log("watcher.merge_check_error", { error });
      lastError = error;
    }
  }
}

function effectiveSchedule(ctx: Context, args: Args): { manual: boolean; intervalMinutes: number; watchPollSeconds: number; activeHours: string | null } {
  const sched = ctx.rules.schedule;
  return {
    manual: startsManually(ctx.rules, args.manual),
    intervalMinutes: sched.intervalMinutes ?? Math.max(1, Math.round(args.intervalSec / 60)),
    watchPollSeconds: ctx.rules.watch.pollSeconds,
    activeHours: sched.activeHours,
  };
}

async function interruptibleSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0 || signal.aborted) return !signal.aborted;
  try {
    await sleep(ms, undefined, { signal });
    return true;
  } catch {
    return false;
  }
}

async function daemon(args: Args): Promise<never> {
  if (args.manual && !args.dashboard) throw new Error("--manual needs --dashboard, runs are started from the dashboard");
  const allowMissing = args.dashboard;
  lastVaultVersion = vaultVersion();
  let ctx = liveContext(args, allowMissing);
  const current = (): Context => {
    ctx = reloadRules(ctx, args, allowMissing);
    return { ...ctx, config: withSavedRepos(ctx.config) };
  };

  let wake: AbortController | null = null;
  let runNowFlag = false;
  let rescheduleFlag = false;
  let passRunning = false;
  let lastPassMs = Date.now();

  const scheduler: ScheduleControl = {
    get defaultManual() {
      return args.manual || !current().rules.confirmed;
    },
    defaultIntervalSec: args.intervalSec,
    triggerPassNow() {
      if (passRunning) return { started: false, running: true };
      runNowFlag = true;
      wake?.abort();
      return { started: true, running: false };
    },
    reschedule() {
      rescheduleFlag = true;
      const eff = effectiveSchedule(current(), args);
      const nextMs = Math.max(Date.now() + 2000, lastPassMs + eff.intervalMinutes * 60_000);
      saveSchedule(new Date(nextMs), eff.manual, {
        intervalMinutes: eff.intervalMinutes,
        watchPollSeconds: eff.watchPollSeconds,
        activeHours: eff.activeHours,
        outsideActiveHours: !isWithinActiveHours(eff.activeHours),
        runningPass: passRunning,
      });
      wake?.abort();
    },
  };

  startSupervisor(() => current().rules);
  closeOrphanRuns(true);
  closeOrphanStagingChecks();
  const manual = args.dashboard ? manualStart(current) : undefined;
  if (args.dashboard) await dashboard(manual, current, scheduler);
  if (manual?.drain) void manual.drain();
  void watchMergesForever(current);
  if (effectiveSchedule(current(), args).manual) log("daemon.manual", { note: "no auto pick, start runs from the dashboard" });

  for (;;) {
    const activeCtx = current();
    const eff = effectiveSchedule(activeCtx, args);
    const withinHours = isWithinActiveHours(eff.activeHours);
    const effectiveManual = eff.manual || !withinHours;
    passRunning = true;
    runNowFlag = false;
    saveSchedule(new Date(Date.now() + eff.intervalMinutes * 60_000), eff.manual, {
      intervalMinutes: eff.intervalMinutes,
      watchPollSeconds: eff.watchPollSeconds,
      activeHours: eff.activeHours,
      outsideActiveHours: !withinHours,
      runningPass: true,
      checkingPrs: false,
    });
    await checkedPass(activeCtx, effectiveManual, manual);
    if (manual?.drain) void manual.drain();
    passRunning = false;
    lastPassMs = Date.now();

    let nextAtMs = lastPassMs + effectiveSchedule(current(), args).intervalMinutes * 60_000;
    for (;;) {
      if (runNowFlag) break;
      const loopCtx = current();
      const loopEff = effectiveSchedule(loopCtx, args);
      if (rescheduleFlag) {
        rescheduleFlag = false;
        nextAtMs = lastPassMs + loopEff.intervalMinutes * 60_000;
      }
      const left = nextAtMs - Date.now();
      if (left <= 0) break;
      const waitMs = Math.min(loopEff.watchPollSeconds * 1000, left);
      saveSchedule(new Date(nextAtMs), loopEff.manual, {
        nextWatchAt: new Date(Date.now() + waitMs).toISOString(),
        lastPassAt: new Date(lastPassMs).toISOString(),
        intervalMinutes: loopEff.intervalMinutes,
        watchPollSeconds: loopEff.watchPollSeconds,
        activeHours: loopEff.activeHours,
        outsideActiveHours: !isWithinActiveHours(loopEff.activeHours),
        runningPass: false,
        checkingPrs: false,
      });
      wake = new AbortController();
      const completed = await interruptibleSleep(waitMs, wake.signal);
      wake = null;
      if (!completed) continue;
      if (Date.now() >= nextAtMs) continue;
      saveSchedule(new Date(nextAtMs), loopEff.manual, { checkingPrs: true });
      await checkedWatch(current());
    }
  }
}

async function runOnce(args: Args): Promise<void> {
  const ctx = liveContext(args);
  const stop = startSupervisor(() => ctx.rules);
  try {
    await pass(ctx);
    await drainReviews(ctx.rules);
  } finally {
    stop();
  }
}

function doctorEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const spec of VAULT_SPECS) {
    const val = getSecret(spec.key);
    if (val) env[spec.key] = val;
  }
  return env;
}

async function systemChecks({ config, rules }: { config: WorkerConfig; rules: Rules }): Promise<Check[]> {
  const env = doctorEnv();
  const linear = new LinearTracker(env.LINEAR_API_KEY ?? "");
  const github = new GitHub(env.GITHUB_TOKEN ?? "");
  return runDoctor({
    rules,
    config,
    env,
    catalog: (team) => linear.catalog(team),
    canPush: (repo) => github.canPush(repo),
    canReadChecks: (repo) => github.canReadChecks(repo),
    cliVersion: (binary) => exec(binary, ["--version"], { timeoutMs: 30_000 }),
    claudeLogin: () => claudeLogin(env),
  });
}

async function doctor(): Promise<void> {
  const checks = await systemChecks(loadFiles());
  console.log(formatChecks(checks));
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}

async function reclaimTicket(args: Args): Promise<void> {
  if (!args.target) throw new Error("Usage: reclaim ENG-123");
  await reclaim(liveContext(args), args.target);
}

async function setup(startsAfter: boolean): Promise<void> {
  await runSetup({ folder: resolve("."), rulesPath: rulesPath(), startsAfter, checks: () => systemChecks(loadFiles()) });
}

async function wantsSetup(): Promise<boolean> {
  const prompt = createPrompt();
  try {
    return await yesNo(prompt, "Setup is not finished. Continue it now?", true);
  } finally {
    prompt.close();
  }
}

function startFacts(args: Args): StartFacts {
  return {
    command: args.command,
    dashboard: args.dashboard,
    manual: args.manual,
    fixtures: args.fixtures !== null,
    hasConfig: existsSync(configPath()),
    terminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
  };
}

async function follow(plan: StartPlan, args: Args): Promise<boolean> {
  if (plan === "go") return false;
  if (plan === "no-config" || plan === "not-confirmed") throw startError(plan, setupCommand(process.env));
  if (plan === "ask" && !(await wantsSetup())) return false;
  await setup(args.command === "daemon");
  return true;
}

function prepareFiles(): void {
  const config = withSavedRepos(loadWorkerConfig(configPath()));
  seedEditable(config);
  setOutboundPolicyProvider(() => loadRules(rulesPath()).outbound);
  hydrateAllDiskMaps(config.repos);
  seedBundledSkills(resolve("skills"));
}

async function getReady(args: Args): Promise<void> {
  const facts = startFacts(args);
  const setupRan = await follow(planBeforeConfig(facts), args);
  if (!existsSync(configPath())) throw startError("no-config", setupCommand(process.env));
  prepareFiles();
  const ranNow = await follow(planBeforeWork(facts, loadRules(rulesPath()), setupRan), args);
  if (ranNow) await follow(planBeforeWork(facts, loadRules(rulesPath()), true), args);
  if ((setupRan || ranNow) && args.command === "daemon") console.log("\nStarting Foreman now.");
}

async function runCommand(args: Args): Promise<void> {
  if (args.command === "dry-run") return dryRun(args);
  if (args.command === "run-once") return runOnce(args);
  if (args.command === "watch-once") return watchAll(liveContext(args), { dry: args.dry });
  if (args.command === "daemon") return daemon(args);
  if (args.command === "doctor") return doctor();
  if (args.command === "reclaim") return reclaimTicket(args);
  if (args.command === "dashboard") return dashboard();
  throw new Error(`Unknown command "${args.command}", use setup, doctor, dry-run, run-once, watch-once, reclaim, dashboard or daemon`);
}

async function main(): Promise<void> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  hydrateVaultRedactions();
  hydrateMcpRedactions();
  sweepMcpConfigFiles();
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "setup") return setup(false);
  await getReady(args);
  await runCommand(args);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    killAllChildren();
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}

main().catch((err: unknown) => {
  console.error(errorMessage(err));
  process.exit(1);
});
