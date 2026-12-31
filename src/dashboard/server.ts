import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { actionsForRun, findAction, transcriptForRun } from "../actions.js";
import {
  findSuggestion,
  getRepoArchitecture,
  getRepoDiagramSvg,
  listRepoArchitectures,
  setSuggestionStatus,
  type SuggestionStatus,
} from "../architecture-store.js";
import { workerOwner } from "../claim.js";
import { communicationsForTicket, pendingCommunications, recentCommunications, type CommunicationRecord } from "../comms-store.js";
import { attentionItems } from "../attention.js";
import { insights } from "../insights.js";
import { analytics, parseDays } from "../analytics.js";
import { dirname } from "node:path";
import { loadRules, loadWorkerConfig, type Rules } from "../config.js";
import { halt, readControl, requestStop, resume } from "../control.js";
import { readProblem, readSchedule } from "../health.js";
import { GLOBAL_SCOPE, MAX_GUIDELINES_TEXT, readGuidelines, saveGuidelines, UnknownScope } from "../guidelines.js";
import { usageToday } from "../guardrails.js";
import { protectedBranches } from "../protected-branches.js";
import { isTicketGroup } from "../ticket-check.js";
import { withCheckSpend } from "../ticket-check-store.js";
import type { MyTicketsControl } from "../my-tickets.js";
import type { TicketAnswer } from "../ticket-check-schema.js";
import type { HandOver } from "../ticket-people.js";
import { clip, errorMessage, eventsAfter, lastEventId, log, recentEvents, redact } from "../log.js";
import { journalForRun, journalForTicket, type JournalEntry } from "../journal.js";
import { latestAudit } from "../audit-store.js";
import { modelPhasesForTicket } from "../model-phases.js";
import type { QuestionChoices } from "../question-choices.js";
import { answerNote, answerQuestion, findQuestion, openQuestions, QUESTION_ID, questionsForRun, recentQuestions, type Decision, type QuestionRecord } from "../questions.js";
import {
  checkRules,
  checkTicketRules,
  hasTicketRules,
  listTicketRuleOverrides,
  MAX_RULES_TEXT,
  modelSettingsSchema,
  outboundSettingsSchema,
  readModelSettings,
  readOutboundSettings,
  readRulesText,
  readScheduleSettings,
  readTicketRulesText,
  resetTicketRules,
  RulesConflict,
  saveModelSettings,
  saveOutboundSettings,
  saveRules,
  saveScheduleSettings,
  saveTicketRules,
  scheduleSettingsSchema,
} from "../rules-file.js";
import { StartRefused, type ManualStart } from "../manual.js";
import { TICKET_ID } from "../start-check.js";
import { statePath } from "../state.js";
import { fileMark, LiveJson, type LiveSource } from "./live-json.js";
import { listQueue, removeQueued } from "../queue-store.js";
import { deleteMcpServer, listMcpServers, mcpServerInputSchema, saveMcpServer, toggleMcpServer } from "../mcp-store.js";
import { activeRuns, closeDeadRun, findRun, isDeadRun, loadRuns, searchRuns, setRunStatus, waitingRuns, type ManualRunStatus, type RunRecord } from "../runs.js";
import { deleteSkill, fetchSkillFromUrl, listSkills, MAX_SKILL_BYTES, saveSkill, skillInputSchema, toggleSkill } from "../skills-store.js";
import { getTicketInfo, ticketInfoMap, type TicketInfo } from "../ticket-info.js";
import { ME_FILE, withOwners } from "../ticket-owners.js";
import type { TrackerUser } from "../tracker/tracker.js";
import { addContextFile, contextOverview, ContextRefused, MAX_CONTEXT_FILE_BYTES, removeContextFile } from "../arch-context.js";
import { hydrateAllDiskMaps } from "../repo-map.js";
import { withSavedRepos } from "../repo-catalog.js";
import type { SetupControl } from "../onboarding/status.js";
import type { OpenCode } from "./open-code.js";
import { mayRead, MIN_TOKEN_LENGTH, readCookie, tokenMatches, WrongTokenLimit } from "./access.js";
import { deleteSecret, importEnvSecrets, listSecretStatus, setSecret, VaultError, vaultStatus } from "../vault.js";
import { groupFor, groupIds, groupRuns, type GroupedRun } from "../run-groups.js";
import { findFinding, findingsForRun, healthForRuns, labelFinding, type Label } from "../supervisor/findings.js";
import { findLesson, lessonsForRun, lessonsWithStatus, setLessonStatus, type Lesson, type LessonStatus } from "../supervisor/lessons.js";
import { ChatRefused, type ChatControl, type ChatState } from "../chat.js";
import { listChatMessages, type ChatMode } from "../chat-store.js";
import { readStagingScreenshot, stagingChecksForTicket } from "../staging-store.js";
import { reviewForRun, type RunReview } from "../supervisor/review.js";
import { analyzerOverview, readForRun, type Reading } from "../supervisor/overview.js";
import { readSupervisor } from "../supervisor/supervisor.js";

export interface RepoAnalyzerControl {
  analyzing(): string[];
  analyze(repoName: string): Promise<{ started: string }>;
  waiting(): string[];
  errorFor(repoName: string): string | null;
}

export interface TicketTrackerControl {
  statuses(): Promise<string[]>;
  users(): Promise<TrackerUser[]>;
  getTicket(ticket: string): Promise<TicketInfo>;
  setStatus(ticket: string, status: string): Promise<TicketInfo>;
  setAssignee(ticket: string, assigneeId: string | null): Promise<TicketInfo>;
}

export interface ScheduleControl {
  defaultManual: boolean;
  defaultIntervalSec: number;
  triggerPassNow(): { started: boolean; running: boolean };
  reschedule(): void;
}

export interface CommsControl {
  approve(id: number, body?: string): Promise<CommunicationRecord>;
  reject(id: number): CommunicationRecord;
}

export interface DashboardOptions {
  host: string;
  port: number;
  token: string | null;
  resolveToken?: () => string | null;
  rulesPath: string;
  configPath: string;
  guidelinesDir?: string;
  manual?: ManualStart;
  archAnalyzer?: RepoAnalyzerControl;
  ticketTracker?: TicketTrackerControl;
  scheduler?: ScheduleControl;
  chat?: ChatControl;
  comms?: CommsControl;
  myTickets?: MyTicketsControl;
  setup?: SetupControl;
  openCode?: OpenCode;
  questionChoices?: QuestionChoices;
}

