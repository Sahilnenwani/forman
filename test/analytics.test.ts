import { afterEach, describe, expect, it, vi } from "vitest";
import { analytics, parseDays } from "../src/analytics.js";
import type { Context } from "../src/context.js";
import { db } from "../src/db.js";
import { GitHub, type FactThread, type PullCheck, type PullFacts } from "../src/github/client.js";
import { categoryOf, nitpicksIn, severityOf, syncPrFacts } from "../src/pr-facts.js";
import { savePrStatus, type PrStatus } from "../src/pr-status.js";
import { saveRun, type RunRecord } from "../src/runs.js";
import { emptyFacts, FakeGitHub } from "./fakes.js";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const REPO = "Acme-Inc/shop-core";
const OTHER = "Acme-Inc/kiosk";

function hoursAgo(n: number): string {
  return new Date(NOW.getTime() - n * 3_600_000).toISOString();
}

function url(n: number, repo = REPO): string {
  return `https://github.com/${repo}/pull/${n}`;
}

function run(id: string, ticket: string, over: Partial<RunRecord> = {}): RunRecord {
  return { id, kind: "ticket", ticket, repo: REPO, pr: null, owner: "me", pid: process.pid, startedAt: hoursAgo(10), endedAt: hoursAgo(9), status: "review", costUsd: 2, detail: "", reason: "", parent: null, ...over };
}

function merged(n: number, ticket: string, at: string, repo = REPO): PrStatus {
  return { pr: url(n, repo), repo, ticket, at, state: "merged", ready: false, left: [] };
}

function thread(id: string, over: Partial<FactThread> = {}): FactThread {
  return { id, isResolved: false, isOutdated: false, path: "src/a.ts", body: "_🟠 Major_", url: "u", author: "coderabbitai", isBot: true, createdAt: hoursAgo(4), ...over };
}

function check(name: string, over: Partial<PullCheck> = {}): PullCheck {
  return { sha: "abc", name, app: "gh", conclusion: "success", startedAt: hoursAgo(3), completedAt: hoursAgo(2), pushedAt: hoursAgo(4), ...over };
}

function facts(over: Partial<PullFacts> = {}): PullFacts {
  return emptyFacts({ createdAt: hoursAgo(8), ...over });
}

function ctx(github: FakeGitHub): Context {
  return { github } as unknown as Context;
}

function later(minutes: number): Date {
  return new Date(NOW.getTime() + minutes * 60_000);
}

function rows<T>(sql: string): T[] {
  return db().prepare(sql).all() as unknown as T[];
}

describe("severityOf", () => {
  const picture = '<picture><source srcset="a"><img alt="x"></picture>';

  it("reads CodeRabbit labels", () => {
    const body = `<!-- hi -->\n\n**${picture} Major** · **${picture} Functional Correctness** · **Quick win**\n\nText`;
    expect(severityOf(body)).toBe("major");
    expect(categoryOf(body)).toBe("Functional Correctness");
    for (const word of ["Critical", "Minor", "Nitpick"]) expect(severityOf(`** ${word}** · **Security**`)).toBe(word.toLowerCase());
    expect(severityOf("** Trivial** · **Style**")).toBe("nitpick");
    expect(severityOf("_⚠️ Potential issue_ | _🟠 Major_\n\nBroken")).toBe("major");
  });

  it("reads the repo review bot labels", () => {
    expect(severityOf("**Blocking (correctness):** wrong")).toBe("blocking");
    expect(severityOf("Blocking: wrong")).toBe("blocking");
    expect(severityOf("Suggestion: rename")).toBe("suggestion");
    expect(severityOf("**Suggestion (not blocking):** rename")).toBe("suggestion");
  });

  it("does not guess from prose", () => {
    expect(severityOf("This is a major problem")).toBe("unlabelled");
    expect(severityOf("**This is a major problem** we should fix")).toBe("unlabelled");
    expect(severityOf("Fine so far.\n\n_🟠 Major_")).toBe("unlabelled");
    expect(categoryOf("Blocking: a · **b**")).toBe("");
  });
});

