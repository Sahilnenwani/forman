import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { previousBranch } from "../src/claim.js";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import { formatChecks, runDoctor, type DoctorDeps } from "../src/doctor.js";
import { systemPrompt, useBare } from "../src/engine/claude-code.js";
import { commandArgs, commandInput } from "../src/engine/command.js";
import type { EngineTask } from "../src/engine/engine.js";
import { isResultLine, readStreamResult } from "../src/engine/stream.js";
import { claimLine, claimRunId, readClaim } from "../src/markers.js";
import { missingSecrets } from "../src/notifier/registry.js";
import { checksSection } from "../src/pr-body.js";
import { claimState } from "../src/reconcile.js";
import { repoInstructions } from "../src/repo-instructions.js";
import { verify } from "../src/verify.js";

const task: EngineTask = {
  cwd: "/repo",
  outDir: "/out",
  prompt: "Do the ticket",
  guidelines: "House rules",
  repoInstructions: "# CLAUDE.md\nRepo rules",
  budgetUsd: 5,
  timeoutMs: 1000,
  stallMs: 1000,
};

describe("stream result", () => {
  it("reads the last result event and ignores other lines", () => {
    const stdout = [
      '{"type":"system","subtype":"init"}',
      "not json",
      '{"type":"assistant","message":{}}',
      '{"duration_api_ms":830,"type":"result","subtype":"success","is_error":false,"result":"OK","num_turns":1,"total_cost_usd":0.0038}',
      "",
    ].join("\n");
    expect(readStreamResult(stdout)).toEqual({ result: "OK", isError: false, costUsd: 0.0038, subtype: "success", turns: 1 });
  });

  it("returns null when the run never finished", () => {
    expect(readStreamResult('{"type":"system"}\n')).toBeNull();
    expect(isResultLine('{"type":"result","result":"OK"}')).toBe(true);
    expect(isResultLine('{"type":"user","text":"{\\"type\\":\\"result\\"}"}')).toBe(false);
  });

  it("reports an error result", () => {
    const res = readStreamResult('{"type":"result","subtype":"error_max_budget_usd","is_error":true,"total_cost_usd":5.1}');
    expect(res?.isError).toBe(true);
    expect(res?.subtype).toBe("error_max_budget_usd");
  });
});

describe("claude code bare mode", () => {
  it("uses bare only with an API key in auto mode", () => {
    expect(useBare("auto", { ANTHROPIC_API_KEY: "k" })).toBe(true);
    expect(useBare("auto", {})).toBe(false);
    expect(useBare("always", {})).toBe(true);
    expect(useBare("never", { ANTHROPIC_API_KEY: "k" })).toBe(false);
  });

  it("adds repo instructions to the system prompt only in bare mode", () => {
    expect(systemPrompt(task, true)).toBe("# CLAUDE.md\nRepo rules\n\nHouse rules");
    expect(systemPrompt(task, false)).toBe("House rules");
  });

  it("adds repo instructions when the agent runs from the root of several repos", () => {
    expect(systemPrompt({ ...task, repoDirs: ["/w/a", "/w/b"] }, false)).toBe("# CLAUDE.md\nRepo rules\n\nHouse rules");
    expect(systemPrompt({ ...task, repoDirs: ["/w/a"] }, false)).toBe("House rules");
  });
});

describe("command engine", () => {
  it("fills only the out dir and keeps the prompt off the command line", () => {
    expect(commandArgs(["codex", "exec", "{prompt}", "--out={outDir}"], "/out")).toEqual(["codex", "exec", "{prompt}", "--out=/out"]);
  });

  it("sends repo rules, guidelines and the prompt on stdin", () => {
    expect(commandInput(task)).toBe("# CLAUDE.md\nRepo rules\n\nHouse rules\n\nDo the ticket");
    expect(commandInput({ ...task, repoInstructions: "", guidelines: "" })).toBe("Do the ticket");
  });
});

