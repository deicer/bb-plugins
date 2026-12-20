import {
  type DiagramDirection,
  type DiagramDocument,
  type DiagramFrame,
  type DiagramNode,
  type NodeColor,
} from "./types.ts";
import { documentBounds } from "./graph.ts";

export type SvgTheme = "light" | "dark";

interface Palette {
  fill: string;
  stroke: string;
}

const NODE_PALETTE: Record<NodeColor, { light: Palette; dark: Palette }> = {
  default: {
    light: { fill: "#ffffff", stroke: "#cbd5e1" },
    dark: { fill: "#1e293b", stroke: "#334155" },
  },
  blue: {
    light: { fill: "#eff6ff", stroke: "#60a5fa" },
    dark: { fill: "#172554", stroke: "#3b82f6" },
  },
  green: {
    light: { fill: "#ecfdf5", stroke: "#34d399" },
    dark: { fill: "#052e2b", stroke: "#10b981" },
  },
  amber: {
    light: { fill: "#fffbeb", stroke: "#fbbf24" },
    dark: { fill: "#3b2a05", stroke: "#f59e0b" },
  },
  red: {
    light: { fill: "#fef2f2", stroke: "#f87171" },
    dark: { fill: "#3b0a0a", stroke: "#ef4444" },
  },
  purple: {
    light: { fill: "#f5f3ff", stroke: "#a78bfa" },
    dark: { fill: "#2e1065", stroke: "#8b5cf6" },
  },
};

interface ThemeColors {
  background: string;
  edge: string;
  labelBackground: string;
  labelBorder: string;
  labelText: string;
  nodeText: string;
}

const THEMES: Record<SvgTheme, ThemeColors> = {
  light: {
    background: "#f8fafc",
    edge: "#94a3b8",
    labelBackground: "#ffffff",
    labelBorder: "#cbd5e1",
    labelText: "#334155",
    nodeText: "#0f172a",
  },
  dark: {
    background: "#0f172a",
    edge: "#475569",
    labelBackground: "#1e293b",
    labelBorder: "#334155",
    labelText: "#e2e8f0",
    nodeText: "#e2e8f0",
  },
};

export function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

interface Point {
  x: number;
  y: number;
}

function center(node: DiagramNode): Point {
  return { x: node.x + node.width / 2, y: node.y + node.height / 2 };
}

export interface EdgePath {
  d: string;
  labelX: number;
  labelY: number;
}

/**
 * Cubic Bezier between the closest sensible ports. The diagram direction wins:
 * in `TB` a target below the source always leaves from the bottom, even when a
 * wide sibling row would make the horizontal distance larger; `LR` does the
 * same for a target to the right. Only otherwise does the dominant axis decide.
 */
export function computeEdgePath(
  from: DiagramNode,
  to: DiagramNode,
  direction?: DiagramDirection,
): EdgePath {
  const fromCenter = center(from);
  const toCenter = center(to);
  const dx = toCenter.x - fromCenter.x;
  const dy = toCenter.y - fromCenter.y;
  const dominantVertical = Math.abs(dy) >= Math.abs(dx);
  const vertical =
    direction === "TB"
      ? to.y >= from.y + from.height || dominantVertical
      : direction === "LR"
        ? !(to.x >= from.x + from.width) && dominantVertical
        : dominantVertical;

  let startX: number;
  let startY: number;
  let endX: number;
  let endY: number;
  let control1: Point;
  let control2: Point;

  if (vertical) {
    const down = dy >= 0;
    startX = fromCenter.x;
    startY = down ? from.y + from.height : from.y;
    endX = toCenter.x;
    endY = down ? to.y : to.y + to.height;
    const bend = Math.max(36, Math.min(140, Math.abs(endY - startY) * 0.55));
    control1 = { x: startX, y: startY + (down ? bend : -bend) };
    control2 = { x: endX, y: endY + (down ? -bend : bend) };
  } else {
    const right = dx >= 0;
    startX = right ? from.x + from.width : from.x;
    startY = fromCenter.y;
    endX = right ? to.x : to.x + to.width;
    endY = toCenter.y;
    const bend = Math.max(36, Math.min(140, Math.abs(endX - startX) * 0.55));
    control1 = { x: startX + (right ? bend : -bend), y: startY };
    control2 = { x: endX + (right ? -bend : bend), y: endY };
  }

  const d = `M ${round(startX)} ${round(startY)} C ${round(control1.x)} ${round(control1.y)}, ${round(control2.x)} ${round(control2.y)}, ${round(endX)} ${round(endY)}`;
  return {
    d,
    // Cubic Bezier at t = 0.5.
    labelX: round((startX + 3 * control1.x + 3 * control2.x + endX) / 8),
    labelY: round((startY + 3 * control1.y + 3 * control2.y + endY) / 8),
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function wrapWords(text: string, maxChars: number): string[] {
  const words = text.split(" ").filter((word) => word !== "");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current === "" ? word : `${current} ${word}`;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current !== "") lines.push(current);
    if (word.length <= maxChars) {
      current = word;
      continue;
    }
    // Hard-wrap a single overlong word so it never overflows the shape.
    let rest = word;
    while (rest.length > maxChars) {
      lines.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }
    current = rest;
  }
  if (current !== "") lines.push(current);
  return lines;
}

