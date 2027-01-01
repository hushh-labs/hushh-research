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
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { VaultContext } from "@/lib/vault/vault-context";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { CacheService } from "@/lib/services/cache-service";
import type { OneLocationGrant } from "@/lib/one-location/types";
import { parseTimestamp } from "@/lib/one-location/share-countdown";
import { useShareClock } from "@/lib/one-location/use-share-clock";
import {
  FEED_STATE_CHANGED_EVENT,
  feedStateChangeReason,
} from "@/lib/feed/feed-events";
import { ROUTES } from "@/lib/navigation/routes";
import { Button } from "@hushh/morphy/ui/button";
import { StatusPill } from "@hushh/morphy/ui/surface-primitives";
import { useDirectMessageSharedLedger } from "./direct-message-shared-ledger-context";

function isGrantActive(grant: OneLocationGrant | null, nowMs: number): boolean {
  if (!grant || grant.status !== "active") return false;
  if (grant.expiresAt) {
    const exp = Date.parse(grant.expiresAt);
    if (Number.isFinite(exp) && exp <= nowMs) return false;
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
  onShareAgain,
  onSearchTextChange,
}: {
  grantId: string;
  senderIsViewer: boolean;
  onShareAgain?: () => void;
  onSearchTextChange?: (text: string | null) => void;
}) {
  const { userId } = useAuth();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);
  const sharedLedger = useDirectMessageSharedLedger();
  const authGeneration = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const vaultEpoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const scopeKey = JSON.stringify([userId, vaultOwnerToken, isVaultUnlocked, grantId, senderIsViewer, authGeneration, vaultEpoch]);
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  const standaloneScope = useRef(scopeKey);

  const [standaloneGrant, setStandaloneGrant] = useState<
    OneLocationGrant | null | undefined
  >(undefined);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retryScope = useRef<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const sequenceRef = useRef(0);

  useEffect(() => {
    currentScope.current = scopeKey;
    setBusy(false);
    setRetrying(false);
    retryScope.current = null;
    setLocalError(null);
    return () => { currentScope.current = ""; sequenceRef.current += 1; };
  }, [scopeKey]);

  const loadStandalone = useCallback(async () => {
    if (sharedLedger) return;
    if (!vaultOwnerToken || !isVaultUnlocked || !userId) {
      setStandaloneGrant(undefined);
      return;
    }
    const seq = ++sequenceRef.current;
    const authGeneration = getAuthSessionGeneration();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const isCurrent = () => seq === sequenceRef.current && currentScope.current === scopeKey &&
      getAuthSessionGeneration() === authGeneration && isVaultSessionEpochCurrent(vaultEpoch);
    setLocalError(null);
    try {
      const fresh = OneLocationStateResource.peek(userId);
      const state =
        fresh?.data && !fresh.isStale
          ? fresh.data
          : await OneLocationStateResource.load(userId, () =>
              OneLocationService.getState(vaultOwnerToken),
            );
      if (!isCurrent()) return;
      const pool = senderIsViewer ? state.ownerGrants : state.receivedGrants;
      standaloneScope.current = scopeKey;
      setStandaloneGrant(pool.find((item) => item.id === grantId) ?? null);
    } catch {
      if (isCurrent()) {
        setLocalError("Location status is temporarily unavailable.");
      }
    }
  }, [grantId, isVaultUnlocked, scopeKey, senderIsViewer, sharedLedger, userId, vaultOwnerToken]);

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
    const unsubscribe = CacheService.getInstance().subscribe(event => {
      if (!userId || !isVaultUnlocked || currentScope.current !== scopeKey) return;
      if (event.type === "set" && event.key === OneLocationStateResource.key(userId)) {
        const state = OneLocationStateResource.readPresentation(userId);
        if (!state) return;
        sequenceRef.current += 1;
        standaloneScope.current = scopeKey;
        const pool = senderIsViewer ? state.ownerGrants : state.receivedGrants;
        setStandaloneGrant(pool.find(item => item.id === grantId) ?? null);
      } else if (event.type === "clear" || (event.type === "invalidate_user" && event.userId === userId)) {
        sequenceRef.current += 1;
        setStandaloneGrant(undefined);
      }
    });
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
    return () => {
      sequenceRef.current += 1;
      unsubscribe();
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onChanged);
    };
  }, [grantId, isVaultUnlocked, loadStandalone, scopeKey, senderIsViewer, sharedLedger, userId, vaultOwnerToken]);

  const grant = useMemo<OneLocationGrant | null | undefined>(() => {
    if (!isVaultUnlocked) return undefined;
    if (!sharedLedger) return standaloneScope.current === scopeKey ? standaloneGrant : undefined;
    const state = sharedLedger.location.state;
    if (!state) {
      return sharedLedger.location.loaded ? null : undefined;
    }
    const pool = senderIsViewer ? state.ownerGrants : state.receivedGrants;
    return pool.find((item) => item.id === grantId) ??
      (sharedLedger.location.loading || sharedLedger.location.error ? undefined : null);
  }, [grantId, isVaultUnlocked, scopeKey, senderIsViewer, sharedLedger, standaloneGrant]);

  const error = localError ?? sharedLedger?.location.error ?? null;

  const handleRetry = async () => {
    if (!userId || !vaultOwnerToken || !isVaultUnlocked || retryScope.current === scopeKey) return;
    const authGeneration = getAuthSessionGeneration();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const isCurrent = () => currentScope.current === scopeKey &&
      getAuthSessionGeneration() === authGeneration && isVaultSessionEpochCurrent(vaultEpoch);
    retryScope.current = scopeKey;
    setRetrying(true);
    setLocalError(null);
    try {
      if (sharedLedger) await sharedLedger.location.refresh();
      else {
        OneLocationStateResource.invalidate(userId);
        await loadStandalone();
      }
    } catch {
      if (isCurrent()) setLocalError("Location status is temporarily unavailable.");
    } finally {
      if (isCurrent()) {
        retryScope.current = null;
        setRetrying(false);
      }
    }
  };

  const handleStop = async () => {
    if (!vaultOwnerToken || busy) return;
    const authGeneration = getAuthSessionGeneration();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const isCurrent = () => currentScope.current === scopeKey &&
      getAuthSessionGeneration() === authGeneration && isVaultSessionEpochCurrent(vaultEpoch);
    setBusy(true);
    setLocalError(null);
    try {
      await OneLocationService.revokeGrant({
        vaultOwnerToken,
        grantId,
      });
      if (!isCurrent()) return;
      // The service publishes only in the captured auth/vault generation.
      // Reapplying its raw response here could cross a lock/unlock boundary.
    } catch {
      if (isCurrent()) setLocalError("Could not stop sharing right now.");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  const expiresAtMs = parseTimestamp(grant?.expiresAt);
  const nowMs = useShareClock(Boolean(
    grant?.status === "active" && expiresAtMs !== null && expiresAtMs > Date.now(),
  ));
  const active = isGrantActive(grant ?? null, Math.max(nowMs, Date.now()));
  const ended = Boolean(grant && (grant.status === "revoked" || grant.status === "expired" ||
    (grant.status === "active" && !active)));
  const checking = isVaultUnlocked && grant === undefined && !error;
  const unavailable = isVaultUnlocked && !checking && !active && !ended;
  const endValue = grant?.status === "revoked" ? grant.revokedAt : grant?.expiresAt;
  const endAtMs = parseTimestamp(endValue);
  const searchableSummary = useMemo(() => {
    const heading = senderIsViewer ? "Location shared" : "Live location";
    const status = active && grant
      ? durationText(grant)
      : ended
        ? "This location share has ended."
        : null;
    return [heading, status].filter(Boolean).join(" ");
  }, [active, ended, grant, senderIsViewer]);

  useEffect(() => {
    if (!onSearchTextChange) return;
    onSearchTextChange(searchableSummary);
    return () => {
      onSearchTextChange(null);
    };
  }, [onSearchTextChange, searchableSummary]);

  return (
    <div
      data-testid={`dm-location-share-card-${grantId}`}
      className="w-full max-w-[320px] min-w-0 space-y-2 rounded-[20px] border border-[#e4e6ec] bg-[#f5f6f9] p-4 text-left text-[color:var(--chat-text,var(--foreground))] dark:border-[color:var(--chat-line,var(--border))] dark:bg-[color:var(--chat-surface,var(--card))]"
    >
      <div className="flex items-center justify-between gap-2.5">
        <span className="text-[13px] font-semibold tracking-tight text-muted-foreground">
          {senderIsViewer ? "Location shared" : "Live location"}
        </span>
        {!isVaultUnlocked || checking ? (
          isVaultUnlocked ? (
            <span role="status" className="text-[length:var(--one-type-caption-size,12px)] text-muted-foreground">Checking</span>
          ) : null
        ) : active ? (
          <StatusPill tone="live">Active</StatusPill>
        ) : ended ? (
          <StatusPill tone="neutral">Ended</StatusPill>
        ) : (
          <StatusPill tone="neutral">Unavailable</StatusPill>
        )}
      </div>

      <p className="text-[16px] font-semibold leading-[1.35] break-words text-foreground">
        {!isVaultUnlocked
          ? "Unlock your vault to view live location status."
          : checking
            ? "Checking live location share"
            : active && grant
              ? durationText(grant)
              : ended ? "This location share has ended."
                : "Live location status is unavailable."}
      </p>

      {grant && (active || ended) && endAtMs !== null && endValue ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">
          {active ? "Ends " : "Ended "}
          <time dateTime={endValue}>
            {new Intl.DateTimeFormat(undefined, {
              month: "short", day: "numeric",
              hour: "numeric", minute: "2-digit",
            }).format(endAtMs)}
          </time>
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-[9px] pt-2">
        {ended && senderIsViewer && isVaultUnlocked && onShareAgain ? (
          <Button type="button" variant="none" size="sm"
            className="min-h-[44px] flex-auto rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-4 py-2 text-center text-[14px] font-semibold text-white hover:text-white [@media(hover:hover)_and_(pointer:fine)]:hover:text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal"
            onClick={() => { if (currentScope.current === scopeKey) onShareAgain(); }}>
            Share again
          </Button>
        ) : null}
        {isVaultUnlocked && (unavailable || error || retrying) ? (
          <Button type="button" variant="none" size="sm" disabled={retrying}
            onClick={() => void handleRetry()}
            className="min-h-[44px] flex-auto rounded-full bg-[#e8eaef] px-4 py-2 text-center text-[14px] font-semibold text-foreground whitespace-normal dark:bg-[color:var(--chat-surface-2,var(--muted))]">
            {retrying ? <span role="status">Retrying</span> : "Try again"}
          </Button>
        ) : null}
        {active ? (
          <Link
            href={ROUTES.ONE_LOCATION}
            className="inline-flex min-h-[44px] flex-auto items-center justify-center rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-4 py-2 text-center text-[14px] font-semibold text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal"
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
            className="min-h-[44px] flex-auto rounded-full bg-[#e8eaef] px-4 py-2 text-center text-[14px] font-semibold text-foreground hover:text-destructive whitespace-normal dark:bg-[color:var(--chat-surface-2,var(--muted))]"
          >
            {busy ? <span role="status">Stopping</span> : "Stop sharing"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
