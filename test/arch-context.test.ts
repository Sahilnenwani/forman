import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { addContextFile, contextFilesFor, contextOverview, MAX_CONTEXT_FILE_BYTES, parseCleanup, readCleanup, removeContextFile } from "../src/arch-context.js";
import { getRepoArchitecture, saveRepoArchitecture } from "../src/architecture-store.js";
import type { Context } from "../src/context.js";
import { db } from "../src/db.js";
import type { Workspace } from "../src/git.js";
import { createMapQueue } from "../src/map-queue.js";
import { mapPrompt } from "../src/prompts.js";
import { mapGuidelines, prepareMaps, type MapTarget } from "../src/repo-map.js";
import { statePath } from "../src/state.js";

const SHA = "aaaa1111bbbb2222";
const REPORT = {
  files: [{ name: "1-old.md", used: "part", summary: "Took the retention rule." }],
  duplicates: [{ topic: "Stack", sources: ["1-old.md"], kept: "README.md" }],
  conflicts: [{ claim: "Uses MySQL", source: "1-old.md", correct: "Uses Postgres", evidence: "src/db.ts" }],
  unverified: [{ claim: "Customers asked for 24h retention", source: "1-old.md", reason: "Not in the code" }],
};

beforeEach(() => {
  for (const table of ["arch_context_files", "arch_cleanups", "repo_architectures"]) db().prepare(`delete from ${table}`).run();
  rmSync(statePath("product"), { recursive: true, force: true });
});

function add(name: string, content: string, repo: string | null = "shop-core") {
  return addContextFile({ repo, name, content });
}

describe("attached context files", () => {
  it("keeps repo files apart and shares files attached to all repos", () => {
    add("a.md", "only pulse");
    add("b.md", "shared", null);
    expect(contextFilesFor("shop-core").map((f) => f.name)).toEqual(["a.md", "b.md"]);
    expect(contextFilesFor("kiosk").map((f) => f.name)).toEqual(["b.md"]);
  });

  it("refuses an exact copy under another name or scope", () => {
    add("a.md", "same text\nhere");
    expect(() => add("copy.md", "same text\r\nhere\n")).toThrow(/exact copy of a\.md/);
    expect(() => add("shared.md", "same text\nhere", null)).toThrow(/exact copy/);
    expect(add("other.md", "same text\nhere", "kiosk").replaced).toBe(false);
  });

  it("replaces a file of the same name and removes files", () => {
    const first = add("a.md", "one");
    const second = add("a.md", "two");
    expect(second.replaced).toBe(true);
    expect(contextFilesFor("shop-core").map((f) => f.content)).toEqual(["two"]);
    expect(removeContextFile(first.file.id)).toBe(false);
    expect(removeContextFile(second.file.id)).toBe(true);
  });

  it("refuses secrets, binary, empty and oversized files", () => {
    expect(() => add("s.md", `ok\ntoken ghp_${"a1B2c3D4e5".repeat(4)}`)).toThrow(/secret on line 2/);
    expect(() => add("x.pdf", "%PDF\u0000\uFFFD")).toThrow(/not a plain text file/);
    expect(() => add("e.md", "  \n")).toThrow(/empty/);
    expect(() => add("big.md", "x".repeat(MAX_CONTEXT_FILE_BYTES + 1))).toThrow(/over 256 KB/);
  });

  it("caps the total a repo can hold, counting shared files", () => {
    const chunk = (c: string) => c.repeat(MAX_CONTEXT_FILE_BYTES);
    add("a.md", chunk("a"));
    add("b.md", chunk("b"), null);
    add("c.md", chunk("c").slice(0, 128 * 1024), null);
    expect(() => add("e.md", "more")).toThrow(/Remove a file first/);
    expect(() => add("e.md", "more", null)).toThrow(/Remove a file first/);
    expect(add("e.md", "more", "kiosk").replaced).toBe(false);
  });

  it("strips folders from names", () => {
    expect(add("../../etc/no tes.md", "x").file.name).toBe("no tes.md");
    expect(() => add("..", "y")).toThrow(/needs a name/);
  });
});

describe("cleanup report", () => {
  it("rejects a report that is not usable and fills missing lists", () => {
    expect(parseCleanup("not json")).toBeNull();
    expect(parseCleanup("[]")).toBeNull();
    expect(parseCleanup("{}")).toEqual({ files: [], duplicates: [], conflicts: [], unverified: [] });
  });
});