const MAX_STREAMS = 40;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function decodePathPart(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "bad path");
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const WILDCARD = new Set(["0.0.0.0", "::"]);
const MAX_BODY = 4096;
const LIVE_FILES = ["control.json", "problem.json", "schedule.json", "supervisor.json", "ticket-rules", ME_FILE];
const RUN_ID = /^[a-f0-9]{8}$/;
const STOP_ROUTE = /^\/api\/runs\/([^/]+)\/stop$/;
const RETRY_ROUTE = /^\/api\/runs\/([^/]+)\/retry$/;
const RUN_STATUS_ROUTE = /^\/api\/runs\/([^/]+)\/status$/;
const RUN_REPOS_ROUTE = /^\/api\/runs\/([^/]+)\/repos$/;
const QUESTION_ROUTE = /^\/api\/questions\/([^/]+)\/(answer|handover|takeup)$/;
const QUESTION_PEOPLE_PATH = "/api/questions/people";
const RUN_ROUTE = /^\/api\/runs\/([^/]+)$/;
const TRANSCRIPT_ROUTE = /^\/api\/runs\/([^/]+)\/transcript$/;
const ACTION_ROUTE = /^\/api\/actions\/(\d{1,15})$/;
const LABEL_ROUTE = /^\/api\/findings\/(\d{1,15})\/label$/;
const LESSON_ROUTE = /^\/api\/lessons\/(\d{1,15})$/;
const TICKET_RULES_ROUTE = /^\/api\/tickets\/([^/]+)\/rules$/;
const TICKET_RULES_CHECK_ROUTE = /^\/api\/tickets\/([^/]+)\/rules\/check$/;
const TICKET_RULES_RESET_ROUTE = /^\/api\/tickets\/([^/]+)\/rules\/reset$/;
const TICKET_STATUS_ROUTE = /^\/api\/tickets\/([^/]+)\/status$/;
const TICKET_ASSIGNEE_ROUTE = /^\/api\/tickets\/([^/]+)\/assignee$/;
const TICKET_CHAT_ROUTE = /^\/api\/tickets\/([^/]+)\/chat$/;
const CHAT_CANCEL_ROUTE = /^\/api\/tickets\/([^/]+)\/chat\/cancel$/;
const COMM_APPROVE_ROUTE = /^\/api\/communications\/(\d{1,15})\/approve$/;
const COMM_REJECT_ROUTE = /^\/api\/communications\/(\d{1,15})\/reject$/;
const STAGING_SHOT_ROUTE = /^\/api\/staging\/screenshots\/(\d{1,12})\/([^/]+)$/;
const CHAT_MODES = new Set<ChatMode>(["ask", "rework", "staging"]);
const QUEUE_CANCEL_ROUTE = /^\/api\/queue\/([^/]+)\/cancel$/;
const MCP_TOGGLE_ROUTE = /^\/api\/settings\/mcp\/([^/]+)\/toggle$/;
const MCP_DELETE_ROUTE = /^\/api\/settings\/mcp\/([^/]+)\/delete$/;
const SKILL_TOGGLE_ROUTE = /^\/api\/settings\/skills\/([^/]+)\/toggle$/;
const SKILL_DELETE_ROUTE = /^\/api\/settings\/skills\/([^/]+)\/delete$/;
const ARCH_REPO_ROUTE = /^\/api\/architecture\/([^/]+)$/;
const ARCH_DIAGRAM_ROUTE = /^\/api\/architecture\/([^/]+)\/diagram\.svg$/;
const ARCH_ANALYZE_ROUTE = /^\/api\/architecture\/([^/]+)\/analyze$/;
const MY_TICKETS_PATH = "/api/my-tickets";
const MY_TICKET_DETAILS_ROUTE = /^\/api\/my-tickets\/([A-Za-z0-9-]{3,20})\/details$/;
const MY_TICKET_ROUTE = /^\/api\/my-tickets\/([A-Za-z0-9-]{3,20})\/(move|approve|answers|assign)$/;
const SETUP_CHANGE_ROUTE = /^\/api\/(settings\/|rules$)/;
const ARCH_REPOS_PATH = "/api/architecture-repos";
const ARCH_CONTEXT_PATH = "/api/architecture-context";
const ARCH_CONTEXT_DELETE_ROUTE = /^\/api\/architecture-context\/(\d{1,15})\/delete$/;
const ARCH_SUGGESTION_ROUTE = /^\/api\/architecture\/suggestions\/(\d{1,15})$/;
const SUGGESTION_STATUSES = new Set<SuggestionStatus>(["open", "accepted", "dismissed"]);
const MANUAL_RUN_STATUSES = new Set<ManualRunStatus>(["done", "review", "stopped", "failed"]);
const LESSON_STATUSES = new Set<LessonStatus>(["pending", "approved", "dismissed"]);
const LABELS = new Set<Label>(["valid", "false_alarm"]);
const MAX_ANSWER = 2000;
const MAX_TAKE_UP_NOTE = 1500;
const MAX_QUERY = 200;
const RULES_BODY = MAX_RULES_TEXT * 2 + 1024;

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/setup.js": { file: "setup.js", type: "text/javascript; charset=utf-8" },
  "/ask-ways.js": { file: "ask-ways.js", type: "text/javascript; charset=utf-8" },
  "/today.js": { file: "today.js", type: "text/javascript; charset=utf-8" },
  "/arch-repos.js": { file: "arch-repos.js", type: "text/javascript; charset=utf-8" },
  "/arch-context.js": { file: "arch-context.js", type: "text/javascript; charset=utf-8" },
  "/my-tickets.js": { file: "my-tickets.js", type: "text/javascript; charset=utf-8" },
  "/analytics.js": { file: "analytics.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml" },
};

export function dashboardOptions(env: NodeJS.ProcessEnv, rulesPath: string, configPath: string): DashboardOptions {
  return {
    host: env.DASHBOARD_HOST || "127.0.0.1",
    port: Number(env.DASHBOARD_PORT ?? 4317),
    token: env.DASHBOARD_TOKEN || null,
    rulesPath,
    configPath,
  };
}

function activeToken(opts: DashboardOptions): string | null {
  return (opts.resolveToken ? opts.resolveToken() : opts.token) || null;
}

export function assertSafeBind(opts: DashboardOptions): void {
  if (LOOPBACK.has(opts.host)) return;
  const token = activeToken(opts);
  if (!token) throw new Error(`Set FOREMAN_DB_KEY or DASHBOARD_TOKEN before listening on ${opts.host}; without it the dashboard only listens on 127.0.0.1`);
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(`Use at least ${MIN_TOKEN_LENGTH} characters for the dashboard token before listening on ${opts.host}, for example from: openssl rand -hex 24`);
}

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host);
}

function hostName(header: string): string {
  if (header.startsWith("[")) return header.slice(1, header.indexOf("]"));
  return header.split(":")[0] ?? "";
}

export function hostAllowed(header: string | undefined, bindHost: string): boolean {
  const name = hostName(header ?? "").toLowerCase();
  if (LOOPBACK.has(name)) return true;
  return !WILDCARD.has(bindHost) && name === bindHost.toLowerCase();
}

function send(res: ServerResponse, status: number, body: string, type = "application/json; charset=utf-8"): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, JSON.stringify(value));
}

function sendUnlessSame(req: IncomingMessage, res: ServerResponse, etag: string, type: string, cacheControl: string, body: () => string | Buffer): void {
  const headers = { ...SECURITY_HEADERS, "Cache-Control": cacheControl, ETag: etag };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, "Content-Type": type });
  res.end(body());
}

function sendAsset(req: IncomingMessage, res: ServerResponse, asset: { file: string; type: string }): void {
  const path = fileURLToPath(new URL(`./public/${asset.file}`, import.meta.url));
  sendUnlessSame(req, res, `"${fileMark(path)}"`, asset.type, "no-cache", () => readFileSync(path));
}

function sendLive(req: IncomingMessage, res: ServerResponse, name: string, opts: DashboardOptions, live: LiveJson, build: () => LiveSource): void {
  const files = [opts.rulesPath, ...LIVE_FILES.map(statePath)];
  const line = waitingRuns().map((w) => `${w.kind}:${w.ticket}`);
  const memory = `${activeRuns()}-${activeToken(opts) !== null}-${line.join(",")}`;
  const reply = live.read(name, files, memory, build);
  sendUnlessSame(req, res, reply.etag, "application/json; charset=utf-8", "no-store", () => reply.body);
}

function team(rules: Rules): unknown {
  const cross = rules.crossReview;
  const cc = rules.engines[rules.engine];
  const writerModel = cc?.model ?? null;
  const effort = cc?.effort ?? "auto";
  const orch = rules.orchestrator;
  const orchestrator = orch.enabled && rules.engine === "claude-code"
    ? { planModel: orch.planModel, complexModel: orch.complexModel, executeModel: orch.executeModel, effort: orch.effort, planEffort: orch.planEffort, complexEffort: orch.complexEffort, executeEffort: orch.executeEffort }
    : null;
  return { writer: rules.engine, writerModel, effort, orchestrator, reviewer: cross.enabled ? cross.reviewer : null, fixRounds: cross.fixRounds, model: cross.model };
}

function supervisorState(rules: Rules) {
  const status = readSupervisor();
  const { judge, review } = rules.supervisor;
  return { mode: status?.mode ?? rules.supervisor.mode, judge: judge.enabled, maxPerDay: judge.maxPerDay, review: review.enabled, maxReviewsPerDay: review.maxPerDay, status };
}

function snapshot(opts: DashboardOptions) {
  const runs = loadRuns();
  const rules = loadRules(opts.rulesPath);
  const groups = groupRuns(runs);
  const shown = groups.slice(0, 100);
  const attention = withOwners(attentionItems(groups));
  return {
    now: new Date().toISOString(),
    owner: workerOwner(),
    controlsEnabled: activeToken(opts) !== null,
    canStart: opts.manual !== undefined,
    canRedirectQuestions: opts.questionChoices !== undefined,
    control: readControl(),
    problem: readProblem(),
    schedule: readSchedule(),
    canTriggerSchedule: opts.scheduler !== undefined,
    usage: withCheckSpend(usageToday(runs)),
    guardrails: { ...rules.guardrails, protectedBranches: protectedBranches(rules) },
    limits: rules.limits,
    statusesConfig: rules.statuses,
    team: team(rules),
    runs: shown,
    activeRunCount: activeRuns(),
    queue: listQueue(),
    waiting: waitingRuns(),
    ticketInfo: ticketInfoMap([...shown.map((r) => r.ticket), ...attention.flatMap((item) => item.ticket ?? [])]),
    supervisor: supervisorState(rules),
    health: healthForRuns(shown.map((r) => r.id)),
    openQuestions: openQuestions(),
    attention,
    pendingComms: pendingCommunications(),
    lessons: { pending: lessonsWithStatus("pending"), approved: lessonsWithStatus("approved") },
    recentQuestions: recentQuestions(50),
    ticketOverrides: listTicketRuleOverrides(),
  };
}

function stateSource(opts: DashboardOptions): LiveSource {
  const value = snapshot(opts);
  const { supervisor } = value;
  const status = supervisor.status && { ...supervisor.status, heartbeat: null };
  return { value, ignoring: { ...value, now: null, supervisor: { ...supervisor, status } } };
}

function analyzerSource(opts: DashboardOptions): LiveSource {
  const value = analyzerOverview(loadRules(opts.rulesPath));
  return { value, ignoring: { ...value, now: { ...value.now, heartbeat: null } } };
}

function insightsSnapshot(): unknown {
  const runs = loadRuns();
  return insights(runs, groupRuns(runs));
}

