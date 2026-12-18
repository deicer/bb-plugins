// @vitest-environment jsdom
import {
  cleanup,
  configure,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { findBacklinks } from "../src/backlinks.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import { searchStore } from "../src/search.ts";
import {
  clampOverlayPosition,
  shapePath,
  terminalShapeRadius,
} from "../src/ui/DiagramCanvas.tsx";
import { highlightSnippet } from "../src/ui/SearchModal.tsx";
import type { DiagramStore } from "../src/storage-backend.ts";
import {
  type DiagramDocument,
  type DiagramFolder,
  type DiagramNode,
  type DiagramSummary,
  type NoteDocument,
  type NoteSummary,
  summarizeDiagram,
  summarizeNote,
} from "../src/types.ts";

// The app autosaves on a 700 ms debounce, so a 1 s default would race a busy
// CI host: give every `waitFor` room for the save plus the re-render.
configure({ asyncUtilTimeout: 4_000 });

// Modules touching @get-bb/plugin-sdk/app bind the runtime at import time, so
// app.tsx may only be imported after loadPluginApp installed it.
const app = await loadPluginApp(() => import("../app"));
const panel = app.navPanels[0]!;

beforeAll(() => {
  // jsdom has no pointer capture; the canvas only needs the API to exist.
  const element = HTMLElement.prototype as unknown as {
    setPointerCapture?: (id: number) => void;
    releasePointerCapture?: (id: number) => void;
    hasPointerCapture?: (id: number) => boolean;
  };
  element.setPointerCapture = () => undefined;
  element.releasePointerCapture = () => undefined;
  element.hasPointerCapture = () => true;
  if (typeof globalThis.PointerEvent === "undefined") {
    class PointerEventPolyfill extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    (globalThis as { PointerEvent?: unknown }).PointerEvent =
      PointerEventPolyfill;
  }
});

afterEach(cleanup);

// Panel open/closed state is persisted in localStorage; a clean slate per test
// keeps one test's collapse from leaking into the next.
beforeEach(() => {
  window.localStorage.clear();
});

interface Mounted {
  slot: RenderedSlot;
  docs: Map<string, DiagramDocument>;
  noteDocs: Map<string, NoteDocument>;
  folders: DiagramFolder[];
  saves: DiagramDocument[];
  noteSaves: NoteDocument[];
  savedFiles: string[];
  assetSaves: string[];
}

function mount(
  options: {
    subPath?: string;
    failSaves?: number;
    folders?: DiagramFolder[];
    diagramNotes?: string;
    standaloneNotes?: NoteDocument[];
    diagramFolderId?: string | null;
    settingsResolvedDir?: string;
    fsListFailPaths?: string[];
    noteGetDelayById?: Record<string, number>;
    assetSaveDelayMs?: number;
    backlinksDelayMs?: number;
    firstNodePatch?: Partial<DiagramDocument["nodes"][number]>;
    /** Patched LAST, so a test can build a frame-only / empty document. */
    firstDocPatch?: Partial<DiagramDocument>;
  } = {},
): Mounted {
  const baseFirst = createDefaultDiagram("Первая", "diag_a");
  const first: DiagramDocument = {
    ...baseFirst,
    nodes:
      options.firstNodePatch === undefined
        ? baseFirst.nodes
        : baseFirst.nodes.map((node) => ({
            ...node,
            ...options.firstNodePatch,
          })),
    notes: options.diagramNotes ?? "",
    folderId: options.diagramFolderId ?? null,
    ...(options.firstDocPatch ?? {}),
  };
  const second = createDefaultDiagram("Вторая", "diag_b");
  const docs = new Map<string, DiagramDocument>([
    [first.id, first],
    [second.id, second],
  ]);
  const folderList = [...(options.folders ?? [])];
  const noteDocs = new Map<string, NoteDocument>(
    (options.standaloneNotes ?? []).map((note) => [note.id, note]),
  );
  const saves: DiagramDocument[] = [];
  const noteSaves: NoteDocument[] = [];
  const savedFiles: string[] = [];
  const assetSaves: string[] = [];
  let failuresLeft = options.failSaves ?? 0;
  const summaries = (): DiagramSummary[] =>
    [...docs.values()].map(summarizeDiagram);
  const noteSummaries = (): NoteSummary[] =>
    [...noteDocs.values()].map(summarizeNote);
  const folders = (): DiagramFolder[] =>
    [...folderList].sort((a, b) =>
      a.name.localeCompare(b.name, "ru", { sensitivity: "base" }),
    );

  const slot = renderSlot(
    { component: panel.component },
    { subPath: options.subPath ?? "" },
    {
      rpc: {
        diagrams_list: () => ({
          diagrams: summaries(),
          notes: noteSummaries(),
          folders: folders(),
        }),
        notes_get: async ({ id }: { id: string }) => {
          const delay = options.noteGetDelayById?.[id];
          if (delay !== undefined) {
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
          const note = noteDocs.get(id);
          if (note === undefined) throw new Error("Заметка не найдена");
          return { note };
        },
        notes_save: ({ note }: { note: NoteDocument }) => {
          noteSaves.push(note);
          noteDocs.set(note.id, note);
          return { note };
        },
        notes_delete: ({ id }: { id: string }) => ({
          removed: noteDocs.delete(id),
        }),
        search_store: async ({
          query,
          limit,
        }: {
          query: string;
          limit?: number;
        }) => {
          const store = {
            listDiagrams: async () => summaries(),
            getDiagram: async (id: string) => docs.get(id) ?? null,
            listNotes: async () => noteSummaries(),
            getNote: async (id: string) => noteDocs.get(id) ?? null,
          } as unknown as DiagramStore;
          return { hits: await searchStore(store, query, limit ?? 50) };
        },
        backlinks_get: async ({
          kind,
          id,
        }: {
          kind: "diagram" | "note";
          id: string;
        }) => {
          const store = {
            listDiagrams: async () => summaries(),
            getDiagram: async (diagramId: string) =>
              docs.get(diagramId) ?? null,
            listNotes: async () => noteSummaries(),
            getNote: async (noteId: string) => noteDocs.get(noteId) ?? null,
          } as unknown as DiagramStore;
          if (options.backlinksDelayMs !== undefined) {
            await new Promise((resolve) =>
              setTimeout(resolve, options.backlinksDelayMs),
            );
          }
          return { backlinks: await findBacklinks(store, kind, id) };
        },
        asset_save: async ({ dataBase64 }: { dataBase64: string }) => {
          if (options.assetSaveDelayMs !== undefined) {
            await new Promise((resolve) =>
              setTimeout(resolve, options.assetSaveDelayMs),
            );
          }
          assetSaves.push(dataBase64);
          return { fileName: "img_test.png", mime: "image/png", bytes: 12 };
        },
        asset_read: ({ fileName }: { fileName: string }) => ({
          fileName,
          dataBase64: "AAAA",
          mime: "image/png",
        }),
        notes_move_folder: ({
          id,
          folderId,
        }: {
          id: string;
          folderId: string | null;
        }) => {
          const note = noteDocs.get(id);
          if (note === undefined) throw new Error("Заметка не найдена");
          const updated = { ...note, folderId };
          noteDocs.set(id, updated);
          return { note: updated };
        },
        settings_get: () => ({
          storageDir: options.settingsResolvedDir ?? "",
          resolvedStorageDir: options.settingsResolvedDir ?? "",
          mode: options.settingsResolvedDir ? "fs" : "kv",
          defaultExportDir: "",
          resolvedDefaultExportDir: "/home",
          activeDiagramCount: docs.size,
          activeNoteCount: noteDocs.size,
          kvDiagramCount: docs.size,
          kvNoteCount: noteDocs.size,
          suggestedDir: "/home/Documents/bb-diagrams",
          configError: null,
        }),
        settings_set: ({
          storageDir,
          defaultExportDir,
        }: {
          storageDir: string;
          defaultExportDir: string;
        }) => ({
          settings: {
            storageDir,
            resolvedStorageDir: storageDir,
            mode: storageDir === "" ? "kv" : "fs",
            defaultExportDir,
            resolvedDefaultExportDir: defaultExportDir || "/home",
            activeDiagramCount: docs.size,
            activeNoteCount: noteDocs.size,
            kvDiagramCount: docs.size,
            kvNoteCount: noteDocs.size,
            suggestedDir: "/home/Documents/bb-diagrams",
            configError: null,
          },
          migratedFolders: 0,
          migratedDiagrams: 0,
          migratedNotes: 0,
        }),
        folders_create: ({
          name,
          parentId,
        }: {
          name: string;
          parentId?: string | null;
        }) => {
          if (parentId != null) {
            const parent = folderList.find((entry) => entry.id === parentId);
            if (parent === undefined) throw new Error("Папка не найдена");
            if (parent.parentId !== null) {
              throw new Error("Максимум 2 уровня вложенности папок");
            }
          }
          const folder: DiagramFolder = {
            id: `folder_${folderList.length + 1}`,
            name,
            parentId: parentId ?? null,
            createdAt: 1,
            updatedAt: 1,
          };
          folderList.push(folder);
          return { folder };
        },
        folders_rename: ({ id, name }: { id: string; name: string }) => {
          const folder = folderList.find((entry) => entry.id === id);
          if (folder === undefined) throw new Error("Папка не найдена");
          folder.name = name;
          return { folder };
        },
        folders_delete: ({ id }: { id: string }) => {
          const existed = folderList.some((folder) => folder.id === id);
          const remaining = folderList.filter((folder) => folder.id !== id);
          folderList.length = 0;
          folderList.push(...remaining);
          for (const [docId, document] of docs) {
            if (document.folderId === id) {
              docs.set(docId, { ...document, folderId: null });
            }
          }
          return { removed: existed };
        },
        diagrams_move_folder: ({
          id,
          folderId,
        }: {
          id: string;
          folderId: string | null;
        }) => {
          const document = docs.get(id);
          if (document === undefined) throw new Error("Диаграмма не найдена");
          const updated = { ...document, folderId };
          docs.set(id, updated);
          return { diagram: updated };
        },
        diagrams_get: ({ id }: { id: string }) => {
          const diagram = docs.get(id);
          if (diagram === undefined) throw new Error(`нет диаграммы ${id}`);
          return { diagram };
        },
        diagrams_save: ({ diagram }: { diagram: DiagramDocument }) => {
          if (failuresLeft > 0) {
            failuresLeft -= 1;
            throw new Error("network down");
          }
          saves.push(diagram);
          docs.set(diagram.id, diagram);
          return { diagram };
        },
        diagrams_delete: ({ id }: { id: string }) => ({
          removed: docs.delete(id),
        }),
        fs_list_dir: ({ path }: { path?: string }) => {
          if (path !== undefined && options.fsListFailPaths?.includes(path)) {
            throw new Error("Каталог не найден");
          }
          return {
            currentDir: path ?? "/tmp",
            parentDir: "/",
            shortcuts: [],
            directories: [],
            files: ["existing.svg"],
          };
        },
        fs_save_file: ({
          fileName,
        }: {
          fileName: string;
        }) => {
          savedFiles.push(fileName);
          return { savedPath: `/tmp/${fileName}`, bytes: 1 };
        },
      } as never,
      pluginId: "flow-diagrams",
    },
  );
  return {
    slot,
    docs,
    noteDocs,
    folders: folderList,
    saves,
    noteSaves,
    savedFiles,
    assetSaves,
  };
}

function rpcCalls(slot: RenderedSlot, method: string) {
  return slot.inspection.rpcCalls.filter((call) => call.method === method);
}

async function selectRoot(mounted: Mounted): Promise<void> {
  const node = await mounted.slot.findByRole("button", {
    name: "Блок: Старт",
  });
  fireEvent.pointerDown(node, { button: 0, pointerId: 1 });
  fireEvent.pointerUp(node, { button: 0, pointerId: 1 });
}

describe("+ branching UX", () => {
  it("a rapid double-click on + never opens the parent textarea", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    const plus = await mounted.slot.findByRole("button", {
      name: "Добавить ветку",
    });

    fireEvent.click(plus);
    fireEvent.click(plus);
    fireEvent.doubleClick(plus);

    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Текст блока")).toBeNull();
    });
    expect(mounted.slot.getAllByText("Новый блок").length).toBeGreaterThan(1);
  });

  it("shows + on hover without selecting the block", async () => {
    const mounted = mount();
    const node = await mounted.slot.findByRole("button", {
      name: "Блок: Старт",
    });
    expect(mounted.slot.queryByRole("button", { name: "Добавить ветку" })).toBeNull();
    fireEvent.pointerEnter(node);
    fireEvent.pointerOver(node);
    expect(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    ).toBeTruthy();
  });
});

describe("unsaved edits are flushed", () => {
  it("saves before switching to another diagram", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    const plus = await mounted.slot.findByRole("button", {
      name: "Добавить ветку",
    });
    fireEvent.click(plus);

    fireEvent.click(await mounted.slot.findByLabelText("Открыть «Вторая»"));

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_get").some(
        (call) => (call.input as { id?: string }).id === "diag_b",
      )).toBe(true);
    });

    const saves = rpcCalls(mounted.slot, "diagrams_save");
    expect(saves).toHaveLength(1);
    const savedDoc = (saves[0]?.input as { diagram: DiagramDocument }).diagram;
    expect(savedDoc.id).toBe("diag_a");
    expect(savedDoc.nodes.length).toBeGreaterThan(1);

    const calls = mounted.slot.inspection.rpcCalls.map((call) => call.method);
    expect(calls.indexOf("diagrams_save")).toBeLessThan(
      calls.lastIndexOf("diagrams_get"),
    );
  });

  it("saves before creating a new diagram", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );

    const newButtons = await mounted.slot.findAllByLabelText("Новая диаграмма");
    fireEvent.click(newButtons[newButtons.length - 1] as HTMLElement);

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_save").length).toBeGreaterThan(1);
    });
    const saves = rpcCalls(mounted.slot, "diagrams_save").map(
      (call) => (call.input as { diagram: DiagramDocument }).diagram,
    );
    expect(saves[0]?.id).toBe("diag_a");
    expect(saves[0]?.nodes.length).toBeGreaterThan(1);
    expect(saves[saves.length - 1]?.id).not.toBe("diag_a");
  });
});

