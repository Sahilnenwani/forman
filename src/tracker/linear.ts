import { setTimeout as sleep } from "node:timers/promises";
import { isReplayBypassActive, outboundModeFor, recordCommunication } from "../comms-store.js";
import type { OutboundCategory, Rules } from "../config.js";
import { fetchText } from "../http.js";
import { errorMessage, redact } from "../log.js";
import { readMarkers } from "../markers.js";
import type { OptInFacts, Ticket, TicketComment } from "../types.js";
import type { Tracker, TrackerPerson, TrackerUser } from "./tracker.js";

function linearCommentCategory(body: string): OutboundCategory {
  const marks = readMarkers(body);
  if (marks.some((m) => "question" in m || "answer" in m)) return "linearQuestion";
  if (marks.some((m) => "staging" in m)) return "linearStaging";
  return "linearComment";
}

const ENDPOINT = "https://api.linear.app/graphql";

const ISSUE_FIELDS = `id identifier title description url estimate state { name } assignee { id name email url } creator { id } labels { nodes { id name } }`;

const ISSUES_QUERY = `
query Candidates($filter: IssueFilter!, $after: String) {
  issues(first: 100, after: $after, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes { ${ISSUE_FIELDS} }
  }
}`;

const SEARCH_QUERY = `
query SearchTickets($filter: IssueFilter!, $limit: Int!) {
  issues(first: $limit, filter: $filter, orderBy: updatedAt) {
    pageInfo { hasNextPage endCursor }
    nodes { ${ISSUE_FIELDS} }
  }
}`;
const SEARCH_WORDS = 8;

const MUTATION_TIMEOUT_MS = 30_000;
const RATE_LIMIT_WAITS_MS = [2000, 4000];

const PEOPLE_QUERY = `
query People {
  users(first: 100, filter: { active: { eq: true }, app: { eq: false } }) {
    nodes { id name assignedIssues(first: 8, orderBy: updatedAt) { nodes { title } } }
  }
}`;

const CLOSED_STATE_TYPES = ["completed", "canceled", "duplicate"];

const HISTORY_QUERY = `
query H($id: String!) {
  issue(id: $id) {
    assignee { name }
    history(first: 100) { nodes { createdAt actor { name } addedLabels { name } } }
  }
}`;

interface HistoryIssue {
  assignee: { name: string } | null;
  history: { nodes: { createdAt: string; actor: { name: string } | null; addedLabels: { name: string }[] | null }[] };
}

interface IssueNode {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  estimate: number | null;
  state: { name: string };
  assignee: { id: string; name: string; email: string; url: string } | null;
  creator?: { id: string } | null;
  labels: { nodes: { id: string; name: string }[] };
}

interface IssuesPage {
  issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: IssueNode[] };
}

function toTicket(node: IssueNode): Ticket {
  return {
    id: node.id,
    identifier: node.identifier,
    title: node.title,
    description: node.description ?? "",
    status: node.state.name,
    assigneeId: node.assignee?.id ?? null,
    creatorId: node.creator?.id ?? null,
    owner: node.assignee ? { name: node.assignee.name, email: node.assignee.email, url: node.assignee.url } : null,
    labels: node.labels.nodes.map((l) => l.name),
    estimate: node.estimate,
    url: node.url,
  };
}

function issueFilter(pick: Rules["pick"], assigneeId: string | null): Record<string, unknown> {
  const filter: Record<string, unknown> = {
    team: { key: { eq: pick.team } },
    state: { name: { in: pick.statuses } },
  };
  if (assigneeId !== null) filter.assignee = { id: { eq: assigneeId } };
  return filter;
}

function numbersByTeam(identifiers: string[]): Map<string, number[]> {
  const teams = new Map<string, number[]>();
  for (const identifier of identifiers) {
    const [, team, number] = /^(\w+)-(\d+)$/.exec(identifier) ?? [];
    if (team && number) teams.set(team, [...(teams.get(team) ?? []), Number(number)]);
  }
  return teams;
}

function hasWord(word: string): Record<string, unknown> {
  return { or: [{ title: { containsIgnoreCase: word } }, { description: { containsIgnoreCase: word } }] };
}

