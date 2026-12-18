// Диаграммы — backend entry.
//
// Stores diagrams, folders and standalone `.md` notes either in bb.storage.kv
// or in a real folder on disk (plugin setting `storageDir`), and broadcasts
// `diagrams-changed` so every open panel stays current.
import { constants as fsConstants, promises as fsp } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ALLOWED_IMAGE_MIMES,
  decodeImageBase64,
  validateAssetName,
} from "./src/assets.ts";
import { backlinkHitSchema, findBacklinks } from "./src/backlinks.ts";
import {
  MAX_SAVE_BYTES,
  listDirectory,
  saveFileToDisk,
} from "./src/disk-save.ts";
import {
  createFsStore,
  resolveStoragePath,
  isPathInsideRoot,
} from "./src/fs-storage.ts";
import { assertValidDiagramGraph } from "./src/graph.ts";
import { searchHitSchema, searchStore } from "./src/search.ts";
import {
  createKvStore,
  migrateStore,
  type DiagramStore,
} from "./src/storage-backend.ts";
import {
  diagramDocumentSchema,
  diagramFolderSchema,
  diagramSummarySchema,
  noteDocumentSchema,
  noteSummarySchema,
} from "./src/types.ts";

/** Realtime channel the app listens on after every save or delete. */
export const DIAGRAMS_CHANGED = "diagrams-changed";

const MAX_RPC_CONTENT_CHARS = MAX_SAVE_BYTES * 2;

const settingsStateSchema = z.object({
  storageDir: z.string(),
  resolvedStorageDir: z.string(),
  mode: z.enum(["kv", "fs"]),
  defaultExportDir: z.string(),
  resolvedDefaultExportDir: z.string(),
  activeDiagramCount: z.number().int().nonnegative(),
  activeNoteCount: z.number().int().nonnegative(),
  kvDiagramCount: z.number().int().nonnegative(),
  kvNoteCount: z.number().int().nonnegative(),
  suggestedDir: z.string(),
  configError: z.string().nullable(),
});

