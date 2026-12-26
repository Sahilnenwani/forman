import type { Rules, WorkerConfig } from "../config.js";
import type { RepoChoice } from "../repo-catalog.js";
import type { RepoPick, RepoPicker } from "../repo-picker.js";
import type { Tracker } from "../tracker/tracker.js";
import type { Decision, Route, Ticket } from "../types.js";
import { hasNoRepo, noRepoReason, routeFailures, routeTicket } from "./route.js";
import { ruleFailures } from "./rules.js";

function effectiveRoute(labelRoute: Route, aiPick?: RepoPick): { route: Route; via: "labels" | "model" } {
  if (hasNoRepo(labelRoute) && aiPick && aiPick.repos.length > 0) {
    return { route: { repos: aiPick.repos, excluded: [] }, via: "model" };
  }
  return { route: labelRoute, via: "labels" };
}

export function decide(ticket: Ticket, rules: Rules, config: WorkerConfig, meId: string | null, aiPick?: RepoPick): Decision {
  const { route, via } = effectiveRoute(routeTicket(ticket, config), aiPick);
  const ruled = ruleFailures(ticket, rules.pick, meId);
  const reasons = [...ruled, ...routeFailures(route, rules.routing.allowMultiRepo)];
  const repoStillOpen = ruled.length > 0 && rules.routing.autoRoute;
  if (hasNoRepo(route) && !repoStillOpen) {
    if (aiPick?.why) reasons.push(aiPick.why);
    reasons.push(noRepoReason(config));
  }
  const repo = route.repos[0];
  if (reasons.length > 0 || repo === undefined) {
    return { ticket, picked: false, reasons, repos: route.repos };
  }
  const pickedRepos = rules.routing.allowMultiRepo ? route.repos : [repo];
  const note = via === "model" ? `routed automatically to ${pickedRepos.join(", ")}${aiPick?.why ? ` (${aiPick.why})` : ""}` : `routed by label to ${pickedRepos.join(", ")}`;
  return { ticket, picked: true, repo, repos: pickedRepos, reasons: [`all rules pass, ${note}`] };
}

function capPicks(decisions: Decision[], max: number): Decision[] {
  let picked = 0;
  return decisions.map((d) => {
    if (!d.picked) return d;
    picked += 1;
    if (picked <= max) return d;
    return { ticket: d.ticket, picked: false, repos: d.repos ?? [d.repo], reasons: [`over maxTicketsPerRun (${max})`] };
  });
}

function ticketNumber(ticket: Ticket): number {
  return Number(ticket.identifier.split("-").pop());
}

export function byNumber(a: Ticket, b: Ticket): number {
  return ticketNumber(a) - ticketNumber(b);
}

function configRepoChoices(config: WorkerConfig): RepoChoice[] {
  return config.repos.map((r) => ({ name: r.name, github: r.github, description: r.about, source: "config" }));
}

function onlyRepo(config: WorkerConfig): RepoPick | null {
  const [only, ...others] = config.repos;
  if (!only || others.length > 0 || only.labels.length > 0) return null;
  return { repos: [only.name], why: "the only repo set up", by: "model" };
}

async function chooseRepos(tickets: Ticket[], rules: Rules, config: WorkerConfig, picker?: RepoPicker): Promise<Record<string, RepoPick>> {
  const only = onlyRepo(config);
  if (only) return Object.fromEntries(tickets.map((t) => [t.identifier, only]));
  if (!picker) return {};
  return picker.picks(tickets, configRepoChoices(config), config, rules.repoPicker.model);
}

export async function select(tracker: Tracker, rules: Rules, config: WorkerConfig, picker?: RepoPicker): Promise<Decision[]> {
  const meId = await tracker.resolveUser(rules.pick.assignee);
  const tickets = (await tracker.candidates(rules.pick, meId)).sort(byNumber);
  let aiPicks: Record<string, RepoPick> = {};
  if (rules.routing.autoRoute) {
    const needAi = tickets.filter((t) => {
      if (ruleFailures(t, rules.pick, meId).length > 0) return false;
      return hasNoRepo(routeTicket(t, config));
    });
    if (needAi.length > 0) {
      aiPicks = await chooseRepos(needAi, rules, config, picker);
    }
  }
  const decisions = tickets.map((t) => decide(t, rules, config, meId, aiPicks[t.identifier]));
  return capPicks(decisions, rules.pick.maxTicketsPerRun);
}
