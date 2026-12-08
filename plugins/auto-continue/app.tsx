import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  experimental_lazy,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { rpcContract } from "./src/rpc";
import type { ThreadMode, ThreadSnapshot } from "./src/types";

const MODE_LABELS: Record<ThreadMode, string> = {
  default: "По умолчанию",
  all: "Всегда (сбои + idle)",
  "errors-only": "Только сбои",
  off: "Отключено",
};

const LazySettingsSection = experimental_lazy(() =>
  import("./src/ui/AutoContinueSettings.js").then((module) => ({
    default: module.AutoContinueSettings,
  })),
);

function useThreadModesData(threadIds: readonly string[]): {
  modes: Map<string, ThreadMode>;
  setMode: (threadId: string, mode: ThreadMode) => Promise<void>;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [modes, setModes] = useState<Map<string, ThreadMode>>(() => new Map());
  const idsKey = useMemo(() => [...threadIds].sort().join(","), [threadIds]);
  const latestIdsRef = useRef<readonly string[]>(threadIds);
  latestIdsRef.current = threadIds;

  const refresh = useCallback(
    async (ids: readonly string[]) => {
      if (ids.length === 0) return;
      try {
        const res = await rpc.call("threadModes", {
          threadIds: ids.slice(0, 200),
        });
        setModes((prev) => {
          const next = new Map(prev);
          for (const [id, mode] of Object.entries(res.modes)) {
            next.set(id, mode);
          }
          return next;
        });
      } catch {
        // Ignore transient RPC failures in menus
      }
    },
    [rpc],
  );

  const setMode = useCallback(
    async (threadId: string, mode: ThreadMode) => {
      await rpc.call("setThreadMode", { threadId, mode });
      setModes((prev) => {
        const next = new Map(prev);
        next.set(threadId, mode);
        return next;
      });
    },
    [rpc],
  );

  useEffect(() => {
    void refresh(latestIdsRef.current);
  }, [idsKey, refresh]);

  useRealtime("state-changed", () => {
    void refresh(latestIdsRef.current);
  });

  return useMemo(() => ({ modes, setMode }), [modes, setMode]);
}

function ExhaustedComposerBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const threadId =
    composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!threadId) {
      setSnapshot(null);
      return;
    }
    try {
      const next = await rpc.call("threadSnapshot", { threadId });
      setSnapshot(next);
    } catch {
      setSnapshot(null);
    }
  }, [rpc, threadId]);

  useEffect(() => {
    void load();
  }, [load]);

  useRealtime("state-changed", (payload) => {
    if (!threadId) return;
    const data = payload as { threadId?: string | null } | null;
    if (!data?.threadId || data.threadId === threadId) {
      void load();
    }
  });

  if (!threadId || !snapshot || snapshot.lastOutcome !== "exhausted") {
    return null;
  }

  const handlePush = async () => {
    setBusy(true);
    try {
      const res = await rpc.call("pushThread", { threadId });
      if (res.action === "skipped") {
        toast.info(`Не удалось продолжить: ${res.reason}`);
      } else {
        toast.success("Счётчик сброшен, тред отправлен на продолжение.");
      }
      await load();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Не удалось перезапустить тред",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    setBusy(true);
    try {
      await rpc.call("resetThread", { threadId });
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <Icon name="AlertTriangle" className="size-3.5 shrink-0 text-destructive" />
        <span className="truncate">
          <strong className="font-medium text-foreground">
            Авто-продолжение остановлено:
          </strong>{" "}
          {snapshot.lastDetail ?? "исчерпан лимит попыток."}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void handlePush()}
        >
          Сбросить и продолжить
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void handleDismiss()}
        >
          Скрыть
        </Button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "dashboard",
    title: "Монитор и журнал авто-продолжения",
    description:
      "Статус активных повторов, зависших тредов и история решений за последние события.",
    component: LazySettingsSection,
  });

  app.composer.customize({
    id: "auto-continue-banner",
    scopes: ["thread"],
    banners: [{ id: "exhausted", component: ExhaustedComposerBanner }],
  });

  app.slots.experimental_threadAction({
    id: "thread-mode",
    title: "Авто-продолжение",
    icon: "RefreshCw",
    group: experimental_THREAD_ACTION_GROUPS.settings,
    order: 40,
    useData: ({ threadIds }) => useThreadModesData(threadIds),
    item: ({ thread, data }) => {
      const currentMode: ThreadMode = data.modes.get(thread.id) ?? "default";
      return {
        label: "Авто-продолжение",
        detail: MODE_LABELS[currentMode],
        icon: "RefreshCw",
        choices: {
          items: [
            {
              id: "default",
              label: MODE_LABELS.default,
              selected: currentMode === "default",
            },
            {
              id: "all",
              label: MODE_LABELS.all,
              selected: currentMode === "all",
            },
            {
              id: "errors-only",
              label: MODE_LABELS["errors-only"],
              selected: currentMode === "errors-only",
            },
            {
              id: "off",
              label: MODE_LABELS.off,
              selected: currentMode === "off",
            },
          ],
          hint: "Переопределяет глобальные настройки плагина для этого треда.",
        },
        run: async ({ value }) => {
          const nextMode = value as ThreadMode;
          try {
            await data.setMode(thread.id, nextMode);
            toast.success(`Авто-продолжение: ${MODE_LABELS[nextMode]}`);
          } catch {
            toast.error("Не удалось сохранить режим авто-продолжения");
          }
        },
      };
    },
  });
});
