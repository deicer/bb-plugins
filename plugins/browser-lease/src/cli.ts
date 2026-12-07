/** `bb browser-lease` — every command parses via defineCli, --json included. */
import { PluginCliError, cliCommand, defineCli } from "@get-bb/plugin-sdk";
import type { PluginCliRegistration } from "@get-bb/plugin-sdk";
import type { KibanaReaderService } from "./kibana";
import { DISCOVER_BOUNDS, DISCOVER_WAIT_BOUNDS } from "./kibana";
import { CDP_TIMEOUT_BOUNDS } from "./cdp";
import type { LeaseService } from "./lease";
import {
  MAX_OUTPUT_CHARS,
  boundText,
} from "./allowlist";
import {
  DAY_MS,
  MAX_DATE_MS,
  MINUTE_MS,
  SKEW_TOLERANCE_MS,
  WEEK_MS,
  type DiscoverQueryResult,
  type DiscoverRowsResult,
  type PageStateResult,
  type SettingsValues,
  type TruncationRecord,
} from "./types";

/** Shared `timeout` option spec, so every CDP-backed command bounds it alike. */
const TIMEOUT_OPTION = {
  type: "duration",
  defaultUnit: "s",
  min: CDP_TIMEOUT_BOUNDS.minMs,
  max: CDP_TIMEOUT_BOUNDS.maxMs,
  default: CDP_TIMEOUT_BOUNDS.defaultMs,
  description: "Overall CDP budget (1s–30s)",
} as const;

/** Shared row-bound option specs for `rows` and `query`. */
const LIMIT_OPTION = {
  type: "integer",
  min: DISCOVER_BOUNDS.minMaxRows,
  max: DISCOVER_BOUNDS.maxMaxRows,
  default: DISCOVER_BOUNDS.defaultMaxRows,
  aliases: ["max-rows"],
  description: "Maximum rows to return (1–100)",
} as const;

const MAX_CHARS_OPTION = {
  type: "integer",
  min: DISCOVER_BOUNDS.minTotalChars,
  max: DISCOVER_BOUNDS.maxTotalChars,
  default: DISCOVER_BOUNDS.defaultTotalChars,
  description: "Total characters across all rows (200–4000)",
} as const;

const MAX_ROW_CHARS_OPTION = {
  type: "integer",
  min: DISCOVER_BOUNDS.minRowChars,
  max: DISCOVER_BOUNDS.maxRowChars,
  default: DISCOVER_BOUNDS.defaultRowChars,
  description: "Characters per row (50–1000)",
} as const;

/** `query` waits for Discover to settle, so it carries its own budget default. */
const QUERY_TIMEOUT_OPTION = {
  ...TIMEOUT_OPTION,
  default: 15_000,
} as const;

const WAIT_OPTION = {
  type: "duration",
  defaultUnit: "s",
  min: DISCOVER_WAIT_BOUNDS.minMs,
  max: DISCOVER_WAIT_BOUNDS.maxMs,
  default: DISCOVER_WAIT_BOUNDS.defaultMs,
  description: "How long to wait for Discover to settle (0.5s–20s)",
} as const;

const formatSeconds = (ms: number | undefined | null): string =>
  ms === undefined || ms === null ? "-" : `${Math.round(ms / 1000)}s`;

/** `grantedTtlMs: 0` is the stored "no lease in hand" marker, not 0 seconds. */
const formatGrantSeconds = (ms: number | undefined | null): string =>
  ms === undefined || ms === null || ms === 0 ? "-" : formatSeconds(ms);

/**
 * `expiresAt: 0` is the stored "no lease in hand" marker, not 1970. An
 * out-of-range ms (corrupted KV) is reported as unknown instead of throwing
 * `RangeError: Invalid time value` out of the CLI.
 */
const formatTimestamp = (ms: number | undefined | null): string => {
  if (ms === undefined || ms === null || ms <= 0 || ms > MAX_DATE_MS) {
    return "-";
  }
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString();
};

