import type { Rules } from "../config.js";
import { runsInDocker } from "../doctor.js";
import { rulesAccepted } from "./status.js";

export interface StartFacts {
  command: string;
  dashboard: boolean;
  manual: boolean;
  fixtures: boolean;
  hasConfig: boolean;
  terminal: boolean;
}

export type StartPlan = "go" | "setup" | "ask" | "no-config" | "not-confirmed";

const WORKS_UNCONFIRMED = new Set(["watch-once", "doctor", "reclaim", "dashboard", "dry-run"]);

const START_ERRORS: Record<"no-config" | "not-confirmed", string> = {
  "no-config": "Foreman is not set up in this folder yet (no worker.config.yml).",
  "not-confirmed": "The rules for picking tickets are not confirmed yet.",
};

export function startError(plan: keyof typeof START_ERRORS, setupCommand: string): Error {
  return new Error(`${START_ERRORS[plan]} Run: ${setupCommand}`);
}

export function planBeforeConfig(facts: StartFacts): StartPlan {
  if (facts.hasConfig) return "go";
  return facts.terminal ? "setup" : "no-config";
}

export function planBeforeWork(facts: StartFacts, rules: Rules, setupJustRan: boolean): StartPlan {
  if (WORKS_UNCONFIRMED.has(facts.command) || facts.manual || facts.fixtures || rulesAccepted(rules)) return "go";
  const startsManual = facts.command === "daemon" && facts.dashboard;
  if (startsManual) return facts.terminal && !setupJustRan ? "ask" : "go";
  return facts.terminal && !setupJustRan ? "setup" : "not-confirmed";
}

export function startsManually(rules: Rules, manualFlag: boolean): boolean {
  if (rules.schedule.autoPick !== null) return !rules.schedule.autoPick;
  return manualFlag || !rules.confirmed;
}

export function addressToOpen(url: string, env: NodeJS.ProcessEnv): string {
  if (!runsInDocker(env) || !env.DASHBOARD_PUBLIC_URL) return url;
  const note = url.split(" ").slice(1).join(" ");
  return `${env.DASHBOARD_PUBLIC_URL} ${note}`.trim();
}
