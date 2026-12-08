import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeQueueEntry,
  makeThreadResponse,
  makeTurnFailedEvent,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

describe("auto-continue plugin integration", () => {
  it("uses only public SDK imports", async () => {
    const scan = await experimental_scanPublicSdkOnly(packageRoot, {
      allow: [
        /^react$/u,
        /^react-dom$/u,
        /^@\//u,
        /^@radix-ui\//u,
        /^sonner$/u,
        /^clsx$/u,
        /^tailwind-merge$/u,
        /^class-variance-authority$/u,
        /^vaul$/u,
      ],
    });
    assert.deepEqual(scan.violations, []);
    assert.deepEqual(scan.privateDependencies, []);
  });

  it("retries failed pi turns when provider-retry declines", async () => {
    const thread = makeThreadResponse({
      id: "thr_pi_1",
      providerId: "pi",
      status: "error",
      title: "Review PR",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-continue",
      sdk: {
        threads: {
          get: async () => thread,
          interactions: { list: async () => [] },
          queue: { list: async () => [] },
          events: {
            list: async () => [
              {
                id: "evt_1",
                seq: 10,
                createdAt: Date.now(),
                threadId: thread.id,
                scope: { kind: "turn", turnId: "t1" },
                type: "provider/error",
                data: {
                  providerThreadId: "pi_1",
                  message: "Provider error",
                  detail: "ECONNRESET while streaming response",
                  errorInfo: {
                    category: "unknown",
                    providerCode: null,
                    httpStatusCode: null,
                  },
                },
              },
            ],
          },
          retry: async () => ({ ok: true }),
        },
        plugins: {
          callRpc: async () => ({
            requestId: "req_1",
            observedAt: Date.now(),
            decision: { kind: "decline", reason: "not-retryable" },
          }),
        },
      },
    });

    await plugin(bb);

    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: thread.id,
        requestId: "req_1",
        attemptNumber: 1,
        errorInfo: {
          category: "unknown",
          providerCode: null,
          httpStatusCode: null,
        },
      }),
    );

    const retryCalls = harness.inspection.sdk.callsTo("threads.retry");
    assert.equal(retryCalls.length, 1);
    const args = retryCalls[0]![0] as {
      threadId: string;
      turnRequestId?: string;
      sendAt?: number;
      reason?: string;
    };
    assert.equal(args.threadId, thread.id);
    assert.equal(args.turnRequestId, "req_1");
    assert.ok(typeof args.sendAt === "number" && args.sendAt > Date.now());
    assert.match(args.reason ?? "", /1\/6/);

    await harness.lifecycle.dispose();
  });

  it("defers when built-in provider-retry already scheduled a retry", async () => {
    const thread = makeThreadResponse({
      id: "thr_codex_1",
      providerId: "codex",
      status: "error",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-continue",
      sdk: {
        threads: {
          get: async () => thread,
          interactions: { list: async () => [] },
          queue: { list: async () => [] },
          events: { list: async () => [] },
          retry: async () => ({ ok: true }),
        },
        plugins: {
          callRpc: async () => ({
            requestId: "req_2",
            observedAt: Date.now(),
            decision: {
              kind: "retry",
              reason: "Provider overloaded",
              sendAt: Date.now() + 10_000,
            },
          }),
        },
      },
    });

    await plugin(bb);
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: thread.id,
        requestId: "req_2",
      }),
    );

    assert.equal(harness.inspection.sdk.callsTo("threads.retry").length, 0);
    const status = (await harness.behavior.callRpc("status", {
      threadId: thread.id,
    })) as { recentDecisions: Array<{ reason: string }> };
    assert.equal(
      status.recentDecisions[0]?.reason,
      "handled-by-provider-retry",
    );

    await harness.lifecycle.dispose();
  });

  it("skips fatal authentication errors and stops after maxAttempts", async () => {
    const thread = makeThreadResponse({
      id: "thr_fatal_1",
      providerId: "codex",
      status: "error",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-continue",
      settings: { maxAttempts: 2 },
      sdk: {
        threads: {
          get: async () => thread,
          interactions: { list: async () => [] },
          queue: { list: async () => [] },
          events: {
            list: async () => [
              {
                id: "evt_2",
                seq: 5,
                createdAt: Date.now(),
                threadId: thread.id,
                scope: { kind: "turn", turnId: "t1" },
                type: "turn/completed",
                data: {
                  providerThreadId: "p1",
                  status: "failed",
                  error: {
                    message:
                      "Your access token could not be refreshed because your refresh token was revoked.",
                  },
                },
              },
            ],
          },
          retry: async () => ({ ok: true }),
        },
        plugins: {
          callRpc: async () => null,
        },
      },
    });

    await plugin(bb);
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({ threadId: thread.id, requestId: "req_fatal" }),
    );

    assert.equal(harness.inspection.sdk.callsTo("threads.retry").length, 0);
    const snap = (await harness.behavior.callRpc("threadSnapshot", {
      threadId: thread.id,
    })) as { lastReason: string | null };
    assert.equal(snap.lastReason, "fatal-error");

    await harness.lifecycle.dispose();
  });

  it("nudges idle thread interrupted by host-connection-lost, and respects per-thread off mode", async () => {
    const thread = makeThreadResponse({
      id: "thr_idle_1",
      providerId: "acp-antigravity",
      status: "idle",
      title: "Deploy script",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-continue",
      sdk: {
        threads: {
          get: async () => thread,
          interactions: { list: async () => [] },
          experimental_backgroundTasks: { list: async () => [] },
          queue: { list: async () => [] },
          experimental_headState: async () => ({
            pendingTodos: null,
            providerCommands: null,
            sessionOptions: null,
            contextWindowUsage: null,
            modelFallback: null,
            planPromptMode: null,
            extensionStates: {},
          }),
          events: {
            list: async () => [
              {
                id: "evt_int",
                seq: 12,
                createdAt: Date.now(),
                threadId: thread.id,
                scope: { kind: "turn", turnId: "t1" },
                type: "system/thread/interrupted",
                data: {
                  reason: "host-daemon-restarted",
                  cause: "host-connection-lost",
                },
              },
            ],
          },
          send: async () => ({ ok: true, delivery: "queued" }),
        },
      },
    });

    await plugin(bb);
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Запускаю сборку...",
    });

    const sendCalls = harness.inspection.sdk.callsTo("threads.send");
    assert.equal(sendCalls.length, 1);

    // Turning thread mode to off via CLI blocks subsequent nudges
    const modeRes = await harness.behavior.runCli([
      "mode",
      thread.id,
      "off",
      "--json",
    ]);
    assert.equal(modeRes.exitCode, 0);

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Другой текст",
    });
    assert.equal(harness.inspection.sdk.callsTo("threads.send").length, 1);

    await harness.lifecycle.dispose();
  });

  it("marks thread exhausted past maxAttempts and resets on manual push", async () => {
    const thread = makeThreadResponse({
      id: "thr_exh_1",
      providerId: "pi",
      status: "error",
      title: "Flaky relay",
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-continue",
      settings: { maxAttempts: 2 },
      sdk: {
        threads: {
          get: async () => thread,
          interactions: { list: async () => [] },
          queue: { list: async () => [] },
          events: {
            list: async () => [
              {
                id: "evt_e",
                seq: 3,
                createdAt: Date.now(),
                threadId: thread.id,
                scope: { kind: "turn", turnId: "t1" },
                type: "provider/error",
                data: {
                  providerThreadId: "p1",
                  message: "502 Bad Gateway",
                  detail: "502 Bad Gateway",
                  errorInfo: {
                    category: "unknown",
                    providerCode: null,
                    httpStatusCode: 502,
                  },
                },
              },
            ],
          },
          retry: async () => ({ ok: true }),
        },
        plugins: {
          callRpc: async () => ({
            requestId: "req_exh",
            observedAt: Date.now(),
            decision: { kind: "decline", reason: "attempts-exhausted" },
          }),
        },
      },
    });

    await plugin(bb);
    await harness.behavior.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: thread.id,
        requestId: "req_exh",
        attemptNumber: 3,
      }),
    );

    assert.equal(harness.inspection.sdk.callsTo("threads.retry").length, 0);
    const snap = (await harness.behavior.callRpc("threadSnapshot", {
      threadId: thread.id,
    })) as { lastOutcome: string | null };
    assert.equal(snap.lastOutcome, "exhausted");

    const push = (await harness.behavior.callRpc("pushThread", {
      threadId: thread.id,
    })) as { action: string };
    assert.equal(push.action, "retried");
    assert.equal(harness.inspection.sdk.callsTo("threads.retry").length, 1);

    await harness.lifecycle.dispose();
  });

  it("omits archived and deleted threads from activeQueue in status", async () => {
    const liveThread = makeThreadResponse({
      id: "thr_live",
      providerId: "pi",
      status: "error",
      title: "Live thread",
      archivedAt: null,
      deletedAt: null,
    });
    const archivedThread = makeThreadResponse({
      id: "thr_archived",
      providerId: "codex",
      status: "error",
      title: "Archived thread",
      archivedAt: Date.now() - 60_000,
      deletedAt: null,
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-continue",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            threadId === liveThread.id ? liveThread : archivedThread,
          queue: {
            list: async () => [
              makeQueueEntry({
                id: "q_live",
                threadId: liveThread.id,
                payload: {
                  kind: "retry",
                  attempt: 1,
                  retryOfTurnRequestId: "req_live",
                  reason: "Retry live",
                },
              }),
              makeQueueEntry({
                id: "q_archived",
                threadId: archivedThread.id,
                payload: {
                  kind: "retry",
                  attempt: 1,
                  retryOfTurnRequestId: "req_arch",
                  reason: "Retry archived",
                },
              }),
            ],
          },
        },
      },
    });

    await plugin(bb);
    const summary = (await harness.behavior.callRpc("status", null)) as {
      activeQueue: Array<{ threadId: string }>;
    };

    assert.deepEqual(
      summary.activeQueue.map((item) => item.threadId),
      [liveThread.id],
    );

    await harness.lifecycle.dispose();
  });
});
