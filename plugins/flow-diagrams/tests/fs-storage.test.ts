import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFsStore,
  isPathInsideRoot,
  resolveStoragePath,
  sanitizeFsName,
} from "../src/fs-storage.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import type { NoteDocument } from "../src/types.ts";

let parent = "";
let root = "";
let store: ReturnType<typeof createFsStore>;

beforeEach(async () => {
  // `root` lives inside its OWN parent temp dir, so a test that inspects
  // `path.dirname(root)` never sees temp dirs created by parallel test files.
  parent = await mkdtemp(path.join(tmpdir(), "flow-fs-"));
  root = path.join(parent, "root");
  await mkdir(root);
  store = createFsStore(root);
});

afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
  parent = "";
  root = "";
});

function note(
  id: string,
  title: string,
  content = `# ${title}\n`,
  folderId: string | null = null,
): NoteDocument {
  return { id, title, content, folderId, createdAt: 1, updatedAt: 1 };
}

describe("diagram files", () => {
  it("writes .flow.json plus a companion .md and reads external edits", async () => {
    const doc = {
      ...createDefaultDiagram("Схема", "diag_1"),
      notes: "# Заметки\n\n- [ ] шаг",
    };
    await store.saveDiagram(doc);
    const files = (await readdir(root)).sort();
    expect(files).toContain("Схема.flow.json");
    expect(files).toContain("Схема.md");
    expect((await store.getDiagram("diag_1"))?.notes).toContain("- [ ] шаг");

    // External edit in Obsidian/VS Code wins on the next read.
    await writeFile(path.join(root, "Схема.md"), "# Правка снаружи", "utf8");
    expect((await store.getDiagram("diag_1"))?.notes).toBe("# Правка снаружи");

    await store.saveDiagram({ ...doc, notes: "" });
    expect((await readdir(root)).sort()).toEqual([
      ".flow-diagrams-meta.json",
      "Схема.flow.json",
    ]);
  });

  it("never overwrites a standalone .md with a same-named diagram", async () => {
    await writeFile(path.join(root, "Notes.md"), "user content", "utf8");
    await store.saveDiagram({ ...createDefaultDiagram("Notes", "diag_notes") });
    const files = (await readdir(root)).sort();
    expect(files).toContain("Notes.md");
    expect(files).toContain("Notes-2.flow.json");
    expect(await readFile(path.join(root, "Notes.md"), "utf8")).toBe(
      "user content",
    );
  });

  it("renames and moves a diagram with its companion", async () => {
    const folder = await store.createFolder("Работа");
    await store.saveDiagram({
      ...createDefaultDiagram("Старое", "diag_move"),
      notes: "текст",
      folderId: folder.id,
    });
    expect((await readdir(path.join(root, "Работа"))).sort()).toEqual([
      "Старое.flow.json",
      "Старое.md",
    ]);
    const moved = await store.moveDiagramToFolder("diag_move", null);
    expect(moved?.folderId).toBeNull();
    expect((await readdir(root)).sort()).toContain("Старое.md");
    expect(await readFile(path.join(root, "Старое.md"), "utf8")).toBe("текст");
  });
});

describe("standalone notes", () => {
  it("creates, renames, moves and deletes a note", async () => {
    await store.saveNote(note("n1", "Идеи", "# Идеи"));
    expect((await readdir(root)).sort()).toContain("Идеи.md");
    expect((await store.listNotes())[0]).toMatchObject({ id: "n1", title: "Идеи" });

    await store.saveNote(note("n1", "Планы", "# Планы"));
    expect((await readdir(root)).sort()).toContain("Планы.md");
    expect((await readdir(root)).sort()).not.toContain("Идеи.md");
    expect((await store.getNote("n1"))?.content).toBe("# Планы");

    const folder = await store.createFolder("Работа");
    await store.moveNoteToFolder("n1", folder.id);
    expect((await readdir(path.join(root, "Работа"))).sort()).toEqual([
      "Планы.md",
    ]);
    expect((await store.getNote("n1"))?.folderId).toBe(folder.id);

    expect(await store.deleteNote("n1")).toBe(true);
    expect(await store.getNote("n1")).toBeNull();
  });

  it("discovers external .md files in the root and inside folders", async () => {
    await writeFile(path.join(root, "Заметка.md"), "# Снаружи", "utf8");
    await store.createFolder("Папка");
    await writeFile(path.join(root, "Папка", "Внутри.md"), "внутри", "utf8");

    const notes = await store.listNotes();
    expect(notes.map((entry) => entry.title).sort()).toEqual([
      "Внутри",
      "Заметка",
    ]);
    const external = notes.find((entry) => entry.title === "Заметка");
    expect(external).toBeTruthy();
    expect((await store.getNote(external!.id))?.content).toBe("# Снаружи");
    // Deterministic id survives subsequent listings.
    expect((await store.listNotes()).some((entry) => entry.id === external!.id)).toBe(true);
  });
});

