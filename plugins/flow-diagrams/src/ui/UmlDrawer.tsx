import { useMemo, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { ExportFormat } from "../save-file.ts";
import type { DiagramDocument } from "../types.ts";
import {
  toMermaidFlowchart,
  toPlantUmlActivity,
  toPlantUmlState,
} from "../uml.ts";

const TABS: ReadonlyArray<{
  id: "activity" | "state" | "mermaid";
  label: string;
  format: ExportFormat;
}> = [
  { id: "activity", label: "UML Activity", format: "puml-activity" },
  { id: "state", label: "UML State", format: "puml-state" },
  { id: "mermaid", label: "Mermaid", format: "mermaid" },
];

export interface UmlDrawerProps {
  doc: DiagramDocument;
  onSave: (format: ExportFormat) => void;
  onClose: () => void;
}

/** Live PlantUML / Mermaid code for the current graph, with copy and save. */
export function UmlDrawer({ doc, onSave, onClose }: UmlDrawerProps) {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("activity");
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const active = TABS.find((entry) => entry.id === tab) ?? TABS[0];

  const code = useMemo(() => {
    if (tab === "activity") return toPlantUmlActivity(doc);
    if (tab === "state") return toPlantUmlState(doc);
    return toMermaidFlowchart(doc);
  }, [doc, tab]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setCopyError(null);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopyError("Не удалось скопировать");
    }
  };

  return (
    <aside
      className="flex h-full min-h-0 shrink-0 flex-col border-l border-border bg-card"
      style={{ width: 360 }}
      aria-label="Код диаграммы"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="text-sm font-medium">Код</div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void copy()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
            {copied ? "Скопировано" : "Копировать"}
          </button>
          <button
            type="button"
            onClick={() => onSave(active.format)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="Download" className="size-3.5" />
            Сохранить…
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Скрыть панель кода"
            className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="PanelRightClose" className="size-4" />
          </button>
        </div>
      </div>

      <div className="flex shrink-0 gap-1 border-b border-border px-2 py-1.5">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setTab(entry.id)}
            aria-pressed={entry.id === tab}
            className={cn(
              "cursor-pointer rounded-md px-2.5 py-1 text-xs transition-colors",
              entry.id === tab
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {copyError === null ? null : (
        <p role="alert" className="px-3 pt-2 text-xs text-destructive">
          {copyError}
        </p>
      )}

      <pre className="min-h-0 flex-1 overflow-auto whitespace-pre p-3 font-mono text-[11px] leading-relaxed text-foreground">
        {code}
      </pre>

      <div className="border-t border-border px-3 py-2 text-[11px] leading-snug text-muted-foreground">
        Activity: ветвления → <code>if</code>/<code>switch</code>, параллельные ветки →{" "}
        <code>fork</code>. State: без потерь для любых циклов и слияний.
      </div>
    </aside>
  );
}
