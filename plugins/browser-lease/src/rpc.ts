/**
 * The panel's data plane: thin adapters over the audited backend services.
 *
 * Nothing here re-implements a rule. Every allowlist decision comes from
 * `validateAllowedHostsInput`, every query bound from the reader's own
 * constants, and every lease transition from `LeaseService`. The output
 * schemas exist to prove the boundary: they drop ids the panel has no use for
 * (`leaseId`, `hostId`, `instanceId`, `generation`) and turn absent fields
 * into explicit `null`, because BB's strict JSON serialization rejects
 * `undefined`.
 */
import {
  PluginCliError,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ALLOWED_HOSTS_MAX_CHARS,
  parseAllowedHosts,
  sanitizeUrl,
  validateAllowedHostsInput,
} from "./allowlist";
import { CDP_TIMEOUT_BOUNDS } from "./cdp";
import {
  DISCOVER_BOUNDS,
  DISCOVER_INPUT_BOUNDS,
  DISCOVER_WAIT_BOUNDS,
  QUERY_DEFAULT_TIMEOUT_MS,
  type KibanaReaderService,
} from "./kibana";
import { sanitizeError, type LeaseService } from "./lease";
import type { SettingsValues } from "./types";

const leaseErrorSchema = z
  .object({
    at: z.number(),
    code: z.string().nullable(),
    message: z.string(),
  })
  .strict();

const truncationSchema = z
  .object({
    field: z.string(),
    originalLength: z.number().int().min(0),
    keptLength: z.number().int().min(0),
  })
  .strict();

const hostListSchema = z
  .object({
    allowedHosts: z.string(),
    hosts: z.array(z.string()),
  })
  .strict();

const contentSchema = {
  url: z.string(),
  title: z.string(),
  countText: z.string().nullable(),
  loading: z.boolean(),
  totalVisibleRows: z.number().int().min(0),
  returnedRows: z.number().int().min(0),
  rows: z.array(z.string()),
  truncated: z.array(truncationSchema),
};

const rowBoundsSchema = {
  maxRows: z
    .number()
    .int()
    .min(DISCOVER_BOUNDS.minMaxRows)
    .max(DISCOVER_BOUNDS.maxMaxRows)
    .optional(),
  maxRowChars: z
    .number()
    .int()
    .min(DISCOVER_BOUNDS.minRowChars)
    .max(DISCOVER_BOUNDS.maxRowChars)
    .optional(),
  maxTotalChars: z
    .number()
    .int()
    .min(DISCOVER_BOUNDS.minTotalChars)
    .max(DISCOVER_BOUNDS.maxTotalChars)
    .optional(),
  timeoutMs: z
    .number()
    .int()
    .min(CDP_TIMEOUT_BOUNDS.minMs)
    .max(CDP_TIMEOUT_BOUNDS.maxMs)
    .optional(),
};