describe("folders", () => {
  it("supports two levels, rename and delete semantics", async () => {
    const l1 = await store.createFolder("Работа");
    const l2 = await store.createFolder("Backend", l1.id);
    await expect(store.createFolder("TooDeep", l2.id)).rejects.toThrow(
      /Максимум 2 уровня/u,
    );
    expect((await readdir(root)).sort()).toContain("Работа");
    expect((await readdir(path.join(root, "Работа"))).sort()).toContain(
      "Backend",
    );

    await store.saveDiagram({
      ...createDefaultDiagram("Схема", "diag_nested"),
      folderId: l2.id,
    });
    await store.saveNote(note("n1", "Планы", "# Планы", l2.id));

    const renamed = await store.renameFolder(l1.id, "Проект");
    expect(renamed?.name).toBe("Проект");
    expect((await readdir(root)).sort()).toContain("Проект");
    expect((await readdir(root)).sort()).not.toContain("Работа");
    // Child folder id and both files survive the parent rename.
    const folders = await store.listFolders();
    expect(
      folders.find((folder) => folder.id === l2.id)?.parentId,
    ).toBe(l1.id);
    expect(await store.getDiagram("diag_nested")).not.toBeNull();
    expect(await store.getNote("n1")).not.toBeNull();

    // Deleting L2 moves both artifacts into the parent L1.
    expect(await store.deleteFolder(l2.id)).toBe(true);
    expect((await readdir(root)).sort()).toContain("Проект");
    expect(
      (await readdir(path.join(root, "Проект"))).sort(),
    ).toEqual(["Схема.flow.json", "Планы.md"].sort());
    expect((await store.getDiagram("diag_nested"))?.folderId).toBe(l1.id);
    expect((await store.getNote("n1"))?.folderId).toBe(l1.id);

    // An unrelated user file keeps the rmdir from deleting the directory.
    await writeFile(path.join(root, "Проект", "keep.txt"), "user", "utf8");
    expect(await store.deleteFolder(l1.id)).toBe(true);
    expect(await readFile(path.join(root, "Проект", "keep.txt"), "utf8")).toBe(
      "user",
    );
    expect((await readdir(root)).sort()).toContain("Схема.flow.json");
    expect((await readdir(root)).sort()).toContain("Планы.md");
    expect((await store.getDiagram("diag_nested"))?.folderId).toBeNull();
  });

  it("promotes child folders to the root when L1 is deleted", async () => {
    const l1 = await store.createFolder("Работа");
    const l2 = await store.createFolder("Backend", l1.id);
    await store.saveDiagram({
      ...createDefaultDiagram("Схема", "diag_child"),
      folderId: l2.id,
    });

    expect(await store.deleteFolder(l1.id)).toBe(true);
    const folders = await store.listFolders();
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatchObject({ id: l2.id, parentId: null });
    expect((await readdir(root)).sort()).toContain("Backend");
    expect((await store.getDiagram("diag_child"))?.folderId).toBe(l2.id);
  });
});

