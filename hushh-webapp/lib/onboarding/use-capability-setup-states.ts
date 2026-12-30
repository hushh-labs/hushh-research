"use client";

import { useCallback, useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";

import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { useAuth } from "@/lib/firebase/auth-context";
import { useVault } from "@/lib/vault/vault-context";
import type { ConsentCenterPageSummary } from "@/lib/services/consent-center-service";
import {
  resolveAllCapabilitySetupStates,
  type CapabilityStatus,
  type CapabilitySetupInputs,
} from "@/lib/services/capability-setup-state-service";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import {
  PRIVATE_MAIL_GRANTS_CHANGED,
  PRIVATE_GOOGLE_CONNECTOR_CHANGED,
  type PrivateGoogleConnectorChangedDetail,
} from "@/lib/services/private-google-connections";
import { subscribeCalendarConnectionChanged } from "@/lib/calendar/use-calendar-connection-status";
import { calendarConnection } from "@/lib/calendar/calendar-account-status";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import { KaiProfileService, type KaiProfileV2 } from "@/lib/services/finance-profile-service";
import {
  PreVaultUserStateService,
  type PreVaultUserState,
} from "@/lib/services/pre-vault-user-state-service";
import { AuthService } from "@/lib/services/auth-service";
import { CapabilityTourService } from "@/lib/services/capability-tour-service";
import { OneLocationService } from "@/lib/one-location/service";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { RiaService } from "@/lib/services/ria-service";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";

// Activity disconnects effects while hidden. Keep just a revision so a grant
// change during that gap invalidates the old indicators before the next paint.
let grantRevision = 0;
let watchingGrants = false;
const grantListeners = new Set<() => void>();

function grantsChanged() {
  grantRevision++;
  for (const listener of grantListeners) listener();
}

function subscribeGrants(listener: () => void) {
  if (!watchingGrants) {
    watchingGrants = true;
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, grantsChanged);
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, event => {
      const { detail } = event as CustomEvent<PrivateGoogleConnectorChangedDetail>;
      if (detail?.connector === "calendar") grantsChanged();
    });
    subscribeCalendarConnectionChanged(owner => {
      if (!owner || owner === snapshotValidatedAuthSessionOwner()?.userId) grantsChanged();
    });
    CacheService.getInstance().subscribeRemoval?.(matches => {
      const owner = snapshotValidatedAuthSessionOwner()?.userId;
      if (owner && matches(`gmail_connection_status_${owner}`)) grantsChanged();
    });
  }
  grantListeners.add(listener);
  return () => { grantListeners.delete(listener); };
}

function refreshWhenStill(refresh: () => void) {
  let cancel: (() => void) | undefined;
  const start = () => {
    if (isMotionActive()) cancel = afterMotion(start);
    else refresh();
  };
  start();
  return () => cancel?.();
}

function retainExplored(previous: ReadonlySet<string>, ids: readonly string[]) {
  return previous.size === ids.length && ids.every(id => previous.has(id))
    ? previous : new Set(ids);
}

/**
 * Read the bootstrap mirror and consent count by default. Only callers that
 * need exact setup indicators pay for profile, OAuth or RIA enrichment.
 *
 * A decrypted Kai profile stays in hook memory only. Never copy it to the
 * unencrypted bootstrap mirror.
 */
export interface UseCapabilitySetupStatesOptions {
  /** Resolve real vault-backed state (decrypts the Kai profile). Default false. */
  enrichVault?: boolean;
  /** Resolve OAuth connection status (Gmail and Calendar). Default false. */
  enrichOauth?: boolean;
  /** Resolve whether an RIA profile is onboarded (getOnboardingStatus). Default false. */
  enrichRia?: boolean;
}

