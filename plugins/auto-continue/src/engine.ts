import { z } from "zod";
import type {
  BbPluginApi,
  PluginTurnFailedEvent,
} from "@get-bb/plugin-sdk";

type ThreadEventRow = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>
>[number];
type ThreadResponse = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["get"]>
>;
import {
  classifyIdleStop,
  computeBackoffSendAt,
  formatRetryReason,
  hashNormalizedText,
  isErrorRetryEnabledForThread,
  isIdleNudgeEnabledForThread,
  isProviderAllowed,
  matchFatalError,
  truncateText,
  type PendingTodoItem,
} from "./policy.ts";
import { AutoContinueStorage } from "./storage.ts";
import type {
  ActiveQueueItem,
  AutoContinueSettings,
  DecisionRecord,
  PushResult,
  ScanResult,
  StatusSummary,
  ThreadMode,
  ThreadSnapshot,
  TriggerSource,
} from "./types.ts";

const providerRetryDiagnosticSchema = z
  .object({
    requestId: z.string(),
    observedAt: z.number(),
    decision: z.object({
      kind: z.enum(["decline", "retry"]),
      reason: z.string(),
      sendAt: z.number().optional(),
    }),
  })
  .nullable();

type ProviderRetryDiagnostic = z.infer<typeof providerRetryDiagnosticSchema>;

export interface EngineOptions {
  bb: BbPluginApi;
  storage: AutoContinueStorage;
  readSettings: () => Promise<AutoContinueSettings>;
  writeSettings: (patch: Partial<AutoContinueSettings>) => Promise<void>;
  now?: () => number;
  random?: () => number;
  providerRetryWaitMs?: number;
  providerRetryPollMs?: number;
  onStateChange?: (threadId?: string) => void;
}

function threadDisplayTitle(
  thread: Pick<ThreadResponse, "title" | "titleFallback"> | null,
): string | null {
  if (!thread) return null;
  const raw = thread.title?.trim() || thread.titleFallback?.trim() || "";
  return raw.length > 0 ? truncateText(raw, 90) : null;
}

function findRateLimitResetAtMs(
  rateLimits: PluginTurnFailedEvent["rateLimits"],
): number | null {
  if (!rateLimits || rateLimits.windows.length === 0) return null;
  const blocked = rateLimits.windows.filter((w) => w.status === "blocked");
  const candidates = (blocked.length > 0 ? blocked : rateLimits.windows)
    .map((w) => w.resetsAtMs)
    .filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms));
  return candidates.length === 0 ? null : Math.max(...candidates);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorDetailsFromEvents(events: readonly ThreadEventRow[]): {
  errorText: string;
  manualStop: boolean;
  latestRequestId: string | null;
} {
  const parts: string[] = [];
  let manualStop = false;
  let latestRequestId: string | null = null;

  // Events arrive newest-first when queried with order: "desc"
  for (const row of events) {
    if (row.type === "client/turn/requested") {
      if (latestRequestId === null && typeof row.data.requestId === "string") {
        latestRequestId = row.data.requestId;
      }
      // Stop inspecting past the start of the latest turn
      break;
    }

    if (row.type === "system/thread/interrupted") {
      if (row.data.reason === "manual-stop") {
        manualStop = true;
      }
      continue;
    }

    if (row.type === "provider/error") {
      const detail =
        typeof row.data.detail === "string" ? row.data.detail.trim() : "";
      const message =
        typeof row.data.message === "string" ? row.data.message.trim() : "";
      if (detail) parts.push(detail);
      else if (message) parts.push(message);
      continue;
    }

    if (row.type === "system/error") {
      const detail =
        typeof row.data.detail === "string" ? row.data.detail.trim() : "";
      const message =
        typeof row.data.message === "string" ? row.data.message.trim() : "";
      if (detail) parts.push(detail);
      else if (message) parts.push(message);
      continue;
    }

    if (row.type === "client/turn/rejected") {
      const message =
        "message" in row.data && typeof row.data.message === "string"
          ? row.data.message.trim()
          : "";
      if (message) parts.push(message);
      continue;
    }

    if (row.type === "turn/completed") {
      const errMsg = row.data.error?.message?.trim();
      if (errMsg) parts.push(errMsg);
    }
  }

  const deduped = Array.from(new Set(parts.filter((p) => p.length > 0)));
  return {
    errorText: deduped.join(" | "),
    manualStop,
    latestRequestId,
  };
}

