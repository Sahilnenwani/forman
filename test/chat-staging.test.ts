import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDiagramFromArchitecture, isV2ArchDiagram, parseDiagramSpec, renderArchDiagramSvg } from "../src/arch-diagram.js";
import { getRepoDiagramSvg, saveRepoArchitecture } from "../src/architecture-store.js";
import { askPrompt, pickRepoFromMessage, reposForTicket, reworkPrBody } from "../src/chat.js";
import { addChatMessage, chatCountByTicket, listChatMessages } from "../src/chat-store.js";
import { approveAndSendCommunication, rejectCommunication } from "../src/comms-replay.js";
import {
  communicationsForTicket,
  outboundModeFor,
  pendingCommunications,
  recentCommunications,
  recordCommunication,
  setOutboundPolicyProvider,
} from "../src/comms-store.js";
import { withoutMarkers } from "../src/markers.js";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import { db } from "../src/db.js";
import { depsEnv, installCommandsFor } from "../src/deps.js";
import { formatModelPhasesBlock, modelPhasesForTicket, recordModelPhase } from "../src/model-phases.js";
import { formatSenderAddress, renderEmail } from "../src/notifier/email-template.js";
import { isNoticeEnabled, Notify } from "../src/notifier/registry.js";
import { prBody } from "../src/pr-body.js";
import { factDetails, openPrStatuses, openStatus, savePrStatus } from "../src/pr-status.js";
import { splitThreads } from "../src/watch-decision.js";
import { planPrompt } from "../src/prompts.js";
import { enqueueRun, listQueue, removeQueued } from "../src/queue-store.js";
import { fixResultSchema, planResultSchema } from "../src/result.js";
import { groupFor, groupRuns } from "../src/run-groups.js";
import { resolveTargetRepoNames } from "../src/repo-switch.js";
import { isPushBranchRejected } from "../src/runner.js";
import { closeSupersededQuestionRuns, promoteRunToReview, runsTrackingPrs, setRunStatus } from "../src/runs.js";
import { readModelSettings, readOutboundSettings, saveModelSettings, saveOutboundSettings } from "../src/rules-file.js";
import { buildStagingEnv, collectValidShots, findPreviewUrl, formatStagingLinearComment, formatStagingPrSection, parseDotenv, runStagingVerification, stagingVerifyPrompt } from "../src/staging.js";
import { closeOrphanStagingChecks, createStagingCheck, finishStagingCheck, readStagingScreenshot, safeShotName, stagingChecksForTicket, stagingShotsDir } from "../src/staging-store.js";
import { deleteSecret, listSecretStatus, setSecret, VAULT_SPECS } from "../src/vault.js";
import type { Context } from "../src/context.js";
import { FakeGitHub } from "./fakes.js";

const savedEnv: Record<string, string | undefined> = {};

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
});

describe("chat store", () => {
  it("stores and retrieves per-ticket chat messages with metadata", () => {
    const u = addChatMessage({ ticket: "eng-9101", role: "user", mode: "ask", text: "Why did we change Auth?" });
    const a = addChatMessage({
      ticket: "ENG-9101",
      role: "assistant",
      mode: "ask",
      text: "Because token refresh raced on tab focus.",
      meta: { model: "opus", effort: "medium" },
      costUsd: 0.12,
    });
    expect(u.ticket).toBe("ENG-9101");
    expect(a.meta).toEqual({ model: "opus", effort: "medium" });
    const list = listChatMessages("ENG-9101");
    expect(list.map((m) => m.text)).toEqual(["Why did we change Auth?", "Because token refresh raced on tab focus."]);
    expect(chatCountByTicket()["ENG-9101"]).toBe(2);
  });
});

describe("staging store and screenshots", () => {
  it("tracks staging checks and safely serves PNG screenshots only", () => {
    const created = createStagingCheck({
      ticket: "ENG-9102",
      run: "abcd1234",
      pr: "https://github.com/Acme-Inc/shop_web_app/pull/99",
      repo: "shop_web_app",
      phase: "before_merge",
      targetUrl: "local vite --mode staging",
    });
    expect(created.status).toBe("running");

    const dir = stagingShotsDir(created.id);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    writeFileSync(join(dir, "verified-main.png"), png);

    const finished = finishStagingCheck(created.id, {
      status: "passed",
      summary: "Navigation loads cleanly with no console errors.",
      details: { checks: [{ name: "Navigation", status: "passed", detail: "Opened 3 pages" }], consoleErrors: [], networkErrors: [] },
      screenshots: [{ file: "verified-main.png", caption: "Main screen" }],
      costUsd: 0.25,
    });
    expect(finished?.status).toBe("passed");
    expect(stagingChecksForTicket("ENG-9102")[0]?.screenshots).toEqual([{ file: "verified-main.png", caption: "Main screen" }]);

    expect(readStagingScreenshot(created.id, "verified-main.png")).toEqual(png);
    expect(safeShotName("../secret.png")).toBe("secret.png");
    expect(safeShotName("bad.txt")).toBeNull();
    expect(readStagingScreenshot(created.id, "../package.json")).toBeNull();

    const orphan = createStagingCheck({
      ticket: "ENG-9109",
      run: "dead0001",
      pr: null,
      repo: "shop_web_app",
      phase: "manual",
      targetUrl: "local vite --mode staging",
    });
    expect(closeOrphanStagingChecks()).toBeGreaterThanOrEqual(1);
    expect(stagingChecksForTicket("ENG-9109").find((c) => c.id === orphan.id)?.status).toBe("failed");
  });
});

