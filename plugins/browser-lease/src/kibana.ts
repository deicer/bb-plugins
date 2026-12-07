/**
 * Fixed, purpose-built Discover operations over the leased tab.
 *
 * Deliberately NOT a general evaluator: the leased tab lives in an
 * authenticated BB Desktop profile with live SSO cookies, storage and Kibana
 * session headers, so arbitrary `Runtime.evaluate` (or a caller-supplied JS
 * string) would hand every caller token exfiltration. Instead this module owns
 * a fixed set of module-internal page scripts: read-only state/count/rows
 * scripts plus Discover UI-control scripts that click the date picker, fill
 * its inputs and type into the KQL bar. Callers only pick which operation runs.
 *
 * Every page script reads `location.href`, `document.title`,
 * `document.readyState` and visible Discover text; the UI-control scripts act
 * exclusively on fixed Discover selectors and use JSON-encoded data literals
 * (never executable caller code). None of them touches `document.cookie`,
 * `localStorage`, `sessionStorage`, `indexedDB`, `fetch`, `XMLHttpRequest` or
 * `innerHTML`.
 *
 * Every state-reading and UI-mutating script starts with the same inline
 * origin guard and returns a `blocked` sentinel instead of touching the DOM
 * when the tab is no longer on an allowed https host; the boolean polling
 * scripts (loading spinner, popover presence, date inputs) carry it too, so a
 * redirect cannot make them query a disallowed origin. The CDP key/typing
 * helpers re-check the live URL immediately before each keystroke.
 */
import { PluginCliError } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { abortedError, translateDesktopError } from "./errors";
import {
  assertAllowedUrl,
  boundText,
  parseAllowedHosts,
  sanitizeTabTitle,
  sanitizeUrl,
} from "./allowlist";
import {
  callBudgetMs,
  remainingBudgetMs,
  withLeasedTabCdp,
  type CdpConnectionRegistry,
  type CdpRuntimeResult,
  type LeasedTabCdpSession,
  type LeasedTabCdpDeps,
} from "./cdp";
import type { LeaseService, VerifiedTarget } from "./lease";
import { sleepWithSignal, type TimerRegistry } from "./timers";
import type {
  StoredLeaseTarget,
  DiscoverCountResult,
  DiscoverQueryResult,
  DiscoverRowsResult,
  PageStateResult,
  SettingsValues,
  TruncationRecord,
} from "./types";

const COUNT_MAX_CHARS = 200;
/**
 * Bounds shared by the CLI option specs and the reader: one source of truth, so
 * `bb browser-lease rows` can neither advertise nor accept a bound the reader
 * would silently clamp differently.
 */
export const DISCOVER_BOUNDS = {
  defaultMaxRows: 20,
  minMaxRows: 1,
  maxMaxRows: 100,
  defaultRowChars: 400,
  minRowChars: 50,
  maxRowChars: 1_000,
  defaultTotalChars: 4_000,
  minTotalChars: 200,
  maxTotalChars: 4_000,
} as const;

const DEFAULT_MAX_ROWS = DISCOVER_BOUNDS.defaultMaxRows;
const MIN_MAX_ROWS = DISCOVER_BOUNDS.minMaxRows;
const MAX_ROWS = DISCOVER_BOUNDS.maxMaxRows;
const DEFAULT_ROW_CHARS = DISCOVER_BOUNDS.defaultRowChars;
const MIN_ROW_CHARS = DISCOVER_BOUNDS.minRowChars;
const MAX_ROW_CHARS = DISCOVER_BOUNDS.maxRowChars;
const DEFAULT_TOTAL_CHARS = DISCOVER_BOUNDS.defaultTotalChars;
const MIN_TOTAL_CHARS = DISCOVER_BOUNDS.minTotalChars;
const MAX_TOTAL_CHARS = DISCOVER_BOUNDS.maxTotalChars;
const MIN_PARTIAL_ROW_CHARS = 20;

const DEFAULT_WAIT_MS = 8_000;
const MIN_WAIT_MS = 500;
const MAX_WAIT_MS = 20_000;
/** `--wait` bounds, shared with the CLI option spec. */
export const DISCOVER_WAIT_BOUNDS = {
  defaultMs: DEFAULT_WAIT_MS,
  minMs: MIN_WAIT_MS,
  maxMs: MAX_WAIT_MS,
} as const;
const QUICK_MENU_POLL_MS = 150;
const QUICK_MENU_DEADLINE_MS = 2_000;
const ABSOLUTE_INPUTS_DEADLINE_MS = 2_000;
const SETTLE_POLL_MS = 300;
const SETTLE_INITIAL_MS = 400;
/** Timeout for one settle probe: above `MIN_TIMEOUT_MS`, below the reserve. */
const SETTLE_CHECK_TIMEOUT_MS = 1_000;
/** Budget kept in hand so the read after `awaitSettled` can still complete. */
const SETTLE_RESERVED_MS = 2_000;
const LIVE_CHECK_TIMEOUT_MS = 5_000;
const MAX_KQL_CHARS = 2_000;
const MAX_RANGE_CHARS = 120;
const MAX_TIME_CHARS = 120;
/** Query-input bounds, so the RPC layer validates exactly what the reader accepts. */
export const DISCOVER_INPUT_BOUNDS = {
  maxKqlChars: MAX_KQL_CHARS,
  maxRangeChars: MAX_RANGE_CHARS,
  maxTimeChars: MAX_TIME_CHARS,
} as const;
/**
 * Default budget for one query from the panel: reading Discover settles the
 * table, so it needs more headroom than a bare CDP read.
 */
