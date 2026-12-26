import { isReplayBypassActive, outboundModeFor, recordCommunication } from "../comms-store.js";
import { requestJson } from "../http.js";
import { redact } from "../log.js";
import { headline, type Notice, type Notifier } from "./notifier.js";

function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export class SlackNotifier implements Notifier {
  readonly name = "slack";

  constructor(private readonly webhookUrl: string) {}

  async send(notice: Notice): Promise<void> {
    const title = escapeText(notice.title);
    const link = notice.url ? `<${notice.url}|${title}>` : title;
    const text = [`*${escapeText(headline(notice))}*`, link, escapeText(notice.detail)].filter((l) => l.length > 0).join("\n");
    if (!isReplayBypassActive() && outboundModeFor("slackNotify") === "approve") {
      recordCommunication({
        platform: "slack",
        action: `notify_${notice.kind}`,
        ticket: notice.ticket,
        target: notice.ticket || notice.title,
        url: notice.url,
        body: text,
        status: "pending",
        category: "slackNotify",
        payload: { kind: "notify", notice },
      });
      return;
    }
    await requestJson(this.webhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: redact(JSON.stringify({ text })) }, "Slack");
    if (!isReplayBypassActive()) {
      recordCommunication({
        platform: "slack",
        action: `notify_${notice.kind}`,
        ticket: notice.ticket,
        target: notice.ticket || notice.title,
        url: notice.url,
        body: text,
        category: "slackNotify",
      });
    }
  }
}
