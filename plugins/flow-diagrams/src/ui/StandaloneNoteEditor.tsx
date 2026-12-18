import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { pickClipboardImage } from "../assets.ts";
import type { BacklinkHit } from "../backlinks.ts";
import {
  type WikiTarget,
  prefixMarkdownLines,
  toggleMarkdownCheckbox,
} from "../markdown.ts";
import type { NoteDocument } from "../types.ts";
import { BacklinksPanel } from "./BacklinksPanel.tsx";
import { MarkdownView, type LoadedAsset } from "./MarkdownView.tsx";
import { ActionTooltip } from "./Tooltip.tsx";
import { useWikiAutocomplete } from "./WikiAutocomplete.tsx";

export type NoteView = "edit" | "preview" | "split";
export type NoteSaveStatus = "idle" | "saving" | "saved" | "error";

const FORMATS = [
  { kind: "heading", label: "H2", tooltip: "Заголовок второго уровня" },
  { kind: "bold", label: "B", tooltip: "Жирный текст (**текст**)" },
  { kind: "list", label: "•", tooltip: "Маркированный список" },
  { kind: "checklist", label: "☑", tooltip: "Чек-лист с кликабельными пунктами" },
  { kind: "code", label: "</>", tooltip: "Блок кода" },
] as const;

type FormatKind = (typeof FORMATS)[number]["kind"];

