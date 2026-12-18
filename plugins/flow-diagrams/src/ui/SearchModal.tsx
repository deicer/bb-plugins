import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  type SearchHit,
  type SearchMatchKind,
  findCaseInsensitive,
  flattenText,
} from "../search.ts";
import { ActionTooltip } from "./Tooltip.tsx";

const DEBOUNCE_MS = 150;

const MATCH_LABELS: Record<SearchMatchKind, string> = {
  title: "Диаграмма",
  node: "Блок",
  "diagram-notes": "Заметки схемы",
  "note-title": "Заметка .md",
  "note-content": "Заметка .md",
};

export interface SearchModalProps {
  onClose: () => void;
  onOpen: (hit: SearchHit) => void;
  onSearch: (query: string) => Promise<SearchHit[]>;
  folders?: ReadonlyArray<{ id: string; name: string }>;
}

/**
 * Splits a snippet into plain / highlighted parts (no HTML injection).
 *
 * Uses the same Unicode-safe matcher as the server-side snippet: folding
 * `"İ"` changes its length, so naive `toLowerCase()` indices would highlight
 * the wrong characters.
 */
export function highlightSnippet(
  snippet: string,
  query: string,
): Array<{ text: string; match: boolean }> {
  const needle = flattenText(query);
  if (needle === "") return [{ text: snippet, match: false }];
  const match = findCaseInsensitive(snippet, needle);
  if (match === null) return [{ text: snippet, match: false }];
  const parts: Array<{ text: string; match: boolean }> = [];
  const before = snippet.slice(0, match.start);
  if (before !== "") parts.push({ text: before, match: false });
  parts.push({ text: snippet.slice(match.start, match.end), match: true });
  const after = snippet.slice(match.end);
  if (after !== "") parts.push({ text: after, match: false });
  return parts;
}

/**
 * Full-store search dialog: debounced `search_store` calls with a stale-reply
 * guard, full keyboard navigation and React-highlighted snippets.
 */
export function SearchModal({
  onClose,
  onOpen,
  onSearch,
  folders = [],
}: SearchModalProps) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestRef = useRef(0);
  const onSearchRef = useRef(onSearch);
  onSearchRef.current = onSearch;
  // Debounce on the trimmed value, so a trailing space never re-runs the RPC.
  const trimmedQuery = query.trim();

  useEffect(() => {
    const trimmed = trimmedQuery;
    if (trimmed === "") {
      requestRef.current += 1;
      setHits([]);
      setLoading(false);
      setFailed(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      const requestId = ++requestRef.current;
      void onSearchRef
        .current(trimmed)
        .then((found) => {
          if (requestId !== requestRef.current) return;
          setHits(found);
          setActiveIndex(0);
          setFailed(false);
        })
        .catch(() => {
          if (requestId !== requestRef.current) return;
          setHits([]);
          setFailed(true);
        })
        .finally(() => {
          if (requestId !== requestRef.current) return;
          setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [trimmedQuery]);

  // Capture Escape at the modal so it closes from ANY focused control without
  // leaking to the canvas or the narrow left overlay.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const folderName = (folderId: string | null): string | null => {
    if (folderId === null) return null;
    return folders.find((folder) => folder.id === folderId)?.name ?? null;
  };

  const openIndex = (index: number) => {
    const hit = hits[index];
    if (hit === undefined) return;
    onOpen(hit);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4"
      style={{ paddingTop: 64 }}
      role="dialog"
      aria-modal="true"
      aria-label="Поиск по диаграммам, блокам и заметкам"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Icon name="Search" className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
                return;
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((current) =>
                  hits.length === 0 ? 0 : (current + 1) % hits.length,
                );
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((current) =>
                  hits.length === 0
                    ? 0
                    : (current - 1 + hits.length) % hits.length,
                );
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                openIndex(activeIndex);
              }
            }}
            placeholder="Поиск по диаграммам, блокам и .md заметкам…"
            aria-label="Строка поиска"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none placeholder:text-muted-foreground"
          />
          <kbd className="rounded border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground">
            Esc
          </kbd>
          <ActionTooltip label="Закрыть поиск">
            <button
              type="button"
              onClick={onClose}
              aria-label="Закрыть поиск"
              className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="X" className="size-4" />
            </button>
          </ActionTooltip>
        </div>

        <div className="min-h-0 flex-1 overflow-auto p-1">
          {query.trim() === "" ? (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">
              Начните вводить название диаграммы, текст блока или заметки.
            </p>
          ) : failed ? (
            <p className="px-3 py-6 text-center text-xs text-destructive">
              Не удалось выполнить поиск — попробуйте ещё раз.
            </p>
          ) : loading ? (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">
              Поиск…
            </p>
          ) : hits.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">
              Ничего не найдено.
            </p>
          ) : (
            <ul role="listbox" aria-label="Результаты поиска" className="flex flex-col">
              {hits.map((hit, index) => {
                const folder = folderName(hit.folderId);
                return (
                  <li key={`${hit.kind}:${hit.id}:${hit.matchKind}:${hit.nodeId ?? ""}`}>
                    <ActionTooltip
                      label={
                        hit.matchKind === "node"
                          ? `Открыть диаграмму «${hit.title}» и показать найденный блок`
                          : hit.kind === "note"
                            ? `Открыть заметку «${hit.title}»`
                            : `Открыть диаграмму «${hit.title}»`
                      }
                    >
                    <button
                      type="button"
                      role="option"
                      aria-selected={index === activeIndex}
                      aria-label={`${hit.title} — ${MATCH_LABELS[hit.matchKind]}`}
                      onPointerEnter={() => setActiveIndex(index)}
                      onClick={() => onOpen(hit)}
                      className={cn(
                        "flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left",
                        index === activeIndex ? "bg-muted" : "hover:bg-muted/60",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Icon
                          name={hit.kind === "note" ? "FileText" : "GitBranch"}
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                        <span className="truncate text-sm font-medium">
                          {hit.title}
                        </span>
                        <span className="shrink-0 rounded border border-border px-1 text-[9px] uppercase tracking-wide text-muted-foreground">
                          {MATCH_LABELS[hit.matchKind]}
                        </span>
                        {folder === null ? null : (
                          <span className="shrink-0 rounded border border-border px-1 text-[9px] text-muted-foreground">
                            {folder}
                          </span>
                        )}
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {highlightSnippet(hit.snippet, query).map((part, partIndex) =>
                          part.match ? (
                            <mark
                              key={partIndex}
                              className="rounded bg-primary/20 px-0.5 text-foreground"
                            >
                              {part.text}
                            </mark>
                          ) : (
                            <span key={partIndex}>{part.text}</span>
                          ),
                        )}
                      </span>
                    </button>
                    </ActionTooltip>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
          ↑ ↓ — выбор · Enter — открыть · Esc — закрыть
        </div>
      </div>
    </div>
  );
}
