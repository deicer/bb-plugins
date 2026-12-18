import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildExportPayload,
  copyPngToClipboard,
  fileSlug,
  tryNativeSaveFilePicker,
} from "../src/save-file.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import type { DiagramDocument } from "../src/types.ts";

type WritableStub = {
  write: (data: string | Blob) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
};

function installWindow(
  picker?: (options: {
    suggestedName: string;
    types: unknown[];
  }) => Promise<{ createWritable: () => Promise<WritableStub> }>,
): void {
  (globalThis as { window?: unknown }).window = {
    ...(picker === undefined ? {} : { showSaveFilePicker: picker }),
  };
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

const doc: DiagramDocument = createDefaultDiagram("Схема", "diag_export");

describe("fileSlug", () => {
  it("transliterates Cyrillic and strips unsafe characters", () => {
    expect(fileSlug("Моя диаграмма")).toBe("moya-diagramma");
    expect(fileSlug("A/B: test?!")).toBe("a-b-test");
    expect(fileSlug("!!!")).toBe("diagram");
    expect(fileSlug("x".repeat(200)).length).toBeLessThanOrEqual(64);
  });
});

describe("buildExportPayload", () => {
  it("builds SVG, PlantUML, Mermaid and JSON payloads", async () => {
    const svg = await buildExportPayload(doc, "svg", "dark");
    expect(svg.fileName).toBe("shema.svg");
    expect(svg.mimeType).toBe("image/svg+xml");
    expect(svg.extension).toBe(".svg");
    expect(svg.encoding).toBe("utf8");
    expect(svg.rpcContent).toBe(svg.content);
    expect(svg.rpcContent).toContain('fill="#0f172a"');

    const activity = await buildExportPayload(doc, "puml-activity");
    expect(activity.fileName).toBe("shema.puml");
    expect(activity.rpcContent.startsWith("@startuml")).toBe(true);

    const state = await buildExportPayload(doc, "puml-state");
    expect(state.rpcContent).toContain("state ");

    const mermaid = await buildExportPayload(doc, "mermaid");
    expect(mermaid.fileName).toBe("shema.mmd");
    expect(mermaid.rpcContent.startsWith("flowchart TD")).toBe(true);

    const json = await buildExportPayload(doc, "json");
    expect(json.fileName).toBe("shema.flow.json");
    expect(json.extension).toBe(".json");
    expect(JSON.parse(json.rpcContent).id).toBe("diag_export");
  });

  it("builds the two Markdown payloads", async () => {
    const withNotes: DiagramDocument = {
      ...doc,
      notes: "# План\n\n- [ ] Шаг",
    };
    const notes = await buildExportPayload(withNotes, "markdown-notes");
    expect(notes.fileName).toBe("shema.md");
    expect(notes.mimeType).toBe("text/markdown");
    expect(notes.extension).toBe(".md");
    expect(notes.encoding).toBe("utf8");
    expect(notes.rpcContent).toBe(withNotes.notes);

    const combined = await buildExportPayload(withNotes, "markdown-doc");
    expect(combined.fileName).toBe("shema-doc.md");
    expect(combined.rpcContent.startsWith("# Схема")).toBe(true);
    expect(combined.rpcContent).toContain("# План");
    expect(combined.rpcContent).toContain("```mermaid");
    expect(combined.rpcContent).toContain("flowchart TD");

    const withoutNotes = await buildExportPayload(
      { ...doc, notes: "" },
      "markdown-doc",
    );
    expect(withoutNotes.rpcContent.startsWith("# Схема\n\n```mermaid")).toBe(
      true,
    );
    expect(withoutNotes.rpcContent).not.toContain("\n\n\n```mermaid");
  });
});

describe("tryNativeSaveFilePicker", () => {
  it("reports a missing File System Access API as unsupported", async () => {
    installWindow();
    const payload = await buildExportPayload(doc, "svg");
    await expect(tryNativeSaveFilePicker(payload)).resolves.toBe("unsupported");
  });

  it("treats a picker AbortError as a silent cancel", async () => {
    installWindow(async () => {
      const error = new Error("cancelled");
      error.name = "AbortError";
      throw error;
    });
    const payload = await buildExportPayload(doc, "svg");
    await expect(tryNativeSaveFilePicker(payload)).resolves.toBe("cancelled");
  });

  it("treats a blocked picker as unsupported", async () => {
    installWindow(async () => {
      throw new Error("SecurityError");
    });
    const payload = await buildExportPayload(doc, "svg");
    await expect(tryNativeSaveFilePicker(payload)).resolves.toBe("unsupported");
  });

  it("writes through the chosen handle", async () => {
    const written: Array<string | Blob> = [];
    const close = vi.fn(async () => undefined);
    installWindow(async () => ({
      createWritable: async () => ({
        write: async (data: string | Blob) => {
          written.push(data);
        },
        close,
        abort: async () => undefined,
      }),
    }));
    const payload = await buildExportPayload(doc, "svg");
    await expect(tryNativeSaveFilePicker(payload)).resolves.toBe("saved");
    expect(written).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("rethrows write failures and aborts the stream", async () => {
    const abort = vi.fn(async () => undefined);
    installWindow(async () => ({
      createWritable: async () => ({
        write: async () => {
          throw new Error("disk full");
        },
        close: async () => undefined,
        abort,
      }),
    }));
    const payload = await buildExportPayload(doc, "svg");
    await expect(tryNativeSaveFilePicker(payload)).rejects.toThrow(/disk full/u);
    expect(abort).toHaveBeenCalledTimes(1);
  });
});

describe("PNG clipboard export", () => {
  /** Minimal browser pieces `svgToPngBlob` needs, without a real canvas. */
  function installPngDom(): void {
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
    const context = { scale: () => undefined, drawImage: () => undefined };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toBlob: (callback: (blob: Blob | null) => void) => {
        callback(new Blob(["png-bytes"], { type: "image/png" }));
      },
    };
    Object.assign(globalThis, {
      Image: FakeImage,
      document: { createElement: () => canvas },
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as { Image?: unknown }).Image;
    delete (globalThis as { document?: unknown }).document;
    delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
  });

  it("builds a png-transparent payload with a transparent SVG", async () => {
    installPngDom();
    const payload = await buildExportPayload(doc, "png-transparent", "light");
    expect(payload.fileName).toBe("shema-transparent.png");
    expect(payload.mimeType).toBe("image/png");
    expect(payload.extension).toBe(".png");
    expect(payload.encoding).toBe("base64");
    expect(payload.content).toBeInstanceOf(Blob);
    expect((payload.content as Blob).type).toBe("image/png");
    // One shared base64 encoder: the bytes decode back exactly.
    expect(Buffer.from(payload.rpcContent, "base64").toString("utf8")).toBe(
      "png-bytes",
    );
  });

  it("keeps the plain png filename without the suffix", async () => {
    installPngDom();
    const payload = await buildExportPayload(doc, "png", "dark");
    expect(payload.fileName).toBe("shema.png");
  });

  it("writes an image/png ClipboardItem", async () => {
    installPngDom();
    const write = vi.fn(async () => undefined);
    class FakeClipboardItem {
      static last: Record<string, Blob> | null = null;
      constructor(items: Record<string, Blob>) {
        FakeClipboardItem.last = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", { clipboard: { write } });

    await copyPngToClipboard(doc, { theme: "dark", transparent: true });
    expect(write).toHaveBeenCalledTimes(1);
    const items = FakeClipboardItem.last as Record<string, Blob> | null;
    expect(Object.keys(items ?? {})).toEqual(["image/png"]);
    expect(items?.["image/png"]).toBeInstanceOf(Blob);
    expect(items?.["image/png"]?.type).toBe("image/png");
  });

  it("explains clearly when the clipboard API is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    await expect(
      copyPngToClipboard(doc, { theme: "light" }),
    ).rejects.toThrow(
      "Копирование PNG не поддерживается в этом браузере — используйте «Сохранить PNG»",
    );
  });

  it("explains clearly when ClipboardItem is missing", async () => {
    const write = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { write } });
    await expect(
      copyPngToClipboard(doc, { theme: "light" }),
    ).rejects.toThrow(/не поддерживается в этом браузере/u);
    expect(write).not.toHaveBeenCalled();
  });
});