describe("realtime and local state", () => {
  it("does not reload the open diagram while it has unsaved edits", async () => {
    const mounted = mount();
    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_get")).toHaveLength(1);
    });
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );

    const getsBefore = rpcCalls(mounted.slot, "diagrams_get").length;
    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "saved",
      diagramId: "diag_a",
      title: "Первая",
      updatedAt: Date.now() + 5_000,
    });
    expect(rpcCalls(mounted.slot, "diagrams_get").length).toBe(getsBefore);
  });
});

describe("disk save modal", () => {
  it("submits on Enter and warns about an existing file", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });

    fireEvent.click(
      await mounted.slot.findByRole("button", { name: /^Сохранить$/u }),
    );
    fireEvent.click(
      await mounted.slot.findByRole("menuitem", { name: "SVG" }),
    );

    const nameInput = await mounted.slot.findByLabelText("Имя файла");
    fireEvent.change(nameInput, { target: { value: "existing.svg" } });

    await mounted.slot.findByText(/уже есть/u);
    fireEvent.keyDown(nameInput, { key: "Enter" });

    await waitFor(() => {
      expect(mounted.savedFiles).toContain("existing.svg");
    });
    expect(rpcCalls(mounted.slot, "fs_list_dir").length).toBeGreaterThan(0);
  });
});

describe("inline delete confirmation", () => {
  it("requires a second click before deleting a diagram", async () => {
    const mounted = mount();
    await mounted.slot.findByLabelText("Удалить «Первая»");

    const deleteButton = await mounted.slot.findByLabelText("Удалить «Первая»");
    fireEvent.click(deleteButton);
    expect(rpcCalls(mounted.slot, "diagrams_delete")).toHaveLength(0);

    const confirmButton = await mounted.slot.findByLabelText(
      "Подтвердить удаление «Первая»",
    );
    fireEvent.click(confirmButton);
    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_delete")).toHaveLength(1);
    });
  });
});

describe("import and unmount safety", () => {
  it("imports JSON under a fresh id and keeps the existing diagram", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });

    const imported = createDefaultDiagram("Импорт", "diag_a");
    const file = new File([JSON.stringify(imported)], "diagram.flow.json", {
      type: "application/json",
    });
    Object.defineProperty(file, "text", {
      value: async () => JSON.stringify(imported),
    });
    const input = mounted.slot.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(mounted.saves).toHaveLength(1);
    });
    expect(mounted.saves[0]?.id).not.toBe("diag_a");
    expect(mounted.docs.has("diag_a")).toBe(true);
    expect(mounted.saves[0]?.title).toBe("Импорт");
  });

  it("flushes the pending snapshot when the panel unmounts", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );

    mounted.slot.lifecycle.unmount();
    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_save")).toHaveLength(1);
    });
    const saved = rpcCalls(mounted.slot, "diagrams_save")[0]?.input as {
      diagram: DiagramDocument;
    };
    expect(saved.diagram.nodes.length).toBeGreaterThan(1);
  });
});

describe("dragging", () => {
  it("cancels a pointer-cancelled drag and commits a completed one", async () => {
    const mounted = mount();
    const node = await mounted.slot.findByRole("button", {
      name: "Блок: Старт",
    });

    fireEvent.pointerDown(node, {
      button: 0,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(node, {
      pointerId: 1,
      clientX: 160,
      clientY: 130,
    });
    fireEvent.pointerCancel(node, { pointerId: 1 });
    expect(mounted.saves).toHaveLength(0);

    fireEvent.pointerDown(node, {
      button: 0,
      pointerId: 2,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(node, {
      pointerId: 2,
      clientX: 160,
      clientY: 130,
    });
    fireEvent.pointerUp(node, { pointerId: 2, clientX: 160, clientY: 130 });

    await waitFor(() => {
      expect(mounted.saves).toHaveLength(1);
    });
    const moved = mounted.saves[0]?.nodes[0];
    expect(moved?.manualPosition).toBe(true);
    expect(moved?.x).not.toBe(0);
  });
});

describe("hover bridge for the + button", () => {
  it("survives the gap, stays while hovering the bridge, then hides", async () => {
    const mounted = mount();
    const node = await mounted.slot.findByRole("button", {
      name: "Блок: Старт",
    });
    fireEvent.pointerEnter(node);
    fireEvent.pointerOver(node);
    await mounted.slot.findByRole("button", { name: "Добавить ветку" });

    fireEvent.pointerLeave(node);
    fireEvent.pointerOut(node);
    // Inside the 150 ms grace window the button is still there.
    expect(
      mounted.slot.queryByRole("button", { name: "Добавить ветку" }),
    ).not.toBeNull();

    const bridge = mounted.slot.container.querySelector(
      "[data-flow-plus-bridge]",
    ) as HTMLElement;
    expect(bridge).not.toBeNull();
    fireEvent.pointerEnter(bridge);
    fireEvent.pointerOver(bridge);

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(
      mounted.slot.queryByRole("button", { name: "Добавить ветку" }),
    ).not.toBeNull();

    fireEvent.pointerLeave(bridge);
    fireEvent.pointerOut(bridge);
    await waitFor(
      () => {
        expect(
          mounted.slot.queryByRole("button", { name: "Добавить ветку" }),
        ).toBeNull();
      },
      { timeout: 1_000 },
    );
  });
});

describe("failed autosave recovery", () => {
  it("retries the unsaved snapshot when switching diagrams", async () => {
    const mounted = mount({ failSaves: 1 });
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_save")).toHaveLength(1);
    });
    expect(mounted.saves).toHaveLength(0);

    fireEvent.click(await mounted.slot.findByLabelText("Открыть «Вторая»"));

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_save")).toHaveLength(2);
    });
    expect(mounted.saves).toHaveLength(1);
    expect(mounted.saves[0]?.id).toBe("diag_a");
    expect(mounted.saves[0]?.nodes.length).toBeGreaterThan(1);
    await waitFor(() => {
      expect(
        rpcCalls(mounted.slot, "diagrams_get").some(
          (call) => (call.input as { id?: string }).id === "diag_b",
        ),
      ).toBe(true);
    });
  });
});

describe("empty filename", () => {
  it("ignores Enter when the filename is blank", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: /^Сохранить$/u }),
    );
    fireEvent.click(await mounted.slot.findByRole("menuitem", { name: "SVG" }));

    const input = (await mounted.slot.findByLabelText(
      "Имя файла",
    )) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mounted.savedFiles).toHaveLength(0);
    expect(input.value).toBe("   ");
  });
});

function stubMatchMedia(matches: boolean): () => void {
  const original = (window as { matchMedia?: unknown }).matchMedia;
  (window as { matchMedia?: unknown }).matchMedia = (query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  });
  return () => {
    (window as { matchMedia?: unknown }).matchMedia = original;
  };
}

const FOLDER: DiagramFolder = {
  id: "folder_1",
  name: "Работа",
  parentId: null,
  createdAt: 1,
  updatedAt: 1,
};

describe("folders UI", () => {
  it("creates a diagram inside a folder", async () => {
    const mounted = mount({ folders: [FOLDER] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Создать диаграмму в папке «Работа»"),
    );
    await waitFor(() => {
      expect(mounted.saves).toHaveLength(1);
    });
    expect(mounted.saves[0]?.folderId).toBe(FOLDER.id);
  });

  it("moves a diagram into a folder through the row menu and collapses it", async () => {
    const mounted = mount({ folders: [FOLDER] });
    await mounted.slot.findByLabelText("Открыть «Первая»");

    fireEvent.click(
      mounted.slot.getByLabelText("Переместить «Первая» в папку"),
    );
    const menu = await mounted.slot.findByRole("menu", {
      name: "Папка для «Первая»",
    });
    // Portaled out of the scrollable sidebar with a fixed position.
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe("fixed");
    fireEvent.click(await mounted.slot.findByRole("menuitem", { name: "Работа" }));

    await waitFor(() => {
      expect(
        rpcCalls(mounted.slot, "diagrams_move_folder"),
      ).toHaveLength(1);
    });
    expect(mounted.docs.get("diag_a")?.folderId).toBe(FOLDER.id);
    expect(
      await mounted.slot.findByLabelText("Папка «Работа», 1 диаграмм"),
    ).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Свернуть папку «Работа»"));
    expect(mounted.slot.queryByLabelText("Открыть «Первая»")).toBeNull();
    fireEvent.click(mounted.slot.getByLabelText("Развернуть папку «Работа»"));
    expect(await mounted.slot.findByLabelText("Открыть «Первая»")).toBeTruthy();
  });

  it("moves a diagram into a folder by drag and drop", async () => {
    const mounted = mount({ folders: [FOLDER] });
    const row = await mounted.slot.findByLabelText("Открыть «Первая»");
    const data: Record<string, string> = {};
    const dataTransfer = {
      setData: (type: string, value: string) => {
        data[type] = value;
      },
      getData: (type: string) => data[type] ?? "",
      effectAllowed: "move",
      dropEffect: "move",
    };

    fireEvent.dragStart(row, { dataTransfer });
    const folderRow = mounted.slot.getByLabelText("Папка «Работа», 0 диаграмм");
    const target = folderRow.closest("li") as HTMLElement;
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_move_folder")).toHaveLength(1);
    });
    expect(mounted.docs.get("diag_a")?.folderId).toBe(FOLDER.id);
  });

  it("moves a diagram back to the root through the menu", async () => {
    const mounted = mount({ folders: [FOLDER] });
    mounted.docs.set("diag_a", {
      ...(mounted.docs.get("diag_a") as DiagramDocument),
      folderId: FOLDER.id,
    });
    const row = await mounted.slot.findByLabelText("Переместить «Первая» в папку");
    fireEvent.click(row);
    fireEvent.click(
      await mounted.slot.findByRole("menuitem", { name: "Без папки" }),
    );
    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_move_folder")).toHaveLength(1);
    });
    expect(mounted.docs.get("diag_a")?.folderId).toBeNull();
  });

  it("deletes a folder after a second click and keeps its diagrams", async () => {
    const mounted = mount({ folders: [FOLDER] });
    await mounted.slot.findByLabelText("Открыть «Первая»");

    fireEvent.click(mounted.slot.getByLabelText("Удалить папку «Работа»"));
    expect(rpcCalls(mounted.slot, "folders_delete")).toHaveLength(0);
    fireEvent.click(
      mounted.slot.getByLabelText("Подтвердить удаление папки «Работа»"),
    );

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "folders_delete")).toHaveLength(1);
    });
    expect(
      mounted.slot.queryByLabelText("Удалить папку «Работа»"),
    ).toBeNull();
    expect(await mounted.slot.findByLabelText("Открыть «Первая»")).toBeTruthy();
    expect(mounted.docs.has("diag_a")).toBe(true);
  });

  it("creates a folder from the sidebar", async () => {
    const mounted = mount();
    fireEvent.click(await mounted.slot.findByLabelText("Создать папку"));
    const input = mounted.slot.getByLabelText("Название новой папки");
    fireEvent.change(input, { target: { value: "Новая" } });
    fireEvent.keyDown(input, { key: "Enter" });
    // Blur follows Enter; only one RPC may be issued.
    fireEvent.blur(input);

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "folders_create")).toHaveLength(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rpcCalls(mounted.slot, "folders_create")).toHaveLength(1);
    expect(await mounted.slot.findByText("Новая")).toBeTruthy();
  });
});

describe("right panel", () => {
  it("starts on notes on a desktop viewport", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ diagramNotes: "# План" });
      expect(
        await mounted.slot.findByLabelText("Текст заметок в Markdown"),
      ).toBeTruthy();
      expect(mounted.slot.getByText("Заметки .md")).toBeTruthy();
      expect(mounted.slot.getByText("Код UML")).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("starts hidden on narrow screens and toggles notes and UML in one click", async () => {
    const mounted = mount();
    await mounted.slot.findByLabelText("Открыть «Первая»");
    expect(
      mounted.slot.queryByLabelText("Текст заметок в Markdown"),
    ).toBeNull();

    fireEvent.click(mounted.slot.getByLabelText("Заметки Markdown"));
    expect(
      await mounted.slot.findByLabelText("Текст заметок в Markdown"),
    ).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Код UML"));
    expect(await mounted.slot.findByText("UML Activity")).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Скрыть правую панель"));
    await waitFor(() => {
      expect(mounted.slot.queryByText("UML Activity")).toBeNull();
    });
  });

  it("edits notes without adding canvas undo history and toggles a checkbox", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ diagramNotes: "- [ ] Пункт" });
      const textarea = await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      );
      fireEvent.change(textarea, { target: { value: "- [ ] Пункт\n- [x] Ещё" } });

      const undoButton = mounted.slot.getByLabelText("Отменить (⌘Z)") as HTMLButtonElement;
      expect(undoButton.disabled).toBe(true);

      fireEvent.click(mounted.slot.getByText("Просмотр"));
      fireEvent.click(
        await mounted.slot.findByRole("checkbox", {
          name: "Отметить пункт выполненным",
        }),
      );

      mounted.slot.lifecycle.unmount();
      await waitFor(() => {
        expect(mounted.saves.length).toBeGreaterThan(0);
      });
      expect(mounted.saves.at(-1)?.notes).toContain("- [x] Пункт");
    } finally {
      restore();
    }
  });
});

