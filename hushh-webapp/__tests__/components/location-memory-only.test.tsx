// @vitest-environment jsdom
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  authUser: { uid: "owner-w396" } as { uid: string } | null,
  vault: {
    isVaultUnlocked: true,
    vaultKey: "vault" as string | null,
    vaultOwnerToken: "vault-token-1" as string | null,
  },
  loadDomainDataWithBlob: vi.fn(),
  peekCachedDomainBlob: vi.fn(),
  getState: vi.fn(),
  getMapPreferences: vi.fn(),
  getPermissionState: vi.fn(),
  reverseGeocode: vi.fn(),
  placeDetails: vi.fn(),
  captureCurrentPosition: vi.fn(),
  apiJson: vi.fn(),
  importLibrary: vi.fn(),
  busSyncPermission: vi.fn(),
  busListeners: new Set<() => void>(),
  busState: {
    permission: "granted" as "granted" | "denied" | "prompt" | null,
    snapshot: null,
    status: "ready",
    error: null,
    snapshotOrigin: null,
  },
}));

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: boundary.authUser,
    userId: boundary.authUser?.uid ?? null,
    loading: false,
  }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: boundary.authUser,
    userId: boundary.authUser?.uid ?? null,
    loading: false,
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: boundary.vault.isVaultUnlocked,
    vaultKey: boundary.vault.vaultKey,
    vaultOwnerToken: boundary.vault.vaultOwnerToken,
    getVaultOwnerToken: () => boundary.vault.vaultOwnerToken,
    getVaultKey: () => boundary.vault.vaultKey,
  }),
}));

// Network/storage boundary only: PersonalKnowledgeModelService network fetch +
// SecureResourceCacheService device cache. PkmDomainResourceService,
// CacheService, peekSavedLocations, loadSavedLocations, and SavedLocationsSection
// all execute UNMOCKED.
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  PersonalKnowledgeModelService: {
    loadDomainDataWithBlob: boundary.loadDomainDataWithBlob,
    peekCachedDomainBlob: boundary.peekCachedDomainBlob,
    getMutationSharingImpact: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/lib/services/secure-resource-cache-service", () => ({
  SecureResourceCacheService: {
    read: vi.fn().mockResolvedValue(null),
    write: vi.fn().mockResolvedValue(undefined),
    invalidateResourcePrefix: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getState: boundary.getState,
    getMapPreferences: boundary.getMapPreferences,
    getPermissionState: boundary.getPermissionState,
    reverseGeocode: boundary.reverseGeocode,
    placeDetails: boundary.placeDetails,
    captureCurrentPosition: boundary.captureCurrentPosition,
  },
}));

vi.mock("@/lib/services/api-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/services/api-client")>();
  return {
    ...actual,
    apiJson: boundary.apiJson,
  };
});

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getAuthHeaders: (token: string) => ({ Authorization: `Bearer ${token}` }),
  },
  getApiBaseUrl: () => "http://localhost:8000",
}));

vi.mock("@/lib/one-location/location-bus", () => ({
  LocationBus: {
    subscribe: (listener: () => void) => {
      boundary.busListeners.add(listener);
      return () => boundary.busListeners.delete(listener);
    },
    getState: () => boundary.busState,
    syncPermission: boundary.busSyncPermission,
  },
}));

