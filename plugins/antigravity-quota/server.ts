import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { extractAntigravityAcpCommands, isAntigravityProviderId } from "./lib/agy.ts";
import {
  hostContract,
  ledgerStateSchema,
  rpcContract,
  type Dashboard,
  type LedgerState,
  type TurnCostEntry,
} from "./lib/contract.ts";
import {
  applyQuotaSnapshot,
  buildDashboard,
  emptyLedgerState,
  type AttributionMode,
  type TurnContext,
} from "./lib/ledger.ts";

export { rpcContract };

const LEDGER_KV_KEY = "ledger:v1";
const POLL_COOLDOWN_MS = 4_000;
const STALE_DASHBOARD_MS = 60_000;

function formatPct(value: number): string {
  return value >= 10 ? `${value.toFixed(1)}%` : `${value.toFixed(2)}%`;
}

export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const activeThreads = new Set<string>();
  const pendingMidTurnDeltas = new Map<string, TurnCostEntry["deltas"][number]>();
  let lastTurnEndedAt = 0;
  let staleRefreshInFlight = false;
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function syncActiveThreads(): Promise<number> {
    try {
      const listed = await bb.sdk.threads.list({ archived: false, includeHidden: true });
      activeThreads.clear();
      for (const thread of listed) {
        if (thread.status === "active" && isAntigravityProviderId(thread.providerId)) {
          activeThreads.add(thread.id);
        }
      }
    } catch {
      // Keep existing in-memory set if thread listing temporarily fails.
    }
    return activeThreads.size;
  }

  function recordMidTurnDeltas(prev: LedgerState, next: LedgerState): void {
    for (const [bucketId, nextBucket] of Object.entries(next.current)) {
      const prevBucket = prev.current[bucketId];
      const delta = prevBucket && prevBucket.startedAt === nextBucket.startedAt
        ? Math.round(Math.max(0, nextBucket.myUsedPct - prevBucket.myUsedPct) * 10_000) / 10_000
        : nextBucket.myUsedPct;
      if (delta <= 0) continue;
      const existing = pendingMidTurnDeltas.get(bucketId);
      pendingMidTurnDeltas.set(bucketId, {
        bucketId,
        group: nextBucket.group,
        window: nextBucket.window,
        deltaPct: Math.round(((existing?.deltaPct ?? 0) + delta) * 10_000) / 10_000,
      });
    }
  }

  async function readState(): Promise<LedgerState> {
    const raw = await bb.storage.kv.get<unknown>(LEDGER_KV_KEY);
    if (raw === undefined || raw === null) return emptyLedgerState();
    const parsed = ledgerStateSchema.safeParse(raw);
    if (!parsed.success) {
      bb.log.warn(`stored quota ledger failed schema validation, falling back to empty state: ${parsed.error.message}`);
      return emptyLedgerState();
    }
    return parsed.data;
  }

  async function writeState(state: LedgerState): Promise<void> {
    await bb.storage.kv.set(LEDGER_KV_KEY, state);
    bb.rpc.experimental_invalidate(["antigravity-quota"]);
    bb.realtime.publish("quota-updated", { at: state.lastPollAt ?? Date.now() });
  }

  async function readAntigravityPreferredCommands(signal?: AbortSignal): Promise<string[]> {
    const getSettings = bb.sdk.plugins?.getSettings;
    if (typeof getSettings !== "function") return [];
    try {
      const settings = await getSettings({ pluginId: "provider-acp", signal });
      return extractAntigravityAcpCommands(settings.values?.customAgents);
    } catch {
      return [];
    }
  }

  async function resolveHostId(preferredHostId?: string | null): Promise<string | null> {
    if (preferredHostId) return preferredHostId;
    try {
      const config = await bb.sdk.system.config();
      return config.primaryHostId ?? null;
    } catch {
      return null;
    }
  }

  async function pollLocked(options: {
    mode: AttributionMode;
    countTurn?: boolean;
    force?: boolean;
    hostId?: string | null;
    turn?: TurnContext;
    signal?: AbortSignal;
  }): Promise<LedgerState> {
    const current = await readState();
    const now = Date.now();
    if (!options.force && current.lastPollAt !== null && now - current.lastPollAt < POLL_COOLDOWN_MS) {
      return current;
    }

    const hostId = await resolveHostId(options.hostId);
    if (!hostId) {
      const next: LedgerState = {
        ...current,
        lastPollAt: now,
        lastError: "Основной компьютер с установленным agy CLI не найден.",
      };
      await writeState(next);
      return next;
    }

    let snapshot;
    try {
      const preferredCommands = await readAntigravityPreferredCommands(options.signal);
      snapshot = await host.call(
        "readQuota",
        preferredCommands.length ? { preferredCommands } : {},
        { hostId, signal: options.signal, timeoutMs: 30_000 },
      );
    } catch {
      const next: LedgerState = {
        ...current,
        lastPollAt: now,
        lastError: "Не удалось прочитать квоту Google Antigravity на выбранном компьютере.",
      };
      await writeState(next);
      return next;
    }

    if (snapshot.status !== "ok") {
      const next: LedgerState = {
        ...current,
        lastPollAt: snapshot.observedAt,
        lastError: snapshot.message,
      };
      await writeState(next);
      return next;
    }

    const effectiveMode: AttributionMode = current.trackingSince === null ? "baseline" : options.mode;
    const countTurn = effectiveMode === "me" ? (options.countTurn ?? true) : false;
    const priorTurnDeltas = countTurn ? Array.from(pendingMidTurnDeltas.values()) : undefined;
    const next = applyQuotaSnapshot(current, snapshot, effectiveMode, options.turn, {
      countTurn,
      priorTurnDeltas,
    });
    if (effectiveMode === "me") {
      if (countTurn) {
        pendingMidTurnDeltas.clear();
      } else {
        recordMidTurnDeltas(current, next);
      }
    }
    await writeState(next);
    return next;
  }

  function scheduleStaleRefreshIfNeeded(state: LedgerState): void {
    if (staleRefreshInFlight) return;
    if (state.lastPollAt !== null && Date.now() - state.lastPollAt < STALE_DASHBOARD_MS) return;
    staleRefreshInFlight = true;
    void enqueue(async () => {
      const activeCount = await syncActiveThreads();
      if (activeCount > 0) {
        return pollLocked({ mode: "me", countTurn: false, force: false });
      }
      if (Date.now() - lastTurnEndedAt < 30_000) {
        return readState();
      }
      return pollLocked({ mode: "others", force: false });
    })
      .catch((cause: unknown) => {
        bb.log.warn(`background dashboard quota refresh failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      })
      .finally(() => {
        staleRefreshInFlight = false;
      });
  }

  async function getDashboard(triggerStaleRefresh = false): Promise<Dashboard> {
    const state = await readState();
    if (triggerStaleRefresh) {
      scheduleStaleRefreshIfNeeded(state);
    }
    return buildDashboard(state, activeThreads.size);
  }

  async function resolveThreadHostId(environmentId: string | null | undefined): Promise<string | null> {
    if (!environmentId) return null;
    try {
      const env = await bb.sdk.environments.get({ environmentId });
      return env.hostId ?? null;
    } catch {
      return null;
    }
  }

  bb.rpc.register(defineRpcContract(rpcContract), {
    dashboard: async () => getDashboard(true),
    refresh: async (_input, context) => {
      const state = await enqueue(async () => {
        const activeCount = await syncActiveThreads();
        return pollLocked({
          mode: activeCount > 0 ? "me" : "others",
          countTurn: false,
          force: true,
          signal: context.experimental_signal,
        });
      });
      return buildDashboard(state, activeThreads.size);
    },
    reset: async () => {
      const state = await enqueue(async () => {
        pendingMidTurnDeltas.clear();
        const fresh = emptyLedgerState();
        await writeState(fresh);
        return pollLocked({ mode: "baseline", force: true });
      });
      return buildDashboard(state, activeThreads.size);
    },
  });

  // Mark Antigravity threads as active without polling mid-flight (an agy /usage call
  // takes ~3-5s and could otherwise race with the turn's first LLM call and misattribute
  // our own usage to "others"). Periodic polling runs every 2 minutes in both active ("me")
  // and idle ("others") states.
  bb.events.on("thread.active", ({ thread }) => {
    if (!isAntigravityProviderId(thread.providerId)) return;
    activeThreads.add(thread.id);
  });

  for (const event of ["thread.archived", "thread.deleted"] as const) {
    bb.events.on(event, ({ thread }) => {
      activeThreads.delete(thread.id);
    });
  }

  // Post-turn snapshot attributes quota spent during our BB turn to "me".
  for (const event of ["thread.idle", "thread.failed"] as const) {
    bb.events.on(event, async ({ thread }) => {
      if (!isAntigravityProviderId(thread.providerId)) return;
      activeThreads.delete(thread.id);
      lastTurnEndedAt = Date.now();
      const hostId = await resolveThreadHostId(thread.environmentId);
      const threadTitle = (thread.title || thread.titleFallback || thread.id).slice(0, 140);
      await enqueue(() =>
        pollLocked({
          mode: "me",
          countTurn: true,
          force: true,
          hostId,
          turn: { threadId: thread.id, threadTitle },
        }),
      ).catch((cause: unknown) => {
        bb.log.warn(`post-turn quota snapshot failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      });
    });
  }

  // Periodic background poll updates personal usage live during long active turns
  // and catches family/other-device usage and window resets while idle.
  bb.background.schedule("poll-quota", "*/2 * * * *", async () => {
    await enqueue(async () => {
      const activeCount = await syncActiveThreads();
      if (activeCount > 0) {
        return pollLocked({ mode: "me", countTurn: false, force: false });
      }
      if (Date.now() - lastTurnEndedAt < 30_000) {
        return readState();
      }
      return pollLocked({ mode: "others", force: false });
    }).catch((cause: unknown) => {
      bb.log.warn(`scheduled quota poll failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
  });

  // Take an initial snapshot shortly after load so the dashboard has data right away,
  // seeding any already-active Antigravity threads first so reloads mid-turn never misattribute.
  bb.background.service("initial-snapshot", {
    start: async (signal) => {
      const activeCount = await syncActiveThreads();
      const state = await readState();
      if (state.trackingSince === null || state.lastPollAt === null || Date.now() - state.lastPollAt > 5 * 60_000) {
        await enqueue(() =>
          pollLocked({
            mode: activeCount > 0 ? "me" : "others",
            countTurn: false,
            force: false,
            signal,
          }),
        ).catch((cause: unknown) => {
          if (!signal.aborted) {
            bb.log.warn(`initial quota snapshot failed: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        });
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) { resolve(); return; }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });

  bb.cli.register({
    name: "antigravity-quota",
    summary: "Личный и семейный расход квоты Google Antigravity (5ч / неделя)",
    run: async (argv) => {
      const json = argv.includes("--json");
      const sub = argv.find((arg) => !arg.startsWith("-")) ?? "status";
      if (sub === "refresh") {
        const state = await enqueue(async () => {
          const activeCount = await syncActiveThreads();
          return pollLocked({ mode: activeCount > 0 ? "me" : "others", countTurn: false, force: true });
        });
        const dashboard = buildDashboard(state, activeThreads.size);
        return { exitCode: 0, stdout: json ? JSON.stringify(dashboard, null, 2) : formatCliSummary(dashboard) };
      }
      if (sub === "reset") {
        const state = await enqueue(async () => {
          pendingMidTurnDeltas.clear();
          await writeState(emptyLedgerState());
          return pollLocked({ mode: "baseline", force: true });
        });
        const dashboard = buildDashboard(state, activeThreads.size);
        return {
          exitCode: 0,
          stdout: json ? JSON.stringify(dashboard, null, 2) : `Статистика сброшена.\n\n${formatCliSummary(dashboard)}`,
        };
      }
      if (sub === "status") {
        const dashboard = await getDashboard(false);
        return { exitCode: 0, stdout: json ? JSON.stringify(dashboard, null, 2) : formatCliSummary(dashboard) };
      }
      return { exitCode: 1, stderr: `Неизвестная команда: ${sub}. Используйте: status, refresh, reset` };
    },
  });
}

