import { copyFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadRules, loadWorkerConfig } from "../src/config.js";
import type { Check } from "../src/doctor.js";
import type { OwnRepo } from "../src/github/client.js";
import { HttpStatusError } from "../src/http.js";
import { envValue, keyProblem, setEnvValue } from "../src/onboarding/env-file.js";
import type { LinearApi, SecretStore } from "../src/onboarding/keys-step.js";
import { createPrompt, type Prompt } from "../src/onboarding/prompt.js";
import { suggestVerify } from "../src/onboarding/verify-commands.js";
import { guidedSetup, type SetupDeps } from "../src/setup.js";
import { QUESTIONS } from "../src/setup-questions.js";
import { FakeGitHub } from "./fakes.js";

const EXAMPLES = [".env.example", "worker.config.example.yml", "worker.rules.example.yml"];
const MAX_ASKS = 150;

const LINEAR_KEY = /Paste it here/;
const PICK = /^Repos to add/;
const CHECKS = /^Checks to run/;
const BRANCH = /^Open pull requests into which branch/;
const SAVE = /^Save these rules/;
const AUTO = /^Should Foreman start/;
const CREATE = /^Create the label/;

type Answers = [RegExp, string[]][];

interface Script extends Prompt {
  asked: string[];
  said: string[];
  transcript(): string;
}

function script(answers: Answers = []): Script {
  const queues = answers.map(([pattern, list]) => ({ pattern, list: [...list] }));
  const asked: string[] = [];
  const said: string[] = [];
  const reply = async (text: string): Promise<string> => {
    asked.push(text);
    if (asked.length > MAX_ASKS) throw new Error(`asked too often, last: ${text}`);
    return queues.find((q) => q.list.length > 0 && q.pattern.test(text))?.list.shift() ?? "";
  };
  return {
    asked,
    said,
    line: reply,
    secret: reply,
    say: (text) => void said.push(text),
    close: () => {},
    transcript: () => [...said, ...asked].join("\n"),
  };
}

class FakeLinear implements LinearApi {
  teamList = [{ id: "t1", key: "ENG", name: "Engineering", usesEstimates: true }];
  states = [
    { name: "Backlog", type: "backlog" },
    { name: "Todo", type: "unstarted" },
    { name: "In Progress", type: "started" },
    { name: "In Review", type: "started" },
    { name: "Done", type: "completed" },
  ];
  labels = ["foreman", "On Hold", "Waiting"];
  created: string[] = [];

  async whoAmI() {
    return { name: "Sam", workspace: "Acme" };
  }

  async teams() {
    return this.teamList;
  }

  async teamStatuses(team: string) {
    return this.teamList.some((t) => t.key === team) ? this.states : [];
  }

  async teamLabels(_team: string, names: string[]) {
    return this.labels.filter((label) => names.some((n) => n.toLowerCase() === label.toLowerCase()));
  }

  async createLabel(_teamId: string, name: string) {
    this.created.push(name);
    this.labels.push(name);
  }

  async catalog() {
    return { statuses: this.states.map((s) => s.name), labels: this.labels };
  }
}

function memorySecrets(vault: Map<string, string> = new Map()): SecretStore {
  return {
    get: (key, env) => vault.get(key) ?? env[key] ?? null,
    set: (key, value) => void vault.set(key, value),
    inVault: (key) => vault.has(key),
  };
}

function project(): string {
  const folder = mkdtempSync(join(tmpdir(), "tw-onboarding-"));
  for (const name of EXAMPLES) copyFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(folder, name));
  return folder;
}

const read = (folder: string, name: string): string => readFileSync(join(folder, name), "utf8");
const rulesOf = (folder: string) => loadRules(join(folder, "worker.rules.yml"));
const configOf = (folder: string) => loadWorkerConfig(join(folder, "worker.config.yml"));
const snapshot = (folder: string): string[] => [".env", "worker.config.yml", "worker.rules.yml"].map((n) => read(folder, n));

function ownRepo(github: string, more: Partial<OwnRepo> = {}): OwnRepo {
  const name = github.split("/")[1]!;
  return { name, github, canPush: true, archived: false, description: "Something", private: true, defaultBranch: "dev", ...more };
}

function fakeGitHub(repos: OwnRepo[] = []): FakeGitHub {
  const github = new FakeGitHub();
  github.mine = repos;
  return github;
}

