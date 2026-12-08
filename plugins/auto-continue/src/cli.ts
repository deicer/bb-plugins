import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import type { AutoContinueEngine } from "./engine.ts";
import { THREAD_MODES, type DecisionRecord, type ThreadMode } from "./types.ts";

const jsonOption = {
  type: "boolean" as const,
  description: "Вывести результат в машиночитаемом JSON",
};

function requireThreadId(
  positional: string | undefined,
  ctxThreadId: string | undefined,
  command: string,
): string {
  const id = positional ?? ctxThreadId;
  if (!id) {
    throw new PluginCliError(
      `Нужен threadId: bb auto-continue ${command} <thread-id>`,
      {
        code: "missing_thread_id",
        exitCode: 2,
      },
    );
  }
  return id;
}

function formatTime(ms: number | null): string {
  if (ms === null) return "—";
  return new Date(ms).toISOString();
}

function formatDecisionLine(item: DecisionRecord): string {
  const attemptStr =
    item.attempt !== null && item.maxAttempts !== null
      ? ` [${item.attempt}/${item.maxAttempts}]`
      : "";
  const title = item.threadTitle ? ` (${item.threadTitle})` : "";
  const detail = item.detail ? ` — ${item.detail}` : "";
  return `${formatTime(item.createdAt)}\t${item.threadId}${title}\t${item.kind}\t${item.reason}${attemptStr}${detail}`;
}

