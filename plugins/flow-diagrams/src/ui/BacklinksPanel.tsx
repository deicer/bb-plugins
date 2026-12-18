import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { BacklinkHit } from "../backlinks.ts";
import { ActionTooltip } from "./Tooltip.tsx";

export interface BacklinksPanelProps {
  /** What the open document is, so the RPC asks for the right rows. */
  kind: "diagram" | "note";
  targetId: string;
  /** Bumped by realtime events, so a remote edit refreshes the list. */
  refreshKey?: number;
  loadBacklinks?: (
    kind: "diagram" | "note",
    id: string,
  ) => Promise<BacklinkHit[]>;
  onOpenBacklink?: (hit: BacklinkHit) => void;
}

const MATCH_LABELS: Record<BacklinkHit["matchKind"], string> = {
  "node-link": "блок",
  "diagram-wiki": "заметки схемы",
  "note-wiki": ".md",
};

function matchHint(hit: BacklinkHit): string {
  if (hit.matchKind === "node-link") {
    return `Блок в схеме «${hit.sourceTitle}» привязан к этому документу`;
  }
  if (hit.matchKind === "diagram-wiki") {
    return `Ссылка в заметках схемы «${hit.sourceTitle}»`;
  }
  return `Ссылка в заметке «${hit.sourceTitle}»`;
}

/**
 * Collapsible «Ссылаются сюда» section: every document that links to the one
 * in the editor. Stays quiet (a bare `0`) when nothing points here.
 */
export function BacklinksPanel({
  kind,
  targetId,
  refreshKey = 0,
  loadBacklinks,
  onOpenBacklink,
}: BacklinksPanelProps) {
  const [hits, setHits] = useState<BacklinkHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  // `null` follows the count automatically: closed at 0, open when links exist.
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
  const requestRef = useRef(0);

  // Another document: never show its predecessor's links for even one frame.
  // A `refreshKey`-only bump keeps the current list, so a background refresh
  // does not flicker.
  useEffect(() => {
    setHits([]);
    setError(false);
    setManualExpanded(null);
  }, [kind, targetId]);

  useEffect(() => {
    if (loadBacklinks === undefined) return;
    const seq = ++requestRef.current;
    setLoading(true);
    void loadBacklinks(kind, targetId)
      .then((list) => {
        // A slow response for a previous document must never win.
        if (seq !== requestRef.current) return;
        setHits(list);
        setError(false);
        setLoading(false);
      })
      .catch(() => {
        if (seq !== requestRef.current) return;
        setHits([]);
        setError(true);
        setLoading(false);
      });
    return () => {
      // Invalidate this request on unmount or on a target change.
      requestRef.current += 1;
    };
  }, [kind, targetId, refreshKey, loadBacklinks]);

  const expanded = manualExpanded ?? hits.length > 0;
  const count = loading && hits.length === 0 ? "…" : hits.length;

  return (
    <section
      className="shrink-0 border-t border-border text-xs"
      aria-label="Ссылаются сюда"
    >
      <ActionTooltip label="Показать или скрыть список ссылок на этот документ">
        <button
          type="button"
          onClick={() => setManualExpanded(!expanded)}
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-1.5 text-left text-muted-foreground hover:text-foreground"
        >
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            className="size-3.5 shrink-0"
          />
          <Icon name="Link2" className="size-3.5 shrink-0" />
          <span className="flex-1">Ссылаются сюда ({count})</span>
        </button>
      </ActionTooltip>

      {expanded ? (
        <div className="max-h-52 overflow-auto px-2 pb-2">
          {error ? (
            <p className="px-1 py-1 text-[11px] text-destructive">
              Не удалось загрузить ссылки
            </p>
          ) : hits.length === 0 ? (
            <p className="px-1 py-1 text-[11px] text-muted-foreground">
              {loading ? "Ищем ссылки…" : "Пока никто не ссылается"}
            </p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {hits.map((hit) => (
                <li key={`${hit.matchKind}:${hit.sourceId}:${hit.nodeId ?? ""}`}>
                  <button
                    type="button"
                    onClick={() => onOpenBacklink?.(hit)}
                    aria-label={matchHint(hit)}
                    className={cn(
                      "flex w-full cursor-pointer items-start gap-1.5 rounded-md px-2 py-1 text-left",
                      "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <Icon
                      name={hit.sourceKind === "note" ? "FileText" : "Network"}
                      className="mt-0.5 size-3.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1">
                        <span className="truncate font-medium text-foreground">
                          {hit.sourceTitle}
                        </span>
                        <span className="shrink-0 rounded border border-border px-1 text-[10px]">
                          {MATCH_LABELS[hit.matchKind]}
                        </span>
                      </span>
                      {hit.snippet === "" ? null : (
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {hit.snippet}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
