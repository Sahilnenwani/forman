import { db } from "../db.js";

export const GLOBAL_LESSONS = "global";
export const MAX_LESSONS_IN_PROMPT = 20;

export type LessonStatus = "pending" | "approved" | "dismissed";

export interface Lesson {
  id: number;
  scope: string;
  text: string;
  why: string;
  status: LessonStatus;
  count: number;
  firstRun: string;
  lastRun: string;
  at: string;
  updatedAt: string;
}

export interface LessonInput {
  sameAs: number | null;
  text: string;
  why: string;
}

interface LessonRow {
  id: number;
  scope: string;
  text: string;
  why: string;
  status: LessonStatus;
  count: number;
  first_run: string;
  last_run: string;
  at: string;
  updated_at: string;
}

function fromRow(row: LessonRow): Lesson {
  return {
    id: row.id,
    scope: row.scope,
    text: row.text,
    why: row.why,
    status: row.status,
    count: row.count,
    firstRun: row.first_run,
    lastRun: row.last_run,
    at: row.at,
    updatedAt: row.updated_at,
  };
}

function rows(sql: string, ...params: (string | number)[]): Lesson[] {
  return (db().prepare(sql).all(...params) as unknown as LessonRow[]).map(fromRow);
}

export function findLesson(id: number): Lesson | null {
  return rows("select * from lessons where id = ?", id)[0] ?? null;
}

export function lessonsForScopes(scopes: string[]): Lesson[] {
  const marks = scopes.map(() => "?").join(", ");
  return rows(`select * from lessons where scope in (${marks}) order by id`, ...scopes);
}

export function lessonsWithStatus(status: LessonStatus): Lesson[] {
  return rows("select * from lessons where status = ? order by updated_at desc", status);
}

export function lessonsForRun(run: string): Lesson[] {
  return rows("select l.* from lessons l join lesson_runs r on r.lesson = l.id where r.run = ? order by l.id", run);
}

function linkRun(lesson: number, run: string): boolean {
  const done = db().prepare("insert or ignore into lesson_runs (lesson, run) values (?, ?)").run(lesson, run);
  return Number(done.changes) > 0;
}

function seenAgain(lesson: Lesson, run: string, now: string): Lesson {
  if (linkRun(lesson.id, run)) {
    db().prepare("update lessons set count = count + 1, last_run = ?, updated_at = ? where id = ?").run(run, now, lesson.id);
  }
  return findLesson(lesson.id) ?? lesson;
}

function addLesson(scope: string, run: string, input: LessonInput, now: string): Lesson {
  const made = db()
    .prepare("insert into lessons (scope, text, why, first_run, last_run, at, updated_at) values (?, ?, ?, ?, ?, ?, ?)")
    .run(scope, input.text, input.why, run, run, now, now);
  const id = Number(made.lastInsertRowid);
  linkRun(id, run);
  return findLesson(id) as Lesson;
}

export function learn(run: string, scope: string, input: LessonInput, known: Lesson[], now = new Date().toISOString()): Lesson {
  const same = known.find((l) => l.id === input.sameAs);
  if (same) return seenAgain(same, run, now);
  return addLesson(scope, run, input, now);
}

export function setLessonStatus(id: number, status: LessonStatus): Lesson | null {
  db().prepare("update lessons set status = ?, updated_at = ? where id = ?").run(status, new Date().toISOString(), id);
  return findLesson(id);
}

export function lessonsText(scopes: string[]): string {
  const marks = scopes.map(() => "?").join(", ");
  const used = rows(`select * from lessons where status = 'approved' and scope in (${marks}) order by count desc, id limit ${MAX_LESSONS_IN_PROMPT}`, ...scopes);
  if (used.length === 0) return "";
  const lines = used.map((l, i) => `${i + 1}. ${l.text}`);
  return `## Lessons from past runs\n\n${lines.join("\n")}`;
}
