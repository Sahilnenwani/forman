import { loadRules, rulesSchema, type Rules } from "../config.js";
import { errorMessage } from "../log.js";
import { answer, QUESTIONS, type Catalog, type Question } from "../setup-questions.js";
import type { LinearTeam } from "../tracker/linear.js";
import { saveYaml, type YamlChange } from "./files.js";
import type { LinearApi } from "./keys-step.js";
import { choose, yesNo, type Prompt } from "./prompt.js";

type PickRules = Rules["pick"];
type PickValue = PickRules[keyof PickRules];

interface Draft {
  pick: PickRules;
  working: string;
  done: string;
}

interface State {
  name: string;
  type: string;
}

export interface TicketsStepDeps {
  prompt: Prompt;
  linear: LinearApi;
  rulesPath: string;
}

class LinearProblem extends Error {}

async function fromLinear<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    throw new LinearProblem(errorMessage(err));
  }
}

function has(names: string[], wanted: string): boolean {
  return names.some((n) => n.toLowerCase() === wanted.toLowerCase());
}

async function chooseTeam(prompt: Prompt, teams: LinearTeam[], current: string): Promise<LinearTeam> {
  const only = teams[0]!;
  if (teams.length === 1) {
    prompt.say(`Using your Linear team ${only.key} (${only.name}).`);
    return only;
  }
  const at = teams.findIndex((t) => t.key.toLowerCase() === current.toLowerCase());
  const options = teams.map((t) => `${t.key} (${t.name})`);
  return teams[await choose(prompt, "Which Linear team?", options, Math.max(at, 0))]!;
}

function firstOfType(states: State[], ...types: string[]): string {
  for (const type of types) {
    const found = states.find((s) => s.type === type);
    if (found) return found.name;
  }
  return states[0]!.name;
}

function reviewState(states: State[]): string {
  const started = states.filter((s) => s.type === "started");
  const review = started.find((s) => /review/i.test(s.name)) ?? started.at(-1);
  return review?.name ?? states[0]!.name;
}

async function chooseState(prompt: Prompt, title: string, states: State[], proposed: string): Promise<string> {
  const names = states.map((s) => s.name);
  return names[await choose(prompt, title, names, names.indexOf(proposed))]!;
}

async function fitStatuses(prompt: Prompt, states: State[], draft: Draft): Promise<Draft> {
  const names = states.map((s) => s.name);
  let { pick, working, done } = draft;
  if (!pick.statuses.every((s) => has(names, s))) {
    const chosen = await chooseState(prompt, "Which status holds the tickets Foreman should take?", states, firstOfType(states, "unstarted", "backlog"));
    pick = { ...pick, statuses: [chosen] };
  }
  if (!has(names, working)) working = await chooseState(prompt, "Which status means Foreman is working on it?", states, firstOfType(states, "started"));
  if (!has(names, done)) done = await chooseState(prompt, "Which status means the pull request is ready for review?", states, reviewState(states));
  return { pick, working, done };
}

async function keptSkipLabels(d: TicketsStepDeps, team: LinearTeam, wanted: string[]): Promise<string[]> {
  const catalog = await fromLinear(d.linear.catalog(team.key));
  const unlisted = wanted.filter((l) => !has(catalog.labels, l));
  if (unlisted.length === 0) return wanted;
  const elsewhere = await fromLinear(d.linear.teamLabels(team.key, unlisted));
  const gone = unlisted.filter((l) => !has(elsewhere, l));
  if (gone.length > 0) d.prompt.say(`Not in Linear, so removed from the skip list: ${gone.join(", ")}.`);
  return wanted.filter((l) => !gone.includes(l));
}

async function created(d: TicketsStepDeps, team: LinearTeam, name: string): Promise<boolean> {
  if (!(await yesNo(d.prompt, `Create the label "${name}" in Linear team ${team.key}?`, true))) return false;
  try {
    await fromLinear(d.linear.createLabel(team.id, name));
    return true;
  } catch (err) {
    d.prompt.say(`Linear did not create it: ${errorMessage(err)}`);
    return false;
  }
}