function analyzeRecentTurnEventsForIdle(events: readonly ThreadEventRow[]): {
  interruptionReason:
    | "host-daemon-restarted"
    | "host-removed"
    | "manual-stop"
    | "provider-turn-idle"
    | null;
  interruptionCause: "host-connection-lost" | null;
  hadTurnStarted: boolean;
  hadToolActivityInLastTurn: boolean;
  providerErrorTextInLastTurn: string | null;
} {
  let interruptionReason:
    | "host-daemon-restarted"
    | "host-removed"
    | "manual-stop"
    | "provider-turn-idle"
    | null = null;
  let interruptionCause: "host-connection-lost" | null = null;
  let hadTurnStarted = false;
  let hadToolActivityInLastTurn = false;
  const errorParts: string[] = [];

  for (const row of events) {
    if (row.type === "system/thread/interrupted") {
      if (interruptionReason === null) {
        interruptionReason = row.data.reason;
        interruptionCause = row.data.cause ?? null;
      }
      hadTurnStarted = true;
      continue;
    }

    if (row.type === "system/provider-turn-watchdog") {
      if (interruptionReason === null) {
        interruptionReason = "provider-turn-idle";
      }
      hadTurnStarted = true;
      continue;
    }

    if (row.type === "provider/error") {
      const text =
        (typeof row.data.detail === "string" && row.data.detail.trim()) ||
        (typeof row.data.message === "string" && row.data.message.trim()) ||
        "";
      if (text) errorParts.push(text);
      continue;
    }

    if (row.type === "system/error") {
      const text =
        (typeof row.data.detail === "string" && row.data.detail.trim()) ||
        (typeof row.data.message === "string" && row.data.message.trim()) ||
        "";
      if (text) errorParts.push(text);
      continue;
    }

    if (row.type === "item/started" || row.type === "item/completed") {
      hadToolActivityInLastTurn = true;
      continue;
    }

    if (row.type === "turn/completed") {
      hadTurnStarted = true;
      continue;
    }

    if (row.type === "turn/started") {
      hadTurnStarted = true;
      // Reached start of the latest turn
      break;
    }

    if (row.type === "client/turn/requested") {
      break;
    }
  }

  const dedupedErrors = Array.from(new Set(errorParts));
  return {
    interruptionReason,
    interruptionCause,
    hadTurnStarted,
    hadToolActivityInLastTurn,
    providerErrorTextInLastTurn:
      dedupedErrors.length > 0 ? dedupedErrors.join(" | ") : null,
  };
}

export class AutoContinueEngine {
  private readonly bb: BbPluginApi;
  private readonly storage: AutoContinueStorage;
  private readonly readSettings: () => Promise<AutoContinueSettings>;
  private readonly writeSettings: (
    patch: Partial<AutoContinueSettings>,
  ) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly providerRetryWaitMs: number;
  private readonly providerRetryPollMs: number;
  private readonly onStateChange?: (threadId?: string) => void;
  private readonly threadLocks = new Map<string, Promise<void>>();

  constructor(options: EngineOptions) {
    this.bb = options.bb;
    this.storage = options.storage;
    this.readSettings = options.readSettings;
    this.writeSettings = options.writeSettings;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.providerRetryWaitMs = options.providerRetryWaitMs ?? 2_500;
    this.providerRetryPollMs = options.providerRetryPollMs ?? 250;
    this.onStateChange = options.onStateChange;
  }

