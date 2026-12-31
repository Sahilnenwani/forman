import { isReplayBypassActive, outboundModeFor, recordCommunication } from "../comms-store.js";
import { fetchWithRetry, HttpStatusError, requestJson } from "../http.js";
import { redact } from "../log.js";
import { isMarkedReply } from "../markers.js";

const API = "https://api.github.com";

export interface Pull {
  number: number;
  url: string;
  body: string;
  headRef: string;
  headSha: string;
  baseRef?: string;
  title: string;
  author: string;
  authorIsBot: boolean;
  fromFork: boolean;
}

export interface Review {
  id: number | null;
  login: string;
  commitId: string;
  state: string;
  body: string;
  isBot: boolean;
  submittedAt: string;
  url: string;
}

export interface IssueComment {
  body: string;
  login: string;
  isBot: boolean;
  createdAt: string;
  url: string;
}

export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
  summary: string;
  jobId: number | null;
  app: string;
}

export interface PullState {
  id?: string;
  state: string;
  draft: boolean;
  mergeState: string;
  reviewDecision: string;
  changesBy: string[];
}

const PULL_STATE_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id state isDraft mergeStateStatus reviewDecision latestReviews(first:50){nodes{state author{login}}}}}}`;

interface PullStateData {
  repository: { pullRequest: { id: string; state: string; isDraft: boolean; mergeStateStatus: string; reviewDecision: string | null; latestReviews: { nodes: { state: string; author: { login: string } | null }[] } } };
}

export interface PullRef {
  url: string;
  repo: string;
  number: number;
}

function pullStatesQuery(count: number): string {
  const indexes = Array.from({ length: count }, (_, i) => i);
  const variables = indexes.map((i) => `$owner${i}:String!,$name${i}:String!,$number${i}:Int!`).join(",");
  const fields = indexes.map((i) => `p${i}:repository(owner:$owner${i},name:$name${i}){pullRequest(number:$number${i}){state}}`).join(" ");
  return `query(${variables}){${fields}}`;
}

export interface CommitStatus {
  context: string;
  state: string;
  url: string;
  description: string;
}

export interface OrgRepo {
  name: string;
  github: string;
  canPush: boolean;
  archived: boolean;
  description: string;
}

export interface Thread {
  id?: string;
  isOutdated?: boolean;
  path: string;
  line: number | null;
  body: string;
  url: string;
  author: string;
  firstIsBot?: boolean;
  createdAt: string;
  lastAuthor: string;
  lastBody: string;
  lastAt: string;
  lastIsBot: boolean;
  answered?: boolean;
}

interface RawPull {
  number: number;
  html_url: string;
  body: string | null;
  title: string;
  user?: { login: string; type?: string } | null;
  head: { ref: string; sha: string; repo?: { full_name: string } | null };
  base?: { ref: string; repo?: { full_name: string } | null };
}

interface ThreadComment {
  author: { login: string; __typename: string } | null;
  body: string;
  path: string;
  line: number | null;
  url: string;
  createdAt: string;
}

const RECENT_COMMENTS = 20;

interface ThreadsData {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: {
          id: string;
          isResolved: boolean;
          isOutdated: boolean;
          first: { nodes: ThreadComment[] };
          last: { nodes: ThreadComment[] };
        }[];
      };
    };
  };
}

const THREADS_QUERY = `
query Threads($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          isOutdated
          first: comments(first: 1) { nodes { author { login __typename } body path line url createdAt } }
          last: comments(last: ${RECENT_COMMENTS}) { nodes { author { login __typename } body path line url createdAt } }
        }
      }
    }
  }
}`;

const REPLY_THREAD_MUTATION = `mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { id } } }`;
const RESOLVE_THREAD_MUTATION = `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }`;
const READY_PULL_MUTATION = `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`;

export interface FactReview {
  id: string;
  author: string;
  isBot: boolean;
  state: string;
  body: string;
  submittedAt: string;
}

export interface FactThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  body: string;
  url: string;
  author: string;
  isBot: boolean;
  createdAt: string;
}

export interface PullFacts {
  state: "OPEN" | "MERGED" | "CLOSED";
  author: string;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  additions: number;
  deletions: number;
  files: number;
  reviews: FactReview[];
  threads: FactThread[];
}

export interface PullCheck {
  sha: string;
  name: string;
  app: string;
  conclusion: string;
  startedAt: string | null;
  completedAt: string | null;
  pushedAt: string;
}

type Actor = { login: string; __typename: string } | null;

interface MetaData {
  repository: {
    pullRequest: {
      state: PullFacts["state"];
      author: Actor;
      createdAt: string;
      mergedAt: string | null;
      closedAt: string | null;
      additions: number;
      deletions: number;
      changedFiles: number;
    };
  };
}

interface Connection<T> {
  repository: { pullRequest: { items: { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } };
}

interface ReviewNode {
  id: string;
  state: string;
  body: string | null;
  submittedAt: string | null;
  author: Actor;
}

interface ThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  comments: { nodes: { author: Actor; body: string; path: string; url: string; createdAt: string }[] };
}

type RollupNode =
  | { __typename: "CheckRun"; name: string; status: string; conclusion: string | null; startedAt: string | null; completedAt: string | null; checkSuite: { app: { slug: string } | null } | null }
  | { __typename: "StatusContext"; context: string; state: string; createdAt: string };

interface ChecksData {
  repository: {
    pullRequest: {
      commits: { nodes: { commit: { oid: string; committedDate: string; statusCheckRollup: { contexts: { nodes: (RollupNode | null)[] } } | null } }[] };
    };
  };
}

function onPull(args: string, fields: string): string {
  return `query($owner:String!,$name:String!,$number:Int!${args}){repository(owner:$owner,name:$name){pullRequest(number:$number){${fields}}}}`;
}

const META_QUERY = onPull("", "state author{login __typename} createdAt mergedAt closedAt additions deletions changedFiles");
const PAGE_INFO = "pageInfo{hasNextPage endCursor}";
const FACT_REVIEWS_QUERY = onPull(",$cursor:String", `items:reviews(first:100,after:$cursor){nodes{id state body submittedAt author{login __typename}} ${PAGE_INFO}}`);
const FACT_THREADS_QUERY = onPull(",$cursor:String", `items:reviewThreads(first:100,after:$cursor){nodes{id isResolved isOutdated comments(first:1){nodes{author{login __typename} body path url createdAt}}} ${PAGE_INFO}}`);
const CHECKS_QUERY = onPull("", "commits(last:50){nodes{commit{oid committedDate statusCheckRollup{contexts(first:50){nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt checkSuite{app{slug}}} ... on StatusContext{context state createdAt}}}}}}}");

const STATUS_CONCLUSIONS: Record<string, string> = { SUCCESS: "success", FAILURE: "failure", ERROR: "failure" };

function toFactReview(node: ReviewNode): FactReview[] {
  if (!node.submittedAt) return [];
  return [{ id: node.id, author: node.author?.login ?? "", isBot: node.author?.__typename === "Bot", state: node.state, body: node.body ?? "", submittedAt: node.submittedAt }];
}

function toFactThread(node: ThreadNode): FactThread[] {
  const first = node.comments.nodes[0];
  if (!first) return [];
  const { author, body, path, url, createdAt } = first;
  return [{ id: node.id, isResolved: node.isResolved, isOutdated: node.isOutdated, path, body, url, createdAt, author: author?.login ?? "", isBot: author?.__typename === "Bot" }];
}

function toPullCheck(node: RollupNode, sha: string, pushedAt: string): PullCheck[] {
  if (node.__typename === "StatusContext") {
    const conclusion = STATUS_CONCLUSIONS[node.state];
    if (!conclusion) return [];
    return [{ sha, pushedAt, conclusion, name: node.context, app: "", startedAt: null, completedAt: node.createdAt }];
  }
  if (node.status !== "COMPLETED" || !node.conclusion) return [];
  const { name, startedAt, completedAt } = node;
  return [{ sha, pushedAt, name, startedAt, completedAt, app: node.checkSuite?.app?.slug ?? "", conclusion: node.conclusion.toLowerCase() }];
}

function toPull(raw: RawPull): Pull {
  return {
    number: raw.number,
    url: raw.html_url,
    body: raw.body ?? "",
    headRef: raw.head.ref,
    headSha: raw.head.sha,
    baseRef: raw.base?.ref,
    title: raw.title,
    author: raw.user?.login ?? "",
    authorIsBot: raw.user?.type === "Bot",
    fromFork: !raw.head.repo || raw.head.repo.full_name !== raw.base?.repo?.full_name,
  };
}

export function toThread(id: string, isOutdated: boolean, first: ThreadComment, recent: ThreadComment[]): Thread {
  const others = recent.filter((c) => !isMarkedReply(c.body));
  const last = others.at(-1) ?? first;
  return {
    id,
    isOutdated,
    path: first.path,
    line: first.line,
    body: first.body,
    url: first.url,
    author: first.author?.login ?? "",
    firstIsBot: first.author?.__typename === "Bot",
    createdAt: first.createdAt,
    lastAuthor: last.author?.login ?? "",
    lastBody: last.body,
    lastAt: last.createdAt,
    lastIsBot: last.author?.__typename === "Bot",
    ...(others.length < recent.length ? { answered: true } : {}),
  };
}

const JOB_IN_URL = /\/job\/(\d+)/;

interface RawCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  details_url: string | null;
  output?: { title?: string | null; summary?: string | null };
  app?: { slug?: string | null } | null;
}

function toCheckRun(raw: RawCheckRun): CheckRun {
  const job = JOB_IN_URL.exec(raw.details_url ?? "")?.[1];
  const summary = [raw.output?.title, raw.output?.summary].filter((t): t is string => Boolean(t)).join("\n");
  return { id: raw.id, name: raw.name, status: raw.status, conclusion: raw.conclusion, url: raw.html_url ?? raw.details_url ?? "", summary, jobId: job ? Number(job) : null, app: raw.app?.slug ?? "" };
}

const LOG_LINES = 150;

export function botLogin(login: string): string {
  return login.replace(/\[bot\]$/, "").toLowerCase();
}

const REPO_IN_PATH = /^\/repos\/([^/]+\/[^/]+)/;

function repoOf(path: string): string {
  return REPO_IN_PATH.exec(path)?.[1] ?? "this repo";
}

function accessHelp(status: number, repo: string): string | null {
  if (status === 401) return "GitHub rejected GITHUB_TOKEN. It is wrong or expired. Make a new token and put it in .env.";
  const owner = repo.split("/")[0];
  if (status === 404) {
    return `GitHub can't see the repo ${repo}, so GITHUB_TOKEN has no access to it. Fix: edit the token on GitHub, set Resource owner to ${owner}, add ${repo} under Repository access, then ask a ${owner} org admin to approve the token.`;
  }
  if (status === 403) {
    return `GitHub refused GITHUB_TOKEN on ${repo}. The token is missing a permission, or the ${owner} org has not approved it yet. Check the permissions in docs/SETUP.md, under GitHub token.`;
  }
  return null;
}

