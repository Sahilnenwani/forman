import { pendingCommunications } from "./comms-store.js";
import { db } from "./db.js";
import { activeHolds, type Hold } from "./holds.js";
import { allPrsMerged, openPrStatuses, prStatuses, prUrls, type PrStatus } from "./pr-status.js";
import { openQuestions } from "./questions.js";
import type { GroupedRun } from "./run-groups.js";
import { lessonsWithStatus } from "./supervisor/lessons.js";

export type AttentionKind = "question" | "message" | "merge" | "held" | "blocked" | "failed" | "staging" | "lessons";

export interface AttentionItem {
  key: string;
  kind: AttentionKind;
  ticket: string | null;
  run: string | null;
  pr: string | null;
  text: string;
  more: string[];
  since: string;
  ref: string | null;
}

const ORDER: AttentionKind[] = ["question", "message", "merge", "held", "blocked", "failed", "staging", "lessons"];
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

interface Scene {
  latest: Map<string, GroupedRun>;
  cutoff: string;
  now: Date;
}

function latestByTicket(groups: GroupedRun[]): Map<string, GroupedRun> {
  const latest = new Map<string, GroupedRun>();
  for (const group of groups) {
    const known = latest.get(group.ticket);
    if (!known || group.startedAt > known.startedAt) latest.set(group.ticket, group);
  }
  return latest;
}

function isWorking(scene: Scene, ticket: string): boolean {
  return scene.latest.get(ticket)?.status === "running";
}

function runOf(scene: Scene, ticket: string): string | null {
  return scene.latest.get(ticket)?.id ?? null;
}

function questionItems(): AttentionItem[] {
  return openQuestions().map((q) => ({ key: `question:${q.id}`, kind: "question", ticket: q.ticket, run: q.run, pr: null, text: q.text, more: [], since: q.askedAt, ref: q.id }));
}

function messageItems(scene: Scene): AttentionItem[] {
  return pendingCommunications().map((c) => ({
    key: `message:${c.id}`,
    kind: "message",
    ticket: c.ticket || null,
    run: runOf(scene, c.ticket),
    pr: null,
    text: `A ${c.platform} message is waiting for your approval`,
    more: c.body ? [c.body.slice(0, 280)] : [],
    since: c.at,
    ref: String(c.id),
  }));
}

function holdIsLive(hold: Hold): boolean {
  if (!hold.pr) return true;
  const status = prStatuses([hold.pr])[0];
  return !status || status.state === "open";
}

function heldItems(scene: Scene): AttentionItem[] {
  return activeHolds(scene.now)
    .filter((h) => holdIsLive(h) && !isWorking(scene, h.ticket))
    .map((h) => ({ key: `held:${h.key}`, kind: "held", ticket: h.ticket, run: runOf(scene, h.ticket), pr: h.pr, text: h.reason, more: [], since: h.since, ref: null }));
}

function mergeItem(scene: Scene, status: PrStatus): AttentionItem {
  return { key: `merge:${status.pr}`, kind: "merge", ticket: status.ticket, run: runOf(scene, status.ticket), pr: status.pr, text: "Checks and reviews are done. It is ready to merge.", more: [], since: status.since ?? status.at, ref: null };
}

function blockedItem(scene: Scene, status: PrStatus, yours: string[]): AttentionItem {
  return { key: `blocked:${status.pr}`, kind: "blocked", ticket: status.ticket, run: runOf(scene, status.ticket), pr: status.pr, text: yours[0] ?? "", more: yours.slice(1), since: status.since ?? status.at, ref: null };
}

function prItem(scene: Scene, status: PrStatus): AttentionItem | null {
  if (isWorking(scene, status.ticket)) return null;
  if (status.ready) return mergeItem(scene, status);
  const yours = status.left.filter((item) => item.who === "you").map((item) => item.text);
  return yours.length > 0 ? blockedItem(scene, status, yours) : null;
}

function prItems(scene: Scene, held: Set<string>): AttentionItem[] {
  return openPrStatuses()
    .filter((status) => !held.has(status.pr))
    .map((status) => prItem(scene, status))
    .filter((item): item is AttentionItem => item !== null);
}

function failedItems(scene: Scene): AttentionItem[] {
  return [...scene.latest.values()]
    .filter((g) => g.kind === "ticket" && g.status === "failed" && (g.endedAt ?? g.startedAt) >= scene.cutoff && !allPrsMerged(prUrls(g.pr), g.remaining))
    .map((g) => ({ key: `failed:${g.id}`, kind: "failed", ticket: g.ticket, run: g.id, pr: null, text: g.detail || "The run failed without a reason", more: [], since: g.endedAt ?? g.startedAt, ref: null }));
}

interface CheckRow {
  id: number;
  ticket: string;
  phase: string;
  status: string;
  summary: string;
  endedAt: string | null;
  startedAt: string;
}

function latestChecks(): CheckRow[] {
  return db()
    .prepare("select id, ticket, phase, status, summary, started_at as startedAt, ended_at as endedAt from staging_checks where id in (select max(id) from staging_checks group by ticket)")
    .all() as unknown as CheckRow[];
}

function checkStillMatters(scene: Scene, check: CheckRow): boolean {
  if (check.status !== "failed" || check.startedAt < scene.cutoff || isWorking(scene, check.ticket)) return false;
  if (check.phase !== "before_merge") return true;
  const group = scene.latest.get(check.ticket);
  return !group || !allPrsMerged(prUrls(group.pr), group.remaining);
}

function stagingItems(scene: Scene): AttentionItem[] {
  return latestChecks()
    .filter((check) => checkStillMatters(scene, check))
    .map((check) => ({
      key: `staging:${check.id}`,
      kind: "staging",
      ticket: check.ticket,
      run: runOf(scene, check.ticket),
      pr: null,
      text: check.summary || "The staging check failed",
      more: [],
      since: check.endedAt ?? check.startedAt,
      ref: String(check.id),
    }));
}

function lessonItems(): AttentionItem[] {
  const pending = lessonsWithStatus("pending");
  if (pending.length === 0) return [];
  const top = [...pending].sort((a, b) => b.count - a.count)[0];
  const since = pending.map((l) => l.updatedAt).sort()[0] ?? new Date().toISOString();
  const word = pending.length === 1 ? "lesson is" : "lessons are";
  return [{ key: "lessons", kind: "lessons", ticket: null, run: null, pr: null, text: `${pending.length} ${word} waiting. Approved ones are given to every future run.`, more: top ? [`Seen most often (${top.count}): ${top.text}`] : [], since, ref: null }];
}

function byUrgency(a: AttentionItem, b: AttentionItem): number {
  const rank = ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind);
  return rank !== 0 ? rank : a.since.localeCompare(b.since);
}

export function attentionItems(groups: GroupedRun[], now = new Date()): AttentionItem[] {
  const scene: Scene = { latest: latestByTicket(groups), cutoff: new Date(now.getTime() - RECENT_MS).toISOString(), now };
  const held = heldItems(scene);
  const heldPrs = new Set(held.map((h) => h.pr).filter((pr): pr is string => pr !== null));
  const asked = new Set(openQuestions().map((q) => q.ticket));
  const failed = failedItems(scene).filter((item) => !asked.has(item.ticket ?? ""));
  return [...questionItems(), ...messageItems(scene), ...held, ...prItems(scene, heldPrs), ...failed, ...stagingItems(scene), ...lessonItems()].sort(byUrgency);
}
