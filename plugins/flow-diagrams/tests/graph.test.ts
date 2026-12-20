import { describe, expect, it } from "vitest";
import {
  GAP_X,
  GAP_Y,
  LINK_BADGE_EXTRA_HEIGHT,
  MAX_AUTO_HEIGHT,
  MAX_COORD,
  DEFAULT_FRAME_HEIGHT,
  DEFAULT_FRAME_WIDTH,
  GRID_SIZE,
  MAX_EDGES,
  MAX_FRAME_SIZE,
  MAX_FRAMES,
  MAX_NODES,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH,
  NODE_SIZES,
  SPACING_GAPS,
  computeNodeHeight,
  gapsFor,
  setDiagramSpacing,
  addChildNode,
  addFrame,
  addFreeNode,
  assertValidDiagramGraph,
  autoLayout,
  connectNodes,
  createDefaultDiagram,
  deleteEdge,
  deleteFrame,
  deleteNode,
  deleteNodes,
  diagramGraphIssues,
  duplicateNodes,
  findNode,
  isNodeInsideFrame,
  moveFrameWithNodes,
  moveNode,
  moveNodes,
  newDiagramId,
  nodesInsideFrame,
  pasteClipboard,
  resizeFrame,
  updateEdge,
  updateFrame,
  updateNode,
  updateNodes,
} from "../src/graph.ts";
import type {
  DiagramDocument,
  DiagramNode,
  DiagramSpacing,
} from "../src/types.ts";

function rootOf(doc: DiagramDocument): DiagramNode {
  const root = doc.nodes[0];
  if (root === undefined) throw new Error("diagram has no root");
  return root;
}

function addChild(
  doc: DiagramDocument,
  parentId: string,
): { doc: DiagramDocument; node: DiagramNode } {
  const result = addChildNode(doc, parentId);
  if (result === null) throw new Error(`missing parent ${parentId}`);
  return { doc: result.doc, node: findNode(result.doc, result.nodeId) ?? (null as never) };
}

function childrenOf(doc: DiagramDocument, parentId: string): DiagramNode[] {
  return doc.edges
    .filter((edge) => edge.from === parentId)
    .map((edge) => findNode(doc, edge.to))
    .filter((node): node is DiagramNode => node !== undefined);
}

function centerX(node: DiagramNode): number {
  return node.x + node.width / 2;
}

function centerY(node: DiagramNode): number {
  return node.y + node.height / 2;
}

describe("createDefaultDiagram", () => {
  it("creates one root block and no edges", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    expect(doc.id).toBe("diag_1");
    expect(doc.title).toBe("Схема");
    expect(doc.direction).toBe("TB");
    expect(doc.nodes).toHaveLength(1);
    expect(doc.edges).toHaveLength(0);
    expect(rootOf(doc).kind).toBe("terminal");
  });
});

describe("addChildNode", () => {
  it("places the first child directly below the parent in TB", () => {
    const doc = createDefaultDiagram("TB", "diag_tb");
    const root = rootOf(doc);
    const { node: child } = addChild(doc, root.id);
    expect(centerX(child)).toBeCloseTo(centerX(root));
    expect(child.y).toBe(root.y + root.height + 72);
  });

  it("places the first child directly right of the parent in LR", () => {
    const doc = { ...createDefaultDiagram("LR", "diag_lr"), direction: "LR" as const };
    const root = rootOf(doc);
    const { node: child } = addChild(doc, root.id);
    expect(centerY(child)).toBeCloseTo(centerY(root));
    expect(child.x).toBe(root.x + root.width + GAP_X);
  });

  it("keeps the parent selected state usable: two `+` clicks branch symmetrically", () => {
    const doc = createDefaultDiagram("Ветки", "diag_branches");
    const root = rootOf(doc);
    const first = addChild(doc, root.id);
    const second = addChild(first.doc, root.id);
    const children = childrenOf(second.doc, root.id);
    expect(children).toHaveLength(2);
    const [left, right] = children as [DiagramNode, DiagramNode];
    expect(centerX(left)).toBeLessThan(centerX(root));
    expect(centerX(right)).toBeGreaterThan(centerX(root));
    expect(centerX(root) - centerX(left)).toBeCloseTo(centerX(right) - centerX(root));
    expect(left.y).toBe(right.y);
  });

  it("centers parallel branches vertically in LR", () => {
    const doc = { ...createDefaultDiagram("LR ветки", "diag_lr2"), direction: "LR" as const };
    const root = rootOf(doc);
    const second = addChild(addChild(doc, root.id).doc, root.id);
    const children = childrenOf(second.doc, root.id);
    expect(children).toHaveLength(2);
    const [top, bottom] = children as [DiagramNode, DiagramNode];
    expect(centerY(top)).toBeLessThan(centerY(root));
    expect(centerY(bottom)).toBeGreaterThan(centerY(root));
    expect(centerY(root) - centerY(top)).toBeCloseTo(centerY(bottom) - centerY(root));
    expect(top.x).toBe(bottom.x);
  });

  it("spaces three branches evenly", () => {
    const doc = createDefaultDiagram("Три", "diag_three");
    const root = rootOf(doc);
    const second = addChild(addChild(doc, root.id).doc, root.id);
    const third = addChild(second.doc, root.id);
    const centers = childrenOf(third.doc, root.id)
      .map(centerX)
      .sort((a, b) => a - b);
    expect(centers).toHaveLength(3);
    const [a, b, c] = centers as [number, number, number];
    expect(b - a).toBeCloseTo(c - b);
    expect((a + c) / 2).toBeCloseTo(centerX(root));
  });

  it("moves an auto-positioned subtree together with its parent", () => {
    const doc = createDefaultDiagram("Поддерево", "diag_subtree");
    const root = rootOf(doc);
    const first = addChild(doc, root.id);
    const grandchild = addChild(first.doc, first.node.id);
    const grandchildBefore = findNode(grandchild.doc, grandchild.node.id) as DiagramNode;
    const beforeX = grandchildBefore.x;
    const second = addChild(grandchild.doc, root.id);
    const childAfter = findNode(second.doc, first.node.id) as DiagramNode;
    const grandchildAfter = findNode(second.doc, grandchild.node.id) as DiagramNode;
    const delta = childAfter.x - first.node.x;
    expect(delta).not.toBe(0);
    expect(grandchildAfter.x).toBeCloseTo(beforeX + delta);
  });

  it("never moves a manually dragged sibling", () => {
    const doc = createDefaultDiagram("Ручной", "diag_manual");
    const root = rootOf(doc);
    const first = addChild(doc, root.id);
    const dragged = moveNode(first.doc, first.node.id, 900, 420, false);
    const draggedNode = findNode(dragged, first.node.id) as DiagramNode;
    const second = addChild(dragged, root.id);
    const afterDragged = findNode(second.doc, first.node.id) as DiagramNode;
    expect(afterDragged.x).toBe(draggedNode.x);
    expect(afterDragged.y).toBe(draggedNode.y);
    expect(afterDragged.manualPosition).toBe(true);
  });

  it("returns null for an unknown parent", () => {
    expect(addChildNode(createDefaultDiagram(), "missing")).toBeNull();
  });
});

