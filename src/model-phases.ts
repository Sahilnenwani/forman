import { db } from "./db.js";
import { clip } from "./log.js";
import { currentRun } from "./run-context.js";

export interface ModelPhaseRecord {
  id: number;
  at: string;
  runId: string | null;
  ticket: string;
  repo: string;
  phase: string;
  model: string;
  effort: string;
  costUsd: number;
  summary: string;
}

interface ModelPhaseRow {
  id: number;
  at: string;
  run_id: string | null;
  ticket: string;
  repo: string;
  phase: string;
  model: string;
  effort: string;
  cost_usd: number;
  summary: string;
}

function toRecord(row: ModelPhaseRow): ModelPhaseRecord {
  return {
    id: row.id,
    at: row.at,
    runId: row.run_id,
    ticket: row.ticket,
    repo: row.repo,
    phase: row.phase,
    model: row.model,
    effort: row.effort,
    costUsd: Number(row.cost_usd || 0),
    summary: row.summary,
  };
}

export function recordModelPhase(input: {
  ticket?: string | null;
  runId?: string | null;
  repo?: string;
  phase: string;
  model: string;
  effort?: string | null;
  costUsd?: number;
  summary?: string;
}): ModelPhaseRecord | null {
  try {
    const run = currentRun();
    const ticket = (input.ticket ?? run?.ticket ?? "").trim().toUpperCase();
    if (!ticket) return null;
    const at = new Date().toISOString();
    const runId = input.runId ?? run?.id ?? null;
    const repo = clip(input.repo ?? "", 160);
    const phase = clip(input.phase, 64);
    const model = clip(input.model || "default", 80);
    const effort = clip(input.effort ?? "", 32);
    const costUsd = Math.round(Number(input.costUsd ?? 0) * 10_000) / 10_000;
    const summary = clip(input.summary ?? "", 400);
    const res = db()
      .prepare("insert into model_phases (at, run_id, ticket, repo, phase, model, effort, cost_usd, summary) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(at, runId, ticket, repo, phase, model, effort, costUsd, summary);
    return { id: Number(res.lastInsertRowid), at, runId, ticket, repo, phase, model, effort, costUsd, summary };
  } catch {
    return null;
  }
}

export function modelPhasesForTicket(ticket: string, limit = 100): ModelPhaseRecord[] {
  const key = ticket.trim().toUpperCase();
  if (!key) return [];
  const rows = db()
    .prepare("select * from model_phases where upper(ticket) = ? order by id asc limit ?")
    .all(key, limit) as unknown as ModelPhaseRow[];
  return rows.map(toRecord);
}

export function formatModelPhasesBlock(ticket: string): string {
  const rows = modelPhasesForTicket(ticket, 60);
  if (rows.length === 0) return "(none recorded yet)";
  return rows
    .map((r) => {
      const effort = r.effort ? ` (${r.effort})` : "";
      const repo = r.repo ? ` [${r.repo}]` : "";
      const cost = r.costUsd > 0 ? ` $${r.costUsd.toFixed(2)}` : "";
      const note = r.summary ? ` — ${r.summary}` : "";
      return `- ${r.at.slice(0, 16)} ${r.phase}${repo}: ${r.model}${effort}${cost}${note}`;
    })
    .join("\n");
}
