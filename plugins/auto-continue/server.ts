import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerCli } from "./src/cli.ts";
import { AutoContinueEngine } from "./src/engine.ts";
import { registerRpc } from "./src/rpc.ts";
import { AutoContinueStorage } from "./src/storage.ts";
import {
  DEFAULT_FATAL_ERROR_PATTERNS,
  DEFAULT_IDLE_NUDGE_PROMPT,
  type AutoContinueSettings,
} from "./src/types.ts";

const WATCHDOG_INITIAL_DELAY_MS = 5_000;
const WATCHDOG_INTERVAL_MS = 120_000;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Включить авто-продолжение",
      description:
        "Глобальный переключатель плагина. Можно также ставить на паузу из панели настроек или CLI.",
      default: true,
    },
    retryOnError: {
      type: "boolean",
      label: "Перезапускать при сбоях (error / turn.failed)",
      description:
        "Подхватывает упавшие ходы, которые пропустил встроенный provider-retry (сетевые обрывы, таймауты, ошибки pi/clirelay/acp-antigravity и т.д.).",
      default: true,
    },
    nudgeOnIdle: {
      type: "boolean",
      label: "Продолжать при тихих остановках (idle)",
      description:
        "Допинывает треды, прерванные обрывом связи с хостом/watchdog, пустым ответом, оборванным блоком кода, незакрытыми задачами или паузой на полпути. Не трогает ручной Stop и вопросы пользователю.",
      default: true,
    },
    maxAttempts: {
      type: "number",
      label: "Максимум авто-попыток на один ход",
      description:
        "Сколько раз подряд перезапускать один и тот же упавший/прерванный ход до остановки.",
      default: 6,
      experimental_schema: z.number().int().min(1).max(30),
    },
    maxIdleNudges: {
      type: "number",
      label: "Максимум допинываний idle подряд",
      description:
        "Защита от зацикливания для эвристических idle-остановок (не ограничивается ниже 1, не превышает общий лимит попыток).",
      default: 3,
      experimental_schema: z.number().int().min(1).max(20),
    },
    initialDelaySeconds: {
      type: "number",
      label: "Начальная задержка повтора (сек)",
      description:
        "Пауза перед первой повторной попыткой. На каждой следующей попытке задержка удваивается до максимума.",
      default: 15,
      experimental_schema: z.number().int().min(5).max(300),
    },
    maxDelaySeconds: {
      type: "number",
      label: "Максимальная задержка backoff (сек)",
      description: "Потолок задержки при экспоненциальном росте паузы.",
      default: 300,
      experimental_schema: z.number().int().min(15).max(3600),
    },
    idleDelaySeconds: {
      type: "number",
      label: "Задержка перед допиныванием idle (сек)",
      description:
        "Обратный отсчёт в очереди треда перед отправкой сообщения «продолжай», чтобы успеть отменить при желании.",
      default: 20,
      experimental_schema: z.number().int().min(5).max(300),
    },
    watchdogLookbackMinutes: {
      type: "number",
      label: "Окно проверки зависших тредов (мин)",
      description:
        "При старте BB и периодическом сканировании подхватываются треды в статусе error не старше указанного времени.",
      default: 60,
      experimental_schema: z.number().int().min(5).max(1440),
    },
    providers: {
      type: "string",
      label: "Провайдеры (пусто = все)",
      description:
        "Список провайдеров через запятую (например: pi, acp-antigravity, codex, claude-code). Оставьте пустым или «*» для всех провайдеров.",
      default: "",
      experimental_schema: z.string().max(1024),
    },
    idleNudgePrompt: {
      type: "string",
      label: "Текст сообщения для продолжения idle",
      description:
        "Сообщение, которое ставится в очередь для тихо остановившегося треда.",
      default: DEFAULT_IDLE_NUDGE_PROMPT,
      experimental_schema: z.string().min(1).max(1000),
    },
    fatalErrorPatterns: {
      type: "string",
      label: "Фатальные ошибки (не перезапускать)",
      description:
        "По одной подстроке или /regex/ на строку. Если текст ошибки совпадает, повтор не выполняется.",
      default: DEFAULT_FATAL_ERROR_PATTERNS,
      experimental_multiline: true,
      experimental_schema: z.string().max(8192),
    },
    includeHiddenThreads: {
      type: "boolean",
      label: "Включать скрытые фоновые треды",
      description:
        "Если включено, авто-продолжение распространяется и на скрытые (hidden) рабочие треды.",
      default: false,
    },
  });

  const readSettings = async (): Promise<AutoContinueSettings> => {
    const values = await settings.get();
    return {
      enabled: values.enabled,
      retryOnError: values.retryOnError,
      nudgeOnIdle: values.nudgeOnIdle,
      maxAttempts: values.maxAttempts,
      maxIdleNudges: values.maxIdleNudges,
      initialDelaySeconds: values.initialDelaySeconds,
      maxDelaySeconds: values.maxDelaySeconds,
      idleDelaySeconds: values.idleDelaySeconds,
      watchdogLookbackMinutes: values.watchdogLookbackMinutes,
      providers: values.providers,
      idleNudgePrompt: values.idleNudgePrompt,
      fatalErrorPatterns: values.fatalErrorPatterns,
      includeHiddenThreads: values.includeHiddenThreads,
    };
  };

  const writeSettings = async (
    patch: Partial<AutoContinueSettings>,
  ): Promise<void> => {
    await settings.experimental_set(patch);
  };

  const storage = new AutoContinueStorage(bb);

  const notifyStateChange = (threadId?: string): void => {
    const tags = threadId ? ["status", "modes", `thread:${threadId}`] : ["status", "modes"];
    bb.rpc.experimental_invalidate(tags);
    bb.realtime.publish("state-changed", {
      threadId: threadId ?? null,
      at: Date.now(),
    });
  };

  const engine = new AutoContinueEngine({
    bb,
    storage,
    readSettings,
    writeSettings,
    onStateChange: notifyStateChange,
  });

  settings.onChange(() => {
    notifyStateChange();
  });

  bb.events.on("turn.failed", async (event) => {
    await engine.handleTurnFailed(event, "turn-failed");
  });

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    await engine.handleThreadIdle(thread, lastAssistantText);
  });

  bb.events.on("message.dispatched", async ({ entry }) => {
    await engine.handleUserDispatched(
      entry.threadId,
      entry.originPluginId,
      entry.initiator,
    );
  });

  bb.events.on("message.cancelled", async ({ entry }) => {
    await engine.handleMessageCancelled(
      entry.threadId,
      entry.originPluginId,
      entry.payload.kind,
    );
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    await engine.handleThreadDeleted(thread.id);
  });

  bb.background.service("watchdog", {
    async start(signal) {
      await sleepAbortable(WATCHDOG_INITIAL_DELAY_MS, signal);
      while (!signal.aborted) {
        try {
          const result = await engine.scanStuckThreads();
          if (result.scheduled > 0) {
            bb.log.info(
              `Watchdog scheduled ${result.scheduled} retry(s) across ${result.scanned} errored thread(s).`,
            );
          }
        } catch (error) {
          bb.log.warn(
            `Watchdog scan failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        await sleepAbortable(WATCHDOG_INTERVAL_MS, signal);
      }
    },
  });

  registerRpc(bb, engine);
  registerCli(bb, engine);
}
