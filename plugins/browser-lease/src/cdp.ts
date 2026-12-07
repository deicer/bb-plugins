/**
 * Minimal raw CDP client over Node's global WebSocket.
 *
 * Playwright `connectOverCDP` refuses this endpoint (its targets carry an
 * empty `browserContextId`) and `bb browser-automation` gives up with HTTP 502
 * while this plugin holds the lease, so the plugin speaks CDP itself. No `ws`
 * dependency and no Playwright: Node 22 has a global WebSocket.
 *
 * Secret hygiene: `wsEndpoint` is a live authenticated debugging capability.
 * It is never stored on an instance, never logged, and never part of a thrown
 * message.
 */
import { PluginCliError } from "@get-bb/plugin-sdk";
import {
  assertAllowedUrl,
  redactSensitiveText,
  sanitizeTabTitle,
  sanitizeUrl,
  stripControlChars,
} from "./allowlist";
import { abortedError, translateDesktopError } from "./errors";
import type { LeaseService, VerifiedTarget } from "./lease";
import type { TimerRegistry } from "./timers";

/** `@types/node` exposes WebSocket as a value, not a global interface. */
type NodeWebSocket = InstanceType<typeof WebSocket>;

const DEFAULT_TIMEOUT_MS = 10_000;
/** Floor for a user-supplied timeout; an internal budget may be smaller. */
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30_000;
/**
 * Timeout bounds shared with the CLI option specs, which otherwise repeat the
 * same three literals for every CDP-backed command.
 */
export const CDP_TIMEOUT_BOUNDS = {
  defaultMs: DEFAULT_TIMEOUT_MS,
  minMs: MIN_TIMEOUT_MS,
  maxMs: MAX_TIMEOUT_MS,
} as const;
/** Hard ceiling for one CDP operation, so a mutex hold stays bounded. */
const MAX_OPERATION_BUDGET_MS = 35_000;
/** Teardown is best effort: never let a detach outlive the operation budget. */
const DETACH_TIMEOUT_MS = 1_000;
const PROTOCOL_DETAIL_MAX_CHARS = 200;

const RELOAD_HINT =
  "Reload the BB Desktop Browser tab and retry `bb browser-lease state`.";
const BUDGET_HINT =
  "Raise --timeout, or check that the leased tab is responsive in BB Desktop.";

/** User-facing defaults and options: never below `MIN_TIMEOUT_MS`. */
const clampTimeout = (ms: number): number =>
  Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.trunc(ms)));

/**
 * Internal budgets (an operation's remaining time, a detach budget) are
 * honoured verbatim down to 1ms: flooring them at `MIN_TIMEOUT_MS` would make
 * a budget-capped call outlive the budget it was given.
 */
const clampBudget = (ms: number): number =>
  Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.trunc(ms)));

const budgetError = (): PluginCliError =>
  new PluginCliError("CDP operation budget exhausted", {
    code: "cdp_timeout",
    hint: BUDGET_HINT,
  });

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort: () => void;
}

/** A page target as reported by `Target.getTargets`. */
export interface CdpTargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
}

export interface CdpRuntimeResult {
  exceptionDetails?: unknown;
  result?: { value?: unknown };
}

export class CdpConnectionRegistry {
  private readonly activeClients = new Set<CdpClient>();

  register(client: CdpClient): void {
    this.activeClients.add(client);
  }

  unregister(client: CdpClient): void {
    this.activeClients.delete(client);
  }

  disposeAll(): void {
    for (const client of [...this.activeClients]) {
      client.close("plugin_disposed");
    }
    this.activeClients.clear();
  }
}

export interface CdpClientOptions {
  timeoutMs: number;
  signal: AbortSignal | undefined;
  cdpRegistry: CdpConnectionRegistry;
  timerRegistry: TimerRegistry;
}