export const browserLeaseRpcContract = defineRpcContract({
  getStatus: {
    input: z.null(),
    output: z
      .object({
        state: z.enum(["none", "held", "expired"]),
        tabId: z.string().nullable(),
        title: z.string().nullable(),
        url: z.string().nullable(),
        leaseThreadId: z.string().nullable(),
        acquiredAt: z.number().nullable(),
        expiresAt: z.number().nullable(),
        requestedTtlMs: z.number().nullable(),
        grantedTtlMs: z.number().nullable(),
        clamped: z.boolean(),
        observedCeilingMs: z.number().nullable(),
        remainingMs: z.number(),
        lastRenewError: leaseErrorSchema.nullable(),
        serverNow: z.number(),
      })
      .strict(),
  },
  getHosts: {
    input: z.null(),
    output: hostListSchema,
  },
  setHosts: {
    input: z
      .object({ raw: z.string().max(ALLOWED_HOSTS_MAX_CHARS) })
      .strict(),
    output: hostListSchema,
  },
  reveal: {
    input: z.null(),
    output: z
      .object({ tabId: z.string(), leaseThreadId: z.string() })
      .strict(),
  },
  release: {
    input: z.object({ force: z.boolean().optional() }).strict(),
    output: z
      .object({
        released: z.boolean(),
        tabId: z.string().nullable(),
        forced: z.boolean(),
      })
      .strict(),
  },
  queryLogs: {
    input: z
      .object({
        kql: z.string().max(DISCOVER_INPUT_BOUNDS.maxKqlChars).optional(),
        range: z.string().max(DISCOVER_INPUT_BOUNDS.maxRangeChars).optional(),
        from: z.string().max(DISCOVER_INPUT_BOUNDS.maxTimeChars).optional(),
        to: z.string().max(DISCOVER_INPUT_BOUNDS.maxTimeChars).optional(),
        maxRows: rowBoundsSchema.maxRows,
        maxRowChars: rowBoundsSchema.maxRowChars,
        maxTotalChars: rowBoundsSchema.maxTotalChars,
        waitMs: z
          .number()
          .int()
          .min(DISCOVER_WAIT_BOUNDS.minMs)
          .max(DISCOVER_WAIT_BOUNDS.maxMs)
          .optional(),
        timeoutMs: rowBoundsSchema.timeoutMs,
      })
      .strict(),
    output: z
      .object({
        applied: z
          .object({ kql: z.boolean(), range: z.boolean() })
          .strict(),
        ...contentSchema,
      })
      .strict(),
  },
  readRows: {
    input: z.object(rowBoundsSchema).strict(),
    output: z.object(contentSchema).strict(),
  },
});

/** The exact contract type the frontend imports (type-only, erased). */
export type BrowserLeaseRpcContract = typeof browserLeaseRpcContract;

const NOT_FOUND_CODES = new Set([
  "no_lease",
  "tab_closed",
  "tab_not_found",
  "lease_not_found",
  "desktop_browser_not_found",
  "cdp_target_not_found",
  "discover_kql_input_not_found",
  "no_desktop_instance",
  "instance_unavailable",
]);

const FORBIDDEN_CODES = new Set([
  "host_not_allowed",
  "tab_not_allowed",
  "tab_forbidden",
  "insecure_url",
  "credentials_forbidden",
]);

const INVALID_CODES = new Set([
  "invalid_url",
  "invalid_query_input",
  "invalid_time_range",
  "missing_query_input",
  "desktop_browser_bad_request",
  "discover_range_apply_failed",
]);

/**
 * An expected backend refusal, translated so the panel gets a stable code and
 * a sanitized message instead of a 500 that also counts as a plugin crash.
 */
function toRpcRefusal(error: unknown): unknown {
  if (!(error instanceof PluginCliError)) return error;
  const code = NOT_FOUND_CODES.has(error.code)
    ? "not_found"
    : FORBIDDEN_CODES.has(error.code)
      ? "forbidden"
      : INVALID_CODES.has(error.code)
        ? "invalid"
        : "conflict";
  return new experimental_PluginRpcRefusal({
    code,
    message: sanitizeError(error).message,
    issues: [
      { path: ["code"], message: error.code },
      ...(error.hint === undefined
        ? []
        : [
            {
              path: ["hint"],
              message: sanitizeError(new Error(error.hint)).message,
            },
          ]),
    ],
  });
}

/**
 * A failed release is the state the panel exists to recover from, so it gets
 * one stable domain code instead of the transport-shaped code
 * `translateDesktopError` produces: a stranded lease usually fails with a 502,
 * a 409 or a 403, and `desktop_browser_error` would hide the escape hatch from
 * the panel. The message and the hint stay the backend's own sanitized text.
 */
function releaseRefusal(error: PluginCliError): unknown {
  return new experimental_PluginRpcRefusal({
    code: "conflict",
    message: sanitizeError(error).message,
    issues: [
      { path: ["code"], message: "lease_release_failed" },
      ...(error.hint === undefined
        ? []
        : [
            {
              path: ["hint"],
              message: sanitizeError(new Error(error.hint)).message,
            },
          ]),
    ],
  });
}