let openStreams = 0;

function stream(req: IncomingMessage, res: ServerResponse): void {
  if (openStreams >= MAX_STREAMS) throw new HttpError(503, "too many open dashboard pages");
  openStreams += 1;
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream", Connection: "keep-alive" });
  res.write(": open\n\n");
  let last = lastEventId();
  const tick = () => {
    for (const event of eventsAfter(last)) {
      last = event.id;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
  };
  const timer = setInterval(() => {
    try {
      tick();
    } catch (err) {
      res.write(`event: problem\ndata: ${JSON.stringify(errorMessage(err))}\n\n`);
    }
  }, 1000);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", () => {
    openStreams -= 1;
    clearInterval(timer);
    clearInterval(ping);
  });
}

async function readBody(req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "body is not JSON");
  }
  throw new HttpError(400, "body must be a JSON object");
}

function requireToken(opts: DashboardOptions): string {
  const token = activeToken(opts);
  if (token === null) throw new HttpError(403, "controls are off: set FOREMAN_DB_KEY or DASHBOARD_TOKEN and restart the dashboard");
  return token;
}

function requireJson(req: IncomingMessage): void {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "send application/json");
}

function requireSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  const host = req.headers.host ?? "";
  if (origin !== undefined && origin !== `http://${host}` && origin !== `https://${host}`) throw new HttpError(403, "cross-origin request refused");
}

function requireSameSite(req: IncomingMessage): void {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") throw new HttpError(403, "cross-origin request refused");
}

function allowedAddress(req: IncomingMessage, limit: WrongTokenLimit): string {
  const address = req.socket.remoteAddress ?? "";
  if (limit.blocked(address)) throw new HttpError(429, "too many wrong tokens, wait a minute and try again");
  return address;
}

function checkWrite(req: IncomingMessage, opts: DashboardOptions, limit: WrongTokenLimit): string {
  const token = requireToken(opts);
  requireJson(req);
  requireSameOrigin(req);
  const address = allowedAddress(req, limit);
  if (tokenMatches(req.headers["x-dashboard-token"], token)) return token;
  limit.note(address);
  throw new HttpError(401, "wrong dashboard token");
}

function checkRead(req: IncomingMessage, opts: DashboardOptions): void {
  requireSameSite(req);
  if (LOOPBACK.has(opts.host)) return;
  const token = activeToken(opts);
  if (!token || !mayRead(req, token)) throw new HttpError(401, "locked, unlock with the dashboard token");
}

async function claimOpenCode(req: IncomingMessage, opts: DashboardOptions, limit: WrongTokenLimit): Promise<{ token: string }> {
  if (!opts.openCode || !isLoopback(opts.host)) throw new HttpError(404, "not found");
  const token = requireToken(opts);
  requireJson(req);
  requireSameOrigin(req);
  requireSameSite(req);
  const address = allowedAddress(req, limit);
  const { code } = await readBody(req);
  if (typeof code === "string" && opts.openCode.claim(code)) return { token };
  limit.note(address);
  throw new HttpError(401, "this link was already used or is too old");
}

function openReadSession(req: IncomingMessage, res: ServerResponse, opts: DashboardOptions, limit: WrongTokenLimit): void {
  const token = checkWrite(req, opts, limit);
  res.setHeader("Set-Cookie", readCookie(token));
  sendJson(res, 200, { ok: true });
}

async function updateRunReposFromDashboard(id: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (!opts.manual?.updateRunRepos) throw new HttpError(409, "updating run repositories requires daemon --dashboard");
  const group = findGroup(id);
  const rawRepos = Array.isArray(body.repos) ? body.repos.filter((r): r is string => typeof r === "string") : [];
  if (rawRepos.length === 0) throw new HttpError(400, "send a non-empty repos array");
  try {
    const res = await opts.manual.updateRunRepos(group.id, rawRepos);
    return { run: findGroup(group.id), repos: res.repos };
  } catch (err) {
    if (err instanceof StartRefused) throw new HttpError(409, err.message);
    throw err;
  }
}

function updateRunStatusFromDashboard(id: string, body: Record<string, unknown>): unknown {
  const group = findGroup(id);
  if (group.status === "running") throw new HttpError(409, "stop the run before changing its status");
  const rawStatus = typeof body.status === "string" ? body.status.trim() : "";
  if (!MANUAL_RUN_STATUSES.has(rawStatus as ManualRunStatus)) {
    throw new HttpError(400, "status must be done, review, stopped, or failed");
  }
  const nextStatus = rawStatus as ManualRunStatus;
  const detail = typeof body.detail === "string" ? body.detail.trim() : undefined;
  setRunStatus(group.id, nextStatus, detail);
  if (nextStatus === "done") {
    for (const rid of groupIds(group)) {
      for (const q of questionsForRun(rid)) {
        if (q.status === "open") {
          answerQuestion(q.id, { answer: "Resolved manually from dashboard", decision: q.kind === "approval" ? "reject" : null, by: "dashboard", via: "dashboard" });
        }
      }
    }
  }
  log("run.status_updated", { run: group.id, ticket: group.ticket, from: group.status, to: nextStatus, by: "dashboard" });
  return { run: findGroup(group.id) };
}

function stopRun(id: string): unknown {
  if (!RUN_ID.test(id)) throw new HttpError(400, "bad run id");
  const run = stopTarget(id);
  if (run.status !== "running") throw new HttpError(409, `run is already ${run.status}`);
  log("control.stop_requested", { stopped: run.id, by: "dashboard" });
  if (isDeadRun(run)) closeDeadRun(run, "stopped from the dashboard, its worker process had already ended", "stopped");
  return requestStop(run.id);
}

function readDecision(value: unknown): Decision | null {
  if (value === undefined || value === null || value === "") return null;
  if (value === "approve" || value === "reject") return value;
  throw new HttpError(400, "decision must be approve or reject");
}

function requireOpenQuestion(id: string): QuestionRecord {
  if (!QUESTION_ID.test(id)) throw new HttpError(400, "bad question id");
  const q = findQuestion(id);
  if (!q) throw new HttpError(404, "no such question");
  if (q.status !== "open") throw new HttpError(409, "question is already answered");
  return q;
}

async function continueRun(q: QuestionRecord, opts: DashboardOptions): Promise<unknown> {
  if (!opts.manual?.resumeQuestion || !q.run) return q;
  try {
    return { ...q, resumed: await opts.manual.resumeQuestion(q.run, answerNote(q.decision, q.answer)) };
  } catch (err) {
    const reason = errorMessage(err);
    log("question.resume_error", { question: q.id, ticket: q.ticket, error: reason });
    return { ...q, resumeError: reason };
  }
}

function questionChoices(opts: DashboardOptions): QuestionChoices {
  if (!opts.questionChoices) throw new HttpError(409, "this needs the worker to run with: daemon --dashboard");
  return opts.questionChoices;
}

async function takeUpQuestion(id: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (typeof body.repo !== "string" || !body.repo.trim()) throw new HttpError(400, "pick the repo Foreman should add");
  const note = typeof body.note === "string" ? body.note : "";
  if (note.length > MAX_TAKE_UP_NOTE) throw new HttpError(413, "note too long");
  const input = { repo: body.repo, note };
  const { question, repo } = await refusable(() => questionChoices(opts).takeUp(id, input));
  return { ...((await continueRun(question, opts)) as object), repo };
}

function writeQuestion(id: string, action: string | undefined, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (action === "answer") return answer(id, body, opts);
  requireOpenQuestion(id);
  if (action === "takeup") return takeUpQuestion(id, body, opts);
  return refusable(() => questionChoices(opts).handOver(id, handOverInput(body)));
}

async function answer(id: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  const q = requireOpenQuestion(id);
  const decision = readDecision(body.decision);
  if (decision && q.kind !== "approval") throw new HttpError(400, "only approval questions take a decision");
  const text = typeof body.answer === "string" ? body.answer.trim() : "";
  if (!text && !decision) throw new HttpError(400, "write an answer");
  if (text.length > MAX_ANSWER) throw new HttpError(413, "answer too long");
  const move = q.service?.move;
  if (decision === "approve" && move && opts.questionChoices) return takeUpQuestion(id, { repo: q.service?.repo || move.repos[0], note: text }, opts);
  if (!answerQuestion(id, { answer: text, decision, by: "dashboard", via: "dashboard" })) throw new HttpError(409, "question is already answered");
  log("question.answered", { question: id, ticket: q.ticket, by: "dashboard", decision });
  const saved = findQuestion(id);
  if (decision !== "reject" && saved) return continueRun(saved, opts);
  if (opts.manual?.syncAnswers) void opts.manual.syncAnswers();
  return saved;
}

function stopTarget(id: string): RunRecord {
  const run = findRun(id);
  if (!run) throw new HttpError(404, "no such run");
  if (run.status === "running") return run;
  const live = groupFor(id)?.liveRound;
  return (live ? findRun(live) : null) ?? run;
}