export interface CdpSendOptions {
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class CdpClient {
  private readonly ws: NodeWebSocket;
  private readonly cdpRegistry: CdpConnectionRegistry;
  private readonly timerRegistry: TimerRegistry;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 0;
  private closed = false;
  private readonly onMessage: (event: MessageEvent) => void;
  private readonly onClose: () => void;
  private readonly onError: () => void;
  /** Last close reason, kept for diagnostics only: never a secret. */
  private closeReason = "closed";

  private constructor(
    ws: NodeWebSocket,
    cdpRegistry: CdpConnectionRegistry,
    timerRegistry: TimerRegistry,
  ) {
    this.ws = ws;
    this.cdpRegistry = cdpRegistry;
    this.timerRegistry = timerRegistry;
    this.onMessage = (event) => {
      this.handleMessage(event.data);
    };
    this.onClose = () => {
      this.close("socket_closed");
    };
    this.onError = () => {
      this.close("socket_error");
    };
    this.ws.addEventListener("message", this.onMessage);
    this.ws.addEventListener("close", this.onClose);
    this.ws.addEventListener("error", this.onError);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  static async connect(
    wsEndpoint: string,
    options: CdpClientOptions,
  ): Promise<CdpClient> {
    const { cdpRegistry, timerRegistry, signal } = options;
    const timeoutMs = clampBudget(options.timeoutMs);
    // Disposal is checked here too: an abort listener added to an already
    // aborted signal never fires, so the check must come before the socket.
    if (
      signal?.aborted === true ||
      timerRegistry.disposeController.signal.aborted
    ) {
      throw abortedError();
    }
    let ws: NodeWebSocket;
    try {
      ws = new WebSocket(wsEndpoint);
    } catch {
      throw new PluginCliError("Could not open the browser connection", {
        code: "cdp_connect_failed",
        hint: RELOAD_HINT,
      });
    }
    const client = new CdpClient(ws, cdpRegistry, timerRegistry);
    cdpRegistry.register(client);

    return new Promise<CdpClient>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        timerRegistry.activeTimers.delete(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
        signal?.removeEventListener("abort", onAbort);
        // Disposal must settle this promise instead of leaving it hanging.
        timerRegistry.disposeController.signal.removeEventListener(
          "abort",
          onAbort,
        );
      };
      const fail = (error: PluginCliError) => {
        if (settled) return;
        settled = true;
        cleanup();
        client.close("connect_failed");
        reject(error);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(client);
      };
      const onError = () => {
        fail(
          new PluginCliError("Browser connection failed", {
            code: "cdp_connect_failed",
            hint: RELOAD_HINT,
          }),
        );
      };
      const onClose = () => {
        fail(
          new PluginCliError("Browser connection closed during connect", {
            code: "cdp_connect_failed",
            hint: RELOAD_HINT,
          }),
        );
      };
      const onAbort = () => {
        fail(abortedError());
      };
      const timer = setTimeout(() => {
        fail(
          new PluginCliError("Browser connection timed out", {
            code: "cdp_connect_timeout",
            hint: RELOAD_HINT,
          }),
        );
      }, timeoutMs);
      timerRegistry.activeTimers.add(timer);
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
      timerRegistry.disposeController.signal.addEventListener("abort", onAbort, {
        once: true,
      });
    });
  }