function explainAccess(err: unknown, path: string): unknown {
  if (!(err instanceof HttpStatusError)) return err;
  const help = accessHelp(err.status, repoOf(path));
  return help ? new Error(help) : err;
}

const TRUST_TTL_MS = 10 * 60_000;
const WRITE_ACCESS = new Set(["admin", "write"]);

interface Remembered {
  value: boolean;
  until: number;
}

interface RawRepo {
  name: string;
  full_name: string;
  description?: string | null;
  archived?: boolean;
  private?: boolean;
  default_branch?: string;
  permissions?: { push?: boolean };
}

export interface OwnRepo extends OrgRepo {
  private: boolean;
  defaultBranch: string;
}

function toOrgRepo(r: RawRepo): OrgRepo {
  return { name: r.name, github: r.full_name, canPush: r.permissions?.push === true, archived: r.archived === true, description: r.description ?? "" };
}

export class GitHub {
  private readonly trust = new Map<string, Remembered>();

  constructor(private readonly token: string) {}

  private async remember(key: string, ask: () => Promise<boolean>): Promise<boolean> {
    const known = this.trust.get(key);
    if (known && known.until > Date.now()) return known.value;
    const value = await ask();
    this.trust.set(key, { value, until: Date.now() + TRUST_TTL_MS });
    return value;
  }

