import { createFolderPool, type CheckFolders } from "./check-folders.js";
import { openPullFor } from "./claim.js";
import type { Context } from "./context.js";
import { readControl } from "./control.js";
import { capReason, usageToday } from "./guardrails.js";
import { clip, errorMessage, log } from "./log.js";
import { StartRefused, type ManualStart } from "./manual.js";
import { createMapQueue } from "./map-queue.js";
import { withoutMarkers } from "./markers.js";
import { recordModelPhase } from "./model-phases.js";
import { fallbackFor, resolvePhaseEffort, slotEffort } from "./orchestrator.js";
import { openPrStatuses, prStatuses, prUrls, type PrStatus } from "./pr-status.js";
import { findQuestion, pendingQuestion } from "./questions.js";
import { queuePosition } from "./queue-store.js";
import { isTicketActive, loadRuns, type RunRecord } from "./runs.js";
import type { TicketAnswer, TicketCheck, TicketGroup } from "./ticket-check-schema.js";
import { CHECK_PHASE, savedCheck, saveAnswers, savedChecks, saveCheck, saveChoice, withCheckSpend, type SavedCheck } from "./ticket-check-store.js";
import { createHandOver, createTicketPeople, personNamed, type HandOver } from "./ticket-people.js";
import { createTicketStarts, type StartStage, type StartView } from "./ticket-start.js";
import { checkPrompt, type CheckExtras, contentKey, ourRepoNames, ourRepos, parseCheck } from "./ticket-check.js";
import { saveTicketInfo } from "./ticket-info.js";
import type { TrackerPerson } from "./tracker/tracker.js";
import type { Ticket } from "./types.js";

export const CHECK_BUDGET_USD = 1;
const CHECKS_AT_ONCE = 2;
const CHECK_TIMEOUT_MS = 10 * 60_000;
const LIST_FRESH_MS = 60_000;
const HALT_POLL_MS = 2000;
const NOTES_LIMIT = 4000;
const PR_ROWS = 1000;
const READ_TOOLS = ["Read", "Glob", "Grep"];

export interface OpenPr {
  url: string;
  ready: boolean;
}

export interface MyTicket {
  ticket: string;
  title: string;
  url: string;
  status: string;
  labels: string[];
  estimate: number | null;
  inFlow: boolean;
  needsMove: boolean;
  otherTeam: boolean;
  foreman: "running" | "queued" | null;
  lastRun: { id: string; status: string } | null;
  openPrs: OpenPr[];
  start: StartView | null;
  answers: TicketAnswer[];
  suggested: { id: string; name: string } | null;
  progress: "checking" | "waiting" | null;
  error: string | null;
  group: TicketGroup | null;
  moved: boolean;
  stale: boolean;
  check: TicketCheck | null;
  costUsd: number;
  checkedAt: string | null;
}

export interface MyTicketsView {
  tickets: MyTicket[];
  people: { id: string; name: string }[];
  loadedAt: string;
  startStatus: string;
  repos: string[];
  budgetUsd: number;
  leftTodayUsd: number | null;
  model: string;
  blocked: string | null;
}

export interface ApproveInput {
  notes: string;
  moveStatus: boolean;
}

const LIVE_STATUSES = ["Deployed in Production"];

export interface MyTicketDetails {
  ticket: string;
  description: string;
  comments: { id: string; author: string | null; body: string; createdAt: string }[];
}

export interface MyTicketsControl {
  list(fresh: boolean): Promise<MyTicketsView>;
  details(ticket: string): Promise<MyTicketDetails>;
  check(tickets: string[]): Promise<{ queued: string[] }>;
  cancelWaiting(): string[];
  move(ticket: string, group: TicketGroup | null): Promise<{ ticket: string; group: TicketGroup | null }>;
  approve(ticket: string, input: ApproveInput): Promise<{ starting: string }>;
  answer(ticket: string, answers: TicketAnswer[]): Promise<{ queued: string[] }>;
  assign(ticket: string, input: HandOver): Promise<{ ticket: string; assignee: string }>;
}

