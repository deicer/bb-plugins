import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import type {
  DiagramDocument,
  DiagramFolder,
  DiagramSummary,
} from "../src/types.ts";

type Host = ReturnType<typeof createFakePluginHost>;

const hosts: Host[] = [];
const tempDirs: string[] = [];

async function setup(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "flow-diagrams" });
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
    ).toEqual({ diagrams: [], folders: [] });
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