describe("resilience, security and concurrency", () => {
  it("recovers from corrupted meta and skips corrupted diagrams", async () => {
    await writeFile(path.join(root, ".flow-diagrams-meta.json"), "{broken", "utf8");
    await writeFile(path.join(root, "Bad.flow.json"), "{broken", "utf8");
    await writeFile(path.join(root, "Good.md"), "# ок", "utf8");
    await store.createFolder("Папка");

    expect((await store.listFolders()).map((entry) => entry.name)).toEqual([
      "Папка",
    ]);
    expect((await store.listDiagrams())).toEqual([]);
    expect((await store.listNotes())[0]?.title).toBe("Good");
  });

  it("validates storage paths and file names", () => {
    expect(() => resolveStoragePath("/")).toThrow(/корень/u);
    expect(() => resolveStoragePath("relative/path")).toThrow(/абсолют/u);
    expect(() => resolveStoragePath("bad\0path")).toThrow(/NUL/u);
    expect(sanitizeFsName("../evil")).toBe("evil");
    expect(sanitizeFsName("CON")).toBe("item");
    expect(sanitizeFsName(".hidden")).toBe("hidden");
    expect(isPathInsideRoot(root, path.join(root, "a"))).toBe(true);
    expect(isPathInsideRoot(root, path.join(root, "..", "evil"))).toBe(false);
  });

  it("ignores symlinks escaping the storage root", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "flow-outside-"));
    try {
      await writeFile(path.join(outside, "secret.flow.json"), "{}", "utf8");
      await symlink(
        path.join(outside, "secret.flow.json"),
        path.join(root, "leak.flow.json"),
      );
      expect(await store.listDiagrams()).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("serializes concurrent saves without losing documents", async () => {
    await Promise.all([
      store.saveDiagram(createDefaultDiagram("Одна", "diag_a")),
      store.saveDiagram(createDefaultDiagram("Одна", "diag_b")),
      store.saveDiagram(createDefaultDiagram("Одна", "diag_c")),
    ]);
    expect((await store.listDiagrams()).map((entry) => entry.id).sort()).toEqual([
      "diag_a",
      "diag_b",
      "diag_c",
    ]);
  });
});

