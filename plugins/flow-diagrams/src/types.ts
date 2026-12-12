import { z } from "zod";

/** Shapes a block can take on the canvas. */
export const NODE_KINDS = ["process", "decision", "terminal", "note"] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

/** The BB-theme-friendly palette offered for a block. */
export const NODE_COLORS = [
  "default",
  "blue",
  "green",
  "amber",
  "red",
  "purple",
] as const;
export type NodeColor = (typeof NODE_COLORS)[number];

/** `TB` stacks children under the parent, `LR` places them to the right. */
export const DIAGRAM_DIRECTIONS = ["TB", "LR"] as const;
export type DiagramDirection = (typeof DIAGRAM_DIRECTIONS)[number];

export const nodeKindSchema = z.enum(NODE_KINDS);
export const nodeColorSchema = z.enum(NODE_COLORS);
export const diagramDirectionSchema = z.enum(DIAGRAM_DIRECTIONS);

export const diagramNodeSchema = z
  .object({
    id: z.string().min(1).max(80),
    text: z.string().max(2_000),
    kind: nodeKindSchema,
    color: nodeColorSchema,
    x: z.number().min(-1_000_000).max(1_000_000),
    y: z.number().min(-1_000_000).max(1_000_000),
    width: z.number().positive().max(4_000),
    height: z.number().positive().max(4_000),
    /** True once a person dragged the block: layout stops repositioning it. */
    manualPosition: z.boolean(),
  })
  .strict();

export const diagramEdgeSchema = z
  .object({
    id: z.string().min(1).max(80),
    from: z.string().min(1).max(80),
    to: z.string().min(1).max(80),
    label: z.string().max(200).nullable(),
  })
  .strict();

export const diagramDocumentSchema = z
  .object({
    id: z.string().min(1).max(80),
    title: z.string().min(1).max(200),
    direction: diagramDirectionSchema,
    nodes: z.array(diagramNodeSchema).max(2_000),
    edges: z.array(diagramEdgeSchema).max(4_000),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();

export const diagramSummarySchema = z
  .object({
    id: z.string().min(1).max(80),
    title: z.string().min(1).max(200),
    direction: diagramDirectionSchema,
    nodeCount: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();

/** Extensions the server-side disk writer accepts. */
export const ALLOWED_SAVE_EXTENSIONS = [
  ".svg",
  ".png",
  ".puml",
  ".mmd",
  ".json",
] as const;
export const allowedSaveExtensionSchema = z.enum(ALLOWED_SAVE_EXTENSIONS);
export type AllowedSaveExtension = (typeof ALLOWED_SAVE_EXTENSIONS)[number];

export type DiagramNode = z.infer<typeof diagramNodeSchema>;
export type DiagramEdge = z.infer<typeof diagramEdgeSchema>;
export type DiagramDocument = z.infer<typeof diagramDocumentSchema>;
export type DiagramSummary = z.infer<typeof diagramSummarySchema>;

export function summarizeDiagram(doc: DiagramDocument): DiagramSummary {
  return {
    id: doc.id,
    title: doc.title,
    direction: doc.direction,
    nodeCount: doc.nodes.length,
    updatedAt: doc.updatedAt,
  };
}
