"use client";

import { useContext, useEffect, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CacheService } from "@/lib/services/cache-service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationService } from "@/lib/one-location/service";
import { useShareClock } from "@/lib/one-location/use-share-clock";
import { FEED_STATE_CHANGED_EVENT, feedStateChangeReason } from "@/lib/feed/feed-events";
import { locationShareReference } from "@/lib/direct-messages/shared-content-contract";
import type { OneLocationGrant } from "@/lib/one-location/types";

// Several rows can reference the same owner snapshot. One notification must
// invalidate and reload it only once, not restart the shared read for each row.
const refreshedOwnersByEvent = new WeakMap<Event, Set<string>>();

export function locationInboxPreview(grant: Pick<OneLocationGrant, "status" | "expiresAt"> | null, now: number): string | null {
  if (!grant) return null;
  if (["revoked", "expired"].includes(grant.status) || (grant.status === "active" && grant.expiresAt && Date.parse(grant.expiresAt) <= now)) return "Location sharing ended";
  if (grant.status !== "active") return null;
  return "Shared location";
}

/** Reuses the shared owner-scoped Location snapshot; no request per grant. */
export function DirectMessageInboxLocationPreview({ content, senderIsViewer, fallback }: {
  content: string; senderIsViewer: boolean; fallback: string;
}) {
  const { userId } = useAuth();
  const vault = useContext(VaultContext);
  const authGeneration = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const grantId = locationShareReference(content);
  const token = vault?.isVaultUnlocked ? vault.vaultOwnerToken : null;
  const enabled = Boolean(grantId && userId && token);
  const state = useSyncExternalStore(
    listener => CacheService.getInstance().subscribe(event => {
      if (event.type === "clear" || (userId && (event.type === "set" && event.key === OneLocationStateResource.key(userId) || event.type === "invalidate_user" && event.userId === userId))) listener();
    }),
    () => enabled && userId ? OneLocationStateResource.peek(userId)?.data ?? null : null,
    () => null,
  );
  useEffect(() => {
    if (!enabled || !userId || !token) return;
    const load = () => {
      if (OneLocationStateResource.peek(userId)?.isStale === false) return;
      void OneLocationStateResource.load(userId, () => OneLocationService.getState(token)).catch(() => undefined);
    };
    const changed = (event: Event) => {
      if (feedStateChangeReason(event) === "read") return;
      const owners = refreshedOwnersByEvent.get(event) ?? new Set<string>();
      if (owners.has(userId)) return;
      owners.add(userId);
      refreshedOwnersByEvent.set(event, owners);
      OneLocationStateResource.invalidate(userId);
      load();
    };
    load();
    window.addEventListener(FEED_STATE_CHANGED_EVENT, changed);
    window.addEventListener("focus", load);
    return () => {
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, changed);
      window.removeEventListener("focus", load);
    };
  }, [enabled, userId, token, authGeneration, epoch]);
  const pool = senderIsViewer ? state?.ownerGrants : state?.receivedGrants;
  const grant = pool?.find(item => item.id === grantId) ?? null;
  const now = useShareClock(enabled && grant?.status === "active" && Boolean(grant.expiresAt));
  const label = locationInboxPreview(grant, now);
  return <>{label ? `${senderIsViewer ? "You: " : ""}${label}` : fallback}</>;
}
