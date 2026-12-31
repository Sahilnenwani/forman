import { reportProblem } from "./health.js";
import { randomUUID } from "node:crypto";
import type { WorkerConfig } from "./config.js";
import type { Context } from "./context.js";
import { readControl } from "./control.js";
import { errorMessage, log } from "./log.js";
import { answerNote, moveFromReply, questionsForRun, syncQuestions } from "./questions.js";
import { enqueueRun, isQueued, listQueue, queuePosition, removeQueued, type QueuedRun } from "./queue-store.js";
import { repoCatalog, saveRepo, withSavedRepos, type RepoCatalog, type RepoChoice, type RepoList } from "./repo-catalog.js";
import { switchTargets } from "./repo-switch.js";
import { MAX_REPOS_PER_TICKET, repoPicker, type RepoPick, type RepoPicker } from "./repo-picker.js";
import { runTicket, startBlock } from "./runner.js";
import { addJournal } from "./journal.js";
import { activeTickets, busySlots, findRun, isTicketActive, onRunFinish, updateRunRepo, type RunRecord } from "./runs.js";
import { byNumber } from "./selector/select.js";
import { saveTicketInfo } from "./ticket-info.js";
import { isInFlow, isOtherTeam, isStartStatus, isTakenByOther, refuseUnstartable, refuseWrongPlace, StartRefused, TAKEN_BY_OTHER, TICKET_ID } from "./start-check.js";
import { noteStartProblem } from "./start-problems.js";
import type { Ticket } from "./types.js";

export interface TicketChoice {
  ticket: string;
  title: string;
  url: string;
  status: string;
  labels: string[];
  estimate: number | null;
  startable: boolean;
  reasons: string[];
  moveTo: string | null;
  assignedToOther: boolean;
}

export interface TicketSearch {
  tickets: TicketChoice[];
  note: string;
}

export interface StartResult {
  started: string;
  repos: string[];
  queued?: boolean;
  position?: number;
}

export interface ManualStart {
  list(): Promise<TicketChoice[]>;
  repos(): Promise<RepoList>;
  attachableRepos?(): Promise<RepoList>;
  addRepo?(github: string): Promise<{ name: string; github: string }>;
  updateRunRepos?(runId: string, repos: string[]): Promise<{ run: RunRecord; repos: string[] }>;
  search?(query: string): Promise<TicketSearch>;
  picks(ticket?: string): Promise<Record<string, RepoPick>>;
  start(identifier: string, repos: string[], notes?: string, moveStatus?: boolean): Promise<StartResult>;
  retry?(runId: string, notes?: string): Promise<StartResult>;
  resumeQuestion?(runId: string, notes?: string): Promise<StartResult>;
  syncAnswers?(): Promise<void>;
  queue?(): QueuedRun[];
  cancelQueued?(ticket: string): boolean;
  drain?(): Promise<void>;
  isStarting?(ticket: string): boolean;
}

export { StartRefused };

const SEARCH_LIMIT = 20;

const NO_REPOS = "no repos are set in worker.config.yml";

function moveTarget(ctx: Context, status: string): string | null {
  if (isStartStatus(ctx, status)) return null;
  return ctx.rules.pick.statuses[0] ?? null;
}

function choice(ctx: Context, ticket: Ticket, running: boolean, queuedPos: number | null, me: string | null): TicketChoice {
  const reasons: string[] = [];
  if (ctx.config.repos.length === 0) reasons.push(NO_REPOS);
  if (running) reasons.push("already running");
  else if (queuedPos !== null) reasons.push(`queued (#${queuedPos})`);
  else if (isTakenByOther(ctx, ticket, me)) reasons.push(TAKEN_BY_OTHER);
  return {
    ticket: ticket.identifier,
    title: ticket.title,
    url: ticket.url,
    status: ticket.status,
    labels: ticket.labels,
    estimate: ticket.estimate,
    startable: reasons.length === 0,
    reasons,
    moveTo: moveTarget(ctx, ticket.status),
    assignedToOther: Boolean(me && ticket.assigneeId && ticket.assigneeId !== me),
  };
}