describe("undo keeps non-canvas fields", () => {
  it("restores the canvas but not notes or the folder", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ folders: [FOLDER] });
      await selectRoot(mounted);
      fireEvent.click(
        await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
      );

      const textarea = await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      );
      fireEvent.change(textarea, {
        target: { value: "# Важная заметка" },
      });

      fireEvent.click(
        mounted.slot.getByLabelText("Переместить «Первая» в папку"),
      );
      fireEvent.click(
        await mounted.slot.findByRole("menuitem", { name: "Работа" }),
      );
      await waitFor(() => {
        expect(
          rpcCalls(mounted.slot, "diagrams_move_folder"),
        ).toHaveLength(1);
      });

      fireEvent.click(mounted.slot.getByLabelText("Отменить (⌘Z)"));
      await waitFor(() => {
        expect(mounted.slot.queryByText("Новый блок")).toBeNull();
      });
      expect((textarea as HTMLTextAreaElement).value).toBe(
        "# Важная заметка",
      );

      mounted.slot.lifecycle.unmount();
      await waitFor(() => {
        expect(mounted.saves.length).toBeGreaterThan(0);
      });
      const saved = mounted.saves.at(-1) as DiagramDocument;
      expect(saved.nodes).toHaveLength(1);
      expect(saved.notes).toBe("# Важная заметка");
      expect(saved.folderId).toBe(FOLDER.id);
    } finally {
      restore();
    }
  });
});

describe("realtime folder events", () => {
  it("patches only folderId on moved and keeps unsaved canvas edits", async () => {
    const mounted = mount({ folders: [FOLDER] });
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    const getsBefore = rpcCalls(mounted.slot, "diagrams_get").length;

    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "moved",
      diagramId: "diag_a",
      folderId: FOLDER.id,
    });

    expect(rpcCalls(mounted.slot, "diagrams_get").length).toBe(getsBefore);
    expect(mounted.slot.getAllByText("Новый блок")).toHaveLength(1);

    mounted.slot.lifecycle.unmount();
    await waitFor(() => {
      expect(mounted.saves.length).toBeGreaterThan(0);
    });
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.nodes).toHaveLength(2);
    expect(saved.folderId).toBe(FOLDER.id);
  });

  it("does not write again for a clean document after moved", async () => {
    const mounted = mount({ folders: [FOLDER] });
    await mounted.slot.findByLabelText("Открыть «Первая»");

    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "moved",
      diagramId: "diag_a",
      folderId: FOLDER.id,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    mounted.slot.lifecycle.unmount();
    expect(mounted.saves).toHaveLength(0);
  });

  it("patches only folderId on folder-deleted and keeps unsaved notes", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ folders: [FOLDER] });
      await mounted.slot.findByLabelText("Открыть «Первая»");

      fireEvent.click(
        mounted.slot.getByLabelText("Переместить «Первая» в папку"),
      );
      fireEvent.click(
        await mounted.slot.findByRole("menuitem", { name: "Работа" }),
      );
      await waitFor(() => {
        expect(
          rpcCalls(mounted.slot, "diagrams_move_folder"),
        ).toHaveLength(1);
      });

      const textarea = await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      );
      fireEvent.change(textarea, { target: { value: "# Черновик" } });

      await mounted.slot.behavior.emitRealtime("diagrams-changed", {
        action: "folder-deleted",
        folderId: FOLDER.id,
      });
      expect((textarea as HTMLTextAreaElement).value).toBe("# Черновик");

      mounted.slot.lifecycle.unmount();
      await waitFor(() => {
        expect(mounted.saves.length).toBeGreaterThan(0);
      });
      const saved = mounted.saves.at(-1) as DiagramDocument;
      expect(saved.folderId).toBeNull();
      expect(saved.notes).toBe("# Черновик");
    } finally {
      restore();
    }
  });
});

describe("disabled control tooltips", () => {
  it("shows a tooltip on the disabled Undo button", async () => {
    const mounted = mount();
    await mounted.slot.findByLabelText("Открыть «Первая»");

    const undo = mounted.slot.getByLabelText(
      "Отменить (⌘Z)",
    ) as HTMLButtonElement;
    expect(undo.disabled).toBe(true);
    fireEvent.pointerEnter(undo.parentElement as HTMLElement);

    const tooltip = await mounted.slot.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Отменить последнее изменение холста");
  });
});

describe("status bar", () => {
  it("renders the direction in Russian", async () => {
    const mounted = mount();
    await mounted.slot.findByLabelText("Открыть «Первая»");
    expect(mounted.slot.container.textContent).toContain("блоков · Вниз");
    fireEvent.click(
      mounted.slot.getByLabelText("Направление роста веток"),
    );
    await waitFor(() => {
      expect(mounted.slot.container.textContent).toContain("блоков · Вправо");
    });
  });
});

const NOTE: NoteDocument = {
  id: "note_1",
  title: "Идеи",
  content: "# Идеи\n- [ ] шаг",
  folderId: null,
  createdAt: 1,
  updatedAt: 1,
};

describe("standalone .md notes", () => {
  it("creates a note and edits it with auto-save", async () => {
    const mounted = mount();
    fireEvent.click(await mounted.slot.findByLabelText("Новая заметка .md"));

    await waitFor(() => {
      expect(mounted.noteSaves).toHaveLength(1);
    });
    const textarea = await mounted.slot.findByLabelText(
      "Текст заметки Markdown",
    );
    fireEvent.change(textarea, { target: { value: "# Черновик" } });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => {
      expect(mounted.noteSaves.length).toBeGreaterThan(1);
    });
    expect(mounted.noteSaves.at(-1)?.content).toBe("# Черновик");
  });

  it("flushes note edits before switching to a diagram", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    const textarea = await mounted.slot.findByLabelText(
      "Текст заметки Markdown",
    );
    fireEvent.change(textarea, { target: { value: "# Обновлено" } });

    fireEvent.click(await mounted.slot.findByLabelText("Открыть «Первая»"));
    await waitFor(() => {
      expect(mounted.noteSaves.length).toBeGreaterThan(0);
    });
    expect(mounted.noteSaves.at(-1)?.content).toBe("# Обновлено");
    expect(await mounted.slot.findByRole("button", { name: "Блок: Старт" })).toBeTruthy();
  });

  it("moves and deletes a note from the sidebar", async () => {
    const mounted = mount({ folders: [FOLDER], standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Переместить заметку «Идеи» в папку"),
    );
    fireEvent.click(await mounted.slot.findByRole("menuitem", { name: "Работа" }));
    await waitFor(() => {
      expect(mounted.noteDocs.get("note_1")?.folderId).toBe(FOLDER.id);
    });

    fireEvent.click(await mounted.slot.findByLabelText("Удалить заметку «Идеи»"));
    fireEvent.click(
      await mounted.slot.findByLabelText("Подтвердить удаление заметки «Идеи»"),
    );
    await waitFor(() => {
      expect(mounted.noteDocs.has("note_1")).toBe(false);
    });
  });

  it("toggles a checkbox in the preview and saves it", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    fireEvent.click(await mounted.slot.findByText("Просмотр"));
    expect(
      mounted.slot.queryByLabelText("Жирный текст (**текст**)"),
    ).toBeNull();
    fireEvent.click(
      await mounted.slot.findByRole("checkbox", {
        name: "Отметить пункт выполненным",
      }),
    );
    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.content).toContain("- [x] шаг");
    });
  });
});

describe("two-level folders UI", () => {
  const L1: DiagramFolder = { ...FOLDER };
  const L2: DiagramFolder = {
    id: "folder_2",
    name: "Backend",
    parentId: FOLDER.id,
    createdAt: 1,
    updatedAt: 1,
  };

  it("renders a subfolder and only L1 offers + Подпапка", async () => {
    const mounted = mount({ folders: [L1, L2] });
    await mounted.slot.findByText("Backend");
    expect(
      mounted.slot.getByLabelText("Создать подпапку в «Работа»"),
    ).toBeTruthy();
    expect(
      mounted.slot.queryByLabelText("Создать подпапку в «Backend»"),
    ).toBeNull();

    // Collapse the parent first: creating a subfolder must reveal it again.
    fireEvent.click(mounted.slot.getByLabelText("Свернуть папку «Работа»"));
    expect(mounted.slot.queryByText("Backend")).toBeNull();
    fireEvent.click(mounted.slot.getByLabelText("Создать подпапку в «Работа»"));
    const input = mounted.slot.getByLabelText("Название новой папки");
    expect(
      (input as HTMLInputElement).placeholder,
    ).toBe("Название подпапки в «Работа»");
    fireEvent.change(input, { target: { value: "Новая" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "folders_create")).toHaveLength(1);
    });
    const call = rpcCalls(mounted.slot, "folders_create")[0]?.input as {
      parentId?: string | null;
    };
    expect(call.parentId).toBe(FOLDER.id);
    expect(await mounted.slot.findByText("Новая")).toBeTruthy();
  });

  it("offers subfolders in the move menu", async () => {
    const mounted = mount({ folders: [L1, L2] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Переместить «Первая» в папку"),
    );
    const submenuItem = await mounted.slot.findByRole("menuitem", {
      name: "Backend",
    });
    fireEvent.click(submenuItem);
    await waitFor(() => {
      expect(
        rpcCalls(mounted.slot, "diagrams_move_folder"),
      ).toHaveLength(1);
    });
    const call = rpcCalls(mounted.slot, "diagrams_move_folder")[0]?.input as {
      folderId: string | null;
    };
    expect(call.folderId).toBe(L2.id);
  });
});

describe("storage settings", () => {
  it("opens from the sidebar footer and saves the disk folder", async () => {
    const mounted = mount();
    fireEvent.click(await mounted.slot.findByLabelText("Настройки хранения"));

    const dialog = await mounted.slot.findByRole("dialog", {
      name: "Настройки хранения диаграмм",
    });
    const input = within(dialog).getByLabelText(
      "Папка хранения (пусто — база BB)",
    );
    fireEvent.change(input, { target: { value: "~/Documents/bb-diagrams" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));

    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "settings_set")).toHaveLength(1);
    });
    const call = rpcCalls(mounted.slot, "settings_set")[0]?.input as {
      storageDir: string;
      migrate: boolean;
    };
    expect(call.storageDir).toBe("~/Documents/bb-diagrams");
    // Source has diagrams, so migration is checked by default.
    expect(call.migrate).toBe(true);
  });

  it("refreshes the catalog on storage-changed", async () => {
    const mounted = mount();
    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_list").length).toBeGreaterThan(0);
    });
    const before = rpcCalls(mounted.slot, "diagrams_list").length;
    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "storage-changed",
      mode: "fs",
    });
    expect(rpcCalls(mounted.slot, "diagrams_list").length).toBeGreaterThan(
      before,
    );
  });

  it("registers the storage settings section", async () => {
    const app = await loadPluginApp(() => import("../app"));
    expect(app.settingsSections.map((section) => section.id)).toContain(
      "storage",
    );
  });
});

describe("standalone note safety", () => {
  it("flushes note edits before creating a diagram", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    fireEvent.change(await mounted.slot.findByLabelText("Текст заметки Markdown"), {
      target: { value: "# Перед диаграммой" },
    });

    const newButtons = await mounted.slot.findAllByLabelText("Новая диаграмма");
    fireEvent.click(newButtons[newButtons.length - 1] as HTMLElement);

    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.content).toBe("# Перед диаграммой");
    });
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Текст заметки Markdown")).toBeNull();
    });
  });

  it("does not mutate the hidden diagram from note preview shortcuts", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    fireEvent.click(await mounted.slot.findByText("Просмотр"));
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.keyDown(window, { key: "Backspace" });
    fireEvent.keyDown(window, { key: "z", metaKey: true });

    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(rpcCalls(mounted.slot, "diagrams_save")).toHaveLength(0);
  });

  it("deletes a note only after a second click", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    fireEvent.click(await mounted.slot.findByLabelText("Удалить заметку"));
    expect(mounted.noteDocs.has("note_1")).toBe(true);
    fireEvent.click(
      await mounted.slot.findByLabelText("Подтвердить удаление заметки"),
    );
    await waitFor(() => {
      expect(mounted.noteDocs.has("note_1")).toBe(false);
    });
  });

  it("falls back to a non-empty title on blur", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    const title = await mounted.slot.findByLabelText("Название заметки");
    fireEvent.change(title, { target: { value: "   " } });
    fireEvent.blur(title);
    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.title).toBe("Без названия");
    });
  });

  it("flushes pending edits when the editor is closed", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    fireEvent.change(await mounted.slot.findByLabelText("Текст заметки Markdown"), {
      target: { value: "# На закрытии" },
    });
    fireEvent.click(await mounted.slot.findByLabelText("Закрыть заметку"));
    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.content).toBe("# На закрытии");
    });
    expect(mounted.slot.queryByLabelText("Текст заметки Markdown")).toBeNull();
  });
});

