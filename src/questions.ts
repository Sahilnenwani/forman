import { randomUUID } from "node:crypto";
import type { Context } from "./context.js";
import { db } from "./db.js";
import { addJournal } from "./journal.js";
import { clip, errorMessage, log, redact } from "./log.js";
import { isWorkerText, readMarkers, signOff, withoutMarkers, type SignOff } from "./markers.js";
import { savedServiceSchema, type AgentQuestion, type NeededService } from "./result.js";
import type { Ticket, TicketComment } from "./types.js";

export type Decision = "approve" | "reject" | "handed";
export type QuestionStatus = "open" | "answered";
export type AnswerVia = "linear" | "dashboard";

export interface QuestionRecord {
  id: string;
  run: string | null;
  ticket: string;
  ticketId: string;
  kind: AgentQuestion["kind"];
  text: string;
  options: string[];
  service: NeededService | null;
  handOverComment: string;
  status: QuestionStatus;
  answer: string | null;
  decision: Decision | null;
  answeredBy: string | null;
  via: AnswerVia | null;
  askedAt: string;
  answeredAt: string | null;
  posted: boolean;
}

export interface Thread {
  id: string;
  kind: string;
  question: string;
  answer: string | null;
  decision: Decision | null;
  answerIndex: number;
}

export const QUESTION_ID = /^[a-f0-9]{8}$/;
const MAX_ANSWER = 2000;
const QUESTION_HEAD = /^\s*\*\*Needs (?:your approval|an answer):\*\* /;
const REPLY_HINT = "Reply in a comment, or answer on the Foreman dashboard. Foreman picks this ticket up again after a reply.";

export function isForemanComment(body: string): boolean {
  return isWorkerText(body);
}

function asDecision(value: string | undefined): Decision | null {
  if (value === "approve" || value === "reject" || value === "handed") return value;
  return null;
}

function bodyText(body: string): string {
  const lines = withoutMarkers(body).split("\n");
  const rest = lines[0]?.trimStart().startsWith("foreman:") ? lines.slice(1) : lines;
  return rest.join("\n").replace(REPLY_HINT, "").replace(QUESTION_HEAD, "").trim();
}

function openThread(threads: Thread[]): Thread | null {
  const last = threads.at(-1);
  return last && last.answer === null ? last : null;
}

function applyAnswerMarker(threads: Thread[], marks: Record<string, string>[], body: string, index: number): boolean {
  const mark = marks.find((m) => m.answer !== undefined);
  if (!mark) return false;
  const thread = mark.answer ? threads.find((t) => t.id === mark.answer) : openThread(threads);
  if (thread) Object.assign(thread, { answer: bodyText(body), decision: asDecision(mark.decision), answerIndex: index });
  return true;
}

export function questionThreads(comments: TicketComment[]): Thread[] {
  const threads: Thread[] = [];
  comments.forEach((c, index) => {
    if (c.outsider) return;
    const marks = readMarkers(c.body);
    const asked = marks.find((m) => m.question);
    if (asked?.question) {
      threads.push({ id: asked.question, kind: asked.kind ?? "clarify", question: bodyText(c.body), answer: null, decision: null, answerIndex: -1 });
      return;
    }
    if (applyAnswerMarker(threads, marks, c.body, index)) return;
    const open = openThread(threads);
    if (open && !isForemanComment(c.body)) Object.assign(open, { answer: c.body.trim(), answerIndex: index });
  });
  return threads;
}

export function pendingQuestion(comments: TicketComment[]): Thread | null {
  return openThread(questionThreads(comments));
}

export function lastAnswerIndex(comments: TicketComment[]): number {
  return Math.max(-1, ...questionThreads(comments).map((t) => t.answerIndex));
}

export function questionBody(id: string, _runId: string, q: Pick<AgentQuestion, "kind" | "text" | "options">): string {
  const head = q.kind === "approval" ? "**Needs your approval:**" : "**Needs an answer:**";
  const options = q.options.map((o, i) => `${i + 1}. ${clip(redact(o), 300)}`).join("\n");
  const parts = [`${head} ${clip(redact(q.text), 2000)}`];
  if (options) parts.push(options);
  parts.push(REPLY_HINT, signOff(q.kind === "approval" ? "Approval request" : "Question", id));
  return parts.join("\n\n");
}

function decisionWord(decision: Decision | null): string {
  if (decision === "approve") return "Approved. ";
  if (decision === "reject") return "Rejected. ";
  return "";
}

