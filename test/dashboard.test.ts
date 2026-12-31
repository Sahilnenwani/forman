import { missedAudit } from "../src/audit.js";
import { saveAudit } from "../src/audit-store.js";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordLine, recordStream } from "../src/actions.js";
import { saveRepoArchitecture } from "../src/architecture-store.js";
import { ChatRefused } from "../src/chat.js";
import { readControl } from "../src/control.js";
import { clearProblem, reportProblem, saveSchedule } from "../src/health.js";
import type { ManualStart } from "../src/manual.js";
import { StartRefused } from "../src/manual.js";
import { assertSafeBind, createDashboard, hostAllowed, type DashboardOptions } from "../src/dashboard/server.js";
import { log, recentEvents, storeEvent } from "../src/log.js";
import { addJournal } from "../src/journal.js";
import { findQuestion, saveQuestion } from "../src/questions.js";
import { runScope } from "../src/run-context.js";
import { findRun, saveRun, type RunRecord } from "../src/runs.js";
import { savePrStatus } from "../src/pr-status.js";
import { loadRules } from "../src/config.js";
import { db } from "../src/db.js";
import { upsertFinding } from "../src/supervisor/findings.js";
import { learn } from "../src/supervisor/lessons.js";
import { statePath } from "../src/state.js";
import { syncTicketOwners } from "../src/ticket-owners.js";
import type { Tracker } from "../src/tracker/tracker.js";
import { finishReview } from "../src/supervisor/review.js";

const TOKEN = "dashboard-secret-token";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

let server: Server | null = null;

afterEach(async () => {
  const s = server;
  server = null;
  if (s) await new Promise<void>((done) => s.close(() => done()));
});

function options(token: string | null, manual?: ManualStart): DashboardOptions {
  return { host: "127.0.0.1", port: 0, token, rulesPath: resolve("test/fixtures/worker.rules.yml"), configPath: resolve("test/fixtures/worker.config.yml"), manual };
}

async function start(token: string | null, manual?: ManualStart): Promise<number> {
  const s = createDashboard(options(token, manual));
  server = s;
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
  return (s.address() as AddressInfo).port;
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body = ""): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

function post(port: number, path: string, body: object, extra: Record<string, string> = {}): Promise<Reply> {
  return call(port, "POST", path, { "content-type": "application/json", "x-dashboard-token": TOKEN, ...extra }, JSON.stringify(body));
}

function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60_000).toISOString();
}

function runningRun(id: string, pid = process.pid): RunRecord {
  return { id, kind: "ticket", ticket: "ENG-42", repo: "Acme-Inc/shop-core", pr: null, owner: "me", pid, startedAt: new Date().toISOString(), endedAt: null, status: "running", costUsd: 0, detail: "", reason: "" };
}

describe("dashboard binding", () => {
  it("refuses a public address without a token", () => {
    expect(() => assertSafeBind(options(null))).not.toThrow();
    expect(() => assertSafeBind({ ...options(null), host: "0.0.0.0" })).toThrow("DASHBOARD_TOKEN");
    expect(() => assertSafeBind({ ...options(TOKEN), host: "0.0.0.0" })).not.toThrow();
  });

  it("accepts only loopback names, or the exact bound host", () => {
    expect(hostAllowed("127.0.0.1:4317", "127.0.0.1")).toBe(true);
    expect(hostAllowed("localhost:4317", "0.0.0.0")).toBe(true);
    expect(hostAllowed("[::1]:4317", "::1")).toBe(true);
    expect(hostAllowed("evil.example:4317", "127.0.0.1")).toBe(false);
    expect(hostAllowed("evil.example:4317", "0.0.0.0")).toBe(false);
    expect(hostAllowed("worker.lan:4317", "worker.lan")).toBe(true);
    expect(hostAllowed(undefined, "127.0.0.1")).toBe(false);
  });
});

describe("dashboard reads", () => {
  it("serves the page with a strict policy and no token in it", async () => {
    const port = await start(TOKEN);
    const page = await call(port, "GET", "/");
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(page.body).not.toContain(TOKEN);
    expect((await call(port, "GET", "/app.js")).status).toBe(200);
    expect((await call(port, "GET", "/today.js")).status).toBe(200);
    expect((await call(port, "GET", "/style.css")).status).toBe(200);
    const figures = await call(port, "GET", "/api/insights");
    expect(figures.status).toBe(200);
    expect((await call(port, "GET", "/analytics.js")).status).toBe(200);
    const analytics = await call(port, "GET", "/api/analytics?days=30");
    expect(analytics.status).toBe(200);
    expect(JSON.parse(analytics.body)).toHaveProperty("reviews.coderabbit.severity");
  });

  it("sends the owner and title of a waiting ticket this Foreman never ran", async () => {
    const pr = "https://github.com/Acme-Inc/shop-core/pull/1";
    savePrStatus({ pr, repo: "Acme-Inc/shop-core", ticket: "ENG-1", at: minutesAgo(5), state: "open", ready: true, left: [] });
    const other = { id: "id-1", identifier: "ENG-1", title: "Fix the cart", description: "", status: "In Progress", assigneeId: "u-other", creatorId: null, owner: { name: "Alex", email: "", url: "" }, labels: [], estimate: null, url: "" };
    await syncTicketOwners({ resolveUser: async () => "u-me", ticketsNamed: async () => [other] } as unknown as Tracker, ["ENG-1"]);
    const port = await start(TOKEN);
    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.attention).toMatchObject([{ ticket: "ENG-1", owner: "other", ownerName: "Alex" }]);
    expect(state.ticketInfo["ENG-1"].title).toBe("Fix the cart");
  });

  it("refuses a request for another host name", async () => {
    const port = await start(TOKEN);
    const reply = await call(port, "GET", "/api/state", { host: "attacker.example" });
    expect(reply.status).toBe(421);
  });

  it("shows runs, usage and guardrails, and marks a run with no heartbeat for a minute as failed", async () => {
    saveRun(runningRun("aaaa0001"));
    saveRun({ ...runningRun("aaaa0002"), startedAt: minutesAgo(2) });
    const port = await start(null);
    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.controlsEnabled).toBe(false);
    expect(state.guardrails.maxRunsPerDay).toBe(10);
    expect(state.guardrails.protectedBranches).toEqual(["main", "master", "dev", "develop", "trunk"]);
    expect(state.usage.runs).toBe(2);
    const byId = Object.fromEntries(state.runs.map((r: RunRecord) => [r.id, r]));
    expect(byId.aaaa0001.status).toBe("running");
    expect(byId.aaaa0002.status).toBe("failed");
  });

  it("filters events by run", () => {
    log("first", { n: 1 });
    storeEvent("x", "agent.tool", "bbbb0001", JSON.stringify({ at: "x", event: "agent.tool", run: "bbbb0001" }));
    expect(recentEvents(null).map((e) => e.event)).toEqual(["first", "agent.tool"]);
    expect(recentEvents("bbbb0001").map((e) => e.event)).toEqual(["agent.tool"]);
  });
});