describe("realtime note and storage recovery", () => {
  const L1: DiagramFolder = { ...FOLDER };
  const L2: DiagramFolder = {
    id: "folder_2",
    name: "Backend",
    parentId: FOLDER.id,
    createdAt: 1,
    updatedAt: 1,
  };

  it("moves an active note and diagram to the parent L1 on L2 deletion", async () => {
    const mounted = mount({
      folders: [L1, L2],
      standaloneNotes: [{ ...NOTE, folderId: L2.id }],
      diagramFolderId: L2.id,
    });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    await mounted.slot.findByLabelText("Текст заметки Markdown");
    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "folder-deleted",
      folderId: L2.id,
      targetFolderId: L1.id,
    });
    fireEvent.change(await mounted.slot.findByLabelText("Текст заметки Markdown"), {
      target: { value: "# После удаления папки" },
    });
    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.folderId).toBe(L1.id);
    });

    fireEvent.click(await mounted.slot.findByLabelText("Закрыть заметку"));
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    await waitFor(() => {
      expect(mounted.saves.length).toBeGreaterThan(0);
    });
    expect(mounted.saves.at(-1)?.folderId).toBe(L1.id);
  });

  it("switches to the first diagram when the current one disappears", async () => {
    const mounted = mount();
    await waitFor(() => {
      expect(rpcCalls(mounted.slot, "diagrams_list").length).toBeGreaterThan(0);
    });
    mounted.docs.delete("diag_a");
    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "storage-changed",
      mode: "fs",
    });
    await waitFor(() => {
      expect(
        rpcCalls(mounted.slot, "diagrams_get").some(
          (call) => (call.input as { id?: string }).id === "diag_b",
        ),
      ).toBe(true);
    });
  });

  it("closes an active note that disappeared from the new storage", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    mounted.noteDocs.delete("note_1");
    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "storage-changed",
      mode: "kv",
    });
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Текст заметки Markdown")).toBeNull();
    });
  });

  it("falls back to Home when the picker's initial folder is gone", async () => {
    const mounted = mount({
      settingsResolvedDir: "/missing",
      fsListFailPaths: ["/missing"],
    });
    fireEvent.click(await mounted.slot.findByLabelText("Настройки хранения"));
    const dialog = await mounted.slot.findByRole("dialog", {
      name: "Настройки хранения диаграмм",
    });
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Выбрать…" })[0] as HTMLElement);

    const picker = await mounted.slot.findByRole("dialog", {
      name: "Папка хранения диаграмм и заметок",
    });
    await waitFor(() => {
      expect(within(picker).getAllByText("/tmp").length).toBeGreaterThan(0);
    });
    fireEvent.click(
      within(picker).getByRole("button", { name: "Выбрать эту папку" }),
    );
    expect(
      (within(dialog).getByLabelText("Папка хранения (пусто — база BB)") as HTMLInputElement)
        .value,
    ).toBe("/tmp");
  });
});

describe("note loading races and picker keyboard", () => {
  const NOTE_B: NoteDocument = {
    id: "note_2",
    title: "Планы",
    content: "# Планы",
    folderId: null,
    createdAt: 1,
    updatedAt: 1,
  };

  it("ignores a slow note response after another note was opened", async () => {
    const mounted = mount({
      standaloneNotes: [NOTE, NOTE_B],
      noteGetDelayById: { note_1: 200 },
    });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Планы»"),
    );
    const textarea = await mounted.slot.findByLabelText(
      "Текст заметки Markdown",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((textarea as HTMLTextAreaElement).value).toBe("# Планы");
  });

  it("closes the folder picker with Escape", async () => {
    const mounted = mount();
    fireEvent.click(await mounted.slot.findByLabelText("Настройки хранения"));
    const dialog = await mounted.slot.findByRole("dialog", {
      name: "Настройки хранения диаграмм",
    });
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Выбрать…" })[0] as HTMLElement,
    );
    const picker = await mounted.slot.findByRole("dialog", {
      name: "Папка хранения диаграмм и заметок",
    });
    await waitFor(() => {
      expect(
        (within(picker).getByRole("button", {
          name: "Выбрать эту папку",
        }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(
        mounted.slot.queryByRole("dialog", {
          name: "Папка хранения диаграмм и заметок",
        }),
      ).toBeNull();
    });
  });
});

describe("note editor stays open during background diagram reloads", () => {
  it("does not close a standalone note on a silent realtime save", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    const current = mounted.docs.get("diag_a");
    expect(current).toBeDefined();
    await mounted.slot.behavior.emitRealtime("diagrams-changed", {
      action: "saved",
      diagramId: "diag_a",
      updatedAt: (current?.updatedAt ?? 0) + 1_000,
    });

    await waitFor(() => {
      expect(
        rpcCalls(mounted.slot, "diagrams_get").some(
          (call) => (call.input as { id?: string }).id === "diag_a",
        ),
      ).toBe(true);
    });
    expect(
      await mounted.slot.findByLabelText("Текст заметки Markdown"),
    ).toBeTruthy();
  });

  it("flushes an empty note title as «Без названия» on unmount", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    const title = await mounted.slot.findByLabelText("Название заметки");
    fireEvent.change(title, { target: { value: "   " } });
    mounted.slot.lifecycle.unmount();

    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.title).toBe("Без названия");
    });
  });
});

describe("inline sidebar rename", () => {
  it("renames the active diagram without losing unsaved edits", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    fireEvent.click(
      await mounted.slot.findByLabelText("Переименовать диаграмму «Первая»"),
    );
    const input = await mounted.slot.findByLabelText(
      "Новое название диаграммы «Первая»",
    );
    fireEvent.change(input, { target: { value: "Активная новая" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(
      () => {
        expect(
          mounted.saves.some(
            (doc) => doc.id === "diag_a" && doc.title === "Активная новая",
          ),
        ).toBe(true);
      },
      { timeout: 2_500 },
    );
    const saved = mounted.saves.find((doc) => doc.id === "diag_a");
    expect(saved?.nodes.length).toBeGreaterThan(1);
    expect(mounted.slot.getAllByText("Активная новая").length).toBeGreaterThan(0);
  });

  it("renames an inactive diagram via double-click and keeps the active one", async () => {
    const mounted = mount();
    fireEvent.doubleClick(
      await mounted.slot.findByLabelText("Открыть «Вторая»"),
    );
    const input = await mounted.slot.findByLabelText(
      "Новое название диаграммы «Вторая»",
    );
    fireEvent.change(input, { target: { value: "Фоновая" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(
        rpcCalls(mounted.slot, "diagrams_get").some(
          (call) => (call.input as { id?: string }).id === "diag_b",
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(
        mounted.saves.some(
          (doc) => doc.id === "diag_b" && doc.title === "Фоновая",
        ),
      ).toBe(true);
    });
    expect(
      (await mounted.slot.findByLabelText("Название диаграммы") as HTMLInputElement)
        .value,
    ).toBe("Первая");
    expect(await mounted.slot.findByRole("button", { name: "Блок: Старт" })).toBeTruthy();
  });

  it("renames an active note from the sidebar", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    await mounted.slot.findByLabelText("Текст заметки Markdown");
    fireEvent.click(
      await mounted.slot.findByLabelText("Переименовать заметку «Идеи»"),
    );
    const input = await mounted.slot.findByLabelText(
      "Новое название заметки «Идеи»",
    );
    fireEvent.change(input, { target: { value: "Новые планы" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(
      (await mounted.slot.findByLabelText("Название заметки") as HTMLInputElement)
        .value,
    ).toBe("Новые планы");
    await waitFor(
      () => {
        expect(mounted.noteSaves.at(-1)?.title).toBe("Новые планы");
      },
      { timeout: 2_500 },
    );
  });

  it("cancels a sidebar rename with Escape without RPC", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Переименовать заметку «Идеи»"),
    );
    const input = await mounted.slot.findByLabelText(
      "Новое название заметки «Идеи»",
    );
    expect(
      mounted.slot.queryByLabelText("Переименовать заметку «Идеи»"),
    ).toBeNull();
    expect(input.closest("li")?.getAttribute("draggable")).toBe("false");
    fireEvent.change(input, { target: { value: "Не сохранять" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(mounted.slot.queryByText("Не сохранять")).toBeNull();
    expect(rpcCalls(mounted.slot, "notes_get")).toHaveLength(0);
    expect(rpcCalls(mounted.slot, "notes_save")).toHaveLength(0);
    expect(await mounted.slot.findByText("Идеи")).toBeTruthy();
  });
});

describe("top title editing", () => {
  it("reverts the diagram title on Escape without saving", async () => {
    const mounted = mount();
    const input = await mounted.slot.findByLabelText("Название диаграммы");
    fireEvent.change(input, { target: { value: "Не сохранять" } });
    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => {
      expect((input as HTMLInputElement).value).toBe("Первая");
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(rpcCalls(mounted.slot, "diagrams_save")).toHaveLength(0);
  });
});

describe("block spacing", () => {
  function spacingButton(mounted: Mounted, label: string): HTMLElement {
    return mounted.slot.getByLabelText(`Интервал между блоками: ${label}`);
  }

  it("cycles Обычно → Плотно → Свободно → Обычно and persists the density", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    const child = await mounted.slot.findByRole("button", {
      name: "Блок: Новый блок",
    });
    const normalTop = Number.parseFloat(child.style.top);
    expect(normalTop).toBeGreaterThan(0);

    fireEvent.click(spacingButton(mounted, "Обычно"));
    const compact = await mounted.slot.findByRole("button", {
      name: "Блок: Новый блок",
    });
    const compactTop = Number.parseFloat(compact.style.top);
    expect(compactTop).toBeLessThan(normalTop);
    expect(spacingButton(mounted, "Плотно")).toBeTruthy();

    fireEvent.click(spacingButton(mounted, "Плотно"));
    expect(spacingButton(mounted, "Свободно")).toBeTruthy();
    const relaxed = await mounted.slot.findByRole("button", {
      name: "Блок: Новый блок",
    });
    expect(Number.parseFloat(relaxed.style.top)).toBeGreaterThan(compactTop);

    fireEvent.click(spacingButton(mounted, "Свободно"));
    expect(spacingButton(mounted, "Обычно")).toBeTruthy();

    // One Undo reverts both the density and the positions it produced.
    fireEvent.click(spacingButton(mounted, "Обычно"));
    expect(spacingButton(mounted, "Плотно")).toBeTruthy();
    fireEvent.click(await mounted.slot.findByLabelText("Отменить (⌘Z)"));
    await waitFor(() => {
      expect(spacingButton(mounted, "Обычно")).toBeTruthy();
    });
    expect(
      Number.parseFloat(
        mounted.slot.getByRole("button", { name: "Блок: Новый блок" }).style
          .top,
      ),
    ).toBe(normalTop);

    // The chosen density reaches `diagrams_save`.
    fireEvent.click(spacingButton(mounted, "Обычно"));
    mounted.slot.lifecycle.unmount();
    // The last save rides the 700 ms autosave debounce; allow for a slow host.
    await waitFor(
      () => {
        expect(mounted.saves.at(-1)?.spacing).toBe("compact");
      },
      { timeout: 4_000 },
    );
  });
});

describe("collapsible left and right panels", () => {
  const asideLabel = "Список диаграмм и папок";

  function setViewportWidth(width: number): () => void {
    const original = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: width,
    });
    return () => {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: original,
      });
    };
  }

  it("hides and restores the left panel from the diagram header", async () => {
    const mounted = mount();
    expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Скрыть левую панель"));
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
    });

    fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
    expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Свернуть левую панель"));
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
    });
  });

  it("toggles the left panel while a standalone .md note is open", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Скрыть левую панель"));
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
    });
    // The note editor keeps the full width instead of losing it to the list.
    expect(mounted.slot.getByLabelText("Текст заметки Markdown")).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
    expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();
  });

  it("reopens the last active right panel tab after collapsing", async () => {
    const mounted = mount({ diagramNotes: "# План" });
    await mounted.slot.findByLabelText("Открыть «Первая»");

    fireEvent.click(mounted.slot.getByLabelText("Код UML"));
    expect(await mounted.slot.findByText("UML Activity")).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Свернуть правую панель"));
    await waitFor(() => {
      expect(mounted.slot.queryByText("UML Activity")).toBeNull();
    });

    // Remembers `uml`, not the default `notes`.
    fireEvent.click(mounted.slot.getByLabelText("Развернуть правую панель"));
    expect(await mounted.slot.findByText("UML Activity")).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Заметки Markdown"));
    const textarea = await mounted.slot.findByLabelText(
      "Текст заметок в Markdown",
    );
    expect((textarea as HTMLTextAreaElement).value).toBe("# План");

    fireEvent.click(mounted.slot.getByLabelText("Свернуть правую панель"));
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Текст заметок в Markdown")).toBeNull();
    });

    // Now remembers `notes`.
    fireEvent.click(mounted.slot.getByLabelText("Развернуть правую панель"));
    expect(
      await mounted.slot.findByLabelText("Текст заметок в Markdown"),
    ).toBeTruthy();
  });

  it("persists both panels across a remount", async () => {
    const first = mount({ diagramNotes: "# План" });
    await first.slot.findByLabelText("Открыть «Первая»");
    fireEvent.click(first.slot.getByLabelText("Код UML"));
    expect(await first.slot.findByText("UML Activity")).toBeTruthy();

    fireEvent.click(first.slot.getByLabelText("Скрыть левую панель"));
    await waitFor(() => {
      expect(first.slot.queryByLabelText(asideLabel)).toBeNull();
      expect(window.localStorage.getItem("bb:flow-diagrams:left-open")).toBe("0");
      expect(window.localStorage.getItem("bb:flow-diagrams:right-panel")).toBe(
        "uml",
      );
    });
    first.slot.lifecycle.unmount();

    const second = mount({ diagramNotes: "# План" });
    expect(second.slot.queryByLabelText(asideLabel)).toBeNull();
    expect(await second.slot.findByText("UML Activity")).toBeTruthy();
  });

  it("opens the left panel as an overlay on narrow screens and closes it on Escape", async () => {
    const restore = setViewportWidth(375);
    try {
      const mounted = mount();
      expect(
        await mounted.slot.findByLabelText("Название диаграммы"),
      ).toBeTruthy();
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();

      fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
      const aside = await mounted.slot.findByLabelText(asideLabel);
      expect(aside.className).toContain("fixed inset-y-0 left-0 z-40");

      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
      });
    } finally {
      restore();
    }
  });

  it("keeps the canvas selection when Escape closes the narrow left overlay", async () => {
    const restore = setViewportWidth(375);
    try {
      const mounted = mount();
      await mounted.slot.findByLabelText("Название диаграммы");
      const node = await mounted.slot.findByRole("button", {
        name: "Блок: Старт",
      });
      fireEvent.pointerDown(node, { button: 0, pointerId: 1 });
      fireEvent.pointerUp(node, { button: 0, pointerId: 1 });
      await waitFor(() => {
        expect(node.getAttribute("aria-pressed")).toBe("true");
      });

      fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
      expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();

      // Real presses target the focused element, not `window`.
      fireEvent.keyDown(document.body, { key: "Escape" });
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
      });
      // The overlay claimed the key, so the canvas kept its selection.
      expect(node.getAttribute("aria-pressed")).toBe("true");
    } finally {
      restore();
    }
  });

  it("keeps the desktop left preference when a narrow overlay opens and closes", async () => {
    window.localStorage.setItem("bb:flow-diagrams:left-open", "1");
    const restore = setViewportWidth(375);
    try {
      const mounted = mount();
      await mounted.slot.findByLabelText("Название диаграммы");
      // The desktop `"1"` must not pop an overlay on a narrow screen.
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();

      fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
      expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();

      fireEvent.click(mounted.slot.getByLabelText("Свернуть левую панель"));
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
      });
      // Closing a transient overlay never rewrites the desktop preference.
      expect(window.localStorage.getItem("bb:flow-diagrams:left-open")).toBe("1");
    } finally {
      restore();
    }
  });

  it("does not close the narrow left overlay while an inner UI owns Escape", async () => {
    const restore = setViewportWidth(375);
    try {
      const mounted = mount({ folders: [FOLDER] });
      await mounted.slot.findByLabelText("Название диаграммы");
      fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
      expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();

      // Open move menu: Escape dismisses the menu, not the overlay.
      fireEvent.click(
        mounted.slot.getByLabelText("Переместить «Первая» в папку"),
      );
      expect(
        await mounted.slot.findByRole("menu", { name: /Папка для/ }),
      ).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeTruthy();
      expect(mounted.slot.queryByRole("menu", { name: /Папка для/ })).toBeNull();

      // Open the storage modal: Escape must leave the overlay alone.
      fireEvent.click(mounted.slot.getByLabelText("Настройки хранения"));
      expect(
        await mounted.slot.findByRole("dialog", {
          name: "Настройки хранения диаграмм",
        }),
      ).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeTruthy();
      fireEvent.click(mounted.slot.getByLabelText("Закрыть"));

      // Inline rename owns Escape while it is active.
      fireEvent.doubleClick(
        mounted.slot.getByLabelText("Открыть «Первая»"),
      );
      const renameInput = await mounted.slot.findByLabelText(
        "Новое название диаграммы «Первая»",
      );
      fireEvent.keyDown(renameInput, { key: "Escape" });
      await waitFor(() => {
        expect(
          mounted.slot.queryByLabelText("Новое название диаграммы «Первая»"),
        ).toBeNull();
      });
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeTruthy();

      // With no inner UI, a bare Escape does close the overlay.
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
      });
    } finally {
      restore();
    }
  });

  it("clears sidebar-local UI when the left panel collapses", async () => {
    const mounted = mount({ folders: [FOLDER] });
    await mounted.slot.findByLabelText(asideLabel);

    fireEvent.click(mounted.slot.getByLabelText("Создать папку"));
    expect(
      await mounted.slot.findByLabelText("Название новой папки"),
    ).toBeTruthy();
    fireEvent.click(
      mounted.slot.getByLabelText("Переместить «Первая» в папку"),
    );
    expect(
      await mounted.slot.findByRole("menu", { name: /Папка для/ }),
    ).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Скрыть левую панель"));
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeNull();
      expect(mounted.slot.queryByRole("menu", { name: /Папка для/ })).toBeNull();
    });

    fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
    await mounted.slot.findByLabelText(asideLabel);
    // The pending rename/folder input did not survive the collapse.
    expect(mounted.slot.queryByLabelText("Название новой папки")).toBeNull();
  });

  it("ignores background note reloads for the open narrow overlay", async () => {
    const restore = setViewportWidth(375);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      await mounted.slot.findByLabelText("Название диаграммы");
      fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );
      await mounted.slot.findByLabelText("Текст заметки Markdown");
      // A real user pick closes the overlay; reopen it to test `silent: true`.
      fireEvent.click(mounted.slot.getByLabelText("Показать левую панель"));
      expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();

      // `openNote(..., { silent: true })` skips the remote-reload guard window.
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      await mounted.slot.behavior.emitRealtime("diagrams-changed", {
        action: "note-saved",
        noteId: NOTE.id,
        updatedAt: Date.now() + 10_000,
      });

      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "notes_get").length).toBeGreaterThan(1);
      });
      expect(mounted.slot.queryByLabelText(asideLabel)).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("falls back when storage throws and the stored right panel is invalid", async () => {
    const restoreMatchMedia = stubMatchMedia(true);
    const store = window.localStorage;
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.getItem = () => {
      throw new Error("storage blocked");
    };
    Storage.prototype.setItem = () => {
      throw new Error("storage blocked");
    };
    try {
      const mounted = mount({ diagramNotes: "# План" });
      // Invalid/unreadable value falls back to the desktop default.
      expect(
        await mounted.slot.findByLabelText("Текст заметок в Markdown"),
      ).toBeTruthy();
      expect(await mounted.slot.findByLabelText(asideLabel)).toBeTruthy();
    } finally {
      Storage.prototype.getItem = getItem;
      Storage.prototype.setItem = setItem;
      restoreMatchMedia();
    }

    // An invalid stored value is ignored rather than crashing the panel.
    store.setItem("bb:flow-diagrams:right-panel", "bogus");
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ diagramNotes: "# План" });
      expect(
        await mounted.slot.findByLabelText("Текст заметок в Markdown"),
      ).toBeTruthy();
    } finally {
      restore();
    }
  });
});

