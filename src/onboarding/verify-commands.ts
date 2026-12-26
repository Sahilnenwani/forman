import type { GitHubSetupApi } from "./keys-step.js";

type Reader = Pick<GitHubSetupApi, "rootFiles" | "readText">;
type Runner = "npm" | "yarn" | "pnpm" | "bun";

const RUNNER_LOCKFILES: [string, Runner][] = [
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
  ["yarn.lock", "yarn"],
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
];

const SCRIPT_CHOICES = [["typecheck", "type-check", "tsc"], ["lint"], ["test"]];
const NO_TEST_SCRIPT = 'echo "Error: no test specified" && exit 1';

function runnerFor(files: string[]): Runner {
  return RUNNER_LOCKFILES.find(([file]) => files.includes(file))?.[1] ?? "npm";
}

function scriptCommand(runner: Runner, script: string): string {
  if (runner === "yarn") return `yarn ${script}`;
  if (script === "test" && runner !== "bun") return `${runner} test`;
  return `${runner} run ${script}`;
}

async function nodeCommands(github: Reader, repo: string, files: string[]): Promise<string[]> {
  if (!files.includes("package.json")) return [];
  const parsed = JSON.parse(await github.readText(repo, "package.json")) as { scripts?: Record<string, string> };
  const scripts = parsed.scripts ?? {};
  const usable = (name: string) => Object.hasOwn(scripts, name) && scripts[name] !== NO_TEST_SCRIPT;
  const runner = runnerFor(files);
  return SCRIPT_CHOICES.flatMap((names) => names.filter(usable).slice(0, 1)).map((name) => scriptCommand(runner, name));
}

async function usesPytest(github: Reader, repo: string, files: string[]): Promise<boolean> {
  if (files.includes("pytest.ini")) return true;
  const candidates = files.filter((f) => f === "pyproject.toml" || /^requirements.*\.txt$/.test(f));
  for (const file of candidates) {
    if (/pytest/i.test(await github.readText(repo, file))) return true;
  }
  return false;
}

export async function suggestVerify(github: Reader, repo: string): Promise<string[]> {
  try {
    const files = await github.rootFiles(repo);
    const commands = await nodeCommands(github, repo, files);
    if (await usesPytest(github, repo, files)) commands.push("pytest");
    if (files.includes("go.mod")) commands.push("go test ./...");
    if (files.includes("Cargo.toml")) commands.push("cargo test");
    return commands;
  } catch {
    return [];
  }
}
