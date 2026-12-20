import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  ASSET_NAME_RE,
  EXTENSION_FOR_MIME,
  MAX_ASSET_BYTES,
  bytesToBase64,
  detectImageMime,
  rewriteRelativeAssetPaths,
  validateAssetName,
  type AllowedImageMime,
} from "./assets.ts";
import {
  MAX_NOTES_LENGTH,
  type DiagramDocument,
  type DiagramFolder,
  type DiagramSummary,
  type NoteDocument,
  type NoteSummary,
  diagramDocumentSchema,
  summarizeDiagram,
  summarizeNote,
} from "./types.ts";

const META_FILE = ".flow-diagrams-meta.json";
/** Real image files live in one hidden sibling folder so `.md` stays portable. */
const ASSETS_DIR = ".assets";
const DIAGRAM_EXT = ".flow.json";
const NOTE_EXT = ".md";
const MAX_NAME = 100;
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u;

interface FsFolderMeta {
  id: string;
  name: string;
  /** Posix-style relative directory: `"Work"` or `"Work/Backend"`. */
  relDir: string;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface FsNoteMeta {
  id: string;
  relPath: string;
  title: string;
  folderId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface FsMeta {
  version: 1;
  folders: FsFolderMeta[];
  notes: FsNoteMeta[];
}

interface ScanDiagram {
  dir: string;
  relDir: string;
  stem: string;
  doc: DiagramDocument;
  companion: string | null;
}

interface Scan {
  diagrams: ScanDiagram[];
  noteFiles: Array<{ dir: string; relDir: string; fileName: string; relPath: string }>;
}

/** Per-root mutation queues: concurrent saves never interleave renames. */
const rootLocks = new Map<string, Promise<void>>();

function withRootLock<T>(root: string, task: () => Promise<T>): Promise<T> {
  const previous = rootLocks.get(root) ?? Promise.resolve();
  const run = previous.then(task, task);
  rootLocks.set(
    root,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export function resolveStoragePath(raw: string): string {
  const value = raw.trim();
  if (value === "") throw new Error("Путь не задан");
  if (value.includes("\0")) throw new Error("Путь содержит NUL-символ");
  const expanded =
    value === "~"
      ? homedir()
      : value.startsWith("~/") || value.startsWith("~\\")
        ? path.join(homedir(), value.slice(2))
        : value;
  if (!path.isAbsolute(expanded)) {
    throw new Error("Нужен абсолютный путь или путь, начинающийся с ~/");
  }
  const resolved = path.resolve(expanded);
  if (resolved === path.parse(resolved).root) {
    throw new Error("Нельзя использовать корень файловой системы");
  }
  return resolved;
}

export function isPathInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function sanitizeFsName(raw: string, fallback = "item"): string {
  let name = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_NAME)
    // Strip dots and spaces together AFTER truncation: replacing `/` with a
    // space can leave `"../../x"` as `".. .. x"`, which must not become a
    // hidden dotfile (`. foo`) either.
    .replace(/^[. ]+/u, "")
    .replace(/[. ]+$/u, "");
  if (name === "" || WINDOWS_RESERVED.test(name.toUpperCase())) {
    name = fallback;
  }
  return name;
}

/**
 * Deterministic id for an external path. Non-ASCII names (`Архитектура.md`,
 * `Работа/Бэкенд`) must never collapse into the same id, so hash the whole
 * relative path instead of stripping non-ASCII characters.
 */
function hashedId(prefix: "note" | "folder", value: string): string {
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 16);
  return `${prefix}_${digest}`;
}

function noteIdForRelPath(relPath: string): string {
  return hashedId("note", relPath);
}

function folderIdForRelDir(relDir: string): string {
  return hashedId("folder", relDir);
}

function dirForRelDir(root: string, relDir: string): string {
  return relDir === "" ? root : path.join(root, ...relDir.split("/"));
}

async function ensureRoot(root: string): Promise<void> {
  await fs.mkdir(root, { recursive: true });
}

async function assertInsideRoot(root: string, target: string): Promise<void> {
  if (!isPathInsideRoot(root, target)) {
    throw new Error("Путь выходит за пределы папки хранения");
  }
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const existing = await fs.realpath(target).catch(() => null);
  const probe =
    existing ?? (await fs.realpath(path.dirname(target)).catch(() => null));
  if (probe !== null && !isPathInsideRoot(realRoot, probe)) {
    throw new Error("Символическая ссылка выходит за пределы папки хранения");
  }
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  const temp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(temp, content, { mode: 0o644 });
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function emptyMeta(): FsMeta {
  return { version: 1, folders: [], notes: [] };
}

async function readMeta(root: string): Promise<FsMeta> {
  const raw = await readJson<Partial<FsMeta>>(path.join(root, META_FILE));
  if (raw === null || !Array.isArray(raw.folders) || !Array.isArray(raw.notes)) {
    return emptyMeta();
  }
  const folders: FsFolderMeta[] = [];
  for (const entry of raw.folders) {
    if (
      typeof entry?.id === "string" &&
      typeof entry.name === "string" &&
      typeof entry.relDir === "string"
    ) {
      folders.push({
        id: entry.id,
        name: entry.name,
        relDir: entry.relDir,
        parentId: entry.parentId ?? null,
        createdAt: Number(entry.createdAt) || 0,
        updatedAt: Number(entry.updatedAt) || 0,
      });
    }
  }
  const notes: FsNoteMeta[] = [];
  for (const entry of raw.notes) {
    if (
      typeof entry?.id === "string" &&
      typeof entry.relPath === "string" &&
      typeof entry.title === "string"
    ) {
      notes.push({
        id: entry.id,
        relPath: entry.relPath,
        title: entry.title,
        folderId: entry.folderId ?? null,
        createdAt: Number(entry.createdAt) || 0,
        updatedAt: Number(entry.updatedAt) || 0,
      });
    }
  }
  return { version: 1, folders, notes };
}

async function writeMeta(root: string, meta: FsMeta): Promise<void> {
  await writeAtomic(path.join(root, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
}

async function listDirNames(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "ru", { sensitivity: "base" }));
}

async function scanDirectory(
  root: string,
  dir: string,
  relDir: string,
): Promise<{
  diagrams: ScanDiagram[];
  notes: Array<{ dir: string; relDir: string; fileName: string; relPath: string }>;
}> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = entries.filter(
    (entry) => entry.isFile() && !entry.name.startsWith("."),
  );
  // Resolve names case-insensitively: `mixed.flow.json` + `Mixed.md` is one
  // companion pair, never a diagram plus a duplicate standalone note.
  const fileByLowerName = new Map(
    files.map((entry) => [entry.name.toLowerCase(), entry.name]),
  );
  const stems = new Set(
    files
      .filter((entry) => entry.name.toLowerCase().endsWith(DIAGRAM_EXT))
      .map((entry) =>
        entry.name.slice(0, -DIAGRAM_EXT.length).toLowerCase(),
      ),
  );
  const diagrams: ScanDiagram[] = [];
  const notes: Array<{
    dir: string;
    relDir: string;
    fileName: string;
    relPath: string;
  }> = [];

  for (const file of files) {
    const filePath = path.join(dir, file.name);
    try {
      await assertInsideRoot(root, filePath);
    } catch {
      continue;
    }
    if (file.name.toLowerCase().endsWith(DIAGRAM_EXT)) {
      const stem = file.name.slice(0, -DIAGRAM_EXT.length);
      const lowerStem = stem.toLowerCase();
      const raw = await readJson<unknown>(filePath);
      const parsed = diagramDocumentSchema.safeParse(raw);
      if (!parsed.success) continue;
      const companionName = fileByLowerName.get(
        `${lowerStem}${NOTE_EXT}`,
      );
      const companionPath =
        companionName === undefined ? null : path.join(dir, companionName);
      const companion =
        stems.has(lowerStem) &&
        companionPath !== null &&
        (await fs.stat(companionPath).catch(() => null))?.isFile() === true
          ? companionPath
          : null;
      diagrams.push({ dir, relDir, stem, doc: parsed.data, companion });
      continue;
    }
    if (file.name.toLowerCase().endsWith(NOTE_EXT)) {
      const stem = file.name.slice(0, -NOTE_EXT.length).toLowerCase();
      if (stems.has(stem)) continue; // companion, not a standalone note
      notes.push({
        dir,
        relDir,
        fileName: file.name,
        relPath: relDir === "" ? file.name : `${relDir}/${file.name}`,
      });
    }
  }
  return { diagrams, notes };
}

/**
 * Scans the two-level layout and keeps meta in sync: real subdirectories become
 * folders, external `.md` files become notes, vanished files drop meta rows.
 */
async function reconcile(root: string): Promise<{ meta: FsMeta; scan: Scan }> {
  await ensureRoot(root);
  const meta = await readMeta(root);
  const byRelDir = new Map(meta.folders.map((entry) => [entry.relDir, entry]));
  const levelOne = await listDirNames(root);
  const relDirs: string[] = [...levelOne];

  const folders: FsFolderMeta[] = [];
  for (const dirName of levelOne) {
    const relDir = dirName;
    const stats = await fs.stat(path.join(root, dirName)).catch(() => null);
    const existing = byRelDir.get(relDir);
    const folder: FsFolderMeta =
      existing ?? {
        id: folderIdForRelDir(relDir),
        name: dirName,
        relDir,
        parentId: null,
        createdAt: Math.round(stats?.birthtimeMs ?? Date.now()),
        updatedAt: Math.round(stats?.mtimeMs ?? Date.now()),
      };
    folders.push({ ...folder, parentId: null });

    for (const childName of await listDirNames(path.join(root, dirName))) {
      const childRel = `${dirName}/${childName}`;
      relDirs.push(childRel);
      const childExisting = byRelDir.get(childRel);
      const childStats = await fs
        .stat(path.join(root, dirName, childName))
        .catch(() => null);
      folders.push(
        childExisting === undefined
          ? {
              id: folderIdForRelDir(childRel),
              name: childName,
              relDir: childRel,
              parentId: folder.id,
              createdAt: Math.round(childStats?.birthtimeMs ?? Date.now()),
              updatedAt: Math.round(childStats?.mtimeMs ?? Date.now()),
            }
          : { ...childExisting, parentId: folder.id },
      );
    }
  }
  meta.folders = folders;

  const diagrams: ScanDiagram[] = [];
  const noteFiles: Scan["noteFiles"] = [];
  for (const relDir of ["", ...relDirs]) {
    const result = await scanDirectory(root, dirForRelDir(root, relDir), relDir);
    diagrams.push(...result.diagrams);
    noteFiles.push(...result.notes);
  }

  const folderByRelDir = new Map(folders.map((entry) => [entry.relDir, entry]));
  const noteMetaByPath = new Map(meta.notes.map((entry) => [entry.relPath, entry]));
  const notes: FsNoteMeta[] = [];
  for (const file of noteFiles) {
    const fullPath = path.join(file.dir, file.fileName);
    const stats = await fs.stat(fullPath).catch(() => null);
    const previous = noteMetaByPath.get(file.relPath);
    const folder = folderByRelDir.get(file.relDir);
    notes.push(
      previous ?? {
        id: noteIdForRelPath(file.relPath),
        relPath: file.relPath,
        title: file.fileName.slice(0, -NOTE_EXT.length),
        folderId: folder?.id ?? null,
        createdAt: Math.round(stats?.birthtimeMs ?? Date.now()),
        updatedAt: Math.round(stats?.mtimeMs ?? Date.now()),
      },
    );
  }
  meta.notes = notes;

  return { meta, scan: { diagrams, noteFiles } };
}

/** Folder depth in the two-level layout drives the `.assets/` prefix. */
function folderDepth(folder: FsFolderMeta | null): 0 | 1 | 2 {
  if (folder === null) return 0;
  return folder.relDir.split("/").length >= 2 ? 2 : 1;
}

function folderById(meta: FsMeta, id: string | null): FsFolderMeta | null {
  if (id === null) return null;
  return meta.folders.find((folder) => folder.id === id) ?? null;
}

function folderByRelDir(meta: FsMeta, relDir: string): FsFolderMeta | null {
  return meta.folders.find((folder) => folder.relDir === relDir) ?? null;
}

function dirForFolder(root: string, folder: FsFolderMeta | null): string {
  return dirForRelDir(root, folder?.relDir ?? "");
}

async function takenNames(
  dir: string,
  excludeFile?: string,
  excludeDir?: string,
): Promise<Set<string>> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const names = new Set<string>();
  const excludedFile = excludeFile?.toLowerCase();
  const excludedDir = excludeDir?.toLowerCase();
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    // macOS APFS and Windows are case-insensitive: compare folded names so
    // `Notes` never overwrites `notes.md` and `Work` never crashes on `work`.
    const folded = entry.name.toLowerCase();
    if (entry.isDirectory()) {
      if (folded !== excludedDir) names.add(folded);
      continue;
    }
    if (!entry.isFile()) continue;
    if (folded === excludedFile) continue;
    names.add(folded);
    // Stems are reserved against BOTH artifact kinds so a diagram can never
    // overwrite a standalone `.md` (and vice versa); extensions are folded too.
    if (folded.endsWith(DIAGRAM_EXT)) {
      names.add(entry.name.slice(0, -DIAGRAM_EXT.length).toLowerCase());
    } else if (folded.endsWith(NOTE_EXT)) {
      names.add(entry.name.slice(0, -NOTE_EXT.length).toLowerCase());
    }
  }
  return names;
}

