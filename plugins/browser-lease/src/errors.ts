/** Translating BB Desktop's raw HTTP failures into actionable CLI errors. */
import { PluginCliError, experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { redactSensitiveText, stripControlChars } from "./allowlist";

const DETAIL_MAX_CHARS = 200;

const RETRY_HINT =
  "Retry the command; if it persists, reload the leased tab in BB Desktop.";
const BRIDGE_HINT =
  "BB Desktop's bridge returned a gateway error; retry shortly, and open BB Desktop if it stays down.";
const DESKTOP_HINT =
  "Open BB Desktop with a Browser tab and retry; if it persists, reload the tab.";

/** One translate-able operation: lease-scoped calls answer 404 for a lease. */
export type DesktopOperation =
  | "acquireControl"
  | "releaseControl"
  | "openConnection"
  | "rpc";

/** The one `aborted` error, so every module reports cancellation alike. */
export function abortedError(): PluginCliError {
  return new PluginCliError("Operation aborted", {
    code: "aborted",
    hint: "The request was cancelled; retry it.",
  });
}

/** One-line, secret-free server detail for a translated error message. */
function serverDetail(error: experimental_BbHttpError): string {
  const detail = stripControlChars(redactSensitiveText(error.message))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DETAIL_MAX_CHARS);
  return detail === "" ? `HTTP ${String(error.status)}` : detail;
}

/**
 * A 404/410 only means "this lease is gone" on a lease-scoped call; on a plain
 * `rpc` it means the instance, the tab or the connection is missing.
 */
function isLeaseScoped(operation: DesktopOperation): boolean {
  return operation === "releaseControl" || operation === "openConnection";
}

/**
 * The server's own rejections carry the recovery path; a raw
 * `experimental_BbHttpError` reaching `defineCli` would surface as a generic
 * `command_failed` with no hint. Returns null for errors this module does not
 * recognise, so callers rethrow the original.
 *
 * A 502 is NOT always "someone else controls the tab": the desktop bridge also
 * answers 502 when it is restarting or when the browser lease is unavailable.
 * Only the server's own wording may claim a foreign controller, because that
 * code is terminal and makes callers drop the stored lease. A foreign
 * controller that arrives as an unrecognised 502 message is caught on the next
 * retry anyway: `verifyLiveTab` reads `rawTab.control` and parks cleanly.
 */
export function translateDesktopError(
  error: unknown,
  operation: DesktopOperation,
): PluginCliError | null {
  if (!(error instanceof experimental_BbHttpError)) return null;
  const detail = serverDetail(error);
  const status = error.status;
  const serverSaysControlled =
    /already has a controller|already controlled/i.test(detail);
  if (serverSaysControlled) {
    return new PluginCliError(
      `The tab is already under another controller (${detail})`,
      {
        code: "tab_already_controlled",
        hint: "Run `bb browser-lease release` (or release the other controller in BB Desktop), then attach again.",
      },
    );
  }
  if ((status === 404 || status === 410) && isLeaseScoped(operation)) {
    return new PluginCliError(`The lease is no longer known (${detail})`, {
      code: "lease_not_found",
      hint: "Re-attach the tab with `bb browser-lease attach --tab <tabId> --thread <threadId>`.",
    });
  }
  if (status === 404 || status === 410) {
    return new PluginCliError(
      `BB Desktop could not find the tab or instance (${detail})`,
      {
        code: "desktop_browser_not_found",
        hint: `Run \`bb browser-lease tabs --thread <threadId>\` to list the live tabs, then retry.`,
      },
    );
  }
  if (status === 403) {
    // The tab does not belong to the thread named in the request: permanent
    // for this lease, so it must not be retried on a timer.
    return new PluginCliError(
      `BB Desktop refuses this tab for the calling thread (${detail})`,
      {
        code: "tab_forbidden",
        hint: "Run `bb browser-lease tabs --thread <threadId>` and re-attach the tab with the thread that owns it (--thread).",
      },
    );
  }
  if (status === 502 || status === 503 || status === 504) {
    // Gateway errors are transient: they prove nothing about the lease.
    return new PluginCliError(
      `BB Desktop's bridge is unavailable (${detail})`,
      { code: "desktop_browser_error", hint: BRIDGE_HINT },
    );
  }
  if (status === 400 || error.code === "invalid_request") {
    return new PluginCliError(`BB Desktop rejected the request (${detail})`, {
      code: "desktop_browser_bad_request",
      hint:
        operation === "acquireControl"
          ? "Retry `bb browser-lease attach`; if it persists, run `bb browser-lease ceiling` to re-measure the server TTL cap."
          : RETRY_HINT,
    });
  }
  if (status === 409) {
    return new PluginCliError(`BB Desktop refused a conflicting call (${detail})`, {
      code: "desktop_browser_conflict",
      hint: "Wait a second and retry; a concurrent renew or take-over is in flight.",
    });
  }
  return new PluginCliError(`BB Desktop call failed (${detail})`, {
    code: "desktop_browser_error",
    hint: operation === "openConnection" ? DESKTOP_HINT : RETRY_HINT,
  });
}
