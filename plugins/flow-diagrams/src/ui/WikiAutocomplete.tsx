import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  type WikiTarget,
  type WikiTrigger,
  detectWikiTrigger,
  filterWikiTargets,
  hasExactWikiTarget,
  insertWikiCompletion,
} from "../markdown.ts";

/** One row of the `[[` popup: an existing document or a "create" entry. */
export type WikiAutocompleteItem =
  | { key: string; kind: "note" | "diagram"; target: WikiTarget }
  | { key: string; kind: "create"; title: string };

const POPUP_GAP_PX = 6;
const VIEWPORT_PAD_PX = 8;
const MAX_ITEMS = 8;

/**
 * Rows for the popup: filtered notes and diagrams, plus a final "create" row
 * when the typed name does not exist yet.
 */
export function buildWikiItems(
  targets: ReadonlyArray<WikiTarget>,
  query: string,
  limit = MAX_ITEMS,
): WikiAutocompleteItem[] {
  const items: WikiAutocompleteItem[] = filterWikiTargets(
    targets,
    query,
    limit,
  ).map((target) => ({
    key: `${target.kind}:${target.id}`,
    kind: target.kind,
    target,
  }));
  const trimmed = query.trim();
  if (trimmed !== "" && !hasExactWikiTarget(targets, trimmed)) {
    items.push({ key: `create:${trimmed}`, kind: "create", title: trimmed });
  }
  return items;
}

interface PopupPosition {
  top: number;
  left: number;
  ready: boolean;
}

export interface WikiAutocompleteProps {
  /** Textarea the popup belongs to; `null` hides the popup. */
  anchor: HTMLTextAreaElement | null;
  items: ReadonlyArray<WikiAutocompleteItem>;
  activeIndex: number;
  onSelect: (item: WikiAutocompleteItem) => void;
  onHover: (index: number) => void;
}

/**
 * Lightweight `[[` completion popup. Rendered into `document.body` with
 * `position: fixed` and numeric `px`, so a scroll container can never clip it.
 */
