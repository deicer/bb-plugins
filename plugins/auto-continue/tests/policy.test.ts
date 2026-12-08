import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyIdleStop,
  computeBackoffSendAt,
  isErrorRetryEnabledForThread,
  isIdleNudgeEnabledForThread,
  isProviderAllowed,
  matchFatalError,
} from "../src/policy.ts";
import {
  DEFAULT_FATAL_ERROR_PATTERNS,
  DEFAULT_IDLE_NUDGE_PROMPT,
  type AutoContinueSettings,
} from "../src/types.ts";

const baseSettings: AutoContinueSettings = {
  enabled: true,
  retryOnError: true,
  nudgeOnIdle: true,
  maxAttempts: 6,
  maxIdleNudges: 3,
  initialDelaySeconds: 15,
  maxDelaySeconds: 300,
  idleDelaySeconds: 20,
  watchdogLookbackMinutes: 60,
  providers: "",
  idleNudgePrompt: DEFAULT_IDLE_NUDGE_PROMPT,
  fatalErrorPatterns: DEFAULT_FATAL_ERROR_PATTERNS,
  includeHiddenThreads: false,
};

describe("provider allowlist and thread modes", () => {
  it("allows all providers when setting is empty or wildcard", () => {
    assert.equal(isProviderAllowed("pi", ""), true);
    assert.equal(isProviderAllowed("acp-antigravity", "*"), true);
    assert.equal(isProviderAllowed("codex", "all"), true);
  });

  it("filters by comma/space-separated provider list case-insensitively", () => {
    assert.equal(isProviderAllowed("pi", "pi, acp-antigravity"), true);
    assert.equal(isProviderAllowed("ACP-ANTIGRAVITY", "pi, acp-antigravity"), true);
    assert.equal(isProviderAllowed("codex", "pi, acp-antigravity"), false);
  });

  it("respects per-thread mode overrides", () => {
    assert.equal(isErrorRetryEnabledForThread(baseSettings, "off"), false);
    assert.equal(isIdleNudgeEnabledForThread(baseSettings, "off"), false);
    assert.equal(isErrorRetryEnabledForThread(baseSettings, "errors-only"), true);
    assert.equal(isIdleNudgeEnabledForThread(baseSettings, "errors-only"), false);
    assert.equal(
      isIdleNudgeEnabledForThread({ ...baseSettings, nudgeOnIdle: false }, "all"),
      true,
    );
    assert.equal(
      isErrorRetryEnabledForThread({ ...baseSettings, enabled: false }, "all"),
      false,
    );
  });
});

describe("fatal error matching", () => {
  it("flags authentication, revoked token, billing, and context-length errors as fatal", () => {
    assert.equal(
      matchFatalError(
        {
          category: "authentication",
          httpStatusCode: null,
          providerCode: null,
          errorText: "Login failed",
        },
        DEFAULT_FATAL_ERROR_PATTERNS,
      ).fatal,
      true,
    );

    assert.equal(
      matchFatalError(
        {
          category: "unknown",
          httpStatusCode: null,
          providerCode: null,
          errorText:
            "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
        },
        DEFAULT_FATAL_ERROR_PATTERNS,
      ).fatal,
      true,
    );

    assert.equal(
      matchFatalError(
        {
          category: "unknown",
          httpStatusCode: 400,
          providerCode: "context_length_exceeded",
          errorText: "Maximum context length exceeded",
        },
        DEFAULT_FATAL_ERROR_PATTERNS,
      ).fatal,
      true,
    );
  });

  it("treats network drops, 502s, stream disconnects, and unknown provider hiccups as retryable", () => {
    for (const errorText of [
      "ECONNRESET socket hang up",
      "502 Bad Gateway from clirelay",
      "fetch failed: ETIMEDOUT",
      "stream disconnected unexpectedly",
      "Provider error: overloaded",
    ]) {
      const res = matchFatalError(
        {
          category: "unknown",
          httpStatusCode: null,
          providerCode: null,
          errorText,
        },
        DEFAULT_FATAL_ERROR_PATTERNS,
      );
      assert.equal(res.fatal, false, `Expected retryable for: ${errorText}`);
    }
  });

  it("supports custom /regex/ fatal patterns", () => {
    const res = matchFatalError(
      {
        category: "unknown",
        httpStatusCode: null,
        providerCode: null,
        errorText: "fatal_custom_code_999 happened",
      },
      "/fatal_custom_code_\\d+/",
    );
    assert.equal(res.fatal, true);
  });
});

