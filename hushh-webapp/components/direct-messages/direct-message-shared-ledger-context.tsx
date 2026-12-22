"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Thread/owner-scoped cached ledger context for native People Messaging cards
 * (#10600 Phase 1a).
 *
 * Eliminates N+1 per-card ledger storms:
 * - Multiple `[info-request:<bundleId>]` cards share one cached Consent Center
 *   read (no `force: true`, no per-card `focus` listeners) plus an owner-scoped
 *   bundle cache invalidated on `CONSENT_STATE_CHANGED_EVENT`.
 * - Multiple `[location-share:<grantId>]` cards share `OneLocationStateResource`
 *   (deduplicated in-flight + memory cache, invalidated on non-read
 *   `FEED_STATE_CHANGED_EVENT`).
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import {
  ConsentCenterService,
  type ConsentCenterEntry,
} from "@/lib/services/consent-center-service";
import {
  PersonProfileService,
  type InformationRequestBundle,
} from "@/lib/services/person-profile-service";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { CacheService } from "@/lib/services/cache-service";
import type { OneLocationGrant, OneLocationReplacedGrant, OneLocationState } from "@/lib/one-location/types";
import {
  FEED_STATE_CHANGED_EVENT,
  feedStateChangeReason,
} from "@/lib/feed/feed-events";

export type SharedConsentLedgerValue = {
  entries: ConsentCenterEntry[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  revision: number;
  ensureLoaded: () => Promise<void>;
  ensureBundleLoaded: (bundleId: string) => Promise<void>;
  refresh: () => Promise<void>;
  getOwnerBundle: (bundleId: string) => Promise<InformationRequestBundle | null>;
  invalidateOwnerBundle: (bundleId: string) => void;
};

export type SharedLocationLedgerValue = {
  state: OneLocationState | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  ensureLoaded: () => Promise<void>;
  refresh: () => Promise<void>;
  applyOwnerGrant: (grant: OneLocationGrant, replacedGrants?: OneLocationReplacedGrant[]) => void;
};

export type SharedAnswerCardLedgerValue = {
  read: (requestId: string) => unknown;
  write: (requestId: string, snapshot: unknown) => void;
};

type SharedLedgerContextValue = {
  consent: SharedConsentLedgerValue;
  location: SharedLocationLedgerValue;
  answerCards: SharedAnswerCardLedgerValue;
};

export const DirectMessageSharedLedgerContext =
  createContext<SharedLedgerContextValue | null>(null);

export function DirectMessageSharedLedgerProvider({
  children,
}: {
  children: ReactNode;
}) {
  const { user, userId } = useAuth();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);

  // --- Shared Consent Center + Owner Bundle cache ---
  const [consentEntries, setConsentEntries] = useState<ConsentCenterEntry[]>([]);
  const [consentLoaded, setConsentLoaded] = useState(false);
  const [consentLoading, setConsentLoading] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [consentRevision, setConsentRevision] = useState(0);
  const consentGenerationRef = useRef(0);
  const consentInFlightRef = useRef<Promise<void> | null>(null);
  const inFlightConsentForceRef = useRef(false);
  const consentDemandedRef = useRef(false);
  const consentLoadedRef = useRef(false);
  const consentEntriesRef = useRef<ConsentCenterEntry[]>([]);
  const checkedBundleMissesRef = useRef<Set<string>>(new Set());
  const ownerBundlesRef = useRef<Map<string, InformationRequestBundle>>(new Map());
  const ownerBundleInFlightRef = useRef<
    Map<string, Promise<InformationRequestBundle | null>>
  >(new Map());
  const ownerBundleVersionsRef = useRef<Map<string, number>>(new Map());

  // --- Shared OneLocationStateResource state ---
  const [locationState, setLocationState] = useState<OneLocationState | null>(() =>
    userId && isVaultUnlocked
      ? OneLocationStateResource.readPresentation(userId)
      : null,
  );
  const [locationLoaded, setLocationLoaded] = useState(false);
  const [locationLoading, setLocationLoading] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const locationGenerationRef = useRef(0);
  const locationInFlightRef = useRef<Promise<void> | null>(null);
  const locationDemandedRef = useRef(false);
  const ownerScopeKey = `${userId ?? ""}|${vaultOwnerToken ?? ""}|${isVaultUnlocked}`;
  const currentScopeRef = useRef(ownerScopeKey);
  const answerCardCacheRef = useRef<{ scope: string; entries: Map<string, unknown> }>({
    scope: ownerScopeKey,
    entries: new Map(),
  });
  const readAnswerCard = useCallback((requestId: string): unknown => {
    if (answerCardCacheRef.current.scope !== currentScopeRef.current) return null;
    return answerCardCacheRef.current.entries.get(requestId) ?? null;
  }, []);
  const writeAnswerCard = useCallback((requestId: string, snapshot: unknown): void => {
    if (answerCardCacheRef.current.scope !== currentScopeRef.current) {
      answerCardCacheRef.current = { scope: currentScopeRef.current, entries: new Map() };
    }
    if (answerCardCacheRef.current.entries.size > 64) {
      const oldestKey = answerCardCacheRef.current.entries.keys().next().value;
      if (oldestKey) answerCardCacheRef.current.entries.delete(oldestKey);
    }
    answerCardCacheRef.current.entries.set(requestId, snapshot);
  }, []);
  currentScopeRef.current = ownerScopeKey;
  const prevConsentScopeRef = useRef(ownerScopeKey);
  const prevLocationScopeRef = useRef(ownerScopeKey);

  useEffect(() => {
    currentScopeRef.current = ownerScopeKey;
    return () => { currentScopeRef.current = ""; };
  }, [ownerScopeKey]);

  // Location and Messages read the same owner-scoped resource. Apply its
  // confirmed mutation synchronously; a background read only reconciles it.
  useEffect(() => {
    if (!userId || !isVaultUnlocked || !vaultOwnerToken) return;
    const key = OneLocationStateResource.key(userId);
    return CacheService.getInstance().subscribe(event => {
      if (currentScopeRef.current !== ownerScopeKey) return;
      if (event.type === "set" && event.key === key) {
        const snapshot = OneLocationStateResource.readPresentation(userId);
        if (!snapshot) return;
        locationGenerationRef.current += 1;
        locationInFlightRef.current = null;
        setLocationState(snapshot);
        setLocationLoaded(true);
        setLocationLoading(false);
        setLocationError(null);
      } else if (event.type === "clear" ||
        (event.type === "invalidate_user" && event.userId === userId) ||
        (event.type === "invalidate" && event.keys.includes(key) && !OneLocationStateResource.readPresentation(userId))) {
        locationGenerationRef.current += 1;
        locationInFlightRef.current = null;
        setLocationState(null);
        setLocationLoaded(false);
        setLocationLoading(false);
      }
    });
  }, [isVaultUnlocked, ownerScopeKey, userId, vaultOwnerToken]);

  // Reset owner-scoped caches only when auth or vault posture actually changes
  // (child effects run before parent effects on initial mount and must not be
  // cancelled/duplicated by a redundant mount-time reset).
  useEffect(() => {
    if (prevConsentScopeRef.current === ownerScopeKey) return;
    prevConsentScopeRef.current = ownerScopeKey;
    consentGenerationRef.current += 1;
    consentInFlightRef.current = null;
    inFlightConsentForceRef.current = false;
    consentDemandedRef.current = false;
    consentLoadedRef.current = false;
    consentEntriesRef.current = [];
    checkedBundleMissesRef.current.clear();
    ownerBundlesRef.current.clear();
    ownerBundleInFlightRef.current.clear();
    ownerBundleVersionsRef.current.clear();
    setConsentEntries([]);
    setConsentLoaded(false);
    setConsentLoading(false);
    setConsentError(null);
    setConsentRevision((rev) => rev + 1);
  }, [ownerScopeKey]);

  useEffect(() => {
    if (prevLocationScopeRef.current === ownerScopeKey) return;
    prevLocationScopeRef.current = ownerScopeKey;
    locationGenerationRef.current += 1;
    locationInFlightRef.current = null;
    locationDemandedRef.current = false;
    if (!userId || !isVaultUnlocked || !vaultOwnerToken) {
      setLocationState(null);
      setLocationLoaded(false);
      setLocationLoading(false);
      setLocationError(null);
      return;
    }
    const presentation = OneLocationStateResource.readPresentation(userId);
    setLocationState(presentation);
    setLocationLoaded(Boolean(presentation));
    setLocationError(null);
  }, [isVaultUnlocked, ownerScopeKey, userId, vaultOwnerToken]);

  const loadConsent = useCallback(
    async (options?: { force?: boolean }) => {
      if (!user || !userId) return;
      consentDemandedRef.current = true;
      const force = Boolean(options?.force);
      if (force) {
        consentGenerationRef.current += 1;
        consentInFlightRef.current = null;
        inFlightConsentForceRef.current = false;
      } else {
        if (consentInFlightRef.current) {
          return consentInFlightRef.current;
        }
        if (consentLoadedRef.current) return;
      }

      const gen = consentGenerationRef.current;
      inFlightConsentForceRef.current = force;
      let run: Promise<void> | null = null;
      run = (async () => {
        setConsentLoading(true);
        setConsentError(null);
        try {
          const idToken = await user.getIdToken();
          if (gen !== consentGenerationRef.current) return;
          const [incoming, history] = await Promise.all([
            ConsentCenterService.getCenter({
              idToken,
              userId,
              actor: "investor",
              view: "incoming",
              force,
            }).catch(() => null),
            ConsentCenterService.getCenter({
              idToken,
              userId,
              actor: "investor",
              view: "history",
              force,
            }).catch(() => null),
          ]);
          if (gen !== consentGenerationRef.current) return;
          if (!incoming && !history) {
            setConsentError("Live status is temporarily unavailable.");
            return;
          }
          const nextEntries = [
            ...(incoming?.incoming_requests ?? []),
            ...(incoming?.active_grants ?? []),
            ...(history?.history ?? []),
          ];
          consentEntriesRef.current = nextEntries;
          consentLoadedRef.current = true;
          setConsentEntries(nextEntries);
          setConsentLoaded(true);
        } catch {
          if (gen === consentGenerationRef.current) {
            setConsentError("Live status is temporarily unavailable.");
          }
        } finally {
          if (gen === consentGenerationRef.current) {
            setConsentLoading(false);
            if (consentInFlightRef.current === run) {
              consentInFlightRef.current = null;
              inFlightConsentForceRef.current = false;
            }
          }
        }
      })();
      consentInFlightRef.current = run;
      return run;
    },
    [user, userId],
  );

  const ensureConsentLoaded = useCallback(
    () => loadConsent({ force: false }),
    [loadConsent],
  );

  const ensureBundleLoaded = useCallback(
    async (bundleId: string) => {
      if (!user || !userId) return;
      consentDemandedRef.current = true;
      if (!consentLoadedRef.current) {
        await loadConsent({ force: false });
        return;
      }
      const normalized = String(bundleId || "").trim();
      if (consentInFlightRef.current) {
        const inFlightWasForce = inFlightConsentForceRef.current;
        await consentInFlightRef.current;
        if (inFlightWasForce && normalized) {
          checkedBundleMissesRef.current.add(normalized);
          return;
        }
      }
      if (!normalized) return;
      const hasBundle = consentEntriesRef.current.some(
        (entry) =>
          entry.bundle_id === normalized || entry.request_id === normalized,
      );
      if (hasBundle || checkedBundleMissesRef.current.has(normalized)) {
        return;
      }
      checkedBundleMissesRef.current.add(normalized);
      await loadConsent({ force: true });
    },
    [loadConsent, user, userId],
  );

  const refreshConsent = useCallback(async () => {
    consentGenerationRef.current += 1;
    checkedBundleMissesRef.current.clear();
    ownerBundlesRef.current.clear();
    ownerBundleInFlightRef.current.clear();
    ownerBundleVersionsRef.current.clear();
    consentInFlightRef.current = null;
    inFlightConsentForceRef.current = false;
    setConsentRevision((rev) => rev + 1);
    await loadConsent({ force: true });
  }, [loadConsent]);

  const getOwnerBundle = useCallback(
    async (bundleId: string): Promise<InformationRequestBundle | null> => {
      if (!vaultOwnerToken || !isVaultUnlocked) return null;
      const cached = ownerBundlesRef.current.get(bundleId);
      if (cached) return cached;
      const inFlight = ownerBundleInFlightRef.current.get(bundleId);
      if (inFlight) return inFlight;

      const gen = consentGenerationRef.current;
      const bundleVersion = ownerBundleVersionsRef.current.get(bundleId) ?? 0;
      const promise = PersonProfileService.getInformationRequest({
        bundleId,
        vaultOwnerToken,
      })
        .then((bundle) => {
          if (
            gen === consentGenerationRef.current &&
            (ownerBundleVersionsRef.current.get(bundleId) ?? 0) === bundleVersion
          ) {
            ownerBundlesRef.current.set(bundleId, bundle);
          }
          return bundle;
        })
        .finally(() => {
          if (ownerBundleInFlightRef.current.get(bundleId) === promise) {
            ownerBundleInFlightRef.current.delete(bundleId);
          }
        });
      ownerBundleInFlightRef.current.set(bundleId, promise);
      return promise;
    },
    [isVaultUnlocked, vaultOwnerToken],
  );

  const invalidateOwnerBundle = useCallback((bundleId: string) => {
    ownerBundleVersionsRef.current.set(
      bundleId,
      (ownerBundleVersionsRef.current.get(bundleId) ?? 0) + 1,
    );
    ownerBundlesRef.current.delete(bundleId);
    ownerBundleInFlightRef.current.delete(bundleId);
    setConsentRevision((rev) => rev + 1);
  }, []);

  const loadLocation = useCallback(
    async (options?: { force?: boolean }) => {
      if (!userId || !vaultOwnerToken || !isVaultUnlocked) return;
      locationDemandedRef.current = true;
      if (!options?.force && locationInFlightRef.current) {
        return locationInFlightRef.current;
      }
      if (options?.force) {
        locationGenerationRef.current += 1;
        locationInFlightRef.current = null;
        OneLocationStateResource.invalidate(userId);
      } else {
        const fresh = OneLocationStateResource.peek(userId);
        if (fresh?.data && !fresh.isStale) {
          setLocationState(fresh.data);
          setLocationLoaded(true);
          return;
        }
      }

      const gen = locationGenerationRef.current;
      let run: Promise<void> | null = null;
      run = (async () => {
        setLocationLoading(true);
        setLocationError(null);
        try {
          const next = await OneLocationStateResource.load(userId, () =>
            OneLocationService.getState(vaultOwnerToken),
          );
          if (gen !== locationGenerationRef.current) return;
          setLocationState(next);
          setLocationLoaded(true);
        } catch {
          if (gen === locationGenerationRef.current) {
            setLocationError("Location status is temporarily unavailable.");
          }
        } finally {
          if (gen === locationGenerationRef.current) {
            setLocationLoading(false);
            if (locationInFlightRef.current === run) {
              locationInFlightRef.current = null;
            }
          }
        }
      })();
      locationInFlightRef.current = run;
      return run;
    },
    [isVaultUnlocked, userId, vaultOwnerToken],
  );

  const ensureLocationLoaded = useCallback(
    () => loadLocation({ force: false }),
    [loadLocation],
  );

  const refreshLocation = useCallback(() => {
    locationGenerationRef.current += 1;
    locationInFlightRef.current = null;
    if (userId) {
      OneLocationStateResource.invalidate(userId);
    }
    return loadLocation({ force: true });
  }, [loadLocation, userId]);

  const applyOwnerGrant = useCallback(
    (grant: OneLocationGrant, replacedGrants?: OneLocationReplacedGrant[]) => {
      if (!userId || !isVaultUnlocked || !vaultOwnerToken || currentScopeRef.current !== ownerScopeKey) return;
      locationGenerationRef.current += 1;
      locationInFlightRef.current = null;
      setLocationLoading(false);

      const baseState =
        OneLocationStateResource.readPresentation(userId) ?? locationState;
      if (!baseState) {
        OneLocationStateResource.invalidate(userId);
        setLocationLoaded(false);
        if (locationDemandedRef.current) {
          void loadLocation({ force: true });
        }
        return;
      }

      if (replacedGrants !== undefined) {
        if (OneLocationStateResource.applyCreatedOwnerGrant(userId, grant, replacedGrants, baseState)) {
          setLocationState(OneLocationStateResource.readPresentation(userId));
          setLocationLoaded(true);
        } else {
          void loadLocation({ force: true });
        }
        return;
      }

      const mergedIntoResource = OneLocationStateResource.mergeOwnerGrant(
        userId,
        grant,
        baseState,
      );
      const exists = baseState.ownerGrants.some((item) => item.id === grant.id);
      const nextState: OneLocationState = {
        ...baseState,
        ownerGrants: exists
          ? baseState.ownerGrants.map((item) =>
              item.id === grant.id ? { ...item, ...grant } : item,
            )
          : [grant, ...baseState.ownerGrants],
      };
      if (!mergedIntoResource) {
        OneLocationStateResource.invalidate(userId);
        OneLocationStateResource.write(userId, nextState);
      }
      setLocationState(nextState);
      setLocationLoaded(true);
    },
    [isVaultUnlocked, loadLocation, locationState, ownerScopeKey, userId, vaultOwnerToken],
  );

  // Single thread-level subscription for consent mutations (no per-card focus storm).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onConsentChanged = () => {
      consentGenerationRef.current += 1;
      checkedBundleMissesRef.current.clear();
      ownerBundlesRef.current.clear();
      ownerBundleInFlightRef.current.clear();
      ownerBundleVersionsRef.current.clear();
      consentInFlightRef.current = null;
      inFlightConsentForceRef.current = false;
      setConsentRevision((rev) => rev + 1);
      if (consentDemandedRef.current) {
        void loadConsent({ force: true });
      }
    };
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onConsentChanged);
    return () => {
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onConsentChanged);
    };
  }, [loadConsent]);

  // Single thread-level subscription for non-read feed/location mutations.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFeedChanged = (event: Event) => {
      if (feedStateChangeReason(event) === "read") return;
      locationGenerationRef.current += 1;
      if (userId) OneLocationStateResource.invalidate(userId);
      locationInFlightRef.current = null;
      if (locationDemandedRef.current) {
        void loadLocation({ force: true });
      }
    };
    window.addEventListener(FEED_STATE_CHANGED_EVENT, onFeedChanged);
    return () => {
      window.removeEventListener(FEED_STATE_CHANGED_EVENT, onFeedChanged);
    };
  }, [loadLocation, userId]);

  const value = useMemo<SharedLedgerContextValue>(
    () => ({
      consent: {
        entries: consentEntries,
        loaded: consentLoaded,
        loading: consentLoading,
        error: consentError,
        revision: consentRevision,
        ensureLoaded: ensureConsentLoaded,
        ensureBundleLoaded,
        refresh: refreshConsent,
        getOwnerBundle,
        invalidateOwnerBundle,
      },
      location: {
        state: prevLocationScopeRef.current === ownerScopeKey ? locationState : null,
        loaded: prevLocationScopeRef.current === ownerScopeKey && locationLoaded,
        loading: locationLoading,
        error: locationError,
        ensureLoaded: ensureLocationLoaded,
        refresh: refreshLocation,
        applyOwnerGrant,
      },
      answerCards: {
        read: readAnswerCard,
        write: writeAnswerCard,
      },
    }),
    [
      applyOwnerGrant,
      consentEntries,
      consentError,
      consentLoaded,
      consentLoading,
      consentRevision,
      ensureBundleLoaded,
      ensureConsentLoaded,
      ensureLocationLoaded,
      getOwnerBundle,
      invalidateOwnerBundle,
      locationError,
      locationLoaded,
      locationLoading,
      locationState,
      ownerScopeKey,
      readAnswerCard,
      refreshConsent,
      refreshLocation,
      writeAnswerCard,
    ],
  );

  return (
    <DirectMessageSharedLedgerContext.Provider value={value}>
      {children}
    </DirectMessageSharedLedgerContext.Provider>
  );
}

export function useDirectMessageSharedLedger(): SharedLedgerContextValue | null {
  return useContext(DirectMessageSharedLedgerContext);
}