const NOTE_PREFIX: Record<Decision, string> = { approve: "Approved", reject: "Rejected", handed: "Handed to a teammate" };

export function answerNote(decision: Decision | null, answer: string | null): string {
  const prefix = decision ? NOTE_PREFIX[decision] : "Answer";
  return answer ? `${prefix}: ${answer}` : prefix;
}

export function letsForemanContinue(decision: Decision | null): boolean {
  return decision === null || decision === "approve";
}

function withoutLastQuestion(text: string): string {
  return text.replace(/(?:^|(?<=[.!?:\n]))[^.!?\n]*\?\s*$/, "").trim();
}

function draftHandOver(text: string, options: string[]): string {
  const found = withoutLastQuestion(text) || text.trim();
  const wanted = (options[0] ?? "").replace(/\s*\(recommended\)/i, "");
  return [found, wanted ? `What would unblock it: ${wanted}` : ""].filter(Boolean).join("\n\n");
}

const ANSWER_SIGN_OFF: Record<Decision, SignOff> = { approve: "Approved", reject: "Rejected", handed: "Handed over" };

export function answerBody(q: QuestionRecord): string {
  const text = `${decisionWord(q.decision)}${q.answer ?? ""}`.trim();
  const label = q.decision ? ANSWER_SIGN_OFF[q.decision] : "Answer";
  return [text, signOff(label, q.id)].filter(Boolean).join("\n\n");
}

export function handOverBody(comment: string): string {
  return [redact(comment), signOff("Handed over")].join("\n\n");
}

interface QuestionRow {
  id: string;
  run: string | null;
  ticket: string;
  ticket_id: string;
  kind: AgentQuestion["kind"];
  text: string;
  options: string;
  service: string;
  status: QuestionStatus;
  answer: string | null;
  decision: Decision | null;
  answered_by: string | null;
  via: AnswerVia | null;
  asked_at: string;
  answered_at: string | null;
  posted: number;
}

