import { useEffect, useMemo, useRef } from "react";
import { cn } from "@/lib/utils";
import type { DiagramDocument, NodeColor } from "../types.ts";

/** Minimap footprint in px; geometry is numeric inline `px`, never `calc()`. */
export const MINIMAP_WIDTH = 184;
export const MINIMAP_HEIGHT = 124;
/** Border (1px × 2) + padding (`p-1` = 4px × 2) around the drawing. */
export const MINIMAP_BOX_EXTRA_PX = 10;
/** Space kept between the drawing and the minimap edge. */
const MINIMAP_PADDING = 6;
/** Extra world-space air so blocks never touch the minimap border. */
const WORLD_PADDING = 40;

export interface MinimapTransform {
  /** World px → minimap px. */
  scale: number;
  offsetX: number;
  offsetY: number;
}

export interface MinimapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MinimapViewport {
  scale: number;
  tx: number;
  ty: number;
}

export interface MinimapContainerSize {
  width: number;
  height: number;
}

export interface MinimapGeometry {
  transform: MinimapTransform;
  /** Union of blocks, frames and the visible viewport, in world coords. */
  bounds: MinimapRect;
  /** World-space rectangle currently visible on the canvas. */
  view: MinimapRect;
}

const FRAME_FILL: Record<NodeColor, string> = {
  default: "fill-muted-foreground/15",
  blue: "fill-blue-400/20",
  green: "fill-emerald-400/20",
  amber: "fill-amber-400/20",
  red: "fill-red-400/20",
  purple: "fill-violet-400/20",
};

/**
 * Maps the whole drawing plus the live viewport rectangle into the minimap.
 * The scale is uniform, so nothing is distorted and panning feels linear.
 */
export function computeMinimapView(
  doc: DiagramDocument,
  viewport: MinimapViewport,
  containerSize: MinimapContainerSize,
  width: number = MINIMAP_WIDTH,
  height: number = MINIMAP_HEIGHT,
): MinimapGeometry {
  // Every input can be NaN/Infinity for a frame (unmeasured canvas, a broken
  // viewport). Nothing below may reach the DOM as `<rect x="NaN">`.
  const finite = (value: number, fallback: number): number =>
    Number.isFinite(value) ? value : fallback;
  const period = (value: number, fallback: number): number =>
    Number.isFinite(value) && value > 0 ? value : fallback;

  const scale = period(viewport.scale, 1);
  const tx = finite(viewport.tx, 0);
  const ty = finite(viewport.ty, 0);
  const containerWidth = Math.max(0, finite(containerSize.width, 0));
  const containerHeight = Math.max(0, finite(containerSize.height, 0));
  const boxWidth = period(width, MINIMAP_WIDTH);
  const boxHeight = period(height, MINIMAP_HEIGHT);
  // Normalize `-0` so the rectangle never renders as `-0px`.
  const zeroSafe = (value: number): number => (value === 0 ? 0 : value);
  const view: MinimapRect = {
    x: zeroSafe(-tx / scale),
    y: zeroSafe(-ty / scale),
    width: containerWidth / scale,
    height: containerHeight / scale,
  };

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const include = (
    x: number,
    y: number,
    rectWidth: number,
    rectHeight: number,
  ) => {
    if (![x, y, rectWidth, rectHeight].every(Number.isFinite)) return;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + rectWidth);
    maxY = Math.max(maxY, y + rectHeight);
  };
  for (const frame of doc.frames) include(frame.x, frame.y, frame.width, frame.height);
  for (const node of doc.nodes) include(node.x, node.y, node.width, node.height);
  if (view.width > 0 && view.height > 0) {
    include(view.x, view.y, view.width, view.height);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    include(0, 0, 1, 1);
  }

  minX -= WORLD_PADDING;
  minY -= WORLD_PADDING;
  maxX += WORLD_PADDING;
  maxY += WORLD_PADDING;
  const worldWidth = Math.max(1, finite(maxX - minX, 1));
  const worldHeight = Math.max(1, finite(maxY - minY, 1));
  const drawWidth = Math.max(1, boxWidth - MINIMAP_PADDING * 2);
  const drawHeight = Math.max(1, boxHeight - MINIMAP_PADDING * 2);
  const fit = period(
    Math.min(drawWidth / worldWidth, drawHeight / worldHeight),
    1,
  );

  return {
    transform: {
      scale: fit,
      offsetX: finite((boxWidth - worldWidth * fit) / 2 - finite(minX, 0) * fit, 0),
      offsetY: finite(
        (boxHeight - worldHeight * fit) / 2 - finite(minY, 0) * fit,
        0,
      ),
    },
    bounds: { x: minX, y: minY, width: worldWidth, height: worldHeight },
    view,
  };
}

