import { errorMessage, log } from "./log.js";

export interface MapQueue {
  add(repo: string): void;
  analyzing(): string[];
  waiting(): string[];
  errorFor(repo: string): string | null;
  clearWaiting(): string[];
}

export function createMapQueue(run: (repo: string) => Promise<string | null>, limit = 2, errorEvent = "maps.analyze_error"): MapQueue {
  const waiting: string[] = [];
  const running = new Set<string>();
  const errors = new Map<string, string>();

  const finish = (repo: string, error: string | null): void => {
    running.delete(repo);
    if (error) {
      errors.set(repo, error);
      log(errorEvent, { repo, error });
    }
    next();
  };

  const next = (): void => {
    while (running.size < limit && waiting.length > 0) {
      const repo = waiting.shift()!;
      running.add(repo);
      void run(repo).then(
        (error) => finish(repo, error),
        (err: unknown) => finish(repo, errorMessage(err)),
      );
    }
  };

  return {
    add(repo) {
      if (running.has(repo) || waiting.includes(repo)) throw new Error(`${repo} is already being analyzed`);
      errors.delete(repo);
      waiting.push(repo);
      next();
    },
    analyzing: () => [...running, ...waiting],
    waiting: () => [...waiting],
    errorFor: (repo) => errors.get(repo) ?? null,
    clearWaiting: () => waiting.splice(0),
  };
}