describe("staging verification helpers", () => {
  it("builds staging env with and without target URL and reports missing creds", () => {
    setEnv({ E2E_USER_EMAIL: undefined, E2E_USER_PASSWORD: undefined });
    const missing = buildStagingEnv(null);
    expect(missing.hasCreds).toBe(false);
    expect(missing.missing).toEqual(["E2E_USER_EMAIL", "E2E_USER_PASSWORD"]);

    setEnv({ E2E_USER_EMAIL: "test@example.com", E2E_USER_PASSWORD: "secret-password" });
    const local = buildStagingEnv(null);
    expect(local.hasCreds).toBe(true);
    expect(local.env.E2E_BASE_URL).toBeUndefined();

    const deployed = buildStagingEnv("https://dev.shop-web.pages.dev");
    expect(deployed.hasCreds).toBe(true);
    expect(deployed.env.E2E_BASE_URL).toBe("https://dev.shop-web.pages.dev");

    setEnv({ STAGING_DOTENV: '# staging\nVITE_APP_ENV=staging\nVITE_APP_SERVER_URL="https://stg.example.com"\n' });
    const withDotenv = buildStagingEnv(null);
    expect(withDotenv.hasDotenv).toBe(true);
    expect(withDotenv.env.VITE_APP_ENV).toBe("staging");
    expect(withDotenv.env.VITE_APP_SERVER_URL).toBe("https://stg.example.com");
    expect(parseDotenv("A=1\n# comment\nB='two'")).toEqual({ A: "1", B: "two" });
  });

  it("keeps app secrets for the dev server and away from the agent", () => {
    setEnv({
      E2E_USER_EMAIL: "test@example.com",
      E2E_USER_PASSWORD: "secret-password",
      STAGING_DOTENV: "VITE_APP_ENV=staging\nMAPS_API_KEY=maps-key-value\nE2E_ADMIN_PASSWORD=admin-pass-value\nE2E_BASE_URL=https://old.example.com",
    });
    const built = buildStagingEnv(null);
    expect(built.serverEnv).toMatchObject({ VITE_APP_ENV: "staging", MAPS_API_KEY: "maps-key-value", E2E_USER_PASSWORD: "secret-password" });
    expect(built.serverEnv.E2E_BASE_URL).toBeUndefined();
    expect(built.env).toMatchObject({ VITE_APP_ENV: "staging", E2E_ADMIN_PASSWORD: "admin-pass-value", E2E_USER_PASSWORD: "secret-password" });
    expect(built.env.MAPS_API_KEY).toBeUndefined();
    expect(buildStagingEnv(null, ["MAPS_API_KEY"]).env.MAPS_API_KEY).toBe("maps-key-value");
  });

  it("extracts Cloudflare Pages preview URL from check runs", async () => {
    const gh = new FakeGitHub();
    gh.checks = [
      {
        id: 1,
        name: "Cloudflare Pages: acme-inc",
        status: "completed",
        conclusion: "success",
        url: "https://dash.cloudflare.com/123",
        summary: "Preview deployed at https://abc123.shop-web.pages.dev/ successfully",
        jobId: null,
        app: "cloudflare-workers-and-pages",
      },
    ];
    const url = await findPreviewUrl({ github: gh } as unknown as Context, "Acme-Inc/shop_web_app", "deadbeef");
    expect(url).toBe("https://abc123.shop-web.pages.dev");
  });

  it("skips staging verification cleanly when credentials are not configured", async () => {
    setEnv({ E2E_USER_EMAIL: undefined, E2E_USER_PASSWORD: undefined });
    const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
    const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
    const repo = config.repos.find((r) => r.name === "shop_web_app")!;
    const check = await runStagingVerification(
      { rules, config, engine: { name: "claude-code", run: async () => ({ costUsd: 0, output: "" }) } } as unknown as Context,
      {
        ticket: { id: "t1", identifier: "ENG-9103", title: "Test", description: "", status: "Todo", assigneeId: null, owner: null, labels: [], estimate: 1, url: "" },
        repo,
        ws: { root: tmpdir(), repoDir: tmpdir(), outDir: tmpdir(), repo: repo.github, author: { authorName: "a", authorEmail: "a@b.c" } },
        phase: "before_merge",
        targetUrl: null,
      },
    );
    expect(check.status).toBe("skipped");
    expect(check.summary).toContain("E2E_USER_EMAIL");
    expect(formatStagingPrSection(check)).toBe("");
  });

  it("formats PR and Linear staging summaries", () => {
    const check = {
      id: 7,
      ticket: "ENG-9104",
      run: "abcd1234",
      pr: null,
      repo: "shop_web_app",
      phase: "after_merge" as const,
      targetUrl: "https://dev.shop-web.pages.dev",
      status: "passed" as const,
      summary: "Pager tooltip and navigation verified.",
      details: { checks: [{ name: "Pager tooltip", status: "passed" as const, detail: "Visible on hover" }], consoleErrors: [], networkErrors: [] },
      screenshots: [],
      costUsd: 0.2,
      startedAt: "2026-12-09T10:00:00Z",
      endedAt: "2026-12-09T10:01:00Z",
    };
    expect(formatStagingPrSection(check)).toContain("## Staging verification");
    expect(formatStagingLinearComment(check)).toContain("PASS");
    expect(formatStagingLinearComment(check)).toContain("https://dev.shop-web.pages.dev");
  });
});

