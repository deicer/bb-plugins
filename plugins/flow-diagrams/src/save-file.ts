import { bytesToBase64 } from "./assets.ts";
import { exportDiagramJson, toMermaidFlowchart, toPlantUmlActivity, toPlantUmlState } from "./uml.ts";
import { type SvgTheme, toStandaloneSvg } from "./svg-export.ts";
import type { AllowedSaveExtension, DiagramDocument } from "./types.ts";

export type ExportFormat =
  | "svg"
  | "png"
  | "png-transparent"
  | "puml-activity"
  | "puml-state"
  | "mermaid"
  | "json"
  | "markdown-notes"
  | "markdown-doc";

export interface ExportPayload {
  format: ExportFormat;
  fileName: string;
  mimeType: string;
  extension: AllowedSaveExtension;
  /** Body for the native picker / browser download. */
  content: string | Blob;
  encoding: "utf8" | "base64";
  /** Body the server-side disk writer expects (utf8 text or base64 bytes). */
  rpcContent: string;
}

const CYRILLIC: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z",
  и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

/** ASCII-safe file stem: the disk picker and shell tools stay happy. */
export function fileSlug(title: string): string {
  const latin = [...title.toLowerCase()]
    .map((char) => CYRILLIC[char] ?? char)
    .join("");
  const slug = latin
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return slug === "" ? "diagram" : slug;
}

async function blobToBase64(blob: Blob): Promise<string> {
  // One shared encoder (`assets.ts` already chunks at 8 KB) keeps PNG and
  // pasted-image base64 identical everywhere.
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

/** Rasterizes the standalone SVG at `scale`x for a crisp HiDPI PNG. */
export async function svgToPngBlob(svg: string, scale = 2): Promise<Blob> {
  if (typeof document === "undefined") {
    throw new Error("PNG-экспорт доступен только в браузере");
  }
  const source = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const image = new Image();
  image.decoding = "sync";
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Не удалось отрисовать SVG"));
    image.src = source;
  });
  const width = Math.max(1, Math.round((image.naturalWidth || 800) * scale));
  const height = Math.max(1, Math.round((image.naturalHeight || 600) * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("Canvas недоступен");
  context.scale(scale, scale);
  context.drawImage(image, 0, 0, width / scale, height / scale);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new Error("Не удалось создать PNG"));
      else resolve(blob);
    }, "image/png");
  });
}

/**
 * Puts a 2× PNG of the diagram on the clipboard. Needs both the async
 * clipboard API and `ClipboardItem`; a browser without them gets a clear
 * Russian message instead of a silent failure.
 */
export async function copyPngToClipboard(
  doc: DiagramDocument,
  opts: { theme: SvgTheme; transparent?: boolean },
): Promise<void> {
  const clipboard =
    typeof navigator === "undefined" ? undefined : navigator.clipboard;
  const itemCtor =
    typeof ClipboardItem === "undefined" ? undefined : ClipboardItem;
  if (
    clipboard === undefined ||
    typeof clipboard.write !== "function" ||
    itemCtor === undefined
  ) {
    throw new Error(
      "Копирование PNG не поддерживается в этом браузере — используйте «Сохранить PNG»",
    );
  }
  const blob = await svgToPngBlob(
    toStandaloneSvg(doc, { theme: opts.theme, transparent: opts.transparent }),
    2,
  );
  await clipboard.write([new itemCtor({ "image/png": blob })]);
}

