/**
 * One place where an RPC failure becomes what the panel shows.
 *
 * The server already sanitized the message and the hint (see `src/rpc.ts`), so
 * nothing here re-redacts: it only lifts the domain code, which arrives as the
 * first `code` issue, out of the envelope so the UI can branch on it.
 */
import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk/app";

export interface ParsedRpcError {
  /** Envelope code: `conflict`, `forbidden`, `invalid`, `not_found`, … */
  rpcCode: string | null;
  /** The backend's own `PluginCliError.code`, e.g. `lease_release_failed`. */
  domainCode: string | null;
  message: string;
  hint: string | null;
  fieldIssues: string[];
}

export function parseRpcError(error: unknown): ParsedRpcError {
  if (error instanceof experimental_PluginRpcCallError) {
    const issues = error.issues ?? [];
    const fieldIssues: string[] = [];
    let domainCode: string | null = null;
    let hint: string | null = null;
    for (const issue of issues) {
      const path = Array.isArray(issue.path) ? issue.path.join(".") : "";
      if (path === "code") domainCode = issue.message;
      else if (path === "hint") hint = issue.message;
      else fieldIssues.push(issue.message);
    }
    return {
      rpcCode: error.code,
      domainCode,
      message: error.message,
      hint,
      fieldIssues,
    };
  }
  const message =
    error instanceof Error && error.message !== ""
      ? error.message
      : "Unexpected error";
  return { rpcCode: null, domainCode: null, message, hint: null, fieldIssues: [] };
}

/** `"14m 20s"`, `"<1 min"`, `"0 min"` — never negative, never fractional. */
export function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 min";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return "<1 min";
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

/** Local wall-clock `HH:MM:SS`, for a recorded error timestamp. */
export function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/**
 * Recovery hint per backend code, shown next to a recorded renewal error. A
 * code we do not know gets no invented advice.
 */
const RECOVERY_HINTS: Record<string, string> = {
  tab_closed: "The leased tab was closed. Release this record and attach a new tab.",
  instance_unavailable:
    "BB Desktop disconnected or restarted. Reopen the tab and re-attach.",
  tab_already_controlled:
    "Another controller holds this tab. Release it in BB Desktop or re-attach.",
  host_not_allowed:
    "The tab's host is not in allowedHosts. Add the host above or release the lease.",
};

export function recoveryHint(code: string | null): string | null {
  return code === null ? null : (RECOVERY_HINTS[code] ?? null);
}
