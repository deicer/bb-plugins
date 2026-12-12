// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDefaultDiagram } from "../src/graph.ts";
import {
  type DiagramDocument,
  type DiagramFolder,
  type DiagramSummary,
  summarizeDiagram,
} from "../src/types.ts";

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

interface Mounted {
  slot: RenderedSlot;
  docs: Map<string, DiagramDocument>;
  folders: DiagramFolder[];
  saves: DiagramDocument[];
  savedFiles: string[];
}

function mount(
  options: {
    subPath?: string;
    failSaves?: number;
    folders?: DiagramFolder[];
    notes?: string;
  } = {},
): Mounted {
  const first: DiagramDocument = {
    ...createDefaultDiagram("Первая", "diag_a"),
    notes: options.notes ?? "",
  };
  const second = createDefaultDiagram("Вторая", "diag_b");
  const docs = new Map<string, DiagramDocument>([
    [first.id, first],
    [second.id, second],
  ]);
  const folderList = [...(options.folders ?? [])];
  const saves: DiagramDocument[] = [];
  const savedFiles: string[] = [];
  let failuresLeft = options.failSaves ?? 0;
  const summaries = (): DiagramSummary[] =>
    [...docs.values()].map(summarizeDiagram);
  const folders = (): DiagramFolder[] =>
    [...folderList].sort((a, b) =>
      a.name.localeCompare(b.name, "ru", { sensitivity: "base" }),
    );

  const slot = renderSlot(
    { component: panel.component },
    { subPath: options.subPath ?? "" },
    {
      rpc: {
        diagrams_list: () => ({ diagrams: summaries(), folders: folders() }),
        folders_create: ({ name }: { name: string }) => {
          const folder: DiagramFolder = {
            id: `folder_${folderList.length + 1}`,
            name,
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
        fs_list_dir: ({ path }: { path?: string }) => ({
          currentDir: path ?? "/tmp",
          parentDir: "/",
          shortcuts: [],
          directories: [],
          files: ["existing.svg"],
        }),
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
  return { slot, docs, folders: folderList, saves, savedFiles };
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
      const mounted = mount({ notes: "# План" });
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
      const mounted = mount({ notes: "- [ ] Пункт" });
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
