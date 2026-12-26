import type { NotifyEvents } from "../config.js";
import { errorMessage, log } from "../log.js";
import type { Tracker } from "../tracker/tracker.js";
import { getSecret } from "../vault.js";
import { EmailNotifier } from "./email.js";
import { LinearCommentNotifier } from "./linear-comment.js";
import type { Notice, NoticeKind, Notifier } from "./notifier.js";
import { SlackNotifier } from "./slack.js";

const DEFAULT_EVENTS: NotifyEvents = {
  opened: true,
  ready: true,
  question: true,
  failed: true,
  needsHelp: true,
  halted: true,
};

export function isNoticeEnabled(events: NotifyEvents, kind: NoticeKind): boolean {
  if (kind === "opened") return events.opened;
  if (kind === "ready") return events.ready;
  if (kind === "question") return events.question;
  if (kind === "failed") return events.failed;
  if (kind === "halted") return events.halted;
  return events.needsHelp;
}

const NEEDS: Record<string, string[]> = {
  slack: ["SLACK_WEBHOOK_URL"],
  email: ["SMTP_URL", "EMAIL_FROM", "EMAIL_TO"],
  "linear-comment": [],
};

function readSecret(key: string, env?: NodeJS.ProcessEnv): string | null {
  if (env) return env[key] || null;
  return getSecret(key);
}

export function missingSecrets(name: string, env?: NodeJS.ProcessEnv): string[] {
  const needs = NEEDS[name];
  if (!needs) throw new Error(`Unknown notifier "${name}", known: ${Object.keys(NEEDS).join(", ")}`);
  return needs.filter((key) => !readSecret(key, env));
}

function secretValue(name: string): string {
  return getSecret(name) ?? "";
}

function create(name: string, tracker: Tracker): Notifier | null {
  const missing = missingSecrets(name);
  if (missing.length > 0) {
    log("notify.disabled", { notifier: name, missing });
    return null;
  }
  if (name === "slack") return new SlackNotifier(secretValue("SLACK_WEBHOOK_URL"));
  if (name === "email") return new EmailNotifier(secretValue("SMTP_URL"), secretValue("EMAIL_FROM"), secretValue("EMAIL_TO"));
  return new LinearCommentNotifier(tracker);
}

export class Notify {
  private readonly notifiers: Notifier[];
  private readonly events: NotifyEvents;

  constructor(names: string[], tracker: Tracker, events: NotifyEvents = DEFAULT_EVENTS) {
    this.notifiers = names.map((n) => create(n, tracker)).filter((n): n is Notifier => n !== null);
    this.events = events;
  }

  async send(notice: Notice): Promise<void> {
    if (!isNoticeEnabled(this.events, notice.kind)) {
      log("notify.suppressed", { kind: notice.kind, ticket: notice.ticket });
      return;
    }
    log("notify", { kind: notice.kind, ticket: notice.ticket, url: notice.url });
    for (const n of this.notifiers) {
      await n.send(notice).catch((err: unknown) => log("notify.error", { notifier: n.name, error: errorMessage(err) }));
    }
  }

  async sendTo(name: string, notice: Notice): Promise<void> {
    const target = this.notifiers.find((n) => n.name === name);
    if (!target) throw new Error(`notifier "${name}" is not configured`);
    await target.send(notice);
  }
}
