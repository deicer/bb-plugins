/**
 * Small, dependency-free Markdown parser for the notes panel.
 *
 * It produces plain data only — the renderer is pure React, so there is no
 * `dangerouslySetInnerHTML` anywhere and raw HTML in notes is shown as text.
 */

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "bold"; children: InlineToken[] }
  | { type: "italic"; children: InlineToken[] }
  | { type: "strike"; children: InlineToken[] }
  | { type: "code"; text: string }
  | { type: "link"; text: string; href: string };

export interface MarkdownListItem {
  tokens: InlineToken[];
  /** `null` for a plain bullet, `false`/`true` for `- [ ]` / `- [x]`. */
  checked: boolean | null;
  /** Zero-based source line, used to toggle the checkbox in the raw notes. */
  lineIndex: number;
}

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; tokens: InlineToken[] }
  | { type: "paragraph"; tokens: InlineToken[] }
  | { type: "code"; language: string; text: string }
  | { type: "quote"; tokens: InlineToken[] }
  | { type: "list"; ordered: boolean; items: MarkdownListItem[] }
  | { type: "hr" };

/** Only these schemes become links; `javascript:`, `data:` etc. stay text. */
export function isSafeUrl(url: string): boolean {
  // Control characters inside a URL can smuggle a second scheme; reject them.
  if (/[\u0000-\u001f\u007f]/u.test(url)) return false;
  return /^(https?:\/\/|mailto:)/iu.test(url.trim());
}

// Link groups exclude nested brackets/parens so a long run of `[` or `[a](`
// cannot backtrack quadratically (ReDoS).
const INLINE_PATTERN =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(~~[^~\n]+~~)|(\*[^*\n]+\*)|((?<![\p{L}\p{N}])_[^_\n]+_(?![\p{L}\p{N}]))|(\[[^\[\]\n]+\]\((?:[^()\n]|\([^()\n]*\))+\))/gu;

function parseLink(raw: string, href: string, label: string): InlineToken {
  const safeHref = href.trim();
  if (!isSafeUrl(safeHref)) {
    // Drop the dangerous scheme entirely: the label stays readable text.
    return { type: "text", text: label };
  }
  return { type: "link", text: label, href: safeHref };
}

