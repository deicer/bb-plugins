/**
 * Kibana Discover reader. The panel never touches the page: it asks the
 * backend's `queryLogs` / `readRows`, which run the fixed Discover operations
 * over the leased tab's own CDP session and return already bounded,
 * already sanitized rows.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_copyToClipboard,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { BrowserLeaseRpcContract } from "../rpc";
import { Notice } from "./feedback";
import { parseRpcError, type ParsedRpcError } from "./rpc-errors";
import type { LeaseState, LeaseStatusPayload } from "./types";

type RangeMode = "keep" | "15m" | "1h" | "4h" | "24h" | "7d" | "absolute";

const RANGE_OPTIONS: { value: RangeMode; label: string }[] = [
  { value: "keep", label: "Keep current" },
  { value: "15m", label: "Last 15 minutes" },
  { value: "1h", label: "Last 1 hour" },
  { value: "4h", label: "Last 4 hours" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "absolute", label: "Absolute (From / To)" },
];

const ROW_OPTIONS = ["10", "20", "50", "100"];

interface ResultState {
  payload: {
    url: string;
    title: string;
    countText: string | null;
    loading: boolean;
    totalVisibleRows: number;
    returnedRows: number;
    rows: string[];
    truncated: { field: string; originalLength: number; keptLength: number }[];
  };
  capturedTabId: string | null;
}

export interface LogViewerSectionProps {
  status: LeaseStatusPayload | null;
  effectiveState: LeaseState;
  allowlistEmpty: boolean;
  /** Re-read the lease after an observed failure so the status agrees. */
  onRefreshStatus: () => void;
}