function findGroup(id: string): GroupedRun {
  if (!RUN_ID.test(id)) throw new HttpError(400, "bad run id");
  const group = groupFor(id);
  if (!group) throw new HttpError(404, "no such run");
  return group;
}

function byId<T extends { id: number }>(a: T, b: T): number {
  return a.id - b.id;
}

function groupJournal(group: GroupedRun, ids: string[]): JournalEntry[] {
  const seen = new Set<number>();
  const all = [...runJournal(group), ...ids.slice(1).flatMap((id) => journalForRun(id))];
  return all.filter((e) => !seen.has(e.id) && seen.add(e.id)).sort(byId);
}

function sumReadings(ids: string[]): Reading {
  const total: Reading = { steps: 0, messages: 0, events: 0, notes: 0 };
  for (const id of ids) {
    const r = readForRun(id);
    total.steps += r.steps;
    total.messages += r.messages;
    total.events += r.events;
    total.notes += r.notes;
  }
  return total;
}

function groupReviews(ids: string[]): RunReview[] {
  const list: RunReview[] = [];
  for (let i = ids.length - 1; i >= 0; i--) {
    const review = reviewForRun(ids[i]!);
    if (review) list.push(review);
  }
  return list;
}

function groupLessons(ids: string[]): Lesson[] {
  const seen = new Set<number>();
  const list: Lesson[] = [];
  for (const id of ids) {
    for (const lesson of lessonsForRun(id)) {
      if (seen.has(lesson.id)) continue;
      seen.add(lesson.id);
      list.push(lesson);
    }
  }
  return list.sort((a, b) => a.id - b.id);
}

function chatState(ticket: string, opts?: DashboardOptions): ChatState {
  if (opts?.chat) return opts.chat.state(ticket);
  return {
    ticket,
    busy: false,
    activeMode: null,
    waiting: null,
    runId: null,
    since: null,
    messages: listChatMessages(ticket),
    stagingChecks: stagingChecksForTicket(ticket),
  };
}

function runDetail(id: string, opts?: DashboardOptions): unknown {
  const group = findGroup(id);
  const ids = groupIds(group);
  const reviews = groupReviews(ids);
  const chat = chatState(group.ticket, opts);
  return {
    run: group,
    journal: groupJournal(group, ids),
    questions: ids.flatMap(questionsForRun).sort((a, b) => a.askedAt.localeCompare(b.askedAt)),
    events: ids.flatMap((i) => recentEvents(i)).sort(byId),
    actions: ids.flatMap(actionsForRun).sort(byId),
    findings: ids.flatMap(findingsForRun).sort((a, b) => b.id - a.id),
    review: reviews[0] ?? null,
    reviews,
    lessons: groupLessons(ids),
    read: sumReadings(ids),
    hasCustomRules: hasTicketRules(group.ticket),
    ticketInfo: getTicketInfo(group.ticket),
    chat,
    stagingChecks: chat.stagingChecks,
    communications: communicationsForTicket(group.ticket),
    modelPhases: modelPhasesForTicket(group.ticket),
    finalAudit: latestAudit(group.ticket),
  };
}

function roundTitle(group: GroupedRun, id: string): string {
  const n = group.rounds.findIndex((r) => r.id === id);
  if (n < 0) return `${group.ticket} agent session, run ${id}, ${group.repo}`;
  return `${group.ticket} fix round ${n + 1}, run ${id}, ${group.rounds[n]?.repo ?? group.repo}`;
}

function sendTranscript(res: ServerResponse, id: string): void {
  if (!RUN_ID.test(id)) throw new HttpError(400, "bad run id");
  const run = findGroup(id);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Disposition": `attachment; filename="${run.ticket.replace(/[^A-Za-z0-9-]/g, "")}-${id}.md"`,
  });
  res.end(groupIds(run).map((i) => transcriptForRun(i, roundTitle(run, i))).join("\n"));
}

function labelFromDashboard(id: number, body: Record<string, unknown>): unknown {
  if (!findFinding(id)) throw new HttpError(404, "no such finding");
  const label = body.label === null ? null : (body.label as Label);
  if (label !== null && !LABELS.has(label)) throw new HttpError(400, "label must be valid, false_alarm or null");
  log("supervisor.labelled", { finding: id, label, by: "dashboard" });
  return labelFinding(id, label);
}

function lessonFromDashboard(id: number, body: Record<string, unknown>): unknown {
  if (!findLesson(id)) throw new HttpError(404, "no such lesson");
  const status = body.status as LessonStatus;
  if (!LESSON_STATUSES.has(status)) throw new HttpError(400, "status must be pending, approved or dismissed");
  log("supervisor.lesson", { lesson: id, status, by: "dashboard" });
  return setLessonStatus(id, status);
}

function manual(opts: DashboardOptions): ManualStart {
  if (!opts.manual) throw new HttpError(409, "runs start from here only when the worker runs with: daemon --dashboard");
  return opts.manual;
}

function repoNames(value: unknown): string[] {
  const valid = Array.isArray(value) && value.length > 0 && value.length <= 5 && value.every((v) => typeof v === "string" && v.length > 0 && v.length <= 100);
  if (!valid) throw new HttpError(400, "send repos as a list of 1 to 5 short repo names");
  return value as string[];
}

function optionalNotes(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 4000);
}

async function retryRun(id: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (!RUN_ID.test(id)) throw new HttpError(400, "bad run id");
  const starter = manual(opts);
  if (!starter.retry) throw new HttpError(409, "retrying runs requires daemon --dashboard");
  try {
    return await starter.retry(id, optionalNotes(body.notes));
  } catch (err) {
    if (err instanceof StartRefused) throw new HttpError(409, err.message);
    throw err;
  }
}

async function startTicket(body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  const starter = manual(opts);
  if (typeof body.ticket !== "string" || !TICKET_ID.test(body.ticket)) throw new HttpError(400, "send a ticket id such as ENG-123");
  try {
    return await starter.start(body.ticket.toUpperCase(), repoNames(body.repos), optionalNotes(body.notes), body.moveStatus === true);
  } catch (err) {
    if (err instanceof StartRefused) throw new HttpError(409, err.message);
    throw err;
  }
}

async function searchTickets(url: URL, opts: DashboardOptions): Promise<unknown> {
  const starter = manual(opts);
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length < 2 || query.length > 100) throw new HttpError(400, "type 2 to 100 characters to search");
  if (!starter.search) throw new HttpError(409, "ticket search requires daemon --dashboard");
  return starter.search(query);
}

function repoPicks(url: URL, opts: DashboardOptions): Promise<unknown> {
  const ticket = url.searchParams.get("ticket");
  return ticket === null ? manual(opts).picks() : manual(opts).picks(requireTicketId(ticket));
}

function fallbackStatuses(opts: DashboardOptions): string[] {
  const rules = loadRules(opts.rulesPath);
  const raw = [...rules.pick.statuses, rules.statuses.working, rules.statuses.done, rules.statuses.merged, rules.statuses.deployed].filter((s): s is string => Boolean(s));
  return [...new Set(raw)];
}

async function readTicketStatus(ticket: string, opts: DashboardOptions): Promise<unknown> {
  if (!opts.ticketTracker) {
    return { info: getTicketInfo(ticket), statuses: fallbackStatuses(opts), users: [], canUpdate: false };
  }
  const [info, statuses, users] = await Promise.all([
    opts.ticketTracker.getTicket(ticket),
    opts.ticketTracker.statuses(),
    opts.ticketTracker.users(),
  ]);
  return { info, statuses, users, canUpdate: true };
}

async function updateTicketStatus(ticket: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (!opts.ticketTracker) throw new HttpError(409, "ticket status updates require daemon --dashboard");
  const status = typeof body.status === "string" ? body.status.trim() : "";
  if (!status || status.length > 100) throw new HttpError(400, "send a valid Linear status name");
  const info = await opts.ticketTracker.setStatus(ticket, status);
  const [statuses, users] = await Promise.all([opts.ticketTracker.statuses(), opts.ticketTracker.users()]);
  log("ticket.status_updated", { ticket, status: info.status, by: "dashboard" });
  return { info, statuses, users, canUpdate: true };
}

async function updateTicketAssignee(ticket: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (!opts.ticketTracker) throw new HttpError(409, "ticket assignee updates require daemon --dashboard");
  const raw = body.assigneeId;
  let assigneeId: string | null = null;
  if (raw !== null && raw !== undefined && raw !== "") {
    if (typeof raw !== "string" || raw.trim().length > 100) throw new HttpError(400, "send a valid Linear user id or null");
    assigneeId = raw.trim();
  }
  const info = await opts.ticketTracker.setAssignee(ticket, assigneeId);
  const [statuses, users] = await Promise.all([opts.ticketTracker.statuses(), opts.ticketTracker.users()]);
  log("ticket.assignee_updated", { ticket, assignee: info.assignee, by: "dashboard" });
  return { info, statuses, users, canUpdate: true };
}

function rulesText(body: Record<string, unknown>): string {
  if (typeof body.text !== "string") throw new HttpError(400, "send the rule book as text");
  if (body.text.length > MAX_RULES_TEXT) throw new HttpError(413, "the rule book is too long");
  return body.text;
}

