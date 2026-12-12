import type { ComponentType, CSSProperties, SVGProps } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bold,
  Check,
  ChevronDown,
  ChevronRight,
  CloudCheck,
  Code2,
  Copy,
  Diamond,
  Download,
  FileCode2,
  FileImage,
  FileJson,
  FilePlus2,
  FileText,
  Folder,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  GitBranch,
  HardDriveDownload,
  Heading2,
  Image,
  Inbox,
  LayoutGrid,
  Link2,
  List,
  ListChecks,
  LoaderCircle,
  Maximize,
  Minus,
  Network,
  PanelRightClose,
  Pencil,
  Plus,
  Redo2,
  Square,
  SquarePlus,
  StickyNote,
  Trash2,
  TriangleAlert,
  Undo2,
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
  Bold,
  Check,
  ChevronDown,
  ChevronRight,
  CloudCheck,
  Code2,
  Copy,
  Diamond,
  Download,
  FileCode2,
  FileImage,
  FileJson,
  FilePlus2,
  FileText,
  Folder,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  GitBranch,
  HardDriveDownload,
  Heading2,
  Image,
  Inbox,
  LayoutGrid,
  Link2,
  List,
  ListChecks,
  LoaderCircle,
  Maximize,
  Minus,
  Network,
  PanelRightClose,
  Pencil,
  Plus,
  Redo2,
  Square,
  SquarePlus,
  StickyNote,
  TerminalShape,
  Trash2,
  TriangleAlert,
  Undo2,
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
  return <Component data-icon={name} {...rest} />;
}