describe("dashboard controls", () => {
  it("is view only without a token", async () => {
    const port = await start(null);
    expect((await post(port, "/api/halt", {})).status).toBe(403);
    expect(readControl().halted).toBe(false);
  });

  it("rejects a wrong token, a form post and a cross-origin call", async () => {
    const port = await start(TOKEN);
    expect((await post(port, "/api/halt", {}, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect((await call(port, "POST", "/api/halt", { "content-type": "text/plain", "x-dashboard-token": TOKEN }, "{}")).status).toBe(415);
    expect((await post(port, "/api/halt", {}, { origin: "http://attacker.example" })).status).toBe(403);
    expect(readControl().halted).toBe(false);
  });

  it("halts and resumes with the right token", async () => {
    const port = await start(TOKEN);
    const halted = await post(port, "/api/halt", { reason: "bad PRs" }, { origin: `http://127.0.0.1:${port}` });
    expect(halted.status).toBe(200);
    expect(readControl()).toMatchObject({ halted: true, reason: "bad PRs", by: "dashboard" });
    expect((await post(port, "/api/resume", {})).status).toBe(200);
    expect(readControl().halted).toBe(false);
  });

  it("stops only a running run", async () => {
    saveRun(runningRun("cccc0001"));
    saveRun({ ...runningRun("cccc0002"), status: "done" });
    const port = await start(TOKEN);
    expect((await post(port, "/api/runs/cccc0001/stop", {})).status).toBe(200);
    expect(readControl().stopRuns).toEqual(["cccc0001"]);
    expect((await post(port, "/api/runs/cccc0002/stop", {})).status).toBe(409);
    expect((await post(port, "/api/runs/ffff0000/stop", {})).status).toBe(404);
    expect((await post(port, "/api/runs/..%2Fx/stop", {})).status).toBe(400);
  });

  it("closes a run at once when its worker is gone, even if a new worker reuses its pid", async () => {
    saveRun({ ...runningRun("cccc0004"), owner: "old-container", startedAt: minutesAgo(30) });
    saveRun({ ...runningRun("cccc0005"), owner: "old-container" });
    const port = await start(TOKEN);
    expect((await post(port, "/api/runs/cccc0004/stop", {})).status).toBe(200);
    expect(findRun("cccc0004")).toMatchObject({ status: "stopped", detail: expect.stringContaining("already ended") });
    expect((await post(port, "/api/runs/cccc0005/stop", {})).status).toBe(200);
    expect(findRun("cccc0005")?.status).toBe("running");
    expect(readControl().stopRuns).toContain("cccc0005");
  });

  it("rejects a body over the size limit", async () => {
    const port = await start(TOKEN);
    expect((await post(port, "/api/halt", { reason: "x".repeat(5000) })).status).toBe(413);
    expect(readControl().halted).toBe(false);
  });
});

function openQuestion(id: string, kind: "clarify" | "approval"): void {
  saveQuestion({ id, run: "cccc0003", ticket: "ENG-42", ticketId: "t1", kind, text: "Which screen?", options: ["A"], askedAt: new Date().toISOString() });
}

describe("dashboard fix rounds", () => {
  it("folds fix rounds into their ticket run, shows what is left, and stops the live round", async () => {
    const pr = "https://github.com/Acme-Inc/shop-core/pull/464";
    saveRun({ ...runningRun("eeee0001"), status: "review", pr, startedAt: minutesAgo(60), endedAt: minutesAgo(50), costUsd: 1 });
    saveRun({ ...runningRun("eeee0002"), kind: "fix", pr, parent: "eeee0001", status: "done", startedAt: minutesAgo(40), endedAt: minutesAgo(30), costUsd: 0.25, reason: "CI failed" });
    saveRun({ ...runningRun("eeee0003"), kind: "fix", pr });
    savePrStatus({ pr, repo: "Acme-Inc/shop-core", ticket: "ENG-42", at: new Date().toISOString(), state: "open", ready: false, left: [{ who: "agent", text: "CI failing: test" }] });
    addJournal({ run: "eeee0002", ticket: "ENG-42", kind: "decision", text: "fixed the test", source: "agent" });
    saveAudit("eeee0001", "ENG-42", missedAudit("skipped", "no budget"));
    const port = await start(TOKEN);
    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.runs.map((r: { id: string }) => r.id)).toEqual(["eeee0001"]);
    expect(state.runs[0]).toMatchObject({ status: "running", costUsd: 1.25, liveRound: "eeee0003" });
    expect(state.runs[0].rounds.map((r: { id: string }) => r.id)).toEqual(["eeee0002", "eeee0003"]);
    expect(state.runs[0].remaining[0].left).toEqual([{ who: "agent", text: "CI failing: test" }]);
    const detail = JSON.parse((await call(port, "GET", "/api/runs/eeee0002")).body);
    expect(detail.run.id).toBe("eeee0001");
    expect(detail.finalAudit).toMatchObject({ runId: "eeee0001", status: "skipped", reason: "no budget" });
    expect(detail.journal.map((e: { text: string }) => e.text)).toContain("fixed the test");
    expect((await post(port, "/api/runs/eeee0001/stop", {})).status).toBe(200);
    expect(readControl().stopRuns).toContain("eeee0003");
  });

  it("aggregates steps, reviews, and lessons across the ticket run and its fix rounds", async () => {
    const pr = "https://github.com/Acme-Inc/shop-core/pull/465";
    const now = new Date().toISOString();
    saveRun({ ...runningRun("eeee0010"), status: "review", pr, startedAt: minutesAgo(30), endedAt: minutesAgo(20), costUsd: 0.5 });
    saveRun({ ...runningRun("eeee0011"), kind: "fix", pr, parent: "eeee0010", status: "stopped", startedAt: minutesAgo(10), endedAt: minutesAgo(9), costUsd: 0 });
    runScope.run({ id: "eeee0010", ticket: "ENG-42", abort: new AbortController(), costUsd: 0 }, () => {
      recordStream(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }] } }));
    });
    db().prepare("insert into reviews (run, status, at) values ('eeee0010', 'pending', ?)").run(now);
    finishReview("eeee0010", { reply: { verdict: "mixed", summary: "Parent reviewed.", problems: [], lessons: [] }, costUsd: 0.05 });
    const lesson = learn("eeee0010", "Acme-Inc/shop-core", { sameAs: null, text: "Check tests first.", why: "x" }, []);
    const port = await start(TOKEN);
    const detail = JSON.parse((await call(port, "GET", "/api/runs/eeee0010")).body);
    expect(detail.read.steps).toBe(1);
    expect(detail.review).toMatchObject({ run: "eeee0010", verdict: "mixed", summary: "Parent reviewed." });
    expect(detail.reviews).toHaveLength(1);
    expect(detail.lessons.map((l: { id: number }) => l.id)).toContain(lesson.id);
  });
});

