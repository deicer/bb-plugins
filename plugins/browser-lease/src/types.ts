/** Persisted lease target and its derived, read-only summary shapes. */
import { boundText, sanitizeTabTitle, sanitizeUrl } from "./allowlist";

/** Cap for one recorded lease error, matching `sanitizeError` in `lease.ts`. */
export const ERROR_MESSAGE_MAX_CHARS = 240;

/** Duration units shared by the CLI TTL bounds and the renewal request. */
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;

/** Largest epoch-ms value `Date` can represent; past it `toISOString` throws. */
export const MAX_DATE_MS = 8.64e15;

export const TARGET_KV_KEY = "target";
export const CEILING_KV_KEY = "ceiling";

/** Tolerance when deciding whether the server clamped the requested TTL. */
export const SKEW_TOLERANCE_MS = 5_000;

/**
 * Hard server-side cap on `acquireControl` `ttlMs`, measured live: the server
 * clamps anything above 30 minutes.
 */
export const SERVER_TTL_CEILING_MS = 1_800_000;

/**
 * How early a lease is renewed: the configured lead time, capped at half the
 * granted TTL so a server clamp below `renewBeforeSeconds` cannot turn into a
 * tight renewal loop. One definition, used by the renew loop and by status.
 */
export function renewalLeadMs(
  grantedTtlMs: number,
  renewBeforeSeconds: number,
): number {
  return Math.min(
    renewBeforeSeconds * 1000,
    Math.floor(Math.max(0, grantedTtlMs) * 0.5),
  );
}

export interface LeaseErrorInfo {
  /** Epoch ms. */
  at: number;
  /** BbHttpError.code, PluginCliError.code, or null. */
  code: string | null;
  /** Single-line sanitized message, max 240 chars, never secrets. */
  message: string;
}

/**
 * Identity a renewal was issued for, used to reject stale writes: a queued
 * renewal or error record must never act on a lease that `attach` replaced.
 */
export interface ExpectedLeaseIdentity {
  tabId: string;
  leaseThreadId: string;
  /** Empty while no lease is held (e.g. after a failed renewal). */
  leaseId: string;
  acquiredAt: number;
}

export interface StoredLeaseTarget {
  version: 1;
  hostId: string;
  instanceId: string;
  generation: string;
  tabId: string;
  /** Sanitized: origin + pathname only (no userinfo, search, hash). */
  url: string;
  /** Sanitized and bounded: page-controlled text, never raw. */
  title: string;
  /** Owning threadId required by every experimental_desktopBrowsers call. */
  leaseThreadId: string;
  leaseId: string;
  acquiredAt: number;
  expiresAt: number;
  requestedTtlMs: number;
  grantedTtlMs: number;
  observedCeilingMs: number | null;
  /**
   * Whether `observedCeilingMs` is a real cap (the server clamped) or only a
   * lower bound from a probe that was granted as asked. Without this flag a
   * single short unclamped probe would cap every later lease.
   */
  ceilingIsCap: boolean;
  lastRenewError: LeaseErrorInfo | null;
}

export interface LeaseSummary {
  state: "none" | "held" | "expired";
  hostId?: string;
  instanceId?: string;
  generation?: string;
  tabId?: string;
  url?: string;
  title?: string;
  leaseThreadId?: string;
  leaseId?: string;
  acquiredAt?: number;
  expiresAt?: number;
  requestedTtlMs?: number;
  grantedTtlMs?: number;
  clamped?: boolean;
  observedCeilingMs?: number | null;
  remainingMs?: number;
  lastRenewError?: LeaseErrorInfo | null;
}

/** Effective settings values the lease logic reads. */
export interface SettingsValues {
  ttlMinutes: number;
  renewBeforeSeconds: number;
  allowedHosts: string;
}

/** Result of a live TTL-ceiling probe on a throwaway hidden tab. */
export interface CeilingReport {
  probeRequestedTtlMs: number;
  observedCeilingMs: number;
  clamped: boolean;
  observedAt: number;
  hasLease: boolean;
  /** Null when no lease is held, so the probe never invents one. */
  activeGrantedTtlMs: number | null;
  expiresAt: number | null;
}

/**
 * Cached ceiling reported without a probe. With a stored lease it keeps the
 * lease keys the previous shape exposed, so `ceiling --cached --json` never
 * drops a key it used to return.
 */
export interface CachedCeilingReport {
  hasLease: boolean;
  probeRequestedTtlMs: number | null;
  observedCeilingMs: number | null;
  clamped: boolean;
  observedAt: number;
  requestedTtlMs?: number;
  grantedTtlMs?: number;
  /** `0` marks "no lease in hand": expired, not epoch zero. */
  expiresAt?: number;
}

/** Server TTL ceiling learned by a probe, independent of any stored lease. */
export interface StoredCeilingCache {
  version: 1;
  hostId: string;
  probeRequestedTtlMs: number;
  observedCeilingMs: number;
  clamped: boolean;
  observedAt: number;
}

/** One output field shortened by `boundText`. */
export interface TruncationRecord {
  field: string;
  originalLength: number;
  keptLength: number;
}

