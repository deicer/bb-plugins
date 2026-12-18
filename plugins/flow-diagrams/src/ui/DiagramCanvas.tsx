import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CSSProperties,
  PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  GRID_SIZE,
  MAX_FRAME_SIZE,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH,
  documentBounds,
  isNodeInsideFrame,
  type NodeMove,
  type NodePatch,
} from "../graph.ts";
import type { WikiTarget } from "../markdown.ts";
import { Minimap } from "./Minimap.tsx";
import { ActionTooltip } from "./Tooltip.tsx";
import { computeEdgePath } from "../svg-export.ts";
import type {
  DiagramDocument,
  DiagramFrame,
  DiagramNode,
  NodeColor,
  NodeKind,
  NodeLinkTarget,
} from "../types.ts";

const MIN_SCALE = 0.2;
const MAX_SCALE = 2.5;
const LINK_PICKER_WIDTH = 288;
const LINK_PICKER_HEIGHT = 320;
/** Minimap visibility preference; the value survives reloads. */
export const MINIMAP_STORAGE_KEY = "bb:flow-diagrams:minimap";
/** Frame tint per color; dashed by default, solid when selected. */
const FRAME_TINT: Record<NodeColor, string> = {
  default: "bg-muted/20 border-muted-foreground/40",
  blue: "bg-blue-500/5 border-blue-400/60",
  green: "bg-emerald-500/5 border-emerald-400/60",
  amber: "bg-amber-500/5 border-amber-400/60",
  red: "bg-red-500/5 border-red-400/60",
  purple: "bg-violet-500/5 border-violet-400/60",
};
const FRAME_HEADER_HEIGHT = 36;
/** Measured maximum size of the floating frame toolbar (colors + delete). */
const FRAME_TOOLBAR_WIDTH = 288;
const FRAME_TOOLBAR_HEIGHT = 40;
/** Distance between the frame's top edge and its floating toolbar. */
const FRAME_TOOLBAR_OFFSET = 46;
const OVERLAY_PAD = 8;

/**
 * Keeps a screen-space overlay fully inside the canvas. A zero-size container
 * (first paint, jsdom) is not clamped, so nothing jumps before it is measured.
 */
export function clampOverlayPosition(
  point: { left: number; top: number },
  container: { width: number; height: number },
  size: { width: number; height: number },
  pad: number = OVERLAY_PAD,
): { left: number; top: number } {
  const left = Number.isFinite(point.left) ? point.left : pad;
  const top = Number.isFinite(point.top) ? point.top : pad;
  const width = Number.isFinite(container.width) ? container.width : 0;
  const height = Number.isFinite(container.height) ? container.height : 0;
  return {
    left:
      width > 0 && Number.isFinite(size.width)
        ? Math.min(Math.max(pad, left), Math.max(pad, width - size.width - pad))
        : Math.max(pad, left),
    top:
      height > 0 && Number.isFinite(size.height)
        ? Math.min(Math.max(pad, top), Math.max(pad, height - size.height - pad))
        : Math.max(pad, top),
  };
}

const NODE_FILL: Record<NodeColor, string> = {
  default: "fill-card stroke-border",
  blue: "fill-blue-50 stroke-blue-400 dark:fill-blue-950/60 dark:stroke-blue-500",
  green:
    "fill-emerald-50 stroke-emerald-400 dark:fill-emerald-950/60 dark:stroke-emerald-500",
  amber:
    "fill-amber-50 stroke-amber-400 dark:fill-amber-950/60 dark:stroke-amber-500",
  red: "fill-red-50 stroke-red-400 dark:fill-red-950/60 dark:stroke-red-500",
  purple:
    "fill-violet-50 stroke-violet-400 dark:fill-violet-950/60 dark:stroke-violet-500",
};

const COLOR_DOTS: Record<NodeColor, string> = {
  default: "bg-card border-border",
  blue: "bg-blue-400 border-blue-500",
  green: "bg-emerald-400 border-emerald-500",
  amber: "bg-amber-400 border-amber-500",
  red: "bg-red-400 border-red-500",
  purple: "bg-violet-400 border-violet-500",
};

const SHAPES: Array<{
  kind: NodeKind;
  icon: IconName;
  title: string;
  hint: string;
}> = [
  { kind: "process", icon: "Square", title: "Блок", hint: "Обычный блок процесса" },
  { kind: "decision", icon: "Diamond", title: "Условие", hint: "Ромб условия с ветками" },
  {
    kind: "terminal",
    icon: "TerminalShape",
    title: "Старт / конец",
    hint: "Начало или конец сценария",
  },
  { kind: "note", icon: "StickyNote", title: "Заметка", hint: "Заметка к схеме" },
];

const COLOR_LABELS: Record<NodeColor, string> = {
  default: "Стандартный",
  blue: "Синий",
  green: "Зелёный",
  amber: "Жёлтый",
  red: "Красный",
  purple: "Фиолетовый",
};

const COLORS = Object.keys(COLOR_DOTS) as NodeColor[];

interface Viewport {
  scale: number;
  tx: number;
  ty: number;
}

interface DragState {
  ids: string[];
  origins: Map<string, { x: number; y: number }>;
  startClientX: number;
  startClientY: number;
  dx: number;
  dy: number;
  moved: boolean;
  anchorId: string;
}

interface PanState {
  startClientX: number;
  startClientY: number;
  originTx: number;
  originTy: number;
  moved: boolean;
}

interface MarqueeState {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  additive: boolean;
}

export type CanvasInteractionMode = "pan" | "select";