export function parseInlineTokens(source: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  for (const match of source.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      tokens.push({ type: "text", text: source.slice(lastIndex, index) });
    }
    const raw = match[0];
    if (raw.startsWith("`")) {
      tokens.push({ type: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**") || raw.startsWith("__")) {
      tokens.push({
        type: "bold",
        children: parseInlineTokens(raw.slice(2, -2)),
      });
    } else if (raw.startsWith("~~")) {
      tokens.push({
        type: "strike",
        children: parseInlineTokens(raw.slice(2, -2)),
      });
    } else if (raw.startsWith("*") || raw.startsWith("_")) {
      tokens.push({
        type: "italic",
        children: parseInlineTokens(raw.slice(1, -1)),
      });
    } else {
      const link = /^\[([^\[\]]+)\]\(((?:[^()]|\([^()]*\))+)\)$/u.exec(raw);
      const label = link?.[1] ?? "";
      const href = link?.[2] ?? "";
      tokens.push(parseLink(raw, href, label));
    }
    lastIndex = index + raw.length;
  }
  if (lastIndex < source.length) {
    tokens.push({ type: "text", text: source.slice(lastIndex) });
  }
  return tokens.length === 0
    ? source === ""
      ? []
      : [{ type: "text", text: source }]
    : tokens;
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

const LIST_PATTERN = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/u;
const FENCE_PATTERN = /^```\s*([\w-]*)\s*$/u;
const HEADING_PATTERN = /^(#{1,4})\s+(.*)$/u;
const QUOTE_PATTERN = /^>\s?/u;

function isSpecialStart(line: string): boolean {
  return (
    FENCE_PATTERN.test(line) ||
    HEADING_PATTERN.test(line) ||
    QUOTE_PATTERN.test(line) ||
    LIST_PATTERN.test(line) ||
    /^(-{3,}|\*{3,}|_{3,})$/u.test(line.trim())
  );
}

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = stripCarriageReturn(lines[index] ?? "");
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const fence = FENCE_PATTERN.exec(line);
    if (fence !== null) {
      const language = fence[1] ?? "";
      const content: string[] = [];
      index += 1;
      while (index < lines.length) {
        const current = stripCarriageReturn(lines[index] ?? "");
        if (/^```\s*$/u.test(current)) {
          index += 1;
          break;
        }
        content.push(current);
        index += 1;
      }
      blocks.push({ type: "code", language, text: content.join("\n") });
      continue;
    }

    const heading = HEADING_PATTERN.exec(line);
    if (heading !== null) {
      blocks.push({
        type: "heading",
        level: (heading[1] ?? "#").length as 1 | 2 | 3 | 4,
        tokens: parseInlineTokens((heading[2] ?? "").trim()),
      });
      index += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/u.test(line.trim())) {
      blocks.push({ type: "hr" });
      index += 1;
      continue;
    }

    if (QUOTE_PATTERN.test(line)) {
      const quote: string[] = [];
      while (index < lines.length) {
        const current = stripCarriageReturn(lines[index] ?? "");
        if (!QUOTE_PATTERN.test(current)) break;
        quote.push(current.replace(QUOTE_PATTERN, ""));
        index += 1;
      }
      blocks.push({
        type: "quote",
        tokens: parseInlineTokens(quote.join(" ").trim()),
      });
      continue;
    }

    const listStart = LIST_PATTERN.exec(line);
    if (listStart !== null) {
      const ordered = /^\d/u.test(listStart[2] ?? "");
      const items: MarkdownListItem[] = [];
      while (index < lines.length) {
        const current = stripCarriageReturn(lines[index] ?? "");
        const item = LIST_PATTERN.exec(current);
        if (item === null) break;
        // A switch from bullets to numbers (or back) starts a new list block.
        if (/^\d/u.test(item[2] ?? "") !== ordered) break;
        let body = item[3] ?? "";
        let checked: boolean | null = null;
        const box = /^\[([ xX])\](?:\s+(.*))?$/u.exec(body);
        if (box !== null) {
          checked = box[1] !== " ";
          body = box[2] ?? "";
        }
        items.push({ tokens: parseInlineTokens(body), checked, lineIndex: index });
        index += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = stripCarriageReturn(lines[index] ?? "");
      if (current.trim() === "") break;
      if (paragraph.length > 0 && isSpecialStart(current)) break;
      if (paragraph.length === 0 && isSpecialStart(current)) break;
      paragraph.push(current.trim());
      index += 1;
    }
    if (paragraph.length === 0) {
      // Defensive: never loop forever on an unexpected line.
      index += 1;
      continue;
    }
    blocks.push({
      type: "paragraph",
      tokens: parseInlineTokens(paragraph.join(" ")),
    });
  }

  return blocks;
}

/**
 * Flips `- [ ]` ↔ `- [x]` on one source line and leaves everything else byte
 * for byte identical, so checkboxes are editable from the preview.
 */
export function toggleMarkdownCheckbox(
  source: string,
  lineIndex: number,
): string {
  const lines = source.split("\n");
  const line = lines[lineIndex];
  if (line === undefined) return source;
  const match = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]([^\r\n]*)(\r?)$/u.exec(line);
  if (match === null) return source;
  const checked = (match[2] ?? " ") !== " ";
  // Keep the original CR so CRLF documents survive a checkbox toggle.
  lines[lineIndex] = `${match[1] ?? ""}[${checked ? " " : "x"}]${
    match[3] ?? ""
  }${match[4] ?? ""}`;
  return lines.join("\n");
}

/**
 * Prefixes every line touched by the selection. `start === 0` must stay on
 * line 0 even when the value begins with a newline.
 */
export function prefixMarkdownLines(
  value: string,
  start: number,
  end: number,
  prefix: string,
): { next: string; caret: number } {
  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = value.indexOf("\n", end);
  const segmentEnd = lineEnd === -1 ? value.length : lineEnd;
  const segment = value.slice(lineStart, segmentEnd);
  const replaced = segment
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
  return {
    next: value.slice(0, lineStart) + replaced + value.slice(segmentEnd),
    caret: lineStart + replaced.length,
  };
}
