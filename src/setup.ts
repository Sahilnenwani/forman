import { loadRules } from "./config.js";
import type { Check } from "./doctor.js";
import { GitHub } from "./github/client.js";
import { errorMessage } from "./log.js";
import { claudeLogin, type ClaudeLogin } from "./onboarding/claude-login.js";
import { claudeStep, inDocker } from "./onboarding/claude-step.js";
import { configPath, createMissingFiles, ensureMasterKey, loadSavedEnv } from "./onboarding/files.js";
import { connectService, githubService, keyStore, linearService, vaultSecrets, type GitHubSetupApi, type LinearApi, type SecretStore } from "./onboarding/keys-step.js";
import { createPrompt, type Prompt } from "./onboarding/prompt.js";
import { reposStep } from "./onboarding/repos-step.js";
import { ticketsStep } from "./onboarding/tickets-step.js";
import { LinearTracker } from "./tracker/linear.js";

const DOCKER_ADDRESS = "http://127.0.0.1:4318";

export interface SetupOptions {
  folder: string;
  rulesPath: string;
  startsAfter: boolean;
  checks(): Promise<Check[]>;
}

export interface SetupDeps extends SetupOptions {
  prompt: Prompt;
  env: NodeJS.ProcessEnv;
  secrets: SecretStore;
  linear(key: string): LinearApi;
  github(key: string): GitHubSetupApi;
  claudeLogin(env: NodeJS.ProcessEnv): Promise<ClaudeLogin>;
}

function heading(prompt: Prompt, step: number, title: string): void {
  prompt.say(`\n${step} of 5  ${title}`);
}

function prepareFiles({ prompt, folder, rulesPath, env }: SetupDeps): void {
  const made = createMissingFiles(folder, rulesPath, env);
  loadSavedEnv(folder, env);
  if (made.length > 0) prompt.say(`Made these files for you: ${made.join(", ")}`);
  if (ensureMasterKey(folder, env)) prompt.say("Made the two secret keys Foreman needs and saved them in .env.");
}

function describeCheck(check: Check): string[] {
  const lines = [`  ${check.name}: ${check.detail}`];
  if (check.fix) lines.push(`    ${check.fix}`);
  return lines;
}

function sayChecks(prompt: Prompt, title: string, checks: Check[]): void {
  if (checks.length === 0) return;
  prompt.say(title);
  for (const line of checks.flatMap(describeCheck)) prompt.say(line);
}

async function reportChecks({ prompt, checks }: SetupDeps): Promise<void> {
  let results: Check[];
  try {
    results = await checks();
  } catch (err) {
    prompt.say(`Could not run the final checks: ${errorMessage(err)}`);
    return;
  }
  const failed = results.filter((c) => !c.ok);
  sayChecks(prompt, "Still to fix:", failed);
  sayChecks(prompt, "Good to know:", results.filter((c) => c.ok && c.fix));
  if (failed.length === 0) prompt.say("Everything is ready.");
}

function dockerNextSteps(env: NodeJS.ProcessEnv): string[] {
  return [
    "Next: run docker compose up -d --force-recreate",
    `Open ${env.DASHBOARD_PUBLIC_URL || DOCKER_ADDRESS} and unlock it with DASHBOARD_TOKEN from the .env file.`,
    "docker compose run --rm foreman dry-run shows which tickets it would take and changes nothing.",
  ];
}

function nextSteps({ startsAfter, env }: SetupDeps): string[] {
  if (startsAfter) return [];
  if (inDocker(env)) return dockerNextSteps(env);
  return ["Next: run npm start", "Open the link it prints.", "npm run dry-run shows which tickets it would take and changes nothing."];
}

async function finish(d: SetupDeps): Promise<void> {
  d.prompt.say("");
  await reportChecks(d);
  for (const line of nextSteps(d)) d.prompt.say(line);
}

export async function guidedSetup(d: SetupDeps): Promise<{ saved: boolean }> {
  const { prompt, env, folder, rulesPath } = d;
  prompt.say("Let's set up Foreman. Press Enter to keep the value in brackets or to skip a step.");
  prepareFiles(d);
  const keys = keyStore(folder, env, d.secrets);

  heading(prompt, 1, "Linear");
  const linear = await connectService(prompt, keys, linearService(d.linear));

  heading(prompt, 2, "GitHub");
  const github = await connectService(prompt, keys, githubService(d.github));

  heading(prompt, 3, "Claude");
  await claudeStep({ prompt, keys, env, claudeLogin: d.claudeLogin }, loadRules(rulesPath).engine);

  heading(prompt, 4, "Repos");
  if (github) await reposStep({ prompt, github, rulesPath, configPath: configPath(folder) });
  else prompt.say("Skipped: this needs a working GitHub token.");

  heading(prompt, 5, "Tickets");
  let saved = false;
  if (linear) saved = await ticketsStep({ prompt, linear, rulesPath });
  else prompt.say("Skipped: this needs a working Linear key. Your current rules stay as they are.");

  await finish(d);
  return { saved };
}

export async function runSetup(options: SetupOptions): Promise<{ saved: boolean }> {
  const prompt = createPrompt();
  try {
    return await guidedSetup({
      ...options,
      prompt,
      env: process.env,
      secrets: vaultSecrets,
      linear: (key) => new LinearTracker(key),
      github: (key) => new GitHub(key),
      claudeLogin,
    });
  } finally {
    prompt.close();
  }
}
