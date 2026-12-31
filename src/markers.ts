const PATTERN = /<!-- foreman ([^>]*?) -->/g;
const HIDDEN_MARKER = /\s*<!--\s*foreman\b[^>]*-->\s*/g;

const SIGN_OFFS = {
  Question: { id: "question", fields: { kind: "clarify" } },
  "Approval request": { id: "question", fields: { kind: "approval" } },
  Answer: { id: "answer", fields: {} },
  Approved: { id: "answer", fields: { decision: "approve" } },
  Rejected: { id: "answer", fields: { decision: "reject" } },
  "Handed over": { id: "answer", fields: { decision: "handed" } },
  "Staging check": { id: "staging", fields: {} },
  "No change needed": { id: "notNeeded", fields: {} },
  Update: { id: "notice", fields: {} },
} as const;

export type SignOff = keyof typeof SIGN_OFFS;

const SIGN_OFF_LINE = new RegExp(`(?:^|\\n)[*_ \\t]*Foreman · (${Object.keys(SIGN_OFFS).join("|")})(?: · ref ([a-z0-9]+))?[*_ \\t]*$`);

export function marker(fields: Record<string, string | number>): string {
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${v}`);
  return `<!-- foreman ${pairs.join(" ")} -->`;
}

export function pullMarker(ticket: string): string {
  return marker({ task: ticket });
}

export function pullTicket(body: string): string | null {
  const found = readMarkers(body).find((m) => m.task || m.ticket);
  return found?.task ?? found?.ticket ?? null;
}

const REPLY_MARKER = marker({ reply: 1 });

export function markReply(body: string): string {
  return `${body}\n\n${REPLY_MARKER}`;
}

export function isMarkedReply(body: string): boolean {
  return readMarkers(body).some((m) => m.reply);
}

export function signOff(label: SignOff, ref: string | number = ""): string {
  const reference = ref === "" ? "" : ` · ref ${ref}`;
  return `_Foreman · ${label}${reference}_`;
}

function readSignOff(text: string): Record<string, string>[] {
  const match = SIGN_OFF_LINE.exec(text.trimEnd());
  if (!match) return [];
  const { id, fields } = SIGN_OFFS[match[1] as SignOff];
  return [{ [id]: match[2] ?? "", ...fields }];
}

export function readMarkers(text: string): Record<string, string>[] {
  const hidden = [...text.matchAll(PATTERN)].map((m) => pairs(m[1] ?? ""));
  return [...hidden, ...readSignOff(text)];
}

export function withoutMarkers(text: string): string {
  return text.replace(HIDDEN_MARKER, "\n").trimEnd().replace(SIGN_OFF_LINE, "").trim();
}

export function markerTexts(text: string): string[] {
  const hidden = text.match(/<!--\s*foreman\b[^>]*-->/g) ?? [];
  const visible = SIGN_OFF_LINE.exec(text.trimEnd())?.[0].trim();
  return visible ? [...hidden, visible] : [...hidden];
}

export function joinRepos(repos: string[]): string {
  return repos.join(",");
}

export function splitRepos(text: string): string[] {
  return text.split(",").filter((r) => r.length > 0);
}

export function sameRepos(a: string, b: string): boolean {
  return [...splitRepos(a)].sort().join(",") === [...splitRepos(b)].sort().join(",");
}

export interface ClaimFields {
  owner: string;
  repo: string;
  attempt: number;
  heartbeat: string;
  branch: string | null;
}

const CLAIM_FIELDS = /foreman claim=([^`\n]*)/;

function pairs(text: string): Record<string, string> {
  const entries = text.trim().split(/\s+/).map((pair) => pair.split("="));
  return Object.fromEntries(entries.filter((e) => e.length === 2));
}

export function claimLine(runId: string, fields?: ClaimFields): string {
  const head = `foreman: claimed (run ${runId})`;
  if (!fields) return head;
  const owner = fields.owner.replace(/[^A-Za-z0-9.-]+/g, "-");
  const branch = fields.branch === null ? "" : ` branch=${fields.branch}`;
  return `${head}\n\n\`foreman claim=${runId} owner=${owner} repo=${fields.repo} attempt=${fields.attempt} heartbeat=${fields.heartbeat}${branch}\``;
}

export function readClaim(body: string): Record<string, string> | null {
  if (!body.startsWith("foreman: claimed (run ")) return null;
  const match = CLAIM_FIELDS.exec(body);
  if (!match) return null;
  return { claim: "", ...pairs(`claim=${match[1] ?? ""}`) };
}

export function claimRunId(body: string): string | null {
  return /foreman: claimed \(run ([a-z0-9-]+)\)/.exec(body)?.[1] ?? null;
}

export const TAKEN_UP = "Taken up";

const LEGACY_GAVE_UP = "Foreman could not fix this ticket, please take it over.";

export const GAVE_UP = "Could not finish this ticket automatically, please take it over.";

export function gaveUpLine(ownerUrl: string | null): string {
  return ownerUrl ? `${ownerUrl} ${GAVE_UP}` : GAVE_UP;
}

export function isWorkerText(body: string): boolean {
  const text = body.trim();
  return text.startsWith("foreman") || text === TAKEN_UP || text.endsWith(GAVE_UP) || text.endsWith(LEGACY_GAVE_UP) || readMarkers(body).length > 0;
}
