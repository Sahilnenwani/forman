import type { GitHubApi } from "../github/client.js";
import { HttpStatusError } from "../http.js";
import type { LinearTracker } from "../tracker/linear.js";
import { getSecret, listSecretStatus, setSecret } from "../vault.js";
import { keyProblem } from "./env-file.js";
import { saveEnvValue } from "./files.js";
import { CLASSIC_TOKEN_PAGE, fineGrainedTokenPage, LINEAR_KEY_PAGE } from "./links.js";
import { yesNo, type Prompt } from "./prompt.js";

export type LinearApi = Pick<LinearTracker, "whoAmI" | "teams" | "teamStatuses" | "teamLabels" | "createLabel" | "catalog">;
export type GitHubSetupApi = Pick<GitHubApi, "login" | "myRepos" | "repo" | "rootFiles" | "readText" | "canReadChecks">;

export interface SecretStore {
  get(key: string, env: NodeJS.ProcessEnv): string | null;
  set(key: string, value: string, env: NodeJS.ProcessEnv): void;
  inVault(key: string, env: NodeJS.ProcessEnv): boolean;
}

export const vaultSecrets: SecretStore = {
  get: getSecret,
  set: setSecret,
  inVault: (key, env) => listSecretStatus(env).some((s) => s.key === key && s.source === "vault"),
};

export interface KeyStore {
  get(name: string): string | null;
  save(name: string, value: string): void;
}

export function keyStore(folder: string, env: NodeJS.ProcessEnv, secrets: SecretStore): KeyStore {
  return {
    get: (name) => secrets.get(name, env),
    save(name, value) {
      if (secrets.inVault(name, env)) secrets.set(name, value, env);
      else saveEnvValue(folder, env, name, value);
    },
  };
}

export interface Service<T> {
  key: string;
  name: string;
  intro: string[];
  connect(value: string): T;
  signIn(client: T): Promise<string>;
}

export function linearService(connect: (key: string) => LinearApi): Service<LinearApi> {
  return {
    key: "LINEAR_API_KEY",
    name: "Linear",
    intro: [`Open ${LINEAR_KEY_PAGE} and create a personal API key.`],
    connect,
    async signIn(linear) {
      const me = await linear.whoAmI();
      return `Signed in to Linear as ${me.name} (${me.workspace})`;
    },
  };
}

export function githubService(connect: (key: string) => GitHubSetupApi): Service<GitHubSetupApi> {
  return {
    key: "GITHUB_TOKEN",
    name: "GitHub",
    intro: [
      "Make a token in one of these two ways.",
      `(a) Fine-grained, only for the repos you choose: ${fineGrainedTokenPage()}`,
      `(b) Classic with the repo scope, all your repos and CI checks on private ones: ${CLASSIC_TOKEN_PAGE}`,
    ],
    connect,
    signIn: async (github) => `Signed in to GitHub as ${await github.login()}`,
  };
}

type Attempt<T> = { state: "in"; client: T } | { state: "refused" } | { state: "unreachable" };

function isRefused(err: unknown): boolean {
  if (err instanceof HttpStatusError) return err.status === 401 || err.status === 403;
  if (!(err instanceof Error)) return false;
  return /^(GitHub (rejected|refused)|Linear (400|401|403)\b)/.test(err.message);
}

async function attempt<T>(prompt: Prompt, service: Service<T>, value: string): Promise<Attempt<T>> {
  try {
    const client = service.connect(value);
    prompt.say(await service.signIn(client));
    return { state: "in", client };
  } catch (err) {
    if (isRefused(err)) {
      prompt.say(`${service.name} did not accept that key. Check that it was copied in full and has not expired.`);
      return { state: "refused" };
    }
    prompt.say(`Could not reach ${service.name}. Check your internet connection.`);
    return { state: "unreachable" };
  }
}

async function attemptWithRetry<T>(prompt: Prompt, service: Service<T>, value: string): Promise<Attempt<T>> {
  for (;;) {
    const result = await attempt(prompt, service, value);
    if (result.state !== "unreachable") return result;
    if (!(await yesNo(prompt, "Try again?", false))) return result;
  }
}

function sayLater(prompt: Prompt): void {
  prompt.say("You can add it later: run setup again.");
}

async function askForKey<T>(prompt: Prompt, keys: KeyStore, service: Service<T>): Promise<T | null> {
  for (const line of service.intro) prompt.say(line);
  for (;;) {
    const value = (await prompt.secret("Paste it here, it stays hidden (Enter to skip): ")).trim();
    if (value === "") {
      sayLater(prompt);
      return null;
    }
    const problem = keyProblem(value);
    if (problem) {
      prompt.say(problem);
      continue;
    }
    const result = await attemptWithRetry(prompt, service, value);
    if (result.state !== "in") continue;
    keys.save(service.key, value);
    return result.client;
  }
}

export async function connectService<T>(prompt: Prompt, keys: KeyStore, service: Service<T>): Promise<T | null> {
  const current = keys.get(service.key);
  if (!current) return askForKey(prompt, keys, service);
  const result = await attemptWithRetry(prompt, service, current);
  if (result.state === "in") return result.client;
  if (result.state === "refused") return askForKey(prompt, keys, service);
  prompt.say("Your saved key is unchanged.");
  sayLater(prompt);
  return null;
}