describe("notifier secrets", () => {
  it("lists the missing secrets and rejects unknown notifiers", () => {
    expect(missingSecrets("slack", {})).toEqual(["SLACK_WEBHOOK_URL"]);
    expect(missingSecrets("slack", { SLACK_WEBHOOK_URL: "u" })).toEqual([]);
    expect(missingSecrets("email", { SMTP_URL: "s" })).toEqual(["EMAIL_FROM", "EMAIL_TO"]);
    expect(() => missingSecrets("pager", {})).toThrow(/Unknown notifier/);
  });
});

describe("repo instructions", () => {
  it("reads CLAUDE.md and AGENTS.md when present", () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-ri-"));
    expect(repoInstructions(dir)).toBe("");
    writeFileSync(join(dir, "AGENTS.md"), "Use pnpm\n");
    expect(repoInstructions(dir)).toBe("# AGENTS.md\nUse pnpm");
  });
});

describe("verify", () => {
  it("reports failing commands with their output and hides secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tw-verify-"));
    process.env.GITHUB_TOKEN = "secret-token";
    const report = await verify(["true", "echo boom-${GITHUB_TOKEN:-none}; exit 3"], dir, 10_000);
    delete process.env.GITHUB_TOKEN;
    expect(report.commands).toHaveLength(2);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.output).toContain("boom-none");
  });

  it("kills the whole command chain when it runs past its time limit", async () => {
    const started = Date.now();
    const report = await verify(["sleep 30; true"], tmpdir(), 200);
    expect(report.failures).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("fails a command that runs past its time limit", async () => {
    const report = await verify(["sleep 5"], tmpdir(), 200);
    expect(report.failures).toHaveLength(1);
  });

  it("leaves the checks section out when nothing ran, and marks failing checks as a draft", () => {
    expect(checksSection({ commands: [], failures: [] })).toBe("");
    expect(checksSection({ commands: ["npm test"], failures: [{ command: "npm test", output: "x" }] })).toContain("This PR is a draft");
  });
});

describe("claim markers", () => {
  const fields = { owner: "build box", repo: "Acme-Inc/shop-core", attempt: 2, heartbeat: "2026-11-29T10:00:00.000Z", branch: "fix/a-b" };

  it("keeps the first line readable and carries the lease fields", () => {
    const body = claimLine("ab12cd34", fields);
    expect(claimRunId(body)).toBe("ab12cd34");
    expect(readClaim(body)).toEqual({ claim: "ab12cd34", owner: "build-box", repo: "Acme-Inc/shop-core", attempt: "2", heartbeat: "2026-11-29T10:00:00.000Z", branch: "fix/a-b" });
  });

  it("writes the fields as visible text, not an HTML comment Linear may drop", () => {
    const body = claimLine("ab12cd34", fields);
    expect(body).not.toContain("<!--");
    expect(body.split("\n").at(-1)).toBe("`foreman claim=ab12cd34 owner=build-box repo=Acme-Inc/shop-core attempt=2 heartbeat=2026-11-29T10:00:00.000Z branch=fix/a-b`");
  });

  it("reads fields only from a real claim comment", () => {
    expect(readClaim("Please look. `foreman claim=x repo=Acme-Inc/shop-core branch=dev`")).toBeNull();
    expect(readClaim("foreman: claimed (run ab12cd34)")).toBeNull();
  });

  it("takes the freshest heartbeat and counts every claim", () => {
    const old = { id: "1", createdAt: "2026-11-29T09:00:00Z", body: claimLine("r1", { ...fields, heartbeat: "2026-11-29T09:00:00Z" }) };
    const fresh = { id: "2", createdAt: "2026-11-29T09:30:00Z", body: claimLine("r2", { ...fields, heartbeat: "2026-11-29T10:00:00Z" }) };
    expect(claimState([old, fresh])).toEqual({ last: fresh, repo: "Acme-Inc/shop-core", heartbeatMs: Date.parse("2026-11-29T10:00:00Z"), attempts: 2 });
  });

  it("reuses the last branch even when a later claim lost the race", () => {
    const crashed = { id: "1", createdAt: "2026-11-29T09:00:00Z", body: claimLine("r1", fields) };
    const lost = { id: "2", createdAt: "2026-11-29T09:01:00Z", body: claimLine("r2", { ...fields, branch: null }) };
    const other = { id: "3", createdAt: "2026-11-29T09:02:00Z", body: claimLine("r3", { ...fields, repo: "Acme-Inc/other", branch: "fix/x" }) };
    expect(previousBranch([crashed, lost, other], "Acme-Inc/shop-core")).toBe("fix/a-b");
    expect(previousBranch([lost], "Acme-Inc/shop-core")).toBeNull();
  });

  it("ignores a ticket whose last worker comment is not a claim", () => {
    const claimed = { id: "1", createdAt: "2026-11-29T09:00:00Z", body: claimLine("r1", fields) };
    const failed = { id: "2", createdAt: "2026-11-29T09:10:00Z", body: "foreman could not finish: x." };
    const human = { id: "3", createdAt: "2026-11-29T09:20:00Z", body: "I will take this one" };
    expect(claimState([claimed, failed, human])).toBeNull();
    expect(claimState([claimed, human])).not.toBeNull();
  });
});