describe("full-store search UI", () => {
  it("opens with ⌘K, searches blocks and selects the hit block", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await mounted.slot.findByLabelText("Строка поиска");
    fireEvent.change(input, { target: { value: "Старт" } });

    const hit = await mounted.slot.findByRole("option", {
      name: "Первая — Блок",
    });
    fireEvent.click(hit);

    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Строка поиска")).toBeNull();
    });
    await waitFor(() => {
      expect(
        mounted.slot
          .getByRole("button", { name: "Блок: Старт" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });
    expect(rpcCalls(mounted.slot, "search_store").length).toBeGreaterThan(0);
  });

  it("opens from the sidebar, shows folder badges and closes on Escape", async () => {
    const mounted = mount({
      folders: [FOLDER],
      diagramFolderId: FOLDER.id,
      diagramNotes: "- [ ] Проверить сценарий",
    });
    fireEvent.click(await mounted.slot.findByLabelText("Поиск…"));
    const input = await mounted.slot.findByLabelText("Строка поиска");
    fireEvent.change(input, { target: { value: "проверить" } });

    const hit = await mounted.slot.findByRole("option", {
      name: "Первая — Заметки схемы",
    });
    expect(hit.textContent).toContain(FOLDER.name);

    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Строка поиска")).toBeNull();
    });
  });

  it("is reachable from the header when the left panel is collapsed", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(mounted.slot.getByLabelText("Скрыть левую панель"));
    await waitFor(() => {
      expect(
        mounted.slot.queryByLabelText("Список диаграмм и папок"),
      ).toBeNull();
    });

    fireEvent.click(mounted.slot.getByLabelText("Поиск"));
    expect(await mounted.slot.findByLabelText("Строка поиска")).toBeTruthy();
  });

  it("works while a standalone .md note is open", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    await mounted.slot.findByLabelText("Текст заметки Markdown");

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await mounted.slot.findByLabelText("Строка поиска");
    fireEvent.change(input, { target: { value: "Идеи" } });
    expect(
      await mounted.slot.findByRole("option", { name: "Идеи — Заметка .md" }),
    ).toBeTruthy();
  });

  it("navigates hits with the keyboard", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await mounted.slot.findByLabelText("Строка поиска");
    fireEvent.change(input, { target: { value: "Старт" } });

    await mounted.slot.findByRole("option", { name: "Первая — Блок" });
    // ↓ ↓ wraps to the first hit, ↑ goes back one, ↓ again opens the second.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Строка поиска")).toBeNull();
    });
    await waitFor(() => {
      expect(
        mounted.slot
          .getByRole("button", { name: "Блок: Старт" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });
  });
});

describe("multi-select and clipboard", () => {
  async function selectTwo(mounted: Mounted): Promise<void> {
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    const child = await mounted.slot.findByRole("button", {
      name: "Блок: Новый блок",
    });
    fireEvent.pointerDown(child, {
      button: 0,
      pointerId: 12,
      shiftKey: true,
    });
  }

  it("supports bulk recolor, duplicate, copy/paste and multi delete", async () => {
    const mounted = mount();
    await selectTwo(mounted);

    expect(
      mounted.slot
        .getByRole("button", { name: "Блок: Новый блок" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(mounted.slot.getByText("Выбрано: 2")).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Цвет выбранных: Красный"));
    await waitFor(
      () => {
        const last = mounted.saves.at(-1);
        expect(last?.nodes.filter((node) => node.color === "red")).toHaveLength(
          2,
        );
      },
      { timeout: 4_000 },
    );

    fireEvent.keyDown(window, { key: "d", metaKey: true });
    await waitFor(
      () => {
        const last = mounted.saves.at(-1);
        expect(last?.nodes).toHaveLength(4);
        expect(last?.edges).toHaveLength(2);
      },
      { timeout: 4_000 },
    );

    // One Undo removes the whole duplicated pair.
    fireEvent.click(mounted.slot.getByLabelText("Отменить (⌘Z)"));
    await waitFor(
      () => {
        expect(mounted.saves.at(-1)?.nodes).toHaveLength(2);
      },
      { timeout: 4_000 },
    );

    fireEvent.keyDown(window, { key: "a", metaKey: true });
    fireEvent.keyDown(window, { key: "c", metaKey: true });
    fireEvent.keyDown(window, { key: "v", metaKey: true });
    await waitFor(
      () => {
        const last = mounted.saves.at(-1);
        expect(last?.nodes).toHaveLength(4);
        expect(last?.edges).toHaveLength(2);
      },
      { timeout: 4_000 },
    );

    fireEvent.keyDown(window, { key: "Delete" });
    await waitFor(
      () => {
        expect(mounted.saves.at(-1)?.nodes).toHaveLength(2);
      },
      { timeout: 4_000 },
    );
    fireEvent.click(mounted.slot.getByLabelText("Отменить (⌘Z)"));
    await waitFor(
      () => {
        expect(mounted.saves.at(-1)?.nodes).toHaveLength(4);
      },
      { timeout: 4_000 },
    );
  });

  it("selects blocks with a Shift+drag marquee", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    const canvas = mounted.slot.getByRole("application", {
      name: "Холст диаграммы",
    });

    fireEvent.pointerDown(canvas, {
      button: 0,
      pointerId: 21,
      clientX: 30,
      clientY: 30,
      shiftKey: true,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 21,
      clientX: 400,
      clientY: 400,
    });
    expect(canvas.querySelector("[data-flow-marquee]")).not.toBeNull();
    fireEvent.pointerUp(canvas, {
      pointerId: 21,
      clientX: 400,
      clientY: 400,
    });

    await waitFor(() => {
      expect(
        mounted.slot
          .getByRole("button", { name: "Блок: Старт" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });
  });

  it("draws a marquee from the select-mode toolbar", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(
      mounted.slot.getByLabelText("Режим выделения рамкой"),
    );
    expect(
      mounted.slot
        .getByLabelText("Режим выделения рамкой")
        .getAttribute("aria-pressed"),
    ).toBe("true");

    const canvas = mounted.slot.getByRole("application", {
      name: "Холст диаграммы",
    });
    fireEvent.pointerDown(canvas, {
      button: 0,
      pointerId: 22,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 22,
      clientX: 400,
      clientY: 400,
    });
    fireEvent.pointerUp(canvas, {
      pointerId: 22,
      clientX: 400,
      clientY: 400,
    });

    await waitFor(() => {
      expect(
        mounted.slot
          .getByRole("button", { name: "Блок: Старт" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });
  });
});

describe("wiki-links in the UI", () => {
  it("opens an existing .md note from the diagram notes preview", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({
        diagramNotes: "См. [[Идеи]]",
        standaloneNotes: [NOTE],
      });
      fireEvent.click(await mounted.slot.findByText("Просмотр"));
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть «Идеи»"),
      );
      await waitFor(() => {
        expect(
          mounted.slot.getByLabelText("Текст заметки Markdown"),
        ).toBeTruthy();
      });
    } finally {
      restore();
    }
  });

  it("creates a new .md note for an unresolved link", async () => {
    const mounted = mount({ diagramNotes: "См. [[Новая спека.md]]" });
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(mounted.slot.getByLabelText("Заметки Markdown"));
    fireEvent.click(await mounted.slot.findByText("Просмотр"));
    fireEvent.click(
      await mounted.slot.findByLabelText(
        "Создать заметку «Новая спека».md и открыть",
      ),
    );

    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.title).toBe("Новая спека");
    });
    await waitFor(() => {
      expect(mounted.slot.getByLabelText("Текст заметки Markdown")).toBeTruthy();
    });
  });
});

describe("block attachments", () => {
  it("attaches a .md note through the picker and opens it from the badge", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    await selectRoot(mounted);

    fireEvent.click(
      await mounted.slot.findByLabelText("Привязать заметку или схему"),
    );
    const dialog = await mounted.slot.findByRole("dialog", {
      name: "Привязать заметку или диаграмму к блоку",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Идеи" }));

    await waitFor(
      () => {
        expect(mounted.saves.at(-1)?.nodes[0]?.linkedTarget).toEqual({
          kind: "note",
          id: "note_1",
        });
      },
      { timeout: 4_000 },
    );

    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть привязанную «Идеи»"),
    );
    await waitFor(() => {
      expect(mounted.slot.getByLabelText("Текст заметки Markdown")).toBeTruthy();
    });
  });

  it("creates a note from the picker and links it to the block", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByLabelText("Привязать заметку или схему"),
    );
    const dialog = await mounted.slot.findByRole("dialog", {
      name: "Привязать заметку или диаграмму к блоку",
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /Создать заметку «Старт»\.md и привязать/u,
      }),
    );

    await waitFor(() => {
      expect(mounted.noteSaves.at(-1)?.title).toBe("Старт");
    });
    await waitFor(
      () => {
        expect(mounted.saves.at(-1)?.nodes[0]?.linkedTarget).toEqual({
          kind: "note",
          id: mounted.noteSaves.at(-1)?.id,
        });
      },
      { timeout: 4_000 },
    );
  });
});

