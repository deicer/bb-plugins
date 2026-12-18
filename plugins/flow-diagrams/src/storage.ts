import {
  ASSET_NAME_RE,
  MAX_ASSET_BYTES,
  bytesToBase64,
  decodeImageBase64,
  detectImageMime,
  EXTENSION_FOR_MIME,
  isAllowedImageMime,
  validateAssetName,
  type AllowedImageMime,
} from "./assets.ts";
import {
  type DiagramDocument,
  type DiagramFolder,
  type DiagramSummary,
  type NoteDocument,
  type NoteSummary,
  diagramDocumentSchema,
  diagramFolderSchema,
  diagramSummarySchema,
  noteDocumentSchema,
  noteSummarySchema,
  summarizeDiagram,
  summarizeNote,
} from "./types.ts";

/** The slice of `bb.storage.kv` storage needs; keeps it testable in isolation. */
export interface KvLike {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

const INDEX_KEY = "diagrams:index";
const ASSET_PREFIX = "asset:";
const ASSET_CHUNK_MARKER = ":chunk:";
/**
 * Host limit is 256 KB per KV value (JSON-encoded), so a 5 MB image can never
 * fit into one key: the base64 payload is split into 180 000-char chunks and
 * `asset:<name>` holds only a tiny manifest. 180 000 chars ≈ 180 KB of JSON.
 */
export const KV_ASSET_CHUNK_CHARS = 180_000;
/** Base64 characters a 5 MB image needs; used to bound a manifest's chunks. */
const MAX_ENCODED_ASSET_CHARS = Math.ceil(MAX_ASSET_BYTES / 3) * 4;
const NOTES_INDEX_KEY = "diagrams:notes-index";
const FOLDERS_KEY = "diagrams:folders";
const NOTE_PREFIX = "note:";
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

export function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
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
  parentId: string | null = null,
): Promise<DiagramFolder> {
  const normalized = normalizeFolderName(name);
  return withIndexLock(kv, async () => {
    const folders = await readFolders(kv);
    if (parentId !== null) {
      const parent = folders.find((folder) => folder.id === parentId);
      if (parent === undefined) throw new Error("Папка не найдена");
      if (parent.parentId !== null) {
        throw new Error("Максимум 2 уровня вложенности папок");
      }
    }
    const now = Date.now();
    const folder: DiagramFolder = {
      id: newFolderId(),
      name: normalized,
      parentId,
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
    const folder = folders.find((entry) => entry.id === id);
    if (folder === undefined) return false;

    // Deleting a Level-2 folder moves its items up to the parent Level-1
    // folder; deleting a Level-1 folder promotes its children to the root and
    // moves its own direct items to the root.
    const targetFolderId = folder.parentId ?? null;
    const remaining = folders
      .filter((entry) => entry.id !== id)
      .map((entry) =>
        entry.parentId === id ? { ...entry, parentId: null } : entry,
      );
    await writeFolders(kv, remaining);

    for (const key of await kv.list(DIAGRAM_PREFIX)) {
      const raw = await kv.get<unknown>(key);
      const parsed = diagramDocumentSchema.safeParse(raw);
      if (!parsed.success || parsed.data.folderId !== id) continue;
      await kv.set(key, {
        ...parsed.data,
        folderId: targetFolderId,
        updatedAt: Date.now(),
      });
    }
    for (const key of await kv.list(NOTE_PREFIX)) {
      const raw = await kv.get<unknown>(key);
      const parsed = noteDocumentSchema.safeParse(raw);
      if (!parsed.success || parsed.data.folderId !== id) continue;
      await kv.set(key, {
        ...parsed.data,
        folderId: targetFolderId,
        updatedAt: Date.now(),
      });
    }

    // Rebuilding from the documents is the safest way to refresh folderId in
    // the index without trusting a possibly stale/corrupted index row.
    await rebuildIndex(kv);
    await rebuildNotesIndex(kv);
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

async function readNotesIndexState(kv: KvLike): Promise<{
  summaries: NoteSummary[];
  valid: boolean;
}> {
  const raw = await kv.get<unknown>(NOTES_INDEX_KEY);
  if (!Array.isArray(raw)) return { summaries: [], valid: false };
  const summaries: NoteSummary[] = [];
  for (const entry of raw) {
    const parsed = noteSummarySchema.safeParse(entry);
    if (!parsed.success) return { summaries: [], valid: false };
    summaries.push(parsed.data);
  }
  return { summaries, valid: true };
}

async function writeNotesIndex(
  kv: KvLike,
  summaries: NoteSummary[],
): Promise<void> {
  const trimmed = [...summaries]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_INDEX_ENTRIES);
  await kv.set(NOTES_INDEX_KEY, trimmed);
}

async function rebuildNotesIndex(kv: KvLike): Promise<NoteSummary[]> {
  const keys = await kv.list(NOTE_PREFIX);
  const summaries: NoteSummary[] = [];
  for (const key of keys) {
    const raw = await kv.get<unknown>(key);
    const parsed = noteDocumentSchema.safeParse(raw);
    if (parsed.success) summaries.push(summarizeNote(parsed.data));
  }
  await writeNotesIndex(kv, summaries);
  return summaries;
}

async function notesIndexForMutation(kv: KvLike): Promise<NoteSummary[]> {
  const state = await readNotesIndexState(kv);
  return state.valid ? state.summaries : rebuildNotesIndex(kv);
}

export async function listNotes(kv: KvLike): Promise<NoteSummary[]> {
  const state = await readNotesIndexState(kv);
  if (state.valid) return state.summaries;
  return withIndexLock(kv, () => notesIndexForMutation(kv));
}

export async function getNote(
  kv: KvLike,
  id: string,
): Promise<NoteDocument | null> {
  const raw = await kv.get<unknown>(noteKey(id));
  const parsed = noteDocumentSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function saveNote(
  kv: KvLike,
  note: NoteDocument,
): Promise<NoteDocument> {
  const parsed = noteDocumentSchema.parse(note);
  return withIndexLock(kv, async () => {
    let document = parsed;
    if (document.folderId !== null) {
      const folders = await readFolders(kv);
      if (!folders.some((folder) => folder.id === document.folderId)) {
        document = { ...document, folderId: null };
      }
    }
    await kv.set(noteKey(document.id), document);
    const index = await notesIndexForMutation(kv);
    const next = index.filter((entry) => entry.id !== document.id);
    next.push(summarizeNote(document));
    await writeNotesIndex(kv, next);
    return document;
  });
}

export async function deleteNote(kv: KvLike, id: string): Promise<boolean> {
  return withIndexLock(kv, async () => {
    const raw = await kv.get<unknown>(noteKey(id));
    const existed = raw !== undefined;
    if (existed) await kv.delete(noteKey(id));
    const index = await notesIndexForMutation(kv);
    const hadEntry = index.some((entry) => entry.id === id);
    if (hadEntry) {
      await writeNotesIndex(
        kv,
        index.filter((entry) => entry.id !== id),
      );
    }
    return existed || hadEntry;
  });
}

export async function moveNoteToFolder(
  kv: KvLike,
  id: string,
  folderId: string | null,
): Promise<NoteDocument | null> {
  return withIndexLock(kv, async () => {
    if (folderId !== null) {
      const folders = await readFolders(kv);
      if (!folders.some((folder) => folder.id === folderId)) {
        throw new Error("Папка не найдена");
      }
    }
    const raw = await kv.get<unknown>(noteKey(id));
    const parsed = noteDocumentSchema.safeParse(raw);
    if (!parsed.success) return null;
    const updated: NoteDocument = {
      ...parsed.data,
      folderId,
      updatedAt: Date.now(),
    };
    await kv.set(noteKey(id), updated);
    const index = await notesIndexForMutation(kv);
    const next = index.filter((entry) => entry.id !== id);
    next.push(summarizeNote(updated));
    await writeNotesIndex(kv, next);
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

function manifestChunkKey(name: string, index: number): string {
  return `${ASSET_PREFIX}${name}${ASSET_CHUNK_MARKER}${index}`;
}

interface AssetRow {
  mime?: unknown;
  dataBase64?: unknown;
  chunks?: unknown;
  bytes?: unknown;
}

/**
 * Every stored image name, read from the real `asset:` keys.
 *
 * The listing is a direct scan instead of a capped index row: an index could
 * silently drop older names (and `migrateStore` with it), while `kv.list` is
 * exact and self-healing by construction.
 */
export async function listAssets(kv: KvLike): Promise<string[]> {
  const keys = await kv.list(ASSET_PREFIX);
  const names = new Set<string>();
  for (const key of keys) {
    // Chunk keys belong to a manifest and are never listed on their own.
    if (key.includes(ASSET_CHUNK_MARKER)) continue;
    const name = key.slice(ASSET_PREFIX.length);
    if (ASSET_NAME_RE.test(name)) names.add(name);
  }
  return [...names].sort((a, b) => a.localeCompare(b, "en"));
}

/** Chunks already stored for a name, so a rewrite never leaves orphans. */
async function previousChunkCount(kv: KvLike, name: string): Promise<number> {
  const raw = await kv.get<unknown>(`${ASSET_PREFIX}${name}`);
  if (typeof raw !== "object" || raw === null) return 0;
  const chunks = (raw as AssetRow).chunks;
  return typeof chunks === "number" && Number.isInteger(chunks) && chunks > 0
    ? chunks
    : 0;
}

/**
 * Stores one validated image. A single KV value cannot exceed 256 KB, so the
 * base64 payload is chunked and `asset:<name>` keeps `{ mime, chunks, bytes }`.
 * An explicit `fileName` is reused verbatim, so Markdown links survive a
 * KV→disk→KV migration.
 */
export async function saveAsset(
  kv: KvLike,
  bytes: Uint8Array,
  mime: AllowedImageMime,
  fileName?: string,
): Promise<{ fileName: string; mime: AllowedImageMime; bytes: number }> {
  if (bytes.length === 0) throw new Error("Пустой файл изображения");
  if (bytes.length > MAX_ASSET_BYTES) throw new Error("Файл больше 5 МБ");
  const detected = detectImageMime(bytes);
  if (detected === null) {
    throw new Error("Это не PNG, JPEG, WebP или GIF: такие файлы хранить нельзя");
  }
  if (detected !== mime) {
    throw new Error("Формат изображения не совпадает с содержимым");
  }
  const name =
    fileName === undefined
      ? `img_${Date.now().toString(36)}_${Math.random()
          .toString(36)
          .slice(2, 8)}.${EXTENSION_FOR_MIME[detected]}`
      : validateAssetName(fileName);

  const dataBase64 = bytesToBase64(bytes);
  const chunks: string[] = [];
  for (let index = 0; index < dataBase64.length; index += KV_ASSET_CHUNK_CHARS) {
    chunks.push(dataBase64.slice(index, index + KV_ASSET_CHUNK_CHARS));
  }

  return withIndexLock(kv, async () => {
    const stale = await previousChunkCount(kv, name);
    const written: number[] = [];
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        await kv.set(manifestChunkKey(name, index), chunks[index]);
        written.push(index);
      }
      await kv.set(`${ASSET_PREFIX}${name}`, {
        mime: detected,
        chunks: chunks.length,
        bytes: bytes.length,
      });
    } catch (error) {
      // A half-written asset must never look readable: drop every chunk.
      for (const index of written) {
        await kv.delete(manifestChunkKey(name, index)).catch(() => undefined);
      }
      await kv.delete(`${ASSET_PREFIX}${name}`).catch(() => undefined);
      throw error;
    }
    // An overwrite with fewer chunks must not leave stale payload keys behind.
    for (let index = chunks.length; index < stale; index += 1) {
      await kv.delete(manifestChunkKey(name, index)).catch(() => undefined);
    }
    return { fileName: name, mime: detected, bytes: bytes.length };
  });
}

export async function readAsset(
  kv: KvLike,
  fileName: string,
): Promise<{ dataBase64: string; mime: AllowedImageMime } | null> {
  const name = validateAssetName(fileName);
  const raw = await kv.get<unknown>(`${ASSET_PREFIX}${name}`);
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as AssetRow;

  // Rows written before chunking keep working: a single `dataBase64` string.
  if (typeof row.dataBase64 === "string") {
    const legacy = validateStoredBase64(row.dataBase64, row.mime);
    return legacy;
  }

  if (!isAllowedImageMime(row.mime)) return null;
  const chunks = row.chunks;
  if (
    typeof chunks !== "number" ||
    !Number.isInteger(chunks) ||
    chunks < 1 ||
    chunks * KV_ASSET_CHUNK_CHARS > MAX_ENCODED_ASSET_CHARS + KV_ASSET_CHUNK_CHARS
  ) {
    return null;
  }
  const parts: string[] = [];
  for (let index = 0; index < chunks; index += 1) {
    const chunk = await kv.get<unknown>(manifestChunkKey(name, index));
    if (typeof chunk !== "string") return null;
    parts.push(chunk);
  }
  return validateStoredBase64(parts.join(""), row.mime);
}

/**
 * Decodes a stored payload and re-verifies its magic bytes, so a corrupted or
 * oversized row never reaches the renderer.
 */
function validateStoredBase64(
  dataBase64: string,
  mime: unknown,
): { dataBase64: string; mime: AllowedImageMime } | null {
  if (!isAllowedImageMime(mime)) return null;
  const decoded = (() => {
    try {
      return decodeImageBase64(dataBase64);
    } catch {
      return null;
    }
  })();
  if (decoded === null || decoded.mime !== mime) return null;
  return { dataBase64, mime };
}
