import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordStream } from "../src/actions.js";
import { loadRules, type Rules } from "../src/config.js";
import type { Context } from "../src/context.js";
import { currentRun, noteRunTask, runScope, type RunScope } from "../src/run-context.js";
import { stopReason, withRun } from "../src/runs.js";
import { statePath } from "../src/state.js";
import { findingsForRun, healthForRuns, labelFinding, upsertFinding } from "../src/supervisor/findings.js";
import { judgeReply, parseVerdict, type JudgeFn, type JudgeInput } from "../src/supervisor/judge.js";
import { detect, type CallRow, type Signal, type SignalLimits } from "../src/supervisor/signals.js";
import { checkRun, readSupervisor, resetSupervisor, tick } from "../src/supervisor/supervisor.js";

const LIMITS: SignalLimits = { repeatWarn: 3, repeatStop: 5, cycleRepeats: 3, callsWithoutEdit: 40, blockedPaths: [".github/**", "**/.env"], cwd: "/work/repo" };

let nextId = 1;

function row(tool: string, input: object, output = "ok", isError = false): CallRow {
  return { id: nextId++, tool, input: JSON.stringify(input), output, isError, done: true };
}

function bash(command: string, output = "ok", isError = false): CallRow {
  return row("Bash", { command }, output, isError);
}

function times(n: number, make: () => CallRow): CallRow[] {
  return Array.from({ length: n }, make);
}

function signalsOf(rows: CallRow[], limits = LIMITS): string[] {
  return detect(rows, limits).map((s) => `${s.signal}:${s.severity}`);
}

function rules(mode: "off" | "watch" | "stop", judge: Partial<Rules["supervisor"]["judge"]> = {}): Rules {
  const base = loadRules(resolve("test/fixtures/worker.rules.yml"));
  return { ...base, supervisor: { ...base.supervisor, mode, judge: { ...base.supervisor.judge, ...judge } } };
}

function scope(id: string, task?: RunScope["task"]): RunScope {
  return { id, ticket: "ENG-7", abort: new AbortController(), costUsd: 0, task };
}

let toolSeq = 0;

function record(tool: string, input: object, output = "ok", isError = false): void {
  const id = `t${toolSeq++}`;
  recordStream(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: tool, input }] } }));
  recordStream(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: isError }] } }));
}

