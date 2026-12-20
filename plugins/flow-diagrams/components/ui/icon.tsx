import type { ComponentType, CSSProperties, SVGProps } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  CloudCheck,
  Columns2,
  Code2,
  Copy,
  CopyPlus,
  Diamond,
  Download,
  FileCode2,
  FileImage,
  FileJson,
  FilePlus2,
  FileText,
  FoldVertical,
  Folder,
  Frame,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Hand,
  HardDriveDownload,
  Image,
  ImagePlus,
  Inbox,
  LayoutGrid,
  Link2,
  LoaderCircle,
  Map,
  Maximize,
  Minus,
  MousePointer2,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  Redo2,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  SquarePlus,
  StickyNote,
  Trash2,
  TriangleAlert,
  Undo2,
  Unlink,
  UnfoldVertical,
  Upload,
  Workflow,
  X,
} from "lucide-react";

type IconComponent = ComponentType<
  SVGProps<SVGSVGElement> & { "data-icon"?: string }
>;

/**
 * Wide stadium outline for the "Старт / конец" shape. Lucide's `Pill` is a
 * medicine capsule; a flowchart terminal is a flat, wide pill.
 */
function TerminalShape(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={props["aria-label"] === undefined ? true : undefined}
      focusable="false"
      {...props}
    >
      <rect x="2" y="6" width="20" height="12" rx="6" />
    </svg>
  );
}

/**
 * Every glyph the plugin may render. Lucide components are bundled directly
 * (no host lookup), and the strict key type means an unknown `name` is a
 * compile error instead of BB's silent `Zap` fallback.
 */
export const ICONS = {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  ClipboardCopy,
  CloudCheck,
  Code2,
  Copy,
  CopyPlus,
  Diamond,
  Download,
  FileCode2,
  FileImage,
  FileJson,
  FilePlus2,
  FileText,
  FoldVertical,
  Folder,
  Frame,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Hand,
  HardDriveDownload,
  Image,
  ImagePlus,
  Inbox,
  LayoutGrid,
  Link2,
  LoaderCircle,
  Map,
  Maximize,
  Minus,
  MousePointer2,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  Redo2,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  SquarePlus,
  StickyNote,
  TerminalShape,
  Trash2,
  TriangleAlert,
  Undo2,
  Unlink,
  UnfoldVertical,
  Upload,
  Workflow,
  X,
} satisfies Record<string, IconComponent>;

export type IconName = keyof typeof ICONS;

export interface IconProps {
  name: IconName;
  className?: string;
  style?: CSSProperties;
  "aria-hidden"?: boolean | "false" | "true";
  "aria-label"?: string;
}

/** Renders the real bundled SVG; never falls back to a generic glyph. */
export function Icon({ name, ...rest }: IconProps) {
  const Component = ICONS[name] as IconComponent;
  return <Component data-icon={name} data-icon-root="" {...rest} />;
}