export interface DiagramCanvasProps {
  doc: DiagramDocument;
  selectedNodeIds: readonly string[];
  selectedEdgeId: string | null;
  selectedFrameId: string | null;
  connectingFrom: string | null;
  focusNodeRequest: { nodeId: string; seq: number } | null;
  wikiTargets: ReadonlyArray<WikiTarget>;
  onSelectNodes: (nodeIds: string[]) => void;
  onToggleNodeSelection: (nodeId: string) => void;
  onSelectEdge: (edgeId: string | null) => void;
  onAddChild: (nodeId: string) => void;
  onAddFreeNode: () => void;
  onMoveNodes: (moves: ReadonlyArray<NodeMove>, snap: boolean) => void;
  onUpdateNode: (nodeId: string, patch: NodePatch) => void;
  onUpdateNodes: (
    nodeIds: readonly string[],
    patch: { color?: NodeColor; kind?: NodeKind },
  ) => void;
  onDeleteNode: (nodeId: string) => void;
  onDeleteNodes: (nodeIds: readonly string[]) => void;
  onDuplicateNodes: (nodeIds: readonly string[]) => void;
  onUpdateEdge: (edgeId: string, label: string | null) => void;
  onDeleteEdge: (edgeId: string) => void;
  onConnect: (fromId: string, toId: string) => void;
  onToggleConnect: (nodeId: string) => void;
  onOpenLinkedTarget: (target: NodeLinkTarget) => void;
  onSetNodeLink: (nodeId: string, target: NodeLinkTarget | null) => void;
  onCreateLinkedNote: (nodeId: string, title: string) => void;
  onSelectFrame: (frameId: string | null) => void;
  /** `wrap` = wrap the current multi-selection, otherwise add a default frame. */
  onAddFrame: (wrap: boolean) => void;
  onMoveFrame: (
    frameId: string,
    dx: number,
    dy: number,
    snap: boolean,
  ) => void;
  onResizeFrame: (
    frameId: string,
    width: number,
    height: number,
    snap: boolean,
  ) => void;
  onUpdateFrame: (
    frameId: string,
    patch: { title?: string; color?: NodeColor },
  ) => void;
  onDeleteFrame: (frameId: string) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Stored minimap preference; `null` means "follow the viewport width". */
function readMinimapPreference(): boolean | null {
  try {
    const raw = window.localStorage.getItem(MINIMAP_STORAGE_KEY);
    if (raw === "on") return true;
    if (raw === "off") return false;
  } catch {
    // Blocked storage: fall back to the desktop/narrow default.
  }
  return null;
}

function nodeStyle(node: DiagramNode, dx = 0, dy = 0): CSSProperties {
  return {
    left: node.x + dx,
    top: node.y + dy,
    width: node.width,
    height: node.height,
  };
}

/**
 * Corner radius of a stadium. Without the clamp a tall auto-height terminal
 * (`height > 160`) would draw arcs wider than the block and self-intersect.
 */
export function terminalShapeRadius(width: number, height: number): number {
  return Math.max(0, Math.min(28, width / 2, height / 2));
}

export function shapePath(node: DiagramNode): string {
  const width = node.width;
  const height = node.height;
  switch (node.kind) {
    case "decision":
      return `M ${width / 2} 0 L ${width} ${height / 2} L ${width / 2} ${height} L 0 ${height / 2} Z`;
    case "terminal": {
      const r = terminalShapeRadius(width, height);
      return `M ${r} 0 H ${width - r} A ${r} ${r} 0 0 1 ${width} ${r} V ${height - r} A ${r} ${r} 0 0 1 ${width - r} ${height} H ${r} A ${r} ${r} 0 0 1 0 ${height - r} V ${r} A ${r} ${r} 0 0 1 ${r} 0 Z`;
    }
    case "note":
      return `M 8 0 L ${width} 0 L ${width} ${height} L 0 ${height} L 0 8 Z`;
    case "process":
    default:
      return `M 12 0 L ${width - 12} 0 Q ${width} 0 ${width} 12 L ${width} ${height - 12} Q ${width} ${height} ${width - 12} ${height} L 12 ${height} Q 0 ${height} 0 ${height - 12} L 0 12 Q 0 0 12 0 Z`;
  }
}

function rectsIntersect(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

function shortNodeTitle(text: string): string {
  const line = text.split("\n")[0]?.trim() ?? "";
  if (line === "") return "Блок";
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/**
 * Interactive canvas: pan/zoom viewport, draggable blocks, marquee and group
 * selection, inline editing and the `+` branch button. All overlay geometry is
 * numeric inline `px`, never a CSS `calc()` that divides by a variable (BB's
 * Chromium mis-resolves those).
 */
export function DiagramCanvas(props: DiagramCanvasProps) {
  const {
    doc,
    selectedNodeIds,
    selectedEdgeId,
    selectedFrameId,
    connectingFrom,
    focusNodeRequest,
    wikiTargets,
    onSelectNodes,
    onToggleNodeSelection,
    onSelectEdge,
    onAddChild,
    onAddFreeNode,
    onMoveNodes,
    onUpdateNode,
    onUpdateNodes,
    onDeleteNode,
    onDeleteNodes,
    onDuplicateNodes,
    onUpdateEdge,
    onDeleteEdge,
    onConnect,
    onToggleConnect,
    onOpenLinkedTarget,
    onSetNodeLink,
    onCreateLinkedNote,
    onSelectFrame,
    onAddFrame,
    onMoveFrame,
    onResizeFrame,
    onUpdateFrame,
    onDeleteFrame,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<Viewport>({
    scale: 1,
    tx: 40,
    ty: 40,
  });
  const [interactionMode, setInteractionMode] =
    useState<CanvasInteractionMode>("pan");
  const dragRef = useRef<DragState | null>(null);
  const [dragOffset, setDragOffset] = useState<{
    ids: string[];
    dx: number;
    dy: number;
  } | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const panRef = useRef<PanState | null>(null);
  const marqueeRef = useRef<MarqueeState | null>(null);
  const [marquee, setMarquee] = useState<MarqueeState | null>(null);
  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);
  const enterNode = useCallback(
    (nodeId: string) => {
      clearHoverTimer();
      setHoveredNodeId(nodeId);
    },
    [clearHoverTimer],
  );
  const leaveNode = useCallback(
    (nodeId: string) => {
      clearHoverTimer();
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setHoveredNodeId((current) => (current === nodeId ? null : current));
      }, 150);
    },
    [clearHoverTimer],
  );
  useEffect(() => clearHoverTimer, [clearHoverTimer]);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [nodeDraft, setNodeDraft] = useState("");
  const [editingEdgeId, setEditingEdgeId] = useState<string | null>(null);
  const [edgeDraft, setEdgeDraft] = useState("");
  const [linkPicker, setLinkPicker] = useState<{
    nodeId: string;
    top: number;
    left: number;
  } | null>(null);
  const [linkFilter, setLinkFilter] = useState("");

  // Frames: a drag/resize is previewed locally and committed once on release.
  const [editingFrameId, setEditingFrameId] = useState<string | null>(null);
  const [frameDraft, setFrameDraft] = useState("");
  const [frameDrag, setFrameDrag] = useState<{
    id: string;
    dx: number;
    dy: number;
  } | null>(null);
  const [frameResize, setFrameResize] = useState<{
    id: string;
    width: number;
    height: number;
  } | null>(null);
  // `onBlur` runs after Escape unmounts the input; remember the cancellation.
  const frameEscapeRef = useRef(false);
  const frameGestureRef = useRef<{
    mode: "move" | "resize";
    id: string;
    startClientX: number;
    startClientY: number;
    startWidth: number;
    startHeight: number;
    dx: number;
    dy: number;
    width: number;
    height: number;
    snap: boolean;
  } | null>(null);

  // Minimap: the desktop choice is persisted, the narrow-screen one is a
  // transient overlay state (same split as the left/right panels in the app).
  const [desktopMinimapOpen, setDesktopMinimapOpen] = useState<boolean>(() =>
    readMinimapPreference() ?? true,
  );
  const [narrowMinimapOpen, setNarrowMinimapOpen] = useState(false);
  const [narrowScreen, setNarrowScreen] = useState<boolean>(() =>
    typeof window === "undefined" ? false : window.innerWidth < 768,
  );
  const [containerSize, setContainerSize] = useState({
    width: 0,
    height: 0,
  });

  const selection = selectedNodeIds;
  const isSelected = useCallback(
    (nodeId: string) => selection.includes(nodeId),
    [selection],
  );
  const singleSelectedNodeId =
    selection.length === 1 ? (selection[0] as string) : null;

  // Live canvas size for the minimap viewport rectangle. `ResizeObserver`
  // is absent in jsdom, so a window resize listener is the fallback.
  useEffect(() => {
    const element = containerRef.current;
    if (element === null) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setContainerSize({ width: rect.width, height: rect.height });
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onResize = () => setNarrowScreen(window.innerWidth < 768);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Shrinking the window drops the narrow overlay; the desktop state stays.
  useEffect(() => {
    if (narrowScreen) setNarrowMinimapOpen(false);
  }, [narrowScreen]);

  const fitToView = useCallback(() => {
    const element = containerRef.current;
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    // First paint / narrow split panes: not enough room to compute a scale.
    if (rect.width < 96 || rect.height < 96) return;
    const bounds = documentBounds(doc);
    if (bounds.width <= 0 && bounds.height <= 0) {
      setViewport({ scale: 1, tx: 48, ty: 48 });
      return;
    }
    const scale = clamp(
      Math.min(
        (rect.width - 96) / Math.max(bounds.width, 1),
        (rect.height - 120) / Math.max(bounds.height, 1),
      ),
      MIN_SCALE,
      1.1,
    );
    setViewport({
      scale,
      tx: rect.width / 2 - (bounds.minX + bounds.width / 2) * scale,
      ty: rect.height / 2 - (bounds.minY + bounds.height / 2) * scale,
    });
  }, [doc]);

  const fitRef = useRef(fitToView);
  fitRef.current = fitToView;

  useEffect(() => {
    fitRef.current();
    // A different document never inherits the previous frame edit/gesture.
    setEditingFrameId(null);
    setFrameDraft("");
    setFrameDrag(null);
    setFrameResize(null);
    frameGestureRef.current = null;
    frameEscapeRef.current = false;
  }, [doc.id]);

  // Searching for a block centers the viewport on it. Only a new request (new
  // seq) moves the viewport; later edits never re-center it.
  const handledFocusSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (focusNodeRequest === null) return;
    if (handledFocusSeqRef.current === focusNodeRequest.seq) return;
    const node = doc.nodes.find(
      (candidate) => candidate.id === focusNodeRequest.nodeId,
    );
    const element = containerRef.current;
    // Not applied yet: leave the seq unhandled so it retries after the render
    // that actually brings the node into the document.
    if (node === undefined || element === null) return;
    handledFocusSeqRef.current = focusNodeRequest.seq;
    const rect = element.getBoundingClientRect();
    setViewport((current) => {
      // Keep the current zoom, but never search-center at an unusable scale.
      const scale = clamp(current.scale, 0.8, MAX_SCALE);
      return {
        scale,
        tx: rect.width / 2 - (node.x + node.width / 2) * scale,
        ty: rect.height / 2 - (node.y + node.height / 2) * scale,
      };
    });
  }, [focusNodeRequest, doc.nodes]);

  // Wheel zoom, registered natively so preventDefault is allowed.
  useEffect(() => {
    const element = containerRef.current;
    if (element === null) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      setViewport((current) => {
        const nextScale = clamp(
          current.scale * Math.exp(-event.deltaY * 0.0015),
          MIN_SCALE,
          MAX_SCALE,
        );
        const worldX = (px - current.tx) / current.scale;
        const worldY = (py - current.ty) / current.scale;
        return {
          scale: nextScale,
          tx: px - worldX * nextScale,
          ty: py - worldY * nextScale,
        };
      });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  // A link picker belongs to one block: any selection change closes it.
  useEffect(() => {
    if (linkPicker === null) return;
    if (!selection.includes(linkPicker.nodeId)) setLinkPicker(null);
  }, [selection, linkPicker]);

  useEffect(() => {
    if (linkPicker === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setLinkPicker(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [linkPicker]);

  const zoomBy = (factor: number) => {
    const element = containerRef.current;
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    const px = rect.width / 2;
    const py = rect.height / 2;
    setViewport((current) => {
      const nextScale = clamp(current.scale * factor, MIN_SCALE, MAX_SCALE);
      const worldX = (px - current.tx) / current.scale;
      const worldY = (py - current.ty) / current.scale;
      return {
        scale: nextScale,
        tx: px - worldX * nextScale,
        ty: py - worldY * nextScale,
      };
    });
  };

  const toWorld = (
    element: HTMLElement,
    clientX: number,
    clientY: number,
  ): { x: number; y: number } => {
    const rect = element.getBoundingClientRect();
    return {
      x: (clientX - rect.left - viewport.tx) / viewport.scale,
      y: (clientY - rect.top - viewport.ty) / viewport.scale,
    };
  };

  /** Centers the camera on a world point (used by the minimap). */
  const panToWorld = (x: number, y: number) => {
    // A NaN/Infinity point would poison the whole viewport transform.
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const element = containerRef.current;
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    const width = Number.isFinite(rect.width) ? rect.width : 0;
    const height = Number.isFinite(rect.height) ? rect.height : 0;
    setViewport((current) => {
      const scale =
        Number.isFinite(current.scale) && current.scale > 0
          ? current.scale
          : 1;
      return {
        scale,
        tx: width / 2 - x * scale,
        ty: height / 2 - y * scale,
      };
    });
  };

  const minimapOpen = narrowScreen ? narrowMinimapOpen : desktopMinimapOpen;
  const toggleMinimap = () => {
    // A phone never overwrites the desktop preference.
    if (narrowScreen) {
      setNarrowMinimapOpen((open) => !open);
      return;
    }
    const next = !desktopMinimapOpen;
    setDesktopMinimapOpen(next);
    try {
      window.localStorage.setItem(MINIMAP_STORAGE_KEY, next ? "on" : "off");
    } catch {
      // Private mode / blocked storage: the preference is simply not kept.
    }
  };

  const startEditingFrame = (frame: DiagramFrame) => {
    onSelectFrame(frame.id);
    frameEscapeRef.current = false;
    setFrameDraft(frame.title);
    setEditingFrameId(frame.id);
  };

  const commitFrameTitle = () => {
    if (editingFrameId === null) return;
    const id = editingFrameId;
    setEditingFrameId(null);
    onUpdateFrame(id, { title: frameDraft.slice(0, 200) });
  };

  /** Live frame geometry: drag/resize previews are applied on top of the doc. */
  const frameViews = doc.frames.map((frame) => {
    const move = frameDrag?.id === frame.id ? frameDrag : null;
    const size = frameResize?.id === frame.id ? frameResize : null;
    return {
      frame,
      x: frame.x + (move?.dx ?? 0),
      y: frame.y + (move?.dy ?? 0),
      width: size?.width ?? frame.width,
      height: size?.height ?? frame.height,
    };
  });
  const selectedFrameView =
    frameViews.find((entry) => entry.frame.id === selectedFrameId) ?? null;
  // The floating toolbar follows the frame but never leaves the canvas.
  const frameToolbarPosition = clampOverlayPosition(
    {
      left:
        (selectedFrameView?.x ?? 0) * viewport.scale + viewport.tx,
      top:
        (selectedFrameView?.y ?? 0) * viewport.scale +
        viewport.ty -
        FRAME_TOOLBAR_OFFSET,
    },
    containerSize,
    { width: FRAME_TOOLBAR_WIDTH, height: FRAME_TOOLBAR_HEIGHT },
  );

  const framePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    frame: DiagramFrame,
  ) => {
    event.stopPropagation();
    if (event.button !== 0) return;
    onSelectFrame(frame.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    frameGestureRef.current = {
      mode: "move",
      id: frame.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startWidth: frame.width,
      startHeight: frame.height,
      dx: 0,
      dy: 0,
      width: frame.width,
      height: frame.height,
      snap: !event.altKey,
    };
    setFrameDrag({ id: frame.id, dx: 0, dy: 0 });
  };

  const frameResizePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    frame: DiagramFrame,
  ) => {
    event.stopPropagation();
    if (event.button !== 0) return;
    onSelectFrame(frame.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    frameGestureRef.current = {
      mode: "resize",
      id: frame.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startWidth: frame.width,
      startHeight: frame.height,
      dx: 0,
      dy: 0,
      width: frame.width,
      height: frame.height,
      snap: !event.altKey,
    };
    setFrameResize({
      id: frame.id,
      width: frame.width,
      height: frame.height,
    });
  };

  const framePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = frameGestureRef.current;
    if (gesture === null) return;
    const scale = viewport.scale > 0 ? viewport.scale : 1;
    gesture.snap = !event.altKey;
    const snapValue = (value: number): number =>
      gesture.snap ? Math.round(value / GRID_SIZE) * GRID_SIZE : value;

    if (gesture.mode === "move") {
      const dx = snapValue((event.clientX - gesture.startClientX) / scale);
      const dy = snapValue((event.clientY - gesture.startClientY) / scale);
      gesture.dx = dx;
      gesture.dy = dy;
      setFrameDrag({ id: gesture.id, dx, dy });
      return;
    }
    const width = clamp(
      snapValue(gesture.startWidth + (event.clientX - gesture.startClientX) / scale),
      MIN_FRAME_WIDTH,
      MAX_FRAME_SIZE,
    );
    const height = clamp(
      snapValue(
        gesture.startHeight + (event.clientY - gesture.startClientY) / scale,
      ),
      MIN_FRAME_HEIGHT,
      MAX_FRAME_SIZE,
    );
    gesture.width = width;
    gesture.height = height;
    setFrameResize({ id: gesture.id, width, height });
  };

  const finishFramePointer = (
    event: ReactPointerEvent<HTMLDivElement>,
    commit: boolean,
  ) => {
    const gesture = frameGestureRef.current;
    frameGestureRef.current = null;
    if (gesture === null) return;
    event.stopPropagation();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The pointer was already released (e.g. a cancelled touch).
    }
    setFrameDrag(null);
    setFrameResize(null);
    // A cancelled gesture must leave the document byte-for-byte untouched.
    if (!commit) return;
    if (gesture.mode === "move") {
      if (gesture.dx !== 0 || gesture.dy !== 0) {
        // The preview is already snapped, so the commit applies it verbatim.
        onMoveFrame(gesture.id, gesture.dx, gesture.dy, false);
      }
      return;
    }
    onResizeFrame(gesture.id, gesture.width, gesture.height, false);
  };

  const onBackgroundPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Middle button always pans, even in marquee mode.
    if (event.button !== 0 && event.button !== 1) return;
    if (event.target !== event.currentTarget) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const wantsMarquee =
      event.button === 0 &&
      (event.shiftKey || interactionMode === "select");
    if (wantsMarquee) {
      const point = toWorld(
        event.currentTarget,
        event.clientX,
        event.clientY,
      );
      const state: MarqueeState = {
        x0: point.x,
        y0: point.y,
        x1: point.x,
        y1: point.y,
        additive: event.shiftKey,
      };
      marqueeRef.current = state;
      setMarquee(state);
      return;
    }
    panRef.current = {
      startClientX: event.clientX,
      startClientY: event.clientY,
      originTx: viewport.tx,
      originTy: viewport.ty,
      moved: false,
    };
  };

  const onBackgroundPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const marqueeState = marqueeRef.current;
    if (marqueeState !== null) {
      const point = toWorld(
        event.currentTarget,
        event.clientX,
        event.clientY,
      );
      const next: MarqueeState = {
        ...marqueeState,
        x1: point.x,
        y1: point.y,
      };
      marqueeRef.current = next;
      setMarquee(next);
      return;
    }
    const pan = panRef.current;
    if (pan === null) return;
    const dx = event.clientX - pan.startClientX;
    const dy = event.clientY - pan.startClientY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) pan.moved = true;
    setViewport((current) => ({
      ...current,
      tx: pan.originTx + dx,
      ty: pan.originTy + dy,
    }));
  };

  const onBackgroundPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const marqueeState = marqueeRef.current;
    const panned = panRef.current;
    marqueeRef.current = null;
    panRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (marqueeState !== null) {
      setMarquee(null);
      // `pointercancel` aborts the gesture: never turn it into a selection.
      if (event.type !== "pointerup") return;
      onSelectEdge(null);
      const box = {
        x: Math.min(marqueeState.x0, marqueeState.x1),
        y: Math.min(marqueeState.y0, marqueeState.y1),
        width: Math.abs(marqueeState.x1 - marqueeState.x0),
        height: Math.abs(marqueeState.y1 - marqueeState.y0),
      };
      const inside = doc.nodes
        .filter((node) => rectsIntersect(node, box))
        .map((node) => node.id);
      if (marqueeState.additive) {
        const merged = new Set([...selection, ...inside]);
        onSelectNodes([...merged]);
      } else {
        onSelectNodes(inside);
      }
      return;
    }
    if (panned !== null && !panned.moved && event.type === "pointerup") {
      // A plain background click clears both selections. A pointerup that
      // bubbled from a block (pan === null) must keep its selection.
      onSelectNodes([]);
      onSelectEdge(null);
    }
  };

