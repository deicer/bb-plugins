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
  | { type: "link"; text: string; href: string }
  | { type: "image"; alt: string; src: string }
  | { type: "wikilink"; target: string; label: string };

/** Something a `[[wiki-link]]` can point at. */
export interface WikiTarget {
  kind: "note" | "diagram";
  id: string;
  title: string;
}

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
// cannot backtrack quadratically (ReDoS). Wiki-links come first and only use
// strictly negated character classes, so scanning them is linear too. Images
// (`![alt](src)`) are matched before plain links and never allow parens.
const INLINE_PATTERN =
  /(`[^`\n]+`)|(!\[[^\[\]\n]*\]\([^()\n]+\))|(\[\[[^\[\]|\n]+?(?:\|[^\[\]\n]+?)?\]\])|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(~~[^~\n]+~~)|(\*[^*\n]+\*)|((?<![\p{L}\p{N}])_[^_\n]+_(?![\p{L}\p{N}]))|(\[[^\[\]\n]+\]\((?:[^()\n]|\([^()\n]*\))+\))/gu;

/** Strips an optional `.md` suffix and surrounding whitespace. */
function normalizeWikiTitle(value: string): string {
  return value.trim().replace(/\.md$/iu, "").trim();
}

/**
 * Finds the note/diagram a `[[wiki-link]]` points at. Matching is
 * case-insensitive, ignores surrounding whitespace and an optional `.md`
 * suffix, and prefers a note when a note and a diagram share a title.
 */
export function resolveWikiTarget(
  target: string,
  targets: ReadonlyArray<WikiTarget>,
): WikiTarget | null {
  const wanted = normalizeWikiTitle(target);
  if (wanted === "") return null;
  const wantedLower = wanted.toLowerCase();

  /** Exact-case match wins; a note wins over a diagram on a tie. */
  const pick = (exact: boolean): WikiTarget | null => {
    let found: WikiTarget | null = null;
    for (const entry of targets) {
      const title = normalizeWikiTitle(entry.title);
      const same = exact
        ? title === wanted
        : title.toLowerCase() === wantedLower;
      if (!same) continue;
      if (found === null) {
        found = entry;
        continue;
      }
      if (found.kind !== "note" && entry.kind === "note") found = entry;
    }
    return found;
  };

  return pick(true) ?? pick(false);
}

function parseLink(href: string, label: string): InlineToken {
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
    } else if (raw.startsWith("![")) {
      const image = /^!\[([^\[\]\n]*)\]\(([^()\n]+)\)$/u.exec(raw);
      if (image === null) {
        tokens.push({ type: "text", text: raw });
      } else {
        tokens.push({
          type: "image",
          alt: image[1] ?? "",
          src: (image[2] ?? "").trim(),
        });
      }
    } else if (raw.startsWith("[[")) {
      const inner = raw.slice(2, -2);
      const pipe = inner.indexOf("|");
      const target = (pipe < 0 ? inner : inner.slice(0, pipe)).trim();
      const label = (pipe < 0 ? "" : inner.slice(pipe + 1)).trim();
      if (target === "") {
        // `[[  ]]` is not a link: keep the literal text.
        tokens.push({ type: "text", text: raw });
      } else {
        tokens.push({
          type: "wikilink",
          target,
          label: label === "" ? target : label,
        });
      }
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
      tokens.push(parseLink(href, label));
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

/** Where an open `[[` starts and what has been typed after it. */
export interface WikiTrigger {
  /** Index of the opening `[[` in the document. */
  start: number;
  /** Text typed between `[[` and the caret. */
  query: string;
}

/**
 * Detects an unfinished `[[wiki-link]]` just before the caret. Scanning is
 * bounded to the current line and gives up on any bracket or pipe, so a closed
 * link, a table row or another link never reopens the popup.
 */
export function detectWikiTrigger(
  source: string,
  caret: number,
): WikiTrigger | null {
  if (caret < 0 || caret > source.length) return null;
  const lineStart =
    caret === 0 ? 0 : source.lastIndexOf("\n", caret - 1) + 1;
  const beforeCaret = source.slice(lineStart, caret);
  const open = beforeCaret.lastIndexOf("[[");
  if (open < 0) return null;
  const inner = beforeCaret.slice(open + 2);
  if (inner.includes("[") || inner.includes("]") || inner.includes("|")) {
    return null;
  }
  // Caret inside an ALREADY closed link (`[[Архи|тектура]]`) must not hijack
  // the popup: ↑/↓/Enter while editing an existing title would rewrite it.
  // An auto-closed `[[query]]` with `]]` right at the caret stays supported.
  const lineEnd = source.indexOf("\n", caret);
  const restOfLine = source.slice(
    caret,
    lineEnd === -1 ? source.length : lineEnd,
  );
  if (!restOfLine.startsWith("]]") && restOfLine.includes("]]")) {
    return null;
  }
  return { start: lineStart + open, query: inner };
}

/** True when a note or diagram already has exactly this title. */
export function hasExactWikiTarget(
  targets: ReadonlyArray<WikiTarget>,
  query: string,
): boolean {
  const wanted = normalizeWikiTitle(query).toLowerCase();
  if (wanted === "") return false;
  return targets.some(
    (entry) => normalizeWikiTitle(entry.title).toLowerCase() === wanted,
  );
}

/**
 * Ranks completions for the typed query: exact title, then prefix, then any
 * substring, notes before diagrams on a tie, and at most `limit` entries.
 */
export function filterWikiTargets(
  targets: ReadonlyArray<WikiTarget>,
  query: string,
  limit = 8,
): WikiTarget[] {
  const wanted = normalizeWikiTitle(query);
  const wantedLower = wanted.toLowerCase();
  const ranked: Array<{
    entry: WikiTarget;
    rank: number;
    kindRank: number;
    title: string;
  }> = [];

  for (const entry of targets) {
    const title = normalizeWikiTitle(entry.title);
    const lower = title.toLowerCase();
    let rank: number;
    if (wantedLower === "") {
      rank = 0;
    } else if (title === wanted) {
      rank = 0;
    } else if (lower === wantedLower) {
      rank = 1;
    } else if (lower.startsWith(wantedLower)) {
      rank = 2;
    } else if (lower.includes(wantedLower)) {
      rank = 3;
    } else {
      continue;
    }
    ranked.push({
      entry,
      rank,
      kindRank: entry.kind === "note" ? 0 : 1,
      title: lower,
    });
  }

  ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.kindRank - b.kindRank ||
      a.title.localeCompare(b.title, "ru", { sensitivity: "base" }),
  );
  const cap = Math.max(0, Math.trunc(limit));
  return ranked.slice(0, cap).map((row) => row.entry);
}

/**
 * Replaces the open `[[…` (up to the caret) with a complete `[[Title]]`.
 * An already auto-closed `]]` right after the caret is swallowed instead of
 * duplicated, and every bracket/pipe typed into the title is neutralized so a
 * completion can never break the link syntax.
 */
export function insertWikiCompletion(
  source: string,
  trigger: WikiTrigger,
  caret: number,
  title: string,
): { text: string; nextCaret: number } {
  const safeTitle = title
    .replace(/[\[\]|\r\n]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const body = safeTitle === "" ? trigger.query.trim() : safeTitle;
  if (body === "" || trigger.start < 0 || trigger.start > caret) {
    return { text: source, nextCaret: caret };
  }
  const head = source.slice(0, trigger.start);
  const tailStart = source.startsWith("]]", caret) ? caret + 2 : caret;
  const insert = `[[${body}]]`;
  return {
    text: `${head}${insert}${source.slice(tailStart)}`,
    nextCaret: head.length + insert.length,
  };
}