const signedIn = (): NodeJS.ProcessEnv => ({ LINEAR_API_KEY: "lin_api_ready", GITHUB_TOKEN: "ghp_ready" });

function deps(folder: string, prompt: Prompt, more: Partial<SetupDeps> = {}): SetupDeps {
  const linear = new FakeLinear();
  const github = fakeGitHub();
  return {
    folder,
    rulesPath: join(folder, "worker.rules.yml"),
    startsAfter: false,
    checks: async () => [],
    prompt,
    env: {},
    secrets: memorySecrets(),
    linear: () => linear,
    github: () => github,
    claudeLogin: async () => ({ state: "in", method: "" }),
    ...more,
  };
}

describe("guided setup files", () => {
  it("finishes a fresh folder with Enter at every prompt", async () => {
    const folder = project();
    const prompt = script();
    const result = await guidedSetup(deps(folder, prompt));
    expect(result.saved).toBe(false);
    expect(configOf(folder).repos).toEqual([]);
    expect(configOf(folder).excludedRepos).toEqual([]);
    expect(read(folder, "worker.rules.yml")).toBe(read(folder, "worker.rules.example.yml"));
    expect(envValue(read(folder, ".env"), "FOREMAN_DB_KEY")).toMatch(/^[0-9a-f]{48}$/);
    expect(envValue(read(folder, ".env"), "DASHBOARD_TOKEN")).toMatch(/^[0-9a-f]{48}$/);
    expect(statSync(join(folder, ".env")).mode & 0o777).toBe(0o600);
    expect(prompt.said).toContain("Skipped: this needs a working GitHub token.");
    expect(prompt.said).toContain("Everything is ready.");
    expect(prompt.transcript()).toContain("npm start");
  });

  it("never overwrites files or keys that exist", async () => {
    const folder = project();
    writeFileSync(join(folder, ".env"), "# mine\nDASHBOARD_TOKEN=abc\n");
    writeFileSync(join(folder, "worker.config.yml"), read(folder, "worker.config.example.yml"));
    writeFileSync(join(folder, "worker.rules.yml"), `# my rules\n${read(folder, "worker.rules.example.yml")}`);
    const before = snapshot(folder);
    await guidedSetup(deps(folder, script()));
    expect(snapshot(folder)).toEqual(before);
  });

  it("creates the folder for the rules file and ends the Docker way", async () => {
    const folder = project();
    const rulesPath = join(folder, "state", "config", "worker.rules.yml");
    const env: NodeJS.ProcessEnv = { FOREMAN_RUN_IN: "docker", DASHBOARD_PUBLIC_URL: "http://127.0.0.1:4400" };
    const prompt = script([[LINEAR_KEY, ["", "", "sk-ant-oat01-abc"]]]);
    await guidedSetup(deps(folder, prompt, { rulesPath, env }));
    expect(loadRules(rulesPath).confirmed).toBe(false);
    expect(envValue(read(folder, ".env"), "CLAUDE_CODE_OAUTH_TOKEN")).toBe("sk-ant-oat01-abc");
    expect(envValue(read(folder, ".env"), "FOREMAN_RUN_IN")).toBe("");
    expect(prompt.transcript()).toContain("docker compose up -d --force-recreate");
    expect(prompt.transcript()).toContain("Open http://127.0.0.1:4400 and unlock it");
    expect(prompt.transcript()).toContain(`worker.config.yml, ${rulesPath}`);
    expect(prompt.transcript()).toContain("docker compose run --rm foreman dry-run");
    expect(prompt.transcript()).not.toMatch(/npm (start|run)/);
  });

  it("prints failed checks before notes", async () => {
    const checks = async (): Promise<Check[]> => [
      { name: "note", ok: true, detail: "fine", fix: "could be better" },
      { name: "broken", ok: false, detail: "bad", fix: "mend it" },
    ];
    const prompt = script();
    await guidedSetup(deps(project(), prompt, { checks, startsAfter: true }));
    expect(prompt.said.indexOf("Still to fix:")).toBeLessThan(prompt.said.indexOf("Good to know:"));
    expect(prompt.said).not.toContain("Everything is ready.");
    expect(prompt.transcript()).not.toContain("Next: run");
  });
});

