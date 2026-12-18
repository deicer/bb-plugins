import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactElement } from "react";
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
import type { BacklinkHit } from "./src/backlinks.ts";
import {
  ALLOWED_IMAGE_MIMES,
  MAX_ASSET_BYTES,
  bytesToBase64,
  relativeAssetSrc,
} from "./src/assets.ts";
import {
  addChildNode,
  addFrame,
  addFreeNode,
  autoLayout,
  connectNodes,
  createDefaultDiagram,
  deleteEdge,
  deleteFrame,
  deleteNode,
  deleteNodes,
  duplicateNodes,
  moveFrameWithNodes,
  moveNodes,
  newDiagramId,
  pasteClipboard,
  resizeFrame,
  setDiagramSpacing,
  updateEdge,
  updateFrame,
  updateNode,
  updateNodes,
} from "./src/graph.ts";
import {
  type WikiTarget,
  resolveWikiTarget,
  toggleMarkdownCheckbox,
} from "./src/markdown.ts";
import type { SearchHit } from "./src/search.ts";
import {
  buildExportPayload,
  copyPngToClipboard,
  type ExportFormat,
  type ExportPayload,
  fileSlug,
  triggerBrowserDownload,
  tryNativeSaveFilePicker,
} from "./src/save-file.ts";
import {
  type DiagramDocument,
  type DiagramEdge,
  type DiagramFolder,
  type DiagramNode,
  type DiagramSpacing,
  type DiagramSummary,
  type NodeLinkTarget,
  type NoteDocument,
  type NoteSummary,
  summarizeDiagram,
  summarizeNote,
} from "./src/types.ts";
import { parseDiagramJson } from "./src/uml.ts";
import { DiagramCanvas } from "./src/ui/DiagramCanvas.tsx";
import { DiskSaveModal } from "./src/ui/DiskSaveModal.tsx";
import {
  NotesDrawer,
  type NotesMode,
  type RightPanel,
} from "./src/ui/NotesDrawer.tsx";
import { SearchModal } from "./src/ui/SearchModal.tsx";
import { ActionTooltip } from "./src/ui/Tooltip.tsx";
import {
  StandaloneNoteEditor,
  type NoteSaveStatus,
} from "./src/ui/StandaloneNoteEditor.tsx";
import {
  StorageSettingsForm,
  StorageSettingsSection,
  type StorageState,
} from "./src/ui/StorageSettings.tsx";

const PANEL_PATH = "diagrams";
const HISTORY_LIMIT = 50;
const AUTOSAVE_DELAY_MS = 700;
/** Realtime bursts (autosave + rename) must not rescan the store per event. */
const BACKLINKS_REFRESH_DEBOUNCE_MS = 400;
const REMOTE_RELOAD_GUARD_MS = 1_500;
const DELETE_CONFIRM_MS = 4_000;

const SPACING_LABELS: Record<DiagramSpacing, string> = {
  compact: "Плотно",
  normal: "Обычно",
  relaxed: "Свободно",
};

const SPACING_SIZES: Record<DiagramSpacing, string> = {
  compact: "28×36",
  normal: "56×72",
  relaxed: "84×104",
};

const SPACING_ICONS: Record<DiagramSpacing, IconName> = {
  compact: "FoldVertical",
  normal: "SlidersHorizontal",
  relaxed: "UnfoldVertical",
};

/** One click from the default immediately compresses the diagram. */
const NEXT_SPACING: Record<DiagramSpacing, DiagramSpacing> = {
  normal: "compact",
  compact: "relaxed",
  relaxed: "normal",
};

function nextSpacing(current: DiagramSpacing): DiagramSpacing {
  return NEXT_SPACING[current] ?? "normal";
}

function spacingTooltip(current: DiagramSpacing): string {
  const next = nextSpacing(current);
  return `Интервал между блоками: ${SPACING_LABELS[current]} (${SPACING_SIZES[current]} px). Нажмите для «${SPACING_LABELS[next]}»`;
}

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
    format: "png-transparent",
    label: "PNG (прозрачный фон, 2×)",
    icon: "Image",
    hint: "Растровая схема без фона .png в 2×",
  },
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

/**
 * Shortcut matcher that works on non-Latin layouts: `⌘C` reports `key: "с"` on
 * the Russian ЙЦУКЕН layout but always `code: "KeyC"`.
 */
function isShortcutKey(
  event: KeyboardEvent,
  code: string,
  letter: string,
): boolean {
  return event.code === code || event.key.toLowerCase() === letter;
}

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

const LEFT_PANEL_STORAGE_KEY = "bb:flow-diagrams:left-open";
const RIGHT_PANEL_STORAGE_KEY = "bb:flow-diagrams:right-panel";

/** localStorage may be blocked (private mode, sandbox) — never throw. */
function readStoredPanel(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredPanel(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the panel state simply stays in memory.
  }
}

function readInitialLeftPanelOpen(): boolean {
  // Only the desktop layout consumes this value, so the default is "open"
  // regardless of the current viewport: a phone that later widens must show
  // the sidebar instead of a stale persisted "0".
  return readStoredPanel(LEFT_PANEL_STORAGE_KEY) !== "0";
}

function readInitialRightPanel(): RightPanel {
  const stored = readStoredPanel(RIGHT_PANEL_STORAGE_KEY);
  if (stored === "none" || stored === "notes" || stored === "uml") {
    return stored;
  }
  return prefersDesktopPanel() ? "notes" : "none";
}