function saveRulesFromDashboard(path: string, body: Record<string, unknown>): unknown {
  const text = rulesText(body);
  if (typeof body.base !== "string") throw new HttpError(400, "missing base version");
  try {
    const saved = saveRules(path, text, body.base);
    if (saved.ok) log("rules.saved", { by: "dashboard", changed: saved.changes.map((c) => `${c.path}: ${c.from} -> ${c.to}`).slice(0, 20) });
    return saved;
  } catch (err) {
    if (err instanceof RulesConflict) throw new HttpError(409, err.message);
    throw err;
  }
}

function guidelinesScope(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 100) throw new HttpError(400, "send a rules scope");
  return value;
}

function withGuidelines<T>(opts: DashboardOptions, act: (config: ReturnType<typeof loadWorkerConfig>, baseDir: string) => T): T {
  try {
    return act(loadWorkerConfig(opts.configPath), opts.guidelinesDir ?? dirname(opts.configPath));
  } catch (err) {
    if (err instanceof UnknownScope) throw new HttpError(404, err.message);
    if (err instanceof RulesConflict) throw new HttpError(409, err.message);
    throw err;
  }
}

function guidelinesRead(url: URL, opts: DashboardOptions): unknown {
  const scope = guidelinesScope(url.searchParams.get("scope") ?? GLOBAL_SCOPE);
  return withGuidelines(opts, (config, baseDir) => ({ ...readGuidelines(config, baseDir, scope), scopes: [GLOBAL_SCOPE, ...config.repos.map((r) => r.name)] }));
}

function guidelinesSave(body: Record<string, unknown>, opts: DashboardOptions): unknown {
  const scope = guidelinesScope(body.scope);
  if (typeof body.text !== "string") throw new HttpError(400, "send the rules as text");
  if (body.text.length > MAX_GUIDELINES_TEXT) throw new HttpError(413, "the rules are too long");
  if (typeof body.base !== "string") throw new HttpError(400, "missing base version");
  const text = body.text;
  const base = body.base;
  const saved = withGuidelines(opts, (config, baseDir) => saveGuidelines(config, baseDir, scope, text, base));
  log("guidelines.saved", { by: "dashboard", scope, chars: text.length });
  return saved;
}

function runSearch(url: URL): unknown {
  const q = url.searchParams.get("q") ?? "";
  if (q.length > MAX_QUERY) throw new HttpError(400, "search is too long");
  const groups = new Map<string, GroupedRun>();
  for (const run of searchRuns(q)) {
    const group = groupFor(run.id);
    if (group) groups.set(group.id, group);
  }
  return [...groups.values()];
}

function actionDetail(id: number): unknown {
  const action = findAction(id);
  if (!action) throw new HttpError(404, "no such action");
  return action;
}

function runJournal(run: RunRecord): JournalEntry[] {
  const ticketWide = journalForTicket(run.ticket).filter((e) => e.run === null);
  return [...journalForRun(run.id), ...ticketWide].sort((a, b) => a.id - b.id);
}

function requireTicketId(raw: string): string {
  const id = decodePathPart(raw).toUpperCase();
  if (!TICKET_ID.test(id)) throw new HttpError(400, "send a ticket id such as ENG-123");
  return id;
}

function saveTicketRulesFromDashboard(path: string, ticket: string, body: Record<string, unknown>): unknown {
  const text = rulesText(body);
  if (typeof body.base !== "string") throw new HttpError(400, "missing base version");
  try {
    const saved = saveTicketRules(path, ticket, text, body.base);
    if (saved.ok) log("ticket_rules.saved", { ticket, by: "dashboard", changed: saved.changes.map((c) => `${c.path}: ${c.from} -> ${c.to}`).slice(0, 20) });
    return saved;
  } catch (err) {
    if (err instanceof RulesConflict) throw new HttpError(409, err.message);
    throw err;
  }
}

function resetTicketRulesFromDashboard(path: string, ticket: string): unknown {
  const reset = resetTicketRules(path, ticket);
  log("ticket_rules.reset", { ticket, by: "dashboard" });
  return reset;
}

function saveModelsFromDashboard(path: string, body: Record<string, unknown>): unknown {
  const parsed = modelSettingsSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(400, first ? `${first.path.join(".")}: ${first.message}` : "invalid model settings");
  }
  const base = typeof body.base === "string" ? body.base : undefined;
  try {
    const saved = saveModelSettings(path, parsed.data, base);
    log("settings.models_saved", { by: "dashboard", changed: saved.changes.map((c) => `${c.path}: ${c.from} -> ${c.to}`).slice(0, 20) });
    return saved;
  } catch (err) {
    if (err instanceof RulesConflict) throw new HttpError(409, err.message);
    throw err;
  }
}

function saveOutboundFromDashboard(path: string, body: Record<string, unknown>): unknown {
  const parsed = outboundSettingsSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(400, first ? `${first.path.join(".")}: ${first.message}` : "invalid outbound settings");
  }
  const base = typeof body.base === "string" ? body.base : undefined;
  try {
    const saved = saveOutboundSettings(path, parsed.data, base);
    log("settings.outbound_saved", { by: "dashboard", changed: saved.changes.map((c) => `${c.path}: ${c.from} -> ${c.to}`).slice(0, 20) });
    return saved;
  } catch (err) {
    if (err instanceof RulesConflict) throw new HttpError(409, err.message);
    throw err;
  }
}

async function approveCommFromDashboard(id: number, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (!opts.comms) throw new HttpError(409, "approving outbound messages requires daemon --dashboard");
  const editedBody = typeof body.body === "string" ? body.body : undefined;
  try {
    const updated = await opts.comms.approve(id, editedBody);
    return { communication: updated };
  } catch (err) {
    throw new HttpError(409, errorMessage(err));
  }
}

function rejectCommFromDashboard(id: number, opts: DashboardOptions): unknown {
  if (!opts.comms) throw new HttpError(409, "rejecting outbound messages requires daemon --dashboard");
  try {
    const updated = opts.comms.reject(id);
    return { communication: updated };
  } catch (err) {
    throw new HttpError(409, errorMessage(err));
  }
}

function secretsSnapshot() {
  return { vault: vaultStatus(), keys: listSecretStatus() };
}

function saveSecretFromDashboard(body: Record<string, unknown>): unknown {
  const key = typeof body.key === "string" ? body.key.trim() : "";
  if (!key) throw new HttpError(400, "missing secret key");
  try {
    if (body.clear === true) {
      deleteSecret(key);
      log("settings.secret_cleared", { key, by: "dashboard" });
      return secretsSnapshot();
    }
    if (typeof body.value !== "string") throw new HttpError(400, "send secret value as a string");
    setSecret(key, body.value);
    log("settings.secret_updated", { key, by: "dashboard" });
    return secretsSnapshot();
  } catch (err) {
    if (err instanceof VaultError) throw new HttpError(400, err.message);
    throw err;
  }
}

function importSecretsFromDashboard(body: Record<string, unknown>): unknown {
  try {
    const result = importEnvSecrets(body.overwrite === true);
    log("settings.secrets_imported", { imported: result.imported, skipped: result.skipped, by: "dashboard" });
    return { ...result, ...secretsSnapshot() };
  } catch (err) {
    if (err instanceof VaultError) throw new HttpError(400, err.message);
    throw err;
  }
}

function mcpSnapshot() {
  return { vaultReady: vaultStatus().ready, servers: listMcpServers() };
}

function saveMcpFromDashboard(body: Record<string, unknown>): unknown {
  const parsed = mcpServerInputSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(400, first ? `${first.path.join(".")}: ${first.message}` : "invalid MCP server settings");
  }
  try {
    const server = saveMcpServer(parsed.data);
    log("settings.mcp_saved", { name: server.name, transport: server.transport, enabled: server.enabled, by: "dashboard" });
    return { server, ...mcpSnapshot() };
  } catch (err) {
    if (err instanceof VaultError) throw new HttpError(400, err.message);
    throw new HttpError(400, errorMessage(err));
  }
}

function toggleMcpFromDashboard(rawName: string, body: Record<string, unknown>): unknown {
  if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
  const name = decodePathPart(rawName);
  const server = toggleMcpServer(name, body.enabled);
  if (!server) throw new HttpError(404, "no such MCP server");
  log("settings.mcp_toggled", { name, enabled: body.enabled, by: "dashboard" });
  return { server, ...mcpSnapshot() };
}

function deleteMcpFromDashboard(rawName: string) {
  const name = decodePathPart(rawName);
  if (!deleteMcpServer(name)) throw new HttpError(404, "no such MCP server");
  log("settings.mcp_deleted", { name, by: "dashboard" });
  return { deleted: name, ...mcpSnapshot() };
}

function skillsSnapshot(opts: DashboardOptions) {
  let scopes = [GLOBAL_SCOPE];
  try {
    scopes = [GLOBAL_SCOPE, ...loadWorkerConfig(opts.configPath).repos.map((r) => r.name)];
  } catch {
    scopes = [GLOBAL_SCOPE];
  }
  return { skills: listSkills(), scopes };
}