function formatCliSummary(dashboard: Dashboard): string {
  const lines: string[] = [];
  if (dashboard.lastError) lines.push(`Ошибка: ${dashboard.lastError}`);
  if (dashboard.groups.length === 0) {
    lines.push("Данных о квоте пока нет. Выполните `bb antigravity-quota refresh`.");
    return lines.join("\n");
  }
  for (const group of dashboard.groups) {
    lines.push(`=== ${group.group} ===`);
    if (group.fiveHour) {
      lines.push(
        `  5ч: осталось ${formatPct(group.fiveHour.lastRemainingPct)} | я: ${formatPct(group.fiveHour.myUsedPct)} | остальные: ${formatPct(group.fiveHour.othersUsedPct)}` +
        (group.fiveHour.baselineUsedPct > 0 ? ` | до учёта: ${formatPct(group.fiveHour.baselineUsedPct)}` : ""),
      );
    }
    if (group.weekly) {
      lines.push(
        `  Неделя: осталось ${formatPct(group.weekly.lastRemainingPct)} | я: ${formatPct(group.weekly.myUsedPct)} | остальные: ${formatPct(group.weekly.othersUsedPct)}` +
        (group.weekly.baselineUsedPct > 0 ? ` | до учёта: ${formatPct(group.weekly.baselineUsedPct)}` : ""),
      );
    }
  }
  return lines.join("\n");
}