export interface StandaloneNoteEditorProps {
  note: NoteDocument;
  saveStatus: NoteSaveStatus;
  wikiTargets?: ReadonlyArray<WikiTarget>;
  onOpenWikiLink?: (target: string, resolved: WikiTarget | null) => void;
  onChange: (patch: Partial<Pick<NoteDocument, "title" | "content">>) => void;
  onCopy: () => void;
  onSaveAs: () => void;
  onDelete: () => void;
  onClose: () => void;
  /** Current left panel state; the toggle only renders when the handler exists. */
  leftPanelOpen?: boolean;
  onToggleLeftPanel?: () => void;
  /** Opens the full-store search dialog from the note header. */
  onOpenSearch?: () => void;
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

/** Full-width Markdown workspace for a standalone `.md` note. */
export function StandaloneNoteEditor({
  note,
  saveStatus,
  wikiTargets,
  onOpenWikiLink,
  onChange,
  onCopy,
  onSaveAs,
  onDelete,
  onClose,
  leftPanelOpen = true,
  onToggleLeftPanel,
  onOpenSearch,
  onUploadImage,
  onLoadAsset,
  assetScope = "kv",
  onLoadBacklinks,
  onOpenBacklink,
  backlinksRevision = 0,
}: StandaloneNoteEditorProps) {
  const [view, setView] = useState<NoteView>("edit");
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [uploading, setUploading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  // A slow upload must not write into whichever note is open when it lands.
  // Chained inserts (two rapid ⌘V) must not compose from a stale DOM value.
  const valueRef = useRef(note.content);
  valueRef.current = note.content;
  const activeIdRef = useRef(note.id);
  activeIdRef.current = note.id;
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
    onChangeText: (next) => onChange({ content: next.slice(0, 500_000) }),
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
      500_000,
    );
    valueRef.current = next;
    onChange({ content: next });
    const caret = Math.min(start + snippet.length, next.length);
    window.requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
    });
  };

  const uploadFiles = async (file: File | null) => {
    if (file === null || onUploadImage === undefined) return;
    // Captured BEFORE the await: the open note may change while it uploads.
    const targetId = note.id;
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

  useEffect(() => {
    setDeleteArmed(false);
  }, [note.id]);

  const applyFormat = (kind: FormatKind) => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    const value = note.content;
    const start = textarea.selectionStart ?? value.length;
    const end = textarea.selectionEnd ?? start;
    const selected = value.slice(start, end);
    let next = value;
    let caret = end;
    if (kind === "heading") {
      const result = prefixMarkdownLines(value, start, end, "## ");
      next = result.next;
      caret = result.caret;
    } else if (kind === "list" || kind === "checklist") {
      const result = prefixMarkdownLines(
        value,
        start,
        end,
        kind === "list" ? "- " : "- [ ] ",
      );
      next = result.next;
      caret = result.caret;
    } else if (kind === "bold") {
      const body = selected === "" ? "текст" : selected;
      next = `${value.slice(0, start)}**${body}**${value.slice(end)}`;
      caret = start + body.length + 4;
    } else {
      next = `${value.slice(0, start)}\n\`\`\`\n${selected}\n\`\`\`\n${value.slice(end)}`;
      caret = start + selected.length + 5;
    }
    next = next.slice(0, 500_000);
    caret = Math.min(caret, next.length);
    onChange({ content: next });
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

  const editor = (
    <textarea
      ref={textareaRef}
      value={note.content}
      maxLength={500_000}
      onChange={(event) => {
        onChange({ content: event.target.value });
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
      spellCheck={false}
      aria-label="Текст заметки Markdown"
      className="h-full min-h-48 w-full resize-none rounded-lg border border-border bg-background p-3 font-mono text-[12px] leading-relaxed text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
    />
  );

  const preview = (
    <div className="h-full min-h-48 overflow-auto rounded-lg border border-border bg-card p-3">
      <MarkdownView
        source={note.content}
        onToggleCheckbox={(lineIndex) =>
          onChange({ content: toggleMarkdownCheckbox(note.content, lineIndex) })
        }
        wikiTargets={wikiTargets}
        onOpenWikiLink={onOpenWikiLink}
        loadAsset={onLoadAsset}
        storageScope={assetScope}
      />
    </div>
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-flow-no-canvas-select-all=""
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        {onToggleLeftPanel === undefined ? null : (
          <ActionTooltip
            label={
              leftPanelOpen
                ? "Скрыть левую панель (список папок и заметок)"
                : "Показать левую панель (список папок и заметок)"
            }
          >
            <button
              type="button"
              onClick={onToggleLeftPanel}
              aria-pressed={leftPanelOpen}
              aria-label={
                leftPanelOpen ? "Скрыть левую панель" : "Показать левую панель"
              }
              className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon
                name={leftPanelOpen ? "PanelLeftClose" : "PanelLeftOpen"}
                className="size-4"
              />
            </button>
          </ActionTooltip>
        )}
        <Icon name="FileText" className="size-4 shrink-0 text-muted-foreground" />
        <ActionTooltip label="Нажмите, чтобы переименовать заметку">
          <input
            value={note.title}
            maxLength={200}
            onChange={(event) => onChange({ title: event.target.value })}
            onBlur={() => {
              if (note.title.trim() === "") onChange({ title: "Без названия" });
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="Название заметки"
            className="min-w-0 flex-1 rounded-md border border-border/50 bg-transparent px-2 py-1 text-sm font-medium outline-none hover:border-border focus-visible:border-input focus-visible:ring-1 focus-visible:ring-ring"
          />
        </ActionTooltip>
        <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
          .md
        </span>
        {onOpenSearch === undefined ? null : (
          <ActionTooltip label="Поиск по диаграммам, блокам и заметкам (⌘K)">
            <button
              type="button"
              onClick={onOpenSearch}
              aria-label="Поиск"
              className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="Search" className="size-4" />
            </button>
          </ActionTooltip>
        )}
        <span
          className={cn(
            "hidden items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] sm:inline-flex",
            saveStatus === "error"
              ? "border-destructive/40 text-destructive"
              : "border-border text-muted-foreground",
          )}
        >
          <Icon
            name={
              saveStatus === "saving"
                ? "LoaderCircle"
                : saveStatus === "error"
                  ? "TriangleAlert"
                  : "CloudCheck"
            }
            className={cn("size-3.5", saveStatus === "saving" && "animate-spin")}
          />
          {saveStatus === "saving"
            ? "Сохранение…"
            : saveStatus === "error"
              ? "Ошибка"
              : saveStatus === "saved"
                ? "Сохранено"
                : "Автосохранение"}
        </span>
        <ActionTooltip label="Скопировать Markdown в буфер обмена">
          <button
            type="button"
            onClick={onCopy}
            aria-label="Копировать заметку"
            className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="Copy" className="size-4" />
          </button>
        </ActionTooltip>
        <ActionTooltip label="Сохранить заметку как .md на диск">
          <button
            type="button"
            onClick={onSaveAs}
            aria-label="Сохранить .md"
            className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="Download" className="size-4" />
          </button>
        </ActionTooltip>
        <ActionTooltip
          label={
            deleteArmed
              ? "Нажмите ещё раз, чтобы удалить заметку"
              : "Удалить заметку"
          }
        >
          <button
            type="button"
            onClick={() => {
              if (deleteArmed) {
                onDelete();
                return;
              }
              setDeleteArmed(true);
            }}
            aria-label={
              deleteArmed ? "Подтвердить удаление заметки" : "Удалить заметку"
            }
            className={cn(
              "grid size-8 cursor-pointer place-items-center rounded-md",
              deleteArmed
                ? "bg-destructive/10 text-destructive"
                : "text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
            )}
          >
            <Icon name={deleteArmed ? "Check" : "Trash2"} className="size-4" />
          </button>
        </ActionTooltip>
        <ActionTooltip label="Вернуться к диаграмме">
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть заметку"
            className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="X" className="size-4" />
          </button>
        </ActionTooltip>
      </header>

      <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-1.5">
        <ActionTooltip label="Редактировать Markdown">
          <button
            type="button"
            onClick={() => setView("edit")}
            aria-pressed={view === "edit"}
            className={tabClass(view === "edit")}
          >
            Правка
          </button>
        </ActionTooltip>
        <ActionTooltip label="Просмотр с кликабельными чек-листами">
          <button
            type="button"
            onClick={() => setView("preview")}
            aria-pressed={view === "preview"}
            className={tabClass(view === "preview")}
          >
            Просмотр
          </button>
        </ActionTooltip>
        <ActionTooltip label="Редактор и просмотр рядом (на широком экране)">
          <button
            type="button"
            onClick={() => setView("split")}
            aria-pressed={view === "split"}
            className={tabClass(view === "split")}
          >
            <span className="inline-flex items-center gap-1">
              <Icon name="Columns2" className="size-3.5" />
              Раздельно
            </span>
          </button>
        </ActionTooltip>
        {view === "preview" ? null : (
          <>
        <span className="mx-0.5 h-5 w-px bg-border" />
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
                className={cn("size-3.5", uploading && "animate-spin")}
              />
            </button>
          </ActionTooltip>
        )}
          </>
        )}
        <span className="flex-1" />
        <span className="text-[11px] text-muted-foreground">
          {note.content.length.toLocaleString("ru")} символов
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {view === "edit" ? (
          <div className="h-full">{editor}</div>
        ) : view === "preview" ? (
          <div className="h-full">{preview}</div>
        ) : (
          <div className="grid h-full gap-3 md:grid-cols-2">
            {editor}
            {preview}
          </div>
        )}
      </div>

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

      <BacklinksPanel
        kind="note"
        targetId={note.id}
        refreshKey={backlinksRevision}
        loadBacklinks={onLoadBacklinks}
        onOpenBacklink={onOpenBacklink}
      />
    </div>
  );
}
