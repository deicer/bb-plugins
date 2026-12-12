import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { documentBounds, type NodePatch } from "../graph.ts";
import { ActionTooltip } from "./Tooltip.tsx";
import { computeEdgePath } from "../svg-export.ts";
import type {
  DiagramDocument,
  DiagramNode,
  NodeColor,
  NodeKind,
} from "../types.ts";

const MIN_SCALE = 0.2;
const MAX_SCALE = 2.5;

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
  nodeId: string;
  startClientX: number;
  startClientY: number;
  originX: number;
  originY: number;
  dx: number;
  dy: number;
  moved: boolean;
}

interface PanState {
  startClientX: number;
  startClientY: number;
  originTx: number;
  originTy: number;
  moved: boolean;
}

export interface DiagramCanvasProps {
  doc: DiagramDocument;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  connectingFrom: string | null;
  onSelectNode: (nodeId: string | null) => void;
  onSelectEdge: (edgeId: string | null) => void;
  onAddChild: (nodeId: string) => void;
  onAddFreeNode: () => void;
  onMoveNode: (nodeId: string, x: number, y: number, snap: boolean) => void;
  onUpdateNode: (nodeId: string, patch: NodePatch) => void;
  onDeleteNode: (nodeId: string) => void;
  onUpdateEdge: (edgeId: string, label: string | null) => void;
  onDeleteEdge: (edgeId: string) => void;
  onConnect: (fromId: string, toId: string) => void;
  onToggleConnect: (nodeId: string) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nodeStyle(node: DiagramNode, dx = 0, dy = 0): CSSProperties {
  return {
    left: node.x + dx,
    top: node.y + dy,
    width: node.width,
    height: node.height,
  };
}

function shapePath(node: DiagramNode): string {
  const width = node.width;
  const height = node.height;
  switch (node.kind) {
    case "decision":
      return `M ${width / 2} 0 L ${width} ${height / 2} L ${width / 2} ${height} L 0 ${height / 2} Z`;
    case "terminal":
      return `M ${height / 2} 0 L ${width - height / 2} 0 A ${height / 2} ${height / 2} 0 0 1 ${width - height / 2} ${height} L ${height / 2} ${height} A ${height / 2} ${height / 2} 0 0 1 ${height / 2} 0 Z`;
    case "note":
      return `M 8 0 L ${width} 0 L ${width} ${height} L 0 ${height} L 0 8 Z`;
    case "process":
    default:
      return `M 12 0 L ${width - 12} 0 Q ${width} 0 ${width} 12 L ${width} ${height - 12} Q ${width} ${height} ${width - 12} ${height} L 12 ${height} Q 0 ${height} 0 ${height - 12} L 0 12 Q 0 0 12 0 Z`;
  }
}

/**
 * Interactive canvas: pan/zoom viewport, draggable blocks, inline editing and
 * the `+` branch button. All overlay geometry is numeric inline `px`, never a
 * CSS `calc()` that divides by a variable (BB's Chromium mis-resolves those).
 */
export function DiagramCanvas(props: DiagramCanvasProps) {
  const {
    doc,
    selectedNodeId,
    selectedEdgeId,
    connectingFrom,
    onSelectNode,
    onSelectEdge,
    onAddChild,
    onAddFreeNode,
    onMoveNode,
    onUpdateNode,
    onDeleteNode,
    onUpdateEdge,
    onDeleteEdge,
    onConnect,
    onToggleConnect,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<Viewport>({
    scale: 1,
    tx: 40,
    ty: 40,
  });
  const dragRef = useRef<DragState | null>(null);
  const [dragOffset, setDragOffset] = useState<{
    nodeId: string;
    dx: number;
    dy: number;
  } | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const panRef = useRef<PanState | null>(null);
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
  }, [doc.id]);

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

  const onBackgroundPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (event.target !== event.currentTarget) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    panRef.current = {
      startClientX: event.clientX,
      startClientY: event.clientY,
      originTx: viewport.tx,
      originTy: viewport.ty,
      moved: false,
    };
  };

  const onBackgroundPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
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
    const pan = panRef.current;
    panRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (pan !== null && !pan.moved) {
      onSelectNode(null);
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
    onSelectNode(node.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    // A ref keeps the live delta available even when pointerup arrives before
    // React re-renders, and lets a cancelled drag be thrown away cleanly.
    dragRef.current = {
      nodeId: node.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: node.x,
      originY: node.y,
      dx: 0,
      dy: 0,
      moved: false,
    };
    setDragOffset({ nodeId: node.id, dx: 0, dy: 0 });
  };

  const nodePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = dragRef.current;
    if (current === null) return;
    const dx = (event.clientX - current.startClientX) / viewport.scale;
    const dy = (event.clientY - current.startClientY) / viewport.scale;
    current.dx = dx;
    current.dy = dy;
    current.moved = current.moved || Math.abs(dx) > 2 || Math.abs(dy) > 2;
    setDragOffset({ nodeId: current.nodeId, dx, dy });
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
      onMoveNode(
        current.nodeId,
        current.originX + current.dx,
        current.originY + current.dy,
        !event.altKey,
      );
      return;
    }
    if (connectingFrom !== null && connectingFrom !== current.nodeId) {
      onConnect(connectingFrom, current.nodeId);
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

  const positioned = new Map(
    doc.nodes.map((node) => [
      node.id,
      node.id === dragOffset?.nodeId
        ? { ...node, x: node.x + dragOffset.dx, y: node.y + dragOffset.dy }
        : node,
    ]),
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
  const ready = doc.nodes.length > 0;

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      <div
        ref={containerRef}
        className={cn(
          "relative h-full min-h-0 w-full flex-1 touch-none overflow-hidden bg-muted/20",
          connectingFrom !== null ? "cursor-crosshair" : "cursor-grab",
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
          className="absolute left-0 top-0"
          style={{
            transformOrigin: "0 0",
            transform: `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`,
          }}
        >
          {ready ? (
            <svg
              className="pointer-events-none absolute overflow-visible"
              style={{
                left: svgLeft,
                top: svgTop,
                width: svgWidth,
                height: svgHeight,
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
            const isSelected = node.id === selectedNodeId;
            const isEditing = node.id === editingNodeId;
            return (
              <div
                key={node.id}
                className="group absolute"
                style={nodeStyle(viewNode)}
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
                aria-pressed={isSelected}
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

                {isSelected ? (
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
                    className="absolute inset-1 resize-none rounded-lg border border-primary bg-card px-2 py-1 text-center text-[13px] text-foreground outline-none"
                  />
                ) : (
                  <div
                    className={cn(
                      "pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden text-center text-[13px] font-medium leading-tight text-foreground",
                      node.kind === "decision" ? "px-8" : "px-3",
                    )}
                  >
                    <span className="line-clamp-4 whitespace-pre-wrap break-words">
                      {node.text}
                    </span>
                  </div>
                )}

                {isSelected && !isEditing ? (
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

                {!isEditing && (isSelected || hoveredNodeId === node.id) ? (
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
                          onSelectNode(node.id);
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
        </div>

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
        </div>

        {connectingFrom !== null ? (
          <div className="pointer-events-none absolute left-1/2 top-3 z-40 -translate-x-1/2 rounded-full border border-primary/40 bg-primary/10 px-3 py-1 text-xs text-primary">
            Выберите блок, с которым нужно соединиться · Esc — отмена
          </div>
        ) : null}

        <div className="pointer-events-none absolute bottom-3 right-3 z-30 hidden text-[11px] text-muted-foreground sm:block">
          Двойной клик — текст · Del — удалить · Alt — без сетки
        </div>
      </div>
    </div>
  );
}