describe("mapping with attached files", () => {
  let ws: Workspace;
  let prompts: string[];

  beforeEach(() => {
    ws = { outDir: mkdtempSync(join(tmpdir(), "map-")), repoDir: "", repo: "Acme-Inc/shop-core" } as unknown as Workspace;
    prompts = [];
  });

  const target = (): MapTarget => ({ name: "shop-core", github: "Acme-Inc/shop-core", ws, start: SHA, base: "dev" });
  const ctx = {
    rules: { maps: { enabled: true, refreshCommits: 30, costCapUsd: 3 } },
    git: { hasCommit: async () => true, filesSince: async () => [], commitsSince: async () => 0, head: async () => SHA, isClean: async () => true },
  } as unknown as Context;
  const draft = () => join(ws.outDir, "map-draft", "shop-core");
  const uploads = () => join(ws.outDir, "map-context", "shop-core");

  function seed(): void {
    saveRepoArchitecture({ repo: "shop-core", github: "Acme-Inc/shop-core", sha: SHA, base: "dev", overview: "# Pulse" });
  }

  function mapper(report: string | null) {
    return async (_ws: Workspace, prompt: string) => {
      prompts.push(prompt);
      mkdirSync(draft(), { recursive: true });
      writeFileSync(join(draft(), "README.md"), "# Pulse, clean");
      writeFileSync(join(draft(), "context.md"), "Customers asked for 24h retention (old.md).");
      if (report !== null) writeFileSync(join(draft(), "cleanup.json"), report);
    };
  }

  it("does not save a map that points at files outside the run", async () => {
    const secret = join(mkdtempSync(join(tmpdir(), "map-secret-")), "README.md");
    writeFileSync(secret, "do-not-leak");
    const linkedFile = await prepareMaps(ctx, [target()], async () => symlinkSync(secret, join(draft(), "README.md")), true);
    const linkedFolder = await prepareMaps(ctx, [target()], async () => {
      rmSync(draft(), { recursive: true, force: true });
      symlinkSync(join(secret, ".."), draft());
    }, true);
    expect([...linkedFile.values(), ...linkedFolder.values()].join(" ")).toMatch(/outside its own folder.*outside its own folder/);
    expect(getRepoArchitecture("shop-core")).toBeNull();
  });

  it("hands the files to a forced run, saves the report and marks them checked", async () => {
    seed();
    const { file } = add("old.md", "Uses MySQL");
    let seen: string[] = [];
    const run = mapper(JSON.stringify(REPORT));
    const failures = await prepareMaps(ctx, [target()], async (w, p) => {
      seen = readdirSync(uploads());
      expect(readFileSync(join(uploads(), seen[0]!), "utf8")).toBe("Uses MySQL");
      return run(w, p);
    }, true);
    expect(failures.size).toBe(0);
    expect(seen).toEqual([`${file.id}-old.md`]);
    expect(prompts[0]).toContain(`${file.id}-old.md`);
    expect(prompts[0]).toContain("The code always wins");
    expect(prompts[0]).toContain("not confirmed by the code");
    expect(readCleanup("shop-core")).toMatchObject({ version: 2, fileIds: [file.id], conflicts: [{ correct: "Uses Postgres" }] });
    expect(contextOverview("shop-core")).toMatchObject({ waiting: 0, files: [{ name: "old.md", usedIn: 2 }] });
    expect(getRepoArchitecture("shop-core")?.areas["context.md"]).toContain("24h retention");
    expect(existsSync(join(statePath("product"), "shop-core", "cleanup.json"))).toBe(false);
    expect(mapGuidelines(ctx, [{ name: "shop-core", ws }])).toMatch(/context\.md holds background .* Treat it as unverified/);
  });

  it("keeps the files waiting and reports it when the agent leaves no report", async () => {
    seed();
    add("old.md", "Uses MySQL");
    const failures = await prepareMaps(ctx, [target()], mapper(null), true);
    expect(failures.get("shop-core")).toMatch(/no cleanup report/);
    expect(contextOverview("shop-core").waiting).toBe(1);
  });

  it("keeps the old map and files when the job fails", async () => {
    seed();
    add("old.md", "Uses MySQL");
    const failures = await prepareMaps(ctx, [target()], async () => Promise.reject(new Error("budget reached")), true);
    expect(failures.get("shop-core")).toBe("budget reached");
    expect(getRepoArchitecture("shop-core")).toMatchObject({ version: 1, overview: "# Pulse" });
    expect(contextOverview("shop-core").waiting).toBe(1);
  });

  it("does not spend on the files during a ticket run that reuses the map", async () => {
    seed();
    add("old.md", "Uses MySQL");
    await prepareMaps(ctx, [target()], mapper(JSON.stringify(REPORT)));
    expect(prompts).toHaveLength(0);
    expect(contextOverview("shop-core").waiting).toBe(1);
  });

  it("leaves the prompt alone when nothing is attached", () => {
    expect(mapPrompt("Acme-Inc/kiosk", "/tmp/d", null)).not.toContain("attached older context");
  });
});

describe("map queue", () => {
  it("runs two at a time, refuses repeats, and keeps the error until the next try", async () => {
    const release = new Map<string, (error: string | null) => void>();
    const queue = createMapQueue((repo) => new Promise((done) => release.set(repo, done)));
    for (const r of ["a", "b", "c"]) queue.add(r);
    expect(queue.waiting()).toEqual(["c"]);
    expect(queue.analyzing()).toEqual(["a", "b", "c"]);
    expect(() => queue.add("c")).toThrow(/already/);
    release.get("a")!("too costly");
    await new Promise((r) => setTimeout(r, 0));
    expect(queue.waiting()).toEqual([]);
    expect(queue.errorFor("a")).toBe("too costly");
    queue.add("a");
    expect(queue.errorFor("a")).toBeNull();
  });
});