function requireThread(
  explicit: string | undefined,
  ctx: { threadId?: string },
): string {
  const threadId = explicit ?? ctx.threadId;
  if (threadId === undefined || threadId === "") {
    throw new PluginCliError("--thread is required outside a thread", {
      code: "thread_required",
      hint: "Use `bb thread list` to find the thread that owns the Browser tab.",
    });
  }
  return threadId;
}

/** Truncation summary for humans: field names and lengths only. */
function formatTruncations(truncated: readonly TruncationRecord[]): string {
  if (truncated.length === 0) return "";
  return truncated
    .map((item) => `${item.field}: ${item.originalLength}->${item.keptLength}`)
    .join(", ");
}

function formatPageState(state: PageStateResult): string {
  const lines = [
    `url:        ${state.url}`,
    `title:      ${state.title}`,
    `readyState: ${state.readyState}`,
  ];
  const truncated = formatTruncations(state.truncated);
  if (truncated !== "") lines.push(`truncated:  ${truncated}`);
  return lines.join("\n");
}

function formatRows(result: DiscoverRowsResult | DiscoverQueryResult): string {
  const lines: string[] = [];
  if ("applied" in result) {
    lines.push(
      `applied:    ${[
        result.applied.kql ? "kql" : "",
        result.applied.range ? "range" : "",
      ]
        .filter((part) => part !== "")
        .join(", ")}`,
    );
  }
  lines.push(
    `url:        ${result.url}`,
    `title:      ${result.title}`,
    `hits:       ${result.countText ?? "unknown"}`,
    `loading:    ${String(result.loading)}`,
    `rows:       ${String(result.returnedRows)} of ${String(result.totalVisibleRows)} visible`,
  );
  const truncated = formatTruncations(result.truncated);
  if (truncated !== "") lines.push(`truncated:  ${truncated}`);
  lines.push("", ...result.rows.map((row) => `- ${row}`));
  const text = lines.join("\n");
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const bounded = boundText(text, MAX_OUTPUT_CHARS, "output");
  return `${bounded}\n[output truncated to ${String(MAX_OUTPUT_CHARS)} chars]`;
}