export const QUERY_DEFAULT_TIMEOUT_MS = 15_000;
/** Rejects control characters that could smuggle keystrokes into the page. */
const FORBIDDEN_INPUT_PATTERN =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
/** Slack between the page-side eval timeout and the CDP call that carries it. */
const EVAL_TIMEOUT_SLACK_MS = 1_000;
/** `document.readyState` is one of five short words. */
const READY_STATE_MAX_CHARS = 32;
/** One key event never needs more than this much of the operation budget. */
const KEY_EVENT_TIMEOUT_MS = 5_000;
/** Truncation summaries in the log are diagnostic only. */
const LOG_SUMMARY_MAX_CHARS = 400;

const clampInt = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Math.trunc(value)));

const optionalInt = (
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number => clampInt(value ?? fallback, min, max);

/**
 * Inline allowlist guard for every page script: a redirect between two CDP
 * steps must not let a script click or type on the new origin. Hosts are a JSON
 * data literal, like every other value interpolated into a script.
 */
function originGuard(allowedHostsRaw: string): string {
  return `  const ALLOWED_HOSTS = ${JSON.stringify(parseAllowedHosts(allowedHostsRaw))};
  if (location.protocol !== "https:" || !ALLOWED_HOSTS.includes(location.hostname.toLowerCase())) {
    return { blocked: true };
  }`;
}

/**
 * Validates one fixed-script result: `Runtime.evaluate` returns an empty result
 * while the tab navigates or reloads, and every caller reads `blocked` right
 * away, so an empty result must surface as a structured error instead of a
 * `TypeError`. Scripts return either an object or a boolean.
 */
function assertScriptResult<T>(value: unknown): T {
  if (typeof value === "boolean") return value as T;
  if (typeof value === "object" && value !== null) return value as T;
  throw new PluginCliError("Page inspection returned an empty result", {
    code: "cdp_eval_failed",
    hint: "The tab may be reloading or navigating; wait a moment and retry.",
  });
}

function assertNotBlocked(result: { blocked?: boolean }): void {
  if (result.blocked === true) {
    throw new PluginCliError("The leased tab left the allowed origin", {
      code: "tab_not_allowed",
      hint: "Bring the tab back to an allowed https host and retry.",
    });
  }
}

/*
 * Shared page-side helpers: every script below embeds this constant prefix, so
 * the set of DOM reads (and the one React-aware setter) stays in one reviewable
 * place.
 */
const PAGE_HELPERS = `
  const visible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return el.getClientRects().length > 0;
  };
  const textOf = (el) => (el && el.textContent ? el.textContent.replace(/\\s+/g, " ").trim() : "");
  /* React-controlled inputs ignore a plain assignment: go through the native
     setter and bubble the events React listens to. */
  const setNativeValue = (el, value) => {
    const proto = el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const countTextOf = () => {
    const direct = ["[data-test-subj=\\"discoverQueryHits\\"]",
      "[data-test-subj=\\"unifiedHistogram\\"] [data-test-subj=\\"discoverQueryHits\\"]"];
    for (const selector of direct) {
      const value = textOf(document.querySelector(selector));
      if (value !== "") return value;
    }
    if (document.querySelector("[data-test-subj=\\"discoverNoResults\\"]") !== null) return "0 (no results)";
    const fallback = document.querySelectorAll(
      "[data-test-subj*=\\"discover\\"][data-test-subj*=\\"Hits\\" i], [data-test-subj=\\"unifiedDataTableHits\\"]",
    );
    for (const el of fallback) {
      if (!visible(el)) continue;
      const value = textOf(el);
      if (value !== "") return value;
    }
    return null;
  };
  const loadingNow = () => Boolean(document.querySelector(
    "[data-test-subj=\\"globalLoadingIndicator\\"], [data-test-subj=\\"discoverLoadingSpinner\\"], [data-test-subj=\\"docTable\\"] [aria-busy=\\"true\\"]",
  ));
`;

const buildPageStateScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  return {
    href: location.href,
    title: document.title ?? "",
    readyState: document.readyState ?? "",
  };
})()`;

const buildDiscoverCountScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  ${PAGE_HELPERS}
  return {
    href: location.href,
    title: document.title ?? "",
    countText: countTextOf(),
    loading: loadingNow(),
  };
})()`;

const buildDiscoverLoadingScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  ${PAGE_HELPERS}
  return loadingNow();
})()`;

/** Numeric bounds and host literals only, so no caller text reaches the script. */
const buildDiscoverRowsScript = (
  maxRows: number,
  maxRowChars: number,
  hosts: string,
): string => `(() => {
${originGuard(hosts)}
  ${PAGE_HELPERS}
  const MAX_ROWS = ${String(maxRows)};
  const MAX_ROW_CHARS = ${String(maxRowChars)};
  let rows = Array.from(document.querySelectorAll(
    "[data-test-subj=\\"docTable\\"] tbody tr[data-test-subj=\\"docTableRow\\"]",
  ));
  if (rows.length === 0) {
    rows = Array.from(document.querySelectorAll(
      "[data-test-subj=\\"discoverDocTable\\"] [role=\\"row\\"], [data-test-subj=\\"dataGridWrapper\\"] [role=\\"row\\"]",
    )).filter((el) => el.querySelector("[role=\\"columnheader\\"]") === null && visible(el));
  }
  if (rows.length === 0) {
    rows = Array.from(document.querySelectorAll("[data-test-subj=\\"docTable\\"] tbody tr")).filter(visible);
  }
  const totalVisibleRows = rows.length;
  const collected = [];
  for (const row of rows.slice(0, MAX_ROWS)) {
    const raw = typeof row.innerText === "string" ? row.innerText : (row.textContent || "");
    const collapsed = raw.replace(/\\s+/g, " ").trim();
    const clipped = collapsed.length > MAX_ROW_CHARS ? collapsed.slice(0, MAX_ROW_CHARS) : collapsed;
    collected.push({ text: clipped, length: collapsed.length });
  }
  return {
    href: location.href,
    title: document.title ?? "",
    countText: countTextOf(),
    loading: loadingNow(),
    totalVisibleRows,
    rows: collected,
  };
})()`;

const buildRangeOpenScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  const toggle = document.querySelector("[data-test-subj=\\"superDatePickerToggleQuickMenuButton\\"]");
  if (toggle === null) return { found: false };
  toggle.click();
  return { found: true };
})()`;

const buildRangePopoverScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  return document.querySelector(
    "[data-test-subj=\\"superDatePickerQuickMenu\\"], .euiQuickSelectPopover, [data-test-subj^=\\"superDatePickerCommonlyUsed_\\"]",
  ) !== null;
})()`;

const quickMenuScopeOf = `const popover = () => document.querySelector("[data-test-subj=\\"superDatePickerQuickMenu\\"]")
    || document.querySelector(".euiQuickSelectPopover");`;

/**
 * Preset label is a JSON data literal, never executable code, and the search
 * scope is the mounted quick-menu popover only: never the whole document, so a
 * `--range` value can only ever click a Discover quick-select control.
 */
const buildPresetClickScript = (range: string, hosts: string): string => `(() => {
${originGuard(hosts)}
  ${PAGE_HELPERS}
  ${quickMenuScopeOf}
  const found = popover();
  if (found === null) return { clicked: false };
  const wanted = (${JSON.stringify(range)}).replace(/\\s+/g, " ").trim().toLowerCase();
  const labelOf = (el) => (el.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase();
  const interactive = Array.from(found.querySelectorAll(
    "[data-test-subj^=\\"superDatePickerCommonlyUsed_\\"], button, a, [role=\\"button\\"]",
  )).filter(visible);
  const match = interactive.find((el) => labelOf(el) === wanted);
  const fallback = match
    || Array.from(found.querySelectorAll("li")).filter(visible).find((el) => labelOf(el) === wanted);
  if (fallback === undefined) return { clicked: false };
  fallback.click();
  return { clicked: true };
})()`;

/** Shorthand quick-select fill; values are JSON data literals. */
const buildQuickSelectScript = (
  value: string,
  unit: string,
  hosts: string,
): string => `(() => {
${originGuard(hosts)}
  ${PAGE_HELPERS}
  const valueLiteral = ${JSON.stringify(value)};
  const unitLiteral = ${JSON.stringify(unit)};
  const input = document.querySelector("[data-test-subj=\\"superDatePickerQuickSelectTimeInput\\"]")
    || document.querySelector("input[aria-label*=\\"Time value\\" i]");
  if (input === null) return { ok: false };
  /* EUI puts the value input and the unit <select> in sibling form-control
     containers, so the scope is the input's own fieldset/flex group — never the
     document, which could hold an unrelated <select>. */
  const scope = input.closest(
    "[data-test-subj=\\"superDatePickerQuickMenu\\"], .euiQuickSelectPopover, fieldset, .euiFlexGroup, form",
  ) || input.parentElement;
  if (scope === null) return { ok: false };
  const select = scope.querySelector("select[aria-label*=\\"Time unit\\" i]")
    || scope.querySelector("select[data-test-subj*=\\"TimeUnit\\" i]")
    || scope.querySelector("select");
  if (select === null) return { ok: false };
  setNativeValue(input, valueLiteral);
  setNativeValue(select, unitLiteral);
  const apply = document.querySelector("[data-test-subj=\\"superDatePickerApplyTimeButton\\"]");
  if (apply === null) return { ok: false };
  apply.click();
  return { ok: true };
})()`;

const buildAbsoluteOpenScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  const opener = document.querySelector("[data-test-subj=\\"superDatePickerstartDatePopoverButton\\"]")
    || document.querySelector("[data-test-subj=\\"superDatePickerShowDatesButton\\"]");
  if (opener === null) return { found: false };
  opener.click();
  return { found: true };
})()`;

/** Whether the absolute-range popover has mounted both date inputs. */
const buildAbsoluteInputsScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  ${PAGE_HELPERS}
  const inputs = Array.from(document.querySelectorAll(
    "[data-test-subj=\\"superDatePickerAbsoluteDateInput\\"], [data-test-subj=\\"superDatePickerRelativeDateInput\\"], .euiDatePopoverContent input",
  )).filter(visible);
  return inputs.length >= 2;
})()`;

/** index 0 = start, 1 = end. */
const buildAbsoluteFocusScript = (index: number, hosts: string): string => `(() => {
${originGuard(hosts)}
  ${PAGE_HELPERS}
  const INDEX = ${String(index)};
  const inputs = Array.from(document.querySelectorAll(
    "[data-test-subj=\\"superDatePickerAbsoluteDateInput\\"], [data-test-subj=\\"superDatePickerRelativeDateInput\\"], .euiDatePopoverContent input",
  )).filter(visible);
  const el = inputs[INDEX];
  if (el === undefined) return { found: false };
  el.focus();
  if (typeof el.select === "function") el.select();
  return { found: true };
})()`;

const buildAbsoluteApplyScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  const apply = document.querySelector("[data-test-subj=\\"superDatePickerApplyTimeButton\\"]")
    || document.querySelector("[data-test-subj=\\"superDatePickerUpdateButton\\"]");
  if (apply !== null && apply.disabled !== true) {
    apply.click();
    return { clicked: true };
  }
  return { clicked: false };
})()`;

