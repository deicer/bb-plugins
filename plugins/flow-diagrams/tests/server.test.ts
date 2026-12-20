import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { bytesToBase64 } from "../src/assets.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import type {
  DiagramDocument,
  DiagramFolder,
  DiagramSummary,
  NoteDocument,
} from "../src/types.ts";

type Host = ReturnType<typeof createFakePluginHost>;

const hosts: Host[] = [];
const tempDirs: string[] = [];

async function setup(settings?: Record<string, string>): Promise<Host> {
  const host = createFakePluginHost({
    pluginId: "flow-diagrams",
    settings,
  });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

async function callRpc<T>(
  host: Host,
  method: string,
  input?: unknown,
): Promise<T> {
  return (await host.harness.behavior.callRpc(method, input)) as T;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("diagram storage RPC", () => {
  it("round-trips save, get, list and delete", async () => {
    const host = await setup();
    const doc = createDefaultDiagram("Тестовая", "diag_test");

    const saved = await callRpc<{ diagram: DiagramDocument }>(
      host,
      "diagrams_save",
      { diagram: doc },
    );
    expect(saved.diagram).toEqual(doc);

    const got = await callRpc<{ diagram: DiagramDocument }>(
      host,
      "diagrams_get",
      { id: "diag_test" },
    );
    expect(got.diagram.title).toBe("Тестовая");

    const listed = await callRpc<{ diagrams: DiagramSummary[] }>(
      host,
      "diagrams_list",
      null,
    );
    expect(listed.diagrams).toHaveLength(1);
    expect(listed.diagrams[0]).toMatchObject({
      id: "diag_test",
      title: "Тестовая",
      nodeCount: 1,
      direction: "TB",
    });

    expect(host.harness.inspection.realtimeSignals).toEqual([
      {
        channel: "diagrams-changed",
        payload: {
          action: "saved",
          diagramId: "diag_test",
          title: "Тестовая",
          updatedAt: doc.updatedAt,
        },
      },
    ]);

    const deleted = await callRpc<{ removed: boolean }>(
      host,
      "diagrams_delete",
      { id: "diag_test" },
    );
    expect(deleted.removed).toBe(true);
    expect(
      await callRpc<{ diagrams: DiagramSummary[]; folders: unknown[] }>(
        host,
        "diagrams_list",
        null,
      ),
    ).toEqual({ diagrams: [], notes: [], folders: [] });
    await expect(
      callRpc(host, "diagrams_get", { id: "diag_test" }),
    ).rejects.toThrow(/не найдена/u);
  });

  it("lists the most recently updated diagram first", async () => {
    const host = await setup();
    const older = { ...createDefaultDiagram("Старая", "diag_old"), updatedAt: 100 };
    const newer = { ...createDefaultDiagram("Новая", "diag_new"), updatedAt: 200 };
    await callRpc(host, "diagrams_save", { diagram: older });
    await callRpc(host, "diagrams_save", { diagram: newer });
    const listed = await callRpc<{ diagrams: DiagramSummary[] }>(
      host,
      "diagrams_list",
      null,
    );
    expect(listed.diagrams.map((entry) => entry.id)).toEqual([
      "diag_new",
      "diag_old",
    ]);
  });

  it("reports a delete of an unknown diagram as not removed", async () => {
    const host = await setup();
    expect(
      await callRpc<{ removed: boolean }>(host, "diagrams_delete", {
        id: "missing",
      }),
    ).toEqual({ removed: false });
  });

  it("rejects an invalid document shape", async () => {
    const host = await setup();
    await expect(
      callRpc(host, "diagrams_save", {
        diagram: { id: "broken" },
      }),
    ).rejects.toThrow(/validation|invalid/iu);
  });

  it("rejects duplicate ids and self-loops at the RPC boundary", async () => {
    const host = await setup();
    const doc = createDefaultDiagram("Дубли", "diag_dupes");
    const root = doc.nodes[0]!;
    await expect(
      callRpc(host, "diagrams_save", {
        diagram: { ...doc, nodes: [...doc.nodes, { ...root }] },
      }),
    ).rejects.toThrow(/повторяющийся id блока/u);
    await expect(
      callRpc(host, "diagrams_save", {
        diagram: {
          ...doc,
          edges: [{ id: "e1", from: root.id, to: root.id, label: null }],
        },
      }),
    ).rejects.toThrow(/самим собой/u);
    const duplicateEdges = {
      ...doc,
      nodes: [root, { ...root, id: "other" }],
      edges: [
        { id: "e1", from: root.id, to: "other", label: null },
        { id: "e2", from: root.id, to: "other", label: null },
      ],
    };
    await expect(
      callRpc(host, "diagrams_save", { diagram: duplicateEdges }),
    ).rejects.toThrow(/повторяющаяся связь/u);
  });

  it("deletes a corrupted document through RPC", async () => {
    const host = await setup();
    const doc = createDefaultDiagram("Битая", "diag_corrupt");
    await callRpc(host, "diagrams_save", { diagram: doc });
    await host.bb.storage.kv.set("diagram:diag_corrupt", "{broken");
    expect(
      await callRpc<{ removed: boolean }>(host, "diagrams_delete", {
        id: "diag_corrupt",
      }),
    ).toEqual({ removed: true });
    const listed = await callRpc<{ diagrams: DiagramSummary[] }>(
      host,
      "diagrams_list",
      null,
    );
    expect(listed.diagrams).toEqual([]);
  });
});

describe("disk RPC", () => {
  it("lists and writes files inside a chosen directory", async () => {
    const host = await setup();
    const dir = await mkdtemp(path.join(tmpdir(), "flow-rpc-"));
    tempDirs.push(dir);
    await mkdir(path.join(dir, "sub"));

    const listing = await callRpc<{
      currentDir: string;
      parentDir: string | null;
      directories: string[];
      files: string[];
    }>(host, "fs_list_dir", { path: dir });
    expect(listing.currentDir).toBe(dir);
    expect(listing.directories.map((entry) => path.basename(entry))).toEqual([
      "sub",
    ]);
    expect(listing.files).toEqual([]);

    const saved = await callRpc<{ savedPath: string; bytes: number }>(
      host,
      "fs_save_file",
      {
        dirPath: dir,
        fileName: "schema.svg",
        content: "<svg/>",
        encoding: "utf8",
      },
    );
    expect(saved.bytes).toBe(6);
    expect(await readFile(saved.savedPath, "utf8")).toBe("<svg/>");

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const written = await callRpc<{ savedPath: string; bytes: number }>(
      host,
      "fs_save_file",
      {
        dirPath: dir,
        fileName: "picture.png",
        content: png.toString("base64"),
        encoding: "base64",
      },
    );
    expect(written.bytes).toBe(png.byteLength);
    expect(await readFile(written.savedPath)).toEqual(png);

    const after = await callRpc<{ files: string[] }>(host, "fs_list_dir", {
      path: dir,
    });
    expect(after.files).toEqual(["picture.png", "schema.svg"]);
  });

  it("rejects unsafe file names over RPC", async () => {
    const host = await setup();
    const dir = await mkdtemp(path.join(tmpdir(), "flow-rpc-"));
    tempDirs.push(dir);
    await expect(
      callRpc(host, "fs_save_file", {
        dirPath: dir,
        fileName: "../evil.svg",
        content: "x",
        encoding: "utf8",
      }),
    ).rejects.toThrow(/разделители|\.\./u);
    await expect(
      callRpc(host, "fs_save_file", {
        dirPath: dir,
        fileName: "evil.sh",
        content: "x",
        encoding: "utf8",
      }),
    ).rejects.toThrow(/расширение/u);
  });
});

describe("folder RPC", () => {
  it("creates, renames and deletes folders and moves diagrams", async () => {
    const host = await setup();
    const created = await callRpc<{ folder: DiagramFolder }>(
      host,
      "folders_create",
      { name: "Работа" },
    );
    expect(created.folder.name).toBe("Работа");

    const doc = createDefaultDiagram("В папке", "diag_folder_doc");
    await callRpc(host, "diagrams_save", { diagram: doc });

    const moved = await callRpc<{ diagram: DiagramDocument }>(
      host,
      "diagrams_move_folder",
      { id: "diag_folder_doc", folderId: created.folder.id },
    );
    expect(moved.diagram.folderId).toBe(created.folder.id);

    const listed = await callRpc<{
      diagrams: DiagramSummary[];
      folders: DiagramFolder[];
    }>(host, "diagrams_list", null);
    expect(listed.folders).toHaveLength(1);
    expect(listed.diagrams[0]?.folderId).toBe(created.folder.id);

    const renamed = await callRpc<{ folder: DiagramFolder }>(
      host,
      "folders_rename",
      { id: created.folder.id, name: "Проект" },
    );
    expect(renamed.folder.name).toBe("Проект");

    await expect(
      callRpc(host, "diagrams_move_folder", {
        id: "diag_folder_doc",
        folderId: "folder_missing",
      }),
    ).rejects.toThrow(/Папка не найдена/u);
    await expect(
      callRpc(host, "folders_rename", { id: "missing", name: "Нет" }),
    ).rejects.toThrow(/Папка не найдена/u);

    expect(
      await callRpc<{ removed: boolean }>(host, "folders_delete", {
        id: created.folder.id,
      }),
    ).toEqual({ removed: true });

    const after = await callRpc<{
      diagrams: DiagramSummary[];
      notes: unknown[];
      folders: DiagramFolder[];
    }>(host, "diagrams_list", null);
    expect(after.folders).toEqual([]);
    // The diagram survived and moved back to the root.
    const stillThere = await callRpc<{ diagram: DiagramDocument }>(
      host,
      "diagrams_get",
      { id: "diag_folder_doc" },
    );
    expect(stillThere.diagram.folderId).toBeNull();

    const actions = host.harness.inspection.realtimeSignals
      .filter((signal) => signal.channel === "diagrams-changed")
      .map((signal) => (signal.payload as { action?: string }).action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "folder-created",
        "moved",
        "folder-renamed",
        "folder-deleted",
      ]),
    );
  });
});