export function buildCli(
  leaseService: LeaseService,
  kibanaReader: KibanaReaderService,
  readSettings: () => Promise<SettingsValues>,
): PluginCliRegistration {
  return defineCli({
    name: "browser-lease",
    summary:
      "Hold a durable control lease on an authenticated BB desktop browser tab",
    description:
      "Keeps one already-signed-in BB Desktop browser tab under a control lease that the plugin renews in the background, so it survives turns, threads and automation-session death. Reads that tab through fixed Discover operations. Never stores credentials, cookies, tokens, or URL query strings.",
    commands: {
      instances: cliCommand({
        summary: "List connected BB desktop browser instances",
        options: {
          host: {
            type: "string",
            description:
              "Host id running BB Desktop; omit to use this thread's host",
          },
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input, ctx) {
          const hostId = await leaseService.resolveHostId(
            input.options.host,
            ctx,
          );
          const instances = await leaseService.listInstances(hostId);
          const text =
            instances.length === 0
              ? "No connected instances."
              : instances
                  .map(
                    (item) =>
                      `${item.instanceId}  ${item.label}  gen=${item.generation}`,
                  )
                  .join("\n");
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, hostId, instances })
              : text,
          };
        },
      }),

      tabs: cliCommand({
        summary: "List tabs of a desktop instance, with sanitized URLs",
        options: {
          host: {
            type: "string",
            description: "Host id running BB Desktop; defaults to this thread's host",
          },
          instance: {
            type: "string",
            description: "Desktop instance id; defaults to the first connected one",
          },
          thread: {
            type: "string",
            description:
              "Thread id that owns the tabs; defaults to this thread's id",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const hostId = await leaseService.resolveHostId(
            input.options.host,
            ctx,
          );
          const instance = await leaseService.resolveInstance(
            hostId,
            input.options.instance,
          );
          const threadId = requireThread(input.options.thread, ctx);
          const tabs = await leaseService.listTabs({
            hostId,
            instanceId: instance.instanceId,
            generation: instance.generation,
            threadId,
          });
          const text =
            tabs.length === 0
              ? "No tabs."
              : tabs
                  .map(
                    (tab) =>
                      `${tab.tabId}  ${tab.control === null ? "free" : "leased"}  ${tab.title}  ${tab.url}`,
                  )
                  .join("\n");
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({
                  ok: true,
                  hostId,
                  instanceId: instance.instanceId,
                  generation: instance.generation,
                  threadId,
                  tabs,
                })
              : text,
          };
        },
      }),

      attach: cliCommand({
        summary: "Take a durable lease on an existing tab",
        options: {
          tab: {
            type: "string",
            required: true,
            description: "Tab id to lease; see `tabs`",
          },
          host: {
            type: "string",
            description: "Host id running BB Desktop; defaults to this thread's host",
          },
          instance: {
            type: "string",
            description: "Desktop instance id; defaults to the first connected one",
          },
          thread: {
            type: "string",
            description:
              "Thread id that owns the tab; defaults to this thread's id",
          },
          ttl: {
            type: "duration",
            defaultUnit: "m",
            min: MINUTE_MS,
            max: DAY_MS,
            description:
              "Requested lease TTL (1m–1d); defaults to the ttlMinutes setting",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const hostId = await leaseService.resolveHostId(
            input.options.host,
            ctx,
          );
          const threadId = requireThread(input.options.thread, ctx);
          const { ttlMinutes } = await readSettings();
          const lease = await leaseService.attach(
            {
              hostId,
              instanceId: input.options.instance,
              threadId,
              tabId: input.options.tab,
              ttlMs: input.options.ttl ?? ttlMinutes * MINUTE_MS,
            },
            ctx.signal,
          );
          const text = `Leased tab ${String(lease.tabId)} until ${formatTimestamp(lease.expiresAt)} (granted ${formatSeconds(lease.grantedTtlMs)}, requested ${formatSeconds(lease.requestedTtlMs)})`;
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, lease })
              : text,
          };
        },
      }),

      status: cliCommand({
        summary: "Show the stored lease without calling the server",
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const lease = await leaseService.status();
          const text =
            lease.state === "none"
              ? "No lease stored."
              : [
                  `state:      ${lease.state}`,
                  `tab:        ${String(lease.tabId)}  ${lease.title ?? ""}`.trimEnd(),
                  `url:        ${String(lease.url)}`,
                  `thread:     ${String(lease.leaseThreadId)}`,
                  `lease:      ${lease.leaseId === undefined || lease.leaseId === "" ? "-" : lease.leaseId}`,
                  `expires:    ${formatTimestamp(lease.expiresAt)}`,
                  `remaining:  ${formatSeconds(lease.remainingMs)}`,
                  `granted:    ${formatGrantSeconds(lease.grantedTtlMs)} (requested ${formatSeconds(lease.requestedTtlMs)}, clamped ${String(lease.clamped)})`,
                  `ceiling:    ${formatSeconds(lease.observedCeilingMs)}`,
                  `last error: ${lease.lastRenewError === null || lease.lastRenewError === undefined ? "-" : lease.lastRenewError.code === null ? lease.lastRenewError.message : `${lease.lastRenewError.code} ${lease.lastRenewError.message}`}`,
                ].join("\n");
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, lease })
              : text,
          };
        },
      }),

      reveal: cliCommand({
        summary:
          "Surface the leased tab in BB Desktop, from any thread",
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const { tabId, leaseThreadId } = await leaseService.reveal(
            ctx.signal,
          );
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, tabId, leaseThreadId })
              : `Revealed tab ${tabId} (owned by thread ${leaseThreadId}).`,
          };
        },
      }),

      release: cliCommand({
        summary: "Release the lease and clear the stored target",
        options: {
          force: {
            type: "boolean",
            description:
              "Drop the local record even if the server refuses the release (stranded lease after a BB Desktop restart)",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const result = await leaseService.release(ctx.signal, {
            force: input.options.force,
          });
          const text = result.released
            ? `Released tab ${String(result.tabId)}${result.forced === true ? " (local record dropped; the server refused the release)" : ""}.`
            : "Nothing to release.";
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({
                  ok: true,
                  released: result.released,
                  ...(result.forced === true ? { forced: true } : {}),
                  ...(result.tabId === undefined ? {} : { tabId: result.tabId }),
                })
              : text,
          };
        },
      }),

      ceiling: cliCommand({
        summary: "Measure the real ttlMs ceiling the server grants",
        description:
          "Probes a temporary hidden tab, so a stored lease is never released or disturbed. Works with or without a lease.",
        aliases: ["ttl-ceiling", "probe-ttl"],
        options: {
          host: {
            type: "string",
            description: "Host id running BB Desktop; defaults to this thread's host",
          },
          instance: {
            type: "string",
            description: "Desktop instance id; defaults to the first connected one",
          },
          thread: {
            type: "string",
            description:
              "Thread id used for the probe tab; defaults to this thread's id",
          },
          request: {
            type: "duration",
            defaultUnit: "m",
            min: MINUTE_MS,
            max: WEEK_MS,
            description:
              "TTL probed against the server (1m–7d); defaults to 24h",
          },
          cached: {
            type: "boolean",
            description: "Report the stored ceiling without a network call",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          if (input.options.cached) {
            const report = await leaseService.ceilingReport();
            // `expiresAt` is `0` for "no lease in hand" and a past epoch ms for
            // an expired one: it is never null.
            const expired =
              report.expiresAt === undefined || report.expiresAt <= Date.now();
            const text = [
              `lease:      ${report.hasLease ? (expired ? "stored (expired)" : "stored") : "none"}`,
              `requested:  ${report.probeRequestedTtlMs === null ? "-" : `${formatSeconds(report.probeRequestedTtlMs)} (probe)`}`,
              `ceiling:    ${formatSeconds(report.observedCeilingMs)}${report.observedCeilingMs === null ? " (never probed)" : ""}`,
              `clamped:    ${String(report.clamped)}`,
              `observed:   ${formatTimestamp(report.observedAt)}`,
              ...(report.hasLease
                ? [
                    `granted:    ${formatGrantSeconds(report.grantedTtlMs)} (lease requested ${formatSeconds(report.requestedTtlMs)})`,
                    `expires:    ${formatTimestamp(report.expiresAt)}`,
                  ]
                : []),
            ].join("\n");
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ ok: true, mode: "cached", ...report })
                : text,
            };
          }

          const probeTtlMs = input.options.request ?? DAY_MS;
          const stored = await leaseService.readTarget();
          const explicitScope =
            input.options.host !== undefined ||
            input.options.instance !== undefined ||
            input.options.thread !== undefined;
          let hostId: string;
          let instanceId: string | undefined;
          let threadId: string;
          if (!explicitScope && stored !== null) {
            hostId = stored.hostId;
            instanceId = stored.instanceId;
            threadId = stored.leaseThreadId;
          } else {
            hostId = await leaseService.resolveHostId(input.options.host, ctx);
            instanceId = input.options.instance;
            threadId = requireThread(input.options.thread, ctx);
          }

          const report = await leaseService.probeCeiling(
            {
              probeTtlMs,
              hostId,
              instance: instanceId,
              threadId,
            },
            ctx.signal,
          );
          const text = [
            `probed:     ${formatSeconds(report.probeRequestedTtlMs)}`,
            `ceiling:    ${formatSeconds(report.observedCeilingMs)}`,
            `clamped:    ${String(report.clamped)} (tolerance ${Math.round(SKEW_TOLERANCE_MS / 1000)}s)`,
            `lease:      ${report.hasLease ? (report.expiresAt === null ? "stored (no active lease)" : `stored, active ${formatSeconds(report.activeGrantedTtlMs)} until ${formatTimestamp(report.expiresAt)}`) : "none"}`,
          ].join("\n");
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, mode: "probe", ...report })
              : text,
          };
        },
      }),

      state: cliCommand({
        summary: "Read the leased tab's URL, title and readyState",
        aliases: ["page", "page-state"],
        options: {
          timeout: TIMEOUT_OPTION,
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const state = await kibanaReader.readPageState({
            timeoutMs: input.options.timeout,
            signal: ctx.signal,
          });
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, ...state })
              : formatPageState(state),
          };
        },
      }),

      count: cliCommand({
        summary: "Read the Discover hit count of the leased tab",
        aliases: ["hits", "discover-count"],
        options: {
          timeout: TIMEOUT_OPTION,
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const count = await kibanaReader.readDiscoverCount({
            timeoutMs: input.options.timeout,
            signal: ctx.signal,
          });
          const truncated = formatTruncations(count.truncated);
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, ...count })
              : [
                  `url:     ${count.url}`,
                  `title:   ${count.title}`,
                  `hits:    ${count.countText ?? "unknown"}`,
                  `loading: ${String(count.loading)}`,
                  ...(truncated === "" ? [] : [`truncated: ${truncated}`]),
                ].join("\n"),
          };
        },
      }),

      rows: cliCommand({
        summary: "Read bounded visible Discover rows from the leased tab",
        aliases: ["logs", "read"],
        options: {
          limit: LIMIT_OPTION,
          "max-chars": MAX_CHARS_OPTION,
          "max-row-chars": MAX_ROW_CHARS_OPTION,
          timeout: TIMEOUT_OPTION,
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const result = await kibanaReader.readDiscoverRows({
            maxRows: input.options.limit,
            maxTotalChars: input.options["max-chars"],
            maxRowChars: input.options["max-row-chars"],
            timeoutMs: input.options.timeout,
            signal: ctx.signal,
          });
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, ...result })
              : formatRows(result),
          };
        },
      }),

      query: cliCommand({
        summary: "Apply a KQL query and/or time range, then read the result",
        aliases: ["discover-query", "search"],
        options: {
          kql: {
            type: "string",
            aliases: ["q"],
            description: "KQL query text to type into the Discover bar",
          },
          range: {
            type: "string",
            aliases: ["time", "time-range"],
            description:
              'Discover preset ("Last 15 minutes") or shorthand ("15m", "1h", "24h")',
          },
          from: {
            type: "string",
            description: "Absolute range start, in Discover's own date format",
          },
          to: {
            type: "string",
            description: "Absolute range end, in Discover's own date format",
          },
          wait: WAIT_OPTION,
          limit: LIMIT_OPTION,
          "max-chars": MAX_CHARS_OPTION,
          "max-row-chars": MAX_ROW_CHARS_OPTION,
          timeout: QUERY_TIMEOUT_OPTION,
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        constraints: [
          { kind: "requires", option: "from", needs: ["to"] },
          { kind: "requires", option: "to", needs: ["from"] },
          { kind: "at-least-one", options: ["kql", "range", "from"] },
          { kind: "at-most-one", options: ["range", "from"] },
        ],
        async run(input, ctx) {
          const result = await kibanaReader.queryDiscover({
            kql: input.options.kql,
            range: input.options.range,
            from: input.options.from,
            to: input.options.to,
            waitMs: input.options.wait,
            maxRows: input.options.limit,
            maxTotalChars: input.options["max-chars"],
            maxRowChars: input.options["max-row-chars"],
            timeoutMs: input.options.timeout,
            signal: ctx.signal,
          });
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, ...result })
              : formatRows(result),
          };
        },
      }),
    },
  });
}