describe("review regressions: canvas and badges", () => {
  it("opens the link picker from a broken badge on an unselected block", async () => {
    const mounted = mount({
      firstNodePatch: {
        linkedTarget: { kind: "note", id: "note_gone" },
      },
    });
    fireEvent.click(
      await mounted.slot.findByLabelText("Ссылка блока «Старт» не найдена"),
    );
    expect(
      await mounted.slot.findByRole("dialog", {
        name: "Привязать заметку или диаграмму к блоку",
      }),
    ).toBeTruthy();
  });

  it("scrolls the inline editor for long text", async () => {
    const mounted = mount();
    const node = await mounted.slot.findByRole("button", {
      name: "Блок: Старт",
    });
    fireEvent.doubleClick(node);
    const textarea = await mounted.slot.findByLabelText("Текст блока");
    expect(textarea.className).toContain("overflow-y-auto");
  });

  it("cancels a marquee on pointercancel instead of selecting", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    const canvas = mounted.slot.getByRole("application", {
      name: "Холст диаграммы",
    });
    fireEvent.pointerDown(canvas, {
      button: 0,
      pointerId: 31,
      clientX: 10,
      clientY: 10,
      shiftKey: true,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 31,
      clientX: 400,
      clientY: 400,
    });
    fireEvent.pointerCancel(canvas, { pointerId: 31 });

    expect(
      mounted.slot
        .getByRole("button", { name: "Блок: Старт" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("narrows a multi-selection on a plain click inside it", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    const child = await mounted.slot.findByRole("button", {
      name: "Блок: Новый блок",
    });
    fireEvent.pointerDown(child, { button: 0, pointerId: 41, shiftKey: true });
    expect(child.getAttribute("aria-pressed")).toBe("true");

    const root = mounted.slot.getByRole("button", { name: "Блок: Старт" });
    fireEvent.pointerDown(root, { button: 0, pointerId: 42 });
    fireEvent.pointerUp(root, { button: 0, pointerId: 42 });

    expect(root.getAttribute("aria-pressed")).toBe("true");
    expect(
      mounted.slot
        .getByRole("button", { name: "Блок: Новый блок" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("keeps the multi toolbar one line", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    const child = await mounted.slot.findByRole("button", {
      name: "Блок: Новый блок",
    });
    fireEvent.pointerDown(child, { button: 0, pointerId: 43, shiftKey: true });
    const toolbar = document.querySelector(
      "[data-flow-multi-toolbar]",
    ) as HTMLElement;
    expect(toolbar.className).toContain("w-max");
    expect(toolbar.className).toContain("whitespace-nowrap");
  });
});

describe("review regressions: search navigation and hotkeys", () => {
  it("keeps the Undo stack when a search hit is already open", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    const getsBefore = rpcCalls(mounted.slot, "diagrams_get").length;

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await mounted.slot.findByLabelText("Строка поиска");
    fireEvent.change(input, { target: { value: "Старт" } });
    fireEvent.click(
      await mounted.slot.findByRole("option", { name: "Первая — Блок" }),
    );

    await waitFor(() => {
      expect(
        mounted.slot
          .getByRole("button", { name: "Блок: Старт" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });
    // No reload: the document (and its history) stayed exactly as it was.
    expect(rpcCalls(mounted.slot, "diagrams_get")).toHaveLength(getsBefore);
    expect(
      (mounted.slot.getByLabelText("Отменить (⌘Z)") as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("does not edit the canvas while the search modal is open", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await mounted.slot.findByLabelText("Строка поиска");

    fireEvent.keyDown(window, { key: "Delete" });
    expect(
      mounted.slot.getByRole("button", { name: "Блок: Старт" }),
    ).toBeTruthy();
  });

  it("closes search on Escape from a result button", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await mounted.slot.findByLabelText("Строка поиска");
    fireEvent.change(input, { target: { value: "Старт" } });
    const hit = await mounted.slot.findByRole("option", {
      name: "Первая — Блок",
    });

    fireEvent.keyDown(hit, { key: "Escape" });
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Строка поиска")).toBeNull();
    });
  });

  it("honours the Russian keyboard layout", async () => {
    const mounted = mount();
    await selectRoot(mounted);

    // "л" on ЙЦУКЕН is the physical K key.
    fireEvent.keyDown(window, {
      key: "л",
      code: "KeyK",
      metaKey: true,
    });
    await mounted.slot.findByLabelText("Строка поиска");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Строка поиска")).toBeNull();
    });

    // "в" on ЙЦУКЕН is the physical D key.
    fireEvent.keyDown(window, {
      key: "в",
      code: "KeyD",
      metaKey: true,
    });
    await waitFor(
      () => {
        expect(mounted.saves.at(-1)?.nodes).toHaveLength(2);
      },
      { timeout: 4_000 },
    );
  });

  it("opens search from the standalone note header", async () => {
    const mounted = mount({ standaloneNotes: [NOTE] });
    fireEvent.click(
      await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
    );
    await mounted.slot.findByLabelText("Текст заметки Markdown");
    fireEvent.click(mounted.slot.getByLabelText("Поиск"));
    expect(await mounted.slot.findByLabelText("Строка поиска")).toBeTruthy();
  });
});

describe("review regressions: wiki-link safety", () => {
  it("truncates an over-long wiki title before saving the note", async () => {
    const longTitle = "Д".repeat(250);
    const mounted = mount({ diagramNotes: `См. [[${longTitle}]]` });
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(mounted.slot.getByLabelText("Заметки Markdown"));
    fireEvent.click(await mounted.slot.findByText("Просмотр"));
    fireEvent.click(
      await mounted.slot.findByLabelText(
        `Создать заметку «${longTitle}».md и открыть`,
      ),
    );

    await waitFor(() => {
      expect(mounted.noteSaves).toHaveLength(1);
    });
    expect(mounted.noteSaves[0]?.title).toHaveLength(200);
  });
});

describe("review regressions: snippet highlight", () => {
  it("highlights the exact characters after a length-changing lowercase", () => {
    const parts = highlightSnippet("İstanbul Оплата заказа", "оплата");
    const matched = parts.filter((part) => part.match).map((part) => part.text);
    expect(matched).toEqual(["Оплата"]);
    expect(parts.map((part) => part.text).join("")).toBe(
      "İstanbul Оплата заказа",
    );
  });

  it("matches through extra spaces in the query", () => {
    const parts = highlightSnippet("начало оплата конец", "оплата   конец");
    expect(parts.filter((part) => part.match).map((part) => part.text)).toEqual([
      "оплата конец",
    ]);
  });
});

describe("review regressions: terminal shape", () => {
  it("caps the stadium radius on tall auto-height blocks", () => {
    expect(terminalShapeRadius(160, 56)).toBe(28);
    expect(terminalShapeRadius(160, 420)).toBe(28);

    const node = {
      ...(createDefaultDiagram("Схема", "diag_1").nodes[0] as DiagramNode),
      kind: "terminal" as const,
      width: 160,
      height: 420,
    };
    const path = shapePath(node);
    expect(path).toContain("A 28 28");
    expect(path).not.toContain("A 210 210");
    expect(path).not.toContain("-");
  });
});

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0];

/** The `[[` popup is the only listbox; native <option> rows live elsewhere. */
function wikiListbox(): HTMLElement {
  const listbox = document.querySelector('[role="listbox"]');
  expect(listbox, "нет попапа [[").not.toBeNull();
  return listbox as HTMLElement;
}

function wikiOption(listbox: HTMLElement, name: string): HTMLElement {
  return within(listbox).getByRole("option", { name });
}

describe("[[ autocomplete in the editors", () => {
  it("filters on typing, inserts on Enter and closes on Escape", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "См. [[Ид" } });
      // The row commits on `mouseDown`, so the textarea never loses focus.
      fireEvent.mouseDown(wikiOption(wikiListbox(), "Идеи"));
      await waitFor(() => {
        expect(textarea.value).toBe("См. [[Идеи]]");
      });
      expect(document.querySelector('[role="listbox"]')).toBeNull();

      fireEvent.change(textarea, { target: { value: "ещё [[Ид" } });
      wikiOption(wikiListbox(), "Идеи");
      fireEvent.keyDown(textarea, { key: "Escape" });
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      // Escape belongs to the popup: the notes panel stays open.
      expect(
        mounted.slot.getByLabelText("Текст заметок в Markdown"),
      ).toBeTruthy();
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("moves the highlight with the arrow keys", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "[[" } });
      const listbox = wikiListbox();
      expect(
        wikiOption(listbox, "Идеи").getAttribute("aria-selected"),
      ).toBe("true");
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(
        wikiOption(listbox, "Вторая").getAttribute("aria-selected"),
      ).toBe("true");
      fireEvent.keyDown(textarea, { key: "Enter" });
      await waitFor(() => {
        expect(textarea.value).toBe("[[Вторая]]");
      });
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("offers to create a link for a brand-new name", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount();
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "[[Новая" } });
      fireEvent.mouseDown(
        wikiOption(wikiListbox(), "Создать ссылку [[Новая]]"),
      );
      await waitFor(() => {
        expect(textarea.value).toBe("[[Новая]]");
      });
      // Creating is only offered by the popup; no note is created on insert.
      expect(mounted.noteSaves).toHaveLength(0);
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("completes inside a standalone .md note and keeps the panel open", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметки Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "См. [[Перв" } });
      fireEvent.keyDown(textarea, { key: "Tab" });
      await waitFor(() => {
        expect(textarea.value).toBe("См. [[Первая]]");
      });

      fireEvent.change(textarea, { target: { value: "[[Перв" } });
      wikiOption(wikiListbox(), "Первая");
      fireEvent.keyDown(textarea, { key: "Escape" });
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      // Escape belongs to the popup: the note editor stays open.
      expect(
        mounted.slot.getByLabelText("Текст заметки Markdown"),
      ).toBeTruthy();
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });
});

describe("backlinks panel", () => {
  it("lists incoming links and jumps to the source diagram", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({
        diagramNotes: "См. [[Идеи]]",
        standaloneNotes: [NOTE],
      });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );

      await mounted.slot.findByText("Ссылаются сюда (1)");
      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "backlinks_get").length).toBeGreaterThan(0);
      });
      fireEvent.click(
        await mounted.slot.findByLabelText(
          "Ссылка в заметках схемы «Первая»",
        ),
      );

      await waitFor(() => {
        expect(
          rpcCalls(mounted.slot, "diagrams_get").some(
            (call) => (call.input as { id?: string }).id === "diag_a",
          ),
        ).toBe(true);
      });
      expect(
        await mounted.slot.findByRole("button", { name: "Блок: Старт" }),
      ).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("jumps to a block that is attached to the document", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({
        firstNodePatch: { linkedTarget: { kind: "note", id: "note_1" } },
        standaloneNotes: [NOTE],
      });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );

      await mounted.slot.findByText("Ссылаются сюда (1)");
      fireEvent.click(
        await mounted.slot.findByLabelText(
          "Блок в схеме «Первая» привязан к этому документу",
        ),
      );
      await waitFor(() => {
        expect(
          mounted.slot.getByLabelText("Текст заметок в Markdown"),
        ).toBeTruthy();
      });
    } finally {
      restore();
    }
  });

  it("stays quiet at zero links", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount();
      await mounted.slot.findByText("Ссылаются сюда (0)");
      expect(mounted.slot.queryByText("Пока никто не ссылается")).toBeNull();
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });
});