describe("nitpicksIn", () => {
  it("adds the numbers beside Nitpick badges and old headings", () => {
    const badge = (n: number) => `<summary>x <sub><picture><img src="a" alt="Nitpick" width="1"></picture></sub> ${n}</summary>`;
    expect(nitpicksIn(`${badge(1)}\n${badge(4)}`)).toBe(5);
    expect(nitpicksIn("<summary>🧹 Nitpick comments (3)</summary>")).toBe(3);
    expect(nitpicksIn("Nitpick comments (3)")).toBe(0);
  });
});

describe("syncPrFacts", () => {
  it("leaves a merged PR alone and refetches an open one after 30 minutes", async () => {
    const github = new FakeGitHub();
    github.facts.set(1, facts({ state: "MERGED", mergedAt: hoursAgo(1) }));
    saveRun(run("aaaaaaaa", "ENG-1", { pr: `${url(1)} ${url(2)} https://example/pr/9` }));
    await syncPrFacts(ctx(github), 12, NOW);
    await syncPrFacts(ctx(github), 12, later(20));
    expect(github.factCalls).toEqual([1, 2]);
    await syncPrFacts(ctx(github), 12, later(31));
    expect(github.factCalls).toEqual([1, 2, 2]);
  });

  it("keeps going when one PR fails and retries it after a day", async () => {
    const github = new FakeGitHub();
    github.facts.set(1, new Error("boom"));
    saveRun(run("aaaaaaaa", "ENG-1", { pr: `${url(1)} ${url(2)}` }));
    await syncPrFacts(ctx(github), 12, NOW);
    expect(rows("select state, error from pr_facts order by pr")).toEqual([{ state: "UNKNOWN", error: "boom" }, { state: "OPEN", error: null }]);
    await syncPrFacts(ctx(github), 12, later(60));
    expect(github.factCalls.filter((n) => n === 1)).toHaveLength(1);
    await syncPrFacts(ctx(github), 12, later(25 * 60));
    expect(github.factCalls.filter((n) => n === 1)).toHaveLength(2);
  });

  it("keeps comments and old checks when checks fail, and updates resolved", async () => {
    const github = new FakeGitHub();
    github.facts.set(1, facts({ threads: [thread("T1")] }));
    github.factChecks.set(1, [check("build", { conclusion: "failure", completedAt: hoursAgo(3) }), check("build")]);
    saveRun(run("aaaaaaaa", "ENG-1", { pr: url(1) }));
    await syncPrFacts(ctx(github), 12, NOW);
    expect(rows("select conclusion from pr_checks")).toEqual([{ conclusion: "success" }]);
    github.facts.set(1, facts({ threads: [thread("T1", { isResolved: true })] }));
    github.factChecks.set(1, new Error("no access"));
    await syncPrFacts(ctx(github), 12, later(31));
    expect(rows("select resolved, severity from review_comments")).toEqual([{ resolved: 1, severity: "major" }]);
    expect(rows("select name from pr_checks")).toEqual([{ name: "build" }]);
    expect(rows("select error, checks_error from pr_facts")).toEqual([{ error: null, checks_error: "no access" }]);
    expect(analytics({ days: 7 }, NOW).coverage).toMatchObject({ prsSynced: 1, prsFailed: 0, prsWithoutChecks: 1 });
  });

  it("tries the checks of a merged PR again after a day", async () => {
    const github = new FakeGitHub();
    github.facts.set(1, facts({ state: "MERGED", mergedAt: hoursAgo(1) }));
    github.factChecks.set(1, new Error("no access"));
    saveRun(run("aaaaaaaa", "ENG-1", { pr: url(1) }));
    await syncPrFacts(ctx(github), 12, NOW);
    github.factChecks.set(1, [check("build")]);
    await syncPrFacts(ctx(github), 12, later(60));
    expect(rows("select name from pr_checks")).toEqual([]);
    await syncPrFacts(ctx(github), 12, later(25 * 60));
    expect(rows("select name from pr_checks")).toEqual([{ name: "build" }]);
    expect(rows("select checks_error from pr_facts")).toEqual([{ checks_error: null }]);
  });
});