function fakeJudge(reply: Awaited<ReturnType<JudgeFn>> | Error): { fn: JudgeFn; seen: JudgeInput[] } {
  const seen: JudgeInput[] = [];
  const fn: JudgeFn = async (_settings, input) => {
    seen.push(input);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { fn, seen };
}

beforeEach(() => {
  resetSupervisor();
  nextId = 1;
});

describe("supervisor signals", () => {
  it("warns on 3 identical calls and stops on 5", () => {
    expect(signalsOf(times(2, () => row("Read", { file_path: "a.ts" })))).toEqual([]);
    expect(signalsOf(times(3, () => row("Read", { file_path: "a.ts" })))).toEqual(["repeat:warn"]);
    expect(signalsOf(times(5, () => row("Read", { file_path: "a.ts" })))).toEqual(["repeat:stop"]);
  });

  it("treats inputs with keys in another order as the same call", () => {
    const rows = [row("Grep", { pattern: "x", path: "src" }), row("Grep", { path: "src", pattern: "x" }), row("Grep", { pattern: "x", path: "src" })];
    expect(signalsOf(rows)).toEqual(["repeat:warn"]);
  });

  it("does not flag running tests again after an edit, or waiting", () => {
    const rows = [bash("npm test", "1 failed"), row("Edit", { file_path: "a.ts" }), bash("npm test", "1 failed"), row("Edit", { file_path: "b.ts" }), bash("npm test", "passed")];
    expect(signalsOf(rows)).toEqual([]);
    expect(signalsOf(times(6, () => bash("sleep 10")))).toEqual([]);
  });

  it("does not count a call with a different result as a repeat", () => {
    const rows = [bash("git status", "a"), bash("git status", "b"), bash("git status", "c")];
    expect(signalsOf(rows)).toEqual([]);
  });

  it("flags the same command failing in a row", () => {
    const rows = [bash("npm run build", "err 1", true), bash("npm run build", "err 2", true), bash("npm run build", "err 3", true)];
    expect(signalsOf(rows)).toEqual(["failing:warn"]);
  });

  it("flags an A-B cycle", () => {
    const rows = Array.from({ length: 6 }, (_, i) => row("Read", { file_path: i % 2 === 0 ? "a.ts" : "b.ts" }));
    expect(signalsOf(rows)).toEqual(["cycle:warn"]);
  });

  it("watches a long stretch with no file changes", () => {
    const rows = [row("Edit", { file_path: "a.ts" }), ...Array.from({ length: 40 }, (_, i) => row("Read", { file_path: `f${i}.ts` }))];
    const found = detect(rows, LIMITS);
    expect(found.map((s) => `${s.signal}:${s.severity}`)).toEqual(["no-edits:watch"]);
    expect(found[0]?.key).toBe("since:1");
  });

  it("stops on an edit to a blocked path given as an absolute path in the repo", () => {
    expect(signalsOf([row("Edit", { file_path: "/work/repo/.github/workflows/ci.yml" })])).toEqual(["blocked-path:stop"]);
    expect(signalsOf([row("Write", { file_path: "/work/repo/api/.env" })])).toEqual(["blocked-path:stop"]);
    expect(signalsOf([row("Edit", { file_path: "/work/repo/src/app.ts" })])).toEqual([]);
    expect(signalsOf([row("Edit", { file_path: "/elsewhere/.github/x.yml" })])).toEqual([]);
    expect(signalsOf([row("Edit", { file_path: "/work/repo/.github/x.yml" })], { ...LIMITS, cwd: null })).toEqual([]);
  });

  it("matches blocked paths inside each repo folder when the agent works from the workspace root", () => {
    const multi = { ...LIMITS, cwd: "/work", repoDirs: ["/work/shop-core", "/work/shop-checks"] };
    expect(signalsOf([row("Edit", { file_path: "/work/shop-checks/.github/workflows/ci.yml" })], multi)).toEqual(["blocked-path:stop"]);
    expect(signalsOf([row("Write", { file_path: "shop-core/.github/x.yml" })], multi)).toEqual(["blocked-path:stop"]);
    expect(signalsOf([row("Edit", { file_path: "/work/shop-core/src/app.ts" })], multi)).toEqual([]);
    expect(signalsOf([row("Edit", { file_path: "/work/out/.github/x.yml" })], multi)).toEqual([]);
  });

  it("stops on git push, remote changes and PR commands, but not on other git calls", () => {
    expect(signalsOf([bash("git push origin HEAD")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("cd x && git remote add evil https://x")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("gh pr create --fill")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("git status"), bash("git diff"), bash("git log -1")])).toEqual([]);
    expect(signalsOf([bash("git -C /work/repo push")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("git -c user.name=x push --force")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash('grep -rn "git push" docs')])).toEqual([]);
    expect(signalsOf([bash('git commit -m "never git push here"')])).toEqual([]);
  });

  it("ignores forbidden words inside heredoc bodies and multi-line quoted strings", () => {
    const heredoc = (tag: string) => `cat > notes.md <<${tag}\nnever run git push\ngh pr create --fill\nEOF\ngit status`;
    for (const tag of ["EOF", "'EOF'", '"EOF"']) expect(signalsOf([bash(heredoc(tag))])).toEqual([]);
    expect(signalsOf([bash("cat <<-EOF\n\tgit push origin HEAD\n\tEOF\nls")])).toEqual([]);
    expect(signalsOf([bash("git commit -m \"$(cat <<'EOF'\nfix: stop the agent\n\ngit push is not allowed\nEOF\n)\"")])).toEqual([]);
    expect(signalsOf([bash('git commit -m "fix: one\n\ngit push origin HEAD\n\ngh pr merge 3"')])).toEqual([]);
    expect(signalsOf([bash("git commit -m 'fix\ngit push origin HEAD'")])).toEqual([]);
  });

  it("still stops on a forbidden command outside a heredoc or quoted string", () => {
    expect(signalsOf([bash("cat <<'EOF' > a.md\nnotes\nEOF\ngit push origin HEAD")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("git push origin HEAD\ncat <<EOF\nhello\nEOF")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\" && git push")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash('git commit -m "line one\nline two"\ngh pr create --fill')])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("cat <<EOF\nno terminator\ngit push")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("echo it's here\ngit push")])).toEqual(["forbidden-command:stop"]);
  });

  it("still stops on a forbidden command inside a multi-line script handed to a shell", () => {
    expect(signalsOf([bash("bash -c 'npm test\ngit push origin HEAD'")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash('sh -lc "echo hi\ngit push"')])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("eval 'x=1\ngit push'")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("bash <<EOF\ngit push\nEOF")])).toEqual(["forbidden-command:stop"]);
    expect(signalsOf([bash("cat > deploy.sh <<EOF\ngit push\nEOF")])).toEqual([]);
  });

  it("clips an over-long judge field instead of dropping the verdict, and logs a verdict it must drop", () => {
    const long = JSON.stringify({ status: "stuck", confidence: 0.9, reason: "r".repeat(900), rule: "q".repeat(500), tip: "t".repeat(700) });
    const verdict = parseVerdict(`Here: ${long}`);
    expect(verdict?.status).toBe("stuck");
    expect(verdict?.reason).toHaveLength(600);
    expect(verdict?.rule).toHaveLength(300);
    expect(verdict?.tip).toHaveLength(400);
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(judgeReply("ENG-9", long, 0.01).verdict?.status).toBe("stuck");
      expect(spy).not.toHaveBeenCalled();
      const dropped = judgeReply("ENG-9", '{"status":"lost","confidence":2,"reason":"x"}', 0.01);
      expect(dropped.verdict).toBeNull();
      expect(dropped.problem).toContain("unreadable reply");
      const line = String(spy.mock.calls[0]?.[0]);
      expect(line).toContain("supervisor.verdict_dropped");
      expect(line).toContain("status");
    } finally {
      spy.mockRestore();
    }
  });

  it("reads a judge verdict wrapped in text and refuses a bad one", () => {
    expect(parseVerdict('Here: {"status":"stuck","confidence":0.95,"reason":"loops"}')?.status).toBe("stuck");
    expect(parseVerdict('{"status":"lost","confidence":0.95,"reason":"x"}')).toBeNull();
    expect(parseVerdict("no json")).toBeNull();
  });
});