async function otherLabel(d: TicketsStepDeps, team: LinearTeam, name: string): Promise<string | null> {
  d.prompt.say("Type a label you already have, or none. With none, Foreman takes every ticket that matches the other rules.");
  for (;;) {
    const raw = (await d.prompt.line(`Label to use instead of "${name}": `)).trim();
    if (raw === "") {
      d.prompt.say(`Keeping "${name}". Create it in Linear by hand, or Foreman will find no tickets.`);
      return name;
    }
    if (raw.toLowerCase() === "none") return null;
    const found = await fromLinear(d.linear.teamLabels(team.key, [raw]));
    if (found[0]) return found[0];
    d.prompt.say(`Team ${team.key} has no label "${raw}".`);
  }
}

async function fitRequiredLabels(d: TicketsStepDeps, team: LinearTeam, wanted: string[]): Promise<string[]> {
  const found = await fromLinear(d.linear.teamLabels(team.key, wanted));
  const labels: string[] = [];
  for (const name of wanted) {
    if (has(found, name) || (await created(d, team, name))) {
      labels.push(name);
      continue;
    }
    const other = await otherLabel(d, team, name);
    if (other) labels.push(other);
  }
  return labels;
}

function fitEstimates(team: LinearTeam, pick: PickRules): PickRules {
  if (team.usesEstimates) return pick;
  return { ...pick, maxEstimate: null, allowNoEstimate: true };
}

async function fitToTeam(d: TicketsStepDeps, team: LinearTeam, draft: Draft): Promise<Draft> {
  const states = await fromLinear(d.linear.teamStatuses(team.key));
  if (states.length === 0) throw new LinearProblem(`team ${team.key} has no statuses`);
  const fitted = await fitStatuses(d.prompt, states, { ...draft, pick: { ...draft.pick, team: team.key } });
  const skipLabels = await keptSkipLabels(d, team, fitted.pick.skipLabels);
  const requiredLabels = await fitRequiredLabels(d, team, fitted.pick.requiredLabels);
  return { ...fitted, pick: fitEstimates(team, { ...fitted.pick, skipLabels, requiredLabels }) };
}

function assigneeText(assignee: string | null): string {
  if (assignee === null) return "assigned to anyone";
  if (assignee === "me") return "assigned to you";
  return `assigned to ${assignee}`;
}

function labelText(labels: string[]): string {
  if (labels.length === 0) return "with or without any label";
  const word = labels.length === 1 ? "label" : "labels";
  return `with the ${word} ${labels.join(" and ")}`;
}

function estimateText(pick: PickRules): string {
  const size = pick.maxEstimate === null ? "of any estimate" : `estimated at ${pick.maxEstimate} or less`;
  const none = pick.allowNoEstimate ? "also takes" : "skips";
  return `It takes tickets ${size} and ${none} tickets with no estimate.`;
}

function summary({ pick, working, done }: Draft): string[] {
  const lines = [`Foreman takes tickets in team ${pick.team}, in ${pick.statuses.join(" or ")}, ${assigneeText(pick.assignee)}, ${labelText(pick.requiredLabels)}.`];
  if (pick.skipLabels.length > 0) lines.push(`It skips tickets labelled ${pick.skipLabels.join(" or ")}.`);
  lines.push(estimateText(pick));
  if (pick.requireDescription) lines.push("It skips tickets with an empty description.");
  else lines.push("It also takes tickets with an empty description.");
  lines.push(`It starts at most ${pick.maxTicketsPerRun} each time it looks for work.`);
  lines.push(`It moves a ticket to ${working} while it works, and to ${done} when the pull request is ready.`);
  return lines;
}

function fallbackValue(prompt: Prompt, q: Question, pick: PickRules, catalog: Catalog): PickValue {
  const current = pick[q.key];
  if (Array.isArray(current)) {
    const known = current.filter((v) => "value" in answer(q, v, catalog));
    if (known.length > 0) {
      prompt.say(`Using ${known.join(", ")}.`);
      return known;
    }
  }
  prompt.say(`Keeping ${q.show(pick)}. Check it in Linear.`);
  return current;
}

