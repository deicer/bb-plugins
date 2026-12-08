import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AutoContinueEngine } from "./engine.ts";
import {
  decisionRecordSchema,
  pushResultSchema,
  scanResultSchema,
  statusSummarySchema,
  threadModeSchema,
  threadSnapshotSchema,
} from "./types.ts";

export const rpcContract = defineRpcContract({
  status: {
    input: z
      .object({
        threadId: z.string().min(1).optional(),
      })
      .strict()
      .nullable(),
    output: statusSummarySchema,
    tags: (input) =>
      input?.threadId ? ["status", `thread:${input.threadId}`] : ["status"],
  },
  threadSnapshot: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: threadSnapshotSchema,
    tags: ({ threadId }) => [`thread:${threadId}`],
  },
  threadModes: {
    input: z
      .object({
        threadIds: z.array(z.string().min(1)).max(200),
      })
      .strict(),
    output: z.object({
      modes: z.record(z.string(), threadModeSchema),
    }),
    tags: () => ["modes"],
  },
  setThreadMode: {
    input: z
      .object({
        threadId: z.string().min(1),
        mode: threadModeSchema,
      })
      .strict(),
    output: threadSnapshotSchema,
  },
  resetThread: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: threadSnapshotSchema,
  },
  pushThread: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: pushResultSchema,
  },
  scanNow: {
    input: z.null(),
    output: scanResultSchema,
  },
  setGlobalEnabled: {
    input: z.object({ enabled: z.boolean() }).strict(),
    output: z.object({ enabled: z.boolean() }),
  },
  history: {
    input: z
      .object({
        threadId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .nullable(),
    output: z.object({
      decisions: z.array(decisionRecordSchema),
    }),
    tags: (input) =>
      input?.threadId ? ["status", `thread:${input.threadId}`] : ["status"],
  },
});

export function registerRpc(
  bb: BbPluginApi,
  engine: AutoContinueEngine,
): void {
  bb.rpc.register(rpcContract, {
    async status(input) {
      return engine.getStatusSummary(input?.threadId);
    },
    async threadSnapshot({ threadId }) {
      return engine.getThreadSnapshot(threadId);
    },
    threadModes({ threadIds }) {
      return { modes: engine.getThreadModes(threadIds) };
    },
    async setThreadMode({ threadId, mode }) {
      return engine.setThreadMode(threadId, mode);
    },
    async resetThread({ threadId }) {
      return engine.resetThread(threadId);
    },
    async pushThread({ threadId }) {
      return engine.pushThreadNow(threadId);
    },
    async scanNow() {
      return engine.scanStuckThreads();
    },
    async setGlobalEnabled({ enabled }) {
      const value = await engine.setGlobalEnabled(enabled);
      return { enabled: value };
    },
    history(input) {
      return {
        decisions: engine.listDecisions({
          threadId: input?.threadId,
          limit: input?.limit ?? 40,
        }),
      };
    },
  });
}