  send<T>(
    method: string,
    params?: Record<string, unknown>,
    options: CdpSendOptions = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new PluginCliError("Browser connection is closed", {
          code: "cdp_closed",
          hint: "Retry the command; it opens a fresh connection.",
        }),
      );
    }
    if (options.signal?.aborted === true) {
      return Promise.reject(abortedError());
    }
    const id = ++this.nextId;
    const timeoutMs =
      options.timeoutMs === undefined
        ? DEFAULT_TIMEOUT_MS
        : clampBudget(options.timeoutMs);
    const message = JSON.stringify({
      id,
      method,
      ...(params === undefined ? {} : { params }),
      ...(options.sessionId === undefined
        ? {}
        : { sessionId: options.sessionId }),
    });

    return new Promise<T>((resolve, reject) => {
      const abortSignal = options.signal;
      const onAbort = () => {
        this.settle(id, false, abortedError());
        // An abandoned call must not leave a live socket behind, and the
        // caller's finally block must not wait on a detach to a dead session.
        this.close("aborted");
      };
      const timer = setTimeout(() => {
        // A hung tab must not leave a live socket behind.
        this.settle(
          id,
          false,
          new PluginCliError(`CDP call ${method} timed out`, {
            code: "cdp_timeout",
            hint: BUDGET_HINT,
          }),
        );
        this.close("call_timeout");
      }, timeoutMs);
      this.timerRegistry.activeTimers.add(timer);
      abortSignal?.addEventListener("abort", onAbort, { once: true });
      const entry: PendingCall = {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        cleanupAbort: () => abortSignal?.removeEventListener("abort", onAbort),
      };
      this.pending.set(id, entry);

      try {
        this.ws.send(message);
      } catch {
        this.settle(
          id,
          false,
          new PluginCliError("Could not send to the browser", {
            code: "cdp_send_failed",
            hint: RELOAD_HINT,
          }),
        );
        this.close("send_failed");
      }
    });
  }

  close(reason = "closed"): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const id of [...this.pending.keys()]) {
      this.settle(
        id,
        false,
        new PluginCliError(
          `Browser connection closed (${this.closeReason})`,
          {
            code: "cdp_closed",
            hint: "Retry the command; it opens a fresh connection.",
          },
        ),
      );
    }
    this.pending.clear();
    this.cdpRegistry.unregister(this);
    this.ws.removeEventListener("message", this.onMessage);
    this.ws.removeEventListener("close", this.onClose);
    this.ws.removeEventListener("error", this.onError);
    try {
      this.ws.close();
    } catch {
      // Already closing: nothing left to release.
    }
  }

  /** Resolves or rejects one pending call and clears its timer. */
  private settle(id: number, ok: boolean, value: unknown): void {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    this.timerRegistry.activeTimers.delete(entry.timer);
    entry.cleanupAbort();
    if (ok) entry.resolve(value);
    else entry.reject(value);
  }

  private handleMessage(data: unknown): void {
    let text: string;
    if (typeof data === "string") text = data;
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString();
    else if (ArrayBuffer.isView(data)) {
      text = Buffer.from(
        data.buffer,
        data.byteOffset,
        data.byteLength,
      ).toString();
    } else return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const message = parsed as {
      id?: unknown;
      result?: unknown;
      error?: { message?: unknown };
    };
    // Unsolicited CDP events carry no id and are not our business.
    if (typeof message.id !== "number") return;
    if (message.error !== undefined) {
      const detail =
        typeof message.error.message === "string"
          ? stripControlChars(
              redactSensitiveText(message.error.message.replace(/\s+/g, " ")),
            )
              .trim()
              .slice(0, PROTOCOL_DETAIL_MAX_CHARS)
          : "unknown";
      this.settle(
        message.id,
        false,
        new PluginCliError(`CDP protocol error: ${detail}`, {
          code: "cdp_protocol_error",
          hint: "Retry; if it persists, reload the leased tab in BB Desktop.",
        }),
      );
      return;
    }
    this.settle(message.id, true, message.result);
  }
}

export interface LeasedTabCdpSession {
  client: CdpClient;
  sessionId: string;
  allowedHosts: string;
  /** Epoch ms by which the whole CDP operation must be finished. */
  deadline: number;
}

export function remainingBudgetMs(session: LeasedTabCdpSession): number {
  return session.deadline - Date.now();
}

/** Never asks the page for more time than the operation has left. */
export function callBudgetMs(
  session: LeasedTabCdpSession,
  timeoutMs: number,
): number {
  const remaining = remainingBudgetMs(session);
  if (remaining <= 0) throw budgetError();
  return Math.min(clampTimeout(timeoutMs), remaining);
}

/**
 * Bounds one SDK call the plugin cannot cancel: the mutex holder must not stay
 * blocked past its budget because BB Desktop's bridge went silent.
 *
 * Every early exit attaches `.catch` to `task`, because a rejected abandoned
 * promise would surface as an unhandled rejection, and no timer is armed once
 * the caller's signal or plugin disposal has already fired (an abort listener
 * added to an aborted signal never runs, which would leave the timeout live).
 */
