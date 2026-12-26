import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig, type Rules } from "../src/config.js";
import { OpenCode } from "../src/dashboard/open-code.js";
import type { Check } from "../src/doctor.js";
import { readableLine } from "../src/log.js";
import { readClaudeLogin } from "../src/onboarding/claude-login.js";
import { createSetupControl } from "../src/onboarding/control.js";
import { addressToOpen, planBeforeConfig, planBeforeWork, startsManually, type StartFacts } from "../src/onboarding/first-run.js";
import { setupStatus, type SetupFacts } from "../src/onboarding/status.js";
import { confirmRules } from "../src/rules-file.js";

const EXAMPLE_RULES = resolve("worker.rules.example.yml");
const EXAMPLE_CONFIG = resolve("worker.config.example.yml");

function rulesWith(confirmed: boolean, autoPick: boolean | null): Rules {
  const rules = loadRules(EXAMPLE_RULES);
  return { ...rules, confirmed, schedule: { ...rules.schedule, autoPick } };
}

function facts(over: Partial<StartFacts> = {}): StartFacts {
  return { command: "daemon", dashboard: true, manual: false, fixtures: false, hasConfig: true, terminal: true, ...over };
}

describe("starting Foreman for the first time", () => {
  it("runs setup in a terminal and says what to do without one", () => {
    expect(planBeforeConfig(facts({ hasConfig: false }))).toBe("setup");
    expect(planBeforeConfig(facts({ hasConfig: false, terminal: false }))).toBe("no-config");
    expect(planBeforeConfig(facts())).toBe("go");
  });

  it("shows the address that works on your computer", () => {
    const inside = "http://localhost:4317 (controls on)";
    const DASHBOARD_PUBLIC_URL = "http://127.0.0.1:4318";
    expect(addressToOpen(inside, { FOREMAN_RUN_IN: "docker", DASHBOARD_PUBLIC_URL })).toBe("http://127.0.0.1:4318 (controls on)");
    expect(addressToOpen(inside, { DASHBOARD_PUBLIC_URL })).toBe(inside);
    expect(addressToOpen(inside, { FOREMAN_RUN_IN: "docker" })).toBe(inside);
  });

  it("offers to finish setup once, then starts the dashboard anyway", () => {
    const rules = rulesWith(false, null);
    expect(planBeforeWork(facts(), rules, false)).toBe("ask");
    expect(planBeforeWork(facts(), rules, true)).toBe("go");
    expect(planBeforeWork(facts({ terminal: false }), rules, false)).toBe("go");
  });

  it("never picks tickets by unconfirmed rules when there is no dashboard", () => {
    const rules = rulesWith(false, null);
    for (const command of ["run-once", "daemon"]) {
      const start = facts({ command, dashboard: false });
      expect(planBeforeWork(start, rules, false)).toBe("setup");
      expect(planBeforeWork(start, rules, true)).toBe("not-confirmed");
      expect(planBeforeWork({ ...start, terminal: false }, rules, false)).toBe("not-confirmed");
    }
  });

  it("lets commands that pick nothing through", () => {
    const rules = rulesWith(false, null);
    for (const command of ["doctor", "dry-run", "dashboard"]) expect(planBeforeWork(facts({ command }), rules, false)).toBe("go");
  });

  it("starts by hand until the rules are confirmed", () => {
    expect(startsManually(rulesWith(false, null), false)).toBe(true);
    expect(startsManually(rulesWith(true, null), false)).toBe(false);
    expect(startsManually(rulesWith(true, null), true)).toBe(true);
    expect(startsManually(rulesWith(true, false), false)).toBe(true);
  });

  it("keeps an install that turned auto pick on running as it did", () => {
    const rules = rulesWith(false, true);
    expect(startsManually(rules, true)).toBe(false);
    expect(planBeforeWork(facts({ terminal: false }), rules, false)).toBe("go");
  });
});

describe("setup status", () => {
  const base = (): SetupFacts => ({ config: loadWorkerConfig(EXAMPLE_CONFIG), rules: rulesWith(false, null), hasKey: () => false, autoPick: false, runsInDocker: false, checks: null });

  it("has nothing done on a fresh clone, example repos included", () => {
    const status = setupStatus(base());
    expect(status.finished).toBe(false);
    expect(status.steps.map((s) => [s.id, s.done])).toEqual([["keys", false], ["repos", false], ["rules", false]]);
  });

  it("is finished with keys, a real repo and accepted rules", () => {
    const { config } = base();
    const repos = [{ ...config.repos[0]!, name: "shop", github: "acme/shop" }];
    const ready = { ...base(), config: { ...config, repos }, hasKey: () => true };
    expect(setupStatus({ ...ready, rules: rulesWith(true, false) }).finished).toBe(true);
    expect(setupStatus({ ...ready, rules: rulesWith(false, true) }).finished).toBe(true);
    expect(setupStatus({ ...ready, rules: rulesWith(false, false) }).finished).toBe(false);
  });
});

