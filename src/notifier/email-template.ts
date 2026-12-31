import { headline, type Notice, type NoticeKind } from "./notifier.js";

export interface EmailContext {
  repo?: string | null;
  runId?: string | null;
  costUsd?: number | null;
  durationText?: string | null;
  models?: string[];
  prUrls?: string[];
  linearUrl?: string | null;
  linearStatus?: string | null;
  assignee?: string | null;
  labels?: string[];
  dashboardUrl?: string | null;
  timestamp?: string;
}

interface KindStyle {
  tag: string;
  label: string;
  accent: string;
  softBg: string;
  border: string;
  ctaLabel: string;
}

const KIND_STYLES: Record<NoticeKind, KindStyle> = {
  opened: {
    tag: "PR Opened",
    label: "Pull request opened",
    accent: "#0284c7",
    softBg: "#eff6ff",
    border: "#bfdbfe",
    ctaLabel: "Review Pull Request",
  },
  ready: {
    tag: "Ready",
    label: "PR is clean and ready to merge",
    accent: "#15803d",
    softBg: "#ecfdf5",
    border: "#bbf7d0",
    ctaLabel: "Open Pull Request",
  },
  question: {
    tag: "Needs You",
    label: "Needs your answer before continuing",
    accent: "#a21caf",
    softBg: "#fdf4ff",
    border: "#f0abfc",
    ctaLabel: "Answer in Foreman",
  },
  stuck: {
    tag: "Needs You",
    label: "Stopped, needs your decision on the pull request",
    accent: "#a21caf",
    softBg: "#fdf4ff",
    border: "#f0abfc",
    ctaLabel: "Open Pull Request",
  },
  "fix-cap-reached": {
    tag: "Action Needed",
    label: "Update round limit reached",
    accent: "#b45309",
    softBg: "#fffbeb",
    border: "#fde68a",
    ctaLabel: "Inspect Pull Request",
  },
  "cost-cap-reached": {
    tag: "Paused",
    label: "Automated follow-ups paused (budget cap)",
    accent: "#b45309",
    softBg: "#fffbeb",
    border: "#fde68a",
    ctaLabel: "Inspect in Foreman",
  },
  "no-review": {
    tag: "Waiting",
    label: "Waiting on review for latest commit",
    accent: "#0284c7",
    softBg: "#f0f9ff",
    border: "#bae6fd",
    ctaLabel: "Open Pull Request",
  },
  "left-open": {
    tag: "Review Items",
    label: "Open review items or failed checks remain",
    accent: "#b45309",
    softBg: "#fffbeb",
    border: "#fde68a",
    ctaLabel: "Inspect Pull Request",
  },
  failed: {
    tag: "Failed",
    label: "Could not complete automatically",
    accent: "#dc2626",
    softBg: "#fef2f2",
    border: "#fecaca",
    ctaLabel: "Inspect Failure",
  },
  halted: {
    tag: "Halted",
    label: "Worker paused automatically",
    accent: "#dc2626",
    softBg: "#fef2f2",
    border: "#fecaca",
    ctaLabel: "Open Foreman",
  },
};

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function shortPrLabel(url: string): string {
  const m = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/i.exec(url);
  if (m) return `${m[1]} #${m[2]}`;
  return url.replace(/^https?:\/\//i, "");
}

function formatDetailHtml(detail: string): string {
  const trimmed = detail.trim();
  if (!trimmed) return "";
  return trimmed
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block
        .split("\n")
        .map((l) => esc(l.trim()))
        .filter((l) => l.length > 0);
      return `<p style="margin:0 0 10px 0;font-size:14px;line-height:1.6;color:#3d3b37;">${lines.join("<br>")}</p>`;
    })
    .join("");
}

function formatTimestamp(iso?: string): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return new Date().toUTCString();
  return date.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function formatSenderAddress(rawFrom: string): string {
  const trimmed = rawFrom.trim();
  if (!trimmed || trimmed.includes("<")) return trimmed;
  return `Foreman <${trimmed}>`;
}

export function emailSubject(notice: Notice): string {
  const style = KIND_STYLES[notice.kind];
  const title = notice.title.trim();
  const ticket = notice.ticket.trim();
  if (ticket && title) {
    const shortTitle = title.length > 72 ? `${title.slice(0, 71).trimEnd()}…` : title;
    return `[Foreman · ${style.tag}] ${ticket} — ${shortTitle}`;
  }
  return `[Foreman · ${style.tag}] ${headline(notice)}`;
}