export const rpcContract = defineRpcContract({
  diagrams_list: {
    input: z.null(),
    output: z.object({
      diagrams: z.array(diagramSummarySchema),
      notes: z.array(noteSummarySchema),
      folders: z.array(diagramFolderSchema),
    }),
  },
  diagrams_get: {
    input: z.object({ id: z.string().min(1).max(160) }).strict(),
    output: z.object({ diagram: diagramDocumentSchema }),
  },
  diagrams_save: {
    input: z.object({ diagram: diagramDocumentSchema }).strict(),
    output: z.object({ diagram: diagramDocumentSchema }),
  },
  diagrams_delete: {
    input: z.object({ id: z.string().min(1).max(160) }).strict(),
    output: z.object({ removed: z.boolean() }),
  },
  folders_create: {
    input: z
      .object({
        name: z.string().trim().min(1).max(120),
        parentId: z.string().min(1).max(80).nullable().optional(),
      })
      .strict(),
    output: z.object({ folder: diagramFolderSchema }),
  },
  folders_rename: {
    input: z
      .object({
        id: z.string().min(1).max(80),
        name: z.string().trim().min(1).max(120),
      })
      .strict(),
    output: z.object({ folder: diagramFolderSchema }),
  },
  folders_delete: {
    input: z.object({ id: z.string().min(1).max(80) }).strict(),
    output: z.object({ removed: z.boolean() }),
  },
  diagrams_move_folder: {
    input: z
      .object({
        id: z.string().min(1).max(160),
        folderId: z.string().min(1).max(80).nullable(),
      })
      .strict(),
    output: z.object({ diagram: diagramDocumentSchema }),
  },
  notes_get: {
    input: z.object({ id: z.string().min(1).max(160) }).strict(),
    output: z.object({ note: noteDocumentSchema }),
  },
  notes_save: {
    input: z.object({ note: noteDocumentSchema }).strict(),
    output: z.object({ note: noteDocumentSchema }),
  },
  notes_delete: {
    input: z.object({ id: z.string().min(1).max(160) }).strict(),
    output: z.object({ removed: z.boolean() }),
  },
  notes_move_folder: {
    input: z
      .object({
        id: z.string().min(1).max(160),
        folderId: z.string().min(1).max(80).nullable(),
      })
      .strict(),
    output: z.object({ note: noteDocumentSchema }),
  },
  search_store: {
    input: z
      .object({
        query: z.string().max(200),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    output: z.object({ hits: z.array(searchHitSchema) }),
  },
  backlinks_get: {
    input: z
      .object({
        kind: z.enum(["diagram", "note"]),
        id: z.string().min(1).max(160),
      })
      .strict(),
    output: z.object({ backlinks: z.array(backlinkHitSchema) }),
  },
  asset_save: {
    // ~5 MB decoded image; base64 is ~4/3 of the payload.
    input: z.object({ dataBase64: z.string().min(1).max(7_000_000) }).strict(),
    output: z.object({
      fileName: z.string().min(1).max(100),
      mime: z.enum(ALLOWED_IMAGE_MIMES),
      bytes: z.number().int().nonnegative(),
    }),
  },
  asset_read: {
    input: z.object({ fileName: z.string().min(1).max(100) }).strict(),
    output: z.object({
      fileName: z.string().min(1).max(100),
      dataBase64: z.string().min(1),
      mime: z.enum(ALLOWED_IMAGE_MIMES),
    }),
  },
  settings_get: {
    input: z.null(),
    output: settingsStateSchema,
  },
  settings_set: {
    input: z
      .object({
        storageDir: z.string().max(4_096),
        defaultExportDir: z.string().max(4_096),
        migrate: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      settings: settingsStateSchema,
      migratedFolders: z.number().int().nonnegative(),
      migratedDiagrams: z.number().int().nonnegative(),
      migratedNotes: z.number().int().nonnegative(),
      migratedAssets: z.number().int().nonnegative(),
    }),
  },
  fs_list_dir: {
    input: z.object({ path: z.string().max(4_096).optional() }).strict(),
    output: z.object({
      currentDir: z.string(),
      parentDir: z.string().nullable(),
      shortcuts: z.array(
        z.object({
          id: z.enum(["home", "desktop", "downloads", "documents"]),
          label: z.string(),
          path: z.string(),
        }),
      ),
      directories: z.array(z.string()),
      files: z.array(z.string()),
    }),
  },
  fs_create_dir: {
    input: z
      .object({
        parentDir: z.string().min(1).max(4_096),
        name: z.string().trim().min(1).max(120),
      })
      .strict(),
    output: z.object({ createdPath: z.string() }),
  },
  fs_save_file: {
    input: z
      .object({
        dirPath: z.string().max(4_096),
        fileName: z.string().min(1).max(200),
        content: z.string().max(MAX_RPC_CONTENT_CHARS),
        encoding: z.enum(["utf8", "base64"]),
      })
      .strict(),
    output: z.object({ savedPath: z.string(), bytes: z.number() }),
  },
});

const INVALID_DIR_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/u;
const WINDOWS_RESERVED_DIR =
  /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu;

/**
 * Creating a folder is a trust boundary: reject traversal, control chars and
 * Windows-reserved names instead of silently renaming them.
 */
function validateNewDirName(raw: string): string {
  const name = raw.trim();
  if (name === "") throw new Error("Название папки не может быть пустым");
  if (name.length > 100) {
    throw new Error("Название папки длиннее 100 символов");
  }
  if (name === "." || name === ".." || name.startsWith(".")) {
    throw new Error("Название папки не может начинаться с точки или быть «.»/«..»");
  }
  if (INVALID_DIR_CHARS.test(name)) {
    throw new Error("Название папки содержит запрещённые символы");
  }
  if (name.endsWith(".") || name.endsWith(" ")) {
    throw new Error("Название папки не может заканчиваться точкой или пробелом");
  }
  if (WINDOWS_RESERVED_DIR.test(name.split(".")[0] ?? name)) {
    throw new Error("Это имя зарезервировано операционной системой");
  }
  return name;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    storageDir: {
      type: "string",
      label: "Папка хранения диаграмм и заметок",
      description:
        "Пусто — встроенная база BB. Или абсолютный путь / ~/Documents/bb-diagrams: диаграммы станут файлами .flow.json и .md вне проектов.",
      default: "",
    },
    defaultExportDir: {
      type: "string",
      label: "Папка экспорта по умолчанию",
      description:
        "С какого каталога начинать выбор папки при сохранении SVG/PNG/PlantUML/Markdown. Пусто — домашний каталог.",
      default: "",
    },
  });

  const suggestedDir = path.join(homedir(), "Documents", "bb-diagrams");

  const readDirs = async (): Promise<{
    storageDir: string;
    resolvedStorageDir: string;
    mode: "kv" | "fs";
    defaultExportDir: string;
    resolvedDefaultExportDir: string;
    configError: string | null;
  }> => {
    const values = await settings.get();
    const storageDir = (values.storageDir ?? "").trim();
    const defaultExportDir = (values.defaultExportDir ?? "").trim();
    let configError: string | null = null;
    let resolvedStorageDir = "";
    let mode: "kv" | "fs" = storageDir === "" ? "kv" : "fs";
    if (storageDir !== "") {
      try {
        resolvedStorageDir = resolveStoragePath(storageDir);
        const stats = await fsp.stat(resolvedStorageDir).catch(() => null);
        if (stats !== null && !stats.isDirectory()) {
          throw new Error("Путь хранения существует, но это не папка");
        }
      } catch (cause) {
        // A bad value set via `bb plugin config` must never lock the settings
        // page: fall back to KV and let the person fix the raw path in the UI.
        mode = "kv";
        resolvedStorageDir = "";
        configError = cause instanceof Error ? cause.message : String(cause);
      }
    }
    let resolvedDefaultExportDir = homedir();
    if (defaultExportDir !== "") {
      try {
        resolvedDefaultExportDir = resolveStoragePath(defaultExportDir);
        const stats = await fsp.stat(resolvedDefaultExportDir).catch(() => null);
        if (stats !== null && !stats.isDirectory()) {
          throw new Error("Папка экспорта существует, но это не папка");
        }
      } catch (cause) {
        resolvedDefaultExportDir = homedir();
        configError ??= cause instanceof Error ? cause.message : String(cause);
      }
    }
    return {
      storageDir,
      resolvedStorageDir,
      mode,
      defaultExportDir,
      resolvedDefaultExportDir,
      configError,
    };
  };

  const storeFor = (
    mode: "kv" | "fs",
    resolvedStorageDir: string,
  ): DiagramStore =>
    mode === "kv"
      ? createKvStore(bb.storage.kv)
      : createFsStore(resolvedStorageDir);

  const activeStore = async (): Promise<{
    store: DiagramStore;
    mode: "kv" | "fs";
    resolvedStorageDir: string;
  }> => {
    const dirs = await readDirs();
    return {
      store: storeFor(dirs.mode, dirs.resolvedStorageDir),
      mode: dirs.mode,
      resolvedStorageDir: dirs.resolvedStorageDir,
    };
  };

  const buildSettingsState = async () => {
    const dirs = await readDirs();
    const store = storeFor(dirs.mode, dirs.resolvedStorageDir);
    const kv = createKvStore(bb.storage.kv);
    const [diagrams, notes, kvDiagrams, kvNotes] = await Promise.all([
      store.listDiagrams(),
      store.listNotes(),
      kv.listDiagrams(),
      kv.listNotes(),
    ]);
    return {
      storageDir: dirs.storageDir,
      resolvedStorageDir: dirs.resolvedStorageDir,
      mode: dirs.mode,
      defaultExportDir: dirs.defaultExportDir,
      resolvedDefaultExportDir: dirs.resolvedDefaultExportDir,
      activeDiagramCount: diagrams.length,
      activeNoteCount: notes.length,
      kvDiagramCount: kvDiagrams.length,
      kvNoteCount: kvNotes.length,
      suggestedDir,
      configError: dirs.configError,
    };
  };

  const publish = (payload: Record<string, unknown>): void => {
    bb.realtime.publish(DIAGRAMS_CHANGED, payload);
  };

  const requireStore = async (): Promise<DiagramStore> => (await activeStore()).store;

  bb.rpc.register(rpcContract, {
    async diagrams_list() {
      const store = await requireStore();
      const [diagrams, notes, folders] = await Promise.all([
        store.listDiagrams(),
        store.listNotes(),
        store.listFolders(),
      ]);
      return { diagrams, notes, folders };
    },
    async diagrams_get({ id }) {
      const diagram = await (await requireStore()).getDiagram(id);
      if (diagram === null) throw new Error(`Диаграмма не найдена: ${id}`);
      return { diagram };
    },
    async diagrams_save({ diagram }) {
      assertValidDiagramGraph(diagram);
      const saved = await (await requireStore()).saveDiagram(diagram);
      publish({
        action: "saved",
        diagramId: saved.id,
        title: saved.title,
        updatedAt: saved.updatedAt,
      });
      return { diagram: saved };
    },
    async diagrams_delete({ id }) {
      const removed = await (await requireStore()).deleteDiagram(id);
      if (removed) publish({ action: "deleted", diagramId: id });
      return { removed };
    },
    async folders_create({ name, parentId }) {
      const folder = await (await requireStore()).createFolder(
        name,
        parentId ?? null,
      );
      publish({ action: "folder-created", folderId: folder.id });
      return { folder };
    },
    async folders_rename({ id, name }) {
      const folder = await (await requireStore()).renameFolder(id, name);
      if (folder === null) throw new Error(`Папка не найдена: ${id}`);
      publish({ action: "folder-renamed", folderId: folder.id });
      return { folder };
    },
    async folders_delete({ id }) {
      const store = await requireStore();
      const folders = await store.listFolders();
      const deleted = folders.find((folder) => folder.id === id) ?? null;
      const removed = await store.deleteFolder(id);
      if (removed) {
        // L2 contents move into the parent L1; L1 contents move to the root.
        publish({
          action: "folder-deleted",
          folderId: id,
          targetFolderId: deleted?.parentId ?? null,
        });
      }
      return { removed };
    },
    async diagrams_move_folder({ id, folderId }) {
      const diagram = await (await requireStore()).moveDiagramToFolder(
        id,
        folderId,
      );
      if (diagram === null) throw new Error(`Диаграмма не найдена: ${id}`);
      publish({
        action: "moved",
        diagramId: diagram.id,
        folderId: diagram.folderId,
      });
      return { diagram };
    },
    async notes_get({ id }) {
      const note = await (await requireStore()).getNote(id);
      if (note === null) throw new Error(`Заметка не найдена: ${id}`);
      return { note };
    },
    async notes_save({ note }) {
      const saved = await (await requireStore()).saveNote(note);
      publish({
        action: "note-saved",
        noteId: saved.id,
        title: saved.title,
        updatedAt: saved.updatedAt,
      });
      return { note: saved };
    },
    async notes_delete({ id }) {
      const removed = await (await requireStore()).deleteNote(id);
      if (removed) publish({ action: "note-deleted", noteId: id });
      return { removed };
    },
    async notes_move_folder({ id, folderId }) {
      const note = await (await requireStore()).moveNoteToFolder(id, folderId);
      if (note === null) throw new Error(`Заметка не найдена: ${id}`);
      publish({
        action: "note-moved",
        noteId: note.id,
        folderId: note.folderId,
      });
      return { note };
    },
    async search_store({ query, limit }) {
      // Goes through the active store, so KV and disk modes behave identically.
      const store = await requireStore();
      return { hits: await searchStore(store, query, limit ?? 50) };
    },
    async backlinks_get({ kind, id }) {
      const store = await requireStore();
      return { backlinks: await findBacklinks(store, kind, id) };
    },
    async asset_save({ dataBase64 }) {
      // Magic bytes decide the format, never the caller's claim.
      const { bytes, mime } = decodeImageBase64(dataBase64);
      return await (await requireStore()).saveAsset(bytes, mime);
    },
    async asset_read({ fileName }) {
      const name = validateAssetName(fileName);
      const asset = await (await requireStore()).readAsset(name);
      if (asset === null) throw new Error(`Изображение не найдено: ${name}`);
      return { fileName: name, ...asset };
    },
    async settings_get() {
      return buildSettingsState();
    },
    async settings_set({ storageDir, defaultExportDir, migrate }) {
      const nextStorage = storageDir.trim();
      const nextExport = defaultExportDir.trim();
      if (nextStorage !== "") {
        const dir = resolveStoragePath(nextStorage);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.access(dir, fsConstants.W_OK);
      }
      if (nextExport !== "") {
        const exportDir = resolveStoragePath(nextExport);
        const exportStats = await fsp.stat(exportDir).catch(() => null);
        if (exportStats === null || !exportStats.isDirectory()) {
          throw new Error(
            `Папка экспорта не найдена или не является папкой: ${nextExport}`,
          );
        }
      }

      const current = await activeStore();
      const nextMode: "kv" | "fs" = nextStorage === "" ? "kv" : "fs";
      const resolvedNext =
        nextStorage === "" ? "" : resolveStoragePath(nextStorage);
      const nextStore = storeFor(nextMode, resolvedNext);
      let migratedFolders = 0;
      let migratedDiagrams = 0;
      let migratedNotes = 0;
      let migratedAssets = 0;
      const changedStore =
        current.mode !== nextMode ||
        current.resolvedStorageDir !== resolvedNext;
      if (migrate === true && changedStore) {
        const result = await migrateStore(current.store, nextStore);
        migratedFolders = result.migratedFolders;
        migratedDiagrams = result.migratedDiagrams;
        migratedNotes = result.migratedNotes;
        migratedAssets = result.migratedAssets;
      }
      await settings.experimental_set({
        storageDir: nextStorage,
        defaultExportDir: nextExport,
      });
      // `settings.onChange` publishes `storage-changed` exactly once.
      return {
        settings: await buildSettingsState(),
        migratedFolders,
        migratedDiagrams,
        migratedNotes,
        migratedAssets,
      };
    },
    async fs_list_dir({ path: dirPath }) {
      return listDirectory(dirPath);
    },
    async fs_create_dir({ parentDir, name }) {
      const dirName = validateNewDirName(name);
      const parent = resolveStoragePath(parentDir);
      const parentStats = await fsp.stat(parent).catch(() => null);
      if (parentStats === null || !parentStats.isDirectory()) {
        throw new Error(
          "Родительская папка не найдена или не является папкой",
        );
      }
      const realParent = await fsp.realpath(parent);
      const target = path.join(realParent, dirName);
      if (!isPathInsideRoot(realParent, target)) {
        throw new Error("Путь выходит за пределы выбранной папки");
      }
      await fsp.mkdir(target);
      return { createdPath: target };
    },
    async fs_save_file({ dirPath, fileName, content, encoding }) {
      const result = await saveFileToDisk({
        dirPath,
        fileName,
        content,
        encoding,
      });
      bb.log.info(`Saved diagram export to ${result.savedPath}`);
      return result;
    },
  });

  settings.onChange(() => {
    publish({ action: "storage-changed" });
  });
}
