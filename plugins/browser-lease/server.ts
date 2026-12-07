// bb-plugin-browser-lease — keep one authenticated BB desktop browser tab
// under a durable control lease.
//
// Why: `bb browser-automation` opens a short-lived session that dies after Take
// over and after ~30 minutes. This plugin holds the lease itself, through
// bb.sdk.experimental_desktopBrowsers, and re-acquires it before it expires, so
// a tab the user signed into once (SSO cookies live in the BB profile) stays
// usable across turns and threads.
//
// Reading the tab goes through `src/kibana.ts`: fixed, purpose-built Discover
// operations over a raw CDP session the plugin opens itself. Arbitrary page
// JavaScript is never exposed, because the tab carries live SSO cookies.
//
// Security: never store, request, log or return usernames, passwords, cookies,
// tokens, MFA codes, wsEndpoints, or URL query strings and fragments. Only ids,
// titles, sanitized URLs (origin + pathname) and timestamps.
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CdpConnectionRegistry } from "./src/cdp";
import { buildCli } from "./src/cli";
import { KibanaReaderService } from "./src/kibana";
import { LeaseService, TerminalLeaseError, sanitizeError } from "./src/lease";
import { registerRpc } from "./src/rpc";
import {
  createTimerRegistry,
  sleepAbortable,
  type TimerRegistry,
} from "./src/timers";
import {
  renewalLeadMs,
  type ExpectedLeaseIdentity,
  type SettingsValues,
} from "./src/types";

const MIN_SLEEP_MS = 5_000;
const MAX_SLEEP_MS = 60_000;
const IDLE_SLEEP_MS = 30_000;
const BASE_BACKOFF_MS = 15_000;
const MAX_BACKOFF_MS = 300_000;

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