function noteDocument(
  id: string,
  title: string,
  folderId: string | null = null,
): NoteDocument {
  return {
    id,
    title,
    content: `# ${title}\n`,
    folderId,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("standalone note RPC", () => {
  it("creates, lists, moves and deletes a note", async () => {
    const host = await setup();
    const folder = await callRpc<{ folder: DiagramFolder }>(
      host,
      "folders_create",
      { name: "Работа" },
    );
    const saved = await callRpc<{ note: NoteDocument }>(host, "notes_save", {
      note: noteDocument("note_1", "Идеи"),
    });
    expect(saved.note.title).toBe("Идеи");

    const listed = await callRpc<{
      notes: Array<{ id: string }>;
    }>(host, "diagrams_list", null);
    expect(listed.notes.map((entry) => entry.id)).toEqual(["note_1"]);

    const moved = await callRpc<{ note: NoteDocument }>(
      host,
      "notes_move_folder",
      { id: "note_1", folderId: folder.folder.id },
    );
    expect(moved.note.folderId).toBe(folder.folder.id);

    expect(
      await callRpc<{ removed: boolean }>(host, "notes_delete", {
        id: "note_1",
      }),
    ).toEqual({ removed: true });
    await expect(
      callRpc(host, "notes_get", { id: "note_1" }),
    ).rejects.toThrow(/не найдена/u);
  });

  it("supports two-level folders and rejects a third level", async () => {
    const host = await setup();
    const l1 = await callRpc<{ folder: DiagramFolder }>(
      host,
      "folders_create",
      { name: "L1" },
    );
    const l2 = await callRpc<{ folder: DiagramFolder }>(
      host,
      "folders_create",
      { name: "L2", parentId: l1.folder.id },
    );
    expect(l2.folder.parentId).toBe(l1.folder.id);
    await expect(
      callRpc(host, "folders_create", {
        name: "L3",
        parentId: l2.folder.id,
      }),
    ).rejects.toThrow(/Максимум 2 уровня/u);
  });
});

describe("storage settings RPC", () => {
  it("migrates KV to a disk folder, then back, and broadcasts storage-changed", async () => {
    const host = await setup();
    const dir = await mkdtemp(path.join(tmpdir(), "flow-settings-"));
    tempDirs.push(dir);

    const folder = await callRpc<{ folder: DiagramFolder }>(
      host,
      "folders_create",
      { name: "Работа" },
    );
    await callRpc(host, "diagrams_save", {
      diagram: {
        ...createDefaultDiagram("Схема", "diag_disk"),
        notes: "# Заметки",
        folderId: folder.folder.id,
      },
    });
    await callRpc(host, "notes_save", {
      note: noteDocument("note_disk", "Планы", folder.folder.id),
    });

    const before = await callRpc<{ mode: string }>(host, "settings_get", null);
    expect(before.mode).toBe("kv");

    const migrated = await callRpc<{
      settings: { mode: string; resolvedStorageDir: string };
      migratedFolders: number;
      migratedDiagrams: number;
      migratedNotes: number;
    }>(host, "settings_set", {
      storageDir: dir,
      defaultExportDir: dir,
      migrate: true,
    });
    expect(migrated.settings.mode).toBe("fs");
    expect(migrated).toMatchObject({
      migratedFolders: 1,
      migratedDiagrams: 1,
      migratedNotes: 1,
    });
    const files = (await readdir(dir)).sort();
    expect(files).toContain("Работа");
    expect(
      await readFile(path.join(dir, "Работа", "Схема.md"), "utf8"),
    ).toBe("# Заметки");

    const listed = await callRpc<{ diagrams: unknown[]; notes: unknown[] }>(
      host,
      "diagrams_list",
      null,
    );
    expect(listed.diagrams).toHaveLength(1);
    expect(listed.notes).toHaveLength(1);

    const back = await callRpc<{
      settings: { mode: string };
      migratedDiagrams: number;
    }>(host, "settings_set", {
      storageDir: "",
      defaultExportDir: "",
      migrate: true,
    });
    expect(back.settings.mode).toBe("kv");
    // Non-destructive: the original KV rows survived the disk migration, so
    // copying back has nothing new to add.
    expect(back.migratedDiagrams).toBe(0);
    const kvList = await callRpc<{ diagrams: unknown[] }>(
      host,
      "diagrams_list",
      null,
    );
    expect(kvList.diagrams).toHaveLength(1);

    const actions = host.harness.inspection.realtimeSignals
      .filter((signal) => signal.channel === "diagrams-changed")
      .map((signal) => (signal.payload as { action?: string }).action);
    expect(actions).toContain("storage-changed");
  });

  it("creates folders for the picker and rejects unsafe parents", async () => {
    const host = await setup();
    const dir = await mkdtemp(path.join(tmpdir(), "flow-create-"));
    tempDirs.push(dir);
    const created = await callRpc<{ createdPath: string }>(
      host,
      "fs_create_dir",
      { parentDir: dir, name: "bb-diagrams" },
    );
    expect(created.createdPath).toBe(
      path.join(await realpath(dir), "bb-diagrams"),
    );
    expect((await readdir(dir)).sort()).toContain("bb-diagrams");

    await expect(
      callRpc(host, "fs_create_dir", {
        parentDir: "relative/path",
        name: "x",
      }),
    ).rejects.toThrow(/абсолют/u);
    await expect(
      callRpc(host, "fs_create_dir", { parentDir: "/", name: "x" }),
    ).rejects.toThrow(/корень/u);
    const file = path.join(dir, "file.txt");
    await writeFile(file, "x", "utf8");
    await expect(
      callRpc(host, "fs_create_dir", { parentDir: file, name: "x" }),
    ).rejects.toThrow(/не является папкой/u);
    await expect(
      callRpc(host, "fs_create_dir", { parentDir: path.join(dir, "nope"), name: "x" }),
    ).rejects.toThrow(/не найдена/u);
  });

  it("rejects traversal, reserved and control-character names", async () => {
    const host = await setup();
    const dir = await mkdtemp(path.join(tmpdir(), "flow-invalid-"));
    tempDirs.push(dir);
    for (const name of [
      "../evil",
      "..",
      ".",
      ".hidden",
      "A/B",
      "A\\B",
      "CON",
      "con.txt",
      "bad\u0000name",
      "bad:name",
      "trailing.",
    ]) {
      await expect(
        callRpc(host, "fs_create_dir", { parentDir: dir, name }),
      ).rejects.toThrow(/Название папки|зарезервировано/u);
    }
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("settings resilience", () => {
  it("opens settings with an invalid CLI storage path and falls back to KV", async () => {
    const host = await setup({ storageDir: "/" });
    const state = await callRpc<{
      mode: string;
      storageDir: string;
      configError: string | null;
    }>(host, "settings_get", null);
    expect(state.storageDir).toBe("/");
    expect(state.mode).toBe("kv");
    expect(state.configError).toMatch(/корень/u);
  });

  it("reports an invalid export path without blocking settings", async () => {
    const host = await setup({ defaultExportDir: "relative" });
    const state = await callRpc<{
      resolvedDefaultExportDir: string;
      configError: string | null;
    }>(host, "settings_get", null);
    expect(state.resolvedDefaultExportDir).toContain("/");
    expect(state.configError).toMatch(/абсолют/u);
  });

  it("rejects a non-existing export folder", async () => {
    const host = await setup();
    const dir = await mkdtemp(path.join(tmpdir(), "flow-export-"));
    tempDirs.push(dir);
    await expect(
      callRpc(host, "settings_set", {
        storageDir: "",
        defaultExportDir: path.join(dir, "missing"),
        migrate: false,
      }),
    ).rejects.toThrow(/не найдена/u);
    const ok = await callRpc<{ settings: { resolvedDefaultExportDir: string } }>(
      host,
      "settings_set",
      { storageDir: "", defaultExportDir: dir, migrate: false },
    );
    expect(ok.settings.resolvedDefaultExportDir).toBe(path.resolve(dir));
  });

  it("publishes storage-changed exactly once", async () => {
    const host = await setup();
    const dir = await mkdtemp(path.join(tmpdir(), "flow-once-"));
    tempDirs.push(dir);
    await callRpc(host, "settings_set", {
      storageDir: dir,
      defaultExportDir: "",
      migrate: false,
    });
    const actions = host.harness.inspection.realtimeSignals.filter(
      (signal) =>
        signal.channel === "diagrams-changed" &&
        (signal.payload as { action?: string }).action === "storage-changed",
    );
    expect(actions).toHaveLength(1);
  });
});

describe("folder deletion events", () => {
  it("publishes the parent L1 as target for L2 and null for L1", async () => {
    const host = await setup();
    const l1 = await callRpc<{ folder: DiagramFolder }>(host, "folders_create", {
      name: "L1",
    });
    const l2 = await callRpc<{ folder: DiagramFolder }>(host, "folders_create", {
      name: "L2",
      parentId: l1.folder.id,
    });
    await callRpc(host, "folders_delete", { id: l2.folder.id });
    await callRpc(host, "folders_delete", { id: l1.folder.id });
    const events = host.harness.inspection.realtimeSignals
      .filter(
        (signal) =>
          signal.channel === "diagrams-changed" &&
          (signal.payload as { action?: string }).action === "folder-deleted",
      )
      .map((signal) => signal.payload as { targetFolderId?: string | null });
    expect(events[0]?.targetFolderId).toBe(l1.folder.id);
    expect(events[1]?.targetFolderId).toBeNull();
  });
});

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);

describe("assets and backlinks RPC", () => {
  it("stores an image and reads it back with the detected mime", async () => {
    const host = await setup();
    const dataBase64 = bytesToBase64(PNG_BYTES);
    const saved = await callRpc<{
      fileName: string;
      mime: string;
      bytes: number;
    }>(host, "asset_save", { dataBase64 });
    expect(saved).toMatchObject({ mime: "image/png", bytes: PNG_BYTES.length });
    expect(saved.fileName).toMatch(/\.png$/u);

    const read = await callRpc<{
      fileName: string;
      dataBase64: string;
      mime: string;
    }>(host, "asset_read", { fileName: saved.fileName });
    expect(read.dataBase64).toBe(dataBase64);
    expect(read.mime).toBe("image/png");

    await expect(
      callRpc(host, "asset_read", { fileName: "missing.png" }),
    ).rejects.toThrow(/не найдено/u);
    await expect(
      callRpc(host, "asset_save", {
        dataBase64: bytesToBase64(new TextEncoder().encode("<svg/>")),
      }),
    ).rejects.toThrow(/PNG, JPEG, WebP или GIF/u);
  });

  it("reports backlinks for a note through the RPC", async () => {
    const host = await setup();
    const note: NoteDocument = {
      id: "note_backlink",
      title: "Идеи",
      content: "# Идеи\n",
      folderId: null,
      createdAt: 1,
      updatedAt: 1,
    };
    await callRpc(host, "notes_save", { note });
    await callRpc(host, "diagrams_save", {
      diagram: {
        ...createDefaultDiagram("Схема", "diag_backlink"),
        notes: "См. [[Идеи]]",
      },
    });

    const result = await callRpc<{
      backlinks: Array<{ sourceId: string; matchKind: string }>;
    }>(host, "backlinks_get", { kind: "note", id: "note_backlink" });
    expect(result.backlinks).toHaveLength(1);
    expect(result.backlinks[0]).toMatchObject({
      sourceId: "diag_backlink",
      matchKind: "diagram-wiki",
    });
  });
});
