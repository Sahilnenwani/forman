import { z } from "zod";
import type { RepoArchitecture } from "./architecture-store.js";

export type ArchTone = "client" | "core" | "service" | "data" | "external";

export const archDiagramNodeSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(80),
  lines: z.array(z.string().trim().min(1).max(160)).max(6).default([]),
  badge: z.string().trim().max(28).optional(),
  tone: z.enum(["client", "core", "service", "data", "external"]).optional(),
});

export const archDiagramLayerSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  tone: z.enum(["client", "core", "service", "data", "external"]).default("core"),
  nodes: z.array(archDiagramNodeSchema).min(1).max(8),
});

export const archDiagramEdgeSchema = z.object({
  from: z.string().trim().min(1).max(64),
  to: z.string().trim().min(1).max(64),
  label: z.string().trim().max(40).optional(),
  tone: z.enum(["flow", "data", "external"]).default("flow"),
});

export const archDiagramSpecSchema = z.object({
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().max(180).default(""),
  layers: z.array(archDiagramLayerSchema).min(1).max(6),
  edges: z.array(archDiagramEdgeSchema).max(32).default([]),
  footer: z.string().trim().max(180).default(""),
});

export type ArchDiagramNode = z.infer<typeof archDiagramNodeSchema>;
export type ArchDiagramLayer = z.infer<typeof archDiagramLayerSchema>;
export type ArchDiagramEdge = z.infer<typeof archDiagramEdgeSchema>;
export type ArchDiagramSpec = z.infer<typeof archDiagramSpecSchema>;

export const ARCH_DIAGRAM_RENDERER_TAG = 'data-renderer="foreman-arch-v2"';

const TONE_PALETTE: Record<ArchTone, { stroke: string; accent: string; pillBg: string; pillText: string; bandBg: string }> = {
  client: { stroke: "#434c70", accent: "#818cf8", pillBg: "rgba(129,140,248,0.16)", pillText: "#a5b4fc", bandBg: "#101425" },
  core: { stroke: "#2d4c66", accent: "#38bdf8", pillBg: "rgba(56,189,248,0.14)", pillText: "#7dd3fc", bandBg: "#0f1726" },
  service: { stroke: "#463c6b", accent: "#a78bfa", pillBg: "rgba(167,139,250,0.14)", pillText: "#c4b5fd", bandBg: "#131326" },
  data: { stroke: "#285345", accent: "#34d399", pillBg: "rgba(52,211,153,0.14)", pillText: "#6ee7b7", bandBg: "#0e1a1b" },
  external: { stroke: "#5c4a2a", accent: "#fbbf24", pillBg: "rgba(251,191,36,0.14)", pillText: "#fcd34d", bandBg: "#181513" },
};

const EDGE_COLOR: Record<"flow" | "data" | "external", string> = {
  flow: "#7c8cf8",
  data: "#34d399",
  external: "#fbbf24",
};

function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapLine(text: string, maxChars: number): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const words = clean.split(" ");
  const out: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      current = word.length > maxChars ? `${word.slice(0, Math.max(4, maxChars - 1))}…` : word;
      continue;
    }
    if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      out.push(current);
      current = word.length > maxChars ? `${word.slice(0, Math.max(4, maxChars - 1))}…` : word;
    }
  }
  if (current) out.push(current);
  return out;
}

function fitLines(lines: string[], maxChars: number, maxRows: number): string[] {
  const wrapped: string[] = [];
  for (const line of lines) {
    for (const part of wrapLine(line, maxChars)) {
      wrapped.push(part);
      if (wrapped.length >= maxRows) return wrapped;
    }
  }
  return wrapped;
}

interface PlacedNode {
  node: ArchDiagramNode;
  tone: ArchTone;
  layerIndex: number;
  subRow: number;
  col: number;
  colsInRow: number;
  x: number;
  y: number;
  w: number;
  h: number;
  titleLines: string[];
  bodyLines: string[];
}

interface PlacedLayer {
  layer: ArchDiagramLayer;
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
  nodes: PlacedNode[];
}

export function isV2ArchDiagram(svg: string | null | undefined): boolean {
  return Boolean(svg && svg.includes(ARCH_DIAGRAM_RENDERER_TAG));
}