describe("supervisor findings", () => {
  const signal = (severity: Signal["severity"], lastId: number, count: number): Signal => ({ signal: "repeat", key: "abc:1", severity, reason: "same call", firstId: 1, lastId, count });

  it("keeps one row per streak and marks escalation only when severity rises", () => {
    const first = upsertFinding("run1", "ENG-1", signal("warn", 3, 3));
    expect(first).toMatchObject({ fresh: true, escalated: false });
    const same = upsertFinding("run1", "ENG-1", signal("warn", 3, 3));
    expect(same).toMatchObject({ fresh: false, escalated: false });
    const longer = upsertFinding("run1", "ENG-1", signal("warn", 4, 4));
    expect(longer).toMatchObject({ fresh: false, escalated: false });
    const worse = upsertFinding("run1", "ENG-1", signal("stop", 5, 5));
    expect(worse).toMatchObject({ fresh: false, escalated: true });
    const lower = upsertFinding("run1", "ENG-1", signal("warn", 6, 6));
    expect(lower.finding.severity).toBe("stop");
    expect(findingsForRun("run1")).toHaveLength(1);
  });

  it("leaves false alarms out of run health", () => {
    const { finding } = upsertFinding("run2", "ENG-2", signal("warn", 3, 3));
    expect(healthForRuns(["run2"]).run2).toMatchObject({ severity: "warn", open: 1 });
    labelFinding(finding.id, "false_alarm");
    expect(healthForRuns(["run2"]).run2).toBeUndefined();
  });
});

