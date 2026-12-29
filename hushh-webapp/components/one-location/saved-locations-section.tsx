"use client";

import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { NativeLocationLayer } from "./redesign/native-location-workspace";
import { SavedLocationCategoryIcon, savedLocationCategoryPresentation } from "./saved-location-category-icon";
import { checkedInPlaceCategory, type CheckedInPlaceCategory } from "@/lib/one-location/nearby-places";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronRight,
  Loader2,
  MapPin,
  Pencil,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Star,
  Trash2,
} from "@/components/icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ROUTES } from "@/lib/navigation/routes";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { SaveLocationModal } from "@/components/one-location/onboarding/save-location-modal";
import type { PickedLocation } from "@/components/one-location/onboarding/location-picker-map";
import { LocationPermissionRecoveryCard } from "./location-permission-recovery-card";
import { SectionLabel } from "@/components/app-ui/typography";
import { FRESH_FIX_MAX_AGE_MS, isLocationPermissionDeniedError, isUsableFixAge } from "@/lib/one-location/location-readiness";
import { GOOGLE_MAPS_RENDERER_CONSENT_VERSION } from "@/lib/one-location/map-renderer-consent";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { useAuth } from "@/lib/firebase/auth-context";
import {
  addSavedLocation,
  duplicateSavedLocationMessage,
  DuplicateSavedLocationError,
  findDuplicateSavedLocation,
  favoriteSavedLocation,
  loadSavedLocations,
  peekSavedLocations,
  removeSavedLocation,
  sortSavedLocationsForDisplay,
  type SavedLocation,
  type SavedLocationCategory,
  updateSavedLocation,
  updateSavedLocationAddress,
  LOCATION_PKM_DOMAIN,
} from "@/lib/one-location/saved-locations";
import { useVaultUnlockGeneration } from "@/lib/one-location/use-vault-unlock-generation";
import { usePkmDomainChangeRevision } from "@/lib/pkm/use-pkm-domain-change-revision";
import { useOneLocationMapPreferences } from "@/lib/one-location/use-one-location-map-preferences";
import {
  buildSavedLocationAddress,
  inferPostalCode,
  type SavedLocationAddressDetails,
} from "@/lib/one-location/saved-location-address";

import {
  readOneLocationControlState,
  updateOneLocationControlState,
} from "@/lib/one-location/location-control-state";
import { LocationAccountSettingsResource, resumeLocationUpdates } from "@/lib/location/account-settings";
import { LocationBus } from "@/lib/one-location/location-bus";
import { OneLocationService } from "@/lib/one-location/service";
import type { PlainLocationPoint } from "@/lib/one-location/types";
import { useOneLocationControlState } from "@/lib/one-location/use-location-control-state";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";
import { takeReservedOfferPrefill } from "@/lib/pkm/reserved-offer";
import { splitCheckInPlaceLabel } from "@/lib/one-location/check-in-place-label";

type SavedLocationsDisplaySession = {
  userId: string | null;
  vaultKey: string | null;
  unlockGeneration: number;
};
const EMPTY_SAVED_LOCATIONS: SavedLocation[] = [];

function peekSortedSavedLocations(
  userId: string | null | undefined,
  canDisplay: boolean,
): SavedLocation[] | null {
  if (!userId || !canDisplay) {
    return null;
  }
  try {
    if (typeof peekSavedLocations !== "function") {
      return null;
    }
    const peeked = peekSavedLocations(userId);
    return peeked ? sortSavedLocationsForDisplay(peeked) : null;
  } catch {
    return null;
  }
}

export type SavedLocationInitialDraft = {
  label?: string;
  latitude?: number;
  longitude?: number;
};

export function draftCategoryForLabel(label?: string): { category: SavedLocationCategory; label: string } {
  const trimmed = (label ?? "").trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "home" || normalized === "my home") return { category: "home", label: "Home" };
  if (normalized === "work" || normalized === "my work") return { category: "work", label: "Work" };
  return { category: "other", label: trimmed };
}

export function saveLocationFailureMessage(error: unknown): string {
  if (error instanceof DuplicateSavedLocationError) {
    return error.message;
  }
  const raw = error instanceof Error ? error.message.trim() : "";
  if (/vault|unlock|passphrase|key/i.test(raw)) {
    return "Unlock your vault to save this place.";
  }
  if (/network|fetch|timeout|offline|abort/i.test(raw)) {
    return "Could not reach your vault to save this place. Check your connection and try again.";
  }
  if (/address|coordinate|latitude|longitude|label/i.test(raw) && raw.length <= 140) {
    return raw;
  }
  return "Could not save this location. Please try again.";
}

