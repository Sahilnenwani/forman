import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Context } from "../src/context.js";
import { manualStart } from "../src/manual.js";
import { clearQueue, enqueueRun, listQueue } from "../src/queue-store.js";
import { saveRun } from "../src/runs.js";
import type { OrgRepo } from "../src/github/client.js";
import { writeAtomic } from "../src/state.js";
import type { Ticket } from "../src/types.js";
import { withSavedRepos, type RepoChoice } from "../src/repo-catalog.js";
import { FakeGitHub, FakeTracker } from "./fakes.js";

const unlabelled: Ticket = {
  id: "t1", identifier: "ENG-10", title: "Too big for an auto pick", description: "",
  status: "Todo", assigneeId: "someone-else", labels: ["On Hold"], estimate: 8, url: "https://linear/ENG-10",
};
const labelled: Ticket = { ...unlabelled, id: "t2", identifier: "ENG-11", labels: ["ShopCore"] };

function orgRepo(name: string, canPush = true, archived = false): OrgRepo {
  return { name, github: `Acme-Inc/${name}`, canPush, archived, description: `${name} repo` };
}

function context(orgs: OrgRepo[] = []): Context {
  const github = new FakeGitHub();
  github.orgs = orgs;
  return {
    config: loadWorkerConfig(resolve("test/fixtures/worker.config.yml")),
    rules: loadRules(resolve("test/fixtures/worker.rules.yml")),
    tracker: new FakeTracker([unlabelled, labelled]),
    github,
    runId: "run1",
  } as unknown as Context;
}