/** True below a breakpoint, where a panel turns into an overlay. */
function useBelowBreakpoint(maxWidth: number): boolean {
  const [below, setBelow] = useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth < maxWidth,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const query =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${maxWidth - 1}px)`)
        : null;
    const update = () => setBelow(window.innerWidth < maxWidth);
    update();
    query?.addEventListener?.("change", update);
    window.addEventListener("resize", update);
    return () => {
      query?.removeEventListener?.("change", update);
      window.removeEventListener("resize", update);
    };
  }, [maxWidth]);
  return below;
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
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [activeNote, setActiveNote] = useState<NoteDocument | null>(null);
  const [noteSaveStatus, setNoteSaveStatus] = useState<NoteSaveStatus>("idle");
  const [pendingDeleteNoteId, setPendingDeleteNoteId] = useState<string | null>(
    null,
  );
  const [storageState, setStorageState] = useState<StorageState | null>(null);
  /** Bumped on every realtime event so «Ссылаются сюда» refreshes. */
  const [backlinksRevision, setBacklinksRevision] = useState(0);
  const [storageModalOpen, setStorageModalOpen] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [selectedFrameId, setSelectedFrameId] = useState<string | null>(null);
  const [copyingPng, setCopyingPng] = useState(false);
  const [pngCopied, setPngCopied] = useState(false);
  const [connectingFrom, setConnectingFrom] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [focusNodeRequest, setFocusNodeRequest] = useState<{
    nodeId: string;
    seq: number;
  } | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const narrowViewport = useBelowBreakpoint(640);
  const compactRightPanel = useBelowBreakpoint(768);

  // Desktop layout preferences persist; narrow-screen overlays are transient so
  // a tap on a phone never overwrites the desktop choice (and vice versa).
  const [desktopRightPanel, setDesktopRightPanel] =
    useState<RightPanel>(readInitialRightPanel);
  const [narrowRightPanelState, setNarrowRightPanelState] =
    useState<RightPanel>("none");
  const [lastRightPanel, setLastRightPanel] = useState<"notes" | "uml">(() =>
    desktopRightPanel === "uml" ? "uml" : "notes",
  );
  const [desktopLeftPanelOpen, setDesktopLeftPanelOpen] = useState<boolean>(
    readInitialLeftPanelOpen,
  );
  const [narrowLeftPanelOpen, setNarrowLeftPanelOpen] = useState(false);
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
  const [renamingRow, setRenamingRow] = useState<{
    kind: "diagram" | "note";
    id: string;
  } | null>(null);
  const [rowNameDraft, setRowNameDraft] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [newFolderParentId, setNewFolderParentId] = useState<string | null>(
    null,
  );
  const [moveMenuFor, setMoveMenuFor] = useState<{
    kind: "diagram" | "note";
    id: string;
  } | null>(null);
  const [moveMenuAnchor, setMoveMenuAnchor] = useState<{
    top: number;
    left: number;
  } | null>(null);

  const doc = editor?.doc ?? null;
  const docRef = useRef<DiagramDocument | null>(null);
  docRef.current = doc;

  const leftPanelOpen = narrowViewport
    ? narrowLeftPanelOpen
    : desktopLeftPanelOpen;
  const rightPanel: RightPanel = compactRightPanel
    ? narrowRightPanelState
    : desktopRightPanel;

  const setLeftPanelOpen = useCallback(
    (open: boolean) => {
      if (narrowViewport) {
        setNarrowLeftPanelOpen(open);
        // Two backdropped overlays must never stack on a narrow screen.
        if (open) setNarrowRightPanelState("none");
        return;
      }
      setDesktopLeftPanelOpen(open);
    },
    [narrowViewport],
  );

  const setRightPanel = useCallback(
    (next: RightPanel) => {
      if (compactRightPanel) {
        setNarrowRightPanelState(next);
        if (next !== "none") setNarrowLeftPanelOpen(false);
        return;
      }
      setDesktopRightPanel(next);
    },
    [compactRightPanel],
  );

  const openRightPanel = useCallback(
    (next: RightPanel) => {
      setRightPanel(next);
      if (next !== "none") setLastRightPanel(next);
    },
    [setRightPanel],
  );

  const toggleRightPanel = useCallback(() => {
    setRightPanel(rightPanel === "none" ? lastRightPanel : "none");
  }, [rightPanel, lastRightPanel, setRightPanel]);

  // Only the desktop preference is persisted; overlays stay in memory and a
  // narrow-screen mount never rewrites the saved desktop layout.
  useEffect(() => {
    if (narrowViewport) return;
    writeStoredPanel(LEFT_PANEL_STORAGE_KEY, desktopLeftPanelOpen ? "1" : "0");
  }, [narrowViewport, desktopLeftPanelOpen]);

  useEffect(() => {
    if (compactRightPanel) return;
    writeStoredPanel(RIGHT_PANEL_STORAGE_KEY, desktopRightPanel);
  }, [compactRightPanel, desktopRightPanel]);

  // Shrinking the window must never leave a backdrop stuck open.
  useEffect(() => {
    if (narrowViewport) setNarrowLeftPanelOpen(false);
  }, [narrowViewport]);

  useEffect(() => {
    if (compactRightPanel) setNarrowRightPanelState("none");
  }, [compactRightPanel]);

  // A bare `Escape` closes the narrow left overlay, but never while an inner
  // UI (modal, rename, move menu, folder input) owns the key.
  useEffect(() => {
    if (!narrowViewport || !leftPanelOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        storageModalOpen ||
        savePayload !== null ||
        searchOpen ||
        exportOpen ||
        moveMenuFor !== null ||
        renamingRow !== null ||
        renamingFolderId !== null ||
        creatingFolder
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      // Claim the key so the same press cannot also reset the canvas.
      event.preventDefault();
      setLeftPanelOpen(false);
    };
    // Capture phase: the canvas bubble listener mounts first and would clear
    // the selection before this handler gets to claim the key.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    narrowViewport,
    leftPanelOpen,
    storageModalOpen,
    savePayload,
    searchOpen,
    exportOpen,
    moveMenuFor,
    renamingRow,
    renamingFolderId,
    creatingFolder,
    setLeftPanelOpen,
  ]);

  const lastSavedDocRef = useRef<DiagramDocument | null>(null);
  const dirtyRef = useRef(false);
  const loadSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const saveStatusRef = useRef<SaveStatus>("idle");
  const pendingSaveRef = useRef<DiagramDocument | null>(null);
  const activeNoteRef = useRef<NoteDocument | null>(null);
  activeNoteRef.current = activeNote;
  const lastSavedNoteRef = useRef<NoteDocument | null>(null);
  const noteDirtyRef = useRef(false);
  const pendingNoteRef = useRef<NoteDocument | null>(null);
  const noteSeqRef = useRef(0);
  const noteLoadSeqRef = useRef(0);
  const noteDebounceTimerRef = useRef<number | null>(null);
  const backlinksTimerRef = useRef<number | null>(null);
  const pngCopiedTimerRef = useRef<number | null>(null);
  const copyingPngRef = useRef(false);
  const appMountedRef = useRef(true);
  const debounceTimerRef = useRef<number | null>(null);
  const bootstrappedRef = useRef(false);
  const initialSubPathRef = useRef(subPath);
  const lastLocalEditAt = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const titleEscapeRef = useRef(false);
  const rowRenameEscapeRef = useRef(false);
  const rowRenameBusyRef = useRef(false);
  const rowClickTimerRef = useRef<number | null>(null);
  const clipboardRef = useRef<{
    nodes: DiagramNode[];
    edges: DiagramEdge[];
  } | null>(null);
  const pasteCountRef = useRef(0);
  const focusSeqRef = useRef(0);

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

  const clearNoteDebounce = useCallback(() => {
    if (noteDebounceTimerRef.current !== null) {
      window.clearTimeout(noteDebounceTimerRef.current);
      noteDebounceTimerRef.current = null;
    }
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedNodeIds([]);
    setSelectedEdgeId(null);
    setSelectedFrameId(null);
    setConnectingFrom(null);
  }, []);

  const cancelDeferredRowOpen = useCallback(() => {
    if (rowClickTimerRef.current !== null) {
      window.clearTimeout(rowClickTimerRef.current);
      rowClickTimerRef.current = null;
    }
  }, []);

  /** Defers a row click so a double click can start rename without opening. */
  const deferRowOpen = useCallback(
    (open: () => void) => {
      cancelDeferredRowOpen();
      rowClickTimerRef.current = window.setTimeout(() => {
        rowClickTimerRef.current = null;
        open();
      }, 150);
    },
    [cancelDeferredRowOpen],
  );

  useEffect(() => cancelDeferredRowOpen, [cancelDeferredRowOpen]);

  // Collapsing the list must drop every sidebar-local UI, so a hidden rename
  // input or move menu can never keep `Escape` (and the overlay) hostage.
  useEffect(() => {
    if (leftPanelOpen) return;
    cancelDeferredRowOpen();
    setMoveMenuFor(null);
    setMoveMenuAnchor(null);
    setRenamingRow(null);
    setRenamingFolderId(null);
    setCreatingFolder(false);
    setNewFolderParentId(null);
    setPendingDeleteFolderId(null);
    setPendingDeleteNoteId(null);
  }, [leftPanelOpen, cancelDeferredRowOpen]);

  useEffect(() => {
    if (doc === null) {
      setTitleDraft("");
      return;
    }
    setTitleDraft(doc.title);
  }, [doc?.id, doc?.title]);

  // Undo, a remote reload or a paste can remove selected blocks: only keep the
  // ids that still exist, so shortcuts never act on a ghost selection.
  useEffect(() => {
    if (doc === null) return;
    setSelectedNodeIds((previous) => {
      if (previous.length === 0) return previous;
      const existing = new Set(doc.nodes.map((node) => node.id));
      const next = previous.filter((id) => existing.has(id));
      return next.length === previous.length ? previous : next;
    });
    // Undo/redo or a remote reload can drop the selected frame entirely.
    setSelectedFrameId((previous) =>
      previous !== null && !doc.frames.some((frame) => frame.id === previous)
        ? null
        : previous,
    );
  }, [doc]);

  useEffect(() => {
    if (pendingDeleteId === null) return;
    const timer = window.setTimeout(
      () => setPendingDeleteId(null),
      DELETE_CONFIRM_MS,
    );
    return () => window.clearTimeout(timer);
  }, [pendingDeleteId]);

  useEffect(() => {
    if (pendingDeleteNoteId === null) return;
    const timer = window.setTimeout(
      () => setPendingDeleteNoteId(null),
      DELETE_CONFIRM_MS,
    );
    return () => window.clearTimeout(timer);
  }, [pendingDeleteNoteId]);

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

  const performNoteSave = useCallback(
    async (snapshot: NoteDocument): Promise<boolean> => {
      const seq = ++noteSeqRef.current;
      setNoteSaveStatus("saving");
      try {
        const payload =
          snapshot.title.trim() === ""
            ? { ...snapshot, title: "Без названия" }
            : snapshot;
        const result = await rpc.call("notes_save", { note: payload });
        if (seq !== noteSeqRef.current) return false;
        if (activeNoteRef.current?.id !== result.note.id) return false;
        lastSavedNoteRef.current = snapshot;
        noteDirtyRef.current = activeNoteRef.current !== snapshot;
        setNoteSaveStatus("saved");
        setNotes((previous) => [
          summarizeNote(result.note),
          ...previous.filter((entry) => entry.id !== result.note.id),
        ]);
        return true;
      } catch (cause) {
        if (seq !== noteSeqRef.current) return false;
        setNoteSaveStatus("error");
        report(cause);
        if (activeNoteRef.current === snapshot) pendingNoteRef.current = snapshot;
        return false;
      }
    },
    [rpc, report],
  );

  const flushPendingNoteSave = useCallback(async (): Promise<boolean> => {
    clearNoteDebounce();
    const pending = pendingNoteRef.current;
    pendingNoteRef.current = null;
    if (pending === null) return true;
    return performNoteSave(pending);
  }, [clearNoteDebounce, performNoteSave]);

  /** Flushes both editors before any navigation that could drop work. */
  const flushAll = useCallback(async (): Promise<boolean> => {
    const diagramOk = await flushPendingSave();
    if (!diagramOk) return false;
    return flushPendingNoteSave();
  }, [flushPendingSave, flushPendingNoteSave]);

  /** Closes the note editor and invalidates any in-flight note load. */
  const closeActiveNote = useCallback(() => {
    noteLoadSeqRef.current += 1;
    lastSavedNoteRef.current = null;
    noteDirtyRef.current = false;
    pendingNoteRef.current = null;
    clearNoteDebounce();
    setNoteSaveStatus("idle");
    setActiveNote(null);
    setPendingDeleteNoteId(null);
  }, [clearNoteDebounce]);

  const refreshCatalog = useCallback(async () => {
    try {
      const listed = await rpc.call("diagrams_list", null);
      setSummaries(listed.diagrams);
      setNotes(listed.notes);
      setFolders(listed.folders);
      return listed;
    } catch {
      // A transient catalog failure must not clear the open diagram.
      return null;
    }
  }, [rpc]);

  const refreshSettings = useCallback(async () => {
    try {
      setStorageState(await rpc.call("settings_get", null));
    } catch {
      // Settings are optional for the editor itself.
    }
  }, [rpc]);

  const loadDiagram = useCallback(
    async (
      id: string,
      options: { silent?: boolean; navigate?: boolean } = {},
    ): Promise<boolean> => {
      const canLeave = await flushAll();
      if (!canLeave) return false;
      const seq = ++loadSeqRef.current;
      if (options.silent !== true) noteLoadSeqRef.current += 1;
      saveSeqRef.current += 1;
      try {
        const result = await rpc.call("diagrams_get", { id });
        if (seq !== loadSeqRef.current) return false;
        if (options.silent === true && dirtyRef.current) return false;
        lastSavedDocRef.current = result.diagram;
        pendingSaveRef.current = null;
        clearDebounce();
        dirtyRef.current = false;
        updateSaveStatus("saved");
        setEditor({ doc: result.diagram, past: [], future: [] });
        // Background realtime loads must not close an open standalone note.
        if (options.silent !== true) closeActiveNote();
        // Narrow screens show the list as an overlay: picking a row closes it.
        if (options.silent !== true && narrowViewport) setLeftPanelOpen(false);
        clearSelection();
        setPendingDeleteId(null);
        setMoveMenuFor(null);
        if (options.navigate === true) {
          navigate.toPluginPanel(PANEL_PATH, { subPath: id });
        }
        return true;
      } catch (cause) {
        if (seq !== loadSeqRef.current) return false;
        if (options.silent !== true) report(cause);
        return false;
      }
    },
    [
      flushAll,
      rpc,
      clearDebounce,
      updateSaveStatus,
      clearSelection,
      closeActiveNote,
      navigate,
      report,
      narrowViewport,
      setLeftPanelOpen,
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
        setNotes(listed.notes);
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
    void refreshSettings();
    return () => {
      cancelled = true;
    };
    // Runs once per mount; later deep links are handled by the subPath effect.
  }, [rpc, report, updateSaveStatus, refreshSettings]);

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
    // A burst of events (autosave, folder rename, …) refreshes the backlink
    // lists once, not once per event: every refresh is a full store scan.
    if (backlinksTimerRef.current !== null) {
      window.clearTimeout(backlinksTimerRef.current);
    }
    backlinksTimerRef.current = window.setTimeout(() => {
      backlinksTimerRef.current = null;
      setBacklinksRevision((current) => current + 1);
    }, BACKLINKS_REFRESH_DEBOUNCE_MS);
    const event = (payload ?? {}) as {
      action?: string;
      diagramId?: string;
      noteId?: string;
      folderId?: string;
      targetFolderId?: string | null;
      updatedAt?: number;
    };

    if (event.action === "storage-changed") {
      void (async () => {
        const listed = await refreshCatalog();
        void refreshSettings();
        const note = activeNoteRef.current;
        if (note !== null && !noteDirtyRef.current) {
          const stillExists =
            listed === null || listed.notes.some((entry) => entry.id === note.id);
          if (stillExists) {
            void openNote(note.id, { silent: true });
            return;
          }
          closeActiveNote();
        }
        const current = docRef.current;
        if (current === null || dirtyRef.current) return;
        if (
          listed === null ||
          listed.diagrams.some((entry) => entry.id === current.id)
        ) {
          void loadDiagram(current.id, { silent: true });
          return;
        }
        const next = listed.diagrams[0];
        if (next !== undefined) {
          void loadDiagram(next.id, { silent: true, navigate: true });
          return;
        }
        lastSavedDocRef.current = null;
        dirtyRef.current = false;
        setEditor(null);
        clearSelection();
      })();
      return;
    }

    void refreshCatalog();

    if (
      event.action === "note-deleted" &&
      event.noteId === activeNoteRef.current?.id
    ) {
      closeActiveNote();
      return;
    }
    if (
      event.action === "note-moved" &&
      event.noteId !== undefined &&
      event.noteId === activeNoteRef.current?.id
    ) {
      const note = activeNoteRef.current;
      const patched = { ...note, folderId: event.folderId ?? null };
      if (!noteDirtyRef.current) lastSavedNoteRef.current = patched;
      setActiveNote(patched);
      return;
    }
    if (
      event.action === "note-saved" &&
      event.noteId !== undefined &&
      event.noteId === activeNoteRef.current?.id &&
      (event.updatedAt ?? 0) > (activeNoteRef.current?.updatedAt ?? 0) &&
      !noteDirtyRef.current &&
      Date.now() - lastLocalEditAt.current > REMOTE_RELOAD_GUARD_MS
    ) {
      void openNote(event.noteId, { silent: true });
      return;
    }

    if (event.action === "folder-deleted" && event.folderId !== undefined) {
      const target = event.targetFolderId ?? null;
      const note = activeNoteRef.current;
      if (note !== null && note.folderId === event.folderId) {
        const patched = { ...note, folderId: target };
        if (!noteDirtyRef.current) lastSavedNoteRef.current = patched;
        setActiveNote(patched);
      }
      const folderDoc = docRef.current;
      if (folderDoc !== null && folderDoc.folderId === event.folderId) {
        const patched = { ...folderDoc, folderId: target };
        if (!dirtyRef.current) lastSavedDocRef.current = patched;
        setEditor((state) =>
          state === null || state.doc.id !== folderDoc.id
            ? state
            : { ...state, doc: patched },
        );
      }
      return;
    }

    const current = docRef.current;
    if (current === null) return;

    // Only a clean document can become the new persistence baseline; dirty
    // charts keep their edits and autosave them with the new folder later.
    const patchFolder = (folderId: string | null) => {
      const patched = { ...current, folderId };
      if (!dirtyRef.current) lastSavedDocRef.current = patched;
      setEditor((state) =>
        state === null || state.doc.id !== current.id
          ? state
          : { ...state, doc: patched },
      );
    };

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

  // Debounced autosave for the standalone note editor.
  useEffect(() => {
    if (activeNote === null) return;
    if (activeNote === lastSavedNoteRef.current) return;
    pendingNoteRef.current = activeNote;
    noteDirtyRef.current = true;
    clearNoteDebounce();
    noteDebounceTimerRef.current = window.setTimeout(() => {
      noteDebounceTimerRef.current = null;
      const pending = pendingNoteRef.current;
      pendingNoteRef.current = null;
      if (pending !== null) void performNoteSave(pending);
    }, AUTOSAVE_DELAY_MS);
    return clearNoteDebounce;
  }, [activeNote, performNoteSave, clearNoteDebounce]);

  // Guard every async UI update (clipboard, timers) after the panel is gone.
  useEffect(() => {
    appMountedRef.current = true;
    return () => {
      appMountedRef.current = false;
    };
  }, []);

  // A debounced backlink refresh must not fire after the panel is gone.
  useEffect(
    () => () => {
      if (backlinksTimerRef.current !== null) {
        window.clearTimeout(backlinksTimerRef.current);
        backlinksTimerRef.current = null;
      }
      if (pngCopiedTimerRef.current !== null) {
        window.clearTimeout(pngCopiedTimerRef.current);
        pngCopiedTimerRef.current = null;
      }
    },
    [],
  );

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
      const pendingNote = pendingNoteRef.current;
      pendingNoteRef.current = null;
      if (pendingNote !== null) {
        const payload =
          pendingNote.title.trim() === ""
            ? { ...pendingNote, title: "Без названия" }
            : pendingNote;
        void rpcRef.current
          .call("notes_save", { note: payload })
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
      const canLeave = await flushAll();
      if (!canLeave) return;
      closeActiveNote();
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
        // Reveal the new diagram instead of leaving it behind the overlay.
        if (narrowViewport) setLeftPanelOpen(false);
        navigate.toPluginPanel(PANEL_PATH, { subPath: saved.diagram.id });
      } catch (cause) {
        report(cause);
      }
    },
    [
      flushAll,
      closeActiveNote,
      rpc,
      summaries.length,
      clearSelection,
      updateSaveStatus,
      navigate,
      report,
      narrowViewport,
      setLeftPanelOpen,
    ],
  );

  const removeDiagram = useCallback(
    async (id: string) => {
      const canLeave = await flushAll();
      if (!canLeave) return;
      closeActiveNote();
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
    [flushAll, closeActiveNote, rpc, clearSelection, loadDiagram, report],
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
      setNewFolderParentId(null);
      return;
    }
    creatingFolderBusyRef.current = true;
    const parentId = newFolderParentId;
    try {
      const result = await rpc.call("folders_create", {
        name,
        parentId,
      });
      setFolders((previous) => sortFolders([...previous, result.folder]));
      if (parentId !== null) {
        setCollapsedFolders((previous) => {
          const next = new Set(previous);
          next.delete(parentId);
          return next;
        });
      }
      setNewFolderName("");
      setCreatingFolder(false);
      setNewFolderParentId(null);
    } catch (cause) {
      report(cause);
    } finally {
      creatingFolderBusyRef.current = false;
    }
  }, [newFolderName, newFolderParentId, rpc, report]);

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
      const canLeave = await flushAll();
      if (!canLeave) return;
      const folder = folders.find((entry) => entry.id === id);
      const targetFolderId = folder?.parentId ?? null;
      try {
        await rpc.call("folders_delete", { id });
        setFolders((previous) =>
          previous
            .filter((entry) => entry.id !== id)
            .map((entry) =>
              entry.parentId === id ? { ...entry, parentId: null } : entry,
            ),
        );
        // Items are never deleted: L2 moves to its parent L1, L1 items to root.
        setSummaries((previous) =>
          previous.map((entry) =>
            entry.folderId === id
              ? { ...entry, folderId: targetFolderId }
              : entry,
          ),
        );
        setNotes((previous) =>
          previous.map((entry) =>
            entry.folderId === id
              ? { ...entry, folderId: targetFolderId }
              : entry,
          ),
        );
        setPendingDeleteFolderId(null);
        if (activeNoteRef.current?.folderId === id) {
          const patchedNote = {
            ...activeNoteRef.current,
            folderId: targetFolderId,
          };
          if (!noteDirtyRef.current) lastSavedNoteRef.current = patchedNote;
          setActiveNote(patchedNote);
        }
        const current = docRef.current;
        if (current !== null && current.folderId === id) {
          // Folder bookkeeping only: never touch nodes/edges/notes or mark a
          // clean document dirty after the server already persisted the move.
          const patched = { ...current, folderId: targetFolderId };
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
    [flushAll, rpc, report, folders],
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
      const canLeave = await flushAll();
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
    [flushAll, rpc, report],
  );

  const openNote = useCallback(
    async (id: string, options: { silent?: boolean } = {}) => {
      const canLeave = await flushAll();
      if (!canLeave) return;
      const seq = ++noteLoadSeqRef.current;
      try {
        const result = await rpc.call("notes_get", { id });
        if (seq !== noteLoadSeqRef.current) return;
        if (options.silent === true && noteDirtyRef.current) return;
        lastSavedNoteRef.current = result.note;
        pendingNoteRef.current = null;
        clearNoteDebounce();
        noteDirtyRef.current = false;
        setNoteSaveStatus("saved");
        setActiveNote(result.note);
        setPendingDeleteNoteId(null);
        // Background realtime reloads must not close the open list overlay.
        if (options.silent !== true && narrowViewport) setLeftPanelOpen(false);
      } catch (cause) {
        if (options.silent !== true) report(cause);
      }
    },
    [flushAll, rpc, clearNoteDebounce, report, narrowViewport, setLeftPanelOpen],
  );

  /** Creates and stores a standalone note; returns it so callers can link it. */
  const createNoteRecord = useCallback(
    async (
      title: string,
      folderId: string | null,
    ): Promise<NoteDocument | null> => {
      const canLeave = await flushAll();
      if (!canLeave) return null;
      const trimmed = title.trim();
      // `noteDocumentSchema.title` is `max(200)`: an over-long wiki-link or a
      // pasted block title must never produce an unsavable note.
      const normalized = (trimmed === "" ? "Новая заметка" : trimmed).slice(
        0,
        200,
      );
      const now = Date.now();
      const note: NoteDocument = {
        id: `note_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        title: normalized,
        content: `# ${normalized}\n`,
        folderId,
        createdAt: now,
        updatedAt: now,
      };
      try {
        const saved = await rpc.call("notes_save", { note });
        setNotes((previous) => [
          summarizeNote(saved.note),
          ...previous.filter((entry) => entry.id !== saved.note.id),
        ]);
        return saved.note;
      } catch (cause) {
        report(cause);
        return null;
      }
    },
    [flushAll, rpc, report],
  );

  /** Makes a freshly created note the active one with a clean save baseline. */
  const revealNote = useCallback(
    (note: NoteDocument) => {
      // A slow `notes_get` for the previous note must not overwrite this one.
      noteLoadSeqRef.current += 1;
      lastSavedNoteRef.current = note;
      pendingNoteRef.current = null;
      noteDirtyRef.current = false;
      setNoteSaveStatus("saved");
      setActiveNote(note);
      // Reveal the new note instead of leaving it behind the overlay.
      if (narrowViewport) setLeftPanelOpen(false);
    },
    [narrowViewport, setLeftPanelOpen],
  );

  const createNote = useCallback(
    async (folderId: string | null = null) => {
      const saved = await createNoteRecord("Новая заметка", folderId);
      if (saved !== null) revealNote(saved);
    },
    [createNoteRecord, revealNote],
  );

  /** Cached catalog view for `[[wiki-links]]` and the block link picker. */
  const wikiTargets = useMemo<WikiTarget[]>(
    () => [
      ...summaries.map((entry) => ({
        kind: "diagram" as const,
        id: entry.id,
        title: entry.title,
      })),
      ...notes.map((entry) => ({
        kind: "note" as const,
        id: entry.id,
        title: entry.title,
      })),
    ],
    [summaries, notes],
  );

  const openWikiLink = useCallback(
    async (target: string, resolved: WikiTarget | null) => {
      if (resolved !== null) {
        if (resolved.kind === "note") {
          await openNote(resolved.id);
        } else {
          await loadDiagram(resolved.id, { navigate: true });
        }
        return;
      }
      // Unresolved link: create the note it names, in the current folder.
      const named = target.trim().replace(/\.md$/iu, "").trim();
      // `[[.md]]` names nothing: keep it literal instead of creating a note.
      if (named === "") return;
      const title = named;
      const folderId =
        activeNoteRef.current?.folderId ?? docRef.current?.folderId ?? null;
      const saved = await createNoteRecord(title, folderId);
      if (saved !== null) revealNote(saved);
    },
    [createNoteRecord, loadDiagram, openNote, revealNote],
  );

  const openLinkedTarget = useCallback(
    (target: NodeLinkTarget) => {
      if (target.kind === "note") void openNote(target.id);
      else void loadDiagram(target.id, { navigate: true });
    },
    [loadDiagram, openNote],
  );

  const setNodeLink = useCallback(
    (nodeId: string, target: NodeLinkTarget | null) => {
      mutate((current) => updateNode(current, nodeId, { linkedTarget: target }));
    },
    [mutate],
  );

  const createLinkedNote = useCallback(
    async (nodeId: string, title: string) => {
      const sourceDocId = docRef.current?.id;
      const folderId = docRef.current?.folderId ?? null;
      const saved = await createNoteRecord(title, folderId);
      if (saved === null) return;
      // The diagram may have been switched while the note was saving.
      if (sourceDocId === undefined || docRef.current?.id !== sourceDocId) {
        toast.success(`Создана заметка «${saved.title}»`);
        return;
      }
      mutate((current) =>
        updateNode(current, nodeId, {
          linkedTarget: { kind: "note", id: saved.id },
        }),
      );
      toast.success(`Создана заметка «${saved.title}» и привязана к блоку`);
    },
    [createNoteRecord, mutate],
  );

  const searchStoreHits = useCallback(
    async (query: string): Promise<SearchHit[]> => {
      const result = await rpc.call("search_store", { query, limit: 50 });
      return result.hits;
    },
    [rpc],
  );

  const openSearchHit = useCallback(
    async (hit: SearchHit) => {
      setSearchOpen(false);
      if (hit.kind === "note") {
        await openNote(hit.id);
        return;
      }
      const sameDiagram =
        docRef.current?.id === hit.id && activeNoteRef.current === null;
      if (!sameDiagram) {
        // Re-loading the open document would wipe its Undo/Redo stack, so only
        // a different diagram goes through `loadDiagram` (and may fail).
        const ok = await loadDiagram(hit.id, { navigate: true });
        if (!ok) return;
      }
      if (hit.matchKind === "diagram-notes") openRightPanel("notes");
      if (hit.nodeId !== null) {
        // Selecting plus a focus request centers the viewport on that block.
        setSelectedNodeIds([hit.nodeId]);
        setSelectedEdgeId(null);
        focusSeqRef.current += 1;
        setFocusNodeRequest({ nodeId: hit.nodeId, seq: focusSeqRef.current });
      }
    },
    [loadDiagram, openNote, openRightPanel],
  );

  /** Folder depth drives the relative `.assets/` path written into Markdown. */
  const folderDepthOf = useCallback(
    (folderId: string | null): 0 | 1 | 2 => {
      if (folderId === null) return 0;
      const folder = folders.find((entry) => entry.id === folderId);
      if (folder === undefined) return 0;
      return folder.parentId === null ? 1 : 2;
    },
    [folders],
  );

  /** Validates and stores one image, returning its relative Markdown path. */
  const uploadImageAsset = useCallback(
    async (file: File, folderId: string | null): Promise<string | null> => {
      if (file.size <= 0) {
        toast.error("Пустой файл изображения");
        return null;
      }
      if (file.size > MAX_ASSET_BYTES) {
        toast.error("Картинка больше 5 МБ — вставьте файл поменьше");
        return null;
      }
      if (!(ALLOWED_IMAGE_MIMES as readonly string[]).includes(file.type)) {
        toast.error("Можно вставлять только PNG, JPEG, WebP и GIF");
        return null;
      }
      try {
        const buffer = await file.arrayBuffer();
        const dataBase64 = bytesToBase64(new Uint8Array(buffer));
        const saved = await rpc.call("asset_save", { dataBase64 });
        return relativeAssetSrc(folderDepthOf(folderId), saved.fileName);
      } catch (cause) {
        report(cause);
        return null;
      }
    },
    [folderDepthOf, report, rpc],
  );

  const loadAsset = useCallback(
    async (fileName: string) => {
      try {
        const asset = await rpc.call("asset_read", { fileName });
        return { dataBase64: asset.dataBase64, mime: asset.mime };
      } catch {
        // A deleted or foreign image renders as a quiet placeholder.
        return null;
      }
    },
    [rpc],
  );

  const loadBacklinks = useCallback(
    async (kind: "diagram" | "note", id: string) => {
      const result = await rpc.call("backlinks_get", { kind, id });
      return result.backlinks;
    },
    [rpc],
  );

  const openBacklink = useCallback(
    async (hit: BacklinkHit) => {
      if (hit.sourceKind === "note") {
        await openNote(hit.sourceId);
        return;
      }
      const sameDiagram =
        docRef.current?.id === hit.sourceId && activeNoteRef.current === null;
      if (!sameDiagram) {
        const ok = await loadDiagram(hit.sourceId, { navigate: true });
        if (!ok) return;
      }
      if (hit.nodeId !== null) {
        setSelectedNodeIds([hit.nodeId]);
        setSelectedEdgeId(null);
        focusSeqRef.current += 1;
        setFocusNodeRequest({ nodeId: hit.nodeId, seq: focusSeqRef.current });
        return;
      }
      // A wiki-link lives in the diagram notes: reveal that panel.
      openRightPanel("notes");
    },
    [loadDiagram, openNote, openRightPanel],
  );

  const updateNote = useCallback(
    (patch: Partial<Pick<NoteDocument, "title" | "content">>) => {
      noteLoadSeqRef.current += 1;
      lastLocalEditAt.current = Date.now();
      setActiveNote((current) =>
        current === null
          ? current
          : { ...current, ...patch, updatedAt: Date.now() },
      );
      noteDirtyRef.current = true;
    },
    [],
  );

  const removeNote = useCallback(
    async (id: string) => {
      const canLeave = await flushAll();
      if (!canLeave) return;
      try {
        await rpc.call("notes_delete", { id });
        setNotes((previous) => previous.filter((entry) => entry.id !== id));
        setPendingDeleteNoteId(null);
        if (activeNoteRef.current?.id === id) closeActiveNote();
      } catch (cause) {
        report(cause);
      }
    },
    [flushAll, closeActiveNote, rpc, report],
  );

  const requestDeleteNote = useCallback(
    (id: string) => {
      if (pendingDeleteNoteId === id) {
        void removeNote(id);
        return;
      }
      setPendingDeleteNoteId(id);
    },
    [pendingDeleteNoteId, removeNote],
  );

  const moveNote = useCallback(
    async (id: string, folderId: string | null) => {
      setMoveMenuFor(null);
      const canLeave = await flushAll();
      if (!canLeave) return;
      try {
        const result = await rpc.call("notes_move_folder", { id, folderId });
        setNotes((previous) => [
          summarizeNote(result.note),
          ...previous.filter((entry) => entry.id !== id),
        ]);
        if (activeNoteRef.current?.id === id) {
          const patched = { ...activeNoteRef.current, folderId };
          if (!noteDirtyRef.current) lastSavedNoteRef.current = patched;
          setActiveNote(patched);
        }
        toast.success(
          folderId === null
            ? "Заметка перемещена в «Без папки»"
            : "Заметка перемещена в папку",
        );
      } catch (cause) {
        report(cause);
      }
    },
    [flushAll, rpc, report],
  );

  const copyNote = useCallback(async () => {
    const current = activeNoteRef.current;
    if (current === null) return;
    try {
      await navigator.clipboard.writeText(current.content);
      toast.success("Заметка скопирована как Markdown");
    } catch (cause) {
      report(cause);
    }
  }, [report]);

  const saveNoteAsFile = useCallback(async () => {
    const current = activeNoteRef.current;
    if (current === null) return;
    const payload: ExportPayload = {
      format: "markdown-notes",
      fileName: `${fileSlug(current.title)}.md`,
      mimeType: "text/markdown",
      extension: ".md",
      content: current.content,
      encoding: "utf8",
      rpcContent: current.content,
    };
    try {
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
  }, [report]);

  const toggleFolder = useCallback((id: string) => {
    setCollapsedFolders((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectNodes = useCallback((ids: string[]) => {
    setSelectedNodeIds(ids);
    if (ids.length > 0) setSelectedEdgeId(null);
    // Blocks and a frame are never selected together: one undo target at a time.
    setSelectedFrameId(null);
  }, []);

  /** A frame selection owns the canvas selection and the Del target. */
  const selectFrame = useCallback((frameId: string | null) => {
    setSelectedFrameId(frameId);
    if (frameId !== null) {
      setSelectedNodeIds([]);
      setSelectedEdgeId(null);
      setConnectingFrom(null);
    }
  }, []);

  const toggleNodeSelection = useCallback((nodeId: string) => {
    setSelectedEdgeId(null);
    setSelectedFrameId(null);
    setConnectingFrom(null);
    setSelectedNodeIds((previous) =>
      previous.includes(nodeId)
        ? previous.filter((id) => id !== nodeId)
        : [...previous, nodeId],
    );
  }, []);

  const deleteSelectionNodes = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      mutate((current) => deleteNodes(current, ids));
      setSelectedNodeIds([]);
    },
    [mutate],
  );

  const duplicateSelection = useCallback(
    (ids: readonly string[]) => {
      const current = docRef.current;
      if (current === null || ids.length === 0) return;
      const result = duplicateNodes(current, ids);
      if (result.nodeIds.length === 0) return;
      applyDoc(result.doc);
      setSelectedNodeIds(result.nodeIds);
      setSelectedEdgeId(null);
    },
    [applyDoc],
  );

  const copySelection = useCallback((): boolean => {
    const current = docRef.current;
    const wanted = new Set(selectedNodeIds);
    if (current === null || wanted.size === 0) return false;
    clipboardRef.current = {
      nodes: current.nodes
        .filter((node) => wanted.has(node.id))
        .map((node) => ({ ...node })),
      edges: current.edges
        .filter((edge) => wanted.has(edge.from) && wanted.has(edge.to))
        .map((edge) => ({ ...edge })),
    };
    pasteCountRef.current = 0;
    toast.success(`Скопировано блоков: ${clipboardRef.current.nodes.length}`);
    return true;
  }, [selectedNodeIds]);

  const pasteSelection = useCallback((): boolean => {
    const current = docRef.current;
    const clipboard = clipboardRef.current;
    if (current === null || clipboard === null) return false;
    pasteCountRef.current += 1;
    const step = pasteCountRef.current;
    const result = pasteClipboard(current, clipboard, {
      dx: 36 * step,
      dy: 36 * step,
    });
    if (result.nodeIds.length === 0) return false;
    applyDoc(result.doc);
    setSelectedNodeIds(result.nodeIds);
    setSelectedEdgeId(null);
    return true;
  }, [applyDoc]);

  /** Adds a frame; wraps the selection when asked and selects the new frame. */
  const createFrame = useCallback(
    (wrap: boolean) => {
      const current = docRef.current;
      if (current === null) return;
      const wrapNodeIds = wrap ? selectedNodeIds : [];
      const result = addFrame(
        current,
        wrapNodeIds.length > 0 ? { wrapNodeIds } : {},
      );
      if (result.frameId === null) {
        toast.error("Достигнут предел: 200 рамок на диаграмму");
        return;
      }
      applyDoc(result.doc);
      setSelectedFrameId(result.frameId);
      setSelectedNodeIds([]);
      setSelectedEdgeId(null);
      if (wrapNodeIds.length > 0) {
        toast.success(`В рамку объединено блоков: ${wrapNodeIds.length}`);
      }
    },
    [applyDoc, selectedNodeIds],
  );

  const deleteSelectedFrame = useCallback(
    (frameId: string) => {
      mutate((current) => deleteFrame(current, frameId));
      setSelectedFrameId((previous) => (previous === frameId ? null : previous));
    },
    [mutate],
  );

  const copyPng = useCallback(
    async (transparent: boolean) => {
      const current = docRef.current;
      // Rasterizing takes a moment: a second click must not start a second run.
      if (current === null || copyingPngRef.current) return;
      copyingPngRef.current = true;
      setCopyingPng(true);
      try {
        await copyPngToClipboard(current, {
          theme: exportTheme(),
          transparent,
        });
        if (!appMountedRef.current) return;
        setPngCopied(true);
        if (pngCopiedTimerRef.current !== null) {
          window.clearTimeout(pngCopiedTimerRef.current);
        }
        pngCopiedTimerRef.current = window.setTimeout(() => {
          pngCopiedTimerRef.current = null;
          if (appMountedRef.current) setPngCopied(false);
        }, 1_800);
        toast.success("PNG скопирован в буфер обмена");
      } catch (cause) {
        if (appMountedRef.current) report(cause);
      } finally {
        copyingPngRef.current = false;
        if (appMountedRef.current) setCopyingPng(false);
      }
    },
    [report],
  );

  const deleteSelection = useCallback(() => {
    // A selected frame wins: Del removes the zone and keeps every block.
    if (selectedFrameId !== null && selectedNodeIds.length === 0) {
      deleteSelectedFrame(selectedFrameId);
      return;
    }
    if (selectedNodeIds.length > 0) {
      deleteSelectionNodes(selectedNodeIds);
      return;
    }
    if (selectedEdgeId !== null) {
      const id = selectedEdgeId;
      mutate((current) => deleteEdge(current, id));
      setSelectedEdgeId(null);
    }
  }, [
    deleteSelectionNodes,
    deleteSelectedFrame,
    mutate,
    selectedFrameId,
    selectedNodeIds,
    selectedEdgeId,
  ]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // The note editor owns its shortcuts; never mutate the hidden diagram.
      if (activeNoteRef.current !== null) return;
      // Any modal owns the keyboard: no canvas edits underneath it.
      if (searchOpen || storageModalOpen || savePayload !== null) return;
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
      // Latin keys plus physical codes, so the Russian layout works too; Alt
      // and (except for redo) Shift are reserved for browser/OS shortcuts.
      const plain =
        modifier && !event.altKey && !event.shiftKey && !event.defaultPrevented;
      const undoModifier = modifier && !event.altKey;
      if (undoModifier && isShortcutKey(event, "KeyZ", "z")) {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (
        undoModifier &&
        !event.shiftKey &&
        isShortcutKey(event, "KeyY", "y")
      ) {
        event.preventDefault();
        redo();
        return;
      }
      if (event.key === "Escape") {
        // A closer UI (e.g. the narrow left overlay) already claimed the key.
        if (event.defaultPrevented) return;
        clearSelection();
        setExportOpen(false);
        setPendingDeleteId(null);
        setPendingDeleteFolderId(null);
        setMoveMenuFor(null);
        return;
      }
      if (plain && isShortcutKey(event, "KeyD", "d")) {
        if (selectedNodeIds.length === 0) return;
        event.preventDefault();
        duplicateSelection(selectedNodeIds);
        return;
      }
      if (plain && isShortcutKey(event, "KeyC", "c")) {
        // Copying text out of the notes/UML editors must keep working.
        if (selectedNodeIds.length === 0) return;
        if ((window.getSelection()?.toString() ?? "") !== "") return;
        event.preventDefault();
        copySelection();
        return;
      }
      if (plain && isShortcutKey(event, "KeyV", "v")) {
        if (clipboardRef.current === null) return;
        event.preventDefault();
        pasteSelection();
        return;
      }
      if (plain && isShortcutKey(event, "KeyA", "a")) {
        const current = docRef.current;
        if (current === null || current.nodes.length === 0) return;
        if (
          target !== null &&
          typeof target.closest === "function" &&
          target.closest("[data-flow-no-canvas-select-all]") !== null
        ) {
          return;
        }
        event.preventDefault();
        setSelectedNodeIds(current.nodes.map((node) => node.id));
        setSelectedEdgeId(null);
        // Never show the frame toolbar next to the multi-select toolbar.
        setSelectedFrameId(null);
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        deleteSelection();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    undo,
    redo,
    deleteSelection,
    clearSelection,
    selectedFrameId,
    selectedNodeIds,
    duplicateSelection,
    copySelection,
    pasteSelection,
    searchOpen,
    storageModalOpen,
    savePayload,
  ]);

  // ⌘K stays global: it opens search even while a standalone .md note is open,
  // but never underneath another modal.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modifier = event.metaKey || event.ctrlKey;
      if (
        !modifier ||
        event.altKey ||
        event.shiftKey ||
        !isShortcutKey(event, "KeyK", "k")
      ) {
        return;
      }
      if (storageModalOpen || savePayload !== null) return;
      event.preventDefault();
      setSearchOpen((open) => !open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [storageModalOpen, savePayload]);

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
        const canLeave = await flushAll();
        if (!canLeave) return;
        closeActiveNote();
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
      flushAll,
      closeActiveNote,
      rpc,
      clearSelection,
      updateSaveStatus,
      navigate,
      report,
    ],
  );

  const selectedSummary = summaries.find((entry) => entry.id === doc?.id);
  const moveTarget =
    moveMenuFor === null
      ? null
      : moveMenuFor.kind === "diagram"
        ? (summaries.find((entry) => entry.id === moveMenuFor.id) ?? null)
        : (notes.find((entry) => entry.id === moveMenuFor.id) ?? null);
  const moveTargetTitle = moveTarget?.title ?? "";
  const levelOneFolders = folders.filter((folder) => folder.parentId === null);
  const childFolders = (id: string) =>
    folders.filter((folder) => folder.parentId === id);
  const busy = saveStatus === "saving";
  const armedDelete = doc !== null && pendingDeleteId === doc.id;
  const folderIds = new Set(folders.map((folder) => folder.id));
  const rootDiagrams = summaries.filter(
    (entry) => entry.folderId === null || !folderIds.has(entry.folderId),
  );
  const rootNotes = notes.filter(
    (entry) => entry.folderId === null || !folderIds.has(entry.folderId),
  );
  const storageLabel =
    storageState?.mode === "fs"
      ? (storageState.resolvedStorageDir
          .split(/[\\/]/u)
          .filter((part) => part !== "")
          .pop() ?? "Папка")
      : "База BB";

  const openMoveMenu = (
    event: ReactMouseEvent<HTMLButtonElement>,
    kind: "diagram" | "note",
    entryId: string,
  ) => {
    if (moveMenuFor?.kind === kind && moveMenuFor.id === entryId) {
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
    setMoveMenuFor({ kind, id: entryId });
  };

  const beginRowRename = useCallback(
    (kind: "diagram" | "note", id: string, title: string) => {
      cancelDeferredRowOpen();
      rowRenameEscapeRef.current = false;
      setPendingDeleteId(null);
      setPendingDeleteNoteId(null);
      setMoveMenuFor(null);
      setRenamingRow({ kind, id });
      setRowNameDraft(title);
    },
    [cancelDeferredRowOpen],
  );

  const commitRowRename = useCallback(async () => {
    const pending = renamingRow;
    if (pending === null || rowRenameBusyRef.current) return;
    const id = pending.id;
    const title = rowNameDraft.trim();
    const previousTitle =
      pending.kind === "diagram"
        ? docRef.current?.id === id
          ? docRef.current.title
          : (summaries.find((entry) => entry.id === id)?.title ?? "")
        : activeNoteRef.current?.id === id
          ? activeNoteRef.current.title
          : (notes.find((entry) => entry.id === id)?.title ?? "");
    if (title === "" || title === previousTitle) {
      setRenamingRow(null);
      return;
    }

    rowRenameBusyRef.current = true;
    const clearIfSame = () => {
      setRenamingRow((current) =>
        current !== null && current.kind === pending.kind && current.id === id
          ? null
          : current,
      );
    };
    try {
      if (pending.kind === "diagram") {
        if (docRef.current?.id === id) {
          // Active diagram: mutate the open document so unsaved canvas and
          // notes edits keep their history and autosave once.
          mutate((current) => ({
            ...current,
            title,
            updatedAt: Date.now(),
          }));
          setSummaries((previous) =>
            previous.map((entry) =>
              entry.id === id
                ? { ...entry, title, updatedAt: Date.now() }
                : entry,
            ),
          );
        } else {
          const loaded = await rpc.call("diagrams_get", { id });
          if (docRef.current?.id === id) {
            clearIfSame();
            return;
          }
          const saved = await rpc.call("diagrams_save", {
            diagram: { ...loaded.diagram, title, updatedAt: Date.now() },
          });
          setSummaries((previous) => [
            summarizeDiagram(saved.diagram),
            ...previous.filter((entry) => entry.id !== id),
          ]);
        }
      } else if (activeNoteRef.current?.id === id) {
        updateNote({ title });
        setNotes((previous) =>
          previous.map((entry) =>
            entry.id === id
              ? { ...entry, title, updatedAt: Date.now() }
              : entry,
          ),
        );
      } else {
        const loaded = await rpc.call("notes_get", { id });
        if (activeNoteRef.current?.id === id) {
          clearIfSame();
          return;
        }
        const saved = await rpc.call("notes_save", {
          note: { ...loaded.note, title, updatedAt: Date.now() },
        });
        setNotes((previous) => [
          summarizeNote(saved.note),
          ...previous.filter((entry) => entry.id !== id),
        ]);
      }
      clearIfSame();
    } catch (cause) {
      report(cause);
    } finally {
      rowRenameBusyRef.current = false;
    }
  }, [renamingRow, rowNameDraft, summaries, notes, mutate, updateNote, rpc, report]);

  const cancelRowRename = useCallback(() => {
    rowRenameEscapeRef.current = true;
    setRenamingRow(null);
  }, []);

  const renderRowRenameInput = (
    kind: "diagram" | "note",
    id: string,
    title: string,
  ): ReactElement => (
    <div className="rounded-lg border border-primary/40 bg-card px-2.5 py-2 pr-20">
      <input
        autoFocus
        value={rowNameDraft}
        maxLength={200}
        onChange={(event) => setRowNameDraft(event.target.value)}
        onBlur={() => {
          if (rowRenameEscapeRef.current) {
            rowRenameEscapeRef.current = false;
            setRowNameDraft(title);
            setRenamingRow(null);
            return;
          }
          void commitRowRename();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            cancelRowRename();
          }
        }}
        aria-label={
          kind === "diagram"
            ? `Новое название диаграммы «${title}»`
            : `Новое название заметки «${title}»`
        }
        className="w-full rounded border border-input bg-background px-1.5 py-1 text-sm font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
    </div>
  );

  const renderDiagramRow = (entry: DiagramSummary) => {
    const isArmed = pendingDeleteId === entry.id;
    const isRenaming =
      renamingRow?.kind === "diagram" && renamingRow.id === entry.id;
    return (
      <li
        key={entry.id}
        className="group relative"
        draggable={!isRenaming}
        onDragStart={(event) => {
          if (isRenaming) return;
          event.dataTransfer.setData("text/flow-diagram", entry.id);
          event.dataTransfer.effectAllowed = "move";
        }}
      >
        {isRenaming ? (
          renderRowRenameInput("diagram", entry.id, entry.title)
        ) : (
          <ActionTooltip label={`Открыть диаграмму «${entry.title}»`}>
            <button
              type="button"
              onClick={(event) => {
                if (event.detail > 1) {
                  cancelDeferredRowOpen();
                  return;
                }
                if (event.detail === 0) {
                  cancelDeferredRowOpen();
                  void loadDiagram(entry.id, { navigate: true });
                  return;
                }
                deferRowOpen(() =>
                  void loadDiagram(entry.id, { navigate: true }),
                );
              }}
              onDoubleClick={() =>
                beginRowRename("diagram", entry.id, entry.title)
              }
              aria-current={entry.id === doc?.id}
              aria-label={`Открыть «${entry.title}»`}
              className={cn(
                "w-full cursor-pointer rounded-lg border px-2.5 py-2 pr-20 text-left transition-colors",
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
        )}
        {isRenaming ? null : (
        <div className="absolute right-1 top-1 flex items-center">
          <ActionTooltip label="Переименовать диаграмму">
            <button
              type="button"
              onClick={() =>
                beginRowRename("diagram", entry.id, entry.title)
              }
              aria-label={`Переименовать диаграмму «${entry.title}»`}
              className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="Pencil" className="size-3.5" />
            </button>
          </ActionTooltip>
          <ActionTooltip label="Переместить в другую папку">
            <button
              type="button"
              onClick={(event) => openMoveMenu(event, "diagram", entry.id)}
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
        )}
      </li>
    );
  };

  const renderNoteRow = (entry: NoteSummary) => {
    const isArmed = pendingDeleteNoteId === entry.id;
    const isActive = activeNote?.id === entry.id;
    const isRenaming =
      renamingRow?.kind === "note" && renamingRow.id === entry.id;
    return (
      <li
        key={entry.id}
        className="group relative"
        draggable={!isRenaming}
        onDragStart={(event) => {
          if (isRenaming) return;
          event.dataTransfer.setData("text/flow-note", entry.id);
          event.dataTransfer.effectAllowed = "move";
        }}
      >
        {isRenaming ? (
          renderRowRenameInput("note", entry.id, entry.title)
        ) : (
          <ActionTooltip label={`Открыть заметку «${entry.title}»`}>
            <button
              type="button"
              onClick={(event) => {
                if (event.detail > 1) {
                  cancelDeferredRowOpen();
                  return;
                }
                if (event.detail === 0) {
                  cancelDeferredRowOpen();
                  void openNote(entry.id);
                  return;
                }
                deferRowOpen(() => void openNote(entry.id));
              }}
              onDoubleClick={() =>
                beginRowRename("note", entry.id, entry.title)
              }
              aria-current={isActive}
              aria-label={`Открыть заметку «${entry.title}»`}
              className={cn(
                "w-full cursor-pointer rounded-lg border px-2.5 py-2 pr-20 text-left transition-colors",
                isActive
                  ? "border-primary/40 bg-primary/10"
                  : "border-transparent hover:bg-muted",
              )}
            >
            <span className="flex min-w-0 items-center gap-1.5">
              <Icon
                name="FileText"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="truncate text-sm font-medium">
                {entry.title}
              </span>
              <span className="shrink-0 rounded border border-border px-1 text-[9px] text-muted-foreground">
                .md
              </span>
            </span>
            <span className="mt-0.5 block text-[11px] text-muted-foreground">
              {formatUpdatedAt(entry.updatedAt)}
            </span>
            </button>
          </ActionTooltip>
        )}
        {isRenaming ? null : (
        <div className="absolute right-1 top-1 flex items-center">
          <ActionTooltip label="Переименовать заметку">
            <button
              type="button"
              onClick={() => beginRowRename("note", entry.id, entry.title)}
              aria-label={`Переименовать заметку «${entry.title}»`}
              className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="Pencil" className="size-3.5" />
            </button>
          </ActionTooltip>
          <ActionTooltip label="Переместить заметку в другую папку">
            <button
              type="button"
              onClick={(event) => openMoveMenu(event, "note", entry.id)}
              aria-label={`Переместить заметку «${entry.title}» в папку`}
              className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="FolderInput" className="size-3.5" />
            </button>
          </ActionTooltip>
          <ActionTooltip
            label={isArmed ? "Нажмите ещё раз, чтобы удалить" : "Удалить заметку"}
          >
            <button
              type="button"
              onClick={() => requestDeleteNote(entry.id)}
              aria-label={
                isArmed
                  ? `Подтвердить удаление заметки «${entry.title}»`
                  : `Удалить заметку «${entry.title}»`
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
        )}
      </li>
    );
  };

  const renderCreateFolderInput = (
    parentId: string | null,
    extraClass = "",
  ): ReactElement => {
    const parentName =
      parentId === null
        ? ""
        : (folders.find((entry) => entry.id === parentId)?.name ?? "");
    return (
      <div
        className={cn(
          "mb-2 flex items-center gap-1 rounded-md border border-primary/40 bg-card px-1.5 py-1",
          extraClass,
        )}
      >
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
            if (event.key === "Escape") {
              setCreatingFolder(false);
              setNewFolderParentId(null);
            }
          }}
          placeholder={
            parentId === null
              ? "Название папки"
              : `Название подпапки в «${parentName}»`
          }
          aria-label="Название новой папки"
          className="min-w-0 flex-1 bg-transparent text-sm outline-none"
        />
      </div>
    );
  };

  const renderFolderBlock = (
    folder: DiagramFolder,
    depth: 0 | 1,
  ): ReactElement => {
    const collapsed = collapsedFolders.has(folder.id);
    const armed = pendingDeleteFolderId === folder.id;
    const folderDiagrams = summaries.filter(
      (entry) => entry.folderId === folder.id,
    );
    const folderNotes = notes.filter((entry) => entry.folderId === folder.id);
    const children = depth === 0 ? childFolders(folder.id) : [];
    const empty = folderDiagrams.length + folderNotes.length === 0;
    return (
      <li
        key={folder.id}
        className="rounded-lg border border-transparent hover:border-border/60"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.stopPropagation();
          const diagramId = event.dataTransfer.getData("text/flow-diagram");
          const noteId = event.dataTransfer.getData("text/flow-note");
          if (diagramId !== "") void moveDiagram(diagramId, folder.id);
          else if (noteId !== "") void moveNote(noteId, folder.id);
        }}
      >
        <div
          className={cn("flex items-center gap-1 py-1", depth === 0 ? "px-1" : "pl-6 pr-1")}
        >
          <ActionTooltip label={collapsed ? "Развернуть папку" : "Свернуть папку"}>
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
              onChange={(event) => setFolderNameDraft(event.target.value)}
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
            {folderDiagrams.length + folderNotes.length}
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
          <ActionTooltip label="Создать заметку .md в этой папке">
            <button
              type="button"
              onClick={() => void createNote(folder.id)}
              aria-label={`Создать заметку в папке «${folder.name}»`}
              className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Icon name="FileText" className="size-3.5" />
            </button>
          </ActionTooltip>
          {depth === 0 ? (
            <ActionTooltip label="Создать подпапку (2-й уровень)">
              <button
                type="button"
                onClick={() => {
                  setCreatingFolder(true);
                  setNewFolderName("");
                  setNewFolderParentId(folder.id);
                  setCollapsedFolders((previous) => {
                    const next = new Set(previous);
                    next.delete(folder.id);
                    return next;
                  });
                }}
                aria-label={`Создать подпапку в «${folder.name}»`}
                className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="FolderPlus" className="size-3.5" />
              </button>
            </ActionTooltip>
          ) : null}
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
                ? "Нажмите ещё раз: папка удалится, содержимое останется"
                : "Удалить папку (содержимое перейдёт выше)"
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
              <Icon name={armed ? "Check" : "Trash2"} className="size-3.5" />
            </button>
          </ActionTooltip>
        </div>

        {creatingFolder && newFolderParentId === folder.id
          ? renderCreateFolderInput(folder.id, "ml-6")
          : null}

        {collapsed ? null : (
          <div className={cn("flex flex-col gap-1 pb-1", depth === 0 ? "pl-6 pr-1" : "pl-10 pr-1")}>
            {children.length > 0 ? (
              <ul className="flex flex-col gap-1">
                {children.map((child) => renderFolderBlock(child, 1))}
              </ul>
            ) : null}
            <ul className="flex flex-col gap-1">
              {empty ? (
                <li className="px-2 py-1 text-[11px] text-muted-foreground">
                  Пусто — перетащите диаграмму или заметку сюда.
                </li>
              ) : (
                <>
                  {folderDiagrams.map(renderDiagramRow)}
                  {folderNotes.map(renderNoteRow)}
                </>
              )}
            </ul>
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="flex h-full min-h-0 w-full bg-background">
      {leftPanelOpen ? (
        <>
          <div
            className="fixed inset-0 z-30 bg-black/30 sm:hidden"
            onClick={() => setLeftPanelOpen(false)}
            aria-hidden="true"
          />
          <aside
            className="fixed inset-y-0 left-0 z-40 flex shrink-0 flex-col border-r border-border bg-card shadow-xl sm:static sm:z-auto sm:bg-muted/20 sm:shadow-none"
            style={{ width: 250, maxWidth: "100vw" }}
            aria-label="Список диаграмм и папок"
          >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <span className="text-sm font-medium">Диаграммы</span>
            <div className="flex items-center gap-1">
              <ActionTooltip label="Свернуть левую панель">
                <button
                  type="button"
                  onClick={() => setLeftPanelOpen(false)}
                  aria-label="Свернуть левую панель"
                  className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Icon name="PanelLeftClose" className="size-4" />
                </button>
              </ActionTooltip>
              <ActionTooltip label="Создать папку">
                <button
                  type="button"
                  onClick={() => {
                    setCreatingFolder(true);
                    setNewFolderName("");
                    setNewFolderParentId(null);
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
              <ActionTooltip label="Создать заметку .md в корне списка">
                <button
                  type="button"
                  onClick={() => void createNote(null)}
                  aria-label="Новая заметка .md"
                  className="grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Icon name="FileText" className="size-4" />
                </button>
              </ActionTooltip>
            </div>
          </div>

          <div className="px-2 pt-2">
            <ActionTooltip label="Поиск по диаграммам, блокам и .md заметкам (⌘K)">
              <button
                type="button"
                onClick={() => setSearchOpen(true)}
                aria-label="Поиск…"
                className="flex w-full cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="Search" className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-left">
                  Поиск…
                </span>
                <kbd className="shrink-0 rounded border border-border bg-muted px-1 font-mono text-[10px]">
                  ⌘K
                </kbd>
              </button>
            </ActionTooltip>
          </div>

          <div
            className="min-h-0 flex-1 overflow-auto p-2"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              const diagramId = event.dataTransfer.getData("text/flow-diagram");
              const noteId = event.dataTransfer.getData("text/flow-note");
              if (diagramId !== "") void moveDiagram(diagramId, null);
              else if (noteId !== "") void moveNote(noteId, null);
            }}
          >
            {creatingFolder && newFolderParentId === null
              ? renderCreateFolderInput(null)
              : null}

            <div className="mb-1 flex items-center gap-1 px-1 text-[11px] uppercase tracking-wide text-muted-foreground">
              <Icon name="Inbox" className="size-3.5" />
              Без папки
            </div>
            <ul className="flex flex-col gap-1">
              {rootDiagrams.length + rootNotes.length === 0 ? (
                <li className="px-2 pb-2 text-xs text-muted-foreground">
                  Перетащите сюда диаграмму или заметку .md, либо создайте новую.
                </li>
              ) : (
                <>
                  {rootDiagrams.map(renderDiagramRow)}
                  {rootNotes.map(renderNoteRow)}
                </>
              )}
            </ul>

            <ul className="mt-3 flex flex-col gap-1">
              {levelOneFolders.map((folder) => renderFolderBlock(folder, 0))}
            </ul>
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border p-2">
            <ActionTooltip
              label={`Настроить папку хранения диаграмм и .md файлов${
                storageState?.resolvedStorageDir
                  ? ` (сейчас: ${storageState.resolvedStorageDir})`
                  : " (сейчас: встроенная база BB)"
              }`}
            >
              <button
                type="button"
                onClick={() => setStorageModalOpen(true)}
                aria-label="Настройки хранения"
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="Settings" className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{storageLabel}</span>
                <Icon name="ChevronRight" className="size-3.5 shrink-0" />
              </button>
            </ActionTooltip>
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
        </>
      ) : null}

      <section className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
        {activeNote === null ? (
          <>
        <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <ActionTooltip
            label={
              leftPanelOpen
                ? "Скрыть левую панель (список папок и диаграмм)"
                : "Показать левую панель (список папок и диаграмм)"
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setLeftPanelOpen(!leftPanelOpen)}
              aria-pressed={leftPanelOpen}
              aria-label={
                leftPanelOpen ? "Скрыть левую панель" : "Показать левую панель"
              }
            >
              <Icon
                name={leftPanelOpen ? "PanelLeftClose" : "PanelLeftOpen"}
                className="size-4"
              />
            </Button>
          </ActionTooltip>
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

          <ActionTooltip label="Нажмите, чтобы переименовать диаграмму (Enter — сохранить, Esc — отменить)">
            <input
              value={titleDraft}
              maxLength={200}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => {
                if (titleEscapeRef.current) {
                  titleEscapeRef.current = false;
                  setTitleDraft(doc?.title ?? "");
                  return;
                }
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
                if (event.key === "Escape") {
                  event.preventDefault();
                  titleEscapeRef.current = true;
                  setTitleDraft(doc?.title ?? "");
                  event.currentTarget.blur();
                }
              }}
              aria-label="Название диаграммы"
              className="min-w-0 flex-1 rounded-md border border-border/50 bg-transparent px-2 py-1 text-sm font-medium outline-none hover:border-border focus-visible:border-input focus-visible:ring-1 focus-visible:ring-ring"
            />
          </ActionTooltip>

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
            <ActionTooltip
              label="Поиск по диаграммам, блокам и .md заметкам"
              shortcut="⌘K"
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => setSearchOpen(true)}
                aria-label="Поиск"
              >
                <Icon name="Search" className="size-4" />
              </Button>
            </ActionTooltip>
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
            <ActionTooltip label={spacingTooltip(doc?.spacing ?? "normal")}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  mutate((current) =>
                    setDiagramSpacing(current, nextSpacing(current.spacing)),
                  )
                }
                disabled={doc === null}
                aria-label={`Интервал между блоками: ${SPACING_LABELS[doc?.spacing ?? "normal"]}`}
              >
                <Icon
                  name={SPACING_ICONS[doc?.spacing ?? "normal"]}
                  className="size-4"
                />
                <span className="hidden md:inline">
                  {SPACING_LABELS[doc?.spacing ?? "normal"]}
                </span>
              </Button>
            </ActionTooltip>
            <ActionTooltip label="Открыть или скрыть заметки Markdown">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  openRightPanel(rightPanel === "notes" ? "none" : "notes")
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
                  openRightPanel(rightPanel === "uml" ? "none" : "uml")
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
            <ActionTooltip
              label={
                rightPanel !== "none"
                  ? "Свернуть правую панель (Заметки / UML)"
                  : "Развернуть правую панель (Заметки / UML)"
              }
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={toggleRightPanel}
                disabled={doc === null}
                aria-pressed={rightPanel !== "none"}
                aria-label={
                  rightPanel !== "none"
                    ? "Свернуть правую панель"
                    : "Развернуть правую панель"
                }
              >
                <Icon
                  name={
                    rightPanel !== "none" ? "PanelRightClose" : "PanelRightOpen"
                  }
                  className="size-4"
                />
              </Button>
            </ActionTooltip>
            <ActionTooltip label="Скопировать схему как PNG-картинку в буфер обмена">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void copyPng(false)}
                disabled={doc === null || copyingPng}
                aria-label="Скопировать PNG"
                className={cn(pngCopied && "text-primary")}
              >
                <Icon
                  name={pngCopied ? "Check" : "ClipboardCopy"}
                  className="size-4"
                />
                <span className="hidden sm:inline">
                  {pngCopied ? "Скопирован" : "PNG"}
                </span>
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
                    <ActionTooltip label="Скопировать PNG текущей темы в буфер обмена">
                      <button
                        type="button"
                        role="menuitem"
                        disabled={copyingPng}
                        onClick={() => {
                          setExportOpen(false);
                          void copyPng(false);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Icon
                          name="ClipboardCopy"
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        Копировать PNG в буфер
                      </button>
                    </ActionTooltip>
                    <ActionTooltip label="Скопировать PNG с прозрачным фоном">
                      <button
                        type="button"
                        role="menuitem"
                        disabled={copyingPng}
                        onClick={() => {
                          setExportOpen(false);
                          void copyPng(true);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Icon
                          name="ClipboardCopy"
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        Копировать PNG (прозрачный фон)
                      </button>
                    </ActionTooltip>
                    <div className="my-1 h-px bg-border" role="separator" />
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
              selectedNodeIds={selectedNodeIds}
              selectedEdgeId={selectedEdgeId}
              selectedFrameId={selectedFrameId}
              connectingFrom={connectingFrom}
              focusNodeRequest={focusNodeRequest}
              wikiTargets={wikiTargets}
              onSelectNodes={selectNodes}
              onToggleNodeSelection={toggleNodeSelection}
              onSelectEdge={(id) => {
                setSelectedEdgeId(id);
                if (id !== null) {
                  setSelectedNodeIds([]);
                  setSelectedFrameId(null);
                }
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
                setSelectedNodeIds([result.nodeId]);
                setSelectedEdgeId(null);
              }}
              onMoveNodes={(moves, snap) =>
                mutate((current) => moveNodes(current, moves, snap))
              }
              onUpdateNode={(nodeId, patch) =>
                mutate((current) => updateNode(current, nodeId, patch))
              }
              onUpdateNodes={(ids, patch) =>
                mutate((current) => updateNodes(current, ids, patch))
              }
              onDeleteNode={(nodeId) => {
                mutate((current) => deleteNode(current, nodeId));
                setSelectedNodeIds((previous) =>
                  previous.filter((id) => id !== nodeId),
                );
              }}
              onDeleteNodes={deleteSelectionNodes}
              onDuplicateNodes={duplicateSelection}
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
                setSelectedNodeIds([nodeId]);
                setSelectedEdgeId(null);
              }}
              onOpenLinkedTarget={openLinkedTarget}
              onSetNodeLink={setNodeLink}
              onCreateLinkedNote={(nodeId, title) =>
                void createLinkedNote(nodeId, title)
              }
              onSelectFrame={selectFrame}
              onAddFrame={createFrame}
              onMoveFrame={(frameId, dx, dy, snap) =>
                mutate((current) =>
                  moveFrameWithNodes(current, frameId, dx, dy, snap),
                )
              }
              onResizeFrame={(frameId, width, height, snap) =>
                mutate((current) =>
                  resizeFrame(current, frameId, width, height, snap),
                )
              }
              onUpdateFrame={(frameId, patch) =>
                mutate((current) => updateFrame(current, frameId, patch))
              }
              onDeleteFrame={deleteSelectedFrame}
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
          </>
        ) : (
          <StandaloneNoteEditor
            note={activeNote}
            saveStatus={noteSaveStatus}
            wikiTargets={wikiTargets}
            onOpenWikiLink={(target, resolved) =>
              void openWikiLink(target, resolved)
            }
            leftPanelOpen={leftPanelOpen}
            onToggleLeftPanel={() => setLeftPanelOpen(!leftPanelOpen)}
            onOpenSearch={() => setSearchOpen(true)}
            onChange={updateNote}
            onCopy={() => void copyNote()}
            onSaveAs={() => void saveNoteAsFile()}
            onUploadImage={(file) =>
              uploadImageAsset(file, activeNote.folderId ?? null)
            }
            onLoadAsset={loadAsset}
            assetScope={
              storageState?.mode === "fs"
                ? storageState.resolvedStorageDir
                : "kv"
            }
            onLoadBacklinks={loadBacklinks}
            onOpenBacklink={(hit) => void openBacklink(hit)}
            backlinksRevision={backlinksRevision}
            onDelete={() => void removeNote(activeNote.id)}
            onClose={() => {
              void (async () => {
                const ok = await flushPendingNoteSave();
                if (!ok) return;
                noteLoadSeqRef.current += 1;
                lastSavedNoteRef.current = null;
                noteDirtyRef.current = false;
                setActiveNote(null);
              })();
            }}
          />
        )}
      </section>

      {activeNote === null && rightPanel !== "none" && doc !== null ? (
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
              wikiTargets={wikiTargets}
              onOpenWikiLink={(target, resolved) =>
                void openWikiLink(target, resolved)
              }
              notesMode={notesMode}
              onNotesModeChange={setNotesMode}
              onChangeNotes={updateNotes}
              onToggleCheckbox={toggleNotesCheckbox}
              onCopyNotes={() => void copyNotes()}
              onSaveNotes={() => void handleExport("markdown-notes")}
              onPanelChange={openRightPanel}
              onSaveUml={(format) => void handleExport(format)}
              onUploadImage={(file) =>
                uploadImageAsset(file, doc.folderId ?? null)
              }
              onLoadAsset={loadAsset}
              assetScope={
                storageState?.mode === "fs"
                  ? storageState.resolvedStorageDir
                  : "kv"
              }
              onLoadBacklinks={loadBacklinks}
              onOpenBacklink={(hit) => void openBacklink(hit)}
              backlinksRevision={backlinksRevision}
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

      {searchOpen ? (
        <SearchModal
          onClose={() => setSearchOpen(false)}
          onSearch={searchStoreHits}
          onOpen={(hit) => void openSearchHit(hit)}
          folders={folders}
        />
      ) : null}

      <DiskSaveModal
        payload={savePayload}
        onClose={() => setSavePayload(null)}
        onSaveToDisk={(payload, dirPath, fileName) =>
          saveToDisk(payload, dirPath, fileName)
        }
        onBrowserDownload={(payload) => triggerBrowserDownload(payload)}
        initialDir={storageState?.resolvedDefaultExportDir}
      />

      {storageModalOpen ? (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Настройки хранения диаграмм"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) {
              setStorageModalOpen(false);
            }
          }}
        >
          <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
              <h2 className="text-sm font-semibold">
                Хранение диаграмм и заметок
              </h2>
              <ActionTooltip label="Закрыть настройки хранения">
                <button
                  type="button"
                  onClick={() => setStorageModalOpen(false)}
                  aria-label="Закрыть"
                  className="grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Icon name="X" className="size-4" />
                </button>
              </ActionTooltip>
            </div>
            <div className="min-h-0 overflow-auto p-4">
              <StorageSettingsForm onSaved={setStorageState} />
            </div>
          </div>
        </div>
      ) : null}

      {moveTarget !== null && moveMenuFor !== null && moveMenuAnchor !== null
        ? createPortal(
            <>
              <div
                className="fixed inset-0 z-[55]"
                onClick={() => setMoveMenuFor(null)}
                aria-hidden="true"
              />
              <div
                role="menu"
                aria-label={`Папка для «${moveTargetTitle}»`}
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
                    onClick={() => {
                      if (moveMenuFor.kind === "note") {
                        void moveNote(moveMenuFor.id, null);
                      } else {
                        void moveDiagram(moveMenuFor.id, null);
                      }
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted",
                      moveTarget.folderId === null && "font-medium text-primary",
                    )}
                  >
                    <Icon name="FolderMinus" className="size-3.5" />
                    Без папки
                  </button>
                </ActionTooltip>
                {levelOneFolders.map((folder) => (
                  <div key={folder.id}>
                    <ActionTooltip
                      label={`Переместить в папку «${folder.name}»`}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          if (moveMenuFor.kind === "note") {
                            void moveNote(moveMenuFor.id, folder.id);
                          } else {
                            void moveDiagram(moveMenuFor.id, folder.id);
                          }
                        }}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted",
                          moveTarget.folderId === folder.id &&
                            "font-medium text-primary",
                        )}
                      >
                        <Icon name="Folder" className="size-3.5" />
                        <span className="truncate">{folder.name}</span>
                      </button>
                    </ActionTooltip>
                    {childFolders(folder.id).map((child) => (
                      <ActionTooltip
                        key={child.id}
                        label={`Переместить в подпапку «${child.name}»`}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            if (moveMenuFor.kind === "note") {
                              void moveNote(moveMenuFor.id, child.id);
                            } else {
                              void moveDiagram(moveMenuFor.id, child.id);
                            }
                          }}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-2 rounded-md py-1.5 pl-7 pr-2 text-left text-sm hover:bg-muted",
                            moveTarget.folderId === child.id &&
                              "font-medium text-primary",
                          )}
                        >
                          <Icon name="Folder" className="size-3 text-muted-foreground" />
                          <span className="truncate">{child.name}</span>
                        </button>
                      </ActionTooltip>
                    ))}
                  </div>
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
  app.slots.settingsSection({
    id: "storage",
    title: "Хранение диаграмм и заметок",
    description:
      "Папка на диске или встроенная база BB, перенос данных, папка экспорта по умолчанию.",
    component: StorageSettingsSection,
  });
  app.slots.navPanel({
    id: "diagrams",
    title: "Диаграммы",
    icon: "flow-diagrams/logo",
    path: PANEL_PATH,
    component: DiagramsPage,
  });
});
