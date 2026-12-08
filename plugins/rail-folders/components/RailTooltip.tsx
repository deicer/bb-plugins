import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FocusEvent, PointerEvent, ReactPortal } from "react";
import { createPortal } from "react-dom";

import { usePortalScopeProps } from "@/lib/portal-scope";

const TOOLTIP_DELAY_MS = 120;

interface TooltipCoords {
  left: number;
  top: number;
}

export interface RailTooltipTriggerProps {
  "aria-describedby": string | undefined;
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onPointerDown: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

export interface RailTooltipOptions {
  suppressed?: boolean;
  shortcut?: string | null;
  badge?: string | null;
}

/**
 * Lightweight right-side tooltip for narrow icon-only rail buttons.
 * Uses a body portal with plugin scoping so it never clips inside the
 * scrollable rail and stays decoupled from Radix Trigger `asChild` chains.
 * Keeps label, badge and shortcut in separate spans so i18n plugins (e.g. `ru`)
 * can translate the base label without knowing every shortcut combination.
 */
export function useRailTooltip(
  label: string,
  options: boolean | RailTooltipOptions = false,
): {
  triggerProps: RailTooltipTriggerProps;
  tooltip: ReactPortal | null;
  hide: () => void;
} {
  const {
    suppressed = false,
    shortcut = null,
    badge = null,
  } = typeof options === "boolean" ? { suppressed: options } : options;
  const scopeProps = usePortalScopeProps();
  const tooltipId = useId();
  const [coords, setCoords] = useState<TooltipCoords | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      globalThis.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setCoords(null);
  }, [clearTimer]);

  const show = useCallback(
    (element: HTMLElement, delayMs: number) => {
      if (suppressed) return;
      clearTimer();
      const openAtRect = () => {
        const rect = element.getBoundingClientRect();
        const rawTop = Math.round(rect.top + rect.height / 2);
        const viewportHeight = globalThis.innerHeight || 0;
        const top =
          viewportHeight > 48
            ? Math.max(24, Math.min(viewportHeight - 24, rawTop))
            : rawTop;
        setCoords({ left: Math.round(rect.right + 8), top });
      };
      if (delayMs <= 0) {
        openAtRect();
      } else {
        timerRef.current = globalThis.setTimeout(openAtRect, delayMs);
      }
    },
    [clearTimer, suppressed],
  );

  useEffect(() => {
    if (suppressed) hide();
  }, [hide, suppressed]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (coords === null) return;
    const close = () => hide();
    globalThis.addEventListener("scroll", close, true);
    globalThis.addEventListener("resize", close);
    return () => {
      globalThis.removeEventListener("scroll", close, true);
      globalThis.removeEventListener("resize", close);
    };
  }, [coords, hide]);

  const triggerProps: RailTooltipTriggerProps = {
    "aria-describedby": coords !== null && !suppressed ? tooltipId : undefined,
    onPointerEnter: (event) => {
      if (event.pointerType === "touch") return;
      show(event.currentTarget, TOOLTIP_DELAY_MS);
    },
    onPointerLeave: hide,
    onPointerDown: hide,
    onFocus: (event) => {
      try {
        if (event.currentTarget.matches(":focus-visible")) {
          show(event.currentTarget, 0);
        }
      } catch {
        // jsdom or older engines without :focus-visible support simply skip focus tooltips.
      }
    },
    onBlur: hide,
  };

  const tooltip =
    coords !== null && !suppressed && typeof document !== "undefined"
      ? createPortal(
          <div
            id={tooltipId}
            role="tooltip"
            {...scopeProps}
            style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
            className="pointer-events-none fixed z-50 flex -translate-y-1/2 items-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-md"
          >
            <span>{label}</span>
            {badge ? (
              <span className="font-normal opacity-80">· {badge}</span>
            ) : null}
            {shortcut ? (
              <span className="text-[11px] font-normal opacity-75">
                ({shortcut})
              </span>
            ) : null}
          </div>,
          document.body,
        )
      : null;

  return { triggerProps, tooltip, hide };
}