describe("guided setup keys", () => {
  it("asks again after a refused key and never shows it", async () => {
    const folder = project();
    const linear = (key: string) => {
      const fake = new FakeLinear();
      if (key.includes("refused")) fake.whoAmI = async () => Promise.reject(new Error("Linear 401: no"));
      return fake;
    };
    const github = (key: string) => {
      const fake = fakeGitHub();
      if (key.includes("refused")) fake.login = async () => Promise.reject(new HttpStatusError("no", 401));
      return fake;
    };
    const prompt = script([[LINEAR_KEY, ["lin_refused", "lin_good", "ghp_refused", "ghp_good"]]]);
    await guidedSetup(deps(folder, prompt, { linear, github }));
    expect(envValue(read(folder, ".env"), "LINEAR_API_KEY")).toBe("lin_good");
    expect(envValue(read(folder, ".env"), "GITHUB_TOKEN")).toBe("ghp_good");
    expect(prompt.transcript()).not.toMatch(/lin_refused|lin_good|ghp_refused|ghp_good/);
  });

  it("replaces a refused vault key in the vault", async () => {
    const folder = project();
    const vault = new Map([["LINEAR_API_KEY", "lin_old"]]);
    const linear = (key: string) => {
      const fake = new FakeLinear();
      if (key === "lin_old") fake.whoAmI = async () => Promise.reject(new Error("Linear 401: no"));
      return fake;
    };
    await guidedSetup(deps(folder, script([[LINEAR_KEY, ["lin_new"]]]), { linear, secrets: memorySecrets(vault) }));
    expect(vault.get("LINEAR_API_KEY")).toBe("lin_new");
    expect(envValue(read(folder, ".env"), "LINEAR_API_KEY")).toBe("");
  });
});