describe("staging settings persistence and run grouping", () => {
  it("reads and persists staging settings via model settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-stg-"));
    try {
      const rulesFile = join(dir, "worker.rules.yml");
      copyFileSync(resolve("test/fixtures/worker.rules.yml"), rulesFile);
      const initial = readModelSettings(rulesFile);
      expect(initial).toMatchObject({
        stagingEnabled: true,
        stagingBeforeMerge: true,
        stagingAfterMerge: true,
        stagingPostMergeCommentLinear: true,
        stagingPostMergeDelaySeconds: 90,
      });
      const saved = saveModelSettings(rulesFile, { ...initial, stagingBeforeMerge: false, stagingPostMergeDelaySeconds: 60 }, initial.hash);
      expect(saved).toMatchObject({ stagingBeforeMerge: false, stagingPostMergeDelaySeconds: 60 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("folds chat and staging child runs into their parent ticket run", () => {
    const now = new Date().toISOString();
    const stmt = db().prepare(
      "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, ?, ?, ?, ?, 'o', 1, ?, ?, 'done', ?, '', '', ?)",
    );
    stmt.run("aaaa1111", "ticket", "ENG-9105", "Acme-Inc/shop_web_app", "https://github.com/Acme-Inc/shop_web_app/pull/1", now, now, 1.0, null);
    stmt.run("bbbb2222", "chat", "ENG-9105", "Acme-Inc/shop_web_app", "https://github.com/Acme-Inc/shop_web_app/pull/1", now, now, 0.3, "aaaa1111");
    stmt.run("cccc3333", "staging", "ENG-9105", "Acme-Inc/shop_web_app", "https://github.com/Acme-Inc/shop_web_app/pull/1", now, now, 0.2, "aaaa1111");

    const grouped = groupRuns([
      { id: "aaaa1111", kind: "ticket", ticket: "ENG-9105", repo: "Acme-Inc/shop_web_app", pr: "https://github.com/Acme-Inc/shop_web_app/pull/1", owner: "o", pid: 1, startedAt: now, endedAt: now, status: "done", costUsd: 1.0, detail: "", reason: "", parent: null },
      { id: "bbbb2222", kind: "chat", ticket: "ENG-9105", repo: "Acme-Inc/shop_web_app", pr: "https://github.com/Acme-Inc/shop_web_app/pull/1", owner: "o", pid: 1, startedAt: now, endedAt: now, status: "done", costUsd: 0.3, detail: "", reason: "", parent: "aaaa1111" },
      { id: "cccc3333", kind: "staging", ticket: "ENG-9105", repo: "Acme-Inc/shop_web_app", pr: "https://github.com/Acme-Inc/shop_web_app/pull/1", owner: "o", pid: 1, startedAt: now, endedAt: now, status: "done", costUsd: 0.2, detail: "", reason: "", parent: "aaaa1111" },
    ]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.rounds.map((r) => r.kind)).toEqual(["chat", "staging"]);
    expect(grouped[0]?.costUsd).toBeCloseTo(1.5);
  });

  it("promotes a failed ticket run to review when rework opens a PR and detects GH013 push rejection", () => {
    const now = new Date().toISOString();
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, 'ticket', 'ENG-2795', 'Acme-Inc/shop_web_app', null, 'o', 1, ?, ?, 'failed', 2.83, 'git push failed: GH013', '', null)",
      )
      .run("dead2795", now, now);

    promoteRunToReview("dead2795", "https://github.com/Acme-Inc/shop_web_app/pull/1401", "PR opened (rework)");
    const updated = groupFor("dead2795");
    expect(updated?.status).toBe("review");
    expect(updated?.pr).toBe("https://github.com/Acme-Inc/shop_web_app/pull/1401");
    expect(updated?.detail).toBe("PR opened (rework)");

    expect(isPushBranchRejected(new Error("remote: error: GH013: Cannot force-push to this branch"))).toBe(true);
    expect(isPushBranchRejected(new Error("network timeout"))).toBe(false);
  });

  it("records and filters third-party communications without leaking hidden markers", () => {
    recordCommunication({
      platform: "github",
      action: "pr_comment",
      ticket: "ENG-9201",
      target: "Acme-Inc/shop_web_app#1402",
      url: "https://github.com/Acme-Inc/shop_web_app/pull/1402",
      body: "Updated in `abc1234`.\n\n<!-- foreman round=1 sha=abc1234 -->",
    });
    recordCommunication({
      platform: "linear",
      action: "linear_comment",
      ticket: "ENG-9201",
      target: "ENG-9201",
      body: "No code changes needed.",
    });

    const ticketComms = communicationsForTicket("ENG-9201");
    expect(ticketComms).toHaveLength(2);
    expect(ticketComms.find((c) => c.platform === "github")?.body).toBe("Updated in `abc1234`.");
    expect(withoutMarkers("Hello\n<!-- foreman ticket=ENG-1 -->")).toBe("Hello");
    expect(recentCommunications({ ticket: "ENG-9201", platform: "linear" })).toHaveLength(1);
  });

  it("produces professional PR bodies with zero cost or credit info and supports manual notes & not_needed plans", () => {
    const body = prBody(
      { id: "t1", identifier: "ENG-9202", title: "Fix banner", description: "", status: "Todo", assigneeId: null, labels: [], estimate: 1, url: "https://linear.app/acme/issue/ENG-9202" },
      {
        status: "done",
        question: null,
        blockedReason: null,
        notNeededReason: null,
        targetRepos: [],
        switchNote: null,
        understanding: "",
        purpose: "",
        decisions: [],
        selfReview: { patternsMatched: "", familyChecked: "", commentsTrimmed: true, edgeCasesChecked: [] },
        summary: "fix offline banner copy",
        scope: "checkout",
        why: "Clarify offline state copy.",
        changes: ["Update offline label in RecordingScreen"],
        tests: ["vitest run passed"],
        tddRedObserved: "",
        notRun: [],
        howToTest: [],
      },
      3.4567,
      { commands: [], failures: [] },
    );
    expect(body).not.toContain("cost=");
    expect(body).not.toContain("3.45");
    expect(body).not.toContain("Worker checks");
    expect(body).toContain("<!-- foreman task=ENG-9202 -->");

    const prompt = planPrompt(
      { id: "t1", identifier: "ENG-9202", title: "Fix banner", description: "Update copy", status: "Todo", assigneeId: null, labels: [], estimate: 1, url: "" },
      [
        { id: "c1", body: "Taken up", createdAt: "2026-12-10T10:00:00Z" },
        { id: "c2", body: "Please check PR #1300 first — this may already be fixed", createdAt: "2026-12-10T11:00:00Z", author: "Alex" },
      ],
      "/tmp/plan.json",
      "dev",
      [],
      [],
      { userNotes: "Check if already fixed on dev first", history: "- abc1234 fix banner" },
    );
    expect(prompt).toContain("<user_instructions>");
    expect(prompt).toContain("Check if already fixed on dev first");
    expect(prompt).toContain("<previous_history>");
    expect(prompt).toContain("Alex");
    expect(prompt).not.toContain("Taken up");

    const parsed = planResultSchema.parse({ status: "not_needed", notNeededReason: "Already fixed in commit abc1234", historyFindings: "Found commit abc1234" });
    expect(parsed.status).toBe("not_needed");

    enqueueRun("ENG-9202", ["shop_web_app"], "manual", "Only fix mobile layout");
    expect(listQueue().find((q) => q.ticket === "ENG-9202")?.notes).toBe("Only fix mobile layout");
    removeQueued("ENG-9202");
  });

  it("detects target repos from user chat messages and resolves cross-repo switch names", () => {
    const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
    expect(pickRepoFromMessage(config.repos, "check the frontend also if valid then work and fix")?.name).toBe("shop_web_app");
    expect(pickRepoFromMessage(config.repos, "please inspect shopcore for this bug")?.name).toBe("shop-core");
    expect(pickRepoFromMessage(config.repos, "check shop-checks rules")?.name).toBe("shop-checks");
    expect(pickRepoFromMessage(config.repos, "fix this bug")).toBeNull();
    expect(resolveTargetRepoNames(config, ["Acme-Inc/shop_web_app", "shop-core", "unknown-repo"])).toEqual(["shop_web_app", "shop-core"]);
  });

  it("renders deterministic v2 architecture SVGs and auto-upgrades legacy hand-drawn SVGs", () => {
    const spec = parseDiagramSpec(
      JSON.stringify({
        title: "shop-core: Express API",
        subtitle: "Layered services and stores",
        layers: [
          { id: "entry", label: "Clients", tone: "client", nodes: [{ id: "c", title: "Clients", lines: ["Web app, Partner iframe"] }] },
          {
            id: "core",
            label: "API",
            tone: "core",
            nodes: [
              { id: "r", title: "src/routes/", lines: ["REST endpoints"] },
              { id: "s", title: "src/services/", lines: ["orders, retention, storage, search, spell-check"] },
            ],
          },
          { id: "data", label: "Stores", tone: "data", nodes: [{ id: "pg", title: "PostgreSQL", lines: ["Orders, users"] }] },
        ],
        edges: [
          { from: "c", to: "r", tone: "flow" },
          { from: "r", to: "s", tone: "flow" },
          { from: "s", to: "pg", tone: "data" },
          { from: "c", to: "pg", tone: "data" },
        ],
      }),
    );
    expect(spec).not.toBeNull();
    const svg = renderArchDiagramSvg(spec!);
    expect(isV2ArchDiagram(svg)).toBe(true);
    expect(svg).toContain("shop-core: Express API");
    expect(svg).toContain("PostgreSQL");

    saveRepoArchitecture({
      repo: "legacy-repo",
      github: "Acme-Inc/legacy-repo",
      sha: "abcdef1234567",
      base: "dev",
      overview: "Express backend talking to PostgreSQL and Redis.",
      architectureMd: "- src/routes/: HTTP endpoints\n- src/services/: Domain logic\n- src/models/: Sequelize models",
      databaseMd: "- PostgreSQL: users, orders\n- Redis: sessions",
      patternsMd: "",
      diagramSvg: "<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"10\" height=\"10\"/></svg>",
      areas: {},
      suggestions: [],
    });
    const upgraded = getRepoDiagramSvg("legacy-repo");
    expect(upgraded).not.toBeNull();
    expect(isV2ArchDiagram(upgraded)).toBe(true);
    expect(buildDiagramFromArchitecture({ repo: "legacy-repo", github: "Acme-Inc/legacy-repo", sha: "abcdef1", base: "dev", overview: "React frontend", architectureMd: "", databaseMd: "", areas: {} }).layers.length).toBeGreaterThanOrEqual(3);
  });

  it("records and formats per-phase model usage for a ticket", () => {
    recordModelPhase({ ticket: "ENG-9301", repo: "Acme-Inc/shop-stream", phase: "triage", model: "opus", effort: "low", summary: "complex=false" });
    recordModelPhase({ ticket: "ENG-9301", repo: "Acme-Inc/shop-stream", phase: "plan", model: "opus", effort: "high", costUsd: 0.42, summary: "Designed VAD gate" });
    recordModelPhase({ ticket: "ENG-9301", repo: "Acme-Inc/shop-stream", phase: "execute", model: "sonnet", effort: "medium", costUsd: 0.19, summary: "Implemented fix" });
    const phases = modelPhasesForTicket("ENG-9301");
    expect(phases).toHaveLength(3);
    expect(phases.map((p) => `${p.phase}:${p.model}:${p.effort}`)).toEqual([
      "triage:opus:low",
      "plan:opus:high",
      "execute:sonnet:medium",
    ]);
    const block = formatModelPhasesBlock("ENG-9301");
    expect(block).toContain("plan [Acme-Inc/shop-stream]: opus (high) $0.42");
    expect(block).toContain("execute [Acme-Inc/shop-stream]: sonnet (medium) $0.19");
    expect(block).toContain("Designed VAD gate");
  });

  it("defaults outbound policy to auto, persists overrides, and replays approved messages with markers intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-ob-"));
    try {
      const rulesFile = join(dir, "worker.rules.yml");
      copyFileSync(resolve("test/fixtures/worker.rules.yml"), rulesFile);
      const initial = readOutboundSettings(rulesFile);
      expect(initial).toMatchObject({
        githubPrComment: "auto",
        githubReviewReply: "auto",
        linearComment: "auto",
        linearQuestion: "auto",
        linearStaging: "auto",
        linearStatus: "auto",
        slackNotify: "auto",
      });
      const saved = saveOutboundSettings(rulesFile, { ...initial, linearComment: "approve", githubPrComment: "approve" }, initial.hash);
      expect(saved.linearComment).toBe("approve");
      expect(saved.githubPrComment).toBe("approve");
      expect(saved.linearStatus).toBe("auto");

      setOutboundPolicyProvider(() => loadRules(rulesFile).outbound);
      expect(outboundModeFor("linearComment")).toBe("approve");
      expect(outboundModeFor("linearStatus")).toBe("auto");

      const pending = recordCommunication({
        platform: "linear",
        action: "linear_comment",
        ticket: "ENG-9302",
        target: "ENG-9302",
        body: "Draft comment\n\n<!-- foreman staging=12 -->",
        status: "pending",
        category: "linearStaging",
        payload: { kind: "linear_comment", ticketId: "issue-9302", rawBody: "Draft comment\n\n<!-- foreman staging=12 -->" },
      });
      expect(pending?.status).toBe("pending");
      expect(pendingCommunications().some((c) => c.id === pending!.id)).toBe(true);

      const sentCalls: Array<{ ticketId: string; body: string }> = [];
      const fakeCtx = {
        tracker: {
          comment: async (ticketId: string, body: string) => {
            sentCalls.push({ ticketId, body });
            return { id: "c1", body, createdAt: new Date().toISOString() };
          },
        },
      } as unknown as Context;

      const sent = await approveAndSendCommunication(pending!.id, fakeCtx, "Edited wording");
      expect(sent.status).toBe("sent");
      expect(sent.body).toBe("Edited wording");
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]?.body).toBe("Edited wording\n\n<!-- foreman staging=12 -->");

      const toReject = recordCommunication({
        platform: "github",
        action: "pr_comment",
        ticket: "ENG-9302",
        target: "Acme-Inc/shop-core#99",
        body: "Will be rejected",
        status: "pending",
        category: "githubPrComment",
        payload: { kind: "github_pr_comment", repo: "Acme-Inc/shop-core", number: 99, rawBody: "Will be rejected" },
      });
      const rejected = rejectCommunication(toReject!.id);
      expect(rejected.status).toBe("rejected");
    } finally {
      setOutboundPolicyProvider(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks out and prompts across all repos touched by a multi-repo ticket in Chat Ask", () => {
    const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
    const now = new Date().toISOString();
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, 'ticket', 'ENG-2922', ?, ?, 'o', 1, ?, ?, 'review', 4.5, '', '', null)",
      )
      .run(
        "aa292201",
        "Acme-Inc/shop-stream, Acme-Inc/shop_web_app",
        "https://github.com/Acme-Inc/shop-stream/pull/185 https://github.com/Acme-Inc/shop_web_app/pull/1376",
        now,
        now,
      );
    const ctx = { config } as unknown as Context;
    const repos = reposForTicket(ctx, "ENG-2922", null);
    expect(repos.map((r) => r.name).sort()).toEqual(["shop-stream", "shop_web_app"]);

    const prompt = askPrompt(
      { id: "t2922", identifier: "ENG-2922", title: "Mic writes random text", description: "", status: "In Progress", assigneeId: null, labels: [], estimate: 2, url: "" },
      [
        { repo: "shop-stream", github: "Acme-Inc/shop-stream", folder: "shop-stream", base: "dev", prUrl: "https://github.com/Acme-Inc/shop-stream/pull/185", branch: "fix/vad" },
        { repo: "shop_web_app", github: "Acme-Inc/shop_web_app", folder: "shop_web_app", base: "dev", prUrl: "https://github.com/Acme-Inc/shop_web_app/pull/1376", branch: "fix/mic" },
      ],
      null,
      [],
      "Does both PRs follow house style?",
    );
    expect(prompt).toContain("ALL 2 checked-out repositories");
    expect(prompt).toContain("git -C shop-stream diff origin/dev...HEAD");
    expect(prompt).toContain("git -C shop_web_app diff origin/dev...HEAD");
  });

  it("scopes GitHub git auth for trusted dependency installs and detects Yarn v1 vs Berry vs npm", () => {
    const env = depsEnv("ghp_test_token_123");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraHeader");
    expect(env.GIT_CONFIG_VALUE_0).toContain("AUTHORIZATION: basic ");
    expect(env.GIT_CONFIG_VALUE_1).toBe("ssh://git@github.com/");
    expect(env.GIT_CONFIG_VALUE_2).toBe("git@github.com:");

    const dir = mkdtempSync(join(tmpdir(), "foreman-deps-"));
    try {
      writeFileSync(join(dir, "package.json"), "{}");
      writeFileSync(join(dir, "yarn.lock"), "# yarn lockfile v1\n");
      expect(installCommandsFor(dir)[0]).toBe("yarn install --frozen-lockfile");

      writeFileSync(join(dir, "yarn.lock"), "__metadata:\n  version: 8\n");
      expect(installCommandsFor(dir)[0]).toBe("yarn install --immutable");

      rmSync(join(dir, "yarn.lock"));
      writeFileSync(join(dir, "package-lock.json"), "{}");
      expect(installCommandsFor(dir)[0]).toBe("npm ci");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts and gracefully clips long thread replies instead of failing a completed fix round", () => {
    const longReply = "Fixed the issue cleanly. ".repeat(220);
    const parsed = fixResultSchema.parse({
      status: "done",
      fixed: ["Resolved review thread"],
      threadReplies: [{ n: 1, action: "fixed", reply: longReply }],
    });
    expect(parsed.threadReplies[0]?.reply.length).toBeLessThanOrEqual(4000);
    expect(parsed.threadReplies[0]?.reply.endsWith("…")).toBe(true);
  });

  it("supports generic custom vault variables without hardcoded org/role keys and injects them into staging", () => {
    expect(VAULT_SPECS.some((s) => /TRANSLATOR/i.test(s.key))).toBe(false);
    setEnv({ FOREMAN_DB_KEY: "test-master-key-for-custom-vars" });
    setSecret("E2E_CUSTOM_ROLE_EMAIL", "buyer@example.com");
    try {
      const list = listSecretStatus();
      const custom = list.find((s) => s.key === "E2E_CUSTOM_ROLE_EMAIL");
      expect(custom?.group).toBe("custom");
      expect(custom?.source).toBe("vault");

      const built = buildStagingEnv("https://staging.example.com");
      expect(built.env.E2E_CUSTOM_ROLE_EMAIL).toBe("buyer@example.com");

      setSecret("BILLING_API_TOKEN", "billing-token-value");
      const unlisted = buildStagingEnv(null);
      expect([unlisted.env.BILLING_API_TOKEN, unlisted.serverEnv.BILLING_API_TOKEN]).toEqual([undefined, undefined]);
      const listed = buildStagingEnv(null, ["BILLING_API_TOKEN"]);
      expect([listed.env.BILLING_API_TOKEN, listed.serverEnv.BILLING_API_TOKEN]).toEqual(["billing-token-value", "billing-token-value"]);
      expect(() => setSecret("PATH", "/tmp")).toThrow();
      expect(() => setSecret("bad-key", "x")).toThrow();
    } finally {
      deleteSecret("E2E_CUSTOM_ROLE_EMAIL");
      deleteSecret("BILLING_API_TOKEN");
    }
  });

  it("allows manually resolving or updating non-running run statuses without touching active runs", () => {
    const now = new Date().toISOString();
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, 'ticket', 'ENG-3133', 'Acme-Inc/shop-core', null, 'o', 1, ?, ?, 'failed', 0.37, 'out of scope', '', null)",
      )
      .run("e535cc07", now, now);
    const resolved = setRunStatus("e535cc07", "done");
    expect(resolved?.status).toBe("done");
    expect(resolved?.detail).toBe("out of scope");

    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, 'ticket', 'ENG-3134', 'Acme-Inc/shop-core', null, 'o', 1, ?, null, 'running', 0, '', '', null)",
      )
      .run("aa313400", now);
    const stillRunning = setRunStatus("aa313400", "done");
    expect(stillRunning?.status).toBe("running");
  });

  it("renders rich branded HTML and plain-text Foreman emails with escaped content and run telemetry", () => {
    expect(formatSenderAddress("bot@example.com")).toBe("Foreman <bot@example.com>");
    expect(formatSenderAddress("Foreman Bot <bot@example.com>")).toBe("Foreman Bot <bot@example.com>");

    const rendered = renderEmail(
      {
        kind: "ready",
        ticket: "ENG-2922",
        ticketId: "t-1",
        title: "Fix <mic> silence hallucination",
        url: "https://github.com/Acme-Inc/shop-stream/pull/185",
        detail: "CI checks passed and all review threads are resolved.",
      },
      {
        repo: "shop-stream, shop_web_app",
        runId: "67d1a8bf",
        costUsd: 4.53,
        durationText: "10m 44s",
        models: ["opus", "sonnet"],
        prUrls: ["https://github.com/Acme-Inc/shop-stream/pull/185", "https://github.com/Acme-Inc/shop_web_app/pull/1376"],
        linearUrl: "https://linear.app/acme/issue/ENG-2922",
        linearStatus: "In QA Review",
        assignee: "Alex Doe",
        labels: ["Shop Web"],
        dashboardUrl: "http://127.0.0.1:4318/#run=67d1a8bf",
      },
    );
    expect(rendered.subject).toContain("[Foreman · Ready] ENG-2922");
    expect(rendered.html).toContain("Fix &lt;mic&gt; silence hallucination");
    expect(rendered.html).toContain("$4.53");
    expect(rendered.html).toContain("shop-stream #185");
    expect(rendered.html).toContain("shop_web_app #1376");
    expect(rendered.html).toContain("Open Foreman");
    expect(rendered.html).toContain("View in Linear");
    expect(rendered.text).toContain("Repository: shop-stream, shop_web_app");
  });

  it("enables all 6 notification triggers by default, persists toggles, and suppresses disabled notices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-notify-events-"));
    try {
      const rulesPath = join(dir, "worker.rules.yml");
      copyFileSync(resolve("test/fixtures/worker.rules.yml"), rulesPath);

      const initial = readOutboundSettings(rulesPath);
      expect(initial.notifyEvents).toEqual({
        opened: true,
        ready: true,
        question: true,
        failed: true,
        needsHelp: true,
        halted: true,
      });

      const saved = saveOutboundSettings(
        rulesPath,
        {
          githubPrComment: initial.githubPrComment,
          githubReviewReply: initial.githubReviewReply,
          linearComment: initial.linearComment,
          linearQuestion: initial.linearQuestion,
          linearStaging: initial.linearStaging,
          linearStatus: initial.linearStatus,
          slackNotify: initial.slackNotify,
          notifyEvents: { ...initial.notifyEvents, opened: false, needsHelp: false },
        },
        initial.hash,
      );
      expect(saved.notifyEvents.opened).toBe(false);
      expect(saved.notifyEvents.needsHelp).toBe(false);
      expect(saved.notifyEvents.ready).toBe(true);
      expect(readOutboundSettings(rulesPath).notifyEvents).toEqual(saved.notifyEvents);

      expect(isNoticeEnabled(saved.notifyEvents, "opened")).toBe(false);
      expect(isNoticeEnabled(saved.notifyEvents, "ready")).toBe(true);
      expect(isNoticeEnabled(saved.notifyEvents, "question")).toBe(true);
      expect(isNoticeEnabled(saved.notifyEvents, "failed")).toBe(true);
      expect(isNoticeEnabled(saved.notifyEvents, "halted")).toBe(true);
      for (const kind of ["fix-cap-reached", "cost-cap-reached", "no-review", "left-open"] as const) {
        expect(isNoticeEnabled(saved.notifyEvents, kind)).toBe(false);
      }

      const sent: string[] = [];
      const fakeTracker = {} as Context["tracker"];
      const notifier = new Notify([], fakeTracker, saved.notifyEvents);
      (notifier as unknown as { notifiers: Array<{ name: string; send: (n: { kind: string }) => Promise<void> }> }).notifiers = [
        { name: "fake", send: async (n) => { sent.push(n.kind); } },
      ];
      await notifier.send({ kind: "opened", ticket: "ENG-1", ticketId: "t1", title: "Opened", url: "", detail: "" });
      await notifier.send({ kind: "fix-cap-reached", ticket: "ENG-1", ticketId: "t1", title: "Cap", url: "", detail: "" });
      await notifier.send({ kind: "ready", ticket: "ENG-1", ticketId: "t1", title: "Ready", url: "", detail: "" });
      await notifier.send({ kind: "halted", ticket: "ENG-1", ticketId: "t1", title: "Halted", url: "", detail: "" });
      expect(sent).toEqual(["ready", "halted"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats follow-up rework PR bodies for merged tickets and keeps prior merged PR links when promoting back to review", () => {
    const body = reworkPrBody(
      {
        id: "t-3037",
        identifier: "ENG-3037",
        title: "Product search ranking",
        description: "",
        status: "Ready for Deployment",
        assigneeId: null,
        owner: null,
        labels: [],
        estimate: 2,
        url: "https://linear.app/acme/issue/ENG-3037",
      },
      "don't run ranking on 1000, run on the page you got",
      {
        status: "done",
        blockedReason: null,
        notNeededReason: null,
        targetRepos: [],
        reply: "Moved ranking to the fetched page only.",
        changes: ["Rank only the current page instead of fetching 1000 rows"],
        tests: ["npm test"],
      },
      "https://github.com/Acme-Inc/shop-core/pull/486",
    );
    expect(body).toContain("Follow-up to: https://github.com/Acme-Inc/shop-core/pull/486");
    expect(body).toContain("<!-- foreman task=ENG-3037 -->");

    const now = new Date().toISOString();
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, 'ticket', 'ENG-3037', 'Acme-Inc/shop-core', ?, 'o', 1, ?, ?, 'done', 1.5, '1 PR merged', '', null)",
      )
      .run("4391637b", "https://github.com/Acme-Inc/shop-core/pull/486", now, now);
    const combined = "https://github.com/Acme-Inc/shop-core/pull/486 https://github.com/Acme-Inc/shop-core/pull/510";
    promoteRunToReview("4391637b", combined, "Follow-up PR opened (rework)", "Acme-Inc/shop-core");
    const row = db().prepare("select status, pr, detail from runs where id = ?").get("4391637b") as { status: string; pr: string; detail: string };
    expect(row.status).toBe("review");
    expect(row.pr).toBe(combined);
    expect(row.detail).toBe("Follow-up PR opened (rework)");
  });

  it("separates non-blocking suggestions/nits from blockers and keeps PR ready while surfacing notes", () => {
    const baseThread = {
      id: "t1",
      path: "src/a.ts",
      line: 35,
      author: "github-actions",
      lastAuthor: "github-actions",
      firstIsBot: true,
      lastIsBot: true,
      createdAt: "2026-12-16T09:00:00.000Z",
      lastAt: "2026-12-16T09:00:00.000Z",
      url: "https://github.com/Acme-Inc/shop-core/pull/491#discussion_r1",
      isOutdated: false,
    };
    const threads = [
      { ...baseThread, id: "t1", body: "Suggestion: normalize bracketed uuid before lookup.", lastBody: "Suggestion: normalize bracketed uuid before lookup." },
      { ...baseThread, id: "t2", author: "coderabbitai", body: "**Optional:** could extract helper.", lastBody: "**Optional:** could extract helper." },
      { ...baseThread, id: "t3", author: "reviewer", lastAuthor: "reviewer", firstIsBot: false, lastIsBot: false, body: "Non-blocking: rename variable later.", lastBody: "Non-blocking: rename variable later." },
      { ...baseThread, id: "t4", body: "Bug: this throws on null input.", lastBody: "Bug: this throws on null input." },
    ];
    const { blocking, nonBlocking } = splitThreads(threads, true);
    expect(blocking.map((t) => t.id)).toEqual(["t4"]);
    expect(nonBlocking.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);

    const snap = { threads: [], comments: [], failed: [], ciPending: false };
    const details = factDetails(snap, [], nonBlocking);
    const status = openStatus("https://github.com/Acme-Inc/shop-core/pull/491", "Acme-Inc/shop-core", "ENG-2852", {
      threads: 0,
      failed: [],
      ciPending: false,
      reviewedHead: true,
      reviewers: ["coderabbitai"],
      bots: new Set(["coderabbitai"]),
      pull: { id: "p1", state: "OPEN", draft: false, mergeState: "CLEAN", reviewDecision: "", changesBy: [] },
      details,
    });
    expect(status.ready).toBe(true);
    expect(status.left).toEqual([]);
    expect(status.nonBlocking).toHaveLength(3);
    expect(status.nonBlocking?.[0]?.title).toBe("src/a.ts:35");
  });

  it("tracks top-level fix runs and lists stale open PR statuses so merged PRs never stay frozen", () => {
    const now = new Date().toISOString();
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, ?, ?, ?, ?, 'o', 1, ?, ?, ?, 0.43, '', '', ?)",
      )
      .run("fcedc835", "fix", "ENG-2913", "Acme-Inc/shop-core", "https://github.com/Acme-Inc/shop-core/pull/488", now, now, "done", null);
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, ?, ?, ?, ?, 'o', 1, ?, ?, ?, 0.2, '', '', ?)",
      )
      .run("child001", "fix", "ENG-2913", "Acme-Inc/shop-core", "https://github.com/Acme-Inc/shop-core/pull/488", now, now, "done", "parent01");

    const tracked = runsTrackingPrs().map((r) => r.id);
    expect(tracked).toContain("fcedc835");
    expect(tracked).not.toContain("child001");

    savePrStatus({
      pr: "https://github.com/Acme-Inc/shop-core/pull/488",
      repo: "Acme-Inc/shop-core",
      ticket: "ENG-2913",
      at: now,
      state: "open",
      ready: false,
      left: [{ who: "you", text: "GitHub still blocks the merge (blocked)" }],
    });
    savePrStatus({
      pr: "https://github.com/Acme-Inc/shop-core/pull/489",
      repo: "Acme-Inc/shop-core",
      ticket: "ENG-2914",
      at: now,
      state: "merged",
      ready: false,
      left: [],
    });
    const open = openPrStatuses().map((p) => p.pr);
    expect(open).toContain("https://github.com/Acme-Inc/shop-core/pull/488");
    expect(open).not.toContain("https://github.com/Acme-Inc/shop-core/pull/489");
  });

  it("requires staging screenshots even when an existing spec runs and auto-discovers unlisted PNGs", () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-shots-"));
    try {
      const prompt = stagingVerifyPrompt({
        ticket: {
          id: "t1",
          identifier: "ENG-3100",
          title: "Footer spinner while codes load",
          description: "Show footer spinner and tab spinners",
          status: "In Progress",
          assigneeId: null,
          owner: null,
          labels: [],
          estimate: 2,
          url: "",
        },
        phase: "before_merge",
        baseUrl: "http://127.0.0.1:4173",
        targetLabel: "local vite --mode staging",
        shotsDir: dir,
        resultPath: join(dir, "result.json"),
        hasAuthState: true,
      });
      expect(prompt).toContain("Focused screenshots for EVERY affected area are REQUIRED");
      expect(prompt).toContain("Visual self-check (MANDATORY)");
      expect(prompt).toContain("3px solid #f97316");

      writeFileSync(join(dir, "01-iframe-cart.png"), "png");
      writeFileSync(join(dir, "02-webapp-meds.png"), "png");
      writeFileSync(join(dir, "verify.mjs"), "console.log('ok')");
      const shots = collectValidShots(dir, [{ file: "01-iframe-cart.png", caption: "Iframe cart" }]);
      expect(shots).toEqual([
        { file: "01-iframe-cart.png", caption: "Iframe cart" },
        { file: "02-webapp-meds.png", caption: "02 webapp meds" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("promotes question runs to review and closes stale open questions when rework opens a PR", () => {
    const now = new Date().toISOString();
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, 'ticket', 'ENG-2488', 'Acme-Inc/shop_web_app, Acme-Inc/shop-core', null, 'o', 1, ?, ?, 'question', 2.18, 'asked question', '', null)",
      )
      .run("24a3a566", now, now);
    db()
      .prepare(
        "insert into runs (id, kind, ticket, repo, pr, owner, pid, started_at, ended_at, status, cost_usd, detail, reason, parent) values (?, 'chat', 'ENG-2488', 'Acme-Inc/shop_web_app', 'https://github.com/Acme-Inc/shop_web_app/pull/1399', 'o', 1, ?, ?, 'done', 1.17, 'opened PR #1399', '', ?)",
      )
      .run("cc248801", now, now, "24a3a566");
    db()
      .prepare(
        "insert into questions (id, ticket, ticket_id, run, kind, text, options, asked_at, status) values ('f096448b', 'ENG-2488', 't-2488', '24a3a566', 'clarify', 'What field?', '[]', ?, 'open')",
      )
      .run(now);

    expect(closeSupersededQuestionRuns()).toBeGreaterThanOrEqual(1);
    const parent = db().prepare("select status, pr from runs where id = '24a3a566'").get() as { status: string; pr: string };
    const q = db().prepare("select status, answer from questions where id = 'f096448b'").get() as { status: string; answer: string };
    expect(parent.status).toBe("review");
    expect(parent.pr).toBe("https://github.com/Acme-Inc/shop_web_app/pull/1399");
    expect(q.status).toBe("answered");
    expect(q.answer).toContain("Resolved via rework PR");
  });
});