describe("safety regressions", () => {
  it("never produces leading-dot names from traversal-like titles", async () => {
    for (const raw of ["../../escaped2", ". . foo", "..", "  .. x  "]) {
      const safe = sanitizeFsName(raw);
      expect(safe.startsWith(".")).toBe(false);
      expect(safe).not.toBe("");
    }
    expect(sanitizeFsName("../../escaped2")).toBe("escaped2");
    expect(sanitizeFsName(". . foo")).toBe("foo");

    const saved = await store.saveNote(
      note("note_dots", "../../escaped2", "visible"),
    );
    const listed = await store.listNotes();
    expect(listed.map((entry) => entry.title)).toContain("../../escaped2");
    expect((await readdir(root)).sort()).toContain("escaped2.md");
    expect((await store.getNote(saved.id))?.content).toBe("visible");
  });

  it("pairs mixed-case companion .md files without duplicating notes", async () => {
    const doc = createDefaultDiagram("mixed", "diag_mixed");
    await writeFile(
      path.join(root, "mixed.flow.json"),
      `${JSON.stringify(doc)}\n`,
      "utf8",
    );
    await writeFile(path.join(root, "Mixed.md"), "companion text", "utf8");

    const listed = await store.listNotes();
    expect(listed.map((entry) => entry.title)).not.toContain("Mixed");
    expect((await store.getDiagram("diag_mixed"))?.notes).toBe("companion text");

    await store.saveDiagram({ ...doc, notes: "updated companion" });
    const markdownFiles = (await readdir(root)).filter(
      (name) => name.toLowerCase() === "mixed.md",
    );
    expect(markdownFiles).toHaveLength(1);
    expect(await readFile(path.join(root, "Mixed.md"), "utf8")).toBe(
      "updated companion",
    );
  });

  it("sanitizes note titles and never escapes the root on folder delete", async () => {
    const outside = path.dirname(root);
    const before = new Set(await readdir(outside));
    const folder = await store.createFolder("Temp");
    await store.saveNote(note("note_escape", "../escaped", "x", folder.id));
    await store.saveNote(note("note_slash", "A/B", "y", folder.id));

    await store.deleteFolder(folder.id);
    const after = await readdir(outside);
    expect(after.filter((name) => !before.has(name))).toEqual([]);

    const rootFiles = (await readdir(root)).sort();
    expect(rootFiles).toContain("escaped.md");
    expect(rootFiles).toContain("A B.md");
    expect(await readFile(path.join(root, "escaped.md"), "utf8")).toBe("x");
    expect(await readFile(path.join(root, "A B.md"), "utf8")).toBe("y");
  });

  it("sanitizes note titles when deleting a level-2 folder", async () => {
    const parent = await store.createFolder("Temp2");
    const child = await store.createFolder("Child", parent.id);
    await store.saveNote(note("note_escape2", "../escaped2", "z", child.id));
    await store.deleteFolder(child.id);
    expect(await readFile(path.join(root, "Temp2", "escaped2.md"), "utf8")).toBe(
      "z",
    );
  });

  it("keeps Cyrillic external folders and notes on distinct hashed ids", async () => {
    await mkdir(path.join(root, "Работа"));
    await mkdir(path.join(root, "Личное"));
    await mkdir(path.join(root, "Работа", "Бэкенд"));
    await writeFile(path.join(root, "Архитектура.md"), "# Архитектура", "utf8");
    await writeFile(path.join(root, "Задачи.md"), "# Задачи", "utf8");

    const folders = await store.listFolders();
    const work = folders.find((entry) => entry.name === "Работа");
    const personal = folders.find((entry) => entry.name === "Личное");
    const backend = folders.find((entry) => entry.name === "Бэкенд");
    expect(work).toBeDefined();
    expect(personal).toBeDefined();
    expect(backend).toBeDefined();
    const ids = folders.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(backend?.parentId).toBe(work?.id);
    expect(backend?.id).not.toBe(work?.id);

    const notes = await store.listNotes();
    const architecture = notes.find((entry) => entry.title === "Архитектура");
    const tasks = notes.find((entry) => entry.title === "Задачи");
    expect(architecture).toBeDefined();
    expect(tasks).toBeDefined();
    expect(architecture?.id).not.toBe(tasks?.id);
    expect((await store.getNote(architecture?.id ?? ""))?.content).toBe(
      "# Архитектура",
    );
    expect((await store.getNote(tasks?.id ?? ""))?.content).toBe("# Задачи");
  });

  it("keeps same-named notes when moving into a folder that already has one", async () => {
    const work = await store.createFolder("Work");
    const rootNote = await store.saveNote(note("note_root", "Guide", "root"));
    const workNote = await store.saveNote(
      note("note_work", "Guide", "work", work.id),
    );
    expect(workNote.id).toBe("note_work");

    const moved = await store.moveNoteToFolder(rootNote.id, work.id);
    expect(moved?.folderId).toBe(work.id);
    const files = (await readdir(path.join(root, "Work"))).sort();
    expect(files).toEqual(["Guide-2.md", "Guide.md"]);
    expect(await readFile(path.join(root, "Work", "Guide.md"), "utf8")).toBe(
      "work",
    );
    expect(await readFile(path.join(root, "Work", "Guide-2.md"), "utf8")).toBe(
      "root",
    );
    expect((await store.getNote("note_work"))?.content).toBe("work");
  });

  it("respects case-insensitive filesystems for notes, folders and renames", async () => {
    await writeFile(path.join(root, "notes.md"), "lowercase user file", "utf8");
    await store.saveDiagram({
      ...createDefaultDiagram("Notes", "diag_case"),
      notes: "diagram notes",
    });
    const files = (await readdir(root)).sort();
    expect(files).toContain("Notes-2.flow.json");
    expect(files).toContain("Notes-2.md");
    expect(await readFile(path.join(root, "notes.md"), "utf8")).toBe(
      "lowercase user file",
    );

    await mkdir(path.join(root, "work"));
    const folder = await store.createFolder("Work");
    expect(folder.name).toBe("Work");
    const dirs = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(dirs).toContain("Work-2");

    const renamed = await store.createFolder("foo");
    const renamedAgain = await store.renameFolder(renamed.id, "Foo");
    expect(renamedAgain?.name).toBe("Foo");
    const afterRename = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(afterRename).toContain("Foo");
    expect(afterRename).not.toContain("Foo-2");
  });

  it("bounds huge external notes and validates saved documents", async () => {
    await writeFile(
      path.join(root, "Huge.md"),
      "x".repeat(2_100_000),
      "utf8",
    );
    const listed = await store.listNotes();
    expect(listed.map((entry) => entry.title)).toContain("Huge");
    const huge = listed.find((entry) => entry.title === "Huge");
    expect(huge).toBeDefined();
    if (huge !== undefined) {
      expect((await store.getNote(huge.id))?.content.length).toBe(500_000);
    }

    await expect(
      store.saveDiagram({
        id: "bad",
      } as unknown as Parameters<typeof store.saveDiagram>[0]),
    ).rejects.toThrow(/Invalid input/u);
  });

  it("serializes concurrent moves of the same diagram", async () => {
    const folder = await store.createFolder("Race");
    await store.saveDiagram(createDefaultDiagram("RaceDoc", "diag_race"));
    await Promise.all([
      store.moveDiagramToFolder("diag_race", folder.id),
      store.moveDiagramToFolder("diag_race", null),
    ]);
    const rootFiles = (await readdir(root)).filter((name) =>
      name.endsWith(".flow.json"),
    );
    const folderFiles = (
      await readdir(path.join(root, "Race")).catch(() => [])
    ).filter((name) => name.endsWith(".flow.json"));
    expect(rootFiles.length + folderFiles.length).toBe(1);
    expect(await store.getDiagram("diag_race")).not.toBeNull();
  });

  it("rewrites folderId inside .flow.json when a folder is deleted", async () => {
    const folder = await store.createFolder("Legacy");
    await store.saveDiagram({
      ...createDefaultDiagram("Doc", "diag_legacy"),
      folderId: folder.id,
    });
    await store.deleteFolder(folder.id);
    const raw = JSON.parse(
      await readFile(path.join(root, "Doc.flow.json"), "utf8"),
    ) as { folderId: string | null };
    expect(raw.folderId).toBeNull();
    expect((await store.getDiagram("diag_legacy"))?.folderId).toBeNull();
  });
});