export function parseDiagramSpec(raw: string): ArchDiagramSpec | null {
  if (!raw.trim()) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const text = (fenced?.[1] ?? raw).trim();
  try {
    return archDiagramSpecSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

function layoutDiagram(spec: ArchDiagramSpec): { width: number; height: number; layers: PlacedLayer[]; byId: Map<string, PlacedNode> } {
  const width = 1280;
  const outerMargin = 64;
  const bandX = outerMargin;
  const bandW = width - outerMargin * 2;
  const bandPadX = 20;
  const bandHeadH = 38;
  const bandPadBottom = 18;
  const cardGapX = 16;
  const subRowGapY = 16;
  const layerGapY = 56;
  const maxPerRow = 4;

  let cursorY = 96;
  const placedLayers: PlacedLayer[] = [];
  const byId = new Map<string, PlacedNode>();

  spec.layers.forEach((layer, layerIndex) => {
    const chunks: ArchDiagramNode[][] = [];
    for (let i = 0; i < layer.nodes.length; i += maxPerRow) {
      chunks.push(layer.nodes.slice(i, i + maxPerRow));
    }

    const layerY = cursorY;
    let innerY = layerY + bandHeadH;
    const layerNodes: PlacedNode[] = [];

    chunks.forEach((rowNodes, subRow) => {
      const cols = rowNodes.length;
      const innerW = bandW - bandPadX * 2;
      const cardW = Math.floor((innerW - cardGapX * (cols - 1)) / cols);
      const titleMaxChars = Math.max(14, Math.floor((cardW - 30) / 8.0));
      const bodyMaxChars = Math.max(18, Math.floor((cardW - 30) / 6.7));

      const prepared = rowNodes.map((node) => {
        const titleLines = fitLines([node.title], titleMaxChars, 2);
        const bodyLines = fitLines(node.lines, bodyMaxChars, 5);
        const cardH = 18 + titleLines.length * 19 + (bodyLines.length > 0 ? 8 + bodyLines.length * 16 : 0) + 14;
        return { node, titleLines, bodyLines, cardH };
      });
      const rowH = Math.max(76, ...prepared.map((p) => p.cardH));

      prepared.forEach((p, col) => {
        const x = bandX + bandPadX + col * (cardW + cardGapX);
        const placed: PlacedNode = {
          node: p.node,
          tone: p.node.tone ?? layer.tone,
          layerIndex,
          subRow,
          col,
          colsInRow: cols,
          x,
          y: innerY,
          w: cardW,
          h: rowH,
          titleLines: p.titleLines,
          bodyLines: p.bodyLines,
        };
        layerNodes.push(placed);
        byId.set(p.node.id, placed);
      });

      innerY += rowH + (subRow < chunks.length - 1 ? subRowGapY : 0);
    });

    const layerH = innerY - layerY + bandPadBottom;
    placedLayers.push({ layer, index: layerIndex, x: bandX, y: layerY, w: bandW, h: layerH, nodes: layerNodes });
    cursorY = layerY + layerH + layerGapY;
  });

  const height = Math.max(460, cursorY - layerGapY + (spec.footer ? 54 : 34));
  return { width, height, layers: placedLayers, byId };
}

function portX(node: PlacedNode, index: number, total: number): number {
  const pad = Math.min(36, node.w * 0.22);
  if (total <= 1) return node.x + node.w / 2;
  const span = Math.max(10, node.w - pad * 2);
  return node.x + pad + (span * index) / (total - 1);
}

function renderEdges(edges: ArchDiagramEdge[], byId: Map<string, PlacedNode>, layers: PlacedLayer[], width: number): string {
  const valid = edges.filter((e) => e.from !== e.to && byId.has(e.from) && byId.has(e.to));
  if (valid.length === 0) return "";

  const outCount = new Map<string, number>();
  const inCount = new Map<string, number>();
  for (const e of valid) {
    const a = byId.get(e.from)!;
    const b = byId.get(e.to)!;
    if (a.layerIndex === b.layerIndex && a.subRow === b.subRow && Math.abs(a.col - b.col) === 1) continue;
    outCount.set(e.from, (outCount.get(e.from) ?? 0) + 1);
    inCount.set(e.to, (inCount.get(e.to) ?? 0) + 1);
  }

  const outSeen = new Map<string, number>();
  const inSeen = new Map<string, number>();
  let leftBusSlot = 0;
  let rightBusSlot = 0;
  const parts: string[] = [];

  for (const e of valid) {
    const a = byId.get(e.from)!;
    const b = byId.get(e.to)!;
    const color = EDGE_COLOR[e.tone];
    const marker = `url(#arrow-${e.tone})`;

    if (a.layerIndex === b.layerIndex && a.subRow === b.subRow && Math.abs(a.col - b.col) === 1) {
      const forward = b.col > a.col;
      const x1 = forward ? a.x + a.w + 2 : a.x - 2;
      const x2 = forward ? b.x - 3 : b.x + b.w + 3;
      const y = a.y + a.h / 2;
      parts.push(`<line x1="${x1.toFixed(1)}" y1="${y.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${color}" stroke-width="1.8" stroke-opacity="0.88" marker-end="${marker}" />`);
      continue;
    }

    const oi = outSeen.get(e.from) ?? 0;
    outSeen.set(e.from, oi + 1);
    const ii = inSeen.get(e.to) ?? 0;
    inSeen.set(e.to, ii + 1);

    const sx = portX(a, oi, outCount.get(e.from) ?? 1);
    const sy = a.y + a.h;
    const tx = portX(b, ii, inCount.get(e.to) ?? 1);
    const ty = b.y - 3;

    if (b.layerIndex === a.layerIndex + 1) {
      const srcBand = layers[a.layerIndex]!;
      const dstBand = layers[b.layerIndex]!;
      const gutterMid = (srcBand.y + srcBand.h + dstBand.y) / 2;
      const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${sx.toFixed(1)} ${gutterMid.toFixed(1)}, ${tx.toFixed(1)} ${gutterMid.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
      parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="1.75" stroke-opacity="0.82" marker-end="${marker}" />`);
      if (e.label) {
        const lx = (sx + tx) / 2;
        const lw = Math.min(140, e.label.length * 6.4 + 14);
        parts.push(
          `<rect x="${(lx - lw / 2).toFixed(1)}" y="${(gutterMid - 9).toFixed(1)}" width="${lw.toFixed(1)}" height="18" rx="9" fill="#0d111d" stroke="${color}" stroke-opacity="0.45" />`,
          `<text x="${lx.toFixed(1)}" y="${(gutterMid + 3.5).toFixed(1)}" text-anchor="middle" fill="#cbd5e1" font-size="10" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">${esc(e.label)}</text>`,
        );
      }
      continue;
    }

    const useRight = sx + tx >= width;
    const busX = useRight ? width - 22 - (rightBusSlot++ % 4) * 10 : 22 + (leftBusSlot++ % 4) * 10;
    const srcBand = layers[a.layerIndex]!;
    const dstBand = layers[b.layerIndex]!;
    const exitY = srcBand.y + srcBand.h + 14 + ((oi % 3) * 8);
    const enterY = dstBand.y - 16 - ((ii % 3) * 8);
    const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${sx.toFixed(1)} ${exitY.toFixed(1)} L ${busX.toFixed(1)} ${exitY.toFixed(1)} L ${busX.toFixed(1)} ${enterY.toFixed(1)} L ${tx.toFixed(1)} ${enterY.toFixed(1)} L ${tx.toFixed(1)} ${ty.toFixed(1)}`;
    parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-opacity="0.68" stroke-dasharray="5 3" stroke-linejoin="round" marker-end="${marker}" />`);
  }

  return parts.join("\n    ");
}

