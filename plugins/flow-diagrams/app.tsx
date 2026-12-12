import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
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
import { toggleMarkdownCheckbox } from "./src/markdown.ts";
import {
  buildExportPayload,
  type ExportFormat,
  type ExportPayload,
  triggerBrowserDownload,
  tryNativeSaveFilePicker,
} from "./src/save-file.ts";
import {
  type DiagramDocument,
  type DiagramFolder,
  type DiagramSummary,
  summarizeDiagram,
} from "./src/types.ts";
import { parseDiagramJson } from "./src/uml.ts";
import { DiagramCanvas } from "./src/ui/DiagramCanvas.tsx";
import { DiskSaveModal } from "./src/ui/DiskSaveModal.tsx";
import {
  NotesDrawer,
  type NotesMode,
  type RightPanel,
} from "./src/ui/NotesDrawer.tsx";
import { ActionTooltip } from "./src/ui/Tooltip.tsx";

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
  icon: IconName;
  hint: string;
}> = [
  { format: "svg", label: "SVG", icon: "FileImage", hint: "Векторная схема .svg" },
  { format: "png", label: "PNG (2×)", icon: "Image", hint: "Растровая схема .png в 2×" },
  {
    format: "puml-activity",
    label: "PlantUML Activity",
    icon: "Workflow",
    hint: "PlantUML Activity .puml",
  },
  {
    format: "puml-state",
    label: "PlantUML State",
    icon: "Network",
    hint: "PlantUML State .puml",
  },
  {
    format: "mermaid",
    label: "Mermaid Flowchart",
    icon: "GitBranch",
    hint: "Mermaid Flowchart .mmd",
  },
  {
    format: "markdown-notes",
    label: "Заметки Markdown (.md)",
    icon: "FileText",
    hint: "Только заметки этой диаграммы",
  },
  {
    format: "markdown-doc",
    label: "Markdown + Mermaid (.md)",
    icon: "FileCode2",
    hint: "Заголовок, заметки и блок Mermaid в одном файле",
  },
  {
    format: "json",
    label: "JSON (.flow.json)",
    icon: "FileJson",
    hint: "Документ для повторного импорта",
  },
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

function sortFolders(folders: DiagramFolder[]): DiagramFolder[] {
  return [...folders].sort((a, b) =>
    a.name.localeCompare(b.name, "ru", { sensitivity: "base" }),
  );
}

function prefersDesktopPanel(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(min-width: 1024px)").matches
  );
}

/**
 * Plugin glyph: one rounded block forking into two parallel blocks. Drawn with
 * `currentColor` and explicit stroke width so it stays crisp at 16–20 px in
 * BB's rail and header.
 */
export function FlowDiagramsLogo({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <rect x="6" y="2" width="12" height="6" rx="2" />
      <path d="M12 8v5" />
      <path d="M5 13h14" />
      <path d="M5 13v3" />
      <path d="M19 13v3" />
      <rect x="2" y="16" width="6" height="6" rx="1.6" />
      <rect x="16" y="16" width="6" height="6" rx="1.6" />
    </svg>
  );
}

