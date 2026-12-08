import { createHash } from "node:crypto";
import type { AutoContinueSettings, ThreadMode } from "./types.ts";

export interface ProviderErrorClassificationInput {
  category: string | null;
  httpStatusCode: number | null;
  providerCode: string | null;
  errorText: string;
}

export interface FatalPatternMatch {
  fatal: boolean;
  matchedPattern: string | null;
}

export interface PendingTodoItem {
  id: string;
  status: "completed" | "in_progress" | "pending";
  text: string;
}

export interface IdleStopInput {
  lastAssistantText: string | null;
  pendingTodos: readonly PendingTodoItem[] | null;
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
  fatalErrorPatterns: string;
}

export type IdleStopDecision =
  | {
      shouldNudge: true;
      kind:
        | "interrupted-host"
        | "interrupted-watchdog"
        | "idle-after-provider-error"
        | "empty-reply"
        | "truncated-code-fence"
        | "pending-todos"
        | "mid-task-pause";
      reason: string;
      detail: string | null;
      /** Interrupted turns count toward maxAttempts; heuristic nudges count toward maxIdleNudges. */
      countsAsErrorRecovery: boolean;
    }
  | {
      shouldNudge: false;
      reason: string;
      detail: string | null;
      /** True when the turn ended normally and counters should reset. */
      resetCounters: boolean;
    };

export function parseProviderAllowlist(raw: string): Set<string> | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "*" || trimmed.toLowerCase() === "all") {
    return null;
  }
  const items = trimmed
    .split(/[\s,;]+/u)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item !== "*");
  return items.length === 0 ? null : new Set(items);
}

export function isProviderAllowed(
  providerId: string | null | undefined,
  providersSetting: string,
): boolean {
  const allowlist = parseProviderAllowlist(providersSetting);
  if (allowlist === null) return true;
  if (!providerId) return false;
  return allowlist.has(providerId.trim().toLowerCase());
}

export function isErrorRetryEnabledForThread(
  settings: AutoContinueSettings,
  mode: ThreadMode,
): boolean {
  if (!settings.enabled) return false;
  if (mode === "off") return false;
  if (mode === "all" || mode === "errors-only") return true;
  return settings.retryOnError;
}

export function isIdleNudgeEnabledForThread(
  settings: AutoContinueSettings,
  mode: ThreadMode,
): boolean {
  if (!settings.enabled) return false;
  if (mode === "off" || mode === "errors-only") return false;
  if (mode === "all") return true;
  return settings.nudgeOnIdle;
}

export function parsePatternLines(raw: string): string[] {
  return raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function matchesSinglePattern(haystack: string, pattern: string): boolean {
  if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
    try {
      const regex = new RegExp(pattern.slice(1, -1), "iu");
      return regex.test(haystack);
    } catch {
      return haystack.toLowerCase().includes(pattern.toLowerCase());
    }
  }
  return haystack.toLowerCase().includes(pattern.toLowerCase());
}

export function matchFatalError(
  input: ProviderErrorClassificationInput,
  fatalErrorPatternsRaw: string,
): FatalPatternMatch {
  if (input.category === "authentication") {
    return { fatal: true, matchedPattern: "category:authentication" };
  }
  if (input.httpStatusCode === 401) {
    return { fatal: true, matchedPattern: "http:401" };
  }
  if (input.httpStatusCode === 403) {
    const lower = input.errorText.toLowerCase();
    // Cloudflare / transient gateway 403s can be retried; explicit permission/auth 403s are fatal.
    if (
      !lower.includes("cloudflare") &&
      !lower.includes("temporarily") &&
      !lower.includes("rate")
    ) {
      return { fatal: true, matchedPattern: "http:403" };
    }
  }

  const combined = [
    input.category ?? "",
    input.providerCode ?? "",
    input.httpStatusCode === null ? "" : `http ${input.httpStatusCode}`,
    input.errorText,
  ]
    .filter(Boolean)
    .join(" ");

  const patterns = parsePatternLines(fatalErrorPatternsRaw);
  for (const pattern of patterns) {
    if (matchesSinglePattern(combined, pattern)) {
      return { fatal: true, matchedPattern: pattern };
    }
  }

  return { fatal: false, matchedPattern: null };
}