describe("dashboard answers", () => {
  it("answers an open question once and records the dashboard as the source", async () => {
    openQuestion("abcd0001", "approval");
    const port = await start(TOKEN);
    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.openQuestions.map((q: { id: string }) => q.id)).toEqual(["abcd0001"]);
    expect((await post(port, "/api/questions/abcd0001/answer", { answer: "ok", decision: "approve" })).status).toBe(200);
    expect(findQuestion("abcd0001")).toMatchObject({ status: "answered", decision: "approve", answeredBy: "dashboard", via: "dashboard", posted: false });
    expect((await post(port, "/api/questions/abcd0001/answer", { answer: "again" })).status).toBe(409);
  });

  it("checks the id, the decision, the text, the token and the origin", async () => {
    openQuestion("abcd0002", "clarify");
    const port = await start(TOKEN);
    const path = "/api/questions/abcd0002/answer";
    expect((await post(port, "/api/questions/..%2Fx/answer", { answer: "a" })).status).toBe(400);
    expect((await post(port, "/api/questions/ffff0000/answer", { answer: "a" })).status).toBe(404);
    expect((await post(port, path, { answer: "a", decision: "approve" })).status).toBe(400);
    expect((await post(port, path, { answer: "a", decision: "maybe" })).status).toBe(400);
    expect((await post(port, path, { answer: "   " })).status).toBe(400);
    expect((await post(port, path, { answer: "a" }, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect((await post(port, path, { answer: "a" }, { origin: "http://attacker.example" })).status).toBe(403);
    expect(findQuestion("abcd0002")?.status).toBe("open");
  });

  it("refuses answers when controls are off", async () => {
    openQuestion("abcd0003", "clarify");
    const port = await start(null);
    expect((await post(port, "/api/questions/abcd0003/answer", { answer: "a" })).status).toBe(403);
  });

  it("returns a run with its journal, questions and events", async () => {
    saveRun({ ...runningRun("cccc0003"), status: "question" });
    addJournal({ run: "cccc0003", ticket: "ENG-42", kind: "understanding", text: "The note is lost", source: "agent" });
    addJournal({ run: null, ticket: "ENG-42", kind: "approval", text: "alice approved the pull request", source: "github" });
    addJournal({ run: "cccc9999", ticket: "ENG-42", kind: "decision", text: "other run", source: "agent" });
    openQuestion("abcd0004", "clarify");
    storeEvent(new Date().toISOString(), "run.start", "cccc0003", JSON.stringify({ event: "run.start", run: "cccc0003" }));
    const port = await start(null);
    const detail = JSON.parse((await call(port, "GET", "/api/runs/cccc0003")).body);
    expect(detail.run.status).toBe("question");
    expect(detail.journal.map((e: { text: string }) => e.text)).toEqual(["The note is lost", "alice approved the pull request"]);
    expect(detail.questions.map((q: { id: string }) => q.id)).toEqual(["abcd0004"]);
    expect(detail.events).toHaveLength(1);
    expect(detail.read).toEqual({ steps: 0, messages: 0, events: 1, notes: 1 });
    expect((await call(port, "GET", "/api/runs/ffff0000")).status).toBe(404);
    expect((await call(port, "GET", "/api/runs/bad")).status).toBe(400);
  });

  it("captures the agent session as a Markdown download", async () => {
    saveRun(runningRun("cccc0005"));
    runScope.run({ id: "cccc0005", ticket: "ENG-42", abort: new AbortController(), costUsd: 0 }, () => {
      recordLine("Reading the socket handler");
      recordLine("   ");
      recordStream(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo ```" } }] } }));
      recordStream(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "```done```" }] } }));
    });
    const port = await start(null);
    const reply = await call(port, "GET", "/api/runs/cccc0005/transcript");
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toContain("text/markdown");
    expect(reply.headers["content-disposition"]).toBe('attachment; filename="ENG-42-cccc0005.md"');
    expect(reply.body).toContain("# ENG-42 agent session, run cccc0005, Acme-Inc/shop-core");
    expect(reply.body).toContain("Reading the socket handler");
    expect(reply.body.match(/\*\*Agent\*\*/g)).toHaveLength(1);
    expect(reply.body).toContain("````\n```done```\n````");
    expect((await call(port, "GET", "/api/runs/ffff0000/transcript")).status).toBe(404);
    expect((await call(port, "GET", "/api/runs/bad/transcript")).status).toBe(400);
  });
});

describe("dashboard live stream", () => {
  it("sends headers before any event arrives, so the page shows live", async () => {
    const port = await start(null);
    const first = await new Promise<{ status: number; type: string | undefined; chunk: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path: "/api/stream", headers: { host: `127.0.0.1:${port}` } }, (res) => {
        res.setEncoding("utf8");
        res.once("data", (chunk: string) => {
          done({ status: res.statusCode ?? 0, type: res.headers["content-type"], chunk });
          req.destroy();
        });
      });
      req.setTimeout(800, () => {
        req.destroy();
        fail(new Error("no stream headers within 800ms"));
      });
      req.on("error", () => undefined);
      req.end();
    });
    expect(first).toMatchObject({ status: 200, type: "text/event-stream" });
    expect(first.chunk.startsWith(":")).toBe(true);
  });

  it("serves the favicon", async () => {
    const port = await start(null);
    const reply = await call(port, "GET", "/favicon.svg");
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toBe("image/svg+xml");
  });
});

describe("a rework waiting for a slot", () => {
  async function startWithChat(chat: object): Promise<number> {
    const s = createDashboard({ ...options(TOKEN), chat: chat as never });
    server = s;
    await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
    return (s.address() as AddressInfo).port;
  }

  it("is part of the dashboard state", async () => {
    const port = await start(TOKEN);
    expect(JSON.parse((await call(port, "GET", "/api/state")).body).waiting).toEqual([]);
  });

  it("can be cancelled with the token only, and says so when there is nothing to cancel", async () => {
    const cancelled: string[] = [];
    const port = await startWithChat({
      cancel: (ticket: string) => {
        if (ticket !== "ENG-42") throw new ChatRefused("nothing is waiting for ENG-9");
        cancelled.push(ticket);
        return { waiting: null };
      },
    });
    expect((await post(port, "/api/tickets/ENG-42/chat/cancel", {}, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect(cancelled).toEqual([]);
    const ok = await post(port, "/api/tickets/ENG-42/chat/cancel", {});
    expect([ok.status, JSON.parse(ok.body)]).toEqual([200, { state: { waiting: null } }]);
    expect((await post(port, "/api/tickets/ENG-9/chat/cancel", {})).status).toBe(409);
  });
});

describe("dashboard manual start", () => {
  function fakeManual(started: string[]): ManualStart {
    return {
      list: async () => [
        { ticket: "ENG-1", title: "Fix it", url: "https://linear.app/x/ENG-1", status: "Todo", labels: ["ShopCore"], estimate: 2, startable: true, reasons: [], moveTo: null, assignedToOther: false },
        { ticket: "ENG-2", title: "Too big", url: "https://linear.app/x/ENG-2", status: "Todo", labels: [], estimate: 8, startable: true, reasons: [], moveTo: null, assignedToOther: false },
      ],
      repos: async () => ({ repos: [{ name: "shop-core", github: "Acme-Inc/shop-core", source: "config" as const, description: "Backend" }], note: "" }),
      picks: async () => ({ "ENG-1": { repos: ["shop-core"], why: "Backend work", by: "model" as const } }),
      start: async (ticket, repos) => {
        if (ticket === "ENG-2" && repos.includes("not-a-repo")) throw new StartRefused("repo not-a-repo is not one Foreman can push to");
        started.push(ticket);
        return { started: ticket, repos };
      },
    };
  }

  it("lists tickets and says when start is available", async () => {
    const port = await start(TOKEN, fakeManual([]));
    const list = await call(port, "GET", "/api/tickets");
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body).map((c: { ticket: string }) => c.ticket)).toEqual(["ENG-1", "ENG-2"]);
    expect(JSON.parse((await call(port, "GET", "/api/repos")).body).repos).toEqual([{ name: "shop-core", github: "Acme-Inc/shop-core", source: "config", description: "Backend" }]);
    expect(JSON.parse((await call(port, "GET", "/api/repo-picks")).body)).toEqual({ "ENG-1": { repos: ["shop-core"], why: "Backend work", by: "model" } });
    expect(JSON.parse((await call(port, "GET", "/api/state")).body).canStart).toBe(true);
  });

  it("searches any ticket, passes the move on, and suggests a repo for one ticket", async () => {
    const seen: unknown[] = [];
    const manual: ManualStart = {
      ...fakeManual([]),
      search: async (query) => ({ tickets: [], note: `looked for ${query}` }),
      picks: async (ticket) => ({ [ticket ?? "all"]: { repos: [], why: "", by: "labels" as const } }),
      start: async (ticket, repos, notes, moveStatus) => {
        seen.push([ticket, notes, moveStatus]);
        return { started: ticket, repos };
      },
    };
    const port = await start(TOKEN, manual);
    expect(JSON.parse((await call(port, "GET", "/api/ticket-search?q=%20invoice%20total%20")).body)).toEqual({ tickets: [], note: "looked for invoice total" });
    expect((await call(port, "GET", "/api/ticket-search?q=a")).status).toBe(400);
    expect((await call(port, "GET", `/api/ticket-search?q=${"a".repeat(101)}`)).status).toBe(400);
    expect(Object.keys(JSON.parse((await call(port, "GET", "/api/repo-picks?ticket=ENG-7")).body))).toEqual(["ENG-7"]);
    expect((await call(port, "GET", "/api/repo-picks?ticket=../etc")).status).toBe(400);
    await post(port, "/api/tickets/start", { ticket: "ENG-7", repos: ["shop-core"], moveStatus: true });
    await post(port, "/api/tickets/start", { ticket: "ENG-7", repos: ["shop-core"], moveStatus: "yes" });
    expect(seen).toEqual([["ENG-7", "", true], ["ENG-7", "", false]]);
  });

  it("starts a ticket with the right token only", async () => {
    const started: string[] = [];
    const port = await start(TOKEN, fakeManual(started));
    expect((await post(port, "/api/tickets/start", { ticket: "ENG-1", repos: ["shop-core"] }, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect(started).toEqual([]);
    const ok = await post(port, "/api/tickets/start", { ticket: "eng-1", repos: ["shop-core", "shop_web_app"] });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ started: "ENG-1", repos: ["shop-core", "shop_web_app"] });
    expect(started).toEqual(["ENG-1"]);
  });

  it("rejects a bad id and a refused ticket", async () => {
    const port = await start(TOKEN, fakeManual([]));
    expect((await post(port, "/api/tickets/start", { ticket: "../etc" })).status).toBe(400);
    for (const repos of [undefined, [], [7], "shop-core", ["a", "b", "c", "d", "e", "f"], ["x".repeat(101)]]) {
      expect((await post(port, "/api/tickets/start", { ticket: "ENG-2", repos })).status).toBe(400);
    }
    const refused = await post(port, "/api/tickets/start", { ticket: "ENG-2", repos: ["not-a-repo"] });
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.body).error).toContain("not one Foreman can push to");
  });

  it("answers 409 when the worker is not running", async () => {
    const port = await start(TOKEN);
    expect((await call(port, "GET", "/api/tickets")).status).toBe(409);
    expect((await post(port, "/api/tickets/start", { ticket: "ENG-1", repos: ["shop-core"] })).status).toBe(409);
    expect(JSON.parse((await call(port, "GET", "/api/state")).body).canStart).toBe(false);
  });
});

describe("dashboard problem", () => {
  it("shows the last problem until it is cleared", async () => {
    const port = await start(TOKEN);
    reportProblem("GitHub can't see the repo Acme-Inc/shop-core");
    expect(JSON.parse((await call(port, "GET", "/api/state")).body).problem.text).toContain("can't see the repo");
    clearProblem();
    expect(JSON.parse((await call(port, "GET", "/api/state")).body).problem).toBeNull();
  });
});

describe("dashboard schedule", () => {
  it("shows when the next check runs and if it is manual", async () => {
    const port = await start(TOKEN);
    const next = new Date("2026-12-02T12:00:00.000Z");
    saveSchedule(next, true);
    expect(JSON.parse((await call(port, "GET", "/api/state")).body).schedule).toEqual({ nextAt: next.toISOString(), manual: true });
  });
});

describe("dashboard supervisor", () => {
  const signal = { signal: "repeat", key: "k:1", severity: "warn" as const, reason: "Ran the same Read call 3 times", firstId: 4, lastId: 6, count: 3 };

  it("shows the mode, run health and the findings of a run", async () => {
    saveRun(runningRun("bbbb0001"));
    upsertFinding("bbbb0001", "ENG-42", signal);
    const port = await start(null);
    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    const supervisorRules = loadRules(resolve("test/fixtures/worker.rules.yml")).supervisor;
    expect(state.supervisor).toMatchObject({ mode: supervisorRules.mode, judge: true, maxPerDay: supervisorRules.judge.maxPerDay, status: null });
    expect(state.health.bbbb0001).toEqual({ severity: "warn", open: 1, stopped: false });
    const detail = JSON.parse((await call(port, "GET", "/api/runs/bbbb0001")).body);
    expect(detail.findings[0]).toMatchObject({ signal: "repeat", reason: signal.reason, firstAction: 4, lastAction: 6, label: null });
  });

  it("labels a finding only with the token and a known label", async () => {
    saveRun(runningRun("bbbb0002"));
    const { finding } = upsertFinding("bbbb0002", "ENG-42", signal);
    const port = await start(TOKEN);
    const path = `/api/findings/${finding.id}/label`;
    expect((await post(port, path, { label: "valid" }, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect((await post(port, path, { label: "maybe" })).status).toBe(400);
    expect((await post(port, "/api/findings/99999/label", { label: "valid" })).status).toBe(404);
    const saved = await post(port, path, { label: "false_alarm" });
    expect(saved.status).toBe(200);
    expect(JSON.parse(saved.body).label).toBe("false_alarm");
    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.health.bbbb0002).toBeUndefined();
  });

  it("shows the run review and its lessons, and moves a lesson only with the token", async () => {
    saveRun({ ...runningRun("bbbb0003"), status: "done", endedAt: new Date().toISOString() });
    db().prepare("insert into reviews (run, status, at) values ('bbbb0003', 'pending', ?)").run(new Date().toISOString());
    const verdict = { verdict: "mixed" as const, summary: "Tried to commit.", problems: [{ severity: "warn" as const, for: "setup" as const, text: "No verify." }], lessons: [] };
    finishReview("bbbb0003", { reply: verdict, costUsd: 0.1 });
    const lesson = learn("bbbb0003", "Acme-Inc/shop-core", { sameAs: null, text: "Never run git commit.", why: "x" }, []);
    const port = await start(TOKEN);
    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.supervisor).toMatchObject({ review: true, maxReviewsPerDay: 20 });
    expect(state.lessons.pending.map((l: { id: number }) => l.id)).toContain(lesson.id);
    const detail = JSON.parse((await call(port, "GET", "/api/runs/bbbb0003")).body);
    expect(detail.review).toMatchObject({ status: "done", verdict: "mixed", problems: [{ for: "setup" }] });
    expect(detail.lessons[0]).toMatchObject({ id: lesson.id, status: "pending" });
    const path = `/api/lessons/${lesson.id}`;
    expect((await post(port, path, { status: "approved" }, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect((await post(port, path, { status: "maybe" })).status).toBe(400);
    expect((await post(port, "/api/lessons/99999", { status: "approved" })).status).toBe(404);
    expect((await post(port, path, { status: "approved" })).status).toBe(200);
    const after = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(after.lessons.approved.map((l: { id: number }) => l.id)).toContain(lesson.id);
    expect(after.lessons.pending.map((l: { id: number }) => l.id)).not.toContain(lesson.id);
  });

  it("serves the analyzer page data: what it is doing, what it did and what it learned", async () => {
    const now = new Date().toISOString();
    saveRun({ ...runningRun("dddd0001"), ticket: "ENG-71", status: "done", endedAt: now });
    saveRun({ ...runningRun("dddd0002"), ticket: "ENG-72", status: "done", endedAt: now });
    db().prepare("insert into reviews (run, status, at) values ('dddd0001', 'pending', ?), ('dddd0002', 'pending', ?)").run(now, now);
    const problems = [
      { severity: "warn" as const, for: "setup" as const, text: "No verify commands." },
      { severity: "info" as const, for: "agent" as const, text: "Read the same file twice." },
    ];
    finishReview("dddd0001", { reply: { verdict: "mixed", summary: "Did the fix.", problems, lessons: [] }, costUsd: 0.04 });
    const lesson = learn("dddd0001", "global", { sameAs: null, text: "Read a file once.", why: "It read it twice." }, []);
    storeEvent(now, "supervisor.review_start", "dddd0002", JSON.stringify({ at: now, run: "dddd0002" }));
    storeEvent(now, "run.start", "dddd0001", JSON.stringify({ at: now, run: "dddd0001" }));
    storeEvent(now, "supervisor.verdict", "dddd0001", JSON.stringify({ at: now, run: "dddd0001", ticket: "ENG-71", status: "on_track", confidence: 0.8 }));
    const status = { mode: "watch", heartbeat: now, day: now.slice(0, 10), judgeCalls: 3, judgeCostUsd: 0.01, reviewCalls: 2, reviewCostUsd: 0.04, watching: 0 };
    writeFileSync(statePath("supervisor.json"), JSON.stringify(status));
    const port = await start(null);
    const data = JSON.parse((await call(port, "GET", "/api/analyzer")).body);
    rmSync(statePath("supervisor.json"), { force: true });
    expect(data.now).toMatchObject({ state: "reviewing", reviewing: { run: "dddd0002", ticket: "ENG-72" } });
    expect(data.today).toMatchObject({ reviews: 2, maxReviews: 20, checks: 3, maxChecks: loadRules(resolve("test/fixtures/worker.rules.yml")).supervisor.judge.maxPerDay });
    expect(data.today.costUsd).toBeCloseTo(0.05);
    expect(data.reviews[0]).toMatchObject({ run: "dddd0002", status: "pending" });
    const done = data.reviews.find((r: { run: string }) => r.run === "dddd0001");
    expect(done).toMatchObject({ ticket: "ENG-71", verdict: "mixed", lessons: 1, read: { steps: 0, events: 2 } });
    expect(done.problems).toHaveLength(2);
    expect(data.setup).toContainEqual({ run: "dddd0001", ticket: "ENG-71", severity: "warn", text: "No verify commands." });
    const learned = data.lessons.pending.find((l: { id: number }) => l.id === lesson.id);
    expect(learned).toMatchObject({ text: "Read a file once.", runs: [{ run: "dddd0001", ticket: "ENG-71" }] });
    expect(data.checks[0]).toMatchObject({ run: "dddd0001", status: "on_track", confidence: 0.8 });
    const asleep = JSON.parse((await call(port, "GET", "/api/analyzer")).body);
    expect(asleep.now.state).toBe("asleep");
    expect(asleep.today).toMatchObject({ reviews: 0, checks: 0, costUsd: 0 });
  });
});

describe("per-ticket rules", () => {
  it("copies global rules, saves an override for one ticket only, and resets back to global", async () => {
    saveRun(runningRun("eeee0099"));
    const port = await start(TOKEN);
    const initial = JSON.parse((await call(port, "GET", "/api/tickets/ENG-42/rules")).body);
    expect(initial.overridden).toBe(false);
    expect(initial.text).toContain("fixRounds:");

    const updated = initial.text.replace(/fixRounds:\s*\d+/, "fixRounds: 7");
    const checked = await post(port, "/api/tickets/ENG-42/rules/check", { text: updated });
    expect(checked.status).toBe(200);
    expect(JSON.parse(checked.body)).toMatchObject({ ok: true, diffsFromGlobal: [{ path: "limits.fixRounds", to: "7" }] });

    const saved = await post(port, "/api/tickets/ENG-42/rules", { text: updated, base: initial.hash });
    expect(saved.status).toBe(200);
    expect(JSON.parse(saved.body).overridden).toBe(true);

    const other = JSON.parse((await call(port, "GET", "/api/tickets/ENG-99/rules")).body);
    expect(other.overridden).toBe(false);
    expect(other.text).toBe(initial.text);

    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.ticketOverrides).toEqual(["ENG-42"]);
    const detail = JSON.parse((await call(port, "GET", "/api/runs/eeee0099")).body);
    expect(detail.hasCustomRules).toBe(true);

    const reset = await post(port, "/api/tickets/ENG-42/rules/reset", {});
    expect(reset.status).toBe(200);
    expect(JSON.parse(reset.body).overridden).toBe(false);
    expect(JSON.parse((await call(port, "GET", "/api/state")).body).ticketOverrides).toEqual([]);
  });
});

describe("model settings", () => {
  it("reads and updates all role models in worker.rules.yml", async () => {
    const tmpRules = statePath("test-rules.yml");
    copyFileSync(resolve("test/fixtures/worker.rules.yml"), tmpRules);
    const s = createDashboard({ ...options(TOKEN), rulesPath: tmpRules });
    server = s;
    await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
    const port = (s.address() as AddressInfo).port;

    const current = JSON.parse((await call(port, "GET", "/api/settings/models")).body);
    expect(current).toMatchObject({ engine: "claude-code", codingModel: null, judgeModel: "haiku", reviewModel: "sonnet", repoPickerModel: "sonnet" });

    const saved = await post(port, "/api/settings/models", {
      ...current,
      base: current.hash,
      codingModel: "opus",
      fallbackModel: "sonnet",
      mapsModel: "sonnet",
      repoPickerModel: "haiku",
    });
    expect(saved.status).toBe(200);
    const after = JSON.parse(saved.body);
    expect(after).toMatchObject({ codingModel: "opus", fallbackModel: "sonnet", mapsModel: "sonnet", repoPickerModel: "haiku" });
    expect(after.changes.map((c: { path: string }) => c.path)).toEqual(expect.arrayContaining(["engines.claude-code.model", "maps.model", "repoPicker.model"]));

    const state = JSON.parse((await call(port, "GET", "/api/state")).body);
    expect(state.team.writerModel).toBe("opus");
  });
});

describe("vault secrets and MCP API", () => {
  it("stores encrypted keys without returning plaintext and manages MCP servers", async () => {
    const prevKey = process.env.FOREMAN_DB_KEY;
    const prevLin = process.env.LINEAR_API_KEY;
    process.env.FOREMAN_DB_KEY = "dashboard-test-master-key-123456";
    process.env.LINEAR_API_KEY = "lin_env_boot_secret_9876";
    try {
      const s = createDashboard(options(TOKEN));
      server = s;
      await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
      const port = (s.address() as AddressInfo).port;

      const init = JSON.parse((await call(port, "GET", "/api/settings/secrets")).body);
      expect(init.vault).toEqual({ ready: true, keySource: "FOREMAN_DB_KEY" });
      expect(JSON.stringify(init)).not.toContain("lin_env_boot_secret_9876");

      const imp = await post(port, "/api/settings/secrets/import-env", {});
      expect(imp.status).toBe(200);
      expect(JSON.parse(imp.body).imported).toContain("LINEAR_API_KEY");

      const saved = await post(port, "/api/settings/secrets", { key: "OPENAI_API_KEY", value: "sk-openai-api-secret-4321" });
      expect(saved.status).toBe(200);
      expect(saved.body).not.toContain("sk-openai-api-secret-4321");
      const openai = JSON.parse(saved.body).keys.find((k: { key: string }) => k.key === "OPENAI_API_KEY");
      expect(openai).toMatchObject({ source: "vault", hint: "••••4321" });

      const cleared = await post(port, "/api/settings/secrets", { key: "OPENAI_API_KEY", clear: true });
      expect(cleared.status).toBe(200);
      expect(JSON.parse(cleared.body).keys.find((k: { key: string }) => k.key === "OPENAI_API_KEY").source).toBe("none");

      const mcpAdd = await post(port, "/api/settings/mcp", {
        name: "github-mcp",
        enabled: true,
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_mcp_secret_value_5678" },
      });
      expect(mcpAdd.status).toBe(200);
      expect(mcpAdd.body).not.toContain("ghp_mcp_secret_value_5678");
      expect(JSON.parse(mcpAdd.body).servers[0]).toMatchObject({ name: "github-mcp", enabled: true, transport: "stdio", secretKeys: [{ key: "GITHUB_PERSONAL_ACCESS_TOKEN", hint: "••••5678" }] });

      const mcpOff = await post(port, "/api/settings/mcp/github-mcp/toggle", { enabled: false });
      expect(mcpOff.status).toBe(200);
      expect(JSON.parse(mcpOff.body).server.enabled).toBe(false);

      const mcpDel = await post(port, "/api/settings/mcp/github-mcp/delete", {});
      expect(mcpDel.status).toBe(200);
      expect(JSON.parse(mcpDel.body).servers).toEqual([]);

      const skillAdd = await post(port, "/api/settings/skills", {
        name: "ui-ux-pro-max",
        description: "Design intelligence and accessible motion guidelines.",
        content: "---\nname: ui-ux-pro-max\n---\n# UI/UX Pro Max",
        enabled: false,
        scope: "global",
        sourceUrl: "https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/main/.claude/skills/ui-ux-pro-max/SKILL.md",
      });
      expect(skillAdd.status).toBe(200);
      expect(JSON.parse(skillAdd.body).skill).toMatchObject({ name: "ui-ux-pro-max", enabled: false, scope: "global" });

      const skillOn = await post(port, "/api/settings/skills/ui-ux-pro-max/toggle", { enabled: true });
      expect(skillOn.status).toBe(200);
      expect(JSON.parse(skillOn.body).skill.enabled).toBe(true);

      const skillList = JSON.parse((await call(port, "GET", "/api/settings/skills")).body);
      expect(skillList.skills).toHaveLength(1);
      expect(skillList.scopes).toContain("global");

      const skillDel = await post(port, "/api/settings/skills/ui-ux-pro-max/delete", {});
      expect(skillDel.status).toBe(200);
      expect(JSON.parse(skillDel.body).skills).toEqual([]);

      const savedArch = saveRepoArchitecture({
        repo: "shop-core",
        github: "Acme-Inc/shop-core",
        sha: "abcdef1234567890",
        base: "dev",
        overview: "# ShopCore",
        databaseMd: "## Postgres tables",
        patternsMd: "## House patterns",
        diagramSvg: `<svg viewBox="0 0 100 50"><rect width="80" height="30"/></svg>`,
        suggestions: [{ category: "patterns", severity: "medium", title: "Extract DTO mapper", currentState: "Inline mapping", recommendation: "Create mapper helper", files: ["src/api.ts"] }],
      });
      const archList = JSON.parse((await call(port, "GET", "/api/architecture")).body);
      expect(archList.repos.some((r: { name: string; summary: { hasDiagram: boolean } | null }) => r.name === "shop-core" && r.summary?.hasDiagram)).toBe(true);

      const archDetail = JSON.parse((await call(port, "GET", "/api/architecture/shop-core")).body);
      expect(archDetail.architecture.databaseMd).toContain("Postgres tables");
      expect(archDetail.architecture.patternsMd).toContain("House patterns");

      expect((await call(port, "GET", "/api/architecture/%E0%A4%A")).status).toBe(400);
      expect((await call(port, "GET", "/api/staging/screenshots/1/%E0%A4%A")).status).toBe(400);

      const svgRes = await call(port, "GET", "/api/architecture/shop-core/diagram.svg");
      expect(svgRes.status).toBe(200);
      expect(svgRes.body).toContain("<svg");

      const sugId = savedArch.suggestions[0]!.id;
      const adopt = await post(port, `/api/architecture/suggestions/${sugId}`, { status: "accepted" });
      expect(adopt.status).toBe(200);
      expect(JSON.parse(adopt.body).suggestion.status).toBe("accepted");
    } finally {
      if (prevKey === undefined) delete process.env.FOREMAN_DB_KEY;
      else process.env.FOREMAN_DB_KEY = prevKey;
      if (prevLin === undefined) delete process.env.LINEAR_API_KEY;
      else process.env.LINEAR_API_KEY = prevLin;
    }
  });

  it("attaches, lists and removes old context files, only with the token", async () => {
    saveRepoArchitecture({ repo: "shop-core", github: "Acme-Inc/shop-core", sha: "aaaa1111", base: "dev", overview: "# Pulse" });
    const port = await start(TOKEN);
    const path = "/api/architecture-context";
    const body = { repo: "shop-core", name: "old.md", content: "x".repeat(200_000) };
    expect((await post(port, path, body, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect((await post(port, path, { ...body, repo: "nope" })).status).toBe(404);
    expect((await post(port, path, { repo: "shop-core", name: "old.md" })).status).toBe(400);
    const added = JSON.parse((await post(port, path, body)).body);
    expect((await post(port, path, { ...body, name: "copy.md" })).status).toBe(400);
    const detail = JSON.parse((await call(port, "GET", "/api/architecture/shop-core")).body);
    expect(detail.context).toMatchObject({ waiting: 1, cleanup: null, files: [{ name: "old.md", usedIn: null }] });
    expect(JSON.stringify(detail.context)).not.toContain("xxxx");
    const list = JSON.parse((await call(port, "GET", "/api/architecture")).body);
    expect(list.repos.find((r: { name: string }) => r.name === "shop-core")).toMatchObject({ contextWaiting: 1, queued: false, error: null });
    expect((await post(port, `${path}/${added.file.id}/delete`, {})).status).toBe(200);
    expect((await post(port, `${path}/${added.file.id}/delete`, {})).status).toBe(404);
  });

  it("adds a repo from the architecture page, only with the token", async () => {
    const asked: string[] = [];
    const manual = {
      addRepo: async (github: string) => {
        asked.push(github);
        if (github === "Acme-Inc/api_server") throw new StartRefused("api_server is excluded");
        return { name: "billing-service", github };
      },
    } as unknown as ManualStart;
    const port = await start(TOKEN, manual);
    const path = "/api/architecture-repos";
    expect((await post(port, path, { github: "Acme-Inc/billing-service" }, { "x-dashboard-token": "wrong" })).status).toBe(401);
    expect((await post(port, path, {})).status).toBe(400);
    expect(asked).toEqual([]);
    expect(JSON.parse((await post(port, path, { github: "Acme-Inc/billing-service" })).body)).toEqual({ name: "billing-service", github: "Acme-Inc/billing-service" });
    expect((await post(port, path, { github: "Acme-Inc/api_server" })).status).toBe(409);
  });
});

describe("my tickets", () => {
  async function startWith(control: object): Promise<number> {
    const s = createDashboard({ ...options(TOKEN), myTickets: control as never });
    server = s;
    await new Promise<void>((done) => s.listen(0, "127.0.0.1", () => done()));
    return (s.address() as AddressInfo).port;
  }

  it("says why the page is empty when the worker is not attached", async () => {
    const port = await start(TOKEN);
    expect((await call(port, "GET", "/api/my-tickets")).status).toBe(409);
    expect((await post(port, "/api/my-tickets/check", { tickets: ["ENG-1"] })).status).toBe(409);
  });

  it("reads one ticket's details and refuses one that is not mine", async () => {
    const details = async (id: string) => {
      if (id !== "ENG-1") throw new StartRefused(`${id} is not an open ticket assigned to you`);
      return { ticket: id, description: "Body", comments: [] };
    };
    const port = await startWith({ details });
    const found = await call(port, "GET", "/api/my-tickets/ENG-1/details");
    expect(JSON.parse(found.body)).toEqual({ ticket: "ENG-1", description: "Body", comments: [] });
    expect((await call(port, "GET", "/api/my-tickets/ENG-2/details")).status).toBe(409);
    expect((await call(port, "GET", "/api/my-tickets/nope/details")).status).toBe(400);
  });

  it("needs the token and valid input before anything is checked, moved or started", async () => {
    const calls: unknown[] = [];
    const record = (name: string) => async (...args: unknown[]) => (calls.push([name, ...args]), {});
    const port = await startWith({ check: record("check"), move: record("move"), approve: record("approve"), answer: record("answer"), assign: record("assign"), cancelWaiting: () => ["ENG-2"] });
    expect((await post(port, "/api/my-tickets/check", { tickets: ["ENG-1"] }, { "x-dashboard-token": "wrong" })).status).toBeGreaterThanOrEqual(401);
    expect((await post(port, "/api/my-tickets/check", { tickets: [] })).status).toBe(400);
    expect((await post(port, "/api/my-tickets/check", { tickets: ["../x"] })).status).toBe(400);
    expect((await post(port, "/api/my-tickets/ENG-1/move", { group: "boss" })).status).toBe(400);
    expect(calls).toEqual([]);
    await post(port, "/api/my-tickets/check", { tickets: ["ENG-1"] });
    await post(port, "/api/my-tickets/ENG-1/move", { group: null });
    await post(port, "/api/my-tickets/ENG-1/approve", { notes: "x" });
    expect((await post(port, "/api/my-tickets/ENG-1/answers", { answers: [{ ask: "Which?", answer: " " }] })).status).toBe(400);
    expect((await post(port, "/api/my-tickets/ENG-1/assign", { comment: "x" })).status).toBe(400);
    expect((await post(port, "/api/my-tickets/ENG-1/answers", { answers: [{ ask: "Which?", answer: "This" }] })).status).toBeLessThan(300);
    expect((await post(port, "/api/my-tickets/ENG-1/assign", { assigneeId: "p-1", comment: "Why" })).status).toBeLessThan(300);
    expect(calls).toEqual([["check", ["ENG-1"]], ["move", "ENG-1", null], ["approve", "ENG-1", { notes: "x", moveStatus: false }], ["answer", "ENG-1", [{ ask: "Which?", answer: "This" }]], ["assign", "ENG-1", { assigneeId: "p-1", comment: "Why" }]]);
    expect(JSON.parse((await post(port, "/api/my-tickets/cancel", {})).body)).toEqual({ cancelled: ["ENG-2"] });
  });
});
