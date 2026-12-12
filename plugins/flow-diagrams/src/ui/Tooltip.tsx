import {
  Children,
  cloneElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

const SHOW_DELAY_MS = 120;
const GAP_PX = 8;
const VIEWPORT_PAD_PX = 8;

interface TriggerHandlers {
  onPointerEnter?: (event: unknown) => void;
  onPointerLeave?: (event: unknown) => void;
  onPointerDown?: (event: unknown) => void;
  onFocus?: (event: unknown) => void;
  onBlur?: (event: unknown) => void;
  onKeyDown?: (event: unknown) => void;
  ref?: unknown;
}

interface Position {
  top: number;
  left: number;
  ready: boolean;
}

function callHandler(handler: unknown, event: unknown): void {
  if (typeof handler === "function") {
    (handler as (value: unknown) => void)(event);
  }
}

export interface ActionTooltipProps {
  /** Russian description of what the control does. */
  label: string;
  /** Optional keyboard hint shown as a `<kbd>` chip. */
  shortcut?: string;
  children: ReactNode;
  side?: "top" | "bottom";
}

/**
 * Hover/focus tooltip rendered into `document.body` with `position: fixed` and
 * numeric `px` coordinates, so it is never clipped by a scroll container.
 * Shows after 120 ms on hover and instantly on keyboard focus.
 */
export function ActionTooltip({
  label,
  shortcut,
  children,
  side = "top",
}: ActionTooltipProps) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const pointerDownAtRef = useRef(0);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<Position>({
    top: 0,
    left: 0,
    ready: false,
  });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
    setPosition((current) => ({ ...current, ready: false }));
  }, [clearTimer]);

  const show = useCallback(() => {
    clearTimer();
    setOpen(true);
  }, [clearTimer]);

  const scheduleShow = useCallback(() => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setOpen(true);
    }, SHOW_DELAY_MS);
  }, [clearTimer]);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    const tooltip = tooltipRef.current;
    if (trigger === null || tooltip === null) return;
    const rect = trigger.getBoundingClientRect();
    const size = tooltip.getBoundingClientRect();
    const width = size.width > 0 ? size.width : 160;
    const height = size.height > 0 ? size.height : 26;

    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    const preferred = side;
    const placement =
      preferred === "bottom"
        ? spaceBelow >= height + GAP_PX || spaceBelow >= spaceAbove
          ? "bottom"
          : "top"
        : spaceAbove >= height + GAP_PX || spaceAbove >= spaceBelow
          ? "top"
          : "bottom";

    let top =
      placement === "top" ? rect.top - height - GAP_PX : rect.bottom + GAP_PX;
    let left = rect.left + rect.width / 2 - width / 2;
    left = Math.max(
      VIEWPORT_PAD_PX,
      Math.min(left, window.innerWidth - width - VIEWPORT_PAD_PX),
    );
    top = Math.max(
      VIEWPORT_PAD_PX,
      Math.min(top, window.innerHeight - height - VIEWPORT_PAD_PX),
    );
    setPosition({ top, left, ready: true });
  }, [side]);

  useLayoutEffect(() => {
    if (!open) return;
    place();
  }, [open, place, label]);

  useEffect(() => {
    if (!open) return;
    const onScrollOrResize = () => place();
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, place, close]);

  useEffect(() => clearTimer, [clearTimer]);

  const trigger = Children.only(children) as ReactElement<TriggerHandlers>;
  const childProps = trigger.props;
  const isDisabled =
    (childProps as { disabled?: boolean }).disabled === true;

  // A control can become disabled while its tooltip is open (undo at the end
  // of history, save while busy); never leave the tooltip hanging.
  useEffect(() => {
    if (isDisabled) close();
  }, [isDisabled, close]);

  const triggerRefCallback = (node: HTMLElement | null) => {
    triggerRef.current = node;
    const childRef = childProps.ref;
    if (typeof childRef === "function") {
      (childRef as (value: HTMLElement | null) => void)(node);
    } else if (childRef !== null && typeof childRef === "object") {
      (childRef as { current: HTMLElement | null }).current = node;
    }
  };

  const cloned = cloneElement(trigger, {
    ref: triggerRefCallback,
    onPointerEnter: (event: unknown) => {
      callHandler(childProps.onPointerEnter, event);
      scheduleShow();
    },
    onPointerLeave: (event: unknown) => {
      callHandler(childProps.onPointerLeave, event);
      close();
    },
    onPointerDown: (event: unknown) => {
      callHandler(childProps.onPointerDown, event);
      pointerDownAtRef.current = Date.now();
      close();
    },
    onFocus: (event: unknown) => {
      callHandler(childProps.onFocus, event);
      // Keyboard focus opens instantly; focus caused by a click does not.
      if (Date.now() - pointerDownAtRef.current > 300) show();
    },
    onBlur: (event: unknown) => {
      callHandler(childProps.onBlur, event);
      close();
    },
    onKeyDown: (event: unknown) => {
      callHandler(childProps.onKeyDown, event);
      if (
        typeof event === "object" &&
        event !== null &&
        (event as { key?: string }).key === "Escape"
      ) {
        close();
      }
    },
  } as TriggerHandlers);

  const triggerNode = isDisabled ? (
    // Disabled buttons receive no pointer events, so the wrapper owns hover.
    <span
      ref={triggerRefCallback}
      className="inline-flex"
      onPointerEnter={scheduleShow}
      onPointerLeave={close}
      onPointerDown={close}
    >
      {trigger}
    </span>
  ) : (
    cloned
  );

  return (
    <>
      {triggerNode}
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={tooltipRef}
              role="tooltip"
              style={{
                position: "fixed",
                top: position.top,
                left: position.left,
                visibility: position.ready ? "visible" : "hidden",
              }}
              className="pointer-events-none z-[60] flex max-w-64 items-center gap-1.5 rounded-md border border-border bg-popover px-2 py-1 text-[11px] leading-snug text-popover-foreground shadow-md"
            >
              <span>{label}</span>
              {shortcut === undefined ? null : (
                <kbd className="rounded border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                  {shortcut}
                </kbd>
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