export function searchFilter(query: string, team: string): Record<string, unknown> {
  const inTeam = { team: { key: { eq: team } } };
  const [, prefix, digits] = /^(\w+-)?(\d{1,7})$/.exec(query.trim()) ?? [];
  if (digits && prefix) return { ...inTeam, number: { eq: Number(digits) } };
  if (digits) return { ...inTeam, or: [{ number: { eq: Number(digits) } }, { title: { containsIgnoreCase: digits } }] };
  const words = query.trim().split(/\s+/).slice(0, SEARCH_WORDS);
  return { ...inTeam, state: { type: { nin: CLOSED_STATE_TYPES } }, and: words.map(hasWord) };
}

function createsSomething(query: string): boolean {
  return /^\s*mutation[\s\S]*\b\w+Create\b/.test(query);
}

async function sendOnce(init: RequestInit, waits = RATE_LIMIT_WAITS_MS): Promise<{ res: Response; text: string }> {
  try {
    const res = await fetch(ENDPOINT, { ...init, signal: AbortSignal.timeout(MUTATION_TIMEOUT_MS) });
    const [wait, ...rest] = waits;
    if (res.status !== 429 || wait === undefined) return { res, text: await res.text() };
    await sleep(wait);
    return await sendOnce(init, rest);
  } catch (err) {
    throw new Error(`Linear did not confirm the change (${errorMessage(err)}). Look at the ticket before trying again.`);
  }
}

function parseBody<T>(text: string): { data?: T; errors?: { message: string }[] } {
  try {
    return JSON.parse(text) as { data?: T; errors?: { message: string }[] };
  } catch {
    return {};
  }
}

interface LabelNode {
  id: string;
  name: string;
  team: { key: string } | null;
}

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
  usesEstimates: boolean;
}

export class LinearTracker implements Tracker {
  private readonly stateIds = new Map<string, Map<string, string>>();
  private readonly knownIssues = new Map<string, { identifier: string; url: string }>();
  private readonly knownUsers = new Map<string, string>();

  constructor(private readonly apiKey: string) {}