function DiagramsPage({ subPath }: { subPath?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();

  const [summaries, setSummaries] = useState<DiagramSummary[]>([]);
  const [folders, setFolders] = useState<DiagramFolder[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [connectingFrom, setConnectingFrom] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [rightPanel, setRightPanel] = useState<RightPanel>(() =>
    prefersDesktopPanel() ? "notes" : "none",
  );
  const [notesMode, setNotesMode] = useState<NotesMode>("edit");
  const [exportOpen, setExportOpen] = useState(false);
  const [savePayload, setSavePayload] = useState<ExportPayload | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [pendingDeleteFolderId, setPendingDeleteFolderId] = useState<
    string | null
  >(null);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(
    () => new Set(),
  );
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [folderNameDraft, setFolderNameDraft] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [moveMenuFor, setMoveMenuFor] = useState<string | null>(null);
  const [moveMenuAnchor, setMoveMenuAnchor] = useState<{
    top: number;
    left: number;
  } | null>(null);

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

  useEffect(() => {
    if (pendingDeleteFolderId === null) return;
    const timer = window.setTimeout(
      () => setPendingDeleteFolderId(null),
      DELETE_CONFIRM_MS,
    );
    return () => window.clearTimeout(timer);
  }, [pendingDeleteFolderId]);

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
        if (docRef.current === snapshot) pendingSaveRef.current = snapshot;
        return false;
      }
    },
    [rpc, report, updateSaveStatus],
  );

  const flushPendingSave = useCallback(async (): Promise<boolean> => {
    clearDebounce();
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = null;
    if (pending === null) return true;
    return performSave(pending);
  }, [clearDebounce, performSave]);

  const refreshCatalog = useCallback(async () => {
    try {
      const listed = await rpc.call("diagrams_list", null);
      setSummaries(listed.diagrams);
      setFolders(listed.folders);
    } catch {
      // A transient catalog failure must not clear the open diagram.
    }
  }, [rpc]);

  const loadDiagram = useCallback(
    async (
      id: string,
      options: { silent?: boolean; navigate?: boolean } = {},
    ) => {
      const canLeave = await flushPendingSave();
      if (!canLeave) return;
      const seq = ++loadSeqRef.current;
      saveSeqRef.current += 1;
      try {
        const result = await rpc.call("diagrams_get", { id });
        if (seq !== loadSeqRef.current) return;
        if (options.silent === true && dirtyRef.current) return;
        lastSavedDocRef.current = result.diagram;
        pendingSaveRef.current = null;
        clearDebounce();
        dirtyRef.current = false;
        updateSaveStatus("saved");
        setEditor({ doc: result.diagram, past: [], future: [] });
        clearSelection();
        setPendingDeleteId(null);
        setMoveMenuFor(null);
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
        const listed = await rpc.call("diagrams_list", null);
        if (cancelled) return;
        const list = listed.diagrams;
        setSummaries(list);
        setFolders(listed.folders);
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

  // Realtime: another window saved/deleted a diagram or changed folders.
  useRealtime("diagrams-changed", (payload) => {
    void refreshCatalog();
    const event = (payload ?? {}) as {
      action?: string;
      diagramId?: string;
      folderId?: string;
      updatedAt?: number;
    };
    const current = docRef.current;
    if (current === null) return;

    const patchFolder = (folderId: string | null) => {
      const patched = { ...current, folderId };
      // Only a clean document can become the new persistence baseline; dirty
      // charts keep their edits and autosave them with the new folder later.
      if (!dirtyRef.current) lastSavedDocRef.current = patched;
      setEditor((state) =>
        state === null || state.doc.id !== current.id
          ? state
          : { ...state, doc: patched },
      );
    };

    if (
      event.action === "folder-deleted" &&
      event.folderId !== undefined &&
      event.folderId === current.folderId
    ) {
      patchFolder(null);
      return;
    }
    if (
      event.action === "moved" &&
      event.diagramId === current.id
    ) {
      patchFolder(event.folderId ?? null);
      return;
    }
    if (event.diagramId === undefined) return;
    if (event.action === "deleted" && event.diagramId === current.id) {
      lastSavedDocRef.current = null;
      dirtyRef.current = false;
      setEditor(null);
      clearSelection();
      return;
    }
    if (event.action !== "saved" || event.diagramId !== current.id) return;
    if ((event.updatedAt ?? 0) <= current.updatedAt) return;
    if (dirtyRef.current || saveStatusRef.current === "error") return;
    if (Date.now() - lastLocalEditAt.current < REMOTE_RELOAD_GUARD_MS) return;
    void loadDiagram(current.id, { silent: true });
  });

  // Debounced autosave; `lastSavedDocRef` makes a load or a finished save skip
  // the effect without an extra write.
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

  /** Notes edits autosave but never enter the canvas undo history. */
  const updateNotes = useCallback((notes: string) => {
    const current = docRef.current;
    if (current === null || current.notes === notes) return;
    lastLocalEditAt.current = Date.now();
    dirtyRef.current = true;
    loadSeqRef.current += 1;
    setEditor((state) =>
      state === null
        ? state
        : {
            ...state,
            doc: { ...state.doc, notes, updatedAt: Date.now() },
          },
    );
  }, []);

  const undo = useCallback(() => {
    loadSeqRef.current += 1;
    setEditor((state) => {
      if (state === null || state.past.length === 0) return state;
      const previous = state.past[state.past.length - 1] as DiagramDocument;
      return {
        // Undo only replays the canvas: notes and the folder are not history.
        doc: {
          ...previous,
          notes: state.doc.notes,
          folderId: state.doc.folderId,
          updatedAt: Date.now(),
        },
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
        doc: {
          ...next,
          notes: state.doc.notes,
          folderId: state.doc.folderId,
          updatedAt: Date.now(),
        },
        past: [...state.past, state.doc].slice(-HISTORY_LIMIT),
        future: state.future.slice(1),
      };
    });
    lastLocalEditAt.current = Date.now();
    dirtyRef.current = true;
  }, []);

  const createDiagram = useCallback(
    async (folderId: string | null = null) => {
      const canLeave = await flushPendingSave();
      if (!canLeave) return;
      try {
        const fresh: DiagramDocument = {
          ...createDefaultDiagram(`Диаграмма ${summaries.length + 1}`),
          folderId,
        };
        const saved = await rpc.call("diagrams_save", { diagram: fresh });
        loadSeqRef.current += 1;
        saveSeqRef.current += 1;
        setSummaries((previous) => [
          summarizeDiagram(saved.diagram),
          ...previous,
        ]);
        if (folderId !== null) {
          setCollapsedFolders((previous) => {
            const next = new Set(previous);
            next.delete(folderId);
            return next;
          });
        }
        lastSavedDocRef.current = saved.diagram;
        dirtyRef.current = false;
        setEditor({ doc: saved.diagram, past: [], future: [] });
        clearSelection();
        updateSaveStatus("saved");
        navigate.toPluginPanel(PANEL_PATH, { subPath: saved.diagram.id });
      } catch (cause) {
        report(cause);
      }
    },
    [
      flushPendingSave,
      rpc,
      summaries.length,
      clearSelection,
      updateSaveStatus,
      navigate,
      report,
    ],
  );

  const removeDiagram = useCallback(
    async (id: string) => {
      const canLeave = await flushPendingSave();
      if (!canLeave) return;
      try {
        await rpc.call("diagrams_delete", { id });
        const listed = await rpc.call("diagrams_list", null);
        const remaining = listed.diagrams;
        setSummaries(remaining);
        setFolders(listed.folders);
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

  const creatingFolderBusyRef = useRef(false);
  const createFolder = useCallback(async () => {
    // Enter and the following blur both fire; only one RPC may be in flight.
    if (creatingFolderBusyRef.current) return;
    const name = newFolderName.trim();
    if (name === "") {
      setCreatingFolder(false);
      return;
    }
    creatingFolderBusyRef.current = true;
    try {
      const result = await rpc.call("folders_create", { name });
      setFolders((previous) => sortFolders([...previous, result.folder]));
      setNewFolderName("");
      setCreatingFolder(false);
    } catch (cause) {
      report(cause);
    } finally {
      creatingFolderBusyRef.current = false;
    }
  }, [newFolderName, rpc, report]);

  const commitRenameFolder = useCallback(async () => {
    const id = renamingFolderId;
    if (id === null) return;
    const name = folderNameDraft.trim();
    setRenamingFolderId(null);
    if (name === "") return;
    try {
      const result = await rpc.call("folders_rename", { id, name });
      setFolders((previous) =>
        sortFolders(
          previous.map((folder) => (folder.id === id ? result.folder : folder)),
        ),
      );
    } catch (cause) {
      report(cause);
    }
  }, [renamingFolderId, folderNameDraft, rpc, report]);

  const removeFolder = useCallback(
    async (id: string) => {
      const canLeave = await flushPendingSave();
      if (!canLeave) return;
      try {
        await rpc.call("folders_delete", { id });
        setFolders((previous) => previous.filter((folder) => folder.id !== id));
        // Diagrams are never deleted: they move to the root.
        setSummaries((previous) =>
          previous.map((entry) =>
            entry.folderId === id ? { ...entry, folderId: null } : entry,
          ),
        );
        setPendingDeleteFolderId(null);
        const current = docRef.current;
        if (current !== null && current.folderId === id) {
          // Folder bookkeeping only: never touch nodes/edges/notes or mark a
          // clean document dirty after the server already persisted the move.
          const patched = { ...current, folderId: null };
          if (!dirtyRef.current) lastSavedDocRef.current = patched;
          setEditor((state) =>
            state === null || state.doc.id !== current.id
              ? state
              : { ...state, doc: patched },
          );
        }
      } catch (cause) {
        report(cause);
      }
    },
    [flushPendingSave, rpc, report],
  );

  const requestDeleteFolder = useCallback(
    (id: string) => {
      if (pendingDeleteFolderId === id) {
        void removeFolder(id);
        return;
      }
      setPendingDeleteFolderId(id);
    },
    [pendingDeleteFolderId, removeFolder],
  );

  const moveDiagram = useCallback(
    async (id: string, folderId: string | null) => {
      setMoveMenuFor(null);
      const canLeave = await flushPendingSave();
      if (!canLeave) return;
      try {
        const result = await rpc.call("diagrams_move_folder", {
          id,
          folderId,
        });
        setSummaries((previous) => [
          summarizeDiagram(result.diagram),
          ...previous.filter((entry) => entry.id !== id),
        ]);
        const current = docRef.current;
        if (current !== null && current.id === id) {
          // The server moved the document; local in-flight canvas/notes edits
          // must survive, so only the folder field changes here.
          const patched = { ...current, folderId: result.diagram.folderId };
          if (!dirtyRef.current) lastSavedDocRef.current = patched;
          setEditor((state) =>
            state === null || state.doc.id !== current.id
              ? state
              : { ...state, doc: patched },
          );
        }
        toast.success(
          folderId === null
            ? "Диаграмма перемещена в «Без папки»"
            : "Диаграмма перемещена в папку",
        );
      } catch (cause) {
        report(cause);
      }
    },
    [flushPendingSave, rpc, report],
  );

  const toggleFolder = useCallback((id: string) => {
    setCollapsedFolders((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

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
        setPendingDeleteFolderId(null);
        setMoveMenuFor(null);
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

  const copyNotes = useCallback(async () => {
    const current = docRef.current;
    if (current === null) return;
    try {
      await navigator.clipboard.writeText(current.notes ?? "");
      toast.success("Заметки скопированы как Markdown");
    } catch (cause) {
      report(cause);
    }
  }, [report]);

  const toggleNotesCheckbox = useCallback(
    (lineIndex: number) => {
      const current = docRef.current;
      if (current === null) return;
      updateNotes(toggleMarkdownCheckbox(current.notes ?? "", lineIndex));
    },
    [updateNotes],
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
          id: newDiagramId(),
          folderId: null,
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
  const moveEntry =
    moveMenuFor === null
      ? null
      : (summaries.find((entry) => entry.id === moveMenuFor) ?? null);
  const busy = saveStatus === "saving";
  const armedDelete = doc !== null && pendingDeleteId === doc.id;
  const folderIds = new Set(folders.map((folder) => folder.id));
  const rootDiagrams = summaries.filter(
    (entry) => entry.folderId === null || !folderIds.has(entry.folderId),
  );

  const openMoveMenu = (
    event: ReactMouseEvent<HTMLButtonElement>,
    entryId: string,
  ) => {
    if (moveMenuFor === entryId) {
      setMoveMenuFor(null);
      return;
    }
    // The menu portals to <body>: a fixed position escapes the sidebar's
    // `overflow: auto` instead of being clipped by it.
    const rect = event.currentTarget.getBoundingClientRect();
    const width = 208;
    const height = 248;
    const spaceBelow = window.innerHeight - rect.bottom;
    const top =
      spaceBelow >= height + 8
        ? rect.bottom + 4
        : Math.max(8, rect.top - height - 4);
    const left = Math.max(
      8,
      Math.min(rect.right - width, window.innerWidth - width - 8),
    );
    setMoveMenuAnchor({ top, left });
    setMoveMenuFor(entryId);
  };

  const renderDiagramRow = (entry: DiagramSummary) => {
    const isArmed = pendingDeleteId === entry.id;
    return (
      <li
        key={entry.id}
        className="group relative"
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData("text/flow-diagram", entry.id);
          event.dataTransfer.effectAllowed = "move";
        }}
      >
        <ActionTooltip label={`Открыть диаграмму «${entry.title}»`}>
          <button
            type="button"
            onClick={() => void loadDiagram(entry.id, { navigate: true })}
            aria-current={entry.id === doc?.id}
            aria-label={`Открыть «${entry.title}»`}
            className={cn(
              "w-full cursor-pointer rounded-lg border px-2.5 py-2 pr-14 text-left transition-colors",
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
        </ActionTooltip>
        <div className="absolute right-1 top-1 flex items-center">
          <ActionTooltip label="Переместить в другую папку">
            <button
              type="button"
              onClick={(event) => openMoveMenu(event, entry.id)}
              aria-label={`Переместить «${entry.title}» в папку`}
              className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="FolderInput" className="size-3.5" />
            </button>
          </ActionTooltip>
          <ActionTooltip
            label={isArmed ? "Нажмите ещё раз, чтобы удалить" : "Удалить диаграмму"}
          >
            <button
              type="button"
              onClick={() => requestDelete(entry.id)}
              aria-label={
                isArmed
                  ? `Подтвердить удаление «${entry.title}»`
                  : `Удалить «${entry.title}»`
              }
              className={cn(
                "grid size-6 cursor-pointer place-items-center rounded-md",
                isArmed
                  ? "bg-destructive/10 text-destructive"
                  : "text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
              )}
            >
              <Icon name={isArmed ? "Check" : "Trash2"} className="size-3.5" />
            </button>
          </ActionTooltip>
        </div>
      </li>
    );
  };

  return (
    <div className="flex h-full min-h-0 w-full bg-background">
      <aside
        className="hidden shrink-0 flex-col border-r border-border bg-muted/20 sm:flex"
        style={{ width: 250 }}
        aria-label="Список диаграмм и папок"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <span className="text-sm font-medium">Диаграммы</span>
          <div className="flex items-center gap-1">
            <ActionTooltip label="Создать папку">
              <button
                type="button"
                onClick={() => {
                  setCreatingFolder(true);
                  setNewFolderName("");
                }}
                aria-label="Создать папку"
                className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="FolderPlus" className="size-4" />
              </button>
            </ActionTooltip>
            <ActionTooltip label="Создать диаграмму в корне списка">
              <button
                type="button"
                onClick={() => void createDiagram(null)}
                aria-label="Новая диаграмма"
                className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="Plus" className="size-4" />
              </button>
            </ActionTooltip>
          </div>
        </div>

        <div
          className="min-h-0 flex-1 overflow-auto p-2"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            const id = event.dataTransfer.getData("text/flow-diagram");
            if (id !== "") void moveDiagram(id, null);
          }}
        >
          {creatingFolder ? (
            <div className="mb-2 flex items-center gap-1 rounded-md border border-primary/40 bg-card px-1.5 py-1">
              <Icon name="Folder" className="size-3.5 text-muted-foreground" />
              <input
                autoFocus
                value={newFolderName}
                maxLength={120}
                onChange={(event) => setNewFolderName(event.target.value)}
                onBlur={() => void createFolder()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void createFolder();
                  }
                  if (event.key === "Escape") setCreatingFolder(false);
                }}
                placeholder="Название папки"
                aria-label="Название новой папки"
                className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </div>
          ) : null}

          <div className="mb-1 flex items-center gap-1 px-1 text-[11px] uppercase tracking-wide text-muted-foreground">
            <Icon name="Inbox" className="size-3.5" />
            Без папки
          </div>
          <ul className="flex flex-col gap-1">
            {rootDiagrams.length === 0 ? (
              <li className="px-2 pb-2 text-xs text-muted-foreground">
                Перетащите сюда диаграмму или создайте новую.
              </li>
            ) : (
              rootDiagrams.map(renderDiagramRow)
            )}
          </ul>

          <ul className="mt-3 flex flex-col gap-1">
            {folders.map((folder) => {
              const collapsed = collapsedFolders.has(folder.id);
              const folderDiagrams = summaries.filter(
                (entry) => entry.folderId === folder.id,
              );
              const armed = pendingDeleteFolderId === folder.id;
              return (
                <li
                  key={folder.id}
                  className="rounded-lg border border-transparent hover:border-border/60"
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.stopPropagation();
                    const id = event.dataTransfer.getData("text/flow-diagram");
                    if (id !== "") void moveDiagram(id, folder.id);
                  }}
                >
                  <div className="flex items-center gap-1 px-1 py-1">
                    <ActionTooltip
                      label={collapsed ? "Развернуть папку" : "Свернуть папку"}
                    >
                      <button
                        type="button"
                        onClick={() => toggleFolder(folder.id)}
                        aria-label={
                          collapsed
                            ? `Развернуть папку «${folder.name}»`
                            : `Свернуть папку «${folder.name}»`
                        }
                        aria-expanded={!collapsed}
                        className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Icon
                          name={collapsed ? "ChevronRight" : "ChevronDown"}
                          className="size-3.5"
                        />
                      </button>
                    </ActionTooltip>
                    <Icon
                      name={collapsed ? "Folder" : "FolderOpen"}
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    {renamingFolderId === folder.id ? (
                      <input
                        autoFocus
                        value={folderNameDraft}
                        maxLength={120}
                        onChange={(event) =>
                          setFolderNameDraft(event.target.value)
                        }
                        onBlur={() => void commitRenameFolder()}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void commitRenameFolder();
                          }
                          if (event.key === "Escape") setRenamingFolderId(null);
                        }}
                        aria-label={`Новое название папки «${folder.name}»`}
                        className="min-w-0 flex-1 rounded border border-input bg-background px-1 text-sm outline-none"
                      />
                    ) : (
                      <ActionTooltip
                        label={`Свернуть или развернуть папку «${folder.name}»; двойной клик — переименовать`}
                      >
                        <button
                          type="button"
                          onClick={() => toggleFolder(folder.id)}
                          onDoubleClick={() => {
                            setRenamingFolderId(folder.id);
                            setFolderNameDraft(folder.name);
                          }}
                          className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm"
                          aria-label={`Папка «${folder.name}», ${folderDiagrams.length} диаграмм`}
                        >
                          {folder.name}
                        </button>
                      </ActionTooltip>
                    )}
                    <span className="text-[10px] text-muted-foreground">
                      {folderDiagrams.length}
                    </span>
                    <ActionTooltip label="Создать диаграмму в этой папке">
                      <button
                        type="button"
                        onClick={() => void createDiagram(folder.id)}
                        aria-label={`Создать диаграмму в папке «${folder.name}»`}
                        className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Icon name="FilePlus2" className="size-3.5" />
                      </button>
                    </ActionTooltip>
                    <ActionTooltip label="Переименовать папку">
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingFolderId(folder.id);
                          setFolderNameDraft(folder.name);
                        }}
                        aria-label={`Переименовать папку «${folder.name}»`}
                        className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Icon name="Pencil" className="size-3.5" />
                      </button>
                    </ActionTooltip>
                    <ActionTooltip
                      label={
                        armed
                          ? "Нажмите ещё раз: папка удалится, диаграммы останутся"
                          : "Удалить папку (диаграммы перейдут в «Без папки»)"
                      }
                    >
                      <button
                        type="button"
                        onClick={() => requestDeleteFolder(folder.id)}
                        aria-label={
                          armed
                            ? `Подтвердить удаление папки «${folder.name}»`
                            : `Удалить папку «${folder.name}»`
                        }
                        className={cn(
                          "grid size-6 cursor-pointer place-items-center rounded-md",
                          armed
                            ? "bg-destructive/10 text-destructive"
                            : "text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
                        )}
                      >
                        <Icon
                          name={armed ? "Check" : "Trash2"}
                          className="size-3.5"
                        />
                      </button>
                    </ActionTooltip>
                  </div>

                  {collapsed ? null : (
                    <ul className="flex flex-col gap-1 px-1 pb-1 pl-6">
                      {folderDiagrams.length === 0 ? (
                        <li className="px-2 py-1 text-[11px] text-muted-foreground">
                          Пусто — перетащите диаграмму сюда.
                        </li>
                      ) : (
                        folderDiagrams.map(renderDiagramRow)
                      )}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </div>

        <div className="border-t border-border p-2">
          <ActionTooltip label="Импортировать диаграмму из файла .flow.json">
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
          </ActionTooltip>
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

          <div className="flex flex-wrap items-center gap-1">
            <div className="flex items-center gap-1 sm:hidden">
              <ActionTooltip label="Создать диаграмму">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => void createDiagram(null)}
                  aria-label="Новая диаграмма"
                >
                  <Icon name="Plus" className="size-4" />
                </Button>
              </ActionTooltip>
              <ActionTooltip label="Импортировать .flow.json">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Импорт JSON"
                >
                  <Icon name="Upload" className="size-4" />
                </Button>
              </ActionTooltip>
              {doc === null ? null : (
                <ActionTooltip
                  label={
                    armedDelete
                      ? "Нажмите ещё раз, чтобы удалить"
                      : "Удалить текущую диаграмму"
                  }
                >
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
                </ActionTooltip>
              )}
            </div>
            <ActionTooltip label="Отменить последнее изменение холста" shortcut="⌘Z">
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
            </ActionTooltip>
            <ActionTooltip label="Повторить отменённое" shortcut="⇧⌘Z">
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
            </ActionTooltip>
            <span className="mx-0.5 h-5 w-px bg-border" />
            <ActionTooltip
              label={
                doc?.direction === "LR"
                  ? "Направление веток: слева направо. Нажмите для «Вниз»"
                  : "Направление веток: сверху вниз. Нажмите для «Вправо»"
              }
            >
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
                aria-label="Направление роста веток"
              >
                <Icon
                  name={doc?.direction === "LR" ? "ArrowRight" : "ArrowDown"}
                  className="size-4"
                />
                {doc?.direction === "LR" ? "Вправо" : "Вниз"}
              </Button>
            </ActionTooltip>
            <ActionTooltip label="Разложить блоки автоматически по слоям">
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
            </ActionTooltip>
            <ActionTooltip label="Открыть или скрыть заметки Markdown">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  setRightPanel((current) =>
                    current === "notes" ? "none" : "notes",
                  )
                }
                disabled={doc === null}
                aria-pressed={rightPanel === "notes"}
                aria-label="Заметки Markdown"
                className={cn(
                  rightPanel === "notes" && "bg-muted text-foreground",
                )}
              >
                <Icon name="FileText" className="size-4" />
                <span className="hidden lg:inline">Заметки</span>
              </Button>
            </ActionTooltip>
            <ActionTooltip label="Открыть или скрыть код PlantUML / Mermaid">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  setRightPanel((current) => (current === "uml" ? "none" : "uml"))
                }
                disabled={doc === null}
                aria-pressed={rightPanel === "uml"}
                aria-label="Код UML"
                className={cn(rightPanel === "uml" && "bg-muted text-foreground")}
              >
                <Icon name="Code2" className="size-4" />
                <span className="hidden lg:inline">UML</span>
              </Button>
            </ActionTooltip>
            <div className="relative">
              <ActionTooltip label="Сохранить диаграмму или заметки в файл">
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
              </ActionTooltip>
              {exportOpen ? (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setExportOpen(false)}
                    aria-hidden="true"
                  />
                  <div
                    role="menu"
                    className="absolute right-0 top-full z-50 mt-1 w-72 rounded-lg border border-border bg-card p-1 shadow-lg"
                  >
                    {EXPORTS.map((entry) => (
                      <ActionTooltip
                        key={entry.format}
                        label={entry.hint}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => void handleExport(entry.format)}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                        >
                          <Icon
                            name={entry.icon}
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          {entry.label}
                        </button>
                      </ActionTooltip>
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
            <ActionTooltip label="Скрыть сообщение об ошибке">
              <button
                type="button"
                onClick={() => setError(null)}
                aria-label="Скрыть ошибку"
                className="cursor-pointer rounded px-1 hover:bg-destructive/10"
              >
                ×
              </button>
            </ActionTooltip>
          </div>
        )}

        <div className="relative min-h-0 flex-1">
          {doc === null ? (
            <div className="grid h-full place-items-center p-6 text-center">
              <div>
                <p className="text-sm text-muted-foreground">
                  Нет открытой диаграммы.
                </p>
                <ActionTooltip label="Создать новую диаграмму">
                  <Button
                    type="button"
                    size="sm"
                    className="mt-3"
                    onClick={() => void createDiagram(null)}
                  >
                    <Icon name="Plus" className="size-4" />
                    Создать диаграмму
                  </Button>
                </ActionTooltip>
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
            {selectedSummary.direction === "LR" ? "Вправо" : "Вниз"} · изменено{" "}
            {formatUpdatedAt(selectedSummary.updatedAt)}
          </div>
        )}
      </section>

      {rightPanel !== "none" && doc !== null ? (
        <>
          <div
            className="fixed inset-0 z-30 bg-black/30 md:hidden"
            onClick={() => setRightPanel("none")}
            aria-hidden="true"
          />
          <div className="fixed inset-y-0 right-0 z-40 flex max-w-full shadow-xl md:static md:z-auto md:shadow-none">
            <NotesDrawer
              doc={doc}
              panel={rightPanel}
              notesMode={notesMode}
              onNotesModeChange={setNotesMode}
              onChangeNotes={updateNotes}
              onToggleCheckbox={toggleNotesCheckbox}
              onCopyNotes={() => void copyNotes()}
              onSaveNotes={() => void handleExport("markdown-notes")}
              onPanelChange={setRightPanel}
              onSaveUml={(format) => void handleExport(format)}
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

      {moveEntry !== null && moveMenuAnchor !== null
        ? createPortal(
            <>
              <div
                className="fixed inset-0 z-[55]"
                onClick={() => setMoveMenuFor(null)}
                aria-hidden="true"
              />
              <div
                role="menu"
                aria-label={`Папка для «${moveEntry.title}»`}
                style={{
                  position: "fixed",
                  top: moveMenuAnchor.top,
                  left: moveMenuAnchor.left,
                  width: 208,
                  maxHeight: 248,
                }}
                className="z-[56] overflow-auto rounded-lg border border-border bg-card p-1 shadow-lg"
              >
                <ActionTooltip label="Убрать из папки — в корень списка">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void moveDiagram(moveEntry.id, null)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted",
                      moveEntry.folderId === null && "font-medium text-primary",
                    )}
                  >
                    <Icon name="FolderMinus" className="size-3.5" />
                    Без папки
                  </button>
                </ActionTooltip>
                {folders.map((folder) => (
                  <ActionTooltip
                    key={folder.id}
                    label={`Переместить в папку «${folder.name}»`}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void moveDiagram(moveEntry.id, folder.id)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted",
                        moveEntry.folderId === folder.id &&
                          "font-medium text-primary",
                      )}
                    >
                      <Icon name="Folder" className="size-3.5" />
                      <span className="truncate">{folder.name}</span>
                    </button>
                  </ActionTooltip>
                ))}
              </div>
            </>,
            document.body,
          )
        : null}
    </div>
  );
}

export default definePluginApp((app) => {
  // Real SVG instead of a host glyph name, so the rail never shows a fallback.
  app.experimental_icons.register({
    name: "flow-diagrams/logo",
    component: FlowDiagramsLogo,
  });
  app.slots.navPanel({
    id: "diagrams",
    title: "Диаграммы",
    icon: "flow-diagrams/logo",
    path: PANEL_PATH,
    component: DiagramsPage,
  });
});
