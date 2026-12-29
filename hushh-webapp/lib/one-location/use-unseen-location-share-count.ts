"use client";

import { useEffect, useMemo, useState } from "react";

import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import type { OneLocationState } from "@/lib/one-location/types";
import {
  isLocationRequestPending,
  locationRequestExpiryMs,
} from "@/lib/one-location/request-expiry";
import {
  isOneLocationGrantOpened,
  ONE_LOCATION_GRANT_OPENED_EVENT,
  ONE_LOCATION_GRANT_UNWATCHED_EVENT,
} from "@/lib/one-location/notifications";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";

type LocationNotificationState = {
  /** Active grants shared with me (plain shares AND quick actions: SOS,
   *  check-in, drive-to, pick-me-up, safe-arrival — each is a received grant). */
  receivedGrantIds: string[];
  /** Pending access requests where someone is asking to see MY location. */
  pendingIncomingRequests: number;
  /** Nearest explicit deadline, used to retire the badge without polling. */
  nextPendingRequestExpiryAtMs: number | null;
};

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isDerivedNotificationState(
  value: unknown,
): value is LocationNotificationState {
  return Boolean(
    value &&
      typeof value === "object" &&
      Array.isArray((value as LocationNotificationState).receivedGrantIds) &&
      typeof (value as LocationNotificationState).pendingIncomingRequests ===
        "number",
  );
}

function deriveLocationNotificationState(
  state: OneLocationState | LocationNotificationState | null | undefined,
  uid: string | null,
  nowMs: number,
): LocationNotificationState | null {
  if (!state || !uid) return null;
  if (isDerivedNotificationState(state)) return state;
  const receivedGrantIds = (state.receivedGrants ?? [])
    .filter((grant) => grant.status === "active")
    .map((grant) => grant.id);
  const pendingIncoming = (state.requests ?? []).filter(
    (request) =>
      request.ownerUserId === uid &&
      isLocationRequestPending(request, nowMs),
  );
  const nextPendingRequestExpiryAtMs = pendingIncoming.reduce<number | null>(
    (nearest, request) => {
      const expiresAt = locationRequestExpiryMs(request);
      if (expiresAt === null || expiresAt <= nowMs) return nearest;
      return nearest === null ? expiresAt : Math.min(nearest, expiresAt);
    },
    null,
  );
  return {
    receivedGrantIds,
    pendingIncomingRequests: pendingIncoming.length,
    nextPendingRequestExpiryAtMs,
  };
}

/**
 * App-wide count of location notifications needing your attention, powering the
 * badge on the Location nav item so they surface wherever you are (like other
 * notifications), not only when you open the Location tab. Covers:
 *   - shares someone gave you, including quick actions (SOS / check-in / drive-to
 *     / pick-me-up / safe-arrival) — each is an active received grant; and
 *   - incoming access requests (someone asking to see your location).
 *
 * A received grant clears from the count once you open/view it ("opened" state is
 * client-side via markOneLocationGrantOpened). An access request clears once it
 * leaves "pending" (you approve/deny it) — mirroring how consent requests behave.
 *
 * Data comes from the same `/api/one/location/state` the Location tab uses,
 * cached + shared via useStaleResource so this adds no polling.
 */
export function useUnseenLocationShareCount(): number {
  const { userId } = useAuth();
  const { isVaultUnlocked, getVaultOwnerToken } = useVault();
  // Bumped on grant open/unwatch and on location notification events so the
  // active-grant list re-fetches and the unopened filter re-runs immediately.
  const [tick, setTick] = useState(0);

  const uid = userId;
  const enabled = Boolean(uid && isVaultUnlocked);
  const cacheKey = uid
    ? OneLocationStateResource.key(uid)
    : "one_location_state_guest";

  const resource = useStaleResource<
    OneLocationState | LocationNotificationState
  >({
    cacheKey,
    refreshKey: `${uid ?? "guest"}:${isVaultUnlocked ? "unlocked" : "locked"}:${tick}`,
    enabled,
    load: async () => {
      const token = getVaultOwnerToken();
      if (!token || !uid) throw new Error("LOCATION_STATE_VAULT_LOCKED");
      const cached = OneLocationStateResource.peek(uid);
      if (cached?.data && cached.isFresh) return cached.data;
      return OneLocationStateResource.load(uid, () =>
        OneLocationService.getState(token),
      );
    },
  });

  const stateSnapshot =
    resource.data ??
    (enabled && uid ? OneLocationStateResource.readPresentation(uid) : null);

  const notificationState = useMemo(
    () =>
      deriveLocationNotificationState(
        stateSnapshot,
        enabled ? uid : null,
        Date.now(),
      ),
    // `tick` re-evaluates pending request deadlines after expiry timers fire.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stateSnapshot, enabled, uid, tick],
  );

  const nextPendingRequestExpiryAtMs =
    notificationState?.nextPendingRequestExpiryAtMs ?? null;
  useEffect(() => {
    if (nextPendingRequestExpiryAtMs === null) return;
    // One millisecond beyond the inclusive deadline avoids a timer callback
    // racing the same exact clock value that still produced the cached count.
    const delay = Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(0, nextPendingRequestExpiryAtMs - Date.now() + 1),
    );
    const timeoutId = window.setTimeout(
      () => setTick((value) => value + 1),
      delay,
    );
    return () => window.clearTimeout(timeoutId);
  }, [nextPendingRequestExpiryAtMs]);

  useEffect(() => {
    const bump = () => setTick((value) => value + 1);
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") bump();
    };
    const unsubscribeLocationState = subscribeToOneLocationStateChanges(
      (detail) => {
        if (detail.userId === uid && detail.domains.includes("workspace")) {
          bump();
        }
      },
    );
    window.addEventListener(ONE_LOCATION_GRANT_OPENED_EVENT, bump);
    window.addEventListener(ONE_LOCATION_GRANT_UNWATCHED_EVENT, bump);
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, bump);
    window.addEventListener("focus", bump);
    window.addEventListener("online", bump);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      unsubscribeLocationState();
      window.removeEventListener(ONE_LOCATION_GRANT_OPENED_EVENT, bump);
      window.removeEventListener(ONE_LOCATION_GRANT_UNWATCHED_EVENT, bump);
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, bump);
      window.removeEventListener("focus", bump);
      window.removeEventListener("online", bump);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [uid]);

  const activeGrantIds = useMemo(
    () => notificationState?.receivedGrantIds ?? [],
    [notificationState],
  );
  const pendingIncomingRequests = notificationState?.pendingIncomingRequests ?? 0;

  return useMemo(() => {
    if (!uid || !enabled) return 0;
    const unopenedShares = activeGrantIds.filter(
      (id) => !isOneLocationGrantOpened(uid, id),
    ).length;
    return unopenedShares + pendingIncomingRequests;
    // `tick` re-runs the filter after an open event (localStorage changed).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGrantIds, enabled, pendingIncomingRequests, uid, tick]);
}
