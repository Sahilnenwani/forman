import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync as Database } from "node:sqlite";
import { stateDir, statePath } from "./state.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export const DB_FILE = "foreman.db";

const SCHEMA = `
create table if not exists runs (
  id text primary key,
  kind text not null,
  ticket text not null,
  repo text not null,
  pr text,
  owner text not null,
  pid integer not null,
  started_at text not null,
  ended_at text,
  status text not null,
  cost_usd real not null default 0,
  detail text not null default '',
  reason text not null default '',
  heartbeat text,
  parent text
);
create index if not exists runs_started on runs(started_at);
create table if not exists pr_status (
  pr text primary key,
  ticket text not null,
  at text not null,
  data text not null
);
create table if not exists events (
  id integer primary key autoincrement,
  at text not null,
  event text not null,
  run text,
  data text not null
);
create index if not exists events_run on events(run, id);
create index if not exists events_at on events(at);
create table if not exists journal (
  id integer primary key autoincrement,
  run text,
  ticket text not null,
  at text not null,
  kind text not null,
  text text not null,
  why text not null default '',
  by text not null default '',
  source text not null
);
create index if not exists journal_run on journal(run, id);
create index if not exists journal_ticket on journal(ticket, id);
create table if not exists seen (
  key text primary key,
  at text not null
);
create table if not exists questions (
  id text primary key,
  run text,
  ticket text not null,
  ticket_id text not null,
  kind text not null,
  text text not null,
  options text not null default '[]',
  status text not null,
  answer text,
  decision text,
  answered_by text,
  via text,
  asked_at text not null,
  answered_at text,
  posted integer not null default 0
);
create index if not exists questions_status on questions(status, asked_at);
create table if not exists actions (
  id integer primary key autoincrement,
  run text not null,
  at text not null,
  kind text not null,
  tool text not null default '',
  tool_use_id text,
  summary text not null default '',
  input text not null default '',
  output text,
  is_error integer not null default 0,
  done_at text
);
create index if not exists actions_run on actions(run, id);
create index if not exists actions_tool_use on actions(run, tool_use_id);
create index if not exists actions_at on actions(at);
create table if not exists findings (
  id integer primary key autoincrement,
  run text not null,
  ticket text not null,
  signal text not null,
  key text not null,
  severity text not null,
  reason text not null,
  first_action integer,
  last_action integer,
  count integer not null default 1,
  taken text not null default 'flagged',
  label text,
  at text not null,
  updated_at text not null,
  unique (run, signal, key)
);
create index if not exists findings_run on findings(run, id);
create table if not exists reviews (
  run text primary key,
  status text not null,
  task text,
  at text not null,
  done_at text,
  cost_usd real not null default 0,
  verdict text,
  summary text not null default '',
  problems text not null default '[]',
  problem text
);
create index if not exists reviews_status on reviews(status, at);
create table if not exists lessons (
  id integer primary key autoincrement,
  scope text not null,
  text text not null,
  why text not null default '',
  status text not null default 'pending',
  count integer not null default 1,
  first_run text not null,
  last_run text not null,
  at text not null,
  updated_at text not null
);
create index if not exists lessons_scope on lessons(scope, status);
create table if not exists claims (
  comment text primary key,
  run text not null,
  data text not null
);
create table if not exists lesson_runs (
  lesson integer not null,
  run text not null,
  primary key (lesson, run)
);
create table if not exists secrets (
  key text primary key,
  value_enc text not null,
  hint text not null default '',
  updated_at text not null
);
create table if not exists mcp_servers (
  name text primary key,
  enabled integer not null default 1,
  transport text not null,
  config_json text not null,
  secrets_enc text,
  updated_at text not null
);
create table if not exists skills (
  name text primary key,
  description text not null,
  content text not null,
  enabled integer not null default 0,
  scope text not null default 'global',
  source_url text not null default '',
  updated_at text not null
);
create table if not exists repo_architectures (
  repo text primary key,
  github text not null default '',
  sha text not null,
  base text not null,
  version integer not null default 1,
  overview text not null default '',
  architecture_md text not null default '',
  database_md text not null default '',
  patterns_md text not null default '',
  diagram_svg text not null default '',
  areas_json text not null default '{}',
  built_at text not null,
  updated_at text not null
);
create table if not exists repo_arch_suggestions (
  id integer primary key autoincrement,
  repo text not null,
  category text not null,
  severity text not null default 'medium',
  title text not null,
  current_state text not null default '',
  recommendation text not null,
  files_json text not null default '[]',
  status text not null default 'open',
  created_at text not null,
  updated_at text not null
);
create index if not exists repo_arch_suggestions_repo on repo_arch_suggestions (repo, status);
create table if not exists arch_context_files (
  id integer primary key autoincrement,
  repo text not null default '',
  name text not null,
  content text not null,
  bytes integer not null,
  hash text not null,
  added_at text not null,
  unique (repo, name)
);
create table if not exists arch_cleanups (
  repo text primary key,
  version integer not null,
  file_ids text not null default '[]',
  report text not null,
  created_at text not null
);
create table if not exists ticket_info (
  ticket text primary key,
  linear_id text not null default '',
  title text not null default '',
  status text not null default '',
  url text not null default '',
  labels text not null default '[]',
  estimate real,
  assignee text,
  assignee_id text,
  updated_at text not null
);
create table if not exists ticket_checks (
  ticket text primary key,
  content_key text not null default '',
  result text,
  choice text,
  cost_usd real not null default 0,
  model text not null default '',
  checked_at text,
  answers text not null default '[]'
);
create table if not exists run_queue (
  id integer primary key autoincrement,
  ticket text not null unique,
  repos text not null,
  reason text not null default '',
  notes text not null default '',
  queued_at text not null
);
create table if not exists chat_messages (
  id integer primary key autoincrement,
  ticket text not null,
  run text,
  role text not null,
  mode text not null,
  text text not null,
  meta_json text not null default '{}',
  cost_usd real not null default 0,
  at text not null
);
create index if not exists chat_messages_ticket on chat_messages (ticket, id);
create table if not exists staging_checks (
  id integer primary key autoincrement,
  ticket text not null,
  run text,
  pr text,
  repo text not null,
  phase text not null,
  target_url text not null,
  status text not null,
  summary text not null default '',
  details_json text not null default '{}',
  screenshots_json text not null default '[]',
  cost_usd real not null default 0,
  started_at text not null,
  ended_at text
);
create index if not exists staging_checks_ticket on staging_checks (ticket, id);
create table if not exists communications (
  id integer primary key autoincrement,
  at text not null,
  run_id text,
  ticket text not null default '',
  platform text not null,
  action text not null,
  target text not null default '',
  url text not null default '',
  body text not null default '',
  status text not null default 'sent',
  category text not null default '',
  payload_json text not null default ''
);
create index if not exists communications_ticket on communications (ticket, id);
create index if not exists communications_at on communications (at);
create table if not exists model_phases (
  id integer primary key autoincrement,
  at text not null,
  run_id text,
  ticket text not null,
  repo text not null default '',
  phase text not null,
  model text not null,
  effort text not null default '',
  cost_usd real not null default 0,
  summary text not null default ''
);
create index if not exists model_phases_ticket on model_phases (ticket, id);
create table if not exists final_audits (
  run_id text primary key,
  ticket text not null,
  at text not null,
  data text not null
);
create index if not exists final_audits_ticket on final_audits (ticket, at);
create table if not exists holds (
  key text primary key,
  ticket text not null,
  pr text,
  reason text not null,
  since text not null,
  last_at text not null
);
create table if not exists pr_facts (
  pr text primary key,
  ticket text not null,
  repo text not null,
  state text not null,
  author text,
  created_at text,
  merged_at text,
  closed_at text,
  additions integer,
  deletions integer,
  files integer,
  synced_at text not null,
  error text,
  checks_error text
);
create index if not exists pr_facts_pr on pr_facts(pr);
create index if not exists pr_facts_created on pr_facts(created_at);
create index if not exists pr_facts_merged on pr_facts(merged_at);
create table if not exists pr_reviews (
  id text primary key,
  pr text not null,
  author text not null,
  is_bot integer not null default 0,
  state text not null,
  submitted_at text not null,
  nitpicks integer not null default 0
);
create index if not exists pr_reviews_pr on pr_reviews(pr);
create index if not exists pr_reviews_submitted on pr_reviews(submitted_at);
create table if not exists review_comments (
  id text primary key,
  pr text not null,
  author text not null,
  is_bot integer not null default 0,
  severity text not null,
  category text not null default '',
  path text not null default '',
  url text not null default '',
  created_at text not null,
  resolved integer not null default 0,
  outdated integer not null default 0
);
create index if not exists review_comments_pr on review_comments(pr);
create index if not exists review_comments_created on review_comments(created_at);
create table if not exists pr_checks (
  pr text not null,
  sha text not null,
  name text not null,
  app text not null default '',
  conclusion text not null,
  started_at text,
  completed_at text,
  pushed_at text,
  primary key (pr, sha, name)
);
create index if not exists pr_checks_pr on pr_checks(pr);
create index if not exists pr_checks_completed on pr_checks(completed_at);
`;

