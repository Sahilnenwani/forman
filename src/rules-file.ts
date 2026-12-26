import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse, parseDocument } from "yaml";
import { z, ZodError } from "zod";
import { effortSchema, notifyEventsSchema, outboundModeSchema, rulesSchema, type NotifyEvents, type OutboundPolicy, type Rules } from "./config.js";
import { statePath } from "./state.js";

export const MAX_RULES_TEXT = 64 * 1024;
const MAX_CHANGES = 100;
const MAX_ERRORS = 20;
const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,7}$/;

export interface RuleChange {
  path: string;
  from: string;
  to: string;
}

export interface RulesCheck {
  ok: boolean;
  errors: string[];
  changes: RuleChange[];
}

export class RulesConflict extends Error {}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function readRulesText(path: string): { text: string; hash: string; file: string } {
  const text = readFileSync(path, "utf8");
  return { text, hash: hashText(text), file: basename(path) };
}

function zodErrors(err: ZodError): string[] {
  return err.issues.map((issue) => `${issue.path.join(".") || "(top)"}: ${issue.message}`);
}

function parseRules(text: string): { rules: Rules | null; errors: string[] } {
  if (text.length > MAX_RULES_TEXT) return { rules: null, errors: [`the rule book is over ${MAX_RULES_TEXT} characters`] };
  try {
    return { rules: rulesSchema.parse(parse(text)), errors: [] };
  } catch (err) {
    if (err instanceof ZodError) return { rules: null, errors: zodErrors(err).slice(0, MAX_ERRORS) };
    return { rules: null, errors: [`not valid YAML: ${(err as Error).message.split("\n")[0] ?? ""}`] };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flatten(value: unknown, prefix: string, out: Map<string, string>): void {
  if (!isPlainObject(value)) {
    out.set(prefix, JSON.stringify(value) ?? "unset");
    return;
  }
  for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, out);
}

function flat(rules: Rules | null): Map<string, string> {
  const out = new Map<string, string>();
  if (rules) flatten(rules, "", out);
  return out;
}

export function diffRules(before: Rules | null, after: Rules): RuleChange[] {
  const a = flat(before);
  const b = flat(after);
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  const changes = paths
    .filter((path) => a.get(path) !== b.get(path))
    .map((path) => ({ path, from: a.get(path) ?? "unset", to: b.get(path) ?? "unset" }));
  return changes.slice(0, MAX_CHANGES);
}

export function checkRules(path: string, text: string): RulesCheck {
  const next = parseRules(text);
  if (!next.rules) return { ok: false, errors: next.errors, changes: [] };
  const current = parseRules(readFileSync(path, "utf8"));
  return { ok: true, errors: [], changes: diffRules(current.rules, next.rules) };
}

function backup(path: string): void {
  const dir = statePath("rules-history");
  mkdirSync(dir, { recursive: true });
  copyFileSync(path, join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.yml`));
}

function writeBeside(path: string, text: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function saveRules(path: string, text: string, baseHash: string): RulesCheck & { hash: string } {
  if (hashText(readFileSync(path, "utf8")) !== baseHash) throw new RulesConflict("the rule book changed since you opened it, reload it first");
  const check = checkRules(path, text);
  if (!check.ok) return { ...check, hash: baseHash };
  backup(path);
  writeBeside(path, text);
  return { ...check, hash: hashText(text) };
}

export interface TicketRulesText {
  ticket: string;
  overridden: boolean;
  text: string;
  hash: string;
  file: string;
  diffs: RuleChange[];
}

export interface TicketRulesCheck extends RulesCheck {
  diffsFromGlobal: RuleChange[];
}

function normalizeTicket(ticket: string): string {
  const id = ticket.trim().toUpperCase();
  if (!TICKET_KEY.test(id)) throw new Error(`invalid ticket id: ${ticket}`);
  return id;
}

export function ticketRulesPath(ticket: string): string {
  return join(statePath("ticket-rules"), `${normalizeTicket(ticket)}.yml`);
}

export function hasTicketRules(ticket: string): boolean {
  if (!TICKET_KEY.test(ticket.trim().toUpperCase())) return false;
  return existsSync(ticketRulesPath(ticket));
}

export function listTicketRuleOverrides(): string[] {
  const dir = statePath("ticket-rules");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yml"))
    .map((f) => f.slice(0, -4))
    .filter((id) => TICKET_KEY.test(id))
    .sort();
}

export function rulesForTicket(globalRules: Rules, ticket: string): Rules {
  if (!hasTicketRules(ticket)) return globalRules;
  const parsed = parseRules(readFileSync(ticketRulesPath(ticket), "utf8"));
  return parsed.rules ? withSharedLimits(parsed.rules, globalRules) : globalRules;
}

function withSharedLimits(ticketRules: Rules, globalRules: Rules): Rules {
  const { dailyCostCapUsd, maxRunsPerDay, haltAfterFailures } = globalRules.guardrails;
  return {
    ...ticketRules,
    guardrails: { ...ticketRules.guardrails, dailyCostCapUsd, maxRunsPerDay, haltAfterFailures },
    limits: { ...ticketRules.limits, maxConcurrentRuns: globalRules.limits.maxConcurrentRuns },
  };
}

function diffFromGlobal(globalRules: Rules | null, ticketRules: Rules): ReturnType<typeof diffRules> {
  if (!globalRules) return diffRules(globalRules, ticketRules);
  return diffRules(globalRules, withSharedLimits(ticketRules, globalRules));
}

function effectiveTicketText(globalPath: string, ticket: string): { overridden: boolean; text: string; file: string } {
  const custom = ticketRulesPath(ticket);
  if (existsSync(custom)) return { overridden: true, text: readFileSync(custom, "utf8"), file: `ticket-rules/${basename(custom)}` };
  return { overridden: false, text: readFileSync(globalPath, "utf8"), file: basename(globalPath) };
}

export function readTicketRulesText(globalPath: string, ticket: string): TicketRulesText {
  const id = normalizeTicket(ticket);
  const current = effectiveTicketText(globalPath, id);
  const globalParsed = parseRules(readFileSync(globalPath, "utf8"));
  const currentParsed = current.overridden ? parseRules(current.text) : globalParsed;
  const diffs = current.overridden && currentParsed.rules ? diffFromGlobal(globalParsed.rules, currentParsed.rules) : [];
  return { ticket: id, overridden: current.overridden, text: current.text, hash: hashText(current.text), file: current.file, diffs };
}

export function checkTicketRules(globalPath: string, ticket: string, text: string): TicketRulesCheck {
  const id = normalizeTicket(ticket);
  const next = parseRules(text);
  if (!next.rules) return { ok: false, errors: next.errors, changes: [], diffsFromGlobal: [] };
  const current = parseRules(effectiveTicketText(globalPath, id).text);
  const globalParsed = parseRules(readFileSync(globalPath, "utf8"));
  return {
    ok: true,
    errors: [],
    changes: diffRules(current.rules, next.rules),
    diffsFromGlobal: diffFromGlobal(globalParsed.rules, next.rules),
  };
}

export function saveTicketRules(globalPath: string, ticket: string, text: string, baseHash: string): TicketRulesCheck & { hash: string; overridden: boolean; file: string } {
  const id = normalizeTicket(ticket);
  const current = effectiveTicketText(globalPath, id);
  if (hashText(current.text) !== baseHash) throw new RulesConflict(`rules for ${id} changed since you opened them, reload first`);
  const check = checkTicketRules(globalPath, id, text);
  if (!check.ok) return { ...check, hash: baseHash, overridden: current.overridden, file: current.file };
  const dest = ticketRulesPath(id);
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest)) backup(dest);
  writeBeside(dest, text);
  return { ...check, hash: hashText(text), overridden: true, file: `ticket-rules/${basename(dest)}` };
}

export function resetTicketRules(globalPath: string, ticket: string): TicketRulesText {
  const id = normalizeTicket(ticket);
  const dest = ticketRulesPath(id);
  if (existsSync(dest)) {
    backup(dest);
    rmSync(dest, { force: true });
  }
  return readTicketRulesText(globalPath, id);
}

const optionalModel = z.string().trim().max(120).nullable().transform((v) => (v && v.length > 0 ? v : null));
const requiredModel = z.string().trim().min(1).max(120);

export const modelSettingsSchema = z.object({
  engine: z.enum(["claude-code", "codex"]),
  codingModel: optionalModel,
  fallbackModel: optionalModel,
  effort: effortSchema.default("auto"),
  bare: z.enum(["auto", "always", "never"]),
  orchestratorEnabled: z.boolean().default(true),
  orchestratorTriageModel: requiredModel.default("haiku"),
  orchestratorPlanModel: requiredModel.default("opus"),
  orchestratorComplexModel: requiredModel.default("fable"),
  orchestratorExecuteModel: requiredModel.default("sonnet"),
  orchestratorEffort: effortSchema.default("auto"),
  orchestratorTriageEffort: effortSchema.default("auto"),
  orchestratorPlanEffort: effortSchema.default("auto"),
  orchestratorComplexEffort: effortSchema.default("auto"),
  orchestratorExecuteEffort: effortSchema.default("auto"),
  orchestratorFinalReview: z.boolean().default(true),
  orchestratorWebSearch: z.boolean().default(true),
  mapsEnabled: z.boolean(),
  mapsModel: optionalModel,
  supervisorMode: z.enum(["off", "watch", "stop"]).default("stop"),
  judgeEnabled: z.boolean(),
  judgeModel: requiredModel,
  reviewEnabled: z.boolean(),
  reviewModel: requiredModel,
  repoPickerModel: requiredModel,
  crossReviewEnabled: z.boolean(),
  crossReviewer: z.enum(["agy", "gemini"]),
  crossReviewModel: optionalModel,
  crossReviewFixRounds: z.number().int().min(0).max(3),
  maxConcurrentRuns: z.number().int().min(1).max(10).optional(),
  stagingEnabled: z.boolean().default(true),
  stagingBeforeMerge: z.boolean().default(true),
  stagingAfterMerge: z.boolean().default(true),
  stagingPostMergeCommentLinear: z.boolean().default(true),
  stagingPostMergeDelaySeconds: z.number().int().min(0).max(600).default(90),
});

export type ModelSettings = z.infer<typeof modelSettingsSchema>;

export function readModelSettings(path: string): ModelSettings & { hash: string } {
  const raw = readFileSync(path, "utf8");
  const rules = rulesSchema.parse(parse(raw));
  const cc = rules.engines["claude-code"];
  return {
    hash: hashText(raw),
    engine: rules.engine === "codex" ? "codex" : "claude-code",
    codingModel: cc?.model ?? null,
    fallbackModel: cc?.fallbackModel ?? null,
    effort: cc?.effort ?? "auto",
    bare: cc?.bare ?? "auto",
    orchestratorEnabled: rules.orchestrator.enabled,
    orchestratorTriageModel: rules.orchestrator.triageModel,
    orchestratorPlanModel: rules.orchestrator.planModel,
    orchestratorComplexModel: rules.orchestrator.complexModel,
    orchestratorExecuteModel: rules.orchestrator.executeModel,
    orchestratorEffort: rules.orchestrator.effort,
    orchestratorTriageEffort: rules.orchestrator.triageEffort,
    orchestratorPlanEffort: rules.orchestrator.planEffort,
    orchestratorComplexEffort: rules.orchestrator.complexEffort,
    orchestratorExecuteEffort: rules.orchestrator.executeEffort,
    orchestratorFinalReview: rules.orchestrator.finalReviewEnabled,
    orchestratorWebSearch: rules.orchestrator.webSearchEnabled,
    mapsEnabled: rules.maps.enabled,
    mapsModel: rules.maps.model ?? null,
    supervisorMode: rules.supervisor.mode,
    judgeEnabled: rules.supervisor.judge.enabled,
    judgeModel: rules.supervisor.judge.model,
    reviewEnabled: rules.supervisor.review.enabled,
    reviewModel: rules.supervisor.review.model,
    repoPickerModel: rules.repoPicker.model,
    crossReviewEnabled: rules.crossReview.enabled,
    crossReviewer: rules.crossReview.reviewer,
    crossReviewModel: rules.crossReview.model ?? null,
    crossReviewFixRounds: rules.crossReview.fixRounds,
    maxConcurrentRuns: rules.limits.maxConcurrentRuns,
    stagingEnabled: rules.staging.enabled,
    stagingBeforeMerge: rules.staging.beforeMerge,
    stagingAfterMerge: rules.staging.afterMerge,
    stagingPostMergeCommentLinear: rules.staging.postMergeCommentLinear,
    stagingPostMergeDelaySeconds: rules.staging.postMergeDelaySeconds,
  };
}

export function saveModelSettings(path: string, input: ModelSettings, baseHash?: string): ModelSettings & { hash: string; changes: RuleChange[] } {
  const raw = readFileSync(path, "utf8");
  if (baseHash && hashText(raw) !== baseHash) throw new RulesConflict("the rule book changed since you opened Settings, reload first");
  const before = rulesSchema.parse(parse(raw));
  const doc = parseDocument(raw);
  doc.setIn(["engine"], input.engine);
  doc.setIn(["engines", "claude-code", "model"], input.codingModel);
  doc.setIn(["engines", "claude-code", "fallbackModel"], input.fallbackModel);
  doc.setIn(["engines", "claude-code", "effort"], input.effort);
  doc.setIn(["engines", "claude-code", "bare"], input.bare);
  doc.setIn(["orchestrator", "enabled"], input.orchestratorEnabled);
  doc.setIn(["orchestrator", "triageModel"], input.orchestratorTriageModel);
  doc.setIn(["orchestrator", "planModel"], input.orchestratorPlanModel);
  doc.setIn(["orchestrator", "complexModel"], input.orchestratorComplexModel);
  doc.setIn(["orchestrator", "executeModel"], input.orchestratorExecuteModel);
  doc.setIn(["orchestrator", "effort"], input.orchestratorEffort);
  doc.setIn(["orchestrator", "triageEffort"], input.orchestratorTriageEffort);
  doc.setIn(["orchestrator", "planEffort"], input.orchestratorPlanEffort);
  doc.setIn(["orchestrator", "complexEffort"], input.orchestratorComplexEffort);
  doc.setIn(["orchestrator", "executeEffort"], input.orchestratorExecuteEffort);
  doc.setIn(["orchestrator", "finalReviewEnabled"], input.orchestratorFinalReview);
  doc.setIn(["orchestrator", "webSearchEnabled"], input.orchestratorWebSearch);
  doc.setIn(["maps", "enabled"], input.mapsEnabled);
  doc.setIn(["maps", "model"], input.mapsModel);
  doc.setIn(["supervisor", "mode"], input.supervisorMode);
  doc.setIn(["supervisor", "judge", "enabled"], input.judgeEnabled);
  doc.setIn(["supervisor", "judge", "model"], input.judgeModel);
  doc.setIn(["supervisor", "review", "enabled"], input.reviewEnabled);
  doc.setIn(["supervisor", "review", "model"], input.reviewModel);
  doc.setIn(["repoPicker", "model"], input.repoPickerModel);
  doc.setIn(["crossReview", "enabled"], input.crossReviewEnabled);
  doc.setIn(["crossReview", "reviewer"], input.crossReviewer);
  doc.setIn(["crossReview", "model"], input.crossReviewModel);
  doc.setIn(["crossReview", "fixRounds"], input.crossReviewFixRounds);
  if (input.maxConcurrentRuns !== undefined) doc.setIn(["limits", "maxConcurrentRuns"], input.maxConcurrentRuns);
  doc.setIn(["staging", "enabled"], input.stagingEnabled);
  doc.setIn(["staging", "beforeMerge"], input.stagingBeforeMerge);
  doc.setIn(["staging", "afterMerge"], input.stagingAfterMerge);
  doc.setIn(["staging", "postMergeCommentLinear"], input.stagingPostMergeCommentLinear);
  doc.setIn(["staging", "postMergeDelaySeconds"], input.stagingPostMergeDelaySeconds);
  const nextText = String(doc);
  const after = rulesSchema.parse(parse(nextText));
  const changes = diffRules(before, after);
  backup(path);
  writeBeside(path, nextText);
  return { ...readModelSettings(path), changes };
}

const activeHoursValue = z
  .string()
  .trim()
  .nullable()
  .transform((v) => (v && v.length > 0 ? v : null))
  .refine((v) => v === null || /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(v), "use HH:MM-HH:MM format (e.g. 09:00-21:00)");

export const scheduleSettingsSchema = z.object({
  autoPick: z.boolean(),
  intervalMinutes: z.number().int().min(1).max(1440),
  watchPollSeconds: z.number().int().min(30).max(3600),
  maxTicketsPerRun: z.number().int().min(1).max(10),
  maxRunsPerDay: z.number().int().positive().max(200).nullable(),
  activeHours: activeHoursValue,
});

export type ScheduleSettings = z.infer<typeof scheduleSettingsSchema>;

export function readScheduleSettings(path: string, fallbackManual = false, fallbackIntervalSec = 600): ScheduleSettings & { hash: string } {
  const raw = readFileSync(path, "utf8");
  const rules = rulesSchema.parse(parse(raw));
  return {
    hash: hashText(raw),
    autoPick: rules.schedule.autoPick !== null ? rules.schedule.autoPick : !fallbackManual,
    intervalMinutes: rules.schedule.intervalMinutes ?? Math.max(1, Math.round(fallbackIntervalSec / 60)),
    watchPollSeconds: rules.watch.pollSeconds,
    maxTicketsPerRun: rules.pick.maxTicketsPerRun,
    maxRunsPerDay: rules.guardrails.maxRunsPerDay,
    activeHours: rules.schedule.activeHours,
  };
}

export function saveScheduleSettings(path: string, input: ScheduleSettings, baseHash?: string): ScheduleSettings & { hash: string; changes: RuleChange[] } {
  const raw = readFileSync(path, "utf8");
  if (baseHash && hashText(raw) !== baseHash) throw new RulesConflict("the rule book changed since you opened Settings, reload first");
  const before = rulesSchema.parse(parse(raw));
  const doc = parseDocument(raw);
  doc.setIn(["schedule", "autoPick"], input.autoPick);
  doc.setIn(["schedule", "intervalMinutes"], input.intervalMinutes);
  doc.setIn(["schedule", "activeHours"], input.activeHours);
  doc.setIn(["watch", "pollSeconds"], input.watchPollSeconds);
  doc.setIn(["pick", "maxTicketsPerRun"], input.maxTicketsPerRun);
  doc.setIn(["guardrails", "maxRunsPerDay"], input.maxRunsPerDay);
  const nextText = String(doc);
  const after = rulesSchema.parse(parse(nextText));
  const changes = diffRules(before, after);
  backup(path);
  writeBeside(path, nextText);
  return { ...readScheduleSettings(path), changes };
}

export function confirmRules(path: string, autoPick: boolean): void {
  const doc = parseDocument(readFileSync(path, "utf8"));
  doc.set("confirmed", true);
  doc.setIn(["schedule", "autoPick"], autoPick);
  const nextText = String(doc);
  rulesSchema.parse(parse(nextText));
  backup(path);
  writeBeside(path, nextText);
}

export const outboundSettingsSchema = z.object({
  githubPrComment: outboundModeSchema.default("auto"),
  githubReviewReply: outboundModeSchema.default("auto"),
  linearComment: outboundModeSchema.default("auto"),
  linearQuestion: outboundModeSchema.default("auto"),
  linearStaging: outboundModeSchema.default("auto"),
  linearStatus: outboundModeSchema.default("auto"),
  slackNotify: outboundModeSchema.default("auto"),
  notifyEvents: notifyEventsSchema,
});

export type OutboundSettingsInput = z.infer<typeof outboundSettingsSchema>;

export function readOutboundSettings(path: string): OutboundPolicy & { notifyEvents: NotifyEvents; hash: string } {
  const raw = readFileSync(path, "utf8");
  const rules = rulesSchema.parse(parse(raw));
  return { hash: hashText(raw), ...rules.outbound, notifyEvents: rules.notifyEvents };
}

export function saveOutboundSettings(
  path: string,
  input: OutboundSettingsInput,
  baseHash?: string,
): OutboundPolicy & { notifyEvents: NotifyEvents; hash: string; changes: RuleChange[] } {
  const raw = readFileSync(path, "utf8");
  if (baseHash && hashText(raw) !== baseHash) throw new RulesConflict("the rule book changed since you opened Settings, reload first");
  const before = rulesSchema.parse(parse(raw));
  const doc = parseDocument(raw);
  doc.setIn(["outbound", "githubPrComment"], input.githubPrComment);
  doc.setIn(["outbound", "githubReviewReply"], input.githubReviewReply);
  doc.setIn(["outbound", "linearComment"], input.linearComment);
  doc.setIn(["outbound", "linearQuestion"], input.linearQuestion);
  doc.setIn(["outbound", "linearStaging"], input.linearStaging);
  doc.setIn(["outbound", "linearStatus"], input.linearStatus);
  doc.setIn(["outbound", "slackNotify"], input.slackNotify);
  doc.setIn(["notifyEvents", "opened"], input.notifyEvents.opened);
  doc.setIn(["notifyEvents", "ready"], input.notifyEvents.ready);
  doc.setIn(["notifyEvents", "question"], input.notifyEvents.question);
  doc.setIn(["notifyEvents", "failed"], input.notifyEvents.failed);
  doc.setIn(["notifyEvents", "needsHelp"], input.notifyEvents.needsHelp);
  doc.setIn(["notifyEvents", "halted"], input.notifyEvents.halted);
  const nextText = String(doc);
  const after = rulesSchema.parse(parse(nextText));
  const changes = diffRules(before, after);
  backup(path);
  writeBeside(path, nextText);
  return { ...readOutboundSettings(path), changes };
}