/**
 * Bounded to the Discover query bar: no `document` fallback, so a tab that is
 * merely on the same host cannot receive the query in some unrelated input.
 */
const buildKqlFocusScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  const root = document.querySelector("[data-test-subj=\\"queryInput\\"]")
    || document.querySelector(".kbnQueryBar");
  if (root === null) return { found: false };
  const scope = root.matches("textarea, input, [contenteditable=\\"true\\"]")
    ? root
    : root.querySelector("textarea, input, [contenteditable=\\"true\\"]");
  if (scope === null) return { found: false };
  scope.focus();
  if (typeof scope.select === "function") scope.select();
  else {
    const selection = window.getSelection();
    if (selection !== null) selection.selectAllChildren(scope);
  }
  return { found: true };
})()`;

const buildKqlSubmitScript = (hosts: string): string => `(() => {
${originGuard(hosts)}
  const button = document.querySelector("[data-test-subj=\\"querySubmitButton\\"]");
  if (button !== null && button.disabled !== true) {
    button.click();
    return { clicked: true };
  }
  return { clicked: false };
})()`;

/**
 * The ONE place this plugin evaluates page JavaScript: a module-internal
 * script (read or Discover UI control) built here, with `returnByValue`,
 * bounded by the operation's remaining budget. Nothing here accepts
 * page-derived or caller-derived code.
 */
async function evaluateFixed<T>(
  session: LeasedTabCdpSession,
  expression: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  const budget = callBudgetMs(session, timeoutMs);
  const raw = await session.client.send<CdpRuntimeResult>(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: false,
      timeout: budget,
    },
    {
      sessionId: session.sessionId,
      timeoutMs: budget + EVAL_TIMEOUT_SLACK_MS,
      signal,
    },
  );
  if (
    typeof raw !== "object" ||
    raw === null ||
    raw.exceptionDetails !== undefined
  ) {
    throw new PluginCliError("Page inspection script failed", {
      code: "cdp_eval_failed",
      hint: "The tab may be reloading or navigating; wait a moment and retry.",
    });
  }
  return assertScriptResult<T>(raw.result?.value);
}

interface RawPageState {
  href: string;
  title: string;
  readyState: string;
  blocked?: boolean;
}

interface RawDiscoverState {
  href: string;
  title: string;
  countText: string | null;
  loading: boolean;
  blocked?: boolean;
}

interface RawRowsState extends RawDiscoverState {
  totalVisibleRows: number;
  rows: { text: string; length: number }[];
}

interface ScriptFlag {
  found?: boolean;
  clicked?: boolean;
  ok?: boolean;
  blocked?: boolean;
}

/** A boolean script returns `true`/`false`, or the blocked sentinel. */
type GuardedFlag = boolean | { blocked?: boolean };

/**
 * Reads a boolean script result: the blocked sentinel throws through
 * `assertNotBlocked`, anything else non-boolean is treated as "not yet".
 */
function guardedFlag(raw: GuardedFlag): boolean {
  if (typeof raw === "boolean") return raw;
  assertNotBlocked(raw);
  return false;
}

function assertCleanInput(
  raw: string,
  maxChars: number,
  field: string,
): string {
  if (FORBIDDEN_INPUT_PATTERN.test(raw)) {
    throw new PluginCliError(`\`${field}\` contains control characters`, {
      code: "invalid_query_input",
      hint: "Remove control characters (including ANSI escapes) and retry.",
    });
  }
  if (raw.length > maxChars) {
    throw new PluginCliError(
      `\`${field}\` is longer than ${String(maxChars)} characters`,
      {
        code: "invalid_query_input",
        hint: "Shorten the value and retry.",
      },
    );
  }
  return raw;
}

export interface KibanaReaderOptions {
  bb: BbPluginApi;
  leaseService: LeaseService;
  readSettings: () => Promise<SettingsValues>;
  timerRegistry: TimerRegistry;
  cdpRegistry: CdpConnectionRegistry;
}

export class KibanaReaderService {
  private readonly bb: BbPluginApi;
  private readonly leaseService: LeaseService;
  private readonly readSettings: () => Promise<SettingsValues>;
  private readonly timerRegistry: TimerRegistry;
  private readonly cdpRegistry: CdpConnectionRegistry;

