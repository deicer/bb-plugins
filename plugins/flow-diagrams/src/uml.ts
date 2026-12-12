import { diagramGraphIssues } from "./graph.ts";
import {
  type DiagramDocument,
  type DiagramEdge,
  type DiagramNode,
  diagramDocumentSchema,
} from "./types.ts";

/**
 * Collapses newlines/tabs and strips `@`: a raw `@enduml` in any label would
 * otherwise terminate the generated PlantUML early.
 */
function inline(value: string): string {
  return value.replace(/@/gu, "").replace(/\s+/gu, " ").trim();
}

/** PlantUML activity labels live between `:` and `;` — both must be escaped. */
function activityLabel(node: DiagramNode): string {
  const text = inline(node.text)
    .replace(/;/gu, ",")
    .replace(/:/gu, " —")
    .replace(/"/gu, "'");
  // Fallbacks apply after sanitization: "@@@" is empty, not a label.
  return text === "" ? "Блок" : text;
}

function conditionLabel(node: DiagramNode): string {
  const cleaned = inline(node.text)
    .replace(/[()"]/gu, "")
    .replace(/;/gu, ",")
    .trim();
  const text = cleaned === "" ? "Условие" : cleaned;
  return text.endsWith("?") ? text : `${text}?`;
}

/** Branch label; `fallback` is used only when the sanitized label is empty. */
function edgeLabel(edge: DiagramEdge, fallback: string): string {
  const cleaned = inline(edge.label ?? "")
    .replace(/[()"]/gu, "")
    .replace(/;/gu, ",")
    .trim();
  return cleaned === "" ? fallback : cleaned;
}

/** Quote-safe state name: PlantUML accepts `"` only as a delimiter. */
function stateLabel(node: DiagramNode): string {
  const text = inline(node.text).replace(/"/gu, "'");
  return text === "" ? "Состояние" : text;
}

interface ActivityGraph {
  doc: DiagramDocument;
  nodes: Map<string, DiagramNode>;
  outgoing: Map<string, DiagramEdge[]>;
  incoming: Map<string, number>;
}

function buildActivityGraph(doc: DiagramDocument): ActivityGraph {
  const nodes = new Map(doc.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, DiagramEdge[]>();
  const incoming = new Map<string, number>();
  for (const node of doc.nodes) {
    outgoing.set(node.id, []);
    incoming.set(node.id, 0);
  }
  for (const edge of doc.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    outgoing.get(edge.from)?.push(edge);
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }
  return { doc, nodes, outgoing, incoming };
}

/** Node ids reachable from `startId` with their BFS depth. */
function depthsFrom(
  graph: ActivityGraph,
  startId: string,
  exclude: Set<string>,
): Map<string, number> {
  const depth = new Map<string, number>([[startId, 0]]);
  let frontier = [startId];
  let current = 0;
  while (frontier.length > 0) {
    current += 1;
    const next: string[] = [];
    for (const id of frontier) {
      for (const edge of graph.outgoing.get(id) ?? []) {
        if (exclude.has(edge.to) || depth.has(edge.to)) continue;
        depth.set(edge.to, current);
        next.push(edge.to);
      }
    }
    frontier = next;
  }
  return depth;
}

/**
 * Nearest block reachable from *every* sibling branch and fed by more than one
 * edge — the join point where `endif`, `end fork` or `endswitch` may close and
 * the shared tail may be emitted exactly once.
 */
function nearestMerge(
  graph: ActivityGraph,
  starts: string[],
  exclude: Set<string>,
): string | null {
  const maps = starts.map((start) => depthsFrom(graph, start, exclude));
  const first = maps[0];
  if (first === undefined) return null;
  let best: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const [id, depth] of first) {
    if ((graph.incoming.get(id) ?? 0) < 2) continue;
    if (!maps.every((map) => map.has(id))) continue;
    const score = Math.max(depth, ...maps.map((map) => map.get(id) ?? 0));
    if (score < bestScore) {
      bestScore = score;
      best = id;
    }
  }
  return best;
}

interface ActivityState {
  graph: ActivityGraph;
  lines: string[];
  emitted: Set<string>;
  active: Set<string>;
}

function pushActivityNode(
  state: ActivityState,
  node: DiagramNode,
  precededByAction: boolean,
): void {
  if (node.kind === "note") {
    // `note right:` needs an action to attach to; a note that opens the
    // diagram or a branch must float instead.
    state.lines.push(
      precededByAction
        ? `note right: ${activityLabel(node)}`
        : `floating note right: ${activityLabel(node)}`,
    );
    return;
  }
  state.lines.push(`:${activityLabel(node)};`);
}

/**
 * PlantUML activity (beta) export.
 *
 * Linear chains become `:Label;`, a two-way `decision` becomes `if/else`,
 * three or more ways become `switch/case`, and parallel blocks become
 * `fork / fork again / end fork`. Branching stops at the nearest join, which is
 * then emitted once after the block closes. Cycles are cut by both a recursion
 * stack and an emitted set, so the walk always terminates.
 */
export function toPlantUmlActivity(doc: DiagramDocument): string {
  const graph = buildActivityGraph(doc);
  // PlantUML activity (beta) has no `left to right direction` macro.
  const lines: string[] = ["@startuml", "start"];
  const state: ActivityState = {
    graph,
    lines,
    emitted: new Set<string>(),
    active: new Set<string>(),
  };

  const emitNode = (
    nodeId: string,
    limit: Set<string>,
    depth: number,
    precededByAction: boolean,
  ): void => {
    // ponytail: depth cap plus the emitted/active sets; upgrade to an explicit
    // work stack only if 2000-node diagrams ever matter.
    if (depth > doc.nodes.length * 4 + 16) return;
    if (limit.has(nodeId)) return;
    const node = graph.nodes.get(nodeId);
    if (node === undefined) return;
    if (state.active.has(nodeId)) {
      lines.push(`' цикл: ${activityLabel(node)}`);
      return;
    }
    if (state.emitted.has(nodeId)) return;

    state.emitted.add(nodeId);
    state.active.add(nodeId);
    const edges = graph.outgoing.get(nodeId) ?? [];
    const branchingDecision = node.kind === "decision" && edges.length >= 2;
    if (!branchingDecision) {
      // A branching condition is emitted as `if (...)` / `switch (...)`;
      // emitting `:Условие;` too would duplicate the block on the diagram.
      pushActivityNode(state, node, precededByAction);
    }

    if (edges.length === 1) {
      emitNode(
        (edges[0] as DiagramEdge).to,
        limit,
        depth + 1,
        node.kind === "note" ? precededByAction : true,
      );
    } else if (edges.length > 1) {
      // A back edge can make a legitimate join an ancestor of this block; the
      // emitted/active guards already keep re-emission safe, so do not exclude
      // ancestors here — that used to move merges inside the wrong branch.
      const merge = nearestMerge(
        graph,
        edges.map((edge) => edge.to),
        limit,
      );
      const nextLimit = new Set(limit);
      if (merge !== null) nextLimit.add(merge);

      if (node.kind === "decision" && edges.length === 2) {
        lines.push(
          `if (${conditionLabel(node)}) then (${edgeLabel(edges[0] as DiagramEdge, "да")})`,
        );
        emitNode((edges[0] as DiagramEdge).to, nextLimit, depth + 1, false);
        lines.push(
          `else (${edgeLabel(edges[1] as DiagramEdge, "нет")})`,
        );
        emitNode((edges[1] as DiagramEdge).to, nextLimit, depth + 1, false);
        lines.push("endif");
      } else if (node.kind === "decision") {
        lines.push(`switch (${conditionLabel(node)})`);
        edges.forEach((edge, index) => {
          lines.push(`case ( ${edgeLabel(edge, `ветка ${index + 1}`)} )`);
          emitNode(edge.to, nextLimit, depth + 1, false);
        });
        lines.push("endswitch");
      } else {
        lines.push("fork");
        emitNode(edges[0]?.to as string, nextLimit, depth + 1, false);
        for (const edge of edges.slice(1)) {
          lines.push("fork again");
          emitNode(edge.to, nextLimit, depth + 1, false);
        }
        lines.push("end fork");
      }

      if (merge !== null && !limit.has(merge)) {
        emitNode(merge, limit, depth + 1, false);
      }
    }

    state.active.delete(nodeId);
  };

  if (doc.nodes.length > 0) {
    const roots = doc.nodes.filter(
      (node) => (graph.incoming.get(node.id) ?? 0) === 0,
    );
    const starts = roots.length > 0 ? roots : [doc.nodes[0] as DiagramNode];
    for (const root of starts) emitNode(root.id, new Set(), 0, false);
    // Disconnected leftovers: keep every block, never silently drop content.
    for (const node of doc.nodes) {
      if (state.emitted.has(node.id)) continue;
      emitNode(node.id, new Set(), 0, false);
    }
  }

  lines.push("stop", "@enduml");
  return lines.join("\n");
}

/**
 * PlantUML state export. Lossless for any topology: the graph is copied
 * verbatim, so cycles, merges and multiple roots survive the round trip.
 */
export function toPlantUmlState(doc: DiagramDocument): string {
  const lines: string[] = ["@startuml"];
  if (doc.direction === "LR") lines.push("left to right direction");

  const ids = new Map<string, string>();
  doc.nodes.forEach((node, index) => {
    ids.set(node.id, `N${index + 1}`);
  });

  for (const node of doc.nodes) {
    const alias = ids.get(node.id) as string;
    if (node.kind === "note") {
      lines.push(`note "${stateLabel(node)}" as ${alias}`);
    } else {
      lines.push(`state "${stateLabel(node)}" as ${alias}`);
    }
  }

  const isNote = (id: string): boolean =>
    doc.nodes.find((node) => node.id === id)?.kind === "note";

  const incoming = new Map<string, number>();
  for (const node of doc.nodes) incoming.set(node.id, 0);
  for (const edge of doc.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
    // A note edge must not make an otherwise-root state look non-root.
    if (isNote(edge.from) || isNote(edge.to)) continue;
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }

  const roots = doc.nodes.filter(
    (node) => (incoming.get(node.id) ?? 0) === 0 && node.kind !== "note",
  );
  if (roots.length === 0 && doc.nodes.length > 0) {
    const first = doc.nodes.find((node) => node.kind !== "note");
    if (first !== undefined) roots.push(first);
  }
  for (const root of roots) {
    lines.push(`[*] --> ${ids.get(root.id) as string}`);
  }

  for (const edge of doc.edges) {
    const from = ids.get(edge.from);
    const to = ids.get(edge.to);
    if (from === undefined || to === undefined) continue;
    // Notes are linked with `..`; a solid arrow to `note ... as N` is invalid.
    const arrow = isNote(edge.from) || isNote(edge.to) ? ".." : "-->";
    const label = inline(edge.label ?? "");
    lines.push(label === "" ? `${from} ${arrow} ${to}` : `${from} ${arrow} ${to} : ${label}`);
  }

  // Note-only edges never count as a state's outgoing flow.
  const outgoing = new Set(
    doc.edges
      .filter((edge) => !isNote(edge.from) && !isNote(edge.to))
      .map((edge) => edge.from),
  );
  for (const node of doc.nodes) {
    if (node.kind === "note") continue;
    if (outgoing.has(node.id)) continue;
    lines.push(`${ids.get(node.id) as string} --> [*]`);
  }

  lines.push("@enduml");
  return lines.join("\n");
}

function mermaidText(value: string): string {
  const text = inline(value) === "" ? "Блок" : inline(value);
  return text
    // `#` must be escaped before the entity replacements below, or a literal
    // `#123;` typed by a person would be read as `{` by Mermaid.
    .replace(/#/gu, "#35;")
    .replace(/&/gu, "#38;")
    .replace(/"/gu, "#quot;")
    .replace(/\[/gu, "#91;")
    .replace(/\]/gu, "#93;")
    .replace(/\{/gu, "#123;")
    .replace(/\}/gu, "#125;")
    .replace(/\|/gu, "#124;")
    .replace(/</gu, "#60;")
    .replace(/>/gu, "#62;");
}

function mermaidNode(node: DiagramNode, alias: string): string {
  const text = mermaidText(node.text);
  switch (node.kind) {
    case "decision":
      return `  ${alias}{"${text}"}`;
    case "terminal":
      return `  ${alias}(["${text}"])`;
    case "note":
      return `  ${alias}[/"${text}"/]`;
    case "process":
    default:
      return `  ${alias}["${text}"]`;
  }
}

/** Mermaid flowchart export with shape-specific delimiters. */
export function toMermaidFlowchart(doc: DiagramDocument): string {
  const header = doc.direction === "LR" ? "flowchart LR" : "flowchart TD";
  const ids = new Map<string, string>();
  doc.nodes.forEach((node, index) => {
    ids.set(node.id, `n${index + 1}`);
  });

  const lines: string[] = [header];
  for (const node of doc.nodes) {
    lines.push(mermaidNode(node, ids.get(node.id) as string));
  }
  for (const edge of doc.edges) {
    const from = ids.get(edge.from);
    const to = ids.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const label = inline(edge.label ?? "");
    lines.push(
      label === ""
        ? `  ${from} --> ${to}`
        : `  ${from} -->|"${mermaidText(label)}"| ${to}`,
    );
  }
  return lines.join("\n");
}

export function exportDiagramJson(doc: DiagramDocument): string {
  return JSON.stringify(doc, null, 2);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function coerceNode(value: unknown): Record<string, unknown> {
  const node = asRecord(value);
  return {
    ...node,
    manualPosition: node.manualPosition === true,
    // Defaults only for *missing* fields: an invalid `kind`/`color` must be
    // rejected by the schema, never silently rewritten.
    ...(node.color === undefined ? { color: "default" } : {}),
    ...(node.kind === undefined ? { kind: "process" } : {}),
  };
}

/**
 * Parses an imported `.flow.json` document, filling in optional fields
 * (timestamps, `manualPosition`, edge labels) that older exports may omit.
 * Anything structurally suspicious is rejected instead of coerced silently.
 */
export function parseDiagramJson(raw: string): DiagramDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Не удалось прочитать JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Некорректная диаграмма: ожидается JSON-объект");
  }

  const candidate = { ...(parsed as Record<string, unknown>) };
  if (candidate.nodes === undefined && candidate.edges === undefined) {
    throw new Error("Некорректная диаграмма: в файле нет блоков");
  }
  if (candidate.nodes !== undefined && !Array.isArray(candidate.nodes)) {
    throw new Error("Некорректная диаграмма: nodes должен быть массивом");
  }
  if (candidate.edges !== undefined && !Array.isArray(candidate.edges)) {
    throw new Error("Некорректная диаграмма: edges должен быть массивом");
  }

  const now = Date.now();
  if (typeof candidate.createdAt !== "number") candidate.createdAt = now;
  if (typeof candidate.updatedAt !== "number") candidate.updatedAt = now;
  const nodesRaw: unknown[] = Array.isArray(candidate.nodes)
    ? candidate.nodes
    : [];
  candidate.nodes = nodesRaw.map(coerceNode);
  const edgesRaw: unknown[] = Array.isArray(candidate.edges)
    ? candidate.edges
    : [];
  candidate.edges = edgesRaw.map((value: unknown, index: number) => {
    const edge = asRecord(value);
    return {
      label: null,
      ...edge,
      ...(edge.id === undefined ? { id: `edge_${index + 1}` } : {}),
    };
  });
  if (typeof candidate.direction !== "string") candidate.direction = "TB";
  if (typeof candidate.title !== "string" || candidate.title.trim() === "") {
    candidate.title = "Импортированная диаграмма";
  }
  if (typeof candidate.id !== "string" || candidate.id === "") {
    candidate.id = `diag_${now.toString(36)}`;
  }

  const result = diagramDocumentSchema.safeParse(candidate);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new Error(
      `Некорректная диаграмма${path === "" ? "" : ` (${path})`}: ${issue?.message ?? "неизвестная ошибка"}`,
    );
  }

  const doc = result.data;
  const nodeIds = new Set(doc.nodes.map((node) => node.id));
  // Dangling edges are dropped; everything else structural is an error.
  const edges = doc.edges.filter(
    (edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to),
  );
  // Folder ids are local to this BB instance; a foreign file never joins one.
  const normalized: DiagramDocument = { ...doc, edges, folderId: null };
  const issues = diagramGraphIssues(normalized);
  if (issues.length > 0) {
    throw new Error(`Некорректная диаграмма: ${issues[0]}`);
  }
  return normalized;
}