export function SavedLocationsSection({
  nativeActive = false,
  onNativeBack,
  initialPlaceDraft,
  initialDeletePlaceLabel,
  deleteWithoutAsking = false,
}: {
  nativeActive?: boolean;
  onNativeBack?: () => void;
  initialPlaceDraft?: SavedLocationInitialDraft;
  initialDeletePlaceLabel?: string;
  /** The owner asked One to delete this place. It still asks unless exactly one place has that name. */
  deleteWithoutAsking?: boolean;
} = {}) {
  const [nativePage, setNativePage] = useState(0);
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const vaultUnlockGeneration = useVaultUnlockGeneration();
  const hasVaultDisplayAccess = Boolean(isVaultUnlocked && vaultKey);
  const pkmChangeRevision = usePkmDomainChangeRevision(
    userId,
    LOCATION_PKM_DOMAIN,
  );
  const {
    preferences: mapPreferences,
    refresh: refreshMapPreferences,
    commit: commitMapPreferences,
  } = useOneLocationMapPreferences({
    userId,
    vaultOwnerToken,
    isVaultUnlocked,
  });
  const locationControl = useOneLocationControlState(userId);
  const [resuming, setResuming] = useState(false);
  const initialPeekedRef = useRef<SavedLocation[] | null | undefined>(undefined);
  if (initialPeekedRef.current === undefined) {
    initialPeekedRef.current = peekSortedSavedLocations(userId, hasVaultDisplayAccess);
  }
  const [retainedLocations, setLocations] = useState<SavedLocation[]>(
    () => initialPeekedRef.current ?? EMPTY_SAVED_LOCATIONS,
  );
  const [locationsSession, setLocationsSession] =
    useState<SavedLocationsDisplaySession | null>(() =>
      initialPeekedRef.current !== null
        ? { userId, vaultKey, unlockGeneration: vaultUnlockGeneration }
        : null,
    );
  // Display ownership is bound to user + vaultKey + unlock generation so silent
  // vaultOwnerToken renewal preserves in-memory rows while vault lock or
  // account switch clears immediately.
  const locations =
    hasVaultDisplayAccess &&
    locationsSession?.userId === userId &&
    locationsSession?.vaultKey === vaultKey &&
    locationsSession?.unlockGeneration === vaultUnlockGeneration
      ? retainedLocations
      : EMPTY_SAVED_LOCATIONS;
  const [loadedUserId, setLoadedUserId] = useState<string | null>(() =>
    initialPeekedRef.current !== null && userId ? userId : null,
  );
  const [loading, setLoading] = useState<boolean>(() =>
    Boolean(userId && hasVaultDisplayAccess && initialPeekedRef.current === null),
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [favoritingId, setFavoritingId] = useState<string | null>(null);
  const [resolvedAddresses, setResolvedAddresses] = useState<
    Record<string, string | null>
  >({});
  const addressLookupsRef = useRef(new Set<string>());
  const categoryLookupsRef = useRef(new Set<string>());
  const [resolvedCategories, setResolvedCategories] = useState<Record<string, CheckedInPlaceCategory | null>>({});
  // One row open at a time: this is a short list a person scans, not a set of
  // panels they compare, and several open rows push the rest off the screen.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [repairingId, setRepairingId] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [saveLocationModalOpen, setSaveLocationModalOpen] = useState(false);
  const [saveLocationPoint, setSaveLocationPoint] =
    useState<PlainLocationPoint | null>(null);
  const [saveLocationAddress, setSaveLocationAddress] = useState<string | null>(
    null,
  );
  const [saveLocationAddressLoading, setSaveLocationAddressLoading] =
    useState(false);
  const [saveLocationSaving, setSaveLocationSaving] = useState(false);
  const [saveLocationError, setSaveLocationError] = useState<string | null>(null);
  const [locationBlocked, setLocationBlocked] = useState(false);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  // When set, the modal is editing an existing saved place (Settings edit flow)
  // instead of adding a new one. Holds the id + pre-fill values for the modal.
  const [editingLocation, setEditingLocation] = useState<SavedLocation | null>(
    null,
  );
  const handleRemoveRef = useRef<(id: string) => Promise<void>>(async () => undefined);
  const [pendingDeleteLocation, setPendingDeleteLocation] =
    useState<SavedLocation | null>(null);
  const consumedDeleteLabelRef = useRef<string | null>(null);
  const [rendererDisclosureAccepted, setRendererDisclosureAccepted] =
    useState(false);
  // A chat offer ("Add as Home in Location") hands its category and name over
  // in memory (lib/pkm/reserved-offer.ts). The owner still pins the place and
  // saves it here, with this screen's own writer.
  const [offerPrefill, setOfferPrefill] = useState<{
    category: SavedLocationCategory;
    label: string;
  } | null>(null);

  const vaultSessionRef = useRef({
    userId,
    vaultKey,
    vaultOwnerToken,
    unlockGeneration: vaultUnlockGeneration,
  });
  const locationsSessionRef = useRef<SavedLocationsDisplaySession | null>(
    locationsSession,
  );
  const previousDisplaySessionRef = useRef({
    userId,
    isVaultUnlocked,
    vaultKey,
    unlockGeneration: vaultUnlockGeneration,
  });
  const captureRequestIdRef = useRef(0);
  const addressResolutionIdRef = useRef(0);
  const reloadRequestIdRef = useRef(0);
  const pkmRevisionMountedRef = useRef(false);
  const consumedPlaceDraftRef = useRef<string | null>(null);
  const reconcileTaskRef = useRef<Promise<void> | null>(null);
  const reconcileQueuedRef = useRef(false);

  const discardPlaceDraft = useCallback(() => {
    captureRequestIdRef.current += 1;
    addressResolutionIdRef.current += 1;
    setCapturing(false);
    setEditingLocation(null);
    setOfferPrefill(null);
    setSaveLocationModalOpen(false);
    setSaveLocationPoint(null);
    setSaveLocationAddress(null);
    setSaveLocationAddressLoading(false);
    setSaveLocationError(null);
  }, []);

  const resetPrivatePlaces = useCallback(() => {
    discardPlaceDraft();
    setResuming(false);
    setLocations([]);
    setLocationsSession(null);
    setLoadError(null);
    setExpandedId(null);
    setSearchQuery("");
    setPendingDeleteLocation(null);
    setSaveLocationSaving(false);
    setLocationBlocked(false);
    setRemovingId(null);
    setFavoritingId(null);
    setRepairingId(null);
    setLoading(false);
  }, [discardPlaceDraft]);

  // Keep a "latest session" ref so async callbacks can detect when the vault
  // session changed mid-flight. Updated in an effect (not during render) to
  // satisfy the react-hooks/refs rule.
  useEffect(() => {
    vaultSessionRef.current = {
      userId,
      vaultKey,
      vaultOwnerToken,
      unlockGeneration: vaultUnlockGeneration,
    };
  }, [userId, vaultKey, vaultOwnerToken, vaultUnlockGeneration]);

  useEffect(() => {
    locationsSessionRef.current = locationsSession;
  }, [locationsSession]);

  // Only reset painted in-memory places when the owner, unlock state, vault
  // key, or unlock generation changes — never on initial warm mount and never
  // across silent vaultOwnerToken renewals.
  useEffect(() => {
    const prev = previousDisplaySessionRef.current;
    const changed =
      prev.userId !== userId ||
      prev.isVaultUnlocked !== isVaultUnlocked ||
      prev.vaultKey !== vaultKey ||
      prev.unlockGeneration !== vaultUnlockGeneration;
    previousDisplaySessionRef.current = {
      userId,
      isVaultUnlocked,
      vaultKey,
      unlockGeneration: vaultUnlockGeneration,
    };
    if (!changed) return;
    resetPrivatePlaces();
    addressLookupsRef.current.clear();
    categoryLookupsRef.current.clear();
    setResolvedAddresses({});
    setResolvedCategories({});
    if (userId && isVaultUnlocked && vaultKey) {
      const peeked = peekSortedSavedLocations(userId, true);
      if (peeked !== null) {
        const nextSession: SavedLocationsDisplaySession = {
          userId,
          vaultKey,
          unlockGeneration: vaultUnlockGeneration,
        };
        locationsSessionRef.current = nextSession;
        setLocations(peeked);
        setLocationsSession(nextSession);
        setLoadedUserId(userId);
        setLoading(false);
      } else {
        locationsSessionRef.current = null;
        setLoadedUserId(null);
        setLoading(true);
      }
    } else {
      locationsSessionRef.current = null;
      setLoadedUserId(userId ?? null);
      setLoading(false);
    }
  }, [
    isVaultUnlocked,
    resetPrivatePlaces,
    userId,
    vaultKey,
    vaultUnlockGeneration,
  ]);

  useEffect(() => {
    setRendererDisclosureAccepted(
      mapPreferences?.rendererConsentVersion ===
        GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
    );
  }, [mapPreferences]);

  const hasVaultAccess = Boolean(
    isVaultUnlocked && vaultKey && vaultOwnerToken,
  );
  const isCurrentDisplaySession = useCallback(
    (session: SavedLocationsDisplaySession) => {
      const current = vaultSessionRef.current;
      return (
        current.userId === session.userId &&
        current.vaultKey === session.vaultKey &&
        current.unlockGeneration === session.unlockGeneration
      );
    },
    [],
  );
  const isCurrentVaultSession = useCallback(
    (session: {
      userId: string | null;
      vaultKey: string | null;
      vaultOwnerToken: string | null;
      unlockGeneration?: number;
    }) => {
      const current = vaultSessionRef.current;
      return (
        current.userId === session.userId &&
        current.vaultKey === session.vaultKey &&
        current.vaultOwnerToken === session.vaultOwnerToken &&
        (session.unlockGeneration === undefined ||
          current.unlockGeneration === session.unlockGeneration)
      );
    },
    [],
  );

  const reload = useCallback(async () => {
    const requestId = ++reloadRequestIdRef.current;
    if (!userId) {
      locationsSessionRef.current = null;
      setLocations([]);
      setLocationsSession(null);
      setLoadedUserId(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    if (!isVaultUnlocked || !vaultKey) {
      locationsSessionRef.current = null;
      setLocations([]);
      setLocationsSession(null);
      setLoadedUserId(userId);
      setLoadError(null);
      setLoading(false);
      return;
    }
    if (!vaultOwnerToken) {
      // Vault remains unlocked while the owner token renews silently; keep
      // already-painted places on screen until the renewed token arrives.
      return;
    }

    const displaySession: SavedLocationsDisplaySession = {
      userId,
      vaultKey,
      unlockGeneration: vaultUnlockGeneration,
    };
    const alreadyHasSessionData =
      locationsSessionRef.current?.userId === displaySession.userId &&
      locationsSessionRef.current?.vaultKey === displaySession.vaultKey &&
      locationsSessionRef.current?.unlockGeneration ===
        displaySession.unlockGeneration;
    if (!alreadyHasSessionData) {
      setLoading(true);
    }
    setLoadError(null);
    try {
      const list = await loadSavedLocations({
        userId,
        vaultKey,
        vaultOwnerToken,
      });
      if (
        requestId !== reloadRequestIdRef.current ||
        !isCurrentDisplaySession(displaySession)
      ) return;
      const sorted = sortSavedLocationsForDisplay(list);
      locationsSessionRef.current = displaySession;
      setLocations(sorted);
      setLocationsSession(displaySession);
    } catch {
      if (
        requestId !== reloadRequestIdRef.current ||
        !isCurrentDisplaySession(displaySession)
      ) return;
      setLoadError("Saved locations could not be loaded. Try again.");
    } finally {
      if (
        requestId === reloadRequestIdRef.current &&
        isCurrentDisplaySession(displaySession)
      ) {
        setLoadedUserId(userId);
        setLoading(false);
      }
    }
  }, [
    isCurrentDisplaySession,
    isVaultUnlocked,
    userId,
    vaultKey,
    vaultOwnerToken,
    vaultUnlockGeneration,
  ]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!pkmRevisionMountedRef.current) {
      pkmRevisionMountedRef.current = true;
      return;
    }
    if (hasVaultAccess) void reload();
  }, [hasVaultAccess, pkmChangeRevision, reload]);

  // Legacy checkout saves omitted addresses. Resolve them on load, rather than
  // requiring a row click. These read-only results stay in the vault session.
  useEffect(() => {
    if (!hasVaultAccess || !userId || !vaultOwnerToken || loadedUserId !== userId) return;
    const displaySession: SavedLocationsDisplaySession = {
      userId,
      vaultKey,
      unlockGeneration: vaultUnlockGeneration,
    };
    const pending = locations.filter((location) => {
      if (location.address || (location.savedFrom !== "check_in" && !location.placeName)) return false;
      const key = `${location.id}:${location.latitude}:${location.longitude}`;
      if (addressLookupsRef.current.has(key)) return false;
      addressLookupsRef.current.add(key);
      return true;
    });
    // Bound provider traffic even when an owner has many older check-ins.
    const resolve = async () => {
      for (let location = pending.shift(); location; location = pending.shift()) {
        if (!isCurrentDisplaySession(displaySession)) return;
        try {
          const place = await OneLocationService.reverseGeocode({
            vaultOwnerToken,
            lat: location.latitude,
            lng: location.longitude,
          });
          const address = place.formattedAddress?.trim();
          if (!address) addressLookupsRef.current.delete(`${location.id}:${location.latitude}:${location.longitude}`);
          if (isCurrentDisplaySession(displaySession)) {
            const id = location.id;
            setResolvedAddresses((current) => ({ ...current, [id]: address || null }));
          }
        } catch {
          // The saved label's address remains visible if provider recovery fails.
          addressLookupsRef.current.delete(`${location.id}:${location.latitude}:${location.longitude}`);
          if (isCurrentDisplaySession(displaySession)) {
            const id = location.id;
            setResolvedAddresses((current) => ({ ...current, [id]: null }));
          }
        }
      }
    };
    void Promise.all([resolve(), resolve(), resolve()]);
  }, [
    hasVaultAccess,
    isCurrentDisplaySession,
    loadedUserId,
    locations,
    userId,
    vaultKey,
    vaultOwnerToken,
    vaultUnlockGeneration,
  ]);

  useEffect(() => {
    if (!hasVaultAccess) return;
    const reconcile = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) return;
      if (reconcileTaskRef.current) {
        reconcileQueuedRef.current = true;
        return;
      }
      const run = async () => {
        do {
          reconcileQueuedRef.current = false;
          await reload();
          await refreshMapPreferences();
        } while (reconcileQueuedRef.current);
      };
      const task = run().finally(() => {
        if (reconcileTaskRef.current === task) reconcileTaskRef.current = null;
      });
      reconcileTaskRef.current = task;
    };
    window.addEventListener("focus", reconcile);
    window.addEventListener("online", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    const removeLifecycle = appInteractionCoordinator.subscribeLifecycle(() => {
      if (appInteractionCoordinator.getLifecycleSnapshot().state === "active") {
        reconcile();
      }
    });
    return () => {
      window.removeEventListener("focus", reconcile);
      window.removeEventListener("online", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
      removeLifecycle();
    };
  }, [hasVaultAccess, refreshMapPreferences, reload]);

  useEffect(() => {
    if (hasVaultDisplayAccess) return;
    resetPrivatePlaces();
  }, [hasVaultDisplayAccess, resetPrivatePlaces]);

  useEffect(() => {
    if (!hasVaultAccess || !userId || !vaultOwnerToken || loadedUserId !== userId ||
      !rendererDisclosureAccepted || locationControl.paused) return;
    const displaySession: SavedLocationsDisplaySession = {
      userId,
      vaultKey,
      unlockGeneration: vaultUnlockGeneration,
    };
    let cancelled = false;
    const lookups = categoryLookupsRef.current;
    const requested = new Set<string>();
    const resolve = async () => {
      for (const location of locations) {
        if (cancelled || !isCurrentDisplaySession(displaySession)) return;
        if (location.savedFrom !== "check_in" || location.placeCategory || !location.placeId) continue;
        const key = `${location.id}:${location.placeId}`;
        if (lookups.has(key)) continue;
        lookups.add(key);
        requested.add(key);
        let category: CheckedInPlaceCategory | null = null;
        try {
          const details = await OneLocationService.placeDetails({ vaultOwnerToken, placeId: location.placeId });
          category = checkedInPlaceCategory(details.categories);
        } catch {
          // Older records remain readable while their provider metadata is unavailable.
        }
        requested.delete(key);
        if (cancelled || !isCurrentDisplaySession(displaySession)) return;
        // Retry unavailable metadata on the next focus/online reconciliation.
        // A recognized "other" category remains a successful, deduplicated lookup.
        if (!category) lookups.delete(key);
        setResolvedCategories((current) => ({ ...current, [key]: category }));
      }
    };
    void resolve();
    return () => {
      cancelled = true;
      requested.forEach((key) => lookups.delete(key));
    };
  }, [
    hasVaultAccess,
    isCurrentDisplaySession,
    loadedUserId,
    locationControl.paused,
    locations,
    rendererDisclosureAccepted,
    userId,
    vaultKey,
    vaultOwnerToken,
    vaultUnlockGeneration,
  ]);

  useEffect(() => {
    if (!expandedId) return;
    rowRefs.current[expandedId]?.scrollIntoView?.({
      block: "nearest",
      behavior: "smooth",
    });
  }, [expandedId]);

  useEffect(() => {
    if (locationControl.paused) discardPlaceDraft();
  }, [discardPlaceDraft, locationControl.paused]);

  useEffect(() => {
    if (locations.length < 3 && searchQuery) {
      setSearchQuery("");
    }
  }, [locations.length, searchQuery]);

  const handleResume = async () => {
    if (!userId || !vaultOwnerToken || !hasVaultAccess || resuming) return;
    if (!readOneLocationControlState(userId).paused) return;
    const session = { userId, vaultKey, vaultOwnerToken };
    setResuming(true);
    try {
      // A device-only pause has no server mutation. Keep Add blocked during
      // a timed pause until the account confirms it has ended.
      const previous = LocationAccountSettingsResource.peek(userId).settings;
      if (previous?.is_paused) {
        const updated = await resumeLocationUpdates(vaultOwnerToken);
        if (!isCurrentVaultSession(session)) return;
        if (LocationAccountSettingsResource.peek(userId).settings !== previous) return;
        LocationAccountSettingsResource.write(userId, updated);
        if (updated.is_paused) {
          toast.error("Location updates are still paused. Try again.");
          return;
        }
      }
      updateOneLocationControlState(userId, (current) => ({ ...current, paused: false }));
    } catch {
      if (isCurrentVaultSession(session)) toast.error("Could not resume location updates. Try again.");
    } finally {
      if (isCurrentVaultSession(session)) setResuming(false);
    }
  };

  const handleAdd = useCallback(async () => {
    if (!userId || !vaultKey || !vaultOwnerToken || capturing) {
      if (!hasVaultAccess) {
        toast.error("Unlock your vault before adding a saved location.", { className: connectTypography.toast });
      }
      return;
    }
    if (readOneLocationControlState(userId).paused) {
      toast.error("Resume Location before adding a saved place.", { className: connectTypography.toast });
      return;
    }

    addressResolutionIdRef.current += 1;
    setCapturing(true);
    setSaveLocationError(null);
    const captureRequestId = captureRequestIdRef.current + 1;
    captureRequestIdRef.current = captureRequestId;
    const session = { userId, vaultKey, vaultOwnerToken };
    try {
      // Reuse the already-captured fresh position when available so Settings ->
      // Add place opens immediately instead of hanging on a desktop GPS timeout.
      const busState = LocationBus.getState();
      const alreadyCaptured: PlainLocationPoint | null =
        busState.permission !== "denied" &&
        busState.snapshot &&
        isUsableFixAge(busState.snapshot.capturedAt, FRESH_FIX_MAX_AGE_MS)
          ? {
              latitude: busState.snapshot.latitude,
              longitude: busState.snapshot.longitude,
              accuracyM: busState.snapshot.accuracyM ?? null,
              capturedAt: busState.snapshot.capturedAt,
              sourcePlatform: busState.snapshot.sourcePlatform ?? "web",
            }
          : null;
      const point =
        alreadyCaptured ??
        (await OneLocationService.captureCurrentPosition({
          fresh: false,
          fastNetworkFallback: true,
        }));
      if (
        captureRequestIdRef.current !== captureRequestId ||
        !isCurrentVaultSession(session) ||
        readOneLocationControlState(userId).paused
      ) {
        return;
      }
      setLocationBlocked(false);
      // A successful explicit acquisition uses the same per-owner switch
      // state as the hub. A later pause was rejected by the guards above.
      updateOneLocationControlState(userId, (current) => ({
        ...current,
        selfPreviewEnabled: true,
      }));
      setSaveLocationPoint(point);
      setSaveLocationAddress(null);
      setSaveLocationAddressLoading(true);
      setSaveLocationModalOpen(true);
      const addressResolutionId = addressResolutionIdRef.current + 1;
      addressResolutionIdRef.current = addressResolutionId;

      try {
        const place = await OneLocationService.reverseGeocode({
          vaultOwnerToken,
          lat: point.latitude,
          lng: point.longitude,
        });
        if (
          captureRequestIdRef.current !== captureRequestId ||
          addressResolutionIdRef.current !== addressResolutionId ||
          !isCurrentVaultSession(session) ||
          readOneLocationControlState(userId).paused
        ) {
          return;
        }
        setSaveLocationAddress(
          (place.formattedAddress || place.name || "").trim() || null,
        );
      } catch {
        if (
          captureRequestIdRef.current !== captureRequestId ||
          addressResolutionIdRef.current !== addressResolutionId ||
          !isCurrentVaultSession(session)
        ) {
          return;
        }
        setSaveLocationAddress(null);
      } finally {
        if (
          captureRequestIdRef.current === captureRequestId &&
          addressResolutionIdRef.current === addressResolutionId &&
          isCurrentVaultSession(session)
        ) {
          setSaveLocationAddressLoading(false);
        }
      }
    } catch (error) {
      if (
        captureRequestIdRef.current !== captureRequestId ||
        !isCurrentVaultSession(session)
      ) {
        return;
      }
      if (isLocationPermissionDeniedError(error)) {
        setLocationBlocked(true);
        return;
      }
      // On non-denial GPS/network capture failures (e.g. desktop timeout), fall
      // back to opening the modal in manual place-search mode instead of failing
      // silently so the user can still search and save a place.
      setSaveLocationPoint(null);
      setSaveLocationAddress(null);
      setSaveLocationAddressLoading(false);
      setSaveLocationModalOpen(true);
    } finally {
      if (
        captureRequestIdRef.current === captureRequestId &&
        isCurrentVaultSession(session)
      ) {
        setCapturing(false);
      }
    }
  }, [
    capturing,
    hasVaultAccess,
    isCurrentVaultSession,
    userId,
    vaultKey,
    vaultOwnerToken,
  ]);

  const handleAddPreset = useCallback(
    (preset: { category: SavedLocationCategory; label: string }) => {
      setEditingLocation(null);
      setOfferPrefill(preset);
      void handleAdd();
    },
    [handleAdd],
  );

  const searchSavedPlaces = useCallback(
    async (input: string) => {
      if (!vaultOwnerToken) {
        throw new Error("Vault owner token required.");
      }
      return OneLocationService.placesAutocomplete({
        vaultOwnerToken,
        input,
      });
    },
    [vaultOwnerToken],
  );

  const selectSavedPlace = useCallback(
    async (placeId: string) => {
      if (!vaultOwnerToken) {
        throw new Error("Vault owner token required.");
      }
      const place = await OneLocationService.placeDetails({
        vaultOwnerToken,
        placeId,
      });
      if (
        !Number.isFinite(place.latitude) ||
        !Number.isFinite(place.longitude) ||
        place.latitude < -90 ||
        place.latitude > 90 ||
        place.longitude < -180 ||
        place.longitude > 180
      ) {
        throw new Error("The selected place did not return valid coordinates.");
      }
      const label = place.label.trim();
      if (!label) {
        throw new Error("The selected place did not return an address.");
      }
      addressResolutionIdRef.current += 1;
      const selectedPoint: PlainLocationPoint = {
        latitude: place.latitude,
        longitude: place.longitude,
        accuracyM: null,
        capturedAt: new Date().toISOString(),
        sourcePlatform: "web",
      };
      setSaveLocationPoint(selectedPoint);
      setSaveLocationAddress(label);
      setSaveLocationAddressLoading(false);
    },
    [vaultOwnerToken],
  );

  useEffect(() => {
    if (!userId || !hasVaultAccess || capturing || saveLocationModalOpen || locationControl.paused) return;
    const staged = takeReservedOfferPrefill({
      ownerUserId: userId,
      ownerFeature: "location",
      kind: "location_saved_place",
    });
    if (!staged) return;
    setEditingLocation(null);
    setOfferPrefill({ category: staged.category, label: staged.label });
    void handleAdd();
  }, [capturing, handleAdd, hasVaultAccess, locationControl.paused, saveLocationModalOpen, userId]);

  useEffect(() => {
    if (!userId || !hasVaultAccess || !initialDeletePlaceLabel?.trim()) return;
    if (loadedUserId !== userId || loading) return;
    const rawTarget = initialDeletePlaceLabel.trim();
    const deleteKey = `${userId}:${rawTarget.toLocaleLowerCase()}`;
    if (consumedDeleteLabelRef.current === deleteKey) return;
    consumedDeleteLabelRef.current = deleteKey;
    const norm = (value: string) => value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
    const needle = norm(rawTarget);
    const hit = locations.find(
      (loc) =>
        norm(loc.placeName || loc.label) === needle ||
        norm(loc.label) === needle ||
        norm(loc.placeName || loc.label).includes(needle),
    );
    const named = locations.filter(
      (loc) => norm(loc.placeName || loc.label) === needle || norm(loc.label) === needle,
    );
    if (deleteWithoutAsking && named.length === 1) {
      void handleRemoveRef.current(named[0]!.id);
    } else if (hit) {
      setExpandedId(hit.id);
      setPendingDeleteLocation(hit);
    } else {
      toast.info(`No saved place named “${rawTarget}” was found.`);
    }
  }, [deleteWithoutAsking, hasVaultAccess, initialDeletePlaceLabel, loadedUserId, loading, locations, userId]);

  useEffect(() => {
    if (!userId || !hasVaultAccess || !vaultOwnerToken || !initialPlaceDraft || locationControl.paused) return;
    const hasCoords =
      typeof initialPlaceDraft.latitude === "number" &&
      Number.isFinite(initialPlaceDraft.latitude) &&
      typeof initialPlaceDraft.longitude === "number" &&
      Number.isFinite(initialPlaceDraft.longitude);
    const hasLabel = Boolean(initialPlaceDraft.label?.trim());
    if (!hasCoords && !hasLabel) return;
    const draftKey = JSON.stringify([
      userId,
      initialPlaceDraft.label ?? "",
      hasCoords ? initialPlaceDraft.latitude : null,
      hasCoords ? initialPlaceDraft.longitude : null,
    ]);
    if (consumedPlaceDraftRef.current === draftKey) return;
    consumedPlaceDraftRef.current = draftKey;
    const prefill = draftCategoryForLabel(initialPlaceDraft.label);
    setEditingLocation(null);
    if (hasLabel) {
      setOfferPrefill(prefill);
    }
    if (!hasCoords) {
      void handleAdd();
      return;
    }
    const point: PlainLocationPoint = {
      latitude: initialPlaceDraft.latitude!,
      longitude: initialPlaceDraft.longitude!,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web",
    };
    const session = { userId, vaultKey, vaultOwnerToken };
    const addressResolutionId = addressResolutionIdRef.current + 1;
    addressResolutionIdRef.current = addressResolutionId;
    setSaveLocationPoint(point);
    setSaveLocationAddress(null);
    setSaveLocationAddressLoading(true);
    setSaveLocationModalOpen(true);
    void OneLocationService.reverseGeocode({
      vaultOwnerToken,
      lat: point.latitude,
      lng: point.longitude,
    })
      .then((place) => {
        if (
          addressResolutionIdRef.current !== addressResolutionId ||
          !isCurrentVaultSession(session)
        ) {
          return;
        }
        setSaveLocationAddress((place.formattedAddress || place.name || "").trim() || null);
      })
      .catch(() => {
        if (
          addressResolutionIdRef.current !== addressResolutionId ||
          !isCurrentVaultSession(session)
        ) {
          return;
        }
        setSaveLocationAddress(null);
      })
      .finally(() => {
        if (
          addressResolutionIdRef.current === addressResolutionId &&
          isCurrentVaultSession(session)
        ) {
          setSaveLocationAddressLoading(false);
        }
      });
  }, [handleAdd, hasVaultAccess, initialPlaceDraft, isCurrentVaultSession, locationControl.paused, userId, vaultKey, vaultOwnerToken]);

  const handleSave = useCallback(
    async (
      category: SavedLocationCategory,
      label: string,
      details?: SavedLocationAddressDetails,
      addressLine?: string | null,
    ) => {
      setSaveLocationError(null);
      if (!userId || !vaultKey || !vaultOwnerToken || !saveLocationPoint) {
        const message = "Unlock your vault and capture the location again.";
        setSaveLocationError(message);
        toast.error(message, { className: connectTypography.toast });
        return;
      }

      // Compose from the Address field the person just confirmed, NOT from
      // this component's `saveLocationAddress`. On an edit the latter holds
      // the previously composed line, so folding the details in again
      // prepended them to a string that already began with them -- "Flat 5C,
      // Flat 4B, Blue gate building, ..." growing on every save until it hit
      // the 300-character ceiling. The base is stored alongside so the next
      // edit rebuilds from parts instead of from the result.
      const baseAddress =
        addressLine === undefined ? saveLocationAddress : addressLine;
      const composedAddress = details
        ? buildSavedLocationAddress(baseAddress, details)
        : baseAddress;

      const editing = editingLocation;
      // Only guard against a *different* saved place occupying the same spot.
      // When editing, re-saving the same place must not trip the duplicate gate.
      const duplicate = findDuplicateSavedLocation(
        editing
          ? locations.filter((location) => location.id !== editing.id)
          : locations,
        saveLocationPoint,
      );
      if (duplicate) {
        const message = duplicateSavedLocationMessage(duplicate);
        setSaveLocationError(message);
        toast.error(message, { className: connectTypography.toast });
        return;
      }

      setSaveLocationSaving(true);
      const session = { userId, vaultKey, vaultOwnerToken, unlockGeneration: vaultUnlockGeneration };
      const displaySession: SavedLocationsDisplaySession = {
        userId,
        vaultKey,
        unlockGeneration: vaultUnlockGeneration,
      };
      try {
        const input = {
          category,
          label,
          latitude: saveLocationPoint.latitude,
          longitude: saveLocationPoint.longitude,
          address: composedAddress,
          addressBase: baseAddress,
          addressDetails: details ?? null,
        };
        const next = editing
          ? await updateSavedLocation({
              context: { userId, vaultKey, vaultOwnerToken },
              id: editing.id,
              input,
            })
          : await addSavedLocation({
              context: { userId, vaultKey, vaultOwnerToken },
              input,
            });
        if (!isCurrentVaultSession(session)) return;
        // Confirming a pin turns the live preview on, exactly as the onboarding
        // save path already does.
        //
        // Saving a place is the one action in the product where the owner has
        // just granted permission, let the device take a fix, dragged a pin to
        // their own doorstep and named it -- and then landed back on a hub whose
        // header switch read "Location off". Nothing here had ever gone through
        // `activateMyLocation`, so `selfPreviewEnabled` stayed false; a person
        // with no grants and no nearby presence has all three disjuncts behind
        // `locationEnabled` false, and the screen contradicted what they had
        // just done.
        //
        // Only the preview flag is written. `paused` is left exactly as it is,
        // so this can never resume a Location the owner deliberately paused --
        // `updateOneLocationControlState` already forces the preview back off
        // while paused, which keeps this fail-closed rather than fail-friendly.
        updateOneLocationControlState(userId, (current) => ({
          ...current,
          selfPreviewEnabled: true,
        }));
        addressResolutionIdRef.current += 1;
        locationsSessionRef.current = displaySession;
        setLocations(sortSavedLocationsForDisplay(next));
        setLocationsSession(displaySession);
        setSaveLocationModalOpen(false);
        setSaveLocationPoint(null);
        setEditingLocation(null);
        setOfferPrefill(null);
        setSaveLocationError(null);
        toast.success(
          editing ? "Location updated." : "Location saved securely.", { className: connectTypography.toast },
        );
      } catch (error) {
        if (!isCurrentVaultSession(session)) return;
        console.error("[SavedLocationsSection] Save place failed:", error);
        const message = saveLocationFailureMessage(error);
        setSaveLocationError(message);
        toast.error(message, { className: connectTypography.toast });
      } finally {
        if (isCurrentVaultSession(session)) {
          setSaveLocationSaving(false);
        }
      }
    },
    [
      editingLocation,
      saveLocationAddress,
      saveLocationPoint,
      locations,
      isCurrentVaultSession,
      userId,
      vaultKey,
      vaultOwnerToken,
      vaultUnlockGeneration,
    ],
  );

  // Open the same add/pin/details flow pre-filled to EDIT an existing place.
  const handleEditSavedLocation = useCallback(
    (location: SavedLocation) => {
      if (!hasVaultAccess) {
        toast.error("Unlock your vault before editing a saved location.", { className: connectTypography.toast });
        return;
      }
      addressResolutionIdRef.current += 1;
      captureRequestIdRef.current += 1;
      setEditingLocation(location);
      setSaveLocationError(null);
      setSaveLocationPoint({
        latitude: location.latitude,
        longitude: location.longitude,
        accuracyM: null,
        capturedAt: new Date().toISOString(),
        sourcePlatform: "web",
      });
      // The street address on its own where it was recorded. Places saved
      // before that was kept fall back to their composed line, which is the
      // closest thing they have to a base and is at least editable.
      setSaveLocationAddress(location.addressBase ?? location.address ?? null);
      setSaveLocationAddressLoading(false);
      setSaveLocationModalOpen(true);
    },
    [hasVaultAccess],
  );

  const handleRemove = useCallback(
    async (id: string) => {
      if (!userId || !vaultKey || !vaultOwnerToken || removingId) return;
      setRemovingId(id);
      const session = { userId, vaultKey, vaultOwnerToken, unlockGeneration: vaultUnlockGeneration };
      const displaySession: SavedLocationsDisplaySession = {
        userId,
        vaultKey,
        unlockGeneration: vaultUnlockGeneration,
      };
      try {
        const next = await removeSavedLocation({
          context: { userId, vaultKey, vaultOwnerToken },
          id,
        });
        if (!isCurrentVaultSession(session)) return;
        locationsSessionRef.current = displaySession;
        setLocations(sortSavedLocationsForDisplay(next));
        setLocationsSession(displaySession);
        toast.success("Saved location removed.", { className: connectTypography.toast });
      } catch {
        if (!isCurrentVaultSession(session)) return;
        toast.error("Could not remove this location. Please try again.", { className: connectTypography.toast });
      } finally {
        if (isCurrentVaultSession(session)) {
          setRemovingId(null);
        }
      }
    },
    [isCurrentVaultSession, removingId, userId, vaultKey, vaultOwnerToken, vaultUnlockGeneration],
  );
  useEffect(() => { handleRemoveRef.current = handleRemove; }, [handleRemove]);

  const handleFavorite = async (location: SavedLocation) => {
    if (!hasVaultAccess || !userId || !vaultKey || !vaultOwnerToken || favoritingId) return;
    setFavoritingId(location.id);
    const context = { userId, vaultKey, vaultOwnerToken };
    const session = { ...context, unlockGeneration: vaultUnlockGeneration };
    const displaySession: SavedLocationsDisplaySession = {
      userId,
      vaultKey,
      unlockGeneration: vaultUnlockGeneration,
    };
    try {
      const next = await favoriteSavedLocation({ context, id: location.id });
      if (!isCurrentVaultSession(session)) return;
      locationsSessionRef.current = displaySession;
      setLocations(sortSavedLocationsForDisplay(next));
      setLocationsSession(displaySession);
      setExpandedId(null);
      toast.success("Added to favorites.", { className: connectTypography.toast });
    } catch {
      if (isCurrentVaultSession(session)) toast.error("Couldn't add to favorites. Try again.", { className: connectTypography.toast });
    } finally {
      if (isCurrentVaultSession(session)) setFavoritingId(null);
    }
  };

  const handleRepairAddress = useCallback(
    async (location: SavedLocation) => {
      if (!userId || !vaultKey || !vaultOwnerToken || repairingId) return;
      setRepairingId(location.id);
      const session = { userId, vaultKey, vaultOwnerToken, unlockGeneration: vaultUnlockGeneration };
      const displaySession: SavedLocationsDisplaySession = {
        userId,
        vaultKey,
        unlockGeneration: vaultUnlockGeneration,
      };
      try {
        const place = await OneLocationService.reverseGeocode({
          vaultOwnerToken,
          lat: location.latitude,
          lng: location.longitude,
        });
        if (!isCurrentVaultSession(session)) return;
        const address = (place.formattedAddress || place.name || "").trim();
        if (!address) {
          toast.error("No street address was found for this location.", { className: connectTypography.toast });
          return;
        }
        const next = await updateSavedLocationAddress({
          context: { userId, vaultKey, vaultOwnerToken },
          id: location.id,
          address,
        });
        if (!isCurrentVaultSession(session)) return;
        locationsSessionRef.current = displaySession;
        setLocations(sortSavedLocationsForDisplay(next));
        setLocationsSession(displaySession);
        toast.success("Address updated.", { className: connectTypography.toast });
      } catch {
        if (!isCurrentVaultSession(session)) return;
        toast.error("Could not find the address. Please try again.", { className: connectTypography.toast });
      } finally {
        if (isCurrentVaultSession(session)) {
          setRepairingId(null);
        }
      }
    },
    [isCurrentVaultSession, repairingId, userId, vaultKey, vaultOwnerToken, vaultUnlockGeneration],
  );

  // Drag-to-pin confirm: adopt the owner-confirmed coordinate and address,
  // replacing the coarse GPS fix for the Settings "Add place" flow.
  const handlePickExactSavedLocation = useCallback((picked: PickedLocation) => {
    addressResolutionIdRef.current += 1;
    setSaveLocationPoint((current) => ({
      latitude: picked.latitude,
      longitude: picked.longitude,
      accuracyM: null,
      capturedAt: new Date().toISOString(),
      sourcePlatform: current?.sourcePlatform ?? "web",
    }));
    setSaveLocationAddress(picked.address);
    setSaveLocationAddressLoading(false);
  }, []);

  // "Locate me" inside the map picker — re-centre on a current fix.
  const locateMeForSavedLocation = useCallback(async () => {
    try {
      const point = await OneLocationService.captureCurrentPosition({
        fresh: true,
        requireMeasurement: true,
      });
      return { latitude: point.latitude, longitude: point.longitude };
    } catch {
      return null;
    }
  }, []);

  // Reverse-geocode wrapper the map picker calls on every settle.
  const reverseGeocodeForSavedLocation = useCallback(
    async (lat: number, lng: number): Promise<string | null> => {
      if (!vaultOwnerToken) return null;
      try {
        const place = await OneLocationService.reverseGeocode({
          vaultOwnerToken,
          lat,
          lng,
        });
        return place.formattedAddress || place.name || null;
      } catch {
        return null;
      }
    },
    [vaultOwnerToken],
  );

  const acceptSavedLocationMapRenderer = useCallback(async () => {
    if (!vaultOwnerToken) {
      throw new Error("Unlock your vault before opening Google Maps.");
    }
    const next = await OneLocationService.updateMapPreferences({
      vaultOwnerToken,
      rendererConsentVersion: GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
    });
    commitMapPreferences(next);
    setRendererDisclosureAccepted(
      next.rendererConsentVersion === GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
    );
  }, [commitMapPreferences, vaultOwnerToken]);

  if (!userId) return null;

  const normalizedQuery =
    locations.length >= 3 ? searchQuery.trim().toLowerCase() : "";
  const filteredLocations = normalizedQuery
    ? locations.filter((location) => {
        const haystack = [
          location.label,
          location.placeName,
          location.address,
          resolvedAddresses[location.id],
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return haystack.includes(normalizedQuery);
      })
    : locations;

  const placeGroups = [
    {
      key: "favorite",
      title: "Favorite Places",
      locations: filteredLocations.filter((location) => location.savedFrom !== "check_in"),
    },
    {
      key: "checked-in",
      title: "Checked In Places",
      locations: filteredLocations.filter((location) => location.savedFrom === "check_in"),
    },
  ].filter(
    (group) =>
      group.key === "favorite" ||
      (hasVaultDisplayAccess && (locations.length > 0 || (!loading && !loadError))),
  );

  const page = Math.min(nativePage, Math.max(0, Math.ceil(locations.length / 24) - 1));
  const visibleIds = new Set(locations.slice(page * 24, (page + 1) * 24).map(location => location.id));
  const showResume = hasVaultAccess && locationControl.paused;
  const pausedReason = "Location updates are paused. Resume to add a place. Active shares may start updating again.";
  const nativeSections = [
    { key: "add", rows: [{ key: "add-place", label: capturing ? "Finding location…" : "Add place", prominent: true, enabled: hasVaultAccess && !locationControl.paused && !capturing, pending: capturing, run: handleAdd },
      ...(showResume ? [{ key: "resume", label: "Resume", detail: pausedReason, enabled: !resuming, pending: resuming, run: handleResume }] : []),
      ...(!hasVaultDisplayAccess ? [{ key: "locked", label: "Unlock your vault to view saved places" }] : []),
      ...(loadError ? [{ key: "error", label: "Saved places unavailable", detail: loadError }, { key: "retry", label: "Retry", enabled: !loading, run: reload }] : []),
    ] },
    ...(!locations.length ? [{ key: "empty", rows: [{ key: "empty", label: loading ? "Loading saved places…" : "No saved places yet", detail: "Save home, work or a favorite place." }] }] : []),
    ...placeGroups.map(group => ({ key: group.key, title: group.title, rows: group.locations.filter(location => visibleIds.has(location.id)).flatMap(location => {
      const checkedIn = location.savedFrom === "check_in", venue = checkedIn || location.placeName ? splitCheckInPlaceLabel(location.label) : null;
      const name = location.category === "other" ? location.placeName || venue?.name || location.label : location.label;
      const address = location.address || resolvedAddresses[location.id] || venue?.address;
      const finding = !address && (checkedIn || location.placeName) && resolvedAddresses[location.id] === undefined;
      const icon = savedLocationCategoryPresentation({
        ...location, placeCategory: location.placeCategory ?? resolvedCategories[`${location.id}:${location.placeId}`],
      });
      return [{
        key: location.id,
        label: name,
        detail: address || (finding ? "Finding address…" : "Address unavailable"),
        selected: expandedId === location.id,
        symbol: icon.symbol,
        iconHex: icon.color,
        trailing: checkedIn
          ? new Date(location.checkedInAt || location.savedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
          : undefined,
        run: () => setExpandedId(current => current === location.id ? null : location.id),
      },
        ...(expandedId === location.id ? [
          { key: `${location.id}:date`, label: "Saved", detail: new Date(location.checkedInAt || location.savedAt).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }) },
          ...(!location.address && (resolvedAddresses[location.id] === null || (!address && !finding)) ? [{ key: `${location.id}:repair`, label: "Find address", enabled: repairingId === null, pending: repairingId === location.id, run: () => handleRepairAddress(location) }] : []),
          { key: `${location.id}:check-in`, label: "Check in", enabled: removingId === null, run: () => { if (typeof window !== "undefined") window.location.assign(new URL(ROUTES.ONE_LOCATION_CHECK_IN, window.location.origin).toString()); } },
          { key: `${location.id}:share`, label: "Share", enabled: removingId === null, run: () => { if (typeof window !== "undefined") window.location.assign(new URL(`${ROUTES.ONE_LOCATION}?action=share`, window.location.origin).toString()); } },
          checkedIn ? { key: `${location.id}:favorite`, label: "Add to favorites", enabled: favoritingId === null && removingId === null, pending: favoritingId === location.id, run: () => handleFavorite(location) } : { key: `${location.id}:edit`, label: "Edit", enabled: removingId === null && repairingId === null && !capturing && !locationControl.paused, run: () => handleEditSavedLocation(location) },
          { key: `${location.id}:remove`, label: "Remove", destructive: true, enabled: removingId === null && favoritingId === null, pending: removingId === location.id, run: () => setPendingDeleteLocation(location) },
        ] : []),
      ];
    }) })),
    { key: "navigation", rows: [
      ...(locations.length > 24 ? [{ key: "page", label: `${page * 24 + 1}–${Math.min((page + 1) * 24, locations.length)} of ${locations.length}` }, { key: "previous", label: "Previous places", enabled: page > 0, run: () => setNativePage(value => value - 1) }, { key: "next", label: "More places", enabled: (page + 1) * 24 < locations.length, run: () => setNativePage(value => value + 1) }] : []),
      ...(onNativeBack ? [{ key: "back", label: "Back to settings", run: onNativeBack }] : []),
    ] },
  ];
  return (
    <NativeLocationLayer flow="settings" nested when={nativeActive} title="Saved places" viewKey="settings:saved-places" navigationDepth={4} sections={nativeSections}><>
      <section
        aria-label="Saved Locations"
        aria-busy={loading}
        className="w-full min-w-0 space-y-6 pb-24"
        data-testid="settings-saved-locations"
      >
        <LocationPermissionRecoveryCard
          blocked={locationBlocked}
          busy={capturing}
          onRetry={() => void handleAdd()}
        />
        {hasVaultDisplayAccess && locations.length >= 3 ? (
          <label className="relative block">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--app-tertiary-label)]"
              aria-hidden="true"
            />
            <span className="sr-only">Search saved places</span>
            <input
              type="search"
              data-testid="saved-locations-search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search saved places"
              className="h-11 w-full rounded-[14px] border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] pl-10 pr-4 text-sm text-foreground placeholder:text-[color:var(--app-tertiary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
            />
          </label>
        ) : null}
        {hasVaultDisplayAccess && locations.length > 0 && loadError ? (
          <div role="status" className="flex min-w-0 items-center justify-between gap-3">
            <p
              data-location-type-role="helper"
              className="text-sm text-[color:var(--app-secondary-label)]"
            >
              Couldn’t refresh saved places. Your saved list is still shown.
            </p>
            <button
              data-location-type-role="utility-action"
              type="button"
              onClick={() => void reload()}
              className="inline-flex min-h-11 shrink-0 items-center justify-center px-3 text-[color:var(--app-accent)]"
            >
              Retry
            </button>
          </div>
        ) : null}
        {placeGroups.map((group) => (
          <section key={group.key} aria-label={group.title} className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 px-[6px]">
              <SectionLabel as="p" compact>
                {group.title}
              </SectionLabel>
              {group.key === "favorite" ? (
                <div className="ml-auto flex items-center gap-5">
                  <button
                    type="button"
                    data-location-type-role="utility-action"
                    onClick={() => void handleAdd()}
                    disabled={!hasVaultAccess || locationControl.paused || capturing}
                    className="press-scale relative inline-flex h-auto min-h-0 items-center gap-1.5 rounded-none px-0 text-[13px] font-semibold leading-[18px] text-[color:var(--app-accent)] transition-opacity after:absolute after:-inset-x-3 after:-inset-y-3 after:content-[''] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {capturing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : null}
                    Add place
                  </button>
                  {showResume ? (
                    <button
                      type="button"
                      data-location-type-role="utility-action"
                      onClick={handleResume}
                      disabled={resuming}
                      aria-busy={resuming}
                      className="press-scale min-h-11 text-[13px] font-semibold text-[color:var(--app-accent)] disabled:opacity-45"
                    >
                      Resume
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            {group.key === "favorite" && showResume ? (
              <p role="status" data-location-type-role="status" className="mb-2 px-[6px] text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]">
                {pausedReason}
              </p>
            ) : null}
            {group.key === "favorite" && hasVaultAccess && !locationControl.paused ? (() => {
              const favoritePlaces = locations.filter((location) => location.savedFrom !== "check_in");
              const hasHome = favoritePlaces.some((location) => location.category === "home");
              const hasOffice = favoritePlaces.some(
                (location) =>
                  location.category === "work" ||
                  (location.placeName || location.label).trim().toLowerCase() === "office",
              );
              const hasPalace = favoritePlaces.some(
                (location) => (location.placeName || location.label).trim().toLowerCase() === "palace",
              );
              const presets: Array<{ key: string; label: string; category: SavedLocationCategory; prefillLabel: string }> = [
                ...(!hasHome ? [{ key: "home", label: "+ Home", category: "home" as const, prefillLabel: "Home" }] : []),
                ...(!hasOffice ? [{ key: "office", label: "+ Office", category: "other" as const, prefillLabel: "Office" }] : []),
                ...(!hasPalace ? [{ key: "palace", label: "+ Palace", category: "other" as const, prefillLabel: "Palace" }] : []),
                { key: "custom", label: "+ Custom place", category: "other" as const, prefillLabel: "" },
              ];
              return (
                <div
                  data-testid="saved-locations-quick-presets"
                  className="mb-2.5 flex flex-wrap items-center gap-1.5 px-[6px]"
                >
                  {presets.map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      disabled={capturing}
                      onClick={() =>
                        handleAddPreset({
                          category: preset.category,
                          label: preset.prefillLabel,
                        })
                      }
                      className="inline-flex min-h-9 items-center rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-3 text-[12px] font-medium text-[color:var(--app-label)] transition-colors hover:border-[color:var(--app-accent)] hover:text-[color:var(--app-accent)] disabled:opacity-45"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              );
            })() : null}

            <div className="overflow-hidden rounded-[16px] bg-[color:var(--app-primary-surface)] shadow-none">
              {!hasVaultDisplayAccess ? (
                <div className="flex min-h-[72px] items-center gap-3 px-4 py-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-[color:var(--app-icon-tile-foreground)] text-white">
                    <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <p data-location-type-role="row-title" className="text-[17px] font-normal leading-[22px] text-foreground">
                      Unlock your vault to view saved places
                    </p>
                    <p data-location-type-role="row-description" className="mt-0.5 text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]">
                      Exact locations stay encrypted and are available only while
                      your vault is unlocked.
                    </p>
                  </div>
                </div>
              ) : loading && locations.length === 0 ? (
                <div
                  className="flex min-h-[58px] items-center gap-3 p-3.5 text-[15px] leading-5 text-muted-foreground"
                  role="status" data-location-type-role="status"
                >
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  Loading saved places…
                </div>
              ) : loadError && locations.length === 0 ? (
                <div className="flex min-h-[58px] items-center justify-between gap-3 p-3.5">
                  <p data-location-type-role="helper" className="text-[15px] leading-5 text-[color:var(--app-destructive)]">
                    {loadError}
                  </p>
                  <button
                    data-location-type-role="utility-action" type="button"
                    onClick={() => void reload()}
                    className="inline-flex min-h-11 items-center justify-center rounded-full bg-transparent px-3 text-[color:var(--app-accent)] transition-colors hover:text-[color:var(--app-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2"
                  >
                    Retry
                  </button>
                </div>
              ) : group.locations.length === 0 ? (
                <div className="flex min-h-[84px] items-center justify-center px-5 py-4 text-center">
                  <div className="flex flex-col items-center gap-1.5">
                    <p data-location-type-role="section-heading" className="text-[15px] font-semibold leading-5 text-[color:var(--app-secondary-label)]">
                      {normalizedQuery
                        ? "No matching places"
                        : group.key === "favorite"
                          ? "No places yet"
                          : "No checked-in places yet"}
                    </p>
                    <p data-location-type-role="row-description" className="text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]">
                      {normalizedQuery
                        ? "Try a different name or address."
                        : group.key === "favorite"
                          ? "Add Home, Work, or another place to see it here."
                          : "Save a place after checking out to find it here."}
                    </p>
                    {!normalizedQuery && group.key === "checked-in" ? (
                      <Link
                        href={ROUTES.ONE_LOCATION_CHECK_IN}
                        data-testid="saved-locations-empty-check-in"
                        data-location-type-role="utility-action"
                        className="mt-1 inline-flex min-h-11 items-center justify-center rounded-full px-4 text-[13px] font-semibold text-[color:var(--app-accent)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]"
                      >
                        Check in
                      </Link>
                    ) : null}
                  </div>
                </div>
              ) : (
                group.locations.map((location, index) => {
                  const expanded = expandedId === location.id;
                  const checkedIn = location.savedFrom === "check_in";
                  const venue = checkedIn || location.placeName
                    ? splitCheckInPlaceLabel(location.label)
                    : null;
                  const name = location.category === "other"
                    ? location.placeName || venue?.name || location.label
                    : location.label;
                  const address = location.address || resolvedAddresses[location.id] || venue?.address;
                  const findingAddress = !address && (checkedIn || location.placeName) && resolvedAddresses[location.id] === undefined;
                  const iconLocation = { ...location, placeCategory: location.placeCategory ?? resolvedCategories[`${location.id}:${location.placeId}`] };
                  const dateValue = location.checkedInAt || location.savedAt;
                  const visitDate = checkedIn && Number.isFinite(Date.parse(dateValue))
                    ? new Date(dateValue)
                    : null;
                  const addressText = address || (findingAddress ? "Finding address…" : "Address unavailable");
                  const formattedVisitDate = visitDate
                    ? visitDate.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
                    : "";
                  const visitDateAnnouncement = visitDate
                    ? `${!location.checkedInAt ? "Saved " : ""}${formattedVisitDate}`
                    : "";
                  const rowAriaLabel = [name, addressText, visitDateAnnouncement].filter(Boolean).join(", ");
                  return (
                    <div
                      key={location.id}
                      ref={(node) => {
                        rowRefs.current[location.id] = node;
                      }}
                      className={cn(
                        "scroll-mb-28",
                        index > 0 && "border-t border-[color:var(--app-separator)]",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedId((current) =>
                            current === location.id ? null : location.id,
                          )
                        }
                        aria-label={rowAriaLabel}
                        aria-expanded={expanded}
                        className="press-scale flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left"
                      >
                        <SavedLocationCategoryIcon location={iconLocation} />
                        <div className="min-w-0 flex-1">
                          <p data-location-type-role="row-title" className="truncate text-[17px] font-normal leading-[22px] text-foreground">
                            {name}
                          </p>
                          <p data-location-type-role="row-description" className={cn("mt-0.5 text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]", checkedIn ? "break-words" : "truncate")}>
                            {addressText}
                          </p>
                        </div>
                        {visitDate ? (
                          <time
                            dateTime={dateValue}
                            title={`${location.checkedInAt ? "Checked in" : "Saved"} on ${visitDate.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}`}
                            className="shrink-0 self-start whitespace-nowrap pt-0.5 text-right text-[10px] font-normal leading-[14px] tabular-nums text-[color:var(--app-secondary-label)]"
                          >
                            {!location.checkedInAt ? <span>Saved </span> : null}
                            {formattedVisitDate}
                          </time>
                        ) : null}
                        <ChevronRight
                          className="h-4 w-4 shrink-0 text-[color:var(--app-tertiary-label)] transition-transform duration-150"
                          strokeWidth={1.9}
                          aria-hidden
                        />
                      </button>

                      {expanded ? (
                        <div data-no-auto-fade="true" className="flex flex-wrap items-center gap-2 px-4 pb-3 pl-[60px]">
                          {!location.address && (resolvedAddresses[location.id] === null || (!address && !findingAddress)) ? (
                            <button
                              type="button"
                              data-location-type-role="utility-action" onClick={() => void handleRepairAddress(location)}
                              disabled={repairingId !== null}
                              className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-transparent px-3 text-[color:var(--app-accent)] transition-colors hover:text-[color:var(--app-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 disabled:opacity-45"
                            >
                              <RefreshCw
                                className={cn(
                                  "h-[15px] w-[15px]",
                                  repairingId === location.id && "animate-spin",
                                )}
                                strokeWidth={2}
                                aria-hidden
                              />
                              Find address
                            </button>
                          ) : null}
                          <Link
                            href={ROUTES.ONE_LOCATION_CHECK_IN}
                            data-location-type-role="utility-action"
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-transparent px-3 text-[color:var(--app-accent)] transition-colors hover:text-[color:var(--app-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2"
                          >
                            <MapPin
                              className="h-[15px] w-[15px]"
                              strokeWidth={2}
                              aria-hidden
                            />
                            Check in
                          </Link>
                          <Link
                            href={`${ROUTES.ONE_LOCATION}?action=share`}
                            data-location-type-role="utility-action"
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-transparent px-3 text-[color:var(--app-accent)] transition-colors hover:text-[color:var(--app-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2"
                          >
                            <Send
                              className="h-[15px] w-[15px]"
                              strokeWidth={2}
                              aria-hidden
                            />
                            Share
                          </Link>
                          {checkedIn ? (
                            <button
                              type="button"
                              data-location-type-role="compact-action" onClick={() => void handleFavorite(location)}
                              disabled={favoritingId !== null || removingId !== null}
                              className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-foreground/[0.05] px-3 text-[13px] font-semibold text-foreground transition-colors hover:bg-[color:var(--app-neutral-fill-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 disabled:opacity-45"
                            >
                              {favoritingId === location.id ? <Loader2 className="h-[15px] w-[15px] animate-spin" aria-hidden /> : <Star className="h-[15px] w-[15px]" aria-hidden />}
                              Add to favorites
                            </button>
                          ) : <button
                            type="button"
                            data-location-type-role="utility-action" onClick={() => handleEditSavedLocation(location)}
                            disabled={
                              removingId !== null ||
                              repairingId !== null ||
                              capturing ||
                              locationControl.paused
                            }
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-transparent px-3 text-[color:var(--app-accent)] transition-colors hover:text-[color:var(--app-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 disabled:opacity-45"
                          >
                            <Pencil
                              className="h-[15px] w-[15px]"
                              strokeWidth={2}
                              aria-hidden
                            />
                            Edit
                          </button>}
                          <button
                            type="button"
                            data-location-type-role="compact-action" onClick={() => setPendingDeleteLocation(location)}
                            disabled={removingId !== null || favoritingId !== null}
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-transparent px-3 text-[color:var(--app-destructive)] transition-colors hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 disabled:opacity-45"
                          >
                            {removingId === location.id ? (
                              <Loader2
                                className="h-[15px] w-[15px] animate-spin"
                                aria-hidden
                              />
                            ) : (
                              <Trash2
                                className="h-[15px] w-[15px]"
                                strokeWidth={2}
                                aria-hidden
                              />
                            )}
                            Remove
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        ))}
      </section>

      <SaveLocationModal
        open={saveLocationModalOpen}
        address={saveLocationAddress}
        loadingAddress={saveLocationAddressLoading}
        saving={saveLocationSaving}
        saveError={saveLocationError}
        onClearSaveError={() => setSaveLocationError(null)}
        onSearchPlaces={vaultOwnerToken ? searchSavedPlaces : undefined}
        onSelectPlace={vaultOwnerToken ? selectSavedPlace : undefined}
        mapInitial={
          saveLocationPoint
            ? {
                latitude: saveLocationPoint.latitude,
                longitude: saveLocationPoint.longitude,
              }
            : null
        }
        reverseGeocode={reverseGeocodeForSavedLocation}
        onLocateMe={locateMeForSavedLocation}
        onPickExactLocation={handlePickExactSavedLocation}
        rendererDisclosureAccepted={rendererDisclosureAccepted}
        onAcceptRendererDisclosure={acceptSavedLocationMapRenderer}
        collectAddressDetails
        startWithMapPicker
        initialCategory={editingLocation?.category ?? offerPrefill?.category ?? null}
        // Excluding the place being edited: its own label is still free to it.
        existingLocations={
          editingLocation
            ? locations.filter((location) => location.id !== editingLocation.id)
            : locations
        }

        initialCustomLabel={
          editingLocation
            ? editingLocation.placeName || editingLocation.label
            : offerPrefill?.label || null
        }
        // What the person actually typed last time. This used to hand back an
        // empty houseOrFlat on every edit, which the modal required before it
        // would enable its own button -- so "Update location" was permanently
        // dead on a screen that gave no reason.
        initialDetails={
          editingLocation
            ? (editingLocation.addressDetails ?? {
                houseOrFlat: "",
                buildingColor: "",
                landmark: "",
                postalCode: inferPostalCode(editingLocation.address),
              })
            : null
        }
        saveLabel={editingLocation ? "Update location" : "Save location"}
        onSave={(category, label, details, addressLine) =>
          void handleSave(category, label, details, addressLine)
        }
        onSkip={() => {
          if (!saveLocationSaving) discardPlaceDraft();
        }}
      />
      <AlertDialog
        open={Boolean(pendingDeleteLocation)}
        onOpenChange={(open) => {
          if (!open && removingId === null) setPendingDeleteLocation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete saved place?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDeleteLocation
                ? `Remove “${pendingDeleteLocation.placeName || pendingDeleteLocation.label}” from your saved places? This cannot be undone.`
                : "Remove this saved place?"}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removingId !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={removingId !== null}
              onClick={() => {
                const target = pendingDeleteLocation;
                setPendingDeleteLocation(null);
                if (target) void handleRemove(target.id);
              }}
            >
              {removingId !== null ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </></NativeLocationLayer>
  );
}
