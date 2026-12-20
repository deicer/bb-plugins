import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { pickClipboardImage } from "../assets.ts";
import type { BacklinkHit } from "../backlinks.ts";
import {
  type WikiTarget,
  prefixMarkdownLines,
} from "../markdown.ts";
import type { ExportFormat } from "../save-file.ts";
import { MAX_NOTES_LENGTH } from "../types.ts";
import type { DiagramDocument } from "../types.ts";
import { BacklinksPanel } from "./BacklinksPanel.tsx";
import { MarkdownView, type LoadedAsset } from "./MarkdownView.tsx";
import { ActionTooltip } from "./Tooltip.tsx";
import { UmlDrawer } from "./UmlDrawer.tsx";
import { useWikiAutocomplete } from "./WikiAutocomplete.tsx";

export type RightPanel = "none" | "notes" | "uml";
export type NotesMode = "edit" | "preview";

type FormatKind = "heading" | "bold" | "list" | "checklist" | "code";

const FORMATS: ReadonlyArray<{
  kind: FormatKind;
  label: string;
  tooltip: string;
}> = [
  { kind: "heading", label: "H2", tooltip: "Заголовок второго уровня" },
  { kind: "bold", label: "B", tooltip: "Жирный текст (**текст**)" },
  { kind: "list", label: "•", tooltip: "Маркированный список" },
  { kind: "checklist", label: "☑", tooltip: "Чек-лист с кликабельными пунктами" },
  { kind: "code", label: "</>", tooltip: "Блок кода" },
];

export interface NotesDrawerProps {
  doc: DiagramDocument;
  panel: Exclude<RightPanel, "none">;
  wikiTargets?: ReadonlyArray<WikiTarget>;
  onOpenWikiLink?: (target: string, resolved: WikiTarget | null) => void;
  notesMode: NotesMode;
  onNotesModeChange: (mode: NotesMode) => void;
  onChangeNotes: (notes: string) => void;
  onToggleCheckbox: (lineIndex: number) => void;
  onCopyNotes: () => void;
  onSaveNotes: () => void;
  onPanelChange: (panel: RightPanel) => void;
  onSaveUml: (format: ExportFormat) => void;
  /** Uploads a pasted/picked image and returns its relative Markdown path. */
  onUploadImage?: (file: File) => Promise<string | null>;
  /** Loads a stored `![…](.assets/…)` image for the preview. */
  onLoadAsset?: (fileName: string) => Promise<LoadedAsset | null>;
  /** Store identity for the image cache. */
  assetScope?: string;
  onLoadBacklinks?: (
    kind: "diagram" | "note",
    id: string,
  ) => Promise<BacklinkHit[]>;
  onOpenBacklink?: (hit: BacklinkHit) => void;
  backlinksRevision?: number;
}

/**
 * Right-hand panel: Markdown notes (edit/preview) and the UML/Mermaid code
 * view behind one header with explicit tabs and a one-click hide button.
 */