export function computeBackoffSendAt(options: {
  attempt: number;
  initialDelaySeconds: number;
  maxDelaySeconds: number;
  nowMs: number;
  random: number;
  rateLimitResetAtMs?: number | null;
}): number {
  const safeAttempt = Math.max(1, Math.floor(options.attempt));
  const baseMs = Math.max(1_000, options.initialDelaySeconds * 1_000);
  const maxMs = Math.max(baseMs, options.maxDelaySeconds * 1_000);
  const jitterRatio = Math.max(0, Math.min(1, options.random)) * 0.2;

  if (
    typeof options.rateLimitResetAtMs === "number" &&
    Number.isFinite(options.rateLimitResetAtMs) &&
    options.rateLimitResetAtMs > options.nowMs
  ) {
    const waitUntilReset = options.rateLimitResetAtMs - options.nowMs;
    // Respect a known rate-limit reset when it falls within 2x maxDelay (up to 30 min).
    const maxRateLimitWait = Math.max(maxMs, 30 * 60_000);
    if (waitUntilReset <= maxRateLimitWait) {
      return (
        options.rateLimitResetAtMs +
        10_000 +
        Math.floor(Math.max(0, Math.min(1, options.random)) * 15_000)
      );
    }
  }

  const rawDelay = Math.min(maxMs, baseMs * 2 ** (safeAttempt - 1));
  const jitterMs = Math.floor(rawDelay * jitterRatio);
  return options.nowMs + rawDelay + jitterMs;
}

export function formatRetryReason(options: {
  attempt: number;
  maxAttempts: number;
  errorSummary: string | null;
}): string {
  const summary = truncateText(options.errorSummary?.trim() || "сбой хода", 72);
  return `Авто-продолжение (${options.attempt}/${options.maxAttempts}): ${summary}`;
}