describe("connectNodes", () => {
  it("merges two parallel branches into a join block", () => {
    const doc = createDefaultDiagram("Слияние", "diag_join");
    const root = rootOf(doc);
    const a = addChild(doc, root.id);
    const b = addChild(a.doc, root.id);
    const join = addChild(b.doc, a.node.id);
    const connected = connectNodes(join.doc, b.node.id, join.node.id, "да");
    expect(connected.edgeId).not.toBeNull();
    const edges = connected.doc.edges.filter((edge) => edge.to === join.node.id);
    expect(edges).toHaveLength(2);
    expect(edges.some((edge) => edge.label === "да")).toBe(true);
  });

  it("rejects self-loops, duplicates and unknown ids", () => {
    const doc = createDefaultDiagram("Защита", "diag_guards");
    const root = rootOf(doc);
    const child = addChild(doc, root.id);
    expect(connectNodes(child.doc, root.id, root.id).edgeId).toBeNull();
    const connected = connectNodes(child.doc, child.node.id, root.id);
    expect(connected.edgeId).not.toBeNull();
    expect(connectNodes(connected.doc, child.node.id, root.id).edgeId).toBeNull();
    expect(connectNodes(connected.doc, root.id, "missing").edgeId).toBeNull();
  });
});

describe("mutations", () => {
  it("deletes incident edges with the node", () => {
    const doc = createDefaultDiagram("Удаление", "diag_delete");
    const root = rootOf(doc);
    const child = addChild(doc, root.id);
    const pruned = deleteNode(child.doc, child.node.id);
    expect(findNode(pruned, child.node.id)).toBeUndefined();
    expect(pruned.edges).toHaveLength(0);
  });

  it("updates node shape and label", () => {
    const doc = createDefaultDiagram("Форма", "diag_shape");
    const root = rootOf(doc);
    const updated = updateNode(doc, root.id, { text: "Решение", kind: "decision" });
    const node = findNode(updated, root.id) as DiagramNode;
    expect(node.text).toBe("Решение");
    expect(node.kind).toBe("decision");
    expect(node.height).toBeGreaterThan(root.height);
  });

  it("updates and clears edge labels", () => {
    const doc = createDefaultDiagram("Связь", "diag_edge");
    const root = rootOf(doc);
    const child = addChild(doc, root.id);
    const edgeId = child.doc.edges[0]?.id as string;
    expect(updateEdge(child.doc, edgeId, { label: "Да" }).edges[0]?.label).toBe("Да");
    expect(updateEdge(child.doc, edgeId, { label: null }).edges[0]?.label).toBeNull();
    expect(deleteEdge(child.doc, edgeId).edges).toHaveLength(0);
  });

  it("snaps dragged positions to the grid", () => {
    const doc = createDefaultDiagram("Сетка", "diag_grid");
    const root = rootOf(doc);
    const moved = moveNode(doc, root.id, 17, 31, true);
    const node = findNode(moved, root.id) as DiagramNode;
    expect(node.x % 12).toBe(0);
    expect(node.y % 12).toBe(0);
    expect(node.manualPosition).toBe(true);
  });
});

describe("autoLayout", () => {
  it("layers a DAG and clears manual positions", () => {
    const doc = createDefaultDiagram("DAG", "diag_dag");
    const root = rootOf(doc);
    const first = addChild(doc, root.id);
    const second = addChild(first.doc, root.id);
    const grandchild = addChild(second.doc, first.node.id);
    const moved = moveNode(
      grandchild.doc,
      grandchild.node.id,
      500,
      800,
      false,
    );
    const laid = autoLayout(moved);
    const rootAfter = findNode(laid, root.id) as DiagramNode;
    const firstAfter = findNode(laid, first.node.id) as DiagramNode;
    const secondAfter = findNode(laid, second.node.id) as DiagramNode;
    const grandchildAfter = findNode(laid, grandchild.node.id) as DiagramNode;
    expect(laid.nodes.every((node) => !node.manualPosition)).toBe(true);
    expect(firstAfter.y).toBeGreaterThan(rootAfter.y);
    expect(secondAfter.y).toBe(firstAfter.y);
    expect(grandchildAfter.y).toBeGreaterThan(firstAfter.y);
  });

  it("terminates on cycles and keeps every coordinate finite", () => {
    const doc = createDefaultDiagram("Цикл", "diag_cycle");
    const root = rootOf(doc);
    const child = addChild(doc, root.id);
    const looped = connectNodes(child.doc, child.node.id, root.id).doc;
    const laid = autoLayout(looped);
    expect(laid.nodes).toHaveLength(looped.nodes.length);
    for (const node of laid.nodes) {
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
    }
  });

  it("lays out disconnected components without overlapping", () => {
    const free = addFreeNode(addFreeNode(createDefaultDiagram("Компоненты", "diag_parts")).doc).doc;
    const laid = autoLayout(free);
    const positions = laid.nodes.map((node) => `${node.x}:${node.y}`);
    expect(new Set(positions).size).toBe(laid.nodes.length);
    expect(laid.nodes.every((node) => !node.manualPosition)).toBe(true);
  });
});

