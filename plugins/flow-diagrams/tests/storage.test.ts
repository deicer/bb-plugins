import { describe, expect, it } from "vitest";
import {
  deleteDiagram,
  diagramKey,
  getDiagram,
  listDiagrams,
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
