import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { rpcContract } from "./server.ts";
import {
  addChildNode,
  addFreeNode,
  autoLayout,
  connectNodes,
  createDefaultDiagram,
  deleteEdge,
  deleteNode,
  moveNode,
  newDiagramId,
  updateEdge,
  updateNode,
} from "./src/graph.ts";
import {
  buildExportPayload,
  type ExportFormat,
  type ExportPayload,
  triggerBrowserDownload,
  tryNativeSaveFilePicker,
} from "./src/save-file.ts";
import {
  type DiagramDocument,
  type DiagramSummary,
  summarizeDiagram,
} from "./src/types.ts";
import { parseDiagramJson } from "./src/uml.ts";
import { DiagramCanvas } from "./src/ui/DiagramCanvas.tsx";
import { DiskSaveModal } from "./src/ui/DiskSaveModal.tsx";
import { UmlDrawer } from "./src/ui/UmlDrawer.tsx";

const PANEL_PATH = "diagrams";
const HISTORY_LIMIT = 50;
const AUTOSAVE_DELAY_MS = 700;
const REMOTE_RELOAD_GUARD_MS = 1_500;
const DELETE_CONFIRM_MS = 4_000;

interface EditorState {
  doc: DiagramDocument;
  past: DiagramDocument[];
  future: DiagramDocument[];
}

type SaveStatus = "idle" | "saving" | "saved" | "error";

const EXPORTS: ReadonlyArray<{
  format: ExportFormat;
  label: string;
  icon: string;
}> = [
  { format: "svg", label: "SVG", icon: "FileImage" },
  { format: "png", label: "PNG (2×)", icon: "Image" },
  { format: "puml-activity", label: "PlantUML Activity", icon: "Workflow" },
  { format: "puml-state", label: "PlantUML State", icon: "Network" },
  { format: "mermaid", label: "Mermaid Flowchart", icon: "GitBranch" },
  { format: "json", label: "JSON (.flow.json)", icon: "FileJson" },
];

function reportMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function decodeSegment(value: string | undefined): string {
  if (value === undefined || value === "") return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function exportTheme(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function formatUpdatedAt(timestamp: number): string {
  const date = new Date(timestamp);
  return date.toLocaleString("ru", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function DiagramsPage({ subPath }: { subPath?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();

  const [summaries, setSummaries] = useState<DiagramSummary[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [connectingFrom, setConnectingFrom] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [exportOpen, setExportOpen] = useState(false);
  const [savePayload, setSavePayload] = useState<ExportPayload | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const doc = editor?.doc ?? null;
  const docRef = useRef<DiagramDocument | null>(null);
  docRef.current = doc;
  const lastSavedDocRef = useRef<DiagramDocument | null>(null);
  const dirtyRef = useRef(false);
  const loadSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const saveStatusRef = useRef<SaveStatus>("idle");
  const pendingSaveRef = useRef<DiagramDocument | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const bootstrappedRef = useRef(false);
  const initialSubPathRef = useRef(subPath);
  const lastLocalEditAt = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const updateSaveStatus = useCallback((status: SaveStatus) => {
    saveStatusRef.current = status;
    setSaveStatus(status);
  }, []);

  const report = useCallback((cause: unknown) => {
    const message = reportMessage(cause);
    setError(message);
    toast.error(message);
  }, []);

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setConnectingFrom(null);
  }, []);

  useEffect(() => {
    if (doc === null) {
      setTitleDraft("");
      return;
    }
    setTitleDraft(doc.title);
  }, [doc?.id, doc?.title]);

  useEffect(() => {
    if (pendingDeleteId === null) return;
    const timer = window.setTimeout(
      () => setPendingDeleteId(null),
      DELETE_CONFIRM_MS,
    );
    return () => window.clearTimeout(timer);
  }, [pendingDeleteId]);

  /**
   * Persists one snapshot. Returns `false` on failure so callers can keep the
   * current diagram open instead of silently dropping unsaved work.
   */
  const performSave = useCallback(
    async (snapshot: DiagramDocument): Promise<boolean> => {
      const seq = ++saveSeqRef.current;
      updateSaveStatus("saving");
      try {
        const result = await rpc.call("diagrams_save", { diagram: snapshot });
        // A newer save (or a diagram switch) superseded this response.
        if (seq !== saveSeqRef.current) return false;
        if (docRef.current?.id !== result.diagram.id) return false;
        lastSavedDocRef.current = snapshot;
        dirtyRef.current = docRef.current !== snapshot;
        updateSaveStatus("saved");
        setSummaries((previous) => [
          summarizeDiagram(result.diagram),
          ...previous.filter((entry) => entry.id !== result.diagram.id),
        ]);
        return true;
      } catch (cause) {
        if (seq !== saveSeqRef.current) return false;
        updateSaveStatus("error");
        report(cause);
        // Keep the failed snapshot: a later switch/flush retries it instead of
        // silently discarding the edits that never reached storage.
        if (docRef.current === snapshot) pendingSaveRef.current = snapshot;
        return false;
      }
    },
    [rpc, report, updateSaveStatus],
  );

  /** Saves a due-but-not-yet-written snapshot immediately (e.g. before switch). */
  const flushPendingSave = useCallback(async (): Promise<boolean> => {
    clearDebounce();
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = null;
    if (pending === null) return true;
    return performSave(pending);
  }, [clearDebounce, performSave]);

  const loadDiagram = useCallback(
    async (
      id: string,
      options: { silent?: boolean; navigate?: boolean } = {},
    ) => {
      // Never abandon debounced edits of the previous diagram.
      const canLeave = await flushPendingSave();
      if (!canLeave) return;
      const seq = ++loadSeqRef.current;
      saveSeqRef.current += 1;
      try {
        const result = await rpc.call("diagrams_get", { id });
        if (seq !== loadSeqRef.current) return;
        // A silent realtime reload must never clobber edits made while its RPC
        // was in flight (the seq check above only catches newer navigations).
        if (options.silent === true && dirtyRef.current) return;
        lastSavedDocRef.current = result.diagram;
        pendingSaveRef.current = null;
        clearDebounce();
        dirtyRef.current = false;
        updateSaveStatus("saved");
        setEditor({ doc: result.diagram, past: [], future: [] });
        clearSelection();
        setPendingDeleteId(null);
        if (options.navigate === true) {
          navigate.toPluginPanel(PANEL_PATH, { subPath: id });
        }
      } catch (cause) {
        if (seq !== loadSeqRef.current) return;
        if (options.silent !== true) report(cause);
      }
    },
    [
      flushPendingSave,
      rpc,
      clearDebounce,
      updateSaveStatus,
      clearSelection,
      navigate,
      report,
    ],
  );

  // Bootstrap: open the deep-linked diagram, the most recent one, or a fresh
  // default document when the plugin has never been used.
  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      try {
        const listed = await rpc.call("diagrams_list");
        if (cancelled) return;
        const list = listed.diagrams;
        setSummaries(list);
        const wanted = decodeSegment(initialSubPathRef.current);
        const target =
          wanted !== "" && list.some((entry) => entry.id === wanted)
            ? wanted
            : (list[0]?.id ?? null);
        if (target === null) {
          const fresh = createDefaultDiagram("Моя диаграмма");
          const saved = await rpc.call("diagrams_save", { diagram: fresh });
          if (cancelled) return;
          setSummaries([summarizeDiagram(saved.diagram)]);
          lastSavedDocRef.current = saved.diagram;
          dirtyRef.current = false;
          setEditor({ doc: saved.diagram, past: [], future: [] });
          updateSaveStatus("saved");
          return;
        }
        const result = await rpc.call("diagrams_get", { id: target });
        if (cancelled) return;
        lastSavedDocRef.current = result.diagram;
        dirtyRef.current = false;
        setEditor({ doc: result.diagram, past: [], future: [] });
        updateSaveStatus("saved");
      } catch (cause) {
        if (!cancelled) report(cause);
      } finally {
        if (!cancelled) bootstrappedRef.current = true;
      }
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
    // Runs once per mount; later deep links are handled by the subPath effect.
  }, [rpc, report, updateSaveStatus]);

  // Deep links after the first render (sidebar navigation, back/forward).
  useEffect(() => {
    if (!bootstrappedRef.current) return;
    const wanted = decodeSegment(subPath);
    if (wanted === "" || docRef.current?.id === wanted) return;
    if (!summaries.some((entry) => entry.id === wanted)) return;
    void loadDiagram(wanted, { silent: true });
  }, [subPath, summaries, loadDiagram]);

  const refreshList = useCallback(async () => {
    try {
      const listed = await rpc.call("diagrams_list");
      setSummaries(listed.diagrams);
    } catch {
      // A transient list failure must not clear the open diagram.
    }
  }, [rpc]);

  // Realtime: another window saved or deleted a diagram.
  useRealtime("diagrams-changed", (payload) => {
    void refreshList();
    const event = (payload ?? {}) as {
      action?: string;
      diagramId?: string;
      updatedAt?: number;
    };
    const current = docRef.current;
    if (current === null || event.diagramId === undefined) return;
    if (event.action === "deleted" && event.diagramId === current.id) {
      lastSavedDocRef.current = null;
      dirtyRef.current = false;
      setEditor(null);
      clearSelection();
      return;
    }
    if (event.action !== "saved" || event.diagramId !== current.id) return;
    if ((event.updatedAt ?? 0) <= current.updatedAt) return;
    // Local unsaved work always wins over a remote snapshot.
    if (dirtyRef.current || saveStatusRef.current === "error") return;
    if (Date.now() - lastLocalEditAt.current < REMOTE_RELOAD_GUARD_MS) return;
    void loadDiagram(current.id, { silent: true });
  });

  // Debounced autosave; `lastSavedDocRef` makes a load or a finished save skip
  // the effect without an extra write (and keeps StrictMode from double-saving).
  useEffect(() => {
    if (doc === null) return;
    if (doc === lastSavedDocRef.current) return;
    pendingSaveRef.current = doc;
    dirtyRef.current = true;
    clearDebounce();
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      const pending = pendingSaveRef.current;
      pendingSaveRef.current = null;
      if (pending !== null) void performSave(pending);
    }, AUTOSAVE_DELAY_MS);
    return clearDebounce;
  }, [doc, performSave, clearDebounce]);

  // Unmount: fire the pending snapshot so leaving the panel never loses edits.
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  useEffect(
    () => () => {
      const pending = pendingSaveRef.current;
      pendingSaveRef.current = null;
      if (pending !== null) {
        void rpcRef.current
          .call("diagrams_save", { diagram: pending })
          .catch(() => undefined);
      }
    },
    [],
  );

  const applyDoc = useCallback(
    (next: DiagramDocument, history = true) => {
      lastLocalEditAt.current = Date.now();
      dirtyRef.current = true;
      // Invalidate any in-flight diagram load: local edits win.
      loadSeqRef.current += 1;
      setEditor((state) => {
        if (state === null) return state;
        return {
          doc: next,
          past: history
            ? [...state.past, state.doc].slice(-HISTORY_LIMIT)
            : state.past,
          future: history ? [] : state.future,
        };
      });
    },
    [],
  );

  const mutate = useCallback(
    (updater: (current: DiagramDocument) => DiagramDocument, history = true) => {
      const current = docRef.current;
      if (current === null) return;
      const next = updater(current);
      if (next === current) return;
      applyDoc(next, history);
    },
    [applyDoc],
  );

  const undo = useCallback(() => {
    loadSeqRef.current += 1;
    setEditor((state) => {
      if (state === null || state.past.length === 0) return state;
      const previous = state.past[state.past.length - 1] as DiagramDocument;
      return {
        // Undo is an edit too: without a fresh timestamp the sidebar order and
        // the realtime conflict guard would both go backwards.
        doc: { ...previous, updatedAt: Date.now() },
        past: state.past.slice(0, -1),
        future: [state.doc, ...state.future].slice(0, HISTORY_LIMIT),
      };
    });
    lastLocalEditAt.current = Date.now();
    dirtyRef.current = true;
  }, []);

  const redo = useCallback(() => {
    loadSeqRef.current += 1;
    setEditor((state) => {
      if (state === null || state.future.length === 0) return state;
      const next = state.future[0] as DiagramDocument;
      return {
        doc: { ...next, updatedAt: Date.now() },
        past: [...state.past, state.doc].slice(-HISTORY_LIMIT),
        future: state.future.slice(1),
      };
    });
    lastLocalEditAt.current = Date.now();
    dirtyRef.current = true;
  }, []);

  const createDiagram = useCallback(async () => {
    const canLeave = await flushPendingSave();
    if (!canLeave) return;
    try {
      const fresh = createDefaultDiagram(`Диаграмма ${summaries.length + 1}`);
      const saved = await rpc.call("diagrams_save", { diagram: fresh });
      loadSeqRef.current += 1;
      saveSeqRef.current += 1;
      setSummaries((previous) => [summarizeDiagram(saved.diagram), ...previous]);
      lastSavedDocRef.current = saved.diagram;
      dirtyRef.current = false;
      setEditor({ doc: saved.diagram, past: [], future: [] });
      clearSelection();
      updateSaveStatus("saved");
      navigate.toPluginPanel(PANEL_PATH, { subPath: saved.diagram.id });
    } catch (cause) {
      report(cause);
    }
  }, [
    flushPendingSave,
    rpc,
    summaries.length,
    clearSelection,
    updateSaveStatus,
    navigate,
    report,
  ]);

  const removeDiagram = useCallback(
    async (id: string) => {
      const canLeave = await flushPendingSave();
      if (!canLeave) return;
      try {
        await rpc.call("diagrams_delete", { id });
        // Re-read instead of trusting a stale closure of the list.
        const listed = await rpc.call("diagrams_list");
        const remaining = listed.diagrams;
        setSummaries(remaining);
        setPendingDeleteId(null);
        if (docRef.current?.id !== id) return;
        clearSelection();
        const next = remaining[0];
        if (next === undefined) {
          lastSavedDocRef.current = null;
          dirtyRef.current = false;
          setEditor(null);
          return;
        }
        await loadDiagram(next.id, { navigate: true });
      } catch (cause) {
        report(cause);
      }
    },
    [flushPendingSave, rpc, clearSelection, loadDiagram, report],
  );

  const requestDelete = useCallback(
    (id: string) => {
      if (pendingDeleteId === id) {
        void removeDiagram(id);
        return;
      }
      setPendingDeleteId(id);
    },
    [pendingDeleteId, removeDiagram],
  );

  const deleteSelection = useCallback(() => {
    if (selectedNodeId !== null) {
      const id = selectedNodeId;
      mutate((current) => deleteNode(current, id));
      setSelectedNodeId(null);
      return;
    }
    if (selectedEdgeId !== null) {
      const id = selectedEdgeId;
      mutate((current) => deleteEdge(current, id));
      setSelectedEdgeId(null);
    }
  }, [mutate, selectedNodeId, selectedEdgeId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const modifier = event.metaKey || event.ctrlKey;
      if (modifier && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (modifier && event.key.toLowerCase() === "y") {
        event.preventDefault();
        redo();
        return;
      }
      if (event.key === "Escape") {
        clearSelection();
        setExportOpen(false);
        setPendingDeleteId(null);
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        deleteSelection();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undo, redo, deleteSelection, clearSelection]);

  const handleExport = useCallback(
    async (format: ExportFormat) => {
      const current = docRef.current;
      if (current === null) return;
      setExportOpen(false);
      try {
        const payload = await buildExportPayload(current, format, exportTheme());
        const outcome = await tryNativeSaveFilePicker(payload);
        if (outcome === "saved") {
          toast.success(`Сохранено: ${payload.fileName}`);
          return;
        }
        if (outcome === "cancelled") return;
        setSavePayload(payload);
      } catch (cause) {
        report(cause);
      }
    },
    [report],
  );

  const saveToDisk = useCallback(
    async (payload: ExportPayload, dirPath: string, fileName: string) => {
      const result = await rpc.call("fs_save_file", {
        dirPath,
        fileName,
        content: payload.rpcContent,
        encoding: payload.encoding,
      });
      toast.success(`Сохранено: ${result.savedPath}`);
    },
    [rpc],
  );

  const onImportFile = useCallback(
    async (file: File) => {
      try {
        const parsed = parseDiagramJson(await file.text());
        const canLeave = await flushPendingSave();
        if (!canLeave) return;
        const now = Date.now();
        const imported: DiagramDocument = {
          ...parsed,
          // Always a fresh id: a re-import must never overwrite an existing
          // diagram, whatever the file's id happens to be.
          id: newDiagramId(),
          createdAt: now,
          updatedAt: now,
        };
        const saved = await rpc.call("diagrams_save", { diagram: imported });
        loadSeqRef.current += 1;
        saveSeqRef.current += 1;
        setSummaries((previous) => [
          summarizeDiagram(saved.diagram),
          ...previous,
        ]);
        lastSavedDocRef.current = saved.diagram;
        dirtyRef.current = false;
        setEditor({ doc: saved.diagram, past: [], future: [] });
        clearSelection();
        updateSaveStatus("saved");
        navigate.toPluginPanel(PANEL_PATH, { subPath: saved.diagram.id });
        toast.success("Диаграмма импортирована");
      } catch (cause) {
        report(cause);
      }
    },
    [
      flushPendingSave,
      rpc,
      clearSelection,
      updateSaveStatus,
      navigate,
      report,
    ],
  );

  const selectedSummary = summaries.find((entry) => entry.id === doc?.id);
  const busy = saveStatus === "saving";
  const armedDelete = doc !== null && pendingDeleteId === doc.id;

  return (
    <div className="flex h-full min-h-0 w-full bg-background">
      <aside
        className="hidden shrink-0 flex-col border-r border-border bg-muted/20 sm:flex"
        style={{ width: 236 }}
        aria-label="Список диаграмм"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <span className="text-sm font-medium">Диаграммы</span>
          <button
            type="button"
            onClick={() => void createDiagram()}
            title="Новая диаграмма"
            aria-label="Новая диаграмма"
            className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Icon name="Plus" className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {summaries.length === 0 ? (
            <p className="px-2 py-4 text-xs text-muted-foreground">
              Пока нет диаграмм. Создайте первую.
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {summaries.map((entry) => (
                <li key={entry.id} className="group relative">
                  <button
                    type="button"
                    onClick={() =>
                      void loadDiagram(entry.id, { navigate: true })
                    }
                    aria-current={entry.id === doc?.id}
                    aria-label={`Открыть «${entry.title}»`}
                    className={cn(
                      "w-full cursor-pointer rounded-lg border px-2.5 py-2 pr-8 text-left transition-colors",
                      entry.id === doc?.id
                        ? "border-primary/40 bg-primary/10"
                        : "border-transparent hover:bg-muted",
                    )}
                  >
                    <span className="block truncate text-sm font-medium">
                      {entry.title}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-muted-foreground">
                      {entry.nodeCount} блоков · {formatUpdatedAt(entry.updatedAt)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => requestDelete(entry.id)}
                    aria-label={
                      pendingDeleteId === entry.id
                        ? `Подтвердить удаление «${entry.title}»`
                        : `Удалить «${entry.title}»`
                    }
                    className={cn(
                      "absolute right-1.5 top-1.5 hidden size-6 cursor-pointer place-items-center rounded-md group-hover:grid",
                      pendingDeleteId === entry.id
                        ? "grid bg-destructive/10 text-destructive"
                        : "text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
                    )}
                  >
                    <Icon
                      name={pendingDeleteId === entry.id ? "Check" : "Trash2"}
                      className="size-3.5"
                    />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="border-t border-border p-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full"
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="Upload" className="size-4" />
            Импорт JSON
          </Button>
        </div>
      </aside>

      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <select
            value={doc?.id ?? ""}
            onChange={(event) => {
              const id = event.target.value;
              if (id !== "") void loadDiagram(id, { navigate: true });
            }}
            aria-label="Выбор диаграммы"
            className="max-w-40 cursor-pointer rounded-md border border-border bg-background px-2 py-1 text-sm sm:hidden"
          >
            {summaries.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.title}
              </option>
            ))}
          </select>

          <input
            value={titleDraft}
            maxLength={200}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={() => {
              const next = titleDraft.trim();
              if (doc === null || next === "" || next === doc.title) {
                setTitleDraft(doc?.title ?? "");
                return;
              }
              mutate((current) => ({
                ...current,
                title: next,
                updatedAt: Date.now(),
              }));
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="Название диаграммы"
            className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-medium outline-none hover:border-border focus-visible:border-input focus-visible:ring-1 focus-visible:ring-ring"
          />

          <span
            className={cn(
              "hidden items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] sm:inline-flex",
              saveStatus === "error"
                ? "border-destructive/40 text-destructive"
                : "border-border text-muted-foreground",
            )}
            title={
              busy ? "Идёт сохранение" : "Диаграмма сохраняется автоматически"
            }
          >
            <Icon
              name={
                busy
                  ? "LoaderCircle"
                  : saveStatus === "error"
                    ? "TriangleAlert"
                    : "CloudCheck"
              }
              className={cn("size-3.5", busy && "animate-spin")}
            />
            {busy
              ? "Сохранение…"
              : saveStatus === "error"
                ? "Ошибка"
                : saveStatus === "saved"
                  ? "Сохранено"
                  : "Автосохранение"}
          </span>

          <div className="flex items-center gap-1">
            <div className="flex items-center gap-1 sm:hidden">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => void createDiagram()}
                aria-label="Новая диаграмма"
              >
                <Icon name="Plus" className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Импорт JSON"
              >
                <Icon name="Upload" className="size-4" />
              </Button>
              {doc === null ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => requestDelete(doc.id)}
                  aria-label={
                    armedDelete
                      ? "Подтвердить удаление диаграммы"
                      : "Удалить диаграмму"
                  }
                  className={cn(
                    armedDelete && "bg-destructive/10 text-destructive",
                  )}
                >
                  <Icon
                    name={armedDelete ? "Check" : "Trash2"}
                    className="size-4"
                  />
                </Button>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={undo}
              disabled={editor === null || editor.past.length === 0}
              aria-label="Отменить (⌘Z)"
            >
              <Icon name="Undo2" className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={redo}
              disabled={editor === null || editor.future.length === 0}
              aria-label="Повторить (⇧⌘Z)"
            >
              <Icon name="Redo2" className="size-4" />
            </Button>
            <span className="mx-0.5 h-5 w-px bg-border" />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                mutate((current) => ({
                  ...current,
                  direction: current.direction === "TB" ? "LR" : "TB",
                  updatedAt: Date.now(),
                }))
              }
              disabled={doc === null}
              aria-label="Направление роста: сверху вниз или слева направо"
            >
              <Icon
                name={doc?.direction === "LR" ? "ArrowRight" : "ArrowDown"}
                className="size-4"
              />
              {doc?.direction === "LR" ? "LR" : "TB"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => mutate((current) => autoLayout(current))}
              disabled={doc === null}
              aria-label="Выровнять автоматически"
            >
              <Icon name="LayoutGrid" className="size-4" />
              <span className="hidden md:inline">Разложить</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setDrawerOpen((open) => !open)}
              aria-label={
                drawerOpen
                  ? "Скрыть код UML / Mermaid"
                  : "Показать код UML / Mermaid"
              }
            >
              <Icon name="PanelRight" className="size-4" />
            </Button>
            <div className="relative">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setExportOpen((open) => !open)}
                disabled={doc === null}
                aria-haspopup="menu"
                aria-expanded={exportOpen}
              >
                <Icon name="Download" className="size-4" />
                <span className="hidden sm:inline">Сохранить</span>
                <Icon name="ChevronDown" className="size-3.5" />
              </Button>
              {exportOpen ? (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setExportOpen(false)}
                    aria-hidden="true"
                  />
                  <div
                    role="menu"
                    className="absolute right-0 top-full z-50 mt-1 w-60 rounded-lg border border-border bg-card p-1 shadow-lg"
                  >
                    {EXPORTS.map((entry) => (
                      <button
                        key={entry.format}
                        type="button"
                        role="menuitem"
                        onClick={() => void handleExport(entry.format)}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                      >
                        <Icon
                          name={entry.icon}
                          className="size-4 text-muted-foreground"
                        />
                        {entry.label}
                      </button>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </header>

        {error === null ? null : (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
          >
            <span className="min-w-0 break-words">{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Скрыть ошибку"
              className="cursor-pointer rounded px-1 hover:bg-destructive/10"
            >
              ×
            </button>
          </div>
        )}

        <div className="relative min-h-0 flex-1">
          {doc === null ? (
            <div className="grid h-full place-items-center p-6 text-center">
              <div>
                <p className="text-sm text-muted-foreground">
                  Нет открытой диаграммы.
                </p>
                <Button
                  type="button"
                  size="sm"
                  className="mt-3"
                  onClick={() => void createDiagram()}
                >
                  <Icon name="Plus" className="size-4" />
                  Создать диаграмму
                </Button>
              </div>
            </div>
          ) : (
            <DiagramCanvas
              doc={doc}
              selectedNodeId={selectedNodeId}
              selectedEdgeId={selectedEdgeId}
              connectingFrom={connectingFrom}
              onSelectNode={(id) => {
                setSelectedNodeId(id);
                if (id !== null) setSelectedEdgeId(null);
              }}
              onSelectEdge={(id) => {
                setSelectedEdgeId(id);
                if (id !== null) setSelectedNodeId(null);
              }}
              onAddChild={(nodeId) =>
                mutate(
                  (current) => addChildNode(current, nodeId)?.doc ?? current,
                )
              }
              onAddFreeNode={() => {
                const current = docRef.current;
                if (current === null) return;
                const result = addFreeNode(current);
                applyDoc(result.doc);
                setSelectedNodeId(result.nodeId);
                setSelectedEdgeId(null);
              }}
              onMoveNode={(nodeId, x, y, snap) =>
                mutate((current) => moveNode(current, nodeId, x, y, snap))
              }
              onUpdateNode={(nodeId, patch) =>
                mutate((current) => updateNode(current, nodeId, patch))
              }
              onDeleteNode={(nodeId) => {
                mutate((current) => deleteNode(current, nodeId));
                setSelectedNodeId(null);
              }}
              onUpdateEdge={(edgeId, label) =>
                mutate((current) => updateEdge(current, edgeId, { label }))
              }
              onDeleteEdge={(edgeId) => {
                mutate((current) => deleteEdge(current, edgeId));
                setSelectedEdgeId(null);
              }}
              onConnect={(fromId, toId) => {
                mutate((current) => connectNodes(current, fromId, toId).doc);
                setConnectingFrom(null);
              }}
              onToggleConnect={(nodeId) => {
                setConnectingFrom((previous) =>
                  previous === nodeId ? null : nodeId,
                );
                setSelectedNodeId(nodeId);
              }}
            />
          )}
        </div>

        {selectedSummary === undefined ? null : (
          <div className="border-t border-border px-3 py-1 text-[11px] text-muted-foreground">
            {selectedSummary.title} · {selectedSummary.nodeCount} блоков ·{" "}
            {selectedSummary.direction} · изменено{" "}
            {formatUpdatedAt(selectedSummary.updatedAt)}
          </div>
        )}
      </section>

      {drawerOpen && doc !== null ? (
        <>
          <div
            className="fixed inset-0 z-30 bg-black/30 md:hidden"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <div className="fixed inset-y-0 right-0 z-40 flex max-w-full shadow-xl md:static md:z-auto md:shadow-none">
            <UmlDrawer
              doc={doc}
              onSave={(format) => void handleExport(format)}
              onClose={() => setDrawerOpen(false)}
            />
          </div>
        </>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file !== undefined) void onImportFile(file);
        }}
      />

      <DiskSaveModal
        payload={savePayload}
        onClose={() => setSavePayload(null)}
        onSaveToDisk={(payload, dirPath, fileName) =>
          saveToDisk(payload, dirPath, fileName)
        }
        onBrowserDownload={(payload) => triggerBrowserDownload(payload)}
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "diagrams",
    title: "Диаграммы",
    icon: "Workflow",
    path: PANEL_PATH,
    component: DiagramsPage,
  });
});