export function LogViewerSection({
  status,
  effectiveState,
  allowlistEmpty,
  onRefreshStatus,
}: LogViewerSectionProps) {
  const rpc = useRpc<BrowserLeaseRpcContract>();
  const [kql, setKql] = useState("");
  const [rangeMode, setRangeMode] = useState<RangeMode>("15m");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [maxRows, setMaxRows] = useState("20");
  const [isRunning, setIsRunning] = useState(false);
  const [isReading, setIsReading] = useState(false);
  const [error, setError] = useState<ParsedRpcError | null>(null);
  const [result, setResult] = useState<ResultState | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const absoluteIncomplete =
    rangeMode === "absolute" && (from.trim() === "" || to.trim() === "");

  const blockedReason =
    allowlistEmpty
      ? "Add at least one allowed host above before querying logs."
      : effectiveState === "none"
        ? "Attach a browser tab to query logs."
        : effectiveState === "expired"
          ? "Lease expired. Wait for renewal or re-attach the tab to query logs."
          : null;

  const busy = isRunning || isReading;
  // An absolute range only affects Run: `readRows` reads Discover as it is, so
  // a half-filled range must not block it.
  const runDisabled = blockedReason !== null || absoluteIncomplete || busy;
  const readDisabled = blockedReason !== null || busy;

  // A recorded result only describes the lease it was read from: once that
  // lease stops being held or the panel points at another tab, the rows on
  // screen are history, not a live view.
  const stale =
    result !== null &&
    (effectiveState !== "held" || result.capturedTabId !== (status?.tabId ?? null));

  const describedError = useCallback(
    (raised: unknown) => {
      const parsed = parseRpcError(raised);
      setError(parsed);
      onRefreshStatus();
    },
    [onRefreshStatus],
  );

  const runQuery = useCallback(async () => {
    setIsRunning(true);
    setError(null);
    try {
      const capturedTabId = status?.tabId ?? null;
      const payload = await rpc.call("queryLogs", {
        kql,
        ...(rangeMode === "absolute"
          ? { from: from.trim(), to: to.trim() }
          : rangeMode === "keep"
            ? {}
            : { range: rangeMode }),
        maxRows: Number(maxRows),
      });
      if (!mounted.current) return;
      setResult({ payload, capturedTabId });
    } catch (raised) {
      if (!mounted.current) return;
      describedError(raised);
    } finally {
      if (mounted.current) setIsRunning(false);
    }
  }, [describedError, from, kql, maxRows, rangeMode, rpc, status, to]);

  const readRows = useCallback(async () => {
    setIsReading(true);
    setError(null);
    try {
      const capturedTabId = status?.tabId ?? null;
      const payload = await rpc.call("readRows", { maxRows: Number(maxRows) });
      if (!mounted.current) return;
      setResult({ payload, capturedTabId });
    } catch (raised) {
      if (!mounted.current) return;
      describedError(raised);
    } finally {
      if (mounted.current) setIsReading(false);
    }
  }, [describedError, maxRows, rpc, status]);

  // One hits label for both places that show it: `countText` is null while the
  // counter is unavailable or still loading, and "0" is only honest when the
  // read finished with no rows.
  const hitsLabel =
    result === null
      ? null
      : (result.payload.countText ??
        (result.payload.rows.length === 0 && !result.payload.loading
          ? "0"
          : "Unknown"));

  const copyRow = useCallback(async (row: string) => {
    try {
      const copied = await experimental_copyToClipboard({ text: row });
      if (!mounted.current) return;
      if (copied) toast.success("Copied row");
      else toast.error("Could not copy row");
    } catch {
      if (!mounted.current) return;
      toast.error("Could not copy row");
    }
  }, []);

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0 p-4">
        <CardTitle className="text-sm">Log viewer</CardTitle>
        {hitsLabel !== null ? (
          <Badge variant="secondary" className="font-mono text-xs">
            Hits: {hitsLabel}
          </Badge>
        ) : null}
      </CardHeader>

      <CardContent className="space-y-3 px-4 pb-4 pt-0">
        {blockedReason !== null ? (
          <Notice tone="warning">{blockedReason}</Notice>
        ) : null}

        <div className="space-y-2">
          <label
            className="text-xs font-medium text-foreground"
            htmlFor="browser-lease-kql"
          >
            KQL query
          </label>
          <Textarea
            id="browser-lease-kql"
            value={kql}
            placeholder={'level:error and service.name:"checkout"'}
            disabled={busy}
            className="min-h-[60px] font-mono text-xs"
            onChange={(event) => setKql(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                (event.metaKey || event.ctrlKey) &&
                !runDisabled
              ) {
                event.preventDefault();
                void runQuery();
              }
            }}
          />
          <p className="text-xs text-muted-foreground">
            Quote values containing colons (e.g. message:&quot;error:*&quot;).
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <span className="text-xs font-medium text-foreground">
              Time range
            </span>
            <Select
              value={rangeMode}
              onValueChange={(value) => setRangeMode(value as RangeMode)}
            >
              <SelectTrigger
                className="h-9 w-[180px]"
                aria-label="Time range"
                disabled={busy}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RANGE_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <span className="text-xs font-medium text-foreground">Rows</span>
            <Select value={maxRows} onValueChange={setMaxRows}>
              <SelectTrigger
                className="h-9 w-[88px]"
                aria-label="Maximum rows"
                disabled={busy}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROW_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {rangeMode === "absolute" ? (
          <div className="flex flex-wrap gap-2">
            <div className="min-w-[160px] flex-1 space-y-1">
              <label
                className="text-xs font-medium text-foreground"
                htmlFor="browser-lease-from"
              >
                From
              </label>
              <Input
                id="browser-lease-from"
                value={from}
                placeholder="now-1h"
                disabled={busy}
                className="font-mono text-xs"
                onChange={(event) => setFrom(event.target.value)}
              />
            </div>
            <div className="min-w-[160px] flex-1 space-y-1">
              <label
                className="text-xs font-medium text-foreground"
                htmlFor="browser-lease-to"
              >
                To
              </label>
              <Input
                id="browser-lease-to"
                value={to}
                placeholder="now"
                disabled={busy}
                className="font-mono text-xs"
                onChange={(event) => setTo(event.target.value)}
              />
            </div>
          </div>
        ) : null}

        {absoluteIncomplete ? (
          <p className="text-xs text-destructive">
            Enter both From and To timestamps for an absolute range.
          </p>
        ) : null}

        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            disabled={runDisabled}
            onClick={() => void runQuery()}
          >
            {isRunning ? "Running…" : "Run"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={readDisabled}
            onClick={() => void readRows()}
          >
            {isReading ? "Reading…" : "Read current"}
          </Button>
        </div>

        {busy ? (
          <p className="text-xs text-muted-foreground">Querying Kibana tab…</p>
        ) : null}

        {error !== null ? (
          <Notice tone="danger">
            {error.message}
            {error.hint !== null ? (
              <>
                <br />
                {error.hint}
              </>
            ) : null}
          </Notice>
        ) : null}

        {stale && result !== null ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2">
            <p className="text-xs text-muted-foreground">
              Showing previous results — lease state changed.
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setResult(null)}
            >
              Clear
            </Button>
          </div>
        ) : null}

        {result === null ? (
          <p className="text-xs text-muted-foreground">
            Enter a KQL query and time range, then click Run — or click Read
            current to inspect visible rows.
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-muted-foreground">
                Hits: {hitsLabel ?? "Unknown"}
              </p>
              <p className="text-xs text-muted-foreground">
                Showing {result.payload.returnedRows} of{" "}
                {result.payload.totalVisibleRows} visible rows
              </p>
              {result.payload.loading ? (
                <Badge variant="outline" className="text-muted-foreground">
                  Kibana still loading — results may be partial
                </Badge>
              ) : null}
            </div>

            {result.payload.truncated.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                Truncated:{" "}
                {result.payload.truncated
                  .map(
                    (entry) =>
                      `${entry.field} (${entry.originalLength}→${entry.keptLength})`,
                  )
                  .join(", ")}
              </p>
            ) : null}

            {result.payload.rows.length === 0 ? (
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">
                  No matching rows visible in Discover.
                </p>
                {result.payload.loading ? (
                  <p className="text-xs text-muted-foreground">
                    Kibana is still loading — click Read current in a moment.
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="max-h-[360px] overflow-y-auto rounded-md border border-border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">#</TableHead>
                      <TableHead>Row</TableHead>
                      <TableHead className="w-10" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.payload.rows.map((row, index) => (
                      <TableRow key={`${index}-${row.slice(0, 16)}`}>
                        <TableCell className="align-top text-xs text-muted-foreground">
                          {index + 1}
                        </TableCell>
                        <TableCell className="whitespace-pre-wrap break-all align-top font-mono text-xs text-foreground">
                          {row}
                        </TableCell>
                        <TableCell className="align-top">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label={`Copy row ${index + 1}`}
                            onClick={() => void copyRow(row)}
                          >
                            <Icon name="Copy" aria-hidden="true" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