vi.mock("@googlemaps/js-api-loader", () => ({
  Loader: class {
    importLibrary = boundary.importLibrary;
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

import { SavedLocationsSection } from "@/components/one-location/saved-locations-section";
import { LocationAccountSettingsResource } from "@/lib/location/account-settings";
import {
  useLocationSharingState,
  useOneLocationStateSnapshot,
} from "@/lib/location/sharing-state";
import { OneLocationMapPreferencesResource } from "@/lib/one-location/one-location-map-preferences-resource";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import {
  LOCATION_PKM_DOMAIN,
  peekSavedLocations,
} from "@/lib/one-location/saved-locations";
import type {
  OneLocationMapPreferences,
  OneLocationState,
} from "@/lib/one-location/types";
import {
  __resetGoogleMapsLoaderForTests,
  isMapsApiReady,
  useGoogleMaps,
} from "@/lib/one-location/use-google-maps";
import { useOneLocationMapPreferences } from "@/lib/one-location/use-one-location-map-preferences";
import { useUnseenLocationShareCount } from "@/lib/one-location/use-unseen-location-share-count";
import { useVaultUnlockGeneration } from "@/lib/one-location/use-vault-unlock-generation";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const OWNER_ID = "owner-w396";

const HOME_PLACE = {
  id: "home",
  category: "home" as const,
  label: "Home",
  latitude: 12.9763,
  longitude: 77.5929,
  address: "Kasturba Road, Bengaluru",
  savedAt: "2026-12-20T10:00:00.000Z",
};

const LOCATION_DOMAIN_RECORD = {
  saved_places: {
    schema_version: 2,
    locations: [HOME_PLACE],
    updated_at: "2026-12-20T10:00:00.000Z",
  },
};

const VISIBLE_MAP_PREFS: OneLocationMapPreferences = {
  presenceMode: "foreground_private",
  rendererConsentVersion: "google-maps-renderer-v1",
  updatedAt: "2026-12-20T10:00:00.000Z",
};

function makeLocationState(
  overrides: Partial<OneLocationState> = {},
): OneLocationState {
  return {
    recipients: [],
    ownerGrants: [],
    receivedGrants: [],
    requests: [],
    publicInvites: [],
    circleInvites: [],
    circles: [],
    smsContactUserIds: [],
    autoApprovePreference: {
      enabled: false,
      scope: null,
      enabledAt: null,
      ruleVersion: 0,
    },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  cleanup();
  CacheService.getInstance().clear();
  OneLocationStateResource.discardAll();
  OneLocationMapPreferencesResource.discardAll();
  LocationAccountSettingsResource.__resetForTests();
  __resetGoogleMapsLoaderForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();

  boundary.authUser = { uid: OWNER_ID };
  boundary.vault = {
    isVaultUnlocked: true,
    vaultKey: "vault",
    vaultOwnerToken: "vault-token-1",
  };
  boundary.busState = {
    permission: "granted",
    snapshot: null,
    status: "ready",
    error: null,
    snapshotOrigin: null,
  };
  boundary.busSyncPermission.mockReset().mockResolvedValue("granted");
  boundary.loadDomainDataWithBlob.mockReset();
  boundary.peekCachedDomainBlob.mockReset().mockReturnValue(null);
  boundary.getState.mockReset().mockResolvedValue(makeLocationState());
  boundary.getMapPreferences.mockReset().mockResolvedValue(VISIBLE_MAP_PREFS);
  boundary.getPermissionState.mockReset().mockResolvedValue({
    state: "granted",
    precise: true,
    background: "foreground-only",
    locationServicesEnabled: true,
  });
  boundary.reverseGeocode.mockReset().mockResolvedValue({
    formattedAddress: "Kasturba Road, Bengaluru",
    name: null,
    countryCode: "IN",
  });
  boundary.placeDetails.mockReset().mockResolvedValue({ categories: [] });
  boundary.captureCurrentPosition.mockReset();
  boundary.apiJson.mockReset();
  boundary.importLibrary.mockReset().mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  CacheService.getInstance().clear();
  OneLocationStateResource.discardAll();
  OneLocationMapPreferencesResource.discardAll();
  LocationAccountSettingsResource.__resetForTests();
  __resetGoogleMapsLoaderForTests();
});

describe("Location-v2 memory-only real end-to-end contracts", () => {
  it("unwraps real PkmDomainResourceService.peek snapshot.data.data, renders Home synchronously on revisit without spinner, retains across transient error + silent renewal, gates mutations on token, clears on lock, and writes nothing to device storage", async () => {
    const storageSetSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      const coldFetch = deferred<{
        data: Record<string, unknown>;
        blob: { dataVersion: number; manifestRevision: number; updatedAt: string };
      }>();
      boundary.loadDomainDataWithBlob.mockReturnValueOnce(coldFetch.promise);

      // Cold cache miss: real peekSavedLocations returns null.
      expect(peekSavedLocations(OWNER_ID)).toBeNull();

      const firstMount = render(<SavedLocationsSection />);

      // Real cold loading indicator appears while fetch is pending.
      expect(screen.getByText(/Loading saved places/i)).toBeInTheDocument();
      expect(screen.queryByText("Home")).not.toBeInTheDocument();

      // Resolve cold fetch through REAL PkmDomainResourceService -> REAL CacheService.
      await act(async () => {
        coldFetch.resolve({
          data: LOCATION_DOMAIN_RECORD,
          blob: {
            dataVersion: 7,
            manifestRevision: 3,
            updatedAt: "2026-12-20T10:00:00.000Z",
          },
        });
        await Promise.resolve();
      });

      expect(await screen.findByText("Home")).toBeInTheDocument();
      expect(screen.getByText("Kasturba Road, Bengaluru")).toBeInTheDocument();
      expect(screen.queryByText(/Loading saved places/i)).not.toBeInTheDocument();

      // Prove REAL PkmDomainResourceService.peek() stores the nested wrapper
      // CacheSnapshot<PkmDomainResourceSnapshot> and REAL peekSavedLocations()
      // unwraps snapshot.data.data (NOT snapshot.data) to return real saved places.
      const rawCacheSnapshot = PkmDomainResourceService.peek({
        userId: OWNER_ID,
        domain: LOCATION_PKM_DOMAIN,
      });
      expect(rawCacheSnapshot?.data?.data).toEqual(LOCATION_DOMAIN_RECORD);
      expect(peekSavedLocations(OWNER_ID)).toEqual([
        expect.objectContaining({
          id: "home",
          category: "home",
          label: "Home",
          address: "Kasturba Road, Bengaluru",
        }),
      ]);

      // Unmount and remount with a genuinely PENDING PKM refresh promise
      // (a newer cached blob revision forces PkmDomainResourceService.getStaleFirst
      // into a real network refresh while peekSavedLocations still paints frame 1).
      firstMount.unmount();

      const revisitRefresh = deferred<{
        data: Record<string, unknown>;
        blob: { dataVersion: number; manifestRevision: number; updatedAt: string };
      }>();
      boundary.peekCachedDomainBlob.mockReturnValueOnce({ dataVersion: 99 });
      boundary.loadDomainDataWithBlob.mockReturnValueOnce(revisitRefresh.promise);

      const revisitMount = render(<SavedLocationsSection />);

      // Synchronous frame-1 render (BEFORE revisitRefresh settles):
      // Home is painted immediately AND "Loading saved places" is absent.
      expect(screen.getByText("Home")).toBeInTheDocument();
      expect(screen.getByText("Kasturba Road, Bengaluru")).toBeInTheDocument();
      expect(screen.queryByText(/Loading saved places/i)).not.toBeInTheDocument();
      await waitFor(() =>
        expect(boundary.loadDomainDataWithBlob).toHaveBeenCalledTimes(2),
      );
      expect(screen.getByText("Home")).toBeInTheDocument();
      expect(screen.queryByText(/Loading saved places/i)).not.toBeInTheDocument();

      // Transient refresh error retains the painted list and surfaces the calm retry banner.
      await act(async () => {
        revisitRefresh.reject(new Error("network offline"));
        await Promise.resolve();
      });
      expect(
        await screen.findByText(
          /Couldn’t refresh saved places\. Your saved list is still shown\./i,
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("Home")).toBeInTheDocument();
      expect(screen.queryByText(/Loading saved places/i)).not.toBeInTheDocument();

      // Silent ~10-minute vaultOwnerToken renewal:
      // advanceVaultSessionEpoch({ renewal: true }) + brief vaultOwnerToken = null -> newToken.
      const renewalRefresh = deferred<{
        data: Record<string, unknown>;
        blob: { dataVersion: number; manifestRevision: number; updatedAt: string };
      }>();
      boundary.peekCachedDomainBlob.mockReturnValueOnce({ dataVersion: 100 });
      boundary.loadDomainDataWithBlob.mockReturnValueOnce(renewalRefresh.promise);

      await act(async () => {
        advanceVaultSessionEpoch({ renewal: true });
        boundary.vault.vaultOwnerToken = null;
        revisitMount.rerender(<SavedLocationsSection />);
      });

      // Home stays painted while token is briefly null, and mutations remain token-gated.
      expect(screen.getByText("Home")).toBeInTheDocument();
      expect(screen.queryByText(/Unlock your vault/i)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /add place/i })).toBeDisabled();

      await act(async () => {
        boundary.vault.vaultOwnerToken = "vault-token-2";
        revisitMount.rerender(<SavedLocationsSection />);
      });
      expect(screen.getByText("Home")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /add place/i })).toBeEnabled();
      await waitFor(() =>
        expect(boundary.loadDomainDataWithBlob).toHaveBeenCalledTimes(3),
      );

      await act(async () => {
        renewalRefresh.resolve({
          data: LOCATION_DOMAIN_RECORD,
          blob: {
            dataVersion: 100,
            manifestRevision: 3,
            updatedAt: "2026-12-20T10:05:00.000Z",
          },
        });
        await Promise.resolve();
      });
      expect(screen.getByText("Home")).toBeInTheDocument();

      // Vault lock immediately clears painted places from the DOM and memory.
      await act(async () => {
        boundary.vault.isVaultUnlocked = false;
        boundary.vault.vaultKey = null;
        boundary.vault.vaultOwnerToken = null;
        CacheService.getInstance().invalidatePattern(
          `pkm_domain_resource_${OWNER_ID}_`,
        );
        advanceVaultSessionEpoch();
        revisitMount.rerender(<SavedLocationsSection />);
      });

      expect(screen.queryByText("Home")).not.toBeInTheDocument();
      expect(
        screen.queryByText("Kasturba Road, Bengaluru"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText(/Unlock your vault to view saved places/i),
      ).toBeInTheDocument();
      expect(peekSavedLocations(OWNER_ID)).toBeNull();

      // Zero coordinates, venue addresses, or Location state written to localStorage/sessionStorage.
      expect(storageSetSpy).not.toHaveBeenCalled();
    } finally {
      storageSetSpy.mockRestore();
    }
  });

  it("initializes revisited useGoogleMaps synchronously to ready on frame 1 without loading flash", async () => {
    vi.stubEnv("NEXT_PUBLIC_GOOGLE_MAPS_API_KEY", "test-browser-maps-key");
    const mapsImport = deferred<Record<string, unknown>>();
    boundary.importLibrary.mockImplementation((lib: string) =>
      lib === "maps" ? mapsImport.promise : Promise.resolve({}),
    );

    expect(isMapsApiReady()).toBe(false);

    const first = renderHook(() => useGoogleMaps());
    expect(first.result.current.status).toBe("loading");

    await act(async () => {
      mapsImport.resolve({});
      await Promise.resolve();
    });

    await waitFor(() => expect(first.result.current.status).toBe("ready"));
    expect(isMapsApiReady()).toBe(true);
    first.unmount();

    // Remounting in the same session observes "ready" synchronously on frame 1 (zero "loading").
    const observedStatuses: string[] = [];
    const second = renderHook(() => {
      const value = useGoogleMaps();
      observedStatuses.push(value.status);
      return value;
    });

    expect(second.result.current.status).toBe("ready");
    expect(observedStatuses).toEqual(["ready"]);

    // Auth failure after a ready revisit still degrades cleanly to error.
    act(() => {
      window.gm_authFailure?.();
    });
    expect(second.result.current.status).toBe("error");
    expect(isMapsApiReady()).toBe(false);

    second.unmount();
    const thirdObserved: string[] = [];
    const third = renderHook(() => {
      const value = useGoogleMaps();
      thirdObserved.push(value.status);
      return value;
    });
    expect(third.result.current.status).toBe("error");
    expect(thirdObserved).toEqual(["error"]);
  });

  it("keeps useLocationSharingState resolving until the server answers and respects isFresh in useOneLocationStateSnapshot", async () => {
    const storageSetSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      const serverSettings = deferred<{ settings: Record<string, unknown> }>();
      boundary.apiJson.mockReturnValueOnce(serverSettings.promise);
      boundary.getState.mockResolvedValue(makeLocationState());

      const sharing = renderHook(() => useLocationSharingState());

      // Even with OS permission granted, sharing state MUST remain resolving
      // until the server answers so an old "sharing on" can never restart publishing.
      await waitFor(() => expect(boundary.busSyncPermission).toHaveBeenCalled());
      expect(sharing.result.current.resolving).toBe(true);
      expect(sharing.result.current.status).toBe("loading");
      expect(sharing.result.current.appSharing).toBe(false);
      expect(sharing.result.current.effective).toBe("unset");

      await act(async () => {
        serverSettings.resolve({
          settings: {
            sharing_state: "on",
            precision: "precise",
            os_permission_reported: "granted",
          },
        });
        await Promise.resolve();
      });

      await waitFor(() => expect(sharing.result.current.resolving).toBe(false));
      expect(sharing.result.current.status).toBe("ready");
      expect(sharing.result.current.appSharing).toBe(true);
      expect(sharing.result.current.effective).toBe("sharing");
      sharing.unmount();

      // Prove useOneLocationStateSnapshot respects CacheSnapshot.isFresh:
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse("2026-12-20T12:00:00.000Z"));
      OneLocationStateResource.discardAll();
      boundary.getState.mockReset();

      const freshState = makeLocationState({
        ownerGrants: [
          {
            id: "grant-fresh",
            ownerUserId: OWNER_ID,
            recipientUserId: "friend-1",
            recipientKeyId: "rk-1",
            consentScope: "location.live",
            capabilityScopes: [],
            durationHours: 1,
            status: "active",
            expiresAt: "2026-12-20T13:00:00.000Z",
          },
        ],
      });
      OneLocationStateResource.write(OWNER_ID, freshState);

      // Fresh snapshot (within 60s CACHE_TTL.SHORT): zero redundant getState() call.
      const freshHook = renderHook(() => useOneLocationStateSnapshot());
      expect(freshHook.result.current?.ownerGrants).toHaveLength(1);
      expect(boundary.getState).not.toHaveBeenCalled();
      freshHook.unmount();

      // Past CACHE_TTL.SHORT: CacheService.peek reports isFresh === false, triggering refresh.
      vi.advanceTimersByTime(65_000);
      expect(OneLocationStateResource.peek(OWNER_ID)?.isFresh).toBe(false);

      const refreshedState = makeLocationState({ ownerGrants: [] });
      boundary.getState.mockResolvedValueOnce(refreshedState);

      const staleHook = renderHook(() => useOneLocationStateSnapshot());
      expect(staleHook.result.current?.ownerGrants).toHaveLength(1);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(boundary.getState).toHaveBeenCalledTimes(1);
      expect(staleHook.result.current?.ownerGrants).toHaveLength(0);
      expect(storageSetSpy).not.toHaveBeenCalled();
    } finally {
      storageSetSpy.mockRestore();
    }
  });

  it("reuses useOneLocationMapPreferences in memory without flashing loading on revisit or wiping on silent renewal, and clears on lock/sign-out", async () => {
    const storageSetSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      const firstFetch = deferred<OneLocationMapPreferences>();
      boundary.getMapPreferences.mockReturnValueOnce(firstFetch.promise);

      const first = renderHook(
        (props: {
          userId: string | null;
          vaultOwnerToken: string | null;
          isVaultUnlocked: boolean;
        }) => useOneLocationMapPreferences(props),
        {
          initialProps: {
            userId: OWNER_ID,
            vaultOwnerToken: "vault-token-1",
            isVaultUnlocked: true,
          },
        },
      );

      await waitFor(() => expect(first.result.current.loading).toBe(true));
      expect(first.result.current.preferences).toBeNull();

      await act(async () => {
        firstFetch.resolve(VISIBLE_MAP_PREFS);
        await Promise.resolve();
      });
      await waitFor(() =>
        expect(first.result.current.preferences).toEqual(VISIBLE_MAP_PREFS),
      );
      expect(first.result.current.loading).toBe(false);
      first.unmount();

      // Revisit with pending background refresh: preferences available on frame 1,
      // loading never flashes true.
      const revisitFetch = deferred<OneLocationMapPreferences>();
      boundary.getMapPreferences.mockReturnValueOnce(revisitFetch.promise);

      const observedLoading: boolean[] = [];
      const revisit = renderHook(
        (props: {
          userId: string | null;
          vaultOwnerToken: string | null;
          isVaultUnlocked: boolean;
        }) => {
          const value = useOneLocationMapPreferences(props);
          observedLoading.push(value.loading);
          return value;
        },
        {
          initialProps: {
            userId: OWNER_ID,
            vaultOwnerToken: "vault-token-1",
            isVaultUnlocked: true,
          },
        },
      );

      expect(revisit.result.current.preferences).toEqual(VISIBLE_MAP_PREFS);
      expect(observedLoading.every((flag) => flag === false)).toBe(true);

      // Silent token renewal preserves in-memory preferences without flashing null or loading.
      const renewalFetch = deferred<OneLocationMapPreferences>();
      boundary.getMapPreferences.mockReturnValueOnce(renewalFetch.promise);

      await act(async () => {
        advanceVaultSessionEpoch({ renewal: true });
        revisit.rerender({
          userId: OWNER_ID,
          vaultOwnerToken: null,
          isVaultUnlocked: true,
        });
      });
      expect(revisit.result.current.preferences).toEqual(VISIBLE_MAP_PREFS);
      expect(revisit.result.current.loading).toBe(false);

      await act(async () => {
        revisit.rerender({
          userId: OWNER_ID,
          vaultOwnerToken: "vault-token-2",
          isVaultUnlocked: true,
        });
      });
      expect(revisit.result.current.preferences).toEqual(VISIBLE_MAP_PREFS);
      expect(observedLoading.every((flag) => flag === false)).toBe(true);

      // Vault lock discards in-memory preferences immediately.
      await act(async () => {
        OneLocationMapPreferencesResource.discard(OWNER_ID);
        advanceVaultSessionEpoch();
        revisit.rerender({
          userId: OWNER_ID,
          vaultOwnerToken: null,
          isVaultUnlocked: false,
        });
      });
      expect(revisit.result.current.preferences).toBeNull();
      expect(revisit.result.current.loading).toBe(false);

      // Sign-out also clears immediately even without explicit isVaultUnlocked prop.
      OneLocationMapPreferencesResource.write(OWNER_ID, VISIBLE_MAP_PREFS);
      const signedIn = renderHook(
        (props: { userId: string | null; vaultOwnerToken: string | null }) =>
          useOneLocationMapPreferences(props),
        {
          initialProps: {
            userId: OWNER_ID as string | null,
            vaultOwnerToken: "vault-token-3" as string | null,
          },
        },
      );
      expect(signedIn.result.current.preferences).toEqual(VISIBLE_MAP_PREFS);
      await act(async () => {
        OneLocationMapPreferencesResource.discard(OWNER_ID);
        signedIn.rerender({ userId: null, vaultOwnerToken: null });
      });
      expect(signedIn.result.current.preferences).toBeNull();
      expect(storageSetSpy).not.toHaveBeenCalled();
    } finally {
      storageSetSpy.mockRestore();
    }
  });

  it("reuses OneLocationStateResource in memory for useUnseenLocationShareCount without bespoke drifting keys, survives silent renewal, and clears on lock/sign-out", async () => {
    const storageSetSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse("2026-12-30T09:00:00.000Z"));
      const activeState = makeLocationState({
        receivedGrants: [
          {
            id: "received-grant-1",
            ownerUserId: "friend-2",
            recipientUserId: OWNER_ID,
            recipientKeyId: "rk-owner",
            consentScope: "location.live",
            capabilityScopes: [],
            durationHours: 1,
            status: "active",
            expiresAt: "2026-12-30T10:00:00.000Z",
          },
        ],
        requests: [
          {
            id: "req-1",
            ownerUserId: OWNER_ID,
            requesterUserId: "friend-3",
            requesterDisplayName: "Avery",
            status: "pending",
            requestedDurationHours: 1,
            requestedDurationMode: "timed",
            expiresAt: "2026-12-30T10:00:00.000Z",
            createdAt: "2026-12-29T08:00:00.000Z",
            updatedAt: "2026-12-29T08:00:00.000Z",
          },
        ],
      });

      // Seed REAL OneLocationStateResource (writes canonical CACHE_KEYS.ONE_LOCATION_STATE).
      OneLocationStateResource.write(OWNER_ID, activeState);

      const hook = renderHook(() => useUnseenLocationShareCount());

      // Synchronously reads 2 from memory with ZERO redundant getState() call
      // and ZERO bespoke drifting key.
      expect(hook.result.current).toBe(2);
      expect(boundary.getState).not.toHaveBeenCalled();
      const keys = CacheService.getInstance().getStats().keys;
      expect(keys).toContain(CACHE_KEYS.ONE_LOCATION_STATE(OWNER_ID));
      expect(
        keys.some((key) => key.startsWith("one_location_received_active:")),
      ).toBe(false);

      // Silent token renewal keeps count intact while vault remains unlocked.
      await act(async () => {
        advanceVaultSessionEpoch({ renewal: true });
        boundary.vault.vaultOwnerToken = null;
        hook.rerender();
      });
      expect(hook.result.current).toBe(2);

      await act(async () => {
        boundary.vault.vaultOwnerToken = "vault-token-2";
        hook.rerender();
      });
      expect(hook.result.current).toBe(2);

      // Vault lock clears immediately to 0.
      await act(async () => {
        boundary.vault.isVaultUnlocked = false;
        boundary.vault.vaultKey = null;
        boundary.vault.vaultOwnerToken = null;
        OneLocationStateResource.discard(OWNER_ID);
        advanceVaultSessionEpoch();
        hook.rerender();
      });
      expect(hook.result.current).toBe(0);

      // Re-seed and verify sign-out evicts canonical cache key via CacheService.invalidateUser().
      await act(async () => {
        boundary.vault.isVaultUnlocked = true;
        boundary.vault.vaultKey = "next-vault";
        boundary.vault.vaultOwnerToken = "vault-token-3";
        OneLocationStateResource.write(OWNER_ID, activeState);
        hook.rerender();
      });
      expect(hook.result.current).toBe(2);

      await act(async () => {
        OneLocationStateResource.discard(OWNER_ID);
        CacheService.getInstance().invalidateUser(OWNER_ID);
        boundary.authUser = null;
        hook.rerender();
      });
      expect(hook.result.current).toBe(0);
      expect(
        CacheService.getInstance().peek(CACHE_KEYS.ONE_LOCATION_STATE(OWNER_ID)),
      ).toBeNull();
      expect(storageSetSpy).not.toHaveBeenCalled();
    } finally {
      storageSetSpy.mockRestore();
    }
  });

  it("keeps useVaultUnlockGeneration stable across silent token renewals and advances synchronously on lock/unlock", () => {
    const renders: number[] = [];
    const { result } = renderHook(() => {
      const generation = useVaultUnlockGeneration();
      renders.push(generation);
      return generation;
    });
    const initial = result.current;
    expect(renders).toEqual([initial]);

    // Routine silent token renewal must NOT advance unlock generation or force a re-render.
    act(() => {
      advanceVaultSessionEpoch({ renewal: true });
    });
    expect(result.current).toBe(initial);
    expect(renders).toEqual([initial]);

    // Vault lock / key rotation advances unlock generation synchronously.
    act(() => {
      advanceVaultSessionEpoch();
    });
    expect(result.current).toBe(initial + 1);
    expect(renders).toEqual([initial, initial + 1]);
  });
});