async function fetchSkillFromDashboard(body: Record<string, unknown>) {
  if (typeof body.url !== "string" || !body.url.trim()) throw new HttpError(400, "enter a skill URL");
  try {
    return await fetchSkillFromUrl(body.url);
  } catch (err) {
    throw new HttpError(400, errorMessage(err));
  }
}

function saveSkillFromDashboard(body: Record<string, unknown>, opts: DashboardOptions) {
  const parsed = skillInputSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(400, first ? `${first.path.join(".")}: ${first.message}` : "invalid skill");
  }
  const skill = saveSkill(parsed.data);
  log("settings.skill_saved", { name: skill.name, enabled: skill.enabled, scope: skill.scope, by: "dashboard" });
  return { skill, ...skillsSnapshot(opts) };
}

function toggleSkillFromDashboard(rawName: string, body: Record<string, unknown>, opts: DashboardOptions) {
  if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
  const name = decodePathPart(rawName);
  const skill = toggleSkill(name, body.enabled);
  if (!skill) throw new HttpError(404, "no such skill");
  log("settings.skill_toggled", { name: skill.name, enabled: skill.enabled, by: "dashboard" });
  return { skill, ...skillsSnapshot(opts) };
}

function deleteSkillFromDashboard(rawName: string, opts: DashboardOptions) {
  const name = decodePathPart(rawName);
  if (!deleteSkill(name)) throw new HttpError(404, "no such skill");
  log("settings.skill_deleted", { name, by: "dashboard" });
  return { deleted: name, ...skillsSnapshot(opts) };
}

function configuredRepos(opts: DashboardOptions): Array<{ name: string; github: string }> {
  try {
    return withSavedRepos(loadWorkerConfig(opts.configPath)).repos.map((r) => ({ name: r.name, github: r.github }));
  } catch {
    return [];
  }
}

function architectureList(opts: DashboardOptions) {
  const repos = configuredRepos(opts);
  hydrateAllDiskMaps(repos);
  const summaries = new Map(listRepoArchitectures().map((s) => [s.repo, s]));
  const analyzing = new Set(opts.archAnalyzer?.analyzing() ?? []);
  const seen = new Set<string>();
  const queued = new Set(opts.archAnalyzer?.waiting() ?? []);
  const item = (name: string, github: string) => ({
    name,
    github,
    summary: summaries.get(name) ?? null,
    analyzing: analyzing.has(name),
    queued: queued.has(name),
    error: opts.archAnalyzer?.errorFor(name) ?? null,
    contextWaiting: contextOverview(name).waiting,
  });
  const items: Array<ReturnType<typeof item>> = [];
  for (const r of repos) {
    seen.add(r.name);
    items.push(item(r.name, r.github));
  }
  for (const [name, summary] of summaries) {
    if (seen.has(name)) continue;
    items.push(item(name, summary.github));
  }
  return { repos: items, canAnalyze: opts.archAnalyzer !== undefined, costCapUsd: loadRules(opts.rulesPath).maps.costCapUsd };
}

function architectureDetail(rawRepo: string, opts: DashboardOptions) {
  const repo = decodePathPart(rawRepo);
  hydrateAllDiskMaps(configuredRepos(opts));
  const arch = getRepoArchitecture(repo);
  const analyzing = (opts.archAnalyzer?.analyzing() ?? []).includes(repo);
  return { repo, architecture: arch ? { ...arch, diagramSvg: undefined } : null, analyzing, context: contextOverview(repo) };
}

function myTickets(opts: DashboardOptions): MyTicketsControl {
  if (!opts.myTickets) throw new HttpError(409, "your tickets show here only when the worker runs with: daemon --dashboard");
  return opts.myTickets;
}

async function refusable<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof StartRefused) throw new HttpError(409, err.message);
    throw err;
  }
}

function ticketIds(value: unknown): string[] {
  const valid = Array.isArray(value) && value.length > 0 && value.length <= 200 && value.every((v) => typeof v === "string" && TICKET_ID.test(v));
  if (!valid) throw new HttpError(400, "send tickets as a list of ids such as ENG-123");
  return value as string[];
}

function moveMyTicket(ticket: string, body: Record<string, unknown>, control: MyTicketsControl): unknown {
  if (body.group !== null && !isTicketGroup(body.group)) throw new HttpError(400, "group must be foreman, me, other, done or null");
  return control.move(ticket, body.group);
}

function ticketAnswers(value: unknown): TicketAnswer[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 12) throw new HttpError(400, "send at least one answer");
  return value.map((item: unknown) => {
    const { ask, answer } = (item ?? {}) as Record<string, unknown>;
    if (typeof ask !== "string" || !ask.trim() || typeof answer !== "string" || !answer.trim()) throw new HttpError(400, "each answer needs its question and some text");
    return { ask: ask.trim().slice(0, 600), answer: answer.trim().slice(0, 1000) };
  });
}

function handOverInput(body: Record<string, unknown>): HandOver {
  if (typeof body.assigneeId !== "string" || !body.assigneeId) throw new HttpError(400, "pick who should take the ticket");
  if (typeof body.comment !== "string" || body.comment.length > 4000) throw new HttpError(400, "the comment must be text under 4000 characters");
  return { assigneeId: body.assigneeId, comment: body.comment };
}

async function writeMyTickets(path: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  const control = myTickets(opts);
  if (path === `${MY_TICKETS_PATH}/check`) return refusable(() => control.check(ticketIds(body.tickets)));
  if (path === `${MY_TICKETS_PATH}/cancel`) return { cancelled: control.cancelWaiting() };
  const match = MY_TICKET_ROUTE.exec(path);
  if (!match?.[1]) throw new HttpError(404, "not found");
  const ticket = requireTicketId(match[1]);
  if (match[2] === "move") return refusable(() => moveMyTicket(ticket, body, control));
  if (match[2] === "answers") return refusable(() => control.answer(ticket, ticketAnswers(body.answers)));
  if (match[2] === "assign") return refusable(() => control.assign(ticket, handOverInput(body)));
  return refusable(() => control.approve(ticket, { notes: optionalNotes(body.notes), moveStatus: body.moveStatus === true }));
}

async function addRepoFromDashboard(body: Record<string, unknown>, opts: DashboardOptions) {
  const m = manual(opts);
  if (!m.addRepo) throw new HttpError(409, "adding repos is not available here");
  if (typeof body.github !== "string" || !body.github) throw new HttpError(400, "send the repo as owner/name");
  try {
    return await m.addRepo(body.github);
  } catch (err) {
    if (err instanceof StartRefused) throw new HttpError(409, err.message);
    throw err;
  }
}

function addContextFromDashboard(body: Record<string, unknown>, opts: DashboardOptions) {
  const repo = body.repo === null ? null : String(body.repo ?? "");
  if (repo !== null && !architectureList(opts).repos.some((r) => r.name === repo)) throw new HttpError(404, "no such repository");
  if (typeof body.name !== "string" || typeof body.content !== "string") throw new HttpError(400, "send name and content");
  try {
    const saved = addContextFile({ repo, name: body.name, content: body.content });
    log("architecture.context_added", { repo: repo ?? "all", name: saved.file.name, bytes: saved.file.bytes, replaced: saved.replaced, by: "dashboard" });
    return saved;
  } catch (err) {
    if (err instanceof ContextRefused) throw new HttpError(400, err.message);
    throw err;
  }
}

function removeContextFromDashboard(id: number) {
  if (!removeContextFile(id)) throw new HttpError(404, "no such file");
  log("architecture.context_removed", { id, by: "dashboard" });
  return { removed: id };
}

function sendArchitectureDiagram(res: ServerResponse, rawRepo: string, opts: DashboardOptions): void {
  const repo = decodePathPart(rawRepo);
  hydrateAllDiskMaps(configuredRepos(opts));
  const svg = getRepoDiagramSvg(repo);
  if (!svg) throw new HttpError(404, "no diagram generated yet");
  send(res, 200, svg, "image/svg+xml; charset=utf-8");
}

async function analyzeRepoFromDashboard(rawRepo: string, opts: DashboardOptions) {
  if (!opts.archAnalyzer) throw new HttpError(409, "architecture analysis runs only when Foreman is started with daemon --dashboard");
  const repo = decodePathPart(rawRepo);
  try {
    const res = await opts.archAnalyzer.analyze(repo);
    log("architecture.analyze_started", { repo, by: "dashboard" });
    return res;
  } catch (err) {
    throw new HttpError(409, errorMessage(err));
  }
}

function updateSuggestionFromDashboard(id: number, body: Record<string, unknown>) {
  if (!findSuggestion(id)) throw new HttpError(404, "no such suggestion");
  const status = body.status as SuggestionStatus;
  if (!SUGGESTION_STATUSES.has(status)) throw new HttpError(400, "status must be open, accepted, or dismissed");
  const updated = setSuggestionStatus(id, status);
  log("architecture.suggestion_updated", { id, status, repo: updated?.repo, by: "dashboard" });
  return { suggestion: updated };
}