export function truncateText(value: string, maxLength: number): string {
  const singleLine = value.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function hashNormalizedText(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return null;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function hasUnclosedCodeFence(text: string): boolean {
  const matches = text.match(/(^|\n)[ \t]*```/gu);
  return matches !== null && matches.length % 2 === 1;
}

function getLastMeaningfulParagraph(text: string): string {
  const paragraphs = text
    .split(/\n\s*\n/u)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return paragraphs.length > 0 ? paragraphs[paragraphs.length - 1]! : "";
}

const USER_INPUT_REQUEST_PATTERNS: readonly RegExp[] = [
  /\?\s*$/u,
  /(?:^|[\s.,:;!«»"'(—-])(подтверди(те)?|уточни(те)?|выбери(те)?|скажи(те)?|подскажи(те)?|нужно тво[её] решение|нужен (твой|ваш) ответ|жду (ответа|подтверждения|решения)|хочешь,? чтобы я|продолжать\?|продолжить\?)(?:$|[\s.,:;!?»"')—-])/iu,
  /\b(please confirm|would you like|should i|do you want|let me know|waiting for your|need your input|which option|could you clarify|please provide|please share)\b/iu,
];

const BLOCKER_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s.,:;!«»"'(—-])(не хватает прав|нет доступа|требуется (авторизация|логин|токен|ключ|пароль|captcha|капча)|заблокировано|невозможно продолжить без|отсутствует токен|нужен api[- ]?ключ)(?:$|[\s.,:;!?»"')—-])/iu,
  /\b(missing credentials?|api key (is )?(missing|required)|requires? (authentication|login|approval|permission)|blocked (by|on)|captcha|cannot proceed without)\b/iu,
];

const MID_TASK_ANNOUNCEMENT_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s.,:;!«»"'(—-])(сейчас|теперь|далее|дальше|следующим шагом)\s+(я\s+)?(проверю|посмотрю|открою|прочитаю|запущу|исправлю|обновлю|сделаю|добавлю|протестирую|соберу|перейду|изучу|проанализирую)/iu,
  /^(приступаю к|начинаю|перехожу к|продолжаю)\s+/iu,
  /\b(let me (now )?(check|read|inspect|open|run|fix|update|verify|test|look|search|investigate)|i['’]ll (now )?(check|read|inspect|open|run|fix|update|verify|test|implement|continue)|i will (now )?(check|read|inspect|open|run|fix|update|verify|test|implement|continue)|next[, ]+i['’]ll|now (checking|reading|running|updating|fixing|building|testing))\b/iu,
];

export function looksLikeWaitingForUser(text: string): boolean {
  const lastParagraph = getLastMeaningfulParagraph(text);
  if (lastParagraph.length === 0) return false;
  // Strip trailing quotes/markdown emphasis for punctuation check
  const cleaned = lastParagraph.replace(/[*_`"'»)\]]+$/gu, "").trim();
  for (const pattern of USER_INPUT_REQUEST_PATTERNS) {
    if (pattern.test(cleaned)) return true;
  }
  for (const pattern of BLOCKER_PATTERNS) {
    if (pattern.test(cleaned)) return true;
  }
  return false;
}

export function looksLikeMidTaskAnnouncement(text: string): boolean {
  const lastParagraph = getLastMeaningfulParagraph(text);
  if (lastParagraph.length === 0 || lastParagraph.length > 280) return false;
  if (looksLikeWaitingForUser(text)) return false;

  const trimmed = lastParagraph.trim();
  for (const pattern of MID_TASK_ANNOUNCEMENT_PATTERNS) {
    if (pattern.test(trimmed)) {
      return true;
    }
  }

  return false;
}

export function classifyIdleStop(input: IdleStopInput): IdleStopDecision {
  // 1. Always respect an explicit user stop.
  if (input.interruptionReason === "manual-stop") {
    return {
      shouldNudge: false,
      reason: "manual-stop",
      detail: "Пользователь остановил тред вручную.",
      resetCounters: true,
    };
  }

  if (input.interruptionReason === "host-removed") {
    return {
      shouldNudge: false,
      reason: "host-removed",
      detail: "Машина окружения была удалена.",
      resetCounters: true,
    };
  }

  // 2. High-confidence interruptions caused by network/host/provider stalls.
  if (input.interruptionReason === "host-daemon-restarted") {
    const detail =
      input.interruptionCause === "host-connection-lost"
        ? "Потеряно соединение с машиной (host-connection-lost)."
        : "Перезапустился демон машины во время выполнения хода.";
    return {
      shouldNudge: true,
      kind: "interrupted-host",
      reason:
        input.interruptionCause === "host-connection-lost"
          ? "host-connection-lost"
          : "host-daemon-restarted",
      detail,
      countsAsErrorRecovery: true,
    };
  }

  if (input.interruptionReason === "provider-turn-idle") {
    return {
      shouldNudge: true,
      kind: "interrupted-watchdog",
      reason: "provider-turn-idle",
      detail: "Ход провайдера завис и был прерван watchdog-таймером BB.",
      countsAsErrorRecovery: true,
    };
  }

  // 3. Provider emitted an error in the last turn, yet the thread landed in idle.
  if (
    input.providerErrorTextInLastTurn &&
    input.providerErrorTextInLastTurn.trim().length > 0
  ) {
    const fatalCheck = matchFatalError(
      {
        category: null,
        httpStatusCode: null,
        providerCode: null,
        errorText: input.providerErrorTextInLastTurn,
      },
      input.fatalErrorPatterns,
    );
    if (fatalCheck.fatal) {
      return {
        shouldNudge: false,
        reason: "fatal-error",
        detail: `Фатальная ошибка (${fatalCheck.matchedPattern}): ${truncateText(input.providerErrorTextInLastTurn, 160)}`,
        resetCounters: false,
      };
    }
    return {
      shouldNudge: true,
      kind: "idle-after-provider-error",
      reason: "idle-after-provider-error",
      detail: truncateText(input.providerErrorTextInLastTurn, 160),
      countsAsErrorRecovery: true,
    };
  }

  const trimmedText = (input.lastAssistantText ?? "").trim();

  // 4. Empty reply right after a turn actually started (silent stream EOF / drop).
  if (input.hadTurnStarted && trimmedText.length === 0) {
    return {
      shouldNudge: true,
      kind: "empty-reply",
      reason: "empty-reply",
      detail: input.hadToolActivityInLastTurn
        ? "Ход завершился без финального ответа после вызова инструментов."
        : "Ход завершился пустым ответом (вероятный обрыв стрима).",
      countsAsErrorRecovery: false,
    };
  }

  // 5. Unclosed code fence — classic mid-stream truncation.
  if (trimmedText.length > 0 && hasUnclosedCodeFence(trimmedText)) {
    return {
      shouldNudge: true,
      kind: "truncated-code-fence",
      reason: "truncated-code-fence",
      detail: "Ответ оборвался внутри незакрытого блока кода.",
      countsAsErrorRecovery: false,
    };
  }

  // 6. Never nudge when the agent asked the user a question or hit a real blocker.
  if (trimmedText.length > 0 && looksLikeWaitingForUser(trimmedText)) {
    return {
      shouldNudge: false,
      reason: "waiting-for-user",
      detail: "Агент ждёт ответа, подтверждения или решения пользователя.",
      resetCounters: true,
    };
  }

  // 7. Agent still has active/pending checklist items and didn't ask for input.
  const openTodos = (input.pendingTodos ?? []).filter(
    (item) => item.status === "in_progress" || item.status === "pending",
  );
  if (openTodos.length > 0) {
    const firstTodo = truncateText(openTodos[0]!.text, 100);
    return {
      shouldNudge: true,
      kind: "pending-todos",
      reason: "pending-todos",
      detail: `Остались незавершённые пункты плана (${openTodos.length}): ${firstTodo}`,
      countsAsErrorRecovery: false,
    };
  }

  // 8. Agent explicitly announced an immediate next step and stopped without acting.
  if (trimmedText.length > 0 && looksLikeMidTaskAnnouncement(trimmedText)) {
    return {
      shouldNudge: true,
      kind: "mid-task-pause",
      reason: "mid-task-pause",
      detail: `Агент остановился на промежуточном шаге: ${truncateText(getLastMeaningfulParagraph(trimmedText), 120)}`,
      countsAsErrorRecovery: false,
    };
  }

  return {
    shouldNudge: false,
    reason: "completed-normally",
    detail: null,
    resetCounters: true,
  };
}
