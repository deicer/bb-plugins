import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractWikiLinkTargets, findBacklinks } from "../src/backlinks.ts";
import { createFsStore } from "../src/fs-storage.ts";
import { createDefaultDiagram, updateNode } from "../src/graph.ts";
import { createKvStore } from "../src/storage-backend.ts";
import type { KvLike } from "../src/storage.ts";
import type { DiagramStore } from "../src/storage-backend.ts";
import type { DiagramDocument, NoteDocument } from "../src/types.ts";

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

function note(
  id: string,
  title: string,
  content: string,
  folderId: string | null = null,
): NoteDocument {
  return { id, title, content, folderId, createdAt: 1, updatedAt: 1 };
}

function diagram(
  id: string,
  title: string,
  notes: string,
  folderId: string | null = null,
): DiagramDocument {
  return { ...createDefaultDiagram(title, id), notes, folderId };
}

describe("extractWikiLinkTargets", () => {
  it("collects inline links line by line", () => {
    const links = extractWikiLinkTargets(
      "См. [[Спека]] и [[Идеи|идеи]]\n\n- [[Планы.md]]",
    );
    expect(links.map((entry) => entry.target)).toEqual([
      "Спека",
      "Идеи",
      "Планы.md",
    ]);
    expect(links[0]?.line).toBe("См. [[Спека]] и [[Идеи|идеи]]");
    expect(links[2]?.line).toBe("- [[Планы.md]]");
  });

  it("finds links nested inside bold, italic and strike spans", () => {
    const links = extractWikiLinkTargets(
      "**[[Жирная]]** и *[[Курсив]]* и ~~[[Зачёркнутая]]~~",
    );
    expect(links.map((entry) => entry.target)).toEqual([
      "Жирная",
      "Курсив",
      "Зачёркнутая",
    ]);
    expect(links[0]?.line).toBe(
      "**[[Жирная]]** и *[[Курсив]]* и ~~[[Зачёркнутая]]~~",
    );
  });

  it("supports tilde fences and length-matched closing fences", () => {
    const source = [
      "~~~",
      "[[Нет]]",
      "~~~",
      "````md",
      "[[Тоже нет]]",
      "````",
      "```",
      "~~~",
      "[[Всё ещё нет]]",
      "```",
      "**[[Да]]**",
    ].join("\n");
    expect(extractWikiLinkTargets(source).map((entry) => entry.target)).toEqual([
      "Да",
    ]);
  });

  it("does not close a fence with an info string", () => {
    const source = ["```", "[[Нет]]", "```js", "[[Ещё нет]]", "```", "[[Да]]"].join(
      "\n",
    );
    expect(extractWikiLinkTargets(source).map((entry) => entry.target)).toEqual([
      "Да",
    ]);
  });

  it("skips fenced code blocks", () => {
    const links = extractWikiLinkTargets(
      ["```", "[[Не ссылка]]", "```", "[[Ссылка]]", "```md", "[[Тоже нет]]", "```"].join(
        "\n",
      ),
    );
    expect(links.map((entry) => entry.target)).toEqual(["Ссылка"]);
  });
});