/** A finite SVG coordinate: an invalid value would render `x="NaN"`. */
function safeRect(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

/** Converts a pointer position inside the minimap into world coordinates. */
export function minimapToWorld(
  transform: MinimapTransform,
  mx: number,
  my: number,
): { x: number; y: number } {
  const scale =
    Number.isFinite(transform.scale) && transform.scale > 0
      ? transform.scale
      : 1;
  const offsetX = Number.isFinite(transform.offsetX) ? transform.offsetX : 0;
  const offsetY = Number.isFinite(transform.offsetY) ? transform.offsetY : 0;
  return {
    x: Number.isFinite(mx) ? (mx - offsetX) / scale : 0,
    y: Number.isFinite(my) ? (my - offsetY) / scale : 0,
  };
}

export interface MinimapProps {
  doc: DiagramDocument;
  selectedNodeIds: readonly string[];
  viewport: MinimapViewport;
  containerSize: MinimapContainerSize;
  /** Centers the canvas on a world point (called on press and while dragging). */
  onPanToWorld: (x: number, y: number) => void;
}

/**
 * Compact overview of the whole diagram: frames, blocks and the live viewport
 * rectangle. Clicking or dragging inside pans the main canvas.
 */
export function Minimap({
  doc,
  selectedNodeIds,
  viewport,
  containerSize,
  onPanToWorld,
}: MinimapProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const draggingRef = useRef(false);
  const { transform, view } = computeMinimapView(doc, viewport, containerSize);
  const selected = new Set(selectedNodeIds);

  // The canvas listens for wheel natively on its container, so the minimap
  // must stop the native event (React's synthetic stopPropagation is too late).
  useEffect(() => {
    const element = svgRef.current;
    if (element === null) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  const pointToWorld = (event: { clientX: number; clientY: number }) => {
    const element = svgRef.current;
    if (element === null) return null;
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) {
      return null;
    }
    const rect = element.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    // Validate the RAW offsets: `minimapToWorld` sanitizes NaN to 0, which
    // would look like a legitimate "pan to the origin" request.
    if (!Number.isFinite(mx) || !Number.isFinite(my)) return null;
    const point = minimapToWorld(transform, mx, my);
    return Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null;
  };

  // Blocks are drawn in WORLD coordinates inside one transformed group, so a
  // 2000-block diagram is not re-rendered on every pan tick.
  const staticContent = useMemo(
    () => (
      <>
        {doc.frames.map((frame) => (
          <rect
            key={`frame:${frame.id}`}
            x={safeRect(frame.x)}
            y={safeRect(frame.y)}
            width={safeRect(frame.width, 1)}
            height={safeRect(frame.height, 1)}
            rx={6}
            strokeWidth={1}
            strokeDasharray="3 2"
            vectorEffect="non-scaling-stroke"
            className={cn(
              "stroke-muted-foreground/40",
              FRAME_FILL[frame.color],
            )}
          />
        ))}
        {doc.nodes.map((node) => (
          <rect
            key={`node:${node.id}`}
            x={safeRect(node.x)}
            y={safeRect(node.y)}
            width={safeRect(node.width, 1)}
            height={safeRect(node.height, 1)}
            rx={2}
            strokeWidth={0.5}
            vectorEffect="non-scaling-stroke"
            className={
              selected.has(node.id)
                ? "fill-primary stroke-primary"
                : "fill-muted-foreground/60 stroke-muted-foreground/70"
            }
          />
        ))}
      </>
    ),
    // `selected` is rebuilt from the same ids, so the id list is the real dep.
    [doc.frames, doc.nodes, selectedNodeIds],
  );

  const mx = (x: number): number => x * transform.scale + transform.offsetX;
  const my = (y: number): number => y * transform.scale + transform.offsetY;

  return (
    <div
      data-flow-minimap=""
      className="overflow-hidden rounded-lg border border-border bg-card/95 p-1 shadow-md"
      style={{
        // Tailwind uses `border-box`: the 184×124 drawing needs its border and
        // padding added back, otherwise the SVG overflows by 10 px.
        width: MINIMAP_WIDTH + MINIMAP_BOX_EXTRA_PX,
        height: MINIMAP_HEIGHT + MINIMAP_BOX_EXTRA_PX,
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      aria-label="Мини-карта холста"
      role="group"
    >
      <svg
        ref={svgRef}
        width={MINIMAP_WIDTH}
        height={MINIMAP_HEIGHT}
        viewBox={`0 0 ${MINIMAP_WIDTH} ${MINIMAP_HEIGHT}`}
        className="cursor-crosshair rounded-md"
        role="img"
        aria-label="Обзор диаграммы"
        onPointerDown={(event) => {
          event.stopPropagation();
          event.preventDefault();
          draggingRef.current = true;
          // jsdom and some hosts expose no pointer capture on SVG elements.
          event.currentTarget.setPointerCapture?.(event.pointerId);
          const point = pointToWorld(event);
          if (point !== null) onPanToWorld(point.x, point.y);
        }}
        onPointerMove={(event) => {
          event.stopPropagation();
          if (!draggingRef.current) return;
          const point = pointToWorld(event);
          if (point !== null) onPanToWorld(point.x, point.y);
        }}
        onPointerUp={(event) => {
          event.stopPropagation();
          draggingRef.current = false;
        }}
        onPointerCancel={(event) => {
          event.stopPropagation();
          draggingRef.current = false;
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <g
          transform={`translate(${transform.offsetX} ${transform.offsetY}) scale(${transform.scale})`}
        >
          {staticContent}
        </g>
        {view.width > 0 && view.height > 0 ? (
          <rect
            x={mx(view.x)}
            y={my(view.y)}
            width={view.width * transform.scale}
            height={view.height * transform.scale}
            className="fill-primary/10 stroke-primary"
            strokeWidth={1.5}
            rx={2}
          />
        ) : null}
      </svg>
    </div>
  );
}