  private isPrivate(repo: string): Promise<boolean> {
    return this.remember(repo, async () => (await this.rest<{ private?: boolean }>(`/repos/${repo}`)).private === true);
  }

  private canWrite(repo: string, login: string): Promise<boolean> {
    return this.remember(`${repo} ${login}`, async () => {
      const path = `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`;
      try {
        const raw = await requestJson<{ permission?: string }>(`${API}${path}`, { headers: this.headers() }, `GitHub ${path}`);
        return WRITE_ACCESS.has(raw.permission ?? "");
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 404) return false;
        throw explainAccess(err, path);
      }
    });
  }

  async trustedAuthors(repo: string, logins: string[]): Promise<Set<string>> {
    const people = [...new Set(logins.filter((l) => l.length > 0).map((l) => l.toLowerCase()))];
    if (people.length === 0 || (await this.isPrivate(repo))) return new Set(people);
    const trusted = await Promise.all(people.map((login) => this.canWrite(repo, login)));
    return new Set(people.filter((_login, i) => trusted[i]));
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "foreman",
    };
  }

  private async rest<T>(path: string, init: RequestInit = {}): Promise<T> {
    try {
      return await requestJson<T>(`${API}${path}`, { ...init, headers: this.headers() }, `GitHub ${path}`);
    } catch (err) {
      throw explainAccess(err, path);
    }
  }

  private async paginate<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; ; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = await this.rest<T[]>(`${path}${sep}per_page=100&page=${page}`);
      all.push(...batch);
      if (batch.length < 100) return all;
    }
  }

  async canPush(repo: string): Promise<boolean> {
    const raw = await this.rest<{ permissions?: { push?: boolean } }>(`/repos/${repo}`);
    return raw.permissions?.push === true;
  }

  async orgRepos(owner: string): Promise<OrgRepo[]> {
    try {
      const raw = await requestJson<RawRepo[]>(`${API}/orgs/${owner}/repos?type=all&per_page=1`, { headers: this.headers() }, `GitHub /orgs/${owner}/repos`);
      if (raw.length === 0) return [];
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 404) return this.personalRepos(owner);
      throw explainAccess(err, `/orgs/${owner}/repos`);
    }
    return (await this.paginate<RawRepo>(`/orgs/${owner}/repos?type=all`)).map(toOrgRepo);
  }

  private async personalRepos(owner: string): Promise<OrgRepo[]> {
    const prefix = `${owner.toLowerCase()}/`;
    return (await this.myRepos()).filter((r) => r.github.toLowerCase().startsWith(prefix));
  }

  async login(): Promise<string> {
    return (await this.rest<{ login: string }>("/user")).login;
  }

  async myRepos(): Promise<OwnRepo[]> {
    const raw = await this.paginate<RawRepo>("/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed");
    return raw.map((r) => ({ ...toOrgRepo(r), private: r.private === true, defaultBranch: r.default_branch ?? "main" }));
  }

  async repo(name: string): Promise<OwnRepo> {
    const raw = await this.rest<RawRepo>(`/repos/${name}`);
    return { ...toOrgRepo(raw), private: raw.private === true, defaultBranch: raw.default_branch ?? "main" };
  }

  async rootFiles(repo: string): Promise<string[]> {
    const raw = await this.rest<{ name: string }[]>(`/repos/${repo}/contents`);
    return raw.map((f) => f.name);
  }

  async readText(repo: string, path: string): Promise<string> {
    const raw = await this.rest<{ content?: string }>(`/repos/${repo}/contents/${path}`);
    return Buffer.from(raw.content ?? "", "base64").toString("utf8");
  }

  async canReadChecks(repo: string): Promise<boolean> {
    const path = `/repos/${repo}/commits/HEAD/check-runs?per_page=1`;
    try {
      await requestJson(`${API}${path}`, { headers: this.headers() }, `GitHub ${path}`);
      return true;
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 403) return false;
      if (err instanceof HttpStatusError && err.status === 409) return true;
      throw explainAccess(err, path);
    }
  }

  async openPulls(repo: string): Promise<Pull[]> {
    const raw = await this.paginate<RawPull>(`/repos/${repo}/pulls?state=open`);
    return raw.map(toPull);
  }

  async pullBody(repo: string, number: number): Promise<string> {
    const raw = await this.rest<RawPull>(`/repos/${repo}/pulls/${number}`);
    return raw.body ?? "";
  }

  async recentPulls(repo: string, limit = 25): Promise<(Pull & { state: string; mergedAt: string | null })[]> {
    const perPage = Math.max(1, Math.min(limit, 50));
    const raw = await this.rest<(RawPull & { state?: string; merged_at?: string | null })[]>(
      `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${perPage}`,
    );
    return raw.map((r) => ({ ...toPull(r), state: r.state ?? "open", mergedAt: r.merged_at ?? null }));
  }

  async createPull(repo: string, input: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<Pull> {
    const raw = await this.rest<RawPull>(`/repos/${repo}/pulls`, { method: "POST", body: redact(JSON.stringify(input)) });
    const pull = toPull(raw);
    recordCommunication({
      platform: "github",
      action: input.draft ? "pr_opened_draft" : "pr_opened",
      target: `${repo}#${pull.number}`,
      url: pull.url,
      body: `${input.title}\n\n${input.body}`,
    });
    return pull;
  }

  async updatePullBody(repo: string, number: number, body: string): Promise<void> {
    await this.rest(`/repos/${repo}/pulls/${number}`, { method: "PATCH", body: redact(JSON.stringify({ body })) });
    recordCommunication({ platform: "github", action: "pr_updated", target: `${repo}#${number}`, body });
  }

  async reviews(repo: string, number: number): Promise<Review[]> {
    const raw = await this.paginate<{ id?: number; user: { login: string; type?: string } | null; commit_id: string; state?: string; body?: string | null; submitted_at?: string | null; html_url?: string }>(`/repos/${repo}/pulls/${number}/reviews`);
    return raw.map((r) => ({
      id: r.id ?? null,
      login: r.user?.login ?? "",
      commitId: r.commit_id,
      state: r.state ?? "",
      body: r.body ?? "",
      isBot: r.user?.type === "Bot",
      submittedAt: r.submitted_at ?? "",
      url: r.html_url ?? "",
    }));
  }

  async comments(repo: string, number: number): Promise<IssueComment[]> {
    const raw = await this.paginate<{ body: string | null; user: { login: string; type?: string } | null; created_at: string; html_url: string }>(`/repos/${repo}/issues/${number}/comments`);
    return raw.map((c) => ({ body: c.body ?? "", login: c.user?.login ?? "", isBot: c.user?.type === "Bot", createdAt: c.created_at, url: c.html_url }));
  }

  async checkRuns(repo: string, sha: string): Promise<CheckRun[]> {
    const all: CheckRun[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.rest<{ check_runs: RawCheckRun[] }>(`/repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100&page=${page}`);
      all.push(...batch.check_runs.map(toCheckRun));
      if (batch.check_runs.length < 100) return all;
    }
  }

  async statuses(repo: string, sha: string): Promise<CommitStatus[]> {
    const raw = await this.rest<{ statuses: { context: string; state: string; target_url: string | null; description: string | null }[] }>(`/repos/${repo}/commits/${sha}/status?per_page=100`);
    return raw.statuses.map((s) => ({ context: s.context, state: s.state, url: s.target_url ?? "", description: s.description ?? "" }));
  }

  async checkAnnotations(repo: string, checkRunId: number): Promise<string[]> {
    const raw = await this.rest<{ path: string; start_line: number; annotation_level: string; message: string }[]>(`/repos/${repo}/check-runs/${checkRunId}/annotations?per_page=50`);
    return raw.map((a) => `${a.path}:${a.start_line} ${a.annotation_level}: ${a.message}`);
  }

  async jobLogTail(repo: string, jobId: number): Promise<string> {
    const res = await fetchWithRetry(`${API}/repos/${repo}/actions/jobs/${jobId}/logs`, { headers: this.headers() }, "GitHub job log");
    if (!res.ok) throw explainAccess(new HttpStatusError(`GitHub job log HTTP ${res.status}`, res.status), `/repos/${repo}`);
    return (await res.text()).split("\n").slice(-LOG_LINES).join("\n");
  }

  async addComment(repo: string, number: number, body: string): Promise<void> {
    if (!isReplayBypassActive() && outboundModeFor("githubPrComment") === "approve") {
      recordCommunication({
        platform: "github",
        action: "pr_comment",
        target: `${repo}#${number}`,
        url: `https://github.com/${repo}/pull/${number}`,
        body,
        status: "pending",
        category: "githubPrComment",
        payload: { kind: "github_pr_comment", repo, number, rawBody: body },
      });
      return;
    }
    await this.rest(`/repos/${repo}/issues/${number}/comments`, { method: "POST", body: redact(JSON.stringify({ body })) });
    if (!isReplayBypassActive()) {
      recordCommunication({
        platform: "github",
        action: "pr_comment",
        target: `${repo}#${number}`,
        url: `https://github.com/${repo}/pull/${number}`,
        body,
        category: "githubPrComment",
      });
    }
  }

  async recentAuthors(repo: string): Promise<string[]> {
    const raw = await this.rest<{ author: { type?: string } | null; commit: { author: { name: string } | null } }[]>(`/repos/${repo}/commits?per_page=50`);
    const commits = new Map<string, number>();
    for (const c of raw) {
      const name = c.commit.author?.name.trim();
      if (name && c.author?.type !== "Bot") commits.set(name, (commits.get(name) ?? 0) + 1);
    }
    return [...commits].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  }

  async commitDate(repo: string, sha: string): Promise<Date> {
    const raw = await this.rest<{ commit: { committer: { date: string } } }>(`/repos/${repo}/commits/${sha}`);
    return new Date(raw.commit.committer.date);
  }

  private async graphqlRaw<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const data = await requestJson<{ data?: T; errors?: { message: string }[] }>(
      `${API}/graphql`,
      { method: "POST", headers: this.headers(), body: redact(JSON.stringify({ query, variables })) },
      "GitHub graphql",
    );
    if (!data.data) throw new Error(`GitHub graphql: ${data.errors?.map((e) => e.message).join("; ")}`);
    return data.data;
  }

  private async graphql<T>(query: string, repo: string, number: number): Promise<T> {
    const [owner, name] = repo.split("/");
    return this.graphqlRaw<T>(query, { owner, name, number });
  }

  private async strictGraphql<T>(query: string, repo: string, number: number, extra: Record<string, unknown> = {}): Promise<T> {
    const [owner, name] = repo.split("/");
    const reply = await requestJson<{ data?: T; errors?: { message: string }[] }>(
      `${API}/graphql`,
      { method: "POST", headers: this.headers(), body: redact(JSON.stringify({ query, variables: { owner, name, number, ...extra } })) },
      "GitHub graphql",
    );
    if (!reply.data || reply.errors?.length) throw new Error(`GitHub graphql: ${reply.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
    return reply.data;
  }

  private async everyNode<T>(query: string, repo: string, number: number): Promise<T[]> {
    const all: T[] = [];
    let cursor: string | null = null;
    do {
      const data: Connection<T> = await this.strictGraphql<Connection<T>>(query, repo, number, { cursor });
      const { nodes, pageInfo } = data.repository.pullRequest.items;
      all.push(...nodes);
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (cursor);
    return all;
  }

  async pullFacts(repo: string, number: number): Promise<PullFacts> {
    const pr = (await this.strictGraphql<MetaData>(META_QUERY, repo, number)).repository.pullRequest;
    const reviews = await this.everyNode<ReviewNode>(FACT_REVIEWS_QUERY, repo, number);
    const threads = await this.everyNode<ThreadNode>(FACT_THREADS_QUERY, repo, number);
    return {
      state: pr.state,
      author: pr.author?.login ?? "",
      createdAt: pr.createdAt,
      mergedAt: pr.mergedAt,
      closedAt: pr.closedAt,
      additions: pr.additions,
      deletions: pr.deletions,
      files: pr.changedFiles,
      reviews: reviews.flatMap(toFactReview),
      threads: threads.flatMap(toFactThread),
    };
  }

  async pullChecks(repo: string, number: number): Promise<PullCheck[]> {
    const data = await this.strictGraphql<ChecksData>(CHECKS_QUERY, repo, number);
    return data.repository.pullRequest.commits.nodes.flatMap(({ commit }) =>
      (commit.statusCheckRollup?.contexts.nodes ?? []).flatMap((node) => (node ? toPullCheck(node, commit.oid, commit.committedDate) : [])),
    );
  }

  async pullState(repo: string, number: number): Promise<PullState> {
    const pr = (await this.graphql<PullStateData>(PULL_STATE_QUERY, repo, number)).repository.pullRequest;
    const changesBy = pr.latestReviews.nodes.filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.author?.login ?? "someone");
    return { id: pr.id, state: pr.state, draft: pr.isDraft, mergeState: pr.mergeStateStatus, reviewDecision: pr.reviewDecision ?? "", changesBy };
  }

  async pullStates(pulls: PullRef[]): Promise<Map<string, string>> {
    const states = new Map<string, string>();
    if (pulls.length === 0) return states;
    const variables: Record<string, unknown> = {};
    pulls.forEach((pull, i) => {
      const [owner, name] = pull.repo.split("/");
      Object.assign(variables, { [`owner${i}`]: owner, [`name${i}`]: name, [`number${i}`]: pull.number });
    });
    const data = await this.graphqlRaw<Record<string, { pullRequest: { state: string } | null } | null>>(pullStatesQuery(pulls.length), variables);
    pulls.forEach((pull, i) => {
      const state = data[`p${i}`]?.pullRequest?.state;
      if (state) states.set(pull.url, state);
    });
    return states;
  }

  async unresolvedThreads(repo: string, number: number): Promise<Thread[]> {
    const data = await this.graphql<ThreadsData>(THREADS_QUERY, repo, number);
    const out: Thread[] = [];
    for (const t of data.repository.pullRequest.reviewThreads.nodes) {
      const first = t.first.nodes[0];
      if (t.isResolved || !first) continue;
      out.push(toThread(t.id, t.isOutdated === true, first, t.last.nodes));
    }
    return out;
  }

  async replyThread(threadId: string, body: string): Promise<void> {
    if (!isReplayBypassActive() && outboundModeFor("githubReviewReply") === "approve") {
      recordCommunication({
        platform: "github",
        action: "review_reply",
        target: threadId,
        body,
        status: "pending",
        category: "githubReviewReply",
        payload: { kind: "github_review_reply", threadId, rawBody: body },
      });
      return;
    }
    await this.graphqlRaw(REPLY_THREAD_MUTATION, { id: threadId, body });
    if (!isReplayBypassActive()) {
      recordCommunication({
        platform: "github",
        action: "review_reply",
        target: threadId,
        body,
        category: "githubReviewReply",
      });
    }
  }

  async resolveThread(threadId: string): Promise<void> {
    await this.graphqlRaw(RESOLVE_THREAD_MUTATION, { id: threadId });
  }

  async markPullReady(pullId: string): Promise<void> {
    await this.graphqlRaw(READY_PULL_MUTATION, { id: pullId });
    recordCommunication({
      platform: "github",
      action: "pr_marked_ready",
      target: pullId,
      body: "Marked pull request ready for review",
    });
  }
}

export type GitHubApi = Pick<GitHub, keyof GitHub>;
