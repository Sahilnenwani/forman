import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { journalForTicket, JournalTail } from "../src/journal.js";
import { repoInstructions } from "../src/repo-instructions.js";
import { readResult } from "../src/result.js";
import { readInside, UnsafePathError } from "../src/safe-read.js";
import { readStagingScreenshot } from "../src/staging-store.js";
import { statePath } from "../src/state.js";
import { parseWorktreeInclude } from "../src/worktree.js";

const SECRET = "FOREMAN_DB_KEY=do-not-leak";
let inside: string;
let outside: string;

beforeEach(() => {
  inside = mkdtempSync(join(tmpdir(), "fm-inside-"));
  outside = join(mkdtempSync(join(tmpdir(), "fm-outside-")), "secret.txt");
  writeFileSync(outside, SECRET);
});

describe("reading files an agent or a repo controls", () => {
  it("reads normal files and links that stay inside the folder", () => {
    writeFileSync(join(inside, "AGENTS.md"), "Use pnpm");
    symlinkSync("AGENTS.md", join(inside, "CLAUDE.md"));
    expect(readInside(inside, join(inside, "AGENTS.md")).toString()).toBe("Use pnpm");
    expect(repoInstructions(inside)).toBe("# CLAUDE.md\nUse pnpm\n\n# AGENTS.md\nUse pnpm");
  });

  it("refuses links that lead out, through a file or a folder", () => {
    symlinkSync(outside, join(inside, "link.txt"));
    symlinkSync(join(outside, ".."), join(inside, "folder"));
    expect(() => readInside(inside, join(inside, "link.txt"))).toThrow(UnsafePathError);
    expect(() => readInside(inside, join(inside, "folder", "secret.txt"))).toThrow(UnsafePathError);
  });

  it("refuses a folder that was itself swapped for a link", () => {
    const swapped = join(inside, "out");
    symlinkSync(join(outside, ".."), swapped);
    expect(() => readInside(swapped, join(swapped, "secret.txt"))).toThrow(/replaced by a link/);
  });

  it("refuses folders and pipes without hanging, and still reports a missing file", () => {
    mkdirSync(join(inside, "dir"));
    execFileSync("mkfifo", [join(inside, "pipe")]);
    expect(() => readInside(inside, join(inside, "dir"))).toThrow(/not a regular file/);
    expect(() => readInside(inside, join(inside, "pipe"))).toThrow(/not a regular file/);
    expect(() => readInside(inside, join(inside, "gone"))).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });
});

describe("places that read those files", () => {
  it("keeps outside files out of the instructions and the include list", () => {
    symlinkSync(outside, join(inside, "CLAUDE.md"));
    symlinkSync(outside, join(inside, ".worktreeinclude"));
    expect(repoInstructions(inside)).toBe("");
    expect(parseWorktreeInclude(inside)).toEqual([]);
  });

  it("refuses a linked result file but keeps the message for a missing one", () => {
    const schema = z.object({});
    expect(() => readResult(join(inside, "result.json"), schema)).toThrow("the agent did not write its result file");
    symlinkSync(outside, join(inside, "result.json"));
    expect(() => readResult(join(inside, "result.json"), schema)).toThrow(/points outside its own folder/);
  });

  it("does not serve a linked screenshot", () => {
    const dir = statePath(join("staging-shots", "77"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "real.png"), "png");
    symlinkSync(outside, join(dir, "fake.png"));
    expect(readStagingScreenshot(77, "real.png")?.toString()).toBe("png");
    expect(readStagingScreenshot(77, "fake.png")).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops following a journal that was swapped for a link", () => {
    const line = '{"kind":"note","text":"from outside"}\n';
    writeFileSync(outside, line);
    const path = join(inside, "journal.jsonl");
    const tail = new JournalTail(path, "ENG-771").start();
    appendFileSync(path, '{"kind":"note","text":"real"}\n');
    tail.drain(false);
    rmSync(path);
    symlinkSync(outside, path);
    appendFileSync(outside, line.repeat(3));
    tail.stop();
    expect(journalForTicket("ENG-771").map((e) => e.text)).toEqual(["real"]);
  });
});
