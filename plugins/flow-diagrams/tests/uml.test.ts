import { describe, expect, it } from "vitest";
import {
  exportDiagramJson,
  parseDiagramJson,
  toMermaidFlowchart,
  toPlantUmlActivity,
  toPlantUmlState,
} from "../src/uml.ts";
import type {
  DiagramDocument,
  DiagramEdge,
  DiagramNode,
  NodeKind,
} from "../src/types.ts";

type NodeSpec = [id: string, text: string, kind: NodeKind];
type EdgeSpec = [from: string, to: string, label?: string];

function makeDoc(
  nodeSpecs: NodeSpec[],
  edgeSpecs: EdgeSpec[],
  direction: "TB" | "LR" = "TB",
): DiagramDocument {
  const nodes: DiagramNode[] = nodeSpecs.map(([id, text, kind], index) => ({
    id,
    text,
    kind,
    color: "default",
    x: index * 260,
    y: index * 140,
    width: 184,
    height: kind === "decision" ? 92 : 64,
    manualPosition: false,
    linkedTarget: null,
  }));
  const edges: DiagramEdge[] = edgeSpecs.map(([from, to, label], index) => ({
    id: `e${index}`,
    from,
    to,
    label: label ?? null,
  }));
  return {
    id: "diag_test",
    title: "Тестовая схема",
    direction,
    nodes,
    edges,
    folderId: null,
    notes: "",
    spacing: "normal",
    frames: [],
    createdAt: 1,
    updatedAt: 2,
  };
}

function linesOf(code: string): string[] {
  return code.split("\n");
}

function indexOfLine(code: string, value: string): number {
  return linesOf(code).findIndex((line) => line.trim() === value);
}