describe("pasting images into notes", () => {
  it("uploads a screenshot and writes a root-relative asset path", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметки Markdown",
      )) as HTMLTextAreaElement;
      const file = new File([Uint8Array.from(PNG_BYTES)], "shot.png", {
        type: "image/png",
      });

      fireEvent.paste(textarea, {
        clipboardData: { files: [file], items: [], types: ["Files"] },
      });

      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "asset_save")).toHaveLength(1);
      });
      await waitFor(() => {
        expect(textarea.value).toContain(
          "![Изображение](.assets/img_test.png)",
        );
      });
      expect(mounted.assetSaves).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("uses ../.assets for a diagram inside a level-1 folder", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({
        folders: [FOLDER],
        diagramFolderId: FOLDER.id,
      });
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;
      const file = new File([Uint8Array.from(PNG_BYTES)], "shot.png", {
        type: "image/png",
      });

      fireEvent.paste(textarea, {
        clipboardData: { files: [file], items: [], types: ["Files"] },
      });

      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "asset_save")).toHaveLength(1);
      });
      await waitFor(() => {
        expect(textarea.value).toContain(
          "![Изображение](../.assets/img_test.png)",
        );
      });
    } finally {
      restore();
    }
  });

  it("offers an upload button in the note editor", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );
      expect(
        await mounted.slot.findAllByLabelText("Вставить картинку"),
      ).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe("review regressions: async uploads and backlinks", () => {
  const imageFile = () =>
    new File([Uint8Array.from(PNG_BYTES)], "shot.png", {
      type: "image/png",
    });

  it("replaces a selected range instead of only the caret", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "[[Ид" } });
      await mounted.slot.findByRole("option", { name: "Идеи" });
      textarea.setSelectionRange(0, 5);
      fireEvent.keyDown(textarea, { key: "Enter" });
      await waitFor(() => {
        expect(textarea.value).toBe("[[Идеи]]");
      });
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("accepts a clipboard image that only exposes items", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount();
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;
      const file = imageFile();

      fireEvent.paste(textarea, {
        clipboardData: {
          files: [],
          items: [
            { kind: "string", type: "text/plain", getAsFile: () => null },
            { kind: "file", type: "image/png", getAsFile: () => file },
          ],
          types: ["Files"],
        },
      });

      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "asset_save")).toHaveLength(1);
      });
      await waitFor(() => {
        expect(textarea.value).toContain(
          "![Изображение](.assets/img_test.png)",
        );
      });
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("never writes an image into a diagram opened mid-upload", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ assetSaveDelayMs: 150 });
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.paste(textarea, {
        clipboardData: { files: [imageFile()], items: [], types: ["Files"] },
      });
      // Switch BEFORE the upload resolves.
      fireEvent.click(await mounted.slot.findByLabelText("Открыть «Вторая»"));

      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "asset_save")).toHaveLength(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 350));

      expect(mounted.docs.get("diag_a")?.notes).toBe("");
      expect(mounted.docs.get("diag_b")?.notes).toBe("");
      const area = mounted.slot.getByLabelText(
        "Текст заметок в Markdown",
      ) as HTMLTextAreaElement;
      expect(area.value).toBe("");
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("never writes an image into a note opened mid-upload", async () => {
    const restore = stubMatchMedia(true);
    try {
      const other: NoteDocument = {
        id: "note_2",
        title: "Другая",
        content: "# Другая\n",
        folderId: null,
        createdAt: 1,
        updatedAt: 1,
      };
      const mounted = mount({
        assetSaveDelayMs: 150,
        standaloneNotes: [NOTE, other],
      });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметки Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.paste(textarea, {
        clipboardData: { files: [imageFile()], items: [], types: ["Files"] },
      });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Другая»"),
      );

      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "asset_save")).toHaveLength(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 350));

      expect(mounted.noteDocs.get("note_2")?.content).not.toContain(
        "Изображение",
      );
      expect(mounted.noteDocs.get("note_1")?.content).not.toContain(
        "Изображение",
      );
      const area = mounted.slot.getByLabelText(
        "Текст заметки Markdown",
      ) as HTMLTextAreaElement;
      expect(area.value).not.toContain("Изображение");
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("drops backlinks of the previous document while the next one loads", async () => {
    const restore = stubMatchMedia(true);
    try {
      const other: NoteDocument = {
        id: "note_2",
        title: "Другая",
        content: "# Другая\n",
        folderId: null,
        createdAt: 1,
        updatedAt: 1,
      };
      const mounted = mount({
        diagramNotes: "См. [[Идеи]]",
        standaloneNotes: [NOTE, other],
        // Long enough that the stale-row check provably runs while the next
        // document's backlinks are still in flight, even on a slow host.
        backlinksDelayMs: 900,
      });
      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Идеи»"),
      );
      await mounted.slot.findByText("Ссылаются сюда (1)");
      const stale = "Ссылка в заметках схемы «Первая»";
      await mounted.slot.findByLabelText(stale);

      fireEvent.click(
        await mounted.slot.findByLabelText("Открыть заметку «Другая»"),
      );
      // The new note is already on screen while its backlinks are still loading
      // (900 ms): the previous document's row must be gone before the response.
      await waitFor(() => {
        const area = mounted.slot.getByLabelText(
          "Текст заметки Markdown",
        ) as HTMLTextAreaElement;
        expect(area.value).toBe("# Другая\n");
      });
      await waitFor(
        () => {
          expect(mounted.slot.queryByLabelText(stale)).toBeNull();
        },
        // Well under the 900 ms response: only the reset can explain this.
        { timeout: 500, interval: 20 },
      );
      await mounted.slot.findByText("Ссылаются сюда (0)");
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("refreshes backlinks once for a burst of realtime events", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount();
      await mounted.slot.findByText("Ссылаются сюда (0)");
      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "backlinks_get").length).toBeGreaterThan(
          0,
        );
      });
      const before = rpcCalls(mounted.slot, "backlinks_get").length;

      await mounted.slot.behavior.emitRealtime("diagrams-changed", {
        action: "saved",
        diagramId: "diag_a",
        updatedAt: Date.now() + 5_000,
      });
      await mounted.slot.behavior.emitRealtime("diagrams-changed", {
        action: "note-saved",
        noteId: "note_absent",
        updatedAt: Date.now() + 5_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 700));

      expect(
        rpcCalls(mounted.slot, "backlinks_get").length - before,
      ).toBe(1);
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });
});

describe("review regressions: autocomplete and upload counters", () => {
  it("clamps the highlight when the arrow keys run past the list", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ standaloneNotes: [NOTE] });
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "[[" } });
      const listbox = wikiListbox();
      const count = within(listbox).getAllByRole("option").length;
      for (let step = 0; step < count + 3; step += 1) {
        fireEvent.keyDown(textarea, { key: "ArrowDown" });
      }
      fireEvent.keyDown(textarea, { key: "Enter" });
      await waitFor(() => {
        expect(textarea.value.startsWith("[[")).toBe(true);
        expect(textarea.value.endsWith("]]")).toBe(true);
        expect(textarea.value.length).toBeGreaterThan(4);
      });
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });

  it("handles two rapid pastes without dropping the second image", async () => {
    const restore = stubMatchMedia(true);
    try {
      const mounted = mount({ assetSaveDelayMs: 100 });
      const textarea = (await mounted.slot.findByLabelText(
        "Текст заметок в Markdown",
      )) as HTMLTextAreaElement;
      const file = new File([Uint8Array.from(PNG_BYTES)], "shot.png", {
        type: "image/png",
      });

      fireEvent.paste(textarea, {
        clipboardData: { files: [file], items: [], types: ["Files"] },
      });
      fireEvent.paste(textarea, {
        clipboardData: { files: [file], items: [], types: ["Files"] },
      });

      await waitFor(() => {
        expect(rpcCalls(mounted.slot, "asset_save")).toHaveLength(2);
      });
      await waitFor(() => {
        const inserted =
          textarea.value.match(/!\[Изображение\]\(/gu) ?? [];
        expect(inserted).toHaveLength(2);
      });
      // The spinner clears only after BOTH uploads settle.
      const button = mounted.slot.getByLabelText(
        "Вставить картинку",
      ) as HTMLButtonElement;
      await waitFor(() => {
        expect(button.disabled).toBe(false);
      });
      mounted.slot.lifecycle.unmount();
    } finally {
      restore();
    }
  });
});

describe("frames (zones) on the canvas", () => {
  async function selectTwo(mounted: Mounted): Promise<void> {
    await selectRoot(mounted);
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: "Добавить ветку" }),
    );
    const child = await mounted.slot.findByRole("button", {
      name: "Блок: Новый блок",
    });
    fireEvent.pointerDown(child, {
      button: 0,
      pointerId: 21,
      shiftKey: true,
    });
  }

  function frameHeader(): HTMLElement {
    const header = document.querySelector(
      "[data-flow-frame-header]",
    ) as HTMLElement | null;
    expect(header, "нет заголовка рамки").not.toBeNull();
    return header as HTMLElement;
  }

  it("adds a standalone frame, selects it and saves it", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });

    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    await waitFor(() => {
      expect(document.querySelector("[data-flow-frame]")).not.toBeNull();
    });
    // Frames paint below the edge SVG (z-index 2) and the blocks (10/20).
    expect(
      (document.querySelector("[data-flow-frame]") as HTMLElement).style
        .zIndex,
    ).toBe("1");
    // The new frame owns the selection: its toolbar is visible.
    await mounted.slot.findByLabelText("Удалить рамку");
    // Selecting a block clears the frame selection and its toolbar.
    await selectRoot(mounted);
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Удалить рамку")).toBeNull();
    });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.frames).toHaveLength(1);
    expect(saved.nodes).toHaveLength(1);
  });

  it("wraps the multi-selection with «В рамку»", async () => {
    const mounted = mount();
    await selectTwo(mounted);
    expect(mounted.slot.getByText("Выбрано: 2")).toBeTruthy();

    fireEvent.click(
      await mounted.slot.findByLabelText(
        "Объединить выбранные блоки в рамку",
      ),
    );
    await waitFor(() => {
      expect(document.querySelector("[data-flow-frame]")).not.toBeNull();
    });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.frames).toHaveLength(1);
    const frame = saved.frames[0];
    // The frame covers both blocks with header padding.
    for (const node of saved.nodes) {
      expect(node.x).toBeGreaterThanOrEqual((frame?.x ?? 0));
      expect(node.y).toBeGreaterThanOrEqual((frame?.y ?? 0));
      expect(node.x + node.width).toBeLessThanOrEqual(
        (frame?.x ?? 0) + (frame?.width ?? 0),
      );
      expect(node.y + node.height).toBeLessThanOrEqual(
        (frame?.y ?? 0) + (frame?.height ?? 0),
      );
    }
  });

  it("drags a frame together with the blocks inside it", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    const header = frameHeader();

    fireEvent.pointerDown(header, {
      button: 0,
      pointerId: 31,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(header, {
      pointerId: 31,
      clientX: 160,
      clientY: 124,
    });
    fireEvent.pointerUp(header, {
      pointerId: 31,
      clientX: 160,
      clientY: 124,
    });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    // 60/24 px of drag at scale 1, snapped to the 12 px grid.
    expect(saved.nodes[0]?.x).toBe(60);
    expect(saved.nodes[0]?.y).toBe(24);
    expect(saved.nodes[0]?.manualPosition).toBe(true);
    // The wrapping frame starts 36/52 px above the block (header room).
    expect(saved.frames[0]?.x).toBe(-36 + 60);
    expect(saved.frames[0]?.y).toBe(-52 + 24);
  });

  it("cancels a frame drag without committing it", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    const header = frameHeader();

    fireEvent.pointerDown(header, {
      button: 0,
      pointerId: 32,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(header, {
      pointerId: 32,
      clientX: 200,
      clientY: 200,
    });
    fireEvent.pointerCancel(header, { pointerId: 32 });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.nodes[0]?.x).toBe(0);
    expect(saved.frames[0]?.x).toBe(-36);
  });

  it("resizes a frame from the bottom-right grip and cancels cleanly", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));

    const frameElement = document.querySelector(
      "[data-flow-frame]",
    ) as HTMLElement;
    const startWidth = Number.parseFloat(frameElement.style.width);

    const grip = document.querySelector(
      "[data-flow-frame-resize]",
    ) as HTMLElement;
    fireEvent.pointerDown(grip, {
      button: 0,
      pointerId: 51,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(grip, {
      pointerId: 51,
      clientX: 220,
      clientY: 180,
    });
    await waitFor(() => {
      const current = document.querySelector(
        "[data-flow-frame]",
      ) as HTMLElement;
      expect(Number.parseFloat(current.style.width)).toBeGreaterThan(startWidth);
    });
    fireEvent.pointerUp(grip, {
      pointerId: 51,
      clientX: 220,
      clientY: 180,
    });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.frames[0]?.width).toBeGreaterThan(startWidth);
    expect(saved.frames[0]?.width % 12).toBe(0);
  });

  it("cancels a frame resize without committing it", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    const startWidth = Number.parseFloat(
      (document.querySelector("[data-flow-frame]") as HTMLElement).style.width,
    );

    const grip = document.querySelector(
      "[data-flow-frame-resize]",
    ) as HTMLElement;
    fireEvent.pointerDown(grip, {
      button: 0,
      pointerId: 52,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(grip, {
      pointerId: 52,
      clientX: 260,
      clientY: 220,
    });
    fireEvent.pointerCancel(grip, { pointerId: 52 });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.frames[0]?.width).toBe(startWidth);
  });

  it("renames a frame inline and recolors it", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));

    fireEvent.doubleClick(frameHeader());
    const input = await mounted.slot.findByLabelText("Название рамки");
    fireEvent.change(input, { target: { value: "Платежи" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await mounted.slot.findByText("Платежи");

    fireEvent.click(
      await mounted.slot.findByLabelText("Цвет рамки: Синий"),
    );

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.frames[0]?.title).toBe("Платежи");
    expect(saved.frames[0]?.color).toBe("blue");
  });

  it("deletes a frame with Delete but keeps its blocks, and Undo restores it", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    await mounted.slot.findByLabelText("Удалить рамку");

    fireEvent.keyDown(window, { key: "Delete" });
    await waitFor(() => {
      expect(document.querySelector("[data-flow-frame]")).toBeNull();
    });
    // The block inside the frame is untouched.
    expect(
      mounted.slot.getByRole("button", { name: "Блок: Старт" }),
    ).toBeTruthy();

    fireEvent.click(mounted.slot.getByLabelText("Отменить (⌘Z)"));
    await waitFor(() => {
      expect(document.querySelector("[data-flow-frame]")).not.toBeNull();
    });

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    const saved = mounted.saves.at(-1) as DiagramDocument;
    expect(saved.frames).toHaveLength(1);
    expect(saved.nodes).toHaveLength(1);
  });

  it("deletes a frame from its own toolbar", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));

    fireEvent.click(await mounted.slot.findByLabelText("Удалить рамку"));
    await waitFor(() => {
      expect(document.querySelector("[data-flow-frame]")).toBeNull();
    });
    expect(
      mounted.slot.getByRole("button", { name: "Блок: Старт" }),
    ).toBeTruthy();
  });
});

