import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exec } from "../src/exec.js";
import { Git } from "../src/git.js";
import { decideWatch, type WatchState } from "../src/watch-decision.js";

const author = { authorName: "Foreman Test", authorEmail: "foreman@example.com" };

async function runGit(cwd: string, args: string[]): Promise<string> {
  return exec("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author.authorName,
      GIT_AUTHOR_EMAIL: author.authorEmail,
      GIT_COMMITTER_NAME: author.authorName,
      GIT_COMMITTER_EMAIL: author.authorEmail,
    },
  });
}

describe("merge conflict resolution", () => {
  it("starts merge in Foreman, detects conflicts, blocks leftover markers, and creates a real 2-parent merge commit", async () => {
    const root = mkdtempSync(join(tmpdir(), "foreman-merge-"));
    try {
      const originDir = join(root, "origin.git");
      const repoDir = join(root, "repo");
      await runGit(root, ["init", "--bare", originDir]);
      await runGit(root, ["clone", originDir, repoDir]);
      await runGit(repoDir, ["checkout", "-b", "dev"]);
      writeFileSync(join(repoDir, "app.txt"), "line 1\nbase\n");
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "initial"]);
      await runGit(repoDir, ["push", "-u", "origin", "dev"]);

      await runGit(repoDir, ["checkout", "-b", "feat/pr"]);
      writeFileSync(join(repoDir, "app.txt"), "line 1\nfrom pr\n");
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "pr change"]);

      await runGit(repoDir, ["checkout", "dev"]);
      writeFileSync(join(repoDir, "app.txt"), "line 1\nfrom dev\n");
      await runGit(repoDir, ["add", "."]);
      await runGit(repoDir, ["commit", "-m", "dev change"]);
      await runGit(repoDir, ["push", "origin", "dev"]);

      await runGit(repoDir, ["checkout", "feat/pr"]);
      const git = new Git("", author);
      const ws = { root, repo: "org/test", repoDir, outDir: root, author };

      const started = await git.startMerge(ws, "dev");
      expect(started).toEqual({ clean: false, conflicted: ["app.txt"] });
      expect(await git.isMerging(ws)).toBe(true);

      await expect(git.finishMerge(ws, "merge dev")).rejects.toThrow("conflict markers");

      writeFileSync(join(repoDir, "app.txt"), "line 1\nfrom dev\nfrom pr\n");
      expect(await git.finishMerge(ws, "merge: resolve conflicts with dev (ENG-2834)")).toBe(true);
      expect(await git.isMerging(ws)).toBe(false);

      const parents = (await runGit(repoDir, ["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(" ");
      expect(parents).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts conflict updates against their own limit, separate from fix rounds", () => {
    const base: WatchState = {
      headSha: "abc123",
      reviewedHead: true,
      headAgeHours: 1,
      ciPending: false,
      open: 1,
      reasons: ["Merge conflict with dev"],
      rounds: 3,
      spentUsd: 0.9,
      notified: new Set(),
      hasConflict: true,
    };
    const limits = { fixRounds: 3, conflictRounds: 5, costCapUsd: 5, reviewWaitHours: 2 };
    expect(decideWatch(base, limits)).toEqual({ kind: "fix", round: 4, reasons: ["Merge conflict with dev"] });
    expect(decideWatch({ ...base, rounds: 7, conflictRounds: 4 }, limits)).toEqual({ kind: "fix", round: 8, reasons: ["Merge conflict with dev"] });
    expect(decideWatch({ ...base, rounds: 8, conflictRounds: 5 }, limits)).toEqual({ kind: "notify", notice: "fix-cap-reached" });
    expect(decideWatch({ ...base, hasConflict: false }, limits)).toEqual({ kind: "notify", notice: "fix-cap-reached" });
    expect(decideWatch({ ...base, hasConflict: false, rounds: 5, conflictRounds: 3 }, limits)).toEqual({ kind: "fix", round: 6, reasons: ["Merge conflict with dev"] });
    expect(decideWatch({ ...base, conflictRounds: 0 }, { ...limits, conflictRounds: 0 })).toEqual({ kind: "notify", notice: "fix-cap-reached" });
  });
});