export async function buildExportPayload(
  doc: DiagramDocument,
  format: ExportFormat,
  theme: SvgTheme = "light",
): Promise<ExportPayload> {
  const slug = fileSlug(doc.title);
  switch (format) {
    case "svg": {
      const content = toStandaloneSvg(doc, { theme });
      return {
        format,
        fileName: `${slug}.svg`,
        mimeType: "image/svg+xml",
        extension: ".svg",
        content,
        encoding: "utf8",
        rpcContent: content,
      };
    }
    case "png":
    case "png-transparent": {
      const transparent = format === "png-transparent";
      const blob = await svgToPngBlob(
        toStandaloneSvg(doc, { theme, transparent }),
        2,
      );
      return {
        format,
        fileName: `${slug}${transparent ? "-transparent" : ""}.png`,
        mimeType: "image/png",
        extension: ".png",
        content: blob,
        encoding: "base64",
        rpcContent: await blobToBase64(blob),
      };
    }
    case "puml-activity": {
      const content = toPlantUmlActivity(doc);
      return {
        format,
        fileName: `${slug}.puml`,
        mimeType: "text/plain",
        extension: ".puml",
        content,
        encoding: "utf8",
        rpcContent: content,
      };
    }
    case "puml-state": {
      const content = toPlantUmlState(doc);
      return {
        format,
        fileName: `${slug}.puml`,
        mimeType: "text/plain",
        extension: ".puml",
        content,
        encoding: "utf8",
        rpcContent: content,
      };
    }
    case "mermaid": {
      const content = toMermaidFlowchart(doc);
      return {
        format,
        fileName: `${slug}.mmd`,
        mimeType: "text/plain",
        extension: ".mmd",
        content,
        encoding: "utf8",
        rpcContent: content,
      };
    }
    case "markdown-notes": {
      const content = doc.notes ?? "";
      return {
        format,
        fileName: `${slug}.md`,
        mimeType: "text/markdown",
        extension: ".md",
        content,
        encoding: "utf8",
        rpcContent: content,
      };
    }
    case "markdown-doc": {
      const notes = (doc.notes ?? "").trim();
      const parts = [`# ${doc.title}`, ""];
      // No triple blank line when a diagram has no notes yet.
      if (notes !== "") parts.push(notes, "");
      parts.push("```mermaid", toMermaidFlowchart(doc), "```", "");
      const content = parts.join("\n");
      return {
        format,
        fileName: `${slug}-doc.md`,
        mimeType: "text/markdown",
        extension: ".md",
        content,
        encoding: "utf8",
        rpcContent: content,
      };
    }
    case "json":
    default: {
      const content = exportDiagramJson(doc);
      return {
        format: "json",
        fileName: `${slug}.flow.json`,
        mimeType: "application/json",
        extension: ".json",
        content,
        encoding: "utf8",
        rpcContent: content,
      };
    }
  }
}

interface WritableLike {
  write(data: string | Blob): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface FileHandleLike {
  createWritable(): Promise<WritableLike>;
}

type SaveFilePicker = (options: {
  suggestedName: string;
  types: Array<{
    description: string;
    accept: Record<string, string[]>;
  }>;
}) => Promise<FileHandleLike>;

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: string }).name === "AbortError"
  );
}

/**
 * Native OS "Save as" dialog. Returns `"cancelled"` when the person closes it
 * (the AbortError must stay silent) and `"unsupported"` when the browser has no
 * File System Access API, so the caller can fall back to the disk-picker modal.
 * Write failures propagate: a full disk is not "unsupported".
 */
export async function tryNativeSaveFilePicker(
  payload: ExportPayload,
): Promise<"saved" | "cancelled" | "unsupported"> {
  const picker = (window as { showSaveFilePicker?: SaveFilePicker })
    .showSaveFilePicker;
  if (typeof picker !== "function") return "unsupported";

  let handle: FileHandleLike;
  try {
    handle = await picker.call(window, {
      suggestedName: payload.fileName,
      types: [
        {
          description: payload.format.toUpperCase(),
          accept: { [payload.mimeType]: [payload.extension] },
        },
      ],
    });
  } catch (error) {
    return isAbortError(error) ? "cancelled" : "unsupported";
  }

  const writable = await handle.createWritable();
  try {
    await writable.write(payload.content);
    await writable.close();
    return "saved";
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

function payloadBlob(payload: ExportPayload): Blob {
  return payload.content instanceof Blob
    ? payload.content
    : new Blob([payload.content], {
        type: `${payload.mimeType};charset=utf-8`,
      });
}

/** Universal fallback: a real `<a download>` click, no server involved. */
export function triggerBrowserDownload(payload: ExportPayload): void {
  const url = URL.createObjectURL(payloadBlob(payload));
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = payload.fileName;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    // Give the browser a tick to start the download before revoking.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}