  const nodePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    node: DiagramNode,
  ) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    if (editingNodeId !== null) return;
    if (event.shiftKey) {
      onToggleNodeSelection(node.id);
      return;
    }
    const alreadySelected = selection.includes(node.id);
    const ids = alreadySelected ? [...selection] : [node.id];
    if (!alreadySelected) onSelectNodes([node.id]);
    event.currentTarget.setPointerCapture(event.pointerId);
    const origins = new Map<string, { x: number; y: number }>();
    for (const candidate of doc.nodes) {
      if (ids.includes(candidate.id)) {
        origins.set(candidate.id, { x: candidate.x, y: candidate.y });
      }
    }
    // A ref keeps the live delta available even when pointerup arrives before
    // React re-renders, and lets a cancelled drag be thrown away cleanly.
    dragRef.current = {
      ids,
      origins,
      startClientX: event.clientX,
      startClientY: event.clientY,
      dx: 0,
      dy: 0,
      moved: false,
      anchorId: node.id,
    };
    setDragOffset({ ids, dx: 0, dy: 0 });
  };

  const nodePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = dragRef.current;
    if (current === null) return;
    const dx = (event.clientX - current.startClientX) / viewport.scale;
    const dy = (event.clientY - current.startClientY) / viewport.scale;
    current.dx = dx;
    current.dy = dy;
    current.moved = current.moved || Math.abs(dx) > 2 || Math.abs(dy) > 2;
    setDragOffset({ ids: current.ids, dx, dy });
  };

  const finishNodePointer = (
    event: ReactPointerEvent<HTMLDivElement>,
    commit: boolean,
  ) => {
    const current = dragRef.current;
    dragRef.current = null;
    setDragOffset(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (current === null || !commit) return;
    if (current.moved) {
      const snap = !event.altKey;
      if (current.ids.length === 1) {
        const id = current.anchorId;
        const origin = current.origins.get(id);
        if (origin !== undefined) {
          // Single block keeps the historical absolute-position snapping.
          onMoveNodes(
            [{ id, x: origin.x + current.dx, y: origin.y + current.dy }],
            snap,
          );
        }
        return;
      }
      // Group drag snaps the delta, so the relative geometry stays exact.
      const dx = snap
        ? Math.round(current.dx / GRID_SIZE) * GRID_SIZE
        : current.dx;
      const dy = snap
        ? Math.round(current.dy / GRID_SIZE) * GRID_SIZE
        : current.dy;
      const moves: NodeMove[] = [];
      for (const id of current.ids) {
        const origin = current.origins.get(id);
        if (origin === undefined) continue;
        moves.push({ id, x: origin.x + dx, y: origin.y + dy });
      }
      onMoveNodes(moves, false);
      return;
    }
    if (current.ids.length > 1) {
      // A click (no drag) on a block inside a group means "just this one".
      onSelectNodes([current.anchorId]);
    }
    if (connectingFrom !== null && connectingFrom !== current.anchorId) {
      onConnect(connectingFrom, current.anchorId);
    }
  };

  const startEditing = (node: DiagramNode) => {
    setEditingNodeId(node.id);
    setNodeDraft(node.text);
  };

  const commitNodeText = () => {
    if (editingNodeId === null) return;
    const id = editingNodeId;
    setEditingNodeId(null);
    onUpdateNode(id, { text: nodeDraft.trim() });
  };

  const startEditingEdge = (edgeId: string, label: string | null) => {
    onSelectEdge(edgeId);
    setEditingEdgeId(edgeId);
    setEdgeDraft(label ?? "");
  };

  const commitEdgeLabel = () => {
    if (editingEdgeId === null) return;
    const id = editingEdgeId;
    setEditingEdgeId(null);
    onUpdateEdge(id, edgeDraft.trim() === "" ? null : edgeDraft.trim());
  };

  const dragIds = dragOffset?.ids ?? [];
  // A frame header drag previews its blocks too, so the group moves as one.
  const frameDragFrame =
    frameDrag === null
      ? null
      : (doc.frames.find((frame) => frame.id === frameDrag.id) ?? null);
  const frameDragNodeIds = new Set(
    frameDragFrame === null
      ? []
      : doc.nodes
          .filter((node) => isNodeInsideFrame(node, frameDragFrame))
          .map((node) => node.id),
  );
  const positioned = new Map(
    doc.nodes.map((node) => {
      const own =
        dragOffset !== null && dragIds.includes(node.id) ? dragOffset : null;
      const fromFrame =
        frameDrag !== null && frameDragNodeIds.has(node.id) ? frameDrag : null;
      if (own === null && fromFrame === null) return [node.id, node] as const;
      return [
        node.id,
        {
          ...node,
          x: node.x + (own?.dx ?? 0) + (fromFrame?.dx ?? 0),
          y: node.y + (own?.dy ?? 0) + (fromFrame?.dy ?? 0),
        },
      ] as const;
    }),
  );
  const positionedList = doc.nodes.map(
    (node) => positioned.get(node.id) as DiagramNode,
  );
  const bounds = documentBounds({ ...doc, nodes: positionedList });
  const margin = 120;
  const svgLeft = bounds.minX - margin;
  const svgTop = bounds.minY - margin;
  const svgWidth = Math.max(1, bounds.width + margin * 2);
  const svgHeight = Math.max(1, bounds.height + margin * 2);
  // A frame-only diagram is content too: the empty-canvas hint must go away.
  const ready = doc.nodes.length > 0 || doc.frames.length > 0;

  const openLinkPicker = (nodeId: string, element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const top =
      spaceBelow >= LINK_PICKER_HEIGHT + 8
        ? rect.bottom + 4
        : Math.max(8, rect.top - LINK_PICKER_HEIGHT - 4);
    const left = Math.max(
      8,
      Math.min(rect.left, window.innerWidth - LINK_PICKER_WIDTH - 8),
    );
    setLinkFilter("");
    setLinkPicker({ nodeId, top, left });
  };

  const multiSelected =
    selection.length >= 2 ? doc.nodes.filter((node) => isSelected(node.id)) : [];
  const multiBounds =
    multiSelected.length > 0
      ? // Frames are irrelevant here: the toolbar follows the blocks only.
        documentBounds({ ...doc, nodes: multiSelected, frames: [] })
      : null;

  const linkCandidates = wikiTargets
    .filter((target) => !(target.kind === "diagram" && target.id === doc.id))
    .filter((target) =>
      target.title.toLowerCase().includes(linkFilter.trim().toLowerCase()),
    );
  const linkPickerNode =
    linkPicker === null
      ? undefined
      : doc.nodes.find((node) => node.id === linkPicker.nodeId);

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      <div
        ref={containerRef}
        className={cn(
          "relative h-full min-h-0 w-full flex-1 touch-none overflow-hidden bg-muted/20",
          connectingFrom !== null
            ? "cursor-crosshair"
            : interactionMode === "select"
              ? "cursor-default"
              : "cursor-grab",
        )}
        onPointerDown={onBackgroundPointerDown}
        onPointerMove={onBackgroundPointerMove}
        onPointerUp={onBackgroundPointerUp}
        onPointerCancel={onBackgroundPointerUp}
        role="application"
        aria-label="Холст диаграммы"
      >
        {!ready ? (
          <div className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-muted-foreground">
            Добавьте первый блок
          </div>
        ) : null}

        <div
          data-flow-world=""
          className="absolute left-0 top-0"
          style={{
            transformOrigin: "0 0",
            transform: `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`,
          }}
        >
          {frameViews.map(({ frame, x, y, width, height }) => {
            const selected = frame.id === selectedFrameId;
            const isEditing = frame.id === editingFrameId;
            return (
              <div
                key={frame.id}
                data-flow-frame={frame.id}
                className={cn(
                  "pointer-events-none absolute rounded-[14px] border border-dashed",
                  FRAME_TINT[frame.color],
                  selected && "border-solid border-primary",
                )}
                style={{
                  left: x,
                  top: y,
                  width,
                  height,
                  // Below the SVG edges (z-index 2) and the blocks (10/20).
                  zIndex: 1,
                }}
              >
                <div
                  data-flow-frame-header={frame.id}
                  // While renaming, the header is a plain container: an input
                  // must never live inside a `button`-role element.
                  role={isEditing ? undefined : "button"}
                  tabIndex={isEditing ? -1 : 0}
                  aria-label={`Рамка: ${frame.title.trim() === "" ? "без названия" : frame.title}`}
                  aria-pressed={isEditing ? undefined : selected}
                  className={cn(
                    "pointer-events-auto absolute inset-x-0 top-0 flex touch-none items-center gap-1.5 rounded-t-[13px] px-2.5",
                    isEditing ? "cursor-text" : "cursor-grab",
                    selected && "bg-primary/5",
                  )}
                  style={{ height: FRAME_HEADER_HEIGHT }}
                  onPointerDown={(event) => framePointerDown(event, frame)}
                  onPointerMove={framePointerMove}
                  onPointerUp={(event) => finishFramePointer(event, true)}
                  onPointerCancel={(event) => finishFramePointer(event, false)}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    if (!isEditing) startEditingFrame(frame);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !isEditing) {
                      event.preventDefault();
                      event.stopPropagation();
                      startEditingFrame(frame);
                    }
                  }}
                >
                  <Icon
                    name="Frame"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  {isEditing ? (
                    <input
                      autoFocus
                      maxLength={200}
                      value={frameDraft}
                      onChange={(event) => setFrameDraft(event.target.value)}
                      onBlur={() => {
                        // Escape already cancelled this edit: blur must not
                        // resurrect the abandoned title.
                        if (frameEscapeRef.current) {
                          frameEscapeRef.current = false;
                          return;
                        }
                        commitFrameTitle();
                      }}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => event.stopPropagation()}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          event.stopPropagation();
                          frameEscapeRef.current = false;
                          commitFrameTitle();
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          frameEscapeRef.current = true;
                          setEditingFrameId(null);
                        }
                      }}
                      aria-label="Название рамки"
                      className="min-w-0 flex-1 rounded border border-primary bg-card px-1 py-0.5 text-xs text-foreground outline-none"
                    />
                  ) : (
                    <span
                      className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        startEditingFrame(frame);
                      }}
                    >
                      {frame.title.trim() === "" ? "Рамка" : frame.title}
                    </span>
                  )}
                </div>
                <ActionTooltip label="Изменить размер рамки">
                  <div
                    data-flow-frame-resize={frame.id}
                    role="button"
                    tabIndex={-1}
                    aria-label={`Изменить размер рамки «${frame.title.trim() === "" ? "без названия" : frame.title}»`}
                    className="pointer-events-auto absolute -bottom-1 -right-1 size-3.5 cursor-nwse-resize touch-none rounded-sm border border-primary bg-card"
                    style={{ zIndex: 2 }}
                    onPointerDown={(event) => frameResizePointerDown(event, frame)}
                    onPointerMove={framePointerMove}
                    onPointerUp={(event) => finishFramePointer(event, true)}
                    onPointerCancel={(event) => finishFramePointer(event, false)}
                  />
                </ActionTooltip>
              </div>
            );
          })}
          {ready ? (
            <svg
              className="pointer-events-none absolute overflow-visible"
              style={{
                left: svgLeft,
                top: svgTop,
                width: svgWidth,
                height: svgHeight,
                zIndex: 2,
              }}
              viewBox={`${svgLeft} ${svgTop} ${svgWidth} ${svgHeight}`}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="canvas-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" className="fill-muted-foreground" />
                </marker>
              </defs>
              {doc.edges.map((edge) => {
                const from = positioned.get(edge.from);
                const to = positioned.get(edge.to);
                if (from === undefined || to === undefined) return null;
                const path = computeEdgePath(from, to, doc.direction);
                const selected = edge.id === selectedEdgeId;
                return (
                  <path
                    key={edge.id}
                    d={path.d}
                    fill="none"
                    className={cn(
                      selected ? "stroke-primary" : "stroke-muted-foreground/70",
                    )}
                    strokeWidth={selected ? 2.5 : 1.75}
                    markerEnd="url(#canvas-arrow)"
                  />
                );
              })}
            </svg>
          ) : null}

          {doc.edges.map((edge) => {
            const from = positioned.get(edge.from);
            const to = positioned.get(edge.to);
            if (from === undefined || to === undefined) return null;
            const path = computeEdgePath(from, to, doc.direction);
            const label = (edge.label ?? "").trim();
            const selected = edge.id === selectedEdgeId;
            return (
              <div
                key={`${edge.id}-label`}
                className="absolute z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1"
                style={{ left: path.labelX, top: path.labelY }}
              >
                {editingEdgeId === edge.id ? (
                  <input
                    autoFocus
                    maxLength={200}
                    value={edgeDraft}
                    onChange={(event) => setEdgeDraft(event.target.value)}
                    onBlur={commitEdgeLabel}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitEdgeLabel();
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setEditingEdgeId(null);
                      }
                    }}
                    placeholder="Да / Нет"
                    aria-label="Подпись связи"
                    className="w-28 rounded-full border border-primary bg-card px-2 py-1 text-center text-xs text-foreground shadow outline-none"
                  />
                ) : (
                  <ActionTooltip
                    label={
                      label === ""
                        ? "Добавить подпись ветки (Да / Нет)"
                        : `Изменить подпись связи «${label}»`
                    }
                  >
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        startEditingEdge(edge.id, edge.label);
                      }}
                      aria-label={
                        label === ""
                          ? "Добавить подпись связи"
                          : `Связь: ${label}`
                      }
                      className={cn(
                        "cursor-pointer rounded-full border px-2 py-0.5 text-[11px] shadow-sm transition-colors",
                        label === ""
                          ? "border-dashed border-border bg-card/80 text-muted-foreground"
                          : "border-border bg-card text-foreground",
                        selected
                          ? "border-primary text-primary"
                          : label === "" && "opacity-0 hover:opacity-100",
                      )}
                    >
                      {label === "" ? "+" : label}
                    </button>
                  </ActionTooltip>
                )}
                {selected ? (
                  <ActionTooltip label="Удалить эту связь">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onDeleteEdge(edge.id);
                      }}
                      aria-label="Удалить связь"
                      className="cursor-pointer rounded-full border border-border bg-card px-1.5 text-[11px] text-muted-foreground hover:text-destructive"
                    >
                      ×
                    </button>
                  </ActionTooltip>
                ) : null}
              </div>
            );
          })}

          {doc.nodes.map((node) => {
            const viewNode = positioned.get(node.id) as DiagramNode;
            const selected = isSelected(node.id);
            const isEditing = node.id === editingNodeId;
            const linked = node.linkedTarget ?? null;
            const linkedResolved =
              linked === null
                ? null
                : (wikiTargets.find(
                    (target) =>
                      target.kind === linked.kind && target.id === linked.id,
                  ) ?? null);
            return (
              <div
                key={node.id}
                className="group absolute"
                style={{
                  ...nodeStyle(viewNode),
                  // Compact spacing packs blocks close: the hovered/selected one
                  // must own the top layer so its `+` badge is never buried.
                  zIndex: selected || hoveredNodeId === node.id ? 20 : 10,
                }}
                onPointerDown={(event) => nodePointerDown(event, viewNode)}
                onPointerMove={nodePointerMove}
                onPointerUp={(event) => finishNodePointer(event, true)}
                onPointerCancel={(event) => finishNodePointer(event, false)}
                onPointerEnter={() => enterNode(node.id)}
                onPointerLeave={() => leaveNode(node.id)}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  if (!isEditing) startEditing(viewNode);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !isEditing) {
                    event.preventDefault();
                    event.stopPropagation();
                    startEditing(viewNode);
                  }
                }}
                tabIndex={0}
                role="button"
                aria-label={`Блок: ${node.text}`}
                aria-pressed={selected}
              >
                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  viewBox={`0 0 ${node.width} ${node.height}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <path
                    d={shapePath(node)}
                    strokeWidth={node.kind === "note" ? 1.5 : 1.75}
                    strokeDasharray={node.kind === "note" ? "7 5" : undefined}
                    className={NODE_FILL[node.color]}
                  />
                </svg>

                {selected ? (
                  <div className="pointer-events-none absolute -inset-1 rounded-[14px] ring-2 ring-primary/70" />
                ) : null}

                {isEditing ? (
                  <textarea
                    autoFocus
                    maxLength={2_000}
                    value={nodeDraft}
                    onChange={(event) => setNodeDraft(event.target.value)}
                    onBlur={commitNodeText}
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        commitNodeText();
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setEditingNodeId(null);
                      }
                    }}
                    aria-label="Текст блока"
                    className="absolute inset-1 resize-none overflow-y-auto rounded-lg border border-primary bg-card px-2 py-1 text-center text-[13px] text-foreground outline-none"
                  />
                ) : (
                  <div
                    className={cn(
                      "pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden text-center text-[13px] font-medium leading-tight text-foreground",
                      node.kind === "decision" ? "px-8" : "px-3",
                      linked !== null && "pb-6",
                    )}
                  >
                    <span className="whitespace-pre-wrap break-words">
                      {node.text}
                    </span>
                  </div>
                )}

                {linked !== null && !isEditing ? (
                  <div
                    className="absolute"
                    style={
                      node.kind === "decision"
                        ? { left: 26, right: 26, bottom: 12 }
                        : { left: 6, right: 6, bottom: 4 }
                    }
                  >
                    <ActionTooltip
                      label={
                        linkedResolved === null
                          ? "Ссылка не найдена — нажмите, чтобы привязать другую заметку или схему"
                          : `Открыть привязанную ${
                              linkedResolved.kind === "note"
                                ? "заметку"
                                : "диаграмму"
                            } «${linkedResolved.title}»`
                      }
                    >
                      <button
                        type="button"
                        data-flow-node-link={node.id}
                        aria-label={
                          linkedResolved === null
                            ? `Ссылка блока «${node.text}» не найдена`
                            : `Открыть привязанную «${linkedResolved.title}»`
                        }
                        onPointerDown={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (linkedResolved === null) {
                            // The picker closes itself when its block is not
                            // selected, so select it before opening.
                            onSelectNodes([node.id]);
                            openLinkPicker(node.id, event.currentTarget);
                            return;
                          }
                          onOpenLinkedTarget(linked);
                        }}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-1 truncate rounded border px-1 py-0.5 text-[10px] leading-none",
                          linkedResolved === null
                            ? "border-dashed border-border bg-card/80 text-muted-foreground"
                            : "border-primary/30 bg-primary/5 text-primary hover:bg-primary/10",
                        )}
                      >
                        <Icon
                          name={
                            linkedResolved === null
                              ? "Unlink"
                              : linkedResolved.kind === "note"
                                ? "FileText"
                                : "Network"
                          }
                          className="size-3 shrink-0"
                        />
                        <span className="truncate">
                          {linkedResolved === null
                            ? "Ссылка не найдена"
                            : linkedResolved.title}
                        </span>
                      </button>
                    </ActionTooltip>
                  </div>
                ) : null}

                {singleSelectedNodeId === node.id && !isEditing ? (
                  <div
                    className="absolute z-30 flex -translate-x-1/2 items-center gap-1 rounded-lg border border-border bg-card p-1 shadow-md"
                    style={{ left: node.width / 2, top: -46 }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    {SHAPES.map((shape) => (
                      <ActionTooltip key={shape.kind} label={shape.hint}>
                        <button
                          type="button"
                          aria-label={shape.title}
                          onClick={(event) => {
                            event.stopPropagation();
                            onUpdateNode(node.id, { kind: shape.kind });
                          }}
                          className={cn(
                            "grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
                            node.kind === shape.kind && "bg-muted text-foreground",
                          )}
                        >
                          <Icon name={shape.icon} className="size-4" />
                        </button>
                      </ActionTooltip>
                    ))}
                    <span className="mx-0.5 h-5 w-px bg-border" />
                    {COLORS.map((color) => (
                      <ActionTooltip
                        key={color}
                        label={`Цвет блока: ${COLOR_LABELS[color]}`}
                      >
                        <button
                          type="button"
                          aria-label={`Цвет: ${COLOR_LABELS[color]}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onUpdateNode(node.id, { color });
                          }}
                          className={cn(
                            "size-4 cursor-pointer rounded-full border",
                            COLOR_DOTS[color],
                            node.color === color &&
                              "ring-2 ring-primary ring-offset-1",
                          )}
                        />
                      </ActionTooltip>
                    ))}
                    <span className="mx-0.5 h-5 w-px bg-border" />
                    <ActionTooltip label="Привязать заметку .md или диаграмму к блоку">
                      <button
                        type="button"
                        aria-label="Привязать заметку или схему"
                        aria-haspopup="dialog"
                        aria-expanded={linkPicker?.nodeId === node.id}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (linkPicker?.nodeId === node.id) {
                            setLinkPicker(null);
                            return;
                          }
                          openLinkPicker(node.id, event.currentTarget);
                        }}
                        className={cn(
                          "grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
                          linked !== null && "bg-primary/15 text-primary",
                        )}
                      >
                        <Icon name="BookOpen" className="size-4" />
                      </button>
                    </ActionTooltip>
                    <ActionTooltip
                      label={
                        connectingFrom === node.id
                          ? "Отменить режим связи"
                          : "Связать с другим блоком"
                      }
                    >
                      <button
                        type="button"
                        aria-label="Связать с другим блоком"
                        aria-pressed={connectingFrom === node.id}
                        onClick={(event) => {
                          event.stopPropagation();
                          onToggleConnect(node.id);
                        }}
                        className={cn(
                          "grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
                          connectingFrom === node.id &&
                            "bg-primary/15 text-primary",
                        )}
                      >
                        <Icon name="Link2" className="size-4" />
                      </button>
                    </ActionTooltip>
                    <ActionTooltip label="Удалить этот блок и его связи">
                      <button
                        type="button"
                        aria-label="Удалить блок"
                        onClick={(event) => {
                          event.stopPropagation();
                          onDeleteNode(node.id);
                        }}
                        className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Icon name="Trash2" className="size-4" />
                      </button>
                    </ActionTooltip>
                  </div>
                ) : null}

                {!isEditing && (selected || hoveredNodeId === node.id) ? (
                  // Transparent bridge: the hit area starts at the block edge,
                  // so the pointer never crosses a dead gap on its way to `+`.
                  <div
                    data-flow-plus-bridge={node.id}
                    className="absolute z-30"
                    style={
                      doc.direction === "TB"
                        ? {
                            left: node.width / 2,
                            top: node.height - 2,
                            width: 56,
                            height: 44,
                            transform: "translateX(-50%)",
                          }
                        : {
                            left: node.width - 2,
                            top: node.height / 2,
                            width: 44,
                            height: 56,
                            transform: "translateY(-50%)",
                          }
                    }
                    onPointerDown={(event) => event.stopPropagation()}
                    onPointerEnter={() => enterNode(node.id)}
                    onPointerLeave={() => leaveNode(node.id)}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    <ActionTooltip label="Добавить ветку — можно нажать несколько раз подряд">
                      <button
                        type="button"
                        aria-label="Добавить ветку"
                        onPointerDown={(event) => event.stopPropagation()}
                        onPointerEnter={() => enterNode(node.id)}
                        onDoubleClick={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          // Keep the parent selected after a hover-triggered
                          // click so the next `+` adds a parallel branch.
                          onSelectNodes([node.id]);
                          onAddChild(node.id);
                        }}
                        className={cn(
                          "absolute left-1/2 top-1/2 grid size-8 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full border border-primary bg-primary text-primary-foreground shadow-md transition-transform hover:scale-110",
                        )}
                      >
                        <Icon name="Plus" className="size-4" />
                      </button>
                    </ActionTooltip>
                  </div>
                ) : null}
              </div>
            );
          })}

          {marquee === null ? null : (
            <div
              data-flow-marquee=""
              className="pointer-events-none absolute border border-dashed border-primary bg-primary/10"
              style={{
                left: Math.min(marquee.x0, marquee.x1),
                top: Math.min(marquee.y0, marquee.y1),
                width: Math.abs(marquee.x1 - marquee.x0),
                height: Math.abs(marquee.y1 - marquee.y0),
              }}
            />
          )}
        </div>

        {multiBounds !== null && dragOffset === null ? (
          // Screen-space overlay: never scaled with the canvas, never shrunk to
          // `min-content`, and clamped away from the top edge.
          <div
            className="pointer-events-none absolute inset-x-0 z-40 flex justify-center"
            style={{
              top: Math.max(
                8,
                multiBounds.minY * viewport.scale + viewport.ty - 52,
              ),
            }}
          >
            <div
              data-flow-multi-toolbar=""
              className="pointer-events-auto flex w-max items-center gap-1 whitespace-nowrap rounded-lg border border-border bg-card p-1 shadow-md"
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <span className="px-1 text-[11px] text-muted-foreground">
                Выбрано: {selection.length}
              </span>
              <span className="mx-0.5 h-5 w-px bg-border" />
              {COLORS.map((color) => (
                <ActionTooltip
                  key={color}
                  label={`Цвет всех выбранных блоков: ${COLOR_LABELS[color]}`}
                >
                  <button
                    type="button"
                    aria-label={`Цвет выбранных: ${COLOR_LABELS[color]}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onUpdateNodes(selection, { color });
                    }}
                    className={cn(
                      "size-4 cursor-pointer rounded-full border",
                      COLOR_DOTS[color],
                    )}
                  />
                </ActionTooltip>
              ))}
              <span className="mx-0.5 h-5 w-px bg-border" />
              <ActionTooltip label="Объединить выбранные блоки в рамку-группу">
                <button
                  type="button"
                  aria-label="Объединить выбранные блоки в рамку"
                  onClick={(event) => {
                    event.stopPropagation();
                    onAddFrame(true);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Icon name="Frame" className="size-3.5" />В рамку
                </button>
              </ActionTooltip>
              <ActionTooltip label="Дублировать выбранные блоки вместе со связями">
                <button
                  type="button"
                  aria-label="Дублировать выбранные блоки"
                  onClick={(event) => {
                    event.stopPropagation();
                    onDuplicateNodes(selection);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Icon name="CopyPlus" className="size-3.5" />
                  Дублировать ⌘D
                </button>
              </ActionTooltip>
              <ActionTooltip label="Удалить выбранные блоки и их связи (Delete)">
                <button
                  type="button"
                  aria-label="Удалить выбранные блоки"
                  onClick={(event) => {
                    event.stopPropagation();
                    onDeleteNodes(selection);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <Icon name="Trash2" className="size-3.5" />
                  Удалить
                </button>
              </ActionTooltip>
            </div>
          </div>
        ) : null}

        {selectedFrameView !== null &&
        frameDrag === null &&
        frameResize === null &&
        editingFrameId === null ? (
          <div
            className="pointer-events-none absolute inset-x-0 z-40 flex"
            style={{
              top: frameToolbarPosition.top,
              paddingLeft: frameToolbarPosition.left,
            }}
          >
            <div
              data-flow-frame-toolbar=""
              className="pointer-events-auto flex w-max items-center gap-1 rounded-lg border border-border bg-card p-1 shadow-md"
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <span className="px-1 text-[11px] text-muted-foreground">
                Рамка
              </span>
              <span className="mx-0.5 h-5 w-px bg-border" />
              {COLORS.map((color) => (
                <ActionTooltip
                  key={color}
                  label={`Цвет рамки: ${COLOR_LABELS[color]}`}
                >
                  <button
                    type="button"
                    aria-label={`Цвет рамки: ${COLOR_LABELS[color]}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onUpdateFrame(selectedFrameView.frame.id, { color });
                    }}
                    className={cn(
                      "size-4 cursor-pointer rounded-full border",
                      COLOR_DOTS[color],
                    )}
                  />
                </ActionTooltip>
              ))}
              <span className="mx-0.5 h-5 w-px bg-border" />
              <ActionTooltip label="Удалить рамку (блоки внутри останутся на месте)">
                <button
                  type="button"
                  aria-label="Удалить рамку"
                  onClick={(event) => {
                    event.stopPropagation();
                    onDeleteFrame(selectedFrameView.frame.id);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <Icon name="Trash2" className="size-3.5" />
                  Удалить
                </button>
              </ActionTooltip>
            </div>
          </div>
        ) : null}

        <div className="absolute bottom-3 left-3 z-40 flex items-center gap-1 rounded-lg border border-border bg-card/95 p-1 shadow-sm">
          <ActionTooltip label="Уменьшить масштаб">
            <button
              type="button"
              onClick={() => zoomBy(1 / 1.2)}
              aria-label="Уменьшить"
              className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="Minus" className="size-4" />
            </button>
          </ActionTooltip>
          <span className="min-w-10 text-center text-xs tabular-nums text-muted-foreground">
            {Math.round(viewport.scale * 100)}%
          </span>
          <ActionTooltip label="Увеличить масштаб">
            <button
              type="button"
              onClick={() => zoomBy(1.2)}
              aria-label="Увеличить"
              className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="Plus" className="size-4" />
            </button>
          </ActionTooltip>
          <span className="mx-0.5 h-5 w-px bg-border" />
          <ActionTooltip label="Вписать всю диаграмму в экран">
            <button
              type="button"
              onClick={fitToView}
              aria-label="Вписать в экран"
              className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="Maximize" className="size-4" />
            </button>
          </ActionTooltip>
          <ActionTooltip label="Добавить отдельный блок вне дерева">
            <button
              type="button"
              onClick={onAddFreeNode}
              aria-label="Добавить блок"
              className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="SquarePlus" className="size-4" />
            </button>
          </ActionTooltip>
          <ActionTooltip label="Добавить рамку-группу (если выбраны блоки — обернёт их)">
            <button
              type="button"
              onClick={() => onAddFrame(selection.length > 0)}
              aria-label="Добавить рамку"
              className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="Frame" className="size-4" />
            </button>
          </ActionTooltip>
          <span className="mx-0.5 h-5 w-px bg-border" />
          <ActionTooltip label="Режим перемещения холста (панорама)">
            <button
              type="button"
              onClick={() => setInteractionMode("pan")}
              aria-pressed={interactionMode === "pan"}
              aria-label="Режим перемещения холста"
              className={cn(
                "grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
                interactionMode === "pan" && "bg-muted text-foreground",
              )}
            >
              <Icon name="Hand" className="size-4" />
            </button>
          </ActionTooltip>
          <ActionTooltip label="Режим выделения рамкой (или зажмите Shift и тяните по фону)">
            <button
              type="button"
              onClick={() => setInteractionMode("select")}
              aria-pressed={interactionMode === "select"}
              aria-label="Режим выделения рамкой"
              className={cn(
                "grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
                interactionMode === "select" && "bg-muted text-foreground",
              )}
            >
              <Icon name="MousePointer2" className="size-4" />
            </button>
          </ActionTooltip>
          <span className="mx-0.5 h-5 w-px bg-border" />
          <ActionTooltip
            label={
              minimapOpen
                ? "Скрыть мини-карту холста"
                : "Показать мини-карту холста"
            }
          >
            <button
              type="button"
              onClick={toggleMinimap}
              aria-pressed={minimapOpen}
              aria-label="Мини-карта"
              className={cn(
                "grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
                minimapOpen && "bg-muted text-foreground",
              )}
            >
              <Icon name="Map" className="size-4" />
            </button>
          </ActionTooltip>
        </div>

        {connectingFrom !== null ? (
          <div className="pointer-events-none absolute left-1/2 top-3 z-40 -translate-x-1/2 rounded-full border border-primary/40 bg-primary/10 px-3 py-1 text-xs text-primary">
            Выберите блок, с которым нужно соединиться · Esc — отмена
          </div>
        ) : null}

        {minimapOpen ? (
          <div
            className="absolute bottom-3 right-3 z-30"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <Minimap
              doc={doc}
              selectedNodeIds={selection}
              viewport={viewport}
              containerSize={containerSize}
              onPanToWorld={panToWorld}
            />
          </div>
        ) : (
          <div className="pointer-events-none absolute bottom-3 right-3 z-30 hidden text-[11px] text-muted-foreground sm:block">
            Двойной клик — текст · Shift+клик — мультивыбор · Del — удалить · Alt — без сетки
          </div>
        )}
      </div>

      {linkPicker !== null && linkPickerNode !== undefined
        ? createPortal(
            <>
              <div
                className="fixed inset-0 z-[55]"
                onClick={() => setLinkPicker(null)}
                aria-hidden="true"
              />
              <div
                role="dialog"
                aria-label="Привязать заметку или диаграмму к блоку"
                style={{
                  position: "fixed",
                  top: linkPicker.top,
                  left: linkPicker.left,
                  width: LINK_PICKER_WIDTH,
                  maxHeight: LINK_PICKER_HEIGHT,
                }}
                className="z-[56] flex flex-col overflow-hidden rounded-lg border border-border bg-card shadow-lg"
              >
                <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
                  <Icon
                    name="BookOpen"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">
                    Привязка блока
                  </span>
                  <ActionTooltip label="Закрыть выбор привязки">
                    <button
                      type="button"
                      onClick={() => setLinkPicker(null)}
                      aria-label="Закрыть выбор привязки"
                      className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Icon name="X" className="size-3.5" />
                    </button>
                  </ActionTooltip>
                </div>
                <div className="border-b border-border p-1.5">
                  <input
                    autoFocus
                    value={linkFilter}
                    maxLength={200}
                    onChange={(event) => setLinkFilter(event.target.value)}
                    placeholder="Найти заметку или схему…"
                    aria-label="Поиск заметки или схемы для привязки"
                    className="w-full rounded border border-input bg-background px-1.5 py-1 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                </div>
                <div className="min-h-0 flex-1 overflow-auto p-1">
                  <ActionTooltip
                    label={`Создать заметку «${shortNodeTitle(linkPickerNode.text)}».md и привязать её к блоку`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const nodeId = linkPicker.nodeId;
                        const title = shortNodeTitle(linkPickerNode.text);
                        setLinkPicker(null);
                        onCreateLinkedNote(nodeId, title);
                      }}
                      className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-primary hover:bg-muted"
                    >
                      <Icon name="FilePlus2" className="size-3.5 shrink-0" />
                      <span className="truncate">
                        Создать заметку «{shortNodeTitle(linkPickerNode.text)}
                        ».md и привязать
                      </span>
                    </button>
                  </ActionTooltip>
                  {linkCandidates.length === 0 ? (
                    <p className="px-2 py-2 text-[11px] text-muted-foreground">
                      Ничего не найдено.
                    </p>
                  ) : (
                    linkCandidates.map((target) => (
                      <ActionTooltip
                        key={`${target.kind}:${target.id}`}
                        label={
                          target.kind === "note"
                            ? `Привязать заметку «${target.title}»`
                            : `Привязать диаграмму «${target.title}»`
                        }
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onSetNodeLink(linkPicker.nodeId, {
                              kind: target.kind,
                              id: target.id,
                            });
                            setLinkPicker(null);
                          }}
                          className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs hover:bg-muted"
                        >
                          <Icon
                            name={target.kind === "note" ? "FileText" : "Network"}
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span className="truncate">{target.title}</span>
                        </button>
                      </ActionTooltip>
                    ))
                  )}
                </div>
                {Boolean(linkPickerNode.linkedTarget) ? (
                  <div className="border-t border-border p-1">
                    <ActionTooltip label="Отвязать заметку или диаграмму от блока">
                      <button
                        type="button"
                        onClick={() => {
                          onSetNodeLink(linkPicker.nodeId, null);
                          setLinkPicker(null);
                        }}
                        className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Icon name="Unlink" className="size-3.5 shrink-0" />
                        Отвязать
                      </button>
                    </ActionTooltip>
                  </div>
                ) : null}
              </div>
            </>,
            document.body,
          )
        : null}
    </div>
  );
}
