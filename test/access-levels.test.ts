import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askTools } from "../src/chat.js";
import type { Access } from "../src/engine/access.js";
import { ClaudeCodeEngine } from "../src/engine/claude-code.js";
import { stateDir } from "../src/state.js";
import { askModel } from "../src/supervisor/ask.js";

const engine = new ClaudeCodeEngine({ model: "sonnet", fallbackModel: null, effort: "auto", allowedTools: ["Edit"], bare: "never" });
const task = { cwd: "/tmp/r", outDir: "/tmp/o", prompt: "p", guidelines: "", repoInstructions: "", budgetUsd: 1, timeoutMs: 1000, stallMs: 1000 };

function denied(access?: Access): string[] {
  const args = engine.args({ ...task, ...(access ? { access } : {}), allowedTools: ["Read"] }, false);
  return args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--allowedTools"));
}

function hooksOff(access?: Access): boolean {
  return engine.args({ ...task, ...(access ? { access } : {}) }, false).includes('{"disableAllHooks":true}');
}

describe("what each phase may do", () => {
  it("keeps Foreman's own files away from every phase", () => {
    for (const access of [undefined, "report", "inspect", "read"] as const) {
      expect(denied(access)).toEqual(
        expect.arrayContaining(["Read(//proc/**)", `Read(/${stateDir()}/foreman.db*)`, `Read(/${stateDir()}/config/**)`, `Edit(/${stateDir()}/config/**)`, `Edit(/${stateDir()}/control.json)`]),
      );
    }
  });

  it("runs repo hooks only while building", () => {
    expect([undefined, "build", "report", "inspect", "read"].map((a) => hooksOff(a as Access | undefined))).toEqual([false, false, true, true, true]);
  });

  it("lets a question use git to look but not to write or to read outside the repo", () => {
    expect(denied("inspect")).toEqual(expect.arrayContaining(["Edit", "Write", "Task", "WebFetch", "WebSearch", "Bash(git *--output*)", "Bash(git *--no-index*)"]));
    expect(denied("inspect")).not.toContain("Bash");
    expect(denied("read")).toContain("Bash");
    expect(denied("report")).not.toContain("Write");
  });

  it("allows git in other folders one read command at a time", () => {
    const tools = askTools(["shop-core", "/tmp/x/shop-core"]);
    expect(tools).toContain("Bash(git -C shop-core diff:*)");
    expect(tools).toContain("Bash(git -C /tmp/x/shop-core log:*)");
    expect(tools.filter((t) => t.startsWith("Bash("))).toHaveLength(12);
    expect(tools).not.toContain("Bash(git -C:*)");
  });
});

describe("the judge", () => {
  const path = process.env.PATH;
  afterEach(() => {
    process.env.PATH = path;
  });

  it("answers from a fresh empty folder that is removed afterwards", async () => {
    const bin = mkdtempSync(join(tmpdir(), "fm-bin-"));
    const seen = join(bin, "seen.txt");
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\necho "$PWD $(ls -A | wc -l | tr -d ' ') $CLAUDE_CODE_DISABLE_CLAUDE_MDS" >> ${seen}\necho '{"type":"result","subtype":"success","is_error":false,"result":"ok","total_cost_usd":0.01}'\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${path}`;
    const ask = { model: "haiku", budgetUsd: 0.1, timeoutSeconds: 10, system: "s", prompt: "p" };
    expect((await askModel(ask)).text).toBe("ok");
    expect((await askModel(ask)).text).toBe("ok");
    const runs = readFileSync(seen, "utf8").trim().split("\n").map((line) => line.split(" "));
    expect(new Set(runs.map((r) => r[0])).size).toBe(2);
    expect(runs.map((r) => r.slice(1))).toEqual([["0", "1"], ["0", "1"]]);
    expect(runs.some((r) => existsSync(r[0] ?? ""))).toBe(false);
  });
});