function uniqueNames(asked: string[]): string[] {
  const names = [...new Set(asked.map((a) => a.trim()).filter((a) => a.length > 0))];
  if (names.length === 0) throw new StartRefused("pick at least one repo for this ticket");
  if (names.length > MAX_REPOS_PER_TICKET) throw new StartRefused(`pick at most ${MAX_REPOS_PER_TICKET} repos`);
  return names;
}

async function listedRepo(ctx: Context, catalog: RepoCatalog, name: string): Promise<RepoChoice | null> {
  if (ctx.config.repos.some((r) => r.name === name)) return null;
  const listed = (await catalog.list(ctx.config, ctx.github)).repos.find((r) => r.name === name);
  if (!listed) throw new StartRefused(`repo ${name} is not one Foreman can push to`);
  return listed;
}

async function withRepos(ctx: Context, catalog: RepoCatalog, asked: string[]): Promise<{ ctx: Context; repos: string[] }> {
  const repos = uniqueNames(asked);
  const outside: RepoChoice[] = [];
  for (const name of repos) {
    const listed = await listedRepo(ctx, catalog, name);
    if (listed) outside.push(listed);
  }
  if (outside.length === 0) return { ctx, repos };
  for (const repo of outside) saveRepo(repo);
  return { ctx: { ...ctx, config: withSavedRepos(ctx.config) }, repos };
}

function inFlightCount(starting: Set<string>): number {
  const live = activeTickets();
  let extra = 0;
  for (const id of starting) {
    if (!live.has(id)) extra += 1;
  }
  return busySlots() + extra;
}

