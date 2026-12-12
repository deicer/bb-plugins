import { describe, expect, it } from "vitest";
import {
  GAP_X,
  GAP_Y,
  NODE_SIZES,
  addChildNode,
  addFreeNode,
  assertValidDiagramGraph,
  autoLayout,
  connectNodes,
  createDefaultDiagram,
  deleteEdge,
  deleteNode,
  diagramGraphIssues,
  findNode,
  moveNode,
  newDiagramId,
  updateEdge,
  updateNode,
} from "../src/graph.ts";
import type { DiagramDocument, DiagramNode } from "../src/types.ts";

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
