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
import { ActionTooltip } from "./Tooltip.tsx";

const TABS: ReadonlyArray<{
  id: "activity" | "state" | "mermaid";
  label: string;
  hint: string;
  format: ExportFormat;
}> = [
  {
    id: "activity",
    label: "UML Activity",
    hint: "PlantUML Activity: ветвления, циклы и параллельные ветки",
    format: "puml-activity",
  },
  {
    id: "state",
    label: "UML State",
    hint: "PlantUML State: точная копия графа без потерь",
    format: "puml-state",
  },
  {
    id: "mermaid",
    label: "Mermaid",
    hint: "Mermaid Flowchart для GitHub и документации",
    format: "mermaid",
  },
];

export interface UmlDrawerProps {
  doc: DiagramDocument;
  onSave: (format: ExportFormat) => void;
}

/** Live PlantUML / Mermaid code body for the current graph. */
export function UmlDrawer({ doc, onSave }: UmlDrawerProps) {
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
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
        {TABS.map((entry) => (
          <ActionTooltip key={entry.id} label={entry.hint}>
            <button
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
          </ActionTooltip>
        ))}
        <span className="mx-0.5 h-5 w-px bg-border" />
        <ActionTooltip
          label={copied ? "Код скопирован в буфер обмена" : "Скопировать код в буфер обмена"}
        >
          <button
            type="button"
            onClick={() => void copy()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
            {copied ? "Скопировано" : "Копировать"}
          </button>
        </ActionTooltip>
        <ActionTooltip label={`Сохранить ${active.label} на диск`}>
          <button
            type="button"
            onClick={() => onSave(active.format)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="Download" className="size-3.5" />
            Сохранить…
          </button>
        </ActionTooltip>
      </div>

      {copyError === null ? null : (
        <p role="alert" className="px-3 pt-2 text-xs text-destructive">
          {copyError}
        </p>
      )}

      <pre
        tabIndex={-1}
        data-flow-no-canvas-select-all=""
        className="min-h-0 flex-1 overflow-auto whitespace-pre p-3 font-mono text-[11px] leading-relaxed text-foreground outline-none"
      >
        {code}
      </pre>

      <div className="border-t border-border px-3 py-2 text-[11px] leading-snug text-muted-foreground">
        Activity: ветвления → <code>if</code>/<code>switch</code>, параллельные ветки →{" "}
        <code>fork</code>. State: без потерь для любых циклов и слияний.
      </div>
    </div>
  );
}
