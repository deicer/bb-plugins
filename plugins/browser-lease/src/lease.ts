/** Lease lifecycle: host/instance resolution, acquire, renew, reveal, release. */
import { PluginCliError, experimental_BbHttpError } from "@get-bb/plugin-sdk";
import type { BbPluginApi, PluginCliContext } from "@get-bb/plugin-sdk";
import {
  assertAllowedUrl,
  redactSensitiveText,
  sanitizeTabTitle,
  sanitizeUrl,
  stripControlChars,
} from "./allowlist";
import { abortedError, translateDesktopError } from "./errors";
import { createMutex } from "./timers";
import {
  CEILING_KV_KEY,
  ERROR_MESSAGE_MAX_CHARS,
  MINUTE_MS,
  SERVER_TTL_CEILING_MS,
  SKEW_TOLERANCE_MS,
  TARGET_KV_KEY,
  parseStoredCeilingCache,
  parseStoredTarget,
  renewalLeadMs,
  type CachedCeilingReport,
  type CeilingReport,
  type ExpectedLeaseIdentity,
  type LeaseErrorInfo,
  type LeaseSummary,
  type SettingsValues,
  type StoredCeilingCache,
  type StoredLeaseTarget,
} from "./types";

const CONTROLLER_LABEL = "browser-lease";
const PROBE_CONTROLLER_LABEL = "browser-lease-probe";
const PROBE_BISECT_FLOOR_MS = MINUTE_MS;
const PROBE_BISECT_STEPS = 12;
/** A server-hinted TTL below this is noise, not a cap worth probing for. */
const MIN_HINTED_TTL_MS = 1_000;
/** One code for "the desktop instance is not connected", used everywhere. */
const INSTANCE_UNAVAILABLE = "instance_unavailable";
const RELOAD_HINT =
  "Reload the BB Desktop browser tab and re-attach with `bb browser-lease attach`.";
const REATTACH_HINT =
  "Run `bb browser-lease tabs --thread <threadId>` and attach the tab again.";
const RELEASE_HINT =
  "Retry `bb browser-lease release`, or force it with `bb browser-lease release --force` to drop the local record.";
const HOST_RESOLUTION_HINT =
  "Pass --host <hostId>, or retry if BB Server is temporarily unavailable.";

/**
 * The result of one release attempt: `released` the server confirmed it,
 * `gone` the lease was already absent (or the live tab no longer reports it),
 * `failed` the lease may still be held and must not be dropped locally, with
 * the translated error that says why.
 */
type ReleaseResult =
  | { outcome: "released" }
  | { outcome: "gone" }
  | { outcome: "failed"; error: PluginCliError };

/**
 * A failure no retry can fix: the tab is closed, the desktop instance is gone,
 * or the live tab left the allowlist. The renew loop stops retrying until the
 * target or the settings change.
 */
export class TerminalLeaseError extends PluginCliError {}

/** Errors that prove the stored leaseId cannot still be held. */
const DEAD_LEASE_CODES = new Set([
  "tab_closed",
  "tab_forbidden",
  INSTANCE_UNAVAILABLE,
  "lease_not_held",
  "lease_not_found",
  "tab_already_controlled",
]);

/**
 * Deterministic rejections no retry can fix. The renewal loop parks on them
 * instead of retrying every 5 minutes forever.
 */
const TERMINAL_LEASE_CODES = new Set([
  ...DEAD_LEASE_CODES,
  "host_not_allowed",
  "credentials_forbidden",
  "insecure_url",
  "invalid_url",
  "tab_not_found",
  "tab_not_allowed",
  "no_desktop_instance",
]);

function isDeadLeaseError(error: unknown): boolean {
  return (
    error instanceof PluginCliError && DEAD_LEASE_CODES.has(error.code)
  );
}

/**
 * Promotes a deterministic rejection to `TerminalLeaseError`, so the renewal
 * loop parks instead of retrying it on a timer forever. Applies to EVERY
 * failure path of a renewal, not just the acquisition: a 403 from `listTabs` in
 * `verifyLiveTab` or a refused `releaseControl` proves the same thing.
 */
function toTerminalIfPermanent(error: unknown): unknown {
  if (error instanceof TerminalLeaseError) return error;
  if (!(error instanceof PluginCliError)) return error;
  if (!TERMINAL_LEASE_CODES.has(error.code)) return error;
  return new TerminalLeaseError(error.message, {
    code: error.code,
    ...(error.hint === undefined ? {} : { hint: error.hint }),
  });
}

/**
 * Ids and timestamps only: never a URL with query/hash, never a credential,
 * never a WebSocket endpoint. Control characters (ANSI escapes included) are
 * stripped, because the text is printed to a terminal.
 */
export function sanitizeError(error: unknown): LeaseErrorInfo {
  let code: string | null = null;
  let raw: string;
  if (error instanceof PluginCliError) {
    code = error.code;
    raw = error.message;
  } else if (error instanceof experimental_BbHttpError) {
    code = error.code;
    raw = error.message;
  } else if (error instanceof Error) {
    raw = error.message;
  } else {
    raw = String(error);
  }
  const singleLine = stripControlChars(redactSensitiveText(raw))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, ERROR_MESSAGE_MAX_CHARS);
  return { at: Date.now(), code, message: singleLine };
}

function describeInstanceIds(
  instances: readonly { instanceId: string }[],
): string {
  return instances.map((item) => item.instanceId).join(", ");
}

