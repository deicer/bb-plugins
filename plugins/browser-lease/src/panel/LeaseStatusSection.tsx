/** Live lease state, the two actions that change it, and any recorded error. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import type { BrowserLeaseRpcContract } from "../rpc";
import {
  formatRemaining,
  formatTimestamp,
  parseRpcError,
  recoveryHint,
} from "./rpc-errors";
import { EmptyState, Notice } from "./feedback";
import type { LeaseState, LeaseStatusPayload } from "./types";

export interface LeaseStatusSectionProps {
  status: LeaseStatusPayload | null;
  /** Server state folded with the local countdown, so expiry shows at once. */
  effectiveState: LeaseState;
  liveRemainingMs: number;
  isLoading: boolean;
  loadError: string | null;
  isReconnecting: boolean;
  allowlistEmpty: boolean;
  onRefresh: () => void;
}

export function LeaseStatusSection({
  status,
  effectiveState,
  liveRemainingMs,
  isLoading,
  loadError,
  isReconnecting,
  allowlistEmpty,
  onRefresh,
}: LeaseStatusSectionProps) {
  const rpc = useRpc<BrowserLeaseRpcContract>();
  const [isRevealing, setIsRevealing] = useState(false);
  const [isReleasing, setIsReleasing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [releaseFailed, setReleaseFailed] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const resetReleaseFailure = useCallback(() => {
    setReleaseFailed(false);
    setActionError(null);
  }, []);

  // A failure belongs to the lease that produced it. Once the lease is gone
  // (released here, from the CLI, or by a realtime push) or the panel points at
  // another tab, a stale "Force drop local record" button would offer to drop a
  // record that no longer exists, and a stale error alert would sit on top of
  // the "No active browser lease" empty state.
  //
  // acquiredAt is part of the identity: the same tab can be released and
  // re-attached from the CLI while this panel is hidden, and that new lease
  // must not inherit the previous failure.
  const tabId = status?.tabId ?? null;
  const acquiredAt = status?.acquiredAt ?? null;
  const lastLeaseRef = useRef<{ tabId: string | null; acquiredAt: number | null }>({
    tabId,
    acquiredAt,
  });
  useEffect(() => {
    const leaseChanged =
      lastLeaseRef.current.tabId !== tabId ||
      lastLeaseRef.current.acquiredAt !== acquiredAt;
    lastLeaseRef.current = { tabId, acquiredAt };
    if (leaseChanged || effectiveState === "none" || tabId === null) {
      resetReleaseFailure();
    }
  }, [acquiredAt, effectiveState, resetReleaseFailure, tabId]);

  const handleReveal = useCallback(async () => {
    setIsRevealing(true);
    setActionError(null);
    try {
      await rpc.call("reveal");
      if (!mounted.current) return;
      toast.success("Revealed tab in BB Desktop");
      onRefresh();
    } catch (error) {
      if (!mounted.current) return;
      const parsed = parseRpcError(error);
      setActionError(parsed.message);
      toast.error(parsed.message);
      onRefresh();
    } finally {
      if (mounted.current) setIsRevealing(false);
    }
  }, [onRefresh, rpc]);

  const handleRelease = useCallback(
    async (force: boolean) => {
      setIsReleasing(true);
      setActionError(null);
      try {
        const result = await rpc.call("release", force ? { force: true } : {});
        if (!mounted.current) return;
        resetReleaseFailure();
        toast.success(
          result.forced
            ? "Local lease record dropped"
            : result.released
              ? "Lease released"
              : "No lease to release",
        );
        onRefresh();
      } catch (error) {
        if (!mounted.current) return;
        const parsed = parseRpcError(error);
        setActionError(parsed.message);
        // A failed force-drop must keep its own button: the record is still
        // stranded, and its failure carries no `lease_release_failed` code.
        setReleaseFailed(
          force || parsed.domainCode === "lease_release_failed",
        );
        onRefresh();
      } finally {
        if (mounted.current) setIsReleasing(false);
      }
    },
    [onRefresh, resetReleaseFailure, rpc],
  );

  const badge =
    effectiveState === "held" ? (
      <Badge>Held</Badge>
    ) : effectiveState === "expired" ? (
      <Badge variant="outline">Expired</Badge>
    ) : (
      <Badge variant="secondary">No lease</Badge>
    );

  const canAct = effectiveState !== "none";
  const revealDisabled = isRevealing || !canAct || allowlistEmpty;
  const renewError = status?.lastRenewError ?? null;
  const displayTitle =
    status?.title !== null && status?.title !== undefined && status.title !== ""
      ? status.title
      : "(untitled tab)";

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0 p-4">
        <div className="flex items-center gap-2">
          <CardTitle className="text-sm">Lease status</CardTitle>
          {badge}
          {isReconnecting ? (
            <Badge variant="secondary" className="text-muted-foreground">
              Reconnecting…
            </Badge>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Refresh lease status"
          disabled={isLoading}
          onClick={onRefresh}
        >
          <Icon name="ArrowReloadHorizontal" aria-hidden="true" />
        </Button>
      </CardHeader>

      <CardContent className="space-y-3 px-4 pb-4 pt-0">
        {isLoading && status === null ? (
          <p className="text-xs text-muted-foreground">
            Loading lease status…
          </p>
        ) : null}

        {loadError !== null ? (
          <div className="space-y-2">
            <Notice tone="danger">
              Could not load lease status: {loadError}
            </Notice>
            <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
              Retry
            </Button>
          </div>
        ) : null}

        {status !== null && effectiveState === "none" ? (
          <EmptyState
            title="No active browser lease"
            description="Open your target page in BB Desktop, then attach it via CLI: bb browser-lease tabs and bb browser-lease attach --tab <tabId> --thread <threadId>."
          />
        ) : null}

        {status !== null && effectiveState !== "none" ? (
          <div className="space-y-2">
            <p className="text-sm font-medium text-foreground">
              {displayTitle}
            </p>
            {status.url !== null ? (
              <p className="break-all text-xs text-muted-foreground">
                {status.url}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {effectiveState === "held"
                ? `${formatRemaining(liveRemainingMs)} remaining`
                : "0 min remaining"}
            </p>
            {status.leaseThreadId !== null ? (
              <p className="break-all text-xs text-muted-foreground">
                Thread {status.leaseThreadId}
              </p>
            ) : null}
          </div>
        ) : null}

        {status !== null && effectiveState === "expired" ? (
          renewError === null ? (
            <Notice tone="warning">
              Lease expired and has not renewed yet. Waiting for background
              renewal or re-attach the tab.
            </Notice>
          ) : null
        ) : null}

        {renewError !== null ? (
          <Notice tone={effectiveState === "expired" ? "danger" : "warning"}>
            <span className="font-medium">
              {renewError.code ?? "renew_failed"}
            </span>{" "}
            · {formatTimestamp(renewError.at)}
            <br />
            {renewError.message}
            {recoveryHint(renewError.code) !== null ? (
              <>
                <br />
                {recoveryHint(renewError.code)}
              </>
            ) : null}
          </Notice>
        ) : null}

        {actionError !== null ? (
          <Notice tone="danger">{actionError}</Notice>
        ) : null}

        {releaseFailed && canAct ? (
          <div className="space-y-1">
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={isReleasing || !canAct}
              onClick={() => void handleRelease(true)}
            >
              Force drop local record
            </Button>
            <p className="text-xs text-muted-foreground">
              Only use if BB Desktop restarted and the lease is stranded.
            </p>
          </div>
        ) : null}
      </CardContent>

      <CardFooter className="gap-2 px-4 pb-4 pt-0">
        <Button
          type="button"
          size="sm"
          disabled={revealDisabled}
          onClick={() => void handleReveal()}
        >
          {isRevealing ? "Revealing…" : "Reveal"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isReleasing || !canAct}
          onClick={() => void handleRelease(false)}
        >
          {isReleasing ? "Releasing…" : "Release"}
        </Button>
      </CardFooter>
    </Card>
  );
}
