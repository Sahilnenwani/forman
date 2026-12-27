import type { Context } from "./context.js";
import { errorMessage, log } from "./log.js";
import { StartRefused, type ManualStart } from "./manual.js";
import { answerQuestion, findQuestion, handOverBody, type QuestionRecord } from "./questions.js";
import type { RepoChoice } from "./repo-catalog.js";
import { findRun, setRunStatus } from "./runs.js";
import { createTicketPeople, postTicketComment, type HandOver } from "./ticket-people.js";
import { saveTicketInfo } from "./ticket-info.js";
import type { Tracker, TrackerPerson } from "./tracker/tracker.js";
import type { Ticket } from "./types.js";

export interface TakeUp {
  repo: string;
  note: string;
}

export interface QuestionChoices {
  people(): Promise<TrackerPerson[]>;
  handOver(id: string, input: HandOver): Promise<{ question: QuestionRecord; assignee: string }>;
  takeUp(id: string, input: TakeUp): Promise<{ question: QuestionRecord; repo: string }>;
}

function requireOpen(id: string): QuestionRecord {
  const question = findQuestion(id);
  if (question?.status !== "open") throw new StartRefused("question is already answered");
  return question;
}

function settled(id: string): QuestionRecord {
  const question = findQuestion(id);
  if (!question) throw new StartRefused("that question is gone");
  return question;
}

function isRepo(choice: RepoChoice, asked: string): boolean {
  const name = asked.trim().toLowerCase();
  return choice.github.toLowerCase() === name || choice.name.toLowerCase() === name;
}

async function assignTo(tracker: Tracker, ticket: Ticket, person: TrackerPerson): Promise<void> {
  if (!tracker.setAssignee) throw new StartRefused("this tracker cannot assign tickets");
  try {
    await tracker.setAssignee(ticket.id, person.id);
  } catch (err) {
    throw new StartRefused(`${ticket.identifier} was not assigned to ${person.name}: ${errorMessage(err)}`);
  }
  saveTicketInfo(ticket, undefined, { id: person.id, name: person.name });
}

async function explainTo(ctx: Context, ticket: Ticket, person: TrackerPerson, body: string): Promise<void> {
  try {
    await postTicketComment(ctx, ticket, body);
  } catch (err) {
    throw new StartRefused(`${ticket.identifier} is assigned to ${person.name}, but the comment was not posted: ${errorMessage(err)}. Press the button again to post it.`);
  }
}

async function stopPicking(ctx: Context, ticket: Ticket): Promise<void> {
  const { assignee, requiredLabels } = ctx.rules.pick;
  if (assignee !== null || requiredLabels.length === 0) return;
  await ctx.tracker.removeLabels(ticket.id, requiredLabels).catch((err: unknown) => log("question.label_error", { ticket: ticket.identifier, error: errorMessage(err) }));
}

async function pushableRepo(manual: ManualStart, asked: string): Promise<RepoChoice> {
  if (!manual.attachableRepos) throw new StartRefused("adding a repo is not available here");
  const { repos, note } = await manual.attachableRepos();
  const repo = repos.find((r) => isRepo(r, asked));
  if (!repo) throw new StartRefused(note || `${asked} is not in the repo list`);
  if (repo.readOnly) throw new StartRefused(`Foreman can only read ${repo.name}, so it cannot make the change there`);
  if (repo.excluded) throw new StartRefused(`${repo.name} is under excludedRepos in worker.config.yml`);
  return repo;
}

function takeUpAnswer(repo: RepoChoice, note: string): string {
  const included = `Do the ${repo.name} part too. ${repo.github} is now part of this run, so make the change there as well as here.`;
  return [included, note.trim()].filter(Boolean).join("\n\n");
}

export function createQuestionChoices(current: () => Context, manual: ManualStart): QuestionChoices {
  const people = createTicketPeople(current);
  const busy = new Set<string>();

  async function once<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (busy.has(id)) throw new StartRefused("this question is already being answered");
    busy.add(id);
    try {
      return await work();
    } finally {
      busy.delete(id);
    }
  }

  async function handOver(id: string, input: HandOver): Promise<{ question: QuestionRecord; assignee: string }> {
    const question = requireOpen(id);
    const comment = input.comment.trim();
    if (!comment) throw new StartRefused("write a short comment, so they know what is needed");
    const ctx = current();
    const person = await people.find(input.assigneeId);
    const ticket = await ctx.tracker.getTicket(question.ticket);
    await assignTo(ctx.tracker, ticket, person);
    await explainTo(ctx, ticket, person, handOverBody(comment));
    answerQuestion(id, { answer: comment, decision: "handed", by: "dashboard", via: "dashboard", posted: true });
    if (question.run) setRunStatus(question.run, "stopped", `Handed to ${person.name}`);
    await stopPicking(ctx, ticket);
    log("question.handed_over", { question: id, ticket: question.ticket, to: person.name, by: "dashboard" });
    return { question: settled(id), assignee: person.name };
  }

  async function takeUp(id: string, input: TakeUp): Promise<{ question: QuestionRecord; repo: string }> {
    const question = requireOpen(id);
    const run = question.run ? findRun(question.run) : null;
    if (!run || !manual.updateRunRepos) throw new StartRefused("the run behind this question is gone, start the ticket again instead");
    const repo = await pushableRepo(manual, input.repo);
    const already = run.repo.split(",").map((r) => r.trim()).filter(Boolean);
    await manual.updateRunRepos(run.id, [...already, repo.github]);
    const decision = question.kind === "approval" ? "approve" : null;
    answerQuestion(id, { answer: takeUpAnswer(repo, input.note), decision, by: "dashboard", via: "dashboard" });
    log("question.taken_up", { question: id, ticket: question.ticket, repo: repo.name, by: "dashboard" });
    return { question: settled(id), repo: repo.name };
  }

  return {
    people: () => people.others(),
    handOver: (id, input) => once(id, () => handOver(id, input)),
    takeUp: (id, input) => once(id, () => takeUp(id, input)),
  };
}