/**
 * Wraps into at most `maxLines` lines. Explicit `\n` in the label is preserved
 * (the canvas renders it with `whitespace-pre-wrap`), and overflow ends with an
 * ellipsis instead of spilling out of the shape.
 */
function wrapText(text: string, width: number, maxLines: number): string[] {
  const maxChars = Math.max(6, Math.floor(width / 7.6));
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/u)) {
    const normalized = paragraph.replace(/\s+/gu, " ").trim();
    if (normalized === "") continue;
    lines.push(...wrapWords(normalized, maxChars));
  }
  if (lines.length === 0) return ["Блок"];
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = kept[maxLines - 1] as string;
  kept[maxLines - 1] =
    last.length >= maxChars ? `${last.slice(0, Math.max(1, maxChars - 1))}…` : `${last}…`;
  return kept;
}

/** Corner radius of a stadium: never wider than the shape itself. */
export function terminalRadius(node: {
  width: number;
  height: number;
}): number {
  return Math.max(0, Math.min(28, node.width / 2, node.height / 2));
}

function diamondPoints(node: DiagramNode): string {
  const { x, y, width, height } = node;
  return `${round(x + width / 2)},${round(y)} ${round(x + width)},${round(y + height / 2)} ${round(x + width / 2)},${round(y + height)} ${round(x)},${round(y + height / 2)}`;
}

function nodeShape(node: DiagramNode, palette: Palette): string {
  const { x, y, width, height } = node;
  const common = `fill="${palette.fill}" stroke="${palette.stroke}" stroke-width="1.5"`;
  switch (node.kind) {
    case "decision":
      return `<polygon points="${diamondPoints(node)}" ${common} />`;
    case "terminal":
      return `<rect x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}" rx="${round(terminalRadius(node))}" ${common} />`;
    case "note":
      return `<rect x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}" rx="6" ${common} stroke-dasharray="7 5" />`;
    case "process":
    default:
      return `<rect x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}" rx="12" ${common} />`;
  }
}

function nodeText(
  node: DiagramNode,
  theme: ThemeColors,
  index: number,
): string {
  // A diamond only has room in the middle band, so wrap it much narrower.
  const usableWidth =
    node.kind === "decision" ? node.width * 0.6 : Math.max(20, node.width - 24);
  const maxLines = Math.max(1, Math.floor((node.height - 16) / 18));
  const lines = wrapText(node.text, usableWidth, maxLines);
  const lineHeight = 18;
  const centerY = node.y + node.height / 2;
  const startY = centerY - ((lines.length - 1) * lineHeight) / 2;
  const spans = lines
    .map(
      (line, index) =>
        `<tspan x="${round(node.x + node.width / 2)}" y="${round(startY + index * lineHeight)}">${escapeXml(line)}</tspan>`,
    )
    .join("");
  // Clip as a second line of defense for odd fonts or very tall glyphs.
  return `<g clip-path="url(#flow-clip-${index})"><text text-anchor="middle" dominant-baseline="middle" font-family="ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="14" fill="${theme.nodeText}">${spans}</text></g>`;
}

/** Frame header pill + tinted dashed rectangle, always behind the content. */
function frameShape(
  frame: DiagramFrame,
  palette: Palette,
  theme: ThemeColors,
): string {
  const rect = `<rect x="${round(frame.x)}" y="${round(frame.y)}" width="${round(frame.width)}" height="${round(frame.height)}" rx="14" fill="${palette.fill}" fill-opacity="0.45" stroke="${palette.stroke}" stroke-width="1.5" stroke-dasharray="6 4" />`;
  const title = frame.title.trim();
  if (title === "") return `<g>${rect}</g>`;
  // The pill never grows past the frame (a 160 px frame fits a tiny pill), and
  // the label is cut to the characters that actually fit inside it.
  const boxHeight = 22;
  const boxX = frame.x + 10;
  const boxY = frame.y + 10;
  const maxBoxWidth = Math.max(48, frame.width - 20);
  const boxWidth = Math.min(
    maxBoxWidth,
    Math.max(40, Math.min(title.length, 42) * 7.2 + 20),
  );
  const maxChars = Math.max(1, Math.floor((boxWidth - 16) / 7));
  const shown =
    title.length > maxChars
      ? `${title.slice(0, Math.max(1, maxChars - 1))}…`
      : title;
  const pill = `<rect x="${round(boxX)}" y="${round(boxY)}" width="${round(boxWidth)}" height="${boxHeight}" rx="11" fill="${theme.labelBackground}" fill-opacity="0.92" stroke="${palette.stroke}" stroke-width="1" />`;
  const label = `<text x="${round(boxX + 10)}" y="${round(boxY + boxHeight / 2)}" dominant-baseline="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" font-weight="600" fill="${theme.labelText}">${escapeXml(shown)}</text>`;
  return `<g>${rect}${pill}${label}</g>`;
}

