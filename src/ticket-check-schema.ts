import { z } from "zod";

export const TICKET_GROUPS = ["foreman", "me", "other", "done"] as const;
export type TicketGroup = (typeof TICKET_GROUPS)[number];

const text = z.string().trim().default("");
const lines = z.array(z.string().trim()).default([]).transform((items) => items.filter(Boolean).slice(0, 12));

const needSchema = z.object({ ask: z.string().trim().min(1), why: text, options: lines });

export type TicketNeed = z.infer<typeof needSchema>;

export interface TicketAnswer {
  ask: string;
  answer: string;
}

export const ticketCheckSchema = z.object({
  verdict: z.enum(TICKET_GROUPS),
  summary: z.string().trim().min(1),
  why: z.string().trim().min(1),
  repos: lines,
  outsideRepos: lines,
  owner: text,
  files: lines,
  plan: lines,
  questions: lines,
  confidence: z.enum(["high", "medium", "low"]).default("medium"),
  confidenceWhy: text,
  needs: z.array(needSchema).default([]).transform((items) => items.slice(0, 6)),
  unlockable: z.boolean().nullable().default(null),
  assignee: text,
  assigneeWhy: text,
  handoffComment: text,
  adjusted: text,
  unread: lines,
});

export type TicketCheck = z.infer<typeof ticketCheckSchema>;