  constructor(options: KibanaReaderOptions) {
    this.bb = options.bb;
    this.leaseService = options.leaseService;
    this.readSettings = options.readSettings;
    this.timerRegistry = options.timerRegistry;
    this.cdpRegistry = options.cdpRegistry;
  }

  async readPageState(input: {
    timeoutMs: number;
    signal: AbortSignal | undefined;
  }): Promise<PageStateResult> {
    return this.withSession(input.timeoutMs, input.signal, async (session) => {
      const raw = await evaluateFixed<RawPageState>(
        session,
        buildPageStateScript(session.allowedHosts),
        input.timeoutMs,
        input.signal,
      );
      assertNotBlocked(raw);
      assertAllowedUrl(raw.href, session.allowedHosts);
      const truncated: TruncationRecord[] = [];
      const result: PageStateResult = {
        url: sanitizeUrl(raw.href),
        title: sanitizeTabTitle(raw.title, raw.href, truncated),
        // Same treatment as every other page-derived field: control characters
        // stripped, secrets redacted, type-guarded and bounded.
        readyState: boundText(
          typeof raw.readyState === "string" ? raw.readyState : "",
          READY_STATE_MAX_CHARS,
          "readyState",
          truncated,
        ),
        truncated,
      };
      this.logTruncations("state", truncated);
      return result;
    });
  }

  async readDiscoverCount(input: {
    timeoutMs: number;
    signal: AbortSignal | undefined;
  }): Promise<DiscoverCountResult> {
    return this.withSession(input.timeoutMs, input.signal, (session) =>
      this.readCountInSession(session, input.timeoutMs, input.signal),
    );
  }

  /** Row/count bounds, clamped identically for `rows` and `query`. */
  private rowBounds(input: {
    maxRows?: number;
    maxRowChars?: number;
    maxTotalChars?: number;
  }): { maxRows: number; maxRowChars: number; maxTotalChars: number } {
    return {
      maxRows: optionalInt(
        input.maxRows,
        DEFAULT_MAX_ROWS,
        MIN_MAX_ROWS,
        MAX_ROWS,
      ),
      maxRowChars: optionalInt(
        input.maxRowChars,
        DEFAULT_ROW_CHARS,
        MIN_ROW_CHARS,
        MAX_ROW_CHARS,
      ),
      maxTotalChars: optionalInt(
        input.maxTotalChars,
        DEFAULT_TOTAL_CHARS,
        MIN_TOTAL_CHARS,
        MAX_TOTAL_CHARS,
      ),
    };
  }

  async readDiscoverRows(input: {
    maxRows?: number;
    maxRowChars?: number;
    maxTotalChars?: number;
    timeoutMs: number;
    signal: AbortSignal | undefined;
  }): Promise<DiscoverRowsResult> {
    return this.withSession(input.timeoutMs, input.signal, (session) =>
      this.readRowsInSession(
        session,
        this.rowBounds(input),
        input.timeoutMs,
        input.signal,
      ),
    );
  }

  async queryDiscover(input: {
    kql?: string;
    range?: string;
    from?: string;
    to?: string;
    waitMs?: number;
    maxRows?: number;
    maxRowChars?: number;
    maxTotalChars?: number;
    timeoutMs: number;
    signal: AbortSignal | undefined;
  }): Promise<DiscoverQueryResult> {
    const kql =
      input.kql === undefined
        ? undefined
        : assertCleanInput(input.kql, MAX_KQL_CHARS, "kql");
    const range =
      input.range === undefined
        ? undefined
        : assertCleanInput(input.range, MAX_RANGE_CHARS, "range");
    const from =
      input.from === undefined
        ? undefined
        : assertCleanInput(input.from, MAX_TIME_CHARS, "from");
    const to =
      input.to === undefined
        ? undefined
        : assertCleanInput(input.to, MAX_TIME_CHARS, "to");
    // Pairing is checked before "nothing to query", so a lone --from/--to
    // reports its real problem instead of "Nothing to query".
    if ((from === undefined) !== (to === undefined)) {
      throw new PluginCliError("--from and --to must be used together", {
        code: "invalid_time_range",
        hint: "Pass both --from and --to, or use --range instead.",
      });
    }
    const hasAbsolute = from !== undefined && to !== undefined;
    if (kql === undefined && range === undefined && !hasAbsolute) {
      throw new PluginCliError("Nothing to query", {
        code: "missing_query_input",
        hint: "Pass --kql, --range, or both --from and --to.",
      });
    }
    if (range !== undefined && from !== undefined) {
      throw new PluginCliError("--range cannot be combined with --from/--to", {
        code: "invalid_time_range",
        hint: "Pass either --range or --from/--to, not both.",
      });
    }

    const bounds = this.rowBounds(input);
    const waitMs = optionalInt(
      input.waitMs,
      DEFAULT_WAIT_MS,
      MIN_WAIT_MS,
      MAX_WAIT_MS,
    );

    return this.withSession(input.timeoutMs, input.signal, async (session) => {
      // Allowlist gate #3: the live page, before any click or keystroke. A tab
      // can navigate between attach and mutation (redirect TOCTOU).
      await this.assertLiveOrigin(session, input.timeoutMs, input.signal);
      if (range !== undefined) {
        await this.applyQuickRange(session, range, input.timeoutMs, input.signal);
      } else if (from !== undefined && to !== undefined) {
        await this.applyAbsoluteRange(
          session,
          from,
          to,
          input.timeoutMs,
          input.signal,
        );
      }
      if (kql !== undefined) {
        await this.applyKql(session, kql, input.timeoutMs, input.signal);
      }
      await this.awaitSettled(session, waitMs, input.signal);
      const rowsResult = await this.readRowsInSession(
        session,
        bounds,
        input.timeoutMs,
        input.signal,
      );
      return {
        applied: {
          kql: kql !== undefined,
          range: range !== undefined || from !== undefined,
        },
        url: rowsResult.url,
        title: rowsResult.title,
        countText: rowsResult.countText,
        loading: rowsResult.loading,
        totalVisibleRows: rowsResult.totalVisibleRows,
        returnedRows: rowsResult.returnedRows,
        rows: rowsResult.rows,
        truncated: rowsResult.truncated,
      };
    });
  }

