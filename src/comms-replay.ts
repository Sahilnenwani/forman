import {
  findCommunication,
  replayPayload,
  markCommunicationRejected,
  markCommunicationSent,
  withReplayBypass,
  type CommunicationRecord,
} from "./comms-store.js";
import type { Context } from "./context.js";
import { log } from "./log.js";
import { markerTexts } from "./markers.js";
import type { Notice } from "./notifier/notifier.js";

export type OutboundPayload =
  | { kind: "github_pr_comment"; repo: string; number: number; rawBody: string }
  | { kind: "github_review_reply"; threadId: string; rawBody: string }
  | { kind: "linear_comment"; ticketId: string; rawBody: string }
  | { kind: "linear_status"; ticketId: string; team: string; status: string }
  | { kind: "linear_labels"; ticketId: string; names: string[] }
  | { kind: "notify"; notice: Notice };

function mergeEditedBody(rawBody: string, editedBody?: string): string {
  if (editedBody === undefined) return rawBody;
  const clean = editedBody.trim();
  const markers = markerTexts(rawBody);
  if (markers.length === 0) return clean;
  return clean ? `${clean}\n\n${markers.join("\n")}` : markers.join("\n");
}

export async function approveAndSendCommunication(
  id: number,
  ctx: Context,
  editedBody?: string,
): Promise<CommunicationRecord> {
  const record = findCommunication(id);
  if (!record) throw new Error(`communication #${id} not found`);
  if (record.status !== "pending") throw new Error(`communication #${id} is already ${record.status}`);
  const stored = replayPayload(id);
  if (!stored) throw new Error(`communication #${id} has no replay payload`);

  const payload = JSON.parse(stored) as OutboundPayload;
  let finalVisibleBody = editedBody !== undefined ? editedBody.trim() : record.body;

  await withReplayBypass(async () => {
    if (payload.kind === "github_pr_comment") {
      const full = mergeEditedBody(payload.rawBody, editedBody);
      await ctx.github.addComment(payload.repo, payload.number, full);
      return;
    }
    if (payload.kind === "github_review_reply") {
      const full = mergeEditedBody(payload.rawBody, editedBody);
      await ctx.github.replyThread(payload.threadId, full);
      return;
    }
    if (payload.kind === "linear_comment") {
      const full = mergeEditedBody(payload.rawBody, editedBody);
      await ctx.tracker.comment(payload.ticketId, full);
      return;
    }
    if (payload.kind === "linear_status") {
      await ctx.tracker.setStatus(payload.ticketId, payload.team, payload.status);
      finalVisibleBody = `Status changed to ${payload.status}`;
      return;
    }
    if (payload.kind === "linear_labels") {
      await ctx.tracker.removeLabels(payload.ticketId, payload.names);
      return;
    }
    if (payload.kind === "notify") {
      const notice = editedBody !== undefined ? { ...payload.notice, detail: editedBody.trim() } : payload.notice;
      if (typeof ctx.notify.sendTo === "function") {
        await ctx.notify.sendTo(record.platform, notice);
      } else {
        await ctx.notify.send(notice);
      }
    }
  });

  const updated = markCommunicationSent(id, finalVisibleBody);
  if (!updated) throw new Error(`could not update communication #${id}`);
  log("comms.approved", { id, ticket: updated.ticket, platform: updated.platform, action: updated.action });
  return updated;
}

export function rejectCommunication(id: number): CommunicationRecord {
  const record = findCommunication(id);
  if (!record) throw new Error(`communication #${id} not found`);
  if (record.status !== "pending") throw new Error(`communication #${id} is already ${record.status}`);
  const updated = markCommunicationRejected(id);
  if (!updated) throw new Error(`could not update communication #${id}`);
  log("comms.rejected", { id, ticket: updated.ticket, platform: updated.platform, action: updated.action });
  return updated;
}
