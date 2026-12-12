import {
  type DiagramDocument,
  type DiagramSummary,
  diagramDocumentSchema,
  diagramSummarySchema,
  summarizeDiagram,
} from "./types.ts";

/** The slice of `bb.storage.kv` storage needs; keeps it testable in isolation. */
export interface KvLike {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

const INDEX_KEY = "diagrams:index";
const DIAGRAM_PREFIX = "diagram:";
/** 256KB per kv value is the host limit; the index stays far below it. */
const MAX_INDEX_ENTRIES = 500;

/**
 * Per-`kv` mutation queue. `diagrams:index` is a read-modify-write row, so two
 * concurrent saves would otherwise drop one diagram from the list forever.
 */
const indexQueues = new WeakMap<KvLike, Promise<void>>();

function withIndexLock<T>(kv: KvLike, task: () => Promise<T>): Promise<T> {
  const previous = indexQueues.get(kv) ?? Promise.resolve();
  const run = previous.then(task, task);
  indexQueues.set(
    kv,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export function diagramKey(id: string): string {
  return `${DIAGRAM_PREFIX}${id}`;
}

interface IndexState {
  summaries: DiagramSummary[];
  /** `false` when the index is missing, not an array, or has unreadable rows. */
  valid: boolean;
}

async function readIndexState(kv: KvLike): Promise<IndexState> {
  const raw = await kv.get<unknown>(INDEX_KEY);
  if (!Array.isArray(raw)) return { summaries: [], valid: false };
  const summaries: DiagramSummary[] = [];
  for (const entry of raw) {
    const parsed = diagramSummarySchema.safeParse(entry);
    if (!parsed.success) return { summaries: [], valid: false };
    summaries.push(parsed.data);
  }
  return { summaries, valid: true };
}

async function writeIndex(
  kv: KvLike,
  summaries: DiagramSummary[],
): Promise<void> {
  const trimmed = [...summaries]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_INDEX_ENTRIES);
  await kv.set(INDEX_KEY, trimmed);
}

/** Rebuilds the index from the `diagram:` keys when it is missing or stale. */
async function rebuildIndex(kv: KvLike): Promise<DiagramSummary[]> {
  const keys = await kv.list(DIAGRAM_PREFIX);
  const summaries: DiagramSummary[] = [];
  for (const key of keys) {
    const raw = await kv.get<unknown>(key);
    const parsed = diagramDocumentSchema.safeParse(raw);
    if (parsed.success) summaries.push(summarizeDiagram(parsed.data));
  }
  await writeIndex(kv, summaries);
  return summaries;
}

/**
 * Index rows to merge into. A missing or corrupted index is rebuilt from the
 * stored documents first, so a single save can never hide every older diagram.
 * Call only while holding {@link withIndexLock}.
 */
async function indexForMutation(kv: KvLike): Promise<DiagramSummary[]> {
  const state = await readIndexState(kv);
  return state.valid ? state.summaries : rebuildIndex(kv);
}

export async function listDiagrams(kv: KvLike): Promise<DiagramSummary[]> {
  const state = await readIndexState(kv);
  if (state.valid) return state.summaries;
  return withIndexLock(kv, () => indexForMutation(kv));
}

export async function getDiagram(
  kv: KvLike,
  id: string,
): Promise<DiagramDocument | null> {
  const raw = await kv.get<unknown>(diagramKey(id));
  const parsed = diagramDocumentSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function saveDiagram(
  kv: KvLike,
  diagram: DiagramDocument,
): Promise<DiagramDocument> {
  const parsed = diagramDocumentSchema.parse(diagram);

  // The document write shares the lock with the index update: otherwise a
  // concurrent delete could remove the index entry after we added it while
  // our document write lands later, leaving a ghost entry.
  return withIndexLock(kv, async () => {
    await kv.set(diagramKey(parsed.id), parsed);
    const summary = summarizeDiagram(parsed);
    const index = await indexForMutation(kv);
    const next = index.filter((entry) => entry.id !== parsed.id);
    next.push(summary);
    await writeIndex(kv, next);
    return parsed;
  });
}

/**
 * Deletes the stored document even when its JSON is corrupted (so the UI can
 * still clean up a broken row) and always drops its stale index entry.
 */
export async function deleteDiagram(
  kv: KvLike,
  id: string,
): Promise<boolean> {
  const key = diagramKey(id);
  return withIndexLock(kv, async () => {
    const raw = await kv.get<unknown>(key);
    const docExisted = raw !== undefined;
    if (docExisted) await kv.delete(key);

    const index = await indexForMutation(kv);
    const hadEntry = index.some((entry) => entry.id === id);
    if (hadEntry) {
      await writeIndex(
        kv,
        index.filter((entry) => entry.id !== id),
      );
    }
    return docExisted || hadEntry;
  });
}