/** Exponential backoff shared by both failure paths in the renew loop. */
const backoffMs = (failures: number): number =>
  Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (failures - 1));

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    ttlMinutes: {
      type: "number",
      label: "Lease TTL (minutes)",
      description:
        "Requested lease duration for acquireControl. The server clamps to at most 30 minutes (1_800_000 ms), so a higher value is trimmed before the call and the renew loop keeps the lease alive.",
      default: 30,
      experimental_schema: z.number().int().min(1).max(1440),
    },
    renewBeforeSeconds: {
      type: "number",
      label: "Renew before expiry (seconds)",
      description:
        "Re-acquire this many seconds before expiresAt (capped at 50% of granted TTL).",
      default: 120,
      experimental_schema: z.number().int().min(10).max(3600),
    },
    allowedHosts: {
      type: "string",
      label: "Allowed URL hosts",
      description:
        "Comma- or whitespace-separated HTTPS hostnames permitted for attach, reveal, renew and every CDP read. Empty means nothing is permitted: set your own host before attaching.",
      default: "",
      experimental_multiline: true,
      experimental_schema: z.string().max(4096),
    },
  });

  const readSettings = async (): Promise<SettingsValues> => {
    const values = await settings.get();
    return {
      ttlMinutes: values.ttlMinutes,
      renewBeforeSeconds: values.renewBeforeSeconds,
      allowedHosts: values.allowedHosts,
    };
  };

  const registry: TimerRegistry = createTimerRegistry();
  const cdpRegistry = new CdpConnectionRegistry();

  /** Aborts only the current sleep, never the service signal. */
  let wakeRequested = false;
  const wakeRenewLoop = (): void => {
    wakeRequested = true;
    for (const controller of registry.wakeControllers) controller.abort();
    registry.wakeControllers.clear();
  };

  const leaseService = new LeaseService({
    bb,
    readSettings,
    wakeRenewLoop,
    // Published on every committed KV mutation of the lease record, so an open
    // panel refetches instead of waiting for its fallback poll.
    onStateChange: (reason) => {
      bb.realtime.publish("lease-changed", { reason, at: Date.now() });
    },
  });

  const kibanaReader = new KibanaReaderService({
    bb,
    leaseService,
    readSettings,
    timerRegistry: registry,
    cdpRegistry,
  });

  settings.onChange(() => {
    wakeRenewLoop();
    bb.realtime.publish("hosts-changed", { at: Date.now() });
  });

  bb.background.service("lease-renew", {
    async start(signal) {
      let consecutiveFailures = 0;
      /** Identity of the lease the failure count belongs to. */
      let failureKey: string | null = null;
      /** Deterministic failure: retried only after an attach or a settings change. */
      let stoppedOn: string | null = null;
      const identityKey = (target: {
        tabId: string;
        leaseThreadId: string;
        acquiredAt: number;
      }): string =>
        `${target.tabId}\u0000${target.leaseThreadId}\u0000${String(target.acquiredAt)}`;

      // Both signals guard the loop: `sleepAbortable` also settles on disposal,
      // so checking only the service signal could spin once `disposeAll()` ran.
      while (!signal.aborted && !registry.disposeController.signal.aborted) {
        const wokenExternally = wakeRequested;
        wakeRequested = false;
        // A wake means new input (settings, attach, release): a parked
        // deterministic failure deserves exactly one fresh attempt.
        if (wokenExternally) stoppedOn = null;
        let waitMs = IDLE_SLEEP_MS;
        try {
          const currentSettings = await readSettings();
          const target = await leaseService.readTarget();

          if (target === null) {
            // Nothing stored: no failure history applies to the next lease.
            consecutiveFailures = 0;
            failureKey = null;
            stoppedOn = null;
          } else {
            const key = identityKey(target);
            if (failureKey !== key) {
              consecutiveFailures = 0;
              failureKey = key;
            }
            if (stoppedOn === key) {
              // A permanent failure stays parked until `attach` or a settings
              // change gives the loop something new to act on.
              waitMs = IDLE_SLEEP_MS;
            } else {
              // A server ceiling below renewBeforeSeconds must not become a
              // tight renewal loop: one shared helper caps the lead time at
              // half the granted TTL.
              const dueAt =
                target.expiresAt -
                renewalLeadMs(
                  target.grantedTtlMs,
                  currentSettings.renewBeforeSeconds,
                );

              if (Date.now() >= dueAt) {
                const expected: ExpectedLeaseIdentity = {
                  tabId: target.tabId,
                  leaseThreadId: target.leaseThreadId,
                  leaseId: target.leaseId,
                  acquiredAt: target.acquiredAt,
                };
                try {
                  const renewed = await leaseService.renewOnce(
                    signal,
                    expected,
                  );
                  consecutiveFailures = 0;
                  if (renewed === null) {
                    // The target changed under us (a fresh attach) or the
                    // renewal was skipped: re-evaluate now, not in 30s.
                    waitMs = MIN_SLEEP_MS;
                  } else {
                    const nextLeadMs = renewalLeadMs(
                      renewed.grantedTtlMs,
                      currentSettings.renewBeforeSeconds,
                    );
                    waitMs = clamp(
                      renewed.expiresAt - nextLeadMs - Date.now(),
                      MIN_SLEEP_MS,
                      MAX_SLEEP_MS,
                    );
                    bb.log.info(
                      `renewed lease for tab ${renewed.tabId} (granted ${Math.round(renewed.grantedTtlMs / 1000)}s)`,
                    );
                  }
                } catch (error) {
                  // Disposal aborts the in-flight renewal too: that is not a
                  // failure worth warning about.
                  if (
                    signal.aborted ||
                    registry.disposeController.signal.aborted
                  ) {
                    break;
                  }
                  consecutiveFailures += 1;
                  const info = sanitizeError(error);
                  if (error instanceof TerminalLeaseError) {
                    // Closed tab / gone instance / off-allowlist: retrying the
                    // same target every 5 minutes can never succeed.
                    stoppedOn = key;
                    waitMs = IDLE_SLEEP_MS;
                    bb.log.warn(
                      `renew stopped for tab ${target.tabId} (${info.code ?? "terminal"}): ${info.message}`,
                    );
                  } else {
                    bb.log.warn(
                      `renew failed (attempt ${consecutiveFailures}): ${info.message}`,
                    );
                    waitMs = backoffMs(consecutiveFailures);
                  }
                }
              } else {
                waitMs = clamp(dueAt - Date.now(), MIN_SLEEP_MS, MAX_SLEEP_MS);
              }
            }
          }
        } catch (error) {
          // A transient KV/settings failure must not crash the service and
          // churn BB's restart backoff.
          if (signal.aborted || registry.disposeController.signal.aborted) break;
          consecutiveFailures += 1;
          bb.log.warn(`renew loop error: ${sanitizeError(error).message}`);
          waitMs = backoffMs(consecutiveFailures);
        }

        if (signal.aborted || registry.disposeController.signal.aborted) break;
        // A wake that arrived while this iteration was working is honoured
        // immediately: dropping it would park a fresh 1m lease for 30-300s.
        if (wakeRequested) continue;
        const wakeController = new AbortController();
        registry.wakeControllers.add(wakeController);
        await sleepAbortable(waitMs, signal, wakeController, registry);
        registry.wakeControllers.delete(wakeController);
      }
    },
  });

  bb.cli.register(buildCli(leaseService, kibanaReader, readSettings));

  registerRpc(bb, { leaseService, kibanaReader, settings, readSettings });

  bb.onDispose(() => {
    cdpRegistry.disposeAll();
    registry.disposeAll();
    bb.log.info("disposed");
  });
}