async function seed(): Promise<void> {
  const github = new FakeGitHub();
  const badge = '<summary><picture><img alt="Nitpick"></picture> 2</summary>';
  github.facts.set(
    1,
    facts({
      state: "MERGED",
      mergedAt: hoursAgo(1),
      additions: 10,
      deletions: 5,
      threads: [thread("T1", { isResolved: true }), thread("T2", { author: "sam", isBot: false, body: "hm" })],
      reviews: [
        { id: "R1", author: "worker", isBot: false, state: "COMMENTED", body: "", submittedAt: hoursAgo(7) },
        { id: "R2", author: "coderabbitai", isBot: true, state: "CHANGES_REQUESTED", body: badge, submittedAt: hoursAgo(6) },
      ],
    }),
  );
  github.factChecks.set(1, [check("test", { sha: "one", conclusion: "failure" }), check("test", { sha: "two", pushedAt: hoursAgo(2) })]);
  saveRun(run("aaaaaaaa", "ENG-1", { pr: url(1), costUsd: 3 }));
  saveRun(run("bbbbbbbb", "ENG-1", { kind: "fix", parent: "aaaaaaaa", pr: url(1), costUsd: 1, startedAt: hoursAgo(5), endedAt: hoursAgo(4), reason: "coderabbitai left 2 new review comments; CI failed on abc1234: a; b" }));
  saveRun(run("cccccccc", "ENG-1", { kind: "chat", parent: "aaaaaaaa", pr: url(1), costUsd: 0, startedAt: hoursAgo(3), reason: "replied on it" }));
  saveRun(run("dddddddd", "ENG-2", { repo: "Acme-Inc/kiosk", status: "failed", detail: "x".repeat(400), costUsd: 4 }));
  saveRun(run("eeeeeeee", "ENG-3", { startedAt: hoursAgo(24 * 10), endedAt: hoursAgo(24 * 10 - 1), costUsd: 9 }));
  savePrStatus(merged(1, "ENG-1", hoursAgo(1)));
  await syncPrFacts(ctx(github), 12, NOW);
}

