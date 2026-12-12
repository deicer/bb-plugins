// Диаграммы — backend entry.
//
// Stores diagram documents in bb.storage.kv, writes exports to disk on request
// (the browser cannot pick a server path itself), and broadcasts
// `diagrams-changed` so every open panel stays current.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MAX_SAVE_BYTES,
  listDirectory,
  saveFileToDisk,
} from "./src/disk-save.ts";
import { assertValidDiagramGraph } from "./src/graph.ts";
import {
  deleteDiagram,
  getDiagram,
  listDiagrams,
  saveDiagram,
} from "./src/storage.ts";
import {
  diagramDocumentSchema,
  diagramSummarySchema,
} from "./src/types.ts";

/** Realtime channel the app listens on after every save or delete. */
export const DIAGRAMS_CHANGED = "diagrams-changed";

const MAX_RPC_CONTENT_CHARS = MAX_SAVE_BYTES * 2;

export const rpcContract = defineRpcContract({
  diagrams_list: {
    input: z.null(),
    output: z.object({ diagrams: z.array(diagramSummarySchema) }),
  },
  diagrams_get: {
    input: z.object({ id: z.string().min(1).max(80) }).strict(),
    output: z.object({ diagram: diagramDocumentSchema }),
  },
  diagrams_save: {
    input: z.object({ diagram: diagramDocumentSchema }).strict(),
    output: z.object({ diagram: diagramDocumentSchema }),
  },
  diagrams_delete: {
    input: z.object({ id: z.string().min(1).max(80) }).strict(),
    output: z.object({ removed: z.boolean() }),
  },
  fs_list_dir: {
    input: z
      .object({ path: z.string().max(4_096).optional() })
      .strict(),
    output: z.object({
      currentDir: z.string(),
      parentDir: z.string().nullable(),
      shortcuts: z.array(
        z.object({
          id: z.enum(["home", "desktop", "downloads", "documents"]),
          label: z.string(),
          path: z.string(),
        }),
      ),
      directories: z.array(z.string()),
      files: z.array(z.string()),
    }),
  },
  fs_save_file: {
    input: z
      .object({
        dirPath: z.string().max(4_096),
        fileName: z.string().min(1).max(200),
        content: z.string().max(MAX_RPC_CONTENT_CHARS),
        encoding: z.enum(["utf8", "base64"]),
      })
      .strict(),
    output: z.object({ savedPath: z.string(), bytes: z.number() }),
  },
});

export default async function plugin(bb: BbPluginApi) {
  const kv = bb.storage.kv;

  bb.rpc.register(rpcContract, {
    async diagrams_list() {
      return { diagrams: await listDiagrams(kv) };
    },
    async diagrams_get({ id }) {
      const diagram = await getDiagram(kv, id);
      if (diagram === null) {
        throw new Error(`Диаграмма не найдена: ${id}`);
      }
      return { diagram };
    },
    async diagrams_save({ diagram }) {
      // Schema alone cannot see duplicate ids, self-loops or duplicate edges.
      assertValidDiagramGraph(diagram);
      const saved = await saveDiagram(kv, diagram);
      bb.realtime.publish(DIAGRAMS_CHANGED, {
        action: "saved",
        diagramId: saved.id,
        title: saved.title,
        updatedAt: saved.updatedAt,
      });
      return { diagram: saved };
    },
    async diagrams_delete({ id }) {
      const removed = await deleteDiagram(kv, id);
      if (removed) {
        bb.realtime.publish(DIAGRAMS_CHANGED, {
          action: "deleted",
          diagramId: id,
        });
      }
      return { removed };
    },
    async fs_list_dir({ path }) {
      return listDirectory(path);
    },
    async fs_save_file({ dirPath, fileName, content, encoding }) {
      const result = await saveFileToDisk({
        dirPath,
        fileName,
        content,
        encoding,
      });
      bb.log.info(`Saved diagram export to ${result.savedPath}`);
      return result;
    },
  });
}