function rectsOverlapTest(a: DiagramNode, b: DiagramNode): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

describe("sibling re-centering keeps shared joins and the parent stable", () => {
  it("shifts a merge node reachable from two branches exactly once", () => {
    const doc = createDefaultDiagram("Слияние", "diag_merge_shift");
    const root = rootOf(doc);
    const first = addChild(doc, root.id);
    const second = addChild(first.doc, root.id);
    const join = addChild(second.doc, first.node.id);
    const merged = connectNodes(join.doc, second.node.id, join.node.id).doc;
    const before = findNode(merged, join.node.id) as DiagramNode;
    const firstBefore = findNode(merged, first.node.id) as DiagramNode;

    const third = addChild(merged, root.id);
    const firstAfter = findNode(third.doc, first.node.id) as DiagramNode;
    const joinAfter = findNode(third.doc, join.node.id) as DiagramNode;

    const firstDelta = firstAfter.x - firstBefore.x;
    expect(firstDelta).not.toBe(0);
    // A second shift through the other branch would double this delta.
    expect(joinAfter.x - before.x).toBeCloseTo(firstDelta);
  });

  it("never shifts the parent when a branch loops back to it", () => {
    const doc = createDefaultDiagram("Цикл", "diag_parent_cycle");
    const root = rootOf(doc);
    const first = addChild(doc, root.id);
    const looped = connectNodes(first.doc, first.node.id, root.id).doc;
    const rootBefore = findNode(looped, root.id) as DiagramNode;

    const second = addChild(looped, root.id);
    const rootAfter = findNode(second.doc, root.id) as DiagramNode;
    expect(rootAfter.x).toBe(rootBefore.x);
    expect(rootAfter.y).toBe(rootBefore.y);

    const children = childrenOf(second.doc, root.id);
    expect(children).toHaveLength(2);
    expect(
      rectsOverlapTest(children[0] as DiagramNode, children[1] as DiagramNode),
    ).toBe(false);
  });
});

describe("autoLayout longest paths and canonical sizes", () => {
  it("puts a join below every parent on an asymmetric DAG", () => {
    const doc = createDefaultDiagram("DAG", "diag_longest");
    const root = rootOf(doc);
    const a = addChild(doc, root.id);
    const b = addChild(a.doc, a.node.id);
    const join = addChild(b.doc, b.node.id);
    const diamond = connectNodes(join.doc, root.id, join.node.id).doc;
    const laid = autoLayout(diamond);
    const rootAfter = findNode(laid, root.id) as DiagramNode;
    const aAfter = findNode(laid, a.node.id) as DiagramNode;
    const bAfter = findNode(laid, b.node.id) as DiagramNode;
    const joinAfter = findNode(laid, join.node.id) as DiagramNode;
    expect(aAfter.y).toBeGreaterThan(rootAfter.y);
    expect(bAfter.y).toBeGreaterThan(aAfter.y);
    expect(joinAfter.y).toBeGreaterThan(bAfter.y);
  });

  it("normalizes imported sizes before measuring rows and never overlaps", () => {
    const doc = createDefaultDiagram("Размеры", "diag_sizes");
    const oversized = updateNode(doc, rootOf(doc).id, {
      width: 600,
      height: 300,
    });
    const child = addChild(oversized, rootOf(oversized).id);
    const laid = autoLayout(child.doc);
    for (const node of laid.nodes) {
      expect(node.width).toBe(NODE_SIZES[node.kind].width);
      expect(node.height).toBe(NODE_SIZES[node.kind].height);
    }
    for (const a of laid.nodes) {
      for (const b of laid.nodes) {
        if (a.id === b.id) continue;
        expect(rectsOverlapTest(a, b)).toBe(false);
      }
    }
    expect(laid.nodes[0]?.y).toBe(0);
    expect(laid.nodes[1]?.y).toBe(NODE_SIZES.terminal.height + GAP_Y);
  });
});

describe("updateNode keeps the visual center", () => {
  it("grows a block around its center when its kind changes", () => {
    const doc = createDefaultDiagram("Центр", "diag_center");
    const root = rootOf(doc);
    const centerX = root.x + root.width / 2;
    const centerY = root.y + root.height / 2;
    const updated = updateNode(doc, root.id, { kind: "decision" });
    const node = findNode(updated, root.id) as DiagramNode;
    expect(node.x + node.width / 2).toBeCloseTo(centerX);
    expect(node.y + node.height / 2).toBeCloseTo(centerY);
    expect(node.width).toBe(NODE_SIZES.decision.width);
    expect(node.height).toBe(NODE_SIZES.decision.height);
  });

  it("applies explicit width/height from the patch", () => {
    const doc = createDefaultDiagram("Патч", "diag_patch_size");
    const root = rootOf(doc);
    const updated = updateNode(doc, root.id, { width: 240, height: 100 });
    const node = findNode(updated, root.id) as DiagramNode;
    expect(node.width).toBe(240);
    expect(node.height).toBe(100);
  });
});

describe("graph validation", () => {
  it("reports duplicate ids, self-loops and duplicate edges", () => {
    const doc = createDefaultDiagram("Проверка", "diag_validation");
    const root = rootOf(doc);
    const broken: DiagramDocument = {
      ...doc,
      nodes: [...doc.nodes, { ...root }],
      edges: [
        { id: "e1", from: root.id, to: root.id, label: null },
        { id: "e1", from: root.id, to: root.id, label: null },
      ],
    };
    const issues = diagramGraphIssues(broken);
    expect(issues.some((issue) => /id блока/u.test(issue))).toBe(true);
    expect(issues.some((issue) => /самим собой/u.test(issue))).toBe(true);
    expect(issues.some((issue) => /id связи/u.test(issue))).toBe(true);
    expect(() => assertValidDiagramGraph(broken)).toThrow(/Некорректная диаграмма/u);
    expect(() => assertValidDiagramGraph(doc)).not.toThrow();
  });

  it("generates unique document ids for imports", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newDiagramId()));
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(80);
      expect(id.startsWith("diag_")).toBe(true);
    }
  });
});