async function uniqueStem(
  dir: string,
  desired: string,
  exclude?: { fileName?: string; stem?: string; dirName?: string },
): Promise<string> {
  const taken = await takenNames(dir, exclude?.fileName, exclude?.dirName);
  if (exclude?.stem !== undefined) taken.delete(exclude.stem.toLowerCase());
  if (!taken.has(desired.toLowerCase())) return desired;
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${desired}-${index}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${desired}-${Date.now().toString(36)}`;
}

async function moveFile(source: string, target: string): Promise<void> {
  if (path.resolve(source) === path.resolve(target)) return;
  await fs.rename(source, target);
}


async function writeAssetFileAtomic(
  dirPath: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const temp = path.join(
    dirPath,
    `.${fileName}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(temp, bytes, { mode: 0o644 });
    await fs.rename(temp, path.join(dirPath, fileName));
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function listAssetFiles(dirPath: string): Promise<string[]> {
  const entries = await fs
    .readdir(dirPath, { withFileTypes: true })
    .catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && ASSET_NAME_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "en"));
}

const MAX_NOTE_CONTENT = 500_000;

async function readNoteContent(root: string, filePath: string): Promise<string> {
  await assertInsideRoot(root, filePath);
  const stats = await fs.stat(filePath).catch(() => null);
  if (stats === null || !stats.isFile()) return "";
  // Bound memory for huge external files: read only enough bytes for the
  // character limit (UTF-8 uses at most 4 bytes per code point).
  if (stats.size > MAX_NOTE_CONTENT * 4) {
    const handle = await fs.open(filePath, "r").catch(() => null);
    if (handle === null) return "";
    try {
      const buffer = Buffer.alloc(MAX_NOTE_CONTENT * 4);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString("utf8").slice(0, MAX_NOTE_CONTENT);
    } finally {
      await handle.close();
    }
  }
  const text = await fs.readFile(filePath, "utf8").catch(() => "");
  return text.slice(0, MAX_NOTE_CONTENT);
}

