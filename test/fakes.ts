import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { Engine, EngineResult, EngineTask } from "../src/engine/engine.js";
import type { CheckRun, CommitStatus, GitHubApi, IssueComment, OrgRepo, OwnRepo, Pull, PullCheck, PullFacts, PullRef, PullState, Review, Thread } from "../src/github/client.js";
import type { Tracker } from "../src/tracker/tracker.js";
import type { OptInFacts, Ticket, TicketComment } from "../src/types.js";

export class FakeTracker implements Tracker {
  statuses = new Map<string, string>();
  posted: string[] = [];
  removed: string[] = [];
  added: string[] = [];
  private clock = Date.parse("2026-11-29T10:00:00Z");

  constructor(private readonly tickets: Ticket[]) {}

  async resolveUser(): Promise<string | null> {
    return "me";
  }

  async candidates(): Promise<Ticket[]> {
    return this.tickets.map((t) => ({ ...t, status: this.statuses.get(t.id) ?? t.status }));
  }

  async getTicket(id: string): Promise<Ticket> {
    const t = this.tickets.find((x) => x.id === id || x.identifier === id);
    if (!t) throw new Error(`no ticket ${id}`);
    return { ...t, status: this.statuses.get(t.id) ?? t.status };
  }

  history: TicketComment[] = [];

  advance(ms: number): void {
    this.clock += ms;
  }

  async comments(): Promise<TicketComment[]> {
    return this.history;
  }

  async comment(_id: string, body: string): Promise<TicketComment> {
    this.clock += 1000;
    const c = { id: `c${this.history.length + 1}`, body, createdAt: new Date(this.clock).toISOString() };
    this.posted.push(body);
    this.history.push(c);
    return c;
  }

  async updateComment(id: string, body: string): Promise<void> {
    const c = this.history.find((x) => x.id === id);
    if (!c) throw new Error(`no comment ${id}`);
    c.body = body;
  }

  async setStatus(id: string, _team: string, status: string): Promise<void> {
    this.statuses.set(id, status);
  }

  optInFacts: OptInFacts | Error = { assignee: null, labelsAdded: [] };

  async optIn(): Promise<OptInFacts> {
    if (this.optInFacts instanceof Error) throw this.optInFacts;
    return this.optInFacts;
  }

  async removeLabels(_id: string, names: string[]): Promise<void> {
    this.removed.push(...names);
  }

  async addLabels(_id: string, _team: string, names: string[]): Promise<void> {
    this.added.push(...names);
  }
}

export function emptyFacts(over: Partial<PullFacts> = {}): PullFacts {
  return { state: "OPEN", author: "worker", createdAt: "2026-01-01T00:00:00Z", mergedAt: null, closedAt: null, additions: 0, deletions: 0, files: 0, reviews: [], threads: [], ...over };
}

export class FakeGitHub implements GitHubApi {
  authors: Record<string, string[]> = {};

  async recentAuthors(repo: string): Promise<string[]> {
    return this.authors[repo] ?? [];
  }

  pulls: (Pull & { base: string; repo: string; draft: boolean })[] = [];
  reviewList: Review[] = [];
  threads: Thread[] = [];
  commentsPosted: string[] = [];
  prBody = "";
  postedAt: string[] = [];
  people: IssueComment[] = [];
  checks: CheckRun[] = [];
  mergeState: PullState = { id: "PR_1", state: "OPEN", draft: false, mergeState: "CLEAN", reviewDecision: "", changesBy: [] };
  statusList: CommitStatus[] = [];
  ciError: Error | null = null;
  jobLog = "";
  threadReplies: { threadId: string; body: string }[] = [];
  resolvedThreads: string[] = [];
  readyPulls: string[] = [];

  orgs: OrgRepo[] = [];

  facts = new Map<number, PullFacts | Error>();
  factChecks = new Map<number, PullCheck[] | Error>();
  factCalls: number[] = [];

  async pullFacts(_repo: string, number: number): Promise<PullFacts> {
    this.factCalls.push(number);
    const found = this.facts.get(number) ?? emptyFacts();
    if (found instanceof Error) throw found;
    return found;
  }

  async pullChecks(_repo: string, number: number): Promise<PullCheck[]> {
    const found = this.factChecks.get(number) ?? [];
    if (found instanceof Error) throw found;
    return found;
  }

  async canPush(): Promise<boolean> {
    return true;
  }

  async orgRepos(): Promise<OrgRepo[]> {
    return this.orgs;
  }

  mine: OwnRepo[] = [];
  files: Record<string, Record<string, string>> = {};
  checksBlocked = new Set<string>();

  async login(): Promise<string> {
    return "worker";
  }

  async myRepos(): Promise<OwnRepo[]> {
    return this.mine;
  }

