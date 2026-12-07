/**
 * The panel body. It owns exactly three pieces of shared state — lease status,
 * the allowed-hosts list, and the realtime connection — and hands each section
 * what it renders. No business rule is implemented here: hosts validation,
 * lease transitions and log bounding all live behind the RPC boundary.
 *
 * Refresh strategy, in order of preference:
 *  1. `lease-changed` / `hosts-changed` realtime signals published by the
 *     backend right after the mutation they describe.
 *  2. A reconnect reconcile, because signals are ephemeral and are not
 *     replayed for a client that was away.
 *  3. A 15 s fallback poll: `getStatus` is one KV read with no network.
 *  4. A 1 s local countdown anchored to the server clock, so the badge expires
 *     on screen at the same moment the backend would say so.
 * Every timer and every read pauses while the tab is not visible.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_useTabVisible,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { BrowserLeaseRpcContract } from "../rpc";
import { LeaseStatusSection } from "./LeaseStatusSection";
import { HostsEditorSection } from "./HostsEditorSection";
import { LogViewerSection } from "./LogViewerSection";
import { parseRpcError } from "./rpc-errors";
import type {
  HostsPayload,
  LeaseState,
  LeaseStatusPayload,
} from "./types";

const STATUS_POLL_MS = 15_000;
const COUNTDOWN_TICK_MS = 1_000;

interface StatusState {
  data: LeaseStatusPayload | null;
  isLoading: boolean;
  error: string | null;
  /** `serverNow - Date.now()` at the moment of the last read. */
  clockOffsetMs: number;
}

interface HostsState {
  data: HostsPayload | null;
  isLoading: boolean;
  error: string | null;
}

