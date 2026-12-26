import type { WorkerConfig } from "../config.js";
import type { Route, Ticket } from "../types.js";

function matches(ticketLabels: Set<string>, repoLabels: string[]): boolean {
  return repoLabels.some((label) => ticketLabels.has(label.toLowerCase()));
}

export function routeTicket(ticket: Ticket, config: WorkerConfig): Route {
  const labels = new Set(ticket.labels.map((l) => l.toLowerCase()));
  const repos = config.repos.filter((r) => matches(labels, r.labels)).map((r) => r.name);
  const excluded = config.excludedRepos
    .filter((r) => matches(labels, r.labels))
    .map((r) => ({ name: r.name, reason: r.reason }));
  return { repos, excluded };
}

export function hasNoRepo(route: Route): boolean {
  return route.repos.length === 0 && route.excluded.length === 0;
}

export function noRepoReason(config: WorkerConfig): string {
  const labels = [...new Set(config.repos.flatMap((r) => r.labels))];
  if (labels.length > 0) return `no repo label, add one of: ${labels.join(", ")}`;
  return "no repo chosen, press Start run on the dashboard and pick one, or give your repos labels in worker.config.yml";
}

export function routeFailures(route: Route, allowMultiRepo: boolean): string[] {
  const reasons = route.excluded.map((e) => `routes to excluded repo ${e.name} (${e.reason})`);
  if (route.repos.length > 1 && !allowMultiRepo) {
    reasons.push(`routes to several repos (${route.repos.join(", ")}), deploy order needs a human`);
  }
  return reasons;
}