export interface UseCapabilitySetupStatesResult {
  statuses: CapabilityStatus[];
  byId: Record<string, CapabilityStatus>;
  /** True until the always-on coarse inputs (bootstrap) have resolved once. */
  isLoading: boolean;
  /** True while opted-in enrichment (vault/oauth) is still in flight. */
  isEnriching: boolean;
  /**
   * Record that the user has explored an explore-only capability. Updates the
   * local store, optimistically flips the in-memory status to "Explored", and
   * best-effort mirrors the full set to the durable backend for cross-device.
   */
  markExplored: (capabilityId: string) => Promise<void>;
}

export function useCapabilitySetupStates(
  options: UseCapabilitySetupStatesOptions = {}
): UseCapabilitySetupStatesResult {
  const { enrichVault = false, enrichOauth = false, enrichRia = false } = options;

  const { userId: owner, loading, sessionVerificationRequired } = useAuth();
  const { isVaultUnlocked, getVaultKey, getVaultOwnerToken } = useVault();
  const userId = isVaultUnlocked ? owner : null;
  const paused = Boolean(userId && (loading || sessionVerificationRequired));
  // The roster owns refreshes. Keep only the last count in this keyed Dashboard session.
  const summaryKey = userId && !paused ? CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, "one:consents") : null;
  const [pendingConsents, setPendingConsents] = useState(() =>
    summaryKey ? CacheService.getInstance().peek<ConsentCenterPageSummary>(summaryKey)?.data?.counts?.pending ?? 0 : 0,
  );
  const revision = useSyncExternalStore(subscribeGrants, () => grantRevision, () => 0);

  const [preVaultState, setPreVaultState] = useState<PreVaultUserState | null>(
    () => userId && !paused ? PreVaultUserStateService.getCachedBootstrapState?.(userId) ?? null : null,
  );
  const [bootstrapResolved, setBootstrapResolved] = useState(preVaultState !== null);
  const [bootstrapOwnerId, setBootstrapOwnerId] = useState<string | null>(
    () => (preVaultState ? userId : null),
  );
  const [kaiProfile, setKaiProfile] = useState<KaiProfileV2 | null>(null);
  const [oauth, setOauth] = useState<{
    revision: number;
    connections: Partial<Record<string, boolean>>;
  } | null>(null);
  const oauthConnections = oauth?.revision === revision ? oauth.connections : undefined;
  // Opted-in enrichment starts unresolved. Initializing these to `false`
  // briefly published coarse statuses as final, which made completed setup
  // tiles jump from Remaining to Complete after the first effects ran.
  const [enrichingVault, setEnrichingVault] = useState(enrichVault);
  const [enrichingOauth, setEnrichingOauth] = useState(enrichOauth);
  const [enrichingRia, setEnrichingRia] = useState(enrichRia);
  const [enrichingLocation, setEnrichingLocation] = useState(false);
  const [exploredIds, setExploredIds] = useState<ReadonlySet<string>>(
    () => new Set<string>()
  );
  // Location readiness: undefined until we've fetched (or while vault locked).
  const [locationRecipientKeyReady, setLocationRecipientKeyReady] = useState<
    boolean | undefined
  >(undefined);
  const [locationReadinessOwner, setLocationReadinessOwner] = useState<string | null>(null);
  // RIA onboarded: undefined until we've fetched (or when not opted in).
  const [riaOnboarded, setRiaOnboarded] = useState<boolean | undefined>(
    undefined
  );

  // ---- ALWAYS: coarse pre-vault mirror ------------------------------------
  useEffect(() => {
    if (paused) return;
    if (!userId) {
      setPendingConsents(0);
      setPreVaultState(null);
      setBootstrapResolved(false);
      setBootstrapOwnerId(null);
      return;
    }
    let cancelled = false;
    const cache = CacheService.getInstance();
    const cacheKey = CACHE_KEYS.PRE_VAULT_BOOTSTRAP(userId);
    const readCount = () => {
      if (!summaryKey) return;
      const count = cache.peek<ConsentCenterPageSummary>(summaryKey)?.data?.counts?.pending;
      if (typeof count === "number") setPendingConsents(count);
    };
    readCount();
    const cached =
      PreVaultUserStateService.getCachedBootstrapState?.(userId) ?? null;
    if (cached) {
      setPreVaultState(cached);
      setBootstrapResolved(true);
      setBootstrapOwnerId(userId);
    } else {
      setPreVaultState(null);
      setBootstrapResolved(false);
      setBootstrapOwnerId(null);
    }
    const cancel = refreshWhenStill(() => PreVaultUserStateService.bootstrapState(userId)
      .then((state) => {
        if (!cancelled) {
          setPreVaultState(state);
          setBootstrapOwnerId(userId);
        }
      })
      .catch(() => {
        // Leave preVaultState null → resolver yields `unknown`, never a
        // fabricated default. A bootstrap blip must not re-trigger setup flows.
        if (!cancelled) setPreVaultState(null);
      })
      .finally(() => {
        if (!cancelled) {
          // The snapshot belongs to this account even when the request failed.
          // Publishing the owner lets the resolver expose an honest `unknown`
          // state instead of trapping the setup hub in a permanent loader.
          setBootstrapOwnerId(userId);
          setBootstrapResolved(true);
        }
      }));
    const unsubscribe = cache.subscribe((event) => {
      if (event.type === "set" && event.key === summaryKey) readCount();
      if (event.type === "set" && event.key === cacheKey) {
        const next =
          PreVaultUserStateService.getCachedBootstrapState?.(userId) ?? null;
        if (!cancelled && next) {
          setPreVaultState(next);
          setBootstrapResolved(true);
          setBootstrapOwnerId(userId);
        }
      }
    });
    return () => {
      cancelled = true;
      cancel();
      unsubscribe();
    };
  }, [paused, summaryKey, userId]);

  // ---- ALWAYS: explore-only tour set (local-first, cheap) -----------------
  // Local store is the source of truth; load it immediately so explore-only
  // tiles resolve correctly on first paint. Cost is a single Preferences read.
  useEffect(() => {
    if (paused) return;
    if (!userId) {
      setExploredIds(new Set<string>());
      return;
    }
    let cancelled = false;
    const cancel = refreshWhenStill(() => CapabilityTourService.loadExploredIds(userId)
      .then((ids) => {
        if (!cancelled) setExploredIds(prev => retainExplored(prev, ids));
      })
      .catch(() => {
        // Read failure → treat as nothing explored (tiles stay "Explore"),
        // never crash the resolver.
        if (!cancelled) setExploredIds(prev => retainExplored(prev, []));
      }));
    return () => {
      cancel();
      cancelled = true;
    };
  }, [paused, userId]);

  // ---- ALWAYS: fold the durable backend mirror into the explored set ------
  // Once the bootstrap mirror resolves, union any server-recorded explored ids
  // (cross-device) into the local set so a capability explored on another
  // device shows as "Explored" here too. Union semantics: never drop a locally
  // explored id because of a stale server snapshot.
  useEffect(() => {
    if (paused) return;
    if (!userId) return;
    const serverIds = preVaultState?.setupCapabilityIds;
    if (!serverIds || serverIds.length === 0) return;
    let cancelled = false;
    const cancel = refreshWhenStill(() => CapabilityTourService.mergeFromServer(userId, serverIds)
      .then((state) => {
        if (!cancelled) setExploredIds(prev => retainExplored(prev, state.exploredIds));
      })
      .catch(() => {
        // Local set remains authoritative on this device.
      }));
    return () => {
      cancel();
      cancelled = true;
    };
  }, [paused, userId, preVaultState?.setupCapabilityIds]);

  // ---- OPT-IN: decrypted Kai profile (vault-backed) -----------------------
  useEffect(() => {
    if (paused) return;
    if (!enrichVault || !userId || !isVaultUnlocked) {
      setKaiProfile(null);
      setEnrichingVault(false);
      return;
    }
    const vaultKey = getVaultKey();
    if (!vaultKey) {
      setKaiProfile(null);
      setEnrichingVault(false);
      return;
    }
    let cancelled = false;
    setEnrichingVault(true);
    KaiProfileService.getProfile({
      userId,
      vaultKey,
      vaultOwnerToken: getVaultOwnerToken() ?? undefined,
    })
      .then((profile) => {
        if (!cancelled) setKaiProfile(profile);
      })
      .catch(() => {
        // Leave null → finance falls back to the coarse mirror, never guesses.
        if (!cancelled) setKaiProfile(null);
      })
      .finally(() => {
        if (!cancelled) setEnrichingVault(false);
      });
    return () => {
      cancelled = true;
    };
  }, [paused, enrichVault, userId, isVaultUnlocked, getVaultKey, getVaultOwnerToken]);

  // ---- OPT-IN: OAuth connection status ------------------------------------
  useEffect(() => {
    if (paused) return;
    if (!enrichOauth || !userId) {
      setOauth(null);
      setEnrichingOauth(false);
      return;
    }
    let cancelled = false;
    const cancel = refreshWhenStill(async () => {
      const next: Partial<Record<string, boolean>> = {};
      try {
        const idToken = await AuthService.getIdToken();
        if (cancelled || revision !== grantRevision) return;
        if (idToken && isOneCapabilityEnabled("gmail")) {
          const gmail = await GmailReceiptsService.getStatus({ idToken, userId }).catch(
            () => null
          );
          if (gmail) next.gmail = gmail.connected === true && gmail.revoked !== true;
        }
        if (cancelled || revision !== grantRevision) return;
        if (idToken && isOneCapabilityEnabled("calendar")) {
          const calendar = await GoogleCalendarService.status(idToken, userId).catch(
            () => null,
          );
          if (calendar) {
            next.calendar = calendarConnection(calendar).connected;
          }
        }
      } catch {
        // Absent key → resolver reports `blocked` on oauth (honest, actionable).
      }
      if (cancelled || revision !== grantRevision) return;
      setOauth(previous => previous?.revision === revision &&
        previous.connections.gmail === next.gmail && previous.connections.calendar === next.calendar
        ? previous : { revision, connections: next });
      setEnrichingOauth(false);
    });
    return () => {
      cancelled = true;
      cancel();
    };
  }, [paused, enrichOauth, userId, revision]);

  // ---- WHEN UNLOCKED: location recipient-key readiness --------------------
  // Join the same post-unlock key provisioning as the global warm path. A
  // state read racing that write must not permanently report missing setup.
  const locationResolved = useEffectEvent(() =>
    locationReadinessOwner === userId && locationRecipientKeyReady !== undefined
  );
  useEffect(() => {
    if (paused) return;
    if (!userId || !isVaultUnlocked) {
      setLocationRecipientKeyReady(undefined);
      setEnrichingLocation(false);
      return;
    }
    if (!getVaultOwnerToken() || !getVaultKey()) {
      setLocationRecipientKeyReady(undefined);
      setEnrichingLocation(false);
      return;
    }
    let cancelled = false;
    let pending = false;
    let complete = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    if (!locationResolved()) setLocationRecipientKeyReady(undefined);
    setLocationReadinessOwner(userId);
    const delays = [1_000, 3_000, 10_000];
    const check = async () => {
      if (cancelled || pending || complete) return;
      const token = getVaultOwnerToken();
      const vaultKey = getVaultKey();
      if (!token || !vaultKey) return;
      pending = true;
      if (!locationResolved()) setEnrichingLocation(true);
      try {
        if (shouldSkipReviewerBackgroundWritesForAutomation()) {
          const state = await OneLocationService.getState(token);
          if (!cancelled) setLocationRecipientKeyReady(Boolean(state.myRecipientKey?.keyId));
        } else {
          const key = await bootstrapCurrentUserLocationRecipientKey({ userId, vaultOwnerToken: token, vaultKey, strictRecovery: true });
          if (!cancelled) setLocationRecipientKeyReady(Boolean(key.keyId && key.publicKeyJwk));
        }
        complete = true;
      } catch {
        if (!cancelled) {
          // A failed recovery is unknown, never proof that onboarding is absent.
          setLocationRecipientKeyReady(undefined);
          if (attempt < delays.length) retryTimer = setTimeout(check, delays[attempt++]);
        }
      } finally {
        pending = false;
        if (!cancelled) setEnrichingLocation(false);
      }
    };
    const resume = () => { if (document.visibilityState === "visible") void check(); };
    const cancel = refreshWhenStill(check);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      cancelled = true;
      cancel();
      clearTimeout(retryTimer);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [paused, userId, isVaultUnlocked, getVaultOwnerToken, getVaultKey]);

  // ---- OPT-IN: RIA onboarded status ---------------------------------------
  // One lightweight, cached `getOnboardingStatus` so the RIA tile reads "Ready"
  // (→ Complete) once an RIA profile exists — mirroring how location auto-
  // completes from its recipient key. Not vault-gated (the profile exists
  // regardless of unlock). Any failure leaves `undefined` so the resolver falls
  // back to the honest vault-gated state instead of fabricating one.
  useEffect(() => {
    if (paused) return;
    if (!enrichRia || !userId) {
      setRiaOnboarded(undefined);
      setEnrichingRia(false);
      return;
    }
    let cancelled = false;
    const cancel = refreshWhenStill(async () => {
      try {
        const idToken = await AuthService.getIdToken();
        if (cancelled) return;
        if (!idToken) {
          setRiaOnboarded(undefined);
          return;
        }
        const status = await RiaService.getOnboardingStatus(idToken, {
          userId,
        }).catch(() => null);
        if (!cancelled) {
          setRiaOnboarded(status ? status.exists === true : undefined);
        }
      } catch {
        if (!cancelled) setRiaOnboarded(undefined);
      } finally {
        if (!cancelled) setEnrichingRia(false);
      }
    });
    return () => {
      cancelled = true;
      cancel();
    };
  }, [paused, enrichRia, userId]);

  const markExplored = useCallback(
    async (capabilityId: string) => {
      const id = capabilityId.trim();
      if (paused || !userId || id.length === 0) return;
      // Optimistic: flip the in-memory status immediately so the tile reads
      // "Explored" without waiting on storage.
      setExploredIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      // Local store is the source of truth; persist there first.
      const state = await CapabilityTourService.markExplored(userId, id).catch(
        () => null
      );
      const nextIds = state?.exploredIds ?? [id];
      // Best-effort durable mirror for cross-device. A failure leaves the local
      // copy authoritative on this device.
      PreVaultUserStateService.syncSetupCapabilities(userId, nextIds).catch(() => {
        // swallow — local copy already recorded the exploration.
      });
    },
    [paused, userId]
  );

  const inputs = useMemo<CapabilitySetupInputs>(
    () => !userId ? {
      isAuthenticated: Boolean(owner),
      isVaultUnlocked: false,
      preVaultState: null,
      pendingConsents: 0,
    } : ({
      isAuthenticated: Boolean(userId),
      isVaultUnlocked,
      preVaultState,
      kaiProfile,
      pendingConsents,
      oauthConnections,
      exploredCapabilityIds: exploredIds,
      locationRecipientKeyReady: locationReadinessOwner === userId ? locationRecipientKeyReady : undefined,
      riaOnboarded,
    }),
    [
      owner,
      userId,
      isVaultUnlocked,
      preVaultState,
      kaiProfile,
      pendingConsents,
      oauthConnections,
      exploredIds,
      locationRecipientKeyReady,
      locationReadinessOwner,
      riaOnboarded,
    ]
  );

  const statuses = useMemo(() => resolveAllCapabilitySetupStates(inputs), [inputs]);

  const byId = useMemo(() => {
    const map: Record<string, CapabilityStatus> = {};
    for (const status of statuses) map[status.id] = status;
    return map;
  }, [statuses]);

  return {
    statuses,
    byId,
    isLoading: Boolean(userId) && (bootstrapOwnerId !== userId || !bootstrapResolved),
    isEnriching:
      enrichingVault || enrichingOauth || enrichingRia || enrichingLocation,
    markExplored,
  };
}