describe("findBacklinks", () => {
  let store: DiagramStore;
  let root = "";

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "flow-backlinks-"));
    store = createFsStore(root);
    const linked = diagram("diag_a", "Архитектура", "Заметки без ссылок");
    await store.saveDiagram(
      updateNode(linked, linked.nodes[0]!.id, {
        linkedTarget: { kind: "note", id: "note_target" },
      }),
    );
    await store.saveDiagram(
      diagram("diag_b", "Поток данных", "Подробности в [[Целевая]]."),
    );
    await store.saveDiagram(diagram("diag_c", "Без ссылок", "Тут пусто"));
    await store.saveNote(
      note("note_target", "Целевая", "# Целевая\n"),
    );
    await store.saveNote(
      note("note_ref", "Ссылка", "Перейдите к [[Целевая.md]]."),
    );
    await store.saveNote(
      note("note_ref2", "Другая", "Смотри [[Поток данных]]."),
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reports a block attachment as node-link", async () => {
    const hits = await findBacklinks(store, "note", "note_target");
    const nodeLink = hits.find((hit) => hit.matchKind === "node-link");
    expect(nodeLink).toMatchObject({
      sourceKind: "diagram",
      sourceId: "diag_a",
      sourceTitle: "Архитектура",
      matchKind: "node-link",
    });
    expect(nodeLink?.nodeId).not.toBeNull();
    expect(nodeLink?.snippet).toContain("Старт");
  });

  it("reports wiki-links in diagram notes as diagram-wiki", async () => {
    const hits = await findBacklinks(store, "note", "note_target");
    expect(hits.map((hit) => hit.matchKind).sort()).toEqual([
      "diagram-wiki",
      "node-link",
      "note-wiki",
    ]);
    const wiki = hits.find((hit) => hit.matchKind === "diagram-wiki");
    expect(wiki).toMatchObject({
      sourceId: "diag_b",
      sourceTitle: "Поток данных",
      nodeId: null,
    });
    expect(wiki?.snippet).toContain("[[Целевая]]");
  });

  it("reports wiki-links in standalone notes as note-wiki", async () => {
    const hits = await findBacklinks(store, "note", "note_target");
    const wiki = hits.find((hit) => hit.matchKind === "note-wiki");
    expect(wiki).toMatchObject({ sourceId: "note_ref", sourceTitle: "Ссылка" });
  });

  it("finds links pointing at a diagram", async () => {
    const hits = await findBacklinks(store, "diagram", "diag_b");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      sourceKind: "note",
      sourceId: "note_ref2",
      matchKind: "note-wiki",
    });
  });

  it("excludes self-links", async () => {
    await store.saveNote(
      note("note_loop", "Петля", "Себя: [[Петля]]"),
    );
    const hits = await findBacklinks(store, "note", "note_loop");
    expect(hits).toEqual([]);
  });

  it("ignores links inside fenced code blocks", async () => {
    await store.saveNote(
      note("note_code", "Пример", ["```", "[[Целевая]]", "```"].join("\n")),
    );
    const hits = await findBacklinks(store, "note", "note_target");
    expect(hits.some((hit) => hit.sourceId === "note_code")).toBe(false);
  });

  it("returns nothing for a missing target", async () => {
    expect(await findBacklinks(store, "note", "note_missing")).toEqual([]);
    expect(await findBacklinks(store, "diagram", "diag_missing")).toEqual([]);
  });

  it("sorts node links before wiki links", async () => {
    const hits = await findBacklinks(store, "note", "note_target");
    expect(hits[0]?.matchKind).toBe("node-link");
  });

  it("scans a disk store read-only, without rewriting metadata", async () => {
    const metaPath = path.join(root, ".flow-diagrams-meta.json");
    const before = await stat(metaPath);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await findBacklinks(store, "note", "note_target");
    const after = await stat(metaPath);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("counts a bolded link in another diagram's notes", async () => {
    await store.saveDiagram(
      diagram("diag_bold", "Жирная ссылка", "См. **[[Целевая]]**."),
    );
    const hits = await findBacklinks(store, "note", "note_target");
    const hit = hits.find((entry) => entry.sourceId === "diag_bold");
    expect(hit).toMatchObject({ matchKind: "diagram-wiki", nodeId: null });
  });

  it("works through the KV store too", async () => {
    const kvStore = createKvStore(memoryKv());
    await kvStore.saveDiagram(
      diagram("diag_kv", "KV схема", "См. [[KV заметка]]"),
    );
    await kvStore.saveNote(note("note_kv", "KV заметка", "# KV\n"));
    const hits = await findBacklinks(kvStore, "note", "note_kv");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      sourceId: "diag_kv",
      matchKind: "diagram-wiki",
    });
  });
});