export interface SvgExportOptions {
  theme?: SvgTheme;
  padding?: number;
  /** Omits the opaque page background (for PNG with an alpha channel). */
  transparent?: boolean;
}

/**
 * Standalone SVG (no DOM needed) used both for the `.svg` export and as the
 * source rasterized into `.png`.
 */
export function toStandaloneSvg(
  doc: DiagramDocument,
  opts: SvgExportOptions = {},
): string {
  const theme = THEMES[opts.theme ?? "light"];
  const padding = opts.padding ?? 40;
  const bounds = documentBounds(doc);
  const width = Math.max(320, Math.ceil(bounds.width + padding * 2));
  const height = Math.max(200, Math.ceil(bounds.height + padding * 2));
  const offsetX = padding - bounds.minX;
  const offsetY = padding - bounds.minY;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
  );
  parts.push(`<title>${escapeXml(doc.title)}</title>`);
  const clipPaths = doc.nodes
    .map((node, index) => {
      // A diamond must clip text to its diagonal sides, never to a box.
      if (node.kind === "decision") {
        return `<clipPath id="flow-clip-${index}"><polygon points="${diamondPoints(node)}" /></clipPath>`;
      }
      // Tiny imported blocks must not produce a negative-size clip rect.
      const padX = Math.min(6, node.width / 4);
      const padY = Math.min(6, node.height / 4);
      const width = Math.max(1, node.width - 12);
      const height = Math.max(1, node.height - 12);
      return `<clipPath id="flow-clip-${index}"><rect x="${round(node.x + padX)}" y="${round(node.y + padY)}" width="${round(width)}" height="${round(height)}" rx="6" /></clipPath>`;
    })
    .join("");
  parts.push(
    `<defs><marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${theme.edge}" /></marker>${clipPaths}</defs>`,
  );
  if (opts.transparent !== true) {
    parts.push(
      `<rect x="0" y="0" width="${width}" height="${height}" fill="${theme.background}" />`,
    );
  }

  const nodeById = new Map(doc.nodes.map((node) => [node.id, node]));
  parts.push(`<g transform="translate(${round(offsetX)} ${round(offsetY)})">`);

  // Frames first: zones are a background layer behind every edge and block.
  const frameTheme = opts.theme ?? "light";
  for (const frame of doc.frames) {
    parts.push(frameShape(frame, NODE_PALETTE[frame.color][frameTheme], theme));
  }

  for (const edge of doc.edges) {
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const path = computeEdgePath(from, to, doc.direction);
    parts.push(
      `<path d="${path.d}" fill="none" stroke="${theme.edge}" stroke-width="1.75" marker-end="url(#flow-arrow)" />`,
    );
  }

  doc.nodes.forEach((node, index) => {
    const palette = NODE_PALETTE[node.color][opts.theme ?? "light"];
    parts.push(
      `<g>${nodeShape(node, palette)}${nodeText(node, theme, index)}</g>`,
    );
  });

  // Labels last so a pill stays readable above the blocks it crosses.
  for (const edge of doc.edges) {
    const label = (edge.label ?? "").trim();
    if (label === "") continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const path = computeEdgePath(from, to, doc.direction);
    const displayLabel = label.length > 24 ? `${label.slice(0, 23)}…` : label;
    const text = escapeXml(displayLabel);
    const boxWidth = Math.min(220, Math.max(28, displayLabel.length * 7.2 + 14));
    parts.push(
      `<g><rect x="${round(path.labelX - boxWidth / 2)}" y="${round(path.labelY - 10)}" width="${round(boxWidth)}" height="20" rx="10" fill="${theme.labelBackground}" stroke="${theme.labelBorder}" /><text x="${round(path.labelX)}" y="${round(path.labelY)}" text-anchor="middle" dominant-baseline="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" fill="${theme.labelText}">${text}</text></g>`,
    );
  }

  parts.push("</g>", "</svg>");
  return parts.join("\n");
}
