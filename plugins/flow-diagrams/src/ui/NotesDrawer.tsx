import { useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { prefixMarkdownLines } from "../markdown.ts";
import type { ExportFormat } from "../save-file.ts";
import { MAX_NOTES_LENGTH } from "../types.ts";
import type { DiagramDocument } from "../types.ts";
import { MarkdownView } from "./MarkdownView.tsx";
import { ActionTooltip } from "./Tooltip.tsx";
import { UmlDrawer } from "./UmlDrawer.tsx";

export type RightPanel = "none" | "notes" | "uml";
export type NotesMode = "edit" | "preview";

type FormatKind = "heading" | "bold" | "list" | "checklist" | "code";

const FORMATS: ReadonlyArray<{
  kind: FormatKind;
  label: string;
  tooltip: string;
  icon: string;
}> = [
  { kind: "heading", label: "H2", tooltip: "Заголовок второго уровня", icon: "Heading2" },
  { kind: "bold", label: "B", tooltip: "Жирный текст (**текст**)", icon: "Bold" },
  { kind: "list", label: "•", tooltip: "Маркированный список", icon: "List" },
  { kind: "checklist", label: "☑", tooltip: "Чек-лист с кликабельными пунктами", icon: "ListChecks" },
  { kind: "code", label: "</>", tooltip: "Блок кода", icon: "Code2" },
];

export interface NotesDrawerProps {
  doc: DiagramDocument;
  panel: Exclude<RightPanel, "none">;
  notesMode: NotesMode;
  onNotesModeChange: (mode: NotesMode) => void;
  onChangeNotes: (notes: string) => void;
  onToggleCheckbox: (lineIndex: number) => void;
  onCopyNotes: () => void;
  onSaveNotes: () => void;
  onPanelChange: (panel: RightPanel) => void;
  onSaveUml: (format: ExportFormat) => void;
}

/**
 * Right-hand panel: Markdown notes (edit/preview) and the UML/Mermaid code
 * view behind one header with explicit tabs and a one-click hide button.
 */
export function NotesDrawer({
  doc,
  panel,
  notesMode,
  onNotesModeChange,
  onChangeNotes,
  onToggleCheckbox,
  onCopyNotes,
  onSaveNotes,
  onPanelChange,
  onSaveUml,
}: NotesDrawerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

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
            <textarea
              ref={textareaRef}
              value={doc.notes}
              maxLength={MAX_NOTES_LENGTH}
              onChange={(event) => onChangeNotes(event.target.value)}
              placeholder={"# Заметки\n\n- [ ] Проверить сценарий\n- [x] Согласовать с командой"}
              spellCheck={false}
              aria-label="Текст заметок в Markdown"
              className="min-h-0 flex-1 resize-none border-0 bg-transparent p-3 font-mono text-[12px] leading-relaxed text-foreground outline-none"
            />
          ) : (
            <div className="min-h-0 flex-1 overflow-auto p-3">
              <MarkdownView
                source={doc.notes}
                onToggleCheckbox={onToggleCheckbox}
              />
            </div>
          )}

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
            <span>{doc.notes.length.toLocaleString("ru")} / 100 000 символов</span>
            <span>Чек-листы в просмотре меняют заметки</span>
          </div>
        </div>
      )}
    </aside>
  );
}