function maxBodyFor(path: string): number {
  if (path === "/api/settings/skills") return MAX_SKILL_BYTES + 8192;
  if (path === ARCH_CONTEXT_PATH) return MAX_CONTEXT_FILE_BYTES * 2 + 8192;
  if (path === "/api/settings/secrets") return 32 * 1024;
  if (COMM_APPROVE_ROUTE.test(path)) return 16 * 1024;
  if (path.startsWith("/api/rules") || path === "/api/guidelines" || path === "/api/settings/mcp" || TICKET_RULES_ROUTE.test(path) || TICKET_RULES_CHECK_ROUTE.test(path)) {
    return RULES_BODY;
  }
  return MAX_BODY;
}

function readScheduleFromDashboard(opts: DashboardOptions): unknown {
  const s = readScheduleSettings(opts.rulesPath, opts.scheduler?.defaultManual ?? false, opts.scheduler?.defaultIntervalSec ?? 600);
  return { ...s, schedule: readSchedule(), canTrigger: opts.scheduler !== undefined };
}

function saveScheduleFromDashboard(body: Record<string, unknown>, opts: DashboardOptions): unknown {
  const parsed = scheduleSettingsSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new HttpError(400, first ? `${first.path.join(".") || "schedule"}: ${first.message}` : "invalid schedule settings");
  }
  const base = typeof body.base === "string" ? body.base : undefined;
  try {
    const saved = saveScheduleSettings(opts.rulesPath, parsed.data, base);
    opts.scheduler?.reschedule();
    log("schedule.saved", { by: "dashboard", autoPick: saved.autoPick, intervalMinutes: saved.intervalMinutes, watchPollSeconds: saved.watchPollSeconds, activeHours: saved.activeHours });
    return { ...saved, schedule: readSchedule(), canTrigger: opts.scheduler !== undefined };
  } catch (err) {
    if (err instanceof RulesConflict) throw new HttpError(409, err.message);
    throw err;
  }
}

function cancelChatFromDashboard(ticket: string, opts: DashboardOptions): unknown {
  if (!opts.chat) throw new HttpError(409, "chat requires daemon --dashboard");
  try {
    return { state: opts.chat.cancel(ticket) };
  } catch (err) {
    if (err instanceof ChatRefused) throw new HttpError(409, err.message);
    throw err;
  }
}

async function sendChatFromDashboard(ticket: string, body: Record<string, unknown>, opts: DashboardOptions): Promise<unknown> {
  if (!opts.chat) throw new HttpError(409, "chat requires daemon --dashboard");
  const mode = typeof body.mode === "string" && CHAT_MODES.has(body.mode as ChatMode) ? (body.mode as ChatMode) : null;
  if (!mode) throw new HttpError(400, "mode must be ask, rework, or staging");
  const message = typeof body.message === "string" ? body.message : "";
  const runId = typeof body.runId === "string" && RUN_ID.test(body.runId) ? body.runId : null;
  try {
    return await opts.chat.send(ticket, { mode, message, runId });
  } catch (err) {
    if (err instanceof ChatRefused) throw new HttpError(409, err.message);
    throw err;
  }
}

function sendStagingShot(res: ServerResponse, checkId: number, rawFile: string): void {
  const file = decodePathPart(rawFile);
  const buf = readStagingScreenshot(checkId, file);
  if (!buf) throw new HttpError(404, "screenshot not found");
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "image/png" });
  res.end(buf);
}

function triggerScheduleNow(opts: DashboardOptions): unknown {
  if (!opts.scheduler) throw new HttpError(409, "running a scheduled pass requires daemon --dashboard");
  const res = opts.scheduler.triggerPassNow();
  log("schedule.run_now", { by: "dashboard", started: res.started, running: res.running });
  return { ...res, schedule: readSchedule() };
}

async function handleWrite(req: IncomingMessage, path: string, opts: DashboardOptions, limit: WrongTokenLimit): Promise<unknown> {
  checkWrite(req, opts, limit);
  const body = await readBody(req, maxBodyFor(path));
  if (path === "/api/setup/check") return setupControl(opts).check();
  if (path === "/api/setup/confirm") return confirmSetup(body, opts);
  if (path === "/api/rules/check") return checkRules(opts.rulesPath, rulesText(body));
  if (path === "/api/rules") return saveRulesFromDashboard(opts.rulesPath, body);
  if (path === "/api/settings/models") return saveModelsFromDashboard(opts.rulesPath, body);
  if (path === "/api/settings/outbound") return saveOutboundFromDashboard(opts.rulesPath, body);
  if (path === "/api/settings/schedule") return saveScheduleFromDashboard(body, opts);
  if (path === "/api/schedule/run-now") return triggerScheduleNow(opts);
  if (path === "/api/settings/secrets") return saveSecretFromDashboard(body);
  if (path === "/api/settings/secrets/import-env") return importSecretsFromDashboard(body);
  if (path === "/api/settings/mcp") return saveMcpFromDashboard(body);
  const mcpToggle = MCP_TOGGLE_ROUTE.exec(path);
  if (mcpToggle?.[1]) return toggleMcpFromDashboard(mcpToggle[1], body);
  const mcpDel = MCP_DELETE_ROUTE.exec(path);
  if (mcpDel?.[1]) return deleteMcpFromDashboard(mcpDel[1]);
  if (path === "/api/settings/skills/fetch") return fetchSkillFromDashboard(body);
  if (path === "/api/settings/skills") return saveSkillFromDashboard(body, opts);
  const skillToggle = SKILL_TOGGLE_ROUTE.exec(path);
  if (skillToggle?.[1]) return toggleSkillFromDashboard(skillToggle[1], body, opts);
  const skillDel = SKILL_DELETE_ROUTE.exec(path);
  if (skillDel?.[1]) return deleteSkillFromDashboard(skillDel[1], opts);
  const archAnalyze = ARCH_ANALYZE_ROUTE.exec(path);
  if (archAnalyze?.[1]) return analyzeRepoFromDashboard(archAnalyze[1], opts);
  if (path.startsWith(`${MY_TICKETS_PATH}/`)) return writeMyTickets(path, body, opts);
  if (path === ARCH_REPOS_PATH) return addRepoFromDashboard(body, opts);
  if (path === ARCH_CONTEXT_PATH) return addContextFromDashboard(body, opts);
  const contextDel = ARCH_CONTEXT_DELETE_ROUTE.exec(path);
  if (contextDel?.[1]) return removeContextFromDashboard(Number(contextDel[1]));
  const archSug = ARCH_SUGGESTION_ROUTE.exec(path);
  if (archSug?.[1]) return updateSuggestionFromDashboard(Number(archSug[1]), body);
  if (path === "/api/guidelines") return guidelinesSave(body, opts);
  if (path === "/api/tickets/start") return startTicket(body, opts);
  const ticketChat = TICKET_CHAT_ROUTE.exec(path);
  if (ticketChat?.[1]) return sendChatFromDashboard(requireTicketId(ticketChat[1]), body, opts);
  const chatCancel = CHAT_CANCEL_ROUTE.exec(path);
  if (chatCancel?.[1]) return cancelChatFromDashboard(requireTicketId(chatCancel[1]), opts);
  const ticketStatus = TICKET_STATUS_ROUTE.exec(path);
  if (ticketStatus?.[1]) return updateTicketStatus(requireTicketId(ticketStatus[1]), body, opts);
  const ticketAssignee = TICKET_ASSIGNEE_ROUTE.exec(path);
  if (ticketAssignee?.[1]) return updateTicketAssignee(requireTicketId(ticketAssignee[1]), body, opts);
  const ticketCheck = TICKET_RULES_CHECK_ROUTE.exec(path);
  if (ticketCheck?.[1]) return checkTicketRules(opts.rulesPath, requireTicketId(ticketCheck[1]), rulesText(body));
  const ticketSave = TICKET_RULES_ROUTE.exec(path);
  if (ticketSave?.[1]) return saveTicketRulesFromDashboard(opts.rulesPath, requireTicketId(ticketSave[1]), body);
  const ticketReset = TICKET_RULES_RESET_ROUTE.exec(path);
  if (ticketReset?.[1]) return resetTicketRulesFromDashboard(opts.rulesPath, requireTicketId(ticketReset[1]));
  if (path === "/api/halt") {
    const reason = typeof body.reason === "string" && body.reason.trim() ? clip(body.reason, 200) : "stopped from the dashboard";
    log("control.halt", { by: "dashboard", reason });
    return halt(reason, "dashboard");
  }
  if (path === "/api/resume") {
    log("control.resume", { by: "dashboard" });
    const out = resume();
    if (opts.manual?.drain) void opts.manual.drain();
    return out;
  }
  const queueCancel = QUEUE_CANCEL_ROUTE.exec(path);
  if (queueCancel?.[1]) {
    const ticket = requireTicketId(queueCancel[1]);
    const removed = opts.manual?.cancelQueued ? opts.manual.cancelQueued(ticket) : removeQueued(ticket);
    return { removed, queue: listQueue() };
  }
  const match = STOP_ROUTE.exec(path);
  if (match?.[1]) return stopRun(match[1]);
  const retried = RETRY_ROUTE.exec(path);
  if (retried?.[1]) return retryRun(retried[1], body, opts);
  const runStatus = RUN_STATUS_ROUTE.exec(path);
  if (runStatus?.[1]) return updateRunStatusFromDashboard(runStatus[1], body);
  const runRepos = RUN_REPOS_ROUTE.exec(path);
  if (runRepos?.[1]) return updateRunReposFromDashboard(runRepos[1], body, opts);
  const asked = QUESTION_ROUTE.exec(path);
  if (asked?.[1]) return writeQuestion(asked[1], asked[2], body, opts);
  const labelled = LABEL_ROUTE.exec(path);
  if (labelled?.[1]) return labelFromDashboard(Number(labelled[1]), body);
  const commApprove = COMM_APPROVE_ROUTE.exec(path);
  if (commApprove?.[1]) return approveCommFromDashboard(Number(commApprove[1]), body, opts);
  const commReject = COMM_REJECT_ROUTE.exec(path);
  if (commReject?.[1]) return rejectCommFromDashboard(Number(commReject[1]), opts);
  const lesson = LESSON_ROUTE.exec(path);
  if (lesson?.[1]) return lessonFromDashboard(Number(lesson[1]), body);
  throw new HttpError(404, "not found");
}

