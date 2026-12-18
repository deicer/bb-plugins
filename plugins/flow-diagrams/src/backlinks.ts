/**
 * Backlinks («Ссылаются сюда»): which diagrams and `.md` notes point at the
 * document you are looking at.
 *
 * Three kinds of incoming links are reported: a block attached to the target
 * (`node-link`), a `[[wiki-link]]` inside another diagram's notes
 * (`diagram-wiki`) and a `[[wiki-link]]` inside a standalone note
 * (`note-wiki`).
 */
import { z } from "zod";
import {
  type InlineToken,
  type WikiTarget,
  parseInlineTokens,
  resolveWikiTarget,
} from "./markdown.ts";
import { flattenText, loadStoreSnapshot } from "./search.ts";
import type { DiagramStore } from "./storage-backend.ts";
import type { DiagramDocument, NoteDocument } from "./types.ts";

export const backlinkHitSchema = z
  .object({
    sourceKind: z.enum(["diagram", "note"]),
    sourceId: z.string().min(1).max(160),
    sourceTitle: z.string().min(1).max(200),
    sourceFolderId: z.string().min(1).max(80).nullable(),
    matchKind: z.enum(["node-link", "diagram-wiki", "note-wiki"]),
    nodeId: z.string().min(1).max(80).nullable(),
    snippet: z.string().max(240),
  })
  .strict();

export type BacklinkHit = z.infer<typeof backlinkHitSchema>;

const NODE_SNIPPET_CHARS = 120;
const LINE_SNIPPET_CHARS = 240;

interface Fence {
  char: "`" | "~";
  length: number;
}

const FENCE_OPEN_RE = /^(`{3,}|~{3,})/u;
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})$/u;

/** `[[links]]` can sit inside `**bold**`, `*italic*` or `~~strike~~`. */
function collectWikiLinks(
  tokens: readonly InlineToken[],
  line: string,
  found: Array<{ target: string; line: string }>,
): void {
  for (const token of tokens) {
    if (token.type === "wikilink") {
      found.push({ target: token.target, line });
      continue;
    }
    if (
      token.type === "bold" ||
      token.type === "italic" ||
      token.type === "strike"
    ) {
      collectWikiLinks(token.children, line, found);
    }
  }
}

/**
 * Extracts every `[[wiki-link]]` from Markdown lines, skipping fenced code
 * blocks: a link inside a code sample is documentation, not a real link.
 * Both fence characters (`` ` `` and `~`) are supported, a closing fence must
 * reuse the opening character, be at least as long, and carry no info string.
 */
export function extractWikiLinkTargets(
  markdown: string,
): Array<{ target: string; line: string }> {
  const found: Array<{ target: string; line: string }> = [];
  let fence: Fence | null = null;
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();

    if (fence === null) {
      const open = FENCE_OPEN_RE.exec(trimmed);
      if (open !== null) {
        const marker = open[1] ?? "";
        fence = {
          char: marker.startsWith("~") ? "~" : "`",
          length: marker.length,
        };
        continue;
      }
    } else {
      const close = FENCE_CLOSE_RE.exec(trimmed);
      if (
        close !== null &&
        (close[1] ?? "").startsWith(fence.char) &&
        (close[1] ?? "").length >= fence.length
      ) {
        fence = null;
      }
      continue;
    }

    collectWikiLinks(parseInlineTokens(line), line, found);
  }
  return found;
}

function pointsAt(
  target: string,
  catalog: ReadonlyArray<WikiTarget>,
  kind: "diagram" | "note",
  id: string,
): boolean {
  const resolved = resolveWikiTarget(target, catalog);
  return resolved !== null && resolved.kind === kind && resolved.id === id;
}

function firstMatchingLine(
  markdown: string,
  catalog: ReadonlyArray<WikiTarget>,
  kind: "diagram" | "note",
  id: string,
): string | null {
  for (const entry of extractWikiLinkTargets(markdown)) {
    if (pointsAt(entry.target, catalog, kind, id)) return entry.line;
  }
  return null;
}

function lineSnippet(line: string): string {
  return flattenText(line).slice(0, LINE_SNIPPET_CHARS);
}

/**
 * Finds everything in `store` that links to `(targetKind, targetId)`.
 *
 * Uses the single read-only batch snapshot when the store offers it, so a
 * search never rewrites metadata or blocks the save queue.
 */
export async function findBacklinks(
  store: DiagramStore,
  targetKind: "diagram" | "note",
  targetId: string,
): Promise<BacklinkHit[]> {
  const { diagrams, notes } = await loadStoreSnapshot(store);
  const target: DiagramDocument | NoteDocument | undefined =
    targetKind === "diagram"
      ? diagrams.find((doc) => doc.id === targetId)
      : notes.find((note) => note.id === targetId);
  if (target === undefined) return [];

  const catalog: WikiTarget[] = [
    ...diagrams.map((doc) => ({
      kind: "diagram" as const,
      id: doc.id,
      title: doc.title,
    })),
    ...notes.map((note) => ({
      kind: "note" as const,
      id: note.id,
      title: note.title,
    })),
  ];

  const hits: BacklinkHit[] = [];

  for (const doc of diagrams) {
    // A document never links to itself.
    if (targetKind === "diagram" && doc.id === targetId) continue;
    const folderId = doc.folderId ?? null;

    for (const node of doc.nodes) {
      const link = node.linkedTarget;
      if (
        link === null ||
        link === undefined ||
        link.kind !== targetKind ||
        link.id !== targetId
      ) {
        continue;
      }
      hits.push({
        sourceKind: "diagram",
        sourceId: doc.id,
        sourceTitle: doc.title,
        sourceFolderId: folderId,
        matchKind: "node-link",
        nodeId: node.id,
        snippet: flattenText(node.text).slice(0, NODE_SNIPPET_CHARS),
      });
    }

    const matched = firstMatchingLine(
      doc.notes ?? "",
      catalog,
      targetKind,
      targetId,
    );
    if (matched !== null) {
      hits.push({
        sourceKind: "diagram",
        sourceId: doc.id,
        sourceTitle: doc.title,
        sourceFolderId: folderId,
        matchKind: "diagram-wiki",
        nodeId: null,
        snippet: lineSnippet(matched),
      });
    }
  }

  for (const note of notes) {
    if (targetKind === "note" && note.id === targetId) continue;
    const matched = firstMatchingLine(
      note.content,
      catalog,
      targetKind,
      targetId,
    );
    if (matched === null) continue;
    hits.push({
      sourceKind: "note",
      sourceId: note.id,
      sourceTitle: note.title,
      sourceFolderId: note.folderId ?? null,
      matchKind: "note-wiki",
      nodeId: null,
      snippet: lineSnippet(matched),
    });
  }

  const rank = (hit: BacklinkHit): number =>
    hit.matchKind === "node-link" ? 0 : 1;
  return hits.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.sourceTitle.localeCompare(b.sourceTitle, "ru", {
        sensitivity: "base",
      }),
  );
}
