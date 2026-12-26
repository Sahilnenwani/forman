export interface TicketOwner {
  name: string;
  email: string;
  url: string;
}

export interface Ticket {
  id: string;
  identifier: string;
  title: string;
  description: string;
  status: string;
  assigneeId: string | null;
  creatorId?: string | null;
  owner?: TicketOwner | null;
  labels: string[];
  estimate: number | null;
  url: string;
}

export interface TicketComment {
  id: string;
  body: string;
  createdAt: string;
  author?: string | null;
  outsider?: boolean;
}

export interface LabelAdded {
  label: string;
  by: string | null;
  at: string;
}

export interface OptInFacts {
  assignee: string | null;
  labelsAdded: LabelAdded[];
}

export interface Route {
  repos: string[];
  excluded: { name: string; reason: string }[];
}

export type Decision =
  | { ticket: Ticket; picked: true; repo: string; repos?: string[]; reasons: string[] }
  | { ticket: Ticket; picked: false; reasons: string[]; repos: string[] };