describe("toPlantUmlActivity", () => {
  it("renders a linear chain", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["a", "Старт", "terminal"],
          ["b", "Сбор данных", "process"],
        ],
        [["a", "b"]],
      ),
    );
    expect(code.startsWith("@startuml")).toBe(true);
    expect(code.endsWith("@enduml")).toBe(true);
    expect(code).toContain("start");
    expect(code).toContain("stop");
    expect(code).toContain(":Старт;");
    expect(code).toContain(":Сбор данных;");
  });

  it("turns a two-way decision into if/else/endif with edge labels", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["d", "Есть данные?", "decision"],
          ["y", "Обработать", "process"],
          ["n", "Запросить", "process"],
        ],
        [
          ["d", "y", "Да"],
          ["d", "n", "Нет"],
        ],
      ),
    );
    expect(code).toContain("if (Есть данные?) then (Да)");
    expect(code).toContain("else (Нет)");
    expect(indexOfLine(code, "endif")).toBeGreaterThan(indexOfLine(code, "else (Нет)"));
  });

  it("turns a three-way decision into switch/case/endswitch", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["d", "Куда?", "decision"],
          ["a", "Первый", "process"],
          ["b", "Второй", "process"],
          ["c", "Третий", "process"],
        ],
        [
          ["d", "a", "Первый"],
          ["d", "b", "Второй"],
          ["d", "c", "Третий"],
        ],
      ),
    );
    expect(code).toContain("switch (Куда?)");
    expect(code).toContain("case ( Первый )");
    expect(code).toContain("endswitch");
  });

  it("turns parallel non-decision branches into fork / fork again / end fork", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["p", "Запуск", "process"],
          ["a", "Ветка A", "process"],
          ["b", "Ветка B", "process"],
        ],
        [
          ["p", "a"],
          ["p", "b"],
        ],
      ),
    );
    expect(code).toContain("fork");
    expect(code).toContain("fork again");
    expect(code).toContain("end fork");
    expect(code.indexOf("fork again")).toBeGreaterThan(code.indexOf(":Ветка A;"));
  });

  it("closes the fork at the join and emits the merge block once", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["p", "Запуск", "process"],
          ["a", "Ветка A", "process"],
          ["b", "Ветка B", "process"],
          ["j", "Слияние", "process"],
          ["end", "Готово", "process"],
        ],
        [
          ["p", "a"],
          ["p", "b"],
          ["a", "j"],
          ["b", "j"],
          ["j", "end"],
        ],
      ),
    );
    const endFork = indexOfLine(code, "end fork");
    const merge = code.indexOf(":Слияние;");
    expect(endFork).toBeGreaterThan(-1);
    expect(merge).toBeGreaterThan(-1);
    expect(code.slice(0, merge).split(":Слияние;")).toHaveLength(1);
    expect(endFork).toBeLessThan(merge);
    expect(code).toContain(":Готово;");
  });

  it("emits the merge after endif even when a back edge exists", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["d", "Есть данные?", "decision"],
          ["y", "Обработать", "process"],
          ["n", "Запросить", "process"],
          ["j", "Слияние", "process"],
          ["k", "Повтор", "process"],
        ],
        [
          ["d", "y", "Да"],
          ["d", "n", "Нет"],
          ["y", "j"],
          ["n", "j"],
          ["j", "k"],
          ["k", "d", "повтор"],
        ],
      ),
    );
    const endif = indexOfLine(code, "endif");
    const merge = code.indexOf(":Слияние;");
    expect(endif).toBeGreaterThan(-1);
    expect(merge).toBeGreaterThan(endif);
    expect((code.match(/:Слияние;/gu) ?? []).length).toBe(1);
  });

  it("terminates on cycles", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["a", "A", "process"],
          ["b", "B", "process"],
        ],
        [
          ["a", "b"],
          ["b", "a"],
        ],
      ),
    );
    expect(code.startsWith("@startuml")).toBe(true);
    expect(code.endsWith("@enduml")).toBe(true);
    expect((code.match(/@enduml/gu) ?? []).length).toBe(1);
  });

  it("sanitizes delimiters and newlines in labels", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [["a", 'Построить; отчёт\nна "сервере" @enduml', "process"]],
        [],
      ),
    );
    expect(code).toContain(":Построить, отчёт на 'сервере' enduml;");
    expect((code.match(/@enduml/gu) ?? []).length).toBe(1);
  });

  it("handles an empty diagram", () => {
    const code = toPlantUmlActivity(makeDoc([], []));
    expect(code).toContain("@startuml");
    expect(code).toContain("@enduml");
  });

  it("never emits the unsupported LR direction macro in Activity", () => {
    const code = toPlantUmlActivity(
      makeDoc([["a", "A", "process"]], [], "LR"),
    );
    expect(code).not.toContain("left to right direction");
  });

  it("does not duplicate a branching decision as an action block", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["d", "Есть данные?", "decision"],
          ["y", "Да-ветка", "process"],
          ["n", "Нет-ветка", "process"],
        ],
        [
          ["d", "y"],
          ["d", "n"],
        ],
      ),
    );
    expect(code).not.toContain(":Есть данные?;");
    expect(code).toContain("if (Есть данные?) then (да)");
  });

  it("uses unique switch fallbacks for unlabeled branches", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["d", "Куда?", "decision"],
          ["a", "A", "process"],
          ["b", "B", "process"],
          ["c", "C", "process"],
        ],
        [
          ["d", "a"],
          ["d", "b"],
          ["d", "c"],
        ],
      ),
    );
    expect(code).toContain("case ( ветка 1 )");
    expect(code).toContain("case ( ветка 2 )");
    expect(code).toContain("case ( ветка 3 )");
    expect(code).not.toContain("case ( нет )");
  });

  it("uses floating notes at the start of the diagram and of a branch", () => {
    const firstNote = toPlantUmlActivity(
      makeDoc(
        [
          ["n", "Заметка", "note"],
          ["p", "Работа", "process"],
        ],
        [["n", "p"]],
      ),
    );
    expect(firstNote).toContain("floating note right: Заметка");

    const branchNote = toPlantUmlActivity(
      makeDoc(
        [
          ["p", "Запуск", "process"],
          ["n", "Заметка", "note"],
          ["b", "Работа", "process"],
        ],
        [
          ["p", "n"],
          ["p", "b"],
        ],
      ),
    );
    expect(branchNote).toContain("fork");
    expect(branchNote).toContain("floating note right: Заметка");

    const afterAction = toPlantUmlActivity(
      makeDoc(
        [
          ["p", "Запуск", "process"],
          ["n", "Заметка", "note"],
        ],
        [["p", "n"]],
      ),
    );
    expect(afterAction).toContain("note right: Заметка");
    expect(afterAction).not.toContain("floating note right: Заметка");
  });

  it("sanitizes @ everywhere and applies fallbacks after cleaning", () => {
    const code = toPlantUmlActivity(
      makeDoc(
        [
          ["d", "@@@", "decision"],
          ["y", "Работа @enduml", "process"],
          ["n", "Готово", "process"],
        ],
        [
          ["d", "y", "@@@@@"],
          ["d", "n", "()"],
        ],
      ),
    );
    expect((code.match(/@enduml/gu) ?? []).length).toBe(1);
    expect(code).toContain("if (Условие?) then (да)");
    expect(code).toContain("else (нет)");
    expect(code).toContain(":Работа enduml;");
  });
});

