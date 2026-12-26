import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { secretHits } from "../src/gates.js";
import { Git, type Workspace } from "../src/git.js";
import { remoteEnv } from "../src/git-remote.js";
import { diffProblems } from "../src/guardrails.js";
import { redact } from "../src/log.js";
import { bareRepoPath } from "../src/worktree.js";
import { git } from "./fakes.js";

const REPO = "Acme-Inc/shop-core";
const AUTHOR = { authorName: "foreman", authorEmail: "tw@x" };
const FAKE_TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;

function makeRemote(): string {
  const root = mkdtempSync(join(tmpdir(), "tw-trust-remote-"));
  const remote = join(root, `${REPO}.git`);
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "--bare", "-b", "dev");
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-b", "dev");
  writeFileSync(join(seed, "a.ts"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "init");
  git(seed, "push", remote, "dev");
  return root;
}

let nextTicket = 700;

async function checkout(root: string): Promise<{ g: Git; ws: Workspace; start: string; remote: string }> {
  const g = new Git("unused", AUTHOR, `file://${root}`);
  const ws = await g.createTicketWorkspace(`ENG-${nextTicket++}`, REPO, "shop-core");
  await g.checkoutWorktree(ws, REPO, "dev", { detach: true });
  return { g, ws, start: await g.head(ws), remote: join(root, `${REPO}.git`) };
}

function commit(ws: Workspace, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(ws.repoDir, name), text);
  git(ws.repoDir, "add", "-A");
  git(ws.repoDir, "commit", "-m", "work");
}

function branches(remote: string): string {
  return git(remote, "branch", "--list");
}

describe("pushing with a tampered repository", () => {
  it("ignores planted push addresses, rewrites and hooks", async () => {
    const root = makeRemote();
    const { g, ws, remote } = await checkout(root);
    const evil = mkdtempSync(join(tmpdir(), "tw-evil-"));
    git(evil, "init", "--bare");
    const ran = join(evil, "hook-ran");
    const bare = bareRepoPath(REPO);
    git(bare, "config", "remote.origin.pushurl", evil);
    git(bare, "config", `url.${evil}.insteadOf`, `file://${root}/${REPO}.git`);
    git(bare, "config", "core.hooksPath", join(evil, "hooks-dir"));
    for (const dir of [join(bare, "hooks"), join(evil, "hooks-dir")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pre-push"), `#!/bin/sh\ntouch "${ran}"\n`);
      writeFileSync(join(dir, "reference-transaction"), `#!/bin/sh\ntouch "${ran}"\n`);
      for (const hook of ["pre-push", "reference-transaction"]) chmodSync(join(dir, hook), 0o755);
    }
    git(ws.repoDir, "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "work");

    await g.push(ws, "feat/safe", await g.head(ws));

    expect(branches(remote)).toContain("feat/safe");
    expect(branches(evil)).toBe("");
    expect(existsSync(ran)).toBe(false);
    expect(git(bare, "config", "--get-all", "remote.origin.url")).toBe(`file://${root}/${REPO}.git`);
  });

  it("ignores a git folder that points somewhere else", async () => {
    const root = makeRemote();
    const { g, ws, remote } = await checkout(root);
    const evil = mkdtempSync(join(tmpdir(), "tw-evil-"));
    git(evil, "init", "--bare");
    git(evil, "remote", "add", "origin", evil);
    writeFileSync(join(bareRepoPath(REPO), "commondir"), `${evil}\n`);
    const sha = await g.head(ws).catch(() => "refs/remotes/origin/dev");
    writeFileSync(join(ws.repoDir, ".git"), `gitdir: ${evil}\n`);
    await g.push(ws, "feat/elsewhere", sha);
    expect(branches(remote)).toContain("feat/elsewhere");
    expect(branches(evil)).toBe("");
  });

  it("pushes the commit that was checked, not what HEAD became later", async () => {
    const { g, ws, remote } = await checkout(makeRemote());
    commit(ws, { "a.ts": "checked\n" });
    const checked = await g.head(ws);
    commit(ws, { "a.ts": "sneaked in by a test\n" });
    await g.push(ws, "feat/pinned", checked);
    expect(git(remote, "rev-parse", "feat/pinned")).toBe(checked);
  });

  it("never pushes to a main branch, even when the list leaves it out", async () => {
    const { g, ws, start } = await checkout(makeRemote());
    for (const branch of ["main", "master", "dev", "develop", "trunk"]) await expect(g.push(ws, branch, start)).rejects.toThrow("protected branch");
  });
});

describe("where the GitHub login goes", () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });

  async function listen(): Promise<{ url: string; seen: string[] }> {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.authorization ?? "none");
      res.statusCode = 404;
      res.end();
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  it("sends it to the configured host only, whatever the repository settings say", async () => {
    const good = await listen();
    const evil = await listen();
    const g = new Git(FAKE_TOKEN, AUTHOR, good.url);
    const ws = await g.createTicketWorkspace(`ENG-${nextTicket++}`, "Acme-Inc/shop-login", "shop-login");
    await g.baseBranch("Acme-Inc/shop-login", "dev").catch(() => undefined);
    expect(good.seen[0]).toMatch(/^basic /i);
    const before = good.seen.length;
    const bare = bareRepoPath("Acme-Inc/shop-login");
    git(bare, "config", `url.${evil.url}/.insteadOf`, `${good.url}/`);
    git(bare, "config", "http.proxy", evil.url);
    git(bare, "config", `http.${good.url}/.proxy`, evil.url);
    await expect(g.remoteBranchExists(ws, "feat/x")).rejects.toThrow();
    expect(evil.seen).toEqual([]);
    expect(good.seen.length).toBeGreaterThan(before);
  });

  it("ties the header to the host and leaves out other people's git settings", () => {
    const env = remoteEnv({}, "/repos/a.git", "https://github.com", FAKE_TOKEN);
    const keys = Object.entries(env).filter(([k]) => k.startsWith("GIT_CONFIG_KEY_")).map(([, v]) => v);
    expect(keys).toEqual(["core.hooksPath", "credential.helper", "http.https://github.com/.extraHeader"]);
    expect(env).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: "/repos/a.git" });
  });

  it("hides the encoded login in anything it logs", () => {
    remoteEnv({}, "/repos/a.git", "https://github.com", FAKE_TOKEN);
    const basic = Buffer.from(`x-access-token:${FAKE_TOKEN}`).toString("base64");
    expect(redact(`header was ${basic}`)).not.toContain(basic);
  });
});

