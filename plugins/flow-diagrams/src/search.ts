/**
 * Full-store search across diagrams (titles, block text, per-diagram notes)
 * and standalone `.md` notes (titles, content).
 *
 * Pure data in / data out, so the same code serves the KV store and the
 * on-disk store through {@link DiagramStore}.
 */
import { z } from "zod";
import type { DiagramStore } from "./storage-backend.ts";
import type { DiagramDocument, NoteDocument } from "./types.ts";

export type SearchMatchKind =
  | "title"
  | "node"
  | "diagram-notes"
  | "note-title"
  | "note-content";

export interface SearchHit {
  kind: "diagram" | "note";
  id: string;
  title: string;
  folderId: string | null;
  matchKind: SearchMatchKind;
  nodeId: string | null;
  snippet: string;
}

/** Output shape of the `search_store` RPC. */
export const searchHitSchema = z
  .object({
    kind: z.enum(["diagram", "note"]),
    id: z.string().min(1).max(160),
    title: z.string().max(500),
    folderId: z.string().min(1).max(160).nullable(),
    matchKind: z.enum([
      "title",
      "node",
      "diagram-notes",
      "note-title",
      "note-content",
    ]),
    nodeId: z.string().min(1).max(160).nullable(),
    snippet: z.string().max(400),
  })
  .strict();

/** Max characters of surrounding context in a snippet. */
export const SNIPPET_MAX_CHARS = 120;
/** At most this many block matches per diagram, so one huge chart can't flood. */
const MAX_NODE_HITS_PER_DIAGRAM = 3;

/** Collapses runs of whitespace, so `"a   b"` matches `"a b"` consistently. */
export function flattenText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

interface FoldedText {
  folded: string;
  /** Source index of the first code unit that produced each folded unit. */
  starts: number[];
  /** Source index just past the code point that produced each folded unit. */
  ends: number[];
}

/**
 * Lowercases text while remembering where every folded code unit came from.
 * `toLowerCase()` can change length (`"İ"` → `"i̇"`), so indices into the
 * folded string must never be reused as indices into the original.
 */
function foldText(text: string): FoldedText {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  for (const char of text) {
    const lower = char.toLowerCase();
    folded += lower;
    for (let unit = 0; unit < lower.length; unit += 1) {
      starts.push(index);
      ends.push(index + char.length);
    }
    index += char.length;
  }
  return { folded, starts, ends };
}

/**
 * Case-insensitive match that returns offsets in the ORIGINAL string.
 * Null when `query` is empty or absent.
 */
export function findCaseInsensitive(
  source: string,
  query: string,
): { start: number; end: number } | null {
  const needle = foldText(query).folded;
  if (needle === "") return null;
  const haystack = foldText(source);
  const at = haystack.folded.indexOf(needle);
  if (at < 0) return null;
  const start = haystack.starts[at] as number;
  const lastEnd = haystack.ends[at + needle.length - 1] as number;
  return { start, end: Math.max(start, lastEnd) };
}

/**
 * Snippet centered on the first match, hard-capped at
 * {@link SNIPPET_MAX_CHARS} body characters (ellipses are extra). Long queries
 * widen the window so the match is never cut in half.
 */
export function buildSnippet(source: string, rawQuery: string): string {
  const flat = flattenText(source);
  if (flat === "") return "";
  const query = flattenText(rawQuery);
  const windowSize = Math.max(SNIPPET_MAX_CHARS, query.length + 20);
  const match = query === "" ? null : findCaseInsensitive(flat, query);
  if (match === null) {
    return flat.length > windowSize
      ? `${flat.slice(0, windowSize)}…`
      : flat;
  }
  const length = match.end - match.start;
  const pad = Math.max(0, Math.floor((windowSize - length) / 2));
  let start = Math.max(0, match.start - pad);
  const end = Math.min(flat.length, start + windowSize);
  start = Math.max(0, end - windowSize);
  const body = flat.slice(start, end);
  return `${start > 0 ? "…" : ""}${body}${end < flat.length ? "…" : ""}`;
}

interface RankedHit {
  hit: SearchHit;
  rank: number;
  updatedAt: number;
}