describe("analytics", () => {
  it("falls back to 30 days for anything unknown", () => {
    expect([null, "", "5", "0", "90"].map(parseDays)).toEqual([30, 30, 30, 0, 90]);
  });

  it("splits the period from the one before and drops previous for all time", async () => {
    await seed();
    saveRun(run("0ld00000", "ENG-0", { startedAt: hoursAgo(24 * 14), costUsd: 0 }));
    const week = analytics({ days: 7 }, NOW);
    expect(week.overview.current).toMatchObject({ mergedTickets: 1, spentUsd: 8, costPerTicketUsd: 4, medianHoursToMerge: 9, reworkShare: 1 / 8 });
    expect(week.overview.previous).toMatchObject({ mergedTickets: 0, spentUsd: 9 });
    expect(analytics({ days: 0 }, NOW).overview.previous).toBeNull();
    expect(analytics({ days: 30 }, NOW).overview.previous).toBeNull();
  });

  it("leaves out the comparison when history does not cover the whole period before", () => {
    saveRun(run("aaaaaaaa", "ENG-1", { startedAt: hoursAgo(24 * 9), costUsd: 7 }));
    expect(analytics({ days: 7 }, NOW).overview.previous).toBeNull();
  });

  it("cuts the period at UTC midnight", () => {
    saveRun(run("ffffffff", "ENG-8", { startedAt: "2026-12-14T00:00:00.000Z", costUsd: 5 }));
    saveRun(run("abababab", "ENG-9", { startedAt: "2026-12-13T23:59:59.999Z", costUsd: 7 }));
    saveRun(run("0ld00000", "ENG-0", { startedAt: hoursAgo(24 * 14), costUsd: 0 }));
    const { overview } = analytics({ days: 7 }, NOW);
    expect(overview.current.spentUsd).toBe(5);
    expect(overview.previous?.spentUsd).toBe(7);
  });

  it("shows a ticket with only closed PRs as neither open nor merged", () => {
    saveRun(run("aaaaaaaa", "ENG-4", { pr: url(4), repo: `${REPO},${OTHER}` }));
    savePrStatus({ ...merged(4, "ENG-4", hoursAgo(1)), state: "closed" });
    const out = analytics({ days: 7, repo: OTHER }, NOW);
    expect(out.repos).toEqual([OTHER, REPO]);
    expect(out.tickets[0]?.state).toBe("none");
  });

  it("fills every bucket and switches to weeks for long periods", async () => {
    await seed();
    const week = analytics({ days: 7 }, NOW);
    expect(week.reviews.buckets).toHaveLength(7);
    expect(week.reviews.buckets[0]).toEqual({ day: "2026-12-14", severity: { critical: 0, major: 0, minor: 0, nitpick: 0, blocking: 0, suggestion: 0, unlabelled: 0 } });
    expect(week.agent.buckets.at(-1)).toEqual({ day: "2026-12-20", ticket: 2, fix: 1, staging: 0, chat: 1 });
    const long = analytics({ days: 90 }, NOW);
    expect(long.bucket).toBe("week");
    expect(long.agent.buckets).toHaveLength(13);
  });

  it("counts reviews, nitpicks and checks", async () => {
    await seed();
    const out = analytics({ days: 7 }, NOW);
    expect(out.reviews).toMatchObject({ total: 4, resolved: 1, open: 1, resolvedShare: 0.5 });
    expect(out.reviews.severity).toMatchObject({ major: 1, nitpick: 2, unlabelled: 1 });
    expect(out.reviews.coderabbit).toMatchObject({ comments: 3, nitpicks: 2, prs: 1, perPr: 3 });
    expect(out.reviews.reviewers[0]).toMatchObject({ login: "coderabbitai", comments: 3, resolvedShare: 1 });
    expect(out.github).toMatchObject({ checkRuns: 2, checkPassShare: 0.5, firstPushPassShare: 0 });
    expect(out.github.prs).toMatchObject({ opened: 1, merged: 1, closed: 0, medianHoursToMerge: 7, medianLinesChanged: 15 });
    expect(out.github.prs.medianHoursToFirstReview).toBe(2);
    expect(out.tickets.find((t) => t.ticket === "ENG-1")).toMatchObject({ runId: "aaaaaaaa", state: "merged", rounds: 1, comments: 4, serious: 1, failedChecks: 1 });
  });

  it("narrows the funnel and reads only its own trigger text", async () => {
    await seed();
    const out = analytics({ days: 7 }, NOW);
    expect(out.process.funnel).toEqual({ started: 2, prOpened: 1, merged: 1 });
    expect(out.process.rounds.find((r) => r.rounds === "1")?.tickets).toBe(1);
    expect(out.agent.triggers).toEqual([{ kind: "reviewComments", count: 1 }, { kind: "checks", count: 1 }]);
    expect(out.agent.failures[0]?.detail).toHaveLength(220);
  });

  it("filters by repo and ignores unknown ones", async () => {
    await seed();
    const kiosk = analytics({ days: 7, repo: OTHER }, NOW);
    expect(kiosk.repo).toBe(OTHER);
    expect(kiosk.repos).toEqual([OTHER, REPO]);
    expect(kiosk.agent.runs).toBe(1);
    expect(kiosk.reviews.total).toBe(0);
    expect(kiosk.tickets.map((t) => t.ticket)).toEqual(["ENG-2"]);
    expect(analytics({ days: 7, repo: "nope" }, NOW)).toMatchObject({ repo: null, agent: { runs: 4 } });
  });

  it("counts a held PR once a day and groups run detail in SQL", async () => {
    await seed();
    const event = db().prepare("insert into events (at, event, data) values (?, 'guard.blocked', ?)");
    for (const amount of [1, 2]) event.run(hoursAgo(amount), JSON.stringify({ pr: url(1), reason: `daily spend cap reached: ${amount}` }));
    db().prepare("insert into actions (run, at, kind, tool, is_error) values ('aaaaaaaa', ?, 'call', 'Bash', 1)").run(hoursAgo(9));
    db().prepare("insert into model_phases (at, run_id, ticket, phase, model, cost_usd) values (?, 'aaaaaaaa', 'ENG-1', 'build', 'opus', 2)").run(hoursAgo(9));
    db().prepare("insert into findings (run, ticket, signal, key, severity, reason, taken, at, updated_at) values ('aaaaaaaa', 'ENG-1', 's', 'k', 'stop', 'r', 'stopped', ?, ?)").run(hoursAgo(9), hoursAgo(9));
    const { agent } = analytics({ days: 7, repo: REPO }, NOW);
    expect(agent.guardBlocks).toEqual([{ kind: "daily spend cap reached", count: 1 }]);
    expect(agent.tools).toEqual([{ tool: "Bash", calls: 1, errors: 1 }]);
    expect(agent.models).toEqual([{ model: "opus", calls: 1, costUsd: 2 }]);
    expect(agent.signals).toEqual({ info: 0, watch: 0, warn: 0, stop: 1, stoppedRuns: 1 });
  });
});