describe("manual start", () => {
  it("lists every ticket as startable, whatever the pick rules say", async () => {
    const ctx = context();
    const list = await manualStart(() => ctx).list();
    expect(list.map((c) => [c.ticket, c.startable, c.reasons])).toEqual([
      ["ENG-10", true, []],
      ["ENG-11", true, []],
    ]);
    expect(list[0]).toMatchObject({ status: "Todo", labels: ["On Hold"], estimate: 8 });
  });

  it("offers the config repos, then the GitHub repos it can push to", async () => {
    const ctx = context([orgRepo("shop_mobile_app"), orgRepo("shop-core"), orgRepo("read-only", false), orgRepo("old-one", true, true), orgRepo("api_server"), orgRepo("shop-wallet")]);
    const { repos, note } = await manualStart(() => ctx).repos();
    expect(note).toBe("");
    expect(repos.filter((r) => r.source === "config").map((r) => r.name)).toEqual(ctx.config.repos.map((r) => r.name));
    expect(repos.filter((r) => r.source === "github")).toEqual([{ name: "shop_mobile_app", github: "Acme-Inc/shop_mobile_app", source: "github", description: "shop_mobile_app repo" }]);
    expect(repos.find((r) => r.name === "shop-core")?.description).toContain("backend");
  });

  it("keeps the config repos when GitHub cannot be listed", async () => {
    const ctx = context();
    ctx.github.orgRepos = async () => {
      throw new Error("GitHub is down");
    };
    const { repos, note } = await manualStart(() => ctx).repos();
    expect(repos.map((r) => r.name)).toEqual(ctx.config.repos.map((r) => r.name));
    expect(note).toContain("GitHub is down");
  });

  it("only adds saved repos that are still allowed", () => {
    const config = loadWorkerConfig(resolve("test/fixtures/worker.config.yml"));
    writeAtomic("manual-repos.json", JSON.stringify([
      { name: "shop_mobile_app", github: "Acme-Inc/shop_mobile_app" },
      { name: "api_server", github: "Acme-Inc/api_server" },
      { name: "elsewhere", github: "other-org/elsewhere" },
      { name: "shop-core", github: "Acme-Inc/shop-core" },
    ]));
    const merged = withSavedRepos(config);
    expect(merged.repos.map((r) => r.name)).toEqual([...config.repos.map((r) => r.name), "shop_mobile_app"]);
    expect(merged.repos.at(-1)).toMatchObject({ github: "Acme-Inc/shop_mobile_app", labels: [], verify: [] });
    expect(withSavedRepos(merged).repos).toHaveLength(merged.repos.length);
  });

  it("needs at least one repo, refuses an unknown one and saves nothing when one is refused", async () => {
    const manual = manualStart(context);
    await expect(manual.start("ENG-10", [])).rejects.toThrow("pick at least one repo");
    await expect(manual.start("ENG-10", [" "])).rejects.toThrow("pick at least one repo");
    await expect(manual.start("ENG-10", ["a", "b", "c", "d", "e", "f"])).rejects.toThrow("at most 5");
    await expect(manual.start("ENG-10", ["shop-core", "not-a-repo"])).rejects.toThrow("repo not-a-repo is not one Foreman can push to");
    await expect(manualStart(() => context([orgRepo("shop_mobile_app"), orgRepo("api_server")])).start("ENG-10", ["shop_mobile_app", "api_server"])).rejects.toThrow("not one Foreman can push to");
    await expect(manualStart(() => context([orgRepo("read-only", false), orgRepo("api_server")])).start("ENG-10", ["read-only"])).rejects.toThrow("not one Foreman can push to");
    await expect(manualStart(() => context([orgRepo("api_server")])).start("ENG-10", ["api_server"])).rejects.toThrow("not one Foreman can push to");
    expect(withSavedRepos(loadWorkerConfig(resolve("test/fixtures/worker.config.yml"))).repos.map((r) => r.name)).not.toContain("shop_mobile_app");
    expect(withSavedRepos(loadWorkerConfig(resolve("test/fixtures/worker.config.yml"))).repos.map((r) => r.name)).not.toContain("api_server");
  });

  it("picks repos for the listed tickets from the repos Foreman can push to", async () => {
    const ctx = context([orgRepo("shop_mobile_app")]);
    const seen: { tickets: string[]; repos: string[] }[] = [];
    const picker = {
      picks: async (tickets: Ticket[], choices: RepoChoice[]) => {
        seen.push({ tickets: tickets.map((t) => t.identifier), repos: choices.map((c) => c.name) });
        return { "ENG-10": { repos: ["shop_mobile_app"], why: "App work", by: "model" as const } };
      },
    };
    const manual = manualStart(() => ctx, picker);
    await manual.list();
    expect(await manual.picks()).toEqual({ "ENG-10": { repos: ["shop_mobile_app"], why: "App work", by: "model" } });
    expect(seen[0]?.tickets).toEqual(["ENG-10", "ENG-11"]);
    expect(seen[0]?.repos).toContain("shop_mobile_app");
    expect(seen[0]?.repos).toContain("shop-core");
  });

  it("allows parallel runs up to maxConcurrentRuns, queues overflow, blocks duplicates, and cancels queued tickets", async () => {
    clearQueue();
    const t3: Ticket = { ...unlabelled, id: "t3", identifier: "ENG-12" };
    const t4: Ticket = { ...unlabelled, id: "t4", identifier: "ENG-13" };
    const ctx = context();
    ctx.rules = { ...ctx.rules, limits: { ...ctx.rules.limits, maxConcurrentRuns: 2 } };
    const pending: Array<() => void> = [];
    const tracker = new FakeTracker([unlabelled, labelled, t3, t4]);
    const origGet = tracker.getTicket.bind(tracker);
    tracker.getTicket = async (id: string) => {
      if (id === "ENG-10" || id === "ENG-11") {
        await new Promise<void>((res) => pending.push(res));
      }
      return origGet(id);
    };
    ctx.tracker = tracker;

    const manual = manualStart(() => ctx);
    const p1 = manual.start("ENG-10", ["shop-core"]);
    await expect(manual.start("ENG-10", ["shop-core"])).rejects.toThrow("ENG-10 is already running");

    const p2 = manual.start("ENG-11", ["shop-core"]);
    const q1 = await manual.start("ENG-12", ["shop-core"]);
    expect(q1).toEqual({ started: "ENG-12", repos: ["shop-core"], queued: true, position: 1 });
    await expect(manual.start("ENG-12", ["shop-core"])).rejects.toThrow("ENG-12 is already queued (#1)");

    const q2 = await manual.start("ENG-13", ["shop-core"]);
    expect(q2).toEqual({ started: "ENG-13", repos: ["shop-core"], queued: true, position: 2 });

    const listed = await manual.list();
    expect(listed.find((c) => c.ticket === "ENG-10")).toMatchObject({ startable: false, reasons: ["already running"] });
    expect(listed.find((c) => c.ticket === "ENG-12")).toMatchObject({ startable: false, reasons: ["queued (#1)"] });

    expect(manual.cancelQueued!("ENG-12")).toBe(true);
    expect(manual.queue!().map((q) => q.ticket)).toEqual(["ENG-13"]);

    for (const release of pending) release();
    await Promise.allSettled([p1, p2]);
    await new Promise((r) => setTimeout(r, 50));
    expect(manual.queue!()).toEqual([]);
  });

  it("keeps a queued ticket in the queue when Linear fails while starting it", async () => {
    clearQueue();
    const ctx = context();
    const tracker = new FakeTracker([unlabelled, labelled]);
    tracker.getTicket = async () => {
      throw new Error("linear down");
    };
    ctx.tracker = tracker;
    enqueueRun("ENG-10", ["shop-core"], "manual", "keep me");
    const manual = manualStart(() => ctx);
    await manual.drain!();
    expect(listQueue().map((q) => ({ ticket: q.ticket, repos: q.repos, notes: q.notes }))).toEqual([
      { ticket: "ENG-10", repos: ["shop-core"], notes: "keep me" },
    ]);
    clearQueue();
  });

  it("retries a failed run on the same repos and resets stuck In Progress tickets back to Todo", async () => {
    const stuck: Ticket = { ...unlabelled, id: "t-stuck", identifier: "ENG-99", status: "In Progress" };
    const ctx = context();
    const tracker = new FakeTracker([stuck]);
    const moved: string[] = [];
    const origSet = tracker.setStatus.bind(tracker);
    tracker.setStatus = async (id, team, status) => {
      moved.push(status);
      return origSet(id, team, status);
    };
    ctx.tracker = tracker;
    const now = new Date().toISOString();
    saveRun({
      id: "dead0001",
      kind: "ticket",
      ticket: "ENG-99",
      repo: "Acme-Inc/shop-core",
      pr: null,
      owner: "crashed-host",
      pid: 1,
      startedAt: now,
      endedAt: now,
      status: "failed",
      costUsd: 0,
      detail: "the worker process ended before this run finished",
      reason: "",
    });
    saveRun({
      id: "done0002",
      kind: "ticket",
      ticket: "ENG-99",
      repo: "Acme-Inc/shop-core",
      pr: null,
      owner: "host",
      pid: 1,
      startedAt: now,
      endedAt: now,
      status: "done",
      costUsd: 0.5,
      detail: "1 PR merged",
      reason: "",
    });

    const manual = manualStart(() => ctx);
    await expect(manual.retry!("done0002")).rejects.toThrow("only failed, stopped, or answered question runs can be resumed");

    const started = await manual.retry!("dead0001");
    expect(started).toEqual({ started: "ENG-99", repos: ["shop-core"] });
    expect(moved[0]).toBe("Todo");
  });

  it("attaches configured, read-only, and excluded reference repos to an existing run", async () => {
    const ctx = context([orgRepo("billing-service", false), orgRepo("catalog-api", true)]);
    const now = new Date().toISOString();
    saveRun({
      id: "24a3a566",
      kind: "ticket",
      ticket: "ENG-2488",
      repo: "Acme-Inc/shop_web_app, Acme-Inc/shop-core",
      pr: null,
      owner: "host",
      pid: 1,
      startedAt: now,
      endedAt: now,
      status: "question",
      costUsd: 2.18,
      detail: "asked question",
      reason: "",
    });
    saveRun({
      id: "live9999",
      kind: "ticket",
      ticket: "ENG-2489",
      repo: "Acme-Inc/shop-core",
      pr: null,
      owner: "host",
      pid: 1,
      startedAt: now,
      endedAt: null,
      status: "running",
      costUsd: 0,
      detail: "",
      reason: "",
    });

    const manual = manualStart(() => ctx);
    const attachable = await manual.attachableRepos!();
    const cdi = attachable.repos.find((r) => r.name === "billing-service");
    const codif = attachable.repos.find((r) => r.name === "catalog-api");
    expect(cdi).toMatchObject({ name: "billing-service", github: "Acme-Inc/billing-service", readOnly: true });
    expect(codif).toMatchObject({ name: "catalog-api", github: "Acme-Inc/catalog-api", excluded: true });

    await expect(manual.addRepo!("Acme-Inc/catalog-api")).rejects.toThrow("excludedRepos");
    await expect(manual.addRepo!("Acme-Inc/shop-core")).rejects.toThrow("already added");
    await expect(manual.addRepo!("Someone/else")).rejects.toThrow("not in the GitHub list");
    expect(await manual.addRepo!("Acme-Inc/billing-service")).toEqual({ name: "billing-service", github: "Acme-Inc/billing-service" });
    const afterAdd = withSavedRepos(loadWorkerConfig(resolve("test/fixtures/worker.config.yml"))).repos.map((r) => r.name);
    expect(afterAdd).toContain("billing-service");
    expect(afterAdd).not.toContain("catalog-api");

    const updated = await manual.updateRunRepos!("24a3a566", ["shop_web_app", "shop-core", "billing-service", "catalog-api"]);
    expect(updated.repos).toEqual([
      "Acme-Inc/shop_web_app",
      "Acme-Inc/shop-core",
      "Acme-Inc/billing-service",
      "Acme-Inc/catalog-api",
    ]);
    expect(updated.run.repo).toBe("Acme-Inc/shop_web_app, Acme-Inc/shop-core, Acme-Inc/billing-service, Acme-Inc/catalog-api");

    const merged = withSavedRepos(loadWorkerConfig(resolve("test/fixtures/worker.config.yml")));
    expect(merged.repos.map((r) => r.name)).toContain("billing-service");
    expect(merged.repos.map((r) => r.name)).toContain("catalog-api");

    await expect(manual.updateRunRepos!("live9999", ["shop-core"])).rejects.toThrow("stop the run before changing");
  });
});