  private async withThreadLock<T>(
    threadId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.threadLocks.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.threadLocks.set(threadId, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.threadLocks.get(threadId) === chained) {
        this.threadLocks.delete(threadId);
      }
    }
  }

  private notifyChange(threadId?: string): void {
    this.onStateChange?.(threadId);
  }

  private async safeGetThread(threadId: string): Promise<ThreadResponse | null> {
    try {
      return await this.bb.sdk.threads.get({ threadId });
    } catch {
      return null;
    }
  }

  private async safeListQueue(threadId?: string) {
    try {
      return await this.bb.sdk.threads.queue.list(
        threadId ? { threadId } : {},
      );
    } catch {
      return [];
    }
  }

  private async safeHasPendingInteraction(threadId: string): Promise<boolean> {
    try {
      const interactions = await this.bb.sdk.threads.interactions.list({
        threadId,
      });
      return interactions.some(
        (item) =>
          item.status === "pending" || item.status === "resolving",
      );
    } catch {
      return false;
    }
  }

  private async safeHasRunningBackgroundTasks(
    threadId: string,
  ): Promise<boolean> {
    try {
      const tasks =
        await this.bb.sdk.threads.experimental_backgroundTasks.list({
          threadId,
        });
      return Array.isArray(tasks) && tasks.length > 0;
    } catch {
      return false;
    }
  }

  private async safeListRecentEvents(
    threadId: string,
    limit: number,
  ): Promise<ThreadEventRow[]> {
    try {
      return await this.bb.sdk.threads.events.list({
        threadId,
        order: "desc",
        limit: String(limit),
      });
    } catch {
      return [];
    }
  }

  private async safeGetPendingTodos(
    threadId: string,
  ): Promise<readonly PendingTodoItem[] | null> {
    try {
      const head = await this.bb.sdk.threads.experimental_headState({
        threadId,
      });
      return head.pendingTodos?.items ?? null;
    } catch {
      return null;
    }
  }

  private async waitForProviderRetryDecision(
    threadId: string,
    requestId: string,
  ): Promise<ProviderRetryDiagnostic> {
    const deadline = this.now() + this.providerRetryWaitMs;
    while (true) {
      try {
        const diagnostic = await this.bb.sdk.plugins.callRpc({
          pluginId: "provider-retry",
          method: "decision.get",
          input: { threadId },
          outputSchema: providerRetryDiagnosticSchema,
        });
        if (diagnostic !== null && diagnostic.requestId === requestId) {
          return diagnostic;
        }
      } catch {
        // provider-retry is disabled, not installed, or unreachable — handle it ourselves
        return null;
      }

      if (this.now() >= deadline || this.providerRetryWaitMs <= 0) {
        return null;
      }
      await sleep(Math.min(this.providerRetryPollMs, Math.max(10, deadline - this.now())));
    }
  }

  async handleTurnFailed(
    event: PluginTurnFailedEvent,
    source: TriggerSource = "turn-failed",
  ): Promise<void> {
    await this.withThreadLock(event.threadId, async () => {
      const settings = await this.readSettings();
      const state = this.storage.getThreadState(event.threadId);
      const mode: ThreadMode = state?.mode ?? "default";

      const thread = await this.safeGetThread(event.threadId);
      const title = threadDisplayTitle(thread);
      const providerId = thread?.providerId ?? null;

      if (!isErrorRetryEnabledForThread(settings, mode)) {
        return;
      }

      if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) {
        return;
      }

      if (thread.visibility === "hidden" && !settings.includeHiddenThreads) {
        return;
      }

      if (thread.status !== "error") {
        return;
      }

      if (!isProviderAllowed(providerId, settings.providers)) {
        this.recordSkip(event.threadId, title, providerId, source, "provider-filtered", `Провайдер ${providerId ?? "unknown"} не входит в фильтр.`);
        return;
      }

      if (await this.safeHasPendingInteraction(event.threadId)) {
        this.recordSkip(event.threadId, title, providerId, source, "pending-interaction", "Тред ждёт ответа пользователя на интерактивный запрос.");
        return;
      }

      // Coordinate with built-in provider-retry so we never duplicate a scheduled retry
      if (source === "turn-failed") {
        const builtinDecision = await this.waitForProviderRetryDecision(
          event.threadId,
          event.requestId,
        );
        if (builtinDecision?.decision.kind === "retry") {
          this.recordSkip(
            event.threadId,
            title,
            providerId,
            source,
            "handled-by-provider-retry",
            `Встроенный provider-retry уже запланировал повтор (${builtinDecision.decision.reason}).`,
          );
          return;
        }
      }

      const existingQueue = await this.safeListQueue(event.threadId);
      if (existingQueue.length > 0) {
        this.recordSkip(
          event.threadId,
          title,
          providerId,
          source,
          "already-queued",
          "В очереди треда уже есть запланированное сообщение или повтор.",
        );
        return;
      }

      const recentEvents = await this.safeListRecentEvents(event.threadId, 20);
      const { errorText, manualStop } =
        extractErrorDetailsFromEvents(recentEvents);

      if (manualStop) {
        this.storage.resetThreadCounters(event.threadId, this.now());
        this.recordSkip(
          event.threadId,
          title,
          providerId,
          source,
          "manual-stop",
          "Тред был остановлен пользователем вручную.",
        );
        return;
      }

      const fatalCheck = matchFatalError(
        {
          category: event.errorInfo?.category ?? null,
          httpStatusCode: event.errorInfo?.httpStatusCode ?? null,
          providerCode: event.errorInfo?.providerCode ?? null,
          errorText,
        },
        settings.fatalErrorPatterns,
      );

      if (fatalCheck.fatal) {
        const detail = `Фатальная ошибка (${fatalCheck.matchedPattern}): ${truncateText(errorText || event.errorInfo?.category || "unknown", 180)}`;
        this.storage.upsertThreadState(
          event.threadId,
          {
            lastRequestId: event.requestId,
            lastOutcome: "skipped",
            lastReason: "fatal-error",
            lastDetail: detail,
            lastScheduledAt: null,
          },
          this.now(),
        );
        this.storage.recordDecision({
          threadId: event.threadId,
          threadTitle: title,
          providerId,
          source,
          kind: "skipped",
          reason: "fatal-error",
          detail,
          attempt: null,
          maxAttempts: settings.maxAttempts,
          scheduledFor: null,
          createdAt: this.now(),
        });
        this.bb.log.info(
          `Auto-continue skipped ${event.threadId} (fatal-error: ${fatalCheck.matchedPattern}).`,
        );
        this.notifyChange(event.threadId);
        return;
      }

      const nextAttempt = Math.max(
        event.attemptNumber,
        (state?.consecutiveErrorAttempts ?? 0) + 1,
      );

      if (nextAttempt > settings.maxAttempts) {
        const detail = `Исчерпан лимит авто-попыток (${settings.maxAttempts}): ${truncateText(errorText || event.errorInfo?.category || "сбой хода", 180)}`;
        this.storage.upsertThreadState(
          event.threadId,
          {
            consecutiveErrorAttempts: settings.maxAttempts,
            lastRequestId: event.requestId,
            lastOutcome: "exhausted",
            lastReason: "attempts-exhausted",
            lastDetail: detail,
            lastScheduledAt: null,
          },
          this.now(),
        );
        this.storage.recordDecision({
          threadId: event.threadId,
          threadTitle: title,
          providerId,
          source,
          kind: "exhausted",
          reason: "attempts-exhausted",
          detail,
          attempt: nextAttempt,
          maxAttempts: settings.maxAttempts,
          scheduledFor: null,
          createdAt: this.now(),
        });
        this.bb.log.warn(
          `Auto-continue exhausted ${settings.maxAttempts} attempts for ${event.threadId}.`,
        );
        this.notifyChange(event.threadId);
        return;
      }

      const nowMs = this.now();
      const sendAt = computeBackoffSendAt({
        attempt: nextAttempt,
        initialDelaySeconds: settings.initialDelaySeconds,
        maxDelaySeconds: settings.maxDelaySeconds,
        nowMs,
        random: this.random(),
        rateLimitResetAtMs: findRateLimitResetAtMs(event.rateLimits),
      });

      const summary =
        errorText ||
        (event.errorInfo?.httpStatusCode
          ? `HTTP ${event.errorInfo.httpStatusCode}`
          : event.errorInfo?.category) ||
        "сетевой/провайдерский сбой";
      const reason = formatRetryReason({
        attempt: nextAttempt,
        maxAttempts: settings.maxAttempts,
        errorSummary: summary,
      });

      try {
        await this.bb.sdk.threads.retry({
          threadId: event.threadId,
          turnRequestId: event.requestId,
          sendAt,
          reason,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.bb.log.warn(
          `Auto-continue failed to schedule retry for ${event.threadId}: ${msg}`,
        );
        this.recordSkip(
          event.threadId,
          title,
          providerId,
          source,
          "retry-call-failed",
          truncateText(msg, 180),
        );
        return;
      }

      const detail = truncateText(summary, 200);
      this.storage.upsertThreadState(
        event.threadId,
        {
          consecutiveErrorAttempts: nextAttempt,
          lastRequestId: event.requestId,
          lastOutcome: "scheduled-retry",
          lastReason: event.errorInfo?.category ?? "error-retry",
          lastDetail: detail,
          lastScheduledAt: sendAt,
        },
        nowMs,
      );
      this.storage.recordDecision({
        threadId: event.threadId,
        threadTitle: title,
        providerId,
        source,
        kind: "scheduled-retry",
        reason: event.errorInfo?.category ?? "error-retry",
        detail,
        attempt: nextAttempt,
        maxAttempts: settings.maxAttempts,
        scheduledFor: sendAt,
        createdAt: nowMs,
      });

      this.bb.log.info(
        `Scheduled retry ${nextAttempt}/${settings.maxAttempts} for ${event.threadId} at ${new Date(sendAt).toISOString()} (${detail}).`,
      );
      this.notifyChange(event.threadId);
    });
  }

  async handleThreadIdle(
    thread: ThreadResponse,
    lastAssistantText: string | null,
  ): Promise<void> {
    await this.withThreadLock(thread.id, async () => {
      const settings = await this.readSettings();
      const state = this.storage.getThreadState(thread.id);
      const mode: ThreadMode = state?.mode ?? "default";
      const title = threadDisplayTitle(thread);
      const providerId = thread.providerId;

      if (thread.archivedAt !== null || thread.deletedAt !== null) {
        return;
      }

      if (thread.visibility === "hidden" && !settings.includeHiddenThreads) {
        return;
      }

      if (!isProviderAllowed(providerId, settings.providers)) {
        return;
      }

      if (!isIdleNudgeEnabledForThread(settings, mode)) {
        // Still reset error attempts when a thread cleanly reaches idle
        if ((state?.consecutiveErrorAttempts ?? 0) > 0) {
          this.storage.resetThreadCounters(thread.id, this.now());
          this.notifyChange(thread.id);
        }
        return;
      }

      if (
        thread.queuedMessageCount > 0 ||
        thread.activeBackgroundAgentCount > 0
      ) {
        return;
      }

      if (await this.safeHasPendingInteraction(thread.id)) {
        return;
      }

      if (await this.safeHasRunningBackgroundTasks(thread.id)) {
        return;
      }

      const existingQueue = await this.safeListQueue(thread.id);
      if (existingQueue.length > 0) {
        return;
      }

      const [recentEvents, pendingTodos] = await Promise.all([
        this.safeListRecentEvents(thread.id, 25),
        this.safeGetPendingTodos(thread.id),
      ]);

      const turnAnalysis = analyzeRecentTurnEventsForIdle(recentEvents);
      const decision = classifyIdleStop({
        lastAssistantText,
        pendingTodos,
        interruptionReason: turnAnalysis.interruptionReason,
        interruptionCause: turnAnalysis.interruptionCause,
        hadTurnStarted: turnAnalysis.hadTurnStarted,
        hadToolActivityInLastTurn: turnAnalysis.hadToolActivityInLastTurn,
        providerErrorTextInLastTurn: turnAnalysis.providerErrorTextInLastTurn,
        fatalErrorPatterns: settings.fatalErrorPatterns,
      });

      const nowMs = this.now();

      if (!decision.shouldNudge) {
        if (
          decision.resetCounters &&
          ((state?.consecutiveErrorAttempts ?? 0) > 0 ||
            (state?.consecutiveIdleNudges ?? 0) > 0 ||
            state?.lastOutcome === "exhausted")
        ) {
          this.storage.resetThreadCounters(thread.id, nowMs);
          this.notifyChange(thread.id);
        }

        if (
          decision.reason === "manual-stop" ||
          decision.reason === "fatal-error"
        ) {
          this.storage.recordDecision({
            threadId: thread.id,
            threadTitle: title,
            providerId,
            source: "thread-idle",
            kind: "skipped",
            reason: decision.reason,
            detail: decision.detail,
            attempt: null,
            maxAttempts: null,
            scheduledFor: null,
            createdAt: nowMs,
          });
          this.notifyChange(thread.id);
        }
        return;
      }

      // Loop protection: never nudge twice on the exact same non-empty final reply
      const textHash = hashNormalizedText(lastAssistantText);
      if (
        !decision.countsAsErrorRecovery &&
        textHash !== null &&
        state?.lastIdleTextHash === textHash
      ) {
        this.recordSkip(
          thread.id,
          title,
          providerId,
          "thread-idle",
          "repeated-response",
          "Агент повторил тот же самый ответ — авто-продолжение остановлено, чтобы избежать цикла.",
        );
        return;
      }

      const budgetLimit = decision.countsAsErrorRecovery
        ? settings.maxAttempts
        : Math.min(settings.maxAttempts, settings.maxIdleNudges);

      const nextCount = decision.countsAsErrorRecovery
        ? (state?.consecutiveErrorAttempts ?? 0) + 1
        : (state?.consecutiveIdleNudges ?? 0) + 1;

      if (nextCount > budgetLimit) {
        const detail = `Исчерпан лимит авто-продолжений (${budgetLimit}) для ${decision.reason}.`;
        this.storage.upsertThreadState(
          thread.id,
          {
            lastOutcome: "exhausted",
            lastReason: "idle-limit-reached",
            lastDetail: detail,
            lastScheduledAt: null,
          },
          nowMs,
        );
        this.storage.recordDecision({
          threadId: thread.id,
          threadTitle: title,
          providerId,
          source: "thread-idle",
          kind: "exhausted",
          reason: "idle-limit-reached",
          detail,
          attempt: nextCount,
          maxAttempts: budgetLimit,
          scheduledFor: null,
          createdAt: nowMs,
        });
        this.notifyChange(thread.id);
        return;
      }

      const sendAt = decision.countsAsErrorRecovery
        ? computeBackoffSendAt({
            attempt: nextCount,
            initialDelaySeconds: settings.initialDelaySeconds,
            maxDelaySeconds: settings.maxDelaySeconds,
            nowMs,
            random: this.random(),
          })
        : nowMs + Math.max(5, settings.idleDelaySeconds) * 1_000;

      const prompt =
        settings.idleNudgePrompt.trim() ||
        "Продолжай выполнение задачи с того места, где остановился.";

      try {
        await this.bb.sdk.threads.send({
          threadId: thread.id,
          mode: "queue-if-active",
          sendAt,
          input: [{ type: "text", text: prompt, mentions: [] }],
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.bb.log.warn(
          `Auto-continue failed to schedule idle nudge for ${thread.id}: ${msg}`,
        );
        this.recordSkip(
          thread.id,
          title,
          providerId,
          "thread-idle",
          "nudge-send-failed",
          truncateText(msg, 180),
        );
        return;
      }

      this.storage.upsertThreadState(
        thread.id,
        {
          consecutiveErrorAttempts: decision.countsAsErrorRecovery
            ? nextCount
            : 0,
          consecutiveIdleNudges: decision.countsAsErrorRecovery
            ? (state?.consecutiveIdleNudges ?? 0)
            : nextCount,
          lastIdleTextHash: textHash,
          lastOutcome: "scheduled-nudge",
          lastReason: decision.reason,
          lastDetail: decision.detail,
          lastScheduledAt: sendAt,
        },
        nowMs,
      );
      this.storage.recordDecision({
        threadId: thread.id,
        threadTitle: title,
        providerId,
        source: "thread-idle",
        kind: "scheduled-nudge",
        reason: decision.reason,
        detail: decision.detail,
        attempt: nextCount,
        maxAttempts: budgetLimit,
        scheduledFor: sendAt,
        createdAt: nowMs,
      });

      this.bb.log.info(
        `Scheduled idle nudge ${nextCount}/${budgetLimit} for ${thread.id} (${decision.reason}) at ${new Date(sendAt).toISOString()}.`,
      );
      this.notifyChange(thread.id);
    });
  }

  async handleUserDispatched(
    threadId: string,
    originPluginId: string | null,
    initiator: string,
  ): Promise<void> {
    if (originPluginId === this.bb.pluginId) return;
    if (initiator !== "user") return;
    const state = this.storage.getThreadState(threadId);
    if (
      state &&
      (state.consecutiveErrorAttempts > 0 ||
        state.consecutiveIdleNudges > 0 ||
        state.lastOutcome === "exhausted")
    ) {
      this.storage.resetThreadCounters(threadId, this.now());
      this.notifyChange(threadId);
    }
  }

  async handleMessageCancelled(
    threadId: string,
    originPluginId: string | null,
    payloadKind: string,
  ): Promise<void> {
    if (originPluginId !== this.bb.pluginId && payloadKind !== "retry") return;
    const thread = await this.safeGetThread(threadId);
    const nowMs = this.now();
    this.storage.upsertThreadState(
      threadId,
      {
        lastOutcome: "cancelled",
        lastReason: "cancelled-by-user",
        lastDetail: "Запланированный авто-повтор был отменён пользователем.",
        lastScheduledAt: null,
      },
      nowMs,
    );
    this.storage.recordDecision({
      threadId,
      threadTitle: threadDisplayTitle(thread),
      providerId: thread?.providerId ?? null,
      source: "message-cancelled",
      kind: "cancelled",
      reason: "cancelled-by-user",
      detail: "Запланированный авто-повтор был отменён.",
      attempt: null,
      maxAttempts: null,
      scheduledFor: null,
      createdAt: nowMs,
    });
    this.notifyChange(threadId);
  }

  async handleThreadDeleted(threadId: string): Promise<void> {
    this.storage.deleteThreadState(threadId);
    this.notifyChange(threadId);
  }

  async scanStuckThreads(): Promise<ScanResult> {
    const settings = await this.readSettings();
    if (!settings.enabled || !settings.retryOnError) {
      return { scanned: 0, scheduled: 0, skipped: 0, details: [] };
    }

    type ThreadListRow = Awaited<
      ReturnType<BbPluginApi["sdk"]["threads"]["list"]>
    >[number];
    let threads: ThreadListRow[] = [];
    try {
      threads = await this.bb.sdk.threads.list({
        archived: false,
        includeHidden: settings.includeHiddenThreads,
        limit: 100,
      });
    } catch (error) {
      this.bb.log.warn(
        `Watchdog failed to list threads: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { scanned: 0, scheduled: 0, skipped: 0, details: [] };
    }

    const cutoffMs =
      this.now() - Math.max(1, settings.watchdogLookbackMinutes) * 60_000;
    const candidates = threads.filter(
      (t) =>
        t.status === "error" &&
        t.archivedAt === null &&
        t.deletedAt === null &&
        t.queuedWork === "none" &&
        t.updatedAt >= cutoffMs,
    );

    const details: ScanResult["details"] = [];
    let scheduled = 0;
    let skipped = 0;

    for (const thread of candidates) {
      const state = this.storage.getThreadState(thread.id);
      const mode: ThreadMode = state?.mode ?? "default";
      if (!isErrorRetryEnabledForThread(settings, mode)) {
        skipped++;
        details.push({
          threadId: thread.id,
          outcome: "skipped",
          reason: "disabled-for-thread",
        });
        continue;
      }

      if (
        state?.lastOutcome === "exhausted" ||
        state?.lastOutcome === "cancelled" ||
        (state?.lastOutcome === "skipped" &&
          (state.lastReason === "fatal-error" ||
            state.lastReason === "manual-stop"))
      ) {
        skipped++;
        details.push({
          threadId: thread.id,
          outcome: "skipped",
          reason: state.lastReason ?? state.lastOutcome,
        });
        continue;
      }

      const recentEvents = await this.safeListRecentEvents(thread.id, 20);
      const { latestRequestId } = extractErrorDetailsFromEvents(recentEvents);
      if (!latestRequestId) {
        skipped++;
        details.push({
          threadId: thread.id,
          outcome: "skipped",
          reason: "no-turn-request-id",
        });
        continue;
      }

      if (
        state?.lastRequestId === latestRequestId &&
        state.lastOutcome === "scheduled-retry"
      ) {
        skipped++;
        details.push({
          threadId: thread.id,
          outcome: "skipped",
          reason: "already-handled",
        });
        continue;
      }

      const beforeCount = this.storage.listDecisions({
        threadId: thread.id,
        limit: 1,
      })[0]?.id;

      await this.handleTurnFailed(
        {
          threadId: thread.id,
          requestId: latestRequestId,
          turnId: null,
          errorInfo: null,
          inputAccepted: true,
          rateLimits: null,
          attemptNumber: (state?.consecutiveErrorAttempts ?? 0) + 1,
          originPluginId: null,
        },
        "watchdog",
      );

      const latestDecision = this.storage.listDecisions({
        threadId: thread.id,
        limit: 1,
      })[0];

      if (
        latestDecision &&
        latestDecision.id !== beforeCount &&
        latestDecision.kind === "scheduled-retry"
      ) {
        scheduled++;
        details.push({
          threadId: thread.id,
          outcome: "scheduled",
          reason: latestDecision.reason,
        });
      } else {
        skipped++;
        details.push({
          threadId: thread.id,
          outcome: "skipped",
          reason: latestDecision?.reason ?? "skipped",
        });
      }
    }

    return {
      scanned: candidates.length,
      scheduled,
      skipped,
      details,
    };
  }

  async pushThreadNow(threadId: string): Promise<PushResult> {
    return this.withThreadLock(threadId, async () => {
      const settings = await this.readSettings();
      const thread = await this.safeGetThread(threadId);
      if (!thread) {
        return { threadId, action: "skipped", reason: "thread-not-found" };
      }

      const title = threadDisplayTitle(thread);
      const nowMs = this.now();

      // Reset attempts so a manual push gives the thread a fresh budget
      this.storage.resetThreadCounters(threadId, nowMs);

      // If a retry is already queued, send it immediately
      const queued = await this.safeListQueue(threadId);
      if (queued.length > 0) {
        const first = queued[0]!;
        await this.bb.sdk.threads.queuedMessages.send({
          threadId,
          queuedMessageId: first.id,
          mode: "auto",
        });
        this.storage.recordDecision({
          threadId,
          threadTitle: title,
          providerId: thread.providerId,
          source: "manual",
          kind: "manual-push",
          reason: "sent-queued-now",
          detail: "Отправлена ожидающая запись из очереди.",
          attempt: 1,
          maxAttempts: settings.maxAttempts,
          scheduledFor: nowMs,
          createdAt: nowMs,
        });
        this.notifyChange(threadId);
        return {
          threadId,
          action: first.payload.kind === "retry" ? "retried" : "nudged",
          reason: "sent-queued-now",
        };
      }

      if (thread.status === "error") {
        await this.bb.sdk.threads.retry({
          threadId,
          reason: "Ручной перезапуск (Auto Continue)",
        });
        this.storage.upsertThreadState(
          threadId,
          {
            consecutiveErrorAttempts: 1,
            lastOutcome: "manual-push",
            lastReason: "manual-retry",
            lastDetail: "Запущен повтор упавшего хода вручную.",
            lastScheduledAt: nowMs,
          },
          nowMs,
        );
        this.storage.recordDecision({
          threadId,
          threadTitle: title,
          providerId: thread.providerId,
          source: "manual",
          kind: "manual-push",
          reason: "manual-retry",
          detail: "Запущен повтор упавшего хода вручную.",
          attempt: 1,
          maxAttempts: settings.maxAttempts,
          scheduledFor: nowMs,
          createdAt: nowMs,
        });
        this.notifyChange(threadId);
        return { threadId, action: "retried", reason: "manual-retry" };
      }

      if (thread.status === "idle") {
        const prompt =
          settings.idleNudgePrompt.trim() ||
          "Продолжай выполнение задачи с того места, где остановился.";
        await this.bb.sdk.threads.send({
          threadId,
          mode: "auto",
          input: [{ type: "text", text: prompt, mentions: [] }],
        });
        this.storage.upsertThreadState(
          threadId,
          {
            consecutiveIdleNudges: 1,
            lastOutcome: "manual-push",
            lastReason: "manual-nudge",
            lastDetail: "Отправлена команда продолжить работу.",
            lastScheduledAt: nowMs,
          },
          nowMs,
        );
        this.storage.recordDecision({
          threadId,
          threadTitle: title,
          providerId: thread.providerId,
          source: "manual",
          kind: "manual-push",
          reason: "manual-nudge",
          detail: "Отправлена команда продолжить работу.",
          attempt: 1,
          maxAttempts: settings.maxIdleNudges,
          scheduledFor: nowMs,
          createdAt: nowMs,
        });
        this.notifyChange(threadId);
        return { threadId, action: "nudged", reason: "manual-nudge" };
      }

      return {
        threadId,
        action: "skipped",
        reason: `thread-status-${thread.status}`,
      };
    });
  }

  async setThreadMode(threadId: string, mode: ThreadMode): Promise<ThreadSnapshot> {
    this.storage.upsertThreadState(threadId, { mode }, this.now());
    this.notifyChange(threadId);
    return this.getThreadSnapshot(threadId);
  }

  async resetThread(threadId: string): Promise<ThreadSnapshot> {
    this.storage.resetThreadCounters(threadId, this.now());
    this.notifyChange(threadId);
    return this.getThreadSnapshot(threadId);
  }

  async setGlobalEnabled(enabled: boolean): Promise<boolean> {
    await this.writeSettings({ enabled });
    this.notifyChange();
    return enabled;
  }

  async getThreadSnapshot(threadId: string): Promise<ThreadSnapshot> {
    const settings = await this.readSettings();
    const state = this.storage.getThreadState(threadId);
    return {
      threadId,
      globalEnabled: settings.enabled,
      mode: state?.mode ?? "default",
      consecutiveErrorAttempts: state?.consecutiveErrorAttempts ?? 0,
      consecutiveIdleNudges: state?.consecutiveIdleNudges ?? 0,
      maxAttempts: settings.maxAttempts,
      maxIdleNudges: settings.maxIdleNudges,
      lastOutcome: state?.lastOutcome ?? null,
      lastReason: state?.lastReason ?? null,
      lastDetail: state?.lastDetail ?? null,
      lastScheduledAt: state?.lastScheduledAt ?? null,
      updatedAt: state?.updatedAt ?? null,
    };
  }

  getThreadModes(threadIds: readonly string[]): Record<string, ThreadMode> {
    return this.storage.getThreadModes(threadIds);
  }

  listDecisions(options?: {
    threadId?: string;
    limit?: number;
  }): DecisionRecord[] {
    return this.storage.listDecisions(options);
  }

  async getStatusSummary(threadId?: string): Promise<StatusSummary> {
    const settings = await this.readSettings();
    const queuedRows = await this.safeListQueue(threadId);
    const activeQueue: ActiveQueueItem[] = [];

    for (const row of queuedRows) {
      const isOurs =
        row.originPluginId === this.bb.pluginId ||
        row.payload.kind === "retry";
      if (!isOurs) continue;
      const thread = await this.safeGetThread(row.threadId);
      if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) {
        continue;
      }
      const reason =
        row.payload.kind === "retry"
          ? (row.payload.reason ?? null)
          : "Запланированное продолжение (Auto Continue)";
      activeQueue.push({
        queuedMessageId: row.id,
        threadId: row.threadId,
        threadTitle: threadDisplayTitle(thread),
        providerId: thread.providerId,
        kind: row.payload.kind === "retry" ? "retry" : "message",
        sendAt: row.sendAt,
        reason,
      });
    }

    return {
      enabled: settings.enabled,
      retryOnError: settings.retryOnError,
      nudgeOnIdle: settings.nudgeOnIdle,
      maxAttempts: settings.maxAttempts,
      maxIdleNudges: settings.maxIdleNudges,
      providers: settings.providers,
      activeQueue,
      exhaustedThreads: this.storage.listExhaustedThreads(20),
      recentDecisions: this.storage.listDecisions({
        ...(threadId ? { threadId } : {}),
        limit: 30,
      }),
      stats: this.storage.getStats24h(this.now()),
    };
  }

  private recordSkip(
    threadId: string,
    threadTitle: string | null,
    providerId: string | null,
    source: TriggerSource,
    reason: string,
    detail: string,
  ): void {
    const nowMs = this.now();
    this.storage.recordDecision({
      threadId,
      threadTitle,
      providerId,
      source,
      kind: "skipped",
      reason,
      detail,
      attempt: null,
      maxAttempts: null,
      scheduledFor: null,
      createdAt: nowMs,
    });
    this.notifyChange(threadId);
  }
}
