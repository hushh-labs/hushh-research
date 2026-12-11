"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Live in-thread card for `[location-share:<grantId>]` (#10600 Phase 1a).
 *
 * Reads live grant state through the thread-scoped `OneLocationStateResource`
 * provider so multiple location cards in one conversation share a single
 * cached read instead of issuing per-card fetches or focus listeners.
 */

import Link from "next/link";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import type { OneLocationGrant } from "@/lib/one-location/types";
import {
  dispatchFeedStateChanged,
  FEED_STATE_CHANGED_EVENT,
  feedStateChangeReason,
} from "@/lib/feed/feed-events";
import { ROUTES } from "@/lib/navigation/routes";
import { Button } from "@/lib/morphy-ux/button";
import { StatusPill } from "@/lib/morphy-ux/ui/surface-primitives";
import { useDirectMessageSharedLedger } from "./direct-message-shared-ledger-context";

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
  const { userId } = useAuth();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);
  const sharedLedger = useDirectMessageSharedLedger();

  const [standaloneGrant, setStandaloneGrant] = useState<
    OneLocationGrant | null | undefined
  >(undefined);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const sequenceRef = useRef(0);

  const loadStandalone = useCallback(async () => {
    if (sharedLedger) return;
    if (!vaultOwnerToken || !isVaultUnlocked || !userId) {
      setStandaloneGrant(undefined);
      return;
    }
    const seq = ++sequenceRef.current;
    setLocalError(null);
    try {
      const fresh = OneLocationStateResource.peek(userId);
      const state =
        fresh?.data && !fresh.isStale
          ? fresh.data
          : await OneLocationStateResource.load(userId, () =>
              OneLocationService.getState(vaultOwnerToken),
            );
      if (seq !== sequenceRef.current) return;
      const pool = senderIsViewer ? state.ownerGrants : state.receivedGrants;
      setStandaloneGrant(pool.find((item) => item.id === grantId) ?? null);
    } catch {
      if (seq === sequenceRef.current) {
        setLocalError("Location status is temporarily unavailable.");
      }
    }
  }, [grantId, isVaultUnlocked, senderIsViewer, sharedLedger, userId, vaultOwnerToken]);

  useEffect(() => {
    if (sharedLedger) {
      if (isVaultUnlocked && vaultOwnerToken) {
        void sharedLedger.location.ensureLoaded();
      }
      return;
    }
    void loadStandalone();
    if (typeof window === "undefined") {
      return () => {
        sequenceRef.current += 1;
      };
    }
    const onChanged = (event: Event) => {
      if (feedStateChangeReason(event) === "read") return;
      if (userId) OneLocationStateResource.invalidate(userId);
      void loadStandalone();
    };
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
    return () => {
      sequenceRef.current += 1;
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
    };
  }, [isVaultUnlocked, loadStandalone, sharedLedger, userId, vaultOwnerToken]);

  const grant = useMemo<OneLocationGrant | null | undefined>(() => {
    if (!isVaultUnlocked) return undefined;
    if (!sharedLedger) return standaloneGrant;
    const state = sharedLedger.location.state;
    if (!state) {
      return sharedLedger.location.loaded ? null : undefined;
    }
    const pool = senderIsViewer ? state.ownerGrants : state.receivedGrants;
    return pool.find((item) => item.id === grantId) ?? null;
  }, [grantId, isVaultUnlocked, senderIsViewer, sharedLedger, standaloneGrant]);

  const error = localError ?? sharedLedger?.location.error ?? null;

  const handleStop = async () => {
    if (!vaultOwnerToken || busy) return;
    setBusy(true);
    setLocalError(null);
    try {
      const updated = await OneLocationService.revokeGrant({
        vaultOwnerToken,
        grantId,
      });
      if (sharedLedger) {
        sharedLedger.location.applyOwnerGrant(updated);
      } else {
        if (userId) OneLocationStateResource.mergeOwnerGrant(userId, updated);
        setStandaloneGrant(updated);
      }
      dispatchFeedStateChanged("action");
    } catch {
      setLocalError("Could not stop sharing right now.");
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
