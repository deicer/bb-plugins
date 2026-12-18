import { describe, expect, it } from "vitest";
import {
  computeEdgePath,
  escapeXml,
  terminalRadius,
  toStandaloneSvg,
} from "../src/svg-export.ts";
import type { DiagramDocument, DiagramNode, NodeKind } from "../src/types.ts";

function node(
  id: string,
  text: string,
  kind: NodeKind,
  x: number,
  y: number,
  width = 184,
  height = 64,
): DiagramNode {
  return {
    id,
    text,
    kind,
    color: "default",
    x,
    y,
    width,
    height,
    manualPosition: false,
    linkedTarget: null,
  };
}

function makeDoc(overrides: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id: "diag_svg",
    title: "SVG схема",
    direction: "TB",
    nodes: [
      node("p", "Процесс", "process", 0, 0),
      node("d", "Условие", "decision", 0, 160, 184, 92),
      node("t", "Старт", "terminal", 260, 0, 160, 56),
      node("n", "Заметка", "note", 260, 160, 200, 72),
    ],
    edges: [
      { id: "e1", from: "p", to: "d", label: "Да" },
      { id: "e2", from: "t", to: "n", label: null },
    ],
    folderId: null,
    notes: "",
    spacing: "normal",
    frames: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

describe("escapeXml", () => {
  it("escapes every reserved character", () => {
    expect(escapeXml(`<b> & "q" 'a'`)).toBe(
      "&lt;b&gt; &amp; &quot;q&quot; &apos;a&apos;",
    );
  });
});

describe("computeEdgePath", () => {
  it("uses vertical ports when the target is below", () => {
    const from = node("a", "A", "process", 0, 0);
    const to = node("b", "B", "process", 0, 220);
    const path = computeEdgePath(from, to);
    expect(path.d.startsWith("M 92 64")).toBe(true);
    expect(path.d).toContain("C");
    expect(path.labelY).toBeGreaterThan(64);
    expect(path.labelY).toBeLessThan(220);
  });

  it("uses horizontal ports when the target is beside", () => {
    const from = node("a", "A", "process", 0, 0);
    const to = node("b", "B", "process", 420, 0);
    const path = computeEdgePath(from, to);
    expect(path.d.startsWith("M 184 32")).toBe(true);
    expect(path.labelX).toBeGreaterThan(184);
    expect(path.labelX).toBeLessThan(420);
  });
});

describe("toStandaloneSvg", () => {
  it("emits a standalone SVG with arrow markers, shapes and labels", () => {
    const svg = toStandaloneSvg(makeDoc());
    expect(svg).toContain("<svg xmlns=\"http://www.w3.org/2000/svg\"");
    expect(svg).toContain("<marker id=\"flow-arrow\"");
    expect(svg).toContain("<polygon");
    expect(svg).toContain("stroke-dasharray=\"7 5\"");
    expect(svg).toContain("Процесс");
    expect(svg).toContain("Условие");
    expect(svg).toContain(">Да<");
    expect(svg.trimEnd().endsWith("</svg>")).toBe(true);
  });

  it("escapes special characters in node and edge labels", () => {
    const svg = toStandaloneSvg(
      makeDoc({
        nodes: [node("x", `<b> & "q" 'a'`, "process", 0, 0)],
        edges: [],
      }),
    );
    expect(svg).toContain("&lt;b&gt; &amp; &quot;q&quot; &apos;a&apos;");
    expect(svg).not.toContain("<b>");
  });

  it("supports light and dark themes", () => {
    const light = toStandaloneSvg(makeDoc(), { theme: "light" });
    const dark = toStandaloneSvg(makeDoc(), { theme: "dark" });
    expect(light).toContain('fill="#f8fafc"');
    expect(dark).toContain('fill="#0f172a"');
    expect(light).not.toBe(dark);
  });

  it("handles an empty diagram and custom padding", () => {
    const svg = toStandaloneSvg({ ...makeDoc(), nodes: [], edges: [] }, { padding: 10 });
    expect(svg).toContain("<svg");
    expect(svg).toContain("SVG схема");
    expect(svg).toContain('viewBox="0 0 320 200"');
  });
});

describe("computeEdgePath direction", () => {
  it("leaves from the bottom in TB even when a sibling is far sideways", () => {
    const root = node("r", "Старт", "process", 0, 0);
    const farLeft = node("l", "Левая", "process", -240, 200);
    const path = computeEdgePath(root, farLeft, "TB");
    // Bottom port of the root: x = 92, y = 64.
    expect(path.d.startsWith("M 92 64")).toBe(true);

    const farRight = node("rr", "Правая", "process", 400, 200);
    expect(computeEdgePath(root, farRight, "TB").d.startsWith("M 92 64")).toBe(
      true,
    );
  });

  it("leaves from the right in LR when the target is to the right", () => {
    const root = node("r", "Старт", "process", 0, 0);
    const target = node("t", "Цель", "process", 420, 260);
    const path = computeEdgePath(root, target, "LR");
    expect(path.d.startsWith("M 184 32")).toBe(true);
  });

  it("falls back to the dominant axis across the flow", () => {
    const root = node("r", "Старт", "process", 0, 0);
    const target = node("t", "Цель", "process", 420, 0);
    expect(computeEdgePath(root, target, "TB").d.startsWith("M 184 32")).toBe(
      true,
    );
  });
});

describe("toStandaloneSvg text handling", () => {
  it("preserves explicit newlines as separate lines", () => {
    const svg = toStandaloneSvg(
      makeDoc({
        nodes: [node("x", "Первая\nВторая", "process", 0, 0, 184, 120)],
        edges: [],
      }),
    );
    expect(svg).toContain(">Первая<");
    expect(svg).toContain(">Вторая<");
    expect((svg.match(/<tspan/gu) ?? []).length).toBe(2);
  });

  it("caps lines to the shape height and ends with an ellipsis", () => {
    const text = Array.from({ length: 10 }, (_, index) => `Строка ${index + 1}`).join(
      " ",
    );
    const svg = toStandaloneSvg(
      makeDoc({
        nodes: [node("x", text, "terminal", 0, 0, 160, 56)],
        edges: [],
      }),
    );
    const tspans = svg.match(/<tspan/gu) ?? [];
    expect(tspans.length).toBe(2);
    expect(svg).toContain("…");
  });

  it("wraps decision text narrower than a process block", () => {
    const text = "Очень длинный текст условия проверки";
    const decision = toStandaloneSvg(
      makeDoc({
        nodes: [node("x", text, "decision", 0, 0, 184, 92)],
        edges: [],
      }),
    );
    const process = toStandaloneSvg(
      makeDoc({
        nodes: [node("x", text, "process", 0, 0, 184, 92)],
        edges: [],
      }),
    );
    const count = (svg: string) => (svg.match(/<tspan/gu) ?? []).length;
    expect(count(decision)).toBeGreaterThan(count(process));
    expect(decision).toContain('clip-path="url(#flow-clip-0)"');
  });

  it("sizes the label pill from the truncated text and draws it last", () => {
    const longLabel = "Очень длинная подпись ветки ".repeat(4).trim();
    const svg = toStandaloneSvg(
      makeDoc({
        nodes: [
          node("a", "A", "process", 0, 0),
          node("b", "B", "process", 0, 200),
        ],
        edges: [{ id: "e1", from: "a", to: "b", label: longLabel }],
      }),
    );
    const displayLabel = `${longLabel.slice(0, 23)}…`;
    const expected = Math.min(220, Math.max(28, displayLabel.length * 7.2 + 14));
    expect(svg).toContain(`width="${expected}"`);
    // Node text group comes before the label pill (rx="10" is the pill only).
    const nodeText = svg.indexOf('clip-path="url(#flow-clip-0)"');
    const pill = svg.indexOf('rx="10"');
    expect(nodeText).toBeGreaterThan(-1);
    expect(pill).toBeGreaterThan(nodeText);
  });
});

describe("tiny imported nodes", () => {
  it("clamps the clip rect to a positive size", () => {
    const svg = toStandaloneSvg(
      makeDoc({
        nodes: [node("tiny", "X", "process", 10, 10, 8, 8)],
        edges: [],
      }),
    );
    expect(svg).toContain("<clipPath");
    expect(svg).not.toContain('width="-');
    expect(svg).not.toContain('height="-');
    expect(svg).toMatch(/width="1"/u);
    expect(svg).toMatch(/height="1"/u);
  });
});

describe("terminal shape on tall auto-height blocks", () => {
  it("clamps the stadium radius instead of self-intersecting", () => {
    expect(terminalRadius({ width: 160, height: 56 })).toBe(28);
    expect(terminalRadius({ width: 160, height: 420 })).toBe(28);
    expect(terminalRadius({ width: 40, height: 40 })).toBe(20);

    const doc = makeDoc({
      nodes: [node("tall", "Много\nстрок\nтекста\nв\nблоке", "terminal", 0, 0, 160, 420)],
      edges: [],
    });
    const svg = toStandaloneSvg(doc);
    expect(svg).toContain('rx="28"');
    expect(svg).not.toContain('rx="210"');
    // The capsule stays inside its own box.
    expect(svg).toContain('width="160" height="420"');
  });
});

describe("decision clipping", () => {
  it("clips text to the diamond polygon, not a rectangle", () => {
    const doc = makeDoc({
      nodes: [node("d", "Условие", "decision", 0, 0, 184, 92)],
      edges: [],
    });
    const svg = toStandaloneSvg(doc);
    expect(svg).toContain('<clipPath id="flow-clip-0"><polygon');
    expect(svg).not.toContain('<clipPath id="flow-clip-0"><rect');
  });
});

describe("frames in SVG export", () => {
  const frame = {
    id: "frame_zone",
    title: 'Зона <b> & "кавычки"',
    color: "blue" as const,
    x: -420,
    y: -180,
    width: 640,
    height: 420,
  };

  it("draws frames behind every edge and block", () => {
    const svg = toStandaloneSvg(makeDoc({ frames: [frame] }));
    const frameAt = svg.indexOf('stroke-dasharray="6 4"');
    const edgeAt = svg.indexOf('marker-end="url(#flow-arrow)"');
    // The first block's label only appears once: inside its own text group.
    const nodeAt = svg.indexOf("Процесс");
    expect(frameAt).toBeGreaterThan(-1);
    expect(edgeAt).toBeGreaterThan(-1);
    expect(nodeAt).toBeGreaterThan(-1);
    expect(frameAt).toBeLessThan(edgeAt);
    expect(frameAt).toBeLessThan(nodeAt);
    expect(svg).toContain('rx="14"');
  });

  it("escapes the frame title inside the header pill", () => {
    const svg = toStandaloneSvg(makeDoc({ frames: [frame] }));
    expect(svg).not.toContain("<b>");
    expect(svg).toContain("&lt;b&gt;");
    expect(svg).toContain("&amp;");
    expect(svg).toContain("Зона");
  });

  it("includes frames in the viewBox bounds", () => {
    const plain = toStandaloneSvg(makeDoc());
    const withFrame = toStandaloneSvg(makeDoc({ frames: [frame] }));
    const size = (svg: string): { width: number; height: number } => {
      const match = /<svg[^>]*width="(\d+)" height="(\d+)"/u.exec(svg);
      return {
        width: Number(match?.[1] ?? 0),
        height: Number(match?.[2] ?? 0),
      };
    };
    expect(size(withFrame).width).toBeGreaterThan(size(plain).width);
    expect(size(withFrame).height).toBeGreaterThan(size(plain).height);
  });

  it("fits a long frame title inside a narrow frame", () => {
    const narrow = {
      ...frame,
      x: 0,
      y: 0,
      width: 160,
      height: 120,
      title: "Очень длинное название зоны для узкой рамки",
    };
    const svg = toStandaloneSvg(makeDoc({ frames: [narrow] }));
    const pill = /<rect x="10" y="10" width="([\d.]+)" height="22" rx="11"/u.exec(
      svg,
    );
    expect(pill).not.toBeNull();
    const width = Number(pill?.[1]);
    // Fits inside the 160 px frame with 10 px margins on both sides.
    expect(width).toBeLessThanOrEqual(140);
    expect(width).toBeGreaterThanOrEqual(40);
    // The label is truncated instead of bleeding out of the pill.
    expect(svg).toContain("…");
  });

  it("omits the background rect for a transparent export", () => {
    const opaque = toStandaloneSvg(makeDoc());
    expect(opaque).toContain('fill="#f8fafc"');
    const transparent = toStandaloneSvg(makeDoc(), { transparent: true });
    expect(transparent).not.toContain('fill="#f8fafc"');
    // Content is untouched: blocks and edges are still exported.
    expect(transparent).toContain("<path d=");
    expect(transparent).toContain('rx="12"');
    expect(
      toStandaloneSvg(makeDoc({ frames: [frame] }), {
        theme: "dark",
        transparent: true,
      }),
    ).not.toContain('fill="#0f172a"');
  });
});