describe("setup control", () => {
  function control(path: string, checks: () => Promise<Check[]>) {
    const confirmed: boolean[] = [];
    const setup = createSetupControl({
      config: () => loadWorkerConfig(EXAMPLE_CONFIG),
      rules: () => loadRules(path),
      hasKey: () => true,
      autoPick: (rules) => !startsManually(rules, false),
      runsInDocker: false,
      checks,
      saveConfirmed: (autoPick) => confirmRules(path, autoPick),
      onConfirmed: () => confirmed.push(true),
    });
    return { setup, confirmed };
  }

  function rulesCopy(): string {
    const path = join(mkdtempSync(join(tmpdir(), "foreman-rules-")), "worker.rules.yml");
    writeFileSync(path, readFileSync(EXAMPLE_RULES, "utf8"));
    return path;
  }

  it("confirms the rules in the file and keeps its comments", () => {
    const path = rulesCopy();
    const { setup, confirmed } = control(path, async () => []);
    expect(setup.status().autoPick).toBe(false);
    const after = setup.confirm(false);
    expect(after.steps.find((s) => s.id === "rules")?.done).toBe(true);
    expect(after.autoPick).toBe(false);
    expect(confirmed).toEqual([true]);
    expect(loadRules(path)).toMatchObject({ confirmed: true, schedule: { autoPick: false } });
    const comments = (text: string) => text.split("\n").filter((l) => l.trim().startsWith("#"));
    expect(comments(readFileSync(path, "utf8"))).toEqual(comments(readFileSync(EXAMPLE_RULES, "utf8")));
    expect(setup.confirm(true).autoPick).toBe(true);
  });

  it("drops the last report when a setting changes", async () => {
    const { setup } = control(rulesCopy(), async () => [{ name: "LINEAR_API_KEY", ok: false, detail: "not set" }]);
    expect((await setup.check()).checks?.results).toHaveLength(1);
    setup.forgetChecks();
    expect(setup.status().checks).toBeNull();
    await setup.check();
    expect(setup.confirm(false).checks).toBeNull();
  });

  it("runs one check at a time and keeps the last report", async () => {
    let runs = 0;
    const { setup } = control(rulesCopy(), async () => {
      runs += 1;
      return [{ name: "engine", ok: true, detail: "here" }];
    });
    expect(setup.status().checks).toBeNull();
    const [first] = await Promise.all([setup.check(), setup.check()]);
    expect(runs).toBe(1);
    expect(first.checks?.results).toHaveLength(1);
    expect(setup.status().checks?.at).toBe(first.checks?.at);
  });
});

describe("one-time dashboard link", () => {
  it("works once and only while it is fresh", () => {
    const codes = new OpenCode();
    const code = codes.create(1_000);
    expect(codes.claim("nope", 1_001)).toBe(false);
    expect(codes.claim(code, 1_001)).toBe(true);
    expect(codes.claim(code, 1_002)).toBe(false);
    const late = codes.create(1_000);
    expect(codes.claim(late, 1_000 + 10 * 60_000 + 1)).toBe(false);
  });
});

describe("Claude login", () => {
  it("reads the answer of claude auth status", () => {
    expect(readClaudeLogin('{"loggedIn":true,"authMethod":"claude.ai"}')).toEqual({ state: "in", method: "claude.ai" });
    expect(readClaudeLogin('{"loggedIn":false,"authMethod":"none"}').state).toBe("out");
    expect(readClaudeLogin("unknown command").state).toBe("unknown");
    expect(readClaudeLogin("{}").state).toBe("unknown");
  });
});

describe("terminal log lines", () => {
  it("are short and skip empty fields", () => {
    const line = readableLine(JSON.stringify({ at: "2026-12-26T10:00:00.000Z", event: "select", run: null, picked: ["ENG-1"], seen: 3 }));
    expect(line).toMatch(/^\d\d:\d\d:\d\d {2}select {2}picked=\["ENG-1"\] {2}seen=3$/);
  });
});