const RANK: Record<SearchMatchKind, number> = {
  title: 0,
  "note-title": 0,
  node: 1,
  "diagram-notes": 2,
  "note-content": 2,
};

/**
 * Reads every diagram and note once. A disk store answers from ONE read-only
 * scan, so callers never pay for N+1 `reconcile` runs.
 */
export async function loadStoreSnapshot(
  store: DiagramStore,
): Promise<{ diagrams: DiagramDocument[]; notes: NoteDocument[] }> {
  // A disk store can return everything from ONE read-only scan; avoid N+1
  // `reconcile` runs when the backend supports it.
  if (store.readAllForSearch !== undefined) {
    const batch = await store.readAllForSearch().catch(() => null);
    if (batch !== null) return batch;
  }
  const [summaries, noteSummaries] = await Promise.all([
    store.listDiagrams(),
    store.listNotes(),
  ]);
  const diagrams = await Promise.all(
    summaries.map((summary) => store.getDiagram(summary.id).catch(() => null)),
  );
  const notes = await Promise.all(
    noteSummaries.map((summary) => store.getNote(summary.id).catch(() => null)),
  );
  return {
    diagrams: diagrams.filter(
      (doc): doc is DiagramDocument => doc !== null,
    ),
    notes: notes.filter((note): note is NoteDocument => note !== null),
  };
}

/**
 * Searches every diagram and note in `store`. An empty/blank query returns no
 * hits; unreadable documents are skipped instead of failing the whole search.
 */
export async function searchStore(
  store: DiagramStore,
  rawQuery: string,
  limit = 50,
): Promise<SearchHit[]> {
  const query = flattenText(rawQuery);
  if (query === "") return [];
  const cap = Math.max(1, Math.trunc(limit));
  const matches = (text: string): boolean =>
    findCaseInsensitive(flattenText(text), query) !== null;

  const { diagrams, notes } = await loadStoreSnapshot(store);
  const ranked: RankedHit[] = [];

  for (const doc of diagrams) {
    const title = doc.title;
    const folderId = doc.folderId ?? null;
    if (matches(title)) {
      ranked.push({
        hit: {
          kind: "diagram",
          id: doc.id,
          title,
          folderId,
          matchKind: "title",
          nodeId: null,
          snippet: title,
        },
        rank: RANK.title,
        updatedAt: doc.updatedAt,
      });
    }

    let nodeHits = 0;
    for (const node of doc.nodes) {
      if (nodeHits >= MAX_NODE_HITS_PER_DIAGRAM) break;
      if (!matches(node.text)) continue;
      nodeHits += 1;
      ranked.push({
        hit: {
          kind: "diagram",
          id: doc.id,
          title,
          folderId,
          matchKind: "node",
          nodeId: node.id,
          snippet: buildSnippet(node.text, query),
        },
        rank: RANK.node,
        updatedAt: doc.updatedAt,
      });
    }

    const notesText = doc.notes ?? "";
    if (matches(notesText)) {
      ranked.push({
        hit: {
          kind: "diagram",
          id: doc.id,
          title,
          folderId,
          matchKind: "diagram-notes",
          nodeId: null,
          snippet: buildSnippet(notesText, query),
        },
        rank: RANK["diagram-notes"],
        updatedAt: doc.updatedAt,
      });
    }
  }

  for (const note of notes) {
    const title = note.title;
    const folderId = note.folderId ?? null;
    if (matches(title)) {
      ranked.push({
        hit: {
          kind: "note",
          id: note.id,
          title,
          folderId,
          matchKind: "note-title",
          nodeId: null,
          snippet: title,
        },
        rank: RANK["note-title"],
        updatedAt: note.updatedAt,
      });
      continue;
    }
    if (matches(note.content)) {
      ranked.push({
        hit: {
          kind: "note",
          id: note.id,
          title,
          folderId,
          matchKind: "note-content",
          nodeId: null,
          snippet: buildSnippet(note.content, query),
        },
        rank: RANK["note-content"],
        updatedAt: note.updatedAt,
      });
    }
  }

  return ranked
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        b.updatedAt - a.updatedAt ||
        a.hit.title.localeCompare(b.hit.title, "ru", { sensitivity: "base" }),
    )
    .slice(0, cap)
    .map((entry) => entry.hit);
}
