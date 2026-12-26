import type { ClaudeLogin } from "./claude-login.js";
import { keyProblem } from "./env-file.js";
import type { KeyStore } from "./keys-step.js";
import { ANTHROPIC_KEY_PAGE } from "./links.js";
import { choose, type Prompt } from "./prompt.js";

export interface ClaudeStepDeps {
  prompt: Prompt;
  keys: KeyStore;
  env: NodeJS.ProcessEnv;
  claudeLogin(env: NodeJS.ProcessEnv): Promise<ClaudeLogin>;
}

const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const API_KEY = "ANTHROPIC_API_KEY";

export function inDocker(env: NodeJS.ProcessEnv): boolean {
  return env.FOREMAN_RUN_IN === "docker";
}

function sayHowToSignIn(prompt: Prompt, state: ClaudeLogin["state"]): void {
  if (state === "missing") {
    prompt.say("Claude Code is not installed. Run this: npm install -g @anthropic-ai/claude-code");
    prompt.say("Then run claude and sign in.");
    return;
  }
  prompt.say("Claude Code is not signed in. Run claude in another terminal and sign in.");
}

function sayResult(prompt: Prompt, state: ClaudeLogin["state"]): void {
  if (state === "in") {
    prompt.say("Claude Code is signed in.");
    return;
  }
  if (state === "unknown") {
    prompt.say("Could not check the Claude sign in. Run claude once to make sure it works.");
    return;
  }
  const what = state === "missing" ? "install Claude Code and sign in" : "sign in to Claude Code";
  prompt.say(`Still to do before the first ticket: ${what}.`);
}

async function checkLocalLogin(d: ClaudeStepDeps): Promise<void> {
  const first = await d.claudeLogin(d.env);
  if (first.state === "in" || first.state === "unknown") {
    sayResult(d.prompt, first.state);
    return;
  }
  sayHowToSignIn(d.prompt, first.state);
  const answer = (await d.prompt.line("Press Enter when done, or type skip: ")).trim().toLowerCase();
  if (answer === "skip") {
    sayResult(d.prompt, first.state);
    return;
  }
  sayResult(d.prompt, (await d.claudeLogin(d.env)).state);
}

async function variableFor(prompt: Prompt, value: string): Promise<string> {
  if (value.startsWith("sk-ant-oat")) return TOKEN;
  if (value.startsWith("sk-ant-api")) return API_KEY;
  const picked = await choose(prompt, "Which of the two is it?", ["A token from claude setup-token", "An API key"], 0);
  return picked === 1 ? API_KEY : TOKEN;
}

function explainDockerKey(prompt: Prompt): void {
  prompt.say("Docker cannot use the Claude sign in on your computer, so it needs one of these:");
  prompt.say("  A token that uses your Claude subscription: run claude setup-token");
  prompt.say(`  Or an API key, paid per use: ${ANTHROPIC_KEY_PAGE}`);
}

async function askDockerKey(d: ClaudeStepDeps): Promise<void> {
  explainDockerKey(d.prompt);
  for (;;) {
    const value = (await d.prompt.secret("Paste it here, it stays hidden (Enter to skip): ")).trim();
    if (value === "") {
      d.prompt.say("You can add it later: run setup again.");
      return;
    }
    const problem = keyProblem(value);
    if (problem) {
      d.prompt.say(problem);
      continue;
    }
    const name = await variableFor(d.prompt, value);
    d.keys.save(name, value);
    d.prompt.say(`Saved as ${name}. Only a first run proves that it works.`);
    return;
  }
}

async function checkDockerKey(d: ClaudeStepDeps): Promise<void> {
  const found = [TOKEN, API_KEY].find((name) => d.keys.get(name));
  if (!found) return askDockerKey(d);
  d.prompt.say(`Claude is set up with ${found}.`);
}

export async function claudeStep(d: ClaudeStepDeps, engine: string): Promise<void> {
  if (engine !== "claude-code") {
    d.prompt.say(`Nothing to set up for Claude: your rules use ${engine}.`);
    return;
  }
  if (inDocker(d.env)) return checkDockerKey(d);
  return checkLocalLogin(d);
}