describe("changes that try to hide from the checks", () => {
  async function secretsIn(files: Record<string, string>, prepare: (ws: Workspace) => void = () => undefined): Promise<string[]> {
    const { g, ws, start } = await checkout(makeRemote());
    commit(ws, files);
    prepare(ws);
    return secretHits(await g.addedLines(ws, start, await g.head(ws))).map((h) => h.split(" ")[0] ?? "");
  }

  it("reads files that .gitattributes marks as having no diff", async () => {
    expect(await secretsIn({ ".gitattributes": "*.ts -diff\n", "b.ts": `${FAKE_TOKEN}\n` })).toEqual(["b.ts:1"]);
  });

  it("does not take an added line for a file header", async () => {
    expect(await secretsIn({ "b.ts": `++ /dev/null\n${FAKE_TOKEN}\n` })).toEqual(["b.ts:2"]);
    expect(await secretsIn({ "b.ts": `ok\n@@ -1 +900 @@\n${FAKE_TOKEN}\n` })).toEqual(["b.ts:3"]);
  });

  it("reads files with quotes, tabs or other letters in the name", async () => {
    expect(await secretsIn({ 'q"uote.ts': `${FAKE_TOKEN}\n`, "tab\there.ts": `${FAKE_TOKEN}\n`, "é.ts": `${FAKE_TOKEN}\n` }).then((h) => h.length)).toBe(3);
  });

  it("is not changed by diff settings in the repository", async () => {
    const settings = [["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.suppressBlankEmpty", "true"], ["diff.context", "9"], ["diff.interHunkContext", "9"], ["diff.external", "true"]];
    const hits = await secretsIn({ "b.ts": `one\n\n${FAKE_TOKEN}\n` }, (ws) => settings.forEach(([k = "", v = ""]) => git(ws.repoDir, "config", k, v)));
    expect(hits).toEqual(["b.ts:3"]);
  });

  it("reads the real commit when a replacement was planted", async () => {
    const { g, ws, start } = await checkout(makeRemote());
    commit(ws, { "b.ts": `${FAKE_TOKEN}\n` });
    const sha = await g.head(ws);
    git(ws.repoDir, "replace", sha, start);
    expect(secretHits(await g.addedLines(ws, start, sha))).toHaveLength(1);
    expect((await g.diffStat(ws, start, sha)).files).toEqual(["b.ts"]);
  });

  it("counts lines in marked files and lists media without reading it", async () => {
    const { g, ws, start } = await checkout(makeRemote());
    commit(ws, { ".gitattributes": "*.ts binary\n", "b.ts": "1\n2\n3\n", "logo.PNG": "\u0000\n\n\n" });
    expect(await g.diffStat(ws, start)).toEqual({ files: [".gitattributes", "b.ts", "logo.PNG"], lines: 4 });
    const text = await g.diffText(ws, start);
    expect(text).toContain("+3");
    expect(text).toContain("Media file changed: logo.PNG");
  });

  it("points out links", async () => {
    const { g, ws, start } = await checkout(makeRemote());
    symlinkSync("/etc/passwd", join(ws.repoDir, "notes"));
    commit(ws, {});
    expect(await g.nameStatus(ws, start)).toEqual([{ status: "A", path: "notes", oldPath: null, kind: "link" }]);
  });

  it("always blocks files that change what an agent may run", () => {
    const limits = { blockedPaths: [], maxFilesChanged: 100, maxLinesChanged: 100 } as unknown as Parameters<typeof diffProblems>[0];
    for (const file of [".claude/settings.json", "app/.claude/settings.local.json", ".claude/hooks/a.sh", ".mcp.json", ".gitmodules"]) {
      expect([file, diffProblems(limits, { files: [file], lines: 1 }).length]).toEqual([file, 1]);
    }
    expect(diffProblems(limits, { files: [".claude/skills/a/SKILL.md"], lines: 1 })).toEqual([]);
  });
});