function raceDeadline<T>(
  task: Promise<T>,
  budgetMs: number,
  signal: AbortSignal | undefined,
  timerRegistry: TimerRegistry,
  label: string,
): Promise<T> {
  const abandon = (error: PluginCliError): Promise<T> => {
    // The call itself may still settle later: keep it handled.
    void task.catch(() => undefined);
    return Promise.reject(error);
  };
  if (signal?.aborted === true || timerRegistry.disposeController.signal.aborted) {
    return abandon(abortedError());
  }
  if (budgetMs <= 0) return abandon(budgetError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      timerRegistry.activeTimers.delete(timer);
      signal?.removeEventListener("abort", onAbort);
      timerRegistry.disposeController.signal.removeEventListener(
        "abort",
        onAbort,
      );
    };
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbort = (): void => {
      settle(() => reject(abortedError()));
    };
    const timer = setTimeout(() => {
      settle(() =>
        reject(
          new PluginCliError(`${label} timed out`, {
            code: "cdp_timeout",
            hint: RELOAD_HINT,
          }),
        ),
      );
    }, budgetMs);
    timerRegistry.activeTimers.add(timer);
    signal?.addEventListener("abort", onAbort, { once: true });
    timerRegistry.disposeController.signal.addEventListener("abort", onAbort, {
      once: true,
    });
    // The underlying call may still reject after we gave up: keep it handled.
    void task.then(
      (value) => {
        settle(() => resolve(value));
      },
      (error: unknown) => {
        settle(() => reject(error));
      },
    );
  });
}

export interface LeasedTabCdpDeps {
  /**
   * Runs the whole operation under the lease mutex and refreshes the live tab
   * inside it, so a closed or navigated-away tab can never be swapped for a
   * sibling target.
   */
  verifyTarget: (
    signal: AbortSignal | undefined,
    canMutate: () => boolean,
  ) => Promise<{ verified: VerifiedTarget; allowedHosts: string }>;
  /** Runs one SDK call under the same mutex as `verifyTarget`. */
  leaseService: Pick<LeaseService, "serialize">;
  openConnection: (
    request: {
      hostId: string;
      instanceId: string;
      generation: string;
      threadId: string;
      leaseId: string;
    },
    canMutate: () => boolean,
  ) => Promise<{ wsEndpoint: string }>;
  cdpRegistry: CdpConnectionRegistry;
  timerRegistry: TimerRegistry;
}

/**
 * Picks the CDP target behind the stored lease, or fails explicitly.
 *
 * The match is an exact sanitized-URL match against the freshly verified live
 * URL: an origin-only fallback would attach to an unleased sibling tab when
 * the leased one closed or navigated away between verification and
 * `Target.getTargets`. Several Discover tabs share a sanitized URL (the query,
 * filters and index pattern live in the fragment), so title disambiguation is
 * compared in sanitized form, exactly like `target.title`.
 */
export function selectLeasedTarget(
  targets: readonly CdpTargetInfo[],
  target: { url: string; title: string },
): CdpTargetInfo {
  const pages = targets.filter((candidate) => candidate.type === "page");
  const matchesTitle = (candidate: CdpTargetInfo): boolean =>
    sanitizeTabTitle(candidate.title, candidate.url) === target.title;

  const exact = pages.filter(
    (candidate) => sanitizeUrl(candidate.url) === target.url,
  );
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    const sameTitle = exact.filter(matchesTitle);
    if (sameTitle.length === 1) return sameTitle[0];
    throw new PluginCliError("Multiple tabs match the leased URL", {
      code: "cdp_target_ambiguous",
      hint: "Close the duplicate tabs and retry.",
    });
  }
  throw new PluginCliError("Leased tab not found in CDP targets", {
    code: "cdp_target_not_found",
    hint: "Reveal the tab, then retry; re-attach if the tab was closed.",
  });
}

/**
 * Opens a CDP session on the leased tab for the duration of `fn`. The target is
 * verified live (existence, generation, lease and allowlist on the tab's
 * CURRENT url) under the mutex before the connection opens, and the live CDP
 * URL is checked again before attaching. Both SDK calls are raced against the
 * operation budget, so no helper can hold the global lease mutex forever.
 * Everything is closed in `finally`.
 */
