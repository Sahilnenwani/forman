import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { takeTurn, wrapHeavyTools } from "../src/heavy.js";

function put(root: string, file: string, body: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body, { mode: 0o755 });
}

const SHOW_ARGS = "console.log(JSON.stringify(process.argv.slice(2)));\n";

function repoWithTools(tsconfig = "{}"): string {
  const repo = mkdtempSync(join(tmpdir(), "foreman-tools-"));
  put(repo, "tsconfig.json", tsconfig);
  put(repo, "node_modules/typescript/package.json", JSON.stringify({ version: "5.9.3" }));
  put(repo, "node_modules/typescript/bin/tsc", `#!/usr/bin/env node\n${SHOW_ARGS}`);
  put(
    repo,
    "node_modules/typescript/lib/typescript.js",
    'exports.sys = { readFile: (f) => require("node:fs").readFileSync(f, "utf8") };\nexports.readConfigFile = (f, read) => ({ config: JSON.parse(read(f)) });\n',
  );
  put(repo, "node_modules/vitest/vitest.mjs", `#!/usr/bin/env node\n${SHOW_ARGS}`);
  put(repo, "node_modules/jest/bin/jest.js", `#!/usr/bin/env node\n${SHOW_ARGS}`);
  wrapHeavyTools(join(repo, "node_modules"));
  return repo;
}

function run(repo: string, tool: string, args: string[]): string[] {
  return JSON.parse(execFileSync(join(repo, "node_modules", tool), args, { cwd: repo, encoding: "utf8" })) as string[];
}

const tsc = (repo: string, ...args: string[]) => run(repo, "typescript/bin/tsc", args);

describe("type check cache", () => {
  it("remembers a check that writes no files", () => {
    const repo = repoWithTools();
    const args = tsc(repo, "--noEmit");
    expect(args.slice(0, 3)).toEqual(["--noEmit", "--incremental", "--tsBuildInfoFile"]);
    expect(args[3]).toMatch(/node_modules\/\.cache\/foreman\/tsc-[0-9a-f]{12}\.tsbuildinfo$/);
  });

  it("also covers a plain check when the project file says it writes nothing", () => {
    expect(tsc(repoWithTools('{"compilerOptions":{"noEmit":true}}'))).toHaveLength(3);
  });

  it("gives each project file its own memory", () => {
    const repo = repoWithTools();
    put(repo, "tsconfig.app.json", "{}");
    expect(tsc(repo, "--noEmit", "-p", "tsconfig.app.json").at(-1)).not.toBe(tsc(repo, "--noEmit").at(-1));
    expect(tsc(repo, "--noEmit", "-p", ".").at(-1)).toBe(tsc(repo, "--noEmit").at(-1));
  });

  it("leaves every command that writes files or uses other options as it was", () => {
    const repo = repoWithTools();
    const untouched = [[], ["-b"], ["-p", "tsconfig.json"], ["--noEmit", "--watch"], ["--noEmit", "src/a.ts"], ["--noEmit", "--strict"], ["--noEmit", "-p", "missing.json"]];
    for (const args of untouched) expect(tsc(repo, ...args)).toEqual(args);
  });
});

describe("tool wrappers", () => {
  it("passes arguments through for the test runners", () => {
    const repo = repoWithTools();
    expect(run(repo, "vitest/vitest.mjs", ["run", "a.test.ts"])).toEqual(["run", "a.test.ts"]);
    expect(run(repo, "jest/bin/jest.js", ["a.test.ts"])).toEqual(["a.test.ts"]);
  });

  it("can be applied again, and again after a reinstall", () => {
    const repo = repoWithTools();
    const modules = join(repo, "node_modules");
    wrapHeavyTools(modules);
    expect(run(repo, "jest/bin/jest.js", ["one"])).toEqual(["one"]);
    put(repo, "node_modules/jest/bin/jest.js", '#!/usr/bin/env node\nconsole.log("[\\"new\\"]");\n');
    wrapHeavyTools(modules);
    expect(run(repo, "jest/bin/jest.js", ["one"])).toEqual(["new"]);
  });

  it("never edits the original file, which other tickets share", () => {
    const repo = repoWithTools();
    const original = join(repo, "node_modules/jest/bin/foreman-jest.js");
    expect(readFileSync(original, "utf8")).toContain("process.argv.slice(2)");
    expect(statSync(original).ino).not.toBe(statSync(join(repo, "node_modules/jest/bin/jest.js")).ino);
  });
});

describe("one heavy job at a time", () => {
  const address = () => join(mkdtempSync(join(tmpdir(), "turn-")), "s");

  it("makes the second job wait until the first is done", async () => {
    const at = address();
    const order: string[] = [];
    const first = await takeTurn(5_000, at);
    const second = takeTurn(5_000, at).then((done) => {
      order.push("second");
      return done;
    });
    await new Promise((next) => setTimeout(next, 250));
    order.push("first done");
    first();
    (await second)();
    expect(order).toEqual(["first done", "second"]);
  });

  it("goes ahead anyway after the longest wait", async () => {
    const at = address();
    const first = await takeTurn(5_000, at);
    const started = Date.now();
    const second = await takeTurn(300, at);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    second();
    first();
  });

  it("does not wait at all where turns are not supported", async () => {
    const done = await takeTurn(5_000, null);
    expect(done()).toBeUndefined();
  });
});