export function BrowserLeasePanel() {
  const rpc = useRpc<BrowserLeaseRpcContract>();
  const isVisible = experimental_useTabVisible();
  const connection = useRealtimeConnectionState();

  const [status, setStatus] = useState<StatusState>({
    data: null,
    isLoading: true,
    error: null,
    clockOffsetMs: 0,
  });
  const [hosts, setHosts] = useState<HostsState>({
    data: null,
    isLoading: true,
    error: null,
  });
  const [now, setNow] = useState(() => Date.now());

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Guards the single "the clock ran out, ask the server once" refetch. */
  const expiredRefreshFor = useRef<number | null>(null);

  // Monotonic request ids: a slow earlier read must never overwrite the answer
  // of a newer one, whatever order the responses arrive in.
  const statusRequestSeq = useRef(0);
  const hostsRequestSeq = useRef(0);

  const refreshStatus = useCallback(async () => {
    const seq = statusRequestSeq.current + 1;
    statusRequestSeq.current = seq;
    try {
      const data = await rpc.call("getStatus");
      if (!mounted.current || seq !== statusRequestSeq.current) return;
      // The offset is recomputed per read, so the countdown tracks the
      // server's clock instead of two machines' accumulated timer drift.
      setStatus({
        data,
        isLoading: false,
        error: null,
        clockOffsetMs: data.serverNow - Date.now(),
      });
      setNow(Date.now());
    } catch (error) {
      if (!mounted.current || seq !== statusRequestSeq.current) return;
      setStatus((previous) => ({
        ...previous,
        isLoading: false,
        error: parseRpcError(error).message,
      }));
    }
  }, [rpc]);

  const refreshHosts = useCallback(async () => {
    const seq = hostsRequestSeq.current + 1;
    hostsRequestSeq.current = seq;
    try {
      const data = await rpc.call("getHosts");
      if (!mounted.current || seq !== hostsRequestSeq.current) return;
      setHosts({ data, isLoading: false, error: null });
    } catch (error) {
      if (!mounted.current || seq !== hostsRequestSeq.current) return;
      setHosts((previous) => ({
        ...previous,
        isLoading: false,
        error: parseRpcError(error).message,
      }));
    }
  }, [rpc]);

  // First read on mount, and again on every hidden → visible transition: BB
  // keeps a closed panel's tab mounted, so mount alone is not enough. Nothing
  // is read while the tab is hidden.
  useEffect(() => {
    if (!isVisible) return;
    void refreshStatus();
    void refreshHosts();
  }, [isVisible, refreshHosts, refreshStatus]);

  // Fallback poll: catches a missed signal or a silent expiry.
  useEffect(() => {
    if (!isVisible) return;
    const timer = setInterval(() => void refreshStatus(), STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [isVisible, refreshStatus]);

  // Realtime pushes. The visibility gate reads a ref so the subscription does
  // not have to be re-registered on every hide/show.
  const isVisibleRef = useRef(isVisible);
  useEffect(() => {
    isVisibleRef.current = isVisible;
  }, [isVisible]);

  useRealtime("lease-changed", () => {
    if (isVisibleRef.current) void refreshStatus();
  });
  useRealtime("hosts-changed", () => {
    if (isVisibleRef.current) void refreshHosts();
  });

  // Signals are ephemeral: after a reconnect, reconcile what was missed. Only a
  // dependency-declared connection change qualifies, and only once this panel
  // has already seen a connected state — the mount/visible read below covers
  // the first one, and a hide→show of the tab is not a connection change, so it
  // stays the single read pair the visibility effect performs.
  const prevConnectionRef = useRef<string | null>(null);
  const everConnectedRef = useRef(false);
  useEffect(() => {
    const previous = prevConnectionRef.current;
    prevConnectionRef.current = connection;
    if (connection !== "connected") return;
    const firstConnection = !everConnectedRef.current;
    everConnectedRef.current = true;
    if (firstConnection || previous === "connected") return;
    if (!isVisibleRef.current) return;
    void refreshStatus();
    void refreshHosts();
  }, [connection, refreshHosts, refreshStatus]);

  const liveRemainingMs = useMemo(() => {
    const data = status.data;
    if (data === null || data.state !== "held") return 0;
    const expiresAt = data.expiresAt ?? 0;
    return Math.max(0, expiresAt - (now + status.clockOffsetMs));
  }, [now, status.clockOffsetMs, status.data]);

  const effectiveState: LeaseState = useMemo(() => {
    const data = status.data;
    if (data === null) return "none";
    if (data.state === "held" && liveRemainingMs <= 0) return "expired";
    return data.state;
  }, [liveRemainingMs, status.data]);

  // Local countdown, only while the lease is held and on screen.
  useEffect(() => {
    if (!isVisible || status.data?.state !== "held") return;
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, [isVisible, status.data?.state]);

  // The moment the local clock says "expired", reconcile with the server once
  // per `expiresAt` instead of trusting a stale "held".
  useEffect(() => {
    if (effectiveState !== "expired") return;
    if (status.data?.state !== "held") return;
    const expiresAt = status.data.expiresAt;
    if (expiresAt === null) return;
    if (expiredRefreshFor.current === expiresAt) return;
    expiredRefreshFor.current = expiresAt;
    void refreshStatus();
  }, [effectiveState, refreshStatus, status.data]);

  const allowlistEmpty =
    hosts.data !== null && hosts.data.hosts.length === 0;

  const handleHostsSaved = useCallback((next: HostsPayload) => {
    // A getHosts read started before this save must never overwrite it, so the
    // save advances the same sequence the reads check against.
    hostsRequestSeq.current += 1;
    setHosts({ data: next, isLoading: false, error: null });
  }, []);

  return (
    <div className="space-y-4">
      <LeaseStatusSection
        status={status.data}
        effectiveState={effectiveState}
        liveRemainingMs={liveRemainingMs}
        isLoading={status.isLoading}
        loadError={status.error}
        isReconnecting={connection === "reconnecting"}
        allowlistEmpty={allowlistEmpty}
        onRefresh={() => void refreshStatus()}
      />
      <HostsEditorSection
        hosts={hosts.data}
        isLoading={hosts.isLoading}
        loadError={hosts.error}
        onSaved={handleHostsSaved}
        onRefresh={() => void refreshHosts()}
      />
      <LogViewerSection
        status={status.data}
        effectiveState={effectiveState}
        allowlistEmpty={allowlistEmpty}
        onRefreshStatus={() => void refreshStatus()}
      />
    </div>
  );
}