function doctorDeps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));
  return {
    rules: { ...rules, confirmed: true, notifiers: ["slack"], engine: "claude-code" },
    config: loadWorkerConfig(resolve("test/fixtures/worker.config.yml")),
    env: { LINEAR_API_KEY: "l", GITHUB_TOKEN: "g", SLACK_WEBHOOK_URL: "s" },
    catalog: async () => ({
      statuses: ["Todo", "In Progress", "In PR Review"],
      labels: ["foreman", "ShopCore", "Frontend", "Web Dev", "ApiServer", "WalletBackend", "WalletFrontend"],
    }),
    canPush: async () => true,
    canReadChecks: async () => true,
    cliVersion: async () => "2.1.358 (Claude Code)\n",
    claudeLogin: async () => ({ state: "in", method: "claude.ai" }),
    ...over,
  };
}

describe("doctor", () => {
  it("passes when everything is in place", async () => {
    const checks = await runDoctor(doctorDeps());
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.find((c) => c.name === "engine claude-code")?.detail).toBe("2.1.358 (Claude Code)");
  });

  it("checks the reviewer only when cross review is on", async () => {
    const base = doctorDeps();
    expect((await runDoctor(base)).some((c) => c.name.startsWith("reviewer"))).toBe(false);
    const rules = { ...base.rules, crossReview: { ...base.rules.crossReview, enabled: true } };
    const on = await runDoctor(doctorDeps({ rules, cliVersion: async (bin) => (bin === "agy" ? "1.6.0\n" : "2.1.358 (Claude Code)\n") }));
    expect(on.find((c) => c.name === "reviewer agy")).toMatchObject({ ok: true, detail: "1.6.0, uses your agy login" });
    const missing = await runDoctor(doctorDeps({ rules, cliVersion: async (bin) => {
      if (bin === "agy") throw new Error("not found");
      return "2.1.358 (Claude Code)\n";
    } }));
    expect(missing.find((c) => c.name === "reviewer agy")).toMatchObject({ ok: false, detail: "agy did not run: not found" });
    const gemini = { ...rules, crossReview: { ...rules.crossReview, reviewer: "gemini" as const } };
    const old = await runDoctor(doctorDeps({ rules: gemini, cliVersion: async (bin) => (bin === "gemini" ? "0.9.0\n" : "2.1.358 (Claude Code)\n") }));
    expect(old.find((c) => c.name === "reviewer gemini")).toMatchObject({ ok: true, detail: "0.9.0, no GEMINI_API_KEY, uses your gemini login" });
  });

  it("names each problem it finds", async () => {
    const checks = await runDoctor(
      doctorDeps({
        env: { LINEAR_API_KEY: "l", GITHUB_TOKEN: "g" },
        catalog: async () => ({ statuses: ["Todo"], labels: [] }),
        canPush: async (repo) => repo !== "Acme-Inc/shop-core",
        cliVersion: async () => {
          throw new Error("not found");
        },
      }),
    );
    const failing = Object.fromEntries(checks.filter((c) => !c.ok).map((c) => [c.name, c.detail]));
    expect(failing["linear statuses"]).toContain("In Progress");
    expect(failing["linear labels"]).toContain("foreman");
    expect(failing["github Acme-Inc/shop-core"]).toContain("cannot push");
    expect(failing["engine claude-code"]).toContain("not found");
    expect(failing["notify slack"]).toContain("SLACK_WEBHOOK_URL");
  });

  it("asks for missing keys once and skips the checks that need them", async () => {
    const checks = await runDoctor(doctorDeps({ env: { SLACK_WEBHOOK_URL: "s" } }));
    const failing = checks.filter((c) => !c.ok);
    expect(failing.map((c) => c.name)).toEqual(["LINEAR_API_KEY", "GITHUB_TOKEN"]);
    expect(failing[0]?.fix).toContain("npm run setup");
    expect(checks.some((c) => c.name.startsWith("linear") || c.name.startsWith("github"))).toBe(false);
  });

  it("says how to fix every problem", async () => {
    const base = doctorDeps();
    const broken = await runDoctor(
      doctorDeps({
        rules: { ...base.rules, confirmed: false },
        env: { LINEAR_API_KEY: "l", GITHUB_TOKEN: "g" },
        catalog: async () => ({ statuses: [], labels: [] }),
        canPush: async () => false,
        cliVersion: async () => {
          throw new Error("not found");
        },
        claudeLogin: async () => ({ state: "out", method: "" }),
      }),
    );
    const failing = broken.filter((c) => !c.ok);
    expect(failing.map((c) => c.name)).toEqual(expect.arrayContaining(["pick rules", "linear statuses", "linear labels", "engine claude-code", "claude auth", "notify slack"]));
    expect(failing.filter((c) => !c.fix)).toEqual([]);
  });

  it("notes a token that cannot read CI checks without failing", async () => {
    const checks = await runDoctor(doctorDeps({ canReadChecks: async (repo) => repo !== "Acme-Inc/shop-core" }));
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    const blocked = checks.find((c) => c.name === "github Acme-Inc/shop-core");
    expect(blocked?.detail).toContain("cannot read CI checks");
    expect(formatChecks(checks)).toContain("note github Acme-Inc/shop-core");
  });

  it("catches no repos and the example repo", async () => {
    const base = doctorDeps();
    const none = await runDoctor(doctorDeps({ config: { ...base.config, repos: [] } }));
    expect(none.find((c) => c.name === "repos")).toMatchObject({ ok: false, detail: "no repos yet" });
    const example = { ...base.config.repos[0]!, name: "web", github: "your-org/web" };
    const shipped = await runDoctor(doctorDeps({ config: { ...base.config, repos: [example] } }));
    expect(shipped.find((c) => c.name === "github your-org/web")).toMatchObject({ ok: false, detail: "this is the example repo" });
  });

  it("accepts unconfirmed rules when auto pick was turned on", async () => {
    const base = doctorDeps();
    const rules = { ...base.rules, confirmed: false, schedule: { ...base.rules.schedule, autoPick: true } };
    expect((await runDoctor(doctorDeps({ rules }))).find((c) => c.name === "pick rules")?.ok).toBe(true);
  });

  it("in Docker mode wants a saved Claude token and not the program", async () => {
    const env = { LINEAR_API_KEY: "l", GITHUB_TOKEN: "g", SLACK_WEBHOOK_URL: "s", FOREMAN_RUN_IN: "docker" };
    const cliVersion = async () => {
      throw new Error("not found");
    };
    const without = await runDoctor(doctorDeps({ env, cliVersion }));
    expect(without.filter((c) => !c.ok).map((c) => c.name)).toEqual(["claude auth"]);
    expect(without.find((c) => c.name === "claude auth")?.fix).toContain("docker compose run --rm setup");
    const withToken = await runDoctor(doctorDeps({ env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: "t" }, cliVersion }));
    expect(withToken.filter((c) => !c.ok)).toEqual([]);
  });

  it("fails bare mode without an API key", async () => {
    const deps = doctorDeps();
    const engines = { ...deps.rules.engines, "claude-code": { ...deps.rules.engines["claude-code"]!, bare: "always" as const } };
    const checks = await runDoctor({ ...deps, rules: { ...deps.rules, engines } });
    expect(checks.find((c) => c.name === "claude auth")?.ok).toBe(false);
  });
});