describe("autoLayout cycle roots", () => {
  it("uses the real start instead of the first array element", () => {
    const plain = (
      id: string,
      x: number,
      y: number,
    ): DiagramNode => ({
      id,
      text: id,
      kind: "process",
      color: "default",
      x,
      y,
      width: 184,
      height: 64,
      manualPosition: false,
      linkedTarget: null,
    });
    // Deliberately ordered b, start, a: the DFS must seed `start` first.
    const doc: DiagramDocument = {
      id: "diag_cycle_roots",
      title: "Цикл",
      direction: "TB",
      nodes: [plain("b", 0, 0), plain("start", 0, 0), plain("a", 0, 0)],
      edges: [
        { id: "e1", from: "start", to: "a", label: null },
        { id: "e2", from: "a", to: "b", label: null },
        { id: "e3", from: "b", to: "a", label: null },
      ],
      folderId: null,
      notes: "",
      spacing: "normal",
      frames: [],
      createdAt: 1,
      updatedAt: 2,
    };
    const laid = autoLayout(doc);
    const y = (id: string) =>
      (laid.nodes.find((node) => node.id === id) as DiagramNode).y;
    expect(y("start")).toBeLessThan(y("a"));
    expect(y("a")).toBeLessThan(y("b"));
  });
});

describe("block spacing", () => {
  const cases: Array<[DiagramSpacing, number, number]> = [
    ["compact", 28, 36],
    ["normal", 56, 72],
    ["relaxed", 84, 104],
  ];

  function withSpacing(
    spacing: DiagramSpacing,
    direction: "TB" | "LR" = "TB",
  ): DiagramDocument {
    return { ...createDefaultDiagram("Схема", "diag_1"), direction, spacing };
  }

  it("maps every spacing to exact gaps and keeps the historical default", () => {
    expect(SPACING_GAPS).toEqual({
      compact: { gapX: 28, gapY: 36 },
      normal: { gapX: GAP_X, gapY: GAP_Y },
      relaxed: { gapX: 84, gapY: 104 },
    });
    expect(gapsFor()).toEqual({ gapX: 56, gapY: 72 });
    expect(gapsFor(undefined)).toEqual({ gapX: 56, gapY: 72 });
  });

  it("places the first child with the spacing gaps in both directions", () => {
    for (const [spacing, gapX, gapY] of cases) {
      const tbDoc = withSpacing(spacing, "TB");
      const root = rootOf(tbDoc);
      const down = addChild(tbDoc, root.id);
      expect(down.node.y).toBe(root.y + root.height + gapY);
      expect(down.node.x).toBe(root.x + root.width / 2 - down.node.width / 2);

      const lrDoc = withSpacing(spacing, "LR");
      const leftRoot = rootOf(lrDoc);
      const right = addChild(lrDoc, leftRoot.id);
      expect(right.node.x).toBe(leftRoot.x + leftRoot.width + gapX);
      expect(right.node.y).toBe(
        leftRoot.y + leftRoot.height / 2 - right.node.height / 2,
      );
    }
  });

  it("spaces parallel siblings by gapX (TB) and gapY (LR)", () => {
    for (const [spacing, gapX, gapY] of cases) {
      const tbDoc = withSpacing(spacing, "TB");
      const tbRoot = rootOf(tbDoc);
      const first = addChild(tbDoc, tbRoot.id);
      const second = addChild(first.doc, tbRoot.id);
      const siblings = childrenOf(second.doc, tbRoot.id);
      expect(siblings).toHaveLength(2);
      const left = siblings[0] as DiagramNode;
      const right = siblings[1] as DiagramNode;
      expect(right.x - (left.x + left.width)).toBe(gapX);

      const lrDoc = withSpacing(spacing, "LR");
      const lrRoot = rootOf(lrDoc);
      const lrFirst = addChild(lrDoc, lrRoot.id);
      const lrSecond = addChild(lrFirst.doc, lrRoot.id);
      const lrSiblings = childrenOf(lrSecond.doc, lrRoot.id);
      const top = lrSiblings[0] as DiagramNode;
      const bottom = lrSiblings[1] as DiagramNode;
      expect(bottom.y - (top.y + top.height)).toBe(gapY);
    }
  });

  it("lays out layers with the spacing gaps in both directions", () => {
    for (const [spacing, gapX, gapY] of cases) {
      const tbDoc = withSpacing(spacing, "TB");
      const tbRoot = rootOf(tbDoc);
      const tb = addChild(tbDoc, tbRoot.id);
      const tbLaid = autoLayout({ ...tb.doc, nodes: [...tb.doc.nodes].reverse() });
      const tbParent = tbLaid.nodes.find((node) => node.id === tbRoot.id);
      const tbChild = tbLaid.nodes.find((node) => node.id === tb.node.id);
      expect(tbChild!.y - (tbParent!.y + tbParent!.height)).toBe(gapY);

      const lrDoc = withSpacing(spacing, "LR");
      const lrRoot = rootOf(lrDoc);
      const lr = addChild(lrDoc, lrRoot.id);
      const lrLaid = autoLayout(lr.doc);
      const lrParent = lrLaid.nodes.find((node) => node.id === lrRoot.id);
      const lrChild = lrLaid.nodes.find((node) => node.id === lr.node.id);
      expect(lrChild!.x - (lrParent!.x + lrParent!.width)).toBe(gapX);
    }
  });

  it("adds a free block below the document with the spacing gapY", () => {
    for (const [spacing, , gapY] of cases) {
      const doc = withSpacing(spacing, "TB");
      const bounds = {
        maxY: rootOf(doc).y + rootOf(doc).height,
      };
      const { doc: next } = addFreeNode(doc);
      const free = next.nodes[next.nodes.length - 1] as DiagramNode;
      expect(free.y).toBe(bounds.maxY + gapY);
    }
  });

  it("setDiagramSpacing stores density and re-runs layout in one step", () => {
    const doc = withSpacing("normal", "TB");
    const root = rootOf(doc);
    const added = addChild(doc, root.id);
    const normalChild = findNode(added.doc, added.node.id) as DiagramNode;

    const compact = setDiagramSpacing(added.doc, "compact");
    expect(compact.spacing).toBe("compact");
    const compactChild = findNode(compact, added.node.id) as DiagramNode;
    expect(compactChild.y).toBeLessThan(normalChild.y);
    expect(compactChild.y - (rootOf(compact).y + rootOf(compact).height)).toBe(36);

    const relaxed = setDiagramSpacing(compact, "relaxed");
    expect(relaxed.spacing).toBe("relaxed");
    const relaxedChild = findNode(relaxed, added.node.id) as DiagramNode;
    expect(relaxedChild.y - (rootOf(relaxed).y + rootOf(relaxed).height)).toBe(
      104,
    );

    // Same spacing is a no-op, so undo history never collects empty steps.
    expect(setDiagramSpacing(relaxed, "relaxed")).toBe(relaxed);
  });
});