function same(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isStartStatus(ctx: Context, status: string): boolean {
  return ctx.rules.pick.statuses.some((s) => same(s, status));
}

function isOtherTeam(ctx: Context, id: string): boolean {
  return !id.toUpperCase().startsWith(`${ctx.rules.pick.team.toUpperCase()}-`);
}

function isInFlow(ctx: Context, status: string): boolean {
  const { done, merged, deployed } = ctx.rules.statuses;
  return [done, merged, deployed, ...LIVE_STATUSES].some((s) => Boolean(s) && same(s as string, status));
}

function checkBlock(ctx: Context): string | null {
  const control = readControl();
  if (control.halted) return "Foreman is stopped. Resume it to check tickets.";
  if (ctx.engine.name !== "claude-code") return "Ticket checks need the claude-code engine.";
  return capReason({ ...ctx.rules.guardrails, maxRunsPerDay: null }, withCheckSpend(usageToday(loadRuns())));
}

function leftToday(ctx: Context): number | null {
  const cap = ctx.rules.guardrails.dailyCostCapUsd;
  if (cap === null) return null;
  return Math.max(0, cap - withCheckSpend(usageToday(loadRuns())).spentUsd);
}

function checkModel(ctx: Context): string {
  if (ctx.rules.orchestrator.enabled) return ctx.rules.orchestrator.executeModel;
  return ctx.rules.engines["claude-code"]?.model ?? "sonnet";
}

function abortOnHalt(): { signal: AbortSignal; done: () => void } {
  const abort = new AbortController();
  const timer = setInterval(() => {
    if (readControl().halted) abort.abort();
  }, HALT_POLL_MS);
  timer.unref();
  return { signal: abort.signal, done: () => clearInterval(timer) };
}

function costOf(err: unknown): number {
  const cost = (err as { costUsd?: unknown }).costUsd;
  return typeof cost === "number" ? cost : 0;
}

async function askAgent(ctx: Context, ticket: Ticket, opened: CheckFolders, extras: CheckExtras): Promise<{ result: TicketCheck; costUsd: number; model: string }> {
  const comments = await ctx.tracker.comments(ticket.id);
  const model = checkModel(ctx);
  const effort = resolvePhaseEffort(slotEffort(ctx.rules, "execute"), "execute", "standard");
  const record = (costUsd: number, summary: string) =>
    recordModelPhase({ ticket: ticket.identifier, repo: opened.folders.map((f) => f.repo).join(", "), phase: CHECK_PHASE, model, effort, costUsd, summary });
  const halt = abortOnHalt();
  try {
    const res = await ctx.engine.run({
      cwd: opened.root,
      outDir: opened.outDir,
      prompt: checkPrompt(ticket, comments, opened.folders, opened.unread, extras),
      guidelines: "",
      repoInstructions: "",
      budgetUsd: CHECK_BUDGET_USD,
      timeoutMs: CHECK_TIMEOUT_MS,
      stallMs: ctx.rules.limits.stallMinutes * 60_000,
      model,
      fallbackModel: fallbackFor(model, ctx.rules.engines["claude-code"]?.fallbackModel ?? null),
      effort,
      allowedTools: READ_TOOLS,
      access: "read",
      signal: halt.signal,
      phase: CHECK_PHASE,
    });
    record(res.costUsd, "completed");
    return { result: { ...parseCheck(res.output, ourRepoNames(ctx.config)), unread: opened.unread }, costUsd: res.costUsd, model };
  } catch (err) {
    if (costOf(err) > 0) record(costOf(err), `failed: ${clip(errorMessage(err), 160)}`);
    throw err;
  } finally {
    halt.done();
  }
}

function newestRuns(): Map<string, RunRecord> {
  const out = new Map<string, RunRecord>();
  for (const run of loadRuns()) {
    const key = run.ticket.toUpperCase();
    if (!run.parent && !out.has(key)) out.set(key, run);
  }
  return out;
}

function openPrsByTicket(): Map<string, PrStatus[]> {
  const out = new Map<string, PrStatus[]>();
  for (const status of openPrStatuses(PR_ROWS)) {
    const key = status.ticket.toUpperCase();
    out.set(key, [...(out.get(key) ?? []), status]);
  }
  return out;
}

function notWatchedYet(run: RunRecord | undefined): OpenPr[] {
  if (run?.status !== "review") return [];
  return prUrls(run.pr ?? null)
    .filter((url) => prStatuses([url]).length === 0)
    .map((url) => ({ url, ready: false }));
}

function openPrsOf(statuses: PrStatus[] | undefined, run: RunRecord | undefined): OpenPr[] {
  return [...(statuses ?? []).map((s) => ({ url: s.pr, ready: s.ready })), ...notWatchedYet(run)];
}

function foremanState(ticket: string): MyTicket["foreman"] {
  if (queuePosition(ticket) !== null) return "queued";
  return isTicketActive(ticket) ? "running" : null;
}

function approvalNotes(check: TicketCheck, answers: TicketAnswer[], extra: string): string {
  const parts = [
    extra,
    answers.length > 0 ? `Answers from the engineer:\n${answers.map((a) => `${a.ask}\nAnswer: ${a.answer}`).join("\n")}` : "",
    `Plan from the ticket check:\n${check.plan.map((step, i) => `${i + 1}. ${step}`).join("\n")}`,
    check.files.length > 0 ? `Likely files: ${check.files.join(", ")}` : "",
  ];
  return parts.filter(Boolean).join("\n\n").slice(0, NOTES_LIMIT);
}

function approvedCheck(saved: SavedCheck | null, ticket: Ticket): TicketCheck {
  const id = ticket.identifier;
  if (!saved?.result) throw new StartRefused(`${id} has not been checked yet`);
  if ((saved.choice ?? saved.result.verdict) !== "foreman") throw new StartRefused(`${id} is not in the Foreman group`);
  if (saved.contentKey !== contentKey(ticket)) throw new StartRefused(`${id} changed on Linear after the check. Check it again first.`);
  if (saved.result.repos.length === 0) throw new StartRefused(`The check named no repo for ${id}. Use Start run and pick one.`);
  if (saved.result.outsideRepos.length > 0) throw new StartRefused(`${id} also needs ${saved.result.outsideRepos.join(", ")}, which Foreman does not cover`);
  return saved.result;
}

function refuseLocally(ctx: Context, ticket: Ticket, moveStatus: boolean): void {
  const id = ticket.identifier;
  if (isOtherTeam(ctx, id)) throw new StartRefused(`Foreman works on ${ctx.rules.pick.team} tickets only, and ${id} is on another team`);
  if (!isStartStatus(ctx, ticket.status) && !moveStatus) throw new StartRefused(`${id} is in "${ticket.status}". Foreman starts from ${ctx.rules.pick.statuses[0]}.`);
}

async function refuseUnstartable(ctx: Context, ticket: Ticket, repos: string[]): Promise<void> {
  const id = ticket.identifier;
  const githubs = ctx.config.repos.filter((r) => repos.includes(r.name)).map((r) => r.github);
  const waiting = pendingQuestion(await ctx.tracker.comments(ticket.id));
  if (waiting && findQuestion(waiting.id)?.status !== "answered") throw new StartRefused(`${id} has a question waiting for your answer`);
  const open = await openPullFor(ctx, githubs, id);
  if (open) throw new StartRefused(`${id} already has an open Foreman PR: ${open}`);
}

function suggestedPerson(people: TrackerPerson[], check: TicketCheck | null): MyTicket["suggested"] {
  const person = check ? personNamed(people, check.assignee) : null;
  return person ? { id: person.id, name: person.name } : null;
}

export function createMyTickets(current: () => Context, manual: Pick<ManualStart, "start" | "isStarting">): MyTicketsControl {
  const folders = createFolderPool(current);
  const people = createTicketPeople(current);
  const handOver = createHandOver(current);
  const starts = createTicketStarts(manual);
  let cached: { at: number; tickets: Ticket[] } | null = null;

  async function runCheck(id: string): Promise<string | null> {
    const blocked = checkBlock(current());
    if (blocked) return blocked;
    return folders.use(async (opened) => {
      const ctx = current();
      const ticket = await ctx.tracker.getTicket(id);
      const { result, costUsd, model } = await askAgent(ctx, ticket, opened, { answers: savedCheck(id)?.answers ?? [], people: await people.others() });
      saveCheck({ ticket: id, contentKey: contentKey(ticket), result, costUsd, model });
      log("tickets.checked", { ticket: id, verdict: result.verdict, costUsd });
      return null;
    });
  }

  const queue = createMapQueue(runCheck, CHECKS_AT_ONCE, "tickets.check_error");

  async function openTickets(fresh: boolean): Promise<{ at: number; tickets: Ticket[] }> {
    if (!fresh && cached && Date.now() - cached.at < LIST_FRESH_MS) return cached;
    const { tracker, rules } = current();
    if (!tracker.openTickets) throw new StartRefused("this tracker cannot list your tickets");
    const me = await tracker.resolveUser(rules.pick.assignee ?? "me");
    if (!me) throw new StartRefused("Linear did not say who you are");
    const tickets = await tracker.openTickets(me);
    for (const ticket of tickets) saveTicketInfo(ticket);
    cached = { at: Date.now(), tickets };
    return cached;
  }

  async function requireMine(id: string): Promise<Ticket> {
    const { tickets } = await openTickets(false);
    const ticket = tickets.find((t) => t.identifier === id);
    if (!ticket) throw new StartRefused(`${id} is not an open ticket assigned to you`);
    return ticket;
  }

  function requireIdle(id: string): void {
    if (isTicketActive(id) || queuePosition(id) !== null || starts.busy(id)) throw new StartRefused(`${id} is already running or queued`);
  }

  function dropFromList(id: string): void {
    if (cached) cached = { ...cached, tickets: cached.tickets.filter((t) => t.identifier !== id) };
  }

  function progressOf(id: string): MyTicket["progress"] {
    if (queue.waiting().includes(id)) return "waiting";
    return queue.analyzing().includes(id) ? "checking" : null;
  }

  function toView(ctx: Context, ticket: Ticket, saved: SavedCheck | undefined, run: RunRecord | undefined, openPrs: OpenPr[], others: TrackerPerson[]): MyTicket {
    const id = ticket.identifier;
    const check = saved?.result ?? null;
    return {
      ticket: id,
      title: ticket.title,
      url: ticket.url,
      status: ticket.status,
      labels: ticket.labels,
      estimate: ticket.estimate,
      inFlow: isInFlow(ctx, ticket.status),
      needsMove: !isStartStatus(ctx, ticket.status),
      otherTeam: isOtherTeam(ctx, id),
      foreman: foremanState(id),
      lastRun: run ? { id: run.id, status: run.status } : null,
      openPrs,
      start: starts.view(id),
      answers: saved?.answers ?? [],
      suggested: suggestedPerson(others, check),
      progress: progressOf(id),
      error: queue.errorFor(id),
      group: saved?.choice ?? check?.verdict ?? null,
      moved: Boolean(saved?.choice),
      stale: check !== null && saved?.contentKey !== contentKey(ticket),
      check,
      costUsd: saved?.costUsd ?? 0,
      checkedAt: saved?.checkedAt ?? null,
    };
  }

  async function startApproved(ctx: Context, ticket: Ticket, check: TicketCheck, notes: string, stage: (next: StartStage) => void): Promise<void> {
    const moved = !isStartStatus(ctx, ticket.status);
    const team = ctx.rules.pick.team;
    if (moved) {
      stage("moving");
      await ctx.tracker.setStatus(ticket.id, team, ctx.rules.pick.statuses[0]!);
    }
    stage("claiming");
    try {
      await manual.start(ticket.identifier, check.repos, approvalNotes(check, savedCheck(ticket.identifier)?.answers ?? [], notes));
    } catch (err) {
      if (moved) await ctx.tracker.setStatus(ticket.id, team, ticket.status).catch((e: unknown) => log("tickets.status_restore_error", { ticket: ticket.identifier, error: errorMessage(e) }));
      throw err;
    }
  }

  async function startInBackground(id: string, input: ApproveInput, stage: (next: StartStage) => void): Promise<void> {
    const ctx = current();
    const fresh = await ctx.tracker.getTicket(id);
    const check = approvedCheck(savedCheck(id), fresh);
    refuseLocally(ctx, fresh, input.moveStatus);
    await refuseUnstartable(ctx, fresh, check.repos);
    try {
      await startApproved(ctx, fresh, check, input.notes, stage);
    } finally {
      cached = null;
    }
  }

  async function check(ids: string[]): Promise<{ queued: string[] }> {
    const blocked = checkBlock(current());
    if (blocked) throw new StartRefused(blocked);
    const wanted = [...new Set(ids.map((id) => id.toUpperCase()))];
    for (const id of wanted) await requireMine(id);
    const busy = new Set(queue.analyzing());
    const queued = wanted.filter((id) => !busy.has(id));
    for (const id of queued) {
      starts.forget(id);
      queue.add(id);
    }
    return { queued };
  }

  return {
    async list(fresh) {
      const [{ at, tickets }, others] = await Promise.all([openTickets(fresh), people.others()]);
      const ctx = current();
      const saved = savedChecks();
      const runs = newestRuns();
      const pulls = openPrsByTicket();
      const viewOf = (t: Ticket): MyTicket => {
        const key = t.identifier.toUpperCase();
        const run = runs.get(key);
        return toView(ctx, t, saved.get(t.identifier), run, openPrsOf(pulls.get(key), run), others);
      };
      const configured = ourRepos(ctx.config).map((r) => r.name.toLowerCase());
      return {
        tickets: tickets.map(viewOf),
        people: others.map(({ id, name }) => ({ id, name })),
        loadedAt: new Date(at).toISOString(),
        startStatus: ctx.rules.pick.statuses[0] ?? "",
        repos: ourRepoNames(ctx.config).filter((name) => configured.includes(name.toLowerCase())),
        budgetUsd: CHECK_BUDGET_USD,
        leftTodayUsd: leftToday(ctx),
        model: checkModel(ctx),
        blocked: checkBlock(ctx),
      };
    },

    async details(ticket) {
      const mine = await requireMine(ticket.toUpperCase());
      const comments = await current().tracker.comments(mine.id);
      return {
        ticket: mine.identifier,
        description: mine.description,
        comments: comments.map(({ id, author, body, createdAt }) => ({ id, author: author ?? null, body: withoutMarkers(body), createdAt })),
      };
    },

    check,

    cancelWaiting: () => queue.clearWaiting(),

    async move(ticket, group) {
      const id = ticket.toUpperCase();
      await requireMine(id);
      starts.forget(id);
      saveChoice(id, group);
      return { ticket: id, group };
    },

    async approve(ticket, input) {
      const id = ticket.toUpperCase();
      const mine = await requireMine(id);
      const { repos } = approvedCheck(savedCheck(id), mine);
      requireIdle(id);
      refuseLocally(current(), mine, input.moveStatus);
      log("tickets.approved", { ticket: id, repos, by: "dashboard" });
      starts.begin(id, (stage) => startInBackground(id, input, stage));
      return { starting: id };
    },

    async answer(ticket, answers) {
      const id = ticket.toUpperCase();
      await requireMine(id);
      requireIdle(id);
      if (queue.analyzing().includes(id)) throw new StartRefused(`${id} is being checked right now`);
      const blocked = checkBlock(current());
      if (blocked) throw new StartRefused(blocked);
      saveAnswers(id, answers);
      saveChoice(id, null);
      return check([id]);
    },

    async assign(ticket, input) {
      const id = ticket.toUpperCase();
      const mine = await requireMine(id);
      requireIdle(id);
      const person = await people.find(input.assigneeId);
      await handOver(mine, person, input.comment);
      dropFromList(id);
      return { ticket: id, assignee: person.name };
    },
  };
}