function setupControl(opts: DashboardOptions): SetupControl {
  if (!opts.setup) throw new HttpError(409, "setup is not available from this dashboard");
  return opts.setup;
}

function confirmSetup(body: Record<string, unknown>, opts: DashboardOptions): unknown {
  const setup = setupControl(opts);
  if (typeof body.autoPick !== "boolean") throw new HttpError(400, "send autoPick as true or false");
  return setup.confirm(body.autoPick);
}

function handleRead(req: IncomingMessage, res: ServerResponse, url: URL, opts: DashboardOptions, live: LiveJson): void {
  const asset = STATIC[url.pathname];
  if (asset) return sendAsset(req, res, asset);
  if (url.pathname === "/api/state") return sendLive(req, res, "state", opts, live, () => stateSource(opts));
  if (url.pathname === "/api/setup") return sendJson(res, 200, opts.setup ? opts.setup.status() : null);
  if (url.pathname === "/api/insights") return sendJson(res, 200, insightsSnapshot());
  if (url.pathname === "/api/analytics") return sendJson(res, 200, analytics({ days: parseDays(url.searchParams.get("days")), repo: url.searchParams.get("repo") }));
  if (url.pathname === "/api/analyzer") return sendLive(req, res, "analyzer", opts, live, () => analyzerSource(opts));
  if (url.pathname === "/api/events") return sendJson(res, 200, recentEvents(url.searchParams.get("run")));
  if (url.pathname === "/api/stream") return stream(req, res);
  if (url.pathname === "/api/runs") return sendJson(res, 200, runSearch(url));
  if (url.pathname === "/api/communications") {
    const ticket = url.searchParams.get("ticket") ?? undefined;
    const platform = url.searchParams.get("platform") ?? undefined;
    const status = url.searchParams.get("status") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 150) || 150;
    return sendJson(res, 200, recentCommunications({ ticket, platform, status, limit }));
  }
  if (url.pathname === "/api/rules") return sendJson(res, 200, readRulesText(opts.rulesPath));
  if (url.pathname === "/api/settings/models") return sendJson(res, 200, readModelSettings(opts.rulesPath));
  if (url.pathname === "/api/settings/outbound") return sendJson(res, 200, readOutboundSettings(opts.rulesPath));
  if (url.pathname === "/api/settings/schedule") return sendJson(res, 200, readScheduleFromDashboard(opts));
  if (url.pathname === "/api/settings/secrets") return sendJson(res, 200, secretsSnapshot());
  if (url.pathname === "/api/settings/mcp") return sendJson(res, 200, mcpSnapshot());
  if (url.pathname === "/api/settings/skills") return sendJson(res, 200, skillsSnapshot(opts));
  if (url.pathname === "/api/architecture") return sendJson(res, 200, architectureList(opts));
  const archDiagram = ARCH_DIAGRAM_ROUTE.exec(url.pathname);
  if (archDiagram?.[1]) return sendArchitectureDiagram(res, archDiagram[1], opts);
  const archRepo = ARCH_REPO_ROUTE.exec(url.pathname);
  if (archRepo?.[1]) return sendJson(res, 200, architectureDetail(archRepo[1], opts));
  if (url.pathname === "/api/guidelines") return sendJson(res, 200, guidelinesRead(url, opts));
  const ticketChat = TICKET_CHAT_ROUTE.exec(url.pathname);
  if (ticketChat?.[1]) return sendJson(res, 200, chatState(requireTicketId(ticketChat[1]), opts));
  const shot = STAGING_SHOT_ROUTE.exec(url.pathname);
  if (shot?.[1] && shot[2]) return sendStagingShot(res, Number(shot[1]), shot[2]);
  const ticketRules = TICKET_RULES_ROUTE.exec(url.pathname);
  if (ticketRules?.[1]) return sendJson(res, 200, readTicketRulesText(opts.rulesPath, requireTicketId(ticketRules[1])));
  const transcript = TRANSCRIPT_ROUTE.exec(url.pathname);
  if (transcript?.[1]) return sendTranscript(res, transcript[1]);
  const run = RUN_ROUTE.exec(url.pathname);
  if (run?.[1]) return sendJson(res, 200, runDetail(run[1], opts));
  const action = ACTION_ROUTE.exec(url.pathname);
  if (action?.[1]) return sendJson(res, 200, actionDetail(Number(action[1])));
  throw new HttpError(404, "not found");
}

async function handle(req: IncomingMessage, res: ServerResponse, opts: DashboardOptions, live: LiveJson, limit: WrongTokenLimit): Promise<void> {
  if (!hostAllowed(req.headers.host, opts.host)) throw new HttpError(421, "unknown host");
  const url = new URL(req.url ?? "/", "http://dashboard");
  if (req.method === "GET" && url.pathname.startsWith("/api/")) checkRead(req, opts);
  if (req.method === "POST" && url.pathname === "/api/session") return openReadSession(req, res, opts, limit);
  if (req.method === "POST" && url.pathname === "/api/open") return sendJson(res, 200, await claimOpenCode(req, opts, limit));
  if (req.method === "GET" && url.pathname === "/api/tickets") return sendJson(res, 200, await manual(opts).list());
  if (req.method === "GET" && url.pathname === "/api/ticket-search") return sendJson(res, 200, await searchTickets(url, opts));
  const ticketStatus = req.method === "GET" ? TICKET_STATUS_ROUTE.exec(url.pathname) : null;
  if (ticketStatus?.[1]) return sendJson(res, 200, await readTicketStatus(requireTicketId(ticketStatus[1]), opts));
  if (req.method === "GET" && url.pathname === "/api/repos") {
    const m = manual(opts);
    const list = url.searchParams.get("all") === "1" && m.attachableRepos ? await m.attachableRepos() : await m.repos();
    return sendJson(res, 200, list);
  }
  if (req.method === "GET" && url.pathname === QUESTION_PEOPLE_PATH) return sendJson(res, 200, { people: await questionChoices(opts).people() });
  if (req.method === "GET" && url.pathname === "/api/repo-picks") return sendJson(res, 200, await repoPicks(url, opts));
  if (req.method === "GET" && url.pathname === MY_TICKETS_PATH) {
    return sendJson(res, 200, await refusable(() => myTickets(opts).list(url.searchParams.get("fresh") === "1")));
  }
  const details = req.method === "GET" ? MY_TICKET_DETAILS_ROUTE.exec(url.pathname) : null;
  if (details?.[1]) {
    const ticket = requireTicketId(details[1]);
    return sendJson(res, 200, await refusable(() => myTickets(opts).details(ticket)));
  }
  if (req.method === "GET") return handleRead(req, res, url, opts, live);
  if (req.method === "POST") {
    try {
      const result = await handleWrite(req, url.pathname, opts, limit);
      if (SETUP_CHANGE_ROUTE.test(url.pathname)) opts.setup?.forgetChecks();
      return sendJson(res, 200, result);
    } finally {
      live.clear();
    }
  }
  throw new HttpError(405, "method not allowed");
}

export function createDashboard(opts: DashboardOptions): Server {
  const live = new LiveJson();
  const limit = new WrongTokenLimit();
  return createServer((req, res) => {
    handle(req, res, opts, live, limit).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: redact(errorMessage(err)) });
    });
  });
}

export async function startDashboard(opts: DashboardOptions): Promise<string> {
  assertSafeBind(opts);
  const server = createDashboard(opts);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  const controls = activeToken(opts) ? "controls on" : "view only, set FOREMAN_DB_KEY or DASHBOARD_TOKEN to turn on controls";
  return `http://${LOOPBACK.has(opts.host) ? opts.host : "localhost"}:${port} (${controls})`;
}