describe("minimap", () => {
  it("renders by default, pans the canvas and toggles off", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    expect(mounted.slot.getByLabelText("Мини-карта холста")).toBeTruthy();

    const world = document.querySelector(
      "[data-flow-world]",
    ) as HTMLElement | null;
    expect(world).not.toBeNull();
    const before = (world as HTMLElement).style.transform;

    const overview = mounted.slot.getByLabelText("Обзор диаграммы");
    fireEvent.pointerDown(overview, {
      button: 0,
      pointerId: 41,
      clientX: 40,
      clientY: 40,
    });
    fireEvent.pointerUp(overview, {
      button: 0,
      pointerId: 41,
      clientX: 40,
      clientY: 40,
    });
    await waitFor(() => {
      expect((world as HTMLElement).style.transform).not.toBe(before);
    });

    fireEvent.click(mounted.slot.getByLabelText("Мини-карта"));
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Мини-карта холста")).toBeNull();
    });
    expect(window.localStorage.getItem("bb:flow-diagrams:minimap")).toBe("off");

    fireEvent.click(mounted.slot.getByLabelText("Мини-карта"));
    await waitFor(() => {
      expect(mounted.slot.getByLabelText("Мини-карта холста")).toBeTruthy();
    });
    expect(window.localStorage.getItem("bb:flow-diagrams:minimap")).toBe("on");
  });
});

describe("copy PNG to clipboard", () => {
  const proto = window.HTMLCanvasElement.prototype as unknown as Record<
    string,
    unknown
  >;
  let previousGetContext: unknown;
  let previousToBlob: unknown;
  const write = vi.fn(async () => undefined);
  let lastItems: Record<string, Blob> | null = null;

  beforeEach(() => {
    previousGetContext = proto.getContext;
    previousToBlob = proto.toBlob;
    proto.getContext = () => ({
      scale: () => undefined,
      drawImage: () => undefined,
    });
    proto.toBlob = (callback: (blob: Blob | null) => void) => {
      callback(new Blob(["png-bytes"], { type: "image/png" }));
    };

    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      decoding = "";
      naturalWidth = 800;
      naturalHeight = 600;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);

    class FakeClipboardItem {
      constructor(items: Record<string, Blob>) {
        lastItems = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    write.mockClear();
    lastItems = null;
    vi.stubGlobal("navigator", { clipboard: { write } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    proto.getContext = previousGetContext;
    proto.toBlob = previousToBlob;
  });

  it("copies a PNG from the toolbar button and shows feedback", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(await mounted.slot.findByLabelText("Скопировать PNG"));

    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(Object.keys(lastItems ?? {})).toEqual(["image/png"]);
    expect(lastItems?.["image/png"]?.type).toBe("image/png");
    await mounted.slot.findByText("Скопирован");
  });

  it("copies a transparent PNG from the save menu", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: /^Сохранить$/u }),
    );
    expect(
      await mounted.slot.findByRole("menuitem", {
        name: "Копировать PNG в буфер",
      }),
    ).toBeTruthy();
    fireEvent.click(
      mounted.slot.getByRole("menuitem", {
        name: "Копировать PNG (прозрачный фон)",
      }),
    );
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(Object.keys(lastItems ?? {})).toEqual(["image/png"]);
  });

  it("saves a transparent PNG from the save menu", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    fireEvent.click(
      await mounted.slot.findByRole("button", { name: /^Сохранить$/u }),
    );
    fireEvent.click(
      await mounted.slot.getByRole("menuitem", {
        name: "PNG (прозрачный фон, 2×)",
      }),
    );
    await waitFor(() => {
      expect(mounted.savedFiles.length + rpcCalls(mounted.slot, "fs_list_dir").length)
        .toBeGreaterThan(0);
    });
  });
});

describe("review regressions: minimap box, narrow preference and NaN guards", () => {
  it("sizes the minimap box so the 184×124 svg never overflows", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    const box = document.querySelector("[data-flow-minimap]") as HTMLElement;
    expect(box.style.width).toBe("194px");
    expect(box.style.height).toBe("134px");
    expect(box.className).toContain("overflow-hidden");
    const svg = box.querySelector("svg");
    expect(svg?.getAttribute("width")).toBe("184");
    expect(svg?.getAttribute("height")).toBe("124");
  });

  it("never overwrites the desktop preference from a narrow screen", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    const setWidth = (value: number) => {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value,
      });
      fireEvent(window, new Event("resize"));
    };

    try {
      // Desktop: visible by default, toggling it off is persisted.
      fireEvent.click(mounted.slot.getByLabelText("Мини-карта"));
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText("Мини-карта холста")).toBeNull();
      });
      expect(window.localStorage.getItem("bb:flow-diagrams:minimap")).toBe(
        "off",
      );

      // Narrow: hidden by default, and the toggle is transient only.
      setWidth(600);
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText("Мини-карта холста")).toBeNull();
      });
      fireEvent.click(mounted.slot.getByLabelText("Мини-карта"));
      await waitFor(() => {
        expect(mounted.slot.getByLabelText("Мини-карта холста")).toBeTruthy();
      });
      expect(window.localStorage.getItem("bb:flow-diagrams:minimap")).toBe(
        "off",
      );

      // Back on desktop the persisted value wins again…
      setWidth(1024);
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText("Мини-карта холста")).toBeNull();
      });
      // …and a later shrink resets the transient narrow state.
      setWidth(600);
      fireEvent.click(mounted.slot.getByLabelText("Мини-карта"));
      await mounted.slot.findByLabelText("Мини-карта холста");
      setWidth(1024);
      setWidth(600);
      await waitFor(() => {
        expect(mounted.slot.queryByLabelText("Мини-карта холста")).toBeNull();
      });
      expect(window.localStorage.getItem("bb:flow-diagrams:minimap")).toBe(
        "off",
      );
    } finally {
      setWidth(1024);
      mounted.slot.lifecycle.unmount();
    }
  });

  it("ignores a non-finite pan target from the minimap", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });
    const world = document.querySelector(
      "[data-flow-world]",
    ) as HTMLElement;
    const before = world.style.transform;
    const overview = mounted.slot.getByLabelText("Обзор диаграммы");

    // An unmeasured/broken minimap yields NaN world coordinates; the canvas
    // must keep its transform instead of rendering `translate(NaNpx)`.
    const originalRect = overview.getBoundingClientRect.bind(overview);
    overview.getBoundingClientRect = () =>
      ({ left: Number.NaN, top: Number.NaN, width: 0, height: 0 }) as DOMRect;
    try {
      fireEvent.pointerDown(overview, {
        button: 0,
        pointerId: 77,
        clientX: 20,
        clientY: 20,
      });
      fireEvent.pointerUp(overview, {
        button: 0,
        pointerId: 77,
        clientX: 20,
        clientY: 20,
      });
      expect(world.style.transform).toBe(before);
    } finally {
      overview.getBoundingClientRect = originalRect;
    }
  });
});

describe("review regressions: frame toolbar geometry", () => {
  it("clamps the floating toolbar inside the canvas", () => {
    expect(
      clampOverlayPosition(
        { left: 900, top: 590 },
        { width: 800, height: 600 },
        { width: 288, height: 40 },
      ),
    ).toEqual({ left: 800 - 288 - 8, top: 600 - 40 - 8 });
  });

  it("keeps the minimum padding and does not clamp before measuring", () => {
    expect(
      clampOverlayPosition(
        { left: -50, top: -20 },
        { width: 800, height: 600 },
        { width: 288, height: 40 },
      ),
    ).toEqual({ left: 8, top: 8 });
    expect(
      clampOverlayPosition(
        { left: 420, top: 92 },
        { width: 0, height: 0 },
        { width: 288, height: 40 },
      ),
    ).toEqual({ left: 420, top: 92 });
  });

  it("survives NaN and Infinity input", () => {
    const result = clampOverlayPosition(
      { left: Number.NaN, top: Number.POSITIVE_INFINITY },
      { width: Number.NaN, height: Number.NaN },
      { width: 288, height: 40 },
    );
    expect(Number.isFinite(result.left)).toBe(true);
    expect(Number.isFinite(result.top)).toBe(true);
  });
});

describe("review regressions: frame lifecycle and copy guards", () => {
  function frameHeader(): HTMLElement {
    const header = document.querySelector(
      "[data-flow-frame-header]",
    ) as HTMLElement | null;
    expect(header, "нет заголовка рамки").not.toBeNull();
    return header as HTMLElement;
  }

  it("cancels a frame rename with Escape without committing on blur", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));

    fireEvent.doubleClick(frameHeader());
    const input = await mounted.slot.findByLabelText("Название рамки");
    fireEvent.change(input, { target: { value: "Отменённая" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Название рамки")).toBeNull();
    });
    // The frame is still selected: its toolbar survived the Escape.
    await mounted.slot.findByLabelText("Удалить рамку");

    mounted.slot.lifecycle.unmount();
    await waitFor(() => expect(mounted.saves.length).toBeGreaterThan(0));
    expect(mounted.saves.at(-1)?.frames[0]?.title).toBe("Рамка");
  });

  it("drops a stale frame selection when Undo removes the frame", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    await mounted.slot.findByLabelText("Удалить рамку");

    fireEvent.click(mounted.slot.getByLabelText("Отменить (⌘Z)"));
    await waitFor(() => {
      expect(document.querySelector("[data-flow-frame]")).toBeNull();
    });
    // No toolbar for a frame that no longer exists.
    expect(mounted.slot.queryByLabelText("Удалить рамку")).toBeNull();
  });

  it("clears the frame selection on ⌘A", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    await mounted.slot.findByLabelText("Удалить рамку");

    fireEvent.keyDown(window, { key: "a", metaKey: true });
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Удалить рамку")).toBeNull();
    });
    expect(
      mounted.slot
        .getByRole("button", { name: "Блок: Старт" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("resets frame editing when another diagram opens", async () => {
    const mounted = mount();
    await selectRoot(mounted);
    fireEvent.click(await mounted.slot.findByLabelText("Добавить рамку"));
    fireEvent.doubleClick(frameHeader());
    await mounted.slot.findByLabelText("Название рамки");

    fireEvent.click(await mounted.slot.findByLabelText("Открыть «Вторая»"));
    await waitFor(() => {
      expect(mounted.slot.queryByLabelText("Название рамки")).toBeNull();
    });
    expect(document.querySelector("[data-flow-frame]")).toBeNull();
  });

  it("shows a frame-only diagram without the empty-canvas hint", async () => {
    const mounted = mount({
      firstDocPatch: {
        nodes: [],
        edges: [],
        frames: [
          {
            id: "frame_only",
            title: "Только рамка",
            color: "blue",
            x: 0,
            y: 0,
            width: 400,
            height: 300,
          },
        ],
      },
    });
    await mounted.slot.findByLabelText("Рамка: Только рамка");
    expect(mounted.slot.queryByText("Добавьте первый блок")).toBeNull();
  });
});

describe("review regressions: copy PNG re-entrancy", () => {
  const proto = window.HTMLCanvasElement.prototype as unknown as Record<
    string,
    unknown
  >;
  let previousGetContext: unknown;
  let previousToBlob: unknown;
  const write = vi.fn<() => Promise<void>>();
  let lastItems: Record<string, Blob> | null = null;

  beforeEach(() => {
    previousGetContext = proto.getContext;
    previousToBlob = proto.toBlob;
    proto.getContext = () => ({
      scale: () => undefined,
      drawImage: () => undefined,
    });
    proto.toBlob = (callback: (blob: Blob | null) => void) => {
      callback(new Blob(["png-bytes"], { type: "image/png" }));
    };
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      decoding = "";
      naturalWidth = 800;
      naturalHeight = 600;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    class FakeClipboardItem {
      constructor(items: Record<string, Blob>) {
        lastItems = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    write.mockReset();
    write.mockImplementation(async () => undefined);
    lastItems = null;
    vi.stubGlobal("navigator", { clipboard: { write } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    proto.getContext = previousGetContext;
    proto.toBlob = previousToBlob;
  });

  it("ignores a second copy while the first is still running", async () => {
    const mounted = mount();
    await mounted.slot.findByRole("button", { name: "Блок: Старт" });

    const gate: { release: (() => void) | null } = { release: null };
    write.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          gate.release = resolve;
        }),
    );

    const button = mounted.slot.getByLabelText("Скопировать PNG");
    fireEvent.click(button);
    fireEvent.click(button);

    // The save menu disables its copy items while a copy is in flight.
    fireEvent.click(
      mounted.slot.getByRole("button", { name: /^Сохранить$/u }),
    );
    const item = mounted.slot.getByRole("menuitem", {
      name: "Копировать PNG в буфер",
    }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);

    // The rasterizer runs a microtask chain: wait until the clipboard write is
    // actually pending, then release it.
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    gate.release?.();
    await waitFor(() => {
      expect(mounted.slot.queryByText("Скопирован")).toBeTruthy();
    });
    expect(Object.keys(lastItems ?? {})).toEqual(["image/png"]);
    await waitFor(() => {
      const reopened = mounted.slot.getByRole("menuitem", {
        name: "Копировать PNG в буфер",
      }) as HTMLButtonElement;
      expect(reopened.disabled).toBe(false);
    });
  });
});