  async repo(name: string): Promise<OwnRepo> {
    const found = this.mine.find((r) => r.github === name);
    if (!found) throw new Error(`GitHub /repos/${name} failed (404)`);
    return found;
  }

  async rootFiles(repo: string): Promise<string[]> {
    return Object.keys(this.files[repo] ?? {});
  }

  async readText(repo: string, path: string): Promise<string> {
    return this.files[repo]?.[path] ?? "";
  }

  async canReadChecks(repo: string): Promise<boolean> {
    return !this.checksBlocked.has(repo);
  }

  async openPulls(repo: string): Promise<Pull[]> {
    return this.pulls.filter((p) => p.repo === repo);
  }

  async recentPulls(repo: string): Promise<(Pull & { state: string; mergedAt: string | null })[]> {
    return this.pulls.filter((p) => p.repo === repo).map((p) => ({ ...p, state: "open", mergedAt: null }));
  }

  async createPull(repo: string, input: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<Pull> {
    const pull = { number: this.pulls.length + 1, url: `https://example/pr/${this.pulls.length + 1}`, body: input.body, headRef: input.head, headSha: "", baseRef: input.base, title: input.title, author: "worker", authorIsBot: false, fromFork: false, base: input.base, repo, draft: input.draft };
    this.pulls.push(pull);
    return pull;
  }

  async updatePullBody(_repo: string, number: number, body: string): Promise<void> {
    this.pulls = this.pulls.map((p) => (p.number === number ? { ...p, body } : p));
  }

  strangers = new Set<string>();

  async trustedAuthors(_repo: string, logins: string[]): Promise<Set<string>> {
    return new Set(logins.map((l) => l.toLowerCase()).filter((l) => !this.strangers.has(l)));
  }

  async reviews(): Promise<Review[]> {
    return this.reviewList;
  }

  async comments(): Promise<IssueComment[]> {
    const own = this.commentsPosted.map((body, i) => ({ body, login: "worker", isBot: false, createdAt: this.postedAt[i] ?? "", url: "c" }));
    return [...own, ...this.people].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async addComment(_repo: string, _n: number, body: string): Promise<void> {
    this.commentsPosted.push(body);
    this.postedAt.push(new Date().toISOString());
  }

  baseChecks: CheckRun[] = [];

  async checkRuns(_repo: string, ref: string): Promise<CheckRun[]> {
    if (this.ciError) throw this.ciError;
    if (ref === "dev") return this.baseChecks;
    return this.checks;
  }

  async statuses(_repo: string, ref: string): Promise<CommitStatus[]> {
    if (this.ciError) throw this.ciError;
    if (ref === "dev") return [];
    return this.statusList;
  }

  async checkAnnotations(): Promise<string[]> {
    return ["src/a.ts:3 failure: Expected 1, got 2"];
  }

  async jobLogTail(): Promise<string> {
    return this.jobLog;
  }

  async commitDate(): Promise<Date> {
    return new Date();
  }

  async unresolvedThreads(): Promise<Thread[]> {
    return this.threads;
  }

  async pullBody(): Promise<string> {
    return this.prBody;
  }

  async pullState(): Promise<PullState> {
    return this.mergeState;
  }

  async pullStates(pulls: PullRef[]): Promise<Map<string, string>> {
    return new Map(pulls.map((pull) => [pull.url, this.mergeState.state]));
  }

  async replyThread(threadId: string, body: string): Promise<void> {
    this.threadReplies.push({ threadId, body });
  }

  async resolveThread(threadId: string): Promise<void> {
    this.resolvedThreads.push(threadId);
  }

  async markPullReady(pullId: string): Promise<void> {
    this.readyPulls.push(pullId);
    this.mergeState = { ...this.mergeState, draft: false };
  }
}

export class FakeEngine implements Engine {
  prompts: string[] = [];

  constructor(private readonly act: (task: EngineTask) => void, readonly name = "fake", private readonly costUsd = 1.25) {}

  async run(task: EngineTask): Promise<EngineResult> {
    this.prompts.push(task.prompt);
    this.act(task);
    return { costUsd: this.costUsd, output: "" };
  }
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

export function writeResult(task: EngineTask, result: object): void {
  writeFileSync(join(task.outDir, "result.json"), JSON.stringify(result));
}

export function botReview(sha: string): Review {
  return { id: null, login: "coderabbitai[bot]", commitId: sha, state: "COMMENTED", body: "", isBot: true, submittedAt: "2026-01-01T00:00:00.000Z", url: "" };
}

export function reviewThread(body: string, at = "2026-01-01T00:00:00.000Z", id = "T_1"): Thread {
  return { id, path: "a.txt", line: 1, body, url: "u", author: "coderabbitai", firstIsBot: true, createdAt: at, lastAuthor: "coderabbitai", lastBody: body, lastAt: at, lastIsBot: true };
}
