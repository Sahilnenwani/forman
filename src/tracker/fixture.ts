import { readFileSync } from "node:fs";
import type { OptInFacts, Ticket, TicketComment } from "../types.js";
import type { Tracker } from "./tracker.js";

interface FixtureFile {
  meId: string;
  tickets: Ticket[];
}

export class FixtureTracker implements Tracker {
  private readonly data: FixtureFile;

  constructor(path: string) {
    this.data = JSON.parse(readFileSync(path, "utf8")) as FixtureFile;
  }

  async resolveUser(ref: string | null): Promise<string | null> {
    if (ref === null) return null;
    return this.data.meId;
  }

  async candidates(): Promise<Ticket[]> {
    return this.data.tickets;
  }

  async openTickets(assigneeId: string): Promise<Ticket[]> {
    return this.data.tickets.filter((t) => t.assigneeId === assigneeId);
  }

  async getTicket(idOrIdentifier: string): Promise<Ticket> {
    const ticket = this.data.tickets.find((t) => t.id === idOrIdentifier || t.identifier === idOrIdentifier);
    if (!ticket) throw new Error(`No fixture ticket ${idOrIdentifier}`);
    return ticket;
  }

  async ticketsNamed(identifiers: string[]): Promise<Ticket[]> {
    return this.data.tickets.filter((t) => identifiers.includes(t.identifier));
  }

  async searchTickets(query: string, team: string, limit: number): Promise<Ticket[]> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const inTeam = this.data.tickets.filter((t) => t.identifier.startsWith(`${team}-`));
    return inTeam.filter((t) => words.every((w) => `${t.identifier} ${t.title} ${t.description}`.toLowerCase().includes(w))).slice(0, limit);
  }

  async comments(): Promise<TicketComment[]> {
    return [];
  }

  async comment(): Promise<TicketComment> {
    throw new Error("The fixture tracker is read-only");
  }

  async updateComment(): Promise<void> {
    throw new Error("The fixture tracker is read-only");
  }

  async setStatus(): Promise<void> {
    throw new Error("The fixture tracker is read-only");
  }

  async optIn(): Promise<OptInFacts> {
    return { assignee: null, labelsAdded: [] };
  }

  async removeLabels(): Promise<void> {
    throw new Error("The fixture tracker is read-only");
  }

  async addLabels(): Promise<void> {
    throw new Error("The fixture tracker is read-only");
  }
}