const open = new Map<string, Database>();

const ADDED_COLUMNS: { table: string; column: string; type: string }[] = [
  { table: "runs", column: "reason", type: "text not null default ''" },
  { table: "runs", column: "heartbeat", type: "text" },
  { table: "runs", column: "parent", type: "text" },
  { table: "run_queue", column: "notes", type: "text not null default ''" },
  { table: "communications", column: "status", type: "text not null default 'sent'" },
  { table: "communications", column: "category", type: "text not null default ''" },
  { table: "communications", column: "payload_json", type: "text not null default ''" },
  { table: "skills", column: "seed_hash", type: "text not null default ''" },
  { table: "ticket_checks", column: "answers", type: "text not null default '[]'" },
  { table: "ticket_info", column: "assignee_id", type: "text" },
  { table: "questions", column: "service", type: "text not null default ''" },
];

function addMissingColumns(conn: Database): void {
  for (const c of ADDED_COLUMNS) {
    const columns = conn.prepare(`pragma table_info(${c.table})`).all() as { name: string }[];
    if (!columns.some((col) => col.name === c.column)) conn.exec(`alter table ${c.table} add column ${c.column} ${c.type}`);
  }
}

const REVIEW_UPGRADE = "upgrade:ticket-runs-in-review";

function reopenOpenedPrs(conn: Database): void {
  const first = conn.prepare("insert or ignore into seen (key, at) values (?, ?)").run(REVIEW_UPGRADE, new Date().toISOString());
  if (Number(first.changes) > 0) conn.exec("update runs set status = 'review' where kind = 'ticket' and status = 'done' and pr is not null and pr != ''");
}

export function db(): Database {
  const path = statePath(DB_FILE);
  const existing = open.get(path);
  if (existing) return existing;
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const conn = new DatabaseSync(path);
  chmodSync(path, 0o600);
  conn.exec("pragma journal_mode = wal; pragma busy_timeout = 5000; pragma synchronous = normal;");
  conn.exec(SCHEMA);
  addMissingColumns(conn);
  reopenOpenedPrs(conn);
  open.set(path, conn);
  return conn;
}

export function firstTime(key: string): boolean {
  const done = db().prepare("insert or ignore into seen (key, at) values (?, ?)").run(key, new Date().toISOString());
  return Number(done.changes) > 0;
}

export function hasSeen(key: string): boolean {
  return Boolean(db().prepare("select 1 from seen where key = ?").get(key));
}

export function markSeen(key: string): void {
  db().prepare("insert or ignore into seen (key, at) values (?, ?)").run(key, new Date().toISOString());
}