describe("backoff calculation", () => {
  it("doubles delay per attempt and caps at maxDelaySeconds", () => {
    const nowMs = 1_000_000;
    const t1 = computeBackoffSendAt({
      attempt: 1,
      initialDelaySeconds: 15,
      maxDelaySeconds: 60,
      nowMs,
      random: 0,
    });
    const t2 = computeBackoffSendAt({
      attempt: 2,
      initialDelaySeconds: 15,
      maxDelaySeconds: 60,
      nowMs,
      random: 0,
    });
    const t4 = computeBackoffSendAt({
      attempt: 4,
      initialDelaySeconds: 15,
      maxDelaySeconds: 60,
      nowMs,
      random: 0,
    });
    assert.equal(t1 - nowMs, 15_000);
    assert.equal(t2 - nowMs, 30_000);
    assert.equal(t4 - nowMs, 60_000);
  });

  it("respects a nearby rate limit reset window", () => {
    const nowMs = 1_000_000;
    const resetAt = nowMs + 120_000;
    const sendAt = computeBackoffSendAt({
      attempt: 1,
      initialDelaySeconds: 15,
      maxDelaySeconds: 300,
      nowMs,
      random: 0,
      rateLimitResetAtMs: resetAt,
    });
    assert.equal(sendAt, resetAt + 10_000);
  });
});

describe("classifyIdleStop", () => {
  const baseIdle = {
    lastAssistantText: "Готово, изменения внесены и тесты прошли.",
    pendingTodos: null,
    interruptionReason: null,
    interruptionCause: null,
    hadTurnStarted: true,
    hadToolActivityInLastTurn: true,
    providerErrorTextInLastTurn: null,
    fatalErrorPatterns: DEFAULT_FATAL_ERROR_PATTERNS,
  } as const;

  it("never nudges after manual-stop", () => {
    const res = classifyIdleStop({
      ...baseIdle,
      lastAssistantText: "",
      interruptionReason: "manual-stop",
    });
    assert.equal(res.shouldNudge, false);
    assert.equal(res.reason, "manual-stop");
  });

  it("nudges after host-connection-lost and provider-turn-idle", () => {
    const hostDrop = classifyIdleStop({
      ...baseIdle,
      interruptionReason: "host-daemon-restarted",
      interruptionCause: "host-connection-lost",
    });
    assert.equal(hostDrop.shouldNudge, true);
    if (hostDrop.shouldNudge) {
      assert.equal(hostDrop.countsAsErrorRecovery, true);
      assert.equal(hostDrop.reason, "host-connection-lost");
    }

    const watchdog = classifyIdleStop({
      ...baseIdle,
      interruptionReason: "provider-turn-idle",
    });
    assert.equal(watchdog.shouldNudge, true);
    if (watchdog.shouldNudge) {
      assert.equal(watchdog.countsAsErrorRecovery, true);
      assert.equal(watchdog.reason, "provider-turn-idle");
    }
  });

  it("nudges on empty reply, unclosed code fence, open todos, and mid-task pauses", () => {
    const empty = classifyIdleStop({ ...baseIdle, lastAssistantText: "   " });
    assert.equal(empty.shouldNudge, true);
    assert.equal(empty.reason, "empty-reply");

    const truncated = classifyIdleStop({
      ...baseIdle,
      lastAssistantText: "Вот исправленный код:\n```ts\nconst x = 1;",
    });
    assert.equal(truncated.shouldNudge, true);
    assert.equal(truncated.reason, "truncated-code-fence");

    const todos = classifyIdleStop({
      ...baseIdle,
      lastAssistantText: "Первый шаг выполнен.",
      pendingTodos: [
        { id: "1", status: "completed", text: "Step 1" },
        { id: "2", status: "in_progress", text: "Step 2" },
      ],
    });
    assert.equal(todos.shouldNudge, true);
    assert.equal(todos.reason, "pending-todos");

    const midTask = classifyIdleStop({
      ...baseIdle,
      lastAssistantText: "Файл найден.\n\nСейчас проверю реализацию контроллера и запущу тесты.",
    });
    assert.equal(midTask.shouldNudge, true);
    assert.equal(midTask.reason, "mid-task-pause");
  });

  it("does not nudge when assistant asks a question or reports a blocker, even with open todos", () => {
    const question = classifyIdleStop({
      ...baseIdle,
      lastAssistantText: "Нашёл два варианта миграции. Какой вариант выбрать?",
      pendingTodos: [{ id: "1", status: "pending", text: "Run migration" }],
    });
    assert.equal(question.shouldNudge, false);
    assert.equal(question.reason, "waiting-for-user");

    const blocker = classifyIdleStop({
      ...baseIdle,
      lastAssistantText: "Невозможно продолжить без API-ключа: отсутствует токен доступа.",
      pendingTodos: [{ id: "1", status: "pending", text: "Deploy" }],
    });
    assert.equal(blocker.shouldNudge, false);
    assert.equal(blocker.reason, "waiting-for-user");
  });

  it("does not nudge on normal completion", () => {
    const normal = classifyIdleStop(baseIdle);
    assert.equal(normal.shouldNudge, false);
    assert.equal(normal.reason, "completed-normally");
  });
});
