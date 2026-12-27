import { readFileSync } from "node:fs";
import type { AttentionItem } from "./attention.js";
import { isMissing, statePath, writeAtomic } from "./state.js";
import { saveTicketInfo, ticketInfoMap, type TicketInfo } from "./ticket-info.js";
import type { Tracker } from "./tracker/tracker.js";

export const ME_FILE = "me.json";

export type TicketOwner = "me" | "other" | "unknown";

export interface OwnedItem extends AttentionItem {
  owner: TicketOwner | null;
  ownerName: string | null;
}

function myUserId(): string | null {
  try {
    return (JSON.parse(readFileSync(statePath(ME_FILE), "utf8")) as { id: string }).id;
  } catch (err) {
    if (isMissing(err) || err instanceof SyntaxError) return null;
    throw err;
  }
}

function ownerOf(info: TicketInfo | undefined, me: string | null): TicketOwner {
  if (!info?.assigneeId || !me) return "unknown";
  return info.assigneeId === me ? "me" : "other";
}

export function withOwners(items: AttentionItem[]): OwnedItem[] {
  const me = myUserId();
  const info = ticketInfoMap(items.map((item) => item.ticket ?? ""));
  return items.map((item) => {
    if (!item.ticket) return { ...item, owner: null, ownerName: null };
    const ticket = info[item.ticket];
    return { ...item, owner: ownerOf(ticket, me), ownerName: ticket?.assignee ?? null };
  });
}

export async function syncTicketOwners(tracker: Tracker, tickets: string[]): Promise<void> {
  const names = [...new Set(tickets)];
  if (names.length === 0 || !tracker.ticketsNamed) return;
  const [me, found] = await Promise.all([tracker.resolveUser("me"), tracker.ticketsNamed(names)]);
  if (me && me !== myUserId()) writeAtomic(ME_FILE, JSON.stringify({ id: me }));
  for (const ticket of found) saveTicketInfo(ticket);
}