describe("toPlantUmlState", () => {
  it("keeps branches, labels, notes and cycles losslessly", () => {
    const doc = makeDoc(
      [
        ["a", "Старт", "terminal"],
        ["b", "Работа", "process"],
        ["note", "Проверить лог", "note"],
      ],
      [
        ["a", "b", "да"],
        ["b", "a", "повтор"],
      ],
    );
    const code = toPlantUmlState(doc);
    expect(code).toContain('state "Старт" as N1');
    expect(code).toContain('state "Работа" as N2');
    expect(code).toContain('note "Проверить лог" as N3');
    expect(code).toContain("[*] --> N1");
    expect(code).toContain("N1 --> N2 : да");
    expect(code).toContain("N2 --> N1 : повтор");
  });

  it("closes leaf states with [*] and never emits a note leaf", () => {
    const code = toPlantUmlState(
      makeDoc(
        [
          ["a", "Начало", "terminal"],
          ["b", "Конец", "terminal"],
          ["n", "Заметка", "note"],
        ],
        [["a", "b"]],
      ),
    );
    expect(code).toContain("N2 --> [*]");
    expect(code).not.toContain("N3 --> [*]");
  });

  it("links notes with dots and ignores note edges for [*]", () => {
    const code = toPlantUmlState(
      makeDoc(
        [
          ["a", "Старт", "terminal"],
          ["n", "Заметка", "note"],
        ],
        [["a", "n"]],
      ),
    );
    expect(code).toContain("N1 .. N2");
    expect(code).not.toContain("N1 --> N2");
    // The only flow edge from N1 goes to a note, so N1 is still a leaf.
    expect(code).toContain("N1 --> [*]");
  });

  it("strips @ from state edge labels", () => {
    const code = toPlantUmlState(
      makeDoc(
        [
          ["a", "A", "process"],
          ["b", "B", "process"],
        ],
        [["a", "b", "@enduml"]],
      ),
    );
    expect((code.match(/@enduml/gu) ?? []).length).toBe(1);
    expect(code).toContain("N1 --> N2 : enduml");
  });
});

describe("toMermaidFlowchart", () => {
  it("renders TD and LR headers with every shape", () => {
    const doc = makeDoc(
      [
        ["p", "Процесс", "process"],
        ["d", "Условие", "decision"],
        ["t", "Старт", "terminal"],
        ["n", "Заметка", "note"],
      ],
      [["p", "d", "Да"]],
    );
    const tb = toMermaidFlowchart(doc);
    expect(tb.startsWith("flowchart TD")).toBe(true);
    expect(tb).toContain('n1["Процесс"]');
    expect(tb).toContain('n2{"Условие"}');
    expect(tb).toContain('n3(["Старт"])');
    expect(tb).toContain('n4[/"Заметка"/]');
    expect(tb).toContain('n1 -->|"Да"| n2');
    expect(toMermaidFlowchart({ ...doc, direction: "LR" }).startsWith("flowchart LR")).toBe(true);
  });

  it("escapes a literal # before the entity replacements", () => {
    const code = toMermaidFlowchart(
      makeDoc([["a", "Issue #123; & ok", "process"]], []),
    );
    expect(code).toContain("Issue #35;123; #38; ok");
  });

  it("escapes quotes, brackets and braces", () => {
    const code = toMermaidFlowchart(
      makeDoc([["a", 'Сказать "да" [x] {y}', "process"]], []),
    );
    expect(code).toContain("#quot;");
    expect(code).toContain("#91;");
    expect(code).toContain("#93;");
    expect(code).toContain("#123;");
    expect(code).toContain("#125;");
  });
});

