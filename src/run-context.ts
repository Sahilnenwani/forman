import { AsyncLocalStorage } from "node:async_hooks";

export interface RunScope {
  id: string;
  ticket: string;
  abort: AbortController;
  costUsd: number;
  task?: RunTask;
  taskStartedAt?: string;
  stopNote?: string;
  startOver?: boolean;
  restarted?: boolean;
  liftedStops?: number;
}

export interface RunTask {
  prompt: string;
  guidelines: string;
  cwd: string;
  repoDirs?: string[];
}

export const runScope = new AsyncLocalStorage<RunScope>();

export function currentRun(): RunScope | undefined {
  return runScope.getStore();
}

export function addRunCost(costUsd: number): void {
  const run = currentRun();
  if (run) run.costUsd += costUsd;
}

export function noteRunTask(task: RunTask): void {
  const run = currentRun();
  if (!run) return;
  run.task = { prompt: task.prompt, guidelines: task.guidelines, cwd: task.cwd, repoDirs: task.repoDirs };
  run.taskStartedAt = new Date().toISOString();
}
