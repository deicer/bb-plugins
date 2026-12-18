import { promises as fsPromises } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFsStore } from "../src/fs-storage.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import {
  buildSnippet,
  findCaseInsensitive,
  searchStore,
  SNIPPET_MAX_CHARS,
} from "../src/search.ts";
import { createKvStore } from "../src/storage-backend.ts";
import { diagramKey, type KvLike } from "../src/storage.ts";
import type { DiagramDocument, NoteDocument } from "../src/types.ts";

function memoryKv(): KvLike & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    async list(prefix = ""): Promise<string[]> {
      return [...map.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

function diagram(
  id: string,
  title: string,
  patch: Partial<DiagramDocument> = {},
): DiagramDocument {
  return { ...createDefaultDiagram(title, id), updatedAt: 1, ...patch };
}

function node(id: string, text: string) {
  return {
    id,
    text,
    kind: "process" as const,
    color: "default" as const,
    x: 0,
    y: 0,
    width: 184,
    height: 64,
    manualPosition: true,
    linkedTarget: null,
  };
}

function note(
  id: string,
  title: string,
  content: string,
  updatedAt = 1,
): NoteDocument {
  return {
    id,
    title,
    content,
    folderId: null,
    createdAt: 1,
    updatedAt,
  };
}

describe("buildSnippet", () => {
  it("centers the match and marks clipped ends", () => {
    const long = `${"слово ".repeat(40)}искомое ${"хвост ".repeat(40)}`;
    const snippet = buildSnippet(long, "искомое");
    expect(snippet).toContain("искомое");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.replace(/…/gu, "").length).toBeLessThanOrEqual(
      SNIPPET_MAX_CHARS,
    );
  });

  it("returns a short source unchanged and collapses whitespace", () => {
    expect(buildSnippet("короткий\nтекст", "нет")).toBe("короткий текст");
    expect(buildSnippet("", "x")).toBe("");
  });
});

describe("searchStore over KV", () => {
  function setup() {
    const kv = memoryKv();
    return { kv, store: createKvStore(kv) };
  }

  it("returns nothing for an empty query", async () => {
    const { store } = setup();
    expect(await searchStore(store, "   ")).toEqual([]);
  });

  it("finds diagram titles, block text and diagram notes", async () => {
    const { store } = setup();
    const doc = diagram("diag_1", "Оплата заказа", {
      nodes: [node("node_a", "Проверить остаток на складе")],
      notes: "# Решение\n\nСогласовать с логистикой",
    });
    await store.saveDiagram(doc);

    const byTitle = await searchStore(store, "оплата");
    expect(byTitle).toHaveLength(1);
    expect(byTitle[0]).toMatchObject({
      kind: "diagram",
      id: "diag_1",
      matchKind: "title",
      nodeId: null,
    });

    const byNode = await searchStore(store, "остаток");
    expect(byNode).toHaveLength(1);
    expect(byNode[0]).toMatchObject({
      kind: "diagram",
      id: "diag_1",
      matchKind: "node",
      nodeId: "node_a",
    });
    expect(byNode[0]?.snippet).toContain("остаток");

    const byNotes = await searchStore(store, "логистик");
    expect(byNotes).toHaveLength(1);
    expect(byNotes[0]).toMatchObject({
      matchKind: "diagram-notes",
      nodeId: null,
    });
  });

  it("finds standalone note titles and content", async () => {
    const { store } = setup();
    await store.saveNote(note("note_1", "Спека API", "# Спека API\nэндпоинт"));
    await store.saveNote(note("note_2", "Прочее", "тут упомянут эндпоинт"));
    // Matches both title and content: only one hit, reported as the title.
    await store.saveNote(
      note("note_3", "Эндпоинт API", "эндпоинт и ещё раз эндпоинт"),
    );

    const byTitle = await searchStore(store, "спека");
    expect(byTitle.map((hit) => hit.matchKind)).toEqual(["note-title"]);
    expect(byTitle[0]?.kind).toBe("note");

    const byContent = await searchStore(store, "эндпоинт");
    const ids = byContent.map((hit) => hit.id).sort();
    expect(ids).toEqual(["note_1", "note_2", "note_3"]);
    const twice = byContent.filter((hit) => hit.id === "note_3");
    expect(twice).toHaveLength(1);
    expect(twice[0]?.matchKind).toBe("note-title");
  });

  it("ranks titles before blocks before notes, newest first", async () => {
    const { store } = setup();
    await store.saveDiagram(
      diagram("diag_title", "Нужный документ", { updatedAt: 1 }),
    );
    await store.saveDiagram(
      diagram("diag_node", "Схема", {
        nodes: [node("node_1", "Нужный шаг")],
        updatedAt: 90,
      }),
    );
    await store.saveNote(
      note("note_1", "Схема 2", "нужный текст", 100),
    );

    const hits = await searchStore(store, "нужный");
    expect(hits.map((hit) => hit.matchKind)).toEqual([
      "title",
      "node",
      "note-content",
    ]);
  });

  it("caps block hits per diagram and honours the limit", async () => {
    const { store } = setup();
    await store.saveDiagram(
      diagram("diag_1", "Схема", {
        nodes: [
          node("node_1", "шаг общий"),
          node("node_2", "шаг общий"),
          node("node_3", "шаг общий"),
          node("node_4", "шаг общий"),
        ],
      }),
    );
    const hits = await searchStore(store, "общий");
    expect(hits).toHaveLength(3);

    await store.saveDiagram(diagram("diag_2", "Общая схема"));
    expect(await searchStore(store, "общ", 1)).toHaveLength(1);
  });

  it("skips corrupted documents instead of failing", async () => {
    const { kv, store } = setup();
    await store.saveDiagram(diagram("diag_1", "Живая схема"));
    // Index still lists the document, but its payload is unreadable.
    kv.map.set(diagramKey("diag_1"), { broken: true });
    await store.saveDiagram(diagram("diag_2", "Вторая живая"));

    const hits = await searchStore(store, "жив");
    expect(hits.map((hit) => hit.id)).toEqual(["diag_2"]);
  });
});

describe("searchStore over the disk store", () => {
  let root = "";

  afterEach(async () => {
    if (root !== "") await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("finds block text and note content in .flow.json / .md files", async () => {
    root = await mkdtemp(path.join(tmpdir(), "flow-search-"));
    const store = createFsStore(root);
    await store.saveDiagram(
      diagram("diag_1", "Дисковая схема", {
        nodes: [node("node_1", "Резервный сценарий оплаты")],
      }),
    );
    await store.saveNote(
      note("note_1", "Дисковая заметка", "внутри искомый фрагмент"),
    );

    const blockHits = await searchStore(store, "резервный");
    expect(blockHits).toHaveLength(1);
    expect(blockHits[0]).toMatchObject({
      kind: "diagram",
      id: "diag_1",
      nodeId: "node_1",
    });

    const noteHits = await searchStore(store, "искомый");
    expect(noteHits).toHaveLength(1);
    expect(noteHits[0]).toMatchObject({
      kind: "note",
      id: "note_1",
      matchKind: "note-content",
    });
  });
});

describe("Unicode-safe snippets", () => {
  it("keeps indices on the original string when lowercasing grows", () => {
    // "İ".toLowerCase() is "i\u0307": two code units for one source character.
    const source = "İstanbul Оплата заказа";
    const match = findCaseInsensitive(source, "оплата");
    expect(match).not.toBeNull();
    expect(source.slice(match!.start, match!.end)).toBe("Оплата");
  });

  it("centers the snippet around a match after a growing character", () => {
    const source = `${"İ".repeat(80)} Оплата заказа`;
    const snippet = buildSnippet(source, "оплата");
    expect(snippet).toContain("Оплата");
  });

  it("matches through collapsed whitespace", () => {
    const snippet = buildSnippet("начало   оплата   конец", "оплата   конец");
    expect(snippet).toContain("оплата конец");
  });

  it("widens the window for very long queries", () => {
    const query = "ж".repeat(140);
    const source = `префикс ${query} суффикс`;
    const snippet = buildSnippet(source, query);
    expect(snippet).toContain(query);
  });
});

describe("searchStore on the disk store uses one read-only scan", () => {
  let root = "";

  afterEach(async () => {
    if (root !== "") await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("never rewrites the meta file and never runs N+1 reconciles", async () => {
    root = await mkdtemp(path.join(tmpdir(), "flow-search-batch-"));
    const store = createFsStore(root);
    for (let index = 0; index < 4; index += 1) {
      await store.saveDiagram(
        diagram(`diag_${index}`, `Схема ${index}`, {
          nodes: [node(`node_${index}`, `Резервный шаг ${index}`)],
        }),
      );
    }
    await store.saveNote(note("note_1", "Заметка", "текст для поиска"));
    const metaPath = path.join(root, ".flow-diagrams-meta.json");
    const before = await readFile(metaPath, "utf8");
    const beforeMtime = (await stat(metaPath)).mtimeMs;

    const readdir = vi.spyOn(fsPromises, "readdir");
    try {
      const hits = await searchStore(store, "резервный");
      expect(hits).toHaveLength(4);
      // ONE reconcile = a handful of readdir calls, not 2 per document.
      expect(readdir.mock.calls.length).toBeLessThanOrEqual(6);
    } finally {
      readdir.mockRestore();
    }

    expect(await readFile(metaPath, "utf8")).toBe(before);
    expect((await stat(metaPath)).mtimeMs).toBe(beforeMtime);
  });
});