/**
 * Moves a diagram file, rewrites its internal `folderId` (N2) and re-points its
 * relative `.assets/…` image links at the new folder depth.
 */
async function moveDiagramFile(
  target: string,
  folderId: string | null,
  source: string,
  depth: 0 | 1 | 2,
): Promise<void> {
  const raw = await readJson<unknown>(source);
  const parsed = diagramDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    await moveFile(source, target);
    return;
  }
  await writeAtomic(
    target,
    `${JSON.stringify(
      {
        ...parsed.data,
        folderId,
        notes: rewriteRelativeAssetPaths(parsed.data.notes ?? "", depth),
      },
      null,
      2,
    )}\n`,
  );
  await fs.unlink(source).catch(() => undefined);
}

/** Moves a standalone `.md` and re-points its relative image links. */
async function moveNoteFile(
  target: string,
  source: string,
  depth: 0 | 1 | 2,
): Promise<void> {
  // A read failure must abort the move instead of writing an empty file over
  // the user's note.
  const text = await fs.readFile(source, "utf8");
  await writeAtomic(
    target,
    rewriteRelativeAssetPaths(text.slice(0, MAX_NOTE_CONTENT), depth),
  );
  await fs.unlink(source).catch(() => undefined);
}

/**
 * Human-readable disk store: up to two levels of real folders,
 * `<stem>.flow.json` diagrams with optional `<stem>.md` companions, and
 * standalone `.md` notes.
 */
