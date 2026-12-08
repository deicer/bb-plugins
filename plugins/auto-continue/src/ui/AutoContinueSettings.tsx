import { useCallback, useEffect, useState } from "react";
import {
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import type { rpcContract } from "../rpc";
import type { DecisionKind, StatusSummary } from "../types";

const KIND_LABELS: Record<DecisionKind, string> = {
  "scheduled-retry": "Повтор (сбой)",
  "scheduled-nudge": "Продолжение (idle)",
  "manual-push": "Ручной запуск",
  skipped: "Пропущено",
  exhausted: "Лимит исчерпан",
  cancelled: "Отменено",
};

function formatShortTime(ms: number | null): string {
  if (ms === null) return "—";
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

export function AutoContinueSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [summary, setSummary] = useState<StatusSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await rpc.call("status", null);
      setSummary(next);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Не удалось загрузить статус авто-продолжения",
      );
    } finally {
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void load();
  }, [load]);

  useRealtime("state-changed", () => {
    void load();
  });

  const handleToggleEnabled = async () => {
    if (!summary) return;
    setBusyAction("toggle");
    try {
      const nextEnabled = !summary.enabled;
      await rpc.call("setGlobalEnabled", { enabled: nextEnabled });
      toast.success(
        nextEnabled
          ? "Авто-продолжение включено."
          : "Авто-продолжение поставлено на паузу.",
      );
      await load();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Ошибка переключения статуса",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleScan = async () => {
    setBusyAction("scan");
    try {
      const res = await rpc.call("scanNow", null);
      toast.success(
        `Проверено тредов в error: ${res.scanned}. Запланировано: ${res.scheduled}.`,
      );
      await load();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Ошибка сканирования тредов",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handlePush = async (threadId: string) => {
    setBusyAction(`push:${threadId}`);
    try {
      const res = await rpc.call("pushThread", { threadId });
      if (res.action === "skipped") {
        toast.info(`Пропущено: ${res.reason}`);
      } else {
        toast.success("Тред отправлен на продолжение.");
      }
      await load();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Не удалось продолжить тред",
      );
    } finally {
      setBusyAction(null);
    }
  };

  if (loading && !summary) {
    return (
      <div className="py-4 text-sm text-muted-foreground">
        Загрузка статуса авто-продолжения…
      </div>
    );
  }

  if (!summary) {
    return (
      <div className="py-4 text-sm text-muted-foreground">
        Не удалось получить данные от сервера плагина.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm">
          <span
            className={
              summary.enabled
                ? "inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary"
                : "inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
            }
          >
            <Icon
              name={summary.enabled ? "Play" : "Pause"}
              className="size-3"
            />
            {summary.enabled ? "Активен" : "На паузе"}
          </span>
          <span className="text-xs text-muted-foreground">
            Провайдеры: {summary.providers.trim() || "все"} · Лимит:{" "}
            {summary.maxAttempts} / {summary.maxIdleNudges}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={summary.enabled ? "outline" : "default"}
            disabled={busyAction !== null}
            onClick={() => void handleToggleEnabled()}
          >
            {summary.enabled ? "Поставить на паузу" : "Включить"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void handleScan()}
          >
            Проверить зависшие треды
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => void load()}
          >
            Обновить
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Повторы (24ч)</div>
          <div className="mt-1 text-lg font-semibold tabular-nums">
            {summary.stats.totalRetries24h}
          </div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Idle-допины (24ч)</div>
          <div className="mt-1 text-lg font-semibold tabular-nums">
            {summary.stats.totalNudges24h}
          </div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Пропущено (24ч)</div>
          <div className="mt-1 text-lg font-semibold tabular-nums">
            {summary.stats.totalSkipped24h}
          </div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Исчерпан лимит</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-destructive">
            {summary.exhaustedThreads.length}
          </div>
        </Card>
      </div>

      {summary.activeQueue.length > 0 && (
        <Card className="p-3">
          <div className="mb-2 text-xs font-medium text-foreground">
            Запланировано в очереди ({summary.activeQueue.length})
          </div>
          <div className="flex flex-col gap-2">
            {summary.activeQueue.map((item) => (
              <div
                key={item.queuedMessageId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="font-medium text-foreground hover:underline"
                    onClick={() => navigate.toThread(item.threadId)}
                  >
                    {item.threadTitle ?? item.threadId}
                  </button>
                  <div className="truncate text-muted-foreground">
                    {item.providerId ?? "?"} · отправка в{" "}
                    {formatShortTime(item.sendAt)}
                    {item.reason ? ` · ${item.reason}` : ""}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() => void handlePush(item.threadId)}
                >
                  Отправить сейчас
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {summary.exhaustedThreads.length > 0 && (
        <Card className="p-3">
          <div className="mb-2 text-xs font-medium text-destructive">
            Требуют внимания — исчерпан лимит попыток (
            {summary.exhaustedThreads.length})
          </div>
          <div className="flex flex-col gap-2">
            {summary.exhaustedThreads.map((item) => (
              <div
                key={item.threadId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="font-medium text-foreground hover:underline"
                    onClick={() => navigate.toThread(item.threadId)}
                  >
                    {item.threadId}
                  </button>
                  <div className="truncate text-muted-foreground">
                    {item.lastDetail ?? item.lastReason ?? "Лимит исчерпан"}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() => void handlePush(item.threadId)}
                >
                  Сбросить и продолжить
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card className="p-3">
        <div className="mb-2 text-xs font-medium text-foreground">
          Последние решения ({summary.recentDecisions.length})
        </div>
        {summary.recentDecisions.length === 0 ? (
          <div className="py-2 text-xs text-muted-foreground">
            Событий пока нет — плагин автоматически сработает при сбое или тихой
            остановке любого треда.
          </div>
        ) : (
          <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto">
            {summary.recentDecisions.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-0.5 rounded-md border border-border/60 px-2.5 py-1.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
                      {KIND_LABELS[item.kind]}
                    </span>
                    <button
                      type="button"
                      className="truncate font-medium text-foreground hover:underline"
                      onClick={() => navigate.toThread(item.threadId)}
                    >
                      {item.threadTitle ?? item.threadId}
                    </button>
                    {item.providerId && (
                      <span className="text-muted-foreground">
                        ({item.providerId})
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {formatShortTime(item.createdAt)}
                    {item.attempt !== null && item.maxAttempts !== null
                      ? ` · ${item.attempt}/${item.maxAttempts}`
                      : ""}
                  </span>
                </div>
                <div className="truncate text-muted-foreground">
                  {item.reason}
                  {item.detail ? ` — ${item.detail}` : ""}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