export function renderArchDiagramSvg(spec: ArchDiagramSpec): string {
  const { width, height, layers, byId } = layoutDiagram(spec);
  const defs = `
  <defs>
    <pattern id="arch-grid" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="1" cy="1" r="1" fill="#1e2638" />
    </pattern>
    <marker id="arrow-flow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${EDGE_COLOR.flow}" />
    </marker>
    <marker id="arrow-data" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${EDGE_COLOR.data}" />
    </marker>
    <marker id="arrow-external" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${EDGE_COLOR.external}" />
    </marker>
  </defs>`;

  const legendItems = [
    { label: "Request flow", color: EDGE_COLOR.flow },
    { label: "Data store", color: EDGE_COLOR.data },
    { label: "External API", color: EDGE_COLOR.external },
  ];
  const legendSvg = legendItems
    .map((item, idx) => {
      const lx = width - 64 - (legendItems.length - idx) * 112;
      return `<g transform="translate(${lx}, 34)">
      <line x1="0" y1="6" x2="18" y2="6" stroke="${item.color}" stroke-width="2" />
      <circle cx="18" cy="6" r="2.5" fill="${item.color}" />
      <text x="24" y="10" fill="#94a3b8" font-size="11" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">${esc(item.label)}</text>
    </g>`;
    })
    .join("\n    ");

  const bandsSvg = layers
    .map((pl) => {
      const pal = TONE_PALETTE[pl.layer.tone];
      const stepNum = String(pl.index + 1).padStart(2, "0");
      const labelText = `${stepNum} · ${pl.layer.label.toUpperCase()}`;
      const pillW = Math.min(340, Math.max(120, labelText.length * 6.9 + 22));
      return `<g>
      <rect x="${pl.x}" y="${pl.y}" width="${pl.w}" height="${pl.h}" rx="14" fill="${pal.bandBg}" stroke="${pal.stroke}" stroke-opacity="0.72" stroke-width="1" />
      <rect x="${pl.x + 16}" y="${pl.y + 10}" width="${pillW.toFixed(1)}" height="20" rx="10" fill="${pal.pillBg}" />
      <text x="${pl.x + 27}" y="${pl.y + 23.5}" fill="${pal.pillText}" font-size="10.5" font-weight="700" letter-spacing="0.06em" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">${esc(labelText)}</text>
    </g>`;
    })
    .join("\n    ");

  const nodesSvg = layers
    .flatMap((pl) =>
      pl.nodes.map((pn) => {
        const pal = TONE_PALETTE[pn.tone];
        const titleSvg = pn.titleLines
          .map(
            (line, idx) =>
              `<text x="${pn.x + 14}" y="${pn.y + 26 + idx * 19}" fill="#f3f4f8" font-size="13.5" font-weight="650" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">${esc(line)}</text>`,
          )
          .join("\n        ");
        const bodyStart = pn.y + 26 + pn.titleLines.length * 19 + 4;
        const bodySvg = pn.bodyLines
          .map(
            (line, idx) =>
              `<text x="${pn.x + 14}" y="${bodyStart + idx * 16}" fill="#9aa4b8" font-size="11.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${esc(line)}</text>`,
          )
          .join("\n        ");
        const badgeSvg = pn.node.badge
          ? `<text x="${pn.x + pn.w - 12}" y="${pn.y + 24}" text-anchor="end" fill="${pal.pillText}" font-size="10" font-weight="600" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${esc(pn.node.badge)}</text>`
          : "";
        return `<g>
        <rect x="${pn.x}" y="${pn.y}" width="${pn.w}" height="${pn.h}" rx="10" fill="#141824" stroke="${pal.stroke}" stroke-width="1.15" />
        <path d="M ${pn.x + 10} ${pn.y + 0.6} L ${pn.x + pn.w - 10} ${pn.y + 0.6}" stroke="${pal.accent}" stroke-width="2.4" stroke-linecap="round" />
        ${titleSvg}
        ${badgeSvg}
        ${bodySvg}
      </g>`;
      }),
    )
    .join("\n    ");

  const edgesSvg = renderEdges(spec.edges, byId, layers, width);
  const footerSvg = spec.footer
    ? `<text x="64" y="${height - 16}" fill="#64748b" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${esc(spec.footer)}</text>`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" ${ARCH_DIAGRAM_RENDERER_TAG} viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(spec.title)}">
  ${defs}
  <rect width="${width}" height="${height}" fill="#0b0e16" rx="12" />
  <rect width="${width}" height="${height}" fill="url(#arch-grid)" rx="12" />
  <text x="64" y="42" fill="#f8fafc" font-size="21" font-weight="700" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">${esc(spec.title)}</text>
  ${spec.subtitle ? `<text x="64" y="64" fill="#94a3b8" font-size="12.5" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">${esc(spec.subtitle.length > 118 ? `${spec.subtitle.slice(0, 117).trimEnd()}…` : spec.subtitle)}</text>` : ""}
  <g>
    ${legendSvg}
  </g>
  <g>
    ${bandsSvg}
  </g>
  <g>
    ${edgesSvg}
  </g>
  <g>
    ${nodesSvg}
  </g>
  ${footerSvg}
</svg>`;
}

function cleanMdText(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function extractBullets(md: string, headingPattern?: RegExp): { title: string; detail: string }[] {
  const lines = md.split("\n");
  let active = !headingPattern;
  const out: { title: string; detail: string }[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const heading = /^#{1,4}\s+(.+)/.exec(line);
    if (heading?.[1]) {
      if (headingPattern) active = headingPattern.test(heading[1]);
      continue;
    }
    if (!active) continue;
    const bullet = /^(?:[-*]|\d+\.)\s+(.+)/.exec(line);
    if (!bullet?.[1]) continue;
    const cleaned = cleanMdText(bullet[1]);
    const split = /^([^:—–-]{2,48}?)\s*(?::|—|–|\s-\s)\s*(.+)$/.exec(cleaned);
    if (split?.[1] && split[2]) {
      out.push({ title: split[1].trim(), detail: split[2].trim() });
    } else if (cleaned.length <= 72) {
      out.push({ title: cleaned, detail: "" });
    }
  }
  return out;
}

function extractTreeFolders(md: string): { title: string; detail: string }[] {
  const out: { title: string; detail: string }[] = [];
  const seen = new Set<string>();
  for (const raw of md.split("\n")) {
    const match = /^\s*(?:[│├└─\s]*|[-*]\s+)`?([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]*)`?\s*(?:#|—|–|:|-)?\s*(.*)$/.exec(raw);
    if (!match?.[1]) continue;
    const folder = match[1].replace(/\/+$/, "") + "/";
    if (folder.startsWith("http") || seen.has(folder)) continue;
    seen.add(folder);
    const detail = cleanMdText(match[2] ?? "");
    out.push({ title: folder, detail });
    if (out.length >= 16) break;
  }
  return out;
}

function firstSummaryLine(overview: string, fallback: string): string {
  for (const raw of overview.split("\n")) {
    const line = cleanMdText(raw.replace(/^#+\s*/, ""));
    if (line.length > 24 && !/^(table of contents|overview|readme)/i.test(line)) {
      return line.slice(0, 140);
    }
  }
  return fallback;
}

function pickStoreNodes(databaseMd: string, overview: string): ArchDiagramNode[] {
  const combined = `${databaseMd}\n${overview}`;
  const known: { id: string; re: RegExp; title: string; tone: ArchTone; fallback: string }[] = [
    { id: "store-pg", re: /\b(?:postgres|postgresql|sequelize|prisma)\b/i, title: "PostgreSQL", tone: "data", fallback: "Primary relational store" },
    { id: "store-redis", re: /\bredis\b/i, title: "Redis", tone: "data", fallback: "Cache & queues" },
    { id: "store-es", re: /\belasticsearch\b/i, title: "Elasticsearch", tone: "data", fallback: "Search & analytics index" },
    { id: "store-gcs", re: /\b(?:gcs|google cloud storage|s3|object storage|bucket)\b/i, title: "Object Storage", tone: "data", fallback: "File storage" },
    { id: "store-sqlite", re: /\bsqlite\b/i, title: "SQLite", tone: "data", fallback: "Local structured state" },
    { id: "store-ls", re: /\b(?:localstorage|redux|zustand|react query|tanstack|context)\b/i, title: "Client State & Cache", tone: "data", fallback: "Browser storage & UI state" },
  ];

  const nodes: ArchDiagramNode[] = [];
  for (const k of known) {
    if (!k.re.test(combined)) continue;
    const bullets = extractBullets(databaseMd).filter((b) => k.re.test(`${b.title} ${b.detail}`)).slice(0, 3);
    const lines = bullets.length > 0 ? bullets.map((b) => (b.detail ? `${b.title}: ${b.detail}` : b.title)) : [k.fallback];
    nodes.push({ id: k.id, title: k.title, lines, tone: k.tone });
  }

  const extHints: { re: RegExp; name: string }[] = [
    { re: /\bauth0\b/i, name: "Auth0" },
    { re: /\bazure\b/i, name: "Azure" },
    { re: /\b(?:openai|anthropic|claude|gemini|groq|llm)\b/i, name: "AI / LLM APIs" },
    { re: /\bslack\b/i, name: "Slack" },
    { re: /\bfirebase|ses|aws\b/i, name: "Cloud / Email" },
  ];
  const extFound = extHints.filter((h) => h.re.test(combined)).map((h) => h.name);
  if (extFound.length > 0) {
    const mid = Math.ceil(extFound.length / 2);
    nodes.push({
      id: "ext-services",
      title: "External Integrations",
      lines: [extFound.slice(0, mid).join(", "), extFound.slice(mid).join(", ")].filter(Boolean),
      tone: "external",
    });
  }

  if (nodes.length === 0) {
    const dbBullets = extractBullets(databaseMd).slice(0, 3);
    nodes.push({
      id: "store-default",
      title: "Data & Contracts",
      lines: dbBullets.length > 0 ? dbBullets.map((b) => b.title) : ["API contracts & state"],
      tone: "data",
    });
  }
  return nodes.slice(0, 4);
}

export function buildDiagramFromArchitecture(arch: Pick<RepoArchitecture, "repo" | "github" | "sha" | "base" | "overview" | "architectureMd" | "databaseMd" | "areas">): ArchDiagramSpec {
  const isFrontend = /frontend|web|react|vite|ui/i.test(`${arch.repo} ${arch.overview.slice(0, 400)}`);
  const folderBullets = [...extractBullets(arch.overview, /folder|directory|structure|module|layout/i), ...extractTreeFolders(arch.architectureMd)];
  const uniqueFolders = new Map<string, { title: string; detail: string }>();
  for (const item of folderBullets) {
    const key = item.title.toLowerCase().replace(/^src\//, "");
    if (!uniqueFolders.has(key) && item.title.length >= 2) uniqueFolders.set(key, item);
  }
  const modules = [...uniqueFolders.values()];

  const entryNodes: ArchDiagramNode[] = isFrontend
    ? [
        { id: "entry-web", title: "Web App", lines: ["Runs in the browser", "Pages people open"], tone: "client" },
        { id: "entry-routes", title: "App Entry & Router", lines: ["App start up", "Routes and guards"], tone: "client" },
      ]
    : [
        { id: "entry-clients", title: "Clients & Callers", lines: ["Web and mobile apps", "Internal services"], tone: "client" },
        { id: "entry-point", title: "App Entry & Middleware", lines: ["HTTP / WebSocket server", "Auth, validation, error handling"], tone: "client" },
      ];

  const coreCandidates = modules.filter((m) => /route|controller|page|component|api|ws|socket|handler|index|app/i.test(m.title)).slice(0, 4);
  const serviceCandidates = modules
    .filter((m) => !coreCandidates.includes(m) && /service|model|hook|store|util|lib|middleware|context|worker|config|type/i.test(m.title))
    .slice(0, 4);

  const fallbackCore = isFrontend
    ? [
        { id: "core-pages", title: "Pages & Routing", lines: ["src/pages/", "Screens and routes"], tone: "core" as ArchTone },
        { id: "core-features", title: "Feature Modules", lines: ["src/features/", "UI and logic by feature"], tone: "core" as ArchTone },
        { id: "core-components", title: "Shared Components", lines: ["src/components/", "Dialogs, forms, layout"], tone: "core" as ArchTone },
      ]
    : [
        { id: "core-routes", title: "Routes & Endpoints", lines: ["src/routes/", "REST & WebSocket handlers"], tone: "core" as ArchTone },
        { id: "core-ctrl", title: "Controllers", lines: ["src/controller/", "Validation & response shaping"], tone: "core" as ArchTone },
        { id: "core-mw", title: "Middleware & Auth", lines: ["src/middleware/", "Auth, limits, request checks"], tone: "core" as ArchTone },
      ];

  const coreNodes: ArchDiagramNode[] =
    coreCandidates.length >= 2
      ? coreCandidates.map((m, i) => ({
          id: `core-${i}`,
          title: m.title,
          lines: m.detail ? [m.detail] : ["Core request / UI module"],
          tone: "core",
        }))
      : fallbackCore;

  const fallbackService = isFrontend
    ? [
        { id: "svc-hooks", title: "Hooks & State", lines: ["Custom hooks & contexts", "Shared page state"], tone: "service" as ArchTone },
        { id: "svc-apis", title: "API Clients", lines: ["Calls to the backend", "Auth, errors and retries"], tone: "service" as ArchTone },
      ]
    : [
        { id: "svc-domain", title: "Domain Services", lines: ["src/services/", "Business logic & orchestrators"], tone: "service" as ArchTone },
        { id: "svc-models", title: "Data Models & Utils", lines: ["src/models/, src/utils/", "ORM schemas, helpers, logging"], tone: "service" as ArchTone },
      ];

  const serviceNodes: ArchDiagramNode[] =
    serviceCandidates.length >= 2
      ? serviceCandidates.map((m, i) => ({
          id: `svc-${i}`,
          title: m.title,
          lines: m.detail ? [m.detail] : ["Domain & infrastructure module"],
          tone: "service",
        }))
      : fallbackService;

  const storeNodes = pickStoreNodes(arch.databaseMd, `${arch.overview}\n${arch.architectureMd}`);

  const layers: ArchDiagramLayer[] = [
    { id: "entry", label: "Clients & Entry", tone: "client", nodes: entryNodes },
    { id: "core", label: isFrontend ? "UI & Feature Modules" : "Routing & Controllers", tone: "core", nodes: coreNodes },
    { id: "services", label: isFrontend ? "State, Hooks & API Clients" : "Services, Models & Shared", tone: "service", nodes: serviceNodes },
    { id: "stores", label: "Data Stores & External Services", tone: "data", nodes: storeNodes },
  ];

  const edges: ArchDiagramEdge[] = [];
  if (entryNodes.length === 2) {
    edges.push({ from: entryNodes[0]!.id, to: entryNodes[1]!.id, tone: "flow" });
    edges.push({ from: entryNodes[1]!.id, to: coreNodes[0]!.id, tone: "flow" });
    if (coreNodes[1]) edges.push({ from: entryNodes[0]!.id, to: coreNodes[1].id, tone: "flow" });
  } else {
    edges.push({ from: entryNodes[0]!.id, to: coreNodes[0]!.id, tone: "flow" });
  }
  for (let i = 0; i < coreNodes.length - 1; i++) {
    edges.push({ from: coreNodes[i]!.id, to: coreNodes[i + 1]!.id, tone: "flow" });
  }
  coreNodes.forEach((cn, idx) => {
    const target = serviceNodes[Math.min(idx, serviceNodes.length - 1)];
    if (target) edges.push({ from: cn.id, to: target.id, tone: "flow" });
  });
  serviceNodes.forEach((sn, idx) => {
    const target = storeNodes[Math.min(idx, storeNodes.length - 1)];
    if (target) edges.push({ from: sn.id, to: target.id, tone: target.tone === "external" ? "external" : "data" });
  });
  if (storeNodes.length > serviceNodes.length) {
    const lastSvc = serviceNodes[serviceNodes.length - 1]!;
    for (let i = serviceNodes.length; i < storeNodes.length; i++) {
      const st = storeNodes[i]!;
      edges.push({ from: lastSvc.id, to: st.id, tone: st.tone === "external" ? "external" : "data" });
    }
  }

  const areaKeys = Object.keys(arch.areas || {});
  const footer = [
    arch.github || arch.repo,
    arch.sha ? `commit ${arch.sha.slice(0, 7)} (${arch.base})` : "",
    areaKeys.length > 0 ? `Areas: ${areaKeys.slice(0, 6).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("  ·  ");

  return {
    title: `${arch.repo} Architecture`,
    subtitle: firstSummaryLine(arch.overview, "Layered module map, data flow, stores, and integrations"),
    layers,
    edges,
    footer,
  };
}