describe("JSON export/import", () => {
  it("round-trips a document with notes and resets folderId", () => {
    const doc = makeDoc(
      [
        ["a", "Старт", "terminal"],
        ["b", "Работа", "process"],
      ],
      [["a", "b", "да"]],
    );
    const withMeta = {
      ...doc,
      notes: "# Заметки\n\n- [ ] шаг",
      folderId: "folder_local",
    };
    const parsed = parseDiagramJson(exportDiagramJson(withMeta));
    expect(parsed.notes).toBe(withMeta.notes);
    // Folder ids are local to the receiving BB instance.
    expect(parsed.folderId).toBeNull();
    expect(parsed.nodes).toEqual(doc.nodes);
  });

  it("fills missing optional fields", () => {
    const parsed = parseDiagramJson(
      JSON.stringify({
        id: "diag_legacy",
        title: "Старая",
        direction: "TB",
        nodes: [
          { id: "a", text: "A", x: 0, y: 0, width: 180, height: 64 },
        ],
        edges: [],
      }),
    );
    expect(parsed.nodes[0]?.kind).toBe("process");
    expect(parsed.nodes[0]?.color).toBe("default");
    expect(parsed.nodes[0]?.manualPosition).toBe(false);
    expect(parsed.createdAt).toBeGreaterThan(0);
  });

  it("rejects invalid JSON and an invalid kind", () => {
    expect(() => parseDiagramJson("{oops")).toThrow(/JSON/u);
    expect(() =>
      parseDiagramJson(
        JSON.stringify({
          id: "diag_bad",
          title: "Плохая",
          direction: "TB",
          // `text` is present, so the failure really is the unknown kind.
          nodes: [{ id: "a", text: "A", kind: "wat", color: "default", x: 0, y: 0, width: 10, height: 10, manualPosition: false }],
          edges: [],
          createdAt: 1,
          updatedAt: 1,
        }),
      ),
    ).toThrow(/Некорректная диаграмма \(nodes\.0\.kind\)/u);
  });

  it("rejects non-object JSON and non-array collections", () => {
    for (const raw of ["null", "[]", "123", '"hello"', "{}"]) {
      expect(() => parseDiagramJson(raw)).toThrow(/Некорректная диаграмма/u);
    }
    expect(() => parseDiagramJson('{"nodes":"bad"}')).toThrow(/nodes/u);
    expect(() => parseDiagramJson('{"nodes":[],"edges":42}')).toThrow(/edges/u);
  });

  it("rejects duplicate and self-referencing graph structures", () => {
    const base = {
      title: "Плохая",
      direction: "TB",
      createdAt: 1,
      updatedAt: 1,
    };
    const node = (id: string) => ({
      id,
      text: id,
      kind: "process",
      color: "default",
      x: 0,
      y: 0,
      width: 180,
      height: 64,
      manualPosition: false,
    });
    const edge = (id: string, from: string, to: string) => ({
      id,
      from,
      to,
      label: null,
    });

    expect(() =>
      parseDiagramJson(
        JSON.stringify({
          ...base,
          id: "d1",
          nodes: [node("a"), node("a")],
          edges: [],
        }),
      ),
    ).toThrow(/повторяющийся id блока/u);
    expect(() =>
      parseDiagramJson(
        JSON.stringify({
          ...base,
          id: "d2",
          nodes: [node("a"), node("b")],
          edges: [edge("e1", "a", "b"), edge("e1", "b", "a")],
        }),
      ),
    ).toThrow(/повторяющийся id связи/u);
    expect(() =>
      parseDiagramJson(
        JSON.stringify({
          ...base,
          id: "d3",
          nodes: [node("a"), node("b")],
          edges: [edge("e1", "a", "b"), edge("e2", "a", "b")],
        }),
      ),
    ).toThrow(/повторяющаяся связь/u);
    expect(() =>
      parseDiagramJson(
        JSON.stringify({
          ...base,
          id: "d4",
          nodes: [node("a")],
          edges: [edge("e1", "a", "a")],
        }),
      ),
    ).toThrow(/самим собой/u);
  });

  it("rejects coordinates outside the allowed range and drops dangling edges", () => {
    const node = {
      id: "a",
      text: "A",
      kind: "process",
      color: "default",
      x: 1e308,
      y: 0,
      width: 180,
      height: 64,
      manualPosition: false,
    };
    expect(() =>
      parseDiagramJson(
        JSON.stringify({
          id: "far",
          title: "Далеко",
          direction: "TB",
          nodes: [node],
          edges: [],
          createdAt: 1,
          updatedAt: 1,
        }),
      ),
    ).toThrow(/Некорректная диаграмма/u);

    const safeNode = { ...node, x: 0, y: 0 };
    const dangling = parseDiagramJson(
      JSON.stringify({
        id: "dangling",
        title: "Висячая",
        direction: "TB",
        nodes: [safeNode, { ...safeNode, id: "b" }],
        edges: [{ id: "e1", from: "a", to: "missing", label: null }],
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    expect(dangling.edges).toEqual([]);
  });
});

describe("diagram spacing in JSON", () => {
  it("round-trips every spacing value", () => {
    const doc = makeDoc(
      [
        ["a", "Старт", "terminal"],
        ["b", "Работа", "process"],
      ],
      [["a", "b"]],
    );
    for (const spacing of ["compact", "normal", "relaxed"] as const) {
      const parsed = parseDiagramJson(
        exportDiagramJson({ ...doc, spacing }),
      );
      expect(parsed.spacing).toBe(spacing);
    }
  });

  it("defaults a document without spacing to normal", () => {
    const parsed = parseDiagramJson(
      JSON.stringify({
        id: "diag_legacy_spacing",
        title: "Старая",
        direction: "TB",
        nodes: [{ id: "a", text: "A", x: 0, y: 0, width: 180, height: 64 }],
        edges: [],
      }),
    );
    expect(parsed.spacing).toBe("normal");
  });

  it("rejects an unknown spacing instead of coercing it", () => {
    const doc = makeDoc([["a", "Старт", "terminal"]], []);
    expect(() =>
      parseDiagramJson(exportDiagramJson({ ...doc, spacing: "huge" as never })),
    ).toThrow(/spacing/u);
  });
});

describe("linkedTarget in imported JSON", () => {
  it("round-trips a note and a diagram attachment", () => {
    const doc = makeDoc([["a", "Старт", "terminal"]], []);
    (doc.nodes[0] as DiagramNode).linkedTarget = {
      kind: "note",
      id: "note_1",
    };
    const parsed = parseDiagramJson(exportDiagramJson(doc));
    expect(parsed.nodes[0]?.linkedTarget).toEqual({
      kind: "note",
      id: "note_1",
    });

    (doc.nodes[0] as DiagramNode).linkedTarget = {
      kind: "diagram",
      id: "diag_2",
    };
    const again = parseDiagramJson(exportDiagramJson(doc));
    expect(again.nodes[0]?.linkedTarget).toEqual({
      kind: "diagram",
      id: "diag_2",
    });
  });

  it("parses legacy nodes without the field as null", () => {
    const doc = makeDoc([["a", "Старт", "terminal"]], []);
    const legacy: Record<string, unknown> = JSON.parse(exportDiagramJson(doc));
    const nodes = legacy.nodes as Array<Record<string, unknown>>;
    delete (nodes[0] as Record<string, unknown>).linkedTarget;
    const parsed = parseDiagramJson(JSON.stringify(legacy));
    expect(parsed.nodes[0]?.linkedTarget).toBeNull();
  });

  it("rejects a malformed attachment", () => {
    const doc = makeDoc([["a", "Старт", "terminal"]], []);
    (doc.nodes[0] as unknown as Record<string, unknown>).linkedTarget = {
      kind: "folder",
      id: "",
    };
    expect(() =>
      parseDiagramJson(exportDiagramJson(doc)),
    ).toThrow(/Некорректная диаграмма/u);
  });
});

describe("frames in JSON import", () => {
  const frame = {
    id: "frame_json",
    title: "Зона экспорта",
    color: "amber" as const,
    x: -120,
    y: -80,
    width: 480,
    height: 320,
  };

  function docWithFrame(): DiagramDocument {
    return {
      ...makeDoc([["a", "Старт", "terminal"]], []),
      frames: [frame],
    };
  }

  it("round-trips frames through export and import", () => {
    const parsed = parseDiagramJson(exportDiagramJson(docWithFrame()));
    expect(parsed.frames).toEqual([frame]);
  });

  it("defaults to an empty frame list for legacy JSON", () => {
    const raw = JSON.parse(exportDiagramJson(docWithFrame())) as Record<
      string,
      unknown
    >;
    delete raw.frames;
    const parsed = parseDiagramJson(JSON.stringify(raw));
    expect(parsed.frames).toEqual([]);
  });

  it("rejects a document with duplicate frame ids", () => {
    const raw = JSON.parse(exportDiagramJson(docWithFrame())) as Record<
      string,
      unknown
    >;
    raw.frames = [frame, { ...frame }];
    expect(() => parseDiagramJson(JSON.stringify(raw))).toThrow(
      /повторяющийся id рамки/u,
    );
  });

  it("rejects a frame outside the schema limits", () => {
    const raw = JSON.parse(exportDiagramJson(docWithFrame())) as Record<
      string,
      unknown
    >;
    raw.frames = [{ ...frame, width: 10 }];
    expect(() => parseDiagramJson(JSON.stringify(raw))).toThrow(
      /Некорректная диаграмма/u,
    );
    raw.frames = [{ ...frame, color: "chartreuse" }];
    expect(() => parseDiagramJson(JSON.stringify(raw))).toThrow(
      /Некорректная диаграмма/u,
    );
  });
});
