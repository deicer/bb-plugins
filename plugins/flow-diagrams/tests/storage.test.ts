import { describe, expect, it } from "vitest";
import {
  createFolder,
  deleteDiagram,
  deleteFolder,
  diagramKey,
  getDiagram,
  listDiagrams,
  listFolders,
  moveDiagramToFolder,
  renameFolder,
  saveDiagram,
  type KvLike,
} from "../src/storage.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import type { DiagramDocument } from "../src/types.ts";

const INDEX_KEY = "diagrams:index";

interface MemoryKv extends KvLike {
  map: Map<string, unknown>;
}

/** Asynchronous on purpose: every await yields, so races are reproducible. */
function memoryKv(): MemoryKv {
  const map = new Map<string, unknown>();
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> {
      await tick();
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      await tick();
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      await tick();
      map.delete(key);
    },
    async list(prefix = ""): Promise<string[]> {
      await tick();
      return [...map.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

function doc(id: string, updatedAt = 1): DiagramDocument {
  return { ...createDefaultDiagram(id, id), updatedAt };
}

describe("concurrent index mutations", () => {
  it("keeps every diagram when saves race", async () => {
    const kv = memoryKv();
    await Promise.all([
      saveDiagram(kv, doc("diag_1", 1)),
      saveDiagram(kv, doc("diag_2", 2)),
      saveDiagram(kv, doc("diag_3", 3)),
    ]);
    const listed = await listDiagrams(kv);
    expect(listed.map((entry) => entry.id).sort()).toEqual([
      "diag_1",
      "diag_2",
      "diag_3",
    ]);
  });

  it("serializes a save and a delete of the same diagram", async () => {
    const kv = memoryKv();
    await saveDiagram(kv, doc("diag_keep", 1));
    await saveDiagram(kv, doc("diag_drop", 2));
    await Promise.all([
      saveDiagram(kv, doc("diag_new", 3)),
      deleteDiagram(kv, "diag_drop"),
    ]);
    const listed = await listDiagrams(kv);
    expect(listed.map((entry) => entry.id).sort()).toEqual([
      "diag_keep",
      "diag_new",
    ]);
  });
});

describe("document/index atomicity", () => {
  it("never leaves a ghost index entry when save and delete race", async () => {
    const kv = memoryKv();
    await saveDiagram(kv, doc("diag_race", 1));
    await Promise.all([
      saveDiagram(kv, doc("diag_race", 2)),
      deleteDiagram(kv, "diag_race"),
    ]);
    const listed = await listDiagrams(kv);
    const stored = await getDiagram(kv, "diag_race");
    const inIndex = listed.some((entry) => entry.id === "diag_race");
    // Either the save won (doc + index) or the delete won (neither), never a
    // document without an index row or an index row without a document.
    expect(inIndex).toBe(stored !== null);
  });
});

describe("corrupted index recovery", () => {
  it("rebuilds the index from stored documents before merging a save", async () => {
    const kv = memoryKv();
    await saveDiagram(kv, doc("diag_old_1", 1));
    await saveDiagram(kv, doc("diag_old_2", 2));
    kv.map.set(INDEX_KEY, "not-an-array");
    await saveDiagram(kv, doc("diag_new", 3));
    const listed = await listDiagrams(kv);
    expect(listed.map((entry) => entry.id).sort()).toEqual([
      "diag_new",
      "diag_old_1",
      "diag_old_2",
    ]);
  });

  it("rebuilds a missing index from the diagram keys", async () => {
    const kv = memoryKv();
    await saveDiagram(kv, doc("diag_a", 1));
    kv.map.delete(INDEX_KEY);
    await saveDiagram(kv, doc("diag_b", 2));
    const listed = await listDiagrams(kv);
    expect(listed.map((entry) => entry.id).sort()).toEqual([
      "diag_a",
      "diag_b",
    ]);
  });

  it("ignores a corrupted index row when listing", async () => {
    const kv = memoryKv();
    await saveDiagram(kv, doc("diag_a", 1));
    kv.map.set(INDEX_KEY, [{ id: "diag_a" }]);
    const listed = await listDiagrams(kv);
    expect(listed.map((entry) => entry.id)).toEqual(["diag_a"]);
  });
});

describe("deleteDiagram", () => {
  it("removes a corrupted document and its stale index entry", async () => {
    const kv = memoryKv();
    await saveDiagram(kv, doc("diag_broken", 1));
    kv.map.set(diagramKey("diag_broken"), "{not json");
    const removed = await deleteDiagram(kv, "diag_broken");
    expect(removed).toBe(true);
    expect(kv.map.has(diagramKey("diag_broken"))).toBe(false);
    expect(await listDiagrams(kv)).toEqual([]);
    expect(await getDiagram(kv, "diag_broken")).toBeNull();
  });

  it("drops a stale index entry even when the document is gone", async () => {
    const kv = memoryKv();
    await saveDiagram(kv, doc("diag_ghost", 1));
    kv.map.delete(diagramKey("diag_ghost"));
    const removed = await deleteDiagram(kv, "diag_ghost");
    expect(removed).toBe(true);
    expect(await listDiagrams(kv)).toEqual([]);
  });

  it("reports an unknown id as not removed", async () => {
    const kv = memoryKv();
    expect(await deleteDiagram(kv, "missing")).toBe(false);
  });
});

describe("folders", () => {
  it("creates, lists and renames folders", async () => {
    const kv = memoryKv();
    const work = await createFolder(kv, "  Работа  ");
    const home = await createFolder(kv, "Дом");
    expect(work.name).toBe("Работа");
    expect((await listFolders(kv)).map((folder) => folder.name)).toEqual([
      "Дом",
      "Работа",
    ]);

    const renamed = await renameFolder(kv, work.id, "Проект");
    expect(renamed?.name).toBe("Проект");
    expect(await renameFolder(kv, "missing", "Никак")).toBeNull();
    await expect(createFolder(kv, "   ")).rejects.toThrow(/пустым/u);
    await expect(renameFolder(kv, home.id, "")).rejects.toThrow(/пустым/u);
    // Still sorted by name after the rename.
    expect((await listFolders(kv)).map((folder) => folder.name)).toEqual([
      "Дом",
      "Проект",
    ]);
  });

  it("returns [] for a corrupted folder row", async () => {
    const kv = memoryKv();
    kv.map.set("diagrams:folders", "definitely not an array");
    expect(await listFolders(kv)).toEqual([]);
  });

  it("moves a diagram into a folder and back to the root", async () => {
    const kv = memoryKv();
    const folder = await createFolder(kv, "Работа");
    await saveDiagram(kv, doc("diag_move", 1));

    const moved = await moveDiagramToFolder(kv, "diag_move", folder.id);
    expect(moved?.folderId).toBe(folder.id);
    expect((await getDiagram(kv, "diag_move"))?.folderId).toBe(folder.id);
    expect(
      (await listDiagrams(kv)).find((entry) => entry.id === "diag_move")
        ?.folderId,
    ).toBe(folder.id);

    const rooted = await moveDiagramToFolder(kv, "diag_move", null);
    expect(rooted?.folderId).toBeNull();

    await expect(
      moveDiagramToFolder(kv, "diag_move", "folder_missing"),
    ).rejects.toThrow(/Папка не найдена/u);
    expect(await moveDiagramToFolder(kv, "missing", null)).toBeNull();
  });

  it("deleting a folder moves its diagrams to the root and never deletes them", async () => {
    const kv = memoryKv();
    const folder = await createFolder(kv, "Работа");
    await saveDiagram(kv, { ...doc("diag_in_folder", 1), folderId: folder.id });
    await saveDiagram(kv, doc("diag_root", 2));

    expect(await deleteFolder(kv, folder.id)).toBe(true);
    expect(await listFolders(kv)).toEqual([]);

    const kept = await getDiagram(kv, "diag_in_folder");
    expect(kept).not.toBeNull();
    expect(kept?.folderId).toBeNull();
    const listed = await listDiagrams(kv);
    expect(listed.map((entry) => entry.id).sort()).toEqual([
      "diag_in_folder",
      "diag_root",
    ]);
    expect(
      listed.find((entry) => entry.id === "diag_in_folder")?.folderId,
    ).toBeNull();
    expect(await deleteFolder(kv, folder.id)).toBe(false);
  });

  it("coerces a folder deleted while a save was in flight", async () => {
    const kv = memoryKv();
    const folder = await createFolder(kv, "Исчезнет");
    await deleteFolder(kv, folder.id);
    const saved = await saveDiagram(kv, {
      ...doc("diag_orphan", 1),
      folderId: folder.id,
    });
    expect(saved.folderId).toBeNull();
    expect((await getDiagram(kv, "diag_orphan"))?.folderId).toBeNull();
  });

  it("reads documents stored before V2 without folderId/notes", async () => {
    const kv = memoryKv();
    const legacy = doc("diag_legacy", 1);
    const { folderId: _folderId, notes: _notes, ...withoutV2 } = legacy;
    kv.map.set(diagramKey("diag_legacy"), withoutV2);
    const parsed = await getDiagram(kv, "diag_legacy");
    expect(parsed?.folderId).toBeNull();
    expect(parsed?.notes).toBe("");
    const listed = await listDiagrams(kv);
    expect(listed[0]).toMatchObject({ id: "diag_legacy", folderId: null });
  });
});
