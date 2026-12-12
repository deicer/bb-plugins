// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDefaultDiagram } from "../src/graph.ts";
import {
  type DiagramDocument,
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
  saves: DiagramDocument[];
  savedFiles: string[];
}

function mount(
  options: { subPath?: string; failSaves?: number } = {},
): Mounted {
  const first = createDefaultDiagram("Первая", "diag_a");
  const second = createDefaultDiagram("Вторая", "diag_b");
  const docs = new Map<string, DiagramDocument>([
    [first.id, first],
    [second.id, second],
  ]);
  const saves: DiagramDocument[] = [];
  const savedFiles: string[] = [];
  let failuresLeft = options.failSaves ?? 0;
  const summaries = (): DiagramSummary[] =>
    [...docs.values()].map(summarizeDiagram);

  const slot = renderSlot(
    { component: panel.component },
    { subPath: options.subPath ?? "" },
    {
      rpc: {
        diagrams_list: () => ({ diagrams: summaries() }),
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
  return { slot, docs, saves, savedFiles };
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