export function NotesDrawer({
  doc,
  panel,
  wikiTargets,
  onOpenWikiLink,
  notesMode,
  onNotesModeChange,
  onChangeNotes,
  onToggleCheckbox,
  onCopyNotes,
  onSaveNotes,
  onPanelChange,
  onSaveUml,
  onUploadImage,
  onLoadAsset,
  assetScope = "kv",
  onLoadBacklinks,
  onOpenBacklink,
  backlinksRevision = 0,
}: NotesDrawerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  // An upload can outlive the document it started in (or the whole panel), so
  // the insert path must prove it still owns the open diagram.
  // Chained inserts (two rapid ⌘V) must not compose from a stale DOM value.
  const valueRef = useRef(doc.notes);
  valueRef.current = doc.notes;
  const activeIdRef = useRef(doc.id);
  activeIdRef.current = doc.id;
  const mountedRef = useRef(true);
  const uploadCountRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const wiki = useWikiAutocomplete({
    textareaRef,
    targets: wikiTargets,
    onChangeText: (next) => onChangeNotes(next.slice(0, MAX_NOTES_LENGTH)),
  });

  /** Inserts `![Изображение](…/.assets/…)` at the caret of the live textarea. */
  const insertImage = (src: string) => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    const value = valueRef.current;
    const start = Math.min(textarea.selectionStart ?? value.length, value.length);
    const end = Math.min(textarea.selectionEnd ?? start, value.length);
    const snippet = `![Изображение](${src})`;
    const next = `${value.slice(0, start)}${snippet}${value.slice(end)}`.slice(
      0,
      MAX_NOTES_LENGTH,
    );
    valueRef.current = next;
    onChangeNotes(next);
    const caret = Math.min(start + snippet.length, next.length);
    window.requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
    });
  };

  const uploadFiles = async (file: File | null) => {
    if (file === null || onUploadImage === undefined) return;
    // Captured BEFORE the await: a slow upload must never write into another
    // diagram that was opened meanwhile.
    const targetId = doc.id;
    uploadCountRef.current += 1;
    setUploading(true);
    try {
      const wasConnected = textareaRef.current?.isConnected === true;
      const src = await onUploadImage(file);
      if (!mountedRef.current || activeIdRef.current !== targetId) return;
      if (!wasConnected || textareaRef.current?.isConnected !== true) return;
      if (src !== null) insertImage(src);
    } finally {
      // A counter, not a boolean: a second ⌘V must not clear the spinner early.
      uploadCountRef.current = Math.max(0, uploadCountRef.current - 1);
      if (mountedRef.current && uploadCountRef.current === 0) {
        setUploading(false);
      }
    }
  };

  const applyFormat = (kind: FormatKind) => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    const value = doc.notes;
    const start = textarea.selectionStart ?? value.length;
    const end = textarea.selectionEnd ?? start;
    const selected = value.slice(start, end);
    let next = value;
    let caret = end;

    switch (kind) {
      case "heading": {
        const result = prefixMarkdownLines(value, start, end, "## ");
        next = result.next;
        caret = result.caret;
        break;
      }
      case "list":
      case "checklist": {
        const result = prefixMarkdownLines(
          value,
          start,
          end,
          kind === "list" ? "- " : "- [ ] ",
        );
        next = result.next;
        caret = result.caret;
        break;
      }
      case "bold": {
        const body = selected === "" ? "текст" : selected;
        next = `${value.slice(0, start)}**${body}**${value.slice(end)}`;
        caret = start + body.length + 4;
        break;
      }
      case "code":
      default: {
        const body = selected;
        next = `${value.slice(0, start)}\n\`\`\`\n${body}\n\`\`\`\n${value.slice(end)}`;
        caret = start + 5 + body.length;
        break;
      }
    }

    onChangeNotes(next.slice(0, MAX_NOTES_LENGTH));
    window.requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
    });
  };

  const tabClass = (active: boolean) =>
    cn(
      "cursor-pointer rounded-md px-2.5 py-1 text-xs transition-colors",
      active
        ? "bg-muted font-medium text-foreground"
        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
    );

  return (
    <aside
      className="flex h-full min-h-0 flex-col border-l border-border bg-card"
      style={{ width: 380, maxWidth: "100vw" }}
      aria-label="Панель заметок и кода"
      data-flow-no-canvas-select-all=""
      tabIndex={-1}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
        <ActionTooltip label="Markdown-заметки этой диаграммы">
          <button
            type="button"
            onClick={() => onPanelChange("notes")}
            aria-pressed={panel === "notes"}
            className={tabClass(panel === "notes")}
          >
            Заметки .md
          </button>
        </ActionTooltip>
        <ActionTooltip label="Код PlantUML и Mermaid для этой диаграммы">
          <button
            type="button"
            onClick={() => onPanelChange("uml")}
            aria-pressed={panel === "uml"}
            className={tabClass(panel === "uml")}
          >
            Код UML
          </button>
        </ActionTooltip>
        <span className="flex-1" />
        <ActionTooltip label="Скрыть правую панель">
          <button
            type="button"
            onClick={() => onPanelChange("none")}
            aria-label="Скрыть правую панель"
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="PanelRightClose" className="size-3.5" />
            Скрыть
          </button>
        </ActionTooltip>
      </div>

      {panel === "uml" ? (
        <UmlDrawer doc={doc} onSave={onSaveUml} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
            <div className="flex items-center gap-1">
              <ActionTooltip label="Редактировать текст заметок">
                <button
                  type="button"
                  onClick={() => onNotesModeChange("edit")}
                  aria-pressed={notesMode === "edit"}
                  className={tabClass(notesMode === "edit")}
                >
                  Правка
                </button>
              </ActionTooltip>
              <ActionTooltip label="Просмотр с кликабельными чек-листами">
                <button
                  type="button"
                  onClick={() => onNotesModeChange("preview")}
                  aria-pressed={notesMode === "preview"}
                  className={tabClass(notesMode === "preview")}
                >
                  Просмотр
                </button>
              </ActionTooltip>
            </div>
            {notesMode === "edit" ? (
              <>
                <span className="mx-0.5 h-5 w-px bg-border" />
                <div className="flex items-center gap-0.5">
                  {FORMATS.map((entry) => (
                    <ActionTooltip key={entry.kind} label={entry.tooltip}>
                      <button
                        type="button"
                        onClick={() => applyFormat(entry.kind)}
                        aria-label={entry.tooltip}
                        className="grid size-7 cursor-pointer place-items-center rounded-md text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        {entry.label}
                      </button>
                    </ActionTooltip>
                  ))}
                  {onUploadImage === undefined ? null : (
                    <ActionTooltip label="Вставить картинку с диска (или вставьте скриншот через ⌘V)">
                      <button
                        type="button"
                        onClick={() => imageInputRef.current?.click()}
                        disabled={uploading}
                        aria-label="Вставить картинку"
                        className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Icon
                          name={uploading ? "LoaderCircle" : "ImagePlus"}
                          className={cn(
                            "size-3.5",
                            uploading && "animate-spin",
                          )}
                        />
                      </button>
                    </ActionTooltip>
                  )}
                </div>
              </>
            ) : null}
            <span className="flex-1" />
            <ActionTooltip label="Скопировать заметки как Markdown">
              <button
                type="button"
                onClick={onCopyNotes}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="Copy" className="size-3.5" />
                Копировать
              </button>
            </ActionTooltip>
            <ActionTooltip label="Сохранить заметки в файл .md">
              <button
                type="button"
                onClick={onSaveNotes}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="Download" className="size-3.5" />
                Сохранить .md
              </button>
            </ActionTooltip>
          </div>

          {notesMode === "edit" ? (
            <div className="relative flex min-h-0 flex-1 flex-col">
              <textarea
                ref={textareaRef}
                value={doc.notes}
                maxLength={MAX_NOTES_LENGTH}
                onChange={(event) => {
                  onChangeNotes(event.target.value);
                  wiki.sync();
                }}
                onKeyDown={(event) => {
                  wiki.handleKeyDown(event);
                }}
                onSelect={() => wiki.sync()}
                onClick={() => wiki.sync()}
                onBlur={() => wiki.close()}
                onPaste={(event) => {
                  const file = pickClipboardImage(event.clipboardData);
                  if (onUploadImage === undefined || file === null) return;
                  // A pasted screenshot must become an asset, not raw text.
                  event.preventDefault();
                  void uploadFiles(file);
                }}
                placeholder={"# Заметки\n\n- [ ] Проверить сценарий\n- [x] Согласовать с командой"}
                spellCheck={false}
                aria-label="Текст заметок в Markdown"
                className="min-h-0 flex-1 resize-none border-0 bg-transparent p-3 font-mono text-[12px] leading-relaxed text-foreground outline-none"
              />
              {wiki.render()}
              <input
                ref={imageInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0] ?? null;
                  event.target.value = "";
                  void uploadFiles(file);
                }}
              />
            </div>
          ) : (
            <div
              tabIndex={-1}
              data-flow-no-canvas-select-all=""
              className="min-h-0 flex-1 overflow-auto p-3 outline-none"
            >
              <MarkdownView
                source={doc.notes}
                onToggleCheckbox={onToggleCheckbox}
                wikiTargets={wikiTargets}
                onOpenWikiLink={onOpenWikiLink}
                loadAsset={onLoadAsset}
                storageScope={assetScope}
              />
            </div>
          )}

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
            <span>{doc.notes.length.toLocaleString("ru")} / 100 000 символов</span>
            <span>Чек-листы в просмотре меняют заметки</span>
          </div>
          <BacklinksPanel
            kind="diagram"
            targetId={doc.id}
            refreshKey={backlinksRevision}
            loadBacklinks={onLoadBacklinks}
            onOpenBacklink={onOpenBacklink}
          />
        </div>
      )}
    </aside>
  );
}