function buildMetricsCells(ctx: EmailContext): Array<{ label: string; value: string }> {
  const cells: Array<{ label: string; value: string }> = [];
  if (ctx.repo) cells.push({ label: "Repository", value: ctx.repo });
  if (typeof ctx.costUsd === "number" && Number.isFinite(ctx.costUsd)) cells.push({ label: "Run Cost", value: `$${ctx.costUsd.toFixed(2)}` });
  if (ctx.durationText) cells.push({ label: "Duration", value: ctx.durationText });
  if (ctx.models && ctx.models.length > 0) cells.push({ label: "Models", value: ctx.models.join(" · ") });
  if (ctx.runId && cells.length < 4) cells.push({ label: "Run ID", value: ctx.runId });
  return cells.slice(0, 4);
}

function renderMetaPills(ctx: EmailContext): string {
  const pills: string[] = [];
  if (ctx.linearStatus) pills.push(ctx.linearStatus);
  if (ctx.assignee) pills.push(ctx.assignee);
  for (const lbl of (ctx.labels ?? []).slice(0, 3)) pills.push(lbl);
  if (pills.length === 0) return "";
  const chips = pills
    .map(
      (p) =>
        `<span style="display:inline-block;margin:0 6px 6px 0;padding:3px 9px;border-radius:999px;background:#f3f2ec;border:1px solid #e5e2d9;font-size:11.5px;font-weight:500;color:#4a4742;">${esc(p)}</span>`,
    )
    .join("");
  return `<div style="margin:12px 0 0 0;">${chips}</div>`;
}