describe("computeNodeHeight", () => {
  it("keeps the canonical height for one- and two-line labels", () => {
    for (const kind of ["process", "decision", "terminal", "note"] as const) {
      expect(computeNodeHeight(kind, "Коротко")).toBe(NODE_SIZES[kind].height);
      expect(computeNodeHeight(kind, "Две\nстроки")).toBe(
        NODE_SIZES[kind].height,
      );
    }
  });

  it("grows line by line and caps at MAX_AUTO_HEIGHT", () => {
    const six = Array.from({ length: 6 }, (_, index) => `Шаг ${index}`).join("\n");
    expect(computeNodeHeight("process", six)).toBe(24 + 6 * 18);

    const huge = Array.from({ length: 200 }, (_, index) => `Шаг ${index}`).join(
      "\n",
    );
    expect(computeNodeHeight("process", huge)).toBe(MAX_AUTO_HEIGHT);
  });

  it("wraps one very long line", () => {
    const long = "слово ".repeat(40).trim();
    expect(computeNodeHeight("process", long)).toBeGreaterThan(
      NODE_SIZES.process.height,
    );
  });

  it("reserves badge space only with an attached target", () => {
    const text = "Шаг 1\nШаг 2\nШаг 3";
    const plain = computeNodeHeight("process", text);
    expect(computeNodeHeight("process", text, undefined, true)).toBe(
      plain + LINK_BADGE_EXTRA_HEIGHT,
    );
  });

  it("wraps diamond text earlier than a wide block", () => {
    const text = "слово ".repeat(12).trim();
    expect(computeNodeHeight("decision", text)).toBeGreaterThan(
      computeNodeHeight("process", text),
    );
  });
});

describe("updateNode auto height", () => {
  const tallText = "Шаг 1\nШаг 2\nШаг 3\nШаг 4";

  it("grows downward and keeps the top edge", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    const root = rootOf(doc);
    const next = updateNode(doc, root.id, { text: tallText });
    const node = findNode(next, root.id) as DiagramNode;
    expect(node.y).toBe(root.y);
    expect(node.x).toBe(root.x);
    expect(node.height).toBe(
      computeNodeHeight("terminal", tallText, root.width, false),
    );
    expect(node.height).toBeGreaterThan(root.height);
  });

  it("keeps the visual center on a shape change without a text edit", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    const root = rootOf(doc);
    const next = updateNode(doc, root.id, { kind: "decision" });
    const node = findNode(next, root.id) as DiagramNode;
    expect(node.width).toBe(NODE_SIZES.decision.width);
    expect(node.x + node.width / 2).toBeCloseTo(root.x + root.width / 2);
    expect(node.y + node.height / 2).toBeCloseTo(root.y + root.height / 2);
  });

  it("honours an explicit height patch", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    const root = rootOf(doc);
    const next = updateNode(doc, root.id, {
      height: 200,
      text: "Коротко",
    });
    expect(findNode(next, root.id)?.height).toBe(200);
  });

  it("adds and removes badge room together with the link", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    const root = rootOf(doc);
    const plain = updateNode(doc, root.id, { text: tallText });
    const plainHeight = findNode(plain, root.id)?.height as number;
    const linked = updateNode(plain, root.id, {
      linkedTarget: { kind: "note", id: "note_1" },
    });
    expect(findNode(linked, root.id)?.height).toBe(
      plainHeight + LINK_BADGE_EXTRA_HEIGHT,
    );
    const cleared = updateNode(linked, root.id, { linkedTarget: null });
    expect(findNode(cleared, root.id)?.height).toBe(plainHeight);
  });
});

describe("autoLayout keeps tall blocks", () => {
  it("never crushes multiline text back to the canonical height", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    const root = rootOf(doc);
    const text = "Очень длинный текст ".repeat(10).trim();
    const grown = updateNode(doc, root.id, { text });
    const laid = autoLayout(grown);
    const node = findNode(laid, root.id) as DiagramNode;
    expect(node.width).toBe(NODE_SIZES.terminal.width);
    expect(node.height).toBe(
      computeNodeHeight("terminal", text, NODE_SIZES.terminal.width, false),
    );
    expect(node.height).toBeGreaterThan(NODE_SIZES.terminal.height);
  });
});

function twoBranches(): {
  doc: DiagramDocument;
  rootId: string;
  aId: string;
  bId: string;
} {
  const doc = createDefaultDiagram("Схема", "diag_1");
  const root = rootOf(doc);
  const first = addChild(doc, root.id);
  const second = addChild(first.doc, root.id);
  return {
    doc: second.doc,
    rootId: root.id,
    aId: first.node.id,
    bId: second.node.id,
  };
}

