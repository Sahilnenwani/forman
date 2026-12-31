import { readFileSync, rmSync } from "node:fs";
import { isMissing, statePath, writeAtomic } from "./state.js";

export interface Problem {
  at: string;
  text: string;
}

const FILE = "problem.json";

export function reportProblem(text: string): void {
  writeAtomic(FILE, JSON.stringify({ at: new Date().toISOString(), text }));
}

export function clearProblem(): void {
  rmSync(statePath(FILE), { force: true });
}

export function readProblem(): Problem | null {
  try {
    return JSON.parse(readFileSync(statePath(FILE), "utf8")) as Problem;
  } catch (err) {
    if (isMissing(err) || err instanceof SyntaxError) return null;
    throw err;
  }
}

export interface Schedule {
  nextAt: string;
  nextWatchAt?: string;
  lastPassAt?: string;
  manual: boolean;
  intervalMinutes?: number;
  watchPollSeconds?: number;
  activeHours?: string | null;
  outsideActiveHours?: boolean;
  runningPass?: boolean;
  checkingPrs?: boolean;
}

const SCHEDULE_FILE = "schedule.json";

export function saveSchedule(nextAt: Date, manual: boolean, extra: Omit<Partial<Schedule>, "nextAt" | "manual"> = {}): void {
  const prev = readSchedule();
  const data: Schedule = {
    ...(prev ?? {}),
    ...extra,
    nextAt: nextAt.toISOString(),
    manual,
  };
  writeAtomic(SCHEDULE_FILE, JSON.stringify(data));
}

export function readSchedule(): Schedule | null {
  try {
    return JSON.parse(readFileSync(statePath(SCHEDULE_FILE), "utf8")) as Schedule;
  } catch (err) {
    if (isMissing(err) || err instanceof SyntaxError) return null;
    throw err;
  }
}

function parseMinutes(hhmm: string): number {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function isWithinActiveHours(activeHours: string | null, now = new Date()): boolean {
  if (!activeHours) return true;
  const parts = activeHours.split("-");
  if (parts.length !== 2) return true;
  const start = parseMinutes(parts[0] ?? "00:00");
  const end = parseMinutes(parts[1] ?? "24:00");
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start <= end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}