function renderMetricsStrip(cells: Array<{ label: string; value: string }>): string {
  if (cells.length === 0) return "";
  const widthPct = Math.floor(100 / cells.length);
  const tds = cells
    .map((cell, idx) => {
      const border = idx < cells.length - 1 ? "border-right:1px solid #e7e4dc;" : "";
      return `<td width="${widthPct}%" valign="top" style="padding:11px 14px;${border}">
        <div style="font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#78736a;margin-bottom:3px;">${esc(cell.label)}</div>
        <div style="font-size:13px;font-weight:600;color:#181715;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;word-break:break-word;">${esc(cell.value)}</div>
      </td>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:18px 0 0 0;background:#faf9f5;border:1px solid #e7e4dc;border-radius:10px;border-collapse:separate;">
    <tr>${tds}</tr>
  </table>`;
}

function renderPrLinks(prUrls: string[]): string {
  const valid = prUrls.map((u) => safeHref(u)).filter((u): u is string => u !== null);
  if (valid.length === 0) return "";
  const rows = valid
    .map(
      (url) => `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #eeebe3;">
          <a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="color:#181715;text-decoration:none;font-weight:600;font-size:13px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${esc(shortPrLabel(url))}</a>
        </td>
        <td align="right" style="padding:8px 12px;border-bottom:1px solid #eeebe3;">
          <a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="color:#d45520;text-decoration:none;font-size:12px;font-weight:600;">View PR &rarr;</a>
        </td>
      </tr>`,
    )
    .join("");
  return `<div style="margin:18px 0 0 0;">
    <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#78736a;margin-bottom:6px;">Pull Requests</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#ffffff;border:1px solid #e7e4dc;border-radius:9px;border-collapse:separate;overflow:hidden;">
      ${rows}
    </table>
  </div>`;
}

function renderActionButtons(primaryUrl: string | null, primaryLabel: string, dashboardUrl: string | null, linearUrl: string | null): string {
  const buttons: string[] = [];
  if (primaryUrl) {
    buttons.push(
      `<a href="${esc(primaryUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin:0 8px 8px 0;padding:10px 18px;border-radius:8px;background:#d45520;color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;">${esc(primaryLabel)} &rarr;</a>`,
    );
  }
  if (dashboardUrl && dashboardUrl !== primaryUrl) {
    buttons.push(
      `<a href="${esc(dashboardUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin:0 8px 8px 0;padding:10px 16px;border-radius:8px;background:#f3f2ec;border:1px solid #dcd8ce;color:#181715;text-decoration:none;font-size:13px;font-weight:600;">Open Foreman</a>`,
    );
  }
  if (linearUrl && linearUrl !== primaryUrl) {
    buttons.push(
      `<a href="${esc(linearUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin:0 8px 8px 0;padding:10px 16px;border-radius:8px;background:#ffffff;border:1px solid #dcd8ce;color:#43413d;text-decoration:none;font-size:13px;font-weight:500;">View in Linear &#8599;</a>`,
    );
  }
  if (buttons.length === 0) return "";
  return `<div style="margin:22px 0 4px 0;">${buttons.join("")}</div>`;
}

export function renderEmail(notice: Notice, ctx: EmailContext = {}): { subject: string; text: string; html: string } {
  const style = KIND_STYLES[notice.kind];
  const subject = emailSubject(notice);
  const noticeUrl = safeHref(notice.url);
  const dashboardUrl = safeHref(ctx.dashboardUrl);
  const linearUrl = safeHref(ctx.linearUrl);
  const prList = [...new Set([...(ctx.prUrls ?? []), ...(noticeUrl && /\/pull\/\d+/i.test(noticeUrl) ? [noticeUrl] : [])])];
  const primaryUrl = notice.kind === "question" ? (dashboardUrl ?? noticeUrl ?? linearUrl) : (noticeUrl ?? dashboardUrl ?? linearUrl);
  const cells = buildMetricsCells(ctx);
  const stamp = formatTimestamp(ctx.timestamp);

  const textLines: string[] = [
    `[${style.tag.toUpperCase()}] ${headline(notice)}`,
    notice.title,
    "",
  ];
  if (notice.detail.trim()) textLines.push(notice.detail.trim(), "");
  if (cells.length > 0) {
    textLines.push(...cells.map((c) => `${c.label}: ${c.value}`), "");
  }
  if (prList.length > 0) {
    textLines.push("Pull Requests:", ...prList.map((u) => `- ${u}`), "");
  }
  if (dashboardUrl) textLines.push(`Foreman Dashboard: ${dashboardUrl}`);
  if (linearUrl) textLines.push(`Linear Ticket: ${linearUrl}`);
  textLines.push("", `Sent by Foreman · ${stamp}`);

  const preheader = `${style.label}${notice.detail ? ` — ${notice.detail.slice(0, 110)}` : ""}`;
  const detailBlock = notice.detail.trim()
    ? `<div style="margin:18px 0 0 0;padding:14px 16px;border-radius:10px;background:#faf9f5;border-left:3px solid ${style.accent};">
        <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#78736a;margin-bottom:6px;">Details</div>
        ${formatDetailHtml(notice.detail)}
      </div>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f7f6f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#181715;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f7f6f2;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border:1px solid #e5e2d9;border-radius:14px;overflow:hidden;box-shadow:0 6px 24px rgba(24,23,21,0.06);">
          <tr>
            <td style="height:4px;background:${style.accent};font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:20px 26px 14px 26px;border-bottom:1px solid #f0ede5;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td valign="middle">
                    <table role="presentation" cellspacing="0" cellpadding="0">
                      <tr>
                        <td style="width:28px;height:28px;border-radius:8px;background:#d45520;color:#ffffff;font-weight:800;font-size:15px;text-align:center;line-height:28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">F</td>
                        <td style="padding-left:10px;font-size:15px;font-weight:700;letter-spacing:-0.02em;color:#181715;">Foreman</td>
                      </tr>
                    </table>
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;padding:4px 11px;border-radius:999px;background:${style.softBg};border:1px solid ${style.border};color:${style.accent};font-size:11.5px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;">${esc(style.tag)}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 26px 22px 26px;">
              <div style="font-size:12px;font-weight:700;color:${style.accent};letter-spacing:0.03em;text-transform:uppercase;margin-bottom:6px;">${esc(style.label)}</div>
              <div style="margin:0 0 6px 0;">
                ${notice.ticket ? `<span style="display:inline-block;margin-right:8px;padding:2px 8px;border-radius:6px;background:#181715;color:#ffffff;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;font-weight:700;vertical-align:middle;">${esc(notice.ticket)}</span>` : ""}
              </div>
              <h1 style="margin:6px 0 0 0;font-size:20px;line-height:1.35;font-weight:700;letter-spacing:-0.02em;color:#181715;">${esc(notice.title || headline(notice))}</h1>
              ${renderMetaPills(ctx)}
              ${detailBlock}
              ${renderMetricsStrip(cells)}
              ${renderPrLinks(prList)}
              ${renderActionButtons(primaryUrl, style.ctaLabel, dashboardUrl, linearUrl)}
            </td>
          </tr>
          <tr>
            <td style="padding:14px 26px;background:#faf9f5;border-top:1px solid #eeebe3;font-size:11.5px;color:#78736a;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td>Foreman Autonomous Engineering Worker</td>
                  <td align="right" style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${esc(stamp)}</td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text: textLines.join("\n"), html };
}
