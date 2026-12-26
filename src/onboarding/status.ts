import type { Rules, WorkerConfig } from "../config.js";
import type { Check } from "../doctor.js";

export type SetupStepId = "keys" | "repos" | "rules";

export interface SetupStep {
  id: SetupStepId;
  title: string;
  done: boolean;
  detail: string;
}

export interface CheckReport {
  at: string;
  results: Check[];
}

export interface SetupStatus {
  finished: boolean;
  steps: SetupStep[];
  pick: Pick<Rules["pick"], (typeof SHOWN_PICK)[number]>;
  autoPick: boolean;
  runsInDocker: boolean;
  checks: CheckReport | null;
}

export interface SetupControl {
  status(): SetupStatus;
  check(): Promise<SetupStatus>;
  confirm(autoPick: boolean): SetupStatus;
  forgetChecks(): void;
}

export interface SetupFacts {
  config: WorkerConfig;
  rules: Rules;
  hasKey(name: string): boolean;
  autoPick: boolean;
  runsInDocker: boolean;
  checks: CheckReport | null;
}

const REQUIRED_KEYS = [
  { key: "LINEAR_API_KEY", label: "Linear key" },
  { key: "GITHUB_TOKEN", label: "GitHub token" },
];
const SHOWN_PICK = ["team", "statuses", "assignee", "requiredLabels", "maxEstimate", "allowNoEstimate", "requireDescription"] as const;
const EXAMPLE_OWNER = "your-org/";

export function isExampleRepo(github: string): boolean {
  return github.toLowerCase().startsWith(EXAMPLE_OWNER);
}

export function rulesAccepted(rules: Rules): boolean {
  return rules.confirmed || rules.schedule.autoPick === true;
}

function keysStep(facts: SetupFacts): SetupStep {
  const missing = REQUIRED_KEYS.filter((k) => !facts.hasKey(k.key)).map((k) => k.label);
  const detail = missing.length === 0 ? "Linear and GitHub keys are saved." : `Missing: ${missing.join(" and ")}.`;
  return { id: "keys", title: "Connect Linear and GitHub", done: missing.length === 0, detail };
}

function reposStep(config: WorkerConfig): SetupStep {
  const names = config.repos.filter((r) => !isExampleRepo(r.github)).map((r) => r.name);
  const detail = names.length > 0 ? names.join(", ") : "No repos yet. Setup shows you a list to pick from.";
  return { id: "repos", title: "Choose repos", done: names.length > 0, detail };
}

function rulesStep(rules: Rules): SetupStep {
  const done = rulesAccepted(rules);
  const detail = done ? "The pick rules are confirmed." : "Check which tickets Foreman may take, and choose who starts them.";
  return { id: "rules", title: "Confirm which tickets to take", done, detail };
}

export function setupStatus(facts: SetupFacts): SetupStatus {
  const steps = [keysStep(facts), reposStep(facts.config), rulesStep(facts.rules)];
  const { team, statuses, assignee, requiredLabels, maxEstimate, allowNoEstimate, requireDescription } = facts.rules.pick;
  return {
    finished: steps.every((s) => s.done),
    steps,
    pick: { team, statuses, assignee, requiredLabels, maxEstimate, allowNoEstimate, requireDescription },
    autoPick: facts.autoPick,
    runsInDocker: facts.runsInDocker,
    checks: facts.checks,
  };
}