export function registerCli(
  bb: BbPluginApi,
  engine: AutoContinueEngine,
): void {
  bb.cli.register(
    defineCli({
      name: "auto-continue",
      summary: "Авто-продолжение и перезапуск остановившихся тредов BB",
      description:
        "Управляет автоматическим перезапуском тредов после сетевых/провайдерских сбоев и тихих остановок в idle.",
      usageErrorExitCode: 2,
      commands: {
        status: cliCommand({
          summary: "Показать статус плагина, активную очередь и последние решения",
          positionals: [
            {
              name: "thread-id",
              description: "Необязательный ID треда для фильтрации",
            },
          ],
          options: { json: jsonOption },
          async run(input) {
            const threadId = input.positionals["thread-id"];
            const summary = await engine.getStatusSummary(threadId);
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify(summary, null, 2)}\n`,
              };
            }
            const lines: string[] = [
              `Статус: ${summary.enabled ? "ВКЛ" : "ПАУЗА"} | Сбои: ${summary.retryOnError ? "да" : "нет"} | Тихие остановки (idle): ${summary.nudgeOnIdle ? "да" : "нет"}`,
              `Лимиты: до ${summary.maxAttempts} повторов сбоя, до ${summary.maxIdleNudges} допинываний idle | Провайдеры: ${summary.providers.trim() || "все"}`,
              `За 24ч: повторов=${summary.stats.totalRetries24h}, idle-продолжений=${summary.stats.totalNudges24h}, пропусков=${summary.stats.totalSkipped24h}, исчерпано=${summary.stats.totalExhausted24h}`,
            ];
            if (summary.activeQueue.length > 0) {
              lines.push("", "В очереди:");
              for (const q of summary.activeQueue) {
                lines.push(
                  `  - ${q.threadId} (${q.providerId ?? "?"}) [${q.kind}] @ ${formatTime(q.sendAt)} — ${q.reason ?? ""}`,
                );
              }
            }
            if (summary.exhaustedThreads.length > 0) {
              lines.push("", "Исчерпан лимит попыток:");
              for (const t of summary.exhaustedThreads) {
                lines.push(
                  `  - ${t.threadId}: ${t.lastDetail ?? t.lastReason ?? "exhausted"}`,
                );
              }
            }
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),

        history: cliCommand({
          summary: "Показать журнал решений авто-продолжения",
          options: {
            thread: {
              type: "string",
              description: "Фильтр по ID треда",
            },
            limit: {
              type: "integer",
              min: 1,
              max: 200,
              default: 20,
              description: "Количество записей (1..200)",
            },
            json: jsonOption,
          },
          async run(input) {
            const limit = Math.max(
              1,
              Math.min(200, Math.floor(input.options.limit)),
            );
            const decisions = engine.listDecisions({
              threadId: input.options.thread,
              limit,
            });
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify({ decisions }, null, 2)}\n`,
              };
            }
            if (decisions.length === 0) {
              return { exitCode: 0, stdout: "Журнал решений пуст.\n" };
            }
            return {
              exitCode: 0,
              stdout: `${decisions.map(formatDecisionLine).join("\n")}\n`,
            };
          },
        }),

        mode: cliCommand({
          summary: "Задать режим авто-продолжения для конкретного треда",
          positionals: [
            {
              name: "thread-id",
              description: "ID треда",
              required: true,
            },
            {
              name: "mode",
              description: "Режим: default | all | errors-only | off",
              required: true,
            },
          ],
          options: { json: jsonOption },
          async run(input) {
            const threadId = input.positionals["thread-id"];
            const rawMode = input.positionals.mode;
            if (!THREAD_MODES.includes(rawMode as ThreadMode)) {
              throw new PluginCliError(
                `Неверный режим "${rawMode}". Допустимые: ${THREAD_MODES.join(", ")}.`,
                { code: "invalid_mode", exitCode: 2 },
              );
            }
            const snapshot = await engine.setThreadMode(
              threadId,
              rawMode as ThreadMode,
            );
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify(snapshot, null, 2)}\n`,
              };
            }
            return {
              exitCode: 0,
              stdout: `Режим для ${threadId} установлен: ${snapshot.mode}.\n`,
            };
          },
        }),

        push: cliCommand({
          summary: "Вручную перезапустить упавший или продолжить остановленный тред",
          positionals: [
            {
              name: "thread-id",
              description: "ID треда (по умолчанию текущий тред)",
            },
          ],
          options: { json: jsonOption },
          async run(input, ctx) {
            const threadId = requireThreadId(
              input.positionals["thread-id"],
              ctx.threadId,
              "push",
            );
            const result = await engine.pushThreadNow(threadId);
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify(result, null, 2)}\n`,
              };
            }
            return {
              exitCode: 0,
              stdout: `${threadId}: ${result.action} (${result.reason}).\n`,
            };
          },
        }),

        reset: cliCommand({
          summary: "Сбросить счётчик авто-попыток для треда",
          positionals: [
            {
              name: "thread-id",
              description: "ID треда (по умолчанию текущий тред)",
            },
          ],
          options: { json: jsonOption },
          async run(input, ctx) {
            const threadId = requireThreadId(
              input.positionals["thread-id"],
              ctx.threadId,
              "reset",
            );
            const snapshot = await engine.resetThread(threadId);
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify(snapshot, null, 2)}\n`,
              };
            }
            return {
              exitCode: 0,
              stdout: `Счётчики авто-продолжения для ${threadId} сброшены.\n`,
            };
          },
        }),

        scan: cliCommand({
          summary: "Просканировать недавние треды в статусе error и запланировать повтор",
          options: { json: jsonOption },
          async run(input) {
            const result = await engine.scanStuckThreads();
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify(result, null, 2)}\n`,
              };
            }
            return {
              exitCode: 0,
              stdout: `Просканировано: ${result.scanned}, запланировано: ${result.scheduled}, пропущено: ${result.skipped}.\n`,
            };
          },
        }),

        pause: cliCommand({
          summary: "Поставить авто-продолжение на глобальную паузу",
          options: { json: jsonOption },
          async run(input) {
            await engine.setGlobalEnabled(false);
            return input.options.json
              ? { exitCode: 0, stdout: `${JSON.stringify({ enabled: false })}\n` }
              : { exitCode: 0, stdout: "Авто-продолжение поставлено на паузу.\n" };
          },
        }),

        resume: cliCommand({
          summary: "Возобновить работу авто-продолжения",
          options: { json: jsonOption },
          async run(input) {
            await engine.setGlobalEnabled(true);
            return input.options.json
              ? { exitCode: 0, stdout: `${JSON.stringify({ enabled: true })}\n` }
              : { exitCode: 0, stdout: "Авто-продолжение включено.\n" };
          },
        }),
      },
    }),
  );
}
