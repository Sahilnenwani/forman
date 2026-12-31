export type NoticeKind = "opened" | "ready" | "fix-cap-reached" | "cost-cap-reached" | "no-review" | "left-open" | "failed" | "halted" | "question" | "stuck";

export interface Notice {
  kind: NoticeKind;
  ticket: string;
  ticketId: string | null;
  title: string;
  url: string;
  detail: string;
}

export interface Notifier {
  name: string;
  send(notice: Notice): Promise<void>;
}

const HEADLINES: Record<NoticeKind, string> = {
  opened: "PR opened",
  ready: "PR is clean and ready for review",
  "fix-cap-reached": "Update round limit reached, needs review",
  "cost-cap-reached": "Automated follow-ups paused, needs review",
  "no-review": "No review on the latest commit yet",
  "left-open": "Open review items or failed checks remain, needs review",
  failed: "Could not complete this ticket automatically",
  halted: "Worker paused automatically, needs attention",
  question: "Needs an answer before continuing",
  stuck: "Stopped, needs your decision on the pull request",
};

export function headline(notice: Notice): string {
  return `${notice.ticket}: ${HEADLINES[notice.kind]}`;
}

export function plainText(notice: Notice): string {
  const lines = [headline(notice), notice.title, notice.url, notice.detail];
  return lines.filter((l) => l.length > 0).join("\n");
}
