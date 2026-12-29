import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { InviteFlow, type LocationHubViewModel } from "@/components/one-location/redesign/location-redesign-hub";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import {
  Children,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The rungs themselves, not a copy of their labels: Ask and Share must offer
// the same ladder, so the test reads the same list the component does.
import { ROUTES } from "@/lib/navigation/routes";
import { navigateTopShellBack, resolveTopShellBackAction } from "@/lib/navigation/top-shell-back";
import { buildOneLocationNotificationHref } from "@/lib/one-location/notifications";
import * as locationNotifications from "@/lib/one-location/notifications";
import * as liveMapModule from "@/components/one-location/live-map";
import {
  OneLocationContactSyncError,
  type OneLocationContactSignalResult,
} from "@/lib/one-location/contact-signals";
import { INTERNAL_APP_NAVIGATION_REQUEST_EVENT } from "@/lib/utils/browser-navigation";
import { ContactInvitationSessionProvider } from "@/components/connections/contact-invitation-session-provider";
import { dispatchConnectionGraphChanged } from "@/lib/connections/connection-graph-events";
import { ApiError } from "@/lib/services/api-client";
import { SOS_SEND_INTENT_MAX_AGE_MS, SOS_SEND_EXPIRED_MESSAGE } from "@/lib/one-location/sos-trigger";

// These cases prove state, consent and cancellation, not animation frames.
// Real GSAP mutation tweens make JSDOM's semantic queries race a decorative
// render clock. Keep production motion in location-switch.layout.spec.ts and
// one-location-people-rows.layout.spec.ts, which inspect actual browser frames.
// Do not mock operation/gesture owners or relax the behavioral assertions here.
vi.mock("@hushh/morphy/ui/hooks/use-page-enter", () => ({
  usePageEnterAnimation: () => undefined,
}));

const activityAttempt = vi.hoisted(() => ({
  capture: vi.fn(),
  started: vi.fn(),
  settled: vi.fn(),
}));
vi.mock("@/lib/observability/product-activity-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/observability/product-activity-client")>(),
  captureProductAttempt: activityAttempt.capture,
}));

const {
  mockUseRequireAuth,
  mockUseVault,
  mockEnsureKey,
  mockBootstrapKey,
  mockEncryptLocationForRecipient,
  mockDecryptLocationEnvelope,
  mockRegisterKey,
  mockGetPermissionState,
  mockRequestLocationPermission,
  mockOpenLocationSettings,
  mockOpenAppSettings,
  mockCaptureCurrentPosition,
  mockGetRecentSosPosition,
  mockBusGetState,
  mockBusEnsure,
  mockReverseGeocode,
  mockPlacesAutocomplete,
  mockPlaceDetails,
  mockGetMapState,
  mockGetMapPreferences,
  mockUpdateMapPreferences,
  mockAddSavedLocation,
  mockLoadSavedLocations,
  mockStageSavedLocation,
  mockClearSavedLocation,
  mockClearPreVaultForUser,
  mockCreateGrant,
  mockStoreEnvelope,
  mockSendSosEmails,
  mockViewEnvelope,
  mockRevokeGrant,
  mockRevokeAllOwnerGrants,
  mockStopEmergencySos,
  mockShortenGrant,
  mockSetGrantDuration,
  mockRequestAccess,
  mockApproveRequest,
  mockWithdrawRequest,
  mockUpdateAutoApprovePreference,
  mockCreatePublicInvite,
  mockRefreshPublicInviteLocation,
  mockRevokePublicInvite,
  mockCreateCircleInvite,
  mockEnsureSmsSystemCircle,
  mockGetSmsContacts,
  mockGetSmsRecipientRoster,
  mockAddNamedCircleMembers,
  mockListNamedCircleEligibleConnections,
  mockListNamedCircleEligibleConnectionsPage,
  mockListCircles,
  mockGetCircle,
  mockListCircleMembersPage,
  mockGetActivity,
  mockGetState,
  mockGetNearbyPresence,
  mockCheckoutNearby,
  mockSyncCurrentUser,
  mockSyncOneLocationContactSignals,
  mockSearchConnectionDirectory,
  mockListConnections,
  mockListRecipientsPage,
  mockSendConnectionRequest,
  mockTrackEvent,
  mockRouterPush,
  mockRouterReplace,
  mockRouterBack,
  mockUseSearchParams,
  mockSearchParamsGet,
  mockSearchParams,
  mockCopyToClipboard,
  mockRequestContactCheck,
  mockOpenContactPermissionSettings,
  mockContactsPermissionState,
} = vi.hoisted(() => ({
  mockUseRequireAuth: vi.fn(),
  mockUseVault: vi.fn(),
  mockEnsureKey: vi.fn(),
  mockBootstrapKey: vi.fn(),
  mockEncryptLocationForRecipient: vi.fn(),
  mockDecryptLocationEnvelope: vi.fn(),
  mockRegisterKey: vi.fn(),
  mockGetPermissionState: vi.fn(),
  mockRequestLocationPermission: vi.fn(),
  mockOpenLocationSettings: vi.fn(),
  mockOpenAppSettings: vi.fn(),
  mockCaptureCurrentPosition: vi.fn(),
  mockGetRecentSosPosition: vi.fn(),
  mockBusGetState: vi.fn(),
  mockBusEnsure: vi.fn(),
  mockReverseGeocode: vi.fn(),
  mockPlacesAutocomplete: vi.fn(),
  mockPlaceDetails: vi.fn(),
  mockGetMapState: vi.fn(),
  mockGetMapPreferences: vi.fn(),
  mockUpdateMapPreferences: vi.fn(),
  mockAddSavedLocation: vi.fn(),
  mockLoadSavedLocations: vi.fn(),
  mockStageSavedLocation: vi.fn(),
  mockClearSavedLocation: vi.fn(),
  mockClearPreVaultForUser: vi.fn(),
  mockCreateGrant: vi.fn(),
  mockStoreEnvelope: vi.fn(),
  mockSendSosEmails: vi.fn(),
  mockViewEnvelope: vi.fn(),
  mockRevokeGrant: vi.fn(),
  mockRevokeAllOwnerGrants: vi.fn(),
  mockStopEmergencySos: vi.fn(),
  mockShortenGrant: vi.fn(),
  mockSetGrantDuration: vi.fn(),
  mockRequestAccess: vi.fn(),
  mockApproveRequest: vi.fn(),
  mockWithdrawRequest: vi.fn(),
  mockUpdateAutoApprovePreference: vi.fn(),
  mockCreatePublicInvite: vi.fn(),
  mockRefreshPublicInviteLocation: vi.fn(),
  mockRevokePublicInvite: vi.fn(),
  mockCreateCircleInvite: vi.fn(),
  mockEnsureSmsSystemCircle: vi.fn(),
  mockGetSmsContacts: vi.fn(),
  mockGetSmsRecipientRoster: vi.fn(),
  mockAddNamedCircleMembers: vi.fn(),
  mockListNamedCircleEligibleConnections: vi.fn(),
  mockListNamedCircleEligibleConnectionsPage: vi.fn(),
  mockListCircles: vi.fn(),
  mockGetCircle: vi.fn(),
  mockListCircleMembersPage: vi.fn(),
  mockGetActivity: vi.fn(),
  mockGetState: vi.fn(),
  mockGetNearbyPresence: vi.fn(),
  mockCheckoutNearby: vi.fn(),
  mockSyncCurrentUser: vi.fn(),
  mockSyncOneLocationContactSignals: vi.fn(),
  mockSearchConnectionDirectory: vi.fn(),
  mockListConnections: vi.fn(),
  mockListRecipientsPage: vi.fn(),
  mockSendConnectionRequest: vi.fn(),
  mockTrackEvent: vi.fn(),
  mockRouterPush: vi.fn(),
  mockRouterReplace: vi.fn(),
  mockRouterBack: vi.fn(),
  mockUseSearchParams: vi.fn(),
  mockSearchParamsGet: vi.fn(),
  mockSearchParams: {
    get: vi.fn(),
    toString: () => "",
  },
  mockCopyToClipboard: vi.fn(),
  mockRequestContactCheck: vi.fn(() => true),
  mockOpenContactPermissionSettings: vi.fn(),
  mockContactsPermissionState: vi.fn(),
}));

mockSearchParams.get = mockSearchParamsGet;

vi.mock("@/lib/capacitor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/capacitor")>()),
  HushhContacts: { getPermissionState: mockContactsPermissionState },
}));

vi.mock("next/navigation", () => {
  // Next returns its context router, not a fresh object on each render.
  // Stable identity also lets notification-open effects settle before URL normalization.
  const router = { push: mockRouterPush, replace: mockRouterReplace, back: mockRouterBack };
  return {
    usePathname: () => "/one/location",
    useRouter: () => router,
    useSearchParams: mockUseSearchParams,
  };
});

vi.mock("@/hooks/use-auth", () => ({
  useRequireAuth: mockUseRequireAuth,
  useAuth: () => {
    const auth = mockUseRequireAuth();
    return { user: auth.user, userId: auth.userId ?? null };
  },
}));

vi.mock("@/lib/contacts/use-contact-discoverability-consent", () => ({
  useContactDiscoverabilityConsent: () => ({
    requestContactCheck: mockRequestContactCheck,
    preference: { status: "decided", enabled: false, ruleVersion: 1 },
    dialogProps: {
      open: false,
      ready: false,
      loading: false,
      savingChoice: null,
      error: null,
      actionLabel: "Find contacts",
      onOpenChange: vi.fn(),
      onChoose: vi.fn(),
      onRetry: vi.fn(),
    },
  }),
}));

// CapabilityExploreCard (rendered on the location tab) reads useAuth from the
// firebase auth context directly, so it needs its own stub in this harness.
vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({ user: { uid: "user_a" }, userId: "user_a", loading: false }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: mockUseVault,
}));

vi.mock("@/components/one-location/onboarding/location-picker-map", () => ({
  LocationPickerMap: ({
    ref,
    onConfirm,
    onCancel,
    onSelectionChange,
    onReadyChange,
    initialLatitude,
    initialLongitude,
    confirmLabel,
    cancelLabel,
  }: {
    ref?: Ref<{ confirm: () => boolean }>;
    onConfirm: (picked: {
      latitude: number;
      longitude: number;
      address: string;
    }) => void;
    onCancel: () => void;
    onSelectionChange?: (picked: {
      latitude: number;
      longitude: number;
      address: string;
    }) => void;
    onReadyChange?: (ready: boolean) => void;
    initialLatitude: number;
    initialLongitude: number;
    confirmLabel?: string;
    cancelLabel?: string;
  }) => {
    const picked = useMemo(
      () => ({
        latitude: 28.6139,
        longitude: 77.209,
        address: "Kartavya Path, New Delhi, Delhi 110001, India",
      }),
      [],
    );

    useImperativeHandle(
      ref,
      () => ({
        confirm: () => {
          onConfirm(picked);
          return true;
        },
      }),
      [onConfirm, picked],
    );
    useEffect(() => {
      onSelectionChange?.(picked);
      onReadyChange?.(true);
      return () => onReadyChange?.(false);
    }, [onReadyChange, onSelectionChange, picked]);

    return (
      <div aria-label="Mock location picker" data-initial-point={`${initialLatitude},${initialLongitude}`}>
        {confirmLabel ? (
          <button type="button" onClick={() => onConfirm(picked)}>
            {confirmLabel}
          </button>
        ) : null}
        {cancelLabel ? (
          <button type="button" onClick={onCancel}>
            {cancelLabel}
          </button>
        ) : null}
      </div>
    );
  },
}));

vi.mock("@/components/one-location/saved-locations-section", () => ({
  SavedLocationsSection: () => (
    <section aria-label="Saved Locations">Saved Locations</section>
  ),
}));

vi.mock("@/components/location/ratings/place-ratings", () => ({
  PlaceRatings: () => (
    <section data-testid="one-location-place-ratings">Place Ratings</section>
  ),
}));

vi.mock("@/lib/observability/client", () => ({
  trackEvent: mockTrackEvent,
  toDurationBucket: () => "lt_100ms",
}));

vi.mock("@/components/vault/vault-lock-guard", () => ({
  VaultLockGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

// Location redesign uses SwipeViews for its route-owned tabs. This suite tests
// the Location views, so replace the browser viewport primitive with controls
// that simulate a swipe by reporting the selected tab upward.
vi.mock("@hushh/morphy/ui/swipe-views", () => ({
  SwipeViews: ({
    children,
    options,
    activeValue,
    onSelectionChange,
    viewportMinHeight,
    heightMode,
  }: {
    children: ReactNode;
    options: readonly { label: string; value: string }[];
    activeValue: string;
    onSelectionChange?: (value: string) => void;
    viewportMinHeight?: string;
    heightMode?: "max" | "active";
  }) => {
    const activeIndex = options.findIndex(({ value }) => value === activeValue);
    const activeChild = Children.toArray(children)[activeIndex];

    return (
      <div
        data-testid="location-swipe-views"
        data-viewport-min-height={viewportMinHeight}
        data-height-mode={heightMode ?? "max"}
      >
        {options.map(({ label, value }) => (
          <button
            key={value}
            type="button"
            aria-pressed={value === activeValue}
            onClick={() => onSelectionChange?.(value)}
          >
            {label}
          </button>
        ))}
        {activeChild}
      </div>
    );
  },
}));

vi.mock("@/components/vault/vault-flow", () => ({
  VaultFlow: ({
    onSuccess,
  }: {
    onSuccess: (meta?: { mode: string }) => void;
  }) => (
    <button type="button" onClick={() => onSuccess({ mode: "passphrase" })}>
      Mock Vault Flow
    </button>
  ),
}));

vi.mock("@/lib/one-location/key-bootstrap", () => ({ bootstrapCurrentUserLocationRecipientKey: mockBootstrapKey }));
vi.mock("@/lib/one-location/encryption", () => ({
  ensureLocationRecipientKey: mockEnsureKey,
  encryptLocationForRecipient: mockEncryptLocationForRecipient,
  decryptLocationEnvelope: mockDecryptLocationEnvelope,
  // Mirrors the real export. The page reads this constant inside its view-error
  // handler, so omitting it made every recipient-side failure path throw a
  // vitest "no export is defined" error from inside the catch block — which
  // Promise.allSettled then swallowed, hiding the whole branch from these tests.
  RECIPIENT_KEY_UNAVAILABLE_MESSAGE:
    "Recipient key unavailable for this location share.",
  ensureVaultSyncedRecipientKey: vi.fn(async () => ({
    ...(await mockEnsureKey()),
    encryptedPrivateKeyJwk: { ciphertext: "sealed-private-key", iv: "iv", tag: "tag", algorithm: "AES-256-GCM", encoding: "base64" },
    needsRegister: false,
  })),
}));

// The live publisher reads the shared position store rather than reaching the
// device itself, so the store is what these tests have to stand up. Left
// permanently "ready" with a fix measured now: that is the state a session with
// a running movement watch is in, and it is the precondition for every publish
// assertion below.
vi.mock("@/lib/one-location/location-bus", () => ({
  LocationBus: {
    getState: mockBusGetState,
    ensure: mockBusEnsure,
    subscribe: vi.fn(() => () => {}),
    watch: vi.fn().mockResolvedValue(() => {}),
    attachUser: vi.fn().mockResolvedValue(undefined),
    syncPermission: vi.fn().mockResolvedValue("granted"),
    request: vi.fn(),
    invalidate: vi.fn(),
    getLastCaptureError: vi.fn(() => null),
    getRecentMeasuredFix: vi.fn(() => null),
    getAccountGeneration: vi.fn(() => 0),
    __resetForTests: vi.fn(),
  },
}));

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    registerRecipientKey: mockRegisterKey,
    getPermissionState: mockGetPermissionState,
    requestLocationPermission: mockRequestLocationPermission,
    openLocationSettings: mockOpenLocationSettings,
    openAppSettings: mockOpenAppSettings,
    getActivity: mockGetActivity,
    getState: mockGetState,
    listRecipientsPage: mockListRecipientsPage,
    getNearbyPresence: mockGetNearbyPresence,
    checkoutNearby: mockCheckoutNearby,
    createGrant: mockCreateGrant,
    storeEnvelope: mockStoreEnvelope,
    sendSosEmails: mockSendSosEmails,
    captureCurrentPosition: mockCaptureCurrentPosition,
    getRecentSosPosition: mockGetRecentSosPosition,
    reverseGeocode: mockReverseGeocode,
    placesAutocomplete: mockPlacesAutocomplete,
    placeDetails: mockPlaceDetails,
    getMapState: mockGetMapState,
    getMapPreferences: mockGetMapPreferences,
    updateMapPreferences: mockUpdateMapPreferences,
    watchCurrentPosition: vi.fn().mockResolvedValue(null),
    clearWatch: vi.fn(),
    clearLocationWatch: vi.fn().mockResolvedValue(undefined),
    startBackgroundShare: vi.fn().mockResolvedValue({ started: false }),
    stopBackgroundShare: vi.fn().mockResolvedValue(undefined),
    requestAlwaysAuthorization: vi
      .fn()
      .mockResolvedValue({ background: "unavailable" }),
    viewEnvelope: mockViewEnvelope,
    revokeGrant: mockRevokeGrant,
    revokeAllOwnerGrants: mockRevokeAllOwnerGrants,
    stopEmergencySos: mockStopEmergencySos,
    shortenGrant: mockShortenGrant,
    setGrantDuration: mockSetGrantDuration,
    requestAccess: mockRequestAccess,
    updateAutoApprovePreference: mockUpdateAutoApprovePreference,
    approveRequest: mockApproveRequest,
    withdrawRequest: mockWithdrawRequest,
    denyRequest: vi.fn(),
    referRecipient: vi.fn(),
    createPublicInvite: mockCreatePublicInvite,
    refreshPublicInviteLocation: mockRefreshPublicInviteLocation,
    createCircleInvite: mockCreateCircleInvite,
    revokePublicInvite: mockRevokePublicInvite,
    revokeCircleInvite: vi.fn(),
    // Provisioning a code requires an explicit action in the invite screen.
    listCircles: mockListCircles,
    getCircle: mockGetCircle,
    getCircleOverview: mockGetCircle,
    listCircleMembersPage: mockListCircleMembersPage,
    ensureSmsSystemCircle: mockEnsureSmsSystemCircle,
    getSmsContacts: mockGetSmsContacts,
    getSmsRecipientRoster: mockGetSmsRecipientRoster,
    createNamedCircle: vi.fn().mockResolvedValue({
      id: "circle_onboarding",
      name: "Test's Circle",
      kind: "family",
      role: "owner",
      memberCount: 1,
      memberLimit: 8,
      members: [],
      activeInviteCode: null,
    }),
    updateNamedCircle: vi.fn(),
    deleteNamedCircle: vi.fn(),
    createNamedCircleInviteCode: vi.fn().mockResolvedValue({
      id: "invite_code_1",
      circleId: "circle_onboarding",
      code: "HUSHH123",
      expiresAt: "2026-05-23T07:30:00.000Z",
    }),
    revokeNamedCircleInviteCode: vi.fn(),
    resolveNamedCircleCode: vi.fn(),
    joinNamedCircle: vi.fn(),
    leaveNamedCircle: vi.fn(),
    removeNamedCircleMember: vi.fn(),
    listNamedCircleEligibleConnections: mockListNamedCircleEligibleConnections,
    listNamedCircleEligibleConnectionsPage:
      mockListNamedCircleEligibleConnectionsPage,
    addNamedCircleMembers: mockAddNamedCircleMembers,
    listNamedCircleMemberInvites: vi.fn().mockResolvedValue([]),
    acceptNamedCircleMemberInvite: vi.fn(),
    declineNamedCircleMemberInvite: vi.fn(),
    cancelNamedCircleMemberInvite: vi.fn(),
    addSmsContact: vi.fn(),
    removeSmsContact: vi.fn(),
    routeEta: vi.fn(),
    createGrantWithEnvelope: vi.fn(),
  },
}));

vi.mock("@/lib/one-location/saved-locations", () => ({
  LOCATION_PKM_DOMAIN: "location",
  DuplicateSavedLocationError: class extends Error {},
  addSavedLocation: mockAddSavedLocation,
  loadSavedLocations: mockLoadSavedLocations,
  // Real behaviour, not a stub: the save sheet opens on whatever this returns,
  // and a stub would hide a label being pre-selected over a saved place.
  defaultSavedLocationCategory: (
    existing: ReadonlyArray<{ category: string }> = [],
  ) => {
    const taken = new Set(existing.map((location) => location.category));
    if (!taken.has("home")) return "home";
    if (!taken.has("work")) return "work";
    return "other";
  },
}));

vi.mock("@/lib/services/pre-vault-sensitive-draft-service", () => ({
  PreVaultSensitiveDraftService: {
    stageSavedLocation: mockStageSavedLocation,
    clearSavedLocation: mockClearSavedLocation,
    clearForUser: mockClearPreVaultForUser,
  },
}));

vi.mock("@/lib/one-location/contact-signals", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/one-location/contact-signals")
  >()),
  syncOneLocationContactSignals: mockSyncOneLocationContactSignals,
  openContactPermissionSettings: mockOpenContactPermissionSettings,
}));

vi.mock("@/lib/utils/clipboard", () => ({
  copyToClipboard: mockCopyToClipboard,
}));

vi.mock("@/lib/services/account-identity-service", () => ({
  AccountIdentityService: {
    syncCurrentUser: mockSyncCurrentUser,
  },
}));

// The self-map avatar is wired through this hook (photo or initials fallback,
// never the stock pin). This suite covers sharing/settings behavior, not the
// avatar, so it stays inert here -- same as profile-avatar-editor under test.
vi.mock("@/hooks/use-effective-avatar-url", () => ({
  useEffectiveAvatarUrl: () => null,
}));

vi.mock("@/lib/services/connections-service", () => ({
  ConnectionsService: {
    searchDirectory: mockSearchConnectionDirectory,
    listConnections: mockListConnections,
    sendRequest: mockSendConnectionRequest,
  },
}));

// Google Contacts is the fallback for browsers with no address book. Both
// modules stay inert by default -- `mockGoogleAvailability` returns
// "unconfigured", which is what a build without NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID
// reports, so every test in this file behaves exactly as it did before unless it
// opts in.
let mockGoogleAvailability: () => string = () => "unconfigured";
const mockPreloadGoogleContactsAuth = vi.fn(async () => undefined);
const mockRequestGoogleContactsToken = vi.fn(async () => "google-token");
const mockGooglePeopleContactSource = vi.fn(() => vi.fn());

vi.mock("@/lib/contacts/google-people-source", () => ({
  googleContactsAvailability: () => mockGoogleAvailability(),
  googlePeopleContactSource: (...args: unknown[]) =>
    mockGooglePeopleContactSource(...(args as [])),
}));

// Only the part that talks to Google is replaced. `isGoogleContactsConsentCancelled`
// comes through untouched on purpose: it IS the contract under test, and a
// hand-written copy here would keep passing after the real one broke.
vi.mock("@/lib/contacts/google-contacts-token", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/contacts/google-contacts-token")
  >()),
  preloadGoogleContactsAuth: () => mockPreloadGoogleContactsAuth(),
  requestGoogleContactsToken: (...args: unknown[]) =>
    mockRequestGoogleContactsToken(...(args as [])),
}));

// The device Location switch is a preference over LOCAL state. Its handlers
// must never reach the account's sharing posture (`PATCH account-settings`),
// so the write is a spy the pause/resume tests below assert stays untouched.
const {
  mockUpdateLocationAccountSettings,
  mockPauseLocationUpdates,
  mockResumeLocationUpdates,
} = vi.hoisted(() => ({
  mockUpdateLocationAccountSettings: vi.fn(),
  mockPauseLocationUpdates: vi.fn(),
  mockResumeLocationUpdates: vi.fn(),
}));
vi.mock("@/lib/location/account-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/location/account-settings")>()),
  updateLocationAccountSettings: mockUpdateLocationAccountSettings,
  pauseLocationUpdates: mockPauseLocationUpdates,
  resumeLocationUpdates: mockResumeLocationUpdates,
}));

vi.mock("sonner", () => {
  const toast = vi.fn();
  return {
    toast: Object.assign(toast, {
      success: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      message: vi.fn(),
      warning: vi.fn(),
      dismiss: vi.fn(),
    }),
  };
});

import { LocationAccountSettingsResource, normalizeLocationAccountSettings } from "@/lib/location/account-settings";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationAgentPage } from "@/app/one/location/page";
import { prepareLocalOnboardingAction, resolveLocalOnboardingHandler } from "@/lib/agent/local-onboarding-actions";
import { loadSosIncident, saveSosIncident } from "@/lib/one-location/sos-incident";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchOneLocationStateChanged } from "@/lib/one-location/one-location-state-events";
import { toast } from "sonner";

if (!window.localStorage) {
  const localStorageStore = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => localStorageStore.clear(),
      getItem: (key: string) => localStorageStore.get(key) ?? null,
      removeItem: (key: string) => localStorageStore.delete(key),
      setItem: (key: string, value: string) =>
        localStorageStore.set(key, String(value)),
    },
  });
}

function locationState() {
  return {
    autoApprovePreference: {
      enabled: false,
      scope: null,
      enabledAt: null,
      ruleVersion: 0,
    },
    recipients: [
      {
        userId: "user_b",
        displayName: "Trusted B",
        maskedPhone: "******8012",
        phoneVerified: true,
        keyId: "key_b",
        publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
        keyAlgorithm: "ECDH-P256-AES256-GCM",
        canReceiveLocation: true,
        recommendationScore: 96,
        recommendationRank: 1,
        recommendationTier: "trusted_circle",
        recommendationCategory: "trusted_circle",
        recommendationCategoryLabel: "Trusted Circle",
        recommendationSummary: "Recently shared location with you",
        recommendationReasons: [
          {
            code: "recent_share",
            label: "Recent share history",
            weight: 60,
          },
        ],
        trustLevel: "high",
      },
      {
        userId: "user_c",
        displayName: "Advisor C",
        maskedPhone: "******4455",
        phoneVerified: true,
        keyId: null,
        publicKeyJwk: null,
        keyAlgorithm: "test-location-key-agreement",
        canReceiveLocation: false,
        recommendationScore: 42,
        recommendationRank: 2,
        recommendationTier: "setup_needed",
        recommendationCategory: "professional_network",
        recommendationCategoryLabel: "Advisor network",
        recommendationSummary: "Open One Location once to finish setup",
        recommendationReasons: [
          {
            code: "professional_match",
            label: "Advisor network",
            weight: 30,
          },
        ],
      },
      {
        userId: "user_d",
        displayName: "Investor D",
        maskedPhone: "******9911",
        phoneVerified: true,
        keyId: "key_d",
        publicKeyJwk: { kty: "EC", crv: "P-256", x: "x2", y: "y2" },
        keyAlgorithm: "test-location-key-agreement",
        canReceiveLocation: true,
        recommendationScore: 78,
        recommendationRank: 3,
        recommendationTier: "kai_network",
        recommendationCategory: "professional_network",
        recommendationCategoryLabel: "Investor network",
        recommendationSummary: "Aligned with your investor circle",
        recommendationReasons: [
          {
            code: "investor_match",
            label: "Investor network",
            weight: 42,
          },
        ],
        trustLevel: "medium",
      },
    ],
    ownerGrants: [
      {
        id: "grant_1",
        ownerUserId: "user_a",
        recipientUserId: "user_b",
        recipientDisplayName: "Trusted B",
        recipientMaskedPhone: "******8012",
        recipientKeyId: "key_b",
        status: "active",
        consentScope: "cap.location.live.view",
        capabilityScopes: ["cap.location.live.view"],
        durationHours: 1,
        expiresAt: "2026-05-20T08:00:00.000Z",
      },
    ],
    receivedGrants: [],
    requests: [],
    referrals: [],
    publicInvites: [],
    publicInviteSubmissions: [],
    capabilityScopes: [
      "cap.location.live.share",
      "cap.location.live.view",
      "cap.location.live.request",
      "cap.location.live.revoke",
      "cap.location.live.refer_request",
    ],
  };
}

function locationActivity() {
  return {
    range: "30d",
    summary: {
      sharedWithCount: 1,
      activeShareCount: 1,
      requestsReceivedCount: 1,
      requestsSentCount: 1,
      viewsCount: 1,
      publicLinkCount: 1,
      publicResponseCount: 1,
      totalEvents: 5,
    },
    buckets: [
      {
        key: "2026-05-20",
        label: "May 20",
        shares: 2,
        requests: 2,
        views: 1,
        publicActivity: 1,
        total: 5,
      },
    ],
    events: [
      {
        id: "event_viewed",
        kind: "share",
        eventType: "location_share_viewed",
        occurredAt: "2026-05-20T07:45:00.000Z",
        title: "Viewed by Trusted B",
        detail: "Private sharing - May 20, 07:45 UTC",
      },
      {
        id: "event_shared",
        kind: "share",
        eventType: "location_share_created",
        occurredAt: "2026-05-20T07:30:00.000Z",
        title: "Shared with Trusted B",
        detail: "Private sharing - May 20, 07:30 UTC",
      },
      {
        id: "event_request",
        kind: "request",
        eventType: "location_access_request",
        occurredAt: "2026-05-20T07:25:00.000Z",
        title: "Request from Advisor C",
        detail: "Approval workflow - May 20, 07:25 UTC",
      },
      {
        id: "event_public",
        kind: "public",
        eventType: "location_public_invite_submitted",
        occurredAt: "2026-05-20T07:20:00.000Z",
        title: "Response from Visitor Alpha",
        detail: "Request link - May 20, 07:20 UTC",
      },
    ],
  };
}

async function openLocationFeatureStep() {
  expect(await screen.findByRole("heading", { level: 1, name: "Save your first place" })).toBeTruthy();
}

async function expectLocationInviteStep() {
  expect(await screen.findByRole("heading", { name: "Build your circle", exact: true })).toBeTruthy();
}

/** The terminal CTA. Its label names the destination, which differs by mode. */
function locationFinishButton() {
  return screen.findByRole("button", { name: /Open One Location|Finish/ });
}

async function reachLocationOnboardingFinalStep() {
  await expectLocationInviteStep();
  expect(await locationFinishButton()).toBeEnabled();
}

// Tests for optional contacts and completion resume their own screen.
// Deferring the place now exits onboarding, so it cannot prepare this fixture.
function resumeReadyScreen(mode: "setup" | "workspace" = "workspace") {
  window.sessionStorage.setItem(`one_location_onboarding_progress_v1:${mode}:user_a`, "ready");
}

async function openReadyContactsPanel() {
  const disclosure = await screen.findByRole("button", {
    name: "Find contacts",
  });
  fireEvent.click(disclosure);
  return screen.findByTestId("one-location-onboarding-contacts-surface");
}

function contactSyncOutcomeFixture(
  overrides: Partial<OneLocationContactSignalResult> = {},
): OneLocationContactSignalResult {
  const matches: OneLocationContactSignalResult["matches"] = [
    {
      lookupId: "new",
      userId: "new",
      displayName: "Asha Rao",
      photoUrl: null,
      outcome: "auto_connected",
    },
    {
      lookupId: "existing",
      userId: "existing",
      displayName: "Meena Shah",
      photoUrl: null,
      outcome: "already_connected",
    },
    {
      lookupId: "removed",
      userId: "removed",
      displayName: "Ravi Kumar",
      photoUrl: null,
      outcome: "suppressed",
    },
  ];
  return {
    matches,
    matchedUserIds: matches.map((match) => match.userId),
    totalContacts: 3,
    readContactCount: 3,
    checkedContactCount: 3,
    matchedContactCount: 3,
    unmatchedContactCount: 0,
    uncheckableContactCount: 0,
    excludedSelfContactCount: 0,
    lookupLimitedContactCount: 0,
    lookupLimitExceeded: false,
    unknownContactCount: 0,
    mutationOutcomeUnknown: false,
    uncheckedContactCount: 0,
    inviteCandidateCount: 0,
    autoConnectedCount: 1,
    alreadyConnectedCount: 1,
    requestRequiredCount: 0,
    suppressedCount: 1,
    completedBatchCount: 1,
    totalBatchCount: 1,
    partial: false,
    sourcePlatform: "ios",
    region: "IN",
    limited: false,
    truncated: false,
    ...overrides,
  };
}

/** Reach the last screen and press the CTA that settles onboarding. */
async function finishLocationOnboarding() {
  await reachLocationOnboardingFinalStep();
  const finish = await locationFinishButton();
  await waitFor(() => expect(finish).toBeEnabled());
  fireEvent.click(finish);
}

async function skipLocationEntryFlow(options: { expectMain?: boolean } = {}) {
  // There is not always an entry flow to skip.
  //
  // A URL that names a destination -- any `?action=` -- no longer gets the
  // first-run takeover, because arriving ON a screen is not a first run and
  // the greeting was rendering in front of the thing the link pointed at.
  // Callers that set an action therefore have nothing to dismiss, and this
  // helper's job is "get past the entry flow", which is already true.
  const onboardingShowing = screen.queryByTestId("one-location-onboarding");
  if (onboardingShowing) {
    const later = await screen.findByRole("button", { name: "Set up later" });
    await waitFor(() => expect(later).toBeEnabled());
    fireEvent.click(later);
  }

  // Completion settles asynchronously now that it is driven by a press rather
  // than a timer. Wait for the overlay to actually unmount, or callers assert
  // against a workspace that is still behind it.
  if (options.expectMain !== false) {
    await waitFor(() =>
      expect(screen.queryByTestId("one-location-onboarding")).toBeNull(),
    );
  }

  if (options.expectMain !== false) {
    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();
  }

}

function mockLocationSearchParams(query: string) {
  const params = new URLSearchParams(query);
  mockSearchParams.toString = () => params.toString();
  mockSearchParamsGet.mockImplementation((name: string) => params.get(name));
  mockUseSearchParams.mockReturnValue(mockSearchParams);
}

/**
 * Hold the next device fix open and hand back its release. Lets a test assert
 * what the UI does DURING the capture — the window the Location switch used to
 * spend frozen. Install it just before the action under test.
 */
function holdNextCapture(): () => void {
  let release: (() => void) | null = null;
  mockCaptureCurrentPosition.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            latitude: 28.6139,
            longitude: 77.209,
            accuracyM: 12,
            capturedAt: "2026-07-31T00:00:00.000Z",
            sourcePlatform: "web",
          });
      }),
  );
  return () => {
    if (!release) throw new Error("No capture was in flight to release.");
    release();
  };
}

async function switchLocationTab(
  name: "Now" | "People" | "Links",
  expectedHeading: string,
) {
  fireEvent.click(screen.getByRole("button", { name }));
  if (name === "People") {
    expect(await screen.findByTestId("one-location-people-search")).toBeTruthy();
  } else {
    expect(await screen.findByRole("heading", { name: expectedHeading })).toBeTruthy();
  }
}

async function openSharePersonStep() {
  fireEvent.click(
    screen.queryByRole("button", { name: /^Share location$/i }) ??
      screen.getByRole("button", { name: /^Share with more$/i }),
  );
  expect(
    await screen.findByRole("heading", { name: "Who can see you?" }),
  ).toBeTruthy();
}

// Details and the old separate consent check are ONE step now: "Ready to
// share?" carries the duration, the note, and the live read-back of who can see
// you, so there is no navigation between setting a value and confirming it.
async function openShareConfirmStep() {
  await openSharePersonStep();
  // No recipient is auto-selected anymore — the user must pick someone before
  // Continue is enabled. Select the first ready recipient (the action button's
  // accessible name is the aria-label "Select <name> for private sharing").
  fireEvent.click(
    screen.getByRole("button", {
      name: /Select Trusted B for private sharing/i,
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(
    await screen.findByRole("heading", { name: "Ready to share?" }),
  ).toBeTruthy();
  expect(
    screen.queryByText((_, node) =>
      node?.tagName === "P" &&
      /They'll be notified and see your .* until sharing ends\. You can stop anytime\./.test(
        node.textContent ?? "",
      ),
    ),
  ).toBeNull();
  expect(
    screen.getByText(/^Ends .+\. You can stop anytime\.$/),
  ).toBeVisible();
}

async function openAskFlow() {
  fireEvent.click(screen.getByRole("button", { name: /Ask for location/i }));
  expect(
    await screen.findByRole("heading", { name: "Ask for location" }),
  ).toBeTruthy();
}

async function openPeoplePersonActions(name: string) {
  fireEvent.click(
    await screen.findByRole("button", {
      name: new RegExp(`Open Location actions for ${name}`, "i"),
    }),
  );
  expect(await screen.findByRole("dialog", { name })).toBeTruthy();
}

async function selectAskRecipient(name: RegExp) {
  fireEvent.click(
    screen.getByRole("button", {
      name,
    }),
  );
}

async function continueAskFlow() {
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  // Continue opens the requested access duration and reason step.
  expect(
    await screen.findByRole("heading", { name: "How long should they share?" }),
  ).toBeTruthy();
}

/**
 * The Links tab IS the create-a-link screen now.
 *
 * This used to click "Create link" to reach a separate `?action=temp-link`
 * screen, whose own "Create link" was the one that actually created. The
 * duration question and the create button are on the tab itself, so opening
 * the tab is the whole of it -- and the helper asserts the duration control is
 * there, which is what proves the screen collapsed rather than disappeared.
 */
async function openTemporaryLinkFlow() {
  fireEvent.click(screen.getByRole("button", { name: "Links" }));
  expect(await screen.findByText("Public location link")).toBeTruthy();
  expect(screen.getByText("Duration")).toBeTruthy();
}

describe("OneLocationAgentPage", () => {
  it("link review cancellation leaves location and clipboard alone", async () => {
    mockGetState.mockResolvedValue({...locationState(),ownerGrants:[]});
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await openTemporaryLinkFlow();
    const reads=mockCaptureCurrentPosition.mock.calls.length;
    fireEvent.click(screen.getByRole("button",{name:"Create link"}));
    const dialog=await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button",{name:"Cancel"}));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(reads);
    expect(mockCreatePublicInvite).not.toHaveBeenCalled();
  });
  it("links tab revokes a restored public invite without a duplicate top-bar stop button, unsupported share never copies", async () => {
    const invite = activePublicInvite();
    mockGetState.mockResolvedValue({...locationState(), publicInvites:[invite]});
    mockRevokePublicInvite.mockResolvedValue({status:"revoked"});
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    expect(screen.queryByRole("button",{name:/Stop public link/})).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Links"}));
    fireEvent.click(await screen.findByRole("button",{name:"Share"}));
    await waitFor(()=>expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Copy link")));
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"Revoke link"}));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button",{name:"Revoke link"}));
    await waitFor(()=>expect(mockRevokePublicInvite).toHaveBeenCalledWith(expect.objectContaining({inviteId:invite.id})));
  });

  afterEach(() => {
    // Restore clocks and injected browser globals even when a test fails.
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    mockRequestContactCheck.mockReturnValue(true);
    mockOpenContactPermissionSettings.mockResolvedValue(true);
    mockContactsPermissionState.mockImplementation(async () => ({
      state: "contacts" in navigator ? "prompt" : "unavailable",
    }));
    vi.clearAllMocks();
    // Clear queued one-shot responses before reinstalling these defaults.
    for (const mock of [
      mockGetState, mockCaptureCurrentPosition, mockCreateGrant, mockRevokeGrant, mockStopEmergencySos,
      mockViewEnvelope, mockReverseGeocode, mockGetCircle, mockListRecipientsPage,
    ]) mock.mockReset();
    // The shared store, holding a fix measured now — what a session with a
    // live movement watch looks like, and the precondition for the publisher.
    const busSnapshot = {
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 12,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web" as const,
    };
    const busState = {
      status: "ready",
      permission: "granted",
      snapshot: busSnapshot,
      snapshotOrigin: "fresh",
      error: null,
    };
    mockBusGetState.mockReturnValue(busState);
    mockBusEnsure.mockImplementation(async () => {
      const snapshot = { ...busSnapshot, capturedAt: new Date().toISOString() };
      mockBusGetState.mockReturnValue({ ...busState, snapshot });
      return snapshot;
    });
    Element.prototype.scrollIntoView = vi.fn();
    window.localStorage.clear();
    window.sessionStorage.clear();
    LocationAccountSettingsResource.__resetForTests();
    mockPauseLocationUpdates.mockReset();
    mockResumeLocationUpdates.mockReset();
    // Existing workspace fixtures model a user with active grants and shares.
    LocationAccountSettingsResource.write("user_a", normalizeLocationAccountSettings({ sharing_state: "on" }));
    const { clearSosIncident } = await import("@/lib/one-location/sos-incident");
    clearSosIncident();
    // Most page-flow tests are not about the optional saved-place prompt.
    // A dedicated integration test below clears this outcome and proves it.
    window.localStorage.setItem(
      "one_location_saved_location_prompt_v1:user_a",
      "1",
    );
    window.localStorage.setItem(
      "one_location_saved_location_prompt_v2:user_a",
      "skipped",
    );
    // The workspace now seeds from the memory-only OneLocationStateResource
    // (CacheService singleton); clear it so a prior test's server-state
    // snapshot cannot leak into the next test's initial render.
    const { CacheService } = await import("@/lib/services/cache-service");
    CacheService.getInstance().clear();
    // Clear both the presentation snapshot and in-flight resource state. A
    // test that leaves a request pending must not hand its dead promise or
    // visible stale snapshot to the next test.
    const { OneLocationStateResource } =
      await import("@/lib/one-location/one-location-state-resource");
    OneLocationStateResource.discard("user_a");
    const { forgetOneLocationControlPreference } =
      await import("@/lib/one-location/location-control-state");
    forgetOneLocationControlPreference("user_a");
    // The workspace's decrypted points and last self fix live in a module-level
    // store too, and it was the one the reset above missed: a coarse point left
    // by an earlier test carried into the next one's first render and showed as
    // that test's own state.
    const { clearAllLocationWorkspaceMemory } =
      await import("@/lib/one-location/location-workspace-memory");
    clearAllLocationWorkspaceMemory();
    mockSearchParams.toString = () => "";
    mockSearchParamsGet.mockReturnValue(null);
    mockUseSearchParams.mockReturnValue(mockSearchParams);
    mockUseRequireAuth.mockReturnValue({
      loading: false,
      isAuthenticated: true,
      userId: "user_a",
      phoneNumber: "+919000000001",
      resolveVerifiedPhoneNumber: vi.fn().mockResolvedValue("+919000000001"),
      user: {
        uid: "user_a",
        displayName: "Test User",
        email: "test@example.com",
        photoURL: null,
        getIdToken: vi.fn().mockResolvedValue("id-token"),
      },
    });
    mockUseVault.mockReturnValue({
      isVaultUnlocked: true,
      vaultKey: "vault-key",
      vaultOwnerToken: "vault-token",
    });
    mockEnsureKey.mockResolvedValue({
      keyId: "key_a",
      publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
      algorithm: "ECDH-P256-AES256-GCM",
    });
    mockRegisterKey.mockResolvedValue({});
    // Bootstrap integration is tested at its service boundary; page tests
    // retain the registration port and check canonical recovery is requested.
    mockBootstrapKey.mockImplementation(async ({ userId, vaultOwnerToken }) => {
      const key = await mockEnsureKey(userId);
      await mockRegisterKey({ vaultOwnerToken, ...key });
      return { userId, ...key, canReceiveLocation: true };
    });
    // Back to what a build with no NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID reports,
    // so one opted-in test cannot leak the Google branch into the next.
    mockGoogleAvailability = () => "unconfigured";
    mockPreloadGoogleContactsAuth.mockReset();
    mockPreloadGoogleContactsAuth.mockResolvedValue(undefined);
    mockRequestGoogleContactsToken.mockReset();
    mockRequestGoogleContactsToken.mockResolvedValue("google-token");
    mockGooglePeopleContactSource.mockReset();
    mockGooglePeopleContactSource.mockReturnValue(vi.fn());
    mockGetPermissionState.mockReset();
    mockGetPermissionState.mockResolvedValue({
      state: "granted",
      precise: true,
      background: "foreground-only",
      locationServicesEnabled: true,
    });
    mockOpenLocationSettings.mockResolvedValue({
      opened: true,
      sourcePlatform: "android",
    });
    mockOpenAppSettings.mockResolvedValue({
      opened: true,
      sourcePlatform: "android",
    });
    mockRequestLocationPermission.mockResolvedValue({
      state: "granted",
      precise: true,
      background: "foreground-only",
      locationServicesEnabled: true,
    });
    mockCaptureCurrentPosition.mockResolvedValue({
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 18,
      capturedAt: "2026-05-20T07:30:00.000Z",
      sourcePlatform: "web",
    });
    mockReverseGeocode.mockResolvedValue({
      name: "India Gate",
      formattedAddress: "Kartavya Path, New Delhi, Delhi 110001, India",
      countryCode: "IN",
    });
    mockPlacesAutocomplete.mockResolvedValue([
      {
        placeId: "hushh-office",
        text: "Hushh Office, Bengaluru",
      },
    ]);
    mockPlaceDetails.mockResolvedValue({
      placeId: "hushh-office",
      label: "Hushh Office, Bengaluru, Karnataka, India",
      latitude: 12.9716,
      longitude: 77.5946,
    });
    mockGetMapState.mockResolvedValue({
      preferences: {
        presenceMode: "ghost",
        rendererConsentVersion: "google-maps-renderer-v1",
      },
      freshnessSeconds: 60,
      markers: [],
    });
    mockGetMapPreferences.mockResolvedValue({
      presenceMode: "ghost",
      rendererConsentVersion: "google-maps-renderer-v1",
    });
    mockUpdateMapPreferences.mockResolvedValue({
      presenceMode: "ghost",
      rendererConsentVersion: "google-maps-renderer-v1",
    });
    mockAddSavedLocation.mockResolvedValue([
      {
        id: "home",
        category: "home",
        label: "Home",
        latitude: 28.6139,
        longitude: 77.209,
        address: "Kartavya Path, New Delhi, Delhi 110001, India",
        savedAt: "2026-05-20T07:30:00.000Z",
      },
    ]);
    mockLoadSavedLocations.mockResolvedValue([
      {
        id: "home",
        category: "home",
        label: "Home",
        latitude: 28.6139,
        longitude: 77.209,
        address: "Kartavya Path, New Delhi, Delhi 110001, India",
        savedAt: "2026-05-20T07:30:00.000Z",
      },
    ]);
    mockCreateGrant.mockResolvedValue({
      id: "grant_new",
      ownerUserId: "user_a",
      recipientUserId: "user_b",
      recipientDisplayName: "Trusted B",
      recipientKeyId: "key_b",
      status: "active",
      consentScope: "cap.location.live.view",
      capabilityScopes: ["cap.location.live.view"],
      durationHours: 1,
      expiresAt: "2026-05-20T08:30:00.000Z",
    });
    mockEncryptLocationForRecipient.mockResolvedValue({
      recipientKeyId: "key_b",
      algorithm: "ECDH-P256-AES256-GCM",
      ciphertext: "ciphertext",
      iv: "iv",
      senderEphemeralPublicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
      capturedAt: "2026-05-20T07:30:00.000Z",
      sourcePlatform: "web",
    });
    mockStoreEnvelope.mockResolvedValue({});
    mockSendSosEmails.mockResolvedValue({ emailed: 0, attempted: 1, configured: true, withoutEmail: [] });
    mockViewEnvelope.mockResolvedValue({
      grant: {},
      envelope: {
        recipientKeyId: "key_a",
        algorithm: "ECDH-P256-AES256-GCM",
        ciphertext: "ciphertext",
        iv: "iv",
        senderEphemeralPublicKeyJwk: {
          kty: "EC",
          crv: "P-256",
          x: "x",
          y: "y",
        },
        capturedAt: "2026-05-20T07:30:00.000Z",
        sourcePlatform: "web",
      },
    });
    mockDecryptLocationEnvelope.mockResolvedValue({
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 18,
      capturedAt: "2026-05-20T07:30:00.000Z",
      sourcePlatform: "web",
    });
    mockRevokeGrant.mockResolvedValue({});
    mockStopEmergencySos.mockResolvedValue({ revokedGrantIds: [] });
    mockShortenGrant.mockResolvedValue({});
    mockSetGrantDuration.mockResolvedValue({});
    mockRequestAccess.mockResolvedValue({});
    mockWithdrawRequest.mockResolvedValue({});
    mockCopyToClipboard.mockResolvedValue(true);
    mockCreatePublicInvite.mockResolvedValue({
      publicUrl: "/one/location/view/invite_1",
    });
    mockRefreshPublicInviteLocation.mockResolvedValue({});
    mockEnsureSmsSystemCircle.mockResolvedValue({ members: [] });
    mockGetSmsContacts.mockResolvedValue([]);
    mockGetSmsRecipientRoster.mockImplementation(async (token: string) => {
      const smsContactUserIds = await mockGetSmsContacts(token);
      return { smsContactUserIds, recipients: locationState().recipients.filter((recipient) => smsContactUserIds.includes(recipient.userId)) };
    });
    mockAddNamedCircleMembers.mockResolvedValue({ added: [] });
    mockListNamedCircleEligibleConnections.mockResolvedValue({
      eligibleConnections: [],
      pendingInvites: [],
      remainingCapacity: 19,
    });
    mockListNamedCircleEligibleConnectionsPage.mockResolvedValue({
      eligibleConnections: [],
      pendingInvites: [],
      remainingCapacity: 19,
      page: 1,
      hasMore: false,
      totalCount: 0,
    });
    mockListCircles.mockResolvedValue([]);
    mockGetCircle.mockResolvedValue(undefined);
    mockListCircleMembersPage.mockResolvedValue({
      items: [],
      page: 1,
      hasMore: false,
      totalCount: 0,
    });
    mockGetState.mockResolvedValue(locationState());
    mockGetNearbyPresence.mockResolvedValue({
      presence: null,
      attendees: [],
    });
    mockCheckoutNearby.mockResolvedValue({
      presence: null,
      attendees: [],
    });
    mockGetActivity.mockResolvedValue(locationActivity());
    mockSyncCurrentUser.mockResolvedValue({
      user_id: "user_a",
      phone_verified: true,
    });
    mockSyncOneLocationContactSignals.mockReset().mockResolvedValue({
      matches: [],
      matchedUserIds: [],
      totalContacts: 0,
      inviteCandidateCount: 0,
      readContactCount: 0,
      checkedContactCount: 0,
      matchedContactCount: 0,
      unmatchedContactCount: 0,
      uncheckableContactCount: 0,
      excludedSelfContactCount: 0,
      unknownContactCount: 0,
      mutationOutcomeUnknown: false,
      uncheckedContactCount: 0,
      autoConnectedCount: 0,
      alreadyConnectedCount: 0,
      requestRequiredCount: 0,
      suppressedCount: 0,
      completedBatchCount: 0,
      totalBatchCount: 0,
      partial: false,
      region: null,
      limited: false,
      truncated: false,
      sourcePlatform: "ios",
    });
    mockSearchConnectionDirectory.mockResolvedValue({
      items: [
        {
          userId: "user_b",
          displayName: "Trusted B",
          photoUrl: null,
          email: "trusted@example.com",
          relationship: "connected",
        },
        {
          userId: "user_c",
          displayName: "Advisor C",
          photoUrl: null,
          email: "advisor@example.com",
          relationship: "none",
        },
      ],
      page: 1,
      hasMore: false,
    });
    mockListConnections.mockResolvedValue([
      {
        connectionId: "connection_b",
        userId: "user_b",
        displayName: "Trusted B",
        photoUrl: null,
        createdAt: "2026-05-20T07:00:00.000Z",
      },
    ]);
    // Submission now revalidates against the complete authoritative audience.
    // Paging-specific tests override this response when they need multiple
    // pages or a remote graph change.
    mockListRecipientsPage.mockImplementation(async ({ limit }) => {
      if (limit !== 100) {
        throw new Error("recipient page unavailable in this fixture");
      }
      return {
        items: locationState().recipients,
        page: 1,
        hasMore: false,
        totalCount: locationState().recipients.length,
      };
    });
    mockSendConnectionRequest.mockResolvedValue(undefined);
  });

  it("explains connection-first invites before and after creating a link for a later Circle choice", async () => {
    const onCreateCircleInvite = vi.fn();
    const vm = {
      circles: [
        { id: "family", name: "Family", role: "owner" },
        { id: "friends", name: "Friends", role: "owner" },
      ],
      durationHours: "1", inviteDurationHours: "1", setInviteDurationHours: vi.fn(),
      circleInviteUrl: "", latestActiveCircleInvite: null,
      busy: null, onCreateCircleInvite, expiresLabel: () => "Expires in 1 hour",
      onShareCircleInvite: vi.fn(), onCopyCircleInvite: vi.fn(), onRevokeCircleInvite: vi.fn(),
    } as unknown as LocationHubViewModel;
    const { rerender } = render(<InviteFlow vm={vm} />);
    expect(screen.getByText(/This link connects you on One\. It does not share your location\..*add them to Family/)).toBeVisible();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Target circle" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Friends", exact: true }));
    expect(screen.getByText(/After they accept, you can add them to Friends/)).toBeVisible();
    expect(screen.getByText(/It does not share your location\./)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Create invite" }));
    expect(onCreateCircleInvite).toHaveBeenCalledTimes(1);
    rerender(<InviteFlow vm={{ ...vm, circleInviteUrl: "https://one.example/invite/test", latestActiveCircleInvite: { id: "invite", expiresAt: "2026-12-24T13:00:00Z" } as LocationHubViewModel["latestActiveCircleInvite"] }} />);
    expect(screen.getByRole("heading", { name: "Link created" })).toBeVisible();
    expect(screen.getByText("Connection invite")).toBeVisible();
    expect(screen.getByText("Expires in 1 hour")).toBeVisible();
    expect(screen.getByText(/After they accept, you can add them to Friends/)).toBeVisible();
    expect(screen.queryByText(/Invite for Friends/)).toBeNull();
  });

  it("resolves and shares with a spoken recipient beyond the initial recipient page", async () => {
    // Exercise recipient resolution in the workspace; onboarding has its own cases.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    mockListRecipientsPage.mockImplementation(async ({ query, limit }) => ({
      items: query || limit === 100
        ? [
            {
              userId: "user_beyond_50",
              displayName: "Beyond Fifty",
              maskedPhone: "******5050",
              phoneVerified: true,
              keyId: "key_beyond_50",
              publicKeyJwk: {
                kty: "EC",
                crv: "P-256",
                x: "x50",
                y: "y50",
              },
              keyAlgorithm: "ECDH-P256-AES256-GCM", // gitleaks:allow
              canReceiveLocation: true,
              recommendationScore: 10,
              recommendationRank: 51,
              recommendationTier: "connected",
              recommendationCategory: "connections",
              recommendationCategoryLabel: "Connections",
              recommendationSummary: "Connected",
              recommendationReasons: [],
            },
          ]
        : [],
      page: 1,
      hasMore: false,
      totalCount: query || limit === 100 ? 1 : 0,
    }));

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    const select = resolveLocalOnboardingHandler(
      "location.select_share_recipient",
    );
    const share = resolveLocalOnboardingHandler("location.share_selected");
    expect(select).toBeTruthy();
    expect(share).toBeTruthy();

    let selectionResult: Awaited<ReturnType<NonNullable<typeof select>>>;
    await act(async () => {
      selectionResult = await select!({ person: "Beyond Fifty" });
    });
    expect(selectionResult!).toMatchObject({ status: "succeeded" });
    expect(mockListRecipientsPage).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      page: 1,
      limit: 50,
      query: "Beyond Fifty",
    });

    let shareResult: Awaited<ReturnType<NonNullable<typeof share>>>;
    await act(async () => {
      shareResult = await share!({ duration_hours: "1" });
    });
    expect(shareResult!).toMatchObject({ status: "succeeded" });
    expect(mockCreateGrant).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserId: "user_beyond_50" }),
    );
  });

  it("renders the One-owned encrypted location control surface", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();
    // Keep the bottom-clearance guard scoped to Location's own shell rather
    // than coupling it to a particular desktop measure.
    const pageShell = document.querySelector<HTMLElement>(
      '[data-location-page]',
    );
    expect(pageShell).toBeTruthy();
    expect(pageShell?.className).not.toContain("--app-bottom-fixed-ui");
    expect(pageShell?.className).not.toMatch(/\b(?:sm:|md:)?pb-/u);
    // "fill" makes the pager measure the remaining body so the swipe works
    // from the whole screen below the tabs, not only from the rendered list.
    expect(screen.getByTestId("location-swipe-views")).toHaveAttribute(
      "data-viewport-min-height",
      "fill",
    );
    expect(screen.getByTestId("location-swipe-views")).toHaveAttribute(
      "data-height-mode",
      "active",
    );
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Active shares/i })).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Proximity alerts" }),
    ).toBeNull();
    expect(screen.queryByText("Advisor meetup")).toBeNull();
    expect(screen.queryByRole("button", { name: "Your Map" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Map$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Settings$/i })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Share location$/i }),
    ).toBeTruthy();
    expect(screen.queryByText(/8012|9911/)).toBeNull();
    expect(mockRegisterKey).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      keyId: "key_a",
      publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
      algorithm: "ECDH-P256-AES256-GCM",
    });
    expect(mockBootstrapKey).toHaveBeenCalledWith({ userId: "user_a", vaultOwnerToken: "vault-token", vaultKey: "vault-key", strictRecovery: true });
    expect(mockSyncCurrentUser).toHaveBeenCalledWith(
      expect.objectContaining({ uid: "user_a" }),
    );
  }, 15000);

  it("removes a disconnected person from Share without a page refresh", async () => {
    const initialRecipients = locationState().recipients;
    mockListRecipientsPage.mockResolvedValue({
      items: initialRecipients,
      page: 1,
      hasMore: false,
      totalCount: initialRecipients.length,
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    const nextState = locationState();
    const nextRecipients = nextState.recipients.filter(
      (recipient) => recipient.userId !== "user_d",
    );
    mockGetState.mockClear();
    mockGetState.mockResolvedValue({
      ...nextState,
      recipients: nextRecipients,
    });
    mockListRecipientsPage.mockClear();
    mockListRecipientsPage.mockResolvedValue({
      items: nextRecipients,
      page: 1,
      hasMore: false,
      totalCount: nextRecipients.length,
    });

    await act(async () => {
      dispatchConnectionGraphChanged("user_a");
      await Promise.resolve();
    });
    await waitFor(() => expect(mockGetState).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mockListRecipientsPage.mock.calls.length).toBeGreaterThanOrEqual(2),
    );

    await openSharePersonStep();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: /Investor D for private sharing/i,
        }),
      ).toBeNull(),
    );

  });

  it("does not let an older recipient reload restore a remotely removed person", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    const latestState = locationState();
    const latestRecipients = latestState.recipients.filter(
      (recipient) => recipient.userId !== "user_d",
    );
    let resolveOlderAuthority!: (value: {
      items: typeof latestState.recipients;
      page: number;
      hasMore: boolean;
      totalCount: number;
    }) => void;
    const olderAuthority = new Promise<{
      items: typeof latestState.recipients;
      page: number;
      hasMore: boolean;
      totalCount: number;
    }>((resolve) => {
      resolveOlderAuthority = resolve;
    });
    let authorityReads = 0;
    mockGetState.mockResolvedValue({
      ...latestState,
      recipients: latestRecipients,
    });
    mockListRecipientsPage.mockImplementation(async ({ limit }) => {
      if (limit === 100) {
        authorityReads += 1;
        if (authorityReads === 1) return olderAuthority;
      }
      return {
        items: latestRecipients,
        page: 1,
        hasMore: false,
        totalCount: latestRecipients.length,
      };
    });

    act(() => dispatchConnectionGraphChanged("user_a"));
    await waitFor(() => expect(authorityReads).toBe(1));
    act(() => dispatchConnectionGraphChanged("user_a"));
    await waitFor(() => expect(authorityReads).toBe(2));

    resolveOlderAuthority({
      items: latestState.recipients,
      page: 1,
      hasMore: false,
      totalCount: latestState.recipients.length,
    });
    await act(async () => Promise.resolve());

    await openSharePersonStep();
    expect(
      screen.queryByRole("button", {
        name: /Investor D for private sharing/i,
      }),
    ).toBeNull();
  });

  it.each(["Share", "Ask"])("keeps %s readiness current after key registration, stale pages and revocation", async (flow) => {
    const initial = { ...locationState(), ownerGrants: [] };
    let latest = initial;
    const oldPages: Array<(value: { items: typeof initial.recipients; page: number; hasMore: boolean; totalCount: number }) => void> = [];
    mockGetState.mockImplementation(async () => latest);
    mockListRecipientsPage.mockImplementation(async ({ limit }) => {
      if (latest === initial && limit !== 100) return new Promise((resolve) => oldPages.push(resolve));
      return { items: latest.recipients, page: 1, hasMore: false, totalCount: latest.recipients.length };
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(oldPages.length).toBeGreaterThanOrEqual(2));
    if (flow === "Share") await openSharePersonStep();
    else await openAskFlow();
    if (flow === "Share") expect(screen.getByText("Connected · Location receiving unavailable")).toBeTruthy();
    else expect(screen.queryByText("Connected · Location receiving unavailable")).toBeNull();
    expect(screen.queryByText("Invite them first")).toBeNull();
    const action = flow === "Share" ? /Select Advisor C for private sharing/i : /Select Advisor C for location request/i;
    if (flow === "Share") expect(screen.queryByRole("button", { name: action })).toBeNull();
    else expect(screen.getByRole("button", { name: action })).toBeEnabled();

    latest = { ...initial, recipients: initial.recipients.map((row) => row.userId === "user_c" ? {
      ...row, canReceiveLocation: true, keyId: "new-account-key", publicKeyJwk: { kty: "EC", crv: "P-256", x: "new-x", y: "new-y" },
    } : row) };
    act(() => dispatchOneLocationStateChanged("user_a", ["workspace"]));
    await waitFor(() => expect(screen.queryByText("Connected · Location receiving unavailable")).toBeNull());
    await waitFor(() => expect(mockListRecipientsPage.mock.calls.length).toBeGreaterThanOrEqual(4));
    await act(async () => {
      for (const finish of oldPages) finish({ items: initial.recipients, page: 1, hasMore: false, totalCount: initial.recipients.length });
    });
    expect(screen.getByRole("button", { name: action })).toBeEnabled();
    expect(screen.queryByText("Connected · Location receiving unavailable")).toBeNull();
    expect(screen.getAllByText("Advisor C")).toHaveLength(1);

    latest = { ...initial };
    act(() => dispatchOneLocationStateChanged("user_a", ["workspace"]));
    if (flow === "Share") await waitFor(() => expect(screen.getByText("Connected · Location receiving unavailable")).toBeTruthy());
    else expect(screen.queryByText("Connected · Location receiving unavailable")).toBeNull();
    if (flow === "Share") expect(screen.queryByRole("button", { name: action })).toBeNull();
    else expect(screen.getByRole("button", { name: action })).toBeEnabled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  it.each(["Share", "Ask", "Ask details", "Ask details with another person"])("repairs an open %s audience after a missed deletion notification", async (flow) => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const setInterval = window.setInterval.bind(window);
    let repair: (() => void) | undefined;
    const interval = vi.spyOn(window, "setInterval").mockImplementation((handler, delay, ...args) => {
      if (delay === 60_000 && typeof handler === "function") {
        repair = handler as () => void;
        return 0;
      }
      return setInterval(handler, delay, ...args);
    });
    try {
      mockLocationSearchParams(`action=${flow === "Share" ? "share" : "ask"}`);
      const directory = locationState().recipients;
      const boundedState = { ...locationState(), recipients: directory.filter((person) => person.userId !== "user_d") };
      mockGetState.mockResolvedValue(boundedState);
      mockListRecipientsPage.mockResolvedValue({ items: directory, page: 1, hasMore: false, totalCount: directory.length });
      render(<OneLocationAgentPage />);
      await act(async () => { await skipLocationEntryFlow({ expectMain: false }); });
      const action = flow === "Share" ? /Select Investor D for private sharing/i : /Select Investor D for location request/i;
      expect(await screen.findByRole("button", { name: action })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: action }));
      if (flow === "Ask details with another person") {
        fireEvent.click(screen.getByRole("button", { name: /Select Trusted B for location request/i }));
      }
      if (flow.startsWith("Ask details")) {
        await continueAskFlow();
        expect(screen.getByRole("button", { name: "Send request" })).toBeEnabled();
      }
      expect(repair).toBeTypeOf("function");
      // Only the paged directory changes: this selected account was never in
      // the bounded workspace snapshot. Its unchanged signature cannot repair it.
      mockListRecipientsPage.mockResolvedValue({ items: boundedState.recipients, page: 1, hasMore: false, totalCount: boundedState.recipients.length });
      mockGetSmsContacts.mockClear();
      await act(async () => { repair?.(); });
      await waitFor(() => expect(screen.queryByRole("button", { name: action })).toBeNull());
      await waitFor(() => expect(mockGetSmsContacts).toHaveBeenCalled());
      if (flow.startsWith("Ask details")) {
        await waitFor(() => {
          const summary = screen.queryByRole("list", { name: "People you are asking for location" });
          expect(summary ? within(summary).queryByText("Investor D") : null).toBeNull();
        });
        const send = screen.getByRole("button", { name: "Send request" });
        if (flow === "Ask details with another person") {
          expect(send).toBeEnabled();
          fireEvent.click(send);
          await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledOnce());
          expect(mockRequestAccess).toHaveBeenCalledWith(expect.objectContaining({ ownerUserId: "user_b" }));
        } else {
          await waitFor(() => expect(send).toBeDisabled());
          fireEvent.click(send);
          expect(mockRequestAccess).not.toHaveBeenCalled();
        }
      } else {
        expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      }
    } finally {
      interval.mockRestore();
      visibility.mockRestore();
    }
  });

  it.each(["complete", "outage", "overlap"])("reconciles retained Share recipients only after a complete directory read (%s)", async (mode) => {
    const complete = mode !== "outage";
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const setInterval = window.setInterval.bind(window);
    let repair: (() => void) | undefined;
    const interval = vi.spyOn(window, "setInterval").mockImplementation((handler, delay, ...args) => {
      if (delay === 60_000 && typeof handler === "function") { repair = handler as () => void; return 0; }
      return setInterval(handler, delay, ...args);
    });
    try {
      mockLocationSearchParams("action=share");
      const initial = locationState();
      mockGetState.mockResolvedValue(initial);
      render(<OneLocationAgentPage />);
      await act(async () => { await skipLocationEntryFlow({ expectMain: false }); });
      const deleted = /Select Investor D for private sharing/i;
      fireEvent.click(await screen.findByRole("button", { name: deleted }));
      const latest = initial.recipients.filter((person) => person.userId !== "user_d");
      let finishOldScan: ((value: { items: typeof latest; page: number; hasMore: boolean; totalCount: number }) => void) | undefined;
      mockGetState.mockRejectedValue(new Error("workspace unavailable"));
      mockListRecipientsPage.mockImplementation(async ({ limit }) => {
        if (limit !== 100 || !complete) throw new Error("recipient page unavailable");
        if (mode === "overlap" && !finishOldScan) {
          return new Promise((resolve) => { finishOldScan = resolve; });
        }
        return { items: latest, page: 1, hasMore: false, totalCount: latest.length };
      });
      mockGetSmsContacts.mockClear();
      if (mode === "overlap") {
        act(() => dispatchConnectionGraphChanged("user_a"));
        await waitFor(() => expect(finishOldScan).toBeTypeOf("function"));
      }
      await act(async () => { repair?.(); });
      await waitFor(() => expect(mockGetSmsContacts).toHaveBeenCalled());
      if (mode === "overlap") {
        await act(async () => { finishOldScan?.({ items: initial.recipients, page: 1, hasMore: false, totalCount: initial.recipients.length }); });
      }
      if (complete) {
        await waitFor(() => expect(screen.queryByRole("button", { name: deleted })).toBeNull());
        expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      } else {
        expect(screen.getByRole("button", { name: deleted })).toHaveAttribute("aria-pressed", "true");
        expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
      }
      expect(screen.getByRole("button", { name: "View Trusted B\'s profile" })).toBeEnabled();
      expect(mockCreateGrant).not.toHaveBeenCalled();
    } finally { interval.mockRestore(); visibility.mockRestore(); }
  });

  it.each([false, true])("keeps an active Circle-only peer and rejects stale Circle replies after account repair (late=%s)", async (late) => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const setInterval = window.setInterval.bind(window);
    let repair: (() => void) | undefined;
    const interval = vi.spyOn(window, "setInterval").mockImplementation((handler, delay, ...args) => {
      if (delay === 60_000 && typeof handler === "function") { repair = handler as () => void; return 0; }
      return setInterval(handler, delay, ...args);
    });
    try {
      mockLocationSearchParams("action=share");
      const peers = locationState().recipients.filter((row) => ["user_b", "user_d"].includes(row.userId));
      const circle = {
        id: "circle-retirement", name: "Family", kind: "family" as const, role: "owner" as const,
        memberCount: 3, memberLimit: 100,
        members: [
          { userId: "user_a", displayName: "Test User", role: "owner" as const, phoneVerified: true, canReceiveLocation: true },
          ...peers.map((row) => ({ ...row, role: "member" as const, phoneVerified: true, canReceiveLocation: true })),
        ],
      };
      mockGetState.mockResolvedValue({ ...locationState(), recipients: [], ownerGrants: [], circles: [circle] });
      mockListCircles.mockResolvedValue([circle]);
      mockListCircleMembersPage.mockResolvedValue({ items: circle.members, page: 1, hasMore: false, totalCount: 3 });
      let finishCircle: ((value: typeof circle) => void) | undefined;
      mockGetCircle.mockImplementation(() => late
        ? new Promise<typeof circle>((resolve) => { finishCircle = resolve; })
        : Promise.resolve(circle));
      mockListRecipientsPage.mockResolvedValue({ items: peers, page: 1, hasMore: false, totalCount: peers.length });
      render(<OneLocationAgentPage />);
      await act(async () => { await skipLocationEntryFlow({ expectMain: false }); });
      fireEvent.click(await screen.findByRole("button", { name: "Select the Family Circle, 3 members" }));
      if (!late) await screen.findByRole("button", { name: "Deselect the Family Circle, 3 members" });
      else await waitFor(() => expect(finishCircle).toBeTypeOf("function"));
      const latest = peers.filter((row) => row.userId !== "user_d");
      mockGetState.mockRejectedValue(new Error("workspace unavailable"));
      mockListRecipientsPage.mockImplementation(async ({ limit }) => {
        if (limit !== 100) throw new Error("page unavailable");
        return { items: latest, page: 1, hasMore: false, totalCount: latest.length };
      });
      mockGetSmsContacts.mockClear();
      await act(async () => { repair?.(); });
      await waitFor(() => expect(mockGetSmsContacts).toHaveBeenCalled());
      if (late) {
        await act(async () => { finishCircle?.(circle); });
        expect(screen.queryByRole("button", { name: "Adding Circle…" })).toBeNull();
        expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
      } else {
        expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        await screen.findByRole("heading", { name: "Ready to share?" });
        expect(screen.getByText("Trusted B")).toBeTruthy();
        expect(screen.queryByText("Investor D")).toBeNull();
      }
      expect(mockCreateGrant).not.toHaveBeenCalled();
    } finally { interval.mockRestore(); visibility.mockRestore(); }
  });

  it("refreshes the full workspace once when foreground signals arrive in a burst", async () => {
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());
      mockGetState.mockClear();
      mockGetSmsContacts.mockClear();
      mockGetPermissionState.mockClear();

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
      });

      await waitFor(() => expect(mockGetState).toHaveBeenCalledOnce());
      expect(mockGetSmsContacts).toHaveBeenCalledOnce();
      // One read belongs to the full workspace snapshot and one to the
      // dedicated Settings-return permission repair. Repeated focus/online
      // events must not add a third call.
      expect(mockGetPermissionState).toHaveBeenCalledTimes(2);
    } finally {
      visibility.mockRestore();
    }
  });

  it("queues online reconciliation and patches SMS only after workspace state", async () => {
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    let resolveFirstState!: (value: ReturnType<typeof locationState>) => void;
    const firstState = new Promise<ReturnType<typeof locationState>>(
      (resolve) => {
        resolveFirstState = resolve;
      },
    );
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());
      mockGetState.mockClear();
      mockGetSmsContacts.mockClear();
      mockGetState
        .mockImplementationOnce(() => firstState)
        .mockResolvedValue(locationState());

      act(() => window.dispatchEvent(new Event("focus")));
      await waitFor(() => expect(mockGetState).toHaveBeenCalledOnce());
      expect(mockGetSmsContacts).not.toHaveBeenCalled();

      act(() => window.dispatchEvent(new Event("online")));
      resolveFirstState(locationState());

      await waitFor(() => expect(mockGetState).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(mockGetSmsContacts).toHaveBeenCalledTimes(2));
    } finally {
      visibility.mockRestore();
    }
  });

  it.each([false, true])("reconciles the SMS roster without ambient writes in bounded review=%s", async (bounded) => {
    vi.stubGlobal("__HUSHH_NATIVE_TEST__", bounded ? { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "bounded_mutation" } : undefined);
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    expect(mockEnsureSmsSystemCircle).toHaveBeenCalledTimes(Number(!bounded));
    if (bounded) {
      expect(mockSyncCurrentUser).not.toHaveBeenCalled();
      expect(mockBootstrapKey).not.toHaveBeenCalled();
    } else {
      expect(mockSyncCurrentUser).toHaveBeenCalled();
      expect(mockBootstrapKey).toHaveBeenCalled();
    }
    mockGetSmsContacts.mockClear();
    mockGetSmsContacts.mockResolvedValue(["user_d"]);
    act(() => {
      dispatchOneLocationStateChanged(
        "user_a",
        ["workspace", "circles", "sms_roster"],
        {
          notificationType: "location_circle_member_removed",
          circleId: "circle-1",
          eventId: "remove-transition-1",
        },
      );
    });
    await waitFor(() => expect(mockGetSmsContacts).toHaveBeenCalledOnce());
  });

  it("fences an older SMS roster immediately while a deletion workspace refresh is pending", async () => {
    const { OneLocationStateResource } = await import("@/lib/one-location/one-location-state-resource");
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockEnsureSmsSystemCircle).toHaveBeenCalled());
    let finishOldRoster!: (ids: string[]) => void;
    mockGetSmsContacts.mockImplementationOnce(() => new Promise(resolve => { finishOldRoster = resolve; }));
    act(() => dispatchConnectionGraphChanged("user_a"));
    await waitFor(() => expect(finishOldRoster).toBeDefined());
    let finishWorkspace: ((state: ReturnType<typeof locationState>) => void) | undefined;
    mockGetState.mockImplementationOnce(() => new Promise(resolve => { finishWorkspace = resolve; }));
    const replace = vi.spyOn(OneLocationStateResource, "replaceSmsContactUserIds");
    try {
      act(() => dispatchConnectionGraphChanged("user_a"));
      await waitFor(() => expect(finishWorkspace).toBeDefined());
      await act(async () => finishOldRoster(["user_d"]));
      expect(replace).not.toHaveBeenCalled();
      mockGetSmsContacts.mockResolvedValue(["user_b"]);
      await act(async () => finishWorkspace?.(locationState()));
      await waitFor(() => expect(replace).toHaveBeenCalledWith("user_a", ["user_b"]));
    } finally {
      finishWorkspace?.(locationState());
      replace.mockRestore();
    }
  });

  it("closes an open Circle when the current viewer is removed remotely", async () => {
    mockLocationSearchParams(
      "view=people&action=circle-detail&circleId=circle-1",
    );
    mockGetCircle.mockResolvedValue({
      id: "circle-1",
      name: "Family",
      kind: "family",
      role: "member",
      memberCount: 2,
      memberLimit: 20,
      members: [],
      viewerCapabilities: {
        canInviteMembers: false,
        canViewInviteCode: true,
        canRotateInviteCode: false,
        canManageCircle: false,
        canModerateInvites: false,
      },
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    await waitFor(() => expect(mockGetCircle).toHaveBeenCalledTimes(1));

    act(() => {
      dispatchOneLocationStateChanged(
        "user_a",
        ["workspace", "circles", "sms_roster"],
        {
          notificationType: "location_circle_member_removed",
          circleId: "circle-1",
          memberUserId: "user_a",
          eventId: "remove-viewer-transition-1",
        },
      );
    });

    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(
        `${ROUTES.ONE_LOCATION}?view=people`,
        { scroll: false },
      ),
    );
    expect(mockGetCircle).toHaveBeenCalledTimes(1);
  });

  it("keeps an owner's Circle open when another member is removed", async () => {
    mockLocationSearchParams(
      "view=people&action=circle-detail&circleId=circle-1",
    );
    mockGetCircle.mockResolvedValue({
      id: "circle-1",
      name: "Family",
      kind: "family",
      role: "owner",
      memberCount: 2,
      memberLimit: 20,
      members: [],
      viewerCapabilities: {
        canInviteMembers: true,
        canViewInviteCode: true,
        canRotateInviteCode: true,
        canManageCircle: true,
        canModerateInvites: true,
      },
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    await waitFor(() => expect(mockGetCircle).toHaveBeenCalledTimes(1));

    act(() => {
      dispatchOneLocationStateChanged(
        "user_a",
        ["workspace", "circles", "sms_roster"],
        {
          notificationType: "location_circle_member_removed",
          circleId: "circle-1",
          memberUserId: "member-b",
          eventId: "remove-member-transition-1",
        },
      );
    });

    await waitFor(() => expect(mockGetCircle).toHaveBeenCalledTimes(2));
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it("removes a disconnected person from Ask without a page refresh", async () => {
    const initialRecipients = locationState().recipients;
    mockListRecipientsPage.mockResolvedValue({
      items: initialRecipients,
      page: 1,
      hasMore: false,
      totalCount: initialRecipients.length,
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    const nextState = locationState();
    const nextRecipients = nextState.recipients.filter(
      (recipient) => recipient.userId !== "user_d",
    );
    mockGetState.mockClear();
    mockGetState.mockResolvedValue({
      ...nextState,
      recipients: nextRecipients,
    });
    mockListRecipientsPage.mockClear();
    mockListRecipientsPage.mockResolvedValue({
      items: nextRecipients,
      page: 1,
      hasMore: false,
      totalCount: nextRecipients.length,
    });

    await act(async () => {
      dispatchConnectionGraphChanged("user_a");
      await Promise.resolve();
    });
    await waitFor(() => expect(mockGetState).toHaveBeenCalledTimes(1));

    await openAskFlow();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: /Investor D for location request/i,
        }),
      ).toBeNull(),
    );
  });

  it("hides the Activity menu when every Activity count is zero", async () => {
    // Empty Activity rows are visual noise on the Now screen. Keep the real
    // destinations wired when counts exist, but remove the whole group when
    // nothing needs attention.
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [],
      requests: [],
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    expect(screen.queryByTestId("one-location-now-activity")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Activity" })).toBeNull();
    expect(screen.queryByText("0")).toBeNull();
  });

  it("keeps Activity rows visually quiet even when counts are non-zero", async () => {
    // Activity is a status list, not an action palette. Colour belongs to the
    // Actions grid and real alerts; counts alone should not make these rows
    // compete with the primary tasks on the screen.
    mockGetState.mockResolvedValue({
      ...locationState(),
      receivedGrants: [
        {
          id: "grant_in",
          ownerUserId: "user_b",
          recipientUserId: "user_a",
          ownerDisplayName: "Trusted B",
          recipientKeyId: "key_a",
          status: "active",
          consentScope: "cap.location.live.view",
          capabilityScopes: ["cap.location.live.view"],
          durationHours: 1,
          expiresAt: "2099-05-20T08:00:00.000Z",
        },
      ],
      requests: [
        {
          id: "request_1",
          ownerUserId: "user_a",
          requesterUserId: "user_b",
          status: "pending",
          requestedAt: "2026-05-20T07:30:00.000Z",
        },
      ],
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    const toneOf = async (title: string) => {
      const row = (await screen.findByText(title)).closest(
        '[data-slot="settings-row"], button, a, div[role="button"]',
      );
      return row
        ?.querySelector('[data-slot="settings-row-icon"]')
        ?.getAttribute("data-icon-tone");
    };

    expect(screen.queryByText("Active shares")).toBeNull();
    expect(await toneOf("Sharing with you")).toBeUndefined();
    expect(await toneOf("Needs review")).toBeUndefined();
  });

  it("renders Needs review with compact request cards and clear approval copy", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [],
      requests: [
        {
          id: "request_review",
          ownerUserId: "user_a",
          requesterUserId: "user_b",
          requesterDisplayName: "Trusted B",
          status: "pending",
          message: "School pickup",
          requestedAt: "2026-05-20T07:30:00.000Z",
          requestedDurationHours: 1,
          requestedDurationMode: "timed",
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    fireEvent.click(
      await screen.findByRole("button", { name: /Needs review/i }),
    );

    const flow = await screen.findByTestId("one-location-needs-review");
    expect(
      within(flow).getByRole("heading", { name: "Needs review" }),
    ).toBeTruthy();
    expect(
      within(flow).getByText("Nothing is shared until you approve."),
    ).toBeTruthy();
    expect(within(flow).queryByText(/^Location$/)).toBeNull();
    expect(within(flow).getByText("Trusted B")).toBeTruthy();
    expect(within(flow).getByText("Reason")).toBeTruthy();
    expect(within(flow).getByText("School pickup")).toBeTruthy();
    expect(
      within(flow).getByRole("button", { name: "Approve 1 hour" }),
    ).toBeTruthy();
    // The single hard-coded "Allow 1 hour" is gone. A one-hour ask still has
    // shorter answers -- the two below it -- and they are offered by name
    // rather than not at all, which was the reported gap.
    expect(
      within(flow).queryByRole("button", { name: "Allow 1 hour" }),
    ).toBeNull();
    expect(
      within(within(flow).getByTestId("one-location-approve-shorter"))
        .getAllByRole("button")
        .map((button) => button.textContent?.trim()),
    ).toEqual(["15 min", "30 min"]);
    expect(within(flow).getByRole("button", { name: "Decline" })).toBeTruthy();
  });

  it("lets Needs review approve a longer request for any shorter amount", async () => {
    const request = {
      id: "request_review_four_hours",
      ownerUserId: "user_a",
      requesterUserId: "user_b",
      requesterDisplayName: "Trusted B",
      status: "pending" as const,
      message: "Running late",
      requestedAt: "2026-05-20T07:30:00.000Z",
      requestedDurationHours: 4,
      requestedDurationMode: "timed",
    };
    const requester = locationState().recipients[0]!;
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [],
      requests: [request],
    });
    mockApproveRequest.mockResolvedValueOnce({
      request: {
        ...request,
        status: "approved",
        approvedGrantId: "grant_one_hour",
      },
      grant: {
        id: "grant_one_hour",
        ownerUserId: "user_a",
        recipientUserId: "user_b",
        recipientKeyId: "key_b",
        status: "active",
        consentScope: "cap.location.live.view",
        capabilityScopes: ["cap.location.live.view"],
        durationHours: 1,
        durationMode: "timed",
        expiresAt: "2026-05-20T08:30:00.000Z",
      },
      recipient: requester,
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    fireEvent.click(
      await screen.findByRole("button", { name: /Needs review/i }),
    );

    const flow = await screen.findByTestId("one-location-needs-review");
    expect(
      within(flow).getByRole("button", { name: "Approve 4 hours" }),
    ).toBeTruthy();

    // Four shorter answers for a four-hour ask, not one fixed step.
    expect(
      within(within(flow).getByTestId("one-location-approve-shorter"))
        .getAllByRole("button")
        .map((button) => button.textContent?.trim()),
    ).toEqual(["15 min", "30 min", "1 hour", "2 hours"]);

    fireEvent.click(
      within(flow).getByRole("button", { name: "Approve for 1 hour instead" }),
    );

    await waitFor(() => expect(mockApproveRequest).toHaveBeenCalledTimes(1));
    expect(mockApproveRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "request_review_four_hours",
        approvalMode: "manual",
        durationHours: 1,
        durationMode: "timed",
      }),
    );
    await waitFor(() => expect(mockStoreEnvelope).toHaveBeenCalledTimes(1));
    expect(within(flow).getByRole("status")).toHaveTextContent("Approved");
  });

  it("uses a compact sharing-first Now composition without dashboard groups", async () => {
    // Now is a sharing surface, not a management dashboard. Idle state leads
    // with Share location, then secondary actions, then only the positive-count
    // activity rows that need attention.
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [
        {
          id: "grant_in",
          ownerUserId: "user_b",
          recipientUserId: "user_a",
          ownerDisplayName: "Trusted B",
          recipientKeyId: "key_a",
          status: "active",
          consentScope: "cap.location.live.view",
          capabilityScopes: ["cap.location.live.view"],
          durationHours: 1,
          expiresAt: "2099-05-20T08:00:00.000Z",
        },
      ],
      requests: [
        {
          id: "request_1",
          ownerUserId: "user_a",
          requesterUserId: "user_b",
          status: "pending",
          requestedAt: "2026-05-20T07:30:00.000Z",
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    const primary = await screen.findByTestId("one-location-now-primary");
    expect(
      within(primary).getByRole("button", { name: "Share location" }),
    ).toHaveClass(
      "h-auto",
      "min-h-11",
      "w-full",
      "max-w-[244px]",
      "mr-auto",
    );
    expect(within(primary).getByText("You're not sharing")).toBeTruthy();
    expect(
      within(primary).queryByText(
        "Share your live location with a circle or a contact. You choose for how long.",
      ),
    ).toBeNull();

    const actions = await screen.findByTestId("one-location-now-actions");
    expect(actions.className).toContain("space-y-2.5");
    expect(actions.className).not.toContain("max-w-[282px]");
    expect(
      within(actions).queryByRole("heading", { name: "Actions" }),
    ).toBeNull();
    expect(
      within(actions).getByRole("button", { name: "Ask for location" }),
    ).toBeTruthy();
    expect(
      within(actions).getByRole("button", {
        name: "SMS alert (Save My Soul) - Send your live location to emergency contacts.",
      }),
    ).toBeTruthy();
    expect(within(actions).getByText("Ask for location")).toBeTruthy();
    expect(within(actions).getByText("Check in")).toBeTruthy();
    const retiredActionLabel = ["Their", "Location"].join(" ");
    expect(actions.textContent).not.toContain(retiredActionLabel);
    expect(within(actions).queryByText("Confirm Arrival")).toBeNull();
    expect(within(actions).getAllByText(/SMS alert \(Save My Soul\)/).length).toBeGreaterThanOrEqual(1);
    const sosRow = screen.getByRole("button", {
      name: "SMS alert (Save My Soul) - Send your live location to emergency contacts.",
    });
    expect(sosRow).toHaveClass("min-h-[68px]", "py-2.5");
    expect(sosRow).toHaveClass("bg-[color:var(--app-primary-surface)]");
    expect(sosRow).not.toHaveClass("bg-[color:var(--app-destructive-tint)]");
    expect(
      within(actions).getByText("Send your live location to emergency contacts."),
    ).toBeTruthy();

    const actionGrid = actions.querySelector("[data-one-location-action-grid]");
    expect(actionGrid?.className).toContain("grid-cols-2");

    const actionCells = actionGrid?.querySelectorAll(
      "[data-one-location-action-cell]",
    );
    expect(actionCells).toHaveLength(2);
    actionCells?.forEach((cell) => {
      expect(cell.className).toContain("flex-col");
      expect(cell.className).toContain("text-center");
      expect(cell.className).toContain("h-[88px]");
      expect(cell.className).toContain("rounded-[14px]");
    });
    const regularActionIconClassName = actionGrid?.querySelector(
      "[data-one-location-action-icon]",
    )?.className;
    expect(regularActionIconClassName).toContain(
      "text-[color:var(--app-accent)]",
    );
    // Regular actions use standalone glyphs: no decorative circle or tint.
    expect(regularActionIconClassName).not.toContain("rounded-full");
    expect(regularActionIconClassName).not.toContain("bg-[");
    expect(regularActionIconClassName).toContain("[&_svg]:h-[25px]");
    expect(regularActionIconClassName).toContain("md:[&_svg]:h-7");
    expect(
      actionGrid?.querySelector('[data-location-menu-icon="ask"]'),
    ).toHaveAttribute("width", "21");
    expect(
      actionGrid?.querySelector('[data-location-menu-icon="checkIn"]'),
    ).toHaveAttribute("width", "21");
    expect(
      actionGrid?.querySelectorAll("[data-one-location-action-icon] svg"),
    ).toHaveLength(2);
    expect(
      actionGrid?.querySelector('[data-location-menu-icon="ask"]'),
    ).toBeTruthy();
    expect(
      actionGrid?.querySelector('[data-location-menu-icon="checkIn"]'),
    ).toBeTruthy();
    expect(
      actions.querySelector("[data-one-location-emergency-cell]"),
    ).toBeTruthy();
    expect(actions.textContent).not.toContain("near_me");
    expect(actions.textContent).not.toContain("location_on");
    expect(actions.textContent).not.toContain("where_to_vote");
    expect(actions.querySelector("[data-one-location-sms-row]")).toBeTruthy();

    const activity = screen.getByTestId("one-location-now-activity");
    expect(within(activity).getByText("Sharing with you")).toBeTruthy();
    expect(within(activity).getByText("Needs review")).toBeTruthy();
    expect(within(activity).queryByText("Active shares")).toBeNull();

    expect(within(activity).queryByText("Share")).toBeNull();
    const more = screen.getByTestId("one-location-now-more");
    expect(within(more).getByText("Map")).toBeTruthy();
    expect(within(more).getByText("Settings")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Activity" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "More" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Your Map" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Map$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Settings$/i })).toBeTruthy();
    expect(screen.queryByText("Check-In")).toBeNull();
    expect(screen.queryByText("Quick actions")).toBeNull();
  });

  it("records a single Location Settings attempt when the person opens the in-app controls", async () => {
    activityAttempt.capture.mockReturnValue(activityAttempt);
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    fireEvent.click(await screen.findByRole("button", { name: "Settings", exact: true }));

    expect(await screen.findByRole("heading", { name: "Settings", exact: true })).toBeTruthy();
    expect(activityAttempt.capture).toHaveBeenCalledExactlyOnceWith("location.open_settings", "user_a");
    expect(activityAttempt.started).toHaveBeenCalledTimes(1);
    expect(activityAttempt.settled).toHaveBeenCalledExactlyOnceWith("returned");
    expect(mockOpenLocationSettings).not.toHaveBeenCalled();
  });

  it("keeps the heading and location toggle inline as the only header action", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    const headerActions = screen.getByRole("group", {
      name: "Location",
    });
    expect(headerActions.querySelector("label")?.querySelector("[role=switch]")).toBeTruthy();
    // The actions column owns the switch and its compact visible status.
    const status = screen.getByTestId("one-location-header-status");
    expect(headerActions.contains(status)).toBe(true);
    // The status must not become a separate row under the header.
    const headerRowForStatus = status.closest('[data-slot="page-header-row"]');
    expect(headerRowForStatus, "the status escaped the toggle group").toBe(
      headerActions.closest('[data-slot="page-header-row"]'),
    );
    expect(status).toHaveClass("block", "whitespace-normal", "text-center");
    expect(status.textContent).toBe("Location off");
    // Still the switch's description wherever it renders.
    expect(
      screen
        .getByRole("switch", { name: "Turn location on" })
        .getAttribute("aria-describedby"),
    ).toBe(status.id);
    expect(
      screen.queryByRole("button", { name: "Refresh location" }),
    ).toBeNull();

    const heading = screen.getByRole("heading", { name: "Location" });
    const headerRow = heading.closest('[data-testid="one-location-status-row"]');
    expect(headerRow).toBeTruthy();
    expect(headerRow).toHaveClass("contents");
    expect(screen.queryByTestId("page-header")).toBeNull();
    expect(heading).toHaveClass("sr-only");
    expect(screen.queryByTestId("one-location-header-icon")).toBeNull();
    expect(
      headerRow?.contains(
        screen.getByRole("switch", { name: "Turn location on" }),
      ),
    ).toBe(true);
    expect(
      screen.getByRole("switch", { name: "Turn location on" }),
    ).toHaveAttribute("data-size", "default");
    // The status text is the ONLY thing on this screen that says what the
    // switch is for, so it has to render at every width. It used to be
    // `hidden … sm:inline` + aria-hidden, i.e. present on a desktop browser and
    // absent from every iPhone and from VoiceOver — which is exactly what QA
    // hit ("location toggle kis liye hai? iOS pe how user gonna find that?").
    const locationStatus = screen.getByTestId("one-location-header-status");
    expect(locationStatus.className).not.toContain("hidden");
    // ONE form now, at every width, naming the thing it switches.
    //
    // This used to be two breakpoint spans: the full string from `sm` up and a
    // one-word form on phones, because the full string in the actions column
    // wrapped the 28px title at 320-390px. That fit, and it cost iOS the
    // meaning — the device showed a bare green switch over the word "Location on". The
    // status now stays directly under the switch as one compact caption, so it
    // keeps meaning visible without wrapping the title.
    expect(locationStatus.querySelector(".sm\\:hidden")).toBeNull();
    expect(locationStatus.querySelector(".hidden.sm\\:inline")).toBeNull();
    expect(locationStatus.textContent).toBe("Location off");
    expect(locationStatus).not.toHaveAttribute("aria-hidden");
    expect(
      screen.getByRole("switch", { name: "Turn location on" }),
    ).toHaveAttribute("aria-describedby", locationStatus.id);
    expect(headerActions.innerHTML).not.toContain("--app-neutral-fill");

    mockCaptureCurrentPosition.mockClear();
    const locationOffSwitch = screen.getByRole("switch", {
      name: "Turn location on",
    });
    expect(locationOffSwitch).toHaveAttribute("aria-checked", "false");

    fireEvent.click(locationOffSwitch);
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalled());
    const locationOnSwitch = screen.getByRole("switch", {
      name: "Turn location off",
    });
    expect(locationOnSwitch).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Location on")).toBeTruthy();

    fireEvent.click(locationOnSwitch);
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Turn location on" }),
      ).toHaveAttribute("aria-checked", "false"),
    );
    expect(screen.getByText("Location off")).toBeTruthy();
    expect(mockRevokeGrant).not.toHaveBeenCalled();

    // The caption shares the label's larger tap area and changes state once.
    mockCaptureCurrentPosition.mockClear();
    fireEvent.click(screen.getByTestId("one-location-header-status"));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("switch", { name: "Turn location off" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  it("keeps Settings focused on auto approval and Saved Locations", async () => {
    let serverPreference = {
      enabled: false,
      scope: null as { kind: "all_contacts" } | null,
      enabledAt: null as string | null,
      ruleVersion: 0,
    };
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      ownerGrants: [],
      autoApprovePreference: serverPreference,
    }));
    mockUpdateAutoApprovePreference.mockImplementation(async ({ enabled }) => {
      serverPreference = enabled
        ? {
            enabled: true,
            scope: { kind: "all_contacts" },
            enabledAt: "2026-08-24T09:00:00.000Z",
            ruleVersion: 1,
          }
        : {
            enabled: false,
            scope: null,
            enabledAt: null,
            ruleVersion: 2,
          };
      return serverPreference;
    });
    mockGetNearbyPresence.mockResolvedValue({
      presence: {
        status: "active",
        audience: "all_opted_in",
        radiusMeters: 500,
        allowConnectionRequests: true,
        consentVersion: "one-location-nearby-presence-v3",
        checkedInAt: "2026-07-31T00:00:00.000Z",
        expiresAt: "2026-07-31T01:00:00.000Z",
        placeLabel: "Event venue",
      },
      attendees: [],
    });

    mockLocationSearchParams("action=settings");
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });

    expect(
      await screen.findByRole("heading", { name: "Settings" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("region", { name: "Saved Locations" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("switch", { name: "Pause my location" }),
    ).toBeNull();

    const autoApproveSwitch = screen.getByRole("switch", {
      name: "Auto-approve requests",
    });
    // Off until asked for: approving a location request is consent, and a
    // default may not give it.
    expect(autoApproveSwitch).toHaveAttribute("aria-checked", "false");

    // All three settings categories use the compact Places row rhythm.
    const autoApproveRow = screen.getByTestId("one-location-auto-approve-row");
    const safetyRow = screen.getByTestId("one-location-sms-contacts-entry");
    expect(autoApproveRow).toHaveAttribute("data-settings-density", "compact");
    expect(safetyRow).toHaveAttribute("data-settings-density", "compact");
    for (const row of [autoApproveRow, safetyRow]) {
      expect(row).toHaveClass(
        "[--settings-row-px:16px]",
        "[--settings-row-py:10px]",
      );
    }
    fireEvent.click(autoApproveSwitch);
    // Standing permission never defaults to the broadest scope. The setting
    // remains off until the person chooses who it covers and confirms.
    expect(autoApproveSwitch).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByRole("heading", { name: "Auto-approve for" }),
    ).toBeTruthy();
    const autoApproveDialog = screen.getByRole("dialog", {
      name: "Auto-approve for",
    });
    const autoApproveActions = autoApproveDialog.querySelector(
      '[data-ui-role="flow-actions"]',
    );
    expect(autoApproveActions).toHaveClass("mx-auto", "max-w-44");
    const allContacts = screen.getByRole("checkbox", { name: "All contacts" });
    fireEvent.click(allContacts);
    expect(allContacts).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled();
    fireEvent.click(allContacts);
    expect(allContacts).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("button", { name: "Turn on" })).toBeDisabled();
    expect(mockUpdateAutoApprovePreference).not.toHaveBeenCalled();
    fireEvent.click(allContacts);
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(mockUpdateAutoApprovePreference).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        enabled: true,
        scope: { kind: "all_contacts" },
        durationHours: 1,
      }),
    );
    await waitFor(() =>
      expect(autoApproveSwitch).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("#6468: saves a multi-Circle auto-approve scope via Select all", async () => {
    const circleFamily = {
      id: "circle_family",
      name: "Family",
      kind: "family" as const,
      role: "owner" as const,
      memberCount: 3,
      memberLimit: 20,
    };
    const circleFriends = {
      id: "circle_friends",
      name: "Friends",
      kind: "friends" as const,
      role: "owner" as const,
      memberCount: 4,
      memberLimit: 20,
    };
    let serverPreference = {
      enabled: false,
      scope: null as { kind: "circles"; circleIds: string[] } | null,
      enabledAt: null as string | null,
      ruleVersion: 0,
    };
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      ownerGrants: [],
      circles: [circleFamily, circleFriends],
      autoApprovePreference: serverPreference,
    }));
    mockUpdateAutoApprovePreference.mockImplementation(
      async ({ enabled, scope }) => {
        serverPreference = enabled
          ? {
              enabled: true,
              scope,
              enabledAt: "2026-08-24T09:00:00.000Z",
              ruleVersion: 1,
            }
          : { enabled: false, scope: null, enabledAt: null, ruleVersion: 2 };
        return serverPreference;
      },
    );
    mockGetNearbyPresence.mockResolvedValue({
      presence: {
        status: "active",
        audience: "all_opted_in",
        radiusMeters: 500,
        allowConnectionRequests: true,
        consentVersion: "one-location-nearby-presence-v3",
        checkedInAt: "2026-07-31T00:00:00.000Z",
        expiresAt: "2026-07-31T01:00:00.000Z",
        placeLabel: "Event venue",
      },
      attendees: [],
    });

    mockLocationSearchParams("action=settings");
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    expect(
      await screen.findByRole("heading", { name: "Settings" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("switch", { name: "Auto-approve requests" }),
    );
    expect(
      screen.getByRole("heading", { name: "Auto-approve for" }),
    ).toBeTruthy();

    // Two owned Circles render as checkboxes, not radios -- both may be
    // selected at once.
    // Scope semantic queries to the actual modal rather than repeatedly
    // traversing the covered workspace and its computed accessibility tree.
    let scopeDialog = screen.getByRole("dialog");
    let scopeControls = within(scopeDialog);
    const turnOn = scopeControls.getByRole("button", { name: "Turn on" });
    const familyCheckbox = scopeControls.getByRole("checkbox", { name: /^Family/ });
    const friendsCheckbox = scopeControls.getByRole("checkbox", {
      name: /^Friends/,
    });
    expect(familyCheckbox).toHaveAttribute("aria-checked", "false");
    expect(friendsCheckbox).toHaveAttribute("aria-checked", "false");

    const contacts = scopeControls.getByRole("checkbox", { name: "All contacts" });
    fireEvent.click(familyCheckbox);
    expect(familyCheckbox).toHaveAttribute("aria-checked", "true");
    fireEvent.click(contacts);
    expect(contacts).toHaveAttribute("aria-checked", "true");
    expect(familyCheckbox).toHaveAttribute("aria-checked", "false");
    fireEvent.click(friendsCheckbox);
    expect(contacts).toHaveAttribute("aria-checked", "false");
    fireEvent.click(friendsCheckbox);
    expect(turnOn).toBeDisabled();
    fireEvent.click(scopeControls.getByRole("button", { name: "Select all" }));
    expect(familyCheckbox).toHaveAttribute("aria-checked", "true");
    expect(friendsCheckbox).toHaveAttribute("aria-checked", "true");
    const familyIndicator = familyCheckbox.querySelector(
      "[data-auto-approve-scope-indicator]",
    );
    expect(familyIndicator).toBeTruthy();
    expect(familyIndicator?.querySelector("svg")).toBeTruthy();
    expect(familyIndicator?.querySelector("[opacity]")).toBeNull();

    fireEvent.click(turnOn);
    await waitFor(() =>
      expect(mockUpdateAutoApprovePreference).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        enabled: true,
        scope: {
          kind: "circles",
          circleIds: ["circle_family", "circle_friends"],
        },
        durationHours: 1,
      }),
    );

    // The saved scope reads back as a count, not one Circle's name.
    await waitFor(() =>
      expect(screen.getByText("2 Circles")).toBeInTheDocument(),
    );

    // Reopening and clicking "Clear all" empties the selection and disables
    // the primary action -- an empty scope is not a savable state.
    fireEvent.click(
      screen
        .getByTestId("one-location-auto-approve-row")
        .querySelector("button")!,
    );
    expect(
      await screen.findByRole("heading", { name: "Auto-approve for" }),
    ).toBeTruthy();
    scopeDialog = screen.getByRole("dialog");
    scopeControls = within(scopeDialog);
    fireEvent.click(scopeControls.getByRole("button", { name: "Clear all" }));
    expect(scopeControls.getByRole("checkbox", { name: /^Family/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(scopeControls.getByRole("button", { name: "Save" })).toBeDisabled();
    const writes = mockUpdateAutoApprovePreference.mock.calls.length;
    fireEvent.click(scopeControls.getByRole("button", { name: "Cancel", exact: true }));
    fireEvent.click(screen.getByTestId("one-location-auto-approve-row").querySelector("button")!);
    scopeDialog = await screen.findByRole("dialog");
    scopeControls = within(scopeDialog);
    expect(await scopeControls.findByRole("checkbox", { name: /^Family/ })).toHaveAttribute("aria-checked", "true");
    expect(scopeControls.getByRole("checkbox", { name: /^Friends/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(scopeDialog, { key: "Escape" });
    expect(mockUpdateAutoApprovePreference).toHaveBeenCalledTimes(writes);
  });

  it("prunes owner-only circles from draft auto-approve scope on open and save", async () => {
    const circleFamily = {
      id: "circle_family",
      name: "Family",
      kind: "family" as const,
      role: "owner" as const,
      memberCount: 3,
      memberLimit: 20,
    };
    const circleEmpty = {
      id: "circle_solo",
      name: "Solo Circle",
      kind: "friends" as const,
      role: "owner" as const,
      memberCount: 1,
      memberLimit: 20,
    };
    let serverPreference = {
      enabled: true,
      scope: {
        kind: "circles" as const,
        circleIds: ["circle_solo", "circle_family"],
      },
      enabledAt: "2026-08-24T09:00:00.000Z",
      ruleVersion: 1,
    };
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      ownerGrants: [],
      circles: [circleFamily, circleEmpty],
      autoApprovePreference: serverPreference,
    }));
    mockUpdateAutoApprovePreference.mockImplementation(
      async ({ enabled, scope }) => {
        serverPreference = enabled && scope && scope.kind === "circles"
          ? {
              enabled: true,
              scope,
              enabledAt: "2026-08-24T09:05:00.000Z",
              ruleVersion: 2,
            }
          : serverPreference;
        return serverPreference;
      },
    );

    mockLocationSearchParams("action=settings");
    const { unmount } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    await screen.findByRole("heading", { name: "Settings" });

    fireEvent.click(
      screen.getByTestId("one-location-auto-approve-row").querySelector("button")!,
    );
    const scopeDialog = await screen.findByRole("dialog");
    const scopeControls = within(scopeDialog);
    const soloCheckbox = scopeControls.getByRole("checkbox", {
      name: /^Solo Circle/,
    });
    const familyCheckbox = scopeControls.getByRole("checkbox", {
      name: /^Family/,
    });
    expect(soloCheckbox).toBeDisabled();
    expect(soloCheckbox).toHaveAttribute("aria-checked", "false");
    expect(familyCheckbox).toHaveAttribute("aria-checked", "true");
    // Only selectable circles participate in the Select all / Clear all state.
    expect(
      scopeControls.getByRole("button", { name: "Clear all" }),
    ).toBeInTheDocument();

    fireEvent.click(scopeControls.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mockUpdateAutoApprovePreference).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        enabled: true,
        scope: {
          kind: "circles",
          circleIds: ["circle_family"],
        },
      }),
    );
    unmount();

    // When the ONLY previously authorized circle has dropped to owner-only,
    // Save must stay disabled so an empty Circle set can never be submitted.
    mockUpdateAutoApprovePreference.mockClear();
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      circles: [circleEmpty],
      autoApprovePreference: {
        enabled: true,
        scope: { kind: "circles", circleIds: ["circle_solo"] },
        enabledAt: "2026-08-24T09:00:00.000Z",
        ruleVersion: 3,
      },
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    await screen.findByRole("heading", { name: "Settings" });

    fireEvent.click(
      screen.getByTestId("one-location-auto-approve-row").querySelector("button")!,
    );
    const emptyOnlyDialog = await screen.findByRole("dialog");
    const emptyOnlyControls = within(emptyOnlyDialog);
    expect(
      emptyOnlyControls.getByTestId("one-location-auto-approve-empty-hint"),
    ).toHaveTextContent("Choose at least one.");
    expect(emptyOnlyControls.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(mockUpdateAutoApprovePreference).not.toHaveBeenCalled();
  });

  it("shows owned SMS Circle in auto-approve circles list and excludes Trusted Circle", async () => {
    const circleFamily = {
      id: "circle_family",
      name: "Family",
      kind: "family" as const,
      role: "owner" as const,
      memberCount: 3,
      memberLimit: 20,
    };
    const circleSms = {
      id: "circle_sms",
      name: "SMS Contacts",
      kind: "other" as const,
      role: "owner" as const,
      memberCount: 2,
      memberLimit: 10,
      isSystem: true,
      systemKind: "sms" as const,
    };
    const circleTrusted = {
      id: "circle_trusted",
      name: "Trusted",
      kind: "other" as const,
      role: "owner" as const,
      memberCount: 15,
      isSystem: false,
      systemKind: "trusted" as const,
    };
    let serverPreference = {
      enabled: false,
      scope: null as { kind: "circles"; circleIds: string[] } | null,
      enabledAt: null as string | null,
      ruleVersion: 0,
    };
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      ownerGrants: [],
      circles: [circleFamily, circleSms, circleTrusted],
      autoApprovePreference: serverPreference,
    }));
    mockUpdateAutoApprovePreference.mockImplementation(async ({ enabled, scope }) => {
      serverPreference = enabled
        ? {
            enabled: true,
            scope,
            enabledAt: "2026-08-24T09:00:00.000Z",
            ruleVersion: 1,
          }
        : { enabled: false, scope: null, enabledAt: null, ruleVersion: 2 };
      return serverPreference;
    });

    mockLocationSearchParams("action=settings");
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    expect(
      await screen.findByRole("heading", { name: "Settings" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("switch", { name: "Auto-approve requests" }),
    );
    expect(
      screen.getByRole("heading", { name: "Auto-approve for" }),
    ).toBeTruthy();

    // SMS Contacts and Family circles must be visible as options
    const smsCheckbox = screen.getByRole("checkbox", { name: /^SMS Contacts/ });
    const familyCheckbox = screen.getByRole("checkbox", { name: /^Family/ });
    expect(smsCheckbox).toBeInTheDocument();
    expect(familyCheckbox).toBeInTheDocument();

    // Trusted Circle must NOT be offered as an auto-approve option
    expect(screen.queryByRole("checkbox", { name: /^Trusted/ })).not.toBeInTheDocument();

    // Selecting SMS Contacts enables auto-approve for that circle
    fireEvent.click(smsCheckbox);
    expect(smsCheckbox).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(mockUpdateAutoApprovePreference).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        enabled: true,
        scope: {
          kind: "circles",
          circleIds: ["circle_sms"],
        },
        durationHours: 1,
      }),
    );
  });

  it("stops the automatic queue when the server rule is turned off", async () => {
    let ruleEnabled = true;
    const requests = [
      {
        id: "request_auto_1",
        ownerUserId: "user_a",
        requesterUserId: "user_b",
        requesterDisplayName: "Trusted B",
        status: "pending",
        requestedAt: "2026-08-24T09:01:00.000Z",
        requestedDurationHours: 1,
        requestedDurationMode: "timed",
      },
      {
        id: "request_auto_2",
        ownerUserId: "user_a",
        requesterUserId: "user_d",
        requesterDisplayName: "Investor D",
        status: "pending",
        requestedAt: "2026-08-24T09:02:00.000Z",
        requestedDurationHours: 1,
        requestedDurationMode: "timed",
      },
    ];
    const preference = () =>
      ruleEnabled
        ? {
            enabled: true,
            scope: { kind: "all_contacts" as const },
            enabledAt: "2026-08-24T09:00:00.000Z",
            ruleVersion: 7,
          }
        : {
            enabled: false,
            scope: null,
            enabledAt: null,
            ruleVersion: 8,
          };
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      ownerGrants: [],
      requests,
      autoApprovePreference: preference(),
    }));
    mockUpdateAutoApprovePreference.mockImplementation(async () => {
      ruleEnabled = false;
      return preference();
    });
    let resolveApproval: ((value: unknown) => void) | null = null;
    mockApproveRequest.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveApproval = resolve;
      }),
    );

    mockLocationSearchParams("action=settings");
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });

    await waitFor(() => expect(mockApproveRequest).toHaveBeenCalledTimes(1));
    expect(mockApproveRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "request_auto_1",
        approvalMode: "automatic",
        durationHours: undefined,
        durationMode: undefined,
        autoApproveRuleVersion: 7,
      }),
    );

    const autoApproveSwitch = await screen.findByRole("switch", {
      name: "Auto-approve requests",
    });
    expect(autoApproveSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(autoApproveSwitch);
    await waitFor(() =>
      expect(mockUpdateAutoApprovePreference).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        enabled: false,
        scope: null,
      }),
    );

    resolveApproval?.({
      request: { ...requests[0], status: "approved" },
      grant: {
        id: "grant_auto_1",
        ownerUserId: "user_a",
        recipientUserId: "user_b",
        recipientKeyId: "key_b",
        status: "active",
        consentScope: "cap.location.live.view",
        capabilityScopes: ["cap.location.live.view"],
        durationHours: 1,
        durationMode: "timed",
        expiresAt: "2026-08-24T10:01:00.000Z",
      },
      recipient: locationState().recipients[0],
    });

    await waitFor(() => expect(mockStoreEnvelope).toHaveBeenCalledTimes(1));
    expect(mockApproveRequest).toHaveBeenCalledTimes(1);
  });

  it("does not publish an automatic grant after this device is paused", async () => {
    const request = {
      id: "request_auto_paused",
      ownerUserId: "user_a",
      requesterUserId: "user_b",
      requesterDisplayName: "Trusted B",
      status: "pending",
      requestedAt: "2026-08-24T09:01:00.000Z",
      requestedDurationHours: 1,
      requestedDurationMode: "timed",
    };
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      requests: [request],
      autoApprovePreference: {
        enabled: true,
        scope: { kind: "all_contacts" },
        enabledAt: "2026-08-24T09:00:00.000Z",
        ruleVersion: 7,
      },
    });
    let resolveApproval: ((value: unknown) => void) | null = null;
    mockApproveRequest.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveApproval = resolve;
      }),
    );
    const { updateOneLocationControlState } =
      await import("@/lib/one-location/location-control-state");
    updateOneLocationControlState("user_a", (current) => ({
      ...current,
      selfPreviewEnabled: true,
    }));

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockApproveRequest).toHaveBeenCalledTimes(1));

    fireEvent.click(
      await screen.findByRole("switch", { name: "Turn location off" }),
    );
    await waitFor(() => expect(screen.getByText("Location off")).toBeTruthy());

    await act(async () => {
      resolveApproval?.({
        request: { ...request, status: "approved" },
        grant: {
          id: "grant_auto_paused",
          ownerUserId: "user_a",
          recipientUserId: "user_b",
          recipientKeyId: "key_b",
          status: "active",
          consentScope: "cap.location.live.view",
          capabilityScopes: ["cap.location.live.view"],
          durationHours: 1,
          durationMode: "timed",
          expiresAt: "2026-08-24T10:01:00.000Z",
        },
        recipient: locationState().recipients[0],
      });
    });

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Approved. Location stays paused.",
      ),
    );
    expect(mockStoreEnvelope).not.toHaveBeenCalled();
  });

  it("keeps the header on while the captured point is too approximate for Nearby", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    mockCaptureCurrentPosition.mockResolvedValue({
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 240,
      capturedAt: "2026-07-31T00:00:00.000Z",
      sourcePlatform: "web",
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    fireEvent.click(screen.getByRole("switch", { name: "Turn location on" }));
    await waitFor(() => expect(screen.getByText("Location on")).toBeTruthy());
    expect(screen.queryByText("Location limited")).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Turn location off" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  // The Location on/off control is a preference over LOCAL state. Every one of
  // these tests holds the slow half — the device fix, the nearby write — open
  // and asserts the switch has already moved. Turning any of them back into
  // "await the network, then render" is the regression they exist to catch.
  it("moves the switch on tap instead of waiting for the device fix", async () => {
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    // Hold only the explicit action under test.
    const releaseFix = holdNextCapture();
    fireEvent.click(
      await screen.findByRole("switch", { name: "Turn location on" }),
    );

    // The fix is still outstanding here. The switch is on regardless, and the
    // status — not a disabled control — carries the fact that we are waiting.
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Turn location off" }),
      ).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.getByText("Finding you…")).toBeTruthy();
    expect(
      screen.getByRole("switch", { name: "Turn location off" }),
    ).not.toBeDisabled();

    await act(async () => {
      releaseFix();
    });
    await waitFor(() => expect(screen.getByText("Location on")).toBeTruthy());
  });

  it("does not let a late fix undo a pause made while it was in flight", async () => {
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    const releaseFix = holdNextCapture();
    fireEvent.click(
      await screen.findByRole("switch", { name: "Turn location on" }),
    );
    const onSwitch = await screen.findByRole("switch", {
      name: "Turn location off",
    });
    fireEvent.click(onSwitch);
    await waitFor(() => expect(screen.getByText("Location off")).toBeTruthy());

    // The fix belongs to an intent the person has already replaced. Applying it
    // would silently turn location back on after they turned it off.
    await act(async () => {
      releaseFix();
    });
    expect(
      screen.getByRole("switch", { name: "Turn location on" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Location off")).toBeTruthy();
  });

  it("does not settle a command resume successfully after a newer pause", async () => {
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    const releaseFix = holdNextCapture();
    let pending!: ReturnType<NonNullable<ReturnType<typeof resolveLocalOnboardingHandler>>>;
    act(() => {
      pending = resolveLocalOnboardingHandler("location.resume_updates")!({});
    });
    fireEvent.click(await screen.findByRole("switch", { name: "Turn location off" }));
    await act(async () => {
      releaseFix();
      await expect(pending).resolves.toMatchObject({ status: "blocked" });
    });
    expect(screen.getByText("Location off")).toBeTruthy();
  });

  it("pausing and resuming from a voice handler never touches account posture, grants, or links", async () => {
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await screen.findByRole("switch", { name: "Turn location on" });
    mockCheckoutNearby.mockClear();
    mockCreateGrant.mockClear();
    mockRevokeGrant.mockClear();
    mockRevokePublicInvite.mockClear();
    mockUpdateLocationAccountSettings.mockClear();

    // The same handlers the Live device step runs, with the step id as the
    // operation id -- exactly the direct path a tap takes.
    let paused!: Awaited<ReturnType<NonNullable<ReturnType<typeof resolveLocalOnboardingHandler>>>>;
    await act(async () => {
      paused = await resolveLocalOnboardingHandler("location.pause_updates")!(
        {},
        { operationId: "voice-1" },
      );
    });
    expect(paused.status).toBe("succeeded");
    expect(paused.data).toBeUndefined();
    await waitFor(() => expect(screen.getByText("Location off")).toBeTruthy());
    expect(
      screen.getByRole("switch", { name: "Turn location on" }),
    ).toHaveAttribute("aria-checked", "false");

    let resumed!: Awaited<ReturnType<NonNullable<ReturnType<typeof resolveLocalOnboardingHandler>>>>;
    await act(async () => {
      resumed = await resolveLocalOnboardingHandler("location.resume_updates")!(
        {},
        { operationId: "voice-2" },
      );
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.data).toBeUndefined();
    await waitFor(() => expect(screen.getByText("Location on")).toBeTruthy());
    expect(
      screen.getByRole("switch", { name: "Turn location off" }),
    ).toHaveAttribute("aria-checked", "true");

    // Device-only: the account's sharing posture, every grant, and every
    // public link are untouched. Nearby is the one remote authority a pause
    // may clear, and it is cleared at most once.
    expect(mockUpdateLocationAccountSettings).not.toHaveBeenCalled();
    expect(mockRevokeGrant).not.toHaveBeenCalled();
    expect(mockRevokePublicInvite).not.toHaveBeenCalled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
    expect(mockCheckoutNearby.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("a voice resume refused by device permission carries data.reason permission_denied", async () => {
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await act(async () => {
      await resolveLocalOnboardingHandler("location.pause_updates")!(
        {},
        { operationId: "voice-1" },
      );
    });
    await waitFor(() => expect(screen.getByText("Location off")).toBeTruthy());

    // A genuinely denied device refuses the capture, the way the setup tests
    // above model it; the handler reports the typed reason with the copy.
    const denied = new Error("Location permission was not granted.");
    denied.name = "LocationPermissionDeniedError";
    mockCaptureCurrentPosition.mockRejectedValue(denied);
    mockUpdateLocationAccountSettings.mockClear();

    let resumed!: Awaited<ReturnType<NonNullable<ReturnType<typeof resolveLocalOnboardingHandler>>>>;
    await act(async () => {
      resumed = await resolveLocalOnboardingHandler("location.resume_updates")!(
        {},
        { operationId: "voice-2" },
      );
    });
    expect(resumed.status).not.toBe("succeeded");
    expect(resumed.data).toEqual({ reason: "permission_denied" });
    // The optimistic "on" is taken back: the switch never claims an on the
    // device cannot deliver.
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Turn location on" }),
      ).toHaveAttribute("aria-checked", "false"),
    );
    expect(mockUpdateLocationAccountSettings).not.toHaveBeenCalled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  it("a voice pause with the vault locked and Nearby available carries data.reason vault_locked", async () => {
    mockUseVault.mockReturnValue({
      isVaultUnlocked: false,
      vaultKey: null,
      vaultOwnerToken: null,
    });
    render(<OneLocationAgentPage />);
    await waitFor(() =>
      expect(resolveLocalOnboardingHandler("location.pause_updates")).not.toBeNull(),
    );
    mockCheckoutNearby.mockClear();
    mockUpdateLocationAccountSettings.mockClear();

    let paused!: Awaited<ReturnType<NonNullable<ReturnType<typeof resolveLocalOnboardingHandler>>>>;
    await act(async () => {
      paused = await resolveLocalOnboardingHandler("location.pause_updates")!(
        {},
        { operationId: "voice-3" },
      );
    });
    // The device half still took effect; only the remote checkout is owed.
    expect(paused.status).toBe("blocked");
    expect(paused.data).toEqual({ reason: "vault_locked" });
    expect(mockCheckoutNearby).not.toHaveBeenCalled();
    expect(mockUpdateLocationAccountSettings).not.toHaveBeenCalled();
    expect(mockRevokeGrant).not.toHaveBeenCalled();
  });

  it("binds and displays the request amount before command approval", async () => {
    const request = {
      id: "request_command",
      ownerUserId: "user_a",
      requesterUserId: "user_b",
      requesterDisplayName: "Trusted B",
      status: "pending",
      requestedDurationHours: 4,
      requestedDurationMode: "timed",
      requestRevision: 3,
      expiresAt: null,
      extendsGrantId: null,
    };
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [], requests: [request] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    const prepared = await prepareLocalOnboardingAction("location.approve_request", { person: "Trusted B" });
    expect(prepared).toMatchObject({
      status: "ready",
      binding: { approval: { hours: 4, mode: "timed" }, requestRevision: 3, extendsGrantId: null },
      summary: expect.stringContaining("4 hours"),
    });
    if (prepared?.status !== "ready") throw new Error("Missing preparation");
    mockApproveRequest.mockRejectedValueOnce(new Error("Stop after observing the exact service input."));
    await act(async () => {
      await resolveLocalOnboardingHandler("location.approve_request")!({ person: "Trusted B" }, {
        operationId: "command-approval",
        preparedBinding: prepared.binding,
      });
    });
    expect(mockApproveRequest).toHaveBeenCalledWith(expect.objectContaining({
      durationHours: 4,
      durationMode: "timed",
      expectedRequestRevision: 3,
    }));
  });

  it("hands extension approval to its review screen without making a grant", async () => {
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [], requests: [{
      id: "request_command_extension",
      ownerUserId: "user_a",
      requesterUserId: "user_b",
      requesterDisplayName: "Trusted B",
      status: "pending",
      requestedDurationHours: 4,
      requestedDurationMode: "timed",
      requestRevision: 1,
      expiresAt: null,
      extendsGrantId: "grant_previous",
    }] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await expect(prepareLocalOnboardingAction("location.approve_request", { person: "Trusted B" })).resolves.toMatchObject({
      status: "blocked", gate: "navigation", route: "/one/location?action=requests",
    });
    expect(mockApproveRequest).not.toHaveBeenCalled();
  });

  it("pauses the device without waiting on, or first probing, nearby presence", async () => {
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    mockGetNearbyPresence.mockResolvedValue({
      presence: {
        status: "active",
        audience: "all_opted_in",
        radiusMeters: 500,
        allowConnectionRequests: true,
        consentVersion: "one-location-nearby-presence-v3",
        checkedInAt: "2026-07-31T00:00:00.000Z",
        expiresAt: "2026-07-31T01:00:00.000Z",
        placeLabel: "Event venue",
      },
      attendees: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    const onSwitch = await screen.findByRole("switch", {
      name: "Turn location off",
    });
    await waitFor(() => expect(mockGetNearbyPresence).toHaveBeenCalled());

    // Any further presence read hangs. The pause used to read presence and only
    // then check out — two serialized round trips in front of the switch — so a
    // hanging read would strand it. It must not depend on one.
    mockGetNearbyPresence.mockImplementation(() => new Promise(() => {}));
    let releaseCheckout: (() => void) | null = null;
    mockCheckoutNearby.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseCheckout = () => resolve({ presence: null, attendees: [] });
        }),
    );

    fireEvent.click(onSwitch);

    await waitFor(() => expect(screen.getByText("Location off")).toBeTruthy());
    await waitFor(() => expect(mockCheckoutNearby).toHaveBeenCalledTimes(1));
    // Still in flight while the device already reads as paused.
    expect(releaseCheckout).not.toBeNull();

    await act(async () => {
      (releaseCheckout as unknown as () => void)();
    });
  });

  it("keeps a restored local Pause when Nearby still reports an active visit and checkout fails", async () => {
    const { readOneLocationControlState, updateOneLocationControlState } =
      await import("@/lib/one-location/location-control-state");
    updateOneLocationControlState("user_a", (current) => ({ ...current, paused: true }));
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    mockGetNearbyPresence.mockResolvedValue({
      presence: {
        status: "active",
        audience: "all_opted_in",
        radiusMeters: 500,
        allowConnectionRequests: false,
        consentVersion: "one-location-nearby-presence-v3",
        checkedInAt: "2026-07-31T00:00:00.000Z",
        expiresAt: "2026-07-31T01:00:00.000Z",
        placeLabel: "Event venue",
      },
      attendees: [],
    });
    mockCheckoutNearby.mockRejectedValueOnce(new Error("Checkout unavailable"));
    const view = render(<OneLocationAgentPage />);
    try {
      await skipLocationEntryFlow();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
        "Location is paused on this device. Nearby checkout did not complete.",
      ));
      expect(readOneLocationControlState("user_a").paused).toBe(true);
      expect(screen.getByRole("switch", { name: "Turn location on" })).not.toBeChecked();
    } finally {
      view.unmount();
      updateOneLocationControlState("user_a", (current) => ({ ...current, paused: false }));
    }
  });

  it("separates people who can already see you from people who cannot", async () => {
    // Reported from UAT: "3 logon ko location share kiya… phir revisit kiya
    // share location page par toh abhi bhi yeh same hi list dekha rha… long
    // list hoga toh user struggle karega." The picker rendered every trusted
    // person as an identical row with an identical Select control, so the
    // screen you reach straight after sharing with three people looked exactly
    // like the one where you had shared with nobody.
    //
    // It is not only a display problem. Picking someone who already holds an
    // active grant does not extend it — the backend revokes the old row and
    // inserts a new one — so a re-pick silently restarts a timer that was
    // already running. The remaining time on the row is what makes that
    // consequence visible before it is chosen.
    const sharing = locationState();
    const trustedB = {
      ...sharing.recipients[0]!,
      connectedFromContacts: true,
    };
    mockGetState.mockResolvedValue({
      ...sharing,
      recipients: [
        trustedB,
        {
          ...trustedB,
          userId: "user_c",
          displayName: "Trusted C",
          keyId: "key_c",
        },
      ],
      // Only Trusted B is live. Trusted C is reachable but not yet shared with.
      ownerGrants: [
        {
          ...sharing.ownerGrants[0],
          durationMode: "until_stopped",
          expiresAt: null,
        },
      ],
    });
    const pagedRecipients = [
      trustedB,
      {
        ...trustedB,
        userId: "user_c",
        displayName: "Trusted C",
        keyId: "key_c",
      },
    ];
    mockListRecipientsPage.mockResolvedValue({
      items: pagedRecipients,
      page: 1,
      hasMore: false,
      totalCount: pagedRecipients.length,
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();

    const alreadySharing = await screen.findByTestId(
      "one-location-share-already-sharing",
    );
    expect(within(alreadySharing).getByText("Already sharing")).toBeTruthy();
    expect(within(alreadySharing).getByText("1")).toBeTruthy();
    expect(within(alreadySharing).getByText("Trusted B")).toBeTruthy();
    expect(
      within(alreadySharing).getByLabelText("Connected from your contacts"),
    ).toBeTruthy();
    // The same words the Active shares screen uses for the same grant. Two
    // screens describing one share must not disagree about how long is left.
    expect(within(alreadySharing).getByText("Until you stop")).toBeTruthy();
    expect(within(alreadySharing).queryByText("Trusted C")).toBeNull();

    const notSharing = screen.getByTestId("one-location-share-people");
    expect(within(notSharing).getByText("Trusted C")).toBeTruthy();
    expect(within(notSharing).queryByText("Trusted B")).toBeNull();

    // A live share stays visible with its remaining time, but cannot be
    // selected again and silently restart its existing timer.
    const activeRecipientRow = within(alreadySharing)
      .getByText("Trusted B")
      .closest('[data-testid="settings-row"]');
    // Selection is unavailable, while the independent portrait remains enabled.
    expect(activeRecipientRow?.firstElementChild).not.toHaveAttribute("aria-disabled", "true");
    expect(
      within(alreadySharing).queryByRole("button", { name: /^Select / }),
    ).toBeNull();
    expect(within(alreadySharing).getByRole("button", { name: "View Trusted B's profile" })).toBeEnabled();
  });

  it("keeps one flat list when nobody can see you yet", async () => {
    // The grouping must appear only when it is carrying information. An
    // "Already sharing (0)" heading over an empty group is noise on the most
    // common state of this screen.
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();

    expect(await screen.findByTestId("one-location-share-people")).toBeTruthy();
    expect(
      screen.queryByTestId("one-location-share-already-sharing"),
    ).toBeNull();
  });

  it("renders a focused, validated share flow with a 15-minute default", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();

    expect(screen.queryByText("Ready for private sharing")).toBeNull();
    expect(screen.getByText("Connected · Location receiving unavailable")).toBeTruthy();
    expect(
      screen.getByTestId("one-location-share-send-link-fallback"),
    ).toBeEnabled();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Select Investor D for private sharing/i,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(
      await screen.findByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    // The precision options are gone: nothing behind them ever coarsened the
    // point, so offering the choice made a privacy promise the share did not
    // keep. Asserting their absence is what stops the dead control returning
    // before there is a real precision mode to attach it to.
    expect(
      screen.queryByText("Better for privacy and battery life"),
    ).toBeNull();
    expect(
      screen.queryByText("Updates while you move for your loved ones"),
    ).toBeNull();
    expect(screen.queryByText("Private by design")).toBeNull();

    // Details and consent now share one screen: the recipient read-back is
    // visible while the duration is still being chosen, so there is no step
    // where the person can set a value they have not seen confirmed.
    const people = screen.getByRole("list", {
      name: "People who can see your location",
    });
    expect(within(people).getByText("Investor D")).toBeTruthy();

    // Duration is a preset ladder now, not a scroll wheel: the wheel cost
    // 200px and two coordinated drags to reach a length almost everyone
    // picks off a list. It is still there behind "Custom", but it must not
    // be mounted until asked for -- that is the whole saving.
    expect(screen.queryByRole("spinbutton", { name: "Hours" })).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: "Minutes" })).toBeNull();
    expect(screen.getByRole("button", { name: "15 min" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Exactly one rung reads as chosen. Two pressed cells is the failure the
    // wheel had in a different form -- state and highlight disagreeing.
    const pressedRungs = screen
      .getAllByRole("button")
      .filter((node) => node.getAttribute("aria-pressed") === "true");
    expect(pressedRungs).toHaveLength(1);

    // The founder's literal complaint: "when choosing hours, people are
    // unable to choose 1 hour, 2 hours". One tap, exactly one hour, no
    // rounding to 1h15m.
    fireEvent.click(screen.getByRole("button", { name: "1 hour" }));
    expect(screen.getByRole("button", { name: "1 hour" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // The duration reads back as a clock time on the same screen that set it.
    expect(screen.getByText(/^Ends /)).toBeTruthy();

    const note = screen.getByRole("textbox", { name: "Optional note" });
    const startButton = screen.getByRole("button", { name: "Start sharing" });
    expect(screen.queryByText("0/140")).toBeNull();
    fireEvent.focus(note);
    expect(screen.getByText("0/140")).toBeTruthy();

    fireEvent.change(note, { target: { value: "a".repeat(140) } });
    expect(screen.getByText("140/140")).toBeTruthy();
    expect(startButton).toBeEnabled();
    expect(screen.queryByText("Note is too long")).toBeNull();

    fireEvent.change(note, { target: { value: "a".repeat(141) } });
    expect(screen.getByText("141/140")).toBeTruthy();
    expect(screen.getByText("Note is too long")).toBeTruthy();
    expect(startButton).toBeDisabled();

    fireEvent.change(note, { target: { value: "On my way" } });
    expect(screen.getByText("9/140")).toBeTruthy();
    expect(screen.queryByText("Note is too long")).toBeNull();
    expect(startButton).toBeEnabled();

    expect(
      screen.queryByText("Access ends automatically after expiry"),
    ).toBeNull();

    const stateReadsBeforeShare = mockGetState.mock.calls.length;
    const envelopeWritesBeforeShare = mockStoreEnvelope.mock.calls.length;
    fireEvent.click(startButton);
    await waitFor(() => expect(mockCreateGrant).toHaveBeenCalledTimes(1));
    expect(mockCreateGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        // Exactly 1, not the 1.25 the wheel used to round a single Hours
        // step up to.
        durationHours: 1,
        durationMode: "timed",
        reason: "On my way",
        shareKind: "share",
      }),
    );
    await waitFor(() =>
      expect(mockStoreEnvelope.mock.calls.length).toBeGreaterThan(
        envelopeWritesBeforeShare,
      ),
    );
    await waitFor(() =>
      expect(mockGetState.mock.calls.length).toBeGreaterThan(
        stateReadsBeforeShare,
      ),
    );
  }, 10_000);

  it("keeps the selected people and count in sync during one batched share interaction", async () => {
    // This is a two-eligible-recipient selection test. The default fixture has
    // an active share with Trusted B, so remove that grant for this scenario.
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();

    const trustedButton = screen.getByRole("button", {
      name: /Select Trusted B for private sharing/i,
    });
    const investorButton = screen.getByRole("button", {
      name: /Select Investor D for private sharing/i,
    });

    act(() => {
      fireEvent.click(trustedButton);
      fireEvent.click(investorButton);
    });

    expect(
      screen.getByRole("button", {
        name: /Deselect Trusted B for private sharing/i,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: /Deselect Investor D for private sharing/i,
      }),
    ).toBeTruthy();
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_recommendation_selected",
      expect.objectContaining({
        action: "share",
        selection_surface: "section_list",
        selected_count: 2,
      }),
      expect.any(Object),
    );
  });

  it("groups shareable Circles into Your circles and Joined circles", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      circles: [
        {
          id: "circle-owned",
          name: "Weekend crew",
          kind: "friends" as const,
          role: "owner" as const,
          memberCount: 4,
          memberLimit: 20,
        },
        {
          id: "circle-joined",
          name: "Road Trip",
          kind: "other" as const,
          role: "member" as const,
          memberCount: 3,
          memberLimit: 20,
        },
        {
          id: "circle-foreign-sms",
          name: "Riya's SMS Circle",
          kind: "other" as const,
          role: "member" as const,
          systemKind: "sms" as const,
          isSystem: true,
          memberCount: 3,
          memberLimit: 20,
        },
        {
          id: "circle-trusted",
          name: "Trusted Circle",
          kind: "other" as const,
          role: "owner" as const,
          systemKind: "trusted" as const,
          isSystem: true,
          memberCount: 8,
          memberLimit: 20,
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();

    const owned = await screen.findByTestId("one-location-share-circles-owned");
    const joined = screen.getByTestId("one-location-share-circles-joined");

    expect(within(owned).getByText("Your circles")).toBeTruthy();
    expect(within(owned).getByText("Weekend crew")).toBeTruthy();
    expect(within(owned).queryByText("Riya's SMS Circle")).toBeNull();
    expect(within(joined).getByText("Joined circles")).toBeTruthy();
    expect(within(joined).getByText("Road Trip")).toBeTruthy();
    // Someone else's SMS Circle cannot authorize recipients, so the share
    // picker hides it instead of offering it and refusing.
    expect(within(joined).queryByText("Riya's SMS Circle")).toBeNull();
    expect(screen.queryByText("Riya's SMS Circle")).toBeNull();
    expect(within(joined).queryByText("Weekend crew")).toBeNull();
    expect(screen.queryByText("Trusted Circle")).toBeNull();
  });

  it("keeps multiple Circles atomic while contacts remain independent", async () => {
    // This regression starts in the workspace; onboarding has dedicated cases.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const readyRecipient = locationState().recipients[0]!;
    const makeReadyRecipient = (userId: string, displayName: string) => ({
      ...readyRecipient,
      userId,
      displayName,
      keyId: `${userId}-key`,
    });
    const circleMemberOne = makeReadyRecipient(
      "circle_member_one",
      "Circle Member One",
    );
    const circleMemberTwo = makeReadyRecipient(
      "circle_member_two",
      "Circle Member Two",
    );
    const outsiderOne = makeReadyRecipient("outside_one", "Outside One");
    const outsiderTwo = makeReadyRecipient("outside_two", "Outside Two");
    const familySummary = {
      id: "circle_family",
      name: "Family",
      kind: "family" as const,
      role: "owner" as const,
      memberCount: 3,
      memberLimit: 20,
    };
    const friendsSummary = {
      ...familySummary,
      id: "circle_friends",
      name: "Friends",
    };
    const owner = {
      userId: "user_a",
      displayName: "Me",
      role: "owner" as const,
      phoneVerified: true,
      secureLocationReady: true,
      canReceiveLocation: true,
      keyId: "owner-key",
      publicKeyJwk: { kty: "EC" },
    };
    const member = (recipient: typeof circleMemberOne) => ({
      userId: recipient.userId,
      displayName: recipient.displayName,
      role: "member" as const,
      phoneVerified: true,
      secureLocationReady: true,
      canReceiveLocation: true,
      keyId: recipient.keyId,
      publicKeyJwk: recipient.publicKeyJwk,
    });

    const authoritativeRecipients = [
      circleMemberOne,
      circleMemberTwo,
      outsiderOne,
      outsiderTwo,
    ];
    mockGetState.mockResolvedValue({
      ...locationState(),
      recipients: authoritativeRecipients,
      circles: [familySummary, friendsSummary],
      ownerGrants: [],
    });
    const familyDetail = {
      ...familySummary,
      members: [owner, member(circleMemberOne), member(circleMemberTwo)],
    };
    const friendsDetail = {
      ...friendsSummary,
      members: [owner, member(circleMemberTwo), member(outsiderOne)],
    };
    mockListRecipientsPage.mockImplementation(async ({ limit }) => {
      if (limit !== 100) {
        throw new Error("recipient page unavailable in this fixture");
      }
      return {
        items: authoritativeRecipients,
        page: 1,
        hasMore: false,
        totalCount: authoritativeRecipients.length,
      };
    });
    mockListCircleMembersPage.mockImplementation(async ({ circleId }) => {
      const items =
        circleId === familySummary.id
          ? familyDetail.members
          : friendsDetail.members;
      return {
        items,
        page: 1,
        hasMore: false,
        totalCount: items.length,
      };
    });
    let resolveFirstFriendsRequest:
      | ((value: typeof friendsDetail) => void)
      | null = null;
    let friendsRequestCount = 0;
    mockGetCircle.mockImplementation(
      ({ circleId }: { circleId: string }) => {
        if (circleId === familySummary.id) return Promise.resolve(familyDetail);
        friendsRequestCount += 1;
        if (friendsRequestCount > 1) return Promise.resolve(friendsDetail);
        return new Promise<typeof friendsDetail>((resolve) => {
          resolveFirstFriendsRequest = resolve;
        });
      },
    );

    const { rerender } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();
    const shareHeader = screen
      .getByRole("heading", { name: "Who can see you?" })
      .closest("header");
    if (!shareHeader) throw new Error("Share flow header was not rendered.");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Select the Family Circle, 3 members",
      }),
    );

    const selectedFamilyRow = within(
      screen.getByTestId("one-location-share-circles-owned"),
    )
      .getByText("Family")
      .closest("button");
    if (!selectedFamilyRow) throw new Error("Family Circle row was not found.");
    await waitFor(() => {
      expect(selectedFamilyRow).toHaveAttribute("aria-pressed", "true");
      expect(selectedFamilyRow).not.toBeDisabled();
    });
    expect(
      within(shareHeader).queryByText("Pick who can see your live location."),
    ).toBeNull();
    expect(within(selectedFamilyRow).getByText("3 members")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Select the Friends Circle, 3 members",
      }),
    );
    expect(
      screen.getByRole("button", { name: "Adding Circle…" }),
    ).toBeDisabled();
    expect(within(selectedFamilyRow).getByText("3 members")).toBeTruthy();
    expect(
      within(screen.getByTestId("one-location-share-circles-owned")).getByText(
        "Adding…",
      ),
    ).toBeTruthy();

    // Leave while Friends is still loading, then start a fresh composer. The
    // old response must not leak either Circle into this new draft.
    mockUseSearchParams.mockReturnValue(new URLSearchParams("action=share"));
    rerender(<OneLocationAgentPage />);
    mockUseSearchParams.mockReturnValue(new URLSearchParams());
    rerender(<OneLocationAgentPage />);
    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Share location$/i }));
    expect(
      await screen.findByRole("heading", { name: "Who can see you?" }),
    ).toBeTruthy();
    await act(async () => {
      resolveFirstFriendsRequest?.(friendsDetail);
    });
    expect(
      within(
        screen.getByRole("heading", { name: "Who can see you?" }).closest(
          "header",
        )!,
      ).queryByText("Pick who can see your live location."),
    ).toBeNull();
    expect(
      screen.getByText("Choose at least one person or circle."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Select the Family Circle, 3 members",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Deselect the Family Circle, 3 members",
        }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
    const reopenedFamilyRow = screen.getByRole("button", {
      name: "Deselect the Family Circle, 3 members",
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Select the Friends Circle, 3 members",
      }),
    );
    const selectedFriendsRow = within(
      screen.getByTestId("one-location-share-circles-owned"),
    )
      .getByText("Friends")
      .closest("button");
    if (!selectedFriendsRow)
      throw new Error("Friends Circle row was not found.");
    await waitFor(() => {
      expect(selectedFriendsRow).toHaveAttribute("aria-pressed", "true");
      expect(selectedFriendsRow).not.toBeDisabled();
    });
    const reopenedShareHeader = screen
      .getByRole("heading", { name: "Who can see you?" })
      .closest("header");
    if (!reopenedShareHeader)
      throw new Error("Reopened share flow header was not rendered.");
    expect(
      within(reopenedShareHeader).queryByText(
        "Pick who can see your live location.",
      ),
    ).toBeNull();
    expect(reopenedFamilyRow).toHaveAttribute("aria-pressed", "true");
    expect(within(selectedFriendsRow).getByText("3 members")).toBeTruthy();

    const overlappingMember = screen.getByRole("button", {
      name: "Also select Circle Member Two as an individual contact; already included through Family",
    });
    fireEvent.click(overlappingMember);
    const overlappingDirectSelection = screen.getByRole("button", {
      name: "Remove Circle Member Two as an individual contact; they will still be included through Family",
    });
    expect(overlappingDirectSelection).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(overlappingDirectSelection);
    expect(
      screen.getByRole("button", {
        name: "Also select Circle Member Two as an individual contact; already included through Family",
      }),
    ).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Select Outside Two for private sharing",
      }),
    );

    expect(
      screen.getByRole("button", {
        name: "Deselect Outside Two for private sharing",
      }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(within(reopenedFamilyRow).getByText("3 members")).toBeTruthy();
    expect(within(selectedFriendsRow).getByText("3 members")).toBeTruthy();

    fireEvent.click(reopenedFamilyRow);
    expect(
      screen.getByRole("button", {
        name: "Select the Family Circle, 3 members",
      }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(selectedFriendsRow).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(
      await screen.findByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    expect(screen.getByText("Circle Member Two")).toBeTruthy();
    expect(screen.getByText("Outside One")).toBeTruthy();
    expect(screen.getByText("Outside Two")).toBeTruthy();
    expect(screen.queryByText("Circle Member One")).toBeNull();

    const capturedPoint = {
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 18,
      capturedAt: "2026-05-20T07:30:00.000Z",
      sourcePlatform: "web",
    };
    let resolveCapture: ((value: typeof capturedPoint) => void) | null = null;
    mockCaptureCurrentPosition.mockImplementationOnce(
      () =>
        new Promise<typeof capturedPoint>((resolve) => {
          resolveCapture = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start sharing" }));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalled());

    // Editing the draft while capture is in flight must not rewrite the
    // already-confirmed delivery provenance.
    fireEvent.click(
      screen.getByRole("button", { name: "Change who can see you" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Deselect the Friends Circle, 3 members",
      }),
    );
    await act(async () => {
      resolveCapture?.(capturedPoint);
    });
    await waitFor(() => expect(mockCreateGrant).toHaveBeenCalledTimes(3));
    const grantInputs = mockCreateGrant.mock.calls.map(([input]) => input);
    expect(grantInputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          recipientUserId: "circle_member_two",
          sourceCircleId: "circle_friends",
        }),
        expect.objectContaining({
          recipientUserId: "outside_one",
          sourceCircleId: "circle_friends",
        }),
        expect.objectContaining({
          recipientUserId: "outside_two",
          sourceCircleId: undefined,
        }),
      ]),
    );
  }, 10_000);

  it("abandons a pending share capture when the Location page unmounts", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    const capturedPoint = {
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 18,
      capturedAt: "2026-05-20T07:30:00.000Z",
      sourcePlatform: "web",
    };
    let resolveCapture: ((value: typeof capturedPoint) => void) | null = null;

    const { unmount } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openShareConfirmStep();
    mockCreateGrant.mockClear();
    mockStoreEnvelope.mockClear();
    mockCaptureCurrentPosition.mockImplementationOnce(
      () =>
        new Promise<typeof capturedPoint>((resolve) => {
          resolveCapture = resolve;
        }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Start sharing" }));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalled());
    unmount();
    await act(async () => {
      resolveCapture?.(capturedPoint);
    });

    expect(mockCreateGrant).not.toHaveBeenCalled();
    expect(mockStoreEnvelope).not.toHaveBeenCalled();
  });

  it("retries revoking a grant that resolves after the composer is cancelled", async () => {
    // Start in the workspace; this regression concerns an in-flight share.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const circleSummary = {
      id: "circle_during_delivery",
      name: "Delivery Circle",
      kind: "family" as const,
      role: "owner" as const,
      memberCount: 2,
      memberLimit: 20,
    };
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      circles: [circleSummary],
    });
    mockGetCircle.mockResolvedValue({
      ...circleSummary,
      members: [
        {
          userId: "user_a",
          displayName: "Me",
          role: "owner",
          phoneVerified: true,
          secureLocationReady: true,
          canReceiveLocation: true,
          keyId: "owner-key",
          publicKeyJwk: { kty: "EC" },
        },
        {
          userId: "user_b",
          displayName: "Trusted B",
          role: "member",
          phoneVerified: true,
          secureLocationReady: true,
          canReceiveLocation: true,
          keyId: "key_b",
          publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
        },
      ],
    });
    const createdGrant = {
      id: "grant_cancelled_during_create",
      ownerUserId: "user_a",
      recipientUserId: "user_b",
      recipientDisplayName: "Trusted B",
      recipientKeyId: "key_b",
      status: "active",
      consentScope: "cap.location.live.view",
      capabilityScopes: ["cap.location.live.view"],
      durationHours: 1,
      expiresAt: "2026-05-20T08:30:00.000Z",
    };
    let resolveGrant: ((value: typeof createdGrant) => void) | null = null;
    mockCreateGrant.mockImplementationOnce(
      () =>
        new Promise<typeof createdGrant>((resolve) => {
          resolveGrant = resolve;
        }),
    );

    // This case owns a pending authority mutation, not onboarding.
    const { rerender, unmount } = render(<OneLocationAgentPage />);
    try {
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());
      await openShareConfirmStep();
      mockStoreEnvelope.mockClear();
      mockRevokeGrant.mockClear();
      mockRevokeGrant
        .mockRejectedValueOnce(new Error("Temporary revoke failure"))
        .mockResolvedValueOnce({});

      fireEvent.click(screen.getByRole("button", { name: "Start sharing" }));
      await waitFor(() => expect(mockCreateGrant).toHaveBeenCalledTimes(1));
      const concurrentShare = resolveLocalOnboardingHandler(
        "location.share_selected",
      );
      expect(concurrentShare).toBeTruthy();
      await expect(concurrentShare!({ duration_hours: "1" })).resolves.toEqual(
        expect.objectContaining({
          status: "blocked",
          summary: "Your current location share is still being sent.",
        }),
      );
      expect(mockCreateGrant).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Change who can see you" }));
      fireEvent.click(
        screen.getByRole("button", {
          name: "Select the Delivery Circle Circle, 2 members",
        }),
      );
      expect(
        await screen.findByRole("button", { name: "Sharing…" }),
      ).toBeDisabled();

      // Simulate the app-chrome / OS back action that closes the focused flow.
      mockUseSearchParams.mockReturnValue(new URLSearchParams("action=share"));
      rerender(<OneLocationAgentPage />);
      mockUseSearchParams.mockReturnValue(new URLSearchParams());
      rerender(<OneLocationAgentPage />);
      expect(
        await screen.findByRole("heading", { name: "Location" }),
      ).toBeTruthy();
      await act(async () => {
        resolveGrant?.(createdGrant);
      });

      await waitFor(() => expect(mockRevokeGrant).toHaveBeenCalledTimes(2));
      expect(mockRevokeGrant).toHaveBeenLastCalledWith({
        vaultOwnerToken: "vault-token",
        grantId: createdGrant.id,
      });
      expect(mockStoreEnvelope).not.toHaveBeenCalled();
    } finally {
      // Settle the deferred request and its bounded compensation even when an
      // assertion fails, so neither a React act scope nor a retry leaks.
      unmount();
      mockUseSearchParams.mockReturnValue(mockSearchParams);
      if (resolveGrant) {
        await act(async () => {
          resolveGrant?.(createdGrant);
        });
        await waitFor(() => expect(mockRevokeGrant).toHaveBeenCalledTimes(2));
      }
    }
  });

  it("opens a named People action directly in Ask details with that person selected", async () => {
    // Reproduce the original regression: the Ask screen restored this stale
    // draft after the People action selected Investor D, silently replacing
    // the person the user had just acted on.
    window.sessionStorage.setItem(
      "hushh:one-location:ask-draft",
      JSON.stringify({
        search: "Trusted",
        selectedOwnerIds: ["user_b"],
        durationHours: "2",
        requestMessage: "Old draft",
        reason: "Other",
      }),
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "People" }));
    fireEvent.change(await screen.findByPlaceholderText(/Search people/i), {
      target: { value: "Investor" },
    });
    await openPeoplePersonActions("Investor D");

    const actionsDialog = screen.getByRole("dialog", {
      name: "Investor D",
    });
    expect(document.body).toHaveStyle({ pointerEvents: "none" });
    expect(actionsDialog).toHaveStyle({ pointerEvents: "auto" });
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toHaveClass(
      "[backdrop-filter:var(--app-scrim-filter)]",
    );

    fireEvent.click(
      within(actionsDialog).getByRole("button", { name: "Ask for location" }),
    );

    expect(
      await screen.findByRole("heading", { name: "How long should they share?" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Ask for location" }),
    ).toBeNull();
    const selectedPeople = screen.getByRole("list", {
      name: "People you are asking for location",
    });
    expect(within(selectedPeople).getByText("Investor D")).toBeTruthy();
    expect(within(selectedPeople).queryByText("Trusted B")).toBeNull();
    expect(screen.getByRole("button", { name: "15 min" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Reason" }));
    expect(
      screen.getByRole("radio", { name: "Safety check-in" }),
    ).toHaveAttribute("aria-checked", "false");
    fireEvent.keyDown(screen.getByRole("radio", { name: "Safety check-in" }), {
      key: "Escape",
    });
    expect(screen.queryByDisplayValue("Old draft")).toBeNull();
    expect(screen.getByRole("button", { name: "Send request" })).toBeEnabled();
  });

  it("resets every abandoned share field and ignores a late review preflight", async () => {
    // Keep the timing budget on composer reset and late-response isolation.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const { rerender } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "People" }));
    fireEvent.change(await screen.findByPlaceholderText(/Search people/i), {
      target: { value: "Investor" },
    });
    await openPeoplePersonActions("Investor D");
    fireEvent.click(
      screen.getByRole("button", { name: "Share my location" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Who can see you?" }),
    ).toBeNull();
    expect(
      within(
        screen.getByRole("list", {
          name: "People who can see your location",
        }),
      ).getByText("Investor D"),
    ).toBeTruthy();
    // The recipient rail and duration control already publish these values.
    // Repeating them above the CTA cost a full extra row without adding a
    // decision, so the action area contains actions only.
    expect(screen.queryByText("Ready")).toBeNull();
    expect(screen.queryByText("1 person")).toBeNull();
    expect(screen.queryByText("Duration: 15 min")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Start sharing" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_recommendation_selected",
      expect.objectContaining({
        action: "share",
        selection_surface: "section_list",
        selected_count: 1,
      }),
      expect.any(Object),
    );

    const shareParams = new URLSearchParams("action=share");
    mockUseSearchParams.mockReturnValue(shareParams);
    rerender(<OneLocationAgentPage />);

    const navigateBack = vi.fn();
    act(() => { navigateTopShellBack({ pathname: ROUTES.ONE_LOCATION, searchParams: shareParams, navigate: navigateBack }); });
    expect(navigateBack).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("heading", { name: "Who can see you?" }),
    ).toBeTruthy();
    expect(screen.getByPlaceholderText("Search people")).toHaveValue("");
    fireEvent.change(screen.getByPlaceholderText("Search people"), {
      target: { value: "Trusted" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(
      await screen.findByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    // Move the duration off its default so the reset below has something to
    // actually reset.
    fireEvent.click(screen.getByRole("button", { name: "1 hour" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Optional note" }), {
      target: { value: "Meet me by the entrance" },
    });

    // Back to the people step so the pending permission below is attached to
    // Continue — the one control that now runs the device pre-flight.
    fireEvent.click(
      screen.getByRole("button", { name: "Change who can see you" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Who can see you?" }),
    ).toBeTruthy();

    let resolvePermission:
      | ((value: {
          state: "granted";
          precise: true;
          background: "foreground-only";
          locationServicesEnabled: true;
        }) => void)
      | null = null;
    mockGetPermissionState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePermission = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    const hubParams = new URLSearchParams();
    mockUseSearchParams.mockReturnValue(hubParams);
    rerender(<OneLocationAgentPage />);
    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    expect(await screen.findByPlaceholderText(/Search people/i)).toHaveValue(
      "Investor",
    );
    fireEvent.click(screen.getByRole("button", { name: "Now" }));
    fireEvent.click(screen.getByRole("button", { name: /^Share location$/i }));
    expect(
      await screen.findByRole("heading", { name: "Who can see you?" }),
    ).toBeTruthy();

    await act(async () => {
      resolvePermission?.({
        state: "granted",
        precise: true,
        background: "foreground-only",
        locationServicesEnabled: true,
      });
    });
    expect(
      screen.getByRole("heading", { name: "Who can see you?" }),
    ).toBeTruthy();
    expect(screen.getByPlaceholderText("Search people")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(
      screen.getByRole("button", {
        name: /Select Investor D for private sharing/i,
      }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Select Investor D for private sharing/i,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(
      await screen.findByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    // No precision radios to reset — the reopened flow offers only the fields
    // that actually carry through to the share.
    expect(
      screen.queryByRole("radio", { name: /Precise live location/i }),
    ).toBeNull();
    expect(
      screen.queryByRole("radio", { name: /Approximate area/i }),
    ).toBeNull();
    // Back to the 15-minute default, and back to the collapsed ladder — a
    // reopened flow that kept "1 hour" pressed would be offering a length
    // this share never chose.
    expect(screen.getByRole("button", { name: "15 min" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "1 hour" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByRole("textbox", { name: "Optional note" })).toHaveValue(
      "",
    );
    expect(screen.queryByText("0/140")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: /^Share location$/i }));
    expect(
      await screen.findByRole("heading", { name: "Who can see you?" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
  }, 10000);

  it("opens Circle member Share directly on the details step with that member selected", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const circle = {
      id: "circle-1",
      name: "Family",
      kind: "family" as const,
      role: "owner" as const,
      memberCount: 2,
      memberLimit: 20,
      viewerCapabilities: {
        canInviteMembers: true,
        canViewInviteCode: true,
        canRotateInviteCode: true,
        canManageCircle: true,
        canModerateInvites: true,
      },
      members: [
        {
          userId: "user_a",
          displayName: "Test User",
          role: "owner" as const,
          phoneVerified: true,
          secureLocationReady: true,
          canReceiveLocation: true,
          keyId: "key_a",
          publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
        },
        {
          userId: "user_abdul",
          displayName: "Abdul Rashid",
          role: "member" as const,
          phoneVerified: true,
          secureLocationReady: true,
          canReceiveLocation: true,
          keyId: "key_abdul",
          publicKeyJwk: { kty: "EC", crv: "P-256", x: "xa", y: "ya" },
        },
      ],
    };
    mockListCircles.mockResolvedValue([circle]);
    mockGetCircle.mockResolvedValue(circle);
    mockListCircleMembersPage.mockResolvedValue({
      items: circle.members,
      page: 1,
      hasMore: false,
      totalCount: circle.members.length,
    });
    const abdulRecipient = {
      ...locationState().recipients[0]!,
      userId: "user_abdul",
      displayName: "Abdul Rashid",
      keyId: "key_abdul",
      publicKeyJwk: { kty: "EC", crv: "P-256", x: "xa", y: "ya" },
    };
    mockListRecipientsPage.mockImplementation(async ({ limit }) => {
      if (limit !== 100) {
        throw new Error("recipient page unavailable in this fixture");
      }
      return {
        items: [abdulRecipient],
        page: 1,
        hasMore: false,
        totalCount: 1,
      };
    });
    const { rerender } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    mockUseSearchParams.mockReturnValue(
      new URLSearchParams("action=circle-detail&circleId=circle-1"),
    );
    rerender(<OneLocationAgentPage />);

    await screen.findByText("Abdul Rashid");
    const menuTrigger = screen.getByRole("button", {
      name: "Actions for Abdul Rashid",
    });
    fireEvent.keyDown(menuTrigger, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /Share location/i }),
    );

    expect(
      await screen.findByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Who can see you?" }),
    ).toBeNull();
    const recipients = await screen.findByRole("list", {
      name: "People who can see your location",
    });
    expect(within(recipients).getByText("Abdul Rashid")).toBeTruthy();
    expect(screen.queryByText("Can see you", { exact: true })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Change who can see you" }),
    ).toHaveTextContent("Edit");
    const startSharing = screen.getByRole("button", { name: "Start sharing" });
    expect(startSharing).toBeEnabled();
    fireEvent.click(startSharing);
    await waitFor(() => expect(mockCreateGrant).toHaveBeenCalledTimes(1));
    expect(mockCreateGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: "user_abdul",
        sourceCircleId: "circle-1",
      }),
    );
  });

  it("automatically reconciles pending SMS receiving metadata without prompting, sending or requesting GPS", async () => {
    vi.useFakeTimers();
    const visibility = document.visibilityState;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    try {
      mockGetSmsContacts.mockResolvedValue(["user_b"]);
      const ready = locationState().recipients.find((recipient) => recipient.userId === "user_b")!;
      mockGetSmsRecipientRoster.mockResolvedValue({ smsContactUserIds: ["user_b"], recipients: [{ ...ready, canReceiveLocation: false, keyId: null, publicKeyJwk: null }] });
      mockLocationSearchParams("action=sos");
      const view = render(<OneLocationAgentPage />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await skipLocationEntryFlow({ expectMain: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      mockGetSmsRecipientRoster.mockClear();
      mockGetSmsRecipientRoster.mockResolvedValue({ smsContactUserIds: ["user_b"], recipients: [ready] });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(mockGetSmsRecipientRoster).toHaveBeenCalled();
      expect(screen.queryByText(/needs? attention|unlock once|account verification/i)).toBeNull();
      expect(mockCreateGrant).not.toHaveBeenCalled();
      expect(mockRequestLocationPermission).not.toHaveBeenCalled();
      const calls = mockGetSmsRecipientRoster.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(mockGetSmsRecipientRoster).toHaveBeenCalledTimes(calls);
      view.unmount();
    } finally {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: visibility });
      vi.useRealTimers();
    }
  });

  it("reconciles the live SOS roster after adding a person to SMS Circle", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const smsCircle = {
      id: "circle-sms",
      name: "SMS Circle",
      kind: "other" as const,
      role: "owner" as const,
      memberCount: 1,
      memberLimit: 20,
      isSystem: true,
      systemKind: "sms" as const,
      viewerCapabilities: {
        canInviteMembers: true,
        canViewInviteCode: false,
        canRotateInviteCode: false,
        canManageCircle: true,
        canModerateInvites: true,
      },
      members: [
        {
          userId: "user_a",
          displayName: "Test User",
          role: "owner" as const,
          phoneVerified: true,
          secureLocationReady: true,
          canReceiveLocation: true,
          keyId: "key_a",
          publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
        },
      ],
    };
    mockListCircles.mockResolvedValue([smsCircle]);
    mockGetCircle.mockResolvedValue(smsCircle);
    mockListCircleMembersPage.mockResolvedValue({
      items: smsCircle.members,
      page: 1,
      hasMore: false,
      totalCount: 1,
    });
    mockListNamedCircleEligibleConnectionsPage.mockResolvedValue({
      eligibleConnections: [
        {
          connectionId: "connection_b",
          userId: "user_b",
          displayName: "Trusted B",
        },
      ],
      pendingInvites: [],
      remainingCapacity: 19,
      page: 1,
      hasMore: false,
      totalCount: 1,
    });
    mockGetSmsContacts.mockResolvedValue([]);

    const { rerender } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    mockUseSearchParams.mockReturnValue(new URLSearchParams("action=settings"));
    rerender(<OneLocationAgentPage />);
    await waitFor(() => expect(screen.getByTestId("one-location-sms-contacts-entry")).toHaveTextContent("0"));
    mockGetSmsContacts.mockClear();
    mockGetSmsContacts.mockResolvedValue(["user_a", "user_b", "user_b"]);
    mockUseSearchParams.mockReturnValue(
      new URLSearchParams(
        "action=circle-detail&circleId=circle-sms&source=sos",
      ),
    );
    rerender(<OneLocationAgentPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Add people" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Select Trusted B", exact: true }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add 1 person" }));

    await waitFor(() =>
      expect(mockAddNamedCircleMembers).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        circleId: "circle-sms",
        inviteeUserIds: ["user_b"],
      }),
    );
    await waitFor(() => expect(mockGetSmsContacts).toHaveBeenCalled());
    mockUseSearchParams.mockReturnValue(new URLSearchParams("action=settings"));
    rerender(<OneLocationAgentPage />);
    await waitFor(() => expect(screen.getByTestId("one-location-sms-contacts-entry")).toHaveTextContent("1"));
    mockGetSmsContacts.mockClear();
    mockGetSmsContacts.mockResolvedValue([]);
    act(() => {
      dispatchOneLocationStateChanged("user_a", ["workspace", "circles", "sms_roster"], {
        notificationType: "location_circle_member_removed",
        circleId: "circle-sms",
        eventId: "sms-count-removal",
      });
    });
    await waitFor(() => expect(mockGetSmsContacts).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("one-location-sms-contacts-entry")).toHaveTextContent("0"));
  });

  it("renders the canonical Location Settings URL and owns Saved Locations there", async () => {
    const settingsState = { ...locationState(), circles: [{ id: "circle-sms", name: "SMS Circle", kind: "other" as const, role: "owner" as const, memberCount: 1, memberLimit: 20, isSystem: true, systemKind: "sms" as const }] };
    mockGetState.mockResolvedValue(settingsState);
    const { OneLocationStateResource } = await import("@/lib/one-location/one-location-state-resource");
    OneLocationStateResource.write("user_a", settingsState);
    mockLocationSearchParams("action=settings");
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });

    expect(
      await screen.findByRole("heading", { name: "Settings" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("region", { name: "Saved Locations" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage sharing" })).toBeNull();
    fireEvent.click(within(screen.getByTestId("one-location-sms-contacts-entry")).getByRole("button"));
    await waitFor(() => expect(mockRouterPush).toHaveBeenCalledWith(expect.stringContaining("source=settings"), { scroll: false }));
    const opened = new URL(String(mockRouterPush.mock.calls.at(-1)?.[0]), "https://app.test");
    expect(opened.searchParams.get("circleId")).toBe("circle-sms");
    expect(resolveTopShellBackAction({ pathname: opened.pathname, searchParams: opened.searchParams, sectionOrigin: null })).toEqual({ href: "/one/location?action=settings", mode: "replace", transitionMode: "contextual" });
  });

  it("canonicalizes the legacy Location privacy URL without losing its origin", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    mockSearchParams.toString = () => "from=%2Fone%2Fprofile&action=privacy";
    mockSearchParamsGet.mockImplementation((name: string) => {
      if (name === "from") return "/one/profile";
      if (name === "action") return "privacy";
      return null;
    });

    render(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "Settings" }),
    ).toBeTruthy();
    expect(mockRouterReplace).toHaveBeenCalledWith(
      "/one/location?from=%2Fone%2Fprofile&action=settings",
      { scroll: false },
    );
  });

  it("rejects a confirmed SOS whose roster preparation resumes after its send window", async () => {
    mockGetSmsContacts.mockResolvedValue(["user_b"]);
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    const hold = await screen.findByRole("button", { name: /^Press and hold for two seconds/ });
    await waitFor(() => expect(hold).toBeEnabled());
    const callsBeforeSend = mockGetSmsRecipientRoster.mock.calls.length;
    let finishRoster!: (value: { smsContactUserIds: string[]; recipients: ReturnType<typeof locationState>["recipients"] }) => void;
    mockGetSmsRecipientRoster.mockReturnValueOnce(new Promise((resolve) => { finishRoster = resolve; }));
    mockCreateGrant.mockClear();
    mockStoreEnvelope.mockClear();
    mockSendSosEmails.mockClear();
    fireEvent.keyDown(hold, { key: " ", code: "Space" });
    await waitFor(() => expect(mockGetSmsRecipientRoster.mock.calls.length).toBeGreaterThan(callsBeforeSend), { timeout: 4000 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + SOS_SEND_INTENT_MAX_AGE_MS + 1);
    try {
      await act(async () => finishRoster({ smsContactUserIds: ["user_b"],
        recipients: locationState().recipients.filter((recipient) => recipient.userId === "user_b") }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SOS_SEND_EXPIRED_MESSAGE));
      expect(mockCreateGrant).not.toHaveBeenCalled();
      expect(mockStoreEnvelope).not.toHaveBeenCalled();
      expect(mockSendSosEmails).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /^Press and hold for two seconds/ })).toBeEnabled();
    } finally {
      clock.mockRestore();
    }
  });

  it("retains confirmed primary delivery after a suspended callback and skips the expired email", async () => {
    mockGetSmsContacts.mockResolvedValue(["user_b"]);
    const base = locationState();
    const grant = { ...base.ownerGrants[0]!, id: "late_publication", shareKind: "sos",
      expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString() };
    let active = false;
    mockGetState.mockImplementation(async () => ({ ...base, ownerGrants: active ? [grant] : [] }));
    mockCreateGrant.mockImplementation(async () => { active = true; return grant; });
    let finishPublication!: (value: { recipientAlerted: boolean }) => void;
    mockStoreEnvelope.mockReturnValueOnce(new Promise((resolve) => { finishPublication = resolve; }));
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    const hold = await screen.findByRole("button", { name: /^Press and hold for two seconds/ });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.keyDown(hold, { key: " ", code: "Space" });
    await waitFor(() => expect(mockStoreEnvelope).toHaveBeenCalled(), { timeout: 4000 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + SOS_SEND_INTENT_MAX_AGE_MS + 1);
    try {
      await act(async () => finishPublication({ recipientAlerted: true }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("SMS alert sent to Trusted B."));
      expect(mockSendSosEmails).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalledWith(SOS_SEND_EXPIRED_MESSAGE);
      expect(screen.getByRole("button", { name: "Stop SMS alert" })).toBeEnabled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["full", "partial", "unknown", "email", "none"] as const)("shows a plain SMS outcome for %s delivery", async (outcome) => {
    mockGetSmsContacts.mockResolvedValue(outcome === "partial" ? ["user_b", "user_d"] : ["user_b"]);
    let publicationCount = 0;
    mockStoreEnvelope.mockImplementation(async () => {
      if (outcome === "none") throw new Error("publish unavailable");
      if (outcome === "unknown") return { recipientAlerted: null };
      if (outcome === "email") return { recipientAlerted: false };
      return { recipientAlerted: outcome === "full" || publicationCount++ === 0 };
    });
    if (outcome === "email") {
      const baseState = locationState();
      const smsGrant = {
        ...baseState.ownerGrants[0]!,
        id: "grant_email_only",
        shareKind: "sos",
        expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(),
      };
      let active = false;
      mockCreateGrant.mockImplementation(async () => {
        active = true;
        return smsGrant;
      });
      mockGetState.mockImplementation(async () => ({
        ...baseState,
        ownerGrants: active ? [smsGrant] : baseState.ownerGrants,
      }));
      mockSendSosEmails.mockResolvedValueOnce({ emailed: 1, attempted: 1, configured: true, withoutEmail: [] });
    }
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    const hold = await screen.findByRole("button", { name: /^Press and hold for two seconds/ });
    await waitFor(() => expect(hold).not.toBeDisabled());
    fireEvent.keyDown(hold, { key: " ", code: "Space" });
    if (outcome === "none") {
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Delivery could not be confirmed. Call for help directly."), { timeout: 4000 });
    } else if (outcome === "email") {
      expect(await screen.findByText("SMS alert sent to Trusted B.", {}, { timeout: 4000 })).toBeInTheDocument();
      expect(toast.success).toHaveBeenCalledWith("SMS alert sent to Trusted B.");
      expect(screen.getByRole("button", { name: "Stop SMS alert" })).toBeEnabled();
    } else {
      // The confirmation names who was alerted (#11252).
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
        outcome === "partial" ? "SMS alert sent to Trusted B and Investor D." : "SMS alert sent to Trusted B.",
      ), { timeout: 4000 });
    }
    expect(mockSendSosEmails).toHaveBeenCalled();
  });

  it("reports SMS primary delivery and lets Stop finish while the email fallback is still pending", async () => {
    mockGetSmsContacts.mockResolvedValue(["user_b"]);
    mockStoreEnvelope.mockResolvedValue({ recipientAlerted: true });
    const baseState = locationState();
    const smsGrant = { ...baseState.ownerGrants[0]!, id: "grant_email_pending", shareKind: "sos", expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString() };
    let active = false;
    mockCreateGrant.mockImplementation(async () => { active = true; return smsGrant; });
    mockStopEmergencySos.mockImplementation(async () => { active = false; return { revokedGrantIds: [smsGrant.id] }; });
    mockGetState.mockImplementation(async () => ({ ...baseState, ownerGrants: active ? [smsGrant] : [] }));
    let finishEmail!: (value: { emailed: number; attempted: number; configured: boolean; withoutEmail: string[] }) => void;
    mockSendSosEmails.mockReturnValueOnce(new Promise((resolve) => { finishEmail = resolve; }));
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    const hold = await screen.findByRole("button", { name: /^Press and hold for two seconds/ });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.keyDown(hold, { key: " ", code: "Space" });
    await waitFor(() => expect(mockSendSosEmails).toHaveBeenCalled(), { timeout: 4000 });
    expect(toast.success).toHaveBeenCalledWith("SMS alert sent to Trusted B.");
    const stop = screen.getByRole("button", { name: "Stop SMS alert" });
    expect(stop).toBeEnabled();
    fireEvent.click(stop);
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: /^Stop SMS alert and / })).getByRole("button", { name: "Stop alert" }));
    await waitFor(() => expect(mockStopEmergencySos).toHaveBeenCalledWith("vault-token"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop SMS alert" })).toBeNull());
    const calls = vi.mocked(toast.success).mock.calls.length;
    await act(async () => finishEmail({ emailed: 1, attempted: 1, configured: true, withoutEmail: [] }));
    expect(vi.mocked(toast.success).mock.calls).toHaveLength(calls);
  });

  it.each(["timeout", "denied"] as const)("handles an SOS capture %s before delivery", async (failure) => {
    mockGetSmsContacts.mockResolvedValue(["user_b"]);
    mockStoreEnvelope.mockResolvedValue({ recipientAlerted: true });
    mockGetPermissionState.mockResolvedValue({
      state: "prompt", precise: null, background: "foreground-only", locationServicesEnabled: true,
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    const capturedAt = new Date(Date.now() - 31_000).toISOString();
    mockGetRecentSosPosition.mockReset().mockReturnValue({
      latitude: 12.3, longitude: 45.6, accuracyM: 12, capturedAt, sourcePlatform: "web",
    });
    const captureError = failure === "denied"
      ? Object.assign(new Error("Location permission denied"), { code: 1 })
      : new Error("Location reading timed out");
    mockCaptureCurrentPosition.mockRejectedValue(captureError);
    mockCreateGrant.mockClear();
    mockStoreEnvelope.mockClear();
    mockSendSosEmails.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    const hold = await screen.findByRole("button", { name: /^Press and hold for two seconds/ });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.keyDown(hold, { key: " ", code: "Space" });

    if (failure === "denied") {
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Location access is blocked"), { id: "one-location-permission" }), { timeout: 4000 });
      expect(mockGetRecentSosPosition).not.toHaveBeenCalled();
      expect(mockCreateGrant).not.toHaveBeenCalled();
      expect(mockStoreEnvelope).not.toHaveBeenCalled();
      expect(mockSendSosEmails).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mockSendSosEmails).toHaveBeenCalledWith(expect.objectContaining({
        latitude: 12.3, longitude: 45.6, capturedAt,
      })), { timeout: 4000 });
      expect(mockGetRecentSosPosition).toHaveBeenCalledWith("user_a");
      expect(mockEncryptLocationForRecipient).toHaveBeenCalledWith(expect.objectContaining({
        point: expect.objectContaining({ latitude: 12.3, longitude: 45.6, capturedAt }),
      }));
      expect(mockStoreEnvelope).toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledWith("SMS alert sent to Trusted B with your last known location.");
    }
    mockGetRecentSosPosition.mockReset();
  });

  it("does not prompt for location merely by opening Save My Soul", async () => {
    mockGetPermissionState.mockResolvedValue({ state: "prompt", precise: null, background: "foreground-only", locationServicesEnabled: true });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    mockCaptureCurrentPosition.mockClear();
    mockRequestLocationPermission.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    expect(await screen.findByRole("heading", { name: "SMS alert (Save My Soul)", level: 1 })).toBeTruthy();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    expect(mockRequestLocationPermission).not.toHaveBeenCalled();
  });

  it("does not let passive SOS warm-up block an explicit emergency alert", async () => {
    mockGetSmsContacts.mockResolvedValue(["user_b"]);
    // A successful alert now reaches its email/result completion and refreshes
    // state. Model the grant the server actually created until it is revoked.
    const baseState = locationState();
    const smsGrant = { ...baseState.ownerGrants[0]!, id: "grant_new", shareKind: "sos", expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString() };
    let alertActive = false;
    mockCreateGrant.mockImplementation(async () => { alertActive = true; return smsGrant; });
    mockStopEmergencySos.mockImplementation(async () => { alertActive = false; return { revokedGrantIds: [smsGrant.id] }; });
    mockGetState.mockImplementation(async () => ({ ...baseState, ownerGrants: alertActive ? [smsGrant] : [] }));
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    let releasePassive!: (value: { state: "prompt"; precise: null; background: "foreground-only"; locationServicesEnabled: true }) => void;
    mockGetPermissionState.mockImplementationOnce(() => new Promise((resolve) => { releasePassive = resolve; }));
    mockCaptureCurrentPosition.mockClear();
    const writesBefore = mockStoreEnvelope.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    const hold = await screen.findByRole("button", { name: /^Press and hold for two seconds/ });
    await waitFor(() => expect(hold.hasAttribute("disabled")).toBe(false));
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    fireEvent.keyDown(hold, { key: " ", code: "Space" });
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1), { timeout: 3500 });
    await waitFor(() => expect(mockStoreEnvelope.mock.calls.length).toBeGreaterThan(writesBefore));
    await screen.findByRole("button", { name: "Stop SMS alert" });
    const grantsAfter = mockCreateGrant.mock.calls.length;
    await act(async () => { releasePassive({ state: "prompt", precise: null, background: "foreground-only", locationServicesEnabled: true }); });
    expect(mockCreateGrant).toHaveBeenCalledTimes(grantsAfter);
    fireEvent.click(screen.getByRole("button", { name: "Stop SMS alert" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: /^Stop SMS alert and / })).getByRole("button", { name: "Stop alert" }));
    await waitFor(() => expect(mockStopEmergencySos).toHaveBeenCalledWith("vault-token"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop SMS alert" })).toBeNull());
  });

  it("scopes confirmed voice stop_sos to prepared grant ids and keeps a newer alert active", async () => {
    const baseState = locationState();
    const sosGrant = (id: string, recipientUserId: string) => ({ ...baseState.ownerGrants[0]!, id, recipientUserId, shareKind: "sos", expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString() });
    const recordIncident = (startedInMs = 0) => saveSosIncident({
      grantIds: liveGrants.map((grant) => grant.id),
      startedAt: new Date(Date.now() + startedInMs).toISOString(),
      ownerUserId: "user_a",
    });
    const expectOnlyBobLeft = () => {
      expect(liveGrants.map((grant) => grant.id)).toEqual(["grant_bob"]);
      expect(loadSosIncident("user_a")?.grantIds).toEqual(["grant_bob"]);
    };
    const prepareStop = async () => {
      const prepared = await prepareLocalOnboardingAction("location.stop_sos", {});
      if (prepared?.status !== "ready") throw new Error("Missing stop preparation");
      return prepared.binding;
    };
    const confirmStop = (operationId: string, preparedBinding: Awaited<ReturnType<typeof prepareStop>>) =>
      act(async () => resolveLocalOnboardingHandler("location.stop_sos")!({}, { operationId, preparedBinding }));

    let liveGrants = [sosGrant("grant_alice", "user_b")];
    recordIncident();
    mockGetState.mockImplementation(async () => ({ ...baseState, ownerGrants: liveGrants }));
    mockStopEmergencySos.mockImplementation(async (_token: string, options?: { grantIds?: string[] }) => {
      const revokedGrantIds = options?.grantIds ?? liveGrants.map((grant) => grant.id);
      liveGrants = liveGrants.filter((grant) => !revokedGrantIds.includes(grant.id));
      return { revokedGrantIds };
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    fireEvent.click(screen.getByRole("button", { name: "SMS alert (Save My Soul) - Send your live location to emergency contacts." }));
    await screen.findByRole("button", { name: "Stop SMS alert" });

    const aliceOnly = await prepareStop();
    expect(aliceOnly).toMatchObject({ grantIds: ["grant_alice"] });
    liveGrants = [...liveGrants, sosGrant("grant_bob", "user_c")];
    recordIncident(5_000);

    await confirmStop("voice-stop-alice", aliceOnly);
    expect(mockStopEmergencySos).toHaveBeenCalledWith("vault-token", { grantIds: ["grant_alice"] });
    expectOnlyBobLeft();
    expect(screen.getByRole("button", { name: "Stop SMS alert" })).toBeInTheDocument();

    expect(await confirmStop("voice-stop-alice-stale", aliceOnly)).toMatchObject({ status: "blocked" });
    expectOnlyBobLeft();

    // The server names nothing and the state read fails, so Bob's share stays unresolved.
    const bobOnly = await prepareStop();
    mockStopEmergencySos.mockResolvedValueOnce({ revokedGrantIds: [] });
    mockGetState.mockRejectedValueOnce(new Error("Temporary network error"));
    expect(await confirmStop("voice-stop-bob-fail", bobOnly)).toMatchObject({ status: "blocked" });
    expectOnlyBobLeft();
  });

  it("resolves a fresh local emergency number as Save My Soul opens", async () => {
    const { unmount } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    mockCaptureCurrentPosition.mockClear();
    const envelopeWritesBeforeOpen = mockStoreEnvelope.mock.calls.length;

    fireEvent.click(
      screen.getByRole("button", {
        name: "SMS alert (Save My Soul) - Send your live location to emergency contacts.",
      }),
    );

    expect(
      await screen.findByRole("heading", { name: "SMS alert (Save My Soul)", level: 1 }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1),
    );
    expect(mockReverseGeocode).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      lat: 28.6139,
      lng: 77.209,
    });
    expect(screen.queryByText(/Call 112/i)).toBeNull();
    expect(screen.queryByTestId("sos-emergency-actions")).toBeNull();
    expect(mockStoreEnvelope).toHaveBeenCalledTimes(envelopeWritesBeforeOpen);

    // The app shell owns Back. The emergency body must not add a second,
    // misleading Cancel action that only closes the screen while sharing can
    // remain live.
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    unmount();
    mockLocationSearchParams("");
    render(<OneLocationAgentPage />);
    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();

    mockCaptureCurrentPosition.mockResolvedValueOnce({
      latitude: 40.7128,
      longitude: -74.006,
      accuracyM: 12,
      capturedAt: "2026-05-20T07:35:00.000Z",
      sourcePlatform: "web",
    });
    let resolveReopenedLookup:
      | ((value: {
          name: string | null;
          formattedAddress: string | null;
          countryCode: string | null;
        }) => void)
      | null = null;
    mockReverseGeocode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReopenedLookup = resolve;
        }),
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "SMS alert (Save My Soul) - Send your live location to emergency contacts.",
      }),
    );

    expect(
      screen.queryByRole("button", {
        name: "Finding local emergency number",
      }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: /Call 112/i })).toBeNull();

    await act(async () => {
      resolveReopenedLookup?.({
        name: "Times Square",
        formattedAddress: "Manhattan, NY, USA",
        countryCode: "US",
      });
    });
    expect(screen.queryByText(/Call 911/i)).toBeNull();
  });

  it("shows a locally-confirmed number immediately instead of a spinner", async () => {
    // The whole point of caching WHERE a country was confirmed: arriving at the
    // same place must not re-run "Finding local number" on the one screen where
    // seconds matter. The authoritative lookup still runs behind this.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    window.localStorage.setItem(
      "one_location_emergency_info_v1",
      // Exactly where mockCaptureCurrentPosition puts the user.
      JSON.stringify({ countryCode: "IN", lat: 28.6139, lng: 77.209 }),
    );
    mockSearchParams.toString = () => "action=sos";
    mockSearchParamsGet.mockImplementation((name: string) =>
      name === "action" ? "sos" : null,
    );
    // Never resolves: anything on screen came from the cache, not the network.
    mockReverseGeocode.mockImplementation(() => new Promise(() => {}));

    render(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "SMS alert (Save My Soul)", level: 1 }),
    ).toBeTruthy();
    expect(screen.queryByText(/Call 112/i)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Finding local emergency number" }),
    ).toBeNull();
  });

  it("ignores a cached number from a country the user has since left", async () => {
    // Cached in Delhi, standing in New York. Showing 112 here is the failure
    // the origin check exists to prevent: the spinner is the correct state
    // until the authoritative lookup answers.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    window.localStorage.setItem(
      "one_location_emergency_info_v1",
      JSON.stringify({ countryCode: "IN", lat: 28.6139, lng: 77.209 }),
    );
    mockCaptureCurrentPosition.mockResolvedValue({
      latitude: 40.7128,
      longitude: -74.006,
      accuracyM: 12,
      capturedAt: "2026-05-20T07:35:00.000Z",
      sourcePlatform: "web",
    });
    mockSearchParams.toString = () => "action=sos";
    mockSearchParamsGet.mockImplementation((name: string) =>
      name === "action" ? "sos" : null,
    );

    let resolveLookup:
      | ((value: {
          name: string | null;
          formattedAddress: string | null;
          countryCode: string | null;
        }) => void)
      | null = null;
    mockReverseGeocode.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        }),
    );

    render(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "SMS alert (Save My Soul)", level: 1 }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: "Finding local emergency number",
      }),
    ).toBeNull();
    expect(screen.queryByText("112")).toBeNull();

    await act(async () => {
      resolveLookup?.({
        name: "Times Square",
        formattedAddress: "Manhattan, NY, USA",
        countryCode: "US",
      });
    });
    expect(screen.queryByText(/Call 911/i)).toBeNull();
  });

  it("resolves the local emergency number on a direct SOS link and hides unverified numbers", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    mockSearchParams.toString = () => "action=sos";
    mockSearchParamsGet.mockImplementation((name: string) =>
      name === "action" ? "sos" : null,
    );

    let resolveReverseGeocode:
      | ((value: {
          name: string | null;
          formattedAddress: string | null;
          countryCode: string | null;
        }) => void)
      | null = null;
    mockReverseGeocode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReverseGeocode = resolve;
        }),
    );

    render(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "SMS alert (Save My Soul)", level: 1 }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: "Finding local emergency number",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: /emergency services/i }),
    ).toBeNull();

    await act(async () => {
      resolveReverseGeocode?.({
        name: "Times Square",
        formattedAddress: "Manhattan, NY, USA",
        countryCode: "US",
      });
    });

    expect(screen.queryByText(/Call 911/i)).toBeNull();
    expect(mockCaptureCurrentPosition).toHaveBeenCalled();
    expect(mockReverseGeocode).toHaveBeenCalledTimes(1);
  });

  it.each(["defer", "complete"] as const)(
    "keeps first-use Location inert through %s and lands in the workspace",
    async (action) => {
      LocationAccountSettingsResource.write("user_a", normalizeLocationAccountSettings({ sharing_state: "unset" }));
      mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [], receivedGrants: [] });
      const expectNoEffects = () => {
        for (const effect of [
          mockRequestLocationPermission, mockCaptureCurrentPosition, mockBusEnsure,
          mockSyncCurrentUser, mockBootstrapKey, mockEnsureKey, mockRegisterKey, mockEnsureSmsSystemCircle,
          OneLocationService.createNamedCircle, OneLocationService.createNamedCircleInviteCode,
          mockCreateCircleInvite, mockCreateGrant, mockUpdateLocationAccountSettings,
        ]) expect(effect).not.toHaveBeenCalled();
      };
      if (action === "complete") resumeReadyScreen();
      render(<OneLocationAgentPage />);
      const control = await screen.findByRole("button", {
        name: action === "defer" ? "Set up later" : "Open One Location",
      });
      await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)); });
      expectNoEffects();
      fireEvent.click(control);
      expect(await screen.findByRole("button", { name: "People" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Links" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Now" })).toBeVisible();
      expect(screen.queryByTestId("one-location-onboarding")).toBeNull();
      expect(window.localStorage.getItem("one_location_onboarding_v2:user_a")).toBe("1");
      expectNoEffects();
    },
  );

  it("leaves setup through the shared top-shell back resolver, not browser history, without marking onboarding complete or skipped", async () => {
    // Was router.back(): WKWebView has no native history stack for Next
    // routes (lib/navigation/top-shell-back.ts), so leaving the onboarding
    // takeover that way could strand a native user on it (issue #5921).
    const onSetupComplete = vi.fn();
    const onSetupSkip = vi.fn();
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const onNavigationRequest = vi.fn();
    window.addEventListener(
      INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
      onNavigationRequest,
    );

    resumeReadyScreen("setup");
    render(
      <OneLocationAgentPage
        mode="setup"
        onSetupComplete={onSetupComplete}
        onSetupSkip={onSetupSkip}
      />,
    );

    await expectLocationInviteStep();
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(screen.getByTestId("one-location-onboarding-features")).toBeTruthy();
    expect(onNavigationRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(mockRouterBack).not.toHaveBeenCalled();
    expect(onNavigationRequest).toHaveBeenCalledTimes(1);
    expect(
      (onNavigationRequest.mock.calls[0][0] as CustomEvent).detail,
    ).toMatchObject({ href: ROUTES.ONE_HOME, replace: false });
    expect(onSetupSkip).not.toHaveBeenCalled();
    expect(onSetupComplete).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem("one_location_onboarding_v2:user_a"),
    ).toBe("1");
    window.removeEventListener(
      INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
      onNavigationRequest,
    );
  });

  it.each(["setup", "workspace"] as const)(
    "resumes the invite step after auth validation and route remount in %s",
    async (mode) => {
      resumeReadyScreen(mode);
      const page = render(<OneLocationAgentPage mode={mode} />);
      await reachLocationOnboardingFinalStep();
      fireEvent.click(screen.getByRole("button", { name: "Get circle code" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Share", exact: true }),
      );
      await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalled());
      const contactChecksBeforeReturn =
        mockSyncOneLocationContactSignals.mock.calls.length;
      const permissionRequestsBeforeReturn =
        mockRequestLocationPermission.mock.calls.length;
      const auth = mockUseRequireAuth.mock.results.at(-1)!.value;

      // Focus after a tab switch/share triggers a loading gate before the same
      // identity is revalidated. The gate must still hide the protected flow.
      mockUseRequireAuth.mockReturnValue({ ...auth, loading: true });
      page.rerender(<OneLocationAgentPage mode={mode} />);
      await waitFor(() =>
        expect(screen.queryByTestId("one-location-onboarding")).toBeNull(),
      );
      mockUseRequireAuth.mockReturnValue(auth);
      page.rerender(<OneLocationAgentPage mode={mode} />);
      await expectLocationInviteStep();

      // Ancestor auth/setup guards also unmount the whole page on app return.
      page.unmount();
      render(<OneLocationAgentPage mode={mode} />);
      await expectLocationInviteStep();
      expect(
        screen.queryByRole("heading", {
          level: 1,
          name: "Save your first place",
        }),
      ).toBeNull();
      expect(await locationFinishButton()).toBeEnabled();
      expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(
        contactChecksBeforeReturn,
      );
      expect(mockRequestLocationPermission).toHaveBeenCalledTimes(
        permissionRequestsBeforeReturn,
      );
    },
  );

  it("retains the invite checkpoint when setup completion fails", async () => {
    resumeReadyScreen("setup");
    const onSetupComplete = vi.fn().mockRejectedValue(new Error("Try again"));
    const page = render(
      <OneLocationAgentPage mode="setup" onSetupComplete={onSetupComplete} />,
    );
    await finishLocationOnboarding();
    await waitFor(() => expect(onSetupComplete).toHaveBeenCalledTimes(1));
    expect(
      window.localStorage.getItem("one_location_onboarding_v2:user_a"),
    ).toBeNull();
    page.unmount();
    render(<OneLocationAgentPage mode="setup" />);
    await expectLocationInviteStep();
  });

  it("does not replay Location onboarding after setup completes into the workspace", async () => {
    resumeReadyScreen("setup");
    const onSetupComplete = vi.fn();
    const setup = render(
      <OneLocationAgentPage mode="setup" onSetupComplete={onSetupComplete} />,
    );

    await finishLocationOnboarding();

    await waitFor(() => expect(onSetupComplete).toHaveBeenCalledTimes(1));
    expect(
      window.sessionStorage.getItem(
        "one_location_onboarding_progress_v1:setup:user_a",
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem("one_location_onboarding_v2:user_a"),
    ).toBe("1");

    setup.unmount();
    render(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("heading", {
        level: 1,
        name: "Save your first place",
      }),
    ).toBeNull();
  });

  it("keeps Location setup inert while durable completion is settling", async () => {
    resumeReadyScreen("setup");
    let resolveCompletion: (() => void) | undefined;
    const onSetupComplete = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCompletion = resolve;
        }),
    );

    render(
      <OneLocationAgentPage mode="setup" onSetupComplete={onSetupComplete} />,
    );

    await finishLocationOnboarding();

    await waitFor(() => expect(onSetupComplete).toHaveBeenCalledTimes(1));

    // Pressing again while the first settlement is still in flight must not
    // settle a second time.
    fireEvent.click(await locationFinishButton());
    expect(onSetupComplete).toHaveBeenCalledTimes(1);

    resolveCompletion?.();
    vi.useRealTimers();
  });

  it("never makes a location grant a condition of finishing the introduction", async () => {
    resumeReadyScreen("setup");
    const onSetupComplete = vi.fn();
    mockGetPermissionState.mockResolvedValue({ state: "denied", precise: null, background: "foreground-only", locationServicesEnabled: true });
    render(<OneLocationAgentPage mode="setup" onSetupComplete={onSetupComplete} />);
    await reachLocationOnboardingFinalStep();
    expect(screen.queryByLabelText("One Location setup progress")).toBeNull();
    expect(screen.queryByTestId("save-location-modal")).toBeNull();
    fireEvent.click(await locationFinishButton());
    await waitFor(() => expect(onSetupComplete).toHaveBeenCalledTimes(1));
    expect(mockStageSavedLocation).not.toHaveBeenCalled();
  });

  it("routes setup deferral to the wizard without saving or preparing a Circle", async () => {
    const onSetupSkip = vi.fn();
    const onSetupComplete = vi.fn();
    render(<OneLocationAgentPage mode="setup" onSetupSkip={onSetupSkip} onSetupComplete={onSetupComplete} />);
    await openLocationFeatureStep();
    fireEvent.click(screen.getByRole("button", { name: "Set up later" }));
    await waitFor(() => expect(onSetupSkip).toHaveBeenCalledOnce());
    expect(onSetupComplete).not.toHaveBeenCalled();
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    expect(OneLocationService.createNamedCircle).not.toHaveBeenCalled();
    expect(OneLocationService.createNamedCircleInviteCode).not.toHaveBeenCalled();
    expect(mockStageSavedLocation).not.toHaveBeenCalled();
  });

  it("keeps setup onboarding available when the workspace state fetch fails", async () => {
    mockGetState.mockRejectedValue(new Error("Workspace state unavailable"));

    render(<OneLocationAgentPage mode="setup" />);

    expect(
      await screen.findByTestId("one-location-onboarding-features"),
    ).toBeTruthy();
    expect(screen.queryByText("Workspace state unavailable")).toBeNull();
  });

  it.each(["LocationPermissionDeniedError", "TimeoutError"] as const)("does not reuse stale coordinates after explicit capture fails with %s", async (name) => {
    const { writeLocationWorkspaceMemory } = await import("@/lib/one-location/location-workspace-memory");
    const onboarding = await import("@/components/one-location/onboarding/one-location-onboarding-flow");
    const point = { latitude: 12, longitude: 34, capturedAt: new Date().toISOString(), sourcePlatform: "web" as const };
    writeLocationWorkspaceMemory("user_a", { myLocationPoint: point, decryptedPoints: {} });
    mockGetPermissionState.mockResolvedValue({ state: "prompt", precise: null, background: "foreground-only", locationServicesEnabled: true });
    mockCaptureCurrentPosition.mockRejectedValue(Object.assign(new Error("Capture failed"), { name }));

    // Exercise the page callback independently of the screen retry control.
    const flow = vi.spyOn(onboarding, "OneLocationOnboardingFlow").mockImplementation(() => <></>);
    try {
      render(<OneLocationAgentPage mode="setup" />);
      await waitFor(() => expect(flow.mock.lastCall?.[0].onPrepareLocation).toBeDefined());
      const prepare = flow.mock.lastCall![0].onPrepareLocation!;
      flow.mockClear();
      let accepted: boolean | undefined;
      await act(async () => { accepted = await prepare("retry"); });
      expect(mockCaptureCurrentPosition).toHaveBeenCalled();
      expect(accepted).toBe(false);
      const previews = flow.mock.calls.flatMap(([props]) => props.place?.mapInitial ?? []);
      expect(previews).toHaveLength(0);
      expect(mockReverseGeocode).not.toHaveBeenCalled();
    } finally {
      flow.mockRestore();
    }
  });

  it("keeps pre-vault setup from staging a place the person did not save", async () => {
    resumeReadyScreen("setup");
    mockUseVault.mockReturnValue({ isVaultUnlocked: false, vaultKey: null, vaultOwnerToken: null });
    render(<OneLocationAgentPage mode="setup" />);
    await reachLocationOnboardingFinalStep();
    expect(mockRegisterKey).not.toHaveBeenCalled();
    expect(mockGetState).not.toHaveBeenCalled();
    expect(mockStageSavedLocation).not.toHaveBeenCalled();
  });

  it("captures a point only after Use my location before vault setup without staging a saved place", async () => {
    mockUseVault.mockReturnValue({ isVaultUnlocked: false, vaultKey: null, vaultOwnerToken: null });
    render(<OneLocationAgentPage mode="setup" />);
    await openLocationFeatureStep();
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Use my location" }));
    await screen.findByLabelText("Mock location picker");
    await waitFor(() => expect(screen.getByRole("button", { name: "Set up later" })).toBeEnabled());
    expect(screen.getByLabelText("Mock location picker")).toHaveAttribute("data-initial-point", "28.6139,77.209");

    expect(mockCaptureCurrentPosition).toHaveBeenCalled();
    expect(mockUpdateLocationAccountSettings).not.toHaveBeenCalled();
    expect(mockStageSavedLocation).not.toHaveBeenCalled();
    expect(mockAddSavedLocation).not.toHaveBeenCalled();
  });

  it.each(["denied", "services-off"] as const)("requires a retry tap even after Settings fixes %s", async (blocked) => {
    mockUseVault.mockReturnValue({ isVaultUnlocked: false, vaultKey: null, vaultOwnerToken: null });
    mockGetPermissionState.mockResolvedValue({ state: blocked === "denied" ? "denied" : "granted", precise: null, background: "foreground-only", locationServicesEnabled: blocked !== "services-off" });
    mockCaptureCurrentPosition.mockRejectedValue(Object.assign(new Error("Location permission denied"), { code: 1 }));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      render(<OneLocationAgentPage mode="setup" />);
      fireEvent.click(await screen.findByRole("button", { name: "Use my location" }));
      await screen.findByText(/Couldn't find your location/);
      const initialCaptures = mockCaptureCurrentPosition.mock.calls.length;
      let finishCapture!: (point: { latitude: number; longitude: number; accuracyM: number; capturedAt: string; sourcePlatform: string }) => void;
      mockCaptureCurrentPosition.mockImplementation(() => new Promise(resolve => { finishCapture = resolve; }));
      mockGetPermissionState.mockResolvedValue({ state: "granted", precise: true, background: "foreground-only", locationServicesEnabled: true });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("focus"));
      });
      expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(initialCaptures);
      fireEvent.click(screen.getByRole("button", { name: "Retry location capture" }));
      await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(initialCaptures + 1));
      expect(screen.getByRole("button", { name: /Finding location/ })).toBeDisabled();
      expect(screen.queryByText(/Couldn't find your location/)).toBeNull();
      await act(async () => finishCapture({ latitude: 28.6139, longitude: 77.209, accuracyM: 12, capturedAt: new Date().toISOString(), sourcePlatform: "web" }));
      await waitFor(() => expect(screen.getByLabelText("Mock location picker")).toHaveAttribute("data-initial-point", "28.6139,77.209"));
      await act(async () => window.dispatchEvent(new Event("online")));
      expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(initialCaptures + 1);
      expect(mockStageSavedLocation).not.toHaveBeenCalled();
      expect(mockAddSavedLocation).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
    }
  });

  it("suppresses the stale-token banner while vault re-unlock is requested", async () => {
    mockGetState.mockRejectedValue(
      Object.assign(new Error("Token validation failed."), { status: 401 }),
    );

    render(<OneLocationAgentPage />);

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    expect(screen.queryByText(/Token validation failed/i)).toBeNull();
  });

  it("opens Manage sharing when more than three shares are present", async () => {
    const baseGrant = locationState().ownerGrants[0]!;
    const baseRecipient = locationState().recipients[0]!;
    mockGetState.mockResolvedValue({
      ...locationState(),
      recipients: Array.from({ length: 4 }, (_, index) => ({
        ...baseRecipient,
        userId: `user_${index + 1}`,
        displayName: `Trusted ${index + 1}`,
        keyId: `key_${index + 1}`,
      })),
      ownerGrants: Array.from({ length: 4 }, (_, index) => ({
        ...baseGrant,
        id: `grant_${index + 1}`,
        recipientUserId: `user_${index + 1}`,
        recipientKeyId: `key_${index + 1}`,
        recipientDisplayName: `Trusted ${index + 1}`,
        expiresAt: "2099-05-20T08:00:00.000Z",
      })),
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(
      await screen.findByRole("heading", { name: "Active shares" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Stop the location share with/ })).toHaveLength(4);
  });

  it("does not render the removed onboarding tour", async () => {
    render(<OneLocationAgentPage />);

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { name: /Show onboarding tour/i }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: /One Location guided tour/i }),
    ).toBeNull();
  });

  it("loads One Location setup without requiring backend phone verification", async () => {
    mockSyncCurrentUser.mockResolvedValueOnce({
      user_id: "user_a",
      display_name: "Test User",
      phone_verified: false,
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockEnsureKey).toHaveBeenCalledWith("user_a"));
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    expect(screen.queryByText("Verify your phone number first")).toBeNull();
  });

  it("opens the optional saved-place modal only after the Now banner is tapped", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    expect(await screen.findByTestId("saved-places-banner")).toBeTruthy();
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    expect(screen.getByRole("switch", { name: "Turn location on" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    expect(await screen.findByTestId("save-location-modal")).toBeTruthy();
    // The open modal correctly hides the underlying hub from accessibility.
    expect(screen.getByRole("switch", { hidden: true })).toHaveAttribute("aria-checked", "true");
    expect(mockAddSavedLocation).not.toHaveBeenCalled();
    expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1);
    expect(mockRequestLocationPermission).not.toHaveBeenCalled();
    expect(screen.queryByTestId("one-location-onboarding")).toBeNull();
  });

  it("persists banner dismissal and explains where to save later", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    const view = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss saved places reminder" }));
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("one_location_places_banner_dismissed_v1:user_a")).toBe("1");
    view.unmount();
    render(<OneLocationAgentPage />);
    expect(await screen.findByRole("heading", { name: "Location" })).toBeTruthy();
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
  });

  it("keeps banner acquisition retryable after a real denial", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    const denied = Object.assign(new Error("Location permission is blocked for this site."), { name: "LocationPermissionDeniedError" });
    mockCaptureCurrentPosition.mockRejectedValueOnce(denied);
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save a place" })).toBeEnabled());
    expect(screen.queryByTestId("save-location-modal")).toBeNull();
    expect(screen.getByTestId("saved-places-banner")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    expect(await screen.findByTestId("save-location-modal")).toBeTruthy();
    expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(2);
  });

  it("cancels a banner acquisition without reopening its modal when the fix arrives late", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    const release = holdNextCapture();
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss saved places reminder" }));
    await act(async () => { release(); await Promise.resolve(); });
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
    expect(screen.queryByTestId("save-location-modal")).toBeNull();
    expect(mockAddSavedLocation).not.toHaveBeenCalled();
  });

  it("does not let a late banner capture reverse a newer Location turn-off", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    const { updateOneLocationControlState } = await import("@/lib/one-location/location-control-state");
    updateOneLocationControlState("user_a", (current) => ({ ...current, paused: false, selfPreviewEnabled: true }));
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await screen.findByRole("button", { name: "Save a place" });
    const release = holdNextCapture();
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("switch", { name: "Turn location off" }));
    await act(async () => { release(); });
    expect(screen.getByRole("switch", { name: "Turn location on" })).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByTestId("save-location-modal")).toBeNull();
    expect(screen.getByRole("button", { name: "Save a place" })).toBeEnabled();
  });

  it("keeps a pending toggle and banner acquisition coherent when capture fails", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    let rejectCapture!: (error: Error) => void;
    const capture = new Promise((_, reject) => { rejectCapture = reject; });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    // Hold only the explicit action under test.
    mockCaptureCurrentPosition.mockReturnValue(capture);
    await screen.findByRole("button", { name: "Save a place" });
    fireEvent.click(screen.getByRole("switch", { name: "Turn location on" }));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(2));
    await act(async () => { rejectCapture(new Error("Device location unavailable")); });
    expect(screen.getByRole("switch", { name: "Turn location on" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("button", { name: "Save a place" })).toBeEnabled();
    expect(screen.queryByTestId("save-location-modal")).toBeNull();
  });

  it("ignores a banner denial after the active account changes", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    const view = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    let rejectCapture!: (error: Error) => void;
    mockCaptureCurrentPosition.mockImplementationOnce(() => new Promise((_, reject) => { rejectCapture = reject; }));
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    await waitFor(() => expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1));
    const priorAuth = mockUseRequireAuth.mock.results.at(-1)!.value;
    window.localStorage.setItem("one_location_onboarding_v2:user_b", "1");
    mockUseRequireAuth.mockReturnValue({ ...priorAuth, userId: "user_b", user: { ...priorAuth.user, uid: "user_b" } });
    view.rerender(<OneLocationAgentPage />);
    await screen.findByRole("button", { name: "Save a place" });
    toast.error.mockClear();
    await act(async () => { rejectCapture(Object.assign(new Error("Location permission was not granted."), { name: "LocationPermissionDeniedError" })); await Promise.resolve(); });
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByTestId("save-location-modal")).toBeNull();
    expect(window.localStorage.getItem("one_location_places_banner_dismissed_v1:user_b")).toBeNull();
  });

  it("saves the banner place securely and turns the Location preview on", async () => {
    mockLoadSavedLocations.mockResolvedValue([]);
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    fireEvent.click(screen.getByRole("button", { name: "Save a place" }));
    expect(await screen.findByTestId("save-location-modal")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm pin" }));
    fireEvent.change(screen.getByLabelText(/House or flat/), { target: { value: "Flat 4B" } });
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    const save = await screen.findByRole("button", { name: "Save location", exact: true });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(mockAddSavedLocation).toHaveBeenCalledWith({
      context: { userId: "user_a", vaultKey: "vault-key", vaultOwnerToken: "vault-token" },
      input: expect.objectContaining({ category: "home", latitude: 28.6139, longitude: 77.209, address: expect.stringContaining("Flat 4B") }),
    }));
    await waitFor(() => expect(screen.queryByTestId("save-location-modal")).toBeNull());
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
    expect(screen.queryByTestId("one-location-onboarding")).toBeNull();
    expect(screen.getByRole("switch", { name: "Turn location off" })).toHaveAttribute("aria-checked", "true");
  });

  it("hides the places reminder for an owner with an existing saved address", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockLoadSavedLocations).toHaveBeenCalledWith({
      userId: "user_a", vaultKey: "vault-key", vaultOwnerToken: "vault-token",
    }));
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
  });

  it("waits for saved-place truth before showing an empty-owner reminder", async () => {
    let finish!: (places: []) => void;
    mockLoadSavedLocations.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
    await act(async () => { finish([]); });
    expect(await screen.findByTestId("saved-places-banner")).toBeTruthy();
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
  });

  it("does not treat a failed saved-place read as an empty address list", async () => {
    mockLoadSavedLocations.mockRejectedValueOnce(new Error("Places unavailable"));
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await act(async () => undefined);
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
  });

  it("discards an empty-place response after the active owner changes", async () => {
    let finish!: (places: []) => void;
    mockLoadSavedLocations.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    const priorAuth = mockUseRequireAuth.mock.results.at(-1)!.value;
    window.localStorage.setItem("one_location_onboarding_v2:user_b", "1");
    mockUseRequireAuth.mockReturnValue({ ...priorAuth, userId: "user_b", user: { ...priorAuth.user, uid: "user_b" } });
    view.rerender(<OneLocationAgentPage />);
    await waitFor(() => expect(mockLoadSavedLocations).toHaveBeenCalledWith({
      userId: "user_b", vaultKey: "vault-key", vaultOwnerToken: "vault-token",
    }));
    await act(async () => { finish([]); });
    expect(screen.queryByTestId("saved-places-banner")).toBeNull();
  });

  it.each(["v1", "v2"])(
    "does not reopen completed %s onboarding when location is blocked",
    async (version) => {
      window.localStorage.setItem(
        `one_location_onboarding_${version}:user_a`,
        "1",
      );
      mockGetPermissionState.mockResolvedValue({
        state: "denied",
        precise: false,
        background: "restricted",
        locationServicesEnabled: true,
      });

      render(<OneLocationAgentPage />);

      expect(
        await screen.findByRole("heading", { name: "Location" }),
      ).toBeTruthy();
      expect(
        screen.queryByRole("heading", {
          level: 1,
          name: "Save your first place",
        }),
      ).toBeNull();
      expect(
        screen.queryByRole("heading", {
          level: 1,
          name: "Save your first place",
        }),
      ).toBeNull();
    },
  );

  it("renders People recommendation metadata without phone-derived labels", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    // Populated People tab: no "Trusted Circle" heading — search + person cards shown.
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    expect(await screen.findByText("Trusted B")).toBeTruthy();
    expect(screen.queryByText(/Request location/)).toBeNull();
    expect(screen.getByText("TB")).toBeTruthy();
    expect(screen.queryByText(/8012|4455|9911/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Now" }));
    expect(screen.queryByRole("button", { name: /Active shares/i })).toBeNull();
    await openSharePersonStep();
    fireEvent.change(screen.getByPlaceholderText("Search people"), {
      target: { value: "advisor" },
    });

    expect(screen.getAllByText("Advisor C").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Connected · Location receiving unavailable").length).toBeGreaterThan(0);
    expect(screen.queryByText(/8012|4455|9911/)).toBeNull();
  });

  it("shows the entry flow before the main-page loader while state refresh is loading", async () => {
    let resolveState: (value: ReturnType<typeof locationState>) => void = () =>
      undefined;
    mockGetState.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveState = resolve;
      }),
    );

    const { container } = render(<OneLocationAgentPage />);

    await waitFor(() => expect(mockRegisterKey).toHaveBeenCalled());
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Save your first place",
      }),
    ).toBeTruthy();
    const onboardingShellClass =
      screen.getByTestId("one-location-onboarding").getAttribute("class") || "";
    expect(onboardingShellClass).toContain("fixed");
    expect(onboardingShellClass).toContain("inset-0");
    // Above the agent bar's elevated z-540, not merely above its resting
    // z-118. The bar raises itself for a pending confirmation or an
    // interactive voice layer, and at 540 it tied with this overlay and won on
    // DOM order -- drawing "Talk to One" across the primary CTA.
    const shellZ = Number(
      /z-\[(\d+)\]/u.exec(onboardingShellClass ?? "")?.[1] ?? "0",
    );
    expect(shellZ).toBeGreaterThan(540);
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBe(0);

    await skipLocationEntryFlow({ expectMain: false });
    // The location page now uses the shared HushhLoader (a pulsing "Loading..."
    // status) instead of the bespoke skeleton, matching every other /one/* page.
    expect(await screen.findByText("Loading location...")).toBeTruthy();
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBe(0);

    resolveState(locationState());

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Share location$/i }),
      ).toBeTruthy(),
    );
  });

  it("keeps cached Location content mounted while an invalidated snapshot revalidates", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const { OneLocationStateResource } =
      await import("@/lib/one-location/one-location-state-resource");
    OneLocationStateResource.write("user_a", locationState());
    mockGetState.mockImplementationOnce(() => new Promise(() => undefined));

    render(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();
    expect(screen.queryByText("Loading location...")).toBeNull();

    act(() => OneLocationStateResource.invalidate("user_a"));

    expect(screen.getByRole("heading", { name: "Location" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Share location$/i })).toBeTruthy();
    expect(screen.queryByText("Loading location...")).toBeNull();
  });

  it("renders public and private invite controls", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    // Populated People tab shows a search bar; invite buttons only appear in the
    // empty state. Invite button assertions are covered by the empty-state test.
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    expect(await screen.findByPlaceholderText(/Search people/i)).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Pending invites" }),
    ).toBeNull();
    // Links tab: with no link live, the tab IS the create form -- heading,
    // duration, and the button that creates. There is no separate screen and
    // no "No active links" placeholder standing in for one; the form is the
    // empty state.
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    const createLinkButton = await screen.findByRole("button", {
      name: /Create link/i,
    });
    expect(createLinkButton).toHaveClass("h-11", "min-h-11", "self-start", "rounded-full");
    const invite = screen.getByRole("button", { name: "Invite", exact: true });
    expect(screen.getByTestId("one-location-links-invite-section")).toContainElement(invite);
    expect(invite.parentElement).not.toBe(createLinkButton.parentElement);
    expect(screen.getByRole("combobox", { name: "Duration" })).toHaveClass("h-11");
    expect(screen.getByText("Public location link")).toBeVisible();
    expect(screen.getByText("Anyone with the link can see your live location until the link ends.")).toBeVisible();
    const createLinkSummaryRow = screen
      .getByText("Public location link")
      .closest('[data-testid="settings-row"]');
    expect(createLinkSummaryRow).toHaveClass("after:hidden");
    expect(createLinkSummaryRow?.parentElement).toHaveAttribute(
      "data-inset-separators",
      "true",
    );
    expect(screen.queryByText("Active links")).toBeNull();
    expect(screen.queryByText("Link stays live for")).toBeNull();
    // The paragraph that used to sit under the heading is gone.
    expect(screen.queryByText(/Links you can send to anyone/i)).toBeNull();
    expect(screen.queryByText("No active links")).toBeNull();
    expect(screen.queryByText("Public link responses")).toBeNull();
    expect(screen.queryByText(/Share a public location link/i)).toBeNull();
    expect(screen.queryByText(/whatsapp/i)).toBeNull();
  });

  it("keeps location activity hidden in the compact mobile flow", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    expect(
      screen.queryByRole("heading", { name: "Location activity" }),
    ).toBeNull();
    expect(screen.queryByText("Activity history")).toBeNull();
    expect(screen.queryByText(/8012|4455|9911/)).toBeNull();
  });

  /**
   * Recipient-side polling. The page reads every visible received share on an
   * interval so a shared dot moves in near real time. These cover the states
   * that used to make that loop misbehave: a live share with nothing published
   * yet (which the backend reported as 404 on every single tick), a share that
   * keeps failing, and a read that never settles.
   */
  describe("received-share polling", () => {
    const waitingGrant = {
      id: "grant_waiting",
      ownerUserId: "user_a",
      recipientUserId: "user_b",
      ownerDisplayName: "Trusted A",
      recipientKeyId: "key_b",
      status: "active",
      consentScope: "cap.location.live.view",
      capabilityScopes: ["cap.location.live.view"],
      durationHours: 1,
      expiresAt: "2099-05-20T08:00:00.000Z",
      latestEnvelopeId: null,
    };

    const renderAsRecipient = async () => {
      mockUseRequireAuth.mockReturnValue({
        loading: false,
        isAuthenticated: true,
        userId: "user_b",
        user: { uid: "user_b" },
      });
      window.localStorage.setItem(
        "one_location_opened_grants_v1:user_b",
        JSON.stringify(["grant_waiting"]),
      );
      window.localStorage.setItem("one_location_onboarding_v2:user_b", "1");
      mockGetState.mockResolvedValue({
        ...locationState(),
        ownerGrants: [],
        receivedGrants: [waitingGrant],
      });

      render(<OneLocationAgentPage />);
      expect(
        await screen.findByRole("heading", { name: "Location" }),
      ).toBeTruthy();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());
      fireEvent.click(
        screen.getByRole("button", { name: /Sharing with you/i }),
      );
      await waitFor(() => expect(mockViewEnvelope).toHaveBeenCalled());
    };

    it("treats a null envelope as a normal state, not a failure", async () => {
      // The backend answers 200 with a null envelope (allow_empty) rather than
      // 404 LOCATION_ENVELOPE_MISSING. Nothing failed, so nothing may be handed
      // to the crypto layer and nothing may be shouted at the user.
      mockViewEnvelope.mockResolvedValue({
        grant: waitingGrant,
        envelope: null,
        status: "awaiting_first_publish",
      });

      await renderAsRecipient();

      expect(mockDecryptLocationEnvelope).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "View shared location from Trusted A", exact: true }));
      await waitFor(() => expect(toast.message).toHaveBeenCalledWith(
        "Waiting for a live location update.",
        { classNames: { title: "!line-clamp-1" } },
      ));
    });

    it("paces a legacy 404 as waiting, not as a failure", async () => {
      // During a rollout the webapp can reach a Python service that predates
      // allow_empty and still answers 404. That must map to the slow waiting
      // cadence (30s), NOT the error backoff (10s after one failure) — the
      // difference proves the legacy branch is still classified correctly.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      // Verbatim message from the pre-allow_empty backend. `apiErrorCode`
      // only reads a real ApiError, so a legacy 404 surfaced through any
      // other error shape is classified by this string — which is exactly the
      // fallback path this test needs to hold.
      mockViewEnvelope.mockRejectedValue(
        new Error(
          "The owner has not published an encrypted location envelope yet.",
        ),
      );

      await renderAsRecipient();
      const afterFirstRead = mockViewEnvelope.mock.calls.length;

      // An error-classified grant would have retried by now; a waiting one
      // must not.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(mockViewEnvelope).toHaveBeenCalledTimes(afterFirstRead);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("drops a waiting share off the live cadence instead of asking every tick", async () => {
      // The bug this fixes: 5s polling for an answer only the owner can change,
      // which produced a request (and a console line) every tick, forever.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      mockViewEnvelope.mockResolvedValue({
        grant: waitingGrant,
        envelope: null,
        status: "awaiting_first_publish",
      });

      await renderAsRecipient();
      const afterFirstRead = mockViewEnvelope.mock.calls.length;

      // Four live ticks pass. A waiting share must not be re-read on any of
      // them; it is parked on the 30s heartbeat.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(mockViewEnvelope).toHaveBeenCalledTimes(afterFirstRead);

      // Past the slow heartbeat it is asked exactly once more.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(mockViewEnvelope.mock.calls.length).toBe(afterFirstRead + 1);
    });

    it("backs a repeatedly failing share off exponentially", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      mockViewEnvelope.mockRejectedValue(new Error("backend unavailable"));

      await renderAsRecipient();
      const afterFirstRead = mockViewEnvelope.mock.calls.length;

      // First failure parks the grant for 10s (5s * 2^1), so the 5s tick in
      // between is skipped rather than retried at full rate.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(mockViewEnvelope).toHaveBeenCalledTimes(afterFirstRead);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(mockViewEnvelope.mock.calls.length).toBe(afterFirstRead + 1);

      // Second failure doubles again to 20s: 12s of ticks buys no retry.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(mockViewEnvelope.mock.calls.length).toBe(afterFirstRead + 1);
    });

    it("returns a recovered share to the live cadence", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      mockViewEnvelope.mockRejectedValueOnce(new Error("transient"));
      mockViewEnvelope.mockResolvedValue({
        grant: waitingGrant,
        envelope: {
          recipientKeyId: "key_b",
          algorithm: "ECDH-P256-AES256-GCM",
          ciphertext: "ciphertext",
          iv: "iv",
          senderEphemeralPublicKeyJwk: {
            kty: "EC",
            crv: "P-256",
            x: "x",
            y: "y",
          },
          capturedAt: "2099-01-01T00:00:00.000Z",
          sourcePlatform: "web",
        },
        status: "published",
      });

      await renderAsRecipient();

      // Clear the one failure's backoff, then confirm the share is read on
      // consecutive live ticks again — backoff must not be sticky.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });
      const afterRecovery = mockViewEnvelope.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_500);
      });
      expect(mockViewEnvelope.mock.calls.length).toBeGreaterThan(
        afterRecovery,
      );
    });

    it("recovers polling after a read that never settles", async () => {
      // Without the watchdog the in-flight guard latches forever and live
      // tracking dies silently for the rest of the session.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        mockViewEnvelope.mockImplementation(() => new Promise(() => {}));

        await renderAsRecipient();
        const wedged = mockViewEnvelope.mock.calls.length;

        // Ticks during the watchdog window are correctly suppressed.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(mockViewEnvelope).toHaveBeenCalledTimes(wedged);

        // Past the watchdog the guard is released and polling resumes.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(mockViewEnvelope.mock.calls.length).toBeGreaterThan(wedged);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it.each(["active", "revoked", "expired"])(
    "opens a warm SMS notification on its first commit without a hub flash (%s)",
    async (status) => {
      window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
      const snapshot = {
        ...locationState(),
        receivedGrants: [{
          id: "grant_sms", ownerUserId: "user_b", recipientUserId: "user_a",
          ownerDisplayName: "Trusted B", recipientKeyId: "key_a", status,
          consentScope: "cap.location.live.view", capabilityScopes: ["cap.location.live.view"],
          durationHours: 1, expiresAt: "2099-01-01T00:00:00.000Z",
        }],
      };
      const { OneLocationStateResource } = await import("@/lib/one-location/one-location-state-resource");
      OneLocationStateResource.write("user_a", snapshot);
      mockGetState.mockImplementationOnce(() => new Promise(() => undefined));
      mockViewEnvelope.mockImplementationOnce(() => new Promise(() => undefined));
      const query = new URL(buildOneLocationNotificationHref("grant_sms"), "https://app.test").searchParams;
      mockUseSearchParams.mockReturnValue(query);
      const firstCommit = vi.fn();
      function FirstCommitProbe() {
        useLayoutEffect(() => {
          firstCommit(screen.queryByRole("heading", { name: "Shared with me" }) !== null,
            screen.queryByRole("heading", { name: "Location" }) !== null);
        }, []);
        return null;
      }
      const view = render(<><OneLocationAgentPage /><FirstCommitProbe /></>);
      expect(firstCommit).toHaveBeenCalledWith(true, false);
      // The destination must stay visible while Next's query replacement is delayed.
      expect(screen.getByRole("heading", { name: "Shared with me" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Location" })).toBeNull();
      if (status === "active") {
        expect(mockViewEnvelope).toHaveBeenCalledWith(expect.objectContaining({ grantId: "grant_sms" }));
      } else {
        expect(mockViewEnvelope).not.toHaveBeenCalled();
      }

      const canonical = new URLSearchParams(query);
      canonical.delete("section");
      canonical.set("action", "shared-with-me");
      mockUseSearchParams.mockReturnValue(canonical);
      view.rerender(<OneLocationAgentPage />);
      mockRouterReplace.mockClear();
      const ask = new URLSearchParams(canonical);
      ask.set("action", "ask");
      mockUseSearchParams.mockReturnValue(ask);
      view.rerender(<OneLocationAgentPage />);
      expect(screen.getByRole("heading", { name: "Ask for location" })).toBeTruthy();
      expect(mockRouterReplace).not.toHaveBeenCalled();

      // Back may retain the grant id; an explicit hub view must still close the detail.
      mockUseSearchParams.mockReturnValue(new URLSearchParams("view=now&grantId=grant_sms"));
      view.rerender(<OneLocationAgentPage />);
      expect(screen.getByRole("heading", { name: "Location" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Shared with me" })).toBeNull();
      expect(mockRouterReplace).not.toHaveBeenCalled();
    },
  );

  it("opens an SMS deep link while the Location hub is already mounted", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    const { OneLocationStateResource } = await import("@/lib/one-location/one-location-state-resource");
    OneLocationStateResource.write("user_a", locationState());
    mockGetState.mockImplementationOnce(() => new Promise(() => undefined));
    mockUseSearchParams.mockReturnValue(new URLSearchParams("view=now"));
    const view = render(<OneLocationAgentPage />);
    expect(screen.getByRole("heading", { name: "Location" })).toBeTruthy();
    const incoming = new URL(buildOneLocationNotificationHref("grant_incoming"), "https://app.test");
    mockUseSearchParams.mockReturnValue(incoming.searchParams);
    view.rerender(<OneLocationAgentPage />);
    // Leave the query at its original notification URL; rendering cannot wait on replace.
    expect(screen.getByRole("heading", { name: "Shared with me" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Location" })).toBeNull();
  });

  it.each(["active", "revoked", "expired"])(
    "lands the existing shared workspace on Shared with me with current status=%s",
    async (status) => {
      const active = status === "active";
      const grant = {
        id: "grant_feed",
        ownerUserId: "user_b",
        recipientUserId: "user_a",
        ownerDisplayName: "Trusted B",
        recipientKeyId: "key_a",
        status,
        consentScope: "cap.location.live.view",
        capabilityScopes: ["cap.location.live.view"],
        durationHours: 1,
        expiresAt: "2099-01-01T00:00:00.000Z",
      };
      window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
      mockViewEnvelope.mockResolvedValue({
        grant: {},
        envelope: null,
        status: "waiting",
      });
      mockGetState.mockResolvedValue({
        ...locationState(),
        ownerGrants: [],
        receivedGrants:
          status === "expired"
            ? [grant]
            : [
                grant,
                {
                  ...grant,
                  id: "grant_other_sender",
                  ownerUserId: "user_d",
                  ownerDisplayName: "Investor D",
                  status: "active",
                },
              ],
      });
      // Exercise the existing shared workspace directly. A Feed receipt without
      // a verified grant now opens its own history instead of this generic route.
      const href = "/one/location?section=shared";
      mockUseSearchParams.mockReturnValue(
        new URL(href, "https://app.test").searchParams,
      );
      const view = render(<OneLocationAgentPage />);
      await waitFor(() =>
        expect(mockRouterReplace).toHaveBeenCalledWith(
          "/one/location?action=shared-with-me",
          { scroll: false },
        ),
      );

      // Apply the real normalization with a fresh query object, as Next does.
      // This proves the intent settles and can be left, not just that replace ran.
      mockUseSearchParams.mockReturnValue(
        new URLSearchParams("action=shared-with-me"),
      );
      mockRouterReplace.mockClear();
      view.rerender(<OneLocationAgentPage />);
      expect(
        await screen.findByRole("heading", { name: "Shared with me" }),
      ).toBeTruthy();
      if (status !== "expired") {
        expect(
          await screen.findByRole("button", {
            name: "View shared location from Investor D",
          }),
        ).toBeTruthy();
      } else {
        expect(
          screen.queryByRole("button", { name: /View shared location from/ }),
        ).toBeNull();
        expect(mockViewEnvelope).not.toHaveBeenCalled();
      }
      expect(screen.queryByTitle("Live location map preview")).toBeNull();
      expect(mockRouterReplace).not.toHaveBeenCalled();

      if (active) {
        mockViewEnvelope.mockResolvedValue({
          grant,
          envelope: {
            recipientKeyId: "key_a",
            algorithm: "ECDH-P256-AES256-GCM",
            ciphertext: "ciphertext",
            iv: "iv",
            senderEphemeralPublicKeyJwk: {
              kty: "EC",
              crv: "P-256",
              x: "x",
              y: "y",
            },
            capturedAt: "2026-09-06T00:00:00.000Z",
            sourcePlatform: "web",
          },
          status: "published",
        });
        fireEvent.click(
          screen.getByRole("button", {
            name: "View shared location from Trusted B",
          }),
        );
        expect(
          await screen.findByTitle("Live location map preview"),
        ).toBeTruthy();
        expect(mockViewEnvelope).toHaveBeenCalledWith(
          expect.objectContaining({ grantId: "grant_feed" }),
        );
      } else {
        expect(
          screen.queryByRole("button", {
            name: "View shared location from Trusted B",
          }),
        ).toBeNull();
        expect(mockViewEnvelope).not.toHaveBeenCalledWith(
          expect.objectContaining({ grantId: "grant_feed" }),
        );
      }

      mockUseSearchParams.mockReturnValue(new URLSearchParams("view=now"));
      view.rerender(<OneLocationAgentPage />);
      expect(
        await screen.findByRole("heading", { name: "Location" }),
      ).toBeTruthy();
      expect(
        screen.queryByRole("heading", { name: "Shared with me" }),
      ).toBeNull();
      expect(mockRouterReplace).not.toHaveBeenCalled();
    },
  );

  it("keeps Ask for location open when it is launched from Shared with me", async () => {
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    window.history.replaceState(
      window.history.state,
      "",
      "/one/location?action=shared-with-me",
    );
    mockUseSearchParams.mockReturnValue(
      new URLSearchParams("action=shared-with-me"),
    );
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [],
    });

    const view = render(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "Shared with me" }),
    ).toBeTruthy();
    mockRouterPush.mockClear();

    fireEvent.click(
      screen.getByRole("button", { name: "Ask for location" }),
    );

    expect(
      await screen.findByRole("heading", { name: "Ask for location" }),
    ).toBeTruthy();
    expect(window.location.search).toBe("?action=ask");
    expect(mockRouterPush).not.toHaveBeenCalled();

    // Apply the browser's new query snapshot, as Next does after a native
    // history write. The URL-sync effect must agree with the focused flow and
    // must not restore the previous Shared-with-me action a moment later.
    mockUseSearchParams.mockReturnValue(
      new URLSearchParams(window.location.search),
    );
    view.rerender(<OneLocationAgentPage />);

    expect(
      await screen.findByRole("heading", { name: "Ask for location" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Shared with me" }),
    ).toBeNull();
  });

  it("keeps only the refresh action below a stale shared map", async () => {
    const liveMap = vi.spyOn(liveMapModule, "LiveMap");
    const staleGrant = {
      id: "grant_stale",
      ownerUserId: "user_a",
      recipientUserId: "user_b",
      ownerDisplayName: "Trusted A",
      ownerPhotoUrl: "https://example.test/trusted-a.jpg",
      recipientKeyId: "key_b",
      status: "active",
      consentScope: "cap.location.live.view",
      capabilityScopes: ["cap.location.live.view"],
      durationHours: 1,
      expiresAt: "2099-05-20T08:00:00.000Z",
    };
    mockUseRequireAuth.mockReturnValue({
      loading: false,
      isAuthenticated: true,
      userId: "user_b",
      user: { uid: "user_b" },
    });
    window.localStorage.setItem(
      "one_location_opened_grants_v1:user_b",
      JSON.stringify(["grant_stale"]),
    );
    window.localStorage.setItem("one_location_onboarding_v2:user_b", "1");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [staleGrant],
    });
    mockViewEnvelope.mockResolvedValueOnce({
      grant: staleGrant,
      envelope: {
        recipientKeyId: "key_b",
        algorithm: "ECDH-P256-AES256-GCM",
        ciphertext: "ciphertext",
        iv: "iv",
        senderEphemeralPublicKeyJwk: {
          kty: "EC",
          crv: "P-256",
          x: "x",
          y: "y",
        },
        capturedAt: "2000-01-01T00:00:00.000Z",
        sourcePlatform: "web",
      },
    });
    mockDecryptLocationEnvelope.mockResolvedValueOnce({
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 18,
      capturedAt: "2000-01-01T00:00:00.000Z",
      sourcePlatform: "web",
    });

    render(<OneLocationAgentPage />);
    expect(
      await screen.findByRole("heading", { name: "Location" }),
    ).toBeTruthy();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /Sharing with you/i }));
    expect(
      screen.getByRole("heading", { name: "Shared with me" }),
    ).toBeTruthy();
    await waitFor(() => expect(mockViewEnvelope).toHaveBeenCalled());
    const refresh = await screen.findByRole("button", { name: "Ask to refresh" });
    expect(screen.queryByText("Location may be stale.")).toBeNull();
    const refreshRow = screen.getByTestId("one-location-map-refresh-action");
    expect(refreshRow).toHaveTextContent(/^Ask to refresh$/);
    expect(refreshRow).not.toHaveAttribute("role", "status");
    expect(refresh.querySelector("svg")).not.toBeNull();

    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText(/^Access until /)).toBeTruthy();
    expect(screen.queryByText(/^Live$/)).toBeNull();
    expect(screen.queryByText(/^Live until /)).toBeNull();

    const mapPreview = screen.getByTitle("Live location map preview");
    expect(liveMap.mock.calls.map(([props]) => props)).toContainEqual(
      expect.objectContaining({ avatarUrl: staleGrant.ownerPhotoUrl, displayName: staleGrant.ownerDisplayName }),
    );
    liveMap.mockRestore();
    expect(mapPreview.getAttribute("data-map-query")).toBe(
      "28.613900,77.209000",
    );
    expect(mapPreview.parentElement).toHaveClass(
      "h-[clamp(208px,56vw,304px)]",
      "sm:h-[clamp(240px,32vw,360px)]",
    );
    expect(screen.queryAllByText(/Paused · last seen/)).toHaveLength(1);
    let finishRefresh!: () => void;
    mockRequestAccess.mockImplementationOnce(() => new Promise<void>(resolve => { finishRefresh = resolve; }));
    fireEvent.click(refresh);
    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledWith(expect.objectContaining({
      vaultOwnerToken: "vault-token", ownerUserId: "user_a",
    })));
    expect(refresh).toBeDisabled();
    expect(refresh.querySelector("svg")).toHaveClass("animate-spin");
    await act(async () => { finishRefresh(); });
    await waitFor(() => expect(refresh).not.toBeDisabled());
    expect(screen.queryByText(/^Updated /)).toBeNull();
    expect(screen.queryByText(/Accuracy \+\/- 18 m/)).toBeNull();
    expect(screen.queryByText("Web")).toBeNull();
    expect(screen.queryByText("Lat")).toBeNull();
    expect(screen.queryByText("Lng")).toBeNull();

    expect(
      screen.queryByRole("link", {
        name: "Open Google Maps directions to shared live location",
      }),
    ).toBeNull();

    const openMapLink = screen.getByRole("link", {
      name: "Open shared location in Google Maps",
    });
    expect(openMapLink.getAttribute("target")).toBe("_blank");
    expect(openMapLink.getAttribute("rel")).toBe("noopener noreferrer");
    expect(openMapLink.getAttribute("href")).toContain(
      "https://www.google.com/maps/search/?api=1&query=28.613900%2C77.209000",
    );

    const viewCallsBeforeCollapse = mockViewEnvelope.mock.calls.length;
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();

    const collapseButton = screen.getByRole("button", {
      name: "Collapse shared location from Trusted A",
    });
    const recenterButton = screen.getByRole("button", {
      name: "Recenter map on Trusted A's location",
    });
    fireEvent.click(recenterButton);
    expect(screen.getByTitle("Live location map preview")).not.toBe(mapPreview);
    expect(mockViewEnvelope).toHaveBeenCalledTimes(viewCallsBeforeCollapse);
    expect(collapseButton.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(collapseButton);

    expect(screen.queryByTitle("Live location map preview")).toBeNull();
    expect(screen.getByText("Trusted A")).toBeTruthy();
    const expandButton = screen.getByRole("button", {
      name: "View shared location from Trusted A",
    });
    expect(expandButton.getAttribute("aria-expanded")).toBe("false");
    expect(
      window.localStorage.getItem("one_location_unwatched_grants_v1:user_b"),
    ).toBeNull();

    fireEvent.click(expandButton);
    expect(await screen.findByTitle("Live location map preview")).toBeTruthy();
    expect(mockViewEnvelope).toHaveBeenCalledTimes(viewCallsBeforeCollapse);

    // Inline navigation CTAs are omitted from received-share previews. The
    // single "Open map" action remains the deliberate provider handoff.
    expect(
      screen.queryByRole("link", {
        name: "Start Google Maps navigation to shared live location",
      }),
    ).toBeNull();

    // A received share must be removable by the recipient, not just the
    // owner: revoke is symmetric on the backend, but until now no control in
    // "Shared with me" ever called it, so the only way off this list was
    // waiting for expiry or asking the owner to stop it themselves.
    const removeButton = screen.getByRole("button", {
      name: "Remove Trusted A from Shared with me",
    });
    fireEvent.click(removeButton);
    await waitFor(() =>
      expect(mockRevokeGrant).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        grantId: "grant_stale",
      }),
    );
  });

  it("tracks public location link creation without analytics identity payloads", async () => {
    const longPublicUrl =
      "https://uat.one.hushh.ai/one/location/view/aQluqHFAdgETh91oLTmG6o7v8A6TAB7PmZjrOJwPcIA";
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    mockCreatePublicInvite.mockResolvedValueOnce({
      publicUrl: longPublicUrl,
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openTemporaryLinkFlow();
    fireEvent.click(screen.getByRole("button", { name: /^Create link$/i }));

    const review = await screen.findByRole("alertdialog");
    expect(review).toHaveTextContent(/Anyone with the link can see your live location for 60 minutes/);
    expect(mockCreatePublicInvite).not.toHaveBeenCalled();
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", {name:"Share for 60 minutes"}));

    await waitFor(() =>
      expect(mockCreatePublicInvite).toHaveBeenCalledTimes(1),
    );
    expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1);
    expect(mockCreatePublicInvite).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      durationHours: 1,
      locationSnapshot: expect.objectContaining({
        latitude: 28.6139,
        longitude: 77.209,
      }),
    });
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_public_link_created",
      expect.objectContaining({
        route_id: "one_location",
        result: "success",
        duration_bucket: "1h",
        copied_to_clipboard: false,
        active_invite_count: 1,
      }),
    );
    const liveUrlLink = screen.getByTestId("one-location-links-live-url");
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(liveUrlLink).toHaveAttribute("href", longPublicUrl);
    expect(liveUrlLink).toHaveTextContent(
      "https://uat.one.hushh.ai/one/location/view/aQluqHFAdg..",
    );
    // The result replaces the form in place, on the same tab -- no third
    // screen, and no "Done" to dismiss back to where you already are.
    expect(await screen.findByText("Public location link")).toBeTruthy();
    expect(
      screen.getByText(
        "Anyone with this link can see your live location until it ends.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Share$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy link/i })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Revoking|Revoke link/i }),
    ).toBeTruthy();
    // And no way to make a second while this one is live.
    expect(screen.queryByRole("button", { name: /^Create link$/i })).toBeNull();
    expect(screen.queryByText("Duration")).toBeNull();
    expect(JSON.stringify(mockTrackEvent.mock.calls)).not.toMatch(
      /8012|9911|latitude|longitude|28\.6139|77\.209/u,
    );
  });

  it("creates one encrypted share without exposing phone-derived labels", async () => {
    LocationAccountSettingsResource.write("user_a", normalizeLocationAccountSettings({ sharing_state: "unset" }));
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openShareConfirmStep();
    expect(mockUpdateLocationAccountSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Start sharing/i }));

    await waitFor(() => expect(mockCreateGrant).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockUpdateLocationAccountSettings).toHaveBeenCalledWith(
      "vault-token", expect.objectContaining({ sharingState: "on" }),
    ));
    expect(mockCreateGrant).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      recipientUserId: "user_b",
      recipientKeyId: "key_b",
      durationHours: 0.25,
      durationMode: "timed",
      reason: undefined,
      shareKind: "share",
      sourceCircleId: undefined,
    });
    expect(mockCaptureCurrentPosition).toHaveBeenCalled();
    expect(mockEncryptLocationForRecipient).toHaveBeenCalledWith(
      expect.objectContaining({
        point: expect.objectContaining({
          latitude: 28.6139,
          longitude: 77.209,
        }),
        recipientKeyId: "key_b",
      }),
    );
    expect(mockStoreEnvelope).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      grantId: "grant_new",
      envelope: expect.objectContaining({
        ciphertext: "ciphertext",
        recipientKeyId: "key_b",
      }),
    });
    expect(screen.queryByText(/8012|9911/)).toBeNull();
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_share_review_opened",
      expect.objectContaining({
        route_id: "one_location",
        result: "success",
        selected_count: 1,
        duration_bucket: "15m",
      }),
      expect.any(Object),
    );
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_share_confirmed",
      expect.objectContaining({
        route_id: "one_location",
        result: "success",
        selected_count: 1,
        success_count: 1,
        failure_count: 0,
      }),
    );
    // After a successful share the flow closes and returns to the main hub.
    await waitFor(() =>
      expect(screen.getByTestId("one-location-now-actions")).toBeTruthy(),
    );
    expect(
      screen.queryByRole("heading", { name: "Ready to share?" }),
    ).toBeNull();
  });

  it("keeps a failed share error in the review flow instead of covering its header", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    mockCreateGrant.mockRejectedValueOnce(
      new Error(
        "Ask them to open One Location and unlock once, then try again.",
      ),
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openShareConfirmStep();
    vi.mocked(toast.error).mockClear();

    fireEvent.click(screen.getByRole("button", { name: /Start sharing/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Sharing didn’t start");
    expect(alert).toHaveTextContent(
      "Ask them to open One Location and unlock once, then try again.",
    );
    expect(
      screen.getByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("retries transient foreground publish failures and tracks backoff metadata", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    mockStoreEnvelope
      .mockRejectedValueOnce(
        Object.assign(new Error("One API unavailable"), { status: 503 }),
      )
      .mockResolvedValueOnce({});

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openShareConfirmStep();
    fireEvent.click(screen.getByRole("button", { name: /Start sharing/i }));

    await waitFor(() => expect(mockStoreEnvelope).toHaveBeenCalledTimes(2));
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_foreground_retry",
      expect.objectContaining({
        route_id: "one_location",
        operation: "publish",
        trigger: "manual",
        result: "expected_error",
        attempt_count: 1,
        retry_count: 1,
        backoff_bucket: "lt_500ms",
        error_class: "one_api_unavailable",
      }),
    );
    const retryCall = mockTrackEvent.mock.calls.find(
      ([eventName]) => eventName === "one_location_foreground_retry",
    );
    expect(JSON.stringify(retryCall)).not.toMatch(
      /8012|9911|latitude|longitude|28\.6139|77\.209|ciphertext|grant_new/u,
    );
  });

  it("keeps publishing to the other recipients when one of them fails", async () => {
    // "Share with several people doesn't work": the live publisher used to hold
    // one try/catch OUTSIDE its loop, so the first recipient that threw aborted
    // the whole tick. Grant order is stable, so the SAME recipient threw every
    // tick and everyone after them in the list was starved permanently — the
    // first person's dot kept moving, nobody else ever updated again.
    const base = locationState().ownerGrants[0]!;
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [
        {
          ...base,
          id: "grant_b",
          recipientUserId: "user_b",
          recipientKeyId: "key_b",
        },
        {
          ...base,
          id: "grant_d",
          recipientUserId: "user_d",
          recipientDisplayName: "Investor D",
          recipientKeyId: "key_d",
        },
      ],
    });
    mockEncryptLocationForRecipient.mockImplementation(
      async ({ recipientKeyId }: { recipientKeyId: string }) => ({
        recipientKeyId,
        ciphertext: "cipher",
        iv: "iv",
        ephemeralPublicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
      }),
    );
    // The first recipient in the list is the one that fails.
    mockStoreEnvelope.mockImplementation(
      async ({ envelope }: { envelope: { recipientKeyId: string } }) => {
        if (envelope.recipientKeyId === "key_b") {
          throw new Error("LOCATION_ENVELOPE_KEY_MISMATCH");
        }
        return {};
      },
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => {
      const publishedKeyIds = mockStoreEnvelope.mock.calls.map(
        (call) => call[0]?.envelope?.recipientKeyId,
      );
      // The second recipient must still be reached despite the first throwing.
      expect(publishedKeyIds).toContain("key_d");
    });
  });

  it("shares one GPS capture through separate encrypted grants for multiple selected recipients", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    mockCreateGrant.mockImplementation(
      async ({
        recipientUserId,
        recipientKeyId,
        durationHours,
      }: {
        recipientUserId: string;
        recipientKeyId: string;
        durationHours: number;
      }) => ({
        id: `grant_${recipientUserId}`,
        ownerUserId: "user_a",
        recipientUserId,
        recipientDisplayName:
          recipientUserId === "user_d" ? "Investor D" : "Trusted B",
        recipientKeyId,
        status: "active",
        consentScope: "cap.location.live.view",
        capabilityScopes: ["cap.location.live.view"],
        durationHours,
        expiresAt: "2026-05-20T08:30:00.000Z",
      }),
    );
    mockEncryptLocationForRecipient.mockImplementation(
      async ({ point, recipientKeyId }) => ({
        recipientKeyId,
        ciphertext: `ciphertext-${recipientKeyId}`,
        iv: `iv-${recipientKeyId}`,
        senderEphemeralPublicKeyJwk: {
          kty: "EC",
          crv: "P-256",
          x: "x",
          y: "y",
        },
        capturedAt: point.capturedAt,
        sourcePlatform: point.sourcePlatform,
      }),
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();
    // No recipient is auto-selected anymore — select Trusted B explicitly first
    // so the multi-select ordering remains ["user_b", "user_d"].
    fireEvent.click(
      screen.getByRole("button", {
        name: /Select Trusted B for private sharing/i,
      }),
    );
    expect(
      await screen.findByRole("button", {
        name: /Deselect Trusted B for private sharing/i,
      }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Select Investor D for private sharing/i,
      }),
    );
    expect(
      await screen.findByRole("button", {
        name: /Deselect Investor D for private sharing/i,
      }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(
      await screen.findByRole("heading", { name: "Ready to share?" }),
    ).toBeTruthy();
    const people = screen.getByRole("list", {
      name: "People who can see your location",
    });
    expect(within(people).getByText("Trusted B")).toBeTruthy();
    expect(within(people).getByText("Investor D")).toBeTruthy();
    expect(
      screen.queryByText("Access ends automatically after expiry"),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Start sharing/i }));

    await waitFor(() => expect(mockCreateGrant).toHaveBeenCalledTimes(2));
    expect(mockCaptureCurrentPosition).toHaveBeenCalledTimes(1);
    expect(
      mockCreateGrant.mock.calls.map(([payload]) => payload.recipientUserId),
    ).toEqual(["user_b", "user_d"]);
    expect(
      mockCreateGrant.mock.calls.map(([payload]) => payload.durationHours),
    ).toEqual([0.25, 0.25]);
    expect(
      mockEncryptLocationForRecipient.mock.calls.map(
        ([payload]) => payload.recipientKeyId,
      ),
    ).toEqual(["key_b", "key_d"]);
    expect(mockEncryptLocationForRecipient.mock.calls[0][0].point).toBe(
      mockEncryptLocationForRecipient.mock.calls[1][0].point,
    );
    expect(mockStoreEnvelope).toHaveBeenCalledTimes(2);
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_recommendation_selected",
      expect.objectContaining({
        route_id: "one_location",
        action: "share",
        selection_surface: "section_list",
        selected_count: 2,
      }),
      expect.any(Object),
    );
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_share_confirmed",
      expect.objectContaining({
        route_id: "one_location",
        result: "success",
        selected_count: 2,
        success_count: 2,
        failure_count: 0,
      }),
    );
  });

  it("stops private sharing when a selected recipient still needs setup", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openSharePersonStep();
    expect(screen.getByText("Advisor C")).toBeTruthy();
    expect(screen.getByText("Connected · Location receiving unavailable")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Select Advisor C/i }),
    ).toBeNull();
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  // Lives here, with the other Request-flow tests, and not up beside the share
  // tests where it was first written. It used to be the earliest test in the
  // file to mount the duration WHEEL, and Embla measures asynchronously;
  // opening the Ask flow hundreds of tests earlier leaked that work into the
  // onboarding permission test, which then failed about one run in two. Ask no
  // longer mounts a wheel at all (see the ladder test below), but the placement
  // stays: the flake was about where the Ask flow opens, not only about Embla.
  it("never offers an open-ended duration when asking someone else", async () => {
    // Reported from UAT: "request location mein bhi 'Until I stop' hain. main
    // dusron se req karungi, and duration 'until i stop' meaningful rahega??"
    // Asking to watch someone until *I* stop is not a thing you can ask for:
    // it is location, so only they can stop it, and the request lane has
    // no open-ended mode server-side at all.
    //
    // The prop that removes it (`allowUntilStop={false}`) landed with the
    // duration-ladder change and had no test of its own, on either half — so
    // the screen was one prop deletion away from offering it again, and the
    // value it emits is a non-numeric sentinel this lane later runs Number()
    // over. That would post NaN to a `gt=0` field.
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();

    expect(screen.queryByRole("button", { name: "Until I stop" })).toBeNull();
    expect(screen.queryByText("Until you stop")).toBeNull();
    // The timed control itself is still there — this removes one option, not
    // the ability to say how long.
    expect(screen.getByRole("button", { name: "15 min" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Custom" })).toBeTruthy();
  });

  it("asks for a duration with the same control the Share screen uses", async () => {
    // Reported from UAT: "share location mein jaise time ka div aayega, request
    // mein bhi same aana chahiye". Ask put a two-column scroll wheel in a
    // settings-row trailing slot — a 260px control pinned to the right edge of
    // a row, which is why it overlapped the row it sat in and looked nothing
    // like the screen people reach it from. Share had already moved to the
    // preset ladder; Ask had not.
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();

    // Request uses the same compact ladder pattern as Share, but it cannot ask
    // for open-ended access to someone else's location.
    for (const label of ["15 min", "1 hour", "Custom"]) {
      expect(
        screen.getByRole("button", { name: label }),
        `Ask is missing the "${label}" rung`,
      ).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: "Until I stop" })).toBeNull();
    // And no wheel: the spinbuttons only exist inside the wheel, and mounting
    // one here is what the report was about.
    expect(screen.queryByRole("spinbutton", { name: "Hours" })).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: "Minutes" })).toBeNull();
    const navigateBack = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Reason" }));
    expect(screen.getByRole("radiogroup", { name: "Reason" })).toBeTruthy();
    act(() => { navigateTopShellBack({ pathname: ROUTES.ONE_LOCATION, searchParams: new URLSearchParams("action=ask"), navigate: navigateBack }); });
    expect(screen.queryByRole("radiogroup", { name: "Reason" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reason" })).toHaveFocus();
    expect(screen.getByRole("heading", { name: "How long should they share?" })).toBeTruthy();
    expect(navigateBack).not.toHaveBeenCalled();
    act(() => { navigateTopShellBack({ pathname: ROUTES.ONE_LOCATION, searchParams: new URLSearchParams("action=ask"), navigate: navigateBack }); });
    expect(await screen.findByRole("heading", { name: "Ask for location" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "How long should they share?" })).toBeNull();
    expect(navigateBack).not.toHaveBeenCalled();
  }, 10_000);

  it("offers four durations when asking, and reaches the rest through Custom", async () => {
    // Reported: the ask ladder carried five rungs plus Custom. Six cells is
    // three rows of a card that also holds four Reason chips, a recipient rail
    // and two stacked actions, so the duration question alone was half the
    // screen. The three that stay are the ones an ask is made in -- "where are
    // you now", the default hour, and an afternoon.
    //
    // Asserted as an exact ordered list, not as "these are present": a rung
    // creeping back is the whole thing this guards, and `getByRole` would not
    // notice.
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();

    const ladder = screen.getByRole("group", { name: "How long" });
    expect(
      within(ladder)
        .getAllByRole("button")
        .map((cell) => cell.textContent?.trim()),
    ).toEqual(["15 min", "1 hour", "2 hours", "Custom"]);

    // Removed from the face of the ladder, not from the lane.
    expect(
      within(ladder).queryByRole("button", { name: "4 hours" }),
    ).toBeNull();
    expect(
      within(ladder).queryByRole("button", { name: "8 hours" }),
    ).toBeNull();

    // And Custom still reaches them: one deliberate tap, then the wheel.
    fireEvent.click(within(ladder).getByRole("button", { name: "Custom" }));
    expect(screen.getByRole("spinbutton", { name: "Hours" })).toBeTruthy();
  }, 10_000);

  it("sends an approval-first location request without sharing coordinates", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    // No owner is auto-selected anymore — pick Trusted B explicitly first.
    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();
    expect(
      screen.queryByPlaceholderText(
        "Hey, can you share your location until we meet?",
      ),
    ).toBeNull();
    expect(screen.queryByPlaceholderText("What should they know?")).toBeNull();
    const playSound = vi.spyOn(locationNotifications, "playOneLocationNotificationSound");
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));

    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(1));
    // The picked duration travels WITH the request. The Ask screen has
    // always shown a "Duration requested" control; it used to be dropped at
    // this boundary, so the owner approved from their own unrelated one.
    expect(mockRequestAccess).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      ownerUserId: "user_b",
      message: undefined,
      requestedDurationHours: 0.25,
      requestedDurationMode: "timed",
    });
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    expect(mockStoreEnvelope).not.toHaveBeenCalled();
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_request_sent",
      expect.objectContaining({
        route_id: "one_location",
        result: "success",
        selected_count: 1,
        success_count: 1,
        failure_count: 0,
        has_note: false,
      }),
    );
    // The confirmation is a toast, not a banner. It used to be both, on a
    // screen whose rows already say "Asked just now ... waiting on them" --
    // three tellings of one fact, one of them holding permanent layout to say
    // something that stopped being news a second later.
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Location Request sent",
      ),
    );
    expect(playSound).not.toHaveBeenCalled();
    playSound.mockRestore();
    expect(screen.queryByText("Location Request sent")).toBeNull();
  });

  it("shows a newly confirmed ask while an older expired row awaits refresh", async () => {
    const initial = {
      ...locationState(),
      ownerGrants: [],
      requests: [{
        id: "old-expired", ownerUserId: "user_b", requesterUserId: "user_a",
        status: "expired", requestedAt: "2026-01-01T00:00:00Z",
        expiresAt: "2026-01-02T00:00:00Z",
      }],
    };
    mockGetState.mockResolvedValue(initial);
    mockRequestAccess.mockResolvedValueOnce({
      id: "new-request", ownerUserId: "user_b", requesterUserId: "user_a",
      status: "pending", requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
    });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();
    // Leave the later refresh pending: the confirmed POST must be sufficient
    // to replace the stale Expired presentation in the meantime.
    mockGetState.mockImplementation(() => new Promise(() => undefined));
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Location Request sent"));
    await openAskFlow();
    expect(await screen.findByTestId("one-location-ask-waiting-summary")).toHaveTextContent("Waiting for Trusted B to reply");
    expect(screen.queryByText("Request expired · Ask again")).toBeNull();
  });

  it.each(["vault", "account", "unmount"])("does not publish a late request after %s", async (boundary) => {
    const { OneLocationStateResource } = await import("@/lib/one-location/one-location-state-resource");
    const { advanceVaultSessionEpoch } = await import("@/lib/vault/session-epoch");
    const { publishValidatedAuthSessionOwner } = await import("@/lib/auth/session-owner");
    const publish = vi.spyOn(OneLocationStateResource, "mergeCreatedRequest");
    mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });
    let finish!: (request: object) => void;
    mockRequestAccess.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await openAskFlow();
    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));
    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(1));
    if (boundary === "vault") act(() => advanceVaultSessionEpoch());
    else if (boundary === "account") act(() => publishValidatedAuthSessionOwner("another-owner"));
    else view.unmount();
    await act(async () => finish({
      id: "new-request", ownerUserId: "user_b", requesterUserId: "user_a", status: "pending",
      requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }));
    expect(publish).not.toHaveBeenCalled();
    if (boundary !== "unmount") {
      await waitFor(() => expect(screen.getByRole("button", { name: /Send request/i })).toBeEnabled());
    }
  });

  it("returns to My Location after a complete request and reopens cleanly", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));
    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Location Request sent",
      ),
    );

    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Ask for location" })).toBeNull(),
    );

    await openAskFlow();
    await selectAskRecipient(/Select Advisor C for location request/i);
    await continueAskFlow();
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: /Send request/i })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));
    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(2));
    expect(mockRequestAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerUserId: "user_c" }),
    );
  });

  it("closes only after an in-flight request completes", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    let releaseFirstRequest: (() => void) | null = null;
    mockRequestAccess.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirstRequest = () => resolve();
        }),
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));
    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(1));

    await act(async () => {
      releaseFirstRequest?.();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Location Request sent",
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Ask for location" })).toBeNull(),
    );

    await openAskFlow();
    await selectAskRecipient(/Select Advisor C for location request/i);
    await continueAskFlow();
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));
    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(2));
    expect(mockRequestAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerUserId: "user_c" }),
    );
  });

  it("keeps only failed recipients selected after a partial request failure", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    mockRequestAccess
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("network down"));

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    await selectAskRecipient(/Select Trusted B for location request/i);
    await selectAskRecipient(/Select Advisor C for location request/i);
    await continueAskFlow();
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));

    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(2));
    expect(toast.error).toHaveBeenCalled();
    expect(
      await screen.findByRole("heading", { name: "How long should they share?" }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(
        within(
          screen.getByRole("list", {
            name: "People you are asking for location",
          }),
        ).queryByText("Trusted B"),
      ).toBeNull(),
    );
    expect(
      within(
        screen.getByRole("list", {
          name: "People you are asking for location",
        }),
      ).getByText("Advisor C"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send request" })).toBeEnabled();
  });

  // The confirmation used to latch the instant the button was tapped, so a send
  // that failed still reported "Location Request sent".
  it("does not claim a request was sent when the send fails", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    mockRequestAccess.mockRejectedValueOnce(new Error("network down"));

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    await selectAskRecipient(/Select Trusted B for location request/i);
    await continueAskFlow();
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));

    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(1));
    // No confirmation, and the composer stays usable so the ask can be retried.
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: /Send request/i })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    // Asserted on the toast, not on the absence of a banner: with the banner
    // gone, `queryByRole("status")` is null whether the send worked or not, so
    // it would pass for the wrong reason. The channel that DOES carry a
    // success is the one that has to stay silent.
    expect(toast.success).not.toHaveBeenCalledWith(
      "Location Request sent",
    );
  });

  it("renders my requests with safe labels instead of raw owner ids", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      requests: [
        {
          id: "request_1",
          ownerUserId: "user_b",
          requesterUserId: "user_a",
          status: "pending",
          requestedAt: "2026-05-20T07:30:00.000Z",
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    expect(screen.queryByRole("heading", { name: "Requests sent" })).toBeNull();
    expect(await screen.findByText("Trusted B")).toBeTruthy();
    expect(screen.getByText("Waiting for response")).toBeTruthy();
    await openPeoplePersonActions("Trusted B");
    fireEvent.click(screen.getByRole("button", { name: "Cancel request" }));
    await waitFor(() =>
      expect(mockWithdrawRequest).toHaveBeenCalledWith({
        requestId: "request_1",
        vaultOwnerToken: "vault-token",
      }),
    );
    expect(screen.getAllByText("Trusted B").length).toBeGreaterThan(0);
    expect(screen.queryByText("user_b")).toBeNull();
    expect(screen.queryByText("request_1")).toBeNull();
  });

  it("moves received-location management out of People and into Shared with me", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [liveReceivedGrant(60)],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    expect(screen.queryByRole("heading", { name: "Requests sent" })).toBeNull();
    expect(await screen.findByText(/Sharing with you/i)).toBeTruthy();
    await openPeoplePersonActions("Trusted B");
    fireEvent.click(
      screen.getByRole("button", { name: "View their location" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Shared with me" }),
    ).toBeTruthy();
  });

  it("keeps 30-minute extension requests in the Ask flow", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [liveReceivedGrant(60)],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Trusted B" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit access for Trusted B" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Ask Trusted B for 30 min more" }),
    );

    await waitFor(() =>
      expect(mockRequestAccess).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        ownerUserId: "user_b",
        message: "Requesting 30 min more of your live location.",
        requestedDurationHours: 0.5,
        requestedDurationMode: "timed",
        extendsGrantId: "grant_live_ask",
      }),
    );
    expect(mockShortenGrant).not.toHaveBeenCalled();
  });

  it("keeps 2-hour extension requests in the Ask flow", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [liveReceivedGrant(60)],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Trusted B" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit access for Trusted B" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Ask Trusted B for 2 hours more" }),
    );

    await waitFor(() =>
      expect(mockRequestAccess).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        ownerUserId: "user_b",
        message: "Requesting 2 hours more of your live location.",
        requestedDurationHours: 2,
        requestedDurationMode: "timed",
        extendsGrantId: "grant_live_ask",
      }),
    );
    expect(mockShortenGrant).not.toHaveBeenCalled();
  });

  it("shows the selected count once and reads back recipients before Send", async () => {
    // Step 1 owns the count while the user is choosing. Step 2 owns the
    // recipient read-back. Repeating the same count beside Send was noise.
    mockGetState.mockResolvedValue(locationState());

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    // Nothing chosen: the bar is there, the count is not -- an empty line
    // announcing zero is noise.
    expect(screen.queryByTestId("one-location-ask-send-bar")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(
      screen.queryByTestId("one-location-ask-selection-summary"),
    ).toBeNull();

    await selectAskRecipient(/Select Trusted B/i);
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    await continueAskFlow();

    expect(
      within(
        screen.getByRole("list", {
          name: "People you are asking for location",
        }),
      ).getByText("Trusted B"),
    ).toBeTruthy();
    expect(
      screen.queryByText(/will see your request and choose whether to share/i),
    ).toBeNull();
    expect(screen.queryByText("Request Location")).toBeNull();
    expect(screen.queryByText("Asking", { exact: true })).toBeNull();
    expect(screen.queryByText("Requesting", { exact: true })).toBeNull();
    expect(
      screen.queryByTestId("one-location-ask-selection-summary"),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Send request" }),
    ).toBeEnabled();
  });
  it("keeps Ask for location as one compact list of people who can receive a new ask", async () => {
    // The roster carries `role="list"`, and every entry in it is wrapped as a
    // `listitem`. The new compact treatment removes section headers entirely,
    // so a screen reader never reads "Recent" as a person between two names.
    const state = locationState();
    mockGetState.mockResolvedValue({
      ...state,
      recipients: state.recipients.map((recipient) =>
        recipient.userId === "user_d"
          ? {
              ...recipient,
              photoUrl: "https://cdn.example.test/investor-d-avatar.jpg",
              isRia: true,
            }
          : recipient.userId === "user_c"
            ? {
                ...recipient,
                connectedFromContacts: true,
              }
          : recipient,
      ),
      // The page derives `requestedByMe` from `requests`, filtered to the ones
      // this viewer sent, so the fixture has to seed the field the API returns.
      requests: [
        {
          id: "req_recent",
          ownerUserId: "user_b",
          requesterUserId: "user_a",
          status: "pending",
          requestedAt: new Date().toISOString(),
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    const list = await screen.findByTestId("one-location-ask-recipients");
    expect(
      screen.queryByTestId("one-location-ask-section-header:recent"),
    ).toBeNull();
    expect(
      screen.queryByTestId("one-location-ask-section-header:all"),
    ).toBeNull();
    expect(within(list).getAllByRole("listitem").length).toBeGreaterThanOrEqual(
      1,
    );
    const advisorAction = within(list).getByRole("button", {
      name: /Select Advisor C/i,
    });
    expect(advisorAction).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(advisorAction);
    expect(advisorAction).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(advisorAction);
    expect(advisorAction).toHaveAttribute("aria-pressed", "false");
    expect(advisorAction.querySelector("button")).toBeNull();
    const advisorRow = advisorAction.closest('[role="listitem"]');
    expect(advisorRow).toBeTruthy();
    const contactIcon = within(advisorRow as HTMLElement).getByLabelText(
      "Connected from your contacts",
    );
    expect(contactIcon.closest('[data-slot="avatar"]')).toBeTruthy();
    expect(contactIcon.querySelector("svg")).toBeTruthy();
    expect(within(list).queryByText("Trusted B")).toBeNull();
    expect(
      screen.getByTestId("one-location-ask-waiting-summary"),
    ).toHaveTextContent("Waiting for Trusted B to reply");
    expect(
      list.querySelector(
        '[data-photo-url="https://cdn.example.test/investor-d-avatar.jpg"]',
      ),
    ).toBeTruthy();
    expect(within(list).getByLabelText("Verified advisor")).toBeTruthy();
  });

  it("offers contextual Connect recovery when the person being looked for is not on the list", async () => {
    // This roster is everyone you are already connected to, so "they are not
    // here" has exactly one answer and it lives on another screen. Without
    // this the empty state was a dead end, and a search that found nobody was
    // worse: it proved the person was missing and offered nothing to do next.
    mockGetState.mockResolvedValue({ ...locationState(), recipients: [] });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Parth" },
    });

    const link = await screen.findByTestId("one-location-ask-find-or-invite");
    const href = link.getAttribute("href") ?? "";
    const params = new URLSearchParams(href.split("?")[1] ?? "");
    expect(href.startsWith(`${ROUTES.CONNECT}?`)).toBe(true);
    expect(params.get("tab")).toBe("all");
    expect(params.get("q")).toBe("Parth");
    expect(params.get("return_to")).toBe(
      `${ROUTES.ONE_LOCATION}?view=now&action=ask`,
    );
    expect(link).toHaveTextContent("Find or invite someone");
  });

  it("keeps typing local so the roster is not refiltered on every keystroke", async () => {
    // `setRecipientSearch` drives `visibleRecipients`, which re-runs the filter
    // over the whole roster and re-renders every row. Wired straight to
    // onChange that ran once per keystroke. The field now reads local state and
    // only the debounced value reaches the view model -- so the character is on
    // screen immediately while the work waits.
    mockGetState.mockResolvedValue(locationState());

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    const field = screen.getByPlaceholderText(/search/i);
    fireEvent.change(field, { target: { value: "Tru" } });

    // The character is visible at once; the filter has not run yet.
    expect((field as HTMLInputElement).value).toBe("Tru");
    expect(screen.getByText("Trusted B")).toBeInTheDocument();
  });

  it("shows live access controls only after an exact Ask search", async () => {
    // The default Ask list is a new-request chooser. A live person is not mixed
    // into that list, but a direct search can still explain and manage the
    // exact state the user is looking for.
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [
        {
          id: "grant_live_ask",
          ownerUserId: "user_b",
          recipientUserId: "user_a",
          ownerDisplayName: "Trusted B",
          recipientKeyId: "key_a",
          status: "active",
          consentScope: "cap.location.live.view",
          capabilityScopes: ["cap.location.live.view"],
          durationHours: 1,
          expiresAt: "2099-05-20T08:00:00.000Z",
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    expect(
      screen.queryByRole("button", { name: "Remove Trusted B's access" }),
    ).toBeNull();

    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Trusted B" },
    });

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove Trusted B's access",
      }),
    );
    await waitFor(() =>
      expect(mockRevokeGrant).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        grantId: "grant_live_ask",
      }),
    );
  });

  /**
   * A live received share, expiring `minutes` from the real clock so the
   * inline duration editor is judged against a time that is actually left --
   * which is the whole question it has to answer.
   */
  function liveReceivedGrant(minutes: number) {
    return {
      id: "grant_live_ask",
      ownerUserId: "user_b",
      recipientUserId: "user_a",
      ownerDisplayName: "Trusted B",
      recipientKeyId: "key_a",
      status: "active",
      consentScope: "cap.location.live.view",
      capabilityScopes: ["cap.location.live.view"],
      durationHours: minutes / 60,
      expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
    };
  }

  it("asks for MORE time from the Ask flow's own list, never an absolute one", async () => {
    /**
     * Reported: "4 hours ke liye approval maine le liya toh neeche ke time
     * duration edit mein aana illogical ... agar deni hain toh user can ask
     * for more time, let's say pehle 2 hours ka toh 30 minutes more ya 1 hour".
     *
     * This row used to expand a `Select` labelled "New duration" holding
     * ABSOLUTE lengths, preselected to whatever the share had left. Its
     * obvious reading -- "this share is 4 hours, pick a new total" -- was the
     * wrong one twice over: picking under what was left silently SHORTENED the
     * share, and picking over it sent `extendsGrantId`, which makes the server
     * read the number as time ON TOP. One field, two opposite operations, and
     * nothing on screen saying which.
     *
     * It is the control the People tab already used for the same decision.
     */
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [liveReceivedGrant(4 * 60)],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Trusted B" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit access for Trusted B" }),
    );

    // The absolute picker and its Save are gone.
    expect(screen.queryByRole("combobox", { name: "New duration" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    // Four additive amounts, ascending, every label saying "more" -- the same
    // list, from the same module, the People tab renders.
    expect(screen.getByText("Ask for more time")).toBeTruthy();
    expect(
      within(screen.getByTestId("one-location-more-time-options"))
        .getAllByRole("button")
        .map((button) => button.textContent?.trim()),
    ).toEqual(["15 min more", "30 min more", "1 hour more", "2 hours more"]);
    expect(screen.getByText("They’ll need to approve.")).toBeTruthy();
  }, 10_000);

  it("sends the amount as time on top of the live share, and never shortens", async () => {
    // The reporter's own example: a share already running, asked for an hour
    // more. `extendsGrantId` is what makes `requestedDurationHours` additive,
    // so the two must always travel together.
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [liveReceivedGrant(2 * 60)],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Trusted B" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit access for Trusted B" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Ask Trusted B for 1 hour more" }),
    );

    await waitFor(() =>
      expect(mockRequestAccess).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        ownerUserId: "user_b",
        message: "Requesting 1 hour more of your live location.",
        requestedDurationHours: 1,
        requestedDurationMode: "timed",
        extendsGrantId: "grant_live_ask",
      }),
    );
    // No shorten, ever: there is no amount on this control that could mean it.
    expect(mockShortenGrant).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Location Request sent",
      ),
    );
  }, 10_000);

  it("carries the smallest amount too, for a share about to run out", async () => {
    // 15 minutes is the backend's floor (`MIN_DURATION_HOURS`), which makes it
    // the smallest thing anyone can ask for -- and the right top-up for a
    // share with minutes left. The old control's shortest option was 15 min
    // ABSOLUTE, which on a 4-hour share cut it instead.
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [liveReceivedGrant(8)],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Trusted B" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit access for Trusted B" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Ask Trusted B for 15 min more" }),
    );

    await waitFor(() =>
      expect(mockRequestAccess).toHaveBeenCalledWith(
        expect.objectContaining({
          requestedDurationHours: 0.25,
          extendsGrantId: "grant_live_ask",
          message: "Requesting 15 min more of your live location.",
        }),
      ),
    );
    expect(mockShortenGrant).not.toHaveBeenCalled();
  }, 10_000);

  it("says what to do when asking the owner for more time fails", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      receivedGrants: [liveReceivedGrant(12)],
    });
    mockRequestAccess.mockRejectedValueOnce({ code: "BOOM" });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();

    fireEvent.change(screen.getByPlaceholderText(/search/i), {
      target: { value: "Trusted B" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit access for Trusted B" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Ask Trusted B for 2 hours more" }),
    );

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't ask Trusted B for more time. Try again.",
      ),
    );
    // A failed ask is not a reason to strand the row: the amounts come back
    // live, and Remove was never the save's to disable.
    const retry = await screen.findByRole("button", {
      name: "Ask Trusted B for 2 hours more",
    });
    expect(retry.hasAttribute("disabled")).toBe(false);
    expect(
      screen
        .getByRole("button", { name: "Remove Trusted B's access" })
        .hasAttribute("disabled"),
    ).toBe(false);
  }, 10_000);

  it("fans out approval-first requests to multiple selected owners without coordinates", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openAskFlow();
    // No owner is auto-selected anymore — select Trusted B explicitly first so
    // the multi-select ordering remains ["user_b", "user_d"].
    await selectAskRecipient(/Select Trusted B for location request/i);
    expect(
      await screen.findByRole("button", {
        name: /Deselect Trusted B for location request/i,
      }),
    ).toBeTruthy();
    await selectAskRecipient(/Select Investor D for location request/i);
    expect(
      await screen.findByRole("button", {
        name: /Deselect Investor D for location request/i,
      }),
    ).toBeTruthy();
    await continueAskFlow();
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));

    await waitFor(() => expect(mockRequestAccess).toHaveBeenCalledTimes(2));
    expect(
      mockRequestAccess.mock.calls.map(([payload]) => payload.ownerUserId),
    ).toEqual(["user_b", "user_d"]);
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    expect(mockStoreEnvelope).not.toHaveBeenCalled();
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_request_sent",
      expect.objectContaining({
        route_id: "one_location",
        result: "success",
        selected_count: 2,
        success_count: 2,
        failure_count: 0,
      }),
    );
  });

  it("gates the Location hub before opening a contact source", async () => {
    mockRequestContactCheck.mockReturnValue(false);
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "People" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /^Find contacts$/i }),
    );

    expect(mockRequestContactCheck).toHaveBeenCalledTimes(1);
    expect(mockRequestGoogleContactsToken).not.toHaveBeenCalled();
    expect(mockSyncOneLocationContactSignals).not.toHaveBeenCalled();
  });

  it("syncs mobile contact matches without showing phone digits", async () => {
    mockUseRequireAuth.mockReturnValue({
      loading: false,
      isAuthenticated: true,
      userId: "user_a",
      // Native UAT verification hydrates this AuthContext value without
      // necessarily changing Firebase User.phoneNumber.
      phoneNumber: "+919000000001",
      user: {
        uid: "user_a",
        getIdToken: vi.fn().mockResolvedValue("id-token"),
      },
    });
    let contactSyncCompleted = false;
    const oldRecipient = locationState().recipients[0];
    const matchedRecipient = {
      ...locationState().recipients[2],
      connectedFromContacts: true,
    };
    // Both authoritative snapshots must describe the pre-sync roster. The
    // default state already contains Investor D and can win the initial race.
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      recipients: contactSyncCompleted ? [oldRecipient, matchedRecipient] : [oldRecipient],
    }));
    mockListRecipientsPage.mockImplementation(async () => ({
      items: contactSyncCompleted
        ? [oldRecipient, matchedRecipient]
        : [oldRecipient],
      page: 1,
      hasMore: false,
      totalCount: contactSyncCompleted ? 2 : 1,
    }));
    mockSyncOneLocationContactSignals.mockImplementationOnce(async () => {
      contactSyncCompleted = true;
      return {
        matches: [
          {
            lookupId: "lookup_1",
            userId: "user_d",
            displayName: "Investor D",
            photoUrl: null,
            outcome: "auto_connected",
          },
        ],
        matchedUserIds: ["user_d"],
        totalContacts: 8,
        inviteCandidateCount: 7,
        readContactCount: 8,
        checkedContactCount: 8,
        matchedContactCount: 1,
        unmatchedContactCount: 7,
        uncheckableContactCount: 0,
        excludedSelfContactCount: 0,
        unknownContactCount: 0,
        mutationOutcomeUnknown: false,
        uncheckedContactCount: 0,
        autoConnectedCount: 1,
        alreadyConnectedCount: 0,
        requestRequiredCount: 0,
        suppressedCount: 0,
        completedBatchCount: 1,
        totalBatchCount: 1,
        partial: false,
        region: "IN",
        limited: false,
        truncated: false,
        sourcePlatform: "ios",
      };
    });
    const view = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await waitFor(() =>
      expect(mockListRecipientsPage.mock.calls.length).toBeGreaterThanOrEqual(
        2,
      ),
    );
    // The populated People tab exposes one compact Add action; contact sync is
    // still the same handler behind that menu.
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    expect(
      within(await screen.findByTestId("one-location-people-list")).getByText(
        "Trusted B",
      ),
    ).toBeTruthy();
    expect(
      within(screen.getByTestId("one-location-people-list")).queryByText(
        "Investor D",
      ),
    ).toBeNull();
    // Isolate the mutation-triggered fetch from the two debounced initial
    // recipient pickers. A later Investor row must be caused by contact sync,
    // not by an initial timer that happened to fire after the test toggled its
    // mock state.
    mockListRecipientsPage.mockClear();
    expect(
      await screen.findByRole("button", { name: /^Invite to One$/i }),
    ).toBeTruthy();
    fireEvent.click(
      await screen.findByRole("button", { name: /^Find contacts$/i }),
    );

    await waitFor(() =>
      expect(mockSyncOneLocationContactSignals).toHaveBeenCalledWith(
        expect.objectContaining({
          accountPhoneNumber: "+919000000001",
          resolveAccountPhoneNumber: expect.any(Function),
          resolveIdToken: expect.any(Function),
        }),
      ),
    );
    await expect(
      mockSyncOneLocationContactSignals.mock.calls[0]?.[0].resolveIdToken?.(),
    ).resolves.toBe("id-token");
    await waitFor(() =>
      expect(mockListRecipientsPage).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        page: 1,
        limit: 50,
        query: undefined,
      }),
    );
    // The matched identity remains visible in the persistent result sheet and
    // in People once its paged/fallback row settles.
    expect(
      (await screen.findAllByText("Investor D")).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      await within(screen.getByTestId("one-location-people-list")).findByText(
        "Investor D",
      ),
    ).toBeTruthy();
    expect(
      within(screen.getByTestId("one-location-people-list")).queryByLabelText(
        "Connected from your contacts",
      ),
    ).toBeNull();
    expect(screen.queryByText(/9911|8012|4455/)).toBeNull();
    expect(toast.success).toHaveBeenCalledWith(
      "1 contact connected",
      expect.objectContaining({ description: "7 contacts can be invited." }),
    );
    expect(vi.mocked(toast.success).mock.calls.at(-1)?.[1]?.action).toBeUndefined();
    // The People directory stays calm after sync: matched people may move into
    // the list, but the contact-source badge and long permanent sync subtitle
    // do not crowd the main hub.
    expect(screen.queryByText("In your contacts")).toBeNull();
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "one_location_contact_signal_synced",
      expect.objectContaining({
        route_id: "one_location",
        result: "success",
        source_platform: "ios",
        contact_count_bucket: "1_10",
        matched_count: 1,
        invite_candidate_count: 7,
      }),
    );

    mockUseRequireAuth.mockReturnValue({
      loading: false,
      isAuthenticated: true,
      userId: "user_b",
      phoneNumber: "+919000000002",
      user: {
        uid: "user_b",
        getIdToken: vi.fn().mockResolvedValue("id-token-b"),
      },
    });
    view.rerender(<OneLocationAgentPage />);
    await waitFor(() =>
      expect(screen.queryByText("Contact sync results")).toBeNull(),
    );
  });

  it("keeps all Location hub outcomes named and proceeds to connections after a partial scan", async () => {
    let finishScan!: (result: OneLocationContactSignalResult) => void;
    mockSyncOneLocationContactSignals.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishScan = resolve;
        }),
    );
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    const findContacts = await screen.findByRole("button", {
      name: /^Find contacts$/i,
    });
    await act(async () => {
      fireEvent.click(findContacts);
    });
    // A real source read completes after the launching menu has dismissed.
    // Keep that boundary so its focus restoration cannot race mock results.
    await act(async () => {
      finishScan(contactSyncOutcomeFixture({ partial: true, limited: true }));
    });

    const sheet = await screen.findByRole("dialog", {
      name: "Contact sync results",
    });
    for (const [name, status] of [
      ["Asha Rao", "Connected now"],
      ["Meena Shah", "Already connected"],
      ["Ravi Kumar", "Kept disconnected"],
    ]) {
      expect(
        within(within(sheet).getByText(name).closest("li")!).getByText(status),
      ).toBeInTheDocument();
    }
    expect(
      within(sheet).getByText("Only part of your contact list was checked."),
    ).toBeInTheDocument();
    expect(mockSendConnectionRequest).not.toHaveBeenCalled();

    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(sheet).not.toBeInTheDocument());
    expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(1);
  });

  it("reconciles the connection graph when a contact-sync mutation outcome is unknown", async () => {
    const graphMutation = vi.spyOn(
      CacheSyncService,
      "onConnectionGraphMutated",
    );
    mockSyncOneLocationContactSignals.mockResolvedValueOnce({
      matches: [],
      matchedUserIds: [],
      totalContacts: 1500,
      inviteCandidateCount: 0,
      readContactCount: 1500,
      checkedContactCount: 0,
      matchedContactCount: 0,
      unmatchedContactCount: 0,
      uncheckableContactCount: 0,
      excludedSelfContactCount: 0,
      unknownContactCount: 1000,
      mutationOutcomeUnknown: true,
      uncheckedContactCount: 500,
      autoConnectedCount: 0,
      alreadyConnectedCount: 0,
      requestRequiredCount: 0,
      suppressedCount: 0,
      completedBatchCount: 0,
      totalBatchCount: 2,
      partial: true,
      partialFailureMessage:
        "A sync request may have completed even though its response was lost.",
      region: "IN",
      limited: false,
      truncated: false,
      sourcePlatform: "ios",
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "People" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /^Find contacts$/i }),
    );

    await waitFor(() => expect(graphMutation).toHaveBeenCalledWith("user_a"));
    expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(1);
    // Unknown-count presentation is owned by ContactSyncResultsSheet and is
    // covered directly in contact-sync-results-sheet.test.tsx. This test pins
    // the higher-risk integration contract: an uncertain mutation invalidates
    // the graph even when no matched identity can be rendered here.
  });

  it.each(["people", "onboarding"])("restores Google results after an auth-gate remount from %s", async (entry) => {
    mockGoogleAvailability = () => "connectable";
    let finishGoogle!: (token: string) => void;
    mockRequestGoogleContactsToken.mockImplementationOnce(() => new Promise((resolve) => { finishGoogle = resolve; }));
    mockSyncOneLocationContactSignals.mockResolvedValueOnce(contactSyncOutcomeFixture({ sourcePlatform: "google" }));
    function Gate({ blocked = false }: { blocked?: boolean }) {
      return <ContactInvitationSessionProvider>{blocked ? <p>Checking session</p> : <OneLocationAgentPage />}</ContactInvitationSessionProvider>;
    }
    if (entry === "onboarding") resumeReadyScreen();
    const view = render(<Gate />);
    if (entry === "people") {
      await skipLocationEntryFlow();
      fireEvent.click(screen.getByRole("button", { name: "People" }));
      fireEvent.click(
        await screen.findByRole("button", { name: /^Find contacts$/i }),
      );
    } else {
      await expectLocationInviteStep();
      const panel = await openReadyContactsPanel();
      fireEvent.click(within(panel).getByRole("button", { name: "Check my contacts" }));
    }
    expect(await screen.findByRole("dialog", { name: "Connect Google Contacts" })).toBeTruthy();
    view.rerender(<Gate blocked />);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => { finishGoogle("google-token"); });
    await waitFor(() => expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(1));
    view.rerender(<Gate />);
    const results = await screen.findByRole("dialog", { name: "Contact sync results" });
    expect(within(results).getByText("Asha Rao")).toBeTruthy();
    expect(within(results).getByText("Connected now")).toBeTruthy();
    expect(
      within(results).getByRole("button", { name: "Done" }),
    ).toBeVisible();
    // Nobody here can be invited, so no dead Invite button is offered.
    expect(within(results).queryByRole("button", { name: "Invite contacts" })).toBeNull();
    expect(
      within(results).queryByRole("button", {
        name: "Choose Google account",
      }),
    ).toBeNull();
    expect(mockRequestGoogleContactsToken).toHaveBeenCalledTimes(1);
    fireEvent.click(within(results).getByRole("button", { name: "Close" }));
    if (entry === "onboarding") {
      const contacts = await openReadyContactsPanel();
      expect(within(contacts).getByText("Asha Rao")).toBeTruthy();
    }
  });

  it("treats a closed Google consent sheet as a shrug, not a failure", async () => {
    // The Google fallback is the only contact source on desktop and iOS Safari,
    // and it is reached through a consent sheet the person can simply close.
    // That path had no handling: the rejection fell into the same catch as a
    // real failure, so changing your mind produced a red error toast, left the
    // card stuck on "scanning", and recorded an analytics row saying the sync
    // had failed. The device picker has read AbortError as a shrug since it
    // shipped; this makes the two agree.
    mockGoogleAvailability = () => "connectable";
    const cancelled = new Error("Google contact access was cancelled.");
    cancelled.name = "AbortError";
    mockRequestGoogleContactsToken.mockRejectedValueOnce(cancelled);

    // Cancellation is a workspace contract; onboarding has its own coverage.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    render(<OneLocationAgentPage />);
    expect(await screen.findByRole("heading", { name: "Location" })).toBeTruthy();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "People" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /^Find contacts$/i }),
    );

    await waitFor(() =>
      expect(mockRequestGoogleContactsToken).toHaveBeenCalled(),
    );

    // Nothing was read, so nothing may be sent -- a cancelled consent sheet
    // must not fall through to a device read that would also fail here.
    expect(mockSyncOneLocationContactSignals).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(await screen.findByRole("dialog", { name: "Contact sync cancelled" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose Google account" })).toBeEnabled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Contact sync cancelled" })).getAllByRole("button", { name: "Close" }).at(-1)!);
    // Not reported as a failed sync either. An analytics row that counts every
    // dismissal as an error makes the feature look broken in the dashboard.
    expect(mockTrackEvent).not.toHaveBeenCalledWith(
      "one_location_contact_signal_synced",
      expect.objectContaining({ result: "error" }),
    );
    // And the button is usable again rather than stuck mid-scan.
    expect(
      screen.getByRole("button", { name: /^Find contacts$/i }),
    ).toBeEnabled();
  });

  it("waits for verified phone hydration before syncing Google People", async () => {
    mockGoogleAvailability = () => "connectable";
    let finishPhoneHydration: ((phone: string) => void) | null = null;
    const getIdToken = vi.fn(async () => "id-token");
    const resolveVerifiedPhoneNumber = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finishPhoneHydration = resolve;
        }),
    );
    mockUseRequireAuth.mockReturnValue({
      loading: false,
      isAuthenticated: true,
      userId: "user_a",
      phoneNumber: null,
      resolveVerifiedPhoneNumber,
      user: {
        uid: "user_a",
        displayName: "Test User",
        getIdToken,
      },
    });
    mockRequestGoogleContactsToken.mockResolvedValueOnce("google-token");
    const googleSource = vi.fn();
    mockGooglePeopleContactSource.mockReturnValue(googleSource);
    const defaultSyncImplementation =
      mockSyncOneLocationContactSignals.getMockImplementation();
    mockSyncOneLocationContactSignals.mockImplementationOnce(
      async (options) => {
        const resolvedPhone = await options.resolveAccountPhoneNumber?.();
        expect(resolvedPhone).toBe("+919876543210");
        await expect(options.resolveIdToken?.()).resolves.toBe("id-token");
        return defaultSyncImplementation!(options);
      },
    );

    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();
    const contactsPanel = await openReadyContactsPanel();
    fireEvent.click(
      within(contactsPanel).getByRole("button", {
        name: "Check my contacts",
      }),
    );
    await waitFor(() =>
      expect(resolveVerifiedPhoneNumber).toHaveBeenCalledTimes(1),
    );
    expect(mockSyncOneLocationContactSignals).toHaveBeenCalledWith(
      expect.objectContaining({
        source: googleSource,
        accountPhoneNumber: null,
        resolveAccountPhoneNumber: expect.any(Function),
        resolveIdToken: expect.any(Function),
      }),
    );
    await act(async () => {
      finishPhoneHydration?.("+919876543210");
    });

    await waitFor(() => expect(getIdToken).toHaveBeenCalledTimes(1));
  });

  it("keeps contact sync single-flight from the People menu", async () => {
    let finishSync: (() => void) | null = null;
    mockSyncOneLocationContactSignals.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSync = () =>
            resolve({
              matches: [],
              matchedUserIds: [],
              totalContacts: 0,
              inviteCandidateCount: 0,
              readContactCount: 0,
              checkedContactCount: 0,
              matchedContactCount: 0,
              unmatchedContactCount: 0,
              uncheckableContactCount: 0,
              excludedSelfContactCount: 0,
              unknownContactCount: 0,
              mutationOutcomeUnknown: false,
              uncheckedContactCount: 0,
              autoConnectedCount: 0,
              alreadyConnectedCount: 0,
              requestRequiredCount: 0,
              suppressedCount: 0,
              completedBatchCount: 0,
              totalBatchCount: 0,
              partial: false,
              region: null,
              limited: false,
              truncated: false,
              sourcePlatform: "ios",
            });
        }),
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "People" }));
    const findContacts = await screen.findByRole("button", {
      name: /^Find contacts$/i,
    });
    fireEvent.click(findContacts);

    await waitFor(() =>
      expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(1),
    );
    const busyFindContacts = screen.getByRole("button", {
      name: /Finding contacts/i,
    });
    expect(busyFindContacts).toHaveAttribute("aria-busy", "true");
    fireEvent.click(busyFindContacts);
    expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishSync?.();
    });
  }, 10_000);

  it("creates an approval-first invite path for contacts who are not One users", async () => {
    // This case exercises Links; the first-run onboarding has dedicated cases.
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    // Public links live on the Links tab. The People tab used to carry a
    // duplicate "Share to contacts" that minted the same artifact; this is the
    // one remaining path, and it must still create the invite.
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    // One button, one press. There used to be two, both labelled "Create
    // link": the tab's, which only navigated, and the flow screen's, which
    // created. The first is gone.
    const createLink = await screen.findByRole("button", {
      name: /^Create link$/i,
    });
    const linksCard = screen.getByTestId("one-location-links-temporary-link");
    expect(linksCard).toContainElement(createLink);
    expect(createLink).toHaveAttribute("data-ui-action-size", "action");
    expect(createLink).toHaveAttribute("data-ui-primary");
    expect(createLink).toHaveClass("bg-[color:var(--app-accent)]");
    expect(within(linksCard).queryByRole("button", { name: "Invite", exact: true })).toBeNull();
    const inviteSection = screen.getByTestId("one-location-links-invite-section");
    const invite = within(inviteSection).getByRole("button", { name: "Invite", exact: true });
    expect(invite).toHaveAttribute("data-ui-action-size", "action");
    expect(invite).not.toHaveAttribute("data-ui-primary");
    expect(screen.queryByTestId("one-location-links-invite-link")).toBeNull();
    await waitFor(() => expect(createLink).toBeEnabled());
    await act(async () => {
      fireEvent.click(createLink);
    });

    const review = await screen.findByRole("alertdialog");
    expect(review).toHaveTextContent(/Anyone with the link can see your live location for 60 minutes/);
    expect(mockCreatePublicInvite).not.toHaveBeenCalled();
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", {name:"Share for 60 minutes"}));

    await waitFor(() =>
      expect(mockCreatePublicInvite).toHaveBeenCalledTimes(1),
    );
    expect(mockCreatePublicInvite).toHaveBeenCalledWith({
      vaultOwnerToken: "vault-token",
      durationHours: 1,
      locationSnapshot: expect.objectContaining({
        latitude: 28.6139,
        longitude: 77.209,
      }),
    });
    // Settle the resulting UI before checking the complete analytics payload.
    expect(await screen.findByRole("button", { name: /Copy link/i })).toBeTruthy();
    await waitFor(() =>
      expect(mockTrackEvent).toHaveBeenCalledWith(
        "one_location_public_link_created",
        expect.objectContaining({ result: "success" }),
      ),
    );
    expect(JSON.stringify(mockTrackEvent.mock.calls)).not.toMatch(
      /8012|9911|latitude|longitude|28\.6139|77\.209/u,
    );
  });

  it("puts the search directly above the list it filters and drops the public-link CTA", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await switchLocationTab("People", "People");

    const search = await screen.findByPlaceholderText(/Search people/i);
    const peopleList = await screen.findByTestId("one-location-people-list");
    expect(within(peopleList).getByText("Trusted B")).toBeTruthy();
    expect(peopleList).not.toHaveClass(
      "overflow-y-auto",
    );

    // The search input used to be separated from its own results by four
    // buttons, which read as page search rather than list search. Nothing
    // focusable may sit between the field and the list it filters.
    expect(
      search.compareDocumentPosition(peopleList) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const invitePeople = screen.getByRole("button", {
      name: /^Invite to One$/i,
    });
    const between = Array.from(
      document.querySelectorAll("button, a[href], input, textarea, select"),
    ).filter(
      (el) =>
        el !== search &&
        el !== invitePeople &&
          !peopleList.contains(el) &&
        search.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING &&
          peopleList.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING,
    );
    expect(between).toHaveLength(0);

    // "Share to contacts" minted a PUBLIC link — the Links tab's artifact, not
    // something that belongs beside named, trusted people.
    expect(
      screen.queryByRole("button", { name: /Share to contacts/i }),
    ).toBeNull();
    expect(invitePeople).toBeTruthy();
    expect(
      search.compareDocumentPosition(invitePeople) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Find contacts$/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Manage connections$/i }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: /Stop sharing with Trusted B/i,
      }),
    ).toBeNull();
    await openPeoplePersonActions("Trusted B");
    expect(screen.getByRole("button", { name: "Manage my sharing" })).toBeTruthy();
  });

  it("keeps desktop People actions in the same visual and keyboard order", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(min-width: 640px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());
      await switchLocationTab("People", "People");

      const search = await screen.findByPlaceholderText(/Search people/i);
      const invitePeople = screen.getByRole("button", {
        name: /^Invite to One$/i,
      });

      expect(
        search.compareDocumentPosition(invitePeople) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: /^Find contacts$/i }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: /^Manage connections$/i }),
      ).toBeTruthy();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("opens the canonical Connect Circles manager from the compact Circles summary", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await switchLocationTab("People", "People");

    const section = screen.getByTestId("one-location-circles-summary");
    fireEvent.click(within(section).getByRole("button", { name: /Circles/i }));
    expect(mockRouterPush).toHaveBeenCalledWith(
      "/one/connect?tab=circles&return_to=%2Fone%2Flocation%3Fview%3Dpeople",
    );
  });

  it("does not show owner-grant revoke actions in the compact mobile flow", async () => {
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { name: /Revoke access for Trusted B/i }),
    ).toBeNull();
    expect(mockRevokeGrant).not.toHaveBeenCalled();
  });

  it("still offers to share when a permission read claims denied", async () => {
    // A read-back "denied" is not proof. Safari cannot report the value at all,
    // and browsers and Android both re-prompt, so disabling the control here is
    // what left users staring at "Allow location permission before sharing" on
    // a phone whose location worked. The share stays available; the capture
    // attempt is what asks, and a real refusal is what stops it.
    mockGetPermissionState.mockResolvedValue({
      state: "denied",
      precise: false,
      background: "unavailable",
      locationServicesEnabled: true,
    });
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openShareConfirmStep();
    const shareButton = screen.getByRole("button", {
      name: /Start sharing/i,
    }) as HTMLButtonElement;
    expect(shareButton.disabled).toBe(false);
  });

  it("blocks share actions once the OS location switch is off", async () => {
    // This one genuinely cannot be fixed by asking, so it must still block.
    mockGetPermissionState.mockResolvedValue({
      state: "denied",
      precise: false,
      background: "unavailable",
      locationServicesEnabled: false,
    });
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });
    window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await openShareConfirmStep();
    const shareButton = screen.getByRole("button", {
      name: /Start sharing/i,
    }) as HTMLButtonElement;
    expect(shareButton.disabled).toBe(true);
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  it("blocks sharing without acquiring a position when device location services are off", async () => {
    mockGetPermissionState.mockResolvedValue({
      state: "unavailable",
      precise: false,
      background: "foreground-only",
      locationServicesEnabled: false,
    });
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await skipLocationEntryFlow();
    expect(mockOpenLocationSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("switch", { name: "Turn location on" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Turn location on" })).toHaveAttribute("aria-checked", "false"));
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
    expect(mockStoreEnvelope).not.toHaveBeenCalled();
  });

  it("keeps People empty states visible when no candidates exist", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      recipients: [],
      ownerGrants: [],
    });
    mockListRecipientsPage.mockResolvedValue({
      items: [],
      page: 1,
      hasMore: false,
      totalCount: 0,
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();

    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    await switchLocationTab("People", "People");
    // Empty state keeps a direct recovery CTA, the plus button invites
    // directly, and secondary actions live separately below the list.
    const invitePeople = screen.getByRole("button", {
      name: /^Invite to One$/i,
    });
    const addPeopleCta = screen.getByRole("button", {
      name: /Find or invite someone/i,
    });
    expect(
      addPeopleCta.textContent?.includes("Find or invite someone"),
    ).toBe(true);
    expect(addPeopleCta).toBeTruthy();
    expect(invitePeople).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Find contacts$/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Manage connections$/i }),
    ).toBeTruthy();
    // "Share to contacts" is deliberately absent: it minted a PUBLIC link,
    // which is the Links tab's job, not a control belonging beside named
    // trusted people.
    expect(
      screen.queryByRole("button", { name: /Share to contacts/i }),
    ).toBeNull();
    expect(screen.queryByText(/Request location/)).toBeNull();
    expect(
      screen.queryByText(/Private sharing starts after approval/i),
    ).toBeNull();

    mockRouterPush.mockClear();
    fireEvent.click(addPeopleCta);
    expect(mockRouterPush).toHaveBeenCalledWith("/one/connect");

    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    expect(
      await screen.findByRole("button", { name: /Create link/i }),
    ).toBeTruthy();
  });

  it("defers a missing vault owner token to the canonical route gate", async () => {
    mockUseVault.mockReturnValue({
      isVaultUnlocked: false,
      vaultOwnerToken: null,
    });

    render(<OneLocationAgentPage />);

    await waitFor(() => {
      expect(
        screen.queryByText(
          /unlock your vault before loading location sharing/i,
        ),
      ).toBeNull();
      expect(mockRegisterKey).not.toHaveBeenCalled();
      expect(mockGetState).not.toHaveBeenCalled();
    });
  });

  it("offers collapsed contact sync on Ready when the Contact Picker is available", async () => {
    // Chrome on Android has no native plugin but does expose the Contact
    // Picker, so the step must survive there. Skipping is only for surfaces
    // with no address book at all -- desktop browsers and Safari.
    Object.defineProperty(navigator, "contacts", {
      value: { select: vi.fn() },
      configurable: true,
    });
    try {
      resumeReadyScreen();
      render(<OneLocationAgentPage />);
      await expectLocationInviteStep();
      const disclosure = screen.getByRole("button", { name: "Find contacts" });
      expect(disclosure).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByTestId("one-location-onboarding-contacts-surface"),
      ).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "contacts");
    }
  });

  it("gates Location onboarding before Google or device contact access", async () => {
    mockGoogleAvailability = () => "connectable";
    mockRequestContactCheck.mockReturnValue(false);
    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();

    const contactsPanel = await openReadyContactsPanel();
    const checkContacts = within(contactsPanel).getByRole("button", {
      name: "Check my contacts",
    });
    fireEvent.click(checkContacts);

    expect(mockRequestContactCheck).toHaveBeenCalledTimes(1);
    expect(mockRequestGoogleContactsToken).not.toHaveBeenCalled();
    expect(mockSyncOneLocationContactSignals).not.toHaveBeenCalled();
    expect(checkContacts).toBeEnabled();
  });

  it("omits the contact disclosure when no contact source is available", async () => {
    // jsdom is that browser, and so is every desktop Chrome and Safari. The
    // step used to render here as an apology over an empty panel.
    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();
    expect(screen.queryByTestId("onboarding-contacts-disclosure")).toBeNull();
  });

  it("uses the preloaded Google source during desktop onboarding", async () => {
    const order: string[] = [];
    let finishPhoneHydration: ((phone: string) => void) | null = null;
    const getIdToken = vi.fn(async () => {
      order.push("firebase");
      return "id-token";
    });
    const resolveVerifiedPhoneNumber = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finishPhoneHydration = resolve;
        }),
    );
    mockUseRequireAuth.mockReturnValue({
      loading: false,
      isAuthenticated: true,
      userId: "user_a",
      phoneNumber: null,
      resolveVerifiedPhoneNumber,
      user: {
        uid: "user_a",
        displayName: "Test User",
        getIdToken,
      },
    });
    mockGoogleAvailability = () => "connectable";
    mockRequestGoogleContactsToken.mockImplementation(async () => {
      order.push("google");
      return "google-token";
    });
    const googleSource = vi.fn();
    mockGooglePeopleContactSource.mockReturnValue(googleSource);
    const defaultSyncImplementation =
      mockSyncOneLocationContactSignals.getMockImplementation();
    mockSyncOneLocationContactSignals.mockImplementationOnce(
      async (options) => {
        const resolvedPhone = await options.resolveAccountPhoneNumber?.();
        expect(resolvedPhone).toBe("+919876543210");
        await expect(options.resolveIdToken?.()).resolves.toBe("id-token");
        return defaultSyncImplementation!(options);
      },
    );

    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await waitFor(() =>
      expect(mockPreloadGoogleContactsAuth).toHaveBeenCalledTimes(1),
    );
    await expectLocationInviteStep();

    const contactsPanel = await openReadyContactsPanel();
    const connect = within(contactsPanel).getByRole("button", {
      name: "Check my contacts",
    });
    order.length = 0;
    getIdToken.mockClear();
    fireEvent.click(connect);

    await waitFor(() =>
      expect(resolveVerifiedPhoneNumber).toHaveBeenCalledTimes(1),
    );
    expect(mockSyncOneLocationContactSignals).toHaveBeenCalledWith(
      expect.objectContaining({
        source: googleSource,
        accountPhoneNumber: null,
        resolveAccountPhoneNumber: expect.any(Function),
        resolveIdToken: expect.any(Function),
      }),
    );
    await act(async () => {
      finishPhoneHydration?.("+919876543210");
    });

    await waitFor(() => expect(getIdToken).toHaveBeenCalledTimes(1));
    expect(order.slice(0, 2)).toEqual(["google", "firebase"]);
  });

  it("restores desktop onboarding after Google consent is closed", async () => {
    mockGoogleAvailability = () => "connectable";
    const cancelled = new Error("Google contact access was cancelled.");
    cancelled.name = "AbortError";
    mockRequestGoogleContactsToken.mockRejectedValueOnce(cancelled);

    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();
    const contactsPanel = await openReadyContactsPanel();
    fireEvent.click(
      within(contactsPanel).getByRole("button", { name: "Check my contacts" }),
    );

    await waitFor(() =>
      expect(mockRequestGoogleContactsToken).toHaveBeenCalledTimes(1),
    );
    expect(mockSyncOneLocationContactSignals).not.toHaveBeenCalled();
    const cancelledSheet = await screen.findByRole("dialog", { name: "Contact sync cancelled" });
    fireEvent.click(within(cancelledSheet).getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(
      within(contactsPanel).getByRole("button", { name: "Check my contacts" }),
    ).toBeEnabled();
    expect(screen.queryByText(/couldn't check your contacts/i)).toBeNull();
  });

  it("offers a user-gesture retry when Google sign-in is still loading", async () => {
    mockGoogleAvailability = () => "connectable";
    mockRequestGoogleContactsToken
      .mockRejectedValueOnce(
        new Error("Google Contacts is still getting ready. Try again."),
      )
      .mockResolvedValueOnce("google-token");

    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();
    const contactsPanel = await openReadyContactsPanel();
    fireEvent.click(
      within(contactsPanel).getByRole("button", { name: "Check my contacts" }),
    );

    expect(
      await screen.findByText(/Google Contacts is still getting ready/i),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose Google account" }));

    await waitFor(() =>
      expect(mockRequestGoogleContactsToken).toHaveBeenCalledTimes(2),
    );
    await waitFor(() =>
      expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(1),
    );
  });

  it("forces the Google account chooser when onboarding retries an empty Google read", async () => {
    // A silent retry re-reads the same (possibly empty) Google account, so an
    // empty read must offer the chooser. The first run stays silent; only the
    // explicit switcher run forces `select_account`.
    mockGoogleAvailability = () => "connectable";
    const emptyGoogleRead = () =>
      contactSyncOutcomeFixture({
        sourcePlatform: "google",
        matches: [],
        matchedUserIds: [],
        totalContacts: 0,
        readContactCount: 0,
        checkedContactCount: 0,
        matchedContactCount: 0,
        autoConnectedCount: 0,
        alreadyConnectedCount: 0,
        suppressedCount: 0,
      });
    // Scoped to this test's two runs only: a persistent mock would leak an
    // empty read into every later test in this file.
    mockSyncOneLocationContactSignals
      .mockResolvedValueOnce(emptyGoogleRead())
      .mockResolvedValueOnce(emptyGoogleRead());

    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();
    const contactsPanel = await openReadyContactsPanel();
    fireEvent.click(
      within(contactsPanel).getByRole("button", { name: "Check my contacts" }),
    );

    // The takeover results sheet opens over the panel; close it to reach
    // the inline empty state, the way a person would.
    const results = await screen.findByRole("dialog", {
      name: "Contact sync results",
    });
    fireEvent.click(
      within(results).getByRole("button", { name: "Close" }),
    );
    expect(
      await within(contactsPanel).findByText("No eligible contacts matched."),
    ).toBeTruthy();
    expect(mockRequestGoogleContactsToken).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      undefined,
    );

    fireEvent.click(
      await within(contactsPanel).findByRole("button", {
        name: "Check a different Google account",
      }),
    );
    await waitFor(() =>
      expect(mockRequestGoogleContactsToken).toHaveBeenCalledTimes(2),
    );
    expect(mockRequestGoogleContactsToken).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      { forceAccountPicker: true },
    );
  });

  it("keeps Google progress in front of onboarding until the named results are ready", async () => {
    mockGoogleAvailability = () => "connectable";
    let finishSync: (() => void) | null = null;
    mockSyncOneLocationContactSignals.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSync = () =>
            resolve(contactSyncOutcomeFixture({ sourcePlatform: "google" }));
        }),
    );

    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();
    const contactsPanel = await openReadyContactsPanel();
    fireEvent.click(
      within(contactsPanel).getByRole("button", { name: "Check my contacts" }),
    );

    expect(await screen.findByRole("dialog", { name: "Checking your Google contacts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();

    await act(async () => {
      finishSync?.();
    });
    const sheet = await screen.findByRole("dialog", {
      name: "Contact sync results",
    });
    expect(within(sheet).getByText("Asha Rao")).toBeInTheDocument();
    expect(within(sheet).getByText("Connected now")).toBeInTheDocument();
    expect(within(sheet).getByText("Already connected")).toBeInTheDocument();
    expect(within(sheet).getByText("Kept disconnected")).toBeInTheDocument();
    expect(mockSendConnectionRequest).not.toHaveBeenCalled();
  });

  it("keeps onboarding results and partial warnings while sheet retries run once", async () => {
    mockGoogleAvailability = () => "connectable";
    mockSyncOneLocationContactSignals.mockResolvedValueOnce(
      contactSyncOutcomeFixture({
        sourcePlatform: "google",
        limited: true,
        partial: true,
      }),
    );
    resumeReadyScreen();
    render(<OneLocationAgentPage />);
    await expectLocationInviteStep();
    const contactsPanel = await openReadyContactsPanel();
    fireEvent.click(
      within(contactsPanel).getByRole("button", { name: "Check my contacts" }),
    );

    const sheet = await screen.findByRole("dialog", {
      name: "Contact sync results",
    });
    expect(
      within(sheet).getByText("Only part of your contact list was checked."),
    ).toBeInTheDocument();
    expect(within(sheet).getByText("Connected now")).toBeInTheDocument();
    expect(within(sheet).getByText("Already connected")).toBeInTheDocument();
    expect(within(sheet).getByText("Kept disconnected")).toBeInTheDocument();
    await within(contactsPanel).findByText(
      "The contact source reported that this was not the full address book.",
    );

    let finishRetry!: (result: OneLocationContactSignalResult) => void;
    mockSyncOneLocationContactSignals.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRetry = resolve;
        }),
    );
    const retry = within(sheet).getByRole("button", { name: "Sync again" });
    await act(async () => {
      fireEvent.click(retry);
      fireEvent.click(retry);
    });
    expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("dialog", { name: "Checking your Google contacts" })).toBeTruthy();
    await act(async () => finishRetry(contactSyncOutcomeFixture({ sourcePlatform: "google" })));
    const updatedSheet = await screen.findByRole("dialog", { name: "Contact sync results" });
    expect(
      within(updatedSheet).getByRole("button", { name: "Done" }),
    ).toBeVisible();
    // Nobody here can be invited, so no dead Invite button is offered.
    expect(within(updatedSheet).queryByRole("button", { name: "Invite contacts" })).toBeNull();
    expect(
      within(updatedSheet).queryByRole("button", { name: "Sync again" }),
    ).toBeNull();
    expect(
      within(updatedSheet).queryByText("Only part of your contact list was checked."),
    ).toBeNull();
    await waitFor(() =>
      expect(
        within(contactsPanel).queryByText(
          "The contact source reported that this was not the full address book.",
        ),
      ).toBeNull(),
    );
  });

  it.each(["granted", "limited"] as const)(
    "resumes onboarding after Settings grants %s access and clears inline denial",
    async (state) => {
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("visible");
      mockContactsPermissionState.mockResolvedValue({ state: "denied" });
      mockSyncOneLocationContactSignals
        .mockRejectedValueOnce(
          new OneLocationContactSyncError("denied", "Contacts access is off."),
        )
        .mockResolvedValueOnce(
          contactSyncOutcomeFixture({
            limited: state === "limited",
            partial: state === "limited",
          }),
        );
      try {
        resumeReadyScreen();
        render(<OneLocationAgentPage />);
        await expectLocationInviteStep();
        const contactsPanel = await openReadyContactsPanel();
        fireEvent.click(
          within(contactsPanel).getByRole("button", {
            name: "Check my contacts",
          }),
        );
        const settings = await within(contactsPanel).findByRole("button", {
          name: "Open Settings",
        });
        await act(async () => fireEvent.click(settings));
        await waitFor(() =>
          expect(mockOpenContactPermissionSettings).toHaveBeenCalledTimes(1),
        );

        mockContactsPermissionState.mockResolvedValue({ state });
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          window.dispatchEvent(new Event("focus"));
        });
        const sheet = await screen.findByRole("dialog", {
          name: "Contact sync results",
        });
        expect(within(sheet).getByText("Asha Rao")).toBeInTheDocument();
        await within(contactsPanel).findByText("Connected now");
        expect(
          within(contactsPanel).queryByText(/does not have access/),
        ).toBeNull();
        expect(mockSyncOneLocationContactSignals).toHaveBeenCalledTimes(2);
      } finally {
        visibility.mockRestore();
      }
    },
  );

  /* ------------------------------------------------------------------ *
   * Live share continuity
   *
   * Choosing "1 hour" is a promise, and the screen has to keep showing it
   * being kept. Before this, the Now screen reported "Active shares: 1" and
   * nothing else — and for the first second or two after re-entering the
   * route, with the memory-only state snapshot expired, it reported 0.
   * ------------------------------------------------------------------ */

  /** Fixture grant `grant_1` ends at 08:00, so this leaves exactly 30 minutes. */
  const DURING_A_LIVE_SHARE = "2026-05-20T07:30:00.000Z";

  function multiGrantLocationState() {
    const current = locationState();
    const template = current.ownerGrants[0]!;
    return {
      ...current,
      ownerGrants: [
        {
          ...template,
          id: "grant_direct",
        },
        {
          ...template,
          id: "grant_circle",
          recipientUserId: "user_d",
          recipientDisplayName: "Investor D",
          recipientMaskedPhone: "******9911",
          recipientKeyId: "key_d",
          sourceCircleId: "circle_family",
          expiresAt: "2026-05-20T09:00:00.000Z",
        },
      ],
    };
  }

  function circleGrantChangeTimeButton(): HTMLElement {
    const circleRecipient = screen.getByText("Investor D");
    const circleRecipientRow = circleRecipient.closest(
      '[data-testid="settings-row"]',
    );
    expect(circleRecipientRow).not.toBeNull();
    return within(circleRecipientRow as HTMLElement).getByRole("button", {
      name: "Change end time for Investor D",
    });
  }

  function countdownSeconds(): number {
    const text =
      screen.getByTestId("one-location-live-share-countdown").textContent ?? "";
    const [minutes = "0", seconds = "0"] = text.split(":");
    return Number(minutes) * 60 + Number(seconds);
  }

  it("keeps banner and Manage sharing aligned when one of two lanes expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    const initial = locationState();
    const ordinary = { ...initial.ownerGrants[0]!, expiresAt: "2026-05-20T07:30:30.000Z" };
    const sms = { ...ordinary, id: "grant_sms", shareKind: "sos" as const, expiresAt: "2026-05-20T08:00:00.000Z" };
    mockGetState.mockResolvedValue({ ...initial, ownerGrants: [ordinary, sms] });
    let unmount: (() => void) | undefined;
    try {
      const view = render(<OneLocationAgentPage />);
      unmount = view.unmount;
      const { rerender } = view;
      await skipLocationEntryFlow();
      await screen.findByTestId("one-location-overlap-count");
      expect(screen.getByTestId("one-location-location-count")).toHaveTextContent("1 Location share");
      expect(screen.getByTestId("one-location-sms-count")).toHaveTextContent("1 SMS");
      await act(async () => { vi.advanceTimersByTime(31_000); });
      expect(screen.queryByTestId("one-location-location-count")).toBeNull();
      expect(screen.queryByTestId("one-location-overlap-count")).toBeNull();
      expect(screen.getByTestId("one-location-sms-count")).toHaveTextContent("1 SMS");
      mockLocationSearchParams("action=active-shares");
      rerender(<OneLocationAgentPage />);
      await screen.findByRole("heading", { name: "Active shares" });
      const lanes = screen.getAllByTestId("one-location-share-lane");
      expect(lanes).toHaveLength(1);
      expect(lanes[0]).toHaveAttribute("data-grant-id", "grant_sms");
    } finally {
      await act(async () => { unmount?.(); });
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }, 15000);

  it("does not reconstruct the final expired share while its refresh is pending", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    const initial = locationState();
    const grant = { ...initial.ownerGrants[0]!, expiresAt: "2026-05-20T07:30:10.000Z" };
    const live = { ...initial, ownerGrants: [grant] };
    let blockRefresh = false;
    const pending: Array<(value: ReturnType<typeof locationState>) => void> = [];
    mockGetState.mockImplementation(() => blockRefresh
      ? new Promise((resolve) => { pending.push(resolve); })
      : Promise.resolve(live));
    let unmount: (() => void) | undefined;
    try {
      const view = render(<OneLocationAgentPage />);
      unmount = view.unmount;
      await skipLocationEntryFlow();
      await screen.findByTestId("one-location-live-share");
      blockRefresh = true;
      await act(async () => { vi.advanceTimersByTime(12_000); });
      expect(screen.queryByTestId("one-location-live-share")).toBeNull();
      expect(pending.length).toBeGreaterThan(0);
      await act(async () => {
        blockRefresh = false;
        pending.forEach((resolve) => resolve({ ...initial, ownerGrants: [{ ...grant, status: "expired" }] }));
      });
    } finally {
      await act(async () => { unmount?.(); });
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }, 15000);

  it.each([true, false])("confirms Stop all, keeps its scope explicit and handles completion (success: %s)", async (succeeds) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    mockLocationSearchParams("action=active-shares");
    const initial = multiGrantLocationState();
    initial.ownerGrants.push({ ...initial.ownerGrants[0]!, id: "grant-sms", shareKind: "sos" });
    mockGetState.mockResolvedValue(initial);
    let finish!: () => void;
    mockRevokeAllOwnerGrants.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => succeeds ? resolve({ revokedCount: initial.ownerGrants.length,
        revokedGrantIds: initial.ownerGrants.map(grant => grant.id), revokedLinkIds: [] }) : reject(new Error("Could not confirm stop"));
    }));
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow({ expectMain: false });
      await screen.findByRole("heading", { name: "Active shares" });
      fireEvent.click(screen.getByRole("button", { name: "Stop all", exact: true }));
      const dialog = screen.getByRole("alertdialog", { name: "Stop all shares?" });
      expect(dialog).toHaveTextContent(
        "Stop 3 active shares with 2 people, including your active SMS alert.",
      );
      expect(dialog).toHaveTextContent(
        "Emergency contacts will stop receiving live updates and be notified that the alert ended.",
      );
      expect(dialog).toHaveTextContent("Public location links and nearby check-ins will stay active.");
      expect(mockRevokeAllOwnerGrants).not.toHaveBeenCalled();
      if (succeeds) {
        act(() => expect(unwindBackLayer("/one/location", new URLSearchParams("action=active-shares"))).toBe(true));
      } else fireEvent.click(within(dialog).getByRole("button", { name: "Keep sharing" }));
      expect(mockRevokeAllOwnerGrants).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Stop all", exact: true }));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop all", exact: true }));
      expect(mockRevokeAllOwnerGrants).toHaveBeenCalledExactlyOnceWith({
        vaultOwnerToken: expect.any(String), includeSos: true, includePublicLinks: false,
      });
      expect(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stopping…" })).toBeDisabled();
      act(() => expect(unwindBackLayer("/one/location", new URLSearchParams("action=active-shares"))).toBe(true));
      expect(screen.getByRole("alertdialog")).toBeVisible();
      expect(mockRevokeGrant).not.toHaveBeenCalled();
      if (succeeds) mockGetState.mockResolvedValue({ ...initial, ownerGrants: [] });
      await act(async () => finish());
      if (succeeds) {
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        await screen.findByText("No active shares");
        expect(screen.queryByRole("button", { name: "Stop all" })).toBeNull();
      } else {
        expect(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop all", exact: true })).toBeEnabled();
        expect(screen.queryByText("No active shares")).toBeNull();
      }
    } finally { vi.useRealTimers(); }
  });

  it("never understates precision as Nearby area alone on active-shares when SMS shares are active", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    mockLocationSearchParams("action=active-shares");
    LocationAccountSettingsResource.write(
      "user_a",
      normalizeLocationAccountSettings({
        sharing_state: "on",
        precision: "approximate",
      }),
    );
    const base = multiGrantLocationState();
    const smsOnlyState = {
      ...base,
      ownerGrants: base.ownerGrants.map((grant, idx) => ({
        ...grant,
        id: `grant-sms-${idx}`,
        shareKind: "sos" as const,
      })),
    };
    mockGetState.mockResolvedValue(smsOnlyState);
    try {
      const { unmount } = render(<OneLocationAgentPage />);
      await skipLocationEntryFlow({ expectMain: false });
      await screen.findByRole("heading", { name: "Active shares" });
      const activeShares = screen.getByTestId("one-location-active-shares");
      expect(activeShares).toHaveTextContent(
        "2 people can see your location · Exact spot.",
      );
      expect(activeShares).not.toHaveTextContent("Nearby area (~1 km)");
      unmount();

      const mixedState = {
        ...base,
        ownerGrants: [
          base.ownerGrants[0]!,
          { ...base.ownerGrants[1]!, id: "grant-sms-mixed", shareKind: "sos" as const },
        ],
      };
      mockGetState.mockResolvedValue(mixedState);
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow({ expectMain: false });
      await screen.findByRole("heading", { name: "Active shares" });
      const mixedActiveShares = screen.getByTestId("one-location-active-shares");
      expect(mixedActiveShares).toHaveTextContent(
        "2 people can see your location · Nearby area (~1 km) (SMS: exact spot).",
      );
      expect(
        within(mixedActiveShares).getAllByTestId(
          "one-location-share-lane-precision",
        ).map((node) => node.textContent),
      ).toEqual(expect.arrayContaining([" · Nearby area (~1 km)", " · Exact spot"]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("discloses active pins and SMS alerts in the Now Stop all confirmation dialog", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    mockLocationSearchParams("");
    const base = multiGrantLocationState();
    const stateWithPinAndSms = {
      ...base,
      ownerGrants: [
        base.ownerGrants[0]!,
        {
          ...base.ownerGrants[1]!,
          id: "grant-pin-1",
          shareKind: "pin" as const,
          shareMode: "static_pin" as const,
        },
        {
          ...base.ownerGrants[0]!,
          id: "grant-sms-now",
          recipientUserId: "user_sms_extra",
          recipientDisplayName: "Emergency Contact",
          shareKind: "sos" as const,
        },
      ],
    };
    mockGetState.mockResolvedValue(stateWithPinAndSms);
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow({ expectMain: false });
      const stopAllBtn = await screen.findByTestId(
        "one-location-live-share-stop-all",
      );
      fireEvent.click(stopAllBtn);
      const dialog = await screen.findByRole("alertdialog", {
        name: "Stop all shares?",
      });
      expect(dialog).toHaveTextContent("3 active shares with 3 people");
      expect(dialog).toHaveTextContent("1 shared pin");
      expect(dialog).toHaveTextContent("your active SMS alert");
      expect(dialog).toHaveTextContent(
        "Emergency contacts will stop receiving live updates and be notified that the alert ended.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("withholds cached Connection invite URL on cross-device mismatch and checks clipboard write result", async () => {
    mockLocationSearchParams("tab=links");
    const inviteA = {
      id: "invite_device_a",
      ownerUserId: "user_a",
      status: "active" as const,
      durationHours: 24,
      createdAt: "2026-08-16T09:00:00.000Z",
      expiresAt: "2026-08-17T09:00:00.000Z",
    };
    const inviteB = {
      id: "invite_device_b",
      ownerUserId: "user_a",
      status: "active" as const,
      durationHours: 24,
      createdAt: "2026-08-16T09:30:00.000Z",
      expiresAt: "2026-08-17T09:30:00.000Z",
    };

    // 1. Invite created on another device (no local URL): Copy and Share must be withheld, Revoke kept.
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      circleInvites: [inviteB],
    });
    const { unmount } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    const inviteCard = await screen.findByTestId(
      "one-location-links-invite-link",
    );
    expect(
      within(inviteCard).getByTestId("one-location-links-invite-unavailable"),
    ).toHaveTextContent(/another device/i);
    expect(
      within(inviteCard).queryByRole("button", { name: /Copy link/i }),
    ).toBeNull();
    expect(
      within(inviteCard).queryByRole("button", { name: /^Share$/i }),
    ).toBeNull();
    expect(
      within(inviteCard).getByRole("button", { name: /Revoke link/i }),
    ).toBeEnabled();
    unmount();

    // 2. Invite created locally on this device: failed clipboard write must NOT show "Copied".
    mockLocationSearchParams("action=invite");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      circleInvites: [],
    });
    mockCreateCircleInvite.mockResolvedValueOnce({
      invite: inviteA,
      inviteToken: "token_a",
      inviteUrl: "https://one.hussh.ai/invite/token_a",
    });
    mockCopyToClipboard.mockResolvedValueOnce(true);
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    fireEvent.click(await screen.findByRole("button", { name: "Create invite" }));
    await screen.findByTestId("one-location-invite-created-url");

    mockCopyToClipboard.mockResolvedValueOnce(false);
    const copyBtn = screen.getByRole("button", { name: /Copy link/i });
    fireEvent.click(copyBtn);
    await waitFor(() =>
      expect(mockCopyToClipboard).toHaveBeenCalledWith(
        "https://one.hussh.ai/invite/token_a",
      ),
    );
    expect(screen.queryByRole("button", { name: /^Copied$/i })).toBeNull();
  });

  it("guards Connection invite clipboard writes, notices, state, and refresh across an owner switch without remounting", async () => {
    mockLocationSearchParams("action=invite");
    const inviteA = {
      id: "invite_owner_a",
      ownerUserId: "user_a",
      status: "active" as const,
      durationHours: 24,
      createdAt: "2026-08-16T09:00:00.000Z",
      expiresAt: "2026-08-17T09:00:00.000Z",
    };
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      circleInvites: [],
    });
    let resolveCreate!: (value: {
      invite: typeof inviteA;
      inviteToken: string;
      inviteUrl: string;
    }) => void;
    mockCreateCircleInvite.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );

    const view = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    fireEvent.click(await screen.findByRole("button", { name: "Create invite" }));
    await waitFor(() => expect(mockCreateCircleInvite).toHaveBeenCalledTimes(1));

    // Switch active owner A -> B -> A without remounting while invite creation is still in flight.
    const priorAuth = mockUseRequireAuth.mock.results.at(-1)!.value;
    window.localStorage.setItem("one_location_onboarding_v2:user_b", "1");
    mockUseRequireAuth.mockReturnValue({
      ...priorAuth,
      userId: "user_b",
      user: { ...priorAuth.user, uid: "user_b" },
    });
    view.rerender(<OneLocationAgentPage />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Create invite" })).toBeEnabled(),
    );

    mockCopyToClipboard.mockClear();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    const stateCallsBeforeLateResolve = mockGetState.mock.calls.length;

    await act(async () => {
      resolveCreate({
        invite: inviteA,
        inviteToken: "token_owner_a",
        inviteUrl: "https://one.hussh.ai/invite/token_owner_a",
      });
      await Promise.resolve();
    });

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(mockGetState.mock.calls.length).toBe(stateCallsBeforeLateResolve);
    expect(screen.queryByTestId("one-location-invite-created-url")).toBeNull();
    expect(screen.getByRole("button", { name: "Create invite" })).toBeEnabled();

    // Switching back to user_a must also never resurrect the stale invite URL,
    // and an even later resolve from an earlier user_a epoch must still be rejected.
    mockUseRequireAuth.mockReturnValue(priorAuth);
    view.rerender(<OneLocationAgentPage />);
    expect(screen.queryByTestId("one-location-invite-created-url")).toBeNull();
    expect(screen.getByRole("button", { name: "Create invite" })).toBeEnabled();

    let resolveRoundTrip!: (value: {
      invite: typeof inviteA;
      inviteToken: string;
      inviteUrl: string;
    }) => void;
    mockCreateCircleInvite.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRoundTrip = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Create invite" }));
    await waitFor(() => expect(mockCreateCircleInvite).toHaveBeenCalledTimes(2));

    // Switch user_a -> user_b -> user_a while the second create is still in flight.
    mockUseRequireAuth.mockReturnValue({
      ...priorAuth,
      userId: "user_b",
      user: { ...priorAuth.user, uid: "user_b" },
    });
    view.rerender(<OneLocationAgentPage />);
    mockUseRequireAuth.mockReturnValue(priorAuth);
    view.rerender(<OneLocationAgentPage />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Create invite" })).toBeEnabled(),
    );

    mockCopyToClipboard.mockClear();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    const stateCallsBeforeRoundTripResolve = mockGetState.mock.calls.length;

    await act(async () => {
      resolveRoundTrip({
        invite: { ...inviteA, id: "invite_owner_a_old_epoch" },
        inviteToken: "token_owner_a_old_epoch",
        inviteUrl: "https://one.hussh.ai/invite/token_owner_a_old_epoch",
      });
      await Promise.resolve();
    });

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(mockGetState.mock.calls.length).toBe(stateCallsBeforeRoundTripResolve);
    expect(screen.queryByTestId("one-location-invite-created-url")).toBeNull();

    // Also guard in-flight copy notices when the active owner switches before clipboard resolves.
    mockCreateCircleInvite.mockResolvedValueOnce({
      invite: { ...inviteA, id: "invite_copy_guard" },
      inviteToken: "token_copy_guard",
      inviteUrl: "https://one.hussh.ai/invite/token_copy_guard",
    });
    mockCopyToClipboard.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Create invite" }));
    expect(
      await screen.findByTestId("one-location-invite-created-url"),
    ).toBeInTheDocument();

    let resolveCopy!: (copied: boolean) => void;
    mockCopyToClipboard.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCopy = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Copy link/i }));
    await waitFor(() => expect(resolveCopy).toBeDefined());

    mockUseRequireAuth.mockReturnValue({
      ...priorAuth,
      userId: "user_b",
      user: { ...priorAuth.user, uid: "user_b" },
    });
    view.rerender(<OneLocationAgentPage />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Create invite" })).toBeEnabled(),
    );

    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    await act(async () => {
      resolveCopy(true);
      await Promise.resolve();
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(["revoked", "expired"] as const)(
    "clears cached Connection invite URL without remounting when refresh confirms %s",
    async (terminalStatus) => {
      mockLocationSearchParams("action=invite");
      const inviteA = {
        id: `invite_${terminalStatus}_1`,
        ownerUserId: "user_a",
        status: "active" as const,
        durationHours: 24,
        createdAt: "2026-08-16T09:00:00.000Z",
        expiresAt: "2026-08-17T09:00:00.000Z",
      };
      mockGetState.mockResolvedValue({
        ...locationState(),
        ownerGrants: [],
        circleInvites: [],
      });
      mockCreateCircleInvite.mockResolvedValueOnce({
        invite: inviteA,
        inviteToken: `token_${terminalStatus}`,
        inviteUrl: `https://one.hussh.ai/invite/token_${terminalStatus}`,
      });
      mockCopyToClipboard.mockResolvedValueOnce(true);

      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow({ expectMain: false });
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());
      const createBtn = await screen.findByRole("button", {
        name: "Create invite",
      });

      // After create, the server confirms the invite active on refresh.
      mockGetState.mockResolvedValue({
        ...locationState(),
        ownerGrants: [],
        circleInvites: [inviteA],
      });
      fireEvent.click(createBtn);
      await waitFor(() => expect(mockCreateCircleInvite).toHaveBeenCalledTimes(1));
      expect(
        await screen.findByTestId("one-location-invite-created-url"),
      ).toBeInTheDocument();
      const callsAfterActiveRefresh = mockGetState.mock.calls.length;

      // Next refresh without remounting confirms revocation or expiry.
      mockGetState.mockResolvedValue({
        ...locationState(),
        ownerGrants: [],
        circleInvites: [{ ...inviteA, status: terminalStatus }],
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() =>
        expect(mockGetState.mock.calls.length).toBeGreaterThan(
          callsAfterActiveRefresh,
        ),
      );
      await waitFor(() =>
        expect(screen.queryByTestId("one-location-invite-created-url")).toBeNull(),
      );
      expect(screen.getByRole("button", { name: "Create invite" })).toBeEnabled();

      // A later refresh where the server omits the inactive row must NOT resurrect the cached URL.
      const callsAfterTerminalRefresh = mockGetState.mock.calls.length;
      mockGetState.mockResolvedValue({
        ...locationState(),
        ownerGrants: [],
        circleInvites: [],
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() =>
        expect(mockGetState.mock.calls.length).toBeGreaterThan(
          callsAfterTerminalRefresh,
        ),
      );
      expect(screen.queryByTestId("one-location-invite-created-url")).toBeNull();
      expect(screen.getByRole("button", { name: "Create invite" })).toBeEnabled();
    },
  );

  it.each([false, true])("keeps the duration dialog modal and restores its grant control (replaced trigger: %s)", async (replaceTrigger) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    mockLocationSearchParams("action=active-shares");
    mockGetState.mockResolvedValue(multiGrantLocationState());
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow({ expectMain: false });
      expect(
        await screen.findByRole("heading", { name: "Active shares" }),
      ).toBeTruthy();

      const changeTime = circleGrantChangeTimeButton();
      const shareRow = changeTime.closest('[data-testid="settings-row"]');
      expect(shareRow).not.toBeNull();
      const stop = within(shareRow as HTMLElement).getByRole("button", {
        name: "Stop the location share with Investor D",
      });
      expect(changeTime.closest('[data-grant-id="grant_circle"]')).toContainElement(stop);
      fireEvent.click(changeTime);

      const dialog = await screen.findByRole("dialog", {
        name: "Change end time",
      });
      expect(dialog).toHaveAttribute("aria-modal", "true");
      expect(
        document.querySelectorAll('[data-slot="dialog-overlay"]'),
      ).toHaveLength(1);
      expect(document.body).toHaveStyle({ pointerEvents: "none" });
      expect(dialog).toHaveStyle({ pointerEvents: "auto" });
      expect(document.querySelector('[data-slot="dialog-overlay"]')).toHaveClass(
        "[backdrop-filter:var(--app-scrim-filter)]",
      );
      expect(
        screen.getByTestId("one-location-active-shares"),
      ).toBeInTheDocument();
      expect(screen.queryByTestId("one-location-now-hub")).toBeNull();
      await waitFor(() =>
        expect(dialog).toContainElement(document.activeElement),
      );

      // A responsive category/comparison switch mounts a new control for the
      // same grant while the duration editor stays open.
      const returnTrigger = replaceTrigger ? changeTime.cloneNode(true) as HTMLElement : changeTime;
      if (replaceTrigger) changeTime.replaceWith(returnTrigger);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Change end time" }),
        ).toBeNull(),
      );
      await waitFor(() => expect(returnTrigger).toHaveFocus());
    } finally {
      vi.useRealTimers();
    }
  }, 15000);

  it("updates only the selected circle-sourced grant and merges it into state", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    mockLocationSearchParams("action=active-shares");

    const initial = multiGrantLocationState();
    const updatedCircleGrant = {
      ...initial.ownerGrants[1]!,
      // Production duration PATCHes serialize a table row without the identity
      // joins used by list_state. The cache merge must treat these nulls as
      // absent projections, not erase the person from the row.
      ownerDisplayName: null,
      ownerPhotoUrl: null,
      ownerMaskedPhone: null,
      recipientDisplayName: null,
      recipientPhotoUrl: null,
      recipientMaskedPhone: null,
      durationMode: "until_stopped" as const,
      durationHours: null,
      expiresAt: null,
    };
    const reconciled = {
      ...initial,
      ownerGrants: initial.ownerGrants.map((grant) =>
        grant.id === "grant_circle"
          ? {
              ...grant,
              durationMode: "until_stopped" as const,
              durationHours: null,
              expiresAt: null,
            }
          : grant,
      ),
    };
    let finishRefresh!: (value: typeof initial) => void;
    const pendingRefresh = new Promise<typeof initial>((resolve) => {
      finishRefresh = resolve;
    });
    mockGetState
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(pendingRefresh)
      .mockResolvedValue(reconciled);
    mockSetGrantDuration.mockResolvedValue(updatedCircleGrant);

    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow({ expectMain: false });
      expect(
        await screen.findByRole("heading", { name: "Active shares" }),
      ).toBeTruthy();

      // Hold a refresh that began before the mutation. Saving must publish the
      // PATCH result immediately, reject this stale response, then read again.
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(CONSENT_STATE_CHANGED_EVENT, {
            detail: { source: "one_location_notification" },
          }),
        );
      });
      await waitFor(() =>
        expect(mockGetState.mock.calls.length).toBeGreaterThanOrEqual(2),
      );

      fireEvent.click(circleGrantChangeTimeButton());
      const editor = await screen.findByTestId(
        "one-location-live-share-duration-editor",
      );
      fireEvent.click(
        within(editor).getByRole("combobox", { name: "New time" }),
      );
      fireEvent.click(
        await screen.findByRole("option", { name: "Until I stop" }),
      );
      fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

      await waitFor(() =>
        expect(mockSetGrantDuration).toHaveBeenCalledWith(
          expect.objectContaining({
            grantId: "grant_circle",
            durationMode: "until_stopped",
            durationHours: null,
          }),
        ),
      );
      expect(mockRevokeGrant).not.toHaveBeenCalled();
      expect(mockCreateGrant).not.toHaveBeenCalled();

      const { OneLocationStateResource } =
        await import("@/lib/one-location/one-location-state-resource");
      await waitFor(() => {
        const grants =
          OneLocationStateResource.peek("user_a")?.data.ownerGrants ?? [];
        expect(grants.find((grant) => grant.id === "grant_circle")).toEqual(
          expect.objectContaining({
            recipientDisplayName: "Investor D",
            recipientMaskedPhone: "******9911",
            durationMode: "until_stopped",
            durationHours: null,
            expiresAt: null,
          }),
        );
        expect(grants.find((grant) => grant.id === "grant_direct")).toEqual(
          expect.objectContaining({
            durationHours: 1,
            expiresAt: "2026-05-20T08:00:00.000Z",
          }),
        );
      });

      await act(async () => {
        finishRefresh(initial);
        await pendingRefresh;
      });
      await waitFor(() =>
        expect(mockGetState.mock.calls.length).toBeGreaterThanOrEqual(3),
      );
      await waitFor(() => {
        const circleGrant = OneLocationStateResource.peek(
          "user_a",
        )?.data.ownerGrants.find((grant) => grant.id === "grant_circle");
        expect(circleGrant).toEqual(
          expect.objectContaining({
            recipientDisplayName: "Investor D",
            durationMode: "until_stopped",
            expiresAt: null,
          }),
        );
      });
    } finally {
      await act(async () => {
        finishRefresh(initial);
        await pendingRefresh;
      });
      vi.useRealTimers();
    }
  }, 15000);

  it("uses the same exact-grant cache reconciliation for the governed duration action", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    const initial = multiGrantLocationState();
    const updatedCircleGrant = {
      ...initial.ownerGrants[1]!,
      ownerDisplayName: null,
      ownerPhotoUrl: null,
      ownerMaskedPhone: null,
      recipientDisplayName: null,
      recipientPhotoUrl: null,
      recipientMaskedPhone: null,
      durationMode: "timed" as const,
      durationHours: 2,
      expiresAt: "2026-05-20T09:30:00.000Z",
    };
    const reconciled = {
      ...initial,
      ownerGrants: initial.ownerGrants.map((grant) =>
        grant.id === "grant_circle"
          ? {
              ...grant,
              durationMode: "timed" as const,
              durationHours: 2,
              expiresAt: "2026-05-20T09:30:00.000Z",
            }
          : grant,
      ),
    };
    mockGetState.mockResolvedValue(initial);
    mockSetGrantDuration.mockResolvedValue(updatedCircleGrant);

    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());
      mockGetState.mockResolvedValue(reconciled);

      const changeDuration = resolveLocalOnboardingHandler(
        "location.change_share_duration",
      );
      expect(changeDuration).toBeTruthy();

      let result: Awaited<ReturnType<NonNullable<typeof changeDuration>>>;
      await act(async () => {
        result = await changeDuration!({
          person: "Investor D",
          duration_hours: "2",
        });
      });

      expect(result!).toMatchObject({ status: "succeeded" });
      expect(mockSetGrantDuration).toHaveBeenCalledWith(
        expect.objectContaining({
          grantId: "grant_circle",
          durationMode: "timed",
          durationHours: 2,
        }),
      );
      const { OneLocationStateResource } =
        await import("@/lib/one-location/one-location-state-resource");
      await waitFor(() => {
        const grants =
          OneLocationStateResource.peek("user_a")?.data.ownerGrants ?? [];
        expect(grants.find((grant) => grant.id === "grant_circle")).toEqual(
          expect.objectContaining({
            recipientDisplayName: "Investor D",
            durationHours: 2,
            expiresAt: "2026-05-20T09:30:00.000Z",
          }),
        );
        expect(grants.find((grant) => grant.id === "grant_direct")).toEqual(
          expect.objectContaining({ durationHours: 1 }),
        );
      });
    } finally {
      vi.useRealTimers();
    }
  }, 15000);

  it("keeps a running share on screen with a countdown that moves", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());

      const card = await screen.findByTestId("one-location-live-share");
      expect(within(card).getByText("Sharing with Trusted B")).toBeTruthy();

      const first = countdownSeconds();
      expect(first).toBeGreaterThan(29 * 60);
      expect(first).toBeLessThanOrEqual(30 * 60);

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(countdownSeconds()).toBeLessThanOrEqual(first - 5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the owner change a running share's time without stopping it", async () => {
    // The report: "I can only stop, can't increase or decrease the duration".
    // This is the whole path -- the control on the card, the editor it opens,
    // and the one call it makes -- against the same grant, which is the part
    // that matters: the share is edited, not ended and restarted.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());

      const card = await screen.findByTestId("one-location-live-share");
      const change = within(card).getByTestId(
        "one-location-live-share-change-time",
      );

      await act(async () => {
        fireEvent.click(change);
      });

      const editor = await screen.findByTestId(
        "one-location-live-share-duration-editor",
      );
      expect(
        within(editor).getByRole("combobox", { name: "New time" }),
      ).toHaveTextContent("Current · 30 min");

      await act(async () => {
        fireEvent.click(
          within(editor).getByTestId("one-location-live-share-duration-save"),
        );
      });

      // The dropdown opened on the 30 minutes this share has left and nothing
      // was touched, so there is nothing to save -- an untouched picker must not
      // spend a call or push the recipient an alert.
      expect(mockSetGrantDuration).not.toHaveBeenCalled();
      expect(mockRevokeGrant).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(
          screen.queryByTestId("one-location-live-share-duration-editor"),
        ).toBeNull(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the new time on the same grant, and never a stop", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());

      const card = await screen.findByTestId("one-location-live-share");
      await act(async () => {
        fireEvent.click(
          within(card).getByTestId("one-location-live-share-change-time"),
        );
      });
      const editor = await screen.findByTestId(
        "one-location-live-share-duration-editor",
      );

      // "Until I stop" is the largest increase there is, and the direction the
      // shorten-only endpoint refused outright. Drive the real dropdown rather
      // than setting component state directly.
      await act(async () => {
        fireEvent.click(
          within(editor).getByRole("combobox", { name: "New time" }),
        );
      });
      await act(async () => {
        fireEvent.click(
          await screen.findByRole("option", { name: "Until I stop" }),
        );
      });
      await act(async () => {
        fireEvent.click(
          within(editor).getByTestId("one-location-live-share-duration-save"),
        );
      });

      await waitFor(() =>
        expect(mockSetGrantDuration).toHaveBeenCalledWith(
          expect.objectContaining({
            grantId: "grant_1",
            durationHours: null,
            durationMode: "until_stopped",
          }),
        ),
      );
      // Extending must never go out as end-and-recreate: that hands the
      // recipient a new grant id and a share-ended alert.
      expect(mockRevokeGrant).not.toHaveBeenCalled();
      expect(mockCreateGrant).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  }, 15000);

  it("offers the five end-time choices in one compact dropdown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());

      const card = await screen.findByTestId("one-location-live-share");
      await act(async () => {
        fireEvent.click(
          within(card).getByTestId("one-location-live-share-change-time"),
        );
      });
      const editor = await screen.findByTestId(
        "one-location-live-share-duration-editor",
      );

      const durationSelect = within(editor).getByRole("combobox", {
        name: "New time",
      });
      expect(durationSelect).toBeInTheDocument();
      for (const label of [
        "15 min",
        "1 hour",
        "2 hours",
        "4 hours",
        "Until I stop",
      ]) {
        expect(within(editor).queryByRole("button", { name: label })).toBeNull();
      }
      fireEvent.click(durationSelect);
      for (const label of [
        "15 min",
        "1 hour",
        "2 hours",
        "4 hours",
        "Until I stop",
      ]) {
        expect(await screen.findByRole("option", { name: label })).toBeTruthy();
      }
      expect(screen.queryByRole("option", { name: "8 hours" })).toBeNull();
      expect(screen.queryByRole("option", { name: "Custom" })).toBeNull();

      await act(async () => {
        fireEvent.click(
          await screen.findByRole("option", { name: "2 hours" }),
        );
      });
      await act(async () => {
        fireEvent.click(
          within(editor).getByTestId("one-location-live-share-duration-save"),
        );
      });

      await waitFor(() =>
        expect(mockSetGrantDuration).toHaveBeenCalledWith(
          expect.objectContaining({
            grantId: "grant_1",
            durationHours: 2,
          }),
        ),
      );
      // Same grant, still. Changing a length must not read as end-and-restart.
      expect(mockRevokeGrant).not.toHaveBeenCalled();
      expect(mockCreateGrant).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  }, 15000);

  it("remembers the running share on the device, and only ids and times", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    try {
      render(<OneLocationAgentPage />);
      await skipLocationEntryFlow();
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());

      await waitFor(() => {
        const raw = window.localStorage.getItem(
          "one_location_live_share_v1:user_a",
        );
        expect(raw).toBeTruthy();
        // Still only ids and times. `recipientUserId` joins the record
        // because the count on the status card is a HEADCOUNT and a headcount
        // needs the head -- one person holding both an ordinary share and an
        // SOS share is one person. It is an opaque id the device already
        // holds, which is exactly the standard `grantId` meets: no name, no
        // number, no coordinates, no token.
        expect(JSON.parse(raw ?? "[]")).toEqual([
          {
            grantId: "grant_1",
            recipientUserId: "user_b",
            shareKind: "share",
            startedAt: expect.any(String),
            expiresAt: "2026-05-20T08:00:00.000Z",
          },
        ]);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the running share on re-entry before the network answers", async () => {
    // The regression this fixes: the state snapshot is memory-only and expires
    // after a minute, so coming back to Location a few minutes later rendered a
    // screen that believed nothing was live until getState resolved.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    try {
      window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
      window.localStorage.setItem(
        "one_location_live_share_v1:user_a",
        JSON.stringify([
          {
            grantId: "grant_1",
            startedAt: "2026-05-20T07:00:00.000Z",
            expiresAt: "2026-05-20T08:00:00.000Z",
          },
        ]),
      );
      mockGetState.mockImplementation(() => new Promise(() => {}));

      render(<OneLocationAgentPage />);

      const card = await screen.findByTestId("one-location-live-share");
      // No server state means no names — the count still has to be true.
      expect(within(card).getByText("Sharing with 1 person")).toBeTruthy();
      expect(countdownSeconds()).toBeGreaterThan(29 * 60);
      expect(within(card).queryByTestId("one-location-live-share-audience")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resurrect a share the server has already stopped", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(DURING_A_LIVE_SHARE));
    try {
      window.localStorage.setItem("one_location_onboarding_v2:user_a", "1");
      window.localStorage.setItem(
        "one_location_live_share_v1:user_a",
        JSON.stringify([
          {
            grantId: "grant_1",
            startedAt: "2026-05-20T07:00:00.000Z",
            expiresAt: "2026-05-20T08:00:00.000Z",
          },
        ]),
      );
      mockGetState.mockResolvedValue({ ...locationState(), ownerGrants: [] });

      render(<OneLocationAgentPage />);
      await waitFor(() => expect(mockGetState).toHaveBeenCalled());

      await waitFor(() =>
        expect(screen.queryByTestId("one-location-live-share")).toBeNull(),
      );
      await waitFor(() =>
        expect(
          window.localStorage.getItem("one_location_live_share_v1:user_a"),
        ).toBeNull(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The Links tab after a reload.
   *
   * The share token used to be returned exactly once, at creation, and nothing
   * could recover it -- so a returning session knew a link was live and had
   * nothing to copy. Copy and Share early-returned with no toast, and the tab
   * shipped a button that did nothing. The server now derives the token from
   * the invite's own id and hands the URL back on every read.
   */
  function activePublicInvite(overrides: Record<string, unknown> = {}) {
    return {
      id: "public-invite-1",
      ownerUserId: "user_a",
      status: "active",
      durationHours: 1,
      expiresAt: new Date(Date.now() + 45 * 60 * 1000).toISOString(),
      createdAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      publicUrl: "/one/location/view/derived-token-abc",
      ...overrides,
    };
  }

  it("hands back a link made in an earlier session", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite()],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Copy link/i }));

    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalled());
    // The whole point: something real reaches the clipboard, and it is the
    // token the server derived rather than an empty string.
    expect(String(mockCopyToClipboard.mock.calls[0][0])).toContain(
      "derived-token-abc",
    );
  });

  it.each([404, 410])("self-heals a server-confirmed stale public-link heartbeat after HTTP %s", async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite()],
    });
    mockRefreshPublicInviteLocation.mockImplementation(async () => {
      mockGetState.mockResolvedValue({ ...locationState(), publicInvites: [] });
      throw new ApiError("Link is no longer active", status, {
        detail: { code: "LOCATION_PUBLIC_INVITE_NOT_ACTIVE" },
      });
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockRefreshPublicInviteLocation).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Copy link/i })).toBeNull(),
    );

    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(mockRefreshPublicInviteLocation).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: /^Create link$/i })).toBeTruthy();
  });

  it("keeps a valid public link and retries a transient heartbeat failure", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite()],
    });
    mockRefreshPublicInviteLocation.mockRejectedValue(
      new ApiError("Temporary outage", 503),
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockRefreshPublicInviteLocation).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    expect(await screen.findByText("Public location link")).toBeTruthy();

    await act(async () => { vi.advanceTimersByTime(25_000); });
    await waitFor(() =>
      expect(mockRefreshPublicInviteLocation.mock.calls.length).toBeGreaterThan(1),
    );
    expect(screen.getByRole("button", { name: /Copy link/i })).toBeTruthy();
  });

  it.each([404, 410])("keeps publishing after an untyped HTTP %s", async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite()],
    });
    mockRefreshPublicInviteLocation.mockRejectedValue(
      new ApiError("Temporary routing failure", status),
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockRefreshPublicInviteLocation).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    await act(async () => { vi.advanceTimersByTime(25_000); });
    await waitFor(() =>
      expect(mockRefreshPublicInviteLocation.mock.calls.length).toBeGreaterThan(1),
    );
    expect(screen.getByRole("button", { name: /Copy link/i })).toBeTruthy();
  });

  it("keeps a server-active link and its controls when the device clock is fast", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite({
        expiresAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      })],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockRefreshPublicInviteLocation).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    expect(screen.getByRole("button", { name: /Copy link/i })).toBeTruthy();
  });

  it("does not say copied when clipboard denies the public link", async () => {
    mockCopyToClipboard.mockResolvedValueOnce(false);
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite()],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Copy link/i }));

    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalled());
    expect(toast.error).toHaveBeenCalledWith(
      "Could not copy the public location link.",
    );
    expect(screen.getByRole("button", { name: /Copy link/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Copied/i })).toBeNull();
  });

  it("shares the link as a live location, not as an invitation", async () => {
    // The share sheet used to carry "Join my Location circle" — copy for a
    // different object entirely (a Circle invite asks a named person to join
    // something, and lasts a day). This link asks for nothing: it shows the
    // recipient where the sender is, right now.
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite()],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", {value: share, configurable:true});
    try {
      fireEvent.click(screen.getByRole("button", {name:/^Share$/}));
      await waitFor(()=>expect(share).toHaveBeenCalledOnce());
      expect(mockCopyToClipboard).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator,"share");
    }
    const shared = JSON.stringify(share.mock.calls[0]);
    expect(shared).toContain("View my live location on One");
    expect(shared).not.toContain("Join my Location circle");
    expect(shared).toContain("/one/location/view/derived-token-abc");
    expect(shared).not.toContain("/one/location/request/");
  });

  it("rewrites a pre-rename link before it is shared again", async () => {
    // A row minted before the path moved still carries /request. Copying it
    // verbatim would put the old shape back into circulation long after the
    // app stopped producing it.
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [
        activePublicInvite({
          publicUrl: "/one/location/request/legacy-token-xyz",
        }),
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Copy link/i }));

    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalled());
    const copied = String(mockCopyToClipboard.mock.calls[0][0]);
    expect(copied).toContain("/one/location/view/legacy-token-xyz");
    expect(copied).not.toContain("/one/location/request/");
  });

  it("offers no way to make a second link while one is live", async () => {
    // Two are independently resolvable, revoking the visible one leaves the
    // other watching, and the tab can only ever show the newest. Ending this
    // one is the way to a different one.
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite()],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Create link$/i })).toBeNull();
    expect(screen.queryByText("Duration")).toBeNull();
    // Ending it stays reachable -- that is the only exit.
    const revoke = screen.getByRole("button", { name: /Revoke link/i });
    expect(revoke.parentElement).not.toHaveClass("border-t");
    const liveLinkGroup = screen.getByTestId(
      "one-location-links-temporary-link",
    );
    const liveLinkRows = liveLinkGroup.querySelector(
      '[data-ui-role="grouped-card"] > div',
    );
    expect(liveLinkRows).toHaveClass("divide-y-0");
    expect(liveLinkRows).not.toHaveAttribute("data-inset-separators");
  });

  it("removes revoked link actions even when refreshing the workspace fails", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite({ publicUrl: "/one/location/view/neelesh.derived-token-abc" })],
    });
    // The service unwraps the API's invite envelope before returning.
    mockRevokePublicInvite.mockResolvedValue({ status: "revoked" });
    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    expect(await screen.findByRole("button", { name: /Copy link/i })).toBeTruthy();
    mockGetState.mockRejectedValue(new Error("State refresh unavailable"));
    fireEvent.click(screen.getByRole("button", { name: /Revoke link/i }));
    expect(mockRevokePublicInvite).not.toHaveBeenCalled();
    const revokeDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(revokeDialog).getByRole("button", { name: /Revoke link/i }));
    await waitFor(() => expect(mockRevokePublicInvite).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Copy link$/i })).toBeNull());
    expect(screen.queryByRole("button", { name: /^Share$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^Create link$/i })).toBeTruthy();
  });

  it("lets a link whose URL cannot be recovered be stopped", async () => {
    // Minted before the token was derivable. Copy and Share would be dead
    // controls, so they are not offered -- but the link is still out there
    // watching, so ending it cannot be a dead end.
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite({ publicUrl: undefined })],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Stop link/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Copy link$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Share$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Create link$/i })).toBeNull();
  });

  it("brings a bookmarked temp-link URL to the Links tab", async () => {
    // The screen did not go away, it became the tab. "That's no longer there."
    // would be a lie, and a confusing one on the screen that now owns it.
    mockSearchParams.toString = () => "action=temp-link";
    mockSearchParamsGet.mockImplementation((key: string) =>
      key === "action" ? "temp-link" : null,
    );

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(
        expect.stringContaining("view=links"),
        expect.anything(),
      ),
    );
    const replaced = String(mockRouterReplace.mock.calls.at(-1)?.[0] ?? "");
    expect(replaced).not.toContain("action=temp-link");
  });

  it("brings the create form back when the link runs out", async () => {
    const expiresAt = new Date(Date.now() + 250).toISOString();
    let serverExpired = false;
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      publicInvites: [activePublicInvite({
        expiresAt,
        status: serverExpired ? "expired" : "active",
      })],
    }));

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    expect(await screen.findByText("Public location link")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Create link$/i })).toBeNull();

    // Real time, not fake. This suite's setup awaits real promises, and fake
    // timers -- even advancing ones -- leave `waitFor` running on a clock the
    // test controls, which hangs rather than fails. The expiry above is a few
    // hundred milliseconds out, so waiting it out for real is cheaper than the
    // machinery to pretend.
    //
    // `visibilitychange` is the same hook a phone uses coming back from
    // background, and the page listens for it precisely so a screen that has
    // been away does not wait out the next 30s tick.
    await new Promise((resolve) => setTimeout(resolve, 400));
    serverExpired = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(await screen.findByText("Duration")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Create link$/i })).toBeTruthy();
  });

  it("clears a just-created URL after the server confirms its expiry", async () => {
    const expiresAt = new Date(Date.now() + 250).toISOString();
    let phase: "before" | "active" | "expired" = "before";
    mockGetState.mockImplementation(async () => ({
      ...locationState(),
      publicInvites: phase === "before" ? [] : [activePublicInvite({
        expiresAt,
        status: phase === "expired" ? "expired" : "active",
      })],
    }));
    mockCreatePublicInvite.mockResolvedValue({
      invite: activePublicInvite({ expiresAt }),
      publicUrl: "/one/location/view/derived-token-abc",
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await openTemporaryLinkFlow();
    phase = "active";
    fireEvent.click(screen.getByRole("button", { name: /^Create link$/i }));

    const review = await screen.findByRole("alertdialog");
    expect(review).toHaveTextContent(/Anyone with the link can see your live location for 60 minutes/);
    expect(mockCreatePublicInvite).not.toHaveBeenCalled();
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", {name:"Share for 60 minutes"}));
    expect(await screen.findByRole("button", { name: /Copy link/i })).toBeTruthy();
    await waitFor(() => expect(mockGetState.mock.calls.length).toBeGreaterThan(1));

    await new Promise((resolve) => setTimeout(resolve, 400));
    phase = "expired";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(await screen.findByRole("button", { name: /^Create link$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Copy link/i })).toBeNull();
  });

  it("does not expire a link the server sent without an expiry", async () => {
    // A missing timestamp is not evidence the link has run out. Treating it as
    // expired would hide a working link and offer to make a second.
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [activePublicInvite({ expiresAt: undefined })],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Create link$/i })).toBeNull();
  });

  it("treats a link that expired before the tab opened as gone", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      publicInvites: [
        activePublicInvite({
          status: "expired",
          expiresAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        }),
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Links" }));

    expect(await screen.findByText("Public location link")).toBeTruthy();
    expect(screen.getByText("Duration")).toBeTruthy();
  });

  it("keeps the primary Now Share location CTA at a 44px minimum touch target", async () => {
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() => expect(mockGetState).toHaveBeenCalled());

    const shareButton = screen.getByRole("button", { name: /^Share location$/i });
    expect(shareButton.className).toContain("min-h-11");
  });

  it("renders PlaceRatings for ?action=ratings deep links without redirecting to ?view=now", async () => {
    mockLocationSearchParams("action=ratings");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    await waitFor(() =>
      expect(
        screen.getByTestId("one-location-place-ratings"),
      ).toBeInTheDocument(),
    );
    expect(mockRouterReplace).not.toHaveBeenCalledWith(
      "/one/location?view=now",
      { scroll: false },
    );
  });

  it("strips unrecognized ?action= slugs cleanly back to ?view=now", async () => {
    mockLocationSearchParams("action=nonexistent-retired-slug");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(
        "/one/location?view=now",
        { scroll: false },
      ),
    );
  });

  it("supports legacy ?tab=people deep links and normalizes them to ?view=people", async () => {
    mockLocationSearchParams("tab=people");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow();
    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(
        "/one/location?view=people",
        { scroll: false },
      ),
    );
  });

  it("asks for confirmation before stopping a single active share in Manage and keeps sharing on cancel", async () => {
    mockLocationSearchParams("action=active-shares");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [
        {
          id: "grant_single_confirm",
          ownerUserId: "user_a",
          recipientUserId: "user_b",
          recipientDisplayName: "Ankit Kumar Singh",
          status: "active",
          precision: "exact",
          durationMode: "timed",
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          createdAt: new Date().toISOString(),
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });

    const stopBtn = await screen.findByRole("button", {
      name: /Stop the location share with Ankit Kumar Singh/i,
    });
    fireEvent.click(stopBtn);

    expect(mockRevokeGrant).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Stop sharing with Ankit Kumar Singh?");
    expect(dialog.textContent).toContain("exact spot");

    // Cancelling keeps sharing intact.
    fireEvent.click(within(dialog).getByRole("button", { name: /Keep sharing/i }));
    expect(mockRevokeGrant).not.toHaveBeenCalled();

    // Confirming revokes the grant.
    fireEvent.click(
      screen.getByRole("button", {
        name: /Stop the location share with Ankit Kumar Singh/i,
      }),
    );
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: /Stop sharing/i }));

    await waitFor(() =>
      expect(mockRevokeGrant).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        grantId: "grant_single_confirm",
      }),
    );
  });

  it("shows SMS Circle as contact count rather than owner-inclusive people count in Auto-approve", async () => {
    mockLocationSearchParams("action=settings");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      circles: [
        {
          id: "circle_sms_contacts",
          name: "SMS Circle",
          kind: "other",
          role: "owner",
          memberCount: 4,
          memberLimit: 10,
          isSystem: true,
          systemKind: "sms",
        },
      ],
      autoApprovePreference: {
        enabled: false,
        scope: null,
        enabledAt: null,
        ruleVersion: 0,
      },
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });
    expect(
      await screen.findByRole("heading", { name: "Settings" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("switch", { name: "Auto-approve requests" }),
    );
    const scopeDialog = await screen.findByRole("dialog");
    expect(scopeDialog.textContent).toContain("3 contacts");
    expect(scopeDialog.textContent).not.toContain("4 people");
    // Default duration for a fresh rule is 1 hour, not No limit.
    expect(
      within(scopeDialog).getByRole("button", { name: "1 hour" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("filters circles in ShareFlow when searching for a person", async () => {
    mockLocationSearchParams("action=share");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
      circles: [
        {
          id: "circle_family_filter",
          name: "Family",
          kind: "family",
          role: "owner",
          memberCount: 3,
          memberLimit: 20,
        },
        {
          id: "circle_ankit_crew",
          name: "Ankit Crew",
          kind: "friends",
          role: "owner",
          memberCount: 2,
          memberLimit: 20,
        },
      ],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });

    const searchInput = await screen.findByRole("searchbox");
    expect(screen.getByText("Family")).toBeInTheDocument();
    expect(screen.getByText("Ankit Crew")).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "Ankit" } });
    expect(screen.queryByText("Family")).not.toBeInTheDocument();
    expect(screen.getByText("Ankit Crew")).toBeInTheDocument();
  });

  it("clears stale Ask selection when closing AskFlow so reopening starts empty", async () => {
    window.sessionStorage.setItem(
      "hushh:one-location:ask-draft",
      JSON.stringify({
        search: "",
        selectedOwnerIds: ["user_b"],
        requestMessage: "Where are you?",
        reason: "Meeting up",
      }),
    );
    mockLocationSearchParams("action=ask");
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });

    // Continue from Step 1 to Step 2, then Cancel to close the flow and clear the draft.
    const continueBtn = await screen.findByRole("button", { name: /^Continue$/i });
    fireEvent.click(continueBtn);
    const cancelBtn = await screen.findByRole("button", { name: /^Cancel$/i });
    fireEvent.click(cancelBtn);
    await waitFor(() =>
      expect(
        window.sessionStorage.getItem("hushh:one-location:ask-draft"),
      ).toBeNull(),
    );
  });

  it("keeps Location off and reads no position on Timed Pause Resume when prior state was off or unknown, while restoring Location on when it was on before pausing", async () => {
    const {
      writeTimedPauseRestorePreviewPreference,
      readOneLocationControlState,
    } = await import("@/lib/one-location/location-control-state");

    const pausedSettings = normalizeLocationAccountSettings({
      sharing_state: "on",
      is_paused: true,
      paused_until: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const resumedSettings = normalizeLocationAccountSettings({
      sharing_state: "on",
      is_paused: false,
      paused_until: null,
    });
    mockPauseLocationUpdates.mockResolvedValue(pausedSettings);
    mockResumeLocationUpdates.mockResolvedValue(resumedSettings);
    mockGetPermissionState.mockResolvedValue({
      state: "granted",
      precise: true,
      background: "available",
      locationServicesEnabled: true,
    });
    mockGetState.mockResolvedValue({
      ...locationState(),
      ownerGrants: [],
    });

    // Case 1: Location off, permission granted, pause, clear saved flag, Resume.
    // Switch must stay off and no location may be read.
    mockLocationSearchParams("action=settings");
    const { rerender, unmount } = render(<OneLocationAgentPage />);
    await skipLocationEntryFlow({ expectMain: false });

    const pause1hBtn = await screen.findByTestId("one-location-pause-1h-btn");
    fireEvent.click(pause1hBtn);
    await waitFor(() => expect(mockPauseLocationUpdates).toHaveBeenCalledTimes(1));

    // Simulate unknown prior state (cleared flag or pause created on another device).
    writeTimedPauseRestorePreviewPreference("user_a", null);
    mockCaptureCurrentPosition.mockClear();
    mockBusEnsure.mockClear();

    mockLocationSearchParams("");
    rerender(<OneLocationAgentPage />);
    const nowBanner = await screen.findByTestId("one-location-now-paused-banner");
    expect(nowBanner.textContent).toContain("Updates paused until");
    expect(nowBanner.textContent).toContain("SMS alerts (Save My Soul) stay ready.");
    const nowResumeBtn = screen.getByTestId("one-location-now-paused-banner-resume");
    expect(nowResumeBtn.className).toContain("min-h-11");

    fireEvent.click(nowResumeBtn);
    await waitFor(() => expect(mockResumeLocationUpdates).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByTestId("one-location-now-paused-banner")).toBeNull(),
    );

    expect(
      screen.getByRole("switch", { name: "Turn location on" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Location off")).toBeTruthy();
    expect(readOneLocationControlState("user_a").paused).toBe(false);
    expect(readOneLocationControlState("user_a").selfPreviewEnabled).toBe(false);
    expect(mockCaptureCurrentPosition).not.toHaveBeenCalled();
    expect(mockBusEnsure).not.toHaveBeenCalled();

    // Case 2: Location on before pausing, then pause, then Resume -> switch comes back on.
    fireEvent.click(screen.getByRole("switch", { name: "Turn location on" }));
    await waitFor(() => expect(screen.getByText("Location on")).toBeTruthy());

    mockLocationSearchParams("action=settings");
    rerender(<OneLocationAgentPage />);
    const pauseAgainBtn = await screen.findByTestId("one-location-pause-1h-btn");
    fireEvent.click(pauseAgainBtn);
    await waitFor(() => expect(mockPauseLocationUpdates).toHaveBeenCalledTimes(2));

    mockLocationSearchParams("");
    rerender(<OneLocationAgentPage />);
    expect(await screen.findByText("Location off")).toBeTruthy();
    const resumeAgainBtn = await screen.findByTestId(
      "one-location-now-paused-banner-resume",
    );
    fireEvent.click(resumeAgainBtn);
    await waitFor(() => expect(mockResumeLocationUpdates).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Turn location off" }),
      ).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.getByText("Location on")).toBeTruthy();
    expect(readOneLocationControlState("user_a").selfPreviewEnabled).toBe(true);
    unmount();
  });
});