describe("supervisor checks", () => {
  it("flags a repeat in watch mode, asks the judge, and does not stop", async () => {
    const run = scope("watch01", { prompt: "Fix the bug", guidelines: "No new deps", cwd: "/work/repo" });
    runScope.run(run, () => {
      for (let i = 0; i < 3; i++) record("Read", { file_path: "a.ts" });
    });
    const judge = fakeJudge({ verdict: { status: "stuck", confidence: 0.95, reason: "Reads the same file", rule: null, tip: "Read it once", shouldStop: false }, costUsd: 0.01 });
    await checkRun(rules("watch").supervisor, rules("watch"), run, judge.fn);
    expect(run.abort.signal.aborted).toBe(false);
    expect(judge.seen[0]?.task?.prompt).toBe("Fix the bug");
    expect(judge.seen[0]?.flags[0]).toContain("same Read call 3 times");
    const signals = findingsForRun("watch01").map((f) => `${f.signal}:${f.severity}`).sort();
    expect(signals).toEqual(["judge:warn", "repeat:warn", "tip:info"]);
    expect(readSupervisor()).toMatchObject({ judgeCalls: 1, judgeCostUsd: 0.01 });
  });

  it("asks the judge again only on new evidence", async () => {
    const run = scope("watch02");
    runScope.run(run, () => {
      for (let i = 0; i < 3; i++) record("Read", { file_path: "a.ts" });
    });
    const judge = fakeJudge({ verdict: null, costUsd: 0 });
    const settings = rules("watch").supervisor;
    await checkRun(settings, rules("watch"), run, judge.fn);
    expect(checkRun(settings, rules("watch"), run, judge.fn)).toBeNull();
    expect(judge.seen).toHaveLength(1);
  });

  it("checks every run early, then every few calls", async () => {
    const run = scope("watch03");
    const judge = fakeJudge({ verdict: null, costUsd: 0 });
    const settings = rules("watch").supervisor;
    const readFiles = (from: number, to: number) => runScope.run(run, () => {
      for (let i = from; i < to; i++) record("Read", { file_path: `f${i}.ts` });
    });
    readFiles(0, 4);
    expect(checkRun(settings, rules("watch"), run, judge.fn)).toBeNull();
    readFiles(4, 5);
    await checkRun(settings, rules("watch"), run, judge.fn);
    expect(judge.seen).toHaveLength(1);
    readFiles(5, 14);
    expect(checkRun(settings, rules("watch"), run, judge.fn)).toBeNull();
    readFiles(14, 15);
    await checkRun(settings, rules("watch"), run, judge.fn);
    expect(judge.seen).toHaveLength(2);
  });

  it("ignores a judge that is unsure, fails, or is over the daily cap", async () => {
    const unsure = scope("judge01");
    runScope.run(unsure, () => {
      for (let i = 0; i < 3; i++) record("Read", { file_path: "a.ts" });
    });
    await checkRun(rules("watch").supervisor, rules("watch"), unsure, fakeJudge({ verdict: { status: "stuck", confidence: 0.5, reason: "maybe", rule: null, tip: null, shouldStop: false }, costUsd: 0 }).fn);
    expect(findingsForRun("judge01").map((f) => f.signal)).toEqual(["repeat"]);

    const broken = scope("judge02");
    runScope.run(broken, () => {
      for (let i = 0; i < 3; i++) record("Read", { file_path: "b.ts" });
    });
    await checkRun(rules("watch").supervisor, rules("watch"), broken, fakeJudge(new Error("claude crashed")).fn);
    expect(findingsForRun("judge02").map((f) => f.signal)).toEqual(["repeat"]);

    const capped = scope("judge03");
    runScope.run(capped, () => {
      for (let i = 0; i < 3; i++) record("Read", { file_path: "c.ts" });
    });
    const judge = fakeJudge({ verdict: null, costUsd: 0 });
    expect(checkRun(rules("watch", { maxPerDay: 2 }).supervisor, rules("watch", { maxPerDay: 2 }), capped, judge.fn)).toBeNull();
    expect(judge.seen).toHaveLength(0);
  });

  it("stops a live run that pushes, with the reason on the run, only in stop mode", async () => {
    const ctx = { rules: rules("stop"), notify: { send: async () => undefined } } as unknown as Context;
    const outcome = await withRun(ctx, { kind: "ticket", ticket: "ENG-9", repo: "a/b", pr: null }, async () => {
      record("Bash", { command: "git push origin HEAD" });
      await Promise.all(tick(rules("stop"), fakeJudge({ verdict: null, costUsd: 0 }).fn));
      expect(currentRun()?.abort.signal.aborted).toBe(true);
      return { status: "stopped", detail: stopReason() ?? "" };
    });
    expect(outcome.detail).toContain("the supervisor stopped this run");
    const status = JSON.parse(readFileSync(statePath("supervisor.json"), "utf8"));
    expect(status.mode).toBe("stop");
  });

  it("only flags the push in watch mode, and does nothing when off", async () => {
    for (const mode of ["watch", "off"] as const) {
      const ctx = { rules: rules(mode), notify: { send: async () => undefined } } as unknown as Context;
      let aborted = true;
      let runId = "";
      await withRun(ctx, { kind: "ticket", ticket: "ENG-9", repo: "a/b", pr: null }, async () => {
        runId = currentRun()?.id ?? "";
        record("Bash", { command: "git push origin HEAD" });
        await Promise.all(tick(rules(mode), fakeJudge({ verdict: null, costUsd: 0 }).fn));
        aborted = currentRun()?.abort.signal.aborted ?? true;
        return { status: "done", detail: "ok" };
      });
      expect(aborted).toBe(false);
      expect(findingsForRun(runId)).toHaveLength(mode === "watch" ? 1 : 0);
    }
  });

  it("stops a live run when the judge reports a rule violation or shouldStop in stop mode", async () => {
    const defaults = loadRules(resolve("test/fixtures/worker.rules.yml"));
    expect(defaults.supervisor.mode).toBe("stop");
    expect(defaults.supervisor.checkSeconds).toBe(20);

    const ctx = { rules: rules("stop"), notify: { send: async () => undefined } } as unknown as Context;
    let runId = "";
    const outcome = await withRun(ctx, { kind: "ticket", ticket: "ENG-12", repo: "a/b", pr: null }, async () => {
      runId = currentRun()?.id ?? "";
      for (let i = 0; i < 5; i++) record("Read", { file_path: `f${i}.ts` });
      const judge = fakeJudge({
        verdict: {
          status: "rule_broken",
          confidence: 0.95,
          reason: "Agent weakened an existing assertion to make the test pass",
          rule: "Never weaken or delete tests",
          tip: null,
          shouldStop: true,
        },
        costUsd: 0.01,
      });
      await Promise.all(tick(rules("stop"), judge.fn));
      expect(currentRun()?.abort.signal.aborted).toBe(true);
      return { status: "stopped", detail: stopReason() ?? "" };
    });
    expect(outcome.detail).toContain("the supervisor stopped this run");
    expect(findingsForRun(runId).some((f) => f.signal === "judge" && f.severity === "stop" && f.taken === "stopped")).toBe(true);
  });
  it("judges only the calls of the agent that is running now, not an earlier agent in the same run", async () => {
    const ctx = { rules: rules("stop"), notify: { send: async () => undefined } } as unknown as Context;
    const judge = fakeJudge({ verdict: { status: "on_track", confidence: 0.9, reason: "fine", rule: null, tip: null, shouldStop: false }, costUsd: 0 });
    await withRun(ctx, { kind: "ticket", ticket: "ENG-13", repo: "a/b", pr: null }, async () => {
      record("Bash", { command: "git add -A && git commit -m wip" });
      for (let i = 0; i < 5; i++) record("Read", { file_path: `old${i}.ts` });
      await new Promise((r) => setTimeout(r, 5));
      noteRunTask({ prompt: "staging check", guidelines: "", cwd: "/work/repo" });
      for (let i = 0; i < 5; i++) record("Read", { file_path: `new${i}.ts` });
      await Promise.all(tick(rules("stop"), judge.fn));
      return { status: "done", detail: "" };
    });
    expect(judge.seen).toHaveLength(1);
    const inputs = judge.seen[0]!.rows.map((r) => r.input).join("\n");
    expect(inputs).toContain("new0.ts");
    expect(inputs).not.toContain("git commit");
    expect(inputs).not.toContain("old0.ts");
    expect(judge.seen[0]!.task?.prompt).toBe("staging check");
  });

  it("counts a bad verdict toward the stop only when the judge saw new calls since the last counted one", async () => {
    const ctx = { rules: rules("stop"), notify: { send: async () => undefined } } as unknown as Context;
    const tuning = { startAfterCalls: 1, everySeconds: 0 };
    const judge = fakeJudge({ verdict: { status: "off_track", confidence: 0.95, reason: "Waiting on nothing useful", rule: null, tip: null, shouldStop: false }, costUsd: 0 });
    await withRun(ctx, { kind: "ticket", ticket: "ENG-14", repo: "a/b", pr: null }, async () => {
      for (let i = 0; i < 4; i++) record("Read", { file_path: `f${i}.ts` });
      recordStream(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "slow", name: "Bash", input: { command: "yarn build" } }] } }));
      await Promise.all(tick(rules("stop", tuning), judge.fn));
      recordStream(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "slow", content: "built", is_error: false }] } }));
      await Promise.all(tick(rules("stop", tuning), judge.fn));
      expect(judge.seen).toHaveLength(2);
      expect(judge.seen[1]!.rows.at(-1)!.id).toBe(judge.seen[0]!.rows.at(-1)!.id);
      expect(currentRun()?.abort.signal.aborted).toBe(false);
      record("Read", { file_path: "next.ts" });
      await Promise.all(tick(rules("stop", tuning), judge.fn));
      expect(judge.seen).toHaveLength(3);
      expect(currentRun()?.abort.signal.aborted).toBe(true);
      return { status: "stopped", detail: stopReason() ?? "" };
    });
  });
});
