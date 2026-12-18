import { describe, expect, it } from "vitest";
import { createDefaultDiagram } from "../src/graph.ts";
import type { DiagramDocument, DiagramNode } from "../src/types.ts";
import {
  MINIMAP_HEIGHT,
  MINIMAP_WIDTH,
  computeMinimapView,
  minimapToWorld,
} from "../src/ui/Minimap.tsx";

function node(id: string, x: number, y: number, width = 160, height = 60): DiagramNode {
  return {
    id,
    text: id,
    kind: "process",
    color: "default",
    x,
    y,
    width,
    height,
    manualPosition: false,
    linkedTarget: null,
  };
}

function doc(): DiagramDocument {
  return {
    ...createDefaultDiagram("Мини-карта", "diag_minimap"),
    nodes: [node("a", 0, 0), node("b", 400, 260)],
    frames: [
      {
        id: "frame_1",
        title: "Зона",
        color: "blue",
        x: -200,
        y: -120,
        width: 900,
        height: 600,
      },
    ],
  };
}

const viewport = { scale: 1, tx: 0, ty: 0 };
const container = { width: 800, height: 600 };

describe("computeMinimapView", () => {
  it("keeps every frame, block and the viewport in bounds", () => {
    const { bounds, view } = computeMinimapView(doc(), viewport, container);
    expect(view).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    expect(bounds.x).toBeLessThanOrEqual(-200);
    expect(bounds.y).toBeLessThanOrEqual(-120);
    expect(bounds.x + bounds.width).toBeGreaterThanOrEqual(800);
    expect(bounds.y + bounds.height).toBeGreaterThanOrEqual(600);
  });

  it("maps the drawing into the minimap with a uniform, padded scale", () => {
    const { transform, bounds } = computeMinimapView(
      doc(),
      viewport,
      container,
    );
    expect(transform.scale).toBeGreaterThan(0);
    // The whole drawing fits: padding is left on both axes.
    expect(bounds.width * transform.scale).toBeLessThanOrEqual(MINIMAP_WIDTH);
    expect(bounds.height * transform.scale).toBeLessThanOrEqual(
      MINIMAP_HEIGHT,
    );
    // Centered: equal margins on the axis that does not fill the box.
    const drawnWidth = bounds.width * transform.scale;
    const drawnHeight = bounds.height * transform.scale;
    const leftMargin =
      bounds.x * transform.scale + transform.offsetX;
    const rightMargin =
      MINIMAP_WIDTH -
      (bounds.x * transform.scale + transform.offsetX + drawnWidth);
    expect(Math.abs(leftMargin - rightMargin)).toBeLessThan(0.001);
    expect(drawnHeight).toBeLessThanOrEqual(MINIMAP_HEIGHT);
  });

  it("follows the live viewport rectangle", () => {
    const panned = computeMinimapView(
      doc(),
      { scale: 2, tx: -1000, ty: -600 },
      container,
    );
    expect(panned.view).toEqual({ x: 500, y: 300, width: 400, height: 300 });
    const zoomed = computeMinimapView(
      doc(),
      { scale: 0.5, tx: 0, ty: 0 },
      container,
    );
    expect(zoomed.view.width).toBe(1600);
    expect(zoomed.view.height).toBe(1200);
  });

  it("stays finite for an empty document and an unmeasured canvas", () => {
    const empty = { ...doc(), nodes: [], frames: [] };
    const { transform, bounds } = computeMinimapView(empty, viewport, {
      width: 0,
      height: 0,
    });
    expect(Number.isFinite(transform.scale)).toBe(true);
    expect(transform.scale).toBeGreaterThan(0);
    expect(Number.isFinite(transform.offsetX)).toBe(true);
    expect(Number.isFinite(transform.offsetY)).toBe(true);
    expect(bounds.width).toBeGreaterThan(0);
    expect(bounds.height).toBeGreaterThan(0);
  });

  it("never emits NaN or Infinity for broken input", () => {
    const { transform, view } = computeMinimapView(
      doc(),
      {
        scale: Number.NaN,
        tx: Number.POSITIVE_INFINITY,
        ty: Number.NEGATIVE_INFINITY,
      },
      { width: Number.NaN, height: Number.POSITIVE_INFINITY },
    );
    for (const value of [
      transform.scale,
      transform.offsetX,
      transform.offsetY,
      view.x,
      view.y,
      view.width,
      view.height,
    ]) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });

  it("ignores a zero or negative viewport scale", () => {
    const { transform } = computeMinimapView(doc(), { scale: 0, tx: 0, ty: 0 }, container);
    expect(transform.scale).toBeGreaterThan(0);
    expect(Number.isFinite(transform.offsetY)).toBe(true);
  });
});

describe("minimapToWorld", () => {
  it("inverts the world → minimap mapping", () => {
    const { transform } = computeMinimapView(doc(), viewport, container);
    const world = { x: 120, y: -40 };
    const mx = world.x * transform.scale + transform.offsetX;
    const my = world.y * transform.scale + transform.offsetY;
    const back = minimapToWorld(transform, mx, my);
    expect(back.x).toBeCloseTo(world.x, 6);
    expect(back.y).toBeCloseTo(world.y, 6);
  });

  it("survives a degenerate scale", () => {
    expect(
      minimapToWorld({ scale: 0, offsetX: 0, offsetY: 0 }, 10, 20),
    ).toEqual({ x: 10, y: 20 });
  });

  it("guards non-finite transform and pointer input", () => {
    expect(
      minimapToWorld(
        {
          scale: Number.NaN,
          offsetX: Number.NaN,
          offsetY: Number.POSITIVE_INFINITY,
        },
        Number.NaN,
        5,
      ),
    ).toEqual({ x: 0, y: 5 });
    for (const value of Object.values(
      minimapToWorld(
        { scale: Number.POSITIVE_INFINITY, offsetX: 1, offsetY: 2 },
        Number.NEGATIVE_INFINITY,
        Number.NaN,
      ),
    )) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });
});
