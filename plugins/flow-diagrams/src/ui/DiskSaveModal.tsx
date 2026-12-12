import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server.ts";
import { formatHomePathForDisplay } from "@/lib/utils";
import { ActionTooltip } from "./Tooltip.tsx";
import type { ExportPayload } from "../save-file.ts";

interface Listing {
  currentDir: string;
  parentDir: string | null;
  shortcuts: Array<{ id: string; label: string; path: string }>;
  directories: string[];
  files: string[];
}

export interface DiskSaveModalProps {
  payload: ExportPayload | null;
  onClose: () => void;
  onSaveToDisk: (
    payload: ExportPayload,
    dirPath: string,
    fileName: string,
  ) => Promise<void>;
  onBrowserDownload: (payload: ExportPayload) => void;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/u).filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

/**
 * Server-backed folder browser, used when the native File System Access picker
 * is unavailable or the person prefers an explicit path. Writes atomically
 * through `fs_save_file`; the browser download is always available too.
 */
export function DiskSaveModal({
  payload,
  onClose,
  onSaveToDisk,
  onBrowserDownload,
}: DiskSaveModalProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [listing, setListing] = useState<Listing | null>(null);
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const loadSeqRef = useRef(0);

  const load = useCallback(
    async (path?: string) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const result = await rpc.call(
          "fs_list_dir",
          path === undefined ? {} : { path },
        );
        // A slow listing for a folder the person already left must not win.
        if (seq !== loadSeqRef.current) return;
        setListing(result);
      } catch (cause) {
        if (seq !== loadSeqRef.current) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [rpc],
  );

  const payloadKey = payload === null ? "" : `${payload.format}:${payload.fileName}`;
  const loadRef = useRef(load);
  loadRef.current = load;
  const payloadRef = useRef(payload);
  payloadRef.current = payload;

  useEffect(() => {
    const current = payloadRef.current;
    if (current === null) return;
    setFileName(current.fileName);
    setError(null);
    void loadRef.current(undefined);
    // Keyed by the export identity only: re-rendering the same payload keeps
    // the folder the person already navigated to.
  }, [payloadKey]);

  useEffect(() => {
    if (payload === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [payload, busy, onClose]);

  if (payload === null) return null;

  const willOverwrite =
    listing?.files.includes(fileName.trim() ?? "") === true;

  const save = async () => {
    if (listing === null || busy || fileName.trim() === "") return;
    setBusy(true);
    setError(null);
    try {
      await onSaveToDisk(payload, listing.currentDir, fileName.trim());
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Сохранить диаграмму на диск"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">Сохранить на диск</h2>
            <p className="truncate text-xs text-muted-foreground">
              {payload.fileName} · {payload.mimeType}
            </p>
          </div>
          <ActionTooltip label={busy ? "Дождитесь окончания сохранения" : "Закрыть окно"}>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label="Закрыть"
              className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
            >
              <Icon name="X" className="size-4" />
            </button>
          </ActionTooltip>
        </div>

        <div className="flex flex-wrap gap-1.5 border-b border-border px-4 py-2">
          {(listing?.shortcuts ?? []).map((shortcut) => (
            <ActionTooltip
              key={shortcut.id}
              label={`Открыть папку: ${shortcut.label}`}
            >
              <button
                type="button"
                onClick={() => void load(shortcut.path)}
                className="cursor-pointer rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {shortcut.label}
              </button>
            </ActionTooltip>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-auto px-4 py-2">
          <div className="flex items-center gap-2 pb-2 text-xs text-muted-foreground">
            <Icon name="Folder" className="size-3.5 shrink-0" />
            <span className="truncate" title={listing?.currentDir ?? ""}>
              {listing === null
                ? "Загрузка…"
                : formatHomePathForDisplay(listing.currentDir)}
            </span>
            {loading ? <span className="shrink-0">обновление…</span> : null}
          </div>

          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {listing?.parentDir != null ? (
              <ActionTooltip label="Перейти в родительскую папку">
                <button
                  type="button"
                  onClick={() => void load(listing.parentDir ?? undefined)}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted"
                >
                  <Icon name="ArrowUp" className="size-4 text-muted-foreground" />
                  Наверх
                </button>
              </ActionTooltip>
            ) : null}
            {(listing?.directories ?? []).map((directory) => (
              <ActionTooltip
                key={directory}
                label={`Открыть папку «${baseName(directory)}»`}
              >
                <button
                  type="button"
                  onClick={() => void load(directory)}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted"
                >
                  <Icon name="Folder" className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{baseName(directory)}</span>
                </button>
              </ActionTooltip>
            ))}
            {listing !== null && listing.directories.length === 0 ? (
              <div className="px-3 py-3 text-xs text-muted-foreground">
                Подкаталогов нет — файл сохранится в текущую папку.
              </div>
            ) : null}
          </div>
        </div>

        <div className="border-t border-border px-4 py-3">
          <label className="mb-1 block text-xs font-medium text-muted-foreground" htmlFor="flow-save-name">
            Имя файла
          </label>
          <input
            id="flow-save-name"
            autoFocus
            maxLength={200}
            value={fileName}
            onChange={(event) => setFileName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void save();
              }
            }}
            spellCheck={false}
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          {willOverwrite ? (
            <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
              Файл с таким именем уже есть — он будет перезаписан.
            </p>
          ) : null}
          {error === null ? null : (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <ActionTooltip label="Обычное скачивание браузером, без выбора папки на сервере">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onBrowserDownload(payload);
                  onClose();
                }}
              >
                <Icon name="Download" className="size-4" />
                Скачать через браузер
              </Button>
            </ActionTooltip>
            <div className="flex items-center gap-2">
              <ActionTooltip label="Закрыть без сохранения">
                <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
                  Отмена
                </Button>
              </ActionTooltip>
              <ActionTooltip label="Записать файл в выбранную папку">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void save()}
                  disabled={busy || listing === null || fileName.trim() === ""}
                >
                  <Icon name="HardDriveDownload" className="size-4" />
                  {busy ? "Сохранение…" : "Сохранить сюда"}
                </Button>
              </ActionTooltip>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