describe("multi-selection graph operations", () => {
  it("moves several blocks in one update and snaps the grid", () => {
    const { doc, aId, bId } = twoBranches();
    const a = findNode(doc, aId) as DiagramNode;
    const b = findNode(doc, bId) as DiagramNode;
    const next = moveNodes(doc, [
      { id: aId, x: a.x + 10, y: a.y + 4 },
      { id: bId, x: b.x + 10, y: b.y + 4 },
    ]);
    const movedA = findNode(next, aId) as DiagramNode;
    const movedB = findNode(next, bId) as DiagramNode;
    expect(Math.abs(movedA.x % 12)).toBe(0);
    expect(Math.abs(movedA.y % 12)).toBe(0);
    expect(movedA.manualPosition).toBe(true);
    // The relative geometry survives because both moved by the same delta.
    expect(movedA.x - movedB.x).toBeCloseTo(a.x - b.x);
  });

  it("keeps the document identity when nothing changes", () => {
    const { doc } = twoBranches();
    expect(moveNodes(doc, [])).toBe(doc);
    expect(updateNodes(doc, [], { color: "red" })).toBe(doc);
    expect(deleteNodes(doc, [])).toBe(doc);
  });

  it("recolors and reshapes a whole selection", () => {
    const { doc, aId, bId } = twoBranches();
    const recolored = updateNodes(doc, [aId, bId], { color: "red" });
    expect(findNode(recolored, aId)?.color).toBe("red");
    expect(findNode(recolored, bId)?.color).toBe("red");

    const reshaped = updateNodes(doc, [aId, bId], { kind: "decision" });
    const node = findNode(reshaped, aId) as DiagramNode;
    expect(node.kind).toBe("decision");
    expect(node.width).toBe(NODE_SIZES.decision.width);
    expect(findNode(reshaped, bId)?.kind).toBe("decision");
  });

  it("deletes several blocks and every incident edge", () => {
    const { doc, rootId, aId, bId } = twoBranches();
    const next = deleteNodes(doc, [aId, rootId]);
    expect(next.nodes.map((node) => node.id)).toEqual([bId]);
    expect(next.edges).toEqual([]);
  });

  it("duplicates internal edges but never external ones", () => {
    const { doc, rootId, aId, bId } = twoBranches();
    const chained = connectNodes(doc, aId, bId).doc;
    const result = duplicateNodes(chained, [aId, bId]);
    expect(result.nodeIds).toHaveLength(2);
    expect(result.nodeIds).not.toContain(aId);

    const [copyA, copyB] = result.nodeIds as [string, string];
    const copyNodeA = findNode(result.doc, copyA) as DiagramNode;
    const sourceA = findNode(chained, aId) as DiagramNode;
    expect(copyNodeA.x).toBe(sourceA.x + 36);
    expect(copyNodeA.y).toBe(sourceA.y + 36);
    expect(copyNodeA.manualPosition).toBe(true);

    // Only the a -> b edge is fully inside the selection.
    const cloned = result.doc.edges.filter(
      (edge) => edge.from === copyA && edge.to === copyB,
    );
    expect(cloned).toHaveLength(1);
    expect(
      result.doc.edges.some((edge) => edge.from === rootId && edge.to === copyA),
    ).toBe(false);
    expect(result.doc.edges).toHaveLength(chained.edges.length + 1);
  });

  it("pastes a clipboard with dangling endpoints safely", () => {
    const { doc, rootId, aId, bId } = twoBranches();
    const source = connectNodes(doc, aId, bId).doc;
    const clipboard = {
      nodes: [aId, bId].map((id) => ({ ...(findNode(source, id) as DiagramNode) })),
      edges: [
        { id: "e_internal", from: aId, to: bId, label: null },
        { id: "e_external", from: aId, to: rootId, label: null },
      ],
    };
    const result = pasteClipboard(source, clipboard, { dx: 0, dy: 0 });
    expect(result.nodeIds).toHaveLength(2);
    const [copyA, copyB] = result.nodeIds as [string, string];
    const created = result.doc.edges.filter(
      (edge) => result.nodeIds.includes(edge.from) && result.nodeIds.includes(edge.to),
    );
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ from: copyA, to: copyB });
    // Nothing points at the original tree.
    expect(
      result.doc.edges.some(
        (edge) => edge.to === rootId && result.nodeIds.includes(edge.from),
      ),
    ).toBe(false);
  });
});

describe("auto height for new blocks", () => {
  it("grows a child block created with long text", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    const root = rootOf(doc);
    const text = "Строка один\nСтрока два\nСтрока три\nСтрока четыре";
    const result = addChildNode(doc, root.id, { text });
    expect(result).not.toBeNull();
    const child = findNode(result!.doc, result!.nodeId) as DiagramNode;
    expect(child.height).toBe(
      computeNodeHeight("process", text, NODE_SIZES.process.width, false),
    );
    expect(child.height).toBeGreaterThan(NODE_SIZES.process.height);
  });

  it("grows a free block created with long text", () => {
    const doc = createDefaultDiagram("Схема", "diag_1");
    const text = "Строка один\nСтрока два\nСтрока три\nСтрока четыре";
    const result = addFreeNode(doc, { text });
    const created = findNode(result.doc, result.nodeId) as DiagramNode;
    expect(created.height).toBe(
      computeNodeHeight("process", text, NODE_SIZES.process.width, false),
    );
  });
});