  private async gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: this.apiKey },
      body: redact(JSON.stringify({ query, variables })),
    };
    const { res, text } = createsSomething(query) ? await sendOnce(init) : await fetchText(ENDPOINT, init, "Linear");
    const body = parseBody<T>(text);
    if (!res.ok || body.errors || !body.data) {
      throw new Error(`Linear ${res.status}: ${body.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
    }
    return body.data;
  }

  async catalog(team: string): Promise<{ statuses: string[]; labels: string[] }> {
    const data = await this.gql<{
      teams: { nodes: { states: { nodes: { name: string }[] } }[] };
      issueLabels: { nodes: { name: string; retiredAt: string | null }[] };
    }>(
      "query K($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { states { nodes { name } } } } issueLabels(first: 250) { nodes { name retiredAt } } }",
      { key: team },
    );
    const states = data.teams.nodes[0]?.states.nodes ?? [];
    if (states.length === 0) throw new Error(`Linear has no team with key ${team}`);
    const labels = data.issueLabels.nodes.filter((l) => l.retiredAt === null).map((l) => l.name);
    return { statuses: states.map((s) => s.name), labels };
  }

  async listStatuses(team: string): Promise<string[]> {
    const data = await this.gql<{
      teams: { nodes: { states: { nodes: { id: string; name: string; type: string; position: number }[] } }[] };
    }>("query LS($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { states { nodes { id name type position } } } } }", { key: team });
    const states = data.teams.nodes[0]?.states.nodes ?? [];
    if (states.length === 0) throw new Error(`Linear has no team with key ${team}`);
    this.stateIds.set(team, new Map(states.map((s) => [s.name.toLowerCase(), s.id])));
    const order: Record<string, number> = { triage: 0, backlog: 1, unstarted: 2, started: 3, completed: 4, canceled: 5, duplicate: 6 };
    return [...states]
      .sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9) || a.position - b.position)
      .map((s) => s.name);
  }

  async whoAmI(): Promise<{ name: string; workspace: string }> {
    const data = await this.gql<{ viewer: { name: string }; organization: { name: string } }>("query W { viewer { name } organization { name } }", {});
    return { name: data.viewer.name, workspace: data.organization.name };
  }

  async teams(): Promise<LinearTeam[]> {
    const data = await this.gql<{ teams: { nodes: { id: string; key: string; name: string; issueEstimationType: string }[] } }>(
      "query T { teams(first: 250) { nodes { id key name issueEstimationType } } }",
      {},
    );
    return data.teams.nodes.map((t) => ({ id: t.id, key: t.key, name: t.name, usesEstimates: t.issueEstimationType !== "notUsed" }));
  }

  async teamStatuses(team: string): Promise<{ name: string; type: string }[]> {
    const data = await this.gql<{ teams: { nodes: { states: { nodes: { name: string; type: string; position: number }[] } }[] } }>(
      "query TS($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { states { nodes { name type position } } } } }",
      { key: team },
    );
    const states = data.teams.nodes[0]?.states.nodes ?? [];
    return [...states].sort((a, b) => a.position - b.position).map((s) => ({ name: s.name, type: s.type }));
  }

  async teamLabels(team: string, names: string[]): Promise<string[]> {
    if (names.length === 0) return [];
    const nodes = await this.labelNodes(names);
    return nodes.filter((l) => l.team === null || l.team.key === team).map((l) => l.name);
  }

  async createLabel(teamId: string, name: string): Promise<void> {
    const data = await this.gql<{ issueLabelCreate: { success: boolean } }>("mutation NL($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success } }", {
      input: { teamId, name },
    });
    if (!data.issueLabelCreate.success) throw new Error(`Linear did not create the label "${name}"`);
  }

  async listUsers(_team: string): Promise<TrackerUser[]> {
    const data = await this.gql<{
      users: { nodes: { id: string; name: string; email?: string | null; active?: boolean }[] };
    }>("query LU { users(first: 200, filter: { active: { eq: true } }) { nodes { id name email active } } }", {});
    const users = data.users.nodes
      .filter((u) => u.active !== false && u.name.trim().length > 0)
      .map((u) => ({ id: u.id, name: u.name.trim(), email: (u.email ?? "").trim() }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const u of users) this.knownUsers.set(u.id, u.name);
    return users;
  }

  async people(): Promise<TrackerPerson[]> {
    const data = await this.gql<{ users: { nodes: { id: string; name: string; assignedIssues: { nodes: { title: string }[] } }[] } }>(PEOPLE_QUERY, {});
    const people = data.users.nodes
      .map((u) => ({ id: u.id, name: u.name.trim(), recent: u.assignedIssues.nodes.map((i) => i.title) }))
      .filter((p) => p.name.length > 0)
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const p of people) this.knownUsers.set(p.id, p.name);
    return people;
  }

  async setAssignee(ticketId: string, assigneeId: string | null): Promise<void> {
    await this.update(ticketId, { assigneeId });
    const known = this.knownIssues.get(ticketId);
    const name = assigneeId ? this.knownUsers.get(assigneeId) : null;
    recordCommunication({
      platform: "linear",
      action: "linear_assignee",
      ticket: known?.identifier ?? null,
      target: known?.identifier || ticketId,
      url: known?.url ?? "",
      body: assigneeId ? `Assigned to ${name ?? assigneeId}` : "Unassigned",
    });
  }

  async resolveUser(ref: string | null): Promise<string | null> {
    if (ref === null) return null;
    if (ref === "me") {
      const data = await this.gql<{ viewer: { id: string } }>("query { viewer { id } }", {});
      return data.viewer.id;
    }
    const data = await this.gql<{ users: { nodes: { id: string }[] } }>(
      "query U($email: String!) { users(filter: { email: { eq: $email } }) { nodes { id } } }",
      { email: ref },
    );
    const user = data.users.nodes[0];
    if (!user) throw new Error(`No Linear user with email ${ref}`);
    return user.id;
  }

  async candidates(pick: Rules["pick"], assigneeId: string | null): Promise<Ticket[]> {
    return this.issuesMatching(issueFilter(pick, assigneeId));
  }

  async openTickets(assigneeId: string): Promise<Ticket[]> {
    return this.issuesMatching({
      assignee: { id: { eq: assigneeId } },
      state: { type: { nin: CLOSED_STATE_TYPES } },
    });
  }

  async ticketsNamed(identifiers: string[]): Promise<Ticket[]> {
    const teams = [...numbersByTeam(identifiers)];
    if (teams.length === 0) return [];
    return this.issuesMatching({ or: teams.map(([team, numbers]) => ({ team: { key: { eq: team } }, number: { in: numbers } })) });
  }

  async searchTickets(query: string, team: string, limit: number): Promise<Ticket[]> {
    const page = await this.gql<IssuesPage>(SEARCH_QUERY, { filter: searchFilter(query, team), limit });
    return this.toTickets(page);
  }

  private toTickets(page: IssuesPage): Ticket[] {
    for (const node of page.issues.nodes) this.knownIssues.set(node.id, { identifier: node.identifier, url: node.url });
    return page.issues.nodes.map(toTicket);
  }

  private async issuesMatching(filter: Record<string, unknown>): Promise<Ticket[]> {
    const tickets: Ticket[] = [];
    let after: string | null = null;
    do {
      const page: IssuesPage = await this.gql<IssuesPage>(ISSUES_QUERY, {
        filter,
        after,
      });
      tickets.push(...this.toTickets(page));
      after = page.issues.pageInfo.hasNextPage ? page.issues.pageInfo.endCursor : null;
    } while (after !== null);
    return tickets;
  }

  private async issue(id: string): Promise<IssueNode> {
    const data = await this.gql<{ issue: IssueNode }>(`query I($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id });
    this.knownIssues.set(data.issue.id, { identifier: data.issue.identifier, url: data.issue.url });
    return data.issue;
  }

  async getTicket(idOrIdentifier: string): Promise<Ticket> {
    return toTicket(await this.issue(idOrIdentifier));
  }

  async comments(ticketId: string): Promise<TicketComment[]> {
    const data = await this.gql<{ issue: { comments: { nodes: { id: string; body: string; createdAt: string; user?: { name: string } | null }[] } } }>(
      "query C($id: String!) { issue(id: $id) { comments(first: 250) { nodes { id body createdAt user { name } } } } }",
      { id: ticketId },
    );
    return [...data.issue.comments.nodes]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((n) => ({ id: n.id, body: n.body, createdAt: n.createdAt, author: n.user?.name ?? null, outsider: !n.user }));
  }

  async comment(ticketId: string, body: string): Promise<TicketComment> {
    const known = this.knownIssues.get(ticketId);
    const category = linearCommentCategory(body);
    if (!isReplayBypassActive() && outboundModeFor(category) === "approve") {
      const rec = recordCommunication({
        platform: "linear",
        action: "linear_comment",
        ticket: known?.identifier ?? null,
        target: known?.identifier || ticketId,
        url: known?.url ?? "",
        body,
        status: "pending",
        category,
        payload: { kind: "linear_comment", ticketId, rawBody: body },
      });
      return { id: `pending-${rec?.id ?? Date.now()}`, body, createdAt: rec?.at ?? new Date().toISOString() };
    }
    const data = await this.gql<{ commentCreate: { comment: TicketComment } }>(
      "mutation M($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id body createdAt } } }",
      { input: { issueId: ticketId, body } },
    );
    if (!isReplayBypassActive()) {
      recordCommunication({
        platform: "linear",
        action: "linear_comment",
        ticket: known?.identifier ?? null,
        target: known?.identifier || ticketId,
        url: known?.url ?? "",
        body,
        category,
      });
    }
    return data.commentCreate.comment;
  }

  async updateComment(commentId: string, body: string): Promise<void> {
    if (commentId.startsWith("pending-")) return;
    await this.gql("mutation E($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }", {
      id: commentId,
      input: { body },
    });
  }

  private async stateId(team: string, status: string): Promise<string> {
    if (!this.stateIds.has(team)) {
      const data = await this.gql<{ teams: { nodes: { states: { nodes: { id: string; name: string }[] } }[] } }>(
        "query S($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { states { nodes { id name } } } } }",
        { key: team },
      );
      const states = data.teams.nodes[0]?.states.nodes ?? [];
      this.stateIds.set(team, new Map(states.map((s) => [s.name.toLowerCase(), s.id])));
    }
    const id = this.stateIds.get(team)?.get(status.toLowerCase());
    if (!id) throw new Error(`Linear team ${team} has no status "${status}"`);
    return id;
  }

  private async update(ticketId: string, input: Record<string, unknown>): Promise<void> {
    await this.gql("mutation U($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", {
      id: ticketId,
      input,
    });
  }

  async setStatus(ticketId: string, team: string, status: string): Promise<void> {
    const known = this.knownIssues.get(ticketId);
    if (!isReplayBypassActive() && outboundModeFor("linearStatus") === "approve") {
      recordCommunication({
        platform: "linear",
        action: "linear_status",
        ticket: known?.identifier ?? null,
        target: known?.identifier || ticketId,
        url: known?.url ?? "",
        body: `Status changed to ${status}`,
        status: "pending",
        category: "linearStatus",
        payload: { kind: "linear_status", ticketId, team, status },
      });
      return;
    }
    await this.update(ticketId, { stateId: await this.stateId(team, status) });
    if (!isReplayBypassActive()) {
      recordCommunication({
        platform: "linear",
        action: "linear_status",
        ticket: known?.identifier ?? null,
        target: known?.identifier || ticketId,
        url: known?.url ?? "",
        body: `Status changed to ${status}`,
        category: "linearStatus",
      });
    }
  }

  async optIn(ticketId: string): Promise<OptInFacts> {
    const data = await this.gql<{ issue: HistoryIssue }>(HISTORY_QUERY, { id: ticketId });
    const labelsAdded = data.issue.history.nodes.flatMap((h) => (h.addedLabels ?? []).map((l) => ({ label: l.name, by: h.actor?.name ?? null, at: h.createdAt })));
    return { assignee: data.issue.assignee?.name ?? null, labelsAdded };
  }

  async removeLabels(ticketId: string, names: string[]): Promise<void> {
    const drop = new Set(names.map((n) => n.toLowerCase()));
    const issue = await this.issue(ticketId);
    const keep = issue.labels.nodes.filter((l) => !drop.has(l.name.toLowerCase())).map((l) => l.id);
    if (keep.length === issue.labels.nodes.length) return;
    const summary = `Removed label${names.length === 1 ? "" : "s"}: ${names.join(", ")}`;
    if (!isReplayBypassActive() && outboundModeFor("linearStatus") === "approve") {
      recordCommunication({
        platform: "linear",
        action: "linear_labels",
        ticket: issue.identifier,
        target: issue.identifier,
        url: issue.url,
        body: summary,
        status: "pending",
        category: "linearStatus",
        payload: { kind: "linear_labels", ticketId, names },
      });
      return;
    }
    await this.update(ticketId, { labelIds: keep });
    if (!isReplayBypassActive()) {
      recordCommunication({
        platform: "linear",
        action: "linear_labels",
        ticket: issue.identifier,
        target: issue.identifier,
        url: issue.url,
        body: summary,
        category: "linearStatus",
      });
    }
  }

  private async labelNodes(names: string[]): Promise<LabelNode[]> {
    const data = await this.gql<{ issueLabels: { nodes: LabelNode[] } }>(
      "query L($filter: IssueLabelFilter) { issueLabels(filter: $filter, first: 250) { nodes { id name team { key } } } }",
      { filter: { or: names.map((name) => ({ name: { eqIgnoreCase: name } })) } },
    );
    return data.issueLabels.nodes;
  }

  private async labelIds(team: string, names: string[]): Promise<string[]> {
    const nodes = await this.labelNodes(names);
    return names.map((name) => {
      const found = nodes.find((l) => l.name.toLowerCase() === name.toLowerCase() && (l.team === null || l.team.key === team));
      if (!found) throw new Error(`The Linear label "${name}" does not exist in team ${team}. Foreman adds this label to every ticket it works on. Fix: in Linear, open team ${team} settings, Labels, create "${name}", then press Start again.`);
      return found.id;
    });
  }

  async addLabels(ticketId: string, team: string, names: string[]): Promise<void> {
    if (names.length === 0) return;
    const issue = await this.issue(ticketId);
    const have = new Set(issue.labels.nodes.map((l) => l.name.toLowerCase()));
    const missing = names.filter((n) => !have.has(n.toLowerCase()));
    if (missing.length === 0) return;
    const ids = await this.labelIds(team, missing);
    await this.update(ticketId, { labelIds: [...issue.labels.nodes.map((l) => l.id), ...ids] });
  }
}
