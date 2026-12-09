"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Live in-thread card for `[location-share:<grantId>]` (#10600 Phase 1).
 *
 * Resolves live grant state directly from OneLocationService so stopping or
 * revoking a location share updates the conversation card immediately.
 */

import Link from "next/link";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { VaultContext } from "@/lib/vault/vault-context";
import { OneLocationService } from "@/lib/one-location/service";
import type { OneLocationGrant } from "@/lib/one-location/types";
import { FEED_STATE_CHANGED_EVENT } from "@/lib/feed/feed-events";
import { ROUTES } from "@/lib/navigation/routes";
import { Button } from "@/lib/morphy-ux/button";
import { StatusPill } from "@/lib/morphy-ux/ui/surface-primitives";

function isGrantActive(grant: OneLocationGrant | null): boolean {
  if (!grant || grant.status !== "active") return false;
  if (grant.expiresAt) {
    const exp = Date.parse(grant.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) return false;
  }
  return true;
}

function durationText(grant: OneLocationGrant): string {
  if (grant.durationMode === "until_stopped") return "Shared until stopped";
  if (typeof grant.durationHours === "number" && grant.durationHours > 0) {
    return `Shared for ${grant.durationHours} ${grant.durationHours === 1 ? "hour" : "hours"}`;
  }
  return "Live location share";
}

export function DirectMessageLocationShareCard({
  grantId,
  senderIsViewer,
}: {
  grantId: string;
  senderIsViewer: boolean;
}) {
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);
  const [grant, setGrant] = useState<OneLocationGrant | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sequenceRef = useRef(0);

  const load = useCallback(async () => {
    if (!vaultOwnerToken || !isVaultUnlocked) {
      setGrant(undefined);
      return;
    }
    const seq = ++sequenceRef.current;
    setError(null);
    try {
      const state = await OneLocationService.getState(vaultOwnerToken);
      if (seq !== sequenceRef.current) return;
      const pool = senderIsViewer ? state.ownerGrants : state.receivedGrants;
      const matched = pool.find((item) => item.id === grantId) ?? null;
      setGrant(matched);
    } catch {
      if (seq === sequenceRef.current) {
        setError("Location status is temporarily unavailable.");
      }
    }
  }, [grantId, isVaultUnlocked, senderIsViewer, vaultOwnerToken]);

  useEffect(() => {
    void load();
    if (typeof window === "undefined") return;
    const onChanged = () => void load();
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
    window.addEventListener("focus", onChanged);
    return () => {
      sequenceRef.current += 1;
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
      window.removeEventListener("focus", onChanged);
    };
  }, [load]);

  const handleStop = async () => {
    if (!vaultOwnerToken || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await OneLocationService.revokeGrant({
        vaultOwnerToken,
        grantId,
      });
      setGrant(updated);
    } catch {
      setError("Could not stop sharing right now.");
    } finally {
      setBusy(false);
    }
  };

  const active = isGrantActive(grant ?? null);

  return (
    <div
      data-testid={`dm-location-share-card-${grantId}`}
      className="min-w-[220px] max-w-[320px] space-y-2 rounded-xl border border-border bg-card p-3 text-left text-foreground"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold tracking-tight text-muted-foreground">
          {senderIsViewer ? "Location shared" : "Live location"}
        </span>
        {grant === undefined ? (
          isVaultUnlocked ? (
            <span className="text-[11px] text-muted-foreground">Checking…</span>
          ) : null
        ) : active ? (
          <StatusPill tone="live">Active</StatusPill>
        ) : (
          <StatusPill tone="neutral">Ended</StatusPill>
        )}
      </div>

      <p className="text-sm leading-snug text-foreground">
        {!isVaultUnlocked
          ? "Unlock your vault to view live location status."
          : grant === undefined
            ? "Checking live location share…"
            : active && grant
              ? durationText(grant)
              : "This location share has ended."}
      </p>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {active ? (
          <Link
            href={ROUTES.ONE_LOCATION}
            className="inline-flex min-h-9 items-center rounded-lg border border-border px-3 text-xs font-semibold text-foreground"
          >
            {senderIsViewer ? "Open Location" : "View live location"}
          </Link>
        ) : null}
        {active && senderIsViewer ? (
          <Button
            type="button"
            variant="none"
            size="sm"
            disabled={busy}
            onClick={() => void handleStop()}
            className="h-9 px-2.5 text-xs text-muted-foreground hover:text-destructive"
          >
            {busy ? "Stopping…" : "Stop sharing"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
