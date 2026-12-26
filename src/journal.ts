import { closeSync, fstatSync, readSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { db } from "./db.js";
import { clip, errorMessage, log, redact } from "./log.js";
import { currentRun } from "./run-context.js";
import { openInside, UnsafePathError } from "./safe-read.js";
import { isMissing } from "./state.js";

export type JournalKind = "understanding" | "purpose" | "decision" | "approval" | "question" | "answer" | "note" | "review" | "finding" | "verdict";
export type JournalSource = "agent" | "result" | "foreman" | "linear" | "github" | "dashboard";

export interface JournalEntry {
  id: number;
  run: string | null;
  ticket: string;
  at: string;
  kind: JournalKind;
  text: string;
  why: string;
  by: string;
  source: JournalSource;
}

export interface NewEntry {
  ticket: string;
  kind: JournalKind;
  text: string;
  why?: string;
  by?: string;
  source: JournalSource;
  run?: string | null;
  at?: string;
}

export const JOURNAL_FILE = "journal.jsonl";
const MAX_TEXT = 2000;
const MAX_LINE_BYTES = 8192;
const MAX_AGENT_ENTRIES = 200;
const TAIL_MS = 1000;

const agentLine = z.object({
  kind: z.enum(["understanding", "purpose", "decision", "note"]),
  text: z.string().trim().min(1),
  why: z.string().optional().default(""),
});

export type AgentLine = z.output<typeof agentLine>;

function cleanText(text: string): string {
  return clip(redact(text), MAX_TEXT);
}

export function addJournal(entry: NewEntry): void {
  const run = entry.run === undefined ? (currentRun()?.id ?? null) : entry.run;
  try {
    db()
      .prepare("insert into journal (run, ticket, at, kind, text, why, by, source) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(run, entry.ticket, entry.at ?? new Date().toISOString(), entry.kind, cleanText(entry.text), cleanText(entry.why ?? ""), clip(entry.by ?? "", 120), entry.source);
  } catch (err) {
    log("journal.write_error", { error: errorMessage(err) });
  }
}

export function journalForRun(run: string): JournalEntry[] {
  return db().prepare("select * from journal where run = ? order by id").all(run) as unknown as JournalEntry[];
}

export function journalForTicket(ticket: string): JournalEntry[] {
  return db().prepare("select * from journal where ticket = ? order by id").all(ticket) as unknown as JournalEntry[];
}

function countKind(run: string, kind: JournalKind): number {
  const row = db().prepare("select count(*) as n from journal where run = ? and kind = ?").get(run, kind) as { n: number };
  return row.n;
}

export function parseAgentLine(line: string): AgentLine | null {
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) return null;
  try {
    const parsed = agentLine.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function readFrom(path: string, offset: number): Buffer {
  const fd = openInside(dirname(path), path);
  try {
    const size = fstatSync(fd).size;
    if (size <= offset) return Buffer.alloc(0);
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    return buf;
  } finally {
    closeSync(fd);
  }
}

export class JournalTail {
  private offset = 0;
  private taken = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly path: string,
    private readonly ticket: string,
  ) {}

  start(): this {
    rmSync(this.path, { force: true });
    this.timer = setInterval(() => this.drain(false), TAIL_MS);
    this.timer.unref();
    return this;
  }

  stop(): void {
    this.stopTimer();
    this.drain(true);
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  drain(final: boolean): void {
    try {
      this.take(final);
    } catch (err) {
      if (err instanceof UnsafePathError) this.stopTimer();
      if (!isMissing(err)) log("journal.read_error", { error: errorMessage(err) });
    }
  }

  private take(final: boolean): void {
    const chunk = readFrom(this.path, this.offset);
    const end = final ? chunk.length : chunk.lastIndexOf(0x0a) + 1;
    if (end <= 0) return;
    this.offset += end;
    for (const line of chunk.subarray(0, end).toString("utf8").split("\n")) this.keep(line);
  }

  private keep(line: string): void {
    if (line.trim().length === 0 || this.taken >= MAX_AGENT_ENTRIES) return;
    const entry = parseAgentLine(line);
    if (!entry) return;
    this.taken++;
    addJournal({ ticket: this.ticket, kind: entry.kind, text: entry.text, why: entry.why, source: "agent" });
    log("agent.journal", { kind: entry.kind, text: clip(entry.text, 160), ...(entry.why ? { why: clip(entry.why, 160) } : {}) });
  }
}

export interface ResultNotes {
  understanding: string;
  purpose: string;
  decisions: { text: string; why: string }[];
  selfReview?: {
    patternsMatched: string;
    familyChecked: string;
    commentsTrimmed: boolean;
    edgeCasesChecked: string[];
  };
}

function selfReviewSummary(sr: ResultNotes["selfReview"]): string {
  if (!sr) return "";
  const parts: string[] = [];
  if (sr.patternsMatched.trim()) parts.push(`Patterns: ${sr.patternsMatched.trim()}`);
  if (sr.familyChecked.trim()) parts.push(`Family checked: ${sr.familyChecked.trim()}`);
  if (sr.edgeCasesChecked.length > 0) parts.push(`Edge cases: ${sr.edgeCasesChecked.join("; ")}`);
  if (sr.commentsTrimmed) parts.push("Comments trimmed");
  return parts.join(" · ");
}

export function journalFromResult(ticket: string, notes: ResultNotes): void {
  const run = currentRun()?.id;
  if (!run) return;
  if (notes.understanding.trim() && countKind(run, "understanding") === 0) addJournal({ ticket, kind: "understanding", text: notes.understanding, source: "result" });
  if (notes.purpose.trim() && countKind(run, "purpose") === 0) addJournal({ ticket, kind: "purpose", text: notes.purpose, source: "result" });
  const reviewNote = selfReviewSummary(notes.selfReview);
  if (reviewNote && countKind(run, "note") === 0) addJournal({ ticket, kind: "note", text: `Self-review — ${reviewNote}`, source: "result" });
  if (countKind(run, "decision") > 0) return;
  for (const d of notes.decisions.slice(0, MAX_AGENT_ENTRIES)) {
    if (d.text.trim()) addJournal({ ticket, kind: "decision", text: d.text, why: d.why, source: "result" });
  }
}