describe("GitHub pull queries", () => {
  afterEach(() => vi.unstubAllGlobals());

  type Sent = { query: string; variables: { cursor?: string | null } };

  function answer(reply: (sent: Sent) => unknown): Sent[] {
    const sent: Sent[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Sent;
      sent.push(body);
      return new Response(JSON.stringify(reply(body)));
    });
    return sent;
  }

  function pull(pullRequest: unknown) {
    return { data: { repository: { pullRequest } } };
  }

  function page(nodes: unknown[], endCursor: string | null) {
    return pull({ items: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } });
  }

  function node(id: string) {
    const comment = { author: { login: "coderabbitai", __typename: "Bot" }, body: "b", path: "a.ts", url: "u", createdAt: hoursAgo(1) };
    return { id, isResolved: false, isOutdated: false, comments: { nodes: [comment] } };
  }

  function expectBalanced(sent: Sent[]): void {
    for (const { query } of sent) expect(query.split("{").length).toBe(query.split("}").length);
  }

  it("follows thread pages", async () => {
    const sent = answer(({ query, variables }) => {
      if (query.includes("items:reviewThreads")) return variables.cursor ? page([node("T2")], null) : page([node("T1")], "c1");
      if (query.includes("items:reviews")) return page([], null);
      return pull({ state: "OPEN", author: { login: "worker" }, createdAt: hoursAgo(2), mergedAt: null, closedAt: null, additions: 1, deletions: 2, changedFiles: 3 });
    });
    const out = await new GitHub("t").pullFacts(REPO, 1);
    expect(out.threads.map((t) => [t.id, t.isBot])).toEqual([["T1", true], ["T2", true]]);
    expect(out).toMatchObject({ author: "worker", files: 3 });
    expect(sent.map((s) => s.variables.cursor)).toContain("c1");
    expectBalanced(sent);
  });

  it("maps check results and skips unfinished ones", async () => {
    const status = (context: string, state: string) => ({ __typename: "StatusContext", context, state, createdAt: hoursAgo(1) });
    const running = { __typename: "CheckRun", name: "run", status: "IN_PROGRESS", conclusion: null, startedAt: hoursAgo(1), completedAt: null, checkSuite: null };
    const commit = (oid: string, statusCheckRollup: unknown) => ({ commit: { oid, committedDate: hoursAgo(2), statusCheckRollup } });
    const sent = answer(() => pull({ commits: { nodes: [commit("a", null), commit("b", { contexts: { nodes: [status("ok", "SUCCESS"), status("bad", "ERROR"), status("wait", "PENDING"), running] } })] } }));
    const out = await new GitHub("t").pullChecks(REPO, 1);
    expect(out.map((c) => [c.sha, c.name, c.conclusion])).toEqual([["b", "ok", "success"], ["b", "bad", "failure"]]);
    expectBalanced(sent);
  });

  it("throws on a partial reply", async () => {
    answer(() => ({ ...pull({ commits: { nodes: [] } }), errors: [{ message: "nope" }] }));
    await expect(new GitHub("t").pullChecks(REPO, 1)).rejects.toThrow("nope");
  });
});
