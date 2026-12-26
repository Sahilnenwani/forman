const PATTERN = /<!-- foreman ([^>]*?) -->/g;

export function marker(fields: Record<string, string | number>): string {
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${v}`);
  return `<!-- foreman ${pairs.join(" ")} -->`;
}

export function readMarkers(text: string): Record<string, string>[] {
  return [...text.matchAll(PATTERN)].map((m) => {
    const entries = (m[1] ?? "").split(/\s+/).map((pair) => pair.split("="));
    return Object.fromEntries(entries.filter((e) => e.length === 2));
  });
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
