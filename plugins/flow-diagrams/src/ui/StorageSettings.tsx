import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn, formatHomePathForDisplay } from "@/lib/utils";
import type { rpcContract } from "../../server.ts";
import { FolderPickerModal } from "./FolderPickerModal.tsx";
import { ActionTooltip } from "./Tooltip.tsx";

export interface StorageState {
  storageDir: string;
  resolvedStorageDir: string;
  mode: "kv" | "fs";
  defaultExportDir: string;
  resolvedDefaultExportDir: string;
  activeDiagramCount: number;
  activeNoteCount: number;
  kvDiagramCount: number;
  kvNoteCount: number;
  suggestedDir: string;
  configError: string | null;
}

export interface StorageSettingsProps {
  onSaved?: (state: StorageState) => void;
}

/** Storage form used by both the plugin settings page and the sidebar modal. */
export function StorageSettingsForm({ onSaved }: StorageSettingsProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<StorageState | null>(null);
  const [storageDir, setStorageDir] = useState("");
  const [defaultExportDir, setDefaultExportDir] = useState("");
  const [migrate, setMigrate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picker, setPicker] = useState<"storage" | "export" | null>(null);

  const applyState = useCallback((next: StorageState) => {
    setState(next);
    setStorageDir(next.storageDir);
    setDefaultExportDir(next.defaultExportDir);
    setMigrate(next.activeDiagramCount + next.activeNoteCount > 0);
  }, []);

  useEffect(() => {
    let cancelled = false;
    rpc
      .call("settings_get", null)
      .then((result) => {
        if (!cancelled) applyState(result);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, applyState]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await rpc.call("settings_set", {
        storageDir,
        defaultExportDir,
        migrate,
      });
      applyState(result.settings);
      onSaved?.(result.settings);
      const parts = [
        result.migratedFolders > 0 ? `папок: ${result.migratedFolders}` : "",
        result.migratedDiagrams > 0
          ? `диаграмм: ${result.migratedDiagrams}`
          : "",
        result.migratedNotes > 0 ? `заметок: ${result.migratedNotes}` : "",
        result.migratedAssets > 0
          ? `картинок: ${result.migratedAssets}`
          : "",
      ].filter((part) => part !== "");
      toast.success(
        parts.length === 0
          ? "Настройки хранения сохранены"
          : `Перенесено — ${parts.join(", ")}`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const modeLabel =
    state?.mode === "fs" ? "Папка на диске" : "Встроенная база BB";
  const resolved =
    state === null
      ? ""
      : state.mode === "fs"
        ? formatHomePathForDisplay(state.resolvedStorageDir)
        : "bb.storage.kv";

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="rounded-lg border border-border bg-muted/30 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Icon
            name={state?.mode === "fs" ? "Folder" : "HardDriveDownload"}
            className="size-4 text-muted-foreground"
          />
          <span className="font-medium">{modeLabel}</span>
          <span className="font-mono text-xs text-muted-foreground">
            {resolved}
          </span>
        </div>
        {state?.configError ? (
          <p role="alert" className="mt-2 text-xs text-destructive">
            Текущий путь из настроек не используется: {state.configError}.
            Укажите корректную папку и сохраните.
          </p>
        ) : null}
        {state === null ? null : (
          <p className="mt-1 text-xs text-muted-foreground">
            Диаграмм: {state.activeDiagramCount} · заметок .md:{" "}
            {state.activeNoteCount} · в базе BB: {state.kvDiagramCount}/
            {state.kvNoteCount}
          </p>
        )}
      </div>

      <div>
        <label className="text-xs font-medium text-muted-foreground" htmlFor="flow-storage-dir">
          Папка хранения (пусто — база BB)
        </label>
        <div className="mt-1 flex flex-wrap gap-2">
          <input
            id="flow-storage-dir"
            value={storageDir}
            maxLength={4_096}
            onChange={(event) => setStorageDir(event.target.value)}
            placeholder="~/Documents/bb-diagrams"
            spellCheck={false}
            className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1.5 font-mono text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <ActionTooltip label="Выбрать папку на диске">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPicker("storage")}
            >
              <Icon name="FolderOpen" className="size-4" />
              Выбрать…
            </Button>
          </ActionTooltip>
        </div>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <ActionTooltip label="Папка вне проектов: ~/Documents/bb-diagrams">
            <button
              type="button"
              onClick={() => setStorageDir(state?.suggestedDir ?? "~/Documents/bb-diagrams")}
              className="cursor-pointer rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              ~/Documents/bb-diagrams
            </button>
          </ActionTooltip>
          <ActionTooltip label="Хранить во встроенной базе BB">
            <button
              type="button"
              onClick={() => setStorageDir("")}
              className={cn(
                "cursor-pointer rounded-md border px-2 py-1 text-xs hover:bg-muted",
                storageDir === ""
                  ? "border-primary text-primary"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              База BB
            </button>
          </ActionTooltip>
        </div>
      </div>

      <div>
        <label className="text-xs font-medium text-muted-foreground" htmlFor="flow-export-dir">
          Папка экспорта по умолчанию
        </label>
        <div className="mt-1 flex flex-wrap gap-2">
          <input
            id="flow-export-dir"
            value={defaultExportDir}
            maxLength={4_096}
            onChange={(event) => setDefaultExportDir(event.target.value)}
            placeholder="~"
            spellCheck={false}
            className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1.5 font-mono text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <ActionTooltip label="Выбрать папку для экспорта">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPicker("export")}
            >
              <Icon name="FolderOpen" className="size-4" />
              Выбрать…
            </Button>
          </ActionTooltip>
        </div>
      </div>

      <label className="flex cursor-pointer items-start gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={migrate}
          onChange={(event) => setMigrate(event.target.checked)}
          className="mt-0.5 size-3.5 accent-primary"
        />
        Перенести текущие диаграммы, заметки и папки в новое место (без удаления
        исходных данных)
      </label>

      <p className="text-[11px] leading-snug text-muted-foreground">
        В режиме папки диаграммы лежат как реальные файлы{" "}
        <code>&lt;имя&gt;.flow.json</code> и заметки{" "}
        <code>&lt;имя&gt;.md</code> — вне git-проектов. Их можно открыть в
        Obsidian/VS Code; плагин подхватит внешние правки .md.
      </p>

      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        <ActionTooltip label="Вернуть значения, загруженные из настроек">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              if (state !== null) applyState(state);
              setError(null);
            }}
            disabled={busy}
          >
            Сбросить
          </Button>
        </ActionTooltip>
        <ActionTooltip label="Сохранить настройки хранения и при необходимости перенести данные">
          <Button
            type="button"
            size="sm"
            onClick={() => void save()}
            disabled={busy}
          >
            <Icon name="Check" className="size-4" />
            {busy ? "Сохранение…" : "Сохранить"}
          </Button>
        </ActionTooltip>
      </div>

      <FolderPickerModal
        open={picker !== null}
        title={
          picker === "export"
            ? "Папка экспорта по умолчанию"
            : "Папка хранения диаграмм и заметок"
        }
        initialDir={
          picker === "export"
            ? state?.resolvedDefaultExportDir || undefined
            : state?.resolvedStorageDir || undefined
        }
        onClose={() => setPicker(null)}
        onPick={(dir) => {
          if (picker === "export") setDefaultExportDir(dir);
          else setStorageDir(dir);
        }}
      />
    </div>
  );
}

/** Settings page section (`Настройки → Плагины → Диаграммы`). */
export function StorageSettingsSection() {
  return <StorageSettingsForm />;
}