/** Parses a `<= 1800000` style bound out of a 400 response, if present. */
function parseHintedMaxMs(error: experimental_BbHttpError): number | null {
  const match = /<=\s*(\d+)/.exec(error.message);
  if (match === null) return null;
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function isTtlRejection(error: unknown): error is experimental_BbHttpError {
  return (
    error instanceof experimental_BbHttpError &&
    (error.status === 400 || error.code === "invalid_request")
  );
}

/** A release error that proves the lease is no longer held. */
function isGoneReleaseError(error: unknown): boolean {
  if (error instanceof experimental_BbHttpError) {
    if (error.status === 404 || error.status === 410) return true;
    return /not\s*found|no\s*such|already\s*(?:released|expired|gone)/i.test(
      error.message,
    );
  }
  return error instanceof PluginCliError && error.code === "lease_not_found";
}

/** The target is due for renewal, using the same lead time the loop uses. */
function isRenewalDue(
  target: StoredLeaseTarget,
  renewBeforeSeconds: number,
): boolean {
  const leadMs = renewalLeadMs(target.grantedTtlMs, renewBeforeSeconds);
  return Date.now() >= target.expiresAt - leadMs;
}

/**
 * True only when a lease was actually granted and came back shorter than the
 * request: `grantedTtlMs: 0` means "no lease in hand", which is not a clamp.
 */
function isLeaseClamped(target: StoredLeaseTarget): boolean {
  return (
    target.grantedTtlMs > 0 &&
    target.grantedTtlMs < target.requestedTtlMs - SKEW_TOLERANCE_MS
  );
}

/**
 * Folds a verified live tab back into the stored target, dropping a lease the
 * live tab no longer reports. A BB Desktop restart (new generation, no
 * controller) or a take-over leaves the stored leaseId dead, and persisting a
 * refreshed generation next to it would keep `status` claiming "held" until
 * the next CDP read or the renewal deadline.
 */
function reconcileLeaseHold(
  verified: VerifiedTarget,
): StoredLeaseTarget {
  const next = verified.target;
  if (next.leaseId === "" || verified.leaseActive) return next;
  const foreign = verified.control !== null;
  return {
    ...next,
    leaseId: "",
    expiresAt: 0,
    grantedTtlMs: 0,
    lastRenewError: sanitizeError(
      new PluginCliError(
        foreign
          ? `Tab ${next.tabId} is controlled by another lease`
          : `Tab ${next.tabId} no longer holds the stored lease`,
        {
          code: foreign ? "tab_already_controlled" : "lease_not_held",
          hint: REATTACH_HINT,
        },
      ),
    ),
  };
}

export function summarize(target: StoredLeaseTarget | null): LeaseSummary {
  if (target === null) return { state: "none" };
  // `expiresAt: 0` marks "no lease in hand", not an epoch-zero expiry.
  const held = target.leaseId !== "" && target.expiresAt > Date.now();
  return {
    state: held ? "held" : "expired",
    hostId: target.hostId,
    instanceId: target.instanceId,
    generation: target.generation,
    tabId: target.tabId,
    url: target.url,
    title: target.title,
    leaseThreadId: target.leaseThreadId,
    leaseId: target.leaseId,
    acquiredAt: target.acquiredAt,
    expiresAt: target.expiresAt,
    requestedTtlMs: target.requestedTtlMs,
    grantedTtlMs: target.grantedTtlMs,
    clamped: isLeaseClamped(target),
    observedCeilingMs: target.observedCeilingMs,
    remainingMs: held ? target.expiresAt - Date.now() : 0,
    lastRenewError: target.lastRenewError,
  };
}

export interface LeaseServiceOptions {
  bb: BbPluginApi;
  readSettings: () => Promise<SettingsValues>;
  /** Aborts the renew loop's current sleep so it re-evaluates immediately. */
  wakeRenewLoop: () => void;
  /**
   * Fired right after every KV write/delete of the lease record, so a UI can
   * refetch `status` instead of polling for a change it caused elsewhere.
   */
  onStateChange?: (reason: string) => void;
}

interface TabControl {
  controllerLabel: string;
  expiresAt: number;
  leaseId: string;
}

/** A live tab exactly as BB Desktop reported it: url and title NOT sanitized. */
interface RawTab {
  tabId: string;
  threadId: string;
  title: string;
  url: string;
  presentation: "hidden" | "reveal";
  control: TabControl | null;
}

export interface SanitizedTab {
  tabId: string;
  threadId: string;
  title: string;
  url: string;
  presentation: "hidden" | "reveal";
  control: TabControl | null;
}

export interface DesktopScope {
  hostId: string;
  instanceId: string;
  generation: string;
  threadId: string;
}

/** The stored target, refreshed from the live desktop while the mutex is held. */
export interface VerifiedTarget {
  /** Live generation/url/title folded in; still a copy, not yet persisted. */
  target: StoredLeaseTarget;
  scope: DesktopScope;
  /** The live tab's controller, or null when nothing holds it. */
  control: TabControl | null;
  /** True when the live tab reports exactly the stored leaseId. */
  leaseActive: boolean;
}

export interface ReleaseOptions {
  /**
   * Drop the local record even when the server refuses the release. The
   * escape hatch for a lease stranded by a BB Desktop restart or a disconnect
   * that no longer answers `releaseControl`.
   */
  force?: boolean;
}

interface ReleaseControlOptions {
  /**
   * The caller just read this lease on the live tab. The local `expiresAt`
   * short-circuit must not skip the server call then: the host clock and BB
   * Desktop's clock can disagree, and leaving a lease the server still honours
   * would make the next `acquireControl` fail with `tab_already_controlled`.
   */
  confirmedLive?: boolean;
}

export interface ReleaseReport {
  released: boolean;
  tabId?: string;
  /** True when `--force` dropped a record the server refused to release. */
  forced?: boolean;
}

export class LeaseService {
  private readonly bb: BbPluginApi;
  private readonly readSettings: () => Promise<SettingsValues>;
  private readonly wakeRenewLoop: () => void;
  private readonly onStateChange: ((reason: string) => void) | undefined;
  private readonly mutex: <T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;

  constructor(options: LeaseServiceOptions) {
    this.bb = options.bb;
    this.readSettings = options.readSettings;
    this.wakeRenewLoop = options.wakeRenewLoop;
    this.onStateChange = options.onStateChange;
    this.mutex = createMutex();
  }

  /**
   * Announces a committed KV mutation. A listener that throws must never fail
   * the lease operation that already succeeded.
   */
  private notifyStateChange(reason: string): void {
    try {
      this.onStateChange?.(reason);
    } catch (error) {
      this.bb.log.warn(
        `lease change listener failed: ${sanitizeError(error).message}`,
      );
    }
  }

  /**
   * Serializes attach/release/ceiling/renew so a stale renew cannot win. The
   * optional signal lets a queued caller give up instead of waiting on a
   * stalled lease operation.
   */
  serialize<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.mutex(fn, signal);
  }

  async readTarget(): Promise<StoredLeaseTarget | null> {
    const raw = await this.bb.storage.kv.get<unknown>(TARGET_KV_KEY);
    if (raw === undefined) return null;
    const parsed = parseStoredTarget(raw);
    if (parsed === null) {
      this.bb.log.warn("stored lease target is invalid; ignoring it");
    }
    return parsed;
  }

  async readCeilingCache(): Promise<StoredCeilingCache | null> {
    const raw = await this.bb.storage.kv.get<unknown>(CEILING_KV_KEY);
    if (raw === undefined) return null;
    const parsed = parseStoredCeilingCache(raw);
    if (parsed === null) {
      this.bb.log.warn("stored ceiling cache is invalid; ignoring it");
    }
    return parsed;
  }

  /** The stored target, refusing an expired or empty lease. */
  async requireActiveTarget(): Promise<StoredLeaseTarget> {
    const target = await this.requireTarget();
    if (target.leaseId === "" || target.expiresAt <= Date.now()) {
      throw new PluginCliError("The stored lease has expired", {
        code: "lease_expired",
        hint: "Run `bb browser-lease attach --tab <tabId> --thread <threadId>` to re-acquire it.",
      });
    }
    return target;
  }

  async listInstances(
    hostId: string,
  ): Promise<{ instanceId: string; generation: string; label: string }[]> {
    try {
      const { instances } =
        await this.bb.sdk.experimental_desktopBrowsers.listInstances({ hostId });
      return instances;
    } catch (error) {
      throw translateDesktopError(error, "rpc") ?? error;
    }
  }

  /**
   * The tabs of one instance exactly as BB Desktop reported them. Internal:
   * `assertAllowedUrl` must judge the RAW url, because `sanitizeUrl` reduces a
   * URL to `origin + pathname` and would silently drop embedded `user:pass@`
   * before the allowlist could refuse it.
   */
  private async listRawTabs(scope: DesktopScope): Promise<RawTab[]> {
    try {
      const { tabs } =
        await this.bb.sdk.experimental_desktopBrowsers.listTabs(scope);
      return tabs;
    } catch (error) {
      throw translateDesktopError(error, "rpc") ?? error;
    }
  }

  /** Tabs of one instance, with URLs reduced to origin + pathname and titles bounded. */
  async listTabs(scope: DesktopScope): Promise<SanitizedTab[]> {
    const tabs = await this.listRawTabs(scope);
    return tabs.map((tab) => ({
      tabId: tab.tabId,
      threadId: tab.threadId,
      title: sanitizeTabTitle(tab.title, tab.url),
      url: sanitizeUrl(tab.url),
      presentation: tab.presentation,
      control: tab.control,
    }));
  }

  /**
   * Re-reads the live desktop for the stored tab: the current generation (an
   * instance reconnect keeps the tab but changes it), the live URL and title,
   * and the live controller, so a revoked or taken-over lease is visible.
   * The allowlist judges the RAW live url, so an embedded credential or a
   * narrowed allowlist fails closed instead of being renewed forever. Callers
   * hold the mutex and persist the refreshed target themselves.
   */
  async verifyLiveTab(
    target: StoredLeaseTarget,
    allowedHostsRaw: string,
  ): Promise<VerifiedTarget> {
    const instances = await this.listInstances(target.hostId);
    const instance = instances.find(
      (candidate) => candidate.instanceId === target.instanceId,
    );
    if (instance === undefined) {
      throw new TerminalLeaseError(
        `Desktop instance ${target.instanceId} is not connected`,
        { code: INSTANCE_UNAVAILABLE, hint: RELOAD_HINT },
      );
    }
    const scope: DesktopScope = {
      hostId: target.hostId,
      instanceId: instance.instanceId,
      generation: instance.generation,
      threadId: target.leaseThreadId,
    };
    const rawTab = (await this.listRawTabs(scope)).find(
      (candidate) => candidate.tabId === target.tabId,
    );
    if (rawTab === undefined) {
      throw new TerminalLeaseError(`Tab ${target.tabId} is no longer open`, {
        code: "tab_closed",
        hint: "Run `bb browser-lease tabs --thread <threadId>` and attach again.",
      });
    }
    try {
      assertAllowedUrl(rawTab.url, allowedHostsRaw);
    } catch (error) {
      // Keep the specific reason (host vs credential vs scheme) and hint.
      const info = sanitizeError(error);
      const code =
        error instanceof PluginCliError ? error.code : "tab_not_allowed";
      throw new TerminalLeaseError(
        `Tab ${target.tabId} is not usable (${code}): ${info.message}`,
        {
          code,
          hint:
            error instanceof PluginCliError && error.hint !== undefined
              ? error.hint
              : "Update allowedHosts, or attach a tab on an allowed host.",
        },
      );
    }
    const control = rawTab.control;
    return {
      target: {
        ...target,
        generation: scope.generation,
        url: sanitizeUrl(rawTab.url),
        title: sanitizeTabTitle(rawTab.title, rawTab.url),
      },
      scope,
      control,
      leaseActive:
        target.leaseId !== "" &&
        control !== null &&
        control.leaseId === target.leaseId,
    };
  }

  /**
   * Fails closed when the live tab no longer reports the stored leaseId: CDP
   * must never open a connection with a revoked, expired or taken-over lease.
   * The dead lease is cleared in KV so `status` stops claiming "held", and the
   * renew loop is woken to re-acquire it.
   */
  async requireLiveLease(
    verified: VerifiedTarget,
    observed: StoredLeaseTarget,
    canMutate?: () => boolean,
  ): Promise<void> {
    if (verified.leaseActive) return;
    const foreign = verified.control !== null;
    const error = new PluginCliError(
      foreign
        ? `Tab ${observed.tabId} is controlled by another lease`
        : `Tab ${observed.tabId} no longer holds the stored lease`,
      {
        code: foreign ? "tab_already_controlled" : "lease_not_held",
        hint: REATTACH_HINT,
      },
    );
    await this.markObservedError(observed, error, canMutate);
    this.wake();
    throw error;
  }

  /** Resolves --host, else the thread's environment host, else primaryHostId. */
  async resolveHostId(
    explicitHostId: string | undefined,
    ctx: PluginCliContext,
  ): Promise<string> {
    if (explicitHostId !== undefined && explicitHostId !== "") {
      return explicitHostId;
    }
    const threadId = ctx.threadId;
    // Only a missing thread/environment (HTTP 404) is a benign fallback: every
    // other failure means BB Server is unwell, and a silent fallback would
    // hide it behind a wrong host.
    if (threadId !== undefined && threadId !== "") {
      try {
        const thread = await this.bb.sdk.threads.get({ threadId });
        if (thread.environmentId !== null && thread.environmentId !== undefined) {
          const environment = await this.bb.sdk.environments.get({
            environmentId: thread.environmentId,
          });
          return environment.hostId;
        }
      } catch (error) {
        if (!(error instanceof experimental_BbHttpError) || error.status !== 404) {
          // Reported as a resolution failure BEFORE any host fallback: a
          // `primaryHostId` chosen under a server outage would silently target
          // the wrong host.
          this.bb.log.warn(
            `could not resolve the thread's host: ${sanitizeError(error).message}`,
          );
          throw new PluginCliError(
            `Could not resolve hostId (${sanitizeError(error).message})`,
            { code: "host_resolution_failed", hint: HOST_RESOLUTION_HINT },
          );
        }
      }
    }
    let primaryHostId: string | null = null;
    try {
      const config = await this.bb.sdk.system.config();
      primaryHostId = config.primaryHostId;
    } catch (error) {
      throw new PluginCliError(
        `Could not resolve hostId (${sanitizeError(error).message})`,
        { code: "host_resolution_failed", hint: HOST_RESOLUTION_HINT },
      );
    }
    if (primaryHostId !== null && primaryHostId !== "") return primaryHostId;
    throw new PluginCliError("Could not resolve hostId", {
      code: "host_required",
      hint: HOST_RESOLUTION_HINT,
    });
  }

  async resolveInstance(
    hostId: string,
    instanceId?: string,
  ): Promise<{ instanceId: string; generation: string; label: string }> {
    const instances = await this.listInstances(hostId);
    if (instances.length === 0) {
      throw new PluginCliError("No connected BB desktop browser instance", {
        code: "no_desktop_instance",
        hint: "Open BB Desktop with a Browser tab, then retry.",
      });
    }
    const chosen =
      instanceId === undefined || instanceId === ""
        ? instances[0]
        : instances.find((candidate) => candidate.instanceId === instanceId);
    if (chosen === undefined) {
      throw new PluginCliError(
        `Desktop instance ${String(instanceId)} not connected`,
        {
          code: INSTANCE_UNAVAILABLE,
          hint: `Connected: ${describeInstanceIds(instances)}`,
        },
      );
    }
    return chosen;
  }

  /**
   * The TTL cap the server is known to enforce. Only a probe that actually
   * observed a clamp is a cap; an unclamped probe only reports a lower bound,
   * so it must not shorten every later lease.
   */
  private ceilingCapMs(base: StoredLeaseTarget): number {
    if (base.ceilingIsCap && base.observedCeilingMs !== null) {
      return Math.max(1, Math.min(base.observedCeilingMs, SERVER_TTL_CEILING_MS));
    }
    return SERVER_TTL_CEILING_MS;
  }

  /**
   * One acquireControl + persist. `beforeMs` gives the real granted TTL, which
   * is how a server-side clamp becomes visible. The request never exceeds the
   * known ceiling, so a renewal cannot fail with HTTP 400.
   */
  private async acquireAndPersist(
    base: StoredLeaseTarget,
    requestedTtlMs: number,
  ): Promise<StoredLeaseTarget> {
    const capMs = this.ceilingCapMs(base);
    const effectiveTtlMs = Math.max(1, Math.min(requestedTtlMs, capMs));
    const acquire = async (
      ttlMs: number,
    ): Promise<{ leaseId: string; expiresAt: number; beforeMs: number }> => {
      const beforeMs = Date.now();
      const lease =
        await this.bb.sdk.experimental_desktopBrowsers.acquireControl({
          hostId: base.hostId,
          instanceId: base.instanceId,
          generation: base.generation,
          threadId: base.leaseThreadId,
          tabIds: [base.tabId],
          ttlMs,
          controllerLabel: CONTROLLER_LABEL,
        });
      return { leaseId: lease.leaseId, expiresAt: lease.expiresAt, beforeMs };
    };
    const attempt = async (
      ttlMs: number,
    ): Promise<{ leaseId: string; expiresAt: number; beforeMs: number }> => {
      try {
        return await acquire(ttlMs);
      } catch (error) {
        // A second TTL rejection (the retry at the hinted cap) must reach the
        // CLI translated too, never as a raw `experimental_BbHttpError`.
        throw translateDesktopError(error, "acquireControl") ?? error;
      }
    };

    let granted: { leaseId: string; expiresAt: number; beforeMs: number };
    let learntCeilingMs = base.observedCeilingMs;
    let ceilingIsCap = base.ceilingIsCap;
    try {
      // The RAW call, not `attempt`, so the catch below can still recognise an
      // HTTP 400 TTL rejection and retry at the cap the server names.
      granted = await acquire(effectiveTtlMs);
    } catch (error) {
      const translated = translateDesktopError(error, "acquireControl");
      if (!isTtlRejection(error)) throw translated ?? error;
      const serverMaxMs = parseHintedMaxMs(error);
      if (
        serverMaxMs === null ||
        serverMaxMs < MIN_HINTED_TTL_MS ||
        serverMaxMs >= effectiveTtlMs
      ) {
        throw translated ?? error;
      }
      // The server named a usable upper bound: retry once and remember it as a
      // cap. Any error on the retry is already translated by `attempt`.
      granted = await attempt(serverMaxMs);
      learntCeilingMs = serverMaxMs;
      ceilingIsCap = true;
    }

    const next: StoredLeaseTarget = {
      ...base,
      leaseId: granted.leaseId,
      acquiredAt: granted.beforeMs,
      expiresAt: granted.expiresAt,
      requestedTtlMs,
      grantedTtlMs: Math.max(1, granted.expiresAt - granted.beforeMs),
      observedCeilingMs: learntCeilingMs,
      ceilingIsCap,
      lastRenewError: null,
    };
    // A lease the server already granted but KV lost would stay held until its
    // TTL ran out and block every retry, so a failed write releases it.
    try {
      await this.bb.storage.kv.set(TARGET_KV_KEY, next);
      this.notifyStateChange("acquired");
    } catch (error) {
      const released = await this.releaseControl(next, { confirmedLive: true });
      throw new PluginCliError(
        `Could not store the new lease (${sanitizeError(error).message})`,
        {
          code: "lease_persist_failed",
          hint:
            released.outcome === "failed"
              ? "Retry `bb browser-lease attach`; the lease granted by the server could NOT be released again, so run `bb browser-lease release` (or wait for it to expire) if the attach reports tab_already_controlled."
              : "Retry `bb browser-lease attach`; the lease granted by the server was released again.",
        },
      );
    }
    return next;
  }

  /** Acquires control of a tab the caller already verified, and stores it. */
  async attach(
    input: {
      hostId: string;
      instanceId?: string;
      threadId: string;
      tabId: string;
      ttlMs: number;
    },
    signal?: AbortSignal,
  ): Promise<LeaseSummary> {
    // Every live lookup happens inside the mutex: a pre-mutex listTabs
    // snapshot could be seconds old (queued behind a CDP operation) and would
    // validate a URL the tab has already left.
    return this.serialize(async () => {
      const freshSettings = await this.readSettings();
      const instance = await this.resolveInstance(
        input.hostId,
        input.instanceId,
      );
      const scope: DesktopScope = {
        hostId: input.hostId,
        instanceId: instance.instanceId,
        generation: instance.generation,
        threadId: input.threadId,
      };
      const rawTab = (await this.listRawTabs(scope)).find(
        (candidate) => candidate.tabId === input.tabId,
      );
      if (rawTab === undefined) {
        throw new PluginCliError(`Tab ${input.tabId} not found`, {
          code: "tab_not_found",
          hint: `Run \`bb browser-lease tabs --thread ${input.threadId}\` to list tabs.`,
        });
      }
      // Re-validate the RAW url inside the mutex: the allowlist may have
      // narrowed while this call waited, and sanitizeUrl would hide embedded
      // credentials before the check could refuse them.
      const { sanitizedUrl } = assertAllowedUrl(
        rawTab.url,
        freshSettings.allowedHosts,
      );
      const requestedTtlMs = input.ttlMs;
      const previous = await this.readTarget();
      // The live tab already proves whether the stored lease is still held, so
      // a host clock running ahead of BB Desktop's cannot make a same-tab
      // re-attach skip the release and then fail acquireControl with HTTP 502
      // against the plugin's own lease.
      const sameTabHeldLive =
        previous !== null &&
        previous.leaseId !== "" &&
        previous.tabId === rawTab.tabId &&
        rawTab.control !== null &&
        rawTab.control.leaseId === previous.leaseId;
      const heldPrevious =
        previous !== null &&
        previous.leaseId !== "" &&
        previous.expiresAt > Date.now();
      let previousReleased = false;
      if (previous !== null && (heldPrevious || sameTabHeldLive)) {
        // Includes a same-tab re-attach: the server refuses a second
        // controller (HTTP 502), so the old lease goes first. The live
        // generation from the tab listing is used when the lease is still held
        // there, because releasing with a stale generation can only fail. A
        // release that fails AND whose live state shows the lease still held
        // keeps KV honest instead of reporting a lease we may not own.
        const released = sameTabHeldLive
          ? await this.releaseControl(
              {
                ...previous,
                instanceId: instance.instanceId,
                generation: scope.generation,
              },
              { confirmedLive: true },
            )
          : await this.releaseControl(previous);
        if (released.outcome === "failed") throw released.error;
        previousReleased = true;
      }
      const cache = await this.readCeilingCache();
      const matchingCache =
        cache !== null && cache.hostId === input.hostId ? cache : null;
      const base: StoredLeaseTarget = {
        version: 1,
        hostId: input.hostId,
        instanceId: instance.instanceId,
        generation: instance.generation,
        tabId: rawTab.tabId,
        url: sanitizedUrl,
        title: sanitizeTabTitle(rawTab.title, rawTab.url),
        leaseThreadId: rawTab.threadId,
        leaseId: "",
        acquiredAt: 0,
        expiresAt: 0,
        requestedTtlMs,
        grantedTtlMs: 0,
        observedCeilingMs: matchingCache?.observedCeilingMs ?? null,
        ceilingIsCap: matchingCache?.clamped === true,
        lastRenewError: null,
      };
      let target: StoredLeaseTarget;
      try {
        target = await this.acquireAndPersist(base, requestedTtlMs);
      } catch (error) {
        if (previous !== null && previousReleased) {
          // A confirmed release makes the stored lease stale. When the user is
          // switching to a DIFFERENT tab, the stale record is dropped instead
          // of rewritten: `status` must not blame the old tab for the new one's
          // failure, and the renew loop must not re-acquire the old tab after
          // the user asked to move away from it.
          const switchedAway =
            previous.tabId !== base.tabId ||
            previous.leaseThreadId !== base.leaseThreadId;
          if (switchedAway) {
            await this.bb.storage.kv
              .delete(TARGET_KV_KEY)
              .then(() => this.notifyStateChange("cleared"))
              .catch((inner) => {
                this.bb.log.warn(
                  `could not drop the previous lease record: ${sanitizeError(inner).message}`,
                );
              });
            this.wake();
          } else {
            await this.clearLeaseRecord(error);
            // The old lease is gone but `status` now carries a fresh error at
            // the SAME identity: without a wake the renew loop stays parked on
            // that identity (or sleeps) instead of retrying immediately.
            this.wake();
          }
        }
        throw error;
      }
      this.wake();
      return summarize(target);
    }, signal);
  }

  async status(): Promise<LeaseSummary> {
    return summarize(await this.readTarget());
  }

  async reveal(
    signal?: AbortSignal,
  ): Promise<{ tabId: string; leaseThreadId: string }> {
    return this.serialize(async () => {
      const settings = await this.readSettings();
      const target = await this.requireTarget();
      // The live URL, not the attach-time snapshot, decides both the allowlist
      // and the generation the reveal call must name.
      let verified: VerifiedTarget;
      try {
        verified = await this.verifyLiveTab(target, settings.allowedHosts);
      } catch (error) {
        // A closed tab or a tab that left the allowlist is an observed
        // failure: `status` must say so instead of reporting a healthy lease.
        await this.markObservedError(target, error);
        throw error;
      }
      try {
        await this.bb.sdk.experimental_desktopBrowsers.revealTab({
          hostId: verified.target.hostId,
          instanceId: verified.target.instanceId,
          generation: verified.target.generation,
          threadId: verified.target.leaseThreadId,
          tabId: verified.target.tabId,
        });
      } catch (error) {
        const translated = translateDesktopError(error, "rpc") ?? error;
        await this.markObservedError(target, translated);
        throw translated;
      }
      // The reveal refreshed the generation/url/title from the live tab, so a
      // BB Desktop restart is visible here. Writing the new generation next to
      // a dead leaseId would leave KV lying "held" until the next CDP read, so
      // the lease is reconciled BEFORE the refreshed target is persisted.
      const refreshed = reconcileLeaseHold(verified);
      if (
        refreshed.leaseId !== target.leaseId ||
        refreshed.generation !== target.generation ||
        refreshed.url !== target.url ||
        refreshed.title !== target.title
      ) {
        try {
          await this.bb.storage.kv.set(TARGET_KV_KEY, refreshed);
          this.notifyStateChange("reconciled");
        } catch (error) {
          this.bb.log.warn(
            `could not persist the refreshed target: ${sanitizeError(error).message}`,
          );
        }
      }
      // Woken only AFTER the reconciled target is persisted: the renew loop
      // reads KV outside the mutex, and a wake before the write would let it
      // read the stale pre-reconciliation `expiresAt` and go back to sleep.
      if (
        !verified.leaseActive &&
        target.leaseId !== "" &&
        verified.control === null
      ) {
        // Nothing re-acquires a dead lease until the renewal deadline unless
        // the loop is woken, and a foreign controller needs an explicit attach.
        this.wake();
      }
      return {
        tabId: verified.target.tabId,
        leaseThreadId: verified.target.leaseThreadId,
      };
    }, signal);
  }

  /**
   * True when the live desktop proves the stored lease cannot still be held:
   * the instance restarted (new generation), is disconnected, the tab is gone,
   * or the tab reports another controller. Only consulted after a release was
   * refused, so a BB Desktop restart or a user "Take over" cannot lock the
   * lease out until `expiresAt`.
   */
  private async leaseIsGoneLive(target: StoredLeaseTarget): Promise<boolean> {
    try {
      const instances = await this.listInstances(target.hostId);
      const instance = instances.find(
        (candidate) => candidate.instanceId === target.instanceId,
      );
      if (instance === undefined) return true;
      if (instance.generation !== target.generation) return true;
      const tabs = await this.listRawTabs({
        hostId: target.hostId,
        instanceId: instance.instanceId,
        generation: instance.generation,
        threadId: target.leaseThreadId,
      });
      const tab = tabs.find((candidate) => candidate.tabId === target.tabId);
      if (tab === undefined) return true;
      return tab.control === null || tab.control.leaseId !== target.leaseId;
    } catch (error) {
      this.bb.log.warn(
        `could not verify whether the lease is gone: ${sanitizeError(error).message}`,
      );
      return false;
    }
  }

  /**
   * One release attempt, with its outcome kept: `failed` means the server may
   * still hold the lease, so the caller must not pretend it is gone. A refused
   * release whose live state proves the lease is gone reports `gone`.
   */
  private async releaseControl(
    target: StoredLeaseTarget,
    options?: ReleaseControlOptions,
  ): Promise<ReleaseResult> {
    if (target.leaseId === "") return { outcome: "gone" };
    if (options?.confirmedLive !== true && target.expiresAt <= Date.now()) {
      return { outcome: "gone" };
    }
    try {
      await this.bb.sdk.experimental_desktopBrowsers.releaseControl({
        hostId: target.hostId,
        instanceId: target.instanceId,
        generation: target.generation,
        threadId: target.leaseThreadId,
        leaseId: target.leaseId,
      });
      return { outcome: "released" };
    } catch (error) {
      if (isGoneReleaseError(error)) {
        this.bb.log.warn(
          `releaseControl: lease for tab ${target.tabId} was already gone`,
        );
        return { outcome: "gone" };
      }
      const translated =
        translateDesktopError(error, "releaseControl") ?? null;
      const reason = translated ?? error;
      this.bb.log.warn(
        `releaseControl failed for tab ${target.tabId}: ${sanitizeError(reason).message}`,
      );
      if (await this.leaseIsGoneLive(target)) {
        this.bb.log.warn(
          `lease for tab ${target.tabId} is not held on the live tab any more`,
        );
        return { outcome: "gone" };
      }
      return {
        outcome: "failed",
        error:
          translated ??
          new PluginCliError(
            `Could not release the lease for tab ${target.tabId}`,
            {
              code: "lease_release_failed",
              hint: RELEASE_HINT,
            },
          ),
      };
    }
  }

  async release(
    signal?: AbortSignal,
    options?: ReleaseOptions,
  ): Promise<ReleaseReport> {
    return this.serialize(async () => {
      const target = await this.readTarget();
      if (target === null) return { released: false };
      const result = await this.releaseControl(target);
      if (result.outcome === "failed") {
        const error = result.error;
        if (options?.force === true) {
          // Escape hatch: the server no longer answers for a lease stranded by
          // a BB Desktop restart or a disconnect. Drop the local record so the
          // user can attach again instead of waiting out the TTL.
          await this.bb.storage.kv.delete(TARGET_KV_KEY);
          this.notifyStateChange("released");
          this.bb.log.warn(
            `release --force dropped the lease record for tab ${target.tabId} (${sanitizeError(error).message})`,
          );
          this.wake();
          return { released: true, tabId: target.tabId, forced: true };
        }
        // Keep the live leaseId: a later `release` or the renew loop can still
        // free it, whereas dropping it orphans the server-side lease. Under a
        // gateway 502 nothing proves the lease is gone, so it is preserved.
        await this.markObservedError(target, error);
        throw error;
      }
      await this.bb.storage.kv.delete(TARGET_KV_KEY);
      this.notifyStateChange("released");
      this.wake();
      return { released: true, tabId: target.tabId };
    }, signal);
  }

  async ceilingReport(): Promise<CachedCeilingReport> {
    const target = await this.readTarget();
    const cache = await this.readCeilingCache();
    if (target !== null) {
      // A probe run while the lease is held is newer than the lease record, so
      // a cache for this host wins for every ceiling field; the lease keys
      // stay present.
      const matchingCache =
        cache !== null && cache.hostId === target.hostId ? cache : null;
      return {
        hasLease: true,
        requestedTtlMs: target.requestedTtlMs,
        grantedTtlMs: target.grantedTtlMs,
        expiresAt: target.expiresAt,
        probeRequestedTtlMs: matchingCache?.probeRequestedTtlMs ?? null,
        observedCeilingMs:
          matchingCache?.observedCeilingMs ?? target.observedCeilingMs ?? null,
        clamped:
          matchingCache?.clamped ?? isLeaseClamped(target),
        observedAt: matchingCache?.observedAt ?? target.acquiredAt,
      };
    }
    if (cache !== null) {
      return {
        hasLease: false,
        probeRequestedTtlMs: cache.probeRequestedTtlMs,
        observedCeilingMs: cache.observedCeilingMs,
        clamped: cache.clamped,
        observedAt: cache.observedAt,
      };
    }
    throw new PluginCliError("No cached ceiling or stored lease", {
      code: "no_cached_ceiling",
      hint: "Run `bb browser-lease ceiling` to probe the server.",
    });
  }

  /**
   * Measures the real server ttlMs ceiling on a throwaway hidden `about:blank`
   * tab: the stored lease is never released, touched or at risk, and the
   * temporary tab is always closed. `signal` aborts between probe rounds, so a
   * reload does not leave the tab behind.
   */
  async probeCeiling(
    input: {
      probeTtlMs: number;
      hostId: string;
      instance?: string;
      threadId: string;
    },
    signal?: AbortSignal,
  ): Promise<CeilingReport> {
    const probeTtlMs = Math.max(1, input.probeTtlMs);
    const ensureLive = (): void => {
      if (signal?.aborted === true) throw abortedError();
    };
    ensureLive();
    const instance = await this.resolveInstance(input.hostId, input.instance);
    const scope: DesktopScope = {
      hostId: input.hostId,
      instanceId: instance.instanceId,
      generation: instance.generation,
      threadId: input.threadId,
    };

    ensureLive();
    let tab: { tabId: string };
    try {
      ({ tab } = await this.bb.sdk.experimental_desktopBrowsers.createTab({
        ...scope,
        url: "about:blank",
        presentation: "hidden",
      }));
    } catch (error) {
      throw translateDesktopError(error, "rpc") ?? error;
    }

    const releaseProbe = async (leaseId: string): Promise<void> => {
      try {
        await this.bb.sdk.experimental_desktopBrowsers.releaseControl({
          ...scope,
          leaseId,
        });
      } catch (error) {
        this.bb.log.warn(
          `probe releaseControl failed: ${sanitizeError(error).message}`,
        );
      }
    };

    const probeOnce = async (
      ttlMs: number,
    ): Promise<{
      accepted: boolean;
      grantedMs: number;
      hintedMaxMs: number | null;
    }> => {
      ensureLive();
      const beforeMs = Date.now();
      let leaseId: string | null = null;
      try {
        const lease =
          await this.bb.sdk.experimental_desktopBrowsers.acquireControl({
            ...scope,
            tabIds: [tab.tabId],
            ttlMs,
            controllerLabel: PROBE_CONTROLLER_LABEL,
          });
        leaseId = lease.leaseId;
        return {
          accepted: true,
          grantedMs: Math.max(1, lease.expiresAt - beforeMs),
          hintedMaxMs: null,
        };
      } catch (error) {
        if (!isTtlRejection(error)) {
          throw translateDesktopError(error, "acquireControl") ?? error;
        }
        return {
          accepted: false,
          grantedMs: 0,
          hintedMaxMs: parseHintedMaxMs(error),
        };
      } finally {
        if (leaseId !== null) await releaseProbe(leaseId);
      }
    };

    try {
      let observedCeilingMs: number | null = null;
      let clamped = false;
      // A granted TTL includes request latency, so it is capped by what was
      // asked for: an inflated value would otherwise exceed the real ceiling.
      const first = await probeOnce(probeTtlMs);
      if (first.accepted) {
        observedCeilingMs = Math.min(probeTtlMs, first.grantedMs);
        clamped = first.grantedMs < probeTtlMs - SKEW_TOLERANCE_MS;
      } else {
        clamped = true;
        const hintedMaxMs = first.hintedMaxMs;
        if (
          hintedMaxMs !== null &&
          hintedMaxMs >= MIN_HINTED_TTL_MS &&
          hintedMaxMs < probeTtlMs
        ) {
          const hinted = await probeOnce(hintedMaxMs);
          if (hinted.accepted) {
            observedCeilingMs = Math.min(hintedMaxMs, hinted.grantedMs);
          }
        }
        if (observedCeilingMs === null) {
          let lo = PROBE_BISECT_FLOOR_MS;
          let hi = probeTtlMs;
          const floor = await probeOnce(lo);
          if (floor.accepted) {
            observedCeilingMs = Math.min(lo, floor.grantedMs);
            for (
              let step = 0;
              step < PROBE_BISECT_STEPS && hi - lo > PROBE_BISECT_FLOOR_MS;
              step += 1
            ) {
              const mid = Math.floor((lo + hi) / 2);
              const attempt = await probeOnce(mid);
              if (attempt.accepted) {
                observedCeilingMs = Math.min(mid, attempt.grantedMs);
                lo = mid;
              } else {
                hi = mid;
              }
            }
          }
        }
      }

      if (observedCeilingMs === null) {
        throw new PluginCliError(
          "The server refused every probed TTL, so the ceiling is unknown",
          {
            code: "ceiling_probe_failed",
            hint: "Retry, or attach the tab normally with `bb browser-lease attach`.",
          },
        );
      }

      ensureLive();
      const observedAt = Date.now();
      const cache: StoredCeilingCache = {
        version: 1,
        hostId: scope.hostId,
        probeRequestedTtlMs: probeTtlMs,
        observedCeilingMs,
        clamped,
        observedAt,
      };
      return await this.serialize(async () => {
        await this.bb.storage.kv.set(CEILING_KV_KEY, cache);
        const current = await this.readTarget();
        const sameHost = current !== null && current.hostId === scope.hostId;
        // A clamped probe measured a real cap; an unclamped one only proves the
        // server granted what was asked, so it must never overwrite a known cap
        // (that would silently cap every later renewal at the probe TTL).
        const keepKnownCap = sameHost && current.ceilingIsCap && !clamped;
        if (sameHost && !keepKnownCap) {
          // Only the ceiling moves: lease ids and timestamps stay untouched.
          await this.bb.storage.kv.set(TARGET_KV_KEY, {
            ...current,
            observedCeilingMs,
            ceilingIsCap: clamped,
          });
          this.notifyStateChange("reconciled");
        }
        const active =
          current !== null &&
          current.leaseId !== "" &&
          current.expiresAt > Date.now();
        return {
          probeRequestedTtlMs: probeTtlMs,
          observedCeilingMs,
          clamped,
          observedAt,
          hasLease: current !== null,
          activeGrantedTtlMs: active ? current.grantedTtlMs : null,
          expiresAt: active ? current.expiresAt : null,
        };
      }, signal);
    } finally {
      await this.bb.sdk.experimental_desktopBrowsers
        .closeTab({ ...scope, tabId: tab.tabId })
        .catch((error: unknown) => {
          this.bb.log.warn(
            `probe closeTab failed: ${sanitizeError(error).message}`,
          );
        });
    }
  }

  /**
   * One renewal attempt for the stored target: refreshes the live tab (which
   * fails closed if it was closed, taken over or left the allowlist),
   * re-acquires control and persists. Returns null when the target changed, was
   * already renewed by someone else, or the signal aborted. A failure is
   * recorded on the target inside the same mutex hold, so a queued attach
   * cannot be overwritten by a stale error afterwards.
   */
  async renewOnce(
    signal: AbortSignal,
    expected?: ExpectedLeaseIdentity,
  ): Promise<StoredLeaseTarget | null> {
    return this.serialize(async () => {
      const current = await this.readTarget();
      if (current === null || signal.aborted) return null;
      if (
        expected !== undefined &&
        (current.tabId !== expected.tabId ||
          current.leaseThreadId !== expected.leaseThreadId ||
          current.leaseId !== expected.leaseId ||
          current.acquiredAt !== expected.acquiredAt)
      ) {
        return null;
      }
      const freshSettings = await this.readSettings();
      if (signal.aborted) return null;
      let verified: VerifiedTarget;
      try {
        // The live URL is the single allowlist gate: a stale stored URL must
        // not block a renewal the tab has already navigated away from, and a
        // narrowed allowlist throws a TerminalLeaseError here.
        verified = await this.verifyLiveTab(current, freshSettings.allowedHosts);
      } catch (error) {
        // The tab is closed, controlled by someone else, or left the
        // allowlist: keep the stored lease honest. A dead leaseId is cleared,
        // so `status` never reports "held" for something unrecoverable.
        await this.markObservedError(current, error);
        // A 403 from `listTabs` (`tab_forbidden`) is just as permanent as a
        // closed tab, so it parks the loop instead of retrying every tick.
        throw toTerminalIfPermanent(error);
      }
      if (signal.aborted) return null;
      if (verified.control !== null && !verified.leaseActive) {
        // Another controller holds the tab: only an explicit attach can take
        // it back, so retrying the acquisition on a timer would just churn.
        const error = new TerminalLeaseError(
          `Tab ${current.tabId} is controlled by another lease`,
          { code: "tab_already_controlled", hint: REATTACH_HINT },
        );
        await this.markObservedError(current, error);
        throw error;
      }
      if (!isRenewalDue(verified.target, freshSettings.renewBeforeSeconds)) {
        // A concurrent attach already installed a fresh lease: renewing now
        // would release it and drop its explicit TTL.
        return null;
      }
      // The server refuses acquireControl on a tab it already considers
      // controlled (HTTP 502), so the old lease is released first — but only
      // when the live tab still reports it, on the generation it reports. A BB
      // Desktop restart changes the generation, and releasing with the old one
      // can only fail.
      if (verified.leaseActive) {
        const released = await this.releaseControl(verified.target, {
          confirmedLive: true,
        });
        if (released.outcome === "failed") {
          // The server may still hold the lease. Falling through to
          // `acquireAndPersist` would only collect its HTTP 502 and then wipe
          // the live leaseId (`clearLeaseRecord`), orphaning the server-side
          // lease and parking every later tick on our own lease. Record the
          // failure WITHOUT dropping the ids and let the loop back off.
          const releaseError = released.error;
          await this.markObservedError(current, releaseError);
          throw toTerminalIfPermanent(releaseError);
        }
      }
      try {
        return await this.acquireAndPersist(
          verified.target,
          freshSettings.ttlMinutes * MINUTE_MS,
        );
      } catch (error) {
        // Reached only when the old lease was confirmed released (or was not
        // active): leaving an honest status is safe here, and the next attempt
        // re-acquires instead of releasing a lease we never held.
        await this.clearLeaseRecord(error);
        // A deterministic rejection (the tab belongs to another thread, the
        // bridge refuses a second controller) can never succeed on a timer, so
        // it parks the renewal loop instead of retrying every 5 minutes.
        throw toTerminalIfPermanent(error);
      }
    }, signal);
  }

  /**
   * Records an error observed while the lease mutex is already held (desktop
   * or CDP RPC failure). Never re-enters the mutex: the caller holds it, and a
   * second `serialize` here would deadlock. The write is skipped when the lease
   * changed underneath the observation, and when `canMutate` reports that the
   * hold ended while `readTarget` was pending — a raced `release` or `attach`
   * may have deleted or replaced KV by then.
   *
   * Only codes that PROVE the lease is gone clear `leaseId`/`expiresAt`. A
   * failed release evokes `lease_release_failed`, which is deliberately absent
   * from `DEAD_LEASE_CODES`: a refused release or a bridge 502 proves nothing
   * about a lease the server may still hold, and dropping it would orphan it.
   */
  async markObservedError(
    observed: StoredLeaseTarget,
    error: unknown,
    canMutate?: () => boolean,
  ): Promise<void> {
    try {
      const current = await this.readTarget();
      if (current === null) return;
      if (
        current.tabId !== observed.tabId ||
        current.leaseThreadId !== observed.leaseThreadId ||
        current.acquiredAt !== observed.acquiredAt
      ) {
        return;
      }
      // Re-checked AFTER the await: a deadline that expired while `readTarget`
      // was pending released the mutex, so this snapshot is already stale.
      if (canMutate !== undefined && !canMutate()) return;
      // A closed tab or a restarted/disconnected desktop cannot still hold the
      // lease: drop the ids so `status` reports `expired` immediately instead
      // of a healthy-looking "held" until `expiresAt`.
      const dead = isDeadLeaseError(error);
      await this.bb.storage.kv.set(TARGET_KV_KEY, {
        ...current,
        ...(dead ? { leaseId: "", expiresAt: 0, grantedTtlMs: 0 } : {}),
        lastRenewError: sanitizeError(error),
      });
      this.notifyStateChange("error");
    } catch (inner) {
      this.bb.log.warn(
        `could not record the lease error: ${sanitizeError(inner).message}`,
      );
    }
  }

  /** Clears "no lease in hand" after a failed acquisition, preserving the error. */
  private async clearLeaseRecord(error: unknown): Promise<void> {
    try {
      const current = await this.readTarget();
      if (current === null) return;
      await this.bb.storage.kv.set(TARGET_KV_KEY, {
        ...current,
        leaseId: "",
        expiresAt: 0,
        grantedTtlMs: 0,
        lastRenewError: sanitizeError(error),
      });
      this.notifyStateChange("cleared");
    } catch (inner) {
      // A KV outage must never mask the acquisition error the caller reports.
      this.bb.log.warn(
        `could not clear the stored lease record: ${sanitizeError(inner).message}`,
      );
    }
  }

  private async requireTarget(): Promise<StoredLeaseTarget> {
    const target = await this.readTarget();
    if (target === null) {
      throw new PluginCliError("No lease stored", {
        code: "no_lease",
        hint: "Run `bb browser-lease tabs` then `bb browser-lease attach --tab <tabId> --thread <threadId>`.",
      });
    }
    return target;
  }

  private wake(): void {
    this.wakeRenewLoop();
  }
}