describe("schema limits and coordinate clamps", () => {
  function padded(nodes: number, edges: number): DiagramDocument {
    const base = createDefaultDiagram("Схема", "diag_big");
    const template = rootOf(base);
    const extra: DiagramNode[] = Array.from(
      { length: Math.max(0, nodes - 1) },
      (_, index) => ({
        ...template,
        id: `node_extra_${index}`,
        x: index,
        y: index,
      }),
    );
    const edgeList = Array.from({ length: edges }, (_, index) => ({
      id: `edge_extra_${index}`,
      from: template.id,
      to: `node_extra_${index % Math.max(1, nodes - 1)}` as string,
      label: null,
    }));
    return { ...base, nodes: [...base.nodes, ...extra], edges: edgeList };
  }

  it("clamps non-finite and out-of-range moves", () => {
    const { doc, aId } = twoBranches();
    const moved = moveNodes(doc, [
      { id: aId, x: Number.POSITIVE_INFINITY, y: MAX_COORD * 10 },
    ]);
    const node = findNode(moved, aId) as DiagramNode;
    expect(Number.isFinite(node.x)).toBe(true);
    expect(node.y).toBe(MAX_COORD);
  });

  it("never duplicates past MAX_NODES", () => {
    const doc = padded(MAX_NODES - 1, 0);
    const ids = doc.nodes.slice(0, 5).map((node) => node.id);
    const result = duplicateNodes(doc, ids);
    expect(result.nodeIds).toHaveLength(1);
    expect(result.doc.nodes).toHaveLength(MAX_NODES);
  });

  it("never pastes past MAX_NODES / MAX_EDGES", () => {
    const doc = padded(MAX_NODES - 2, MAX_EDGES - 1);
    const clipboard = {
      nodes: [doc.nodes[0] as DiagramNode, doc.nodes[1] as DiagramNode],
      edges: [
        {
          id: "clip_1",
          from: (doc.nodes[0] as DiagramNode).id,
          to: (doc.nodes[1] as DiagramNode).id,
          label: null,
        },
        {
          id: "clip_2",
          from: (doc.nodes[1] as DiagramNode).id,
          to: (doc.nodes[0] as DiagramNode).id,
          label: null,
        },
      ],
    };
    const result = pasteClipboard(doc, clipboard, { dx: 0, dy: 0 });
    expect(result.doc.nodes).toHaveLength(MAX_NODES);
    expect(result.doc.edges).toHaveLength(MAX_EDGES);
  });

  it("strips a self-referencing diagram link on paste", () => {
    const doc = createDefaultDiagram("Цель", "diag_target");
    const source = createDefaultDiagram("Источник", "diag_source");
    const node: DiagramNode = {
      ...(source.nodes[0] as DiagramNode),
      linkedTarget: { kind: "diagram", id: "diag_target" },
    };
    const other: DiagramNode = {
      ...node,
      id: "node_other",
      linkedTarget: { kind: "diagram", id: "diag_other" },
    };
    const result = pasteClipboard(
      doc,
      { nodes: [node, other], edges: [] },
      { dx: 0, dy: 0 },
    );
    const [first, second] = result.nodeIds as [string, string];
    expect(findNode(result.doc, first)?.linkedTarget).toBeNull();
    expect(findNode(result.doc, second)?.linkedTarget).toEqual({
      kind: "diagram",
      id: "diag_other",
    });
  });
});

