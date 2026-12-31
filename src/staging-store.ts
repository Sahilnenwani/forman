import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { db } from "./db.js";
import { readInside } from "./safe-read.js";
import { statePath } from "./state.js";

export type StagingPhase = "before_merge" | "after_merge" | "manual";
export type StagingStatus = "running" | "passed" | "failed" | "skipped";

export interface StagingCheckItem {
  name: string;
  status: "passed" | "failed";
  detail: string;
}

export interface StagingScreenshot {
  file: string;
  caption: string;
}

export interface StagingDetails {
  checks: StagingCheckItem[];
  consoleErrors: string[];
  networkErrors: string[];
  smokePassed?: boolean;
  smokeOutput?: string;
  error?: string;
  stopped?: boolean;
}

export interface StagingCheckRecord {
  id: number;
  ticket: string;
  run: string | null;
  pr: string | null;
  repo: string;
  phase: StagingPhase;
  targetUrl: string;
  status: StagingStatus;
  summary: string;
  details: StagingDetails;
  screenshots: StagingScreenshot[];
  costUsd: number;
  startedAt: string;
  endedAt: string | null;
}

interface StagingRow {
  id: number;
  ticket: string;
  run: string | null;
  pr: string | null;
  repo: string;
  phase: StagingPhase;
  target_url: string;
  status: StagingStatus;
  summary: string;
  details_json: string;
  screenshots_json: string;
  cost_usd: number;
  started_at: string;
  ended_at: string | null;
}

const SAFE_SHOT = /^[a-zA-Z0-9._-]{1,80}\.png$/;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toRecord(row: StagingRow): StagingCheckRecord {
  return {
    id: row.id,
    ticket: row.ticket,
    run: row.run,
    pr: row.pr,
    repo: row.repo,
    phase: row.phase,
    targetUrl: row.target_url,
    status: row.status,
    summary: row.summary,
    details: parseJson<StagingDetails>(row.details_json, { checks: [], consoleErrors: [], networkErrors: [] }),
    screenshots: parseJson<StagingScreenshot[]>(row.screenshots_json, []),
    costUsd: row.cost_usd,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

export function createStagingCheck(input: {
  ticket: string;
  run: string | null;
  pr: string | null;
  repo: string;
  phase: StagingPhase;
  targetUrl: string;
}): StagingCheckRecord {
  const now = new Date().toISOString();
  const res = db()
    .prepare(
      "insert into staging_checks (ticket, run, pr, repo, phase, target_url, status, summary, details_json, screenshots_json, cost_usd, started_at) values (?, ?, ?, ?, ?, ?, 'running', '', '{}', '[]', 0, ?)",
    )
    .run(input.ticket.toUpperCase(), input.run, input.pr, input.repo, input.phase, input.targetUrl, now);
  return findStagingCheck(Number(res.lastInsertRowid))!;
}

export function finishStagingCheck(
  id: number,
  outcome: {
    status: Exclude<StagingStatus, "running">;
    summary: string;
    details: StagingDetails;
    screenshots: StagingScreenshot[];
    costUsd: number;
  },
): StagingCheckRecord | null {
  const now = new Date().toISOString();
  db()
    .prepare(
      "update staging_checks set status = ?, summary = ?, details_json = ?, screenshots_json = ?, cost_usd = ?, ended_at = ? where id = ?",
    )
    .run(outcome.status, outcome.summary, JSON.stringify(outcome.details), JSON.stringify(outcome.screenshots), outcome.costUsd, now, id);
  return findStagingCheck(id);
}

export function findStagingCheck(id: number): StagingCheckRecord | null {
  const row = db().prepare("select * from staging_checks where id = ?").get(id) as unknown as StagingRow | undefined;
  return row ? toRecord(row) : null;
}

export function stagingChecksForTicket(ticket: string): StagingCheckRecord[] {
  const rows = db()
    .prepare("select * from staging_checks where ticket = ? order by id desc limit 30")
    .all(ticket.toUpperCase()) as unknown as StagingRow[];
  return rows.map(toRecord);
}

export function stagingShotsDir(checkId: number): string {
  const dir = join(statePath("staging-shots"), String(checkId));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeShotName(name: string): string | null {
  const base = name.trim().replace(/^.*[\\/]/, "");
  return SAFE_SHOT.test(base) ? base : null;
}

export function closeOrphanStagingChecks(): number {
  const now = new Date().toISOString();
  const res = db()
    .prepare(
      "update staging_checks set status = 'failed', summary = 'Stopped: worker restarted before staging check finished', ended_at = ? where status = 'running'",
    )
    .run(now);
  return Number(res.changes);
}

export function readStagingScreenshot(checkId: number, filename: string): Buffer | null {
  const safe = safeShotName(filename);
  if (!safe || !Number.isInteger(checkId) || checkId <= 0) return null;
  const root = statePath("staging-shots");
  try {
    return readInside(root, join(root, String(checkId), safe));
  } catch {
    return null;
  }
}