describe("image links follow folder moves", () => {
  const PNG = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
  ]);

  it("rewrites relative .assets paths at every depth change", async () => {
    const l1 = await store.createFolder("Работа");
    const l2 = await store.createFolder("Backend", l1.id);
    await store.saveAsset(PNG, "image/png", "shot.png");
    await store.saveDiagram({
      ...createDefaultDiagram("Схема", "diag_img"),
      notes: "![a](.assets/shot.png)",
    });
    await store.saveNote(
      note("n_img", "Заметка", "![a](.assets/shot.png)"),
    );

    // Root → L1
    const moved = await store.moveDiagramToFolder("diag_img", l1.id);
    expect(moved?.notes).toBe("![a](../.assets/shot.png)");
    expect((await store.getDiagram("diag_img"))?.notes).toBe(
      "![a](../.assets/shot.png)",
    );
    expect(
      await readFile(path.join(root, "Работа", "Схема.md"), "utf8"),
    ).toBe("![a](../.assets/shot.png)");

    await store.moveNoteToFolder("n_img", l1.id);
    expect((await store.getNote("n_img"))?.content).toBe(
      "![a](../.assets/shot.png)",
    );

    // L1 → L2
    await store.moveDiagramToFolder("diag_img", l2.id);
    expect((await store.getDiagram("diag_img"))?.notes).toBe(
      "![a](../../.assets/shot.png)",
    );
    await store.moveNoteToFolder("n_img", l2.id);
    expect((await store.getNote("n_img"))?.content).toBe(
      "![a](../../.assets/shot.png)",
    );

    // Deleting L2 moves both into the parent L1 (depth 2 → 1).
    expect(await store.deleteFolder(l2.id)).toBe(true);
    expect((await store.getDiagram("diag_img"))?.notes).toBe(
      "![a](../.assets/shot.png)",
    );
    expect((await store.getNote("n_img"))?.content).toBe(
      "![a](../.assets/shot.png)",
    );

    // Deleting L1 moves both to the root (depth 1 → 0).
    expect(await store.deleteFolder(l1.id)).toBe(true);
    expect((await store.getDiagram("diag_img"))?.notes).toBe(
      "![a](.assets/shot.png)",
    );
    expect((await store.getNote("n_img"))?.content).toBe(
      "![a](.assets/shot.png)",
    );
  });

  it("keeps external and absolute image links untouched on move", async () => {
    const l1 = await store.createFolder("Работа");
    const content =
      "![a](https://example.com/a.png) ![b](/media/b.png) ![c](.assets/c.png)";
    await store.saveNote(note("n_ext", "Внешние", content));
    await store.moveNoteToFolder("n_ext", l1.id);
    expect((await store.getNote("n_ext"))?.content).toBe(
      "![a](https://example.com/a.png) ![b](/media/b.png) ![c](../.assets/c.png)",
    );
  });
});
