import type { Context } from "./context.js";
import type { IssueComment, Pull, Review, Thread } from "./github/client.js";

export interface PullTalk {
  reviews: Review[];
  comments: IssueComment[];
  threads: Thread[];
}

type Github = Context["github"];

function withoutUntrustedReply(thread: Thread, trusted: Set<string>): Thread {
  if (thread.lastIsBot || trusted.has(thread.lastAuthor.toLowerCase())) return thread;
  return { ...thread, lastAuthor: thread.author, lastBody: thread.body, lastAt: thread.createdAt, lastIsBot: thread.firstIsBot === true };
}

export async function trustedTalk(github: Github, repo: string, talk: PullTalk): Promise<PullTalk> {
  const people = [
    ...talk.reviews.filter((r) => !r.isBot).map((r) => r.login),
    ...talk.comments.filter((c) => !c.isBot).map((c) => c.login),
    ...talk.threads.filter((t) => !t.firstIsBot).map((t) => t.author),
    ...talk.threads.filter((t) => !t.lastIsBot).map((t) => t.lastAuthor),
  ];
  const trusted = await github.trustedAuthors(repo, people);
  const has = (login: string): boolean => trusted.has(login.toLowerCase());
  return {
    reviews: talk.reviews.filter((r) => r.isBot || has(r.login)),
    comments: talk.comments.filter((c) => c.isBot || has(c.login)),
    threads: talk.threads.filter((t) => t.firstIsBot || has(t.author)).map((t) => withoutUntrustedReply(t, trusted)),
  };
}

export async function trustedPulls<T extends Pull>(github: Github, repo: string, pulls: T[]): Promise<T[]> {
  const inside = pulls.filter((p) => !p.fromFork);
  const trusted = await github.trustedAuthors(repo, inside.filter((p) => !p.authorIsBot).map((p) => p.author));
  return inside.filter((p) => p.authorIsBot || trusted.has(p.author.toLowerCase()));
}

export async function openOwnPulls(github: Github, repo: string): Promise<Pull[]> {
  return trustedPulls(github, repo, await github.openPulls(repo));
}

function names(text: string, ticket: string): boolean {
  const id = ticket.replace(/[^a-z0-9-]/gi, "");
  return id.length > 0 && new RegExp(`(?<![a-z0-9])${id}(?![0-9])`, "i").test(text);
}

export function pullForTicket(pulls: Pull[], urls: string[], ticket: string): Pull | null {
  return pulls.find((p) => urls.includes(p.url)) ?? pulls.find((p) => names(p.title, ticket) || names(p.body, ticket)) ?? null;
}