describe("frames (zones)", () => {
  function frameDoc(): DiagramDocument {
    const base = createDefaultDiagram("Рамки", "diag_frames");
    const inside: DiagramNode = {
      id: "node_in",
      text: "Внутри",
      kind: "process",
      color: "default",
      x: 100,
      y: 100,
      width: 184,
      height: 64,
      manualPosition: false,
      linkedTarget: null,
    };
    const outside: DiagramNode = {
      ...inside,
      id: "node_out",
      x: 900,
      y: 900,
    };
    return { ...base, nodes: [inside, outside] };
  }

  it("adds a default frame next to existing content", () => {
    const doc = frameDoc();
    const result = addFrame(doc);
    expect(result.frameId).not.toBeNull();
    const frame = result.doc.frames[0];
    expect(frame).toBeDefined();
    expect(frame?.width).toBe(DEFAULT_FRAME_WIDTH);
    expect(frame?.height).toBe(DEFAULT_FRAME_HEIGHT);
    expect(frame?.color).toBe("default");
    // Placed beside the blocks, never on top of them.
    expect((frame?.x ?? 0) >= 900 + 184).toBe(true);
    expect(result.doc.updatedAt).toBeGreaterThanOrEqual(doc.updatedAt);
  });

  it("places the first frame at the top-left of an empty diagram", () => {
    const empty: DiagramDocument = { ...frameDoc(), nodes: [] };
    const result = addFrame(empty);
    expect(result.doc.frames[0]).toMatchObject({ x: 120, y: 80 });
  });

  it("wraps the selected blocks with header room", () => {
    const doc = frameDoc();
    const result = addFrame(doc, { wrapNodeIds: ["node_in", "node_out"] });
    const frame = result.doc.frames[0];
    // Bounding box of both blocks plus 36/52/36 padding.
    expect(frame?.x).toBe(100 - 36);
    expect(frame?.y).toBe(100 - 52);
    expect(frame?.width).toBe(900 + 184 + 36 - (100 - 36));
    expect(frame?.height).toBe(900 + 64 + 36 - (100 - 52));
  });

  it("ignores unknown ids and respects MAX_FRAMES", () => {
    const doc = frameDoc();
    const wrappedUnknown = addFrame(doc, { wrapNodeIds: ["nope"] });
    expect(wrappedUnknown.doc.frames[0]?.width).toBe(DEFAULT_FRAME_WIDTH);

    let full = doc;
    for (let index = 0; index < MAX_FRAMES; index += 1) {
      const added = addFrame(full, { title: `Рамка ${index}` });
      if (added.frameId === null) break;
      full = added.doc;
    }
    expect(full.frames).toHaveLength(MAX_FRAMES);
    const overflow = addFrame(full);
    expect(overflow.frameId).toBeNull();
    expect(overflow.doc).toBe(full);
  });

  it("detects blocks by their center", () => {
    const frame = {
      id: "f",
      title: "Зона",
      color: "blue" as const,
      x: 0,
      y: 0,
      width: 300,
      height: 200,
    };
    const node = (x: number, y: number): DiagramNode => ({
      id: "n",
      text: "",
      kind: "process",
      color: "default",
      x,
      y,
      width: 100,
      height: 50,
      manualPosition: false,
      linkedTarget: null,
    });
    // Center at (50, 25) — inside.
    expect(isNodeInsideFrame(node(0, 0), frame)).toBe(true);
    // Center at (350, 25) — outside on the right.
    expect(isNodeInsideFrame(node(300, 0), frame)).toBe(false);
    // Center exactly on the border counts as inside.
    expect(isNodeInsideFrame(node(250, 0), frame)).toBe(true);

    const doc: DiagramDocument = {
      ...createDefaultDiagram("X", "diag_inside"),
      frames: [frame],
      nodes: [node(0, 0), node(400, 0)],
    };
    expect(nodesInsideFrame(doc, "f")).toEqual(["n"]);
    expect(nodesInsideFrame(doc, "missing")).toEqual([]);
  });

  it("moves a frame together with its blocks and leaves others alone", () => {
    const doc: DiagramDocument = {
      ...frameDoc(),
      frames: [
        {
          id: "f1",
          title: "Зона",
          color: "green",
          x: 0,
          y: 0,
          width: 500,
          height: 400,
        },
      ],
    };
    // Snap 13 → 12 so the frame and its block move by the same delta.
    const moved = moveFrameWithNodes(doc, "f1", 13, -13);
    expect(moved.frames[0]).toMatchObject({ x: 12, y: -12 });
    const inside = moved.nodes.find((node) => node.id === "node_in");
    expect(inside).toMatchObject({ x: 112, y: 88, manualPosition: true });
    const outside = moved.nodes.find((node) => node.id === "node_out");
    expect(outside).toMatchObject({ x: 900, y: 900, manualPosition: false });
  });

  it("clamps frame and block coordinates at the schema edge", () => {
    const doc: DiagramDocument = {
      ...frameDoc(),
      frames: [
        {
          id: "f1",
          title: "Зона",
          color: "green",
          x: MAX_COORD - 24,
          y: MAX_COORD - 24,
          width: 400,
          height: 300,
        },
      ],
      nodes: [
        {
          id: "node_in",
          text: "Внутри",
          kind: "process",
          color: "default",
          // Centers land exactly on the frame's left/top edges (inclusive).
          x: MAX_COORD - 54,
          y: MAX_COORD - 44,
          width: 60,
          height: 40,
          manualPosition: false,
          linkedTarget: null,
        },
      ],
    };
    const moved = moveFrameWithNodes(doc, "f1", 10_000, 10_000);
    expect(moved.frames[0]?.x).toBe(MAX_COORD);
    expect(moved.frames[0]?.y).toBe(MAX_COORD);
    // The block moves by the SAME clamped delta as the frame.
    expect(moved.nodes[0]?.x).toBe(MAX_COORD - 30);
    expect(moved.nodes[0]?.y).toBe(MAX_COORD - 20);
  });

  it("moves frame and blocks by one shared feasible delta at the limit", () => {
    const base = frameDoc();
    const doc: DiagramDocument = {
      ...base,
      frames: [
        {
          id: "f1",
          title: "Зона",
          color: "green",
          x: MAX_COORD - 500,
          y: 0,
          width: 600,
          height: 400,
        },
      ],
      nodes: [
        {
          id: "node_in",
          text: "У предела",
          kind: "process",
          color: "default",
          x: MAX_COORD,
          y: 0,
          width: 60,
          height: 40,
          manualPosition: false,
          linkedTarget: null,
        },
      ],
    };

    // The block is already at the limit: a rightward drag is impossible, and
    // it must not create an empty Undo step or desync the frame.
    expect(moveFrameWithNodes(doc, "f1", 100, 0, false)).toBe(doc);

    const left = moveFrameWithNodes(doc, "f1", -100, 0, false);
    expect(left.frames[0]?.x).toBe(MAX_COORD - 600);
    expect(left.nodes[0]?.x).toBe(MAX_COORD - 100);
  });

  it("ignores non-finite and unknown-frame moves", () => {
    const doc = frameDoc();
    expect(moveFrameWithNodes(doc, "missing", 10, 10)).toBe(doc);
    const withFrame = addFrame(doc).doc;
    expect(moveFrameWithNodes(withFrame, withFrame.frames[0]!.id, Number.NaN, 4)).toBe(withFrame);
    expect(moveFrameWithNodes(withFrame, withFrame.frames[0]!.id, 0, 0)).toBe(withFrame);
  });

  it("resizes a frame within the min/max limits", () => {
    const doc = addFrame(frameDoc()).doc;
    const id = doc.frames[0]!.id;

    const smaller = resizeFrame(doc, id, 10, 10);
    expect(smaller.frames[0]).toMatchObject({
      width: MIN_FRAME_WIDTH,
      height: MIN_FRAME_HEIGHT,
    });
    const huge = resizeFrame(doc, id, 99_999, 99_999);
    expect(huge.frames[0]).toMatchObject({
      width: MAX_FRAME_SIZE,
      height: MAX_FRAME_SIZE,
    });
    // Snapping to the grid keeps the handles predictable.
    const snapped = resizeFrame(doc, id, 500, 300);
    expect(snapped.frames[0]?.width % GRID_SIZE).toBe(0);
    expect(snapped.frames[0]?.height % GRID_SIZE).toBe(0);
    // Invalid input never corrupts the document.
    expect(resizeFrame(doc, id, Number.NaN, 500)).toBe(doc);
    expect(resizeFrame(doc, "missing", 500, 500)).toBe(doc);
  });

  it("renames, recolors and deletes a frame without touching blocks", () => {
    const doc = addFrame(frameDoc()).doc;
    const id = doc.frames[0]!.id;

    const renamed = updateFrame(doc, id, { title: "Новая зона" });
    expect(renamed.frames[0]?.title).toBe("Новая зона");
    const longTitle = updateFrame(doc, id, { title: "x".repeat(500) });
    expect(longTitle.frames[0]?.title).toHaveLength(200);
    const recolored = updateFrame(doc, id, { color: "purple" });
    expect(recolored.frames[0]?.color).toBe("purple");
    expect(updateFrame(doc, id, { title: doc.frames[0]!.title })).toBe(doc);
    expect(updateFrame(doc, "missing", { title: "x" })).toBe(doc);

    const deleted = deleteFrame(doc, id);
    expect(deleted.frames).toHaveLength(0);
    // Blocks inside a deleted frame stay exactly where they were.
    expect(deleted.nodes).toEqual(doc.nodes);
    expect(deleteFrame(doc, "missing")).toBe(doc);
  });

  it("rejects duplicate frame ids and keeps old documents valid", () => {
    const doc = addFrame(frameDoc()).doc;
    const frame = doc.frames[0]!;
    expect(() =>
      assertValidDiagramGraph({ ...doc, frames: [frame, { ...frame }] }),
    ).toThrow(/повторяющийся id рамки/u);
    expect(() => assertValidDiagramGraph(doc)).not.toThrow();
    // A document without frames (legacy shape) is still fine.
    expect(
      diagramGraphIssues({ ...doc, frames: [] }),
    ).toEqual([]);
  });

  it("creates new diagrams with an empty frame list", () => {
    expect(createDefaultDiagram().frames).toEqual([]);
  });
});