describe("guided setup repos and rules", () => {
  function twoRepos(): FakeGitHub {
    const github = fakeGitHub([ownRepo("acme/api"), ownRepo("acme/web", { description: "" })]);
    github.files = {
      "acme/api": { "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest" } }), "package-lock.json": "" },
      "acme/web": { "package.json": JSON.stringify({ scripts: { lint: "eslint" } }), "yarn.lock": "" },
    };
    return github;
  }

  async function fullRun(folder: string): Promise<Script> {
    const github = twoRepos();
    const prompt = script([
      [LINEAR_KEY, ["lin_good", "ghp_good"]],
      [PICK, ["1,2"]],
      [/^What is in acme\/web/, ["The web app"]],
      [AUTO, ["y"]],
    ]);
    const result = await guidedSetup(deps(folder, prompt, { github: () => github }));
    expect(result.saved).toBe(true);
    return prompt;
  }

  it("writes keys, repos, base branch and rules", async () => {
    const folder = project();
    await fullRun(folder);
    expect(envValue(read(folder, ".env"), "LINEAR_API_KEY")).toBe("lin_good");
    expect(configOf(folder).repos.map((r) => [r.name, r.about, r.verify])).toEqual([
      ["api", "Something", ["npm run typecheck", "npm test"]],
      ["web", "The web app", ["yarn lint"]],
    ]);
    expect(rulesOf(folder).pr.baseBranch).toBe("dev");
    expect(rulesOf(folder).confirmed).toBe(true);
    expect(rulesOf(folder).schedule.autoPick).toBe(true);
  });

  it("changes no bytes on a second run", async () => {
    const folder = project();
    await fullRun(folder);
    const before = snapshot(folder);
    const prompt = script();
    const result = await guidedSetup(deps(folder, prompt, { github: () => twoRepos() }));
    expect(result.saved).toBe(true);
    expect(snapshot(folder)).toEqual(before);
    expect(prompt.asked.some((q) => AUTO.test(q))).toBe(false);
  });

  it("keeps the chosen branch on Enter when another repo is added", async () => {
    const folder = project();
    await fullRun(folder);
    const github = fakeGitHub([ownRepo("acme/mobile", { defaultBranch: "main" })]);
    const prompt = script([[/^Add another repo/, ["y"]], [PICK, ["1"]]]);
    await guidedSetup(deps(folder, prompt, { github: () => github }));
    expect(configOf(folder).repos.map((r) => r.name)).toEqual(["api", "web", "mobile"]);
    expect(rulesOf(folder).pr.baseBranch).toBe("dev");
  });

  it("gives clashing and reserved repo names another name and takes a typed branch", async () => {
    const folder = project();
    const github = fakeGitHub([ownRepo("acme/out"), ownRepo("acme/api"), ownRepo("other/api")]);
    const prompt = script([[PICK, ["1 2 3"]], [BRANCH, ["release"]]]);
    await guidedSetup(deps(folder, prompt, { env: signedIn(), github: () => github }));
    expect(configOf(folder).repos.map((r) => r.name)).toEqual(["acme-out", "api", "other-api"]);
    expect(rulesOf(folder).pr.baseBranch).toBe("release");
  });

  it("refuses a repo without push access and asks again", async () => {
    const folder = project();
    const github = fakeGitHub([ownRepo("acme/locked", { canPush: false }), ownRepo("acme/api")]);
    const prompt = script([[PICK, ["acme/locked", "acme/api"]]]);
    await guidedSetup(deps(folder, prompt, { env: signedIn(), github: () => github }));
    expect(prompt.transcript()).toContain("cannot push to acme/locked");
    expect(configOf(folder).repos.map((r) => r.github)).toEqual(["acme/api"]);
  });

  it("warns when the token cannot read CI checks", async () => {
    const github = fakeGitHub([ownRepo("acme/api")]);
    github.checksBlocked.add("acme/api");
    const prompt = script([[PICK, ["1"]], [CHECKS, ["none"]]]);
    await guidedSetup(deps(project(), prompt, { env: signedIn(), github: () => github }));
    expect(prompt.transcript()).toContain("cannot read CI checks on acme/api");
  });

  it("creates a missing label only after yes and drops missing skip labels", async () => {
    const folder = project();
    const linear = new FakeLinear();
    linear.labels = [];
    await guidedSetup(deps(folder, script(), { env: signedIn(), linear: () => linear }));
    expect(linear.created).toEqual(["foreman"]);
    expect(rulesOf(folder).pick.skipLabels).toEqual([]);
    expect(rulesOf(folder).pick.requiredLabels).toEqual(["foreman"]);
  });

  it("creates no label after no and accepts none", async () => {
    const folder = project();
    const linear = new FakeLinear();
    linear.labels = [];
    const prompt = script([[CREATE, ["n"]], [/^Label to use instead/, ["none"]]]);
    await guidedSetup(deps(folder, prompt, { env: signedIn(), linear: () => linear }));
    expect(linear.created).toEqual([]);
    expect(rulesOf(folder).pick.requiredLabels).toEqual([]);
  });

  it("does not loop on Enter when a kept label does not exist", async () => {
    const folder = project();
    const linear = new FakeLinear();
    linear.labels = [];
    const prompt = script([[CREATE, ["n"]], [SAVE, ["c"]]]);
    await guidedSetup(deps(folder, prompt, { env: signedIn(), linear: () => linear }));
    expect(linear.created).toEqual([]);
    expect(rulesOf(folder).pick.requiredLabels).toEqual(["foreman"]);
  });

  it("lets the rules be changed with c", async () => {
    const folder = project();
    const ask = QUESTIONS.find((q) => q.key === "maxEstimate")!.ask;
    const prompt = script([[SAVE, ["c"]], [new RegExp(`^${ask.replace(/[()"]/g, "\\$&")}`), ["5"]]]);
    await guidedSetup(deps(folder, prompt, { env: signedIn() }));
    expect(rulesOf(folder).pick.maxEstimate).toBe(5);
  });

  it("saves nothing after no", async () => {
    const folder = project();
    const result = await guidedSetup(deps(folder, script([[SAVE, ["n"]]]), { env: signedIn() }));
    expect(result.saved).toBe(false);
    expect(read(folder, "worker.rules.yml")).toBe(read(folder, "worker.rules.example.yml"));
  });

  it("clears estimate limits for a team without estimates", async () => {
    const folder = project();
    const linear = new FakeLinear();
    linear.teamList[0]!.usesEstimates = false;
    await guidedSetup(deps(folder, script(), { env: signedIn(), linear: () => linear }));
    expect(rulesOf(folder).pick.maxEstimate).toBeNull();
    expect(rulesOf(folder).pick.allowNoEstimate).toBe(true);
  });

  it("keeps the comment beside a value it changes", async () => {
    const folder = project();
    const example = read(folder, "worker.rules.example.yml");
    writeFileSync(join(folder, "worker.rules.yml"), example.replace("maxEstimate: 3", "maxEstimate: 3 # small ones"));
    const linear = new FakeLinear();
    linear.teamList[0]!.usesEstimates = false;
    await guidedSetup(deps(folder, script(), { env: signedIn(), linear: () => linear }));
    expect(rulesOf(folder).pick.maxEstimate).toBeNull();
    expect(read(folder, "worker.rules.yml")).toContain("# small ones");
  });

  it("proposes statuses the team has", async () => {
    const folder = project();
    const linear = new FakeLinear();
    linear.states = [
      { name: "Ideas", type: "backlog" },
      { name: "Ready", type: "unstarted" },
      { name: "Doing", type: "started" },
      { name: "Code Review", type: "started" },
      { name: "Testing", type: "started" },
    ];
    await guidedSetup(deps(folder, script(), { env: signedIn(), linear: () => linear }));
    expect(rulesOf(folder).pick.statuses).toEqual(["Ready"]);
    expect(rulesOf(folder).statuses.working).toBe("Doing");
    expect(rulesOf(folder).statuses.done).toBe("Code Review");
  });
});

