import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsStore } from "../src/fs-storage.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import {
  createKvStore,
  migrateStore,
  type DiagramStore,
} from "../src/storage-backend.ts";
import type { KvLike } from "../src/storage.ts";
import type { NoteDocument } from "../src/types.ts";

function memoryKv(): KvLike {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
    async list(prefix = "") {
      return [...map.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

function note(id: string, title: string, folderId: string | null): NoteDocument {
  return {
    id,
    title,
    content: `# ${title}\n`,
    folderId,
    createdAt: 1,
    updatedAt: 1,
  };
}

let root = "";

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "flow-migrate-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seed(store: DiagramStore): Promise<{
  l1: string;
  l2: string;
}> {
  const l1 = await store.createFolder("Работа");
  const l2 = await store.createFolder("Backend", l1.id);
  await store.saveDiagram({
    ...createDefaultDiagram("Схема", "diag_migrate"),
    notes: "# Заметки\n- [ ] шаг",
    folderId: l2.id,
  });
  await store.saveNote(note("note_migrate", "Планы", l2.id));
  return { l1: l1.id, l2: l2.id };
}

describe("migrateStore", () => {
  it("copies folders, diagrams and notes from KV to disk", async () => {
    const from = createKvStore(memoryKv());
    await seed(from);
    const to = createFsStore(root);

    const result = await migrateStore(from, to);
    expect(result).toMatchObject({
      migratedFolders: 2,
      migratedDiagrams: 1,
      migratedNotes: 1,
    });

    const folders = await to.listFolders();
    expect(folders).toHaveLength(2);
    const child = folders.find((folder) => folder.name === "Backend");
    expect(child?.parentId).not.toBeNull();
    const doc = await to.getDiagram("diag_migrate");
    expect(doc?.notes).toBe("# Заметки\n- [ ] шаг");
    expect(doc?.folderId).toBe(child?.id);
    expect((await to.getNote("note_migrate"))?.content).toBe("# Планы\n");
  });

  it("copies everything back from disk to KV and is idempotent", async () => {
    const disk = createFsStore(root);
    await seed(disk);
    const to = createKvStore(memoryKv());

    const first = await migrateStore(disk, to);
    expect(first).toMatchObject({
      migratedFolders: 2,
      migratedDiagrams: 1,
      migratedNotes: 1,
    });
    const second = await migrateStore(disk, to);
    expect(second).toEqual({
      migratedFolders: 0,
      migratedDiagrams: 0,
      migratedNotes: 0,
      migratedAssets: 0,
    });
    expect((await to.listDiagrams())).toHaveLength(1);
    expect((await to.listNotes())).toHaveLength(1);
    expect((await to.listFolders())).toHaveLength(2);
  });

  it("reuses an existing target folder with the same name and parent", async () => {
    const source = createFsStore(root);
    await seed(source);
    const targetRoot = await mkdtemp(path.join(tmpdir(), "flow-target-"));
    try {
      const target = createFsStore(targetRoot);
      const existing = await target.createFolder("Работа");
      const result = await migrateStore(source, target);
      expect(result.migratedFolders).toBe(1); // only "Backend" is new
      const folders = await target.listFolders();
      expect(folders.filter((folder) => folder.name === "Работа")).toHaveLength(1);
      const child = folders.find((folder) => folder.name === "Backend");
      expect(child?.parentId).toBe(existing.id);
      expect(
        (await target.getDiagram("diag_migrate"))?.folderId,
      ).toBe(child?.id);
    } finally {
      await rm(targetRoot, { recursive: true, force: true });
    }
  });
});