async function translated<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toRpcRefusal(error);
  }
}

export interface BrowserLeaseRpcDeps {
  leaseService: LeaseService;
  kibanaReader: KibanaReaderService;
  /** Only the write path the hosts editor needs; the CLI keeps its own. */
  settings: { experimental_set(values: { allowedHosts: string }): Promise<unknown> };
  readSettings: () => Promise<SettingsValues>;
}

export function registerRpc(bb: BbPluginApi, deps: BrowserLeaseRpcDeps): void {
  const { leaseService, kibanaReader, settings, readSettings } = deps;

  bb.rpc.register(browserLeaseRpcContract, {
    async getStatus() {
      // Zero network, zero CDP, no mutex: one KV read plus the server clock.
      const summary = await leaseService.status();
      return {
        state: summary.state,
        tabId: summary.tabId ?? null,
        // Re-sanitized even though the service already did: the panel renders
        // this string as the tab's address, so it must never carry a query.
        url: summary.url === undefined ? null : sanitizeUrl(summary.url),
        title: summary.title ?? null,
        leaseThreadId: summary.leaseThreadId ?? null,
        acquiredAt: summary.acquiredAt ?? null,
        expiresAt: summary.expiresAt ?? null,
        requestedTtlMs: summary.requestedTtlMs ?? null,
        grantedTtlMs: summary.grantedTtlMs ?? null,
        clamped: summary.clamped === true,
        observedCeilingMs: summary.observedCeilingMs ?? null,
        remainingMs: summary.remainingMs ?? 0,
        lastRenewError:
          summary.lastRenewError === undefined ||
          summary.lastRenewError === null
            ? null
            : {
                at: summary.lastRenewError.at,
                code: summary.lastRenewError.code,
                message: summary.lastRenewError.message,
              },
        serverNow: Date.now(),
      };
    },

    async getHosts() {
      const values = await readSettings();
      return {
        allowedHosts: values.allowedHosts,
        hosts: parseAllowedHosts(values.allowedHosts),
      };
    },

    async setHosts({ raw }) {
      const validated = validateAllowedHostsInput(raw);
      if (!validated.ok) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: validated.message,
          issues: [
            { path: ["code"], message: "invalid_hosts" },
            ...validated.invalidEntries.map((host) => ({
              path: ["raw"],
              message: host,
            })),
          ],
        });
      }
      await settings.experimental_set({ allowedHosts: validated.normalized });
      return { allowedHosts: validated.normalized, hosts: validated.hosts };
    },

    async reveal(_input, context) {
      return await translated(() =>
        leaseService.reveal(context.experimental_signal),
      );
    },

    async release({ force }, context) {
      try {
        const report = await leaseService.release(context.experimental_signal, {
          force: force === true,
        });
        return {
          released: report.released,
          tabId: report.tabId ?? null,
          forced: report.forced === true,
        };
      } catch (error) {
        // Cancellation keeps its own code: nothing failed, the call went away.
        if (
          force !== true &&
          error instanceof PluginCliError &&
          error.code !== "aborted"
        ) {
          throw releaseRefusal(error);
        }
        throw toRpcRefusal(error);
      }
    },

    async queryLogs(input, context) {
      return await translated(() =>
        kibanaReader.queryDiscover({
          ...input,
          timeoutMs: input.timeoutMs ?? QUERY_DEFAULT_TIMEOUT_MS,
          signal: context.experimental_signal,
        }),
      );
    },

    async readRows(input, context) {
      return await translated(() =>
        kibanaReader.readDiscoverRows({
          ...input,
          timeoutMs: input.timeoutMs ?? CDP_TIMEOUT_BOUNDS.defaultMs,
          signal: context.experimental_signal,
        }),
      );
    },
  });
}