export interface PageStateResult {
  url: string;
  title: string;
  readyState: string;
  truncated: TruncationRecord[];
}

export interface DiscoverCountResult {
  url: string;
  title: string;
  countText: string | null;
  loading: boolean;
  truncated: TruncationRecord[];
}

export interface DiscoverRowsResult {
  url: string;
  title: string;
  countText: string | null;
  loading: boolean;
  /** Rows matched in the DOM before slicing. */
  totalVisibleRows: number;
  returnedRows: number;
  rows: string[];
  truncated: TruncationRecord[];
}

export interface DiscoverQueryResult {
  applied: { kql: boolean; range: boolean };
  url: string;
  title: string;
  countText: string | null;
  loading: boolean;
  totalVisibleRows: number;
  returnedRows: number;
  rows: string[];
  truncated: TruncationRecord[];
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

function parseErrorInfo(raw: unknown): LeaseErrorInfo | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const { at, code, message } = record;
  if (!isFiniteNumber(at)) return null;
  if (code !== null && typeof code !== "string") return null;
  if (typeof message !== "string") return null;
  return {
    at,
    code,
    // KV is re-sanitized on read: a record written before the sanitizing
    // writers existed must not surface raw page text through `status`.
    message: boundText(message, ERROR_MESSAGE_MAX_CHARS, "message")
      .replace(/\s+/g, " ")
      .trim(),
  };
}

/**
 * Treat persisted KV data as untrusted: any missing or mistyped field yields
 * null instead of a half-populated target.
 */
export function parseStoredTarget(raw: unknown): StoredLeaseTarget | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  if (
    !isNonEmptyString(value.hostId) ||
    !isNonEmptyString(value.instanceId) ||
    !isNonEmptyString(value.generation) ||
    !isNonEmptyString(value.tabId) ||
    !isNonEmptyString(value.url) ||
    typeof value.title !== "string" ||
    !isNonEmptyString(value.leaseThreadId) ||
    typeof value.leaseId !== "string"
  ) {
    return null;
  }
  if (
    !isFiniteNumber(value.acquiredAt) ||
    !isFiniteNumber(value.expiresAt) ||
    !isFiniteNumber(value.requestedTtlMs) ||
    !isFiniteNumber(value.grantedTtlMs)
  ) {
    return null;
  }
  // Range checks matter as much as the type: a negative grantedTtlMs pushes
  // the renewal deadline past expiresAt, a non-positive ceiling would clamp
  // every future acquireControl to 1ms, and an out-of-range timestamp would
  // make `toISOString` throw while formatting `status`.
  if (
    value.acquiredAt < 0 ||
    value.acquiredAt > MAX_DATE_MS ||
    value.expiresAt < 0 ||
    value.expiresAt > MAX_DATE_MS ||
    value.requestedTtlMs <= 0 ||
    value.grantedTtlMs < 0
  ) {
    return null;
  }
  const observedCeilingMs =
    value.observedCeilingMs === null
      ? null
      : isFiniteNumber(value.observedCeilingMs)
        ? value.observedCeilingMs
        : undefined;
  if (observedCeilingMs === undefined) return null;
  if (observedCeilingMs !== null && observedCeilingMs <= 0) return null;
  return {
    version: 1,
    hostId: value.hostId,
    instanceId: value.instanceId,
    generation: value.generation,
    tabId: value.tabId,
    // Re-sanitized on read, not only on write: a legacy or hand-written KV
    // record must never surface a query string, fragment or raw title.
    url: sanitizeUrl(value.url),
    title: sanitizeTabTitle(value.title, value.url),
    leaseThreadId: value.leaseThreadId,
    leaseId: value.leaseId,
    acquiredAt: value.acquiredAt,
    expiresAt: value.expiresAt,
    requestedTtlMs: value.requestedTtlMs,
    grantedTtlMs: value.grantedTtlMs,
    observedCeilingMs,
    // Absent in targets written before the flag existed: no cap is known then.
    ceilingIsCap: value.ceilingIsCap === true,
    lastRenewError: parseErrorInfo(value.lastRenewError),
  };
}

/** Same untrusted-input treatment for the ceiling cache. */
export function parseStoredCeilingCache(
  raw: unknown,
): StoredCeilingCache | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  if (!isNonEmptyString(value.hostId)) return null;
  if (
    !isFiniteNumber(value.probeRequestedTtlMs) ||
    !isFiniteNumber(value.observedCeilingMs) ||
    !isFiniteNumber(value.observedAt)
  ) {
    return null;
  }
  if (typeof value.clamped !== "boolean") return null;
  // Same corrupted-KV guard as the target: a non-positive ceiling would clamp
  // every later acquireControl to 1ms.
  if (
    value.probeRequestedTtlMs <= 0 ||
    value.observedCeilingMs <= 0 ||
    value.observedAt <= 0 ||
    value.observedAt > MAX_DATE_MS
  ) {
    return null;
  }
  return {
    version: 1,
    hostId: value.hostId,
    probeRequestedTtlMs: value.probeRequestedTtlMs,
    observedCeilingMs: value.observedCeilingMs,
    clamped: value.clamped,
    observedAt: value.observedAt,
  };
}