function parseOptions(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

function parseService(raw: string): NeededService | null {
  if (!raw) return null;
  try {
    return savedServiceSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function fromRow(row: QuestionRow): QuestionRecord {
  const options = parseOptions(row.options);
  const service = parseService(row.service);
  return {
    id: row.id,
    run: row.run,
    ticket: row.ticket,
    ticketId: row.ticket_id,
    kind: row.kind,
    text: row.text,
    options,
    service,
    handOverComment: service?.comment || draftHandOver(row.text, options),
    status: row.status,
    answer: row.answer,
    decision: row.decision,
    answeredBy: row.answered_by,
    via: row.via,
    askedAt: row.asked_at,
    answeredAt: row.answered_at,
    posted: row.posted === 1,
  };
}

function select(where: string, ...args: (string | number)[]): QuestionRecord[] {
  const rows = db().prepare(`select * from questions ${where}`).all(...args) as unknown as QuestionRow[];
  return rows.map(fromRow);
}

type NewQuestion = Pick<QuestionRecord, "id" | "run" | "ticket" | "ticketId" | "kind" | "text" | "options" | "askedAt"> & { service?: NeededService | null };

export function saveQuestion(q: NewQuestion): void {
  const service = q.service ? JSON.stringify(q.service) : "";
  db()
    .prepare("insert into questions (id, run, ticket, ticket_id, kind, text, options, service, status, asked_at) values (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)")
    .run(q.id, q.run, q.ticket, q.ticketId, q.kind, q.text, JSON.stringify(q.options), service, q.askedAt);
}

export function findQuestion(id: string): QuestionRecord | null {
  return select("where id = ?", id)[0] ?? null;
}

export function openQuestions(): QuestionRecord[] {
  return select("where status = 'open' order by asked_at");
}

export function questionsForRun(run: string): QuestionRecord[] {
  return select("where run = ? order by asked_at", run);
}

export function recentQuestions(limit = 100): QuestionRecord[] {
  return select("order by asked_at desc limit ?", limit);
}

export function wasHandedOver(ticket: string): boolean {
  return select("where ticket = ? order by asked_at desc limit 1", ticket)[0]?.decision === "handed";
}

export interface Answer {
  answer: string;
  decision: Decision | null;
  by: string;
  via: AnswerVia;
  posted?: boolean;
}

export function answerQuestion(id: string, a: Answer): boolean {
  const posted = a.via === "linear" || a.posted ? 1 : 0;
  const done = db()
    .prepare("update questions set status = 'answered', answer = ?, decision = ?, answered_by = ?, via = ?, answered_at = ?, posted = ? where id = ? and status = 'open'")
    .run(clip(redact(a.answer), MAX_ANSWER), a.decision, a.by, a.via, new Date().toISOString(), posted, id);
  if (Number(done.changes) === 0) return false;
  const q = findQuestion(id);
  if (q) journalAnswer(q);
  return true;
}

function journalAnswer(q: QuestionRecord): void {
  const decided = q.decision === "handed" ? "Handed to a teammate. " : decisionWord(q.decision);
  addJournal({ run: q.run, ticket: q.ticket, kind: q.kind === "approval" ? "approval" : "answer", text: `${decided}${q.answer ?? ""}`.trim(), why: `answer to: ${clip(q.text, 300)}`, by: q.answeredBy ?? "", source: q.via ?? "dashboard" });
}

function markPosted(id: string): void {
  db().prepare("update questions set posted = 1 where id = ?").run(id);
}

function cleanService(service: NeededService | null): NeededService | null {
  if (!service) return null;
  return { ...service, name: redact(service.name), repo: redact(service.repo), comment: redact(service.comment) };
}

export function settleMove(id: string, repos: string[]): void {
  const service = findQuestion(id)?.service;
  if (!service?.move) return;
  const settled: NeededService = { ...service, move: { ...service.move, repos } };
  db().prepare("update questions set service = ? where id = ?").run(JSON.stringify(settled), id);
}

function agreedToMove(q: QuestionRecord): boolean {
  return q.decision === "approve" || (q.decision === null && q.via === "linear");
}

export function agreedRepos(ticket: string): string[] {
  const answered = select("where ticket = ? and status = 'answered' order by asked_at", ticket);
  return answered.filter(agreedToMove).flatMap((q) => q.service?.move?.repos ?? []);
}

export function moveFromReply(run: string): string[] {
  const last = questionsForRun(run).filter((q) => q.status === "answered").at(-1);
  return last?.via === "linear" && agreedToMove(last) ? (last.service?.move?.repos ?? []) : [];
}

export async function askQuestion(ctx: Context, ticket: Ticket, runId: string, q: AgentQuestion): Promise<string> {
  const id = randomUUID().replaceAll("-", "").slice(0, 8);
  await ctx.tracker.comment(ticket.id, questionBody(id, runId, q));
  saveQuestion({ id, run: runId, ticket: ticket.identifier, ticketId: ticket.id, kind: q.kind, text: clip(redact(q.text), 2000), options: q.options, service: cleanService(q.service), askedAt: new Date().toISOString() });
  addJournal({ ticket: ticket.identifier, kind: "question", text: q.text, why: q.kind, by: "agent", source: "foreman" });
  log("question.asked", { ticket: ticket.identifier, question: id, kind: q.kind });
  return id;
}

function pendingSync(): QuestionRecord[] {
  return select("where status = 'open' or (status = 'answered' and via = 'dashboard' and posted = 0) order by asked_at");
}

async function syncOne(ctx: Context, q: QuestionRecord, comments: TicketComment[]): Promise<QuestionRecord | null> {
  const thread = questionThreads(comments).find((t) => t.id === q.id);
  if (q.status === "open") {
    if (thread?.answer) {
      answerQuestion(q.id, { answer: thread.answer, decision: thread.decision, by: "linear", via: "linear" });
      return findQuestion(q.id);
    }
    return null;
  }
  const already = comments.some((c) => !c.outsider && readMarkers(c.body).some((m) => m.answer === q.id));
  if (!already) await ctx.tracker.comment(q.ticketId, answerBody(q));
  markPosted(q.id);
  log("question.answer_posted", { ticket: q.ticket, question: q.id, skipped: already });
  return null;
}

export async function syncQuestions(ctx: Context): Promise<QuestionRecord[]> {
  const newlyAnswered: QuestionRecord[] = [];
  const byTicket = new Map<string, QuestionRecord[]>();
  for (const q of pendingSync()) byTicket.set(q.ticketId, [...(byTicket.get(q.ticketId) ?? []), q]);
  for (const [ticketId, list] of byTicket) {
    try {
      const comments = await ctx.tracker.comments(ticketId);
      for (const q of list) {
        const answered = await syncOne(ctx, q, comments);
        if (answered && letsForemanContinue(answered.decision)) newlyAnswered.push(answered);
      }
    } catch (err) {
      log("question.sync_error", { ticketId, error: errorMessage(err) });
    }
  }
  return newlyAnswered;
}
