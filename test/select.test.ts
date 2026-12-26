import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import { select } from "../src/selector/select.js";
import { FixtureTracker } from "../src/tracker/fixture.js";
import type { Decision, Ticket } from "../src/types.js";
import { FakeTracker } from "./fakes.js";

const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
const rules = loadRules(resolve("test/fixtures/worker.rules.yml"));

async function run(): Promise<Map<string, Decision>> {
  const decisions = await select(new FixtureTracker(resolve("test/fixtures/tickets.json")), rules, config);
  return new Map(decisions.map((d) => [d.ticket.identifier, d]));
}

describe("select", () => {
  it("picks a ticket that passes every rule and routes it by label", async () => {
    const d = (await run()).get("ENG-1");
    expect(d).toMatchObject({ picked: true, repo: "shop-core" });
  });

  it("skips a ticket without the opt-in label", async () => {
    const d = (await run()).get("ENG-2");
    expect(d?.picked).toBe(false);
    expect(d?.reasons).toContain('missing label "foreman"');
  });

  it("skips a ticket that routes to two repos", async () => {
    const d = (await run()).get("ENG-3");
    expect(d?.picked).toBe(false);
    expect(d?.reasons.join()).toMatch(/several repos/);
  });

  it("skips a ticket that routes to an excluded repo", async () => {
    const d = (await run()).get("ENG-4");
    expect(d?.reasons.join()).toMatch(/excluded repo api_server/);
  });

  it("skips a ticket another orchestrator owns", async () => {
    const d = (await run()).get("ENG-5");
    expect(d?.reasons).toContain('has skip label "symphony-agent"');
  });

  it("lists every failing rule, not just the first", async () => {
    const d = (await run()).get("ENG-6");
    expect(d?.reasons).toEqual(
      expect.arrayContaining(["not assigned to you", "estimate 8 is over 3", "empty description"]),
    );
  });

  it("matches labels case-insensitively and caps picks per run", async () => {
    const d = (await run()).get("ENG-7");
    expect(d?.picked).toBe(false);
    expect(d?.reasons).toEqual(["over maxTicketsPerRun (1)"]);
  });

  it("explains a missing repo only when that is what stops the ticket", async () => {
    const base: Ticket = {
      id: "t-repo-1",
      identifier: "ENG-600",
      title: "Fix the button",
      description: "It does nothing.",
      status: "Todo",
      assigneeId: "me",
      labels: ["foreman"],
      estimate: 2,
      url: "https://linear.app/acme/issue/ENG-600",
    };
    const tickets = [base, { ...base, id: "t-repo-2", identifier: "ENG-601", labels: [] }];
    const reasonsWith = async (repos: typeof config.repos) => {
      const decisions = await select(new FakeTracker(tickets), rules, { ...config, repos });
      return decisions.map((d) => d.reasons.join());
    };
    const [labelled, blocked] = await reasonsWith(config.repos);
    expect(labelled).toContain(`add one of: ${config.repos[0]!.labels[0]}`);
    expect(blocked).toBe('missing label "foreman"');
    const [plain] = await reasonsWith(config.repos.map((r) => ({ ...r, labels: [] })));
    expect(plain).toContain("press Start run on the dashboard");
  });

  it("uses the only repo without asking a model, and says why the model chose none", async () => {
    const ticket: Ticket = {
      id: "t-only-1",
      identifier: "ENG-610",
      title: "Fix the button",
      description: "It does nothing.",
      status: "Todo",
      assigneeId: "me",
      labels: ["foreman"],
      estimate: 2,
      url: "https://linear.app/acme/issue/ENG-610",
    };
    const asked: string[][] = [];
    const picker = {
      picks: async (tickets: Ticket[]) => {
        asked.push(tickets.map((t) => t.identifier));
        return { "ENG-610": { repos: [], why: "Claude could not choose a repo (claude exited 1)", by: "none" as const } };
      },
    };
    const plain = config.repos.map((r) => ({ ...r, labels: [] }));
    const run = async (repos: typeof config.repos) => (await select(new FakeTracker([ticket]), rules, { ...config, repos }, picker))[0];
    expect(await run(plain.slice(0, 1))).toMatchObject({ picked: true, repo: plain[0]!.name });
    expect(asked).toEqual([]);
    const failed = await run(plain);
    expect(asked).toEqual([["ENG-610"]]);
    expect(failed).toMatchObject({ picked: false });
    expect(failed?.reasons[0]).toContain("claude exited 1");
  });

  it("auto-routes unlabelled eligible tickets via the AI repo picker without requiring explicit repo labels", async () => {
    const unlabelled: Ticket = {
      id: "t-auto-1",
      identifier: "ENG-500",
      title: "[Iframe] Fix cart footer count",
      description: "Count open items and coupons in the checkout review footer.",
      status: "Todo",
      assigneeId: "me",
      labels: ["foreman"],
      estimate: 2,
      url: "https://linear.app/acme/issue/ENG-500",
    };
    const skipped: Ticket = {
      ...unlabelled,
      id: "t-auto-2",
      identifier: "ENG-501",
      labels: [],
    };
    const seen: string[] = [];
    const picker = {
      picks: async (tickets: Ticket[]) => {
        seen.push(...tickets.map((t) => t.identifier));
        return { "ENG-500": { repos: ["shop_web_app"], why: "Iframe checkout UI lives in shop_web_app", by: "model" as const } };
      },
    };
    const decisions = await select(new FakeTracker([unlabelled, skipped]), rules, config, picker);
    expect(seen).toEqual(["ENG-500"]);
    const picked = decisions.find((d) => d.ticket.identifier === "ENG-500");
    expect(picked).toMatchObject({ picked: true, repo: "shop_web_app", repos: ["shop_web_app"] });
    expect(picked?.reasons[0]).toContain("routed automatically to shop_web_app");
  });
});
