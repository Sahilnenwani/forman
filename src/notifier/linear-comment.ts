import type { Tracker } from "../tracker/tracker.js";
import { marker } from "../markers.js";
import { headline, type Notice, type Notifier } from "./notifier.js";

export class LinearCommentNotifier implements Notifier {
  readonly name = "linear-comment";

  constructor(private readonly tracker: Tracker) {}

  async send(notice: Notice): Promise<void> {
    if (notice.ticketId === null || notice.kind === "question") return;
    const body = [headline(notice), notice.url, notice.detail, marker({ notice: notice.kind })].filter((l) => l.length > 0).join("\n\n");
    await this.tracker.comment(notice.ticketId, body);
  }
}