function refuseDuplicateOrBlocked(ctx: Context, ticketId: string, starting: Set<string>, enqueuing: Set<string>): void {
  if (starting.has(ticketId) || isTicketActive(ticketId)) {
    throw new StartRefused(`${ticketId} is already running`);
  }
  const pos = queuePosition(ticketId);
  if (enqueuing.has(ticketId) || pos !== null) {
    throw new StartRefused(`${ticketId} is already queued${pos !== null ? ` (#${pos})` : ""}`);
  }
  const blocked = startBlock(ctx);
  if (blocked) throw new StartRefused(blocked);
}

function resolveRunRepos(raw: string, config: WorkerConfig): string[] {
  const tokens = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const out: string[] = [];
  for (const token of tokens) {
    const match = config.repos.find((r) => r.name === token || r.github.toLowerCase() === token.toLowerCase());
    out.push(match ? match.name : (token.split("/").pop() ?? token));
  }
  return [...new Set(out)];
}

async function moveToStart(ctx: Context, ticket: Ticket, repos: string[], moveStatus: boolean): Promise<Ticket> {
  refuseWrongPlace(ctx, ticket, moveStatus);
  const to = moveTarget(ctx, ticket.status);
  if (!to) return ticket;
  await refuseUnstartable(ctx, ticket, repos);
  await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, to);
  saveTicketInfo(ticket, to);
  log("manual.moved_to_start", { ticket: ticket.identifier, from: ticket.status, to });
  return { ...ticket, status: to };
}

async function putBack(ctx: Context, before: Ticket, moved: Ticket): Promise<void> {
  if (before.status === moved.status) return;
  await ctx.tracker.setStatus(before.id, ctx.rules.pick.team, before.status).catch((err: unknown) => log("manual.status_restore_error", { ticket: before.identifier, error: errorMessage(err) }));
  saveTicketInfo(before, before.status);
}

async function resetIfStuckInProgress(ctx: Context, ticket: Ticket): Promise<Ticket> {
  const working = ctx.rules.statuses.working.toLowerCase();
  const back = ctx.rules.pick.statuses[0];
  if (!back || ticket.status.toLowerCase() !== working) return ticket;
  await ctx.tracker.setStatus(ticket.id, ctx.rules.pick.team, back);
  saveTicketInfo(ticket, back);
  log("manual.retry_reset_status", { ticket: ticket.identifier, from: ticket.status, to: back });
  return { ...ticket, status: back };
}

export function manualStart(currentContext: () => Context, picker: RepoPicker = repoPicker()): ManualStart {
  const starting = new Set<string>();
  const enqueuing = new Set<string>();
  let listed: Ticket[] | null = null;
  const catalog = repoCatalog();
  let draining = false;
  let drainPending = false;

  async function tickets(ctx: Context): Promise<Ticket[]> {
    const meId = await ctx.tracker.resolveUser(ctx.rules.pick.assignee);
    listed = (await ctx.tracker.candidates(ctx.rules.pick, meId)).sort(byNumber);
    return listed;
  }

  function whoAmI(ctx: Context): Promise<string | null> {
    return ctx.tracker.resolveUser(ctx.rules.pick.assignee ?? "me");
  }

  async function otherOpenTickets(ctx: Context, me: string | null): Promise<Ticket[]> {
    if (!ctx.tracker.openTickets || !me) return [];
    const open = await ctx.tracker.openTickets(me).catch((err: unknown) => {
      log("manual.open_tickets_error", { error: errorMessage(err) });
      return [];
    });
    return open.filter((t) => !isStartStatus(ctx, t.status) && !isInFlow(ctx, t.status) && !isOtherTeam(ctx, t.identifier)).sort(byNumber);
  }

  function toChoices(ctx: Context, found: Ticket[], me: string | null): TicketChoice[] {
    const live = activeTickets();
    const posByTicket = new Map(listQueue().map((q, i) => [q.ticket, i + 1]));
    return found.map((t) => {
      const id = t.identifier.toUpperCase();
      return choice(ctx, t, starting.has(id) || live.has(id), posByTicket.get(id) ?? null, me);
    });
  }

  async function list(): Promise<TicketChoice[]> {
    const ctx = currentContext();
    const me = await whoAmI(ctx);
    const [ready, others] = await Promise.all([tickets(ctx), otherOpenTickets(ctx, me)]);
    const seen = new Set(ready.map((t) => t.identifier));
    return toChoices(ctx, [...ready, ...others.filter((t) => !seen.has(t.identifier))], me);
  }

  async function search(query: string): Promise<TicketSearch> {
    const ctx = currentContext();
    const text = query.trim();
    const { team } = ctx.rules.pick;
    if (!ctx.tracker.searchTickets) return { tickets: [], note: "This tracker cannot be searched" };
    if (TICKET_ID.test(text) && isOtherTeam(ctx, text)) return { tickets: [], note: `Foreman works on ${team} tickets only, and ${text.toUpperCase()} is on another team.` };
    const [me, found] = await Promise.all([whoAmI(ctx), ctx.tracker.searchTickets(text, team, SEARCH_LIMIT)]);
    const note = found.length === SEARCH_LIMIT ? `First ${SEARCH_LIMIT} matches. Type more to narrow them down.` : "";
    return { tickets: toChoices(ctx, found, me), note };
  }

  async function picks(ticket?: string): Promise<Record<string, RepoPick>> {
    const ctx = currentContext();
    const shown = ticket ? [await ctx.tracker.getTicket(ticket)] : (listed ?? (await tickets(ctx)));
    const { repos } = await catalog.list(ctx.config, ctx.github);
    return picker.picks(shown, repos, ctx.config, ctx.rules.repoPicker.model);
  }

  async function repos(): Promise<RepoList> {
    const ctx = currentContext();
    return catalog.list(ctx.config, ctx.github);
  }

  async function attachableRepos(): Promise<RepoList> {
    const ctx = currentContext();
    return catalog.listAll ? catalog.listAll(ctx.config, ctx.github) : catalog.list(ctx.config, ctx.github);
  }

  async function addRepo(github: string): Promise<{ name: string; github: string }> {
    const { repos: choices, note } = await attachableRepos();
    const repo = choices.find((r) => r.github === github);
    if (!repo) throw new StartRefused(note || `${github} is not in the GitHub list`);
    if (repo.source === "config") throw new StartRefused(`${repo.name} is already added`);
    if (repo.excluded) throw new StartRefused(`${repo.name} is under excludedRepos in worker.config.yml`);
    saveRepo(repo);
    log("repos.added", { repo: repo.name, github: repo.github, by: "dashboard" });
    return { name: repo.name, github: repo.github };
  }

  async function updateRunRepos(runId: string, asked: string[]): Promise<{ run: RunRecord; repos: string[] }> {
    const prev = findRun(runId);
    if (!prev) throw new StartRefused(`run ${runId} was not found`);
    if (prev.status === "running") throw new StartRefused("stop the run before changing its repositories");
    const names = uniqueNames(asked);
    const ctx = currentContext();
    const allChoices = (await attachableRepos()).repos;
    const resolved: RepoChoice[] = [];
    for (const token of names) {
      const lower = token.toLowerCase();
      const fromConfig = ctx.config.repos.find((r) => r.name.toLowerCase() === lower || r.github.toLowerCase() === lower);
      if (fromConfig) {
        resolved.push({ name: fromConfig.name, github: fromConfig.github, source: "config", description: fromConfig.about });
        continue;
      }
      const fromCatalog = allChoices.find((r) => r.name.toLowerCase() === lower || r.github.toLowerCase() === lower);
      if (fromCatalog) {
        resolved.push(fromCatalog);
        continue;
      }
      throw new StartRefused(`repo ${token} was not found in configured or GitHub organization repositories`);
    }
    for (const choice of resolved) {
      if (choice.source === "github") saveRepo(choice);
    }
    const githubList = [...new Set(resolved.map((r) => r.github))];
    updateRunRepo(prev.id, githubList.join(", "));
    const updated = findRun(prev.id) ?? { ...prev, repo: githubList.join(", ") };
    addJournal({
      ticket: prev.ticket,
      run: prev.id,
      kind: "decision",
      text: `Updated run repositories: ${resolved.map((r) => r.name).join(", ")}`,
      why: "attached from dashboard",
      by: "user",
      source: "dashboard",
    });
    log("run.repos_updated", { run: prev.id, ticket: prev.ticket, repos: githubList, by: "dashboard" });
    return { run: updated, repos: githubList };
  }

  async function work(ctx: Context, ticket: Ticket, repos: string[], key: string, notes = ""): Promise<void> {
    try {
      await runTicket(ctx, ticket, repos, notes.trim() ? { userNotes: notes.trim() } : undefined);
    } catch (err) {
      noteStartProblem(ticket.identifier, errorMessage(err));
      log("manual.error", { ticket: ticket.identifier, error: errorMessage(err) });
      reportProblem(`${ticket.identifier} failed to start: ${errorMessage(err)}`);
    } finally {
      starting.delete(key);
      void drain();
    }
  }

  async function launchQueuedItem(item: QueuedRun): Promise<boolean> {
    const base = { ...currentContext(), runId: randomUUID().slice(0, 8) };
    const key = item.ticket.trim().toUpperCase();
    starting.add(key);
    try {
      const fetched = await base.tracker.getTicket(item.ticket);
      const ticket = item.reason === "retry" ? await resetIfStuckInProgress(base, fetched) : fetched;
      const { ctx, repos } = await withRepos(base, catalog, item.repos);
      if (!removeQueued(item.ticket)) {
        starting.delete(key);
        log("queue.cancelled_before_start", { ticket: item.ticket });
        return true;
      }
      log("queue.started", { ticket: ticket.identifier, repos, queuedAt: item.queuedAt });
      void work(ctx, ticket, repos, key, item.notes);
      return true;
    } catch (err) {
      starting.delete(key);
      if (removeQueued(item.ticket)) enqueueRun(item.ticket, item.repos, item.reason, item.notes);
      log("queue.start_error", { ticket: item.ticket, error: errorMessage(err), requeued: true });
      reportProblem(`Queued ticket ${item.ticket} failed to start and stays in the queue: ${errorMessage(err)}`);
      return false;
    }
  }

  async function drain(): Promise<void> {
    if (draining) {
      drainPending = true;
      return;
    }
    draining = true;
    try {
      do {
        drainPending = false;
        while (!readControl().halted) {
          const ctx = currentContext();
          if (inFlightCount(starting) >= ctx.rules.limits.maxConcurrentRuns) break;
          const next = listQueue()[0];
          if (!next) break;
          const blocked = startBlock(ctx);
          if (blocked) {
            log("queue.paused", { ticket: next.ticket, reason: blocked });
            break;
          }
          if (starting.has(next.ticket) || isTicketActive(next.ticket)) {
            removeQueued(next.ticket);
            continue;
          }
          if (!(await launchQueuedItem(next))) break;
        }
      } while (drainPending);
    } finally {
      draining = false;
    }
  }

  onRunFinish(() => {
    void drain();
  });

  async function enqueueValidated(ticket: Ticket, repos: string[], reason: string, notes = ""): Promise<StartResult> {
    const key = ticket.identifier.trim().toUpperCase();
    const { position } = enqueueRun(key, repos, reason, notes);
    log("queue.enqueued", { ticket: ticket.identifier, repos, position, reason });
    if (inFlightCount(starting) < currentContext().rules.limits.maxConcurrentRuns) void drain();
    return { started: ticket.identifier, repos, queued: true, position };
  }

  async function start(identifier: string, asked: string[], notes = "", moveStatus = false): Promise<StartResult> {
    const cleanNotes = notes.trim().slice(0, 4000);
    const key = identifier.trim().toUpperCase();
    const base = { ...currentContext(), runId: randomUUID().slice(0, 8) };
    refuseDuplicateOrBlocked(base, key, starting, enqueuing);
    const hasSlot = inFlightCount(starting) < base.rules.limits.maxConcurrentRuns;
    if (hasSlot) {
      starting.add(key);
      try {
        const found = await base.tracker.getTicket(identifier);
        const { ctx, repos } = await withRepos(base, catalog, asked);
        const ticket = await moveToStart(ctx, found, repos, moveStatus);
        log("manual.start", { ticket: ticket.identifier, repos, by: "dashboard", hasNotes: Boolean(cleanNotes) });
        void work(ctx, ticket, repos, key, cleanNotes);
        return { started: ticket.identifier, repos };
      } catch (err) {
        starting.delete(key);
        throw err;
      }
    }
    enqueuing.add(key);
    try {
      const found = await base.tracker.getTicket(identifier);
      const { ctx, repos } = await withRepos(base, catalog, asked);
      const ticket = await moveToStart(ctx, found, repos, moveStatus);
      try {
        return await enqueueValidated(ticket, repos, "manual", cleanNotes);
      } catch (err) {
        await putBack(ctx, found, ticket);
        throw err;
      }
    } finally {
      enqueuing.delete(key);
    }
  }

  async function prepareRetryTicket(base: Context, ticketId: string): Promise<Ticket> {
    const fetched = await base.tracker.getTicket(ticketId);
    const ticket = await resetIfStuckInProgress(base, fetched);
    const pickStatuses = base.rules.pick.statuses.map((s) => s.toLowerCase());
    if (!pickStatuses.includes(ticket.status.toLowerCase())) {
      throw new StartRefused(`${ticket.identifier} is in "${ticket.status}" on Linear. Move it to ${base.rules.pick.statuses[0]} before retrying`);
    }
    return ticket;
  }

  function latestAnswerNote(runId: string): string {
    const answered = questionsForRun(runId).filter((q) => q.status === "answered").at(-1);
    return answered ? answerNote(answered.decision, answered.answer) : "";
  }

  async function retryOrResume(runId: string, notes: string, reason: "retry" | "answer"): Promise<StartResult> {
    const prev = findRun(runId);
    if (!prev) throw new StartRefused(`run ${runId} was not found`);
    if (reason === "retry") {
      const allowed = prev.status === "failed" || prev.status === "stopped" || prev.status === "question";
      if (!allowed) {
        throw new StartRefused(`run ${runId} is ${prev.status}, only failed, stopped, or answered question runs can be resumed`);
      }
      if (prev.status === "question" && questionsForRun(runId).some((q) => q.status === "open")) {
        throw new StartRefused(`answer the open question on ${prev.ticket} before resuming`);
      }
    }
    const cleanNotes = (notes.trim() || (prev.status === "question" ? latestAnswerNote(runId) : "")).slice(0, 4000);
    const base = { ...currentContext(), runId: randomUUID().slice(0, 8) };
    if (prev.status === "question" || reason === "answer") {
      await syncQuestions(base).catch((err: unknown) => log("question.sync_error", { ticket: prev.ticket, error: errorMessage(err) }));
    }
    const key = prev.ticket.trim().toUpperCase();
    refuseDuplicateOrBlocked(base, key, starting, enqueuing);
    const asked = resolveRunRepos(prev.repo, base.config);
    const hasSlot = inFlightCount(starting) < base.rules.limits.maxConcurrentRuns;
    if (hasSlot) {
      starting.add(key);
      try {
        const ticket = await prepareRetryTicket(base, prev.ticket);
        const { ctx, repos } = await withRepos(base, catalog, asked);
        log(reason === "answer" ? "question.resumed" : "manual.retry", { ticket: ticket.identifier, previousRun: runId, repos, by: "dashboard", hasNotes: Boolean(cleanNotes) });
        void work(ctx, ticket, repos, key, cleanNotes);
        return { started: ticket.identifier, repos };
      } catch (err) {
        starting.delete(key);
        throw err;
      }
    }
    enqueuing.add(key);
    try {
      const ticket = await prepareRetryTicket(base, prev.ticket);
      const { repos } = await withRepos(base, catalog, asked);
      return await enqueueValidated(ticket, repos, "retry", cleanNotes);
    } finally {
      enqueuing.delete(key);
    }
  }

  async function retry(runId: string, notes = ""): Promise<StartResult> {
    return retryOrResume(runId, notes, "retry");
  }

  async function moveAfterReply(runId: string): Promise<string> {
    const wanted = moveFromReply(runId);
    const known = switchTargets(currentContext().config, wanted);
    if (known.repos.length === 0 || known.unknown.length > 0) return "";
    const { repos } = await updateRunRepos(runId, wanted);
    return `You now work in ${repos.join(" and ")}, because the last run found that the fix belongs there. If the reply above says not to do it there, change nothing and return status "blocked" with that reason.`;
  }

  async function resumeQuestion(runId: string, notes = ""): Promise<StartResult> {
    const moved = await moveAfterReply(runId);
    return retryOrResume(runId, [notes.trim(), moved].filter(Boolean).join("\n\n"), "answer");
  }

  async function syncAnswers(): Promise<void> {
    await syncQuestions(currentContext()).catch((err: unknown) => log("question.sync_error", { error: errorMessage(err) }));
  }

  function cancelQueued(ticket: string): boolean {
    const key = ticket.trim().toUpperCase();
    const removed = removeQueued(key);
    if (removed) log("queue.cancelled", { ticket: key, by: "dashboard" });
    return removed;
  }

  return { list, search, repos, attachableRepos, addRepo, updateRunRepos, picks, start, retry, resumeQuestion, syncAnswers, queue: listQueue, cancelQueued, drain, isStarting: (ticket) => starting.has(ticket.trim().toUpperCase()) };
}