  private async withSession<T>(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    fn: (session: LeasedTabCdpSession) => Promise<T>,
  ): Promise<T> {
    // A refused `openConnection` (revoked lease, restarted desktop) is an
    // observed failure: `status` must carry it instead of a silently healthy
    // lease. It runs under the mutex, so this records without re-entering it —
    // and only while that hold still stands (`canMutate`), because a raced call
    // may settle after the mutex was released and would otherwise clobber KV.
    let observed: StoredLeaseTarget | null = null;
    const openConnection = async (
      request: Parameters<
        BbPluginApi["sdk"]["experimental_desktopBrowsers"]["openConnection"]
      >[0],
      canMutate: () => boolean,
    ): ReturnType<
      BbPluginApi["sdk"]["experimental_desktopBrowsers"]["openConnection"]
    > => {
      try {
        return await this.bb.sdk.experimental_desktopBrowsers.openConnection(
          request,
        );
      } catch (error) {
        const translated = translateDesktopError(error, "openConnection") ?? error;
        if (observed !== null) {
          await this.leaseService.markObservedError(observed, translated, canMutate);
        }
        throw translated;
      }
    };
    const deps: LeasedTabCdpDeps = {
      openConnection,
      cdpRegistry: this.cdpRegistry,
      timerRegistry: this.timerRegistry,
      leaseService: this.leaseService,
      // Runs under the mutex this call already holds: the stored lease is
      // re-read and the live tab is verified before any CDP connection opens.
      verifyTarget: async (
        signal: AbortSignal | undefined,
        canMutate: () => boolean,
      ): Promise<{
        verified: VerifiedTarget;
        allowedHosts: string;
      }> => {
        if (signal?.aborted === true) throw abortedError();
        const settings = await this.readSettings();
        const target = await this.leaseService.requireActiveTarget();
        let verified: VerifiedTarget;
        try {
          verified = await this.leaseService.verifyLiveTab(
            target,
            settings.allowedHosts,
          );
        } catch (error) {
          // A closed tab or a tab that left the allowlist is an observed
          // failure: status must say so instead of reporting a healthy lease.
          if (canMutate()) {
            await this.leaseService.markObservedError(target, error, canMutate);
          }
          throw error;
        }
        if (!canMutate()) {
          // The hold ended (timeout/abort) while this ran: no KV writes below,
          // and no CDP connection with a lease nobody verified in time.
          throw abortedError();
        }
        // A revoked, expired or taken-over lease must fail here, before any
        // CDP connection opens with a leaseId the server no longer honours.
        await this.leaseService.requireLiveLease(verified, target, canMutate);
        observed = target;
        return { verified, allowedHosts: settings.allowedHosts };
      },
    };
    return withLeasedTabCdp(deps, timeoutMs, signal, fn);
  }