describe("verify suggestions", () => {
  async function suggest(files: Record<string, string>): Promise<string[]> {
    const github = fakeGitHub();
    github.files = { "acme/api": files };
    return suggestVerify(github, "acme/api");
  }

  const manifest = (scripts: Record<string, string>): string => JSON.stringify({ scripts });

  it("follows the lockfile", async () => {
    const all = manifest({ tsc: "tsc", lint: "eslint", test: "vitest" });
    expect(await suggest({ "package.json": all, "pnpm-lock.yaml": "" })).toEqual(["pnpm run tsc", "pnpm run lint", "pnpm test"]);
    expect(await suggest({ "package.json": manifest({ test: "bun test" }), "bun.lockb": "" })).toEqual(["bun run test"]);
  });

  it("skips the empty npm test script", async () => {
    const scripts = manifest({ test: 'echo "Error: no test specified" && exit 1', lint: "eslint" });
    expect(await suggest({ "package.json": scripts })).toEqual(["npm run lint"]);
  });

  it("knows Python, Go and Rust", async () => {
    expect(await suggest({ "requirements-dev.txt": "pytest==8" })).toEqual(["pytest"]);
    expect(await suggest({ "go.mod": "", "Cargo.toml": "" })).toEqual(["go test ./...", "cargo test"]);
  });

  it("suggests nothing when a file cannot be read", async () => {
    expect(await suggest({ "package.json": "not json" })).toEqual([]);
  });
});

describe("env file helpers", () => {
  it("replaces, uncomments or appends one line", () => {
    expect(setEnvValue("A=\nB=2\n", "A", "1")).toBe("A=1\nB=2\n");
    expect(setEnvValue("# x\n# A=\nB=2", "A", "1")).toBe("# x\nA=1\nB=2");
    expect(setEnvValue("B=2", "A", "1")).toBe("B=2\nA=1\n");
    expect(setEnvValue("A=old\r\nB=2\r\n", "A", "new")).toBe("A=new\r\nB=2\r\n");
  });

  it("refuses keys that would be read wrongly", () => {
    for (const bad of ["", "a b", 'a"b', "a#b", "a$b", "a\\b", "abç"]) expect(keyProblem(bad)).not.toBeNull();
    expect(keyProblem("ghp_abc-123")).toBeNull();
  });
});

describe("terminal prompt", () => {
  it("does not show a secret while it is typed", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const output = new PassThrough();
    let shown = "";
    output.on("data", (chunk) => (shown += String(chunk)));
    const prompt = createPrompt(input, output);
    const answer = prompt.secret("Key: ");
    input.write("abc\r");
    expect(await answer).toBe("abc");
    expect(shown).toContain("Key: ");
    expect(shown).not.toContain("abc");
    prompt.close();
  });
});

describe("piped prompt", () => {
  it("reads line by line and stops clearly at the end of input", async () => {
    const input = new PassThrough();
    input.end("first\n");
    const prompt = createPrompt(input, new PassThrough());
    expect(await prompt.line("one: ")).toBe("first");
    await expect(prompt.secret("two: ")).rejects.toThrow("Setup stopped before all answers were given");
    prompt.close();
  });
});