export async function withLeasedTabCdp<T>(
  deps: LeasedTabCdpDeps,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fn: (session: LeasedTabCdpSession) => Promise<T>,
): Promise<T> {
  const budgetMs = Math.min(timeoutMs, MAX_OPERATION_BUDGET_MS);
  const registry = deps.timerRegistry;
  // Read through a call: TypeScript would otherwise keep the earlier
  // `!== true` narrowing across the awaits below, hiding a later abort.
  const isAborted = (): boolean =>
    signal?.aborted === true || registry.disposeController.signal.aborted;
  // A queued caller must give up with its own signal instead of waiting on a
  // 35s mutex holder.
  return deps.leaseService.serialize(async () => {
    // The deadline starts when this call actually gets the mutex: a queued call
    // must not spend its budget waiting and then fail inside `fn`.
    const deadline = Date.now() + budgetMs;
    const leftMs = (): number => Math.min(budgetMs, deadline - Date.now());
    const remaining = (): number => {
      const left = leftMs();
      if (left <= 0) throw budgetError();
      return left;
    };
    /**
     * True while this call still holds the lease mutex and has not been
     * abandoned. A raced SDK call may settle later, in the background, and its
     * KV writes must not land after this hold ended: they would resurrect a
     * record a concurrent `release` deleted or clobber a fresh lease.
     */
    let holding = true;
    const canMutate = (): boolean => holding && !isAborted();
    if (isAborted()) throw abortedError();

    try {
      // Allowlist check #1: the stored target AND the live tab. `verifyTarget`
      // re-reads the stored lease and refuses a closed tab, a lost lease or a
      // tab that has navigated off the allowlist, all inside this mutex hold.
      const verifyBudgetMs = remaining();
      const { verified, allowedHosts } = await raceDeadline(
        deps.verifyTarget(signal, canMutate),
        verifyBudgetMs,
        signal,
        registry,
        "Tab verification",
      );
      const target = verified.target;

      // Re-checked: a signal or disposal that fired while `verifyTarget` was
      // settling must not start another SDK call or arm another timer.
      if (isAborted()) throw abortedError();
      const openBudgetMs = remaining();
      let conn: { wsEndpoint: string };
      try {
        conn = await raceDeadline(
          deps.openConnection(
            {
              hostId: target.hostId,
              instanceId: target.instanceId,
              generation: target.generation,
              threadId: target.leaseThreadId,
              leaseId: target.leaseId,
            },
            canMutate,
          ),
          openBudgetMs,
          signal,
          registry,
          "Opening the browser connection",
        );
      } catch (error) {
        throw translateDesktopError(error, "openConnection") ?? error;
      }

      const client = await CdpClient.connect(conn.wsEndpoint, {
        timeoutMs: remaining(),
        signal,
        cdpRegistry: deps.cdpRegistry,
        timerRegistry: registry,
      });

      let sessionId: string | null = null;
      try {
        const { targetInfos } = await client.send<{
          targetInfos: CdpTargetInfo[];
        }>("Target.getTargets", {}, { timeoutMs: remaining(), signal });
        const chosen = selectLeasedTarget(targetInfos, target);
        // Allowlist check #2: the live CDP URL, before attaching.
        assertAllowedUrl(chosen.url, allowedHosts);

        const attached = await client.send<{ sessionId: string }>(
          "Target.attachToTarget",
          { targetId: chosen.targetId, flatten: true },
          { timeoutMs: remaining(), signal },
        );
        sessionId = attached.sessionId;

        return await fn({
          client,
          sessionId,
          allowedHosts,
          deadline,
        });
      } finally {
        // Closing the socket already tears down the attached session, so an
        // aborted or exhausted operation must not spend another second
        // detaching. The detach itself is signalled and budget-capped.
        const detachBudgetMs = Math.min(DETACH_TIMEOUT_MS, leftMs());
        if (
          sessionId !== null &&
          !client.isClosed &&
          !isAborted() &&
          detachBudgetMs > 0
        ) {
          await client
            .send(
              "Target.detachFromTarget",
              { sessionId },
              { timeoutMs: detachBudgetMs, signal },
            )
            .catch(() => undefined);
        }
        client.close();
      }
    } finally {
      // Runs on timeout and abort too: from here on, an SDK call that is still
      // in flight must not touch KV.
      holding = false;
    }
  }, signal);
}
