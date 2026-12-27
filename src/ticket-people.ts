import { recordCommunication, withReplayBypass } from "./comms-store.js";
import type { Context } from "./context.js";
import { errorMessage, log } from "./log.js";
import { StartRefused } from "./manual.js";
import type { TrackerPerson } from "./tracker/tracker.js";
import type { Ticket } from "./types.js";

const PEOPLE_FRESH_MS = 60 * 60_000;
const PEOPLE_RETRY_MS = 60_000;
const COMMENT_LIMIT = 4000;

export interface TicketPeople {
  others(): Promise<TrackerPerson[]>;
  find(id: string): Promise<TrackerPerson>;
}

export interface HandOver {
  assigneeId: string;
  comment: string;
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function personNamed(people: TrackerPerson[], name: string): TrackerPerson | null {
  if (!name.trim()) return null;
  const matches = people.filter((p) => sameName(p.name, name));
  return matches.length === 1 ? matches[0]! : null;
}

export function createTicketPeople(current: () => Context): TicketPeople {
  let cached: { until: number; people: TrackerPerson[] } = { until: 0, people: [] };
  let loading: Promise<TrackerPerson[]> | null = null;

  async function load(): Promise<TrackerPerson[]> {
    const { tracker, rules } = current();
    if (!tracker.people) return [];
    try {
      const [me, people] = await Promise.all([tracker.resolveUser(rules.pick.assignee ?? "me"), tracker.people()]);
      cached = { until: Date.now() + PEOPLE_FRESH_MS, people: people.filter((p) => p.id !== me) };
    } catch (err) {
      log("tickets.people_error", { error: errorMessage(err) });
      cached = { until: Date.now() + PEOPLE_RETRY_MS, people: cached.people };
    }
    return cached.people;
  }

  async function others(): Promise<TrackerPerson[]> {
    if (Date.now() < cached.until) return cached.people;
    loading ??= load().finally(() => {
      loading = null;
    });
    return loading;
  }

  return {
    others,
    async find(id) {
      const person = (await others()).find((p) => p.id === id);
      if (!person) throw new StartRefused("that person is not an active user in Linear");
      return person;
    },
  };
}

export async function postTicketComment(ctx: Context, ticket: Ticket, body: string): Promise<void> {
  await withReplayBypass(() => ctx.tracker.comment(ticket.id, body));
  recordCommunication({ platform: "linear", action: "linear_comment", ticket: ticket.identifier, target: ticket.identifier, url: ticket.url, body, category: "linearComment" });
}

export function createHandOver(current: () => Context): (ticket: Ticket, person: TrackerPerson, comment: string) => Promise<void> {
  const posted = new Map<string, string>();

  async function postOnce(ticket: Ticket, body: string): Promise<void> {
    if (!body || posted.get(ticket.identifier) === body) return;
    await postTicketComment(current(), ticket, body);
    posted.set(ticket.identifier, body);
  }

  return async (ticket, person, comment) => {
    const { tracker } = current();
    if (!tracker.setAssignee) throw new StartRefused("this tracker cannot assign tickets");
    const body = comment.trim().slice(0, COMMENT_LIMIT);
    await postOnce(ticket, body);
    try {
      await tracker.setAssignee(ticket.id, person.id);
    } catch (err) {
      const kept = body ? "Your comment was posted, but " : "";
      throw new StartRefused(`${kept}${ticket.identifier} was not assigned to ${person.name}: ${errorMessage(err)}`);
    }
    posted.delete(ticket.identifier);
    log("tickets.handed_over", { ticket: ticket.identifier, to: person.name, commented: Boolean(body), by: "dashboard" });
  };
}
