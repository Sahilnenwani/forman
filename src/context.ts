import type { Rules, WorkerConfig } from "./config.js";
import type { Engine } from "./engine/engine.js";
import type { Reviewer } from "./engine/reviewer.js";
import type { Git } from "./git.js";
import type { GitHubApi } from "./github/client.js";
import type { Notify } from "./notifier/registry.js";
import type { Tracker } from "./tracker/tracker.js";

export interface Context {
  rules: Rules;
  config: WorkerConfig;
  tracker: Tracker;
  github: GitHubApi;
  git: Git;
  engine: Engine;
  reviewer?: Reviewer | null;
  notify: Notify;
  baseDir: string;
  runId: string;
}