async function askQuestion(prompt: Prompt, q: Question, pick: PickRules, catalog: Catalog): Promise<PickValue> {
  for (;;) {
    const current = q.show(pick);
    const raw = (await prompt.line(`${q.ask} [${current}]: `)).trim();
    const result = answer(q, raw || current, catalog);
    if ("value" in result) return result.value;
    prompt.say(`  ${result.error}`);
    if (raw === "") return fallbackValue(prompt, q, pick, catalog);
  }
}

async function askTeam(prompt: Prompt, teams: LinearTeam[], current: string): Promise<LinearTeam> {
  const q = QUESTIONS[0]!;
  for (;;) {
    const raw = (await prompt.line(`${q.ask} [${current}]: `)).trim() || current;
    const found = teams.find((t) => t.key.toLowerCase() === raw.toLowerCase());
    if (found) return found;
    prompt.say(`  No team with key ${raw}. Your teams: ${teams.map((t) => t.key).join(", ")}`);
  }
}

async function editRules(d: TicketsStepDeps, teams: LinearTeam[], draft: Draft): Promise<Draft> {
  const team = await askTeam(d.prompt, teams, draft.pick.team);
  const fitted = team.key === draft.pick.team ? draft : await fitToTeam(d, team, draft);
  const catalog = await fromLinear(d.linear.catalog(team.key));
  d.prompt.say(`Linear statuses: ${catalog.statuses.join(", ")}`);
  d.prompt.say(`Linear labels: ${catalog.labels.join(", ")}`);
  const pick: PickRules = { ...fitted.pick };
  for (const q of QUESTIONS.slice(1)) {
    Object.assign(pick, { [q.key]: await askQuestion(d.prompt, q, pick, catalog) });
  }
  return { ...fitted, pick: fitEstimates(team, pick) };
}

async function reviewDraft(d: TicketsStepDeps, teams: LinearTeam[], start: Draft): Promise<Draft | null> {
  let draft = start;
  for (;;) {
    for (const line of summary(draft)) d.prompt.say(line);
    const raw = (await d.prompt.line("Save these rules? [Y/n, or c to change them]: ")).trim().toLowerCase();
    if (raw === "" || raw === "y" || raw === "yes") return draft;
    if (raw === "n" || raw === "no") return null;
    if (raw === "c") draft = await editRules(d, teams, draft);
    else d.prompt.say("Type y, n or c.");
  }
}

async function autoPickChange(prompt: Prompt, current: boolean | null): Promise<YamlChange[]> {
  if (current !== null) return [];
  const auto = await yesNo(prompt, "Should Foreman start matching tickets by itself? If not, you start each one from the dashboard.", false);
  return [{ path: ["schedule", "autoPick"], value: auto }];
}

function changes({ pick, working, done }: Draft): YamlChange[] {
  return [
    ...Object.entries(pick).map(([key, value]) => ({ path: ["pick", key], value })),
    { path: ["statuses", "working"], value: working },
    { path: ["statuses", "done"], value: done },
    { path: ["confirmed"], value: true },
  ];
}

async function confirmRules(d: TicketsStepDeps): Promise<boolean> {
  const rules = loadRules(d.rulesPath);
  const teams = await fromLinear(d.linear.teams());
  if (teams.length === 0) throw new LinearProblem("this key cannot see any team");
  const team = await chooseTeam(d.prompt, teams, rules.pick.team);
  const start = { pick: rules.pick, working: rules.statuses.working, done: rules.statuses.done };
  const draft = await reviewDraft(d, teams, await fitToTeam(d, team, start));
  if (!draft) {
    d.prompt.say("Rules not saved.");
    return false;
  }
  const auto = await autoPickChange(d.prompt, rules.schedule.autoPick);
  saveYaml(d.rulesPath, rulesSchema, [...changes(draft), ...auto]);
  return true;
}

export async function ticketsStep(d: TicketsStepDeps): Promise<boolean> {
  try {
    return await confirmRules(d);
  } catch (err) {
    if (!(err instanceof LinearProblem)) throw err;
    d.prompt.say(`Linear answered with an error: ${err.message}`);
    d.prompt.say("Your ticket rules were left as they were. Run setup again.");
    return false;
  }
}
