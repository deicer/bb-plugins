import {
  type DiagramDocument,
  type DiagramFolder,
  type DiagramSummary,
  diagramDocumentSchema,
  diagramFolderSchema,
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
const FOLDERS_KEY = "diagrams:folders";
const DIAGRAM_PREFIX = "diagram:";
const MAX_FOLDER_NAME = 120;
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

function newFolderId(): string {
  return `folder_${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function normalizeFolderName(value: string): string {
  const name = value.trim();
  if (name === "") throw new Error("Название папки не может быть пустым");
  if (name.length > MAX_FOLDER_NAME) {
    throw new Error(`Название папки длиннее ${MAX_FOLDER_NAME} символов`);
  }
  return name;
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

async function readFolders(kv: KvLike): Promise<DiagramFolder[]> {
  const raw = await kv.get<unknown>(FOLDERS_KEY);
  if (!Array.isArray(raw)) return [];
  const folders: DiagramFolder[] = [];
  for (const entry of raw) {
    const parsed = diagramFolderSchema.safeParse(entry);
    if (parsed.success) folders.push(parsed.data);
  }
  return folders.sort((a, b) =>
    a.name.localeCompare(b.name, "ru", { sensitivity: "base" }),
  );
}

async function writeFolders(
  kv: KvLike,
  folders: DiagramFolder[],
): Promise<void> {
  await kv.set(FOLDERS_KEY, folders);
}

export async function listFolders(kv: KvLike): Promise<DiagramFolder[]> {
  return readFolders(kv);
}

export async function createFolder(
  kv: KvLike,
  name: string,
): Promise<DiagramFolder> {
  const normalized = normalizeFolderName(name);
  return withIndexLock(kv, async () => {
    const folders = await readFolders(kv);
    const now = Date.now();
    const folder: DiagramFolder = {
      id: newFolderId(),
      name: normalized,
      createdAt: now,
      updatedAt: now,
    };
    await writeFolders(kv, [...folders, folder]);
    return folder;
  });
}

export async function renameFolder(
  kv: KvLike,
  id: string,
  name: string,
): Promise<DiagramFolder | null> {
  const normalized = normalizeFolderName(name);
  return withIndexLock(kv, async () => {
    const folders = await readFolders(kv);
    const existing = folders.find((folder) => folder.id === id);
    if (existing === undefined) return null;
    const updated: DiagramFolder = {
      ...existing,
      name: normalized,
      updatedAt: Date.now(),
    };
    await writeFolders(
      kv,
      folders.map((folder) => (folder.id === id ? updated : folder)),
    );
    return updated;
  });
}

/**
 * Removes a folder and moves its diagrams to the root. Diagrams are never
 * deleted; corrupted documents are skipped instead of aborting the cleanup.
 */
export async function deleteFolder(kv: KvLike, id: string): Promise<boolean> {
  return withIndexLock(kv, async () => {
    const folders = await readFolders(kv);
    if (!folders.some((folder) => folder.id === id)) return false;
    await writeFolders(
      kv,
      folders.filter((folder) => folder.id !== id),
    );

    const keys = await kv.list(DIAGRAM_PREFIX);
    for (const key of keys) {
      const raw = await kv.get<unknown>(key);
      const parsed = diagramDocumentSchema.safeParse(raw);
      if (!parsed.success || parsed.data.folderId !== id) continue;
      await kv.set(key, {
        ...parsed.data,
        folderId: null,
        updatedAt: Date.now(),
      });
    }
    // Rebuilding from the documents is the safest way to refresh folderId in
    // the index without trusting a possibly stale/corrupted index row.
    await rebuildIndex(kv);
    return true;
  });
}

export async function moveDiagramToFolder(
  kv: KvLike,
  diagramId: string,
  folderId: string | null,
): Promise<DiagramDocument | null> {
  return withIndexLock(kv, async () => {
    if (folderId !== null) {
      const folders = await readFolders(kv);
      if (!folders.some((folder) => folder.id === folderId)) {
        throw new Error("Папка не найдена");
      }
    }
    const key = diagramKey(diagramId);
    const raw = await kv.get<unknown>(key);
    const parsed = diagramDocumentSchema.safeParse(raw);
    if (!parsed.success) return null;

    const updated: DiagramDocument = {
      ...parsed.data,
      folderId,
      updatedAt: Date.now(),
    };
    await kv.set(key, updated);
    const index = await indexForMutation(kv);
    const next = index.filter((entry) => entry.id !== updated.id);
    next.push(summarizeDiagram(updated));
    await writeIndex(kv, next);
    return updated;
  });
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
    let document = parsed;
    if (document.folderId !== null) {
      const folders = await readFolders(kv);
      if (!folders.some((folder) => folder.id === document.folderId)) {
        // The folder was deleted while this save was in flight.
        document = { ...document, folderId: null };
      }
    }
    await kv.set(diagramKey(document.id), document);
    const summary = summarizeDiagram(document);
    const index = await indexForMutation(kv);
    const next = index.filter((entry) => entry.id !== document.id);
    next.push(summary);
    await writeIndex(kv, next);
    return document;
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