  private async readCountInSession(
    session: LeasedTabCdpSession,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<DiscoverCountResult> {
    const raw = await evaluateFixed<RawDiscoverState>(
      session,
      buildDiscoverCountScript(session.allowedHosts),
      timeoutMs,
      signal,
    );
    assertNotBlocked(raw);
    assertAllowedUrl(raw.href, session.allowedHosts);
    const truncated: TruncationRecord[] = [];
    const result: DiscoverCountResult = {
      url: sanitizeUrl(raw.href),
      title: sanitizeTabTitle(raw.title, raw.href, truncated),
      countText:
        raw.countText === null
          ? null
          : boundText(raw.countText, COUNT_MAX_CHARS, "countText", truncated),
      loading: raw.loading === true,
      truncated,
    };
    this.logTruncations("count", truncated);
    return result;
  }

  private async readRowsInSession(
    session: LeasedTabCdpSession,
    bounds: { maxRows: number; maxRowChars: number; maxTotalChars: number },
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<DiscoverRowsResult> {
    const raw = await evaluateFixed<RawRowsState>(
      session,
      buildDiscoverRowsScript(
        bounds.maxRows,
        bounds.maxRowChars,
        session.allowedHosts,
      ),
      timeoutMs,
      signal,
    );
    assertNotBlocked(raw);
    assertAllowedUrl(raw.href, session.allowedHosts);
    const truncated: TruncationRecord[] = [];
    const rows: string[] = [];
    let remaining = Math.min(bounds.maxTotalChars, MAX_TOTAL_CHARS);

    for (let index = 0; index < raw.rows.length; index += 1) {
      if (remaining <= 0) break;
      const item = raw.rows[index];
      if (typeof item.text !== "string") continue;
      if (typeof item.length === "number" && item.length > item.text.length) {
        truncated.push({
          field: `row[${String(index)}]`,
          originalLength: item.length,
          keptLength: item.text.length,
        });
      }
      const bounded = boundText(
        item.text,
        bounds.maxRowChars,
        `row[${String(index)}]`,
        truncated,
      );
      if (bounded.length <= remaining) {
        rows.push(bounded);
        remaining -= bounded.length;
        continue;
      }
      // Final partial row is only useful while it still carries some content.
      if (remaining >= MIN_PARTIAL_ROW_CHARS) {
        truncated.push({
          field: "totalChars",
          originalLength: bounded.length,
          keptLength: remaining,
        });
        rows.push(bounded.slice(0, remaining));
      } else {
        truncated.push({
          field: "totalChars",
          originalLength: bounded.length,
          keptLength: 0,
        });
      }
      remaining = 0;
    }

    const totalVisibleRows =
      typeof raw.totalVisibleRows === "number"
        ? raw.totalVisibleRows
        : raw.rows.length;
    if (totalVisibleRows > rows.length) {
      truncated.push({
        field: "rows",
        originalLength: totalVisibleRows,
        keptLength: rows.length,
      });
    }

    const result: DiscoverRowsResult = {
      url: sanitizeUrl(raw.href),
      title: sanitizeTabTitle(raw.title, raw.href, truncated),
      countText:
        raw.countText === null
          ? null
          : boundText(raw.countText, COUNT_MAX_CHARS, "countText", truncated),
      loading: raw.loading === true,
      totalVisibleRows,
      returnedRows: rows.length,
      rows,
      truncated,
    };
    this.logTruncations("rows", truncated);
    return result;
  }

  private async applyQuickRange(
    session: LeasedTabCdpSession,
    range: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const failed = new PluginCliError("Could not apply Discover time range", {
      code: "discover_range_apply_failed",
      hint: 'Try a Discover preset like "Last 15 minutes", "Last 1 hour", "Last 24 hours", or shorthand like "15m", "1h", "24h".',
    });
    // The toggle closes an already-open menu, so only click it when the popover
    // is not mounted: a menu left open by an earlier attempt must not be shut.
    const alreadyOpen = guardedFlag(
      await evaluateFixed<GuardedFlag>(
        session,
        buildRangePopoverScript(session.allowedHosts),
        timeoutMs,
        signal,
      ),
    );
    if (!alreadyOpen) {
      const opened = await evaluateFixed<ScriptFlag>(
        session,
        buildRangeOpenScript(session.allowedHosts),
        timeoutMs,
        signal,
      );
      assertNotBlocked(opened);
      if (opened.found !== true) throw failed;
    }
    // No popover after the poll means no click: the previous `|| document`
    // fallback could hit any button on the page.
    if (!(await this.awaitQuickMenu(session, signal))) throw failed;
    const preset = await evaluateFixed<ScriptFlag>(
      session,
      buildPresetClickScript(range, session.allowedHosts),
      timeoutMs,
      signal,
    );
    assertNotBlocked(preset);
    if (preset.clicked === true) return;

    const shorthand = /^(\d+)\s*(s|m|h|d|w)$/i.exec(range.trim());
    if (shorthand !== null) {
      const filled = await evaluateFixed<ScriptFlag>(
        session,
        buildQuickSelectScript(
          shorthand[1],
          shorthand[2].toLowerCase(),
          session.allowedHosts,
        ),
        timeoutMs,
        signal,
      );
      assertNotBlocked(filled);
      if (filled.ok === true) return;
    }
    throw failed;
  }

  private async awaitQuickMenu(
    session: LeasedTabCdpSession,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const deadline = Date.now() + QUICK_MENU_DEADLINE_MS;
    while (Date.now() < deadline) {
      const open = guardedFlag(
        await evaluateFixed<GuardedFlag>(
          session,
          buildRangePopoverScript(session.allowedHosts),
          QUICK_MENU_DEADLINE_MS,
          signal,
        ),
      );
      if (open) return true;
      if (remainingBudgetMs(session) <= QUICK_MENU_POLL_MS) return false;
      await sleepWithSignal(QUICK_MENU_POLL_MS, signal, this.timerRegistry);
    }
    return false;
  }

  private async applyAbsoluteRange(
    session: LeasedTabCdpSession,
    from: string,
    to: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const opened = await evaluateFixed<ScriptFlag>(
      session,
      buildAbsoluteOpenScript(session.allowedHosts),
      timeoutMs,
      signal,
    );
    assertNotBlocked(opened);
    const failed = new PluginCliError("Could not apply absolute time range", {
      code: "discover_range_apply_failed",
      hint: "Open the SuperDatePicker manually and retry, or use --range.",
    });
    if (opened.found !== true) throw failed;

    // The popover mounts asynchronously; poll briefly before failing.
    const inputsDeadline = Date.now() + ABSOLUTE_INPUTS_DEADLINE_MS;
    while (Date.now() < inputsDeadline) {
      const ready = guardedFlag(
        await evaluateFixed<GuardedFlag>(
          session,
          buildAbsoluteInputsScript(session.allowedHosts),
          timeoutMs,
          signal,
        ),
      );
      if (ready) break;
      if (remainingBudgetMs(session) <= SETTLE_POLL_MS) break;
      await sleepWithSignal(SETTLE_POLL_MS, signal, this.timerRegistry);
    }

    const pairs: [number, string][] = [
      [0, from],
      [1, to],
    ];
    for (const [index, value] of pairs) {
      const focused = await evaluateFixed<ScriptFlag>(
        session,
        buildAbsoluteFocusScript(index, session.allowedHosts),
        timeoutMs,
        signal,
      );
      assertNotBlocked(focused);
      if (focused.found !== true) throw failed;
      await this.pressBackspace(session, signal);
      await this.insertText(session, value, timeoutMs, signal);
    }
    const applied = await evaluateFixed<ScriptFlag>(
      session,
      buildAbsoluteApplyScript(session.allowedHosts),
      timeoutMs,
      signal,
    );
    assertNotBlocked(applied);
    if (applied.clicked !== true) {
      await this.pressEnter(session, signal);
    }
  }

  private async applyKql(
    session: LeasedTabCdpSession,
    kql: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const focused = await evaluateFixed<ScriptFlag>(
      session,
      buildKqlFocusScript(session.allowedHosts),
      timeoutMs,
      signal,
    );
    assertNotBlocked(focused);
    if (focused.found !== true) {
      throw new PluginCliError("Discover KQL input not found", {
        code: "discover_kql_input_not_found",
        hint: "Open Discover in the leased tab and retry.",
      });
    }
    await this.pressBackspace(session, signal);
    if (kql !== "") {
      await this.insertText(session, kql, timeoutMs, signal);
    }
    const submitted = await evaluateFixed<ScriptFlag>(
      session,
      buildKqlSubmitScript(session.allowedHosts),
      timeoutMs,
      signal,
    );
    assertNotBlocked(submitted);
    if (submitted.clicked !== true) {
      await this.pressEnter(session, signal);
    }
  }

  /** Re-checks the live URL right before a keystroke can reach the page. */
  private async assertLiveOrigin(
    session: LeasedTabCdpSession,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const live = await evaluateFixed<RawPageState>(
      session,
      buildPageStateScript(session.allowedHosts),
      timeoutMs,
      signal,
    );
    assertNotBlocked(live);
    assertAllowedUrl(live.href, session.allowedHosts);
  }

  private async insertText(
    session: LeasedTabCdpSession,
    text: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.assertLiveOrigin(
      session,
      Math.min(timeoutMs, LIVE_CHECK_TIMEOUT_MS),
      signal,
    );
    const budget = callBudgetMs(session, timeoutMs);
    await session.client.send(
      "Input.insertText",
      { text },
      { sessionId: session.sessionId, timeoutMs: budget, signal },
    );
  }

  private async pressBackspace(
    session: LeasedTabCdpSession,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.pressKey(session, "Backspace", 8, signal);
  }

  private async pressEnter(
    session: LeasedTabCdpSession,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.pressKey(session, "Enter", 13, signal);
  }

  private async pressKey(
    session: LeasedTabCdpSession,
    key: "Backspace" | "Enter",
    virtualKeyCode: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.assertLiveOrigin(session, LIVE_CHECK_TIMEOUT_MS, signal);
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      const budget = callBudgetMs(session, KEY_EVENT_TIMEOUT_MS);
      await session.client.send(
        "Input.dispatchKeyEvent",
        { type, key, code: key, windowsVirtualKeyCode: virtualKeyCode },
        { sessionId: session.sessionId, timeoutMs: budget, signal },
      );
    }
  }

  /**
   * Waits for Discover's late-rendered spinner to clear: the first clear read
   * ends the wait, and ~2s of the session budget is always reserved so the
   * final `readRowsInSession` after the wait still has room to run. The wait
   * deadline starts before the initial sleep and the sleep itself is capped by
   * the remaining budget, so a tight `--timeout` cannot be slept through.
   */
  private async awaitSettled(
    session: LeasedTabCdpSession,
    waitMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const deadline = Date.now() + waitMs;
    const remaining = remainingBudgetMs(session);
    if (remaining <= SETTLE_RESERVED_MS) return;
    const initialMs = Math.min(SETTLE_INITIAL_MS, remaining - SETTLE_RESERVED_MS);
    if (initialMs > 0) {
      await sleepWithSignal(initialMs, signal, this.timerRegistry);
    }
    while (Date.now() < deadline) {
      if (signal?.aborted === true) return;
      if (remainingBudgetMs(session) <= SETTLE_RESERVED_MS) return;
      const loading = guardedFlag(
        await evaluateFixed<GuardedFlag>(
          session,
          buildDiscoverLoadingScript(session.allowedHosts),
          SETTLE_CHECK_TIMEOUT_MS,
          signal,
        ),
      );
      if (!loading) return;
      await sleepWithSignal(SETTLE_POLL_MS, signal, this.timerRegistry);
    }
  }

  /** Counts and lengths only: never row text, never a query. */
  private logTruncations(
    operation: string,
    truncated: readonly TruncationRecord[],
  ): void {
    if (truncated.length === 0) return;
    const summary = truncated
      .map(
        (item) =>
          `${item.field}:${String(item.originalLength)}->${String(item.keptLength)}`,
      )
      .join(", ");
    this.bb.log.info(
      `discover read truncated (${operation}) ${summary.slice(
        0,
        LOG_SUMMARY_MAX_CHARS,
      )}`,
    );
  }
}
