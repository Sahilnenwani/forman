import nodemailer, { type Transporter } from "nodemailer";
import { isReplayBypassActive, outboundModeFor, recordCommunication } from "../comms-store.js";
import { redact } from "../log.js";
import { modelPhasesForTicket } from "../model-phases.js";
import { prUrls } from "../pr-status.js";
import { currentRun } from "../run-context.js";
import { findRun, loadRuns, type RunRecord } from "../runs.js";
import { getTicketInfo } from "../ticket-info.js";
import { formatSenderAddress, renderEmail, type EmailContext } from "./email-template.js";
import { type Notice, type Notifier } from "./notifier.js";

function formatDuration(run: RunRecord): string | null {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const secs = Math.max(1, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function dashboardLinkFor(runId: string | null): string {
  const base = (process.env.DASHBOARD_PUBLIC_URL || `http://127.0.0.1:${process.env.DASHBOARD_PORT || 4317}`).replace(/\/+$/, "");
  return runId ? `${base}/#run=${runId}` : base;
}

function enrichEmailContext(notice: Notice): EmailContext {
  const ctx: EmailContext = { dashboardUrl: dashboardLinkFor(null) };
  try {
    const active = currentRun();
    const ticket = notice.ticket.trim();
    let run: RunRecord | null = active?.id ? findRun(active.id) : null;
    if (!run && ticket) {
      const upper = ticket.toUpperCase();
      run = loadRuns().find((r) => r.ticket.toUpperCase() === upper) ?? null;
    }
    if (run) {
      ctx.runId = run.id;
      ctx.repo = run.repo.replace(/\b[^,\s/]+\//g, "");
      ctx.costUsd = run.costUsd > 0 ? run.costUsd : null;
      ctx.durationText = formatDuration(run);
      ctx.prUrls = prUrls(run.pr);
      ctx.dashboardUrl = dashboardLinkFor(run.id);
    }
    if (ticket) {
      const info = getTicketInfo(ticket);
      if (info) {
        ctx.linearUrl = info.url || null;
        ctx.linearStatus = info.status || null;
        ctx.assignee = info.assignee || null;
        ctx.labels = info.labels;
      }
      const phases = modelPhasesForTicket(ticket, 20);
      const uniqueModels = [...new Set(phases.map((p) => p.model).filter((m) => m.length > 0))];
      if (uniqueModels.length > 0) ctx.models = uniqueModels;
    }
  } catch {
    return ctx;
  }
  return ctx;
}

export class EmailNotifier implements Notifier {
  readonly name = "email";
  private readonly transport: Transporter;

  constructor(
    smtpUrl: string,
    private readonly from: string,
    private readonly to: string,
  ) {
    this.transport = nodemailer.createTransport(smtpUrl);
  }

  async send(notice: Notice): Promise<void> {
    const emailCtx = enrichEmailContext(notice);
    const { subject, text, html } = renderEmail(notice, emailCtx);
    if (!isReplayBypassActive() && outboundModeFor("slackNotify") === "approve") {
      recordCommunication({
        platform: "email",
        action: `notify_${notice.kind}`,
        ticket: notice.ticket,
        target: this.to,
        url: notice.url,
        body: `${subject}\n\n${text}`,
        status: "pending",
        category: "slackNotify",
        payload: { kind: "notify", notice },
      });
      return;
    }
    await this.transport.sendMail({
      from: formatSenderAddress(this.from),
      to: this.to,
      subject: redact(subject),
      text: redact(text),
      html: redact(html),
    });
    if (!isReplayBypassActive()) {
      recordCommunication({
        platform: "email",
        action: `notify_${notice.kind}`,
        ticket: notice.ticket,
        target: this.to,
        url: notice.url,
        body: `${subject}\n\n${text}`,
        category: "slackNotify",
      });
    }
  }
}