export function createFsStore(rootDir: string) {
  const root = resolveStoragePath(rootDir);

  const storeFolder = (entry: FsFolderMeta): DiagramFolder => ({
    id: entry.id,
    name: entry.name,
    parentId: entry.parentId,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  });

  const listDiagrams = (): Promise<DiagramSummary[]> =>
    withRootLock(root, async () => {
      const { meta, scan } = await reconcile(root);
      await writeMeta(root, meta);
      const seen = new Set<string>();
      const summaries: DiagramSummary[] = [];
      for (const entry of scan.diagrams) {
        if (seen.has(entry.doc.id)) continue;
        seen.add(entry.doc.id);
        const folder = folderByRelDir(meta, entry.relDir);
        summaries.push(
          summarizeDiagram({ ...entry.doc, folderId: folder?.id ?? null }),
        );
      }
      return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    });

  const getDiagram = (id: string): Promise<DiagramDocument | null> =>
    withRootLock(root, async () => {
      const { meta, scan } = await reconcile(root);
      await writeMeta(root, meta);
      const entry = scan.diagrams.find((item) => item.doc.id === id);
      if (entry === undefined) return null;
      const folder = folderByRelDir(meta, entry.relDir);
      const notes =
        entry.companion !== null
          ? (await readNoteContent(root, entry.companion)).slice(0, MAX_NOTES_LENGTH)
          : (entry.doc.notes ?? "");
      return { ...entry.doc, folderId: folder?.id ?? null, notes };
    });

  const saveDiagramUnlocked = async (
    doc: DiagramDocument,
    meta: FsMeta,
    scan: Scan,
  ): Promise<DiagramDocument> => {
    const parsed = diagramDocumentSchema.parse(doc);
    const folder = folderById(meta, parsed.folderId ?? null);
    const depth = folderDepth(folder);
    const normalized: DiagramDocument = {
      ...parsed,
      folderId: folder?.id ?? null,
      // Moving between folders must keep the on-disk image links readable.
      notes: rewriteRelativeAssetPaths(parsed.notes ?? "", depth),
    };
    const targetDir = dirForFolder(root, folder);
    await fs.mkdir(targetDir, { recursive: true });
    await assertInsideRoot(root, targetDir);

    const existing = scan.diagrams.find((item) => item.doc.id === normalized.id) ?? null;
    const desired = sanitizeFsName(normalized.title, "diagram");
    const stem = await uniqueStem(
      targetDir,
      desired,
      existing !== null && existing.dir === targetDir
        ? {
            stem: existing.stem,
            fileName: `${existing.stem}${DIAGRAM_EXT}`,
          }
        : {},
    );
    const diagramPath = path.join(targetDir, `${stem}${DIAGRAM_EXT}`);
    const companionPath =
      existing !== null &&
      existing.dir === targetDir &&
      existing.stem === stem &&
      existing.companion !== null
        ? existing.companion
        : path.join(targetDir, `${stem}${NOTE_EXT}`);
    await assertInsideRoot(root, diagramPath);
    await assertInsideRoot(root, companionPath);

    if (existing !== null && (existing.dir !== targetDir || existing.stem !== stem)) {
      await assertInsideRoot(root, path.join(existing.dir, `${existing.stem}${DIAGRAM_EXT}`));
      await moveFile(
        path.join(existing.dir, `${existing.stem}${DIAGRAM_EXT}`),
        diagramPath,
      );
      if (existing.companion !== null) {
        await assertInsideRoot(root, existing.companion);
        await moveFile(existing.companion, companionPath);
      }
    }
    await writeAtomic(diagramPath, `${JSON.stringify(normalized, null, 2)}\n`);
    const hasCompanion =
      (await fs.stat(companionPath).catch(() => null))?.isFile() === true;
    if (normalized.notes.trim() !== "") {
      await writeAtomic(companionPath, normalized.notes);
    } else if (hasCompanion) {
      await fs.unlink(companionPath).catch(() => undefined);
    }
    return normalized;
  };

  const saveDiagram = (doc: DiagramDocument): Promise<DiagramDocument> =>
    withRootLock(root, async () => {
      const { meta, scan } = await reconcile(root);
      return saveDiagramUnlocked(doc, meta, scan);
    });

  const deleteDiagram = (id: string): Promise<boolean> =>
    withRootLock(root, async () => {
      const { scan } = await reconcile(root);
      const entry = scan.diagrams.find((item) => item.doc.id === id);
      if (entry === undefined) return false;
      await fs.unlink(path.join(entry.dir, `${entry.stem}${DIAGRAM_EXT}`)).catch(
        () => undefined,
      );
      if (entry.companion !== null) {
        await fs.unlink(entry.companion).catch(() => undefined);
      }
      return true;
    });

  const moveDiagramToFolder = (
    id: string,
    folderId: string | null,
  ): Promise<DiagramDocument | null> =>
    withRootLock(root, async () => {
      const { meta, scan } = await reconcile(root);
      const entry = scan.diagrams.find((item) => item.doc.id === id) ?? null;
      if (entry === null) return null;
      const folder = folderById(meta, folderId);
      if (folderId !== null && folder === null) throw new Error("Папка не найдена");
      const notes =
        entry.companion !== null
          ? (await readNoteContent(root, entry.companion)).slice(0, MAX_NOTES_LENGTH)
          : (entry.doc.notes ?? "");
      return saveDiagramUnlocked(
        { ...entry.doc, folderId: folder?.id ?? null, notes },
        meta,
        scan,
      );
    });

  const listNotes = (): Promise<NoteSummary[]> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      await writeMeta(root, meta);
      return meta.notes
        .map((entry) =>
          summarizeNote({
            id: entry.id,
            title: entry.title,
            content: "",
            folderId: entry.folderId,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
          }),
        )
        .sort((a, b) =>
          a.title.localeCompare(b.title, "ru", { sensitivity: "base" }),
        );
    });

  const getNote = (id: string): Promise<NoteDocument | null> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      await writeMeta(root, meta);
      const entry = meta.notes.find((item) => item.id === id);
      if (entry === undefined) return null;
      const content = await readNoteContent(root, path.join(root, entry.relPath));
      return {
        id: entry.id,
        title: entry.title,
        content,
        folderId: entry.folderId,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
    });

  /**
   * Everything search needs from ONE read-only scan: a single lock, one
   * `reconcile`, and no `writeMeta` at all (searching must never rewrite the
   * metadata file or block the save queue for every diagram).
   */
  const readAllForSearch = (): Promise<{
    diagrams: DiagramDocument[];
    notes: NoteDocument[];
  }> =>
    withRootLock(root, async () => {
      const { meta, scan } = await reconcile(root);
      const seen = new Set<string>();
      const diagrams: DiagramDocument[] = [];
      for (const entry of scan.diagrams) {
        if (seen.has(entry.doc.id)) continue;
        seen.add(entry.doc.id);
        const folder = folderByRelDir(meta, entry.relDir);
        const notes =
          entry.companion !== null
            ? (await readNoteContent(root, entry.companion)).slice(
                0,
                MAX_NOTES_LENGTH,
              )
            : (entry.doc.notes ?? "");
        diagrams.push({ ...entry.doc, folderId: folder?.id ?? null, notes });
      }
      const notes: NoteDocument[] = [];
      for (const entry of meta.notes) {
        const content = await readNoteContent(
          root,
          path.join(root, entry.relPath),
        );
        notes.push({
          id: entry.id,
          title: entry.title,
          content,
          folderId: entry.folderId,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        });
      }
      return { diagrams, notes };
    });

  const saveNoteUnlocked = async (
    note: NoteDocument,
    meta: FsMeta,
  ): Promise<NoteDocument> => {
    const folder = folderById(meta, note.folderId ?? null);
    const targetDir = dirForFolder(root, folder);
    await fs.mkdir(targetDir, { recursive: true });
    await assertInsideRoot(root, targetDir);

    const existing = meta.notes.find((entry) => entry.id === note.id) ?? null;
    const currentFile =
      existing === null ? undefined : path.join(root, existing.relPath);
    // Excluding the current file is only correct while staying in its folder;
    // moving to another folder must respect an existing same-named `.md`.
    const sameDir =
      currentFile !== undefined &&
      path.resolve(path.dirname(currentFile)) === path.resolve(targetDir);
    const desired = sanitizeFsName(note.title, "note");
    const fileName = `${await uniqueStem(
      targetDir,
      desired,
      sameDir && currentFile !== undefined
        ? {
            stem: path.basename(currentFile, NOTE_EXT),
            fileName: path.basename(currentFile),
          }
        : {},
    )}${NOTE_EXT}`;
    const targetFile = path.join(targetDir, fileName);
    await assertInsideRoot(root, targetFile);

    if (currentFile !== undefined) {
      await assertInsideRoot(root, currentFile);
      await moveFile(currentFile, targetFile);
    }
    const content = rewriteRelativeAssetPaths(
      note.content.slice(0, MAX_NOTE_CONTENT),
      folderDepth(folder),
    );
    await writeAtomic(targetFile, content);
    const stats = await fs.stat(targetFile).catch(() => null);
    const updated: FsNoteMeta = {
      id: note.id,
      relPath: path.relative(root, targetFile).split(path.sep).join("/"),
      title: note.title,
      folderId: folder?.id ?? null,
      createdAt: existing?.createdAt ?? Math.round(stats?.birthtimeMs ?? Date.now()),
      updatedAt: Date.now(),
    };
    meta.notes = [...meta.notes.filter((entry) => entry.id !== note.id), updated];
    await writeMeta(root, meta);
    return {
      ...note,
      content,
      folderId: folder?.id ?? null,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  };

  const saveNote = (note: NoteDocument): Promise<NoteDocument> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      return saveNoteUnlocked(note, meta);
    });

  const deleteNote = (id: string): Promise<boolean> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      const entry = meta.notes.find((item) => item.id === id);
      if (entry === undefined) return false;
      await fs.unlink(path.join(root, entry.relPath)).catch(() => undefined);
      meta.notes = meta.notes.filter((item) => item.id !== id);
      await writeMeta(root, meta);
      return true;
    });

  const moveNoteToFolder = (
    id: string,
    folderId: string | null,
  ): Promise<NoteDocument | null> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      const entry = meta.notes.find((item) => item.id === id) ?? null;
      if (entry === null) return null;
      const folder = folderById(meta, folderId);
      if (folderId !== null && folder === null) throw new Error("Папка не найдена");
      const content = await readNoteContent(root, path.join(root, entry.relPath));
      return saveNoteUnlocked(
        {
          id: entry.id,
          title: entry.title,
          content,
          folderId: folder?.id ?? null,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        },
        meta,
      );
    });

  const listFolders = (): Promise<DiagramFolder[]> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      await writeMeta(root, meta);
      return meta.folders
        .map(storeFolder)
        .sort((a, b) =>
          a.name.localeCompare(b.name, "ru", { sensitivity: "base" }),
        );
    });

  const createFolder = (
    name: string,
    parentId: string | null = null,
  ): Promise<DiagramFolder> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      const displayName = name.trim();
      if (displayName === "") throw new Error("Название папки не может быть пустым");
      if (displayName.length > 120) {
        throw new Error("Название папки длиннее 120 символов");
      }
      const parent = folderById(meta, parentId);
      if (parentId !== null && parent === null) throw new Error("Папка не найдена");
      if (parent !== null && parent.parentId !== null) {
        throw new Error("Максимум 2 уровня вложенности папок");
      }
      const parentDir = dirForFolder(root, parent);
      await assertInsideRoot(root, parentDir);
      const dirName = await uniqueStem(
        parentDir,
        sanitizeFsName(displayName, "folder"),
      );
      const targetDir = path.join(parentDir, dirName);
      await assertInsideRoot(root, targetDir);
      await fs.mkdir(targetDir);
      const now = Date.now();
      const folder: FsFolderMeta = {
        id: `folder_${randomBytes(6).toString("hex")}`,
        name: displayName,
        relDir: parent === null ? dirName : `${parent.relDir}/${dirName}`,
        parentId: parent?.id ?? null,
        createdAt: now,
        updatedAt: now,
      };
      meta.folders.push(folder);
      await writeMeta(root, meta);
      return storeFolder(folder);
    });

  const renameFolder = (
    id: string,
    name: string,
  ): Promise<DiagramFolder | null> =>
    withRootLock(root, async () => {
      const { meta } = await reconcile(root);
      const folder = meta.folders.find((entry) => entry.id === id);
      if (folder === undefined) return null;
      const displayName = name.trim();
      if (displayName === "") throw new Error("Название папки не может быть пустым");
      const parent = folderById(meta, folder.parentId);
      const parentDir = dirForFolder(root, parent);
      const currentName = folder.relDir.split("/").pop() ?? folder.relDir;
      const nextName = await uniqueStem(
        parentDir,
        sanitizeFsName(displayName, "folder"),
        { dirName: currentName },
      );
      if (nextName !== currentName) {
        const sourceDir = path.join(parentDir, currentName);
        const targetDir = path.join(parentDir, nextName);
        await assertInsideRoot(root, sourceDir);
        await assertInsideRoot(root, targetDir);
        await fs.rename(sourceDir, targetDir);
        const oldRel = folder.relDir;
        const nextRel =
          parent === null ? nextName : `${parent.relDir}/${nextName}`;
        for (const entry of meta.folders) {
          if (entry.relDir === oldRel || entry.relDir.startsWith(`${oldRel}/`)) {
            entry.relDir = `${nextRel}${entry.relDir.slice(oldRel.length)}`;
          }
        }
        for (const note of meta.notes) {
          if (note.relPath.startsWith(`${oldRel}/`)) {
            note.relPath = `${nextRel}${note.relPath.slice(oldRel.length)}`;
          }
        }
      }
      folder.name = displayName;
      folder.updatedAt = Date.now();
      await writeMeta(root, meta);
      return storeFolder(folder);
    });

  const deleteFolder = (id: string): Promise<boolean> =>
    withRootLock(root, async () => {
      const { meta, scan } = await reconcile(root);
      const folder = meta.folders.find((entry) => entry.id === id);
      if (folder === undefined) return false;
      const folderDir = dirForFolder(root, folder);
      const isSubfolder = folder.parentId !== null;
      const parentFolder = folderById(meta, folder.parentId);
      const targetFolder = isSubfolder ? parentFolder : null;
      const targetFolderId = targetFolder?.id ?? null;
      const targetDir = isSubfolder && targetFolder !== null
        ? dirForFolder(root, targetFolder)
        : root;
      await assertInsideRoot(root, folderDir);
      await assertInsideRoot(root, targetDir);

      if (isSubfolder) {
        // Level 2: diagrams and notes move up into the parent Level-1 folder.
        const targetDepth = folderDepth(targetFolder);
        for (const entry of scan.diagrams.filter(
          (item) => item.relDir === folder.relDir,
        )) {
          const source = path.join(folderDir, `${entry.stem}${DIAGRAM_EXT}`);
          const stem = await uniqueStem(targetDir, entry.stem);
          const target = path.join(targetDir, `${stem}${DIAGRAM_EXT}`);
          await assertInsideRoot(root, source);
          await assertInsideRoot(root, target);
          await moveDiagramFile(target, targetFolderId, source, targetDepth);
          if (entry.companion !== null) {
            const companionTarget = path.join(targetDir, `${stem}${NOTE_EXT}`);
            await assertInsideRoot(root, entry.companion);
            await assertInsideRoot(root, companionTarget);
            await moveNoteFile(companionTarget, entry.companion, targetDepth);
          }
        }
        for (const note of meta.notes.filter(
          (entry) => entry.folderId === folder.id,
        )) {
          const source = path.join(root, note.relPath);
          const desired = sanitizeFsName(note.title, "note");
          const fileName = `${await uniqueStem(targetDir, desired)}${NOTE_EXT}`;
          const target = path.join(targetDir, fileName);
          await assertInsideRoot(root, source);
          await assertInsideRoot(root, target);
          await moveNoteFile(target, source, targetDepth);
          note.relPath =
            targetFolder === null ? fileName : `${targetFolder.relDir}/${fileName}`;
          note.folderId = targetFolderId;
          note.updatedAt = Date.now();
        }
      } else {
        // Level 1: child folders are promoted to the root; direct items move
        // to the root as well. No recursive delete happens here.
        const children = meta.folders.filter(
          (entry) => entry.parentId === folder.id,
        );
        for (const child of children) {
          const childName = child.relDir.split("/").pop() ?? child.relDir;
          const nextName = await uniqueStem(root, childName);
          const source = path.join(folderDir, childName);
          const target = path.join(root, nextName);
          await assertInsideRoot(root, source);
          await assertInsideRoot(root, target);
          await fs.rename(source, target);
          const oldRel = child.relDir;
          child.relDir = nextName;
          child.parentId = null;
          child.updatedAt = Date.now();
          for (const note of meta.notes) {
            if (note.relPath.startsWith(`${oldRel}/`)) {
              note.relPath = `${nextName}${note.relPath.slice(oldRel.length)}`;
            }
          }
        }
        for (const entry of scan.diagrams.filter(
          (item) => item.relDir === folder.relDir,
        )) {
          const source = path.join(folderDir, `${entry.stem}${DIAGRAM_EXT}`);
          const stem = await uniqueStem(root, entry.stem);
          const target = path.join(root, `${stem}${DIAGRAM_EXT}`);
          await assertInsideRoot(root, source);
          await assertInsideRoot(root, target);
          await moveDiagramFile(target, null, source, 0);
          if (entry.companion !== null) {
            const companionTarget = path.join(root, `${stem}${NOTE_EXT}`);
            await assertInsideRoot(root, entry.companion);
            await assertInsideRoot(root, companionTarget);
            await moveNoteFile(companionTarget, entry.companion, 0);
          }
        }
        for (const note of meta.notes.filter(
          (entry) => entry.folderId === folder.id,
        )) {
          const source = path.join(root, note.relPath);
          const desired = sanitizeFsName(note.title, "note");
          const fileName = `${await uniqueStem(root, desired)}${NOTE_EXT}`;
          const target = path.join(root, fileName);
          await assertInsideRoot(root, source);
          await assertInsideRoot(root, target);
          await moveNoteFile(target, source, 0);
          note.relPath = fileName;
          note.folderId = null;
          note.updatedAt = Date.now();
        }
      }

      meta.folders = meta.folders.filter((entry) => entry.id !== id);
      await writeMeta(root, meta);
      // rmdir only when genuinely empty: unrelated user files stay untouched.
      await fs.rmdir(folderDir).catch(() => undefined);
      return true;
    });

  const assetsDir = path.join(root, ASSETS_DIR);

  /**
   * Stores one validated image as a real file in `<root>/.assets/`. The name is
   * reused verbatim when given, so Markdown links keep working after a
   * KV→disk migration.
   */
  const saveAsset = (
    bytes: Uint8Array,
    mime: AllowedImageMime,
    fileName?: string,
  ): Promise<{ fileName: string; mime: AllowedImageMime; bytes: number }> =>
    withRootLock(root, async () => {
      if (bytes.length === 0) throw new Error("Пустой файл изображения");
      if (bytes.length > MAX_ASSET_BYTES) throw new Error("Файл больше 5 МБ");
      const detected = detectImageMime(bytes);
      if (detected === null) {
        throw new Error(
          "Это не PNG, JPEG, WebP или GIF: такие файлы хранить нельзя",
        );
      }
      if (detected !== mime) {
        throw new Error("Формат изображения не совпадает с содержимым");
      }
      const name =
        fileName === undefined
          ? `img_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}.${EXTENSION_FOR_MIME[detected]}`
          : validateAssetName(fileName);
      await ensureRoot(root);
      // Resolve the symlink BEFORE creating anything: `.assets` must never be
      // a link that escapes the store.
      await assertInsideRoot(root, assetsDir);
      await fs.mkdir(assetsDir, { recursive: true });
      const target = path.join(assetsDir, name);
      await assertInsideRoot(root, target);
      await writeAssetFileAtomic(assetsDir, name, bytes);
      return { fileName: name, mime: detected, bytes: bytes.length };
    });

  const readAsset = (
    fileName: string,
  ): Promise<{ dataBase64: string; mime: AllowedImageMime } | null> =>
    withRootLock(root, async () => {
      const name = validateAssetName(fileName);
      const target = path.join(assetsDir, name);
      await assertInsideRoot(root, target);
      const stats = await fs.stat(target).catch(() => null);
      if (stats === null || !stats.isFile()) return null;
      if (stats.size > MAX_ASSET_BYTES) throw new Error("Файл больше 5 МБ");
      const bytes = await fs.readFile(target).catch(() => null);
      if (bytes === null) return null;
      const mime = detectImageMime(bytes);
      if (mime === null) return null;
      return { dataBase64: bytesToBase64(bytes), mime };
    });

  const listAssets = (): Promise<string[]> =>
    withRootLock(root, async () => {
      try {
        await assertInsideRoot(root, assetsDir);
      } catch {
        // A `.assets` symlink escaping the store is never followed.
        return [];
      }
      return listAssetFiles(assetsDir);
    });

  return {
    root,
    listDiagrams,
    getDiagram,
    saveDiagram,
    deleteDiagram,
    moveDiagramToFolder,
    listNotes,
    getNote,
    readAllForSearch,
    saveNote,
    deleteNote,
    moveNoteToFolder,
    listFolders,
    createFolder,
    renameFolder,
    deleteFolder,
    saveAsset,
    readAsset,
    listAssets,
  };
}

export type FsStore = ReturnType<typeof createFsStore>;