export function WikiAutocomplete({
  anchor,
  items,
  activeIndex,
  onSelect,
  onHover,
}: WikiAutocompleteProps) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<PopupPosition>({
    top: 0,
    left: 0,
    ready: false,
  });

  const place = useCallback(() => {
    if (anchor === null) return;
    const rect = anchor.getBoundingClientRect();
    const size = popupRef.current?.getBoundingClientRect() ?? null;
    const width = size !== null && size.width > 0 ? size.width : 280;
    const height = size !== null && size.height > 0 ? size.height : 180;

    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const below =
      spaceBelow >= height + POPUP_GAP_PX || spaceBelow >= spaceAbove;

    let top =
      below ? rect.bottom + POPUP_GAP_PX : rect.top - height - POPUP_GAP_PX;
    let left = rect.left;
    left = Math.max(
      VIEWPORT_PAD_PX,
      Math.min(left, window.innerWidth - width - VIEWPORT_PAD_PX),
    );
    top = Math.max(
      VIEWPORT_PAD_PX,
      Math.min(top, window.innerHeight - height - VIEWPORT_PAD_PX),
    );
    setPosition({ top, left, ready: true });
  }, [anchor]);

  useLayoutEffect(() => {
    if (anchor === null || items.length === 0) return;
    place();
  }, [anchor, items.length, place]);

  // The textarea can move (window resize, a scrolled panel, a collapsed
  // sidebar): keep the popup glued to it instead of drifting away.
  useEffect(() => {
    if (anchor === null || items.length === 0) return;
    const onMove = () => place();
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [anchor, items.length, place]);

  if (typeof document === "undefined") return null;
  if (anchor === null || items.length === 0) return null;

  return createPortal(
    <div
      ref={popupRef}
      role="listbox"
      aria-label="Ссылки на заметки и диаграммы"
      data-flow-no-canvas-select-all=""
      /* Dragging the popup's own scrollbar must not blur the textarea. */
      onMouseDown={(event) => event.preventDefault()}
      style={{
        position: "fixed",
        top: position.top,
        left: position.left,
        width: 280,
        maxHeight: 240,
        visibility: position.ready ? "visible" : "hidden",
      }}
      className="z-[58] flex flex-col overflow-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
    >
      {items.map((item, index) => {
        const active = index === activeIndex;
        const label =
          item.kind === "create" ? `Создать ссылку [[${item.title}]]` : item.target.title;
        return (
          <button
            key={item.key}
            type="button"
            role="option"
            aria-selected={active}
            aria-label={label}
            // `preventDefault` keeps the textarea focused while clicking.
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(item);
            }}
            onMouseEnter={() => onHover(index)}
            className={cn(
              "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs",
              active
                ? "bg-muted text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <Icon
              name={
                item.kind === "create"
                  ? "Plus"
                  : item.kind === "note"
                    ? "FileText"
                    : "Network"
              }
              className="size-3.5 shrink-0"
            />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <span className="shrink-0 rounded border border-border px-1 text-[10px] text-muted-foreground">
              {item.kind === "create"
                ? "новая"
                : item.kind === "note"
                  ? "Заметка .md"
                  : "Диаграмма"}
            </span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

export interface WikiAutocompleteController {
  /** Rows to show; empty when the popup is closed. */
  items: WikiAutocompleteItem[];
  activeIndex: number;
  open: boolean;
  /** Re-reads the textarea after a keystroke, caret move or focus. */
  sync: () => void;
  /** Closes the popup (Escape, blur, programmatic insert). */
  close: () => void;
  /** Commits one row, replacing the open `[[…` in the textarea. */
  insert: (item: WikiAutocompleteItem) => void;
  /** Returns `true` when the key was consumed by the popup. */
  handleKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Rendered popup, or `null` when there is nothing to show. */
  render: () => ReactNode;
}

/**
 * Shared `[[` autocomplete state machine for both note editors: one popup, one
 * set of keyboard rules, no duplicated event handling.
 */
export function useWikiAutocomplete(options: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  targets?: ReadonlyArray<WikiTarget>;
  onChangeText: (next: string) => void;
}): WikiAutocompleteController {
  const { textareaRef, targets, onChangeText } = options;
  const [trigger, setTrigger] = useState<WikiTrigger | null>(null);
  const [anchor, setAnchor] = useState<HTMLTextAreaElement | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<WikiTrigger | null>(null);
  triggerRef.current = trigger;

  const items = useMemo(
    () =>
      trigger === null || targets === undefined
        ? []
        : buildWikiItems(targets, trigger.query),
    [trigger, targets],
  );

  // The list shrinks while typing; a stale highlight must never point past it.
  const safeActiveIndex =
    items.length === 0 ? 0 : Math.min(Math.max(0, activeIndex), items.length - 1);

  const close = useCallback(() => {
    setTrigger(null);
    setActiveIndex(0);
  }, []);

  const sync = useCallback(() => {
    const element = textareaRef.current;
    if (element === null) {
      close();
      return;
    }
    setAnchor(element);
    if (targets === undefined) {
      close();
      return;
    }
    const next = detectWikiTrigger(element.value, element.selectionStart ?? 0);
    setTrigger(next);
    setActiveIndex(0);
  }, [close, targets, textareaRef]);

  const insert = useCallback(
    (item: WikiAutocompleteItem) => {
      const element = textareaRef.current;
      const open = triggerRef.current;
      if (element === null || open === null) return;
      const caret = element.selectionStart ?? element.value.length;
      // A non-empty selection is replaced too, not just the caret position.
      const selectionEnd = Math.max(caret, element.selectionEnd ?? caret);
      const title = item.kind === "create" ? item.title : item.target.title;
      const result = insertWikiCompletion(
        element.value,
        open,
        selectionEnd,
        title,
      );
      close();
      onChangeText(result.text);
      window.requestAnimationFrame(() => {
        // The editor may clamp the text (`maxLength`) or be gone already.
        if (!element.isConnected) return;
        element.focus();
        const next = Math.min(result.nextCaret, element.value.length);
        element.setSelectionRange(next, next);
      });
    },
    [close, onChangeText, textareaRef],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (trigger === null || items.length === 0) return false;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((safeActiveIndex + 1) % items.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((safeActiveIndex - 1 + items.length) % items.length);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const item = items[safeActiveIndex] ?? items[0];
        if (item !== undefined) insert(item);
        return true;
      }
      if (event.key === "Escape") {
        // Claim Escape: panels around the editor must stay open.
        event.preventDefault();
        event.stopPropagation();
        close();
        return true;
      }
      return false;
    },
    [close, insert, items, safeActiveIndex, trigger],
  );

  const render = useCallback(
    () =>
      trigger === null ? null : (
        <WikiAutocomplete
          anchor={anchor}
          items={items}
          activeIndex={safeActiveIndex}
          onSelect={insert}
          onHover={setActiveIndex}
        />
      ),
    [anchor, insert, items, safeActiveIndex, trigger],
  );

  return {
    items,
    activeIndex,
    open: trigger !== null && items.length > 0,
    sync,
    close,
    insert,
    handleKeyDown,
    render,
  };
}
