/**
 * The allowed-hosts editor. Every rule about what a host may look like lives
 * on the server (`validateAllowedHostsInput`); this form submits, shows the
 * server's answer, and never saves a locally "fixed" list.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import type { BrowserLeaseRpcContract } from "../rpc";
import { Notice } from "./feedback";
import { parseRpcError } from "./rpc-errors";
import type { HostsPayload } from "./types";

const ALLOWED_HOSTS_MAX_CHARS = 4096;

export interface HostsEditorSectionProps {
  hosts: HostsPayload | null;
  isLoading: boolean;
  loadError: string | null;
  /** Called after a successful save so the panel re-reads the setting. */
  onSaved: (next: HostsPayload) => void;
  onRefresh: () => void;
}

export function HostsEditorSection({
  hosts,
  isLoading,
  loadError,
  onSaved,
  onRefresh,
}: HostsEditorSectionProps) {
  const rpc = useRpc<BrowserLeaseRpcContract>();
  const saved = hosts;
  const [draftText, setDraftText] = useState("");
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Follow the saved value while the user has not edited anything: another
  // surface (CLI, settings page) may have changed it under us.
  useEffect(() => {
    if (saved === null || isDirty) return;
    setDraftText(saved.allowedHosts);
    setValidationError(null);
  }, [isDirty, saved]);

  const save = useCallback(
    async (raw: string) => {
      setIsSaving(true);
      setValidationError(null);
      try {
        const next = await rpc.call("setHosts", { raw });
        if (!mounted.current) return true;
        setDraftText(next.allowedHosts);
        setIsDirty(false);
        onSaved(next);
        toast.success(
          next.hosts.length === 0
            ? "Allowlist cleared — no hosts permitted"
            : "Allowed hosts saved",
        );
        return true;
      } catch (error) {
        if (!mounted.current) return false;
        setValidationError(parseRpcError(error).message);
        return false;
      } finally {
        if (mounted.current) setIsSaving(false);
      }
    },
    [onSaved, rpc],
  );

  const handleSave = useCallback(() => {
    void save(draftText);
  }, [draftText, save]);

  const handleReset = useCallback(() => {
    setDraftText(saved?.allowedHosts ?? "");
    setIsDirty(false);
    setValidationError(null);
  }, [saved]);

  const handleRemove = useCallback(
    (host: string) => {
      if (saved === null) return;
      const remaining = saved.hosts.filter((entry) => entry !== host);
      void save(remaining.join("\n"));
    },
    [save, saved],
  );

  const chips = useMemo(() => saved?.hosts ?? [], [saved]);
  const allowlistEmpty = chips.length === 0;
  const removeDisabled = isSaving || isDirty || saved === null;
  // Until the saved list is known, the editor stays read-only: an edit made
  // while `saved === null` would block the sync effect above and let Save
  // overwrite the stored setting with an unloaded draft.
  const notLoaded = saved === null;

  return (
    <Card>
      <CardHeader className="p-4">
        <CardTitle className="text-sm">Allowed hosts</CardTitle>
        <CardDescription className="text-xs">
          Bare HTTPS hostnames only. Nothing is attachable while this list is
          empty.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-3 px-4 pb-4 pt-0">
        {isLoading && saved === null ? (
          <p className="text-xs text-muted-foreground">
            Loading allowed hosts…
          </p>
        ) : null}

        {loadError !== null ? (
          <div className="space-y-2">
            <Notice tone="danger">
              Could not load allowed hosts: {loadError}
            </Notice>
            <Button type="button" variant="outline" size="sm" onClick={onRefresh}>
              Retry
            </Button>
          </div>
        ) : null}

        {saved !== null && allowlistEmpty ? (
          <Notice tone="warning">
            Allowlist is empty. Nothing is permitted until you add at least one
            HTTPS hostname (e.g. logs.example.com).
          </Notice>
        ) : null}

        <div className="flex flex-wrap gap-1.5">
          {saved === null ? null : allowlistEmpty ? (
            <p className="text-xs text-muted-foreground">
              No allowed hosts configured.
            </p>
          ) : (
            chips.map((host) => (
              <Badge key={host} variant="outline" className="gap-1 font-mono">
                {host}
                <button
                  type="button"
                  aria-label={`Remove ${host}`}
                  className="cursor-pointer rounded-sm text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={removeDisabled}
                  onClick={() => handleRemove(host)}
                >
                  ×
                </button>
              </Badge>
            ))
          )}
        </div>

        <div className="space-y-2">
          <label
            className="text-xs font-medium text-foreground"
            htmlFor="browser-lease-allowed-hosts"
          >
            Hosts list
          </label>
          <Textarea
            id="browser-lease-allowed-hosts"
            value={draftText}
            maxLength={ALLOWED_HOSTS_MAX_CHARS}
            placeholder={"logs.example.com\nmetrics.example.org"}
            disabled={isSaving || notLoaded}
            className="min-h-[88px] font-mono text-xs"
            onChange={(event) => {
              setDraftText(event.target.value);
              setIsDirty(true);
              setValidationError(null);
            }}
          />
          {validationError !== null ? (
            <p className="text-xs text-destructive">{validationError}</p>
          ) : null}
        </div>

        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            disabled={notLoaded || !isDirty || isSaving}
            onClick={handleSave}
          >
            {isSaving ? "Saving…" : "Save"}
          </Button>
          {isDirty ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isSaving || notLoaded}
              onClick={handleReset}
            >
              Reset
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
