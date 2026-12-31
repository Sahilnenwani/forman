import type { Rules } from "../config.js";
import type { OptInFacts, Ticket, TicketComment } from "../types.js";

export interface TrackerUser {
  id: string;
  name: string;
  email: string;
}

export interface TrackerPerson {
  id: string;
  name: string;
  recent: string[];
}

export interface Tracker {
  resolveUser(ref: string | null): Promise<string | null>;
  candidates(pick: Rules["pick"], assigneeId: string | null): Promise<Ticket[]>;
  openTickets?(assigneeId: string): Promise<Ticket[]>;
  getTicket(idOrIdentifier: string): Promise<Ticket>;
  ticketsNamed?(identifiers: string[]): Promise<Ticket[]>;
  searchTickets?(query: string, team: string, limit: number): Promise<Ticket[]>;
  comments(ticketId: string): Promise<TicketComment[]>;
  comment(ticketId: string, body: string): Promise<TicketComment>;
  updateComment(commentId: string, body: string): Promise<void>;
  setStatus(ticketId: string, team: string, status: string): Promise<void>;
  listStatuses?(team: string): Promise<string[]>;
  listUsers?(team: string): Promise<TrackerUser[]>;
  people?(): Promise<TrackerPerson[]>;
  setAssignee?(ticketId: string, assigneeId: string | null): Promise<void>;
  removeLabels(ticketId: string, names: string[]): Promise<void>;
  addLabels(ticketId: string, team: string, names: string[]): Promise<void>;
  optIn(ticketId: string): Promise<OptInFacts>;
}
