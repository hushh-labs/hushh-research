"use client";

import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction,
} from "@/components/ui/alert-dialog";
import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import { syncCoarseClock, useCoarseClock } from "@/lib/perf/use-periodic-task";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { prepareCircleManagement, verifyCircleManagementReceipt, circleManagementResult,
  type CircleManagementAction, type CircleManagementBinding } from "@/lib/one-location/command-circle-management";
import { OwnerOperationGate, SosOperationGate, stopSosOnServer } from "@/lib/one-location/command-sos";
import { locationConnectionPrerequisite } from "@/lib/one-location/command-connection";
import { prepareCircleMembership, executeCircleMembership, type CircleMembershipBinding } from "@/lib/one-location/command-circle-membership";
import { prepareLocationAudience, resolveAuthoritativePreparedAudience } from "@/lib/one-location/command-audience";
import { pendingAudienceBinding } from "@/lib/one-location/command-continuation";
import { preparePublicLink, verifyPublicLinkReceipt, findReviewedPublicLink, type PublicLinkBinding, type PublicLinkAction } from "@/lib/one-location/command-public-links";
import { prepareCommandPeople, readAllCommandPeople } from "@/lib/one-location/command-preparation";
import { resolveRequestApprovalDuration } from "@/lib/one-location/approve-duration-options";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { useRouter, useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import { LOCATION_CHAT_SETUP_PARAM } from "@/lib/agent/location-chat-setup-handoff";
import type { LocationChatSetupIntroProps } from "@/components/location/setup/location-chat-setup-journey";

import type { LucideIcon } from "@/components/icons";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock3,
  ContactsBookIcon,
  Copy,
  ExternalLink,
  Hand,
  Loader2,
  LocateFixed,
  MapPin,
  Pencil,
  Plus,
  RefreshCw,
  Route,
  Search,
  Send,
  ShieldCheck,
  UserPlus,
  UserRoundCheck,
  UsersRound,
  X,
} from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { PageHeader } from "@/components/app-ui/page-sections";
import { CapabilityExploreCard } from "@/components/onboarding/setup/capability-explore-card";
import {
  OneLocationOnboardingFlow as OneLocationOnboardingExperience,
  type OnboardingCircleInvite,
  type OnboardingContactSyncResult,
} from "@/components/one-location/onboarding/one-location-onboarding-flow";

import { LocationTypographyProvider } from "@/components/one-location/redesign/location-typography";
const SaveLocationModal = dynamic(
  () =>
    import("@/components/one-location/onboarding/save-location-modal").then(
      (mod) => mod.SaveLocationModal,
    ),
  { ssr: false },
);
import type { PickedLocation } from "@/components/one-location/onboarding/location-picker-map";
import {
  addSavedLocation,
  defaultLabelForCategory,
  DuplicateSavedLocationError,
  LOCATION_PKM_DOMAIN,
  loadSavedLocations,
  removeSavedLocation,
  updateSavedLocation,
  type SavedLocation,
  type SavedLocationCategory,
} from "@/lib/one-location/saved-locations";
import { usePkmDomainChangeRevision } from "@/lib/pkm/use-pkm-domain-change-revision";
import {
  buildSavedLocationAddress,
  type SavedLocationAddressDetails,
} from "@/lib/one-location/saved-location-address";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { prepareAutoApprovalCommand } from "@/lib/one-location/command-settings";
import { GOOGLE_MAPS_RENDERER_CONSENT_VERSION } from "@/lib/one-location/map-renderer-consent";

import {
  useLocalOnboardingActionHandler,
  type LocalOnboardingActionResult,
  type LocalActionPreparation,
  type LocalActionResources,
  type LocalActionContinuation,
  type LocalOnboardingActionContext,
} from "@/lib/agent/local-onboarding-actions";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import {
  VOICE_CONFIRM_DATA_KEY,
  VOICE_DISAMBIGUATION_DATA_KEY,
} from "@/lib/finance/actions/voice-action-card";
import { getKaiActionById } from "@/lib/finance/actions/finance-action-gateway";
import { deriveLocationVoiceActions } from "@/lib/voice/location-voice-actions";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";

import { useRequireAuth } from "@/hooks/use-auth";
import { useEffectiveAvatarUrl } from "@/hooks/use-effective-avatar-url";

type LocationTab = "compose" | "activity";

const LOCATION_TAB_PARAM = "tab";
const LOCATION_TAB_OPTIONS: { value: LocationTab; label: string }[] = [
  { value: "compose", label: "Share & Request" },
  { value: "activity", label: "Activity" },
];

function normalizeLocationTab(value: string | null | undefined): LocationTab {
  return value === "activity" ? "activity" : "compose";
}

/**
 * Renders children into a portal attached to document.body, escaping any
 * ancestor stacking context. The app shell wraps page content in a
 * `position: relative; z-10` scroll root (providers.tsx), which would otherwise
 * trap a descendant overlay's z-index beneath the global chrome (agent bar /
 * bottom nav). Mounting to <body> lets a full-screen takeover sit above all
 * chrome. SSR-safe: renders nothing until mounted on the client.
 */
function BodyPortal({ children }: { children: ReactNode }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  if (!mounted || typeof document === "undefined") return null;
  return createPortal(children, document.body);
}

import { HushhContacts, HushhLocation } from "@/lib/capacitor";
import type { HushhLocationPermissionState } from "@/lib/capacitor";
import { ContactDiscoverabilityConsentDialog } from "@/components/connections/contact-discoverability-consent-dialog";
import {
  formatPhoneLastFourHint,
  hasHumanPersonName,
  isContactOnlyPersonName,
} from "@/lib/connections/person-label";
import {
  googleContactsAvailability,
} from "@/lib/contacts/google-people-source";
import {
  preloadGoogleContactsAuth,
} from "@/lib/contacts/google-contacts-token";
import {
  resolveContactSourceProbeFailure,
  shouldUseGoogleContactsFallbackBeforeProbe,
} from "@/lib/contacts/contact-source-availability";
import { createContactSyncAccountPhoneResolver } from "@/lib/contacts/contact-sync-identity";
import { useContactDiscoverabilityConsent } from "@/lib/contacts/use-contact-discoverability-consent";
import { isWeb } from "@/lib/capacitor/platform";
import { withDeadline } from "@/lib/utils/with-deadline";
import { apiErrorCode } from "@/lib/services/api-client";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { isLocationRequestPending } from "@/lib/one-location/request-expiry";
import { readLocationGrant } from "@/lib/one-location/location-grant-memory";
import { LocationBus } from "@/lib/one-location/location-bus";
import { executePrivateCheckIn } from "@/lib/one-location/command-private-check-in";
import { shouldWarnOnPublishFailure } from "@/lib/one-location/live-publish-decision";
import { LIVE_LOCATION_UPDATE_INTERVAL_MS, liveHeartbeatPoint } from "@/lib/one-location/live-heartbeat";
import {
  isShareReadyRecipient,
  recipientSelectionFromIds,
  resolveEffectiveShareRecipients,
} from "@/lib/one-location/share-recipient-selection";
import { resolveBySpokenName } from "@/lib/one-location/resolve-by-spoken-name";
import {
  ambiguousMatchNames,
  joinNamesForSpeech,
  normalizeSpokenName,
  resolveSpokenNames,
  splitSpokenNames,
} from "@/lib/one-location/resolve-spoken-names";

import {
  RECIPIENT_KEY_UNAVAILABLE_MESSAGE,
  decryptLocationEnvelope,
  encryptLocationForRecipient,
  ensureVaultSyncedRecipientKey,
} from "@/lib/one-location/encryption";
import {
  coarsenPoint,
  resolvePublishPrecision,
  type LocationPublishPrecision,
} from "@/lib/location/coarsen";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import {
  isOneLocationGrantUnwatched,
  markOneLocationGrantOpened,
  markOneLocationGrantUnwatched,
  ONE_LOCATION_GRANT_ID_PARAM,
  ONE_LOCATION_GRANT_OPENED_EVENT,
  ONE_LOCATION_GRANT_UNWATCHED_EVENT,
  ONE_LOCATION_NOTIFICATION_OPEN_PARAM,
  ONE_LOCATION_NOTIFICATION_OPEN_VALUE,
  ONE_LOCATION_REFERRAL_ID_PARAM,
  ONE_LOCATION_REQUEST_ID_PARAM,
  ONE_LOCATION_SECTION_PARAM,
  ONE_LOCATION_SUBMISSION_ID_PARAM,
  isFixedLocationGrant,
  isSmsTriggeredGrant,
  type OneLocationNotificationSection,
} from "@/lib/one-location/notifications";
import {
  formatLocationDurationLabel,
  formatLocationRemaining,
  locationApproveActionLabel,
  locationAskPromptLine,
} from "@/lib/one-location/duration-copy";
import {
  resolveShareDurationHours,
  shareReplacementsLosingTime,
} from "@/lib/one-location/share-replacement";
import {
  formatExpiresAtLabel,
  parseTimestamp,
  summarizeActiveSharesPrecision,
} from "@/lib/one-location/share-countdown";
import { summarizeShareAudience, summarizeShareEndTimes } from "@/lib/one-location/grant-lanes";
import { driveEtaText } from "@/app/one/location/drive-eta";
import { formatCircleInviteDisplayUrl, formatPublicInviteDisplayUrl, publicInviteUrlLabel } from "@/lib/one-location/public-invite-url";
import {
  LOCATION_BLOCK_MESSAGE,
  LOCATION_COPY,
  type LocationFailure,
  isLocationPermissionDeniedError,
  isUsableFixAge,
  locationBlockReason,
  locationReadiness as resolveLocationReadiness,
  shouldSurfaceLocationError,
} from "@/lib/one-location/location-readiness";
import {
  GRANT_EDIT_DURATION_FALLBACK,
  grantDurationEditIntent,
  grantRemainingHours,
} from "@/lib/one-location/grant-duration-edit";
import { snapToWheelDurationHours } from "@/components/one-location/redesign/duration-wheel-picker";
import { OneLocationService } from "@/lib/one-location/service";
import { useSettingsReturn } from "@/lib/permissions/use-settings-return";
import {
  describeContactSyncOutcome,
  describeContactSyncToast,
  openContactPermissionSettings,
  syncOneLocationContactSignals,
  OneLocationContactSyncError,
  type OneLocationContactSignalResult,
} from "@/lib/one-location/contact-signals";
import { OneLocationActivityDashboard } from "@/components/one-location/activity-dashboard";
import {
  LocationRedesignHub,
  ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS,
  type GrantViewStatus,
  type LocationHubViewModel,
  type LocationRequestSendResult,
  type PrivateCheckInRequest,
  type PrivateCheckInResult,
} from "@/components/one-location/redesign/location-redesign-hub";
import {
  SHARE_DURATION_LADDER,
  SHARE_DURATION_UNTIL_STOP_VALUE,
} from "@/components/one-location/redesign/duration-presets";
import {
  requestMoreTimeKey,
  type RequestMoreTimeHours,
} from "@/components/one-location/redesign/request-more-time";
const LocationImmersiveMap = dynamic(
  () =>
    import("@/components/one-location/location-immersive-map").then(
      (mod) => mod.LocationImmersiveMap,
    ),
  { ssr: false },
);
import { buildOneLocationActivityFallback } from "@/lib/one-location/activity";
import { ONE_LOCATION_SHARE_NOTE_MAX_LENGTH } from "@/lib/one-location/message-limits";
import {
  buildOneLocationRequestMessage,
  LOCATION_REQUEST_SENT_TOAST,
} from "@/lib/one-location/request-message";
import {
  clearLocationWorkspaceMemory,
  readLocationWorkspaceMemory,
  samePlainLocationPoint,
  writeLocationWorkspaceMemory,
  type LocationWorkspaceMemory,
} from "@/lib/one-location/location-workspace-memory";
import {
  deriveLocationEnabled,
  readOneLocationControlState,
  readTimedPauseRestorePreviewPreference,
  updateOneLocationControlState,
  writeTimedPauseRestorePreviewPreference,
  type AutoApproveScope,
} from "@/lib/one-location/location-control-state";
import { useOneLocationControlState } from "@/lib/one-location/use-location-control-state";
import {
  isOneLocationNearbyCheckInAvailable,
  ONE_LOCATION_NEARBY_COARSE_ACCURACY_METERS,
} from "@/lib/one-location/nearby-check-in-availability";
import { circleMemberCountLabel } from "@/lib/one-location/circle-member-count";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { resolveOnboardingMapPoint, resolveOwnedOnboardingPlace } from "@/lib/one-location/onboarding-map-point";
import { hasSeenLocationIntro, locationFirstRunGuideKey, locationIntroSeenKey } from "@/lib/one-location/onboarding-storage";
import { useLocationOnboardingProgress } from "@/lib/one-location/use-onboarding-progress";
// One rule, one place: Connect owns the Circle screens now and needs the
// same judgement about what an API failure may say to a person.
import { oneLocationErrorMessage } from "@/lib/one-location/error-message";
import { useShareRecipientSelectionState } from "@/lib/one-location/use-share-recipient-selection-state";
import { AvatarBubble, SegmentedModeControl, type ShareMode } from "@/components/one-location/location-controls";
import { matchCircleByName } from "@/lib/one-location/resolve-spoken-names";
import { oneLocationFailureClass } from "@/lib/one-location/error-message";
export { matchCircleByName, oneLocationFailureClass };

import {
  clearLiveShareEntries,
  liveShareEntriesEqual,
  loadLiveShareEntries,
  pruneLiveShareEntries,
  reconcileLiveShareEntries,
  resolveStoppableGrantId,
  saveLiveShareEntries,
  summarizeLiveShareEntries,
  type LiveShareSessionEntry,
} from "@/lib/one-location/live-share-session";
import {
  LiveShareStatusCard,
  type LiveShareStatus,
} from "@/components/one-location/redesign/live-share-status-card";
import {
  clearSosIncident,
  loadSosIncident,
  mergeSosGrantIds,
  reconcileSosIncident,
  replaceSosIncident,
  settleSosStop,
  sosAlertSentMessage,
  type SosIncident,
} from "@/lib/one-location/sos-incident";
import {
  createSosSendIntent,
  isSosShareReadyRecipient,
  runSosPanic,
  runSosPanicWithoutLocation,
  selectSmsRecipients,
  selectShareReadyRecipients,
  sosRecipientReadinessMessage,
  SosPanicError,
  SOS_SEND_EXPIRED_MESSAGE,
} from "@/lib/one-location/sos-trigger";
import {
  emergencyInfoForCountryCode,
  isCachedEmergencyInfoUsableAt,
  isWithinEmergencyTrustRadius,
  readCachedEmergencyInfo,
  writeCachedEmergencyInfo,
  EMERGENCY_LOOKUP_TIMEOUT_MS,
  type EmergencyInfo,
  type EmergencyNumberLookupStatus,
} from "@/lib/one-location/emergency-numbers";
import {
  buildCircleJoinUrl,
  resolveCircleJoinOrigin,
} from "@/lib/one-location/circle-join-url";
import type {
  DriveDestination,
  DriveSharePayload,
  OneLocationAccessRequest,
  OneLocationActivityRange,
  OneLocationActivityResponse,
  OneLocationCircleInvite,
  OneLocationCircleDetail,
  OneLocationCircleEligibleConnections,
  OneLocationCircleEligibleConnectionsPage,
  OneLocationCircleInviteCode,
  OneLocationCircleInvitePreview,
  OneLocationCircleKind,
  OneLocationCircleMemberInvite,
  OneLocationCircleMemberPage,
  OneLocationCircleOverview,
  OneLocationCircleSummary,
  OneLocationEncryptedEnvelope,
  OneLocationGrant,
  OneLocationPublicInvite,
  OneLocationPublicInviteSubmission,
  OneLocationRecommendationReason,
  OneLocationRecipient,
  OneLocationRecipientPage,
  OneLocationShareDurationMode,
  OneLocationState,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { filterPeopleByQuery } from "@/lib/one-location/people-search";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { useOneLocationMapPreferences } from "@/lib/one-location/use-one-location-map-preferences";
import { useVaultUnlockGeneration } from "@/lib/one-location/use-vault-unlock-generation";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { subscribeToConnectionGraphChanges } from "@/lib/connections/connection-graph-events";
import {
  circleStateChangeClosesDetail,
  subscribeToOneLocationStateChanges,
} from "@/lib/one-location/one-location-state-events";
import {
  mergeShareAudienceRecipientIds,
  mergeRecipientsByUserId,
  resolveCircleRecipientSelection,
  sourceCircleIdForRecipient,
  type CircleRecipientSelection,
} from "@/lib/one-location/circle-recipient-selection";
import { CacheService } from "@/lib/services/cache-service";
import {
  loadPersistedDriveSession,
  restoreDriveSession,
  saveDriveSession,
} from "@/lib/one-location/drive-session-store";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { ConnectionsService } from "@/lib/services/connections-service";
import { useGoogleContactSync } from "@/lib/contacts/use-google-contact-sync-session";
import { ContactSyncResultsSheet } from "@/components/one-location/contact-sync-results-sheet";
import {
  clearPendingCircleJoin,
  readPendingCircleJoin,
  rememberPendingCircleJoin,
} from "@/lib/one-location/pending-circle-join";
import {
  CONSENT_STATE_CHANGED_EVENT,
  dispatchConsentStateChanged,
} from "@/lib/consent/consent-events";
import { toDurationBucket, trackEvent } from "@/lib/observability/client";
import {
  oneLocationCountBucket,
  trackLocationShareConfirmed,
  trackLocationShareReceived,
  trackOneLocationJourneyAction,
} from "@/lib/observability/location-events";
import {
  rememberLocationInviteSource,
  trackLocationFunnelStepCompleted,
} from "@/lib/observability/growth";
import { useVault } from "@/lib/vault/vault-context";
import { cn } from "@/lib/utils";
import { LiveMap } from "@/components/one-location/live-map";
import {
  hasQueuedLocationStop, locationStopQueueRevision, subscribeLocationStopQueue,
} from "@/lib/location/pending-stops";
import {
  LocationAccountSettingsResource,
  pauseLocationUpdates,
  resumeLocationUpdates,
  updateLocationAccountSettings,
  type LocationPrecision,
} from "@/lib/location/account-settings";
import { LOCATION_SHARING_CONSENT_VERSION } from "@/lib/location/setup-progress";
import { buildBackgroundShareSession } from "@/lib/one-location/background-share";
import { syncBackgroundShare } from "@/lib/one-location/background-share-runtime";
import { BackgroundShareToggle } from "@/app/one/location/background-share-toggle";
import { BackgroundLocationDisclosureDialog } from "@/components/one-location/background-location-disclosure-dialog";
import { locationPreviewFreshness } from "@/lib/one-location/freshness";
import { selectAutoApprovableRequests } from "@/lib/one-location/auto-approve-requests";
import { shouldStreamSelfPreview } from "@/lib/one-location/self-preview";
import {
  DRIVE_ETA_MIN_RECOMPUTE_INTERVAL_MS,
  DRIVE_ETA_MIN_RECOMPUTE_MOVE_METERS,
} from "@/lib/one-location/eta-recompute";
import { getApiBaseUrl } from "@/lib/services/api-service";
import { buildInviteToOneShare } from "@/lib/connect/invite-to-one";
import { useContactInvitations } from "@/lib/contacts/use-contact-invitations";
import { createContactGraphReconciler } from "@/lib/contacts/reconcile-contact-graph";
import { ReferralService } from "@/lib/services/referral-service";
import { shareLink } from "@/lib/share/share-link";
import { copyToClipboard } from "@/lib/utils/clipboard";
import {
  buildCircleInviteShareText,
  circleShareLabel,
  isShareCancellationError,
  shareNamedCircleCode,
} from "@/lib/one-location/share-circle-code";

const DURATION_OPTIONS = [
  { value: "0.5", label: "30 min" },
  { value: "1", label: "1 hour" },
  { value: "4", label: "4 hours" },
  { value: "24", label: "24 hours" },
];

/**
 * Mirrors SHARE_DURATION_LADDER in components/one-location/redesign/
 * duration-presets.tsx. "Today" is gone: `Number("today")` is NaN, so the
 * picker resolved that token to 15 minutes and wrote "0.25" back over it.
 */
/**
 * What One will accept when someone says "share my location for ...".
 *
 * The ladder plus the two lengths the ladder does not show but the picker can
 * still reach through Custom, so a spoken "half an hour" or "a full day" is
 * not refused for being off the grid.
 */
const SHARE_VOICE_DURATION_VALUES = new Set<string>([
  ...SHARE_DURATION_LADDER.map((rung) => rung.value),
  SHARE_DURATION_UNTIL_STOP_VALUE,
  "0.5",
  "2",
  "4",
  "8",
  "24",
]);

// What One will accept when someone says "ask <name> for location".
//
// The same numeric ladder as a share, minus "until I stop": a request is
// sent as `requestedDurationMode: "timed"`, so there is no open-ended
// request for that token to mean. Kept as its own set rather than reusing
// SHARE_VOICE_DURATION_VALUES so that difference stays visible -- accepting
// "until you stop it" here would resolve to NaN hours on a timed request.
const ASK_VOICE_DURATION_VALUES = new Set<string>([
  "0.25",
  "0.5",
  "1",
  "2",
  "4",
  "8",
  "24",
]);

const PRIVATE_SHARE_DURATION_LABELS: Record<string, string> = {
  "0.25": "15 min",
  "1": "1 hour",
  "2": "2 hours",
  "4": "4 hours",
  "8": "8 hours",
  until_stopped: "Until I stop",
};

// A spoken-safe version of PRIVATE_SHARE_DURATION_LABELS -- covers every
// value SHARE_VOICE_DURATION_VALUES actually accepts ("0.5" and "24" are not
// in that map, since it backs a different, UI-only label) and reads as a
// sentence fragment ("30 minutes") rather than a compact chip ("30 min").
function shareVoiceDurationSpokenLabel(value: string): string {
  if (value === SHARE_DURATION_UNTIL_STOP_VALUE) return "until you stop it";
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) return value;
  if (hours < 1) return `${Math.round(hours * 60)} minutes`;
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

/**
 * How many recipients a single share fans out to concurrently.
 *
 * Sharing is per-recipient independent, so this is pure wall-clock win — but
 * each grant costs TWO pooled database connections server-side (the writer
 * guard holds one while the row insert opens another). Four keeps a large
 * Circle share close to one round trip without threatening a small pool.
 */
const ONE_LOCATION_SHARE_CONCURRENCY = 4;

const SMS_MEASURED_FIX_MAX_AGE_MS = 60_000;
// Leave time for the two-second hold and the permission check at confirmation.
const SMS_HOLD_FIX_MAX_AGE_MS = 55_000;

// Recipients poll faster than the owner's publish heartbeat so the shared dot
// stays fresh; the LiveMap marker interpolates between these reads.
const LIVE_VIEW_REFRESH_INTERVAL_MS = 5_000;
/**
 * Cadence for a share that is live but has never published a point. There is
 * nothing to stream yet — the owner's first GPS fix hasn't landed — so asking
 * every 5s burns a request per grant per tick for an answer that cannot change
 * until the owner acts. The grant row already carries the authoritative tag
 * (`latestEnvelopeId`), so this path only exists to catch the first publish
 * promptly when no push notification arrives to refresh state.
 */
const AWAITING_FIRST_PUBLISH_POLL_MS = 30_000;
/**
 * Per-grant backoff ceiling after consecutive failed reads. One share that is
 * genuinely broken (pruned envelope, rotated key, backend degraded) must never
 * keep hitting the backend at the live cadence — and must never slow down the
 * healthy shares next to it, which is why backoff is tracked per grant.
 */
const LIVE_VIEW_BACKOFF_MAX_MS = 60_000;
/**
 * A sweep that never settles (hung fetch, throttled tab resumed mid-flight)
 * would leave the in-flight guard latched and silently kill live tracking for
 * the rest of the session. Past this age the guard is treated as stale and the
 * next tick proceeds, so the poll can always recover itself.
 */
const LIVE_VIEW_INFLIGHT_WATCHDOG_MS = 30_000;
const LIVE_LOCATION_STALE_THRESHOLD_MS = LIVE_LOCATION_UPDATE_INTERVAL_MS * 3;
const FOREGROUND_RETRY_DELAYS_MS = [450, 900] as const;
// True live tracking: while a share is active and the app is foregrounded, the
// owner subscribes to a continuous geolocation watch and publishes a fresh
// encrypted envelope as soon as they MOVE at least this far. The min publish
// interval prevents flooding the network when GPS jitters or the user moves
// fast; the 20s interval above stays as a stationary heartbeat so a standing
// user's point never goes stale.
const LIVE_LOCATION_MIN_MOVE_METERS = 25;
const LIVE_LOCATION_MIN_PUBLISH_INTERVAL_MS = 8_000;

const ONE_NETWORK_PREVIEW_LIMIT = 3;
const REQUEST_MESSAGE_MAX_LENGTH = 80;

const ONE_LOCATION_SHARE_TITLE = "Join me on One";
/**
 * What a public live-location link says about itself in the share sheet.
 *
 * It used to read "Join my Location circle", which described a different
 * object entirely: a Circle invite asks a named person to join something and
 * lasts a day. This link asks for nothing — it shows the recipient where the
 * sender is, right now, for up to an hour. The old line set them up to expect
 * a signup, which is exactly what a stranger receiving a location does not
 * want to read before they tap.
 */
const ONE_LOCATION_PUBLIC_SHARE_COPY = "View my live location on One";
/**
 * The share sheet's own title for that link. Deliberately not
 * ONE_LOCATION_SHARE_TITLE ("Join me on One"): several targets show the title
 * and drop the text, and on those the public link would have gone back to
 * announcing itself as an invitation.
 */
const ONE_LOCATION_PUBLIC_SHARE_TITLE = ONE_LOCATION_PUBLIC_SHARE_COPY;
const ONE_LOCATION_CIRCLE_SHARE_COPY = "Join me on One";
const SHOW_LOCATION_ACTIVITY_SECTION = false;
const SHOW_OWNER_GRANTS_SECTION = false;
const SHOW_PUBLIC_RESPONSES_SECTION = false;
const SHOW_REFERRAL_SECTION = false;

// The mobile-first redesign hub (Now | People | Links) is the active UI.
// The legacy compose/activity sections only render as a fallback when the page
// hits a hard load error. Deep-link focus (from notification "Open" buttons)
// must therefore be handled by the hub's own searchParams-driven tab switching,
// NOT the legacy scroll-to-section path — which switched to a non-existent
// "activity" page tab and, worse, clobbered the deep-link query params via a
// stale `searchParams` closure inside `setLocationTab`, so the hub never saw the
// `section`/`grantId`/`requestId` and never switch to a mixed inbox surface.
// Typed as `boolean` (not the inferred literal `true`) so the redesign-mode
// early-return inside `focusOneLocationSection` does not make the legacy
// scroll-to-section path statically unreachable code.
const USE_LOCATION_REDESIGN: boolean = true;

/**
 * How the hub's own URL params read back to a person.
 *
 * The redesign addresses every tab as `?view=` and every focused flow as
 * `?action=`, which is also how the voice action contract reaches them. These
 * tables are the words for those values, so the surface One is told about and
 * the surface on screen stay the same surface.
 */
const LOCATION_HUB_TAB_LABELS: Readonly<Record<string, string>> = {
  now: "Overview",
  people: "People",
  links: "Links",
};

const LOCATION_TAB_MODULES: Readonly<Record<string, string[]>> = {
  now: ["Sharing status", "Actions", "Activity", "More"],
  people: ["Circles", "Connections"],
  links: ["Temporary links"],
};

/**
 * Exported for the contract-parity test, not for reuse.
 *
 * This map is load-bearing for voice in a way nothing about it advertises. A
 * `?action=` flow's label becomes `visibleModules`, which feeds the relay's
 * `content_key`, which is what makes a route-context note fire when the ROUTE
 * has not changed -- opening a flow on a screen the person is already
 * standing on. `?action=` itself never reaches the relay: `sanitizeRouteQuery`
 * allowlists tab/view/focus/source/category and drops the rest.
 *
 * So a flow with no entry here is invisible to One. That is how voice learns
 * the SOS control was opened, and there is nothing else carrying it.
 */
export const LOCATION_FLOW_LABELS: Readonly<Record<string, string>> = {
  share: "Share location",
  ask: "Ask for someone's location",
  invite: "Invite someone",
  "create-circle": "Create a circle",
  "join-circle": "Join a circle",
  "circle-detail": "Circle detail",
  "temp-link": "Temporary link",
  "check-in": "Check in",
  sos: "Emergency SMS",
  sms: "Emergency SMS",
  "sms-contacts": "Emergency contacts",
  settings: "Location settings",
  "active-shares": "Active shares",
  "shared-with-me": "Shared with me",
  "needs-review": "Needs review",
  ratings: "Place ratings",
};

/**
 * The Location surface's own inventory, one entry per authored contract action.
 * Every id here exists in `page.voice-action-contract.json`; nothing describes
 * a capability the gateway does not carry.
 */
// Derived from the generated action gateway, not hand-typed. This used to be
// a manually maintained list and it drifted out of sync with the real,
// contract-authored action set three times -- once documented below, twice
// more found in the same audit that added this comment. Location's real
// local-handler count grew past what anyone kept remembering to mirror here;
// deriving it means a new Location action becomes reachable the moment it is
// added to the contract, with no second edit to forget.
//
// The derivation itself (including the location.checkout_nearby exclusion --
// it has no useLocalOnboardingActionHandler registration anywhere, so
// publishing it would offer something guaranteed to fail) lives in
// lib/voice/location-voice-actions.ts, shared with the map and check-in
// routes so the exclusion has exactly one home instead of one per screen.
//
// prioritizeAvailableActionIds still ranks and caps this exactly as before
// (route actions are cap-exempt; local handlers compete for the 14-slot
// cap and lose ties to whichever SUBVIEW_ACTION_BOOST entry matches the
// current subview) -- this only changes what becomes a CANDIDATE, not how
// candidates are ranked once the list is bigger.
export const LOCATION_VOICE_ACTIONS =
  deriveLocationVoiceActions("one_location");

const LOCATION_VOICE_CONTROLS = [
  {
    id: "one-location-action-share",
    label: "Share location",
    purpose: "Open the share composer.",
    actionId: "location.open_share",
    role: "button",
  },
  {
    id: "one-location-open-map",
    label: "Your Map",
    purpose: "Open the full-screen map.",
    actionId: "location.open_map",
    role: "button",
  },
  {
    id: "one-location-action-active-shares",
    label: "Active shares",
    purpose: "See what is live now.",
    actionId: "location.open_active_shares",
    role: "button",
  },
  {
    id: "one-location-action-shared-with-me",
    label: "Shared with me",
    purpose: "See who is sharing with you.",
    actionId: "location.open_shared_with_me",
    role: "button",
  },
  {
    id: "one-location-action-needs-review",
    label: "Needs my review",
    purpose: "Approve or decline requests.",
    actionId: "location.open_needs_review",
    role: "button",
  },
  {
    id: "one-location-action-settings",
    label: "Settings",
    purpose: "Open privacy controls.",
    actionId: "location.open_settings",
    role: "button",
  },
  {
    id: "one-location-action-check-in",
    label: "Check-In",
    purpose: "Send a one-off check in.",
    actionId: "location.open_check_in",
    role: "button",
  },
  {
    id: "one-location-action-sos",
    label: "Send SMS",
    purpose: "Open emergency SMS.",
    actionId: "location.open_sos",
    role: "button",
  },
  {
    id: "one-location-action-ask",
    label: "Ask for location",
    purpose: "Ask for location access.",
    actionId: "location.open_ask",
    role: "button",
  },
  {
    id: "one-location-action-invite",
    label: "Invite",
    purpose: "Invite someone to One.",
    actionId: "location.open_invite",
    role: "button",
  },
  {
    id: "one-location-action-create-circle",
    label: "Create",
    purpose: "Create a circle.",
    actionId: "location.open_create_circle",
    role: "button",
  },
  {
    id: "one-location-action-join-circle",
    label: "Join with code",
    purpose: "Join a circle by code.",
    actionId: "location.open_join_circle",
    role: "button",
  },
  {
    id: "one-location-action-temp-link",
    label: "Create link",
    purpose: "Create a temporary link.",
    actionId: "location.open_temporary_link",
    role: "button",
  },
  {
    id: "one-location-add-connections",
    label: "Add people",
    purpose: "Open Connect.",
    actionId: "location.add_connections",
    role: "button",
  },
  {
    id: "one-location-refresh",
    label: "Refresh",
    purpose: "Reload location state.",
    actionId: "location.refresh",
    role: "button",
  },
  // One control, two contract actions: the direction is whichever one the
  // switch is not already in. It is rendered in the header and again in
  // Settings, so both places answer to the same id.
  {
    id: "one-location-updates-toggle",
    label: "Location updates",
    purpose: "Pause or resume location updates from this device.",
    actionId: "location.pause_updates",
    role: "switch",
  },
  {
    id: "one-location-confirm-share",
    label: "Start sharing",
    purpose: "Send the share to the selected people.",
    actionId: "location.share_selected",
    role: "button",
  },
  {
    id: "one-location-share-recipient-search",
    label: "Search people",
    purpose: "Find and select who to share with.",
    actionId: "location.select_share_recipient",
    role: "textbox",
  },
];

type BusyState =
  | "load"
  | "share"
  | "publish"
  | "view"
  | "request"
  | "approve"
  | "deny"
  | "refer"
  | "revoke"
  | "sos"
    | "stopAllShares"
  | "locationSettings"
  | "selfLocation"
  | "driveTo"
  | "safeArrival"
  | "contactSync"
  | "contactInvite"
  | "publicInvite"
  | "publicRevoke"
  | "circleInvite"
  | "circleRevoke"
  | "namedCircle"
  | "circleMemberInvite"
  | "shareCircle"
  | `sms-contact:${string}`
  | `sms-circle:${string}`
  | null;

type OneLocationSelectionSurface =
  "quick_circle" | "section_list" | "select_menu";

type OneLocationDurationBucket =
  | "15m"
  | "30m"
  | "1h"
  | "2h"
  | "4h"
  | "8h"
  | "24h"
  | "until_stopped"
  | "custom";
type OneLocationForegroundOperation = "publish" | "view";
type OneLocationForegroundTrigger = "manual" | "foreground_interval";
type OneLocationFocusTarget = OneLocationNotificationSection;
type OneLocationOnboardingGate = "checking" | "show" | "hidden";
type OneLocationNativeTestConfig = ComponentProps<typeof NativeTestBeacon>;
type OneLocationBackoffBucket =
  "none" | "lt_500ms" | "500ms_1s" | "1s_3s" | "gte_3s";

type OneLocationContactSignalStatus =
  | "idle"
  | "scanning"
  | "matched"
  | "empty"
  | "unavailable"
  | "restricted"
  | "denied"
  | "error";

type OneLocationContactSignalState = {
  status: OneLocationContactSignalStatus;
  matchedUserIds: string[];
  matchedCount: number;
  totalContacts: number;
  inviteCandidateCount: number;
  sourcePlatform?: OneLocationContactSignalResult["sourcePlatform"];
  /** Only part of the contact book was readable, so "no matches" is not final. */
  limited?: boolean;
  /** The contact book was larger than the read or lookup caps. */
  truncated?: boolean;
  error?: string | null;
  syncedAt?: string | null;
};

const INITIAL_CONTACT_SIGNAL_STATE: OneLocationContactSignalState = {
  status: "idle",
  matchedUserIds: [],
  matchedCount: 0,
  totalContacts: 0,
  inviteCandidateCount: 0,
  limited: false,
  truncated: false,
  error: null,
  syncedAt: null,
};

function formatDateTime(value?: string | null): string {
  if (!value) return "Not set";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function expiresLabel(grant: OneLocationGrant): string {
  if (grant.status === "revoked") return "Revoked";
  if (grant.status === "expired") return "Expired";
  if (grant.durationMode === "until_stopped") return "Until stopped";
  return `Expires ${formatDateTime(grant.expiresAt)}`;
}

// Human, at-a-glance countdown to when a share auto-stops (e.g. "Stops in
// 14 min"). This is a key confidence cue: the user can always see that sharing
// is time-boxed and will end on its own. Falls back to the absolute time when
// the window is long, and degrades gracefully if the timestamp is missing.
function expiresCountdownLabel(
  value?: string | null,
  // Injected so every countdown on the screen ticks off one clock. Defaulted
  // for the handful of callers that render once and do not need to move.
  nowMs: number = Date.now(),
): string | null {
  if (!value) return null;
  const expiresAt = new Date(value).getTime();
  if (!Number.isFinite(expiresAt)) return null;
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return "Stopping now";
  const minutes = Math.round(diffMs / 60000);
  if (minutes < 60) {
    return `Stops in ${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remMinutes = minutes % 60;
    return remMinutes
      ? `Stops in ${hours}h ${remMinutes}m`
      : `Stops in ${hours}h`;
  }
  return `Stops ${formatDateTime(value)}`;
}

function looksLikeInternalIdentifier(value: string): boolean {
  const label = value.trim();
  if (!label) return false;
  if (
    /^(actor|grant|invite|key|location|one_location|recipient|referral|request|submission|user)[_-]/i.test(
      label,
    )
  ) {
    return true;
  }
  if (/^[0-9a-f]{24,}$/i.test(label) || /^[0-9a-f-]{32,}$/i.test(label)) {
    return true;
  }
  return (
    /^[A-Za-z0-9_-]{16,}$/.test(label) &&
    /[A-Z]/.test(label) &&
    /[a-z]/.test(label) &&
    /\d/.test(label)
  );
}

function safePersonLabel(value?: string | null, fallback = "One member"): string {
  const label = String(value || "").trim();
  if (
    !label ||
    looksLikeInternalIdentifier(label) ||
    isContactOnlyPersonName(label)
  ) {
    return fallback;
  }
  return label;
}

function recipientLabel(recipient: OneLocationRecipient): string {
  return safePersonLabel(recipient.displayName);
}

/**
 * A single readable line under a recipient's name, for the walkthrough
 * panel's subject row -- a human phone hint once contact sync has it, otherwise
 * whatever headline the recipient set. Deliberately not
 * `recommendationSearchText`: that string exists for fuzzy matching and
 * reads as a lowercase keyword blob, not something to show someone.
 */
function recipientSubjectDetail(
  recipient: OneLocationRecipient,
): string | null {
  return (
    formatPhoneLastFourHint(recipient.maskedPhone) ||
    recipient.maskedPhone ||
    recipient.profileHeadline ||
    null
  );
}

function recommendationTierLabel(tier?: string | null): string {
  switch (tier) {
    case "needs_action":
      return "Needs action";
    case "trusted_circle":
      return "Trusted Circle";
    case "kai_network":
      return "One Network";
    case "contacts":
      return "Contact match";
    case "setup_needed":
      return "Setup needed";
    case "available":
      return "Ready";
    default:
      return "One Network";
  }
}

function recommendationToneClassName(tier?: string | null): string {
  switch (tier) {
    case "needs_action":
    case "setup_needed":
      return "bg-[#fff3e6] text-[#9a5a00] dark:bg-orange-400/15 dark:text-orange-200";
    case "trusted_circle":
      return "bg-[#eaf9ef] text-[#2dbd5a] dark:bg-emerald-400/15 dark:text-emerald-200";
    case "kai_network":
      return "bg-[color:var(--app-accent-surface)] text-[color:var(--app-accent)] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-deep)]";
    default:
      return "bg-[#f2f2f7] text-[#636366] dark:bg-white/10 dark:text-white/65";
  }
}

function visibleRecommendationReasons(
  recipient: OneLocationRecipient,
): OneLocationRecommendationReason[] {
  return (recipient.recommendationReasons ?? [])
    .filter((reason) => reason.code && reason.label)
    .slice(0, 2);
}

/**
 * The one line under a person's name in the People list.
 *
 * "In your contacts" wins over everything, and that is the whole point of the
 * contact scan. It used to lose: `enrichRecipientsWithContactSignal` only
 * fills `recommendationSummary` when the server left it empty, and for anyone
 * the server already had something to say about it never did — so a matched
 * contact was silently reordered up the list by the +8 ranking boost with no
 * word anywhere explaining why they had moved. The scan's entire visible
 * output was an unexplained sort.
 *
 * Read off `recommendationReasons` rather than the summary, because the reason
 * is the fact and the summary is prose about it. Nothing is overwritten: the
 * server's own summary is still there and still used for everyone else.
 */
function recipientRecommendationLine(recipient: OneLocationRecipient): string {
  const contactReason = (recipient.recommendationReasons ?? []).find(
    (reason) => reason.code === "mobile_contact_signal" && reason.label,
  );
  return (
    contactReason?.label ||
    recipient.recommendationSummary ||
    visibleRecommendationReasons(recipient)[0]?.label ||
    (recipient.canReceiveLocation
      ? "Ready for private location sharing"
      : "Needs to open One")
  );
}

function recommendationCategoryLabel(recipient: OneLocationRecipient): string {
  return (
    recipient.recommendationCategoryLabel ||
    recommendationTierLabel(recipient.recommendationTier)
  );
}

function recommendationSearchText(recipient: OneLocationRecipient): string {
  return [
    recipientLabel(recipient),
    recipient.profileHeadline,
    recipient.relationshipType,
    recipient.recommendationSummary,
    recipient.recommendationCategory,
    recommendationCategoryLabel(recipient),
    ...(recipient.recommendationReasons ?? []).map((reason) => reason.label),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function rankRecipientsForRecommendation(
  recipients: OneLocationRecipient[],
  contactMatchedUserIds: Set<string> = new Set(),
): OneLocationRecipient[] {
  const compareReadinessAndIdentity = (
    a: OneLocationRecipient,
    b: OneLocationRecipient,
  ): number => {
    const aReady = isShareReadyRecipient(a);
    const bReady = isShareReadyRecipient(b);
    if (aReady !== bReady) return aReady ? -1 : 1;
    const aNamed = hasHumanPersonName(a);
    const bNamed = hasHumanPersonName(b);
    if (aNamed !== bNamed) return aNamed ? -1 : 1;
    return 0;
  };

  if (contactMatchedUserIds.size > 0) {
    return [...recipients].sort((a, b) => {
      const priority = compareReadinessAndIdentity(a, b);
      if (priority !== 0) return priority;
      const aScore =
        (a.recommendationScore ?? 0) +
        (contactMatchedUserIds.has(a.userId) ? 8 : 0);
      const bScore =
        (b.recommendationScore ?? 0) +
        (contactMatchedUserIds.has(b.userId) ? 8 : 0);
      if (aScore !== bScore) return bScore - aScore;
      const aRank = a.recommendationRank ?? Number.MAX_SAFE_INTEGER;
      const bRank = b.recommendationRank ?? Number.MAX_SAFE_INTEGER;
      if (aRank !== bRank) return aRank - bRank;
      return recipientLabel(a).localeCompare(recipientLabel(b));
    });
  }

  return [...recipients].sort((a, b) => {
    const priority = compareReadinessAndIdentity(a, b);
    if (priority !== 0) return priority;
    const aRank = a.recommendationRank ?? Number.MAX_SAFE_INTEGER;
    const bRank = b.recommendationRank ?? Number.MAX_SAFE_INTEGER;
    if (aRank !== bRank) return aRank - bRank;
    const aScore = a.recommendationScore ?? 0;
    const bScore = b.recommendationScore ?? 0;
    if (aScore !== bScore) return bScore - aScore;
    return recipientLabel(a).localeCompare(recipientLabel(b));
  });
}

function enrichRecipientsWithContactSignal(
  recipients: OneLocationRecipient[],
  contactMatchedUserIds: Set<string>,
): OneLocationRecipient[] {
  if (contactMatchedUserIds.size === 0) return recipients;

  return recipients.map((recipient) => {
    if (!contactMatchedUserIds.has(recipient.userId)) return recipient;
    const reasons = recipient.recommendationReasons ?? [];
    const hasContactReason = reasons.some(
      (reason) => reason.code === "mobile_contact_signal",
    );
    return {
      ...recipient,
      recommendationTier: recipient.recommendationTier || "contacts",
      recommendationReasons: hasContactReason
        ? reasons
        : [
            { code: "mobile_contact_signal", label: "In your contacts" },
            ...reasons,
          ],
      recommendationSummary:
        recipient.recommendationSummary ||
        "Matched from your private mobile contact scan",
    };
  });
}

function addSelectedId(selectedIds: string[], recipientId: string): string[] {
  if (selectedIds.includes(recipientId)) return selectedIds;
  return [...selectedIds, recipientId];
}

function toggleSelectedId(
  selectedIds: string[],
  recipientId: string,
): string[] {
  if (selectedIds.includes(recipientId)) {
    return selectedIds.filter((selectedId) => selectedId !== recipientId);
  }
  return [...selectedIds, recipientId];
}

function peopleCountLabel(count: number): string {
  return count === 1 ? "1 person" : `${count} people`;
}

function oneLocationDurationBucket(value: string): OneLocationDurationBucket {
  switch (value) {
    case "0.25":
      return "15m";
    case "0.5":
      return "30m";
    case "1":
      return "1h";
    case "2":
      return "2h";
    case "4":
      return "4h";
    case "8":
      return "8h";
    case "24":
      return "24h";
    case "until_stopped":
      return "until_stopped";
    default:
      return "custom";
  }
}

/**
 * The invite lanes read one shared `durationHours` string with `Number()`,
 * and that string is written by several screens. Two ways it can be a value
 * they cannot post:
 *
 *   - a non-numeric sentinel ("until_stopped"), which is `NaN` against a
 *     `gt=0` field — a 422 the person sees as an invite that just failed
 *   - a length another lane chose, above this lane's own ceiling
 *
 * Neither is reachable from the invite screens themselves, which is why it
 * went unnoticed: both arrive from whatever the share or request composer
 * left in state.
 */
function inviteDurationHours(value: string, maxHours: number): number {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) return Math.min(1, maxHours);
  return Math.min(maxHours, hours);
}

/** `le=24` on CreateCircleInviteRequest, and the screen offers 1 or 24. */
const CIRCLE_INVITE_MAX_DURATION_HOURS = 24;

/**
 * A public link is readable by anyone who has it, so its ceiling is one hour
 * and the screen says so.
 *
 * The ceiling was defeatable: one `durationHours` string is shared by the
 * public-link lane, the circle-invite lane (which offers 24 hours) and the
 * request composer, so picking 24 on one screen made the next public link
 * post 24 — and the backend accepts it (`le=24`). The UI cap was the only
 * thing enforcing this, and it was not enforcing it.
 */
const PUBLIC_INVITE_MAX_DURATION_HOURS = 2;

function publicInviteDurationHours(value: string): number {
  return inviteDurationHours(value, PUBLIC_INVITE_MAX_DURATION_HOURS);
}

function privateShareDurationPayload(value: string): {
  durationHours?: number;
  durationMode: "timed" | "until_stopped";
} {
  // No "today" branch: the token cannot reach here any more (the picker has
  // no such rung, and `Number("today")` is NaN so the wheel rewrote it to
  // "0.25" on sight). Anything else is clamped into the window the backend
  // accepts — `gt=0, le=24` — rather than posted and rejected.
  //
  // The clamp itself lives in `resolveShareDurationHours` because the confirm
  // step's "this replaces a live share" warning has to compare the duration
  // that is actually POSTED. Two copies of the arithmetic would eventually
  // disagree, and a warning that quotes a different number from the request is
  // capable of promising a share the app does not create.
  const hours = resolveShareDurationHours(value);
  if (hours === null) {
    return { durationMode: "until_stopped" };
  }
  return { durationHours: hours, durationMode: "timed" };
}

function privateShareDurationLabel(value: string): string {
  return PRIVATE_SHARE_DURATION_LABELS[value] ?? `${value} hours`;
}

function oneLocationEventResult(
  successCount: number,
  failureCount: number,
): "success" | "error" {
  return successCount > 0 && failureCount === 0 ? "success" : "error";
}

function contactCountBucket(
  count: number,
): "0" | "1_10" | "11_50" | "51_250" | "251_plus" {
  if (count <= 0) return "0";
  if (count <= 10) return "1_10";
  if (count <= 50) return "11_50";
  if (count <= 250) return "51_250";
  return "251_plus";
}

function grantCounterpartyLabel(grant: OneLocationGrant): string {
  return safePersonLabel(grant.recipientDisplayName);
}

function receivedGrantOwnerLabel(grant: OneLocationGrant): string {
  return safePersonLabel(
    grant.ownerDisplayName || grant.recipientDisplayName,
    "A trusted person",
  );
}

/**
 * Copy for a share that is genuinely live but has no point yet. Shared by the
 * success path (backend answered `awaiting_first_publish`), the legacy 404 path,
 * and the pre-flight skip driven by `grant.latestEnvelopeId`, so all three
 * render byte-identical text — the state setters below compare by value to
 * avoid re-rendering the map on every poll.
 */
function awaitingFirstPublishMessage(): string {
  return "Waiting for a live location update.";
}

/** Outcome of one recipient-side envelope read, used to pace the next poll. */
type OneLocationViewOutcome = "published" | "awaiting" | "error" | "skipped";

type OneLocationGrantPollEntry = {
  /** Epoch ms before which this grant must not be read again. */
  nextAttemptAt: number;
  /** Consecutive failed reads; drives the exponential backoff. */
  failures: number;
};

/**
 * Pace the next recipient-side read of one share, per grant.
 *
 * - `published` — the dot is live and moving, so stay on the tick cadence. Zero
 *   delay keeps the streaming path byte-for-byte as fast as it was.
 * - `awaiting` / `skipped` — healthy share with nothing to send. Asking twelve
 *   times a minute cannot change an answer that only the owner can change, so
 *   drop to the slow heartbeat.
 * - `error` — exponential backoff, capped. Tracked per grant so one broken share
 *   can neither hammer the backend nor slow down the healthy shares beside it.
 */
function recordGrantPollOutcome(
  schedule: Map<string, OneLocationGrantPollEntry>,
  grantId: string,
  outcome: OneLocationViewOutcome,
  now: number,
): OneLocationGrantPollEntry {
  const previousFailures = schedule.get(grantId)?.failures ?? 0;
  const failures = outcome === "error" ? previousFailures + 1 : 0;
  let delayMs = 0;
  if (outcome === "error") {
    delayMs = Math.min(
      LIVE_VIEW_REFRESH_INTERVAL_MS * 2 ** failures,
      LIVE_VIEW_BACKOFF_MAX_MS,
    );
  } else if (outcome !== "published") {
    delayMs = AWAITING_FIRST_PUBLISH_POLL_MS;
  }
  const entry: OneLocationGrantPollEntry = {
    nextAttemptAt: now + delayMs,
    failures,
  };
  schedule.set(grantId, entry);
  return entry;
}

function requestLabel(request: OneLocationAccessRequest): string {
  return safePersonLabel(request.requesterDisplayName, "Someone from KAI");
}

function requestOwnerLabel(
  request: OneLocationAccessRequest,
  recipients: OneLocationRecipient[],
): string {
  const owner = recipients.find(
    (recipient) => recipient.userId === request.ownerUserId,
  );
  return safePersonLabel(owner?.displayName, "Location owner");
}

function publicSubmissionLabel(
  submission: OneLocationPublicInviteSubmission,
): string {
  return safePersonLabel(submission.visitorDisplayName, "Public request");
}

function statusVariant(
  status: string,
): "default" | "secondary" | "outline" | "destructive" {
  if (status === "active" || status === "approved") return "default";
  if (status === "revoked" || status === "denied") return "destructive";
  if (status === "expired" || status === "cancelled") return "secondary";
  return "outline";
}

function isVaultOwnerAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 401;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function oneLocationBackoffBucket(delayMs: number): OneLocationBackoffBucket {
  if (delayMs <= 0) return "none";
  if (delayMs < 500) return "lt_500ms";
  if (delayMs < 1000) return "500ms_1s";
  if (delayMs < 3000) return "1s_3s";
  return "gte_3s";
}

function isRetryableForegroundError(error: unknown): boolean {
  const failureClass = oneLocationFailureClass(error);
  return failureClass === "one_api_unavailable" || failureClass === "network";
}

async function runOneLocationForegroundAttempt<T>(params: {
  operation: OneLocationForegroundOperation;
  trigger: OneLocationForegroundTrigger;
  task: () => Promise<T>;
  isStale?: () => boolean;
}): Promise<T> {
  const startedAt = Date.now();
  let attemptIndex = 0;

  for (;;) {
    try {
      if (params.isStale?.()) {
        throw Object.assign(new Error("Location operation was cancelled."), {
          name: "AbortError",
        });
      }
      const result = await params.task();
      if (params.isStale?.()) {
        throw Object.assign(new Error("Location operation was cancelled."), {
          name: "AbortError",
        });
      }
      return result;
    } catch (error) {
      if (params.isStale?.()) throw error;
      const retryDelayMs = FOREGROUND_RETRY_DELAYS_MS[attemptIndex] ?? 0;
      const shouldRetry = retryDelayMs > 0 && isRetryableForegroundError(error);
      const retryCount = shouldRetry
        ? attemptIndex + 1
        : Math.min(attemptIndex, FOREGROUND_RETRY_DELAYS_MS.length);

      trackEvent("one_location_foreground_retry", {
        route_id: "one_location",
        operation: params.operation,
        trigger: params.trigger,
        result: shouldRetry ? "expected_error" : "error",
        attempt_count: attemptIndex + 1,
        retry_count: retryCount,
        backoff_bucket: oneLocationBackoffBucket(retryDelayMs),
        duration_ms_bucket: toDurationBucket(Date.now() - startedAt),
        error_class: oneLocationFailureClass(error),
      });

      if (!shouldRetry) {
        throw error;
      }

      attemptIndex += 1;
      await wait(retryDelayMs);
    }
  }
}

// Great-circle distance in metres between two points (Haversine). Used to decide
// whether the owner has actually MOVED enough to warrant publishing a fresh
// encrypted live-location update, so the watch stream doesn't flood the network
// on GPS jitter while standing still.
function locationDistanceMeters(
  from: PlainLocationPoint,
  to: PlainLocationPoint,
): number {
  const earthRadiusM = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(to.latitude - from.latitude);
  const dLon = toRad(to.longitude - from.longitude);
  const lat1 = toRad(from.latitude);
  const lat2 = toRad(to.latitude);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusM * Math.asin(Math.min(1, Math.sqrt(a)));
}

function formatLocationCoordinate(value: number): string {
  return Number.isFinite(value) ? value.toFixed(6) : "0.000000";
}

function locationCoordinateQuery(point: PlainLocationPoint): string {
  return [
    formatLocationCoordinate(point.latitude),
    formatLocationCoordinate(point.longitude),
  ].join(",");
}

function googleMapsLocationUrl(point: PlainLocationPoint): string {
  const query = encodeURIComponent(locationCoordinateQuery(point));
  return `https://www.google.com/maps/search/?api=1&query=${query}`;
}

function googleMapsDirectionsUrl(point: PlainLocationPoint): string {
  const destination = encodeURIComponent(locationCoordinateQuery(point));
  return `https://www.google.com/maps/dir/?api=1&destination=${destination}&travelmode=driving`;
}

function locationAccuracyLabel(point: PlainLocationPoint): string | null {
  const accuracyM = point.accuracyM;
  if (
    typeof accuracyM !== "number" ||
    !Number.isFinite(accuracyM) ||
    accuracyM <= 0
  ) {
    return null;
  }
  if (accuracyM >= 1000) {
    const kilometers = accuracyM / 1000;
    return `Accuracy +/- ${kilometers >= 10 ? Math.round(kilometers) : kilometers.toFixed(1)} km`;
  }
  return `Accuracy +/- ${Math.round(accuracyM)} m`;
}

function locationSourceLabel(
  sourcePlatform: PlainLocationPoint["sourcePlatform"],
): string {
  switch (sourcePlatform) {
    case "ios":
      return "iOS";
    case "android":
      return "Android";
    case "native":
      return "Native";
    case "web":
      return "Web";
    default:
      return "Location";
  }
}

function LocalMapPreview({
  point,
  showNavigation = true,
  viewportResetKey,
  staleAction,
  nested = false,
  avatarUrl,
  displayName,
}: {
  point: PlainLocationPoint;
  // Self-location previews do not need Directions/Start - you are already there.
  showNavigation?: boolean;
  viewportResetKey?: string | number;
  staleAction?: ReactNode;
  /**
   * Identity of the person whose location is shown.
   */
  avatarUrl?: string | null;
  displayName?: string | null;
  /**
   * True when a container already draws the card around this preview.
   *
   * Standalone (Check-In), this component IS the card and needs its own
   * border and 24px radius. Inside SharedWithMeCard it sits in a subcard that
   * already clips to 14px, and drawing a second 24px card inside a 14px clip
   * is what sliced the outline off at the corners: the child bulged past the
   * parent on all four, so the border read as the wrong shape rather than as
   * a border at all. Nested, it inherits the container's rounding and draws
   * no border of its own.
   */
  nested?: boolean;
}) {
  const captured = formatDateTime(point.capturedAt);
  const accuracy = locationAccuracyLabel(point);
  const directionsUrl = googleMapsDirectionsUrl(point);
  const freshness = locationPreviewFreshness({
    capturedAtISO: point.capturedAt,
    nowMs: Date.now(),
    staleThresholdMs: LIVE_LOCATION_STALE_THRESHOLD_MS,
    fixedCheckIn: Boolean(point.checkIn),
  });
  const isStale = freshness.state === "paused";
  const statusLabel =
    freshness.state === "check_in"
      ? `Checked in · ${freshness.agoLabel}`
      : freshness.state === "live"
        ? `Live · ${freshness.agoLabel}`
        : `Paused · last seen ${freshness.agoLabel}`;

  return (
    <div
      className={cn(
        "w-full min-w-0 max-w-full overflow-hidden bg-[color:var(--app-card-surface-default-solid)]",
        nested
          ? "rounded-[inherit]"
          : "rounded-[var(--app-card-radius-standard)] border border-border/70",
      )}
    >
      <div
        className={cn(
          "relative max-w-full overflow-hidden bg-[color:var(--app-secondary-fill)]",
          // Nested in SharedWithMeCard the preview draws no card of its own, so
          // The clipping parent owns the neutral outline. Keeping the nested
          // map borderless avoids the loud double-frame that previously made
          // the map look detached from its own metadata.
          nested
            ? "h-[clamp(208px,56vw,304px)] rounded-t-[16px] rounded-b-none sm:h-[clamp(240px,32vw,360px)]"
            : "h-48 sm:h-56",
        )}
      >
        <LiveMap
          point={point}
          viewportResetKey={viewportResetKey}
          avatarUrl={avatarUrl}
          displayName={displayName}
        />
        <div className="pointer-events-none absolute left-3 top-3">
          <span
            className={cn(
              "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[12px] font-semibold shadow-[0_10px_28px_rgba(0,0,0,0.18)] backdrop-blur-xl",
              isStale
                ? "border-amber-400/40 bg-amber-950/70 text-amber-50"
                : "border-emerald-300/40 bg-emerald-950/70 text-emerald-50",
            )}
          >
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                isStale
                  ? "bg-amber-300"
                  : freshness.state === "check_in"
                    ? "bg-emerald-300"
                    : "animate-pulse bg-emerald-300",
              )}
              aria-hidden="true"
            />
            {statusLabel}
          </span>
        </div>
      </div>

      {!nested || point.drive || showNavigation ? (
        <div className={cn("space-y-3 p-3.5 sm:p-4", nested && "space-y-2 p-3")}>
          {!nested ? (
            <div className="min-w-0">
              <p className="break-words text-[13px] font-medium leading-5 text-[color:var(--app-secondary-label)] [overflow-wrap:anywhere]">
                Updated {captured}
                {accuracy ? ` - ${accuracy}` : ""} -{" "}
                {locationSourceLabel(point.sourcePlatform)}
              </p>
            </div>
          ) : null}

          {point.drive ? (
            <div className="rounded-[14px] border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] p-3">
              <p className="flex items-center gap-1.5 text-[12px] font-semibold text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]">
                <Route className="h-3.5 w-3.5" aria-hidden="true" />
                Driving to {point.drive.destination.label}
              </p>
              <p className="mt-0.5 text-[13px] font-semibold text-foreground">
                {driveEtaText(point.drive.etaSeconds)}
              </p>
            </div>
          ) : null}

          {showNavigation ? (
            <div className="grid gap-2">
              <Button
                asChild
                variant="outline"
                size="sm"
                className="h-10 w-full min-w-0 rounded-full border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)] hover:bg-[color:var(--app-accent-surface-strong)]"
              >
                <a
                  href={directionsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="Open Google Maps directions to shared live location"
                >
                  <Route className="h-4 w-4" aria-hidden="true" />
                  Directions
                </a>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {isStale && staleAction ? (
        <div
          data-testid="one-location-map-refresh-action"
          className="flex min-w-0 justify-end px-3.5 py-2"
        >
          {staleAction}
        </div>
      ) : null}
    </div>
  );
}

function ActionButton({
  busy,
  busyKey,
  children,
  ...props
}: ComponentProps<typeof Button> & { busy: BusyState; busyKey: BusyState }) {
  return (
    <Button {...props} disabled={props.disabled || busy === busyKey}>
      {busy === busyKey ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
      ) : null}
      {children}
    </Button>
  );
}


const onePanelClassName =
  "w-full min-w-0 max-w-full overflow-x-hidden rounded-[20px] border border-black/[0.05] bg-white shadow-[0_1px_2px_rgba(0,0,0,0.04),0_10px_30px_rgba(15,23,42,0.05)] dark:border-white/[0.08] dark:bg-[#1c1c1e]/90 dark:shadow-[0_12px_38px_rgba(0,0,0,0.28)]";
const oneScrollablePanelClassName = cn(
  onePanelClassName,
  "max-h-[min(70dvh,560px)] overflow-y-auto overscroll-contain [scrollbar-width:thin] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-black/20 dark:[&::-webkit-scrollbar-thumb]:bg-white/20",
);
const oneInsetClassName =
  "w-full min-w-0 max-w-full overflow-hidden rounded-[14px] border border-black/[0.04] bg-[#f7f7fa] text-[#1c1c1e] dark:border-white/[0.08] dark:bg-white/[0.07] dark:text-white";
const oneSecondaryTextClassName = "text-[#8e8e93] dark:text-white/55";

function sectionLabel(title: string, count?: number) {
  return (
    <div
      role="heading"
      aria-level={2}
      className="ml-1 flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-[15px] font-semibold leading-tight tracking-normal text-[#3a3a3c] dark:text-white/75"
    >
      {title}
      {typeof count === "number" && count > 0 ? (
        <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-[#ff3b30] px-1.5 text-[10px] font-bold text-white">
          {count}
        </span>
      ) : null}
    </div>
  );
}

function displayNameFromRecipient(recipient: OneLocationRecipient): string {
  return recipientLabel(recipient);
}

function EmptyOneState({
  icon: Icon,
  title,
  description,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
}) {
  return (
    <div className="flex min-h-24 min-w-0 max-w-full flex-col items-start gap-3 p-3.5 text-sm sm:flex-row sm:items-center">
      <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#f2f2f7] text-[#8e8e93] dark:bg-white/10 dark:text-white/55">
        <Icon className="h-4 w-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-[#1c1c1e] dark:text-white">
          {title}
        </div>
        {description ? (
          <div className="break-words text-[13px] leading-5 text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
            {description}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const ONE_LOCATION_TRUST_CHIPS: {
  icon: LucideIcon;
  label: string;
  detail: string;
}[] = [
  {
    icon: ShieldCheck,
    label: "End-to-end encrypted",
    detail: "Only picked people.",
  },
  {
    icon: Clock3,
    label: "Auto-expires",
    detail: "Stops on its own.",
  },
  {
    icon: Hand,
    label: "Stop anytime",
    detail: "End it in one tap.",
  },
];

const ONE_LOCATION_FIRST_RUN_STEPS: {
  icon: LucideIcon;
  title: string;
  detail: string;
}[] = [
  {
    icon: UsersRound,
    title: "Pick people",
    detail: "Choose or invite.",
  },
  {
    icon: Clock3,
    title: "Choose how long",
    detail: "Auto-stops.",
  },
  {
    icon: Send,
    title: "Share or request",
    detail: "Share yours or ask.",
  },
];

// One-time, friendly "how it works" card for first-time customers. It explains
// the whole flow in three plain steps so a brand-new user is never confused
// about what to do first. It is dismissible and the choice persists per user,
// and it auto-hides once the user already has any activity.
function OneLocationFirstRunGuide({ onDismiss }: { onDismiss: () => void }) {
  return (
    <section
      aria-label="How Location works"
      className="relative min-w-0 max-w-full overflow-hidden rounded-[20px] border border-[color:var(--app-accent-border)] bg-gradient-to-b from-[color:var(--app-accent-surface)] to-white p-4 shadow-sm dark:border-[color:var(--app-accent-border)] dark:from-[color:var(--app-accent-tint)] dark:to-transparent"
    >
      <button
        type="button"
        aria-label="Dismiss the getting started guide"
        onClick={onDismiss}
        className="absolute right-3 top-3 inline-flex h-7 w-7 items-center justify-center rounded-full text-[#8e8e93] transition-colors hover:bg-black/[0.05] hover:text-[#1c1c1e] dark:hover:bg-white/10 dark:hover:text-white"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="space-y-0.5 pr-8">
        <h3 className="text-[16px] font-semibold tracking-tight text-[#1c1c1e] dark:text-white">
          3 quick steps
        </h3>
        <p className="text-[13px] leading-snug text-[#8e8e93] dark:text-white/55">
          You choose when sharing starts.
        </p>
      </div>
      <ol className="mt-3 grid min-w-0 gap-2 sm:grid-cols-3">
        {ONE_LOCATION_FIRST_RUN_STEPS.map(
          ({ icon: Icon, title, detail }, index) => (
            <li
              key={title}
              className="flex min-w-0 items-start gap-2.5 rounded-[14px] border border-black/[0.04] bg-white/70 px-3 py-2.5 dark:border-white/[0.08] dark:bg-white/[0.06]"
            >
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-deep)]">
                <Icon className="h-4 w-4" aria-hidden="true" />
              </span>
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-[13px] font-semibold leading-tight text-[#1c1c1e] dark:text-white">
                  <span className="text-[color:var(--app-accent)] dark:text-[color:var(--app-accent-deep)]">
                    {index + 1}.
                  </span>
                  {title}
                </span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-[#8e8e93] dark:text-white/55">
                  {detail}
                </span>
              </span>
            </li>
          ),
        )}
      </ol>
    </section>
  );
}

// Compact reassurance row shown above the tabs so a first-time user immediately
// sees the three trust promises ("why this is safe") before doing anything.
function OneLocationTrustStrip() {
  return (
    <ul
      aria-label="How Location keeps you safe"
      className="grid min-w-0 max-w-full grid-cols-1 gap-2 sm:grid-cols-3"
    >
      {ONE_LOCATION_TRUST_CHIPS.map(({ icon: Icon, label, detail }) => (
        <li
          key={label}
          className="flex min-w-0 items-start gap-2.5 rounded-[14px] border border-black/[0.05] bg-white/80 px-3 py-2.5 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.06]"
        >
          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#34c759]/12 text-[#2dbd5a] dark:bg-[#34c759]/15">
            <Icon className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="min-w-0">
            <span className="block text-[13px] font-semibold leading-tight text-[#1c1c1e] dark:text-white">
              {label}
            </span>
            <span className="mt-0.5 block text-[11.5px] leading-snug text-[#8e8e93] dark:text-white/55">
              {detail}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function isLocationServicesDisabled(
  permission: HushhLocationPermissionState | null,
): boolean {
  return permission?.locationServicesEnabled === false;
}

/**
 * Refuse a share only when no attempt could succeed.
 *
 * `denied` used to appear here, which meant a permission value we merely read
 * could veto a share the device would have allowed — and on Safari, where the
 * value is unreadable and arrived as `unavailable`, it vetoed every share on a
 * perfectly working phone. The share paths now attempt and let a real denial
 * stop them, so this only guards what genuinely cannot be attempted.
 */
function locationPermissionBlocksSharing(
  permission: HushhLocationPermissionState | null,
): boolean {
  return locationBlockReason(permission) !== null;
}

function oneLocationShareMessage(text: string, url: string): string {
  return `${text}\n${url}`;
}

async function shareOneLocationLink(params: {
  title: string;
  text: string;
  url: string;
  dialogTitle: string;
  allowCopyFallback?: boolean;
  isCurrent?: () => boolean;
}): Promise<"native-share" | "web-share" | "copied"> {
  const url = publicInviteUrlLabel(params.url.trim());
  if (!url) {
    throw new Error("Create a public location link before sharing.");
  }
  const message = oneLocationShareMessage(params.text, url);

  const checkCurrent = () => {
    if (params.isCurrent?.() === false)
      throw new DOMException("Sharing was canceled.", "AbortError");
  };
  // Web Share must run in the button's activation, before lazy imports.
  if (isWeb()) {
    checkCurrent();
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      await navigator.share({title: params.title, text: params.text, url});
      return "web-share";
    }
    if (params.allowCopyFallback && await copyToClipboard(message)) return "copied";
    throw new Error("Sharing is not supported on this device.");
  }
  const { Capacitor } = await import("@capacitor/core");
  const { Share } = await import("@capacitor/share");
  checkCurrent();
  await Share.share(Capacitor.getPlatform() === "android"
    ? {title: params.title, text: message, dialogTitle: params.dialogTitle}
    : {title: params.title, text: params.text, url, dialogTitle: params.dialogTitle});
  return "native-share";
}

function readinessCopy(
  permission: HushhLocationPermissionState | null,
  observedDenial = false,
): {
  title: string;
  description: string;
  tone: "ready" | "warning" | "blocked" | "checking";
  actionLabel?: string;
} {
  if (!permission) {
    return {
      title: "Checking location readiness",
      description: "Checking this device.",
      tone: "checking",
    };
  }
  if (isLocationServicesDisabled(permission)) {
    return {
      title: "Turn on phone Location",
      description: "Turn on Location before sharing.",
      tone: "blocked",
      actionLabel: "Open Location Settings",
    };
  }
  if (permission.state === "prompt") {
    return {
      title: "Allow location permission",
      description: "Allow access before sharing.",
      tone: "warning",
      actionLabel: "Allow Location",
    };
  }
  // Only a refusal we actually observed proves the device is blocked. A
  // read-back `denied` may be stale, and on Safari it cannot be read at all —
  // so this offers to ask rather than declaring a dead end the user cannot act
  // on. `restricted` is genuinely unaskable and stays blocked.
  if (
    permission.state === "restricted" ||
    (permission.state === "denied" && observedDenial)
  ) {
    return {
      title: "Location permission blocked",
      description: "Allow access in Settings.",
      tone: "blocked",
      actionLabel: "Open Location Settings",
    };
  }
  if (permission.state === "denied") {
    return {
      title: "Allow location permission",
      description: "Allow access when prompted.",
      tone: "warning",
      actionLabel: "Allow Location",
    };
  }
  if (permission.state === "unavailable") {
    return {
      title: "Location unavailable",
      description: "Check Location settings and try again.",
      tone: "blocked",
      actionLabel: "Open Location Settings",
    };
  }
  return {
    title:
      permission.precise === false
        ? "Approximate location ready"
        : "Location ready",
    description:
      permission.precise === false
        ? "Accuracy may be approximate."
        : "Ready for sharing.",
    tone: permission.precise === false ? "warning" : "ready",
  };
}

function OneLocationInitialSkeleton() {
  return (
    <div
      aria-label="Loading Location"
      className="mx-auto w-full max-w-[720px] space-y-5"
      role="status"
    >
      <section className="space-y-2 px-1">
        {sectionLabel("Device readiness")}
        <div className="rounded-[20px] border border-[#34c759]/20 bg-[#34c759]/10 p-4 shadow-sm dark:border-[#34c759]/25 dark:bg-[#34c759]/12">
          <div className="flex items-center gap-3">
            <Skeleton className="h-10 w-10 shrink-0 rounded-full" />
            <Skeleton className="h-6 w-44 max-w-[70%] rounded-lg" />
          </div>
        </div>
        <div className={cn(onePanelClassName, "p-3.5")}>
          <Skeleton className="h-11 w-full rounded-full" />
        </div>
      </section>

      <section className="space-y-4 px-1">
        <div className="flex h-9 w-full rounded-[9px] bg-[#efeff0] p-[3px] dark:bg-white/10">
          <Skeleton className="h-full flex-1 rounded-[7px]" />
          <Skeleton className="h-full flex-1 rounded-[7px] opacity-60" />
        </div>

        <Skeleton className="h-10 w-full rounded-[14px]" />

        <div className={onePanelClassName}>
          {Array.from({ length: 3 }).map((_, index) => (
            <div
              key={index}
              className="relative flex items-center gap-3 p-3.5 after:absolute after:bottom-0 after:left-[62px] after:right-0 after:border-b after:border-black/[0.05] last:after:hidden dark:after:border-white/[0.08]"
            >
              <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1 space-y-2">
                <Skeleton className="h-4 w-40 max-w-full rounded-lg" />
                <Skeleton className="h-3 w-56 max-w-full rounded-lg" />
              </div>
              <Skeleton className="h-8 w-20 shrink-0 rounded-full" />
            </div>
          ))}
        </div>

        <Skeleton className="h-9 w-full rounded-full" />

        <div className={cn(onePanelClassName, "space-y-3 p-3.5")}>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_150px]">
            <Skeleton className="h-11 rounded-[14px]" />
            <Skeleton className="h-11 rounded-[14px]" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Skeleton className="h-8 w-32 rounded-full" />
            <Skeleton className="h-8 w-24 rounded-full" />
          </div>
          <Skeleton className="h-12 w-full rounded-[16px]" />
        </div>
      </section>

      <section className="space-y-2 px-1">
        {sectionLabel("Approvals")}
        <div className={cn(onePanelClassName, "flex items-center gap-3 p-3.5")}>
          <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-40 rounded-lg" />
            <Skeleton className="h-3 w-56 max-w-full rounded-lg" />
          </div>
        </div>
      </section>

      <section className="space-y-2 px-1">
        {sectionLabel("Create public link")}
        <div className={cn(onePanelClassName, "space-y-3 p-3.5")}>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_150px]">
            <Skeleton className="h-10 rounded-[12px]" />
            <Skeleton className="h-10 rounded-[12px]" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Skeleton className="h-10 w-full rounded-full sm:w-44" />
            <Skeleton className="h-10 w-full rounded-full sm:w-24" />
            <Skeleton className="h-10 w-full rounded-full sm:w-24" />
          </div>
        </div>
      </section>

      <section className="space-y-2 px-1">
        {sectionLabel("Shared with me")}
        <div className={cn(onePanelClassName, "flex items-center gap-3 p-3.5")}>
          <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-40 rounded-lg" />
            <Skeleton className="h-3 w-64 max-w-full rounded-lg" />
          </div>
        </div>
      </section>
    </div>
  );
}

type OneLocationAgentPageProps = {
  mode?: "workspace" | "setup";
  /** Nested map route retains the same in-memory, vault-scoped workspace. */
  surface?: "hub" | "map";
  onSetupReadinessChange?: (ready: boolean) => void;
  onSetupComplete?: () => void | Promise<void>;
  onSetupSkip?: () => void | Promise<void>;
  onSetupBack?: () => Promise<void>;
};

const SAVED_LOCATION_PROMPT_LEGACY_KEY_PREFIX =
  "one_location_saved_location_prompt_v1";
const SAVED_LOCATION_PROMPT_OUTCOME_KEY_PREFIX =
  "one_location_saved_location_prompt_v2";

function savedLocationPromptKey(prefix: string, userId: string): string {
  return `${prefix}:${userId}`;
}

function readPlacesBannerDismissed(key: string | null): boolean {
  if (!key || typeof window === "undefined") return false;
  try { return window.localStorage.getItem(key) === "1"; } catch { return false; }
}

/**
 * How long a confirmed nearby checkout suppresses the next one.
 *
 * Deliberately short. Nearby presence is account-wide rather than per-device,
 * so this device's belief that it already checked out can be made wrong by a
 * check-in somewhere else. Any window long enough to cover that is far too
 * long: it would let a pause silently skip the checkout and leave someone
 * visible while being told they are not. Ten seconds absorbs a person flicking
 * the switch — the only thing that can actually reach the 6/minute nearby-write
 * limit — and no real cross-device sequence fits inside it.
 */
const NEARBY_CHECKOUT_DEDUPE_MS = 10_000;

function googleOnboardingOutcome(result: OneLocationContactSignalResult, owner: string | null): OnboardingContactSyncResult {
  const outcome = describeContactSyncOutcome(result);
  const matches = result.matches.map((match) => ({
    userId: match.userId, displayName: match.displayName || "Hushh user", connectionStatus: match.outcome,
  })).filter((match) => match.userId && match.userId !== owner);
  if (matches.length) return { status: "matched", matches, partial: result.partial,
    ...(result.partial || result.mutationOutcomeUnknown ? { summary: outcome.description } : {}) };
  if (result.mutationOutcomeUnknown) return { status: "failed", message: "Some contact results need confirmation. Try contact sync again.", canOpenSettings: false };
  return { status: "none", partial: result.partial, ...(result.partial ? { summary: outcome.description } : {}) };
}

export function OneLocationAgentPageContent({
  mode = "workspace",
  surface = "hub",
  onSetupReadinessChange,
  onSetupComplete,
  onSetupSkip,
  onSetupBack,
}: OneLocationAgentPageProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  // The onboarding Back layer calls this only at Features. Its exit has an
  // explicit destination so native Back cannot recurse into that same layer.
  const handleOnboardingBack = useCallback(() => {
    if (onSetupBack) { void onSetupBack(); return; }
    requestInternalAppNavigation({
      href: ROUTES.ONE_HOME,
      replace: false,
      scroll: false,
      source: "tap",
      transitionMode: "full",
    });
  }, [onSetupBack]);
  const locationNativeFrame = useRef<HTMLDivElement | null>(null);
  const auth = useRequireAuth();
  // Viewer avatar for the SELF location preview only, so the marker is the
  // owner's face (photo or initials fallback) and never the stock pin.
  // Previews of other people's shares deliberately get no avatar: stamping
  // the viewer's face on someone else's location would misattribute it.
  const selfAvatarUrl = useEffectiveAvatarUrl();
  // The backend identity is authoritative for UAT/native phone verification.
  // Firebase's User object can remain phone-less even after AuthContext has
  // hydrated the verified number, so contact normalization must use both.
  const accountPhoneNumber = auth.phoneNumber ?? auth.user?.phoneNumber ?? null;
  const contactSyncUserId = auth.userId ?? null;
  const contactSyncIdentityRef = useRef({
    userId: contactSyncUserId,
    accountPhoneNumber,
  });
  useLayoutEffect(() => {
    contactSyncIdentityRef.current = {
      userId: contactSyncUserId,
      accountPhoneNumber,
    };
  }, [accountPhoneNumber, contactSyncUserId]);
  const resolveContactPrivacyIdToken = useCallback(
    async () => auth.user?.getIdToken() ?? null,
    [auth.user],
  );
  const {
    requestContactCheck,
    dialogProps: contactDiscoverabilityConsentDialogProps,
  } = useContactDiscoverabilityConsent({
    userId: contactSyncUserId,
    getIdToken: auth.user ? resolveContactPrivacyIdToken : null,
    actionLabel: "Sync contacts",
  });
  const { isVaultUnlocked, vaultOwnerToken, vaultKey } = useVault();
  const vaultUnlockGeneration = useVaultUnlockGeneration();
  const savedPlacesRevision = usePkmDomainChangeRevision(auth.userId, LOCATION_PKM_DOMAIN);
  const savedPlacesDisplaySession = useMemo(() => (
    auth.userId && isVaultUnlocked && vaultKey
      ? { userId: auth.userId, vaultKey, unlockGeneration: vaultUnlockGeneration }
      : null
  ), [auth.userId, isVaultUnlocked, vaultKey, vaultUnlockGeneration]);
  const savedPlacesVaultSession = useMemo(() => (
    savedPlacesDisplaySession && vaultOwnerToken
      ? { userId: savedPlacesDisplaySession.userId, vaultKey: savedPlacesDisplaySession.vaultKey, vaultOwnerToken }
      : null
  ), [savedPlacesDisplaySession, vaultOwnerToken]);
  const [savedPlacesAvailability, setSavedPlacesAvailability] = useState<{
    session: NonNullable<typeof savedPlacesDisplaySession>;
    revision: number;
    empty: boolean;
    places: SavedLocation[];
  } | null>(null);

  useEffect(() => {
    setSavedPlacesAvailability(null);
  }, [savedPlacesDisplaySession, savedPlacesRevision]);

  useEffect(() => {
    let cancelled = false;
    if (!savedPlacesDisplaySession || !savedPlacesVaultSession) return;
    // The optional reminder appears only after this owner's encrypted places
    // have been read. Unknown, locked, failed and superseded reads stay hidden.
    void loadSavedLocations(savedPlacesVaultSession)
      .then((places) => {
        if (!cancelled) setSavedPlacesAvailability({
          session: savedPlacesDisplaySession,
          revision: savedPlacesRevision,
          empty: places.length === 0,
          places,
        });
      })
      .catch(() => { /* A failed read never establishes that there are no places. */ });
    return () => { cancelled = true; };
  }, [savedPlacesDisplaySession, savedPlacesVaultSession, savedPlacesRevision]);
  const pendingCircleInviteToken = useMemo(
    () => String(searchParams.get("circleInviteToken") || "").trim(),
    [searchParams],
  );
  const focusedCircleMemberInviteId = useMemo(
    () => String(searchParams.get("circleInviteId") || "").trim() || null,
    [searchParams],
  );
  const [stateEntry, setStateEntry] = useState<{
    userId: string;
    state: OneLocationState;
  } | null>(() => {
    if (!auth.userId) return null;
    const snapshot = OneLocationStateResource.readPresentation(auth.userId);
    return snapshot ? { userId: auth.userId, state: snapshot } : null;
  });
  // A previous account's state must never survive an auth transition, even for
  // one render. The resource is scoped to the signed-in owner and memory-only.
  const state = stateEntry?.userId === auth.userId ? stateEntry.state : null;

  useEffect(() => {
    const userId = auth.userId;
    if (!userId) {
      setStateEntry(null);
      return;
    }

    const key = OneLocationStateResource.key(userId);
    const cache = CacheService.getInstance();
    const applySnapshot = () => {
      const snapshot = OneLocationStateResource.readPresentation(userId);
      setStateEntry(snapshot ? { userId, state: snapshot } : null);
    };

    applySnapshot();
    return cache.subscribe((event) => {
      if (
        (event.type === "set" && event.key === key) ||
        (event.type === "invalidate" && event.keys.includes(key)) ||
        (event.type === "invalidate_user" &&
          event.userId === userId &&
          event.keys.includes(key)) ||
        event.type === "clear"
      ) {
        applySnapshot();
      }
    });
  }, [auth.userId]);
  const [permission, setPermission] =
    useState<HushhLocationPermissionState | null>(null);
  useEffect(() => {
    const observePermission = (event: Event) => {
      setPermission((event as CustomEvent<HushhLocationPermissionState>).detail);
    };
    window.addEventListener("hushh:location-permission-observed", observePermission);
    return () => window.removeEventListener("hushh:location-permission-observed", observePermission);
  }, []);
  // Set only by a capture attempt that came back with a real PERMISSION_DENIED.
  // A denial we observed is trustworthy in a way a queried one is not, so this
  // — not the permission API — is what lets the UI say "blocked" and route the
  // user to settings. Cleared the moment any capture succeeds.
  const observedLocationDenialRef = useRef(false);
  const [locationDenialObserved, setLocationDenialObserved] = useState(false);
  useEffect(() => {
    onSetupReadinessChange?.(
      true,
    );
  }, [onSetupReadinessChange]);
  const [busy, setBusy] = useState<BusyState>(null);
  // Per-grant revoke tracking so "Stop sharing" only spins on the specific
  // active-share card the user tapped, not every active share at once.
  const [revokingGrantId, setRevokingGrantId] = useState<string | null>(null);
  /** Which sent request is being taken back. Keyed by request, not by grant. */
  const [withdrawingRequestId, setWithdrawingRequestId] = useState<
    string | null
  >(null);
  /** Which grant is showing the inline duration editor, wherever it's listed. */
  const [editingGrantId, setEditingGrantId] = useState<string | null>(null);
  const [requestingMoreTimeKey, setRequestingMoreTimeKey] = useState<
    string | null
  >(null);
  // One shared 30s coarse clock for every "time left" on this screen;
  // useCoarseClock aligns wakes across surfaces and resyncs on visibilitychange.
  const nowMs = useCoarseClock(30_000);
  const approvalsNowMs = nowMs;
  /*
   * The live share card's own time editor. Separate from the three flags above
   * on purpose: those edit a share somebody else is giving you, where more time
   * has to be asked for. This one edits the share you are giving, where more
   * time is yours to grant and applies immediately.
   */
  const [liveShareDurationEditing, setLiveShareDurationEditing] =
    useState(false);
  const [liveShareDurationGrantId, setLiveShareDurationGrantId] = useState<
    string | null
  >(null);
  const [liveShareDurationHours, setLiveShareDurationHours] = useState(
    GRANT_EDIT_DURATION_FALLBACK,
  );
  const [liveShareDurationSaving, setLiveShareDurationSaving] = useState(false);
  // Opt-in: keep publishing location while the app is backgrounded (native only).
  const [backgroundShareEnabled, setBackgroundShareEnabled] = useState(false);
  const [backgroundDisclosureOpen, setBackgroundDisclosureOpen] = useState(false);
  const [backgroundDisclosurePending, setBackgroundDisclosurePending] = useState(false);
  const backgroundAwaitingResumeRef = useRef(false);
  // Monotonic counter bumped each time a share completes successfully, so the
  // redesign hub can close the 2-step share flow and return to the main screen.
  const [shareCompletedTick, setShareCompletedTick] = useState(0);
  // Where to land once a share completes, when the caller wants somewhere
  // other than the clean hub.
  //
  // A hands-free share is invisible: One says it started sharing and the
  // screen returns to a hub that looks exactly as it did before. This lets
  // the voice path ask to be dropped on Active shares instead, which is both
  // the proof it happened and the way to stop it.
  //
  // A ref rather than state, because the value has to be readable by the
  // completion effect on the very render the tick bumps -- and because taps
  // must keep landing on the clean hub, which they do by never setting it.
  const shareCompletedDestinationRef = useRef<string | null>(null);

  const [sosIncident, updateSosIncident] = useState<SosIncident | null>(null);
  const sosIncidentRef = useRef<SosIncident | null>(null);
  const [sosDispatch, setSosDispatch] = useState<{
    owner: string;
    status: "sending" | "sent" | "email-only" | "failed" | "unconfirmed";
    incidentStartedAt?: string;
  } | null>(null);
  const sosOwnerRef = useRef(auth.userId);
  const sosOperations = useRef(new SosOperationGate());
  const smsOperations = useRef(new OwnerOperationGate());
  const checkInOperations = useRef(new OwnerOperationGate());
  const publicLinkOperations = useRef(new OwnerOperationGate());
  const smsRosterRevision = useRef(0);
  useEffect(() => { sosOwnerRef.current = auth.userId; }, [auth.userId]);
  const setSosIncident = useCallback((incident: SosIncident | null) => {
    sosIncidentRef.current = incident;
    updateSosIncident(incident);
  }, []);
  const [sosEmergency, setSosEmergency] = useState<EmergencyInfo | null>(null);
  const [sosEmergencyStatus, setSosEmergencyStatus] =
    useState<EmergencyNumberLookupStatus>("idle");
  type SosLocationResolution = {
    point: PlainLocationPoint | null;
    failure?: LocationFailure;
    lastKnown?: boolean;
  };
  const sosLocationResolutionRef = useRef<{
    allowPermissionPrompt: boolean;
    ownerId: string | null;
    sending: boolean;
    promise: Promise<SosLocationResolution>;
  } | null>(null);
  const sosEmergencyLookupIdRef = useRef(0);
  /**
   * The fix the currently displayed emergency number was confirmed at, so a
   * later fix nearby can reuse it instead of re-resolving, and a distant one
   * forces a fresh lookup rather than silently keeping the old country.
   */
  const sosEmergencyOriginRef = useRef<PlainLocationPoint | null>(null);
  /**
   * The lookup currently in flight and the point that started it. Save My Soul
   * and the background warmer can both react to the same fix within a tick, and
   * an emergency screen is the last place to spend a second geocode — or to let
   * two racing lookups decide the number by arrival order.
   */
  const sosEmergencyInFlightRef = useRef<{
    point: PlainLocationPoint;
    promise: Promise<void>;
  } | null>(null);

  // Hydrate the persisted SOS incident for the signed-in owner. The record is
  // owner-scoped, so this waits for the id and re-runs if it changes: another
  // account's alert is never shown, and a voice-armed alert confirmed on Home
  // (persisted by the publisher bridge) is picked up here on arrival.
  useEffect(() => {
    setSosIncident(auth.userId ? loadSosIncident(auth.userId) : null);
  }, [auth.userId, setSosIncident]);

  const [locationOnboardingGate, setLocationOnboardingGate] =
    useState<OneLocationOnboardingGate>("checking");
  const {
    screen: locationOnboardingStep,
    setScreen: setLocationOnboardingStep,
    clearProgress: clearLocationOnboardingProgress,
  } = useLocationOnboardingProgress(auth.userId, mode);
  const [saveLocationModalOpen, setSaveLocationModalOpen] = useState(false);
  const [onboardingPlaceSavedForUser, setOnboardingPlaceSavedForUser] = useState<string | null>(null);
  const [onboardingSavedLocation, setOnboardingSavedLocation] = useState<{
    userId: string;
    id: string;
  } | null>(null);
  const [savedPlaceCaptureBusy, setSavedPlaceCaptureBusy] = useState(false);
  const placesBannerKey = auth.userId
    ? `one_location_places_banner_dismissed_v1:${auth.userId}`
    : null;
  const [placesBannerEntry, setPlacesBannerEntry] = useState(() => ({
    key: placesBannerKey,
    dismissed: readPlacesBannerDismissed(placesBannerKey),
  }));
  if (placesBannerEntry.key !== placesBannerKey) {
    setPlacesBannerEntry({ key: placesBannerKey, dismissed: readPlacesBannerDismissed(placesBannerKey) });
  }
  const dismissPlacesBanner = useCallback((_announce = true) => {
    setPlacesBannerEntry({ key: placesBannerKey, dismissed: true });
    if (placesBannerKey) {
      try { window.localStorage.setItem(placesBannerKey, "1"); } catch { /* Mounted dismissal still works. */ }
    }
  }, [placesBannerKey]);
  // Saved-place prompt shown once per mounted journey after Location is ready.
  // Active root-setup replay deliberately gets a fresh opportunity.
  const [saveLocationPoint, setSaveLocationPoint] =
    useState<PlainLocationPoint | null>(null);
  // A confirmed place is memory-only and isolated to the active account.
  const [onboardingConfirmedPoint, setOnboardingConfirmedPoint] =
    useState<PlainLocationPoint | null>(null);
  const [saveLocationAddress, setSaveLocationAddress] = useState<string | null>(
    null,
  );
  const [saveLocationAddressLoading, setSaveLocationAddressLoading] =
    useState(false);
  const [saveLocationSaving, setSaveLocationSaving] = useState(false);
  const [savedLocationRendererAccepted, setSavedLocationRendererAccepted] =
    useState(false);
  const [savedLocationSessionUserId, setSavedLocationSessionUserId] = useState(
    auth.userId,
  );
  const savedLocationPromptInFlightRef = useRef<Promise<boolean> | null>(null);
  const savedLocationAddressResolutionIdRef = useRef(0);
  const savedLocationSessionEpochRef = useRef(0);
  const savedLocationPointUserIdRef = useRef<string | null>(null);

  useEffect(() => () => {
    // Device work can finish after route navigation; it no longer owns this UI.
    savedLocationSessionEpochRef.current += 1;
    savedLocationAddressResolutionIdRef.current += 1;
    savedLocationPromptInFlightRef.current = null;
  }, []);

  useEffect(() => {
    let cancelled = false;
    setSavedLocationRendererAccepted(false);
    if (!vaultOwnerToken) return () => undefined;

    void OneLocationService.getMapState(vaultOwnerToken)
      .then((state) => {
        if (cancelled) return;
        setSavedLocationRendererAccepted(
          state.preferences.rendererConsentVersion ===
            GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
        );
      })
      .catch(() => {
        // Fail closed and show the disclosure when canonical preference state
        // is unavailable. Root setup without a vault stays session-only.
      });

    return () => {
      cancelled = true;
    };
  }, [auth.userId, vaultOwnerToken]);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeMode, setActiveMode] = useState<ShareMode>("share");
  const locationTab = normalizeLocationTab(
    searchParams.get(LOCATION_TAB_PARAM),
  );
  const setLocationTab = useCallback(
    (next: LocationTab) => {
      const params = new URLSearchParams(searchParams.toString());
      if (next === "compose") {
        params.delete(LOCATION_TAB_PARAM);
      } else {
        params.set(LOCATION_TAB_PARAM, next);
      }
      const query = params.toString();
      router.replace(query ? `/one/location?${query}` : "/one/location", {
        scroll: false,
      });
    },
    [router, searchParams],
  );

  const [shareReviewOpen, setShareReviewOpen] = useState(false);
  const [recipientSearch, setRecipientSearch] = useState("");
  const [recipientPageRows, setRecipientPageRows] = useState<
    OneLocationRecipient[] | null
  >(null);
  const [pagedRecipientsByUserId, setPagedRecipientsByUserId] = useState<
    Map<string, OneLocationRecipient>
  >(() => new Map());
  const [recipientPage, setRecipientPage] = useState(1);
  const [recipientPageHasMore, setRecipientPageHasMore] = useState(false);
  const [recipientPageTotalCount, setRecipientPageTotalCount] = useState(0);
  const [recipientPageLoading, setRecipientPageLoading] = useState(false);
  const recipientPageRequestRef = useRef(0);
  const [shareRecipientSearch, setShareRecipientSearch] = useState("");
  const [shareRecipientPageRows, setShareRecipientPageRows] = useState<
    OneLocationRecipient[] | null
  >(null);
  const shareRecipientPageRequestRef = useRef(0);
  const [oneNetworkListExpanded, setOneNetworkListExpanded] = useState(false);
  const [selectedRecipientId, setSelectedRecipientId] = useState("");
  const [selectedRequestOwnerId, setSelectedRequestOwnerId] = useState("");
  // A Circle is an atomic audience choice, not a temporary way to rewrite the
  // individually selected contacts. Expand both sources only for delivery.
  const [
    selectedDirectRecipientIds,
    setSelectedRecipientIds,
    selectedDirectRecipientIdsRef,
  ] = useShareRecipientSelectionState();
  const [selectedShareCircleSelections, setSelectedShareCircleSelectionsState] =
    useState<CircleRecipientSelection[]>([]);
  const selectedShareCircleSelectionsRef = useRef<CircleRecipientSelection[]>(
    [],
  );
  const setSelectedShareCircleSelections = useCallback(
    (next: SetStateAction<CircleRecipientSelection[]>): CircleRecipientSelection[] => {
      const resolved =
        typeof next === "function"
          ? next(selectedShareCircleSelectionsRef.current)
          : next;
      selectedShareCircleSelectionsRef.current = resolved;
      setSelectedShareCircleSelectionsState(resolved);
      return resolved;
    },
    [],
  );
  const [pendingShareCircleIds, setPendingShareCircleIds] = useState<string[]>(
    [],
  );
  const pendingShareCircleIdsRef = useRef<Set<string>>(new Set());
  const shareComposerGenerationRef = useRef(0);
  const shareAudienceOwnerUserIdRef = useRef(auth.userId);
  const circleInviteOwnerEpochRef = useRef(0);
  const shareDeliveryAttemptRef = useRef<symbol | null>(null);
  const pendingPrecisionUpdateRef = useRef<Promise<void> | null>(null);
  const [shareDeliveryPending, setShareDeliveryPending] = useState(false);
  const shareComposerMountedRef = useRef(true);
  useEffect(
    () => {
      shareComposerMountedRef.current = true;
      return () => {
        shareComposerMountedRef.current = false;
        // Pending location capture / encryption belongs to this mounted
        // composer. Invalidating the generation prevents route or auth-guard
        // unmounts from completing a share with credentials captured by a
        // screen that is gone.
        shareComposerGenerationRef.current += 1;
        circleInviteOwnerEpochRef.current += 1;
      };
    },
    [],
  );
  const selectedRecipientIds = useMemo(
    () =>
      mergeShareAudienceRecipientIds(
        selectedDirectRecipientIds,
        selectedShareCircleSelections,
      ),
    [selectedDirectRecipientIds, selectedShareCircleSelections],
  );
  const [selectedRequestOwnerIds, setSelectedRequestOwnerIds] = useState<
    string[]
  >([]);
  const [contactSignal, setContactSignal] =
    useState<OneLocationContactSignalState>(INITIAL_CONTACT_SIGNAL_STATE);
  const [deviceContactSyncResult, setContactSyncResult] =
    useState<OneLocationContactSignalResult | null>(null);
  const [onboardingContactResult, setOnboardingContactResult] =
    useState<OnboardingContactSyncResult | null>(null);
  /**
   * Whether the last Google read on onboarding came back empty. Latched in
   * page state (not derived from the Google session snapshot) because
   * dismissing the results sheet clears that snapshot -- deriving from it
   * would hide the account switcher at exactly the moment the person reaches
   * the inline empty state it belongs to.
   */
  const [onboardingGoogleEmpty, setOnboardingGoogleEmpty] = useState(false);
  const googleContactSync = useGoogleContactSync(contactSyncUserId);
  const { run: runGoogleContactSync, clear: clearGoogleContactSync } = googleContactSync;
  const contactSyncResult = googleContactSync.result ?? deviceContactSyncResult;
  const contactInvitations = useContactInvitations(contactSyncUserId);
  const { clear: clearContactInvitations, beginSync: beginContactInvites, open: openContactInvitations } = contactInvitations;
  const [deviceContactSyncResultsOpen, setContactSyncResultsOpenState] = useState(false);
  const contactSyncResultsOpen = googleContactSync.phase !== "idle" ? googleContactSync.open : deviceContactSyncResultsOpen;
  const setContactSyncResultsOpen = useCallback((open: boolean) => {
    if (!open) clearGoogleContactSync();
    if (!open) clearContactInvitations();
    setContactSyncResultsOpenState(open);
  }, [clearContactInvitations, clearGoogleContactSync]);
  const contactResultOwnerUserIdRef = useRef(contactSyncUserId);
  useLayoutEffect(() => {
    if (contactResultOwnerUserIdRef.current === contactSyncUserId) return;
    contactResultOwnerUserIdRef.current = contactSyncUserId;
    // Results include local address-book names and must never survive an
    // in-place auth account replacement.
    setContactSyncResult(null);
    setOnboardingContactResult(null);
    setOnboardingGoogleEmpty(false);
    setContactSyncResultsOpen(false);
    setContactSignal(INITIAL_CONTACT_SIGNAL_STATE);
  }, [contactSyncUserId, setContactSyncResultsOpen]);
  const [activityRange, setActivityRange] =
    useState<OneLocationActivityRange>("30d");
  const [activitySnapshot, setActivitySnapshot] =
    useState<OneLocationActivityResponse | null>(null);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [shareDurationHours, setShareDurationHours] = useState(
    ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS,
  );
  const [shareMessage, setShareMessage] = useState("");
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareCircleNotice, setShareCircleNotice] = useState<string | null>(null);
  const [accountSettingsBusy, setAccountSettingsBusy] = useState(false);
  const [accountSettingsRevision, setAccountSettingsRevision] = useState(0);
  const lastEnvelopeIdByGrantRef = useRef<Map<string, string>>(new Map());
  const etagByGrantRef = useRef<Map<string, string>>(new Map());
  const trackedViewedGrantsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    lastEnvelopeIdByGrantRef.current = new Map();
    etagByGrantRef.current = new Map();
    trackedViewedGrantsRef.current = new Set();
  }, [auth.userId]);
  useEffect(() => {
    if (!auth.userId) return;
    return LocationAccountSettingsResource.subscribe(auth.userId, () => {
      setAccountSettingsRevision((current) => current + 1);
    });
  }, [auth.userId]);
  const [durationHours, setDurationHours] = useState(
    ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS,
  );
  const [circleInviteDurationHours, setCircleInviteDurationHours] =
    useState("24");
  const [lastLocationCheckedMessage, setLastLocationCheckedMessage] = useState<
    string | null
  >(null);
  const [sosSentRecipientNames, setSosSentRecipientNames] = useState<string[]>(
    [],
  );
  const [myLocationAddress, setMyLocationAddress] = useState<string | null>(
    null,
  );
  const myLocationGeocodeKeyRef = useRef<string | null>(null);
  const locationExplicitlyActivatedRef = useRef(false);
  const canonicalSharingStateSyncInFlightRef = useRef(false);
  useEffect(() => {
    setLastLocationCheckedMessage(null);
    setSosSentRecipientNames([]);
    setMyLocationAddress(null);
    myLocationGeocodeKeyRef.current = null;
    locationExplicitlyActivatedRef.current = false;
    canonicalSharingStateSyncInFlightRef.current = false;
  }, [auth.userId]);
  const syncCanonicalSharingStateOn = useCallback(() => {
    if (
      !auth.userId ||
      !vaultOwnerToken ||
      shouldSkipReviewerBackgroundWritesForAutomation() ||
      canonicalSharingStateSyncInFlightRef.current
    ) {
      return;
    }
    const accountSettings = LocationAccountSettingsResource.peek(
      auth.userId,
    ).settings;
    if (accountSettings?.sharing_state !== "unset") {
      return;
    }
    const targetUserId = auth.userId;
    canonicalSharingStateSyncInFlightRef.current = true;
    void Promise.resolve(
      updateLocationAccountSettings(vaultOwnerToken, {
        sharingState: "on",
        consentVersion: LOCATION_SHARING_CONSENT_VERSION,
      }),
    )
      .then((result) => {
        if (result?.settings) {
          LocationAccountSettingsResource.write(targetUserId, result.settings);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        canonicalSharingStateSyncInFlightRef.current = false;
      });
  }, [auth.userId, vaultOwnerToken]);
  const markExplicitLocationActivationAndSync = useCallback(() => {
    locationExplicitlyActivatedRef.current = true;
    syncCanonicalSharingStateOn();
  }, [syncCanonicalSharingStateOn]);
  const [requestMessage, setRequestMessage] = useState("");
  const [referralTargets, setReferralTargets] = useState<
    Record<string, string>
  >({});
  /**
   * The link as it came back from the create call, this session only.
   *
   * Kept because the server's copy arrives one refetch later: between "created"
   * and the next `getState` there is a window where the only place the URL
   * exists is this variable. `publicInviteUrl` below prefers the server's copy
   * and falls back to this one.
   *
   * Keep the invite id so a later authoritative state read can clear this
   * temporary fallback when the server reports expiry or revocation.
   */
  const [createdPublicInvite, setCreatedPublicInvite] = useState<{
    url: string;
    inviteId: string | null;
    invite?: OneLocationPublicInvite | null;
    seenOnServer?: boolean;
  } | null>(null);
  /**
   * The public link's own duration, deliberately not the shared `durationHours`.
   *
   * One `durationHours` string is written by the Ask composer and the Circle
   * invite screen and read by all three lanes, which is how a public link ended
   * up posting the 24 hours somebody picked on another screen. The clamp at
   * post time caught that, but only by silently shortening what the person had
   * been shown. Now that the control lives permanently on the Links tab rather
   * than behind a button, it would be writing that shared string every time
   * anyone browsed past it.
   */
  const [publicLinkDurationHours, setPublicLinkDurationHours] = useState("1");
  const [linkReview, setLinkReview] = useState<{
    owner: string;
    duration: number;
    generation: ReturnType<typeof getAuthSessionGeneration>;
    epoch: ReturnType<typeof snapshotVaultSessionEpoch>;
  } | null>(null);
  const [createdCircleInvite, setCreatedCircleInvite] = useState<{
    ownerUserId: string;
    inviteId: string | null;
    url: string;
    seenOnServer?: boolean;
  } | null>(null);
  const [incomingCircleMemberInvites, setIncomingCircleMemberInvites] =
    useState<OneLocationCircleMemberInvite[]>([]);
  const [
    incomingCircleMemberInvitesLoading,
    setIncomingCircleMemberInvitesLoading,
  ] = useState(false);
  const [
    incomingCircleMemberInvitesError,
    setIncomingCircleMemberInvitesError,
  ] = useState<string | null>(null);
  const [
    resolvedCircleMemberInviteFocusId,
    setResolvedCircleMemberInviteFocusId,
  ] = useState<string | null>(null);
  const circleMemberInviteRequestRef = useRef(0);
  const [namedCircleShareContext, setNamedCircleShareContext] = useState<{
    circleId: string;
    circleName: string;
    recipientUserIds: string[];
    recipients: OneLocationRecipient[];
  } | null>(null);
  useLayoutEffect(() => {
    if (shareAudienceOwnerUserIdRef.current === auth.userId) return;

    // A Circle lookup belongs to one account and one composer lifetime. Clear
    // both its visible draft and its synchronous cursors before the next owner
    // can interact; an old network response is rejected by the generation
    // check in handleSelectNamedCircleForShare.
    shareAudienceOwnerUserIdRef.current = auth.userId;
    circleInviteOwnerEpochRef.current += 1;
    shareComposerGenerationRef.current += 1;
    refreshInFlightRef.current = null;
    shareDeliveryAttemptRef.current = null;
    setShareDeliveryPending(false);
    pendingShareCircleIdsRef.current.clear();
    setPendingShareCircleIds((current) => (current.length ? [] : current));
    setBusy((current) =>
      current === "share" ||
      current === "shareCircle" ||
      current === "circleInvite" ||
      current === "circleRevoke"
        ? null
        : current,
    );
    setSelectedRecipientId("");
    setSelectedRecipientIds([]);
    setSelectedShareCircleSelections([]);
    setNamedCircleShareContext(null);
    setCreatedCircleInvite(null);
    setShareReviewOpen(false);
  }, [
    auth.userId,
    setSelectedRecipientIds,
    setSelectedShareCircleSelections,
  ]);
  const [locationWorkspace, setLocationWorkspace] =
    useState<LocationWorkspaceMemory>(() =>
      readLocationWorkspaceMemory(auth.userId),
    );
  const locationControl = useOneLocationControlState(auth.userId);
  // Synchronous mirror of "this device may publish right now", read inside the
  // async publish loops between awaits so a pause takes effect immediately
  // rather than at the next render.
  //
  // Pause is the only preference here. Live updates used to also require the
  // "Auto-share" toggle, which meant switching that off silently froze every
  // share the recipients were already relying on. Auto-share is now what its
  // name says -- auto-approving incoming requests -- and an approved, unexpired
  // grant keeps updating until it is paused, revoked, or expires.
  const automaticPrivatePublishingAllowedRef = useRef(!locationControl.paused);
  useEffect(() => {
    automaticPrivatePublishingAllowedRef.current = !locationControl.paused;
  }, [locationControl.paused]);
  // Monotonic claim on the Location on/off control. Every tap takes the next
  // number; work started by an earlier tap must not write its result once a
  // newer one exists. Without it, "on" (device fix still in flight) followed by
  // "off" lands back ON when that fix arrives — the control silently undoing
  // what the person just did, which on this particular switch is a privacy
  // failure rather than a glitch.
  const locationIntentSeqRef = useRef(0);
  // When the last nearby checkout was confirmed, guarding the next one for
  // NEARBY_CHECKOUT_DEDUPE_MS. Nearby writes are capped at 6/minute, and a 429
  // here would be reported as "you may still be visible to people around you" —
  // a false alarm about the one thing this surface must never be wrong about.
  const nearbyCheckoutConfirmedAtRef = useRef(0);
  const nearbyPauseCheckoutRef = useRef<{ userId: string; intent: number } | null>(null);
  useEffect(() => {
    // Checked back in: whatever we last confirmed no longer describes presence.
    if (locationControl.nearbyPresenceActive) {
      nearbyCheckoutConfirmedAtRef.current = 0;
    }
  }, [locationControl.nearbyPresenceActive]);
  useEffect(() => {
    // A different account carries different presence; never inherit the window.
    nearbyCheckoutConfirmedAtRef.current = 0;
  }, [auth.userId]);
  const nearbyCheckInAvailable = isOneLocationNearbyCheckInAvailable();
  useEffect(() => {
    setLocationWorkspace(readLocationWorkspaceMemory(auth.userId));
  }, [auth.userId]);
  const previousWorkspaceUserId = useRef<string | null>(auth.userId ?? null);
  useEffect(() => {
    const previousUserId = previousWorkspaceUserId.current;
    if (previousUserId && previousUserId !== auth.userId) {
      clearLocationWorkspaceMemory(previousUserId);
    }
    previousWorkspaceUserId.current = auth.userId ?? null;
  }, [auth.userId]);
  useEffect(() => {
    if (savedLocationSessionUserId === auth.userId) return;

    const previousUserId = savedLocationSessionUserId;
    savedLocationSessionEpochRef.current += 1;
    savedLocationAddressResolutionIdRef.current += 1;
    setSaveLocationModalOpen(false);
    setSavedPlaceCaptureBusy(false);
    savedLocationPromptInFlightRef.current = null;
    savedLocationPointUserIdRef.current = null;
    setSaveLocationPoint(null);
    setOnboardingPlaceSavedForUser(null);
    // The one place the finale's point IS cleared. A coordinate belongs to the
    // account that produced it, and must never be inherited across a switch.
    setOnboardingConfirmedPoint(null);
    setSaveLocationAddress(null);
    setSaveLocationAddressLoading(false);
    setSaveLocationSaving(false);
    if (previousUserId) {
      PreVaultSensitiveDraftService.clearForUser(previousUserId);
    }
    setSavedLocationSessionUserId(auth.userId);
  }, [auth.userId, savedLocationSessionUserId]);
  useEffect(() => {
    if (!isVaultUnlocked && mode !== "setup") {
      clearLocationWorkspaceMemory(auth.userId);
      setLocationWorkspace(readLocationWorkspaceMemory(auth.userId));
    }
  }, [auth.userId, isVaultUnlocked, mode]);
  const updateLocationWorkspace = useCallback(
    (
      updater: (current: LocationWorkspaceMemory) => LocationWorkspaceMemory,
    ) => {
      setLocationWorkspace((current) => {
        const next = updater(current);
        // An updater that decided nothing changed hands back the same object.
        // Honouring that is what lets React bail out instead of re-rendering
        // this surface on every live poll.
        if (next === current) return current;
        writeLocationWorkspaceMemory(auth.userId, next);
        return next;
      });
    },
    [auth.userId],
  );
  const myLocationPoint = locationWorkspace.myLocationPoint;
  /**
   * Where the last onboarding screen puts its camera.
   *
   * Three sources, freshest first, resolved by a named function with its own
   * tests rather than inline here -- see `resolveOnboardingMapPoint`. The
   * workspace point covers a returning account whose Location was already
   * granted. The onboarding-confirmed point only lasts for this owner session.
   */
  const onboardingFinaleMapPoint = useMemo(
    () =>
      resolveOnboardingMapPoint({
        draft: saveLocationPoint,
        confirmed: onboardingConfirmedPoint,
        workspace: myLocationPoint,
      }),
    [myLocationPoint, onboardingConfirmedPoint, saveLocationPoint],
  );
  const setMyLocationPoint = useCallback(
    (next: SetStateAction<PlainLocationPoint | null>) => {
      updateLocationWorkspace((current) => ({
        ...current,
        myLocationPoint:
          typeof next === "function"
            ? (
                next as (
                  value: PlainLocationPoint | null,
                ) => PlainLocationPoint | null
              )(current.myLocationPoint)
            : next,
      }));
    },
    [updateLocationWorkspace],
  );
  const activateMyLocation = useCallback(
    (point: PlainLocationPoint) => {
      automaticPrivatePublishingAllowedRef.current = true;
      setLastLocationCheckedMessage(null);
      updateLocationWorkspace((current) => ({
        ...current,
        myLocationPoint: point,
      }));
      updateOneLocationControlState(auth.userId, (current) => ({
        ...current,
        paused: false,
        selfPreviewEnabled: true,
      }));
    },
    [auth.userId, updateLocationWorkspace],
  );
  useEffect(() => {
    // Setup owns its own preview. Do not resolve a held workspace point behind it.
    if (locationOnboardingGate !== "hidden" || !myLocationPoint) {
      myLocationGeocodeKeyRef.current = null;
      setMyLocationAddress(null);
      return;
    }
    if (!vaultOwnerToken) return;
    const key = `${auth.userId ?? ""}:${myLocationPoint.latitude.toFixed(4)},${myLocationPoint.longitude.toFixed(4)}`;
    if (myLocationGeocodeKeyRef.current === key) return;
    myLocationGeocodeKeyRef.current = key;
    let cancelled = false;
    void OneLocationService.reverseGeocode({
      vaultOwnerToken,
      lat: myLocationPoint.latitude,
      lng: myLocationPoint.longitude,
    })
      .then((place) => {
        if (cancelled) return;
        const resolved =
          (place?.formattedAddress || place?.name || "").trim() || null;
        setMyLocationAddress(resolved);
      })
      .catch(() => {
        if (cancelled) return;
        if (myLocationGeocodeKeyRef.current === key) {
          myLocationGeocodeKeyRef.current = null;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [auth.userId, locationOnboardingGate, myLocationPoint, vaultOwnerToken]);
  const clearMyLocationPreview = useCallback(() => {
    updateLocationWorkspace((current) => ({
      ...current,
      myLocationPoint: null,
    }));
  }, [updateLocationWorkspace]);
  const [myLocationError, setMyLocationError] = useState<string | null>(null);
  const [mapViewportResetKey, setMapViewportResetKey] = useState(0);
  // True once the owner taps "Show my location" — keeps their own preview
  // streaming live (foreground) even before any share exists.
  const decryptedPoints = locationWorkspace.decryptedPoints;
  const setDecryptedPoints = useCallback(
    (next: SetStateAction<Record<string, PlainLocationPoint>>) => {
      updateLocationWorkspace((current) => {
        const resolved =
          typeof next === "function"
            ? (
                next as (
                  value: Record<string, PlainLocationPoint>,
                ) => Record<string, PlainLocationPoint>
              )(current.decryptedPoints)
            : next;
        // Propagate the updater's "nothing changed" verdict instead of
        // allocating a fresh workspace around an unchanged map.
        if (resolved === current.decryptedPoints) return current;
        return { ...current, decryptedPoints: resolved };
      });
    },
    [updateLocationWorkspace],
  );
  // Per-grant, recipient-facing status shown when a received share has no point
  // on screen. Keyed by grant id, mirrors `decryptedPoints`.
  //
  // The tone is not decoration, it is the whole point. Two very different
  // things land here and were previously indistinguishable behind a bare
  // string named "error":
  //
  //   waiting — the share is healthy and the owner simply has not published a
  //     point yet. This is the single most common state on the receiving side
  //     and it is a SUCCESS. Rendering it as a warning would put a scary
  //     banner on the happy path, which is exactly the category error that
  //     made `oneLocationFailureClass` label these as permission failures.
  //   blocked — the recipient genuinely cannot open this share and it will not
  //     fix itself on the next poll. Only this tone earns an alert and the
  //     "Ask to refresh" action.
  const [grantViewErrors, setGrantViewErrors] = useState<
    Record<string, GrantViewStatus>
  >({});
  const [openedGrantTick, setOpenedGrantTick] = useState(0);
  // Bumped whenever the recipient unwatches a share, so the memoized
  // "Shared with me" list recomputes immediately.
  const [unwatchedTick, setUnwatchedTick] = useState(0);
  // First-run "how it works" guide for brand-new customers. Defaults to shown
  // and is hidden once the user dismisses it (persisted per user) so it never
  // nags returning customers.
  const [firstRunGuideDismissed, setFirstRunGuideDismissed] = useState(true);

  const [focusedSection, setFocusedSection] =
    useState<OneLocationFocusTarget | null>(null);
  const refreshInFlightRef = useRef<Promise<boolean | undefined> | null>(null);
  const connectionGraphRefreshRevisionRef = useRef(0);
  const confirmedAudienceRevisionRef = useRef(0);
  const recipientAuthorityRequestRef = useRef(0);
  const oneLocationStateRefreshRevisionRef = useRef(0);
  const foregroundReconcileInFlightRef = useRef<Promise<void> | null>(null);
  const foregroundReconcileQueuedRef = useRef(false);
  const lastForegroundReconcileAtRef = useRef(0);
  const [connectionGraphRevision, setConnectionGraphRevision] = useState(0);
  const [recipientDirectoryRevision, setRecipientDirectoryRevision] = useState(0);
  // Kept separate from connectionGraphRevision: Circle lifecycle events must
  // re-read an open roster/picker, but must not also restart every paged
  // recipient-directory query that depends on the connection graph.
  const [circleStateRevision, setCircleStateRevision] = useState(0);
  const workspaceBootstrapUserRef = useRef<string | null>(null);
  const peopleSectionRef = useRef<HTMLElement | null>(null);
  const approvalsSectionRef = useRef<HTMLElement | null>(null);
  const sharedSectionRef = useRef<HTMLElement | null>(null);
  const myRequestsSectionRef = useRef<HTMLElement | null>(null);
  const publicResponsesSectionRef = useRef<HTMLElement | null>(null);
  const activitySectionRef = useRef<HTMLElement | null>(null);
  const focusClearRef = useRef<number | null>(null);
  const contactSyncInFlightRef = useRef(false);
  const livePublishInFlightRef = useRef(false);
  const liveViewInFlightRef = useRef(false);
  /** When the in-flight sweep began, so a wedged sweep can be timed out. */
  const liveViewStartedAtRef = useRef(0);
  /** Identifies the sweep that currently owns the in-flight guard. */
  const liveViewSweepIdRef = useRef(0);
  /** Per-grant read pacing: see `recordGrantPollOutcome`. */
  const grantPollScheduleRef = useRef<Map<string, OneLocationGrantPollEntry>>(
    new Map(),
  );
  /** Latest-value refs so the recipient poll runs on one stable interval. */
  const visibleReceivedGrantsRef = useRef<OneLocationGrant[]>([]);
  const viewGrantEnvelopeRef = useRef<
    (
      grant: OneLocationGrant,
      options?: { silent?: boolean; trigger?: OneLocationForegroundTrigger },
    ) => Promise<OneLocationViewOutcome>
  >(async () => "skipped");
  const suppressAutoRecipientSelectionRef = useRef(false);
  const shareReviewAttemptRef = useRef(0);
  const shareReviewPendingRef = useRef(false);
  // Continuous movement-driven live tracking (owner side). Holds the active
  // geolocation watch id, the last point we actually published (to measure
  // movement), and the timestamp of that publish (to throttle bursts).
  const liveWatchIdRef = useRef<string | null>(null);
  const selfWatchIdRef = useRef<string | null>(null);
  const lastPublishedPointRef = useRef<PlainLocationPoint | null>(null);
  const lastWatchPublishAtRef = useRef(0);
  // Throttles updates to the owner's OWN live-preview marker so it refreshes at
  // the same cadence a viewer sees a shared dot (LIVE_VIEW_REFRESH_INTERVAL_MS),
  // instead of re-rendering/animating on every raw GPS fix (~1s), which needlessly
  // burns compute. Does NOT affect GPS accuracy or the publish heartbeat.
  const lastSelfMarkerAtRef = useRef(0);
  const driveSessionRef = useRef<{
    grantIds: Set<string>;
    destination: DriveDestination;
    etaSeconds: number | null;
    distanceMeters: number | null;
    etaComputedAt: string;
    lastEtaPoint: PlainLocationPoint | null;
    lastEtaAt: number;
  } | null>(null);
  // Maps each fixed-pickup grantId to the PlainLocationPoint anchored at request
  // time. Using a Map (rather than a single shared object) means a second "Pick
  // Me Up" request no longer overwrites the first grant's fixed spot, which
  // would otherwise cause it to drift back to live GPS.
  const pickupSessionRef = useRef<Map<string, PlainLocationPoint>>(new Map());
  const recipients = useMemo(
    () =>
      (state?.recipients ?? []).filter(
        (recipient) => !auth.userId || recipient.userId !== auth.userId,
      ),
    [auth.userId, state?.recipients],
  );

  // Both pickers project the same latest account snapshot without discarding
  // selected people outside the bounded workspace page. Never join by name.
  const commitRecipientSnapshots = useCallback((rows: OneLocationRecipient[], isCurrent: () => boolean = () => true) => {
    const latest = new Map(rows.map((row) => [row.userId, row]));
    setPagedRecipientsByUserId((current) => {
      if (!isCurrent()) return current;
      const next = new Map(current);
      for (const row of rows) next.set(row.userId, row);
      return next;
    });
    const reconcile = (current: OneLocationRecipient[] | null) => isCurrent()
      ? current?.map((row) => latest.get(row.userId) ?? row) ?? null
      : current;
    setRecipientPageRows(reconcile);
    setShareRecipientPageRows(reconcile);
  }, []);
  const recipientAuthoritySignature = useMemo(() => JSON.stringify([auth.userId, recipients.map((row) => [
    row.userId, row.displayName, row.photoUrl, row.publicPersonRef, row.keyId,
    row.publicKeyJwk, row.keyAlgorithm, row.keyRegisteredAt, row.canReceiveLocation,
    row.connectedFromContacts, row.isRia,
  ])]), [auth.userId, recipients]);
  const recipientAuthoritySignatureRef = useRef(recipientAuthoritySignature);
  recipientAuthoritySignatureRef.current = recipientAuthoritySignature;
  const appliedRecipientSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (appliedRecipientSignatureRef.current === recipientAuthoritySignature) return;
    appliedRecipientSignatureRef.current = recipientAuthoritySignature;
    recipientPageRequestRef.current += 1;
    shareRecipientPageRequestRef.current += 1;
    commitRecipientSnapshots(recipients, () => recipientAuthoritySignature === recipientAuthoritySignatureRef.current);
  }, [commitRecipientSnapshots, recipientAuthoritySignature, recipients]);

  const loadRecipientPage = useCallback(
    async ({
      page = 1,
      append = false,
      query = recipientSearch,
      throwOnError = false,
    }: {
      page?: number;
      append?: boolean;
      query?: string;
      throwOnError?: boolean;
    } = {}): Promise<void> => {
      if (!vaultOwnerToken) return;
      const requestId = ++recipientPageRequestRef.current;
      setRecipientPageLoading(true);
      try {
        const result: OneLocationRecipientPage =
          await OneLocationService.listRecipientsPage({
            vaultOwnerToken,
            page,
            limit: 50,
            query: query.trim() || undefined,
          });
        const isCurrent = () => requestId === recipientPageRequestRef.current && recipientAuthoritySignature === recipientAuthoritySignatureRef.current;
        if (!isCurrent()) return;
        setRecipientPageRows((current) => {
          if (!isCurrent()) return current;
          if (!append || !current) return result.items;
          const byUserId = new Map(current.map((row) => [row.userId, row]));
          for (const row of result.items) byUserId.set(row.userId, row);
          return [...byUserId.values()];
        });
        commitRecipientSnapshots(result.items, isCurrent);
        setRecipientPage(result.page);
        setRecipientPageHasMore(result.hasMore);
        setRecipientPageTotalCount(result.totalCount);
      } catch (error) {
        // Keep the last safe page (or the bounded local fallback). This display
        // read must never interrupt complete authority-bearing share state.
        if (throwOnError && requestId === recipientPageRequestRef.current) throw error;
      } finally {
        if (requestId === recipientPageRequestRef.current) {
          setRecipientPageLoading(false);
        }
      }
    },
    [commitRecipientSnapshots, recipientAuthoritySignature, recipientSearch, vaultOwnerToken],
  );

  const reloadRecipientAuthority = useCallback(async (
    expectedRevision: number,
  ): Promise<void> => {
    const owner = auth.userId;
    const ownerGeneration = shareComposerGenerationRef.current;
    const requestId = ++recipientAuthorityRequestRef.current;
    const isCurrent = () => Boolean(owner) && owner === shareAudienceOwnerUserIdRef.current &&
      requestId === recipientAuthorityRequestRef.current &&
      ownerGeneration === shareComposerGenerationRef.current &&
      connectionGraphRefreshRevisionRef.current === expectedRevision;
    if (!vaultOwnerToken || !owner) return;
    const latest = await readAllCommandPeople((page) =>
      OneLocationService.listRecipientsPage({ vaultOwnerToken, page, limit: 100 }),
    );
    if (!isCurrent()) return;
    confirmedAudienceRevisionRef.current += 1;
    // A complete, successful scan is authority for removal. Search/bounded
    // pages and failed scans must never discard an existing audience.
    const latestById = new Map(latest.map((recipient) => [recipient.userId, recipient]));
    const availableIds = new Set(latestById.keys());
    recipientPageRequestRef.current += 1;
    shareRecipientPageRequestRef.current += 1;
    setRecipientPageLoading(false);
    setPagedRecipientsByUserId((current) => isCurrent() ? latestById : current);
    const reconcileRows = (current: OneLocationRecipient[] | null) => isCurrent()
      ? current?.flatMap((row) => latestById.has(row.userId) ? [latestById.get(row.userId)!] : []) ?? null
      : current;
    setRecipientPageRows(reconcileRows);
    setShareRecipientPageRows(reconcileRows);
    const retainAvailable = (current: string[]) => isCurrent()
      ? current.filter((userId) => availableIds.has(userId)) : current;
    setSelectedRecipientIds(retainAvailable);
    setSelectedRequestOwnerIds(retainAvailable);
    setSelectedRecipientId((current) => isCurrent() && !availableIds.has(current) ? "" : current);
    setSelectedRequestOwnerId((current) => isCurrent() && !availableIds.has(current) ? "" : current);
    setSelectedShareCircleSelections((current) => !isCurrent() ? current : current.map((selection) => ({
      ...selection,
      circle: { ...selection.circle, members: selection.circle.members.filter(
        (member) => member.userId === owner || availableIds.has(member.userId),
      ) },
      ready: selection.ready.flatMap((target) => {
        const recipient = latestById.get(target.recipient.userId);
        return recipient?.canReceiveLocation && recipient.keyId && recipient.publicKeyJwk
          ? [{ ...target, recipient: { ...recipient, keyId: recipient.keyId, publicKeyJwk: recipient.publicKeyJwk } }]
          : [];
      }),
      excluded: [
        ...selection.excluded.filter(({ member }) => member.userId === owner || availableIds.has(member.userId)),
        ...selection.ready.flatMap((target) => {
          const recipient = latestById.get(target.recipient.userId);
          const member = selection.circle.members.find((row) => row.userId === target.recipient.userId);
          return recipient && member && (!recipient.canReceiveLocation || !recipient.keyId || !recipient.publicKeyJwk)
            ? [{ member, reason: "location_setup_needed" as const, label: "Location setup is not complete" }]
            : [];
        }),
      ],
    })));
    setNamedCircleShareContext((current) => {
      if (!current || !isCurrent()) return current;
      const recipientUserIds = current.recipientUserIds.filter((id) => availableIds.has(id));
      return recipientUserIds.length ? { ...current, recipientUserIds,
        recipients: recipientUserIds.map((id) => latestById.get(id)!),
      } : null;
    });
    const current = OneLocationStateResource.readPresentation(owner);
    if (current && isCurrent()) {
      OneLocationStateResource.invalidate(owner);
      OneLocationStateResource.write(owner, { ...current, recipients: latest });
    }
    setStateEntry((entry) => entry?.userId === owner && isCurrent()
      ? { ...entry, state: { ...entry.state, recipients: latest } } : entry);
  }, [auth.userId, setSelectedRecipientIds, setSelectedShareCircleSelections, vaultOwnerToken]);

  useEffect(() => {
    if (!isVaultUnlocked) {
      setRecipientPageRows(null);
      setPagedRecipientsByUserId(new Map());
      return;
    }
    if (!vaultOwnerToken) return;
    const timer = window.setTimeout(
      () => void loadRecipientPage({ page: 1, query: recipientSearch }),
      250,
    );
    return () => {
      window.clearTimeout(timer);
      recipientPageRequestRef.current += 1;
    };
  }, [
    connectionGraphRevision,
    isVaultUnlocked,
    recipientDirectoryRevision,
    loadRecipientPage,
    recipientSearch,
    vaultOwnerToken,
  ]);

  useEffect(() => {
    if (!isVaultUnlocked) {
      setShareRecipientPageRows(null);
      return;
    }
    if (!vaultOwnerToken) return;
    const requestId = ++shareRecipientPageRequestRef.current;
    const timer = window.setTimeout(() => {
      void OneLocationService.listRecipientsPage({
        vaultOwnerToken,
        page: 1,
        limit: 50,
        query: shareRecipientSearch.trim() || undefined,
      })
        .then((result) => {
          const isCurrent = () => requestId === shareRecipientPageRequestRef.current && recipientAuthoritySignature === recipientAuthoritySignatureRef.current;
          if (!isCurrent()) return;
          setShareRecipientPageRows((current) => isCurrent() ? result.items : current);
          commitRecipientSnapshots(result.items, isCurrent);
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      window.clearTimeout(timer);
      shareRecipientPageRequestRef.current += 1;
    };
  }, [commitRecipientSnapshots, connectionGraphRevision, isVaultUnlocked, recipientAuthoritySignature, recipientDirectoryRevision, shareRecipientSearch, vaultOwnerToken]);
  const autoApprovePreference = useMemo(
    () =>
      state?.autoApprovePreference ?? {
        enabled: false,
        scope: null,
        enabledAt: null,
        ruleVersion: 0,
      },
    [state?.autoApprovePreference],
  );
  const namedCircles = useMemo(() => state?.circles ?? [], [state?.circles]);
  const contactMatchedUserIds = useMemo(
    () => new Set(contactSignal.matchedUserIds),
    [contactSignal.matchedUserIds],
  );
  const contactSignalRecipients = useMemo(
    () => enrichRecipientsWithContactSignal(recipients, contactMatchedUserIds),
    [contactMatchedUserIds, recipients],
  );
  const rankedRecipients = useMemo(() => {
    const ranked = rankRecipientsForRecommendation(
      contactSignalRecipients,
      contactMatchedUserIds,
    );
    // Every paged row came through the same vault-authorized recipient route.
    // Retain it by user id so selecting page 2, then changing search, does not
    // turn a valid choice into an id the share/voice authority cannot resolve.
    return mergeRecipientsByUserId(
      ranked,
      enrichRecipientsWithContactSignal(
        [...pagedRecipientsByUserId.values()],
        contactMatchedUserIds,
      ),
    ).filter((recipient) => !auth.userId || recipient.userId !== auth.userId);
  }, [auth.userId, contactMatchedUserIds, contactSignalRecipients, pagedRecipientsByUserId]);
  const shareRecipientPool = useMemo(
    () =>
      mergeRecipientsByUserId(
        rankedRecipients,
        selectedShareCircleSelections.flatMap((selection) =>
          selection.ready.map((target) => target.recipient),
        ),
        namedCircleShareContext?.recipients ?? [],
      ).filter((recipient) => !auth.userId || recipient.userId !== auth.userId),
    [
      auth.userId,
      namedCircleShareContext?.recipients,
      rankedRecipients,
      selectedShareCircleSelections,
    ],
  );
  // A typed search matches the NAME, and nothing else on the row.
  //
  // These two boxes used to search `recommendationSearchText`, which appends
  // every recipient's headline, relationship, category and reason labels to
  // their name. Those labels are boilerplate — each person carries one of
  // "Needs action", "Trusted Circle", "One Network", "Contact match",
  // "Ready for private location sharing" — so most letters begin a word on
  // EVERY row: "n" hit "Needs", "t" hit "Trusted", "o" hit "One", "r" hit
  // "Ready", "c" hit "Contact" and "Circle". Typing the first letter of a
  // person's name returned the entire list, which is exactly the complaint
  // that word-prefix matching was added to answer. The matcher was already
  // right; it was being handed a haystack with the same words in every straw.
  //
  // Connect settled this rule first: matching on anything other than the name
  // is how a search returns a person nobody asked for. `recommendationSearchText`
  // stays for the voice path below, where the input is a whole spoken phrase
  // rather than one letter and the extra context helps rather than swamps.
  // Always apply immediate local `filterPeopleByQuery` on search queries and
  // return the full unfiltered pool immediately when the search box is cleared
  // so typing or clearing never lags behind or sticks on a stale server page.
  const visibleRecipients = useMemo(() => {
    const query = recipientSearch.trim();
    if (!query) {
      return rankedRecipients.filter(
        (recipient) => !auth.userId || recipient.userId !== auth.userId,
      );
    }
    const merged = recipientPageRows
      ? mergeRecipientsByUserId(
          enrichRecipientsWithContactSignal(
            recipientPageRows,
            contactMatchedUserIds,
          ),
          rankedRecipients,
        )
      : rankedRecipients;
    return filterPeopleByQuery(
      merged.filter(
        (recipient) => !auth.userId || recipient.userId !== auth.userId,
      ),
      query,
      recipientLabel,
    ).slice(0, 50);
  }, [
    auth.userId,
    contactMatchedUserIds,
    rankedRecipients,
    recipientPageRows,
    recipientSearch,
  ]);
  const visibleShareRecipients = useMemo(() => {
    const query = shareRecipientSearch.trim();
    if (!query) {
      return shareRecipientPool.filter(
        (recipient) => !auth.userId || recipient.userId !== auth.userId,
      );
    }
    const merged = shareRecipientPageRows
      ? mergeRecipientsByUserId(
          enrichRecipientsWithContactSignal(
            shareRecipientPageRows,
            contactMatchedUserIds,
          ),
          shareRecipientPool,
        )
      : shareRecipientPool;
    return filterPeopleByQuery(
      merged.filter(
        (recipient) => !auth.userId || recipient.userId !== auth.userId,
      ),
      query,
      recipientLabel,
    ).slice(0, 50);
  }, [
    auth.userId,
    contactMatchedUserIds,
    shareRecipientPageRows,
    shareRecipientPool,
    shareRecipientSearch,
  ]);
  const hasMoreVisibleRecipients =
    visibleRecipients.length > ONE_NETWORK_PREVIEW_LIMIT;
  const showExpandedOneNetworkList =
    oneNetworkListExpanded && hasMoreVisibleRecipients;
  const displayedVisibleRecipients = useMemo(
    () =>
      showExpandedOneNetworkList
        ? visibleRecipients
        : visibleRecipients.slice(0, ONE_NETWORK_PREVIEW_LIMIT),
    [showExpandedOneNetworkList, visibleRecipients],
  );

  useEffect(() => {
    setOneNetworkListExpanded(false);
  }, [recipientSearch]);
  const selectedShareRecipients = useMemo(
    () => recipientSelectionFromIds(shareRecipientPool, selectedRecipientIds),
    [selectedRecipientIds, shareRecipientPool],
  );
  const shareReadySelectedRecipients = useMemo(
    () => selectedShareRecipients.filter(isShareReadyRecipient),
    [selectedShareRecipients],
  );
  const setupNeededSelectedRecipients = useMemo(
    () =>
      selectedShareRecipients.filter(
        (recipient) => !isShareReadyRecipient(recipient),
      ),
    [selectedShareRecipients],
  );
  const selectedRequestOwners = useMemo(
    () =>
      recipientSelectionFromIds(shareRecipientPool, selectedRequestOwnerIds),
    [selectedRequestOwnerIds, shareRecipientPool],
  );
  // Whether this person appears as a pin on the maps of people they already
  // share with.
  //
  // The preference itself is not new -- it is `presence_mode`, and it defaults
  // to 'ghost'. What was new is being able to find it: it lived only behind a
  // Ghost toggle on the immersive map screen, so somebody who shared their
  // location and then wondered why they never appeared on the other person's
  // map had no way to discover the switch that decided it. Null while loading,
  // so the control can be shown disabled rather than lying about its state.
  const {
    preferences: mapPreferences,
    commit: commitMapPreferences,
  } = useOneLocationMapPreferences({
    userId: auth.userId,
    vaultOwnerToken,
    isVaultUnlocked,
  });
  const [mapPresenceEnabled, setMapPresenceEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    if (!mapPreferences) return;
    setMapPresenceEnabled(
      mapPreferences.presenceMode === "foreground_private",
    );
  }, [mapPreferences]);
  const setMapPresence = useCallback(async (next: boolean) => {
    if (!vaultOwnerToken) throw new Error(vaultUnlockPrompt("to change map visibility."));
    const desired = next ? "foreground_private" : "ghost";
    const preferences = await OneLocationService.updateMapPreferences({ vaultOwnerToken, presenceMode: desired });
    commitMapPreferences(preferences);
    setMapPresenceEnabled(preferences.presenceMode === "foreground_private");
    if (preferences.presenceMode !== desired) throw new Error("Map visibility did not change. Review the current setting.");
    return preferences;
  }, [commitMapPreferences, vaultOwnerToken]);
  const handleMapPresenceChange = useCallback((next: boolean) => {
    const previous = mapPresenceEnabled;
    setMapPresenceEnabled(next);
    void setMapPresence(next).catch(() => {
      setMapPresenceEnabled(previous);
      toast.error("Could not change map visibility.");
    });
  }, [mapPresenceEnabled, setMapPresence]);

  const pendingOwnerRequests = useMemo(
    () =>
      (state?.requests ?? []).filter(
        (request) =>
          request.ownerUserId === auth.userId && isLocationRequestPending(request, nowMs),
      ),
    [auth.userId, nowMs, state?.requests],
  );
  const requestedByMe = useMemo(
    () =>
      (state?.requests ?? []).filter(
        (request) =>
          request.requesterUserId === auth.userId &&
          request.ownerUserId !== auth.userId,
      ),
    [auth.userId, state?.requests],
  );
  // Every ACTIVE received share is shown inline in "Shared with me" so the
  // recipient can view the live map directly - opening a notification is a
  // convenience deep-link, NOT a requirement. Shares the recipient explicitly
  // "unwatched" are hidden. Terminal (revoked/expired) grants are never listed
  // here (the backend keeps them for ~12h for history only).
  const activeReceivedGrants = useMemo(
    () =>
      (state?.receivedGrants ?? []).filter(
        (grant) =>
          grant.status === "active" &&
          (!auth.userId || grant.ownerUserId !== auth.userId),
      ),
    [auth.userId, state?.receivedGrants],
  );
  const visibleReceivedGrants = useMemo(() => {
    void openedGrantTick;
    void unwatchedTick;
    return activeReceivedGrants.filter(
      (grant) => !isOneLocationGrantUnwatched(auth.userId, grant.id),
    );
  }, [activeReceivedGrants, auth.userId, openedGrantTick, unwatchedTick]);
  const stopQueueRevision = useSyncExternalStore(subscribeLocationStopQueue, locationStopQueueRevision, () => 0);
  const activeOwnerGrants = useMemo(() => {
    // Pending stops come from the local queue, separately from the server grant state.
    void stopQueueRevision;
    return (state?.ownerGrants ?? []).filter(
      (grant) =>
        grant.status === "active" &&
        grant.shareKind !== "pin" &&
        (!auth.userId || grant.recipientUserId !== auth.userId) &&
        !hasQueuedLocationStop(auth.userId, grant.id),
    );
  }, [auth.userId, state?.ownerGrants, stopQueueRevision]);
  const continuousOwnerGrants = useMemo(
    () => activeOwnerGrants.filter((grant) => !isFixedLocationGrant(grant)),
    [activeOwnerGrants],
  );
  const activeOwnerPins = useMemo(() => {
    void stopQueueRevision;
    return (state?.ownerGrants ?? []).filter(
      (grant) =>
        grant.status === "active" &&
        grant.shareKind === "pin" &&
        (!auth.userId || grant.recipientUserId !== auth.userId) &&
        Boolean(grant.expiresAt && Date.parse(grant.expiresAt) > nowMs) &&
        !hasQueuedLocationStop(auth.userId, grant.id),
    );
  }, [auth.userId, nowMs, state?.ownerGrants, stopQueueRevision]);
  /**
   * Live Save My Soul shares the server holds for this owner, whichever
   * device or voice session armed them. The device incident record only knows
   * what THIS device created; the banner and the stop must cover both.
   */
  const activeSosGrants = useMemo(
    () => activeOwnerGrants.filter(isSmsTriggeredGrant),
    [activeOwnerGrants],
  );
  const activeSosGrantsRef = useRef(activeSosGrants);
  useEffect(() => {
    activeSosGrantsRef.current = activeSosGrants;
  }, [activeSosGrants]);
  const sosActive =
    Boolean(sosIncident?.grantIds.length) || activeSosGrants.length > 0;
  /**
   * The one hands-free ask that has already been told it would cut a live
   * share short, as `recipientIds|duration`.
   *
   * The screen's confirm step asks this with a dialog. Voice has no dialog, so
   * the ask itself is the affirmative: the first time it would take somebody's
   * time away the handler refuses and says whose and how much, and saying the
   * same thing again goes through. A ref rather than state because nothing on
   * screen renders it and a re-render between the two turns must not forget it.
   */
  const shareReplacementAcknowledgedRef = useRef<string | null>(null);

  /* ------------------------------------------------------------------ *
   * Live share continuity
   *
   * `state` is a memory-only snapshot that expires after a minute, so leaving
   * this route and returning re-entered the screen believing nothing was live
   * until the network answered — a share deliberately set to "1 hour" appeared
   * to have been forgotten. The device record below restores the running window
   * on the first frame; the server stays the authority and reconciles into it.
   * ------------------------------------------------------------------ */
  const [liveShareEntries, setLiveShareEntries] = useState<
    LiveShareSessionEntry[]
  >(() => loadLiveShareEntries(auth.userId ?? ""));
  const liveShareEntriesRef = useRef(liveShareEntries);
  useEffect(() => {
    liveShareEntriesRef.current = liveShareEntries;
  }, [liveShareEntries]);

  useEffect(() => {
    const userId = auth.userId;
    // Another account's shares must never render as yours, not even for one
    // frame, so the record is keyed per owner and cleared on the way out.
    setLiveShareEntries(userId ? loadLiveShareEntries(userId) : []);
  }, [auth.userId]);

  const commitLiveShareEntries = useCallback(
    (next: LiveShareSessionEntry[]) => {
      const userId = auth.userId;
      if (liveShareEntriesEqual(next, liveShareEntriesRef.current)) return;
      liveShareEntriesRef.current = next;
      setLiveShareEntries(next);
      if (!userId) return;
      if (next.length) saveLiveShareEntries(userId, next);
      else clearLiveShareEntries(userId);
    },
    [auth.userId],
  );

  useEffect(() => {
    // Guarded on `state`: reconciling against an empty grant list before the
    // first load lands would erase a genuinely running share.
    if (!auth.userId || !state) return;
    commitLiveShareEntries(
      reconcileLiveShareEntries(liveShareEntriesRef.current, activeOwnerGrants),
    );
  }, [activeOwnerGrants, auth.userId, commitLiveShareEntries, state]);

  // One presentation snapshot for the banner and Manage sharing. Expired grants
  // disappear from both even before the next server refresh acknowledges expiry.
  const liveShareDisplayEntries = useMemo(
    () => state
      ? reconcileLiveShareEntries(liveShareEntries, activeOwnerGrants, nowMs)
      : pruneLiveShareEntries(liveShareEntries, nowMs),
    [activeOwnerGrants, liveShareEntries, nowMs, state],
  );
  const liveOwnerGrantsForDisplay = useMemo(() => {
    const liveGrantIds = new Set(liveShareDisplayEntries.map((entry) => entry.grantId));
    return activeOwnerGrants.filter((grant) => liveGrantIds.has(grant.id));
  }, [activeOwnerGrants, liveShareDisplayEntries]);

  const liveShareStatus = useMemo<LiveShareStatus | null>(() => {
    // Older persisted entries cannot authoritatively distinguish SMS sharing.
    const effectiveEntries = liveShareDisplayEntries;
    const shareWindow = summarizeLiveShareEntries(effectiveEntries);
    if (!shareWindow) return null;
    const activeLiveGrants = liveOwnerGrantsForDisplay;
    const people = Array.from(
      new Map(
        activeLiveGrants.map((grant) => [
          grant.recipientUserId || grant.id,
          {
            displayName: grantCounterpartyLabel(grant),
            userId: grant.recipientUserId,
            photoUrl: grant.recipientPhotoUrl ?? null,
          },
        ]),
      ).values(),
    ).filter((person) => Boolean(person.displayName));
    const singleGrant =
      activeLiveGrants.length === 1 ? activeLiveGrants[0] : null;
    void accountSettingsRevision;
    const accountPrecision =
      LocationAccountSettingsResource.peek(auth.userId).settings?.precision ??
      null;
    return {
      count: shareWindow.count,
      grantCount: effectiveEntries.length,
      audience: state ? summarizeShareAudience(activeLiveGrants) : null,
      precisionSummary: summarizeActiveSharesPrecision(
        activeLiveGrants,
        accountPrecision,
        { serverLoaded: Boolean(state) },
      ),
      // Names come from the server state only. The device record stays
      // coordinate- and identity-free, so a cold start shows "2 people" rather
      // than inventing who they are.
      //
      // One name per PERSON, matching the count beside it. A pair can hold two
      // live grants at once, and mapping the grant list straight to labels put
      // the same friend in here twice -- which the card turns into "Sharing
      // with 2 people" via `Math.max(names.length, count)`, a headline that
      // names one person and counts two.
      names: people.map((person) => person.displayName),
      people,
      startedAt: shareWindow.startedAt,
      endsAt: shareWindow.endsAt,
      timeSummary: summarizeShareEndTimes(activeLiveGrants),
      singleGrantIsSms: singleGrant ? isSmsTriggeredGrant(singleGrant) : false,
      stoppableGrantId: resolveStoppableGrantId(effectiveEntries),
    };
  }, [
    accountSettingsRevision,
    auth.userId,
    liveOwnerGrantsForDisplay,
    liveShareDisplayEntries,
    state,
  ]);

  const locationEnabled = deriveLocationEnabled(
    locationControl,
    activeOwnerGrants,
  );
  // Reduced accuracy remains an internal signal-quality hint, not a separate
  // on/off state or admission gate. The visible switch status stays
  // "Location on" while this tracks the coarse threshold rather than the hard
  // check-in ceiling: a 1 km browser fix can still identify the venue.
  const locationAccuracyLimited =
    locationEnabled &&
    (permission?.precise === false ||
      (typeof myLocationPoint?.accuracyM === "number" &&
        Number.isFinite(myLocationPoint.accuracyM) &&
        myLocationPoint.accuracyM >
          ONE_LOCATION_NEARBY_COARSE_ACCURACY_METERS));

  useEffect(() => {
    if (!nearbyCheckInAvailable || !auth.userId || !vaultOwnerToken) {
      return;
    }
    const userId = auth.userId;
    const ownerToken = vaultOwnerToken;
    if (locationControl.paused && nearbyPauseCheckoutRef.current?.userId === userId) {
      return;
    }
    let cancelled = false;

    void OneLocationService.getNearbyPresence({
      vaultOwnerToken: ownerToken,
    })
      .then(async (next) => {
        if (cancelled) return;
        if (locationControl.paused && next.presence) {
          try {
            const checkedOut = await OneLocationService.checkoutNearby({
              vaultOwnerToken: ownerToken,
            });
            if (cancelled) return;
            next = checkedOut;
          } catch {
            if (cancelled || !readOneLocationControlState(userId).paused) return;
            toast.error(
              "Location is paused on this device. Nearby checkout did not complete.",
            );
            return;
          }
        }
        updateOneLocationControlState(userId, (current) => ({
          ...current,
          nearbyPresenceActive: Boolean(next.presence),
          nearbyCheckedInAt: next.presence?.checkedInAt ?? null,
        }));
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [
    auth.userId,
    locationControl.paused,
    nearbyCheckInAvailable,
    vaultOwnerToken,
  ]);

  // The remaining location actions (Alert and Check-In) share the same
  // recipients: connections ready for private sharing.
  // Recipients are already scoped to the connections graph server-side.
  const sosActionRecipients = useMemo(
    () => selectShareReadyRecipients(rankedRecipients),
    [rankedRecipients],
  );
  const legacySmsContactUserIds = useMemo(
    () => state?.smsContactUserIds ?? [],
    [state?.smsContactUserIds],
  );
  /**
   * The SMS Circle's roster, provisioned and kept by `ensureSmsSystemCircle`.
   *
   * Issue #5426 makes this Circle the source of truth for who receives an
   * emergency SMS. The owner is excluded -- they are a member of their own
   * Circle and are not one of their own emergency contacts.
   */
  const [smsSystemCircleMemberIds, setSmsSystemCircleMemberIds] = useState<
    string[] | null
  >(null);
  const [smsRosterLoading, setSmsRosterLoading] = useState(true);
  const [smsRosterRecipients, setSmsRosterRecipients] = useState<OneLocationRecipient[] | null>(null);

  /**
   * Circle first, legacy list as the fallback.
   *
   * Not belt-and-braces -- an ordering guarantee. Provisioning is a network
   * call that can be slow, fail, or not have run yet on this device, and SOS
   * must never resolve to an empty recipient list because a migration had not
   * finished. `null` means "the Circle has not answered yet", which is exactly
   * when the pre-#5426 source is still the honest one. Once it answers, it
   * wins outright, including when it is deliberately empty.
   */
  const smsContactUserIds = useMemo(
    () => smsSystemCircleMemberIds ?? legacySmsContactUserIds,
    [legacySmsContactUserIds, smsSystemCircleMemberIds],
  );
  const smsActionRecipients = useMemo(
    () => selectSmsRecipients(smsRosterRecipients ?? rankedRecipients, smsContactUserIds),
    [smsContactUserIds, smsRosterRecipients, rankedRecipients],
  );

  // Loading a workspace is a read. Only an opted-in owner may have
  // background key registration or Circle migration on their behalf.
  const accountSettingsSnapshot = useMemo(
    () => {
      void accountSettingsRevision;
      return LocationAccountSettingsResource.peek(auth.userId);
    },
    [accountSettingsRevision, auth.userId],
  );
  const sharingEnabled = accountSettingsSnapshot.settings?.sharing_state === "on";
  useEffect(() => {
    const userId = auth.userId;
    const user = auth.user;
    if (!sharingEnabled || !userId || !user || !vaultOwnerToken || shouldSkipReviewerBackgroundWritesForAutomation()) {
      workspaceBootstrapUserRef.current = null;
      return;
    }
    if (workspaceBootstrapUserRef.current === userId) return;
    let cancelled = false;
    void AccountIdentityService.syncCurrentUser(user)
      .catch(() => undefined)
      .then(async () => {
        if (cancelled || LocationAccountSettingsResource.peek(userId).settings?.sharing_state !== "on") return;
        await bootstrapCurrentUserLocationRecipientKey({
          userId,
          vaultOwnerToken,
          vaultKey,
          strictRecovery: true,
        });
        if (!cancelled) workspaceBootstrapUserRef.current = userId;
      })
      .catch(() => {
        // The explicit request path verifies key recovery again before sending.
        if (!cancelled) console.warn("[OneLocation] Recipient key preparation failed.");
      });
    return () => { cancelled = true; };
  }, [auth.user, auth.userId, sharingEnabled, vaultKey, vaultOwnerToken]);

  // Normal bootstrap may migrate contacts; bounded rehearsals must remain read-only.
  useEffect(() => {
    setSmsSystemCircleMemberIds(null);
    setSmsRosterRecipients(null);
    setSmsRosterLoading(true);
    const rosterRevision = ++smsRosterRevision.current;
    if (!sharingEnabled || !auth.userId || !vaultOwnerToken || shouldSkipReviewerBackgroundWritesForAutomation()) {
      setSmsRosterLoading(false);
      return;
    }
    let cancelled = false;
    // Wrapped so a synchronous throw becomes a rejection the catch below can
    // absorb. Provisioning is an enhancement to where SOS reads its recipients
    // from; it must never be able to take the Location screen down with it.
    void Promise.resolve()
      .then(() => OneLocationService.ensureSmsSystemCircle({ vaultOwnerToken }))
      .then((circle) => {
        if (cancelled || rosterRevision !== smsRosterRevision.current) return;
        setSmsSystemCircleMemberIds(
          (circle.members ?? [])
            .map((member) => member.userId)
            .filter((userId) => userId && userId !== auth.userId),
        );
        setSmsRosterLoading(false);
      })
      .catch(() => {
        // Leave it null: SOS keeps reading the legacy list rather than
        // resolving to nobody because provisioning failed.
        if (!cancelled && rosterRevision === smsRosterRevision.current) {
          setSmsRosterLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [auth.userId, sharingEnabled, vaultOwnerToken]);

  /**
   * Reconcile the emergency roster from its authoritative endpoint.
   *
   * Circle Detail mutates the SMS Circle through the generic Circle-membership
   * route, while the SOS screen historically read a separate mount-time
   * snapshot. Returning from Add people could therefore keep rendering the
   * empty state until a full remount. This shared synchronizer closes that
   * split: direct SMS edits, generic Circle edits, SOS entry and app resume all
   * publish the same roster into component state and the presentation cache.
   */
  const refreshSmsRoster = useCallback(
    async (options?: { showLoading?: boolean }): Promise<string[] | null> => {
      const owner = auth.userId;
      const token = vaultOwnerToken;
      if (!owner || !token) {
        setSmsRosterLoading(false);
        return null;
      }
      const rosterRevision = ++smsRosterRevision.current;
      if (options?.showLoading) setSmsRosterLoading(true);
      try {
        const rosterResult = await OneLocationService.getSmsRecipientRoster(token);
        const roster = rosterResult.smsContactUserIds;
        if (
          sosOwnerRef.current !== owner ||
          rosterRevision !== smsRosterRevision.current
        ) {
          return null;
        }
        const normalized = Array.from(
          new Set(
            roster
              .map((userId) => String(userId || "").trim())
              .filter((userId) => userId && userId !== owner),
          ),
        );
        setSmsSystemCircleMemberIds(normalized);
        setSmsRosterRecipients(rosterResult.recipients);
        OneLocationStateResource.replaceSmsContactUserIds(owner, normalized);
        setSmsRosterLoading(false);
        return normalized;
      } catch {
        if (
          sosOwnerRef.current === owner &&
          rosterRevision === smsRosterRevision.current
        ) {
          // Keep the last confirmed/legacy roster usable. A failed background
          // reconciliation is not evidence that the Circle became empty.
          setSmsRosterLoading(false);
        }
        return null;
      }
    },
    [auth.userId, vaultOwnerToken],
  );
  const refreshSmsRosterForSos = useCallback(
    () => refreshSmsRoster({ showLoading: smsContactUserIds.length === 0 }),
    [refreshSmsRoster, smsContactUserIds.length],
  );

  const pendingSmsReadiness = smsRosterRecipients === null ||
    smsActionRecipients.filter(isSosShareReadyRecipient).length < smsContactUserIds.length;
  const isSosViewForRepair =
    searchParams.get("action") === "sos" || searchParams.get("action") === "sms";
  useEffect(() => {
    if (!auth.userId || !vaultOwnerToken || !isSosViewForRepair || !pendingSmsReadiness || busy === "sos" || sosIncident) return;
    // Entry already reads the exact roster. Catch newly published keys without
    // asking the sender to diagnose a peer; minute repair remains the fallback.
    const delays = [2_000, 5_000, 10_000, 30_000];
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (index: number) => {
      if (cancelled || index >= delays.length) return;
      timer = setTimeout(async () => {
        if (cancelled) return;
        if (document.visibilityState === "visible" && isNetworkOnline()) {
          await refreshSmsRoster();
        }
        schedule(index + 1);
      }, delays[index]);
    };
    schedule(0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [auth.userId, busy, isSosViewForRepair, pendingSmsReadiness, refreshSmsRoster, sosIncident, vaultOwnerToken]);

  // Ref kept in sync with the latest sosIncident value so the reconcile effect
  // can read it without adding it as a dependency (preventing infinite loops).

  // Reconcile the incident against live grants: drop grant ids that are no longer
  // active (revoked/expired). Clears the banner automatically when the incident ends.
  // Guard: skip until state has loaded so a reload doesn't wipe a just-hydrated
  // incident by reconciling against an empty activeOwnerGrants array.
  // Freshness: `state` may be the memory-only presentation that outlived an
  // `invalidate()` (peek() is then null), or a cache written before the alert
  // was armed by voice from another route. Neither can list the new grants, so
  // `reconcileSosIncident` is told when the snapshot was loaded and leaves the
  // record alone until a load made after the incident arrives.
  useEffect(() => {
    if (!state) return;
    const activeIds = activeOwnerGrants.map((grant) => grant.id);
    const current = sosIncidentRef.current;
    const stateLoadedAt = auth.userId
      ? (OneLocationStateResource.peek(auth.userId)?.timestamp ?? null)
      : null;
    const reconciled = reconcileSosIncident(current, activeIds, stateLoadedAt);
    if (reconciled !== current) {
      if (reconciled) replaceSosIncident(reconciled);
      else clearSosIncident();
      setSosIncident(reconciled);
    }
  }, [auth.userId, state, activeOwnerGrants, setSosIncident]);

  // The focused shared-with-me view keeps every active share live-refreshing when a
  // legacy build previously persisted an "unwatched" id. In the redesigned
  // UX, Dismiss owns preview presentation only and never changes grant reachability.
  const activeVisibleReceivedGrants = USE_LOCATION_REDESIGN
    ? activeReceivedGrants
    : visibleReceivedGrants;
  // Active shares the recipient unwatched (hidden locally). Used only to tailor
  // the empty-state copy.
  const unwatchedActiveReceivedGrantCount = useMemo(() => {
    void unwatchedTick;
    return (state?.receivedGrants ?? []).filter(
      (grant) =>
        grant.status === "active" &&
        isOneLocationGrantUnwatched(auth.userId, grant.id),
    ).length;
  }, [auth.userId, unwatchedTick, state?.receivedGrants]);
  // The server owns link expiry. A fast device clock must not hide a live URL
  // or its revoke control while recipients can still use the link.
  const activePublicInvites = useMemo(
    () => (state?.publicInvites ?? []).filter((invite) => invite.status === "active"),
    [state?.publicInvites],
  );
  const publicHeartbeatInviteId = activePublicInvites[0]?.id;
  const latestActivePublicInvite = useMemo(() => {
    const inviteTime = (invite: OneLocationPublicInvite) =>
      Date.parse(
        invite.createdAt || invite.updatedAt || invite.expiresAt || "",
      ) || 0;
    const fromServer =
      [...activePublicInvites].sort(
        (left, right) => inviteTime(right) - inviteTime(left),
      )[0] ?? null;
    if (fromServer) return fromServer;
    if (createdPublicInvite?.invite && createdPublicInvite.invite.status === "active") {
      return createdPublicInvite.invite;
    }
    return null;
  }, [activePublicInvites, createdPublicInvite]);
  /**
   * The live public link, whoever knows it.
   *
   * The server's copy wins. It is the only one that survives a reload, a second
   * device, or a link the agent made -- and until it existed, this was simply
   * `""` in all three cases, so Copy and Share early-returned and the Links tab
   * shipped a button that did nothing. The create response is the fallback for
   * the one moment the server has not caught up yet: `handleCreatePublicInvite`
   * fires `refresh()` without awaiting it.
   *
   * Empty means there is genuinely no link to offer -- either none is live, or
   * the live one predates derivable tokens and cannot be recovered. Callers
   * must not read empty as "not loaded yet".
   */
  const publicInviteUrl = useMemo(() => {
    const fromServer = latestActivePublicInvite?.publicUrl;
    if (fromServer && String(fromServer).trim()) {
      return publicInviteUrlLabel(String(fromServer).trim());
    }
    if (!createdPublicInvite) return "";
    return createdPublicInvite.url;
  }, [createdPublicInvite, latestActivePublicInvite]);

  const activeCircleInvites = useMemo(
    () =>
      (state?.circleInvites ?? []).filter(
        (invite) => invite.status === "active",
      ),
    [state?.circleInvites],
  );
  const latestActiveCircleInvite = useMemo(() => {
    const inviteTime = (invite: OneLocationCircleInvite) =>
      Date.parse(
        invite.createdAt || invite.updatedAt || invite.expiresAt || "",
      ) || 0;
    return (
      [...activeCircleInvites].sort(
        (left, right) => inviteTime(right) - inviteTime(left),
      )[0] ?? null
    );
  }, [activeCircleInvites]);
  const circleInviteUrl = useMemo(() => {
    if (!createdCircleInvite || !auth.userId) return "";
    if (createdCircleInvite.ownerUserId !== auth.userId) return "";
    if (createdCircleInvite.inviteId) {
      const serverRow = (state?.circleInvites ?? []).find(
        (invite) => invite.id === createdCircleInvite.inviteId,
      );
      if (serverRow && serverRow.status !== "active") {
        return "";
      }
    }
    if (!latestActiveCircleInvite) {
      return createdCircleInvite.seenOnServer ? "" : createdCircleInvite.url;
    }
    if (latestActiveCircleInvite.id) {
      return createdCircleInvite.inviteId === latestActiveCircleInvite.id
        ? createdCircleInvite.url
        : "";
    }
    return createdCircleInvite.inviteId ? "" : createdCircleInvite.url;
  }, [
    auth.userId,
    createdCircleInvite,
    latestActiveCircleInvite,
    state?.circleInvites,
  ]);
  const publicSubmissions = useMemo(
    () => state?.publicInviteSubmissions ?? [],
    [state?.publicInviteSubmissions],
  );
  const fallbackActivity = useMemo(
    () => buildOneLocationActivityFallback(state, auth.userId, activityRange),
    [activityRange, auth.userId, state],
  );
  const locationActivity = activitySnapshot ?? fallbackActivity;
  const focusOneLocationSection = useCallback(
    (target: OneLocationFocusTarget | null) => {
      if (!target || typeof window === "undefined") return;
      // REDESIGN MODE (active): the legacy compose/activity sections below are
      // NOT rendered — the LocationRedesignHub (Now | People | Links)
      // is. The hub consumes the deep-link query params (`section`, `grantId`,
      // `requestId`, `submissionId`) itself and switches to the correct swipe
      // tab (focused detail for shared/approvals/my_requests/grant/request, Links for
      // public_responses, People for people). We MUST NOT run the legacy
      // scroll-to-section path here, because it calls `setLocationTab("activity")`
      // which does a `router.replace` built from a STALE `searchParams` closure —
      // that strips the very `grantId`/`section`/`locationNotification` params
      // the notification just pushed, so the hub's own effect never sees them and
      // the user is stranded on the wrong tab. Returning early keeps the pushed
      // deep-link URL intact so the hub can route to its focused detail view.
      if (USE_LOCATION_REDESIGN) return;

      const sectionRefs: Record<
        OneLocationFocusTarget,
        MutableRefObject<HTMLElement | null>
      > = {
        people: peopleSectionRef,
        approvals: approvalsSectionRef,
        shared: sharedSectionRef,
        my_requests: myRequestsSectionRef,
        public_responses: publicResponsesSectionRef,
        activity: activitySectionRef,
      };
      // Every deep-link focus target (Shared with me, Approvals, My requests,
      // etc.) lives inside the "Activity & Links" tab. The default tab is
      // "compose", where those sections render inside a `hidden` container, so
      // scrollIntoView would silently no-op. Switch to the Activity tab first,
      // then wait for the section to become visible (offsetParent !== null)
      // before scrolling — retrying a few frames to cover the tab transition.
      setLocationTab("activity");

      let attempts = 0;
      const tryScroll = () => {
        const element = sectionRefs[target]?.current;
        const isVisible = Boolean(element && element.offsetParent !== null);
        if (element && isVisible) {
          element.scrollIntoView({ behavior: "smooth", block: "start" });
          element.focus({ preventScroll: true });
          setFocusedSection(target);
          if (focusClearRef.current) {
            window.clearTimeout(focusClearRef.current);
          }
          focusClearRef.current = window.setTimeout(() => {
            setFocusedSection((current) =>
              current === target ? null : current,
            );
          }, 2200);
          return;
        }
        attempts += 1;
        if (attempts <= 12) {
          window.setTimeout(tryScroll, 80);
        }
      };
      window.setTimeout(tryScroll, 80);
    },
    [setLocationTab],
  );

  const sectionFocusClassName = useCallback(
    (target: OneLocationFocusTarget) =>
      focusedSection === target
        ? "rounded-[22px] ring-2 ring-[color:var(--app-accent-ring)] ring-offset-2 ring-offset-transparent"
        : "",
    [focusedSection],
  );
  useEffect(() => {
    if (
      !SHOW_LOCATION_ACTIVITY_SECTION ||
      locationTab !== "activity" ||
      !auth.userId ||
      !vaultOwnerToken ||
      !state
    ) {
      setActivitySnapshot(null);
      setActivityLoading(false);
      return;
    }
    let active = true;
    setActivityLoading(true);
    setActivityError(null);
    OneLocationService.getActivity({
      vaultOwnerToken,
      range: activityRange,
    })
      .then((activity) => {
        if (!active) return;
        setActivitySnapshot(activity);
      })
      .catch(() => {
        if (!active) return;
        setActivityError(
          "Showing the last synced activity while history catches up.",
        );
      })
      .finally(() => {
        if (active) setActivityLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activityRange, auth.userId, locationTab, state, vaultOwnerToken]);

  useEffect(() => {
    if (!pendingCircleInviteToken || !vaultOwnerToken) return;
    router.push(
      `/one/location/invite/${encodeURIComponent(pendingCircleInviteToken)}`,
    );
  }, [pendingCircleInviteToken, router, vaultOwnerToken]);

  /**
   * Reload the whole Location workspace from the backend.
   *
   * A mutating CTA must NOT hold its spinner open across this. By the time a
   * handler reaches it the work is done and already confirmed by a toast — the
   * public link is in the clipboard, the request is approved, the share is
   * revoked. Awaiting a full state reload after that just keeps the button
   * disabled for one more round trip the user is not waiting on, which is most
   * of what "every click takes seconds" was. It was also actively misleading:
   * a reload that failed after a successful revoke surfaced as "Could not
   * revoke access", blaming the operation that had in fact succeeded.
   *
   * Call it as `void refresh().catch(() => null)` from a CTA. It coalesces
   * in-flight callers itself (refreshInFlightRef below), so firing it without
   * awaiting cannot stampede.
   */
  const refresh = useCallback(
    async (options?: { background?: boolean; throwOnError?: boolean }) => {
      const waitForRefresh = async (task: Promise<boolean | undefined>) => {
        if (await task === false && options?.throwOnError) {
          throw new Error("Could not refresh connections.");
        }
      };
      if (!auth.userId) {
        setBusy(null);
        setLoadError("Sign in before loading location sharing.");
        return;
      }
      if (!vaultOwnerToken) {
        setBusy(null);
        // `/one/location` is already protected by OneAuthGate -> VaultLockGuard.
        // A missing owner token means that canonical hard gate is taking over;
        // do not flash a second route-local unlock/error presentation first.
        setLoadError(null);
        return;
      }
      if (refreshInFlightRef.current) {
        return waitForRefresh(refreshInFlightRef.current);
      }
      const activeUserId = auth.userId;
      const activeUser = auth.user;
      const activeVaultOwnerToken = vaultOwnerToken;
      const activeOwnerEpoch = circleInviteOwnerEpochRef.current;
      const isCurrentRefreshOwner = () =>
        shareComposerMountedRef.current &&
        shareAudienceOwnerUserIdRef.current === activeUserId &&
        circleInviteOwnerEpochRef.current === activeOwnerEpoch;
      const hasUsableState = stateEntry?.userId === activeUserId;
      // A memory snapshot is safe only for this unlocked session. Keep it visible
      // while the network reconciles instead of replacing a usable Location page
      // with the same foreground loader on every focus, push, or route re-entry.
      const showForegroundLoad = !options?.background && !hasUsableState;
      if (showForegroundLoad) {
        setBusy((current) => current ?? "load");
      }
      let task: Promise<boolean | undefined> | null = null;
      task = (async () => {
        setLoadError(null);
        try {
          if (!activeUser) {
            throw new Error(
              "Refresh your session before loading location sharing.",
            );
          }
          const [nextPermission, nextState] = await Promise.all([
            OneLocationService.getPermissionState().catch(() => ({
              state: "unavailable" as const,
              precise: false,
              background: "unavailable" as const,
            })),
            OneLocationStateResource.load(activeUserId, () =>
              OneLocationService.getState(activeVaultOwnerToken),
            ),
          ]);
          if (!isCurrentRefreshOwner()) {
            return false;
          }
          setPermission(nextPermission);
          setCreatedPublicInvite((current) => {
            if (!current?.inviteId) return current;
            const matching = (nextState.publicInvites ?? []).find(
              (invite) => invite.id === current.inviteId,
            );
            if (matching?.status === "active") {
              return current.seenOnServer ? current : { ...current, seenOnServer: true };
            }
            // A cached read immediately after creation may predate the insert.
            // Once the row has been seen, its absence or inactive state ends
            // the fallback URL along with the server's link.
            return matching || current.seenOnServer ? null : current;
          });
          setCreatedCircleInvite((current) => {
            if (!current || current.ownerUserId !== activeUserId) {
              return current;
            }
            const invites = nextState.circleInvites ?? [];
            if (!current.inviteId) {
              const hasActive = invites.some(
                (invite) => invite.status === "active",
              );
              if (hasActive) {
                return current.seenOnServer
                  ? current
                  : { ...current, seenOnServer: true };
              }
              return current.seenOnServer ? null : current;
            }
            const matching = invites.find(
              (invite) => invite.id === current.inviteId,
            );
            if (matching?.status === "active") {
              return current.seenOnServer
                ? current
                : { ...current, seenOnServer: true };
            }
            // A cached read immediately after creation may predate the insert.
            // Once the row has been seen, or when the server explicitly reports
            // revocation/expiry/claiming or a newer active invite, purge the
            // cached URL from memory.
            const replacedByNewerActive = invites.some(
              (invite) =>
                invite.status === "active" &&
                Boolean(invite.id) &&
                invite.id !== current.inviteId,
            );
            return matching || current.seenOnServer || replacedByNewerActive
              ? null
              : current;
          });
          const rankedNextRecipients = rankRecipientsForRecommendation(
            enrichRecipientsWithContactSignal(
              nextState.recipients,
              contactMatchedUserIds,
            ),
            contactMatchedUserIds,
          );
          const firstRecommendedRecipient = rankedNextRecipients[0];
          const shouldAutoSelectFallback =
            !suppressAutoRecipientSelectionRef.current;
          const nextRecipientIds = new Set(
            nextState.recipients.map((recipient) => recipient.userId),
          );
          setSelectedRecipientId((current) =>
            current && nextRecipientIds.has(current)
              ? current
              : shouldAutoSelectFallback
                ? firstRecommendedRecipient?.userId || ""
                : "",
          );
          setSelectedRequestOwnerId((current) =>
            current && nextRecipientIds.has(current)
              ? current
              : shouldAutoSelectFallback
                ? firstRecommendedRecipient?.userId || ""
                : "",
          );
          // This state payload is a bounded presentation page, not complete
          // relationship authority. Keep multi-page choices until the complete
          // paginated revalidation immediately before Share/Ask submission.
          if (nextState.circles) {
            const nextCircleIds = new Set(
              nextState.circles.map((circle) => circle.id),
            );
            setSelectedShareCircleSelections((current) => {
              const retained = current.filter((selection) =>
                nextCircleIds.has(selection.circle.id),
              );
              return retained.length === current.length ? current : retained;
            });
          }
          suppressAutoRecipientSelectionRef.current = false;
          return true;
        } catch (error) {
          suppressAutoRecipientSelectionRef.current = false;
          // ApiService handles rejected VAULT_OWNER tokens for web and native by
          // locking the vault. Do not briefly render the backend auth message
          // while VaultLockGuard switches to the standard re-unlock flow.
          if (isCurrentRefreshOwner() && !isVaultOwnerAuthError(error)) {
            setLoadError(
              oneLocationErrorMessage(
                error,
                "Could not load location sharing.",
              ),
            );
          }
          return false;
        } finally {
          if (refreshInFlightRef.current === task) {
            refreshInFlightRef.current = null;
          }
          if (showForegroundLoad && isCurrentRefreshOwner()) setBusy(null);
        }
      })();
      refreshInFlightRef.current = task;
      return waitForRefresh(task);
    },
    [
      auth.user,
      auth.userId,
      contactMatchedUserIds,
      setSelectedShareCircleSelections,
      stateEntry?.userId,
      vaultOwnerToken,
    ],
  );

  useEffect(() => {
    const owner = auth.userId;
    if (!owner) return;

    return subscribeToConnectionGraphChanges((detail) => {
      if (detail.userId !== owner) return;
      const revision = ++connectionGraphRefreshRevisionRef.current;
      const priorRefresh = refreshInFlightRef.current;

      // A BroadcastChannel message comes from another tab, whose in-memory
      // cache is separate. Fence this tab too before reading so a request that
      // began before the removal/acceptance cannot restore the old person.
      OneLocationStateResource.invalidate(owner);
      clearLocationWorkspaceMemory(owner);
      smsRosterRevision.current += 1;
      recipientPageRequestRef.current += 1;
      shareRecipientPageRequestRef.current += 1;
      setRecipientPageRows(null);
      setShareRecipientPageRows(null);
      setPagedRecipientsByUserId(new Map());
      setConnectionGraphRevision((current) => current + 1);
      setCircleStateRevision((current) => current + 1);

      void (async () => {
        if (priorRefresh) await priorRefresh.catch(() => undefined);
        if (connectionGraphRefreshRevisionRef.current !== revision) return;
        await Promise.all([
          refresh({ background: true }),
          // The workspace still repairs if this secondary audience read is
          // temporarily unavailable. A later page/focus event will retry it.
          reloadRecipientAuthority(revision).catch(() => undefined),
        ]);
        if (connectionGraphRefreshRevisionRef.current !== revision) return;
        await refreshSmsRoster();
      })().catch(() => undefined);
    });
  }, [auth.userId, refresh, refreshSmsRoster, reloadRecipientAuthority]);

  useEffect(() => {
    const owner = auth.userId;
    if (!owner) return;

    return subscribeToOneLocationStateChanges((detail) => {
      if (detail.userId !== owner) return;
      const shouldRefreshWorkspace = detail.domains.some(
        (domain) => domain !== "map_preferences",
      );
      if (!shouldRefreshWorkspace) return;
      const revision = ++oneLocationStateRefreshRevisionRef.current;
      const priorRefresh = refreshInFlightRef.current;

      // Each tab owns a separate in-memory resource, so the broadcast must
      // fence this tab before it reads. Keep the last presentation visible
      // while the authoritative replacement is in flight.
      OneLocationStateResource.invalidate(owner);
      const shouldRefreshSmsRoster = detail.domains.includes("sms_roster");
      if (detail.domains.includes("circles")) {
        const openCircleId = String(searchParams.get("circleId") || "").trim();
        const closesOpenCircle = circleStateChangeClosesDetail(
          detail,
          owner,
          openCircleId,
        );
        if (closesOpenCircle) {
          router.replace(`${ROUTES.ONE_LOCATION}?view=people`, {
            scroll: false,
          });
        } else {
          // Do not wake the now-invalid detail while navigation is closing it;
          // the workspace refresh below still updates the Circle list.
          setCircleStateRevision((current) => current + 1);
        }
      }

      void (async () => {
        if (priorRefresh) await priorRefresh.catch(() => undefined);
        if (oneLocationStateRefreshRevisionRef.current !== revision) return;
        await refresh({ background: true });
        if (oneLocationStateRefreshRevisionRef.current !== revision) return;
        if (detail.domains.includes("workspace")) {
          recipientPageRequestRef.current += 1;
          shareRecipientPageRequestRef.current += 1;
          setRecipientDirectoryRevision((current) => current + 1);
        }
        if (shouldRefreshSmsRoster) await refreshSmsRoster();
      })().catch(() => undefined);
    });
  }, [auth.userId, refresh, refreshSmsRoster, router, searchParams]);

  const openCircleIdForRepair = String(searchParams.get("circleId") || "").trim();
  useEffect(() => {
    if (!auth.userId || !vaultOwnerToken || !openCircleIdForRepair) return;
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || inFlight) return;
      inFlight = true;
      // The open roster must recover even if both live transports miss a
      // transition. A removed member must leave the invalid detail route.
      void OneLocationService.listCircles(vaultOwnerToken)
        .then((circles) => {
          if (cancelled) return;
          if (!circles.some((circle) => circle.id === openCircleIdForRepair)) {
            router.replace(`${ROUTES.ONE_LOCATION}?view=people`, { scroll: false });
            return;
          }
          setCircleStateRevision((current) => current + 1);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [auth.userId, openCircleIdForRepair, router, vaultOwnerToken]);

  const isAudienceViewForRepair = searchParams.get("view") === "people" ||
    ["share", "ask", "sos", "sms", "sms-contacts"].includes(searchParams.get("action") || "");
  useEffect(() => {
    if (!auth.userId || !vaultOwnerToken || !isAudienceViewForRepair || openCircleIdForRepair) {
      return;
    }
    // Every open audience surface needs a missed-push repair, including flows
    // reached directly from Now. Normal focus/notification paths stay immediate.
    let inFlight = false;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || inFlight) return;
      inFlight = true;
      const revision = connectionGraphRefreshRevisionRef.current;
      void refresh({ background: true })
        .then(async () => {
          if (cancelled || connectionGraphRefreshRevisionRef.current !== revision) return;
          // Workspace recipients are bounded. A searched/selected person can
          // change outside that first page while its signature stays identical.
          recipientPageRequestRef.current += 1;
          shareRecipientPageRequestRef.current += 1;
          setRecipientDirectoryRevision((current) => current + 1);
          await Promise.all([reloadRecipientAuthority(revision), refreshSmsRoster()]);
        })
        .catch(() => undefined)
        .finally(() => { inFlight = false; });
    }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [auth.userId, isAudienceViewForRepair, openCircleIdForRepair, refresh, refreshSmsRoster, reloadRecipientAuthority, vaultOwnerToken]);

  const scheduleOneLocationStateRefresh = useCallback(
    (
      notificationType: string,
      domains: Array<"workspace" | "circles" | "sms_roster"> = ["workspace"],
    ) => {
      if (!auth.userId) return;
      CacheSyncService.onOneLocationStateMutated(auth.userId, domains, {
        notificationType,
      });
    },
    [auth.userId],
  );

  const resolveLocationAudienceBeforeSubmit = useCallback(
    async (
      binding: Record<string, unknown>,
      options: { requireEncryptionKey: boolean },
    ): Promise<OneLocationRecipient[]> => {
      if (!vaultOwnerToken || !auth.userId) {
        throw new Error(vaultUnlockPrompt("and review the audience again."));
      }
      const pool = await readAllCommandPeople((page) =>
        OneLocationService.listRecipientsPage({
          vaultOwnerToken,
          page,
          limit: 100,
        }),
      );
      return resolveAuthoritativePreparedAudience({
        binding,
        pool,
        owner: auth.userId,
        options,
        readCircleMembers: (circleId) =>
          readAllCommandPeople((page) =>
            OneLocationService.listCircleMembersPage({
              vaultOwnerToken,
              circleId,
              page,
              limit: 100,
            }),
          ),
      });
    },
    [auth.userId, vaultOwnerToken],
  );

  // The countdown hitting zero is the first moment anyone knows the share is
  // over — the backend expires it silently. Drop the local record and pull the
  // authoritative state so the screen agrees with the server within one round
  // trip instead of sitting at 00:00.
  const handleLiveShareEnded = useCallback(() => {
    const userId = auth.userId;
    const endedNow = Date.now();
    syncCoarseClock(30_000, endedNow);
    commitLiveShareEntries(
      pruneLiveShareEntries(liveShareEntriesRef.current, endedNow),
    );
    if (!userId) return;
    OneLocationStateResource.invalidate(userId);
    void refresh({ background: true });
  }, [auth.userId, commitLiveShareEntries, refresh]);

  const publicExpiryProbeAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (!activePublicInvites.some((invite) => {
      const expiry = Date.parse(invite.expiresAt ?? "");
      return Number.isFinite(expiry) && expiry <= nowMs;
    })) return;
    // The local clock is a hint to refresh, never authority to end a link.
    // Probe once per 30-second tick; if the device is fast, the server keeps
    // reporting active and the owner retains Copy, Share, and Stop controls.
    if (publicExpiryProbeAtRef.current === nowMs) return;
    publicExpiryProbeAtRef.current = nowMs;
    void refresh({ background: true }).catch(() => undefined);
  }, [activePublicInvites, nowMs, refresh]);

  const refreshLocationPermission = useCallback(async () => {
    // A failed read means we do not know, which is a reason to ask the device
    // rather than to declare it unusable. Reporting `unavailable` here used to
    // block every share path and pin the toggle off whenever the platform could
    // not introspect its own permission — which is every iPhone, since WebKit
    // has no `geolocation` entry in the Permissions API.
    const nextPermission = await withDeadline(OneLocationService.getPermissionState(), Date.now() + 3_000).catch(
      () => ({
        state: "prompt" as const,
        precise: null,
        background: "foreground-only" as const,
        locationServicesEnabled: null,
      }),
    );
    setPermission(nextPermission);
    return nextPermission;
  }, []);

  const handleOpenLocationSettings = useCallback(async () => {
    setBusy("locationSettings");
    try {
      const result = await OneLocationService.openLocationSettings();
      toast.info(
        result.opened
          ? "Turn on Location, then return here and refresh."
          : "Open your phone or browser location settings, then return and refresh.",
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not open location settings.",
      );
    } finally {
      setBusy(null);
      window.setTimeout(() => void refreshLocationPermission(), 1200);
    }
  }, [refreshLocationPermission]);

  const ensureForegroundLocationReady = useCallback(
    async (options?: {
      capturePoint?: boolean;
      autoOpenSettings?: boolean;
      requestNativePrompt?: boolean;
      /** Passive panel warm-up may use granted access but never request it. */
      allowPermissionPrompt?: boolean;
      /**
       * Lets a caller whose request has been superseded discard the fix instead
       * of applying it. A capture can outlive the intent that started it, and
       * `activateMyLocation` un-pauses — so a stale fix from an abandoned "turn
       * on" would otherwise reverse the pause that replaced it. The toggle
       * and explicit saved-place capture share this intent ordering.
       */
      isStale?: () => boolean;
      /**
       * Whether this gate may speak.
       *
       * False for a caller that prints its own message — nine of them do, and
       * a shared toast on top meant one failure produced two. Also false for
       * anything the owner did not ask for: a screen warming a position in the
       * background does not get to interrupt them about it.
       */
      announce?: boolean;
      /**
       * Refuse a held position; only a fix measured now will do.
       *
       * For the small set of callers where degrading would be a lie rather
       * than a courtesy. Un-pausing is one: pause is a privacy control, and
       * resuming a share on a remembered coordinate would start telling people
       * the owner is somewhere they have left. The live publisher and the
       * check-in confirmation draw the same line for the same reason.
       */
      requireMeasurement?: boolean;
      fastNetworkFallback?: boolean;
      getMaxAgeMs?: () => number;
      requirePoint?: boolean;
      /**
       * False for non-gesture background probes (e.g. onboarding screen mount).
       * On web, mobile browsers like iOS Safari and Google app can silently reject
       * non-gesture getCurrentPosition() calls without showing the OS prompt, so a
       * non-gesture web denial must not lock the UI into the "browser is blocking" state.
       */
      userInitiated?: boolean;
    }): Promise<{
      ready: boolean;
      point?: PlainLocationPoint;
      origin?: "fresh" | "restored";
      failure?: LocationFailure;
    }> => {
      const shouldCapturePoint = Boolean(options?.capturePoint);
      const shouldOpenSettings = options?.autoOpenSettings !== false;
      const announce = options?.announce !== false;

      const heldFix = (): PlainLocationPoint | null => {
        const bus = LocationBus.getState();
        if (!bus.snapshot) return null;
        if (!isUsableFixAge(bus.snapshot.capturedAt)) return null;
        return {
          latitude: bus.snapshot.latitude,
          longitude: bus.snapshot.longitude,
          accuracyM: bus.snapshot.accuracyM ?? null,
          capturedAt: bus.snapshot.capturedAt,
          sourcePlatform: bus.snapshot.sourcePlatform ?? "web",
        };
      };

      // Nothing to do but hand back what we already have.
      //
      // A caller that does not need a new measurement, on a session that is
      // holding a usable position, used to pay for a permission read and a
      // device round trip anyway — and could be toasted at for the privilege.
      // On Safari, where the permission value is unreadable, it took that path
      // every single time.
      if (!shouldCapturePoint && !options?.requireMeasurement && !observedLocationDenialRef.current) {
        const held = heldFix();
        if (held) {
          return {
            ready: true,
            point: held,
            origin:
              LocationBus.getState().snapshotOrigin === "fresh"
                ? "fresh"
                : "restored",
          };
        }
      }

      // Passive warm-up must not overwrite an explicit request's newer permission state.
      const currentPermission = options?.allowPermissionPrompt === false
        ? await OneLocationService.getPermissionState().catch(() => ({
            state: "prompt" as const,
            precise: null,
            background: "foreground-only" as const,
            locationServicesEnabled: null,
          }))
        : await refreshLocationPermission();
      if (options?.isStale?.()) return { ready: false };

      if (options?.allowPermissionPrompt === false && currentPermission.state !== "granted") {
        return { ready: false };
      }

      // Only two things stop us before we have tried, and neither can be fixed
      // by asking: the OS location service is off, or the platform forbids the
      // prompt outright (iOS `restricted`, or no geolocation at all).
      //
      // A read-back "denied" is deliberately NOT one of them. Refusing on it is
      // what made this unrecoverable: on the web the browser's prompt appears
      // only from `getCurrentPosition()`, so returning early guarantees the user
      // is never asked, and a stale or unreadable value traps them for good. We
      // attempt, and let a real PERMISSION_DENIED be the thing that blocks.
      const blockReason = locationBlockReason(currentPermission);
      if (blockReason) {
        if (announce) {
          toast.error(LOCATION_BLOCK_MESSAGE[blockReason], {
            id: "one-location-permission",
          });
        }
        if (shouldOpenSettings && announce) {
          await OneLocationService.openLocationSettings().catch(() => null);
        }
        return { ready: false, failure: "blocked" };
      }

      if (
        currentPermission.state === "granted" &&
        !shouldCapturePoint &&
        !options?.requirePoint &&
        !observedLocationDenialRef.current
      ) {
        return { ready: true };
      }

      try {
        const getMaxAgeMs = options?.getMaxAgeMs;
        const maxAgeMs = getMaxAgeMs && (currentPermission.state === "denied" ? 0 : getMaxAgeMs());
        const point = await OneLocationService.captureCurrentPosition({
          fresh: options?.requireMeasurement,
          requireMeasurement: options?.requireMeasurement,
          ...(options?.fastNetworkFallback ? { fastNetworkFallback: true } : {}),
          ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
        });
        if (options?.isStale?.()) return { ready: false };
        // A coordinate in hand outranks anything the permission API says. This
        // is what keeps Safari honest, where the value is simply unreadable.
        observedLocationDenialRef.current = false;
        setLocationDenialObserved(false);
        setLastLocationCheckedMessage(null);
        // Re-reading permission here is bookkeeping — it refreshes `precise`
        // for the accuracy badge — not a precondition for holding the fix we
        // just got. Awaiting it put a second platform round trip in front of
        // every caller, including the on/off control, for a value nothing on
        // this path goes on to read. Fire it and let it land on its own.
        void OneLocationService.getPermissionState()
          .catch(() => null)
          .then((nextPermission) => {
            if (options?.isStale?.()) return;
            setPermission(
              nextPermission && nextPermission.state !== "prompt" ? nextPermission : {
                ...nextPermission,
                state: "granted",
                precise: null,
                background: "foreground-only",
                locationServicesEnabled: true,
              },
            );
          });
        if (shouldCapturePoint && !options?.isStale?.()) {
          activateMyLocation(point);
        }
        // The fix is returned even when this caller did not ask to capture one,
        // so a later step in the same flow can use it instead of paying for a
        // second acquisition. `shouldCapturePoint` still governs the SIDE
        // EFFECT (activateMyLocation) above — only the return widens.
        return {
          ready: true,
          point,
          origin:
            LocationBus.getState().snapshotOrigin === "restored"
              ? "restored"
              : "fresh",
        };
      } catch (error) {
        if (options?.isStale?.()) return { ready: false };
        const nextPermission =
          await withDeadline(OneLocationService.getPermissionState(), Date.now() + 3_000).catch(() => null);
        if (options?.isStale?.()) return { ready: false };
        if (nextPermission) {
          setPermission(nextPermission);
        }
        // Only a real user gesture, a standing browser denial ("denied" + PERMISSION_DENIED),
        // or a native OS permission check proves a standing denial. Background web mount
        // probes with "prompt" state can be silently rejected by iOS browsers without ever
        // showing the system dialog, so those wait for a real user tap first.
        const rawDenied = isLocationPermissionDeniedError(error);
        const userInitiated = options?.userInitiated !== false;
        const standingDenial = nextPermission?.state === "denied";
        const denied = rawDenied && (!isWeb() || userInitiated || standingDenial);
        if (denied) {
          observedLocationDenialRef.current = true;
          setLocationDenialObserved(true);
        } else if (!rawDenied) {
          observedLocationDenialRef.current = false;
          setLocationDenialObserved(false);
        }

        // Not a refusal, and we are holding a position. Use it and say
        // nothing: this is the case that produced most of the noise, because
        // a device that declines one reading is routine and the owner has
        // nothing to do about it.
        const held = rawDenied || options?.requireMeasurement ? null : heldFix();
        if (held) {
          if (shouldCapturePoint && !options?.isStale?.()) {
            activateMyLocation(held);
          }
          return { ready: true, point: held, origin: "restored" };
        }

        const failure: LocationFailure = rawDenied
          ? "denied"
          : locationBlockReason(nextPermission)
            ? "blocked"
            : nextPermission?.state === "denied" ||
                (options?.getMaxAgeMs && currentPermission.state === "denied")
              ? "denied"
              : "no-fix";
        if (
          shouldSurfaceLocationError({
            hasUsableFix: false,
            observedDenial: denied && userInitiated,
            blockReason: locationBlockReason(nextPermission),
            blocksUserIntent: announce,
          })
        ) {
          toast.error(
            failure === "no-fix" ? LOCATION_COPY.noFix : LOCATION_COPY.denied,
            { id: "one-location-permission" },
          );
        }
        // Settings only for something Settings can fix. The old trigger also
        // fired on any message containing "turn on location" — which the web
        // plugin puts on a TIMEOUT, so a laptop with no GPS radio was thrown
        // at a settings pane it does not have.
        if (shouldOpenSettings && announce && failure !== "no-fix") {
          await OneLocationService.openLocationSettings().catch(() => null);
        }
        return { ready: false, failure };
      }
    },
    [activateMyLocation, refreshLocationPermission],
  );

  useEffect(() => {
    if (!auth.loading) {
      void refresh({ background: Boolean(stateEntry?.userId === auth.userId) });
    }
  }, [auth.loading, auth.userId, refresh, stateEntry?.userId]);

  useEffect(() => {
    if (auth.loading) {
      setLocationOnboardingGate("checking");
      return;
    }
    if (!auth.userId) {
      setLocationOnboardingGate("hidden");
      return;
    }
    // Setup is the deliberate pre-vault journey. It may collect device
    // readiness but must not enter the encrypted Location workspace or ask
    // the person to create/unlock a vault before master Finish setup.
    if (!isVaultUnlocked && mode !== "setup") {
      setLocationOnboardingGate("checking");
      return;
    }

    if (mode === "setup") {
      setLocationOnboardingGate("show");
      return;
    }

    // Somebody arriving ON a specific screen is not a first run.
    //
    // This takeover is decided by auth, the vault, `mode` and one localStorage
    // flag -- and reads no query parameter at all, so every deep
    // link into Location put "Share your location easily with anyone" in front
    // of the screen it named. Circles moved to Connect (#5458) partly because
    // of that, and the handoff that remains -- sharing your live location with
    // a Circle member -- still lands here.
    //
    // Nothing the linked-to flow needs is produced by this onboarding: it asks
    // for permission and offers to save a place, and every flow reachable by
    // `?action=` works without either. So an explicit destination wins over the
    // first-run greeting. `mode === "setup"` is deliberately still ahead of
    // this: inside the setup wizard the greeting IS the screen.
    if (searchParams.get("action")?.trim()) {
      setLocationOnboardingGate("hidden");
      return;
    }

    if (locationOnboardingGate === "hidden") {
      return;
    }

    // The whole takeover is first-run only. Returning users manage Location
    // and notification readiness from the normal Location surface. A failed
    // load is not a first run already taken: the introduction reads nothing
    // from the server, and the workspace shows the failure when it closes.
    if (hasSeenLocationIntro(auth.userId)) {
      setLocationOnboardingGate("hidden");
      return;
    }

    // Admission can run again after session validation or query changes.
    // The account-scoped journey checkpoint owns the current screen.
    setLocationOnboardingGate("show");
  }, [
    auth.loading,
    auth.userId,
    isVaultUnlocked,
    locationOnboardingGate,
    mode,
    searchParams,
  ]);

  useEffect(() => {
    return () => {
      if (focusClearRef.current && typeof window !== "undefined") {
        window.clearTimeout(focusClearRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!auth.userId || typeof window === "undefined") return;
    // Recents had no rendered consumer and stored exact destination points in
    // plaintext localStorage. Remove the obsolete per-account record instead
    // of adding realtime transport around sensitive, unused data.
    try {
      window.localStorage.removeItem(
        `hushh.one-location.drive-recents.${auth.userId}`,
      );
    } catch {
      // Storage may be unavailable in a restricted browser; nothing else to do.
    }
  }, [auth.userId]);

  useEffect(() => {
    const owner = auth.userId;
    if (!owner || typeof window === "undefined") return;
    const handleLocationNotification = (event: Event) => {
      const detail =
        (event as CustomEvent<Record<string, unknown>>).detail || {};
      const source = String(detail.source || "").trim();
      const notificationType = String(detail.notificationType || "").trim();
      if (
        source !== "one_location_notification" &&
        !notificationType.startsWith("location_")
      ) {
        return;
      }
      if (notificationType.startsWith("location_circle_")) {
        // The app-wide NotificationProvider publishes Circle-domain state.
        // Re-publishing here would produce two BroadcastChannel messages and
        // two authoritative reads for one transition.
        return;
      }
      void refresh({ background: true });
    };
    window.addEventListener(
      CONSENT_STATE_CHANGED_EVENT,
      handleLocationNotification,
    );
    return () => {
      window.removeEventListener(
        CONSENT_STATE_CHANGED_EVENT,
        handleLocationNotification,
      );
    };
  }, [auth.userId, refresh]);

  useEffect(() => {
    if (!auth.userId || !state) return;
    const grantId = String(
      searchParams.get(ONE_LOCATION_GRANT_ID_PARAM) || "",
    ).trim();
    const requestId = String(
      searchParams.get(ONE_LOCATION_REQUEST_ID_PARAM) || "",
    ).trim();
    const referralId = String(
      searchParams.get(ONE_LOCATION_REFERRAL_ID_PARAM) || "",
    ).trim();
    const submissionId = String(
      searchParams.get(ONE_LOCATION_SUBMISSION_ID_PARAM) || "",
    ).trim();
    const section = String(
      searchParams.get(ONE_LOCATION_SECTION_PARAM) || "",
    ).trim() as OneLocationFocusTarget | "";
    const notificationState = String(
      searchParams.get(ONE_LOCATION_NOTIFICATION_OPEN_PARAM) || "",
    ).trim();
    let focusTarget: OneLocationFocusTarget | null =
      section &&
      [
        "people",
        "approvals",
        "shared",
        "my_requests",
        "public_responses",
        "activity",
      ].includes(section)
        ? section
        : null;
    if (grantId && notificationState === ONE_LOCATION_NOTIFICATION_OPEN_VALUE) {
      markOneLocationGrantOpened(auth.userId, grantId);
      setOpenedGrantTick((value) => value + 1);
      focusTarget = focusTarget || "shared";
    }
    if (requestId) {
      focusTarget =
        focusTarget ||
        (pendingOwnerRequests.some((request) => request.id === requestId)
          ? "approvals"
          : "my_requests");
    }
    if (referralId) {
      focusTarget = focusTarget || "my_requests";
    }
    if (submissionId) {
      focusTarget = focusTarget || "public_responses";
    }
    focusOneLocationSection(focusTarget);
  }, [
    auth.userId,
    focusOneLocationSection,
    pendingOwnerRequests,
    searchParams,
    state,
  ]);

  useEffect(() => {
    if (!auth.userId || typeof window === "undefined") return;
    const handleGrantOpened = (event: Event) => {
      const detail =
        (event as CustomEvent<{ userId?: string; grantId?: string }>).detail ||
        {};
      if (detail.userId && detail.userId !== auth.userId) return;
      setOpenedGrantTick((value) => value + 1);
    };
    window.addEventListener(ONE_LOCATION_GRANT_OPENED_EVENT, handleGrantOpened);
    return () => {
      window.removeEventListener(
        ONE_LOCATION_GRANT_OPENED_EVENT,
        handleGrantOpened,
      );
    };
  }, [auth.userId]);

  useEffect(() => {
    if (!auth.userId || typeof window === "undefined") return;
    const handleGrantUnwatched = (event: Event) => {
      const detail =
        (event as CustomEvent<{ userId?: string; grantId?: string }>).detail ||
        {};
      if (detail.userId && detail.userId !== auth.userId) return;
      setUnwatchedTick((value) => value + 1);
      // Drop any decrypted map point for the unwatched grant immediately.
      const grantId = String(detail.grantId || "").trim();
      if (grantId) {
        setDecryptedPoints((current) => {
          if (!(grantId in current)) return current;
          const next = { ...current };
          delete next[grantId];
          return next;
        });
      }
    };
    window.addEventListener(
      ONE_LOCATION_GRANT_UNWATCHED_EVENT,
      handleGrantUnwatched,
    );
    return () => {
      window.removeEventListener(
        ONE_LOCATION_GRANT_UNWATCHED_EVENT,
        handleGrantUnwatched,
      );
    };
  }, [auth.userId, setDecryptedPoints]);

  const recipientForGrant = useCallback(
    (grant: OneLocationGrant) =>
      recipients.find(
        (recipient) =>
          recipient.userId === grant.recipientUserId &&
          recipient.keyId === grant.recipientKeyId,
      ) || null,
    [recipients],
  );

  const publishEnvelope = useCallback(
    async (
      grant: OneLocationGrant,
      recipient: OneLocationRecipient,
      pointOverride?: PlainLocationPoint,
      isStale?: () => boolean,
      isEffectCurrent?: () => boolean,
    ) => {
      const canPublish = () => !isStale?.() && (isEffectCurrent?.() ?? true);
      if (!vaultOwnerToken) throw new Error("Vault owner token required.");
      if (!recipient.publicKeyJwk || !recipient.keyId) {
        throw new Error(
          "Location receiving is unavailable. Private sharing could not start.",
        );
      }
      const point =
        pointOverride ?? (await OneLocationService.captureCurrentPosition());
      if (!canPublish()) {
        throw Object.assign(new Error("Location sharing was cancelled."), {
          name: "AbortError",
        });
      }
      const isSosGrant =
        grant.shareKind === "sos" || grant.shareKind === "emergency_override";
      const grantPrecision: LocationPublishPrecision | null =
        grant.precision === "precise" ||
        grant.precision === "approximate" ||
        grant.precision === "city"
          ? grant.precision
          : null;
      const storedPreference: LocationPublishPrecision =
        LocationAccountSettingsResource.peek(auth.userId).settings?.precision ??
        "precise";
      const effectivePrecision = resolvePublishPrecision({
        preference: storedPreference,
        override: grantPrecision,
        sos: isSosGrant,
      });
      const publishPoint =
        effectivePrecision === "precise"
          ? !point.precision || point.precision === "precise"
            ? point
            : coarsenPoint(point, "precise", { sos: isSosGrant })
          : point.precision === effectivePrecision
            ? point
            : coarsenPoint(point, effectivePrecision, { sos: isSosGrant });
      const envelope = await encryptLocationForRecipient({
        point: publishPoint,
        recipientPublicKeyJwk: recipient.publicKeyJwk,
        recipientKeyId: recipient.keyId,
      });
      envelope.metadata = {
        ...(envelope.metadata ?? {}),
        precision: publishPoint.precision ?? effectivePrecision,
      };
      // Eligible for the recipient's map.
      //
      // Until now `foreground_map_visible` was written in exactly one place --
      // the locate button on the map screen -- so a pin only ever appeared
      // while the SHARER happened to be standing on that screen. Sharing your
      // location through the normal flow put you in their "Shared with me"
      // card and nowhere else, which is why the map read "0 live locations"
      // next to a card saying someone was live 23 seconds ago.
      //
      // The widening is bounded by what the envelope already is: it is
      // encrypted to one recipient's key and exists only because the sharer
      // created a grant for that person, for a duration they chose. Appearing
      // as a pin on that person's map is the thing they agreed to. It does not
      // make anyone visible to anyone else.
      //
      // This paragraph used to end "and Ghost Mode still overrides it", which
      // was true and was the bug. `presence_mode` defaults to 'ghost', so the
      // override was not an opt-out somebody had chosen -- it was the state
      // every sharer started in, and it discarded the consent the sentence
      // above had just finished describing. The recipient's Location screen
      // said "sharing with you" and their map had no pin. Reported as "Ankit
      // is sharing his location privately with me but I can not see him on my
      // map"; fixed in `list_map_state` and in the map screen's own publish
      // path. Ghost Mode governs general visibility and stops here.
      envelope.publicationContext = "foreground_map_visible";
      // Returned so Save My Soul can tell the sender which contacts the alert
      // actually reached. null for every other share kind, which does not
      // notify from this route.
      if (!canPublish()) {
        throw Object.assign(new Error("Location sharing was cancelled."), {
          name: "AbortError",
        });
      }
      const stored = await OneLocationService.storeEnvelope({
        vaultOwnerToken,
        grantId: grant.id,
        envelope,
        ...(isEffectCurrent ? { isEffectCurrent: canPublish } : {}),
      });
      return stored.recipientAlerted;
    },
    [auth.userId, vaultOwnerToken],
  );

  const publishEnvelopeWithRetry = useCallback(
    async (
      grant: OneLocationGrant,
      recipient: OneLocationRecipient,
      trigger: OneLocationForegroundTrigger,
      pointOverride?: PlainLocationPoint,
      isStale?: () => boolean,
      isEffectCurrent?: () => boolean,
    ) =>
      runOneLocationForegroundAttempt({
        operation: "publish",
        trigger,
        task: () => publishEnvelope(grant, recipient, pointOverride, isStale, isEffectCurrent),
        isStale,
      }),
    [publishEnvelope],
  );

  const drivePointForGrant = useCallback(
    async (
      grant: OneLocationGrant,
      point: PlainLocationPoint,
    ): Promise<PlainLocationPoint> => {
      const session = driveSessionRef.current;
      if (!session || !session.grantIds.has(grant.id)) return point;

      const now = Date.now();
      const movedMeters = session.lastEtaPoint
        ? locationDistanceMeters(session.lastEtaPoint, point)
        : Number.POSITIVE_INFINITY;
      const sinceMs = now - session.lastEtaAt;
      const shouldRecompute =
        !session.lastEtaPoint ||
        movedMeters >= DRIVE_ETA_MIN_RECOMPUTE_MOVE_METERS ||
        sinceMs >= DRIVE_ETA_MIN_RECOMPUTE_INTERVAL_MS;

      if (shouldRecompute && vaultOwnerToken) {
        try {
          const eta = await OneLocationService.routeEta({
            vaultOwnerToken,
            originLat: point.latitude,
            originLng: point.longitude,
            destLat: session.destination.latitude,
            destLng: session.destination.longitude,
          });
          session.etaSeconds = eta.etaSeconds;
          session.distanceMeters = eta.distanceMeters;
          session.etaComputedAt = new Date().toISOString();
          session.lastEtaPoint = point;
          session.lastEtaAt = now;
        } catch {
          // Keep the last known ETA; the share still carries the moving point.
          session.lastEtaPoint = point;
          session.lastEtaAt = now;
        }
      }

      const drive: DriveSharePayload = {
        destination: session.destination,
        etaSeconds: session.etaSeconds,
        distanceMeters: session.distanceMeters,
        etaComputedAt: session.etaComputedAt,
      };
      return { ...point, drive };
    },
    [vaultOwnerToken],
  );

  // Keep an adjusted (fixed) pickup spot fixed: the watch loop must not overwrite
  // these grants with live GPS as the owner moves.
  const pickupPointForGrant = useCallback(
    (
      grant: OneLocationGrant,
      livePoint: PlainLocationPoint,
    ): PlainLocationPoint =>
      pickupSessionRef.current.get(grant.id) ?? livePoint,
    [],
  );

  // Rehydrate the drive/ETA session after a refresh/remount. `driveSessionRef`
  // is in-memory, so without this the watch loop would resume publishing points
  // WITHOUT the ETA payload after a reload (position keeps updating, ETA drops).
  // Restore it from durable storage for still-active owner grants; only when the
  // ref is empty (never clobber a live session).
  useEffect(() => {
    if (!auth.userId || driveSessionRef.current) return;
    const activeIds = new Set(activeOwnerGrants.map((grant) => grant.id));
    if (activeIds.size === 0) return;
    let cancelled = false;
    void loadPersistedDriveSession(auth.userId).then((persisted) => {
      if (cancelled || driveSessionRef.current) return;
      const restored = restoreDriveSession(persisted, activeIds);
      if (restored) driveSessionRef.current = restored;
    });
    return () => {
      cancelled = true;
    };
  }, [auth.userId, activeOwnerGrants]);

  const resetShareComposer = useCallback(
    (initialRecipientId?: string) => {
      const recipientId = initialRecipientId?.trim() || "";
      shareComposerGenerationRef.current += 1;
      pendingShareCircleIdsRef.current.clear();
      setPendingShareCircleIds((current) => (current.length ? [] : current));
      setBusy((current) =>
        current === "share" || current === "shareCircle" ? null : current,
      );
      shareReviewAttemptRef.current += 1;
      if (shareReviewPendingRef.current) {
        shareReviewPendingRef.current = false;
        setBusy((current) => (current === "share" ? null : current));
      }
      suppressAutoRecipientSelectionRef.current = true;
      setShareRecipientSearch("");
      setSelectedRecipientId(recipientId);
      setSelectedRecipientIds(recipientId ? [recipientId] : []);
      setShareReviewOpen(false);
      setNamedCircleShareContext(null);
      setSelectedShareCircleSelections((current) =>
        current.length ? [] : current,
      );
      setShareDurationHours(ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS);
      setShareMessage("");
      setShareError(null);
      setShareCircleNotice(null);
    },
    [setSelectedRecipientIds, setSelectedShareCircleSelections],
  );
  /**
   * Clears the ask composer after a send.
   *
   * `sentUserIds` is subtracted rather than the whole selection being dropped:
   * sending takes several round trips (identity sync, key registration, then one
   * request per person), and anybody tapped during that window used to be wiped
   * by a blanket clear when it finally landed. Their pick simply vanished, with
   * no error and no request. Only the people actually asked are removed.
   */
  const resetRequestComposer = useCallback(
    (sentUserIds?: readonly string[]) => {
      suppressAutoRecipientSelectionRef.current = true;
      setSelectedRequestOwnerId("");
      if (!sentUserIds) {
        setSelectedRequestOwnerIds([]);
      } else {
        const sent = new Set(sentUserIds);
        setSelectedRequestOwnerIds((current) =>
          current.filter((id) => !sent.has(id)),
        );
      }
      setDurationHours(ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS);
      setRequestMessage("");
    },
    [],
  );

  // `durationOverride` exists for the voice path. Setting `shareDurationHours`
  // and then calling this would read the pre-render value, so the duration
  // travels as an argument rather than through state it cannot see yet. Taps
  // pass nothing and keep using whatever the composer shows.
  const handleShare = useCallback(
    async (
      durationOverride?: string,
      landOnAfter?: string,
      commandContext?: LocalOnboardingActionContext,
    ): Promise<LocalOnboardingActionResult> => {
      const effectiveDurationHours = durationOverride ?? shareDurationHours;
      const durationPayload = privateShareDurationPayload(
        effectiveDurationHours,
      );
      if (!vaultOwnerToken) {
        return {
          status: "blocked",
          summary: vaultUnlockPrompt("before sharing your location."),
        };
      }
      if (shareDeliveryAttemptRef.current) {
        return {
          status: "blocked",
          summary: "Your current location share is still being sent.",
        };
      }
      // Set on every accepted attempt, so a landing asked for by one share can
      // never survive into the next one. Blocked duplicate attempts must not
      // rewrite the destination owned by the delivery already in progress.
      shareCompletedDestinationRef.current = landOnAfter ?? null;
      if (pendingShareCircleIdsRef.current.size) {
        return {
          status: "blocked",
          summary: "Wait for your Circle selection to finish loading.",
        };
      }
      const shareAttemptGeneration = shareComposerGenerationRef.current;
      const shareAttemptOwnerUserId = shareAudienceOwnerUserIdRef.current;
      const shareAttemptIsCurrent = () =>
        shareAttemptGeneration === shareComposerGenerationRef.current &&
        shareAttemptOwnerUserId === shareAudienceOwnerUserIdRef.current && !commandContext?.signal?.aborted;
      const directRecipientIdsSnapshot = commandContext?.preparedBinding
        ? [...commandContext.preparedBinding.recipientIds as string[]]
        : [...selectedDirectRecipientIdsRef.current];
      const circleSelectionsSnapshot = commandContext?.preparedBinding ? [] : [...selectedShareCircleSelectionsRef.current];
      const namedCircleShareContextSnapshot = !commandContext?.preparedBinding && namedCircleShareContext
        ? {
            ...namedCircleShareContext,
            recipientUserIds: [...namedCircleShareContext.recipientUserIds],
            recipients: namedCircleShareContext.recipients.map((recipient) => ({
              ...recipient,
            })),
          }
        : null;
      const effectiveSelectedRecipientIds = mergeShareAudienceRecipientIds(
        directRecipientIdsSnapshot,
        circleSelectionsSnapshot,
      );
      if (!effectiveSelectedRecipientIds.length) {
        return {
          status: "blocked",
          summary:
            "Nobody is selected yet. Pick who you want to share with, then say share again.",
        };
      }
      const currentShareRecipientPool = mergeRecipientsByUserId(
        shareRecipientPool,
        circleSelectionsSnapshot.flatMap((selection) =>
          selection.ready.map((target) => target.recipient),
        ),
        namedCircleShareContextSnapshot?.recipients ?? [],
      );
      const sourceCircleByRecipient = Object.fromEntries(
        effectiveSelectedRecipientIds.map((recipientId) => [
          recipientId,
          commandContext?.preparedBinding
            ? (commandContext.preparedBinding.sourceCircleByRecipient as
                | Record<string, string | null>
                | undefined)?.[recipientId] ?? null
            : namedCircleShareContextSnapshot?.recipientUserIds.includes(
                  recipientId,
                )
              ? namedCircleShareContextSnapshot.circleId
              : sourceCircleIdForRecipient(
                  circleSelectionsSnapshot,
                  recipientId,
                  directRecipientIdsSnapshot,
                ),
        ]),
      );
      const audienceBinding = commandContext?.preparedBinding ?? {
        owner: auth.userId,
        recipientIds: effectiveSelectedRecipientIds,
        people: resolveEffectiveShareRecipients(
          currentShareRecipientPool,
          effectiveSelectedRecipientIds,
        ).map((recipient) => ({
          id: recipient.userId,
          name: recipientLabel(recipient),
          keyId: recipient.keyId,
          ready: isShareReadyRecipient(recipient),
        })),
        sourceCircleByRecipient,
      };
      let effectiveSelectedShareRecipients: OneLocationRecipient[];
      try {
        effectiveSelectedShareRecipients =
          await resolveLocationAudienceBeforeSubmit(audienceBinding, {
            requireEncryptionKey: true,
          });
      } catch (error) {
        scheduleOneLocationStateRefresh("location_audience_revalidation_failed");
        const message = oneLocationErrorMessage(
          error,
          "The selected people changed. Review who can see you.",
        );
        setShareError(message);
        return { status: "blocked", summary: message };
      }
      const effectiveSetupNeededSelectedRecipients =
        effectiveSelectedShareRecipients.filter(
          (recipient) => !isShareReadyRecipient(recipient),
        );
      const effectiveShareReadySelectedRecipients =
        effectiveSelectedShareRecipients.filter(isShareReadyRecipient);
      const effectiveShareReadyTargets =
        effectiveShareReadySelectedRecipients.map((recipient) => ({
          recipient: {
            ...recipient,
            publicKeyJwk: { ...recipient.publicKeyJwk },
          },
          sourceCircleId: sourceCircleByRecipient[recipient.userId] ?? null,
        }));
      // Test the SELECTION, not the share-ready subset of it. Those differ
      // whenever someone is picked who has not finished Location
      // setup, and reading the subset made this answer "nobody is selected"
      // about a person who was visibly selected on screen -- sending the voice
      // chain back to pick someone it had already picked. Observed live: the
      // pick settled "Matched Abdul Rashid", and the share that followed it
      // said nobody was selected.
      if (!effectiveSelectedShareRecipients.length) {
        return {
          status: "blocked",
          summary:
            "Nobody is selected yet. Pick who you want to share with, then say share again.",
        };
      }
      if (effectiveSetupNeededSelectedRecipients.length) {
        // Name them. The person picked this contact by name a moment ago, so
        // the name is already theirs and already spoken; "someone you picked"
        // leaves them guessing which of several it means.
        const blockedNames = effectiveSetupNeededSelectedRecipients
          .map((recipient) => recipientLabel(recipient).trim())
          .filter(Boolean);
        return {
          status: "blocked",
          summary: blockedNames.length
            ? `Location receiving is unavailable for ${blockedNames.join(", ")}.`
            : "Location receiving is unavailable for someone you picked.",
        };
      }
      if (shareMessage.length > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH) {
        return {
          status: "blocked",
          summary: "The note on this share is too long.",
        };
      }
      if (locationPermissionBlocksSharing(permission)) {
        return {
          status: "blocked",
          summary: "Sharing needs device Location permission.",
        };
      }
      if (shareDeliveryAttemptRef.current || !shareAttemptIsCurrent() || commandContext?.signal?.aborted) {
        return { status: "blocked", summary: "Sharing was interrupted before it was sent." };
      }
      const shareDeliveryAttempt = Symbol("one-location-share-delivery");
      shareDeliveryAttemptRef.current = shareDeliveryAttempt;
      setShareDeliveryPending(true);
      setShareError(null);
      setBusy("share");
      let successCount = 0;
      let recipientFailureCount = 0;
      let lastRecipientError: unknown = null;
      const revokeCancelledGrant = async (
        grant: OneLocationGrant,
      ): Promise<boolean> => {
        const retryDelaysMs = [0, 250, 750] as const;
        for (const retryDelayMs of retryDelaysMs) {
          if (retryDelayMs) await wait(retryDelayMs);
          try {
            await OneLocationService.revokeGrant({
              vaultOwnerToken,
              grantId: grant.id,
            });
            return true;
          } catch {
            // Continue through the bounded cleanup retries. This cleanup is
            // deliberately independent of the abandoned composer generation.
          }
        }
        toast.error(
          "Cancellation is incomplete. Review the pending share in Active shares.",
        );
        return false;
      };
      try {
        if (pendingPrecisionUpdateRef.current) {
          await pendingPrecisionUpdateRef.current.catch(() => undefined);
        }
        const readiness = await ensureForegroundLocationReady({
          capturePoint: true,
          autoOpenSettings: true,
          isStale: () => !shareAttemptIsCurrent(),
          fastNetworkFallback: true,
          getMaxAgeMs: () => (observedLocationDenialRef.current ? 0 : 45_000),
        });
        if (!readiness.ready || !readiness.point) {
          return {
            status: "blocked",
            summary: "Sharing needs device Location permission.",
          };
        }
        if (!shareAttemptIsCurrent()) {
          return {
            status: "blocked",
            summary: "Sharing was cancelled because the audience changed.",
          };
        }
        const sharePreference: LocationPublishPrecision =
          LocationAccountSettingsResource.peek(auth.userId).settings?.precision ??
          "precise";
        const sharePrecision = resolvePublishPrecision({
          preference: sharePreference,
        });
        const point =
          sharePrecision === "precise"
            ? readiness.point
            : coarsenPoint(readiness.point, sharePrecision);
        // Share with everyone at once rather than one after another. Sharing with
        // N people used to cost 2N round trips end to end, so picking five people
        // was five times slower than picking one for no reason the user could see
        // — each recipient's grant is an independent row and nothing downstream
        // depends on the previous one finishing.
        //
        // Bounded rather than a bare Promise.all: server-side each grant holds a
        // writer-guard connection WHILE its row insert opens a second one, so an
        // unbounded fan-out over a large Circle can exhaust a small connection
        // pool. Four at a time keeps the wall clock near a single round trip and
        // stays well inside the pool.
        const pending = [...effectiveShareReadyTargets];
        const shareOne = async () => {
          for (;;) {
            if (!shareAttemptIsCurrent()) return;
            const target = pending.shift();
            if (!target) return;
            const { recipient } = target;
            let createdGrant: OneLocationGrant | null = null;
            try {
              if (commandContext?.operationId) {
                const envelope = await encryptLocationForRecipient({ point, recipientPublicKeyJwk: recipient.publicKeyJwk!, recipientKeyId: recipient.keyId! });
                envelope.metadata = {
                  ...(envelope.metadata ?? {}),
                  precision: point.precision ?? sharePrecision,
                };
                envelope.publicationContext = "foreground_map_visible";
                if (!shareAttemptIsCurrent()) return;
                createdGrant = (await OneLocationService.createGrantWithEnvelope({
                  vaultOwnerToken, recipientUserId: recipient.userId, recipientKeyId: recipient.keyId!, ...durationPayload,
                  reason: String(commandContext.preparedBinding?.message || "").trim() || undefined, shareKind: "share", sourceCircleId: target.sourceCircleId ?? undefined,
                  clientOperationId: commandContext.operationId, commandOperationId: commandContext.operationId, confirmedAt: commandContext.confirmedAt!, envelope,
                  commandDirectiveId: commandContext.directiveId ?? undefined,
                })).grant;
              } else {
              createdGrant = await OneLocationService.createGrant({
                vaultOwnerToken,
                recipientUserId: recipient.userId,
                recipientKeyId: recipient.keyId,
                ...durationPayload,
                reason: shareMessage.trim() || undefined,
                shareKind: "share",
                sourceCircleId: target.sourceCircleId ?? undefined,
              });
              }
              if (!shareAttemptIsCurrent()) {
                await revokeCancelledGrant(createdGrant);
                return;
              }
              if (!commandContext?.operationId) await publishEnvelopeWithRetry(
                createdGrant,
                recipient,
                "manual",
                point,
                () => !shareAttemptIsCurrent(),
              );
              if (!shareAttemptIsCurrent()) {
                await revokeCancelledGrant(createdGrant);
                return;
              }
              successCount += 1;
            } catch (error) {
              if (createdGrant) {
                await revokeCancelledGrant(createdGrant);
              }
              if (!shareAttemptIsCurrent()) {
                return;
              }
              recipientFailureCount += 1;
              lastRecipientError = error;
            }
          }
        };
        await Promise.all(
          Array.from(
            {
              length: Math.min(ONE_LOCATION_SHARE_CONCURRENCY, pending.length),
            },
            shareOne,
          ),
        );
        if (!shareAttemptIsCurrent()) {
          return {
            status: "blocked",
            summary: "Sharing stopped because the audience changed.",
          };
        }
        if (!successCount && lastRecipientError) {
          throw lastRecipientError;
        }
        trackLocationShareConfirmed({
          route_id: "one_location",
          result: oneLocationEventResult(successCount, recipientFailureCount),
          selected_count: effectiveShareReadySelectedRecipients.length,
          success_count: successCount,
          failure_count: recipientFailureCount,
          duration_bucket: oneLocationDurationBucket(effectiveDurationHours),
          review_required: shareReviewOpen,
        });
        const durationLabel = privateShareDurationLabel(effectiveDurationHours);
        let summary: string;
        if (recipientFailureCount) {
          summary = `Location shared with ${peopleCountLabel(successCount)} for ${durationLabel}. ${recipientFailureCount} ${
            recipientFailureCount === 1 ? "person was" : "people were"
          } no longer ready.`;
          toast.warning(summary);
        } else {
          summary = `Location shared with ${peopleCountLabel(successCount)} for ${durationLabel}.`;
          toast.success(summary);
        }
        resetShareComposer();
        markExplicitLocationActivationAndSync();
        // Signal the redesign hub to close the 2-step share flow and return to
        // the main One Location screen now that sharing finished.
        setShareCompletedTick((value) => value + 1);
        scheduleOneLocationStateRefresh("location_share_created");
        return { status: commandContext?.operationId && recipientFailureCount ? "failed" : "succeeded", summary };
      } catch (error) {
        const failureCount =
          recipientFailureCount ||
          effectiveShareReadySelectedRecipients.length - successCount ||
          1;
        trackLocationShareConfirmed({
          route_id: "one_location",
          result: oneLocationEventResult(successCount, failureCount),
          selected_count: effectiveShareReadySelectedRecipients.length,
          success_count: successCount,
          failure_count: failureCount,
          duration_bucket: oneLocationDurationBucket(effectiveDurationHours),
          review_required: shareReviewOpen,
        });
        const message =
          error instanceof Error ? error.message : "Could not share location.";
        // Keep the failure beside the controls it belongs to. A top toast hid
        // the page title and made the review screen look broken on narrow iOS
        // and Android viewports; this alert remains visible through a retry.
        setShareError(message);
        return { status: "failed", summary: message };
      } finally {
        if (shareDeliveryAttemptRef.current === shareDeliveryAttempt) {
          shareDeliveryAttemptRef.current = null;
          if (shareComposerMountedRef.current) {
            setShareDeliveryPending(false);
          }
        }
        if (shareAttemptIsCurrent()) {
          setBusy((current) => (current === "share" ? null : current));
        }
      }
    },
    [
      ensureForegroundLocationReady,
      auth.userId,
      markExplicitLocationActivationAndSync,
      namedCircleShareContext,
      permission,
      publishEnvelopeWithRetry,
      resolveLocationAudienceBeforeSubmit,
      resetShareComposer,
      scheduleOneLocationStateRefresh,
      selectedDirectRecipientIdsRef,
      shareDurationHours,
      shareMessage,
      shareRecipientPool,
      shareReviewOpen,
      vaultOwnerToken,
    ],
  );

  /**
   * Resolve the local emergency number for a point we ALREADY have.
   *
   * Split out of the SOS screen so it can also run the moment any part of the
   * app learns where the person is (see the warming effect below). Doing the
   * country lookup then, rather than when Save My Soul opens, is what removes
   * the "Finding local number" wait from the one screen that cannot afford it.
   *
   * `seedFromCache` is only honoured when the cached country was confirmed near
   * this very point — the check lives in `isCachedEmergencyInfoUsableAt`, and a
   * distant or origin-less entry deliberately shows the spinner instead.
   */
  const runEmergencyLookup = useCallback(
    async (
      point: PlainLocationPoint,
      options?: { seedFromCache?: boolean },
    ): Promise<void> => {
      if (!vaultOwnerToken) return;
      const emergencyLookupId = sosEmergencyLookupIdRef.current + 1;
      sosEmergencyLookupIdRef.current = emergencyLookupId;

      const cached = readCachedEmergencyInfo();
      if (
        options?.seedFromCache &&
        isCachedEmergencyInfoUsableAt(cached, point)
      ) {
        // Show the known-good local number straight away. The authoritative
        // lookup below still runs and overwrites this if the country differs.
        setSosEmergency({
          countryCode: cached!.countryCode,
          countryName: cached!.countryName,
          number: cached!.number,
        });
        setSosEmergencyStatus("resolved");
      } else {
        setSosEmergency(null);
        setSosEmergencyStatus("resolving");
      }

      // Cap the authoritative lookup: past EMERGENCY_LOOKUP_TIMEOUT_MS we stop
      // waiting and fall back to the last cached local number, so the Call
      // button is never stranded on a spinner during a safety-critical flow.
      let lookupTimer: ReturnType<typeof setTimeout> | null = null;
      const geocodeKey = `${auth.userId ?? ""}:${point.latitude.toFixed(4)},${point.longitude.toFixed(4)}`;
      myLocationGeocodeKeyRef.current = geocodeKey;
      const lookup = OneLocationService.reverseGeocode({
        vaultOwnerToken,
        lat: point.latitude,
        lng: point.longitude,
      });
      const lookupDeadline = new Promise<never>((_, reject) => {
        lookupTimer = setTimeout(
          () => reject(new Error("emergency-lookup-timeout")),
          EMERGENCY_LOOKUP_TIMEOUT_MS,
        );
      });
      try {
        const place = await Promise.race([lookup, lookupDeadline]);
        const resolvedAddress =
          (place?.formattedAddress || place?.name || "").trim() || null;
        if (resolvedAddress) {
          setMyLocationAddress(resolvedAddress);
        }
        if (sosEmergencyLookupIdRef.current !== emergencyLookupId) return;
        const emergency = emergencyInfoForCountryCode(place.countryCode);
        if (!emergency) {
          setSosEmergency(null);
          sosEmergencyOriginRef.current = null;
          setSosEmergencyStatus("unavailable");
          return;
        }
        // Warm the cache WITH the fix that proved it, so the next screen can
        // trust it instantly instead of showing a spinner or, worse, a number
        // from a country the person has since left.
        writeCachedEmergencyInfo(emergency, point);
        sosEmergencyOriginRef.current = point;
        setSosEmergency(emergency);
        setSosEmergencyStatus("resolved");
      } catch {
        if (sosEmergencyLookupIdRef.current !== emergencyLookupId) return;
        // Slow or failed authoritative lookup. A cache entry confirmed near
        // this point is still a correct answer; anything else is not, and the
        // retry state is the honest outcome.
        if (isCachedEmergencyInfoUsableAt(cached, point)) {
          setSosEmergency({
            countryCode: cached!.countryCode,
            countryName: cached!.countryName,
            number: cached!.number,
          });
          sosEmergencyOriginRef.current = point;
          setSosEmergencyStatus("resolved");
        } else {
          setSosEmergency(null);
          sosEmergencyOriginRef.current = null;
          setSosEmergencyStatus("unavailable");
        }
      } finally {
        if (lookupTimer) clearTimeout(lookupTimer);
      }
    },
    [auth.userId, vaultOwnerToken],
  );

  /**
   * Single entry point for "what is the emergency number here", de-duplicated.
   *
   * Save My Soul and the background warmer both react to the same fix within a
   * tick. Without this they would spend two geocodes on one question and let
   * arrival order decide the answer — on the one screen where a wrong number is
   * the worst possible outcome. A request for an area already being looked up
   * joins the existing answer instead.
   */
  const resolveEmergencyInfoForPoint = useCallback(
    (
      point: PlainLocationPoint,
      options?: { seedFromCache?: boolean },
    ): Promise<void> => {
      if (!vaultOwnerToken) {
        setSosEmergencyStatus((current) =>
          current === "resolved" ? current : "unavailable",
        );
        return Promise.resolve();
      }
      const inFlight = sosEmergencyInFlightRef.current;
      if (inFlight && isWithinEmergencyTrustRadius(inFlight.point, point)) {
        return inFlight.promise;
      }
      const promise = runEmergencyLookup(point, options);
      const entry = { point, promise };
      sosEmergencyInFlightRef.current = entry;
      void promise.finally(() => {
        if (sosEmergencyInFlightRef.current === entry) {
          sosEmergencyInFlightRef.current = null;
        }
      });
      return promise;
    },
    [runEmergencyLookup, vaultOwnerToken],
  );

  const resolveSosLocation = useCallback((options?: {
    allowPermissionPrompt?: boolean;
    sending?: boolean;
  }) => {
    const ownerId = auth.userId;
    const sending = options?.sending === true;
    const allowPermissionPrompt = options?.allowPermissionPrompt !== false;
    const isStale = () => sosOwnerRef.current !== ownerId;
    const inFlight = sosLocationResolutionRef.current;
    // An explicit send must not inherit a passive warm-up or a different owner.
    if (
      inFlight && inFlight.ownerId === ownerId &&
      inFlight.sending === sending &&
      (!allowPermissionPrompt || inFlight.allowPermissionPrompt)
    ) {
      return inFlight.promise;
    }

    const resolution = (async (): Promise<SosLocationResolution> => {
      try {
        const result = await ensureForegroundLocationReady({
          capturePoint: allowPermissionPrompt,
          requirePoint: true,
          requireMeasurement: true,
          fastNetworkFallback: true,
          ...(sending && ownerId
            ? {
                // A prepared fix may arrive during the permission check.
                getMaxAgeMs: () => LocationBus.getRecentMeasuredFix(ownerId, SMS_MEASURED_FIX_MAX_AGE_MS)
                  ? SMS_MEASURED_FIX_MAX_AGE_MS : 0,
              }
            : {}),
          allowPermissionPrompt: options?.allowPermissionPrompt,
          isStale,
          autoOpenSettings: false,
          // This runs when Save my Soul is merely OPENED. Nobody has asked for
          // anything yet, so a failure here has nothing to tell them — and on
          // a promptable browser a toast plus a settings pane for opening a
          // panel is how "it keeps asking me again" happens.
          announce: false,
        });
        if (isStale()) return { point: null };
        if (!result.ready || !result.point) {
          const fallbackOwnerId =
            sending &&
            ownerId &&
            result.failure === "no-fix" &&
            !readOneLocationControlState(ownerId).paused
              ? ownerId
              : null;
          const recentSos = fallbackOwnerId ? OneLocationService.getRecentSosPosition(fallbackOwnerId) : null;
          const sessionMeasured =
            !recentSos && fallbackOwnerId && typeof LocationBus.getRecentMeasuredFix === "function"
              ? LocationBus.getRecentMeasuredFix(fallbackOwnerId, 5 * 60_000)
              : null;
          const lastKnown: PlainLocationPoint | null =
            recentSos ??
            (sessionMeasured
              ? {
                  latitude: sessionMeasured.latitude,
                  longitude: sessionMeasured.longitude,
                  accuracyM: sessionMeasured.accuracyM ?? null,
                  capturedAt: sessionMeasured.capturedAt,
                  sourcePlatform: sessionMeasured.sourcePlatform ?? "web",
                }
              : null);
          if (lastKnown) return { point: lastKnown, lastKnown: true };
          setSosEmergencyStatus((current) =>
            // A number already confirmed nearby stays on screen: losing the
            // fix does not make the local emergency number wrong.
            current === "resolved" ? current : "unavailable",
          );
          return { point: null, failure: result.failure };
        }
        // The point remains in foreground-only workspace memory. Merely opening
        // Save My Soul never publishes or durably persists these coordinates.
        setMyLocationPoint(result.point);
        if (!vaultOwnerToken) {
          setSosEmergencyStatus((current) =>
            current === "resolved" ? current : "unavailable",
          );
          return { point: result.point };
        }
        // Country lookup continues independently so a slow Maps response never
        // delays the actual Save My Soul SMS after the user completes the hold.
        void resolveEmergencyInfoForPoint(result.point, {
          seedFromCache: true,
        });
        return { point: result.point };
      } catch {
        if (!isStale()) {
          setSosEmergencyStatus((current) =>
            current === "resolved" ? current : "unavailable",
          );
        }
        return { point: null };
      }
    })();

    const entry = { ownerId, sending, allowPermissionPrompt, promise: resolution };
    sosLocationResolutionRef.current = entry;
    void resolution.then(
      () => {
        if (sosLocationResolutionRef.current === entry) {
          sosLocationResolutionRef.current = null;
        }
      },
      () => {
        if (sosLocationResolutionRef.current === entry) {
          sosLocationResolutionRef.current = null;
        }
      },
    );
    return resolution;
  }, [
    auth.userId,
    ensureForegroundLocationReady,
    resolveEmergencyInfoForPoint,
    setMyLocationPoint,
    vaultOwnerToken,
  ]);

  // The local emergency number is looked up only when someone actually taps
  // "Find local number" (resolveSosLocation, wired to onResolveEmergencyNumber
  // below) or triggers Save My Soul. It used to also warm silently off any fix
  // the app already had, which made the control read as permanently loading
  // before anyone pressed it — the lookup must stay a deliberate, on-click act.

  /**
   * Records that the emergency alert fired, on every path it can leave by.
   *
   * Counts only: never the note, the coordinates, or who was contacted. The
   * number that matters is `reached_count` — an alert that reached nobody is
   * the most serious failure this product has, and it is exactly the case that
   * previously produced no telemetry because the emit sat on the success path.
   *
   * The three counts reconcile: `selected` is everyone the person chose, and
   * `unreachable` covers both those filtered out as not-ready and those whose
   * device was not alerted, so `reached + unreachable === selected`.
   */
  const trackSosTriggered = useCallback(
    ({
      selectedCount,
      reachedCount,
      unreachableCount,
      emailedCount = 0,
      dispatchMs,
      note,
    }: {
      selectedCount: number;
      reachedCount: number;
      unreachableCount: number;
      emailedCount?: number;
      dispatchMs: number;
      note?: string | null;
    }) => {
      trackEvent("one_location_sos_triggered", {
        route_id: "one_location",
        // "error", not "expected_error": reaching nobody is a genuine failure
        // of the alert, never a normal outcome.
        // Success if the alert landed on either channel.
        result: reachedCount > 0 || emailedCount > 0 ? "success" : "error",
        selected_count: selectedCount,
        reached_count: reachedCount,
        unreachable_count: unreachableCount,
        emailed_count: emailedCount,
        duration_ms_bucket: toDurationBucket(dispatchMs),
        has_note: Boolean(note && note.trim()),
      });
    },
    [],
  );

  const prepareSosSend = useCallback((signal: AbortSignal) => {
    const owner = auth.userId;
    if (!owner || !vaultOwnerToken || LocationBus.getRecentMeasuredFix(owner, SMS_HOLD_FIX_MAX_AGE_MS)) return;
    const generation = LocationBus.getAccountGeneration();
    const canPrepare = () =>
      !signal.aborted &&
      sosOwnerRef.current === owner &&
      LocationBus.getAccountGeneration() === generation &&
      appInteractionCoordinator.getLifecycleSnapshot().state === "active" &&
      !readOneLocationControlState(owner).paused;
    if (!canPrepare()) return;

    // The hold can warm the existing device capture. The confirmation path
    // still checks permission, the measured fix and the authoritative Circle.
    // On Safari/iOS WebKit, `permissions.query` cannot inspect geolocation and
    // returns `"prompt"` even after the user already granted access; allow the
    // warm-up when we have a remembered grant for this account so the hold still
    // hides GPS acquisition latency without triggering a surprise prompt.
    void OneLocationService.getPermissionState().then((currentPermission) => {
      const canWarm =
        currentPermission.state === "granted" ||
        (currentPermission.state === "prompt" && Boolean(readLocationGrant(owner)));
      if (!canPrepare() || !canWarm || locationBlockReason(currentPermission)) return;
      return LocationBus.ensure({
        maxAgeMs: SMS_HOLD_FIX_MAX_AGE_MS,
        requireMeasurement: true,
        fastNetworkFallback: true,
      });
    }).catch(() => undefined);
  }, [auth.userId, vaultOwnerToken]);

  const handleTriggerSos = useCallback(
    async (note?: string | null) => {
      // Synchronous incident + operation guards survive React render delays.
      // A live SOS the server holds (armed by voice or another device) blocks
      // a second batch just like this device's own record does.
      if (sosIncidentRef.current || activeSosGrantsRef.current.length || !auth.userId) return;
      if (!vaultOwnerToken) return;
      let totalSelected = smsContactUserIds.length;
      const owner = auth.userId;
      const sessionGeneration = LocationBus.getAccountGeneration();
      const isStale = () => sosOwnerRef.current !== owner ||
        LocationBus.getAccountGeneration() !== sessionGeneration;
      const operation = sosOperations.current.begin(owner);
      if (!operation) return;
      const sendIntent = createSosSendIntent();
      const dispatchStartedAt = performance.now();
      const dispatchElapsed = () => performance.now() - dispatchStartedAt;
      setSosDispatch({ owner, status: "sending" });
      setBusy("sos");
      try {
        ++smsRosterRevision.current;
        // Refresh the exact roster and its verified identities at send time.
        // A cached directory page is neither membership nor readiness authority.
        const [roster, location] = await Promise.all([
          OneLocationService.getSmsRecipientRoster(vaultOwnerToken),
          resolveSosLocation({ sending: true }),
        ]);
        const { point, failure, lastKnown } = location;
        if (isStale()) return;
        if (!sendIntent.isCurrent()) throw new Error(SOS_SEND_EXPIRED_MESSAGE);
        totalSelected = roster.smsContactUserIds.length;
        setSmsSystemCircleMemberIds(roster.smsContactUserIds);
        setSmsRosterRecipients(roster.recipients);
        const readyRecipients = roster.recipients.filter(isSosShareReadyRecipient);
        if (!readyRecipients.length) {
          trackSosTriggered({ selectedCount: totalSelected, reachedCount: 0,
            unreachableCount: totalSelected, dispatchMs: dispatchElapsed(), note });
          setSosDispatch({ owner, status: "failed" });
          toast.error(sosRecipientReadinessMessage(roster.recipients));
          return;
        }
        if (!point) {
          trackSosTriggered({
            selectedCount: totalSelected,
            reachedCount: 0,
            unreachableCount: totalSelected,
            dispatchMs: dispatchElapsed(),
            note,
          });
          setSosDispatch({ owner, status: "failed" });
          const isPermissionBlock = failure === "denied" || failure === "blocked";
          toast.error(
            isPermissionBlock
              ? "Location access is blocked. Check your device or browser settings and try again. Alert not sent."
              : "Couldn't get a recent location. Try again. Alert not sent.",
            isPermissionBlock ? { id: "one-location-permission" } : undefined,
          );
          return;
        }
        const incident = await runSosPanic({
          vaultOwnerToken,
          ownerUserId: owner,
          recipients: readyRecipients,
          point,
          note,
          isStale,
          sendIntent,
          prepareEnvelope: async (recipient, pt) => {
            const precisePoint = coarsenPoint(pt, "precise", { sos: true });
            const envelope = await encryptLocationForRecipient({
              point: precisePoint,
              recipientPublicKeyJwk: recipient.publicKeyJwk,
              recipientKeyId: recipient.keyId,
            });
            envelope.metadata = {
              ...(envelope.metadata ?? {}),
              precision: "precise",
            };
            envelope.publicationContext = "foreground_map_visible";
            return envelope;
          },
          publish: (grant, recipient, pt) =>
            publishEnvelopeWithRetry(grant, recipient, "manual", pt,
              isStale, sendIntent.isCurrent),
        }).catch((error: unknown) => {
          // The common executor retains its error contract for voice/legacy
          // callers. This screen can show the full per-contact partial result
          // and still run the authorized email fallback for created grants.
          if (error instanceof SosPanicError && error.partialIncident) {
            return {
              ...error.partialIncident,
              createdGrantIds: error.createdGrantIds,
              delivery: error.delivery,
            };
          }
          throw error;
        });
        if (isStale()) return;
        setSosIncident(incident);
        const sentNames = incident.delivery
          .filter((outcome) => !outcome.failed)
          .map((outcome) => outcome.displayName)
          .filter(Boolean);
        setSosSentRecipientNames(sentNames);
        const skipped = totalSelected - readyRecipients.length;
        // Report per-contact outcomes so missing alerts are visible.
        const unreachable = incident.delivery
          .filter((outcome) => outcome.alerted === false)
          .map((outcome) => outcome.displayName);
        const reached = incident.delivery.filter((outcome) => outcome.alerted === true).length;
        const shared = incident.delivery.filter((outcome) => !outcome.failed).length;
        const primaryDispatchMs = dispatchElapsed();
        setSosDispatch({
          owner,
          incidentStartedAt: incident.startedAt,
          status: shared > 0 || reached > 0 ? "sent" : "sending",
        });

        // Publication is complete; release Stop before awaiting backup delivery.
        if (sosOperations.current.finish(owner, operation)) {
          setBusy((current) => current === "sos" ? null : current);
        }
        if (shared > 0) {
          toast.success(sosAlertSentMessage(sentNames, { lastKnown }));
        }

        // Await the independent backup outcome for telemetry; Stop stays available.
        // Expiry prevents a late fallback; it cannot erase a primary delivery
        // that was already accepted before this callback resumed.
        const mail = sendIntent.isCurrent() ? await OneLocationService.sendSosEmails({
          vaultOwnerToken,
          grantIds: incident.createdGrantIds,
          latitude: point.latitude,
          longitude: point.longitude,
          accuracyM: point.accuracyM ?? null,
          // Preserve capture time so fallback notifications disclose stale positions.
          capturedAt: point.capturedAt,
          note,
          emergencyNumber: sosEmergency?.number ?? null,
          isEffectCurrent: () => !isStale() && sendIntent.isCurrent() &&
            sosIncidentRef.current?.startedAt === incident.startedAt,
        }) : { emailed: 0, attempted: 0, configured: false, withoutEmail: [] };
        if (isStale()) return;

        // Telemetry includes publication and backup outcomes.
        trackSosTriggered({
          selectedCount: totalSelected,
          reachedCount: reached,
          unreachableCount: unreachable.length + skipped,
          emailedCount: mail.emailed,
          dispatchMs: shared > 0 || reached > 0 ? primaryDispatchMs : dispatchElapsed(),
          note,
        });

        // A late completion must not announce success for an incident
        // the sender has since stopped or replaced.
        if ((sosIncidentRef.current as SosIncident | null)?.startedAt !== incident.startedAt) return;

        const anyDelivered = shared > 0 || reached > 0 || mail.emailed > 0;
        setSosDispatch({
          owner,
          incidentStartedAt: incident.startedAt,
          status: anyDelivered ? "sent" : "unconfirmed",
        });
        if (!anyDelivered) {
          toast.error("Delivery could not be confirmed. Call for help directly.");
        } else if (shared === 0 && mail.emailed > 0) {
          toast.success(sosAlertSentMessage(
            incident.delivery
              .map((outcome) => outcome.displayName)
              .filter((name) => name && !mail.withoutEmail.includes(name)),
          ));
        }
        void refresh().catch(() => null);
      } catch (error) {
        if (isStale()) return;
        // Keep partial grants stoppable even when local storage failed.
        if (error instanceof SosPanicError && error.partialIncident) {
          setSosIncident(error.partialIncident);
          setSosSentRecipientNames(
            error.delivery
              .filter((outcome) => !outcome.failed)
              .map((outcome) => outcome.displayName)
              .filter(Boolean),
          );
        }
        // Report unknown delivery as failure; never invent confirmation.
        trackSosTriggered({
          selectedCount: totalSelected,
          reachedCount: 0,
          unreachableCount: totalSelected,
          dispatchMs: dispatchElapsed(),
          note,
        });
        setSosDispatch((current) => current?.owner === owner && current.status === "sent"
          ? current : { owner, status: "failed" });
        toast.error(
          error instanceof Error ? error.message : "Could not send SMS alert.",
        );
      } finally {
        if (sosOperations.current.finish(owner, operation) && sosOwnerRef.current === owner) setBusy((current) => current === "sos" ? null : current);
      }
    },
    [
      auth.userId,
      publishEnvelopeWithRetry,
      resolveSosLocation,
      setSosIncident,
      smsContactUserIds,
      refresh,
      trackSosTriggered,
      // The local emergency number is read at send time so the email can tell
      // the recipient which number to dial where the sender is.
      sosEmergency?.number,
      vaultOwnerToken,
    ],
  );

  const handleTriggerSosWithoutLocation = useCallback(
    async (note?: string | null) => {
      if (
        sosIncidentRef.current ||
        activeSosGrantsRef.current.length ||
        !auth.userId ||
        !vaultOwnerToken
      ) {
        return;
      }
      let totalSelected = smsContactUserIds.length;
      const owner = auth.userId;
      const sessionGeneration = LocationBus.getAccountGeneration();
      const isStale = () =>
        sosOwnerRef.current !== owner ||
        LocationBus.getAccountGeneration() !== sessionGeneration;
      const operation = sosOperations.current.begin(owner);
      if (!operation) return;
      const sendIntent = createSosSendIntent();
      const dispatchStartedAt = performance.now();
      const dispatchElapsed = () => performance.now() - dispatchStartedAt;
      setSosDispatch({ owner, status: "sending" });
      setBusy("sos");
      try {
        ++smsRosterRevision.current;
        const roster = await OneLocationService.getSmsRecipientRoster(
          vaultOwnerToken,
        );
        if (isStale()) return;
        if (!sendIntent.isCurrent()) throw new Error(SOS_SEND_EXPIRED_MESSAGE);
        totalSelected = roster.smsContactUserIds.length;
        setSmsSystemCircleMemberIds(roster.smsContactUserIds);
        setSmsRosterRecipients(roster.recipients);
        const readyRecipients = roster.recipients.filter(
          isSosShareReadyRecipient,
        );
        if (!readyRecipients.length) {
          trackSosTriggered({
            selectedCount: totalSelected,
            reachedCount: 0,
            unreachableCount: totalSelected,
            dispatchMs: dispatchElapsed(),
            note,
          });
          setSosDispatch({ owner, status: "failed" });
          toast.error(sosRecipientReadinessMessage(roster.recipients));
          return;
        }
        const incident = await runSosPanicWithoutLocation({
          vaultOwnerToken,
          ownerUserId: owner,
          recipients: readyRecipients,
          note,
          isStale,
          sendIntent,
        }).catch((error: unknown) => {
          if (error instanceof SosPanicError && error.partialIncident) {
            return {
              ...error.partialIncident,
              createdGrantIds: error.createdGrantIds,
              delivery: error.delivery,
            };
          }
          throw error;
        });
        if (isStale()) return;
        setSosIncident(incident);
        const sentNames = incident.delivery
          .filter((outcome) => !outcome.failed)
          .map((outcome) => outcome.displayName)
          .filter(Boolean);
        setSosSentRecipientNames(sentNames);
        const reached = incident.delivery.filter(
          (outcome) => outcome.alerted === true,
        ).length;
        const shared = incident.delivery.filter(
          (outcome) => !outcome.failed,
        ).length;
        setSosDispatch({
          owner,
          incidentStartedAt: incident.startedAt,
          status: shared > 0 || reached > 0 ? "sent" : "sending",
        });
        if (sosOperations.current.finish(owner, operation)) {
          setBusy((current) => (current === "sos" ? null : current));
        }
        if (shared > 0) {
          toast.success(sosAlertSentMessage(sentNames));
        }
        const mail = sendIntent.isCurrent()
          ? await OneLocationService.sendSosEmails({
              vaultOwnerToken,
              grantIds: incident.createdGrantIds,
              withoutLocation: true,
              note,
              emergencyNumber: sosEmergency?.number ?? null,
              isEffectCurrent: () =>
                !isStale() &&
                sendIntent.isCurrent() &&
                sosIncidentRef.current?.startedAt === incident.startedAt,
            })
          : { emailed: 0, attempted: 0, configured: false, withoutEmail: [] };
        if (isStale()) return;
        trackSosTriggered({
          selectedCount: totalSelected,
          reachedCount: reached,
          unreachableCount: Math.max(0, totalSelected - reached),
          emailedCount: mail.emailed,
          dispatchMs: dispatchElapsed(),
          note,
        });
        if (
          (sosIncidentRef.current as SosIncident | null)?.startedAt !==
          incident.startedAt
        ) {
          return;
        }
        const anyDelivered = shared > 0 || reached > 0 || mail.emailed > 0;
        setSosDispatch({
          owner,
          incidentStartedAt: incident.startedAt,
          status: anyDelivered ? "sent" : "unconfirmed",
        });
        if (shared === 0 && mail.emailed > 0) {
          toast.success(sosAlertSentMessage(
            incident.delivery
              .map((outcome) => outcome.displayName)
              .filter((name) => name && !mail.withoutEmail.includes(name)),
          ));
        }
        void refresh().catch(() => null);
      } catch (error) {
        if (isStale()) return;
        if (error instanceof SosPanicError && error.partialIncident) {
          setSosIncident(error.partialIncident);
          setSosSentRecipientNames(
            error.delivery
              .filter((outcome) => !outcome.failed)
              .map((outcome) => outcome.displayName)
              .filter(Boolean),
          );
        }
        setSosDispatch((current) =>
          current?.owner === owner && current.status === "sent"
            ? current
            : { owner, status: "failed" },
        );
        toast.error(
          error instanceof Error ? error.message : "Could not send SMS alert.",
        );
      } finally {
        if (
          sosOperations.current.finish(owner, operation) &&
          sosOwnerRef.current === owner
        ) {
          setBusy((current) => (current === "sos" ? null : current));
        }
      }
    },
    [
      auth.userId,
      refresh,
      setSosIncident,
      smsContactUserIds.length,
      sosEmergency?.number,
      trackSosTriggered,
      vaultOwnerToken,
    ],
  );

  const handleAddSmsContact = useCallback(
    async (recipientUserId: string, commandOperationId?: string) => {
      if (!auth.userId || !vaultOwnerToken || busy) return false;
      const owner = auth.userId;
      const operation = smsOperations.current.begin(owner);
      if (!operation) return false;
      ++smsRosterRevision.current;
      const busyKey = `sms-contact:${recipientUserId}` as const;
      setBusy(busyKey);
      try {
        const smsContactUserIds = await OneLocationService.addSmsContact({
          vaultOwnerToken,
          recipientUserId,
          commandOperationId,
        });
        if (!smsContactUserIds.includes(recipientUserId)) throw new Error("The emergency contact was not added.");
        if (sosOwnerRef.current !== auth.userId) return false;
        setSmsSystemCircleMemberIds(smsContactUserIds);
        setSmsRosterLoading(false);
        if (
          !OneLocationStateResource.replaceSmsContactUserIds(
            auth.userId,
            smsContactUserIds,
          )
        ) {
          void refresh().catch(() => null);
        }
        toast.success("SMS contact added.");
        return true;
      } catch (error) {
        if (sosOwnerRef.current !== owner) return false;
        toast.error(
          error instanceof Error ? error.message : "Could not add SMS contact.",
        );
        return false;
      } finally {
        if (smsOperations.current.finish(owner, operation) && sosOwnerRef.current === owner) {
          setBusy((current) => current === busyKey ? null : current);
        }
      }
    },
    [auth.userId, busy, refresh, vaultOwnerToken],
  );

  /**
   * Add some or all of a Circle's SMS-ready members in one pass.
   *
   * `memberUserIds` is the picker's hand-picked subset; omitting it keeps the
   * original whole-Circle behaviour for any caller that still wants it (voice
   * actions, deep links). Either way the roster is re-resolved here rather than
   * trusted from the client, so a stale picker cannot smuggle in someone who
   * has since left the Circle or lost phone verification.
   */
  const handleAddSmsCircle = useCallback(
    async (circleId: string, memberUserIds?: readonly string[]) => {
      if (!auth.userId || !vaultOwnerToken || busy) return;
      const owner = auth.userId;
      const operation = smsOperations.current.begin(owner);
      if (!operation) return;
      ++smsRosterRevision.current;
      const busyKey = `sms-circle:${circleId}` as const;
      setBusy(busyKey);
      try {
        const circle = await OneLocationService.getCircle({
          vaultOwnerToken,
          circleId,
        });
        if (sosOwnerRef.current !== owner) return;
        const selection = resolveCircleRecipientSelection({
          circle,
          currentUserId: auth.userId,
        });
        const alreadySelected = new Set(smsContactUserIds);
        const requested = memberUserIds ? new Set(memberUserIds) : null;
        const targets = selection.ready.filter(
          (target) =>
            !alreadySelected.has(target.recipient.userId) &&
            (!requested || requested.has(target.recipient.userId)),
        );
        if (!targets.length) {
          toast.message(
            !selection.ready.length
              ? `${selection.circle.name} has no members ready for SMS yet.`
              : requested
                ? "Those people are already in your SMS contacts."
                : `${selection.circle.name} is already in your SMS contacts.`,
          );
          return;
        }

        const results = await Promise.allSettled(
          targets.map((target) =>
            OneLocationService.addSmsContact({
              vaultOwnerToken,
              recipientUserId: target.recipient.userId,
            }),
          ),
        );
        const addedUserIds = targets
          .filter((target, index) => {
            const result = results[index];
            return result?.status === "fulfilled" && result.value.includes(target.recipient.userId);
          })
          .map((target) => target.recipient.userId);
        const failedCount = targets.length - addedUserIds.length;

        const roster = await OneLocationService.getSmsContacts(vaultOwnerToken);
        if (sosOwnerRef.current !== owner) return;
        setSmsSystemCircleMemberIds(roster);
        setSmsRosterLoading(false);
        OneLocationStateResource.replaceSmsContactUserIds(owner, roster);
        await refresh({ background: true });
        if (sosOwnerRef.current !== owner) return;

        const unavailableCount = selection.excluded.filter(
          (item) => item.reason !== "self",
        ).length;
        if (failedCount) {
          toast.error(
            `Added ${addedUserIds.length} of ${targets.length} Circle members. ${failedCount} could not be added.`,
          );
        } else {
          toast.success(
            `Added ${peopleCountLabel(addedUserIds.length)} from ${selection.circle.name}${
              unavailableCount
                ? `; ${unavailableCount} not ready and left out`
                : ""
            }.`,
          );
        }
      } catch (error) {
        if (sosOwnerRef.current !== owner) return;
        toast.error(
          oneLocationErrorMessage(
            error,
            "Could not add this Circle to SMS contacts.",
          ),
        );
      } finally {
        if (smsOperations.current.finish(owner, operation) && sosOwnerRef.current === owner) {
          setBusy((current) => current === busyKey ? null : current);
        }
      }
    },
    [auth.userId, busy, refresh, smsContactUserIds, vaultOwnerToken],
  );

  const handleRemoveSmsContact = useCallback(
    async (recipientUserId: string, commandOperationId?: string) => {
      if (!auth.userId || !vaultOwnerToken || busy) return false;
      const owner = auth.userId;
      const operation = smsOperations.current.begin(owner);
      if (!operation) return false;
      ++smsRosterRevision.current;
      const busyKey = `sms-contact:${recipientUserId}` as const;
      setBusy(busyKey);
      try {
        const smsContactUserIds = await OneLocationService.removeSmsContact({
          vaultOwnerToken,
          recipientUserId,
          commandOperationId,
        });
        if (smsContactUserIds.includes(recipientUserId)) throw new Error("The emergency contact is still on your SMS list.");
        if (sosOwnerRef.current !== auth.userId) return false;
        setSmsSystemCircleMemberIds(smsContactUserIds);
        setSmsRosterLoading(false);
        if (
          !OneLocationStateResource.replaceSmsContactUserIds(
            auth.userId,
            smsContactUserIds,
          )
        ) {
          void refresh().catch(() => null);
        }
        toast.success("SMS contact removed.");
        return true;
      } catch (error) {
        if (sosOwnerRef.current !== owner) return false;
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not remove SMS contact.",
        );
        return false;
      } finally {
        if (smsOperations.current.finish(owner, operation) && sosOwnerRef.current === owner) {
          setBusy((current) => current === busyKey ? null : current);
        }
      }
    },
    [auth.userId, busy, refresh, vaultOwnerToken],
  );

  const handlePublish = useCallback(
    async (grant: OneLocationGrant) => {
      const recipient = recipientForGrant(grant);
      if (!recipient) {
        toast.error("Location receiving is unavailable. This share could not start.");
        return;
      }
      setBusy("publish");
      try {
        if (pendingPrecisionUpdateRef.current) {
          await pendingPrecisionUpdateRef.current.catch(() => undefined);
        }
        const readiness = await ensureForegroundLocationReady({
          capturePoint: true,
          autoOpenSettings: true,
          // Prints its own message below.
          announce: false,
        });
        if (!readiness.ready || !readiness.point) {
          return;
        }
        await publishEnvelopeWithRetry(
          grant,
          recipient,
          "manual",
          readiness.point,
        );
        void refresh().catch(() => null);
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not publish update.",
        );
      } finally {
        setBusy(null);
      }
    },
    [
      ensureForegroundLocationReady,
      publishEnvelopeWithRetry,
      recipientForGrant,
      refresh,
    ],
  );

  const viewGrantEnvelope = useCallback(
    async (
      grant: OneLocationGrant,
      options?: { silent?: boolean; trigger?: OneLocationForegroundTrigger },
    ): Promise<OneLocationViewOutcome> => {
      if (!auth.userId || !vaultOwnerToken) return "skipped";
      const activeUserId = auth.userId;
      const silent = Boolean(options?.silent);
      const trigger =
        options?.trigger ?? (silent ? "foreground_interval" : "manual");
      if (!silent) setBusy("view");
      try {
        const result = await runOneLocationForegroundAttempt({
          operation: "view",
          trigger,
          task: async (): Promise<
            | { kind: "not_modified" }
            | { kind: "awaiting" }
            | { kind: "point"; point: PlainLocationPoint; envelopeId: string | null }
          > => {
            const cachedEtag = etagByGrantRef.current.get(grant.id);
            const cachedEnvelopeId = lastEnvelopeIdByGrantRef.current.get(grant.id);
            const response = await OneLocationService.viewEnvelope({
              vaultOwnerToken,
              grantId: grant.id,
              ...(cachedEtag ? { ifNoneMatch: cachedEtag } : {}),
              ...(cachedEnvelopeId ? { lastEnvelopeId: cachedEnvelopeId } : {}),
            });
            if (response.etag) {
              etagByGrantRef.current.set(grant.id, response.etag);
            }
            if (response.status === "not_modified") {
              return { kind: "not_modified" };
            }
            // Live share, no point published yet. The backend reports this as a
            // success (see `allow_empty` in OneLocationService.viewEnvelope), so
            // there is nothing to decrypt and nothing has gone wrong.
            if (!response.envelope) return { kind: "awaiting" };
            const envelopeId =
              typeof response.envelope.id === "string" && response.envelope.id
                ? response.envelope.id
                : null;
            try {
              const decrypted = await decryptLocationEnvelope({
                userId: activeUserId,
                envelope: response.envelope,
              });
              return { kind: "point", point: decrypted, envelopeId };
            } catch (decryptError) {
              // Brand-new device (or not-yet-synced): pull the vault-synced key
              // shared across the user's devices and retry once before giving up.
              if (
                decryptError instanceof Error &&
                decryptError.message === RECIPIENT_KEY_UNAVAILABLE_MESSAGE &&
                vaultKey &&
                state?.myRecipientKey?.encryptedPrivateKeyJwk
              ) {
                await ensureVaultSyncedRecipientKey({
                  userId: activeUserId,
                  vaultKey,
                  remoteBackup: state.myRecipientKey,
                }).catch(() => {});
                const decrypted = await decryptLocationEnvelope({
                  userId: activeUserId,
                  envelope: response.envelope,
                });
                return { kind: "point", point: decrypted, envelopeId };
              }
              throw decryptError;
            }
          },
        });
        if (result.kind === "not_modified") {
          return "published";
        }
        if (result.kind === "awaiting") {
          // Live share, first point not published yet. This is a success, not a
          // failure: hold the calm waiting copy and let the caller drop this
          // grant to the slow cadence until the owner actually publishes.
          setGrantViewErrors((current) => {
            const waiting = awaitingFirstPublishMessage();
            return current[grant.id]?.message === waiting
              ? current
              : {
                  ...current,
                  [grant.id]: { message: waiting, tone: "waiting" },
                };
          });
          if (!silent) toast.message(awaitingFirstPublishMessage());
          return "awaiting";
        }
        if (result.envelopeId) {
          lastEnvelopeIdByGrantRef.current.set(grant.id, result.envelopeId);
        }
        const point = result.point;
        // A stationary owner republishes the same point every heartbeat, so most
        // ticks decrypt to something identical to what is already on screen.
        // Writing it anyway would allocate a new workspace object and re-render
        // this whole surface every few seconds for no visible change.
        setDecryptedPoints((current) =>
          samePlainLocationPoint(current[grant.id], point)
            ? current
            : { ...current, [grant.id]: point },
        );
        // Recovered — clear any prior "ask them to share again" state.
        setGrantViewErrors((current) => {
          if (!(grant.id in current)) return current;
          const next = { ...current };
          delete next[grant.id];
          return next;
        });
        // The receiving half of activation. Fire at most once per (user, grant)
        // per session so 5-second live polling never spams analytics or burns
        // through the daily product_activity budget.
        const viewedKey = `${activeUserId}:${grant.id}`;
        if (!trackedViewedGrantsRef.current.has(viewedKey)) {
          trackedViewedGrantsRef.current.add(viewedKey);
          trackLocationShareReceived();
        }
        return "published";
      } catch (error) {
        const keyUnavailable =
          error instanceof Error &&
          error.message === RECIPIENT_KEY_UNAVAILABLE_MESSAGE;
        // Legacy shape of the same "not ready yet" state: a backend that predates
        // `allow_empty` answers 404 LOCATION_ENVELOPE_MISSING instead of a 200
        // with a null envelope. This branch must stay for as long as a client
        // can reach an older backend — including the window during a rollout
        // where the webapp ships ahead of the Python service.
        const envelopeMissing =
          !keyUnavailable &&
          (apiErrorCode(error) === "LOCATION_ENVELOPE_MISSING" ||
            (error instanceof Error &&
              /has not published an encrypted location envelope/i.test(
                error.message,
              )));
        if (keyUnavailable) {
          // The recipient's device key rotated / was lost, so this envelope was
          // encrypted for a key we no longer hold. Self-heal: re-register our
          // current (now durable) key so future shares work, and surface an
          // actionable inline state prompting the owner to share again — instead
          // of a raw crypto error toast (manual) or a silent console.warn.
          if (!shouldSkipReviewerBackgroundWritesForAutomation()) void bootstrapCurrentUserLocationRecipientKey({
            userId: activeUserId,
            vaultOwnerToken,
            vaultKey: vaultKey ?? undefined,
          }).catch((bootstrapError) => {
            console.warn(
              "[OneLocationAgent] Recipient key re-registration failed:",
              bootstrapError,
            );
          });
          setGrantViewErrors((current) => ({
            ...current,
            [grant.id]: {
              message: `Couldn't open ${receivedGrantOwnerLabel(
                grant,
              )}'s live location — the secure key changed. Ask them to share again.`,
              tone: "blocked",
            },
          }));
          return "error";
        }
        if (envelopeMissing) {
          // Calm, reassuring "waiting for their first update" state. The share
          // is genuinely active; the point simply hasn't arrived yet and will
          // appear automatically on the next poll once the owner publishes.
          const waitingMessage = awaitingFirstPublishMessage();
          setGrantViewErrors((current) =>
            current[grant.id]?.message === waitingMessage
              ? current
              : {
                  ...current,
                  [grant.id]: { message: waitingMessage, tone: "waiting" },
                },
          );
          // Only nudge with a gentle (non-error) toast on an explicit tap, and
          // never on the background poll, so the page stays quiet while waiting.
          if (!silent) {
            toast.message(waitingMessage);
          }
          return "awaiting";
        }
        const genericMessage =
          error instanceof Error && error.message
            ? error.message
            : "Could not view this private location update.";
        if (!silent) {
          toast.error(genericMessage);
          // The person tapped View and it failed. A toast disappears, so also
          // leave the reason on the card itself -- otherwise tapping again is
          // the only way to find out anything, which is how a recipient ends
          // up retrying the same broken share over and over.
          setGrantViewErrors((current) => ({
            ...current,
            [grant.id]: { message: genericMessage, tone: "blocked" },
          }));
        } else {
          // Stay quiet on the background poll. A transient network blip must
          // not paint an alert every five seconds over content that is about
          // to refresh itself; the same reasoning governs the page-level load
          // banner. An explicit tap is what promotes this to something the
          // person sees.
          console.warn(
            "[OneLocationAgent] Silent location refresh skipped:",
            error,
          );
        }
        return "error";
      } finally {
        if (!silent) setBusy(null);
      }
    },
    [
      auth.userId,
      vaultOwnerToken,
      vaultKey,
      state?.myRecipientKey,
      setDecryptedPoints,
    ],
  );

  // Recipient-side "ask them to share again": re-request access from the owner
  // of a share we can no longer decrypt. Reuses the standard request flow so the
  // owner gets a location_access_request notification; when they re-share, the
  // fresh grant snapshots our current key and live updates resume.
  const handleAskReshare = useCallback(
    async (grant: OneLocationGrant) => {
      if (!vaultOwnerToken || !auth.userId) return;
      const ownerUserId = String(grant.ownerUserId || "").trim();
      if (!ownerUserId) return;
      setBusy("request");
      try {
        await OneLocationService.requestAccess({
          vaultOwnerToken,
          ownerUserId,
          message: `Please share your live location again — my secure key was refreshed.`,
        });
        toast.success(LOCATION_REQUEST_SENT_TOAST);
      } catch (error) {
        toast.error(oneLocationErrorMessage(error, "Could not send request."));
      } finally {
        setBusy(null);
      }
    },
    [auth.userId, vaultOwnerToken],
  );

  const handleView = useCallback(
    async (grant: OneLocationGrant) => {
      await viewGrantEnvelope(grant);
    },
    [viewGrantEnvelope],
  );

  // Recipient-side "Unwatch": locally hide a received share so it stops
  // appearing in "Shared with me" and stops surfacing notifications. The owner's
  // grant is unaffected server-side (a recipient cannot revoke it); the backend
  // continues to enforce real access. The choice persists across refreshes.
  const handleUnwatch = useCallback(
    (grant: OneLocationGrant) => {
      if (!auth.userId) return;
      markOneLocationGrantUnwatched(auth.userId, grant.id);
      // Optimistically reflect the change even before the event listener fires.
      setUnwatchedTick((value) => value + 1);
      setDecryptedPoints((current) => {
        if (!(grant.id in current)) return current;
        const next = { ...current };
        delete next[grant.id];
        return next;
      });
      setGrantViewErrors((current) => {
        if (!(grant.id in current)) return current;
        const next = { ...current };
        delete next[grant.id];
        return next;
      });
      toast.success(
        `Stopped watching ${receivedGrantOwnerLabel(grant)}'s location.`,
      );
    },
    [auth.userId, setDecryptedPoints],
  );

  // When a received grant is revoked or expires, immediately drop its decrypted
  // map point so the "Shared with me" map view for that person disappears.
  useEffect(() => {
    const activeGrantIds = new Set(
      (state?.receivedGrants ?? [])
        .filter((grant) => grant.status === "active")
        .map((grant) => grant.id),
    );
    setDecryptedPoints((current) => {
      const next: Record<string, PlainLocationPoint> = {};
      let changed = false;
      for (const [grantId, point] of Object.entries(current)) {
        if (activeGrantIds.has(grantId)) {
          next[grantId] = point;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
    setGrantViewErrors((current) => {
      const next: Record<string, GrantViewStatus> = {};
      let changed = false;
      for (const [grantId, message] of Object.entries(current)) {
        if (activeGrantIds.has(grantId)) {
          next[grantId] = message;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [state?.receivedGrants, setDecryptedPoints]);

  useEffect(() => {
    if (!vaultOwnerToken || !continuousOwnerGrants.length) return;
    if (locationControl.paused) return;
    if (busy && busy !== "load") return;
    if (
      permission?.state === "denied" ||
      permission?.state === "restricted" ||
      permission?.state === "unavailable"
    ) {
      return;
    }

    let cancelled = false;
    const isGrantActiveNow = (grantId: string) => {
      if (cancelled || !automaticPrivatePublishingAllowedRef.current) return false;
      if (hasQueuedLocationStop(auth.userId, grantId)) return false;
      if (!auth.userId) return true;
      const snapshot = OneLocationStateResource.readPresentation(auth.userId);
      const current = snapshot?.ownerGrants?.find((row) => row.id === grantId);
      return !current || current.status === "active";
    };

    const publishActiveGrants = async () => {
      if (cancelled || livePublishInFlightRef.current) return;
      if (!automaticPrivatePublishingAllowedRef.current) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      )
        return;
      livePublishInFlightRef.current = true;
      try {
        // Read the shared position rather than forcing a second acquisition.
        //
        // The movement watch below already feeds the bus every fix the device
        // produces, so the bus snapshot IS the newest position that exists. A
        // competing one-shot here made the point less current, not more: on
        // iOS it raced that watch for the plugin's single pending-call slot,
        // and on web getCurrentPosition can spend ~23s — longer than this
        // interval. Every lost race threw, and this loop reported "could not
        // get your location" once a tick while the watch was delivering.
        const point = await liveHeartbeatPoint();
        // Nothing measured this session. The watch will deliver; a recipient
        // watching a live dot must never be shown a remembered coordinate,
        // and there is nothing here to tell the owner.
        if (cancelled || !point) return;
        if (!automaticPrivatePublishingAllowedRef.current) return;
        // Every grant is published independently. Sharing this loop's failure
        // between recipients is what made "share with several people" look
        // broken: the catch used to sit outside, so one recipient who threw
        // aborted the whole tick — and because the grant order is stable, the
        // SAME recipient threw on every tick and everyone after them in the
        // list was starved permanently. The first person kept moving; nobody
        // else ever updated again.
        await Promise.all(
          continuousOwnerGrants.map(async (grant) => {
            if (!isGrantActiveNow(grant.id)) return;
            const recipient = recipientForGrant(grant);
            if (!recipient?.keyId || !recipient.publicKeyJwk) {
              // The grant is frozen against one recipient key and the backend
              // rejects an envelope sealed with any other, so we cannot
              // substitute a current key here. Say so instead of skipping in
              // silence — this is a share that will never update again.
              console.warn(
                "[OneLocationAgent] No usable recipient key for grant; live updates cannot resume until they share again:",
                grant.id,
              );
              return;
            }
            try {
              await publishEnvelopeWithRetry(
                grant,
                recipient,
                "foreground_interval",
                point,
                () => !isGrantActiveNow(grant.id),
                () => isGrantActiveNow(grant.id),
              );
            } catch (error) {
              if (!isGrantActiveNow(grant.id)) return;
              console.warn(
                "[OneLocationAgent] Live update failed for one recipient:",
                error,
              );
            }
          }),
        );
      } catch (error) {
        // Only worth the owner's attention when the platform refused or we
        // hold no position at all. A failed refresh while a share is running
        // on a good fix is not news they can act on — and re-reading
        // permission on every one of those cost a platform round trip every
        // twenty seconds for a value nothing on this path reads.
        if (
          shouldWarnOnPublishFailure({
            error,
            snapshot: LocationBus.getState().snapshot,
            observedDenial: observedLocationDenialRef.current,
          })
        ) {
          console.warn(
            "[OneLocationAgent] Foreground live update skipped:",
            error,
          );
        }
      } finally {
        livePublishInFlightRef.current = false;
      }
    };

    const interval = window.setInterval(
      () => void publishActiveGrants(),
      LIVE_LOCATION_UPDATE_INTERVAL_MS,
    );
    void publishActiveGrants();
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [
    continuousOwnerGrants,
    auth.userId,
    busy,
    locationControl.paused,
    permission?.state,
    publishEnvelopeWithRetry,
    recipientForGrant,
    vaultOwnerToken,
  ]);

  /**
   * The public link's own heartbeat.
   *
   * A public link is not a grant: it carries no recipient key and no envelope,
   * so it is invisible to the publisher above, which walks `activeOwnerGrants`.
   * Nothing else ever wrote to it either -- the snapshot went onto the row once,
   * at create time -- so a link shared as a LIVE location showed one frozen
   * point for its entire window, under a chip that says "Live" and a share
   * message that says "View my live location on One".
   *
   * Same cadence and the same gates as the grant heartbeat, and the same point:
   * `liveHeartbeatPoint()` reads the shared bus the movement watch already
   * feeds, so this adds no second acquisition and cannot race the watch for the
   * platform's pending-call slot.
   *
   * Deliberately its own effect rather than a branch inside the grant loop. A
   * public link has to keep updating for someone with no private shares at all,
   * and folding it in would have made it depend on `activeOwnerGrants.length`
   * -- the exact "invisible to the publisher" bug this fixes.
   *
   * A failure is never surfaced. The window is the promise; the pin going a
   * tick stale is not something the owner can act on, and a toast once every
   * twenty seconds is worse than the staleness.
   */
  const publicRevokeInFlight = busy === "publicRevoke";
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!vaultOwnerToken) return;
    if (publicRevokeInFlight) return;
    const inviteId = publicHeartbeatInviteId;
    if (!inviteId) return;
    if (locationControl.paused) return;
    if (
      permission?.state === "denied" ||
      permission?.state === "restricted" ||
      permission?.state === "unavailable"
    ) {
      return;
    }

    let cancelled = false;
    let inFlight = false;

    const isCurrent = () => !cancelled && document.visibilityState !== "hidden";
    const publishPublicLink = async () => {
      if (inFlight || !isCurrent()) return;
      inFlight = true;
      try {
        const point = await liveHeartbeatPoint();
        // Nothing measured this session. A page that says "Live" must never be
        // handed a remembered coordinate; the watch will deliver one shortly.
        if (!point || !isCurrent()) return;
        const publicPrecision = resolvePublishPrecision({
          preference:
            LocationAccountSettingsResource.peek(auth.userId).settings?.precision ??
            "precise",
        });
        await OneLocationService.refreshPublicInviteLocation({
          vaultOwnerToken,
          inviteId,
          locationSnapshot: coarsenPoint(point, publicPrecision),
          isEffectCurrent: isCurrent,
        });
      } catch (error) {
        if (isCurrent() && apiErrorCode(error) === "LOCATION_PUBLIC_INVITE_NOT_ACTIVE") {
          cancelled = true;
          setCreatedPublicInvite(null);
          setStateEntry((current) =>
            current?.userId === auth.userId
              ? {
                  ...current,
                  state: {
                    ...current.state,
                    publicInvites: (current.state.publicInvites ?? []).filter(
                      (invite) => invite.id !== inviteId,
                    ),
                  },
                }
              : current,
          );
          scheduleOneLocationStateRefresh(
            "location_public_invite_not_active",
          );
        }
        // Transient failures keep the link and retry on the next bounded tick.
      } finally {
        inFlight = false;
      }
    };

    const interval = window.setInterval(
      () => void publishPublicLink(),
      LIVE_LOCATION_UPDATE_INTERVAL_MS,
    );
    void publishPublicLink();
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [
    auth.userId,
    locationControl.paused,
    permission?.state,
    publicHeartbeatInviteId,
    publicRevokeInFlight,
    scheduleOneLocationStateRefresh,
    vaultOwnerToken,
  ]);

  // True LIVE tracking (owner side): while a share is active and the app is in
  // the foreground, subscribe to a continuous geolocation watch and re-publish
  // an encrypted envelope to every active grant as soon as the owner MOVES
  // (>= LIVE_LOCATION_MIN_MOVE_METERS), throttled so GPS jitter / fast motion
  // can't flood the network. This complements the 20s heartbeat above: standing
  // still keeps the point fresh via the interval, while walking/driving streams
  // movement updates so recipients watch the dot move in near real time. The
  // watch is foreground-only and cleans up on unmount or when sharing stops.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!vaultOwnerToken || !continuousOwnerGrants.length) return;
    if (locationControl.paused) return;
    if (
      permission?.state === "denied" ||
      permission?.state === "restricted" ||
      permission?.state === "unavailable"
    ) {
      return;
    }

    let cancelled = false;
    lastPublishedPointRef.current = null;
    lastWatchPublishAtRef.current = 0;

    const publishMovement = async (point: PlainLocationPoint) => {
      if (cancelled) return;
      if (!automaticPrivatePublishingAllowedRef.current) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      if (livePublishInFlightRef.current) return;

      const now = Date.now();
      const previous = lastPublishedPointRef.current;
      const movedMeters = previous
        ? locationDistanceMeters(previous, point)
        : Number.POSITIVE_INFINITY;
      const sincePublishMs = now - lastWatchPublishAtRef.current;

      // Reflect movement in the owner's own live preview, throttled to the same
      // cadence a viewer sees a shared dot (LIVE_VIEW_REFRESH_INTERVAL_MS) so the
      // self marker doesn't re-render/animate on every GPS fix (~1s). Publishing
      // below still uses the raw `point`, so shared accuracy is unaffected.
      if (now - lastSelfMarkerAtRef.current >= LIVE_VIEW_REFRESH_INTERVAL_MS) {
        lastSelfMarkerAtRef.current = now;
        setMyLocationPoint(point);
      }

      if (
        previous &&
        (movedMeters < LIVE_LOCATION_MIN_MOVE_METERS ||
          sincePublishMs < LIVE_LOCATION_MIN_PUBLISH_INTERVAL_MS)
      ) {
        return;
      }

      livePublishInFlightRef.current = true;
      try {
        // Per-recipient isolation, as in the interval publisher above: one
        // recipient throwing must not stop the others from seeing this move,
        // and must not hold back `lastPublishedPointRef` — leaving that stale
        // made the movement gate re-fire the same failing publish forever.
        await Promise.all(
          continuousOwnerGrants.map(async (grant) => {
            const isGrantActiveNow = () => {
              if (cancelled || !automaticPrivatePublishingAllowedRef.current || hasQueuedLocationStop(auth.userId, grant.id)) {
                return false;
              }
              if (!auth.userId) return true;
              const snapshot = OneLocationStateResource.readPresentation(auth.userId);
              const current = snapshot?.ownerGrants?.find((row) => row.id === grant.id);
              return !current || current.status === "active";
            };
            if (!isGrantActiveNow()) return;
            const recipient = recipientForGrant(grant);
            if (!recipient?.keyId || !recipient.publicKeyJwk) return;
            try {
              const driven = await drivePointForGrant(grant, point);
              const pointForGrant = pickupPointForGrant(grant, driven);
              if (!isGrantActiveNow()) return;
              await publishEnvelopeWithRetry(
                grant,
                recipient,
                "foreground_interval",
                pointForGrant,
                () => !isGrantActiveNow(),
                isGrantActiveNow,
              );
            } catch (error) {
              if (!isGrantActiveNow()) return;
              console.warn(
                "[OneLocationAgent] Live movement update failed for one recipient:",
                error,
              );
            }
          }),
        );
        lastPublishedPointRef.current = point;
        lastWatchPublishAtRef.current = Date.now();
      } catch (error) {
        console.warn("[OneLocationAgent] Live movement update skipped:", error);
      } finally {
        livePublishInFlightRef.current = false;
      }
    };

    void (async () => {
      try {
        const watchId = await OneLocationService.watchCurrentPosition(
          (point) => void publishMovement(point),
          (error) => {
            console.warn("[OneLocationAgent] Live watch error:", error.message);
          },
        );
        if (cancelled) {
          void OneLocationService.clearLocationWatch(watchId).catch(() => null);
          return;
        }
        liveWatchIdRef.current = watchId;
      } catch (error) {
        console.warn("[OneLocationAgent] Could not start live watch:", error);
      }
    })();

    return () => {
      cancelled = true;
      const watchId = liveWatchIdRef.current;
      liveWatchIdRef.current = null;
      if (watchId) {
        void OneLocationService.clearLocationWatch(watchId).catch(() => null);
      }
    };
  }, [
    continuousOwnerGrants,
    auth.userId,
    locationControl.paused,
    permission?.state,
    publishEnvelopeWithRetry,
    recipientForGrant,
    drivePointForGrant,
    pickupPointForGrant,
    setMyLocationPoint,
    vaultOwnerToken,
  ]);

  // Live self-preview (Device readiness): once the owner taps "Show my location"
  // we stream their own position continuously so the preview moves in real time,
  // even before any share exists. Foreground-only (visibility-guarded). When a
  // share IS active the publish watch above already keeps myLocationPoint fresh,
  // so this standalone watch stands down to avoid a duplicate GPS stream.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (
      !shouldStreamSelfPreview({
        streaming:
          locationControl.selfPreviewEnabled && !locationControl.paused,
        activeGrantCount: activeOwnerGrants.length,
        permissionState: permission?.state,
      })
    ) {
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const watchId = await OneLocationService.watchCurrentPosition(
          (point) => {
            if (cancelled) return;
            if (
              typeof document !== "undefined" &&
              document.visibilityState === "hidden"
            ) {
              return;
            }
            // Throttle the self-preview marker to the viewer refresh cadence
            // (LIVE_VIEW_REFRESH_INTERVAL_MS) instead of updating on every GPS
            // fix (~1s), which needlessly re-renders/animates and burns compute.
            const now = Date.now();
            if (
              now - lastSelfMarkerAtRef.current <
              LIVE_VIEW_REFRESH_INTERVAL_MS
            ) {
              return;
            }
            lastSelfMarkerAtRef.current = now;
            setMyLocationPoint(point);
          },
          (error) => {
            console.warn(
              "[OneLocationAgent] Self-preview watch error:",
              error.message,
            );
          },
        );
        if (cancelled) {
          void OneLocationService.clearLocationWatch(watchId).catch(() => null);
          return;
        }
        selfWatchIdRef.current = watchId;
      } catch (error) {
        console.warn(
          "[OneLocationAgent] Could not start self-preview watch:",
          error,
        );
      }
    })();

    return () => {
      cancelled = true;
      const watchId = selfWatchIdRef.current;
      selfWatchIdRef.current = null;
      if (watchId) {
        void OneLocationService.clearLocationWatch(watchId).catch(() => null);
      }
    };
  }, [
    locationControl.paused,
    locationControl.selfPreviewEnabled,
    activeOwnerGrants.length,
    permission?.state,
    setMyLocationPoint,
  ]);

  // Latest-value refs for the recipient poll below. The poll must survive on a
  // single long-lived interval: keying its effect on the grant objects and the
  // `viewGrantEnvelope` identity tore the timer down and rebuilt it on every
  // render, and each rebuild fires an immediate sweep — so a render burst became
  // a request burst at the backend (visible as clusters of back-to-back reads
  // between the honest 5s ticks). These refs let the effect depend only on the
  // grant id list, which changes when the set of shares genuinely changes.
  useEffect(() => {
    visibleReceivedGrantsRef.current = activeVisibleReceivedGrants;
    viewGrantEnvelopeRef.current = viewGrantEnvelope;
  });

  const visibleReceivedGrantKey = useMemo(
    () => activeVisibleReceivedGrants.map((grant) => grant.id).join(","),
    [activeVisibleReceivedGrants],
  );
  const liveViewPollBlocked = Boolean(busy && busy !== "load");

  useEffect(() => {
    if (!visibleReceivedGrantKey) return;
    if (liveViewPollBlocked) return;

    const refreshVisibleGrants = async () => {
      const now = Date.now();
      // Checked before the watchdog: a backgrounded tab is throttled by the
      // browser, so an in-flight sweep sitting there is expected, not wedged.
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      )
        return;
      if (liveViewInFlightRef.current) {
        // Normal overlap: the previous sweep is still running, skip this tick.
        if (now - liveViewStartedAtRef.current < LIVE_VIEW_INFLIGHT_WATCHDOG_MS)
          return;
        // The previous sweep never settled. Without this escape the guard stays
        // latched for the life of the page and live tracking dies silently, with
        // the interval still firing into a permanent no-op.
        console.warn(
          "[OneLocationAgent] Live view sweep exceeded the watchdog; " +
            "releasing the in-flight guard so polling can recover.",
        );
      }

      const grants = visibleReceivedGrantsRef.current;
      const schedule = grantPollScheduleRef.current;
      // Only read shares whose next attempt is actually due. A share that has
      // never published, or one that keeps failing, sits on a slower cadence
      // than a share that is streaming a moving dot.
      const due = grants.filter((grant) => {
        const entry = schedule.get(grant.id);
        return !entry || now >= entry.nextAttemptAt;
      });
      if (!due.length) return;

      // Claim this sweep. If the watchdog above abandoned an earlier one, that
      // earlier sweep may still resolve later — and it must not then clear a
      // guard it no longer owns, which would let two sweeps run concurrently.
      const sweepId = liveViewSweepIdRef.current + 1;
      liveViewSweepIdRef.current = sweepId;
      liveViewInFlightRef.current = true;
      liveViewStartedAtRef.current = now;
      try {
        const view = viewGrantEnvelopeRef.current;
        await Promise.allSettled(
          due.map(async (grant) => {
            // Deliberately NOT gated on `grant.latestEnvelopeId`. That column is
            // a denormalised copy of "has this share ever published", and using
            // it to skip the read would mean one missed write permanently hides
            // a live dot — a far worse failure than an extra request. The
            // cadence below is driven by the response itself, so it self-heals.
            //
            // Defensive: viewGrantEnvelope already resolves rather than rejects
            // for every state it knows about, but a future throw inside it must
            // degrade this grant to backoff — never take down the whole sweep.
            let outcome: OneLocationViewOutcome = "error";
            try {
              outcome = await view(grant, {
                silent: true,
                trigger: "foreground_interval",
              });
            } catch (error) {
              console.warn(
                "[OneLocationAgent] Live view sweep entry failed:",
                error,
              );
            }
            recordGrantPollOutcome(schedule, grant.id, outcome, now);
          }),
        );
      } finally {
        if (liveViewSweepIdRef.current === sweepId) {
          liveViewInFlightRef.current = false;
        }
      }
    };

    // Drop schedule entries for shares that are no longer on screen so a long
    // session cannot accumulate state for revoked/expired grants.
    const liveIds = new Set(visibleReceivedGrantKey.split(","));
    for (const id of [...grantPollScheduleRef.current.keys()]) {
      if (!liveIds.has(id)) grantPollScheduleRef.current.delete(id);
    }

    void refreshVisibleGrants();
    // Deliberately this component's own interval rather than the shared idle
    // clock: the shared wake is aligned and deferred behind a frame, which is
    // right for ambient refreshes but makes a poll people are watching land
    // on someone else's phase. Main's backoff contract pins this cadence.
    const interval = window.setInterval(() => {
      // A synchronous throw here would kill the interval for the rest of the
      // session, so nothing is allowed to escape the tick.
      try {
        void refreshVisibleGrants();
      } catch (error) {
        console.warn("[OneLocationAgent] Live view tick failed:", error);
      }
    }, LIVE_VIEW_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [visibleReceivedGrantKey, liveViewPollBlocked, setGrantViewErrors]);

  // Keep native background publishing in sync with the opt-in toggle + grants.
  // Web returns { started:false } and this is a no-op there.
  useEffect(() => {
    if (isWeb()) return;
    const listener = HushhLocation.addListener("backgroundShareStopped", () => setBackgroundShareEnabled(false));
    return () => {
      void listener.then((handle) => handle.remove());
      void OneLocationService.stopBackgroundShare();
    };
  }, []);

  useEffect(() => {
    if (!vaultOwnerToken) {
      void OneLocationService.stopBackgroundShare();
      return;
    }
    const session = buildBackgroundShareSession({
      activeGrants: continuousOwnerGrants,
      recipients,
      vaultOwnerToken,
      backendBaseUrl: getApiBaseUrl(),
      minMoveMeters: LIVE_LOCATION_MIN_MOVE_METERS,
      minIntervalMs: LIVE_LOCATION_MIN_PUBLISH_INTERVAL_MS,
      precision:
        LocationAccountSettingsResource.peek(auth.userId).settings?.precision ??
        "precise",
      publicationContext: "foreground_map_visible",
    });
    let current = true;
    void syncBackgroundShare({
      enabled: backgroundShareEnabled && !locationControl.paused,
      session,
    }).then((started) => {
      if (
        current &&
        backgroundShareEnabled &&
        !locationControl.paused &&
        session &&
        session.grants.length > 0 &&
        !started
      ) {
        setBackgroundShareEnabled(false);
      }
    }).catch(() => { if (current) setBackgroundShareEnabled(false); });
    return () => {
      current = false;
    };
  }, [
    accountSettingsRevision,
    auth.userId,
    backgroundShareEnabled,
    continuousOwnerGrants,
    locationControl.paused,
    recipients,
    vaultOwnerToken,
  ]);

  const handleUndoStoppedShare = useCallback(
    async (stopped: {
      recipientUserId: string;
      recipientLabel: string;
      durationMode: "timed" | "until_stopped";
      durationHours: number;
      shareMessage?: string | null;
      sourceCircleId?: string | null;
    }) => {
      if (!vaultOwnerToken) return;
      const recipient = recipients.find((item) => item.userId === stopped.recipientUserId);
      if (!recipient?.keyId || !recipient.publicKeyJwk) {
        toast.error(`Couldn't restore sharing with ${stopped.recipientLabel}. Start a new share from Location.`);
        return;
      }
      try {
        if (pendingPrecisionUpdateRef.current) {
          await pendingPrecisionUpdateRef.current.catch(() => undefined);
        }
        const readiness = await ensureForegroundLocationReady({
          capturePoint: true,
          autoOpenSettings: false,
          fastNetworkFallback: true,
          getMaxAgeMs: () => 5 * 60_000,
          announce: false,
        });
        if (!readiness.ready || !readiness.point) {
          toast.error("Couldn't read your current location to restore sharing.");
          return;
        }
        const durationPayload =
          stopped.durationMode === "until_stopped"
            ? { durationMode: "until_stopped" as const }
            : { durationHours: stopped.durationHours, durationMode: "timed" as const };
        const createdGrant = await OneLocationService.createGrant({
          vaultOwnerToken,
          recipientUserId: recipient.userId,
          recipientKeyId: recipient.keyId,
          ...durationPayload,
          reason: stopped.shareMessage?.trim() || undefined,
          shareKind: "share",
          sourceCircleId: stopped.sourceCircleId ?? undefined,
        });
        await publishEnvelopeWithRetry(createdGrant, recipient, "manual", readiness.point);
        toast.success(`Sharing restored with ${stopped.recipientLabel}.`);
        scheduleOneLocationStateRefresh("location_share_created");
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : `Couldn't restore sharing with ${stopped.recipientLabel}.`,
        );
      }
    },
    [
      ensureForegroundLocationReady,
      publishEnvelopeWithRetry,
      recipients,
      scheduleOneLocationStateRefresh,
      vaultOwnerToken,
    ],
  );

  const handleRevoke = useCallback(
    async (grantId: string) => {
      if (!vaultOwnerToken) return false;
      const ownerGrant = activeOwnerGrants.find((grant) => grant.id === grantId);
      const receivedGrant = !ownerGrant
        ? activeReceivedGrants.find((grant) => grant.id === grantId)
        : undefined;
      const undoCandidate =
        ownerGrant && !isSmsTriggeredGrant(ownerGrant) && ownerGrant.shareKind !== "pin"
          ? (() => {
              const expiresMs = ownerGrant.expiresAt ? Date.parse(ownerGrant.expiresAt) : Number.NaN;
              const remainingHours = Number.isFinite(expiresMs)
                ? Math.min(24, Math.max(0.25, Math.ceil(((expiresMs - Date.now()) / 3_600_000) * 4) / 4))
                : 1;
              return {
                recipientUserId: ownerGrant.recipientUserId,
                recipientLabel: grantCounterpartyLabel(ownerGrant),
                durationMode:
                  ownerGrant.durationMode === "until_stopped"
                    ? ("until_stopped" as const)
                    : ("timed" as const),
                durationHours: remainingHours,
                shareMessage: ownerGrant.shareMessage ?? null,
                sourceCircleId: ownerGrant.sourceCircleId ?? null,
              };
            })()
          : null;
      // Track the specific grant being revoked so only its "Stop sharing" card
      // shows the loading state, not every active share at once.
      setRevokingGrantId(grantId);
      try {
        await OneLocationService.revokeGrant({ vaultOwnerToken, grantId });
        const stopMessage = ownerGrant
          ? `Stopped sharing with ${grantCounterpartyLabel(ownerGrant)}.`
          : receivedGrant
            ? `Stopped viewing ${receivedGrantOwnerLabel(receivedGrant)}’s location.`
            : "Sharing stopped.";
        if (undoCandidate) {
          toast.success(stopMessage, {
            duration: 8_000,
            action: {
              label: "Undo",
              onClick: () => void handleUndoStoppedShare(undoCandidate),
            },
          });
        } else {
          toast.success(stopMessage);
        }
        scheduleOneLocationStateRefresh("location_share_revoked");
        return true;
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not revoke access.",
        );
        return false;
      } finally {
        setRevokingGrantId(null);
      }
    },
    [
      activeOwnerGrants,
      activeReceivedGrants,
      handleUndoStoppedShare,
      scheduleOneLocationStateRefresh,
      vaultOwnerToken,
    ],
  );

  /**
   * Take back a request you sent, before the other person has answered it.
   *
   * Reported from QA: two requests sent, both rows reading "Asked", and no way
   * off either one -- a wrong person or a changed mind was permanent until the
   * other side happened to answer. Asking is a consent act, so undoing it is
   * the asker's own to make.
   *
   * Its own busy flag, not `revokingGrantId`: that one is keyed by grant, and
   * a pending request has no grant to key on.
   */
  const handleWithdrawRequest = useCallback(
    async (requestId: string) => {
      if (!vaultOwnerToken) return;
      setWithdrawingRequestId(requestId);
      try {
        await OneLocationService.withdrawRequest({
          vaultOwnerToken,
          requestId,
        });
        toast.success("Request taken back.");
        scheduleOneLocationStateRefresh(
          "location_access_request_withdrawn",
        );
      } catch (error) {
        toast.error(
          oneLocationErrorMessage(error, "Could not take back request."),
        );
      } finally {
        setWithdrawingRequestId(null);
      }
    },
    [scheduleOneLocationStateRefresh, vaultOwnerToken],
  );

  /**
   * Edit a received grant's remaining time -- from any list that shows one
   * (Ask's "already sharing" rows, Requests sent, Shared with me).
   *
   * Shortening is self-limiting -- the owner already agreed to be seen at
   * least this long -- so it applies immediately. Extending is a different
   * question: it grows how long the recipient can see the owner, and that
   * is the owner's consent to give again, via a fresh request_access the
   * owner approves like any other.
   *
   * Which one this is gets decided here, from the same expiry the row is
   * already rendering as "30 more min". It used to be decided by calling
   * shorten_grant and waiting for the backend to refuse: every ask-for-more
   * -time paid for a doomed round trip before the real one, which is the
   * "Save is slow" report. The refusal is still handled -- a client clock
   * can disagree with the server's near the boundary -- but it is now the
   * rare correction rather than the normal path.
   */
  const handleRequestMoreTime = useCallback(
    async (params: {
      ownerUserId: string;
      grantId: string;
      ownerLabel: string;
      additionalHours: RequestMoreTimeHours;
    }) => {
      if (!vaultOwnerToken) return;
      const { ownerUserId, grantId, ownerLabel, additionalHours } = params;
      const requestKey = requestMoreTimeKey(grantId, additionalHours);
      setRequestingMoreTimeKey(requestKey);
      const amount = formatLocationDurationLabel(additionalHours);
      try {
        await OneLocationService.requestAccess({
          vaultOwnerToken,
          ownerUserId,
          requestedDurationHours: additionalHours,
          requestedDurationMode: "timed",
          extendsGrantId: grantId,
          message: amount
            ? `Requesting ${amount} more of your live location.`
            : "Requesting more time.",
        });
        toast.success(LOCATION_REQUEST_SENT_TOAST);
        setEditingGrantId(null);
        scheduleOneLocationStateRefresh("location_access_request_created");
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : `Couldn't ask ${ownerLabel} for more time. Try again.`,
        );
      } finally {
        setRequestingMoreTimeKey(null);
      }
    },
    [scheduleOneLocationStateRefresh, vaultOwnerToken],
  );

  /**
   * Open the live share card's time editor, seeded on what the share has left.
   *
   * Seeded, not defaulted: an editor that always opens on "1 hour" is not
   * showing the share, and Save on that untouched field silently becomes a
   * change nobody asked for. The wheel snaps to its own 15-minute grid, so the
   * value we hold has to be snapped too, or the screen and the save disagree.
   */
  const handleEditLiveShareDurationStart = useCallback(
    (grantIdOverride?: string) => {
      const grantId = grantIdOverride ?? liveShareStatus?.stoppableGrantId;
      const grant = grantId
        ? activeOwnerGrants.find((row) => row.id === grantId)
        : undefined;
      if (!grantId || !grant || isSmsTriggeredGrant(grant)) return;
      if (grant?.durationMode === "until_stopped") {
        setLiveShareDurationHours("until_stopped");
      } else {
        const remaining = grantRemainingHours(grant, Date.now());
        setLiveShareDurationHours(
          snapToWheelDurationHours(
            remaining && remaining > 0
              ? remaining
              : Number(GRANT_EDIT_DURATION_FALLBACK),
          ),
        );
      }
      setLiveShareDurationGrantId(grantId);
      setLiveShareDurationEditing(true);
    },
    [activeOwnerGrants, liveShareStatus?.stoppableGrantId],
  );

  /**
   * Publish one authoritative duration mutation, then reconcile from a read
   * that is guaranteed to have started after it.
   *
   * Both the visible editor and the governed voice action reach the same API.
   * Keeping the cache fence here prevents either caller from joining a state
   * refresh that began before the PATCH and repainting the old duration.
   */
  const reconcileGrantDurationMutation = useCallback(
    (updatedGrant: OneLocationGrant) => {
      const activeUserId = auth.userId;
      if (!activeUserId) {
        void refresh({ background: true }).catch(() => null);
        return;
      }
      scheduleOneLocationStateRefresh("location_share_duration_changed");
      const merged = updatedGrant?.id
        ? OneLocationStateResource.mergeOwnerGrant(
            activeUserId,
            updatedGrant,
            state ?? undefined,
          )
        : false;
      if (!merged) OneLocationStateResource.invalidate(activeUserId);
    },
    [auth.userId, refresh, scheduleOneLocationStateRefresh, state],
  );

  const handleSaveLiveShareDuration = useCallback(async () => {
    const grantId =
      liveShareDurationGrantId ?? liveShareStatus?.stoppableGrantId;
    if (!vaultOwnerToken || !grantId) return;
    const grant = activeOwnerGrants.find((row) => row.id === grantId);
    if (!grant || isSmsTriggeredGrant(grant)) return;
    const untilStopped = liveShareDurationHours === "until_stopped";
    const durationHours = untilStopped ? null : Number(liveShareDurationHours);

    // Save on a wheel still showing what the share already has left is not a
    // change. Sending it anyway spends a round trip, writes an audit row, and
    // pushes the recipient an alert about a time that did not move.
    if (
      durationHours !== null &&
      grant?.durationMode !== "until_stopped" &&
      grantDurationEditIntent({
        grant,
        durationHours,
        nowMs: Date.now(),
      }) === "unchanged"
    ) {
      setLiveShareDurationEditing(false);
      return;
    }

    setLiveShareDurationSaving(true);
    try {
      const updatedGrant = await OneLocationService.setGrantDuration({
        vaultOwnerToken,
        grantId,
        durationHours,
        durationMode: untilStopped ? "until_stopped" : "timed",
      });
      reconcileGrantDurationMutation(updatedGrant);
      setLiveShareDurationEditing(false);
      setLiveShareDurationGrantId(null);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Couldn't change the time. Try again.",
      );
    } finally {
      setLiveShareDurationSaving(false);
    }
  }, [
    activeOwnerGrants,
    liveShareDurationGrantId,
    liveShareDurationHours,
    liveShareStatus?.stoppableGrantId,
    reconcileGrantDurationMutation,
    vaultOwnerToken,
  ]);

  // A share that ends, or a second share starting, takes the single grant this
  // editor was opened against out from under it. Closing is the honest answer:
  // the wheel would otherwise still be pointing at a share that is gone.
  useEffect(() => {
    if (!liveShareDurationEditing) return;
    const grantId =
      liveShareDurationGrantId ?? liveShareStatus?.stoppableGrantId;
    if (!grantId || !activeOwnerGrants.some((grant) => grant.id === grantId)) {
      setLiveShareDurationEditing(false);
      setLiveShareDurationGrantId(null);
    }
  }, [
    activeOwnerGrants,
    liveShareDurationEditing,
    liveShareDurationGrantId,
    liveShareStatus?.stoppableGrantId,
  ]);

  const handleStopSos = useCallback(async (signal?: AbortSignal, boundIncident?: SosIncident) => {
    const owner = auth.userId;
    const grantIds = boundIncident
      ? mergeSosGrantIds(boundIncident, [])
      : mergeSosGrantIds(sosIncidentRef.current, activeSosGrantsRef.current.map((grant) => grant.id));
    if (!vaultOwnerToken) throw new Error(vaultUnlockPrompt("and review the active SMS first."));
    if (!owner) throw new Error("Sign in to review the active SMS.");
    if (boundIncident && !grantIds.length) return { revoked: [], unresolved: [] };
    const operation = sosOperations.current.begin(owner);
    if (!operation) throw new Error("An SMS operation is still finishing. Review its result first.");
    setBusy("sos");
    try {
      if (signal?.aborted) return { revoked: [], unresolved: grantIds };
      const { revoked, ended, unresolved } = await stopSosOnServer(vaultOwnerToken, grantIds, Boolean(boundIncident));
      const result = { revoked, unresolved };
      if (sosOwnerRef.current !== owner) return result;

      const next = settleSosStop(owner, ended, unresolved, boundIncident?.startedAt);
      setSosIncident(next);
      if (unresolved.length) {
        toast.error(
          `${revoked.length} ${revoked.length === 1 ? "share" : "shares"} stopped; ${unresolved.length} still need review.`,
        );
      } else if (next) {
        toast.success("Stopped selected SMS shares. Another emergency alert is still active.");
      } else {
        setSosDispatch(null);
        setSosSentRecipientNames([]);
        toast.success(revoked.length ? "SMS alert stopped" : "No active SMS shares were found.");
      }
      scheduleOneLocationStateRefresh("location_share_revoked");
      return result;
    } finally {
      if (sosOperations.current.finish(owner, operation) && sosOwnerRef.current === owner) setBusy((current) => current === "sos" ? null : current);
    }
  }, [auth.userId, scheduleOneLocationStateRefresh, setSosIncident, vaultOwnerToken]);

  const handleStopAllShares = useCallback(async () => {
    const owner = auth.userId;
    if (!owner) {
      toast.error("Sign in to stop active shares.");
      return false;
    }
    if (!vaultOwnerToken) {
      toast.error(vaultUnlockPrompt("to stop active shares."));
      return false;
    }
    const operation = sosOperations.current.begin(owner);
    if (!operation) {
      toast.error("An SMS operation is still finishing. Review its result before stopping all shares.");
      return false;
    }
    setBusy("stopAllShares");
    try {
      const result = await OneLocationService.revokeAllOwnerGrants({
        vaultOwnerToken, includeSos: true, includePublicLinks: false,
      });
      if (sosOwnerRef.current !== owner) return false;
      const current = sosIncidentRef.current;
      const revoked = new Set(result.revokedGrantIds);
      // A newer incident survives unless this receipt actually covers it.
      const sosStillActive = Boolean(current && !current.grantIds.every(id => revoked.has(id)));
      if (current && !sosStillActive) {
        clearSosIncident();
        setSosIncident(null);
        setSosDispatch(null);
        setSosSentRecipientNames([]);
      }
      scheduleOneLocationStateRefresh("location_share_revoked");
      if (sosStillActive) {
        toast.warning("Earlier shares stopped; a new SMS alert is still active.");
      } else {
        toast.success("All location and SMS shares stopped.");
      }
      return true;
    } catch (error) {
      if (sosOwnerRef.current === owner) {
        scheduleOneLocationStateRefresh("location_share_revoked");
        toast.error(oneLocationErrorMessage(error, "Could not confirm all shares stopped. Review active shares before trying again."));
      }
      return false;
    } finally {
      if (sosOperations.current.finish(owner, operation) && sosOwnerRef.current === owner) {
        setBusy(current => current === "stopAllShares" ? null : current);
      }
    }
  }, [auth.userId, vaultOwnerToken, scheduleOneLocationStateRefresh, setSosIncident]);

  // Lets the "Check more" remedy re-run the sync (and so reopen the web
  // Contact Picker) without the callback having to reference itself.
  const handleSyncContactSignalRef = useRef<
    ((options?: { chooseGoogleAccount?: boolean }) => Promise<void>) | null
  >(null);

  /**
   * True from the moment we hand somebody to the OS settings app for contact
   * access until they come back with it on.
   *
   * Reported after an iOS build: "settings ios wali jab bhi open ho rahin,
   * either for syncing contacts or this settings, ek back tap mein app par
   * switch nahi karwa rha -- mereko application back mein dekh kar kholna
   * pda." Whether iOS draws its "‹ Back to Hushh" pill is iOS's call. The half
   * that was ours was worse: the toast that sent them was gone by the time
   * they returned, nothing re-read the permission, and the trip ended exactly
   * where it started.
   *
   * Connect's `useContactSync` grew the same pair for the same report. This
   * screen has its own contacts path and cannot borrow that hook, so it
   * borrows the watcher instead -- one answer to "they went to the OS, tell me
   * when they are back", rather than a second copy that drifts.
   */
  const [awaitingContactSettings, setAwaitingContactSettings] = useState(false);
  const awaitingContactSettingsRef = useRef(false);
  const contactSettingsResumeRef = useRef<(() => void) | null>(null);
  const markAwaitingContactSettings = useCallback((next: boolean) => {
    awaitingContactSettingsRef.current = next;
    setAwaitingContactSettings(next);
  }, []);

  /**
   * Hand them over, and remember that we did. `opened === false` means nothing
   * launched -- a browser, or an OS that refused -- and watching for a return
   * from a place nobody went to would leave the watcher armed for the session.
   */
  const openContactSettingsAndWatch = useCallback(
    async (resume?: () => void) => {
      const opened = await openContactPermissionSettings();
      if (!opened) return;
      contactSettingsResumeRef.current = resume ?? null;
      markAwaitingContactSettings(true);
      // Name the switch and the way back before handing off to the OS.
      toast.info(
        "Turn on Contacts for Hushh, then come back — we'll pick up where you left off.",
      );
    },
    [markAwaitingContactSettings],
  );

  /**
   * `limited` counts. iOS limited access is a real grant over a hand-picked
   * subset, and syncing that subset is what somebody who chose it asked for.
   */
  const readContactsGranted = useCallback(async () => {
    try {
      const permission = await HushhContacts.getPermissionState();
      return permission?.state === "granted" || permission?.state === "limited";
    } catch {
      return false;
    }
  }, []);

  const onContactsRestored = useCallback(() => {
    if (!awaitingContactSettingsRef.current) return;
    markAwaitingContactSettings(false);
    // Resume the work, not just the permission. The trip was never about the
    // switch -- it was about syncing contacts.
    const resume = contactSettingsResumeRef.current;
    contactSettingsResumeRef.current = null;
    if (resume) resume();
    else void handleSyncContactSignalRef.current?.();
  }, [markAwaitingContactSettings]);

  useSettingsReturn({
    enabled: awaitingContactSettings,
    readGranted: readContactsGranted,
    onRestored: onContactsRestored,
    // No `permissionName`: the Permissions API has no entry for contacts, so
    // the lifecycle signals are the whole mechanism here.
  });

  // Onboarding's own contacts step. It reuses the same matcher as the hub, but
  // returns a typed result instead of driving hub state: onboarding needs to
  // render the matches inline, and the contact-permission prompt is fired by a
  // deliberate tap on that screen rather than by opening the app.
  // Resolve the address-book source before the person reaches the contact
  // action. On desktop and Safari the device source is unavailable, but a
  // configured Google account source keeps the step usable. GIS is also loaded
  // here so `requestAccessToken()` can run synchronously inside the later tap;
  // Safari can block a popup when script loading happens after that gesture.
  const [contactsStepAvailable, setContactsStepAvailable] = useState(true);
  const [googleContactsFallback, setGoogleContactsFallback] = useState(false);
  const contactSourceProbeSettledRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const googleConfigured = googleContactsAvailability() === "connectable";
    const preloadGoogleFallback = () => {
      if (!googleConfigured) return;
      void preloadGoogleContactsAuth().catch(() => {
        // The tap surfaces a retryable, actionable error if GIS is still
        // unreachable. Loading account UI during mount would violate consent.
      });
    };
    void HushhContacts.getPermissionState()
      .then((state) => {
        if (cancelled) return;
        contactSourceProbeSettledRef.current = true;
        const useGoogle = state?.state === "unavailable" && googleConfigured;
        setGoogleContactsFallback(useGoogle);
        setContactsStepAvailable(state?.state !== "unavailable" || useGoogle);
        if (useGoogle) preloadGoogleFallback();
      })
      .catch(() => {
        if (cancelled) return;
        contactSourceProbeSettledRef.current = true;
        const fallback = resolveContactSourceProbeFailure({
          native: !isWeb(),
          googleConfigured,
        });
        setGoogleContactsFallback(fallback.googleFallback);
        setContactsStepAvailable(fallback.available);
        if (fallback.googleFallback) preloadGoogleFallback();
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const contactGraphAliveRef = useRef(true);
  useEffect(() => {
    contactGraphAliveRef.current = true;
    return () => { contactGraphAliveRef.current = false; };
  }, []);
  const contactGraphReadRef = useRef(async () => {});
  contactGraphReadRef.current = async () => {
    await Promise.all([
      refresh({ background: true, throwOnError: true }),
      loadRecipientPage({ page: 1, query: recipientSearch, throwOnError: true }),
    ]);
  };
  const contactGraphReconciler = useMemo(() => createContactGraphReconciler(), []);
  const reconcileSyncedConnections = useCallback(async (owner: string, fresh = false): Promise<void> => {
    const isCurrent = () => contactGraphAliveRef.current &&
      contactSyncIdentityRef.current.userId === owner;
    if (!isCurrent()) return;
    try {
      await contactGraphReconciler(owner, {
        pendingRead: refreshInFlightRef.current,
        isCurrent,
        invalidate: () => CacheSyncService.onConnectionGraphMutated(owner),
        // Read current search and callbacks after the old request settles.
        read: () => contactGraphReadRef.current(),
      }, fresh);
    } catch {
      if (isCurrent()) toast.info("Contacts synced. Matches are saved; refresh connections to update.", {
        id: "contact-sync-refresh",
        action: { label: "Refresh connections", onClick: () => { void reconcileSyncedConnections(owner); } },
      });
    }
  }, [contactGraphReconciler]);

  useEffect(() => {
    if (googleContactSync.busy) setBusy("contactSync");
    else setBusy((current) => current === "contactSync" ? null : current);
  }, [googleContactSync.busy]);
  useEffect(() => {
    const completed = googleContactSync.result;
    if (!completed) return;
    setOnboardingContactResult(googleOnboardingOutcome(completed, contactSyncUserId));
    setContactSignal({
      status: completed.matchedUserIds.length ? "matched" : "empty",
      matchedUserIds: completed.matchedUserIds, matchedCount: completed.matchedUserIds.length,
      totalContacts: completed.totalContacts, inviteCandidateCount: completed.inviteCandidateCount,
      sourcePlatform: completed.sourcePlatform, limited: completed.limited, truncated: completed.truncated,
      error: null, syncedAt: new Date().toISOString(),
    });
    if (contactSyncUserId && (completed.autoConnectedCount + completed.alreadyConnectedCount > 0 || completed.mutationOutcomeUnknown)) {
      void reconcileSyncedConnections(contactSyncUserId, true);
    }
  }, [googleContactSync.result, contactSyncUserId, reconcileSyncedConnections]);

  const handleSyncOnboardingContacts = useCallback(
    async (
      options?: { chooseGoogleAccount?: boolean },
    ): Promise<OnboardingContactSyncResult> => {
      if (contactSyncInFlightRef.current) return { status: "cancelled" };
      if (!auth.user?.getIdToken) {
        return {
          status: "failed",
          message: "Sign in to check your contacts.",
          canOpenSettings: false,
        };
      }
      if (!requestContactCheck()) {
        // The page owns the consent dialog. Return onboarding to its idle
        // state and require the fresh Find contacts tap that browser/native
        // contact pickers depend on after a preference is recorded.
        return { status: "cancelled" };
      }
      // A new run hides the account switcher until it settles; the Google
      // branch re-latches below when its read comes back empty.
      setOnboardingGoogleEmpty(false);
      const initiatingUserId = contactSyncUserId;
      const publishResult = (result: OnboardingContactSyncResult) => {
        if (contactSyncIdentityRef.current.userId === initiatingUserId) {
          setOnboardingContactResult(result);
        }
        return result;
      };
      const resolveLatestAccountPhoneNumber =
        createContactSyncAccountPhoneResolver({
          initiatingUserId,
          getCurrentIdentity: () => contactSyncIdentityRef.current,
          hydrateAccountPhoneNumber: auth.resolveVerifiedPhoneNumber,
        });
      if (
        options?.chooseGoogleAccount ||
        googleContactsFallback ||
        googleContactSync.phase !== "idle" ||
        (!contactSourceProbeSettledRef.current &&
          shouldUseGoogleContactsFallbackBeforeProbe({
            native: !isWeb(),
            googleConfigured: googleContactsAvailability() === "connectable",
          }))
      ) {
        const result = await runGoogleContactSync({
          routeId: "one_location", resolveIdToken: () => auth.user!.getIdToken(),
          accountEmail: auth.user.email, accountPhoneNumber,
          resolveAccountPhoneNumber: resolveLatestAccountPhoneNumber,
          beginInvites: beginContactInvites,
          // A retry from an empty Google read re-opens the account chooser
          // instead of silently re-reading the same (possibly empty) account.
          ...(options?.chooseGoogleAccount
            ? { promptAccountPicker: true as const }
            : {}),
        });
        if (!result) return { status: "cancelled" };
        // Latch empty Google reads for the inline account switcher. A new
        // run re-latches below, so a later match clears the offer.
        setOnboardingGoogleEmpty(result.matches.length === 0);
        return publishResult(googleOnboardingOutcome(result, initiatingUserId));
      }
      // The inline action, named sheet, Settings return, and hub share one
      // mutation guard even when Finish unmounts the onboarding component.
      contactSyncInFlightRef.current = true;
      const onInviteCandidates = beginContactInvites();
      setBusy("contactSync");
      try {
        const result = await syncOneLocationContactSignals({
          accountEmail: auth.user?.email,
          ...(onInviteCandidates ? { onInviteCandidates } : {}),
          // Read the picker/source before Firebase or backend identity can
          // consume the browser tap's transient activation.
          resolveIdToken: () => auth.user!.getIdToken(),
          accountPhoneNumber,
          resolveAccountPhoneNumber: resolveLatestAccountPhoneNumber,
        });
        await resolveLatestAccountPhoneNumber();
        // The canonical result survives onboarding navigation (including a
        // Finish tap while the scan is pending) and renders the same named
        // report used by Connect and the Location hub.
        setContactSyncResult(result);
        setContactSyncResultsOpen(true);
        const outcome = describeContactSyncOutcome(result);
        const matches = result.matches
          .map((match) => ({
            userId: match.userId,
            displayName: match.displayName || "Hushh user",
            connectionStatus: match.outcome,
          }))
          .filter((match) => match.userId && match.userId !== auth.userId);
        if (
          auth.userId &&
          (result.autoConnectedCount + result.alreadyConnectedCount > 0 ||
            result.mutationOutcomeUnknown)
        ) {
          await reconcileSyncedConnections(auth.userId, true);
        }
        trackEvent("one_location_contact_signal_synced", {
          route_id: "one_location",
          result: "success",
          source_platform: result.sourcePlatform,
          contact_count_bucket: contactCountBucket(result.totalContacts),
          matched_count: matches.length,
          invite_candidate_count: result.inviteCandidateCount,
          contact_region: result.region ?? "unknown",
          partial_access: result.limited,
          truncated: result.truncated,
        });
        if (matches.length > 0) {
          return publishResult({
            status: "matched",
            matches,
            partial: result.partial,
            ...(result.partial || result.mutationOutcomeUnknown
              ? { summary: outcome.description }
              : {}),
          });
        }
        if (result.mutationOutcomeUnknown) {
          return publishResult({
            status: "failed",
            message:
              "Some contact results need confirmation. Your connections were refreshed; try contact sync again.",
            canOpenSettings: false,
          });
        }
        // A partial read is not proof that nobody matched -- the web picker and
        // iOS limited access only ever return a hand-picked subset.
        return publishResult({
          status: "none",
          partial: result.partial,
          ...(result.partial ? { summary: outcome.description } : {}),
        });
      } catch (error) {
        const failure =
          error instanceof OneLocationContactSyncError
            ? error.failure
            : "error";
        const canOpenSettings =
          failure === "denied" || failure === "restricted";
        const directMessage =
          failure === "error"
            ? oneLocationErrorMessage(
                error,
                "We couldn't check your contacts. You can try again later.",
              )
            : null;
        return publishResult({
          status: "failed",
          message:
            directMessage ??
            (failure === "denied"
              ? "One does not have access to your contacts yet."
              : failure === "restricted"
                ? "Contact access is restricted on this device."
                : failure === "unavailable"
                  ? "Reading contacts is not available here. You can add people later from the People tab."
                  : "We couldn't check your contacts. You can try again later."),
          canOpenSettings,
        });
      } finally {
        contactSyncInFlightRef.current = false;
        setBusy((current) => (current === "contactSync" ? null : current));
      }
    }, [
      accountPhoneNumber,
      beginContactInvites,
      setContactSyncResultsOpen,
      auth.user,
      auth.userId,
      auth.resolveVerifiedPhoneNumber,
      contactSyncUserId,
      googleContactsFallback,
      runGoogleContactSync,
      googleContactSync.phase,
      reconcileSyncedConnections,
      requestContactCheck,
    ]);

  const handleAddOnboardingContact = useCallback(
    async (addresseeUserId: string) => {
      const idToken = await auth.user?.getIdToken();
      if (!idToken) throw new Error("Sign in to add people.");
      await ConnectionsService.sendRequest({
        idToken,
        addresseeUserId,
        message: "I would like to add you to my private Location circle.",
      });
    },
    [auth.user],
  );

  const handleRequestContactMatch = useCallback(
    async (addresseeUserId: string) => {
      const idToken = await auth.user?.getIdToken();
      if (!idToken) throw new Error("Sign in to send a connection request.");
      await ConnectionsService.sendRequest({
        idToken,
        addresseeUserId,
        message: "I'd like to connect with you on Hushh.",
      });
      if (auth.userId) {
        CacheSyncService.onConnectionCapabilityMutated(auth.userId);
      }
    },
    [auth.user, auth.userId],
  );

  /**
   * Share the app with the contacts a scan could not match.
   *
   * Sends the person's own REFERRAL link, not the generic invite. That is the
   * whole difference between a share that is attributed and one that is not:
   * `/r/<slug>` resolves server-side and records the attribution BEFORE the
   * recipient reaches sign-in, so nothing downstream has to trust a slug the
   * client hands back afterwards. `buildInviteToOneShare` is a bare origin with
   * no token — perfectly correct for its own purpose, and unattributable.
   *
   * The generic invite stays as the fallback for the one case the referral
   * system cannot serve: no link yet, or the summary call fails. Better a
   * share that works and is not counted than a dead control.
   *
   * `rememberLocationInviteSource` is written either way. It is the local
   * funnel signal, `"contact_sync"` has existed in that enum since it shipped
   * and has never once been written, and first-touch wins inside it so this
   * cannot overwrite an earlier, truer source.
   */
  const prepareContactInvitation = useCallback(async () => {
    rememberLocationInviteSource("contact_sync");

    let referralLink = "";
    try {
      const idToken = await auth.user?.getIdToken();
      if (idToken) {
        const summary = await ReferralService.getSummary({ idToken });
        referralLink = String(summary?.link || "").trim();
      }
    } catch {
      // A referral summary that will not load is not a reason to refuse the
      // share. Fall through to the generic invite.
    }

    const share = referralLink
      ? {
          title: "Join me on Hushh",
          text: "Join me on Hushh so we can share location.",
          url: referralLink,
          dialogTitle: "Invite to Hushh",
        }
      : buildInviteToOneShare();

    return share;
  }, [auth.user]);

  const handleInviteContactCandidates = useCallback(async () => {
    if (contactInvitations.enabled && contactInvitations.candidates.length) {
      setContactSyncResultsOpen(true);
      await openContactInvitations(prepareContactInvitation);
      return;
    }
    const share = await prepareContactInvitation();
    if (!share) {
      // No referral link AND no shareable origin — the same condition that
      // hides the Connect invite row entirely rather than offering a link that
      // resolves to nothing.
      toast.error("Sharing is not available here.");
      return;
    }

    try {
      const delivery = await shareLink(share);
      if (delivery === "copied") {
        toast.success("Link copied.");
      }
    } catch (error) {
      if (isShareCancellationError(error)) return;
      toast.error("Could not open the share sheet.");
    }
  }, [contactInvitations.enabled, contactInvitations.candidates.length, setContactSyncResultsOpen, openContactInvitations, prepareContactInvitation]);

  const handleSyncContactSignal = useCallback(
    async (options?: { chooseGoogleAccount?: boolean }) => {
      if (!auth.user?.getIdToken) {
        const message = "Sign in before syncing contacts.";
        setContactSignal((current) => ({
          ...current,
          status: "error",
          error: message,
        }));
        toast.error(message);
        return;
      }
      if (!requestContactCheck()) return;
      if (
        options?.chooseGoogleAccount ||
        googleContactsFallback ||
        googleContactSync.phase !== "idle" ||
        (!contactSourceProbeSettledRef.current &&
          shouldUseGoogleContactsFallbackBeforeProbe({
            native: !isWeb(),
            googleConfigured: googleContactsAvailability() === "connectable",
          }))
      ) {
        await runGoogleContactSync({
          routeId: "one_location",
          resolveIdToken: () => auth.user!.getIdToken(),
          accountEmail: auth.user.email,
          accountPhoneNumber,
          resolveAccountPhoneNumber: createContactSyncAccountPhoneResolver({
            initiatingUserId: contactSyncUserId,
            getCurrentIdentity: () => contactSyncIdentityRef.current,
            hydrateAccountPhoneNumber: auth.resolveVerifiedPhoneNumber,
          }),
          beginInvites: beginContactInvites,
          ...(options?.chooseGoogleAccount
            ? { promptAccountPicker: true as const }
            : {}),
        });
        return;
      }
    if (contactSyncInFlightRef.current) return;
    contactSyncInFlightRef.current = true;
    const onInviteCandidates = beginContactInvites();
    const initiatingUserId = contactSyncUserId;
    const resolveLatestAccountPhoneNumber =
      createContactSyncAccountPhoneResolver({
        initiatingUserId,
        getCurrentIdentity: () => contactSyncIdentityRef.current,
        hydrateAccountPhoneNumber: auth.resolveVerifiedPhoneNumber,
      });

    try {
      setBusy("contactSync");
      setContactSignal((current) => ({
        ...current,
        status: "scanning",
        error: null,
      }));

      const result = await syncOneLocationContactSignals({
        accountEmail: auth.user?.email,
        ...(onInviteCandidates ? { onInviteCandidates } : {}),
        // Preserve transient activation for Chrome Android's Contact Picker;
        // token and phone hydration happen inside the pipeline after reading.
        resolveIdToken: () => auth.user!.getIdToken(),
        // Tells the normalizer which region a bare "9876543210" belongs to.
        // Without it every 10-digit contact was read as North American.
        accountPhoneNumber,
        resolveAccountPhoneNumber: resolveLatestAccountPhoneNumber,
      });
      await resolveLatestAccountPhoneNumber();
      const nextStatus: OneLocationContactSignalStatus =
        result.matchedUserIds.length > 0 ? "matched" : "empty";
      setContactSyncResult(result);
      setContactSyncResultsOpen(true);
      setContactSignal({
        status: nextStatus,
        matchedUserIds: result.matchedUserIds,
        matchedCount: result.matchedUserIds.length,
        totalContacts: result.totalContacts,
        inviteCandidateCount: result.inviteCandidateCount,
        sourcePlatform: result.sourcePlatform,
        limited: result.limited,
        truncated: result.truncated,
        error: null,
        syncedAt: new Date().toISOString(),
      });
      trackEvent("one_location_contact_signal_synced", {
        route_id: "one_location",
        result: "success",
        source_platform: result.sourcePlatform,
        contact_count_bucket: contactCountBucket(result.totalContacts),
        matched_count: result.matchedUserIds.length,
        invite_candidate_count: result.inviteCandidateCount,
        contact_region: result.region ?? "unknown",
        partial_access: result.limited,
        truncated: result.truncated,
      });
      if (
        auth.userId &&
        (result.autoConnectedCount + result.alreadyConnectedCount > 0 ||
          result.mutationOutcomeUnknown)
      ) {
        await reconcileSyncedConnections(auth.userId, true);
      }
      // A partial read must never be reported as a whole one. The web Contact
      // Picker and iOS limited access both return only a hand-picked subset,
      // so "3 people added" would claim the whole address book was searched.
      const outcome = describeContactSyncOutcome(result);
      const toastOutcome = describeContactSyncToast(result);
      const outcomeOptions = {
        description: toastOutcome.description,
        ...(outcome.remedy === "pick_more"
          ? {
              action: {
                label: "Check more",
                // Re-running the sync reopens the picker. There is no settings
                // page to send a browser to; openAppSettings resolves false.
                onClick: () => void handleSyncContactSignalRef.current?.(),
              },
            }
          : outcome.remedy === "open_settings"
            ? {
                action: {
                  label: "Open Settings",
                  onClick: () => void openContactSettingsAndWatch(),
                },
              }
            : outcome.remedy === "sync_again"
              ? {
                  action: {
                    label: "Sync again",
                    onClick: () => void handleSyncContactSignalRef.current?.(),
                  },
                }
              : {}),
      };
      if (result.matchedUserIds.length > 0) {
        toast.success(toastOutcome.title, outcomeOptions);
      } else {
        toast.info(toastOutcome.title, outcomeOptions);
      }
    } catch (error) {
      const failure =
        error instanceof OneLocationContactSyncError ? error.failure : "error";
      const message = oneLocationErrorMessage(
        error,
        "Could not sync contacts.",
      );
      setContactSignal((current) => ({
        ...current,
        status: failure,
        error: message,
        syncedAt: new Date().toISOString(),
      }));
      trackEvent("one_location_contact_signal_synced", {
        route_id: "one_location",
        result: failure === "error" ? "error" : "expected_error",
        source_platform: contactSignal.sourcePlatform ?? "unknown",
        contact_count_bucket: contactCountBucket(contactSignal.totalContacts),
        matched_count: contactSignal.matchedCount,
        invite_candidate_count: contactSignal.inviteCandidateCount,
        failure_reason: failure,
      });
      if (failure === "denied") {
        // The OS will not prompt again, so a retry button would do nothing.
        // Settings is the only route back.
        toast.error(message, {
          action: {
            label: "Open Settings",
            onClick: () => void openContactSettingsAndWatch(),
          },
        });
      } else if (failure === "unavailable") {
        toast.info(message);
      } else {
        toast.error(message);
      }
    } finally {
      contactSyncInFlightRef.current = false;
      setBusy(null);
    }
  }, [
    accountPhoneNumber,
    beginContactInvites,
    reconcileSyncedConnections,
    setContactSyncResultsOpen,
    auth.user,
    auth.userId,
    auth.resolveVerifiedPhoneNumber,
    contactSyncUserId,
    contactSignal,
    googleContactsFallback,
    runGoogleContactSync,
    googleContactSync.phase,
    openContactSettingsAndWatch,
    requestContactCheck,
  ]);

  useEffect(() => {
    handleSyncContactSignalRef.current = handleSyncContactSignal;
  }, [handleSyncContactSignal]);

  // Resolves true only when at least one request actually reached the server.
  // The Ask screen latches its "Request sent." confirmation on this, so a failed
  // send can never leave a success message on screen (it used to latch
  // optimistically the moment the button was tapped).
  const handleRequestAccess = useCallback(
    // `durationHoursOverride` is how the voice path supplies a duration the
    // person actually said. Passed as an argument rather than written to
    // state first, exactly as handleShare takes one: a setState would not
    // be visible to this call, so the request would still go out carrying
    // the previous value.
    async (
      reason?: string | null,
      durationHoursOverride?: string,
      commandContext?: LocalOnboardingActionContext,
    ): Promise<LocationRequestSendResult> => {
      const failedResult = { sent: false, completed: false };
      const selectedOwnerIds = commandContext?.preparedBinding
        ? [...(commandContext.preparedBinding.recipientIds as string[])]
        : [...selectedRequestOwnerIds];
      if (!vaultOwnerToken || !selectedOwnerIds.length) return failedResult;
      if (!auth.user || !auth.userId) {
        toast.error("Refresh your session before sending a location request.");
        return failedResult;
      }
      const audienceBinding = commandContext?.preparedBinding ?? {
        owner: auth.userId,
        recipientIds: selectedOwnerIds,
        people: selectedRequestOwners.map((recipient) => ({
          id: recipient.userId,
          name: recipientLabel(recipient),
          keyId: recipient.keyId,
          ready: true,
        })),
        sourceCircleByRecipient: Object.fromEntries(
          selectedOwnerIds.map((recipientId) => [recipientId, null]),
        ),
      };
      let requestOwners: OneLocationRecipient[];
      try {
        requestOwners = await resolveLocationAudienceBeforeSubmit(
          audienceBinding,
          { requireEncryptionKey: false },
        );
      } catch (error) {
        scheduleOneLocationStateRefresh("location_audience_revalidation_failed");
        toast.error(
          oneLocationErrorMessage(
            error,
            "The selected people changed. Review who you want to ask.",
          ),
        );
        return failedResult;
      }
      const activeUser = auth.user;
      const activeUserId = auth.userId;
      const activeVaultOwnerToken = vaultOwnerToken;
      const commandGeneration = shareComposerGenerationRef.current;
      const authGeneration = getAuthSessionGeneration();
      const vaultEpoch = snapshotVaultSessionEpoch();
      const currentCommand = () => !commandContext?.signal?.aborted && shareComposerMountedRef.current &&
        activeUserId === shareAudienceOwnerUserIdRef.current && commandGeneration === shareComposerGenerationRef.current &&
        getAuthSessionGeneration() === authGeneration && isVaultSessionEpochCurrent(vaultEpoch);
      if (!currentCommand()) return failedResult;
      setBusy("request");
      let successCount = 0;
      const sentUserIds: string[] = [];
      try {
        await AccountIdentityService.syncCurrentUser(activeUser).catch(
          (error) => {
            console.warn(
              "[OneLocation] Failed to sync account identity before request:",
              error,
            );
          },
        );
        if (!currentCommand()) return failedResult;
        await (async () => {
          try {
            await bootstrapCurrentUserLocationRecipientKey({
              userId: activeUserId,
              vaultOwnerToken: activeVaultOwnerToken,
              vaultKey,
              strictRecovery: true,
            });
          } catch (error) {
            if (!currentCommand()) return;
            console.warn(
              "[OneLocation] Continuing request after key sync failed:",
              error,
            );
          }
        })();
        for (const owner of requestOwners) {
          if (!currentCommand()) return { sent: successCount > 0, completed: false };
          // The duration the person actually asked for, when they said one.
          //
          // `durationHours` is NOT an Ask-screen control: it is shared state
          // written only by the share composer, the circle-invite control and
          // the public-link control, so falling back to it asks the owner for
          // whatever an unrelated flow last set, or the initial "1". The voice
          // path now always supplies an override; the tap path still has no
          // control of its own to read (tracked separately).
          const expectedRevision = OneLocationStateResource.currentRevision(activeUserId);
          const request = await OneLocationService.requestAccess({
            vaultOwnerToken: activeVaultOwnerToken,
            ownerUserId: owner.userId,
            clientOperationId: commandContext?.operationId,
            commandOperationId: commandContext?.operationId,
            commandDirectiveId: commandContext?.directiveId ?? undefined,
            message: commandContext?.preparedBinding ? String(commandContext.preparedBinding.message || "") : buildOneLocationRequestMessage(reason, requestMessage),
            requestedDurationHours: Number(
              durationHoursOverride ?? durationHours,
            ),
            requestedDurationMode: "timed",
          });
          successCount += 1;
          if (!currentCommand()) return { sent: true, completed: false };
          // Do not leave an older Expired row visible while the authoritative
          // state refresh is in flight. A later mutation or auth/vault boundary
          // wins over this response; the normal refresh still reconciles it.
          OneLocationStateResource.mergeCreatedRequest(activeUserId, request, expectedRevision, owner.userId);
          // Recorded as each one lands, not from the selection up front: an id the
          // recipient list cannot resolve is never actually sent, and subtracting
          // it anyway would clear a person nobody asked.
          sentUserIds.push(owner.userId);
        }
        trackEvent("one_location_request_sent", {
          route_id: "one_location",
          result: oneLocationEventResult(successCount, 0),
          selected_count: requestOwners.length,
          success_count: successCount,
          failure_count: 0,
          has_note: Boolean(requestMessage.trim()),
        });
        resetRequestComposer(sentUserIds);
        toast.success(LOCATION_REQUEST_SENT_TOAST);
        scheduleOneLocationStateRefresh("location_access_request_created");
        return { sent: true, completed: true };
      } catch (error) {
        const failureCount = requestOwners.length - successCount || 1;
        if (!currentCommand()) return { sent: successCount > 0, completed: false };
        trackEvent("one_location_request_sent", {
          route_id: "one_location",
          result: oneLocationEventResult(successCount, failureCount),
          selected_count: requestOwners.length,
          success_count: successCount,
          failure_count: failureCount,
          has_note: Boolean(requestMessage.trim()),
        });
        scheduleOneLocationStateRefresh(
          "location_access_request_revalidation_failed",
        );
        toast.error(oneLocationErrorMessage(error, "Could not send request."));
        if (!currentCommand()) return { sent: successCount > 0, completed: false };
        if (successCount > 0) {
          resetRequestComposer(sentUserIds);
        }
        // Partial success still counts: the people who were asked really were
        // asked, and their rows now read "Asked". Only a total failure denies the
        // confirmation.
        return { sent: successCount > 0, completed: false };
      } finally {
        // A token renewal can retire the response without unmounting this
        // composer. Release its busy state without publishing the old result.
        if (shareComposerMountedRef.current && activeUserId === shareAudienceOwnerUserIdRef.current &&
          commandGeneration === shareComposerGenerationRef.current) {
          setBusy((current) => current === "request" ? null : current);
        }
      }
    },
    [
      auth.user,
      auth.userId,
      // The request now carries the duration this composer is showing, so the
      // callback has to be rebuilt when that changes -- otherwise it closes over
      // the value the screen opened with and sends a stale amount.
      durationHours,
      requestMessage,
      resolveLocationAudienceBeforeSubmit,
      resetRequestComposer,
      scheduleOneLocationStateRefresh,
      selectedRequestOwnerIds,
      selectedRequestOwners,
      vaultKey,
      vaultOwnerToken,
    ],
  );

  const handleCreatePublicInvite = useCallback(async (context?: LocalOnboardingActionContext, reviewed?: typeof linkReview): Promise<LocalOnboardingActionResult> => {
    if (!vaultOwnerToken || !auth.userId) return {status:"blocked",summary:vaultUnlockPrompt("to create a public link.")};
    const owner=auth.userId;
    // Command requests already carry an owner-reviewed, operation-bound duration.
    // Direct web and native taps must finish the same review before any location read.
    const duration = publicInviteDurationHours(publicLinkDurationHours);
    if (!context && !reviewed) {
      setLinkReview({ owner, duration, generation: getAuthSessionGeneration(), epoch: snapshotVaultSessionEpoch() });
      return { status: "blocked", summary: "Review who can see your location first." };
    }
    const current = () => shareAudienceOwnerUserIdRef.current === owner && !context?.signal?.aborted &&
      (!reviewed || (reviewed.owner === owner && reviewed.duration === duration &&
        reviewed.generation === getAuthSessionGeneration() && isVaultSessionEpochCurrent(reviewed.epoch)));
    if (!current()) return { status: "blocked", summary: "Review this public link again." };
    const binding=context?.preparedBinding as PublicLinkBinding | undefined;
    if (context && (!binding || binding.owner!==owner || !context.operationId || !current())) return {status:"blocked",summary:"Review this public link again."};
    const lease = publicLinkOperations.current.begin(owner);
    if (!lease) return {status:"blocked",summary:"A public-link operation is still finishing. Review its result first."};
    setBusy("publicInvite");
    try {
      // Goes through the same readiness gate as every other share entry point,
      // reusing a recent (<2 min) in-session fix on direct user taps and enabling
      // fast network fallback so creating a public link finishes quickly instead
      // of stalling behind a desktop geolocation timeout.
      const readiness = await ensureForegroundLocationReady({
        capturePoint: true,
        autoOpenSettings: true,
        isStale: () => !current(),
        requireMeasurement: Boolean(context),
        fastNetworkFallback: true,
        getMaxAgeMs: () =>
          !context && !locationControl.paused && !observedLocationDenialRef.current
            ? 2 * 60_000
            : 0,
        announce: !context,
      });
      if (!readiness.ready || !readiness.point || !current()) return {status:"blocked",summary:"Location is not ready. Review the Location controls, then retry."};
      if (pendingPrecisionUpdateRef.current) {
        await pendingPrecisionUpdateRef.current.catch(() => undefined);
      }
      const point = readiness.point;
      const publicPrecision = resolvePublishPrecision({
        preference:
          LocationAccountSettingsResource.peek(owner).settings?.precision ??
          "precise",
      });
      const requestedDurationHours = binding?.durationHours ?? duration;
      const response = await OneLocationService.createPublicInvite({
        vaultOwnerToken,
        durationHours: requestedDurationHours,
        commandOperationId:context?.operationId, commandBinding:binding,
        locationSnapshot: coarsenPoint(point, publicPrecision),
      });
      if (context?.operationId) verifyPublicLinkReceipt(response.operationReceipt,context.operationId,response.invite,"create");
      if (!current()) return {status:"failed",summary:"Your account or command changed. Review the saved link after unlocking."};
      const url = publicInviteUrlLabel(response.publicUrl);
      const fallbackExpiresAt = new Date(
        Date.now() + Math.round(requestedDurationHours * 60) * 60_000,
      ).toISOString();
      const createdInvite: OneLocationPublicInvite = response.invite
        ? {
            ...response.invite,
            status: response.invite.status || "active",
            durationHours: response.invite.durationHours || requestedDurationHours,
            expiresAt: response.invite.expiresAt || fallbackExpiresAt,
            publicUrl: response.invite.publicUrl ?? (url || null),
          }
        : {
            id: `pending-public-link-${Date.now()}`,
            ownerUserId: owner,
            status: "active",
            durationHours: requestedDurationHours,
            expiresAt: fallbackExpiresAt,
            createdAt: new Date().toISOString(),
            publicUrl: url || null,
          };
      setCreatedPublicInvite({
        url,
        inviteId: response.invite?.id ?? null,
        invite: createdInvite,
      });
      setStateEntry((current) =>
        current?.userId === owner
          ? {
              ...current,
              state: {
                ...current.state,
                publicInvites: [
                  createdInvite,
                  ...(current.state.publicInvites ?? []).filter(
                    (existing) => existing.id !== createdInvite.id,
                  ),
                ],
              },
            }
          : current,
      );
      markExplicitLocationActivationAndSync();
      trackEvent("one_location_public_link_created", {
        route_id: "one_location",
        result: "success",
        duration_bucket: oneLocationDurationBucket(publicLinkDurationHours),
        copied_to_clipboard: false,
        active_invite_count: activePublicInvites.length + 1,
      });
      // One live link per person, so pressing this while one is already out
      // there restarts that link's window rather than minting a second URL.
      // Saying "created" would be a lie the person acts on: they would think
      // the old link is dead and this one is new, when in fact everyone they
      // sent it to is still watching through the same URL.
      const reusedExistingLink = response.reused === true;
      toast.success(
        reusedExistingLink ? "Your public link has been extended." : "Public location link created.",
      );
      scheduleOneLocationStateRefresh("location_public_invite_created");
      return {status:"succeeded",summary:response.reused ? "The existing public location link was extended for the reviewed duration." : "Public location link created for the reviewed duration."};
    } catch (error) {
      if (context) return {status:"failed",summary:oneLocationErrorMessage(error,"The link outcome needs review. Open Links before retrying.")};
      trackEvent("one_location_public_link_created", {
        route_id: "one_location",
        result: "error",
        duration_bucket: oneLocationDurationBucket(publicLinkDurationHours),
        copied_to_clipboard: false,
        active_invite_count: activePublicInvites.length,
      });
      toast.error(
        oneLocationErrorMessage(
          error,
          "Could not create public location link.",
        ),
      );
      return {status:"failed",summary:"Could not create the public link."};
    } finally {
      if (publicLinkOperations.current.finish(owner, lease) && shareAudienceOwnerUserIdRef.current === owner)
        setBusy((value) => value === "publicInvite" ? null : value);
    }
  }, [
    activePublicInvites.length,
    auth.userId,
    ensureForegroundLocationReady,
    locationControl.paused,
    markExplicitLocationActivationAndSync,
    publicLinkDurationHours,
    scheduleOneLocationStateRefresh,
    vaultOwnerToken,
  ]);

  const handleCopyPublicInvite = useCallback(async (): Promise<boolean> => {
    if (!publicInviteUrl) return false;
    try {
      const copiedToClipboard = await copyToClipboard(publicInviteUrl);
      if (copiedToClipboard) {
        trackOneLocationJourneyAction({
          action: "public_link_shared",
          routeId: "one_location",
          targetType: "public",
        });
        toast.success("Link copied.");
        return true;
      } else {
        toast.error("Could not copy the public location link.");
        return false;
      }
    } catch {
      toast.error("Could not copy the public location link.");
      return false;
    }
  }, [publicInviteUrl]);

  const handleSharePublicInvite = useCallback(async (context?: LocalOnboardingActionContext): Promise<LocalOnboardingActionResult> => {
    const owner=auth.userId;
    const current = () => shareAudienceOwnerUserIdRef.current === owner && !context?.signal?.aborted;
    let url=publicInviteUrl;
    try {
      if (context) {
        if (!vaultOwnerToken || !context.preparedBinding || !owner || context.signal?.aborted) throw Error("Review the live link before sharing it.");
        const state=await OneLocationService.getState(vaultOwnerToken);
        if (shareAudienceOwnerUserIdRef.current!==owner || context.signal?.aborted) throw Error("Sharing was interrupted.");
        url=findReviewedPublicLink(state.publicInvites,context.preparedBinding as PublicLinkBinding,owner).publicUrl || "";
      }
      if (!url) throw Error("Create a public location link before sharing.");
      await shareOneLocationLink({title:ONE_LOCATION_PUBLIC_SHARE_TITLE,text:ONE_LOCATION_PUBLIC_SHARE_COPY,url,dialogTitle:"Share to contacts",isCurrent:current});
      if (!current()) return {status:"failed",summary:"Sharing was interrupted. Review the link after unlocking."};
      trackOneLocationJourneyAction({ action: "public_link_shared", routeId: "one_location", targetType: "public" });
      return {status:"succeeded",summary:"The system share sheet finished. Delivery is handled by the app you chose."};
    } catch (error) {
      const summary=isShareCancellationError(error) ? "Sharing was canceled. Your public link is still available." : "The share sheet could not open. Choose Copy link to share it yourself.";
      if (current() && !isShareCancellationError(error)) toast.error(summary);
      return {status:"failed",summary};
    }
  }, [auth.userId,publicInviteUrl,vaultOwnerToken]);

  // Never mint a second, unreviewed public URL from a contact handoff.
  const handleShareContactInvite = () =>
    publicInviteUrl ? handleSharePublicInvite() : handleCreatePublicInvite();

  const handleCreateCircleInvite = useCallback(async () => {
    const owner = auth.userId;
    if (!vaultOwnerToken || !owner) return;
    const ownerEpoch = circleInviteOwnerEpochRef.current;
    const isCurrentOwner = () =>
      shareComposerMountedRef.current &&
      shareAudienceOwnerUserIdRef.current === owner &&
      circleInviteOwnerEpochRef.current === ownerEpoch;
    setBusy("circleInvite");
    try {
      const response = await OneLocationService.createCircleInvite({
        vaultOwnerToken,
        durationHours: inviteDurationHours(
          circleInviteDurationHours,
          CIRCLE_INVITE_MAX_DURATION_HOURS,
        ),
        message: "Join me on One.",
      });
      if (!isCurrentOwner()) return;
      const url = publicInviteUrlLabel(response.inviteUrl);
      setCreatedCircleInvite(
        url
          ? {
              ownerUserId: owner,
              inviteId: response.invite?.id ?? null,
              url,
              seenOnServer: false,
            }
          : null,
      );
      const copiedToClipboard = url ? await copyToClipboard(url) : false;
      if (!isCurrentOwner()) return;
      trackEvent("one_location_circle_invite_created", {
        route_id: "one_location",
        result: "success",
        duration_bucket: oneLocationDurationBucket(circleInviteDurationHours),
        copied_to_clipboard: copiedToClipboard,
        active_invite_count: activeCircleInvites.length + 1,
      });
      trackLocationFunnelStepCompleted("invite_shared");
      if (copiedToClipboard) {
        toast.success("Link copied.");
      }
      void refresh().catch(() => null);
    } catch (error) {
      if (!isCurrentOwner()) return;
      trackEvent("one_location_circle_invite_created", {
        route_id: "one_location",
        result: "error",
        duration_bucket: oneLocationDurationBucket(circleInviteDurationHours),
        copied_to_clipboard: false,
        active_invite_count: activeCircleInvites.length,
      });
      toast.error(
        oneLocationErrorMessage(error, "Could not create Invite to One link."),
      );
    } finally {
      if (isCurrentOwner()) {
        setBusy((current) => (current === "circleInvite" ? null : current));
      }
    }
  }, [
    activeCircleInvites.length,
    auth.userId,
    circleInviteDurationHours,
    refresh,
    vaultOwnerToken,
  ]);

  const handleCopyCircleInvite = useCallback(async (): Promise<boolean> => {
    const owner = auth.userId;
    if (!circleInviteUrl || !owner) return false;
    const ownerEpoch = circleInviteOwnerEpochRef.current;
    const isCurrentOwner = () =>
      shareComposerMountedRef.current &&
      shareAudienceOwnerUserIdRef.current === owner &&
      circleInviteOwnerEpochRef.current === ownerEpoch;
    if (!isCurrentOwner()) return false;
    try {
      const copiedToClipboard = await copyToClipboard(circleInviteUrl);
      if (!isCurrentOwner()) return false;
      if (copiedToClipboard) {
        trackOneLocationJourneyAction({
          action: "contact_invitation_handoff",
          routeId: "one_location",
          targetType: "contacts",
          countBucket: "1",
        });
        toast.success("Link copied.");
        return true;
      } else {
        toast.error("Could not copy the Invite to One link.");
        return false;
      }
    } catch {
      if (isCurrentOwner()) {
        toast.error("Could not copy the Invite to One link.");
      }
      return false;
    }
  }, [auth.userId, circleInviteUrl]);

  const handleShareCircleInvite = useCallback(async () => {
    const owner = auth.userId;
    if (!circleInviteUrl || !owner) return;
    const ownerEpoch = circleInviteOwnerEpochRef.current;
    const isCurrentOwner = () =>
      shareComposerMountedRef.current &&
      shareAudienceOwnerUserIdRef.current === owner &&
      circleInviteOwnerEpochRef.current === ownerEpoch;
    if (!isCurrentOwner()) return;
    try {
      const delivery = await shareOneLocationLink({
        title: ONE_LOCATION_SHARE_TITLE,
        text: ONE_LOCATION_CIRCLE_SHARE_COPY,
        url: circleInviteUrl,
        dialogTitle: "Share Invite to One",
        allowCopyFallback: true,
        isCurrent: isCurrentOwner,
      });
      if (!isCurrentOwner()) return;
      trackOneLocationJourneyAction({
        action: "contact_invitation_handoff",
        routeId: "one_location",
        targetType: "contacts",
        countBucket: "1",
      });
      if (delivery === "copied") {
        toast.success("Link copied.");
      }
    } catch (error) {
      if (!isCurrentOwner() || isShareCancellationError(error)) return;
      toast.error("Could not open the share sheet.");
    }
  }, [auth.userId, circleInviteUrl]);

  const handleRevokeCircleInvite = useCallback(
    async (invite: OneLocationCircleInvite) => {
      const owner = auth.userId;
      if (!vaultOwnerToken || !invite.id || !owner) return;
      const ownerEpoch = circleInviteOwnerEpochRef.current;
      const isCurrentOwner = () =>
        shareComposerMountedRef.current &&
        shareAudienceOwnerUserIdRef.current === owner &&
        circleInviteOwnerEpochRef.current === ownerEpoch;
      setBusy("circleRevoke");
      try {
        await OneLocationService.revokeCircleInvite({
          vaultOwnerToken,
          inviteId: invite.id,
        });
        if (!isCurrentOwner()) return;
        setCreatedCircleInvite((current) =>
          current &&
          current.ownerUserId === owner &&
          (!current.inviteId || current.inviteId === invite.id)
            ? null
            : current,
        );
        toast.success("Invite to One link revoked.");
        void refresh().catch(() => null);
      } catch (error) {
        if (!isCurrentOwner()) return;
        toast.error(
          oneLocationErrorMessage(
            error,
            "Could not revoke Invite to One link.",
          ),
        );
      } finally {
        if (isCurrentOwner()) {
          setBusy((current) => (current === "circleRevoke" ? null : current));
        }
      }
    },
    [auth.userId, refresh, vaultOwnerToken],
  );

  const scheduleNamedCircleStateRefresh = useCallback(
    (context: { notificationType?: string; circleId?: string } = {}) => {
      const activeUserId = auth.userId;
      if (!activeUserId) return;
      CacheSyncService.onOneLocationStateMutated(
        activeUserId,
        ["workspace", "circles", "sms_roster"],
        context,
      );
    },
    [auth.userId],
  );

  const refreshIncomingCircleMemberInvites = useCallback(async () => {
    const requestId = ++circleMemberInviteRequestRef.current;
    if (!vaultOwnerToken) {
      setIncomingCircleMemberInvites([]);
      setIncomingCircleMemberInvitesLoading(false);
      setIncomingCircleMemberInvitesError(null);
      setResolvedCircleMemberInviteFocusId(null);
      return;
    }
    setIncomingCircleMemberInvitesLoading(true);
    setIncomingCircleMemberInvitesError(null);
    if (focusedCircleMemberInviteId) {
      setResolvedCircleMemberInviteFocusId(null);
    }
    try {
      const invites = await OneLocationService.listNamedCircleMemberInvites({
        vaultOwnerToken,
        direction: "incoming",
        status: "pending",
      });
      if (requestId === circleMemberInviteRequestRef.current) {
        setIncomingCircleMemberInvites(invites);
        setResolvedCircleMemberInviteFocusId(focusedCircleMemberInviteId);
      }
    } catch {
      if (requestId === circleMemberInviteRequestRef.current) {
        setIncomingCircleMemberInvitesError(
          "Check your connection and try loading the invitations again.",
        );
      }
    } finally {
      if (requestId === circleMemberInviteRequestRef.current) {
        setIncomingCircleMemberInvitesLoading(false);
      }
    }
  }, [focusedCircleMemberInviteId, vaultOwnerToken]);

  useEffect(() => {
    void refreshIncomingCircleMemberInvites();
    return () => {
      circleMemberInviteRequestRef.current += 1;
    };
  }, [refreshIncomingCircleMemberInvites, state]);

  const handleLoadNamedCircle = useCallback(
    async (circleId: string): Promise<OneLocationCircleDetail> => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before opening a Circle."));
      try {
        return await OneLocationService.getCircle({
          vaultOwnerToken,
          circleId,
        });
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not load this Circle."),
        );
      }
    },
    [vaultOwnerToken],
  );

  const handleLoadNamedCircleOverview = useCallback(
    async (circleId: string): Promise<OneLocationCircleOverview> => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before opening a Circle."));
      try {
        return await OneLocationService.getCircleOverview({
          vaultOwnerToken,
          circleId,
        });
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not load this Circle."),
        );
      }
    },
    [vaultOwnerToken],
  );

  const handleLoadNamedCircleMembersPage = useCallback(
    async (
      circleId: string,
      options: { page: number; limit: number; query?: string },
    ): Promise<OneLocationCircleMemberPage> => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before opening a Circle."));
      return OneLocationService.listCircleMembersPage({
        vaultOwnerToken,
        circleId,
        ...options,
      });
    },
    [vaultOwnerToken],
  );

  const handleConnectCircleMember = useCallback(
    async (circleId: string, _memberUserId: string) => {
      // Hands off rather than sending.
      //
      // Sharing a Circle does not connect two people -- a joiner is paired with
      // whoever invited them and nobody else -- so this is a real request the
      // other person answers. It used to be sent from here directly, which
      // made this roster the one place in the app where a connection request
      // went out without the capability review that
      // `config/protected-behaviors.json` names
      // (`connect-request-asks-before-it-shares`). The review sheet lives on
      // Connect, and Circles live there now too, so the honest move is to
      // arrive at the same Circle on the surface that owns both.
      //
      // The row's "Requested"/Cancel state was also never reachable here: this
      // screen has no cancel of its own, so it showed a dead status. Connect
      // has both.
      router.push(
        `${ROUTES.CONNECT}?tab=circles&action=circle-detail&circleId=${encodeURIComponent(circleId)}`,
      );
    },
    [router],
  );

  const handleResolveNamedCircleRecipients = useCallback(
    async (
      circleId: string,
      _purpose: "location" | "sms" = "location",
    ): Promise<CircleRecipientSelection> => {
      const circle = await handleLoadNamedCircle(circleId);
      return resolveCircleRecipientSelection({
        circle,
        currentUserId: auth.userId,
      });
    },
    [auth.userId, handleLoadNamedCircle],
  );

  const handleSelectNamedCircleForShare = useCallback(
    async (circleId: string) => {
      // Removing one Circle must not clear another Circle or a direct contact.
      if (
        selectedShareCircleSelectionsRef.current.some(
          (selection) => selection.circle.id === circleId,
        )
      ) {
        setSelectedShareCircleSelections((current) =>
          current.filter((selection) => selection.circle.id !== circleId),
        );
        setShareReviewOpen(false);
        return;
      }
      // This guard is synchronous, so a double tap cannot start two roster
      // requests before React has rendered the disabled row.
      if (pendingShareCircleIdsRef.current.has(circleId)) return;

      const requestRevision = connectionGraphRefreshRevisionRef.current;
      const audienceRevision = confirmedAudienceRevisionRef.current;
      const requestGeneration = shareComposerGenerationRef.current;
      const requestOwnerUserId = auth.userId;
      pendingShareCircleIdsRef.current.add(circleId);
      setPendingShareCircleIds([...pendingShareCircleIdsRef.current]);

      setBusy("shareCircle");
      try {
        const selection = await handleResolveNamedCircleRecipients(
          circleId,
          "location",
        );
        if (
          requestRevision !== connectionGraphRefreshRevisionRef.current ||
          audienceRevision !== confirmedAudienceRevisionRef.current ||
          requestGeneration !== shareComposerGenerationRef.current ||
          requestOwnerUserId !== shareAudienceOwnerUserIdRef.current
        ) {
          return;
        }
        const recipientUserIds = selection.ready.map(
          (target) => target.recipient.userId,
        );
        if (!recipientUserIds.length) {
          const notice =
            selection.circle.memberCount <= 1
              ? `${selection.circle.name} only has you right now. Add members to this Circle before sharing, or pick someone below.`
              : `No members in ${selection.circle.name} can receive location yet. Pick someone below or invite members first.`;
          setShareCircleNotice(notice);
          throw new Error("Add members to your Circle");
        }
        setShareCircleNotice(null);
        setSelectedShareCircleSelections((current) =>
          current.some((item) => item.circle.id === selection.circle.id)
            ? current
            : [...current, selection],
        );
        setSelectedRecipientId(recipientUserIds[0] ?? "");
        setShareReviewOpen(false);
      } catch (error) {
        if (
          requestRevision !== connectionGraphRefreshRevisionRef.current ||
          audienceRevision !== confirmedAudienceRevisionRef.current ||
          requestGeneration !== shareComposerGenerationRef.current ||
          requestOwnerUserId !== shareAudienceOwnerUserIdRef.current
        ) {
          return;
        }
        toast.error(
          oneLocationErrorMessage(
            error,
            "Could not load this Circle for sharing.",
          ),
        );
      } finally {
        if (requestGeneration === shareComposerGenerationRef.current) {
          pendingShareCircleIdsRef.current.delete(circleId);
          setPendingShareCircleIds([...pendingShareCircleIdsRef.current]);
          if (!pendingShareCircleIdsRef.current.size) {
            setBusy((current) =>
              current === "shareCircle" ? null : current,
            );
          }
        }
      }
    },
    [
      auth.userId,
      handleResolveNamedCircleRecipients,
      setSelectedShareCircleSelections,
    ],
  );

  const handleCreateNamedCircle = useCallback(
    async (
      name: string,
      kind: OneLocationCircleKind,
      existingCircleId?: string,
    ): Promise<OneLocationCircleDetail> => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before creating a Circle."));
      setBusy("namedCircle");
      try {
        const circle = existingCircleId ? await OneLocationService.updateNamedCircle({
          vaultOwnerToken,
          circleId: existingCircleId,
          name,
          kind,
        }) : await OneLocationService.createNamedCircle({
          vaultOwnerToken,
          name,
          kind,
        });
        scheduleNamedCircleStateRefresh({
          notificationType: existingCircleId ? "location_circle_renamed" : "location_circle_created",
          circleId: circle.id,
        });
        // The kind, never the name — a Circle name is the user's own words and
        // often identifies a household.
        if (!existingCircleId) trackEvent("one_location_circle_created", {
          route_id: "one_location",
          result: "success",
          circle_kind: kind,
        });
        if (!existingCircleId) trackLocationFunnelStepCompleted("circle_created");
        toast.success(existingCircleId ? "Circle updated." : `${circle.name} created.`);
        return circle;
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not create the Circle."),
        );
      } finally {
        setBusy(null);
      }
    },
    [scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  const handleResolveNamedCircleCode = useCallback(
    async (code: string): Promise<OneLocationCircleInvitePreview> => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before joining a Circle."));
      setBusy("namedCircle");
      try {
        return await OneLocationService.resolveNamedCircleCode({
          vaultOwnerToken,
          code,
        });
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(
            error,
            "That Circle code is invalid or no longer available.",
          ),
        );
      } finally {
        setBusy(null);
      }
    },
    [vaultOwnerToken],
  );

  const handleRenameNamedCircle = useCallback(
    async (
      circleId: string,
      name: string,
    ): Promise<OneLocationCircleDetail> => {
      if (!vaultOwnerToken) {
        throw new Error(vaultUnlockPrompt("before changing a Circle."));
      }
      setBusy("namedCircle");
      try {
        const circle = await OneLocationService.updateNamedCircle({
          vaultOwnerToken,
          circleId,
          name,
        });
        scheduleNamedCircleStateRefresh({
          notificationType: "location_circle_renamed",
          circleId,
        });
        return circle;
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not rename the Circle."),
        );
      } finally {
        setBusy(null);
      }
    },
    [scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  const handleJoinNamedCircle = useCallback(
    async (
      code: string,
    ): Promise<{ circle: OneLocationCircleDetail; joined: boolean }> => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before joining a Circle."));
      setBusy("namedCircle");
      try {
        const result = await OneLocationService.joinNamedCircle({
          vaultOwnerToken,
          code,
        });
        trackOneLocationJourneyAction({
          action: "circle_joined",
          routeId: "one_location",
          targetType: "circle",
        });
        scheduleNamedCircleStateRefresh();
        toast.success(
          result.joined
            ? `Joined ${result.circle.name}.`
            : `${result.circle.name} is already in your Circles.`,
        );
        return result;
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not join the Circle."),
        );
      } finally {
        setBusy(null);
      }
    },
    [scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  const handleGenerateNamedCircleCode = useCallback(
    async (
      circleId: string,
      rotate = false,
    ): Promise<OneLocationCircleInviteCode> => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before inviting people."));
      if (rotate) setBusy("namedCircle");
      try {
        const inviteCode = await OneLocationService.createNamedCircleInviteCode(
          {
            vaultOwnerToken,
            circleId,
            rotate,
          },
        );
        return inviteCode;
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not create an invite code."),
        );
      } finally {
        if (rotate) setBusy(null);
      }
    },
    [vaultOwnerToken],
  );

  const handleCopyNamedCircleCode = useCallback(async (code: string) => {
    if (await copyToClipboard(code)) {
      toast.success("Code copied.");
      return;
    }
    toast.error("Could not copy the Circle code.");
  }, []);

  const handleShareNamedCircleCode = useCallback(
    async (circle: OneLocationCircleOverview, code: string) => {
      try {
        // Not window.location.origin: inside the installed iOS/Android build
        // that is a Capacitor scheme, and the link it produced was dead.
        const joinOrigin = resolveCircleJoinOrigin();
        const joinUrl = joinOrigin
          ? buildCircleJoinUrl(joinOrigin, code)
          : undefined;
        const circleLabel = circleShareLabel(circle.name);
        const delivery = await shareNamedCircleCode({
          title: `Join ${circle.name} on One`,
          // The link lives in `url` only. Repeating it inline made share targets
          // that append `url` to `text` (WhatsApp, Messages) deliver it twice.
          text: buildCircleInviteShareText({
            circleLabel,
            code,
            hasJoinLink: Boolean(joinUrl),
          }),
          dialogTitle: "Share Circle code",
          url: joinUrl,
        });
        trackOneLocationJourneyAction({
          action: "circle_code_shared",
          routeId: "one_location",
          targetType: "circle",
        });
        if (delivery === "copied") toast.success("Code copied.");
      } catch (error) {
        if (isShareCancellationError(error)) return;
        toast.error("Could not open the share sheet.");
      }
    },
    [],
  );

  // Onboarding (third screen, before the contact list): find-or-create the
  // person's first owned Circle and return its active, member-visible invite
  // code so a brand-new user can immediately copy/share a joinable code. Called
  // by the onboarding flow when the Invite screen opens. Provisioning is quiet
  // (no create/rotate toasts) since it runs implicitly during setup. The code is
  // re-readable by active members and is never persisted in client storage/URLs.
  const handlePreviewCircleCode = useCallback(
    async (code: string) => {
      const idToken = await auth.user?.getIdToken();
      if (!idToken) throw new Error("Sign in to look up a circle code.");
      const preview = await OneLocationService.previewOnboardingCircleCode({
        idToken,
        code,
      });
      return {
        name: preview.name,
        ownerDisplayName: preview.ownerDisplayName,
        memberCount: preview.memberCount,
        alreadyMember: preview.alreadyMember,
      };
    },
    [auth.user],
  );

  const handleAcceptCircleCode = useCallback(
    async (code: string) => {
      // Redeem now if a vault already exists; otherwise park it. Joining is
      // vault-gated and the vault arrives only when the setup wizard finishes,
      // so the accept and the redeem genuinely cannot be the same moment for a
      // first-run joiner.
      if (vaultOwnerToken) {
        await OneLocationService.joinNamedCircle({ vaultOwnerToken, code });
        scheduleNamedCircleStateRefresh();
        return;
      }
      if (!auth.userId || !rememberPendingCircleJoin(auth.userId, code)) {
        throw new Error(
          "We couldn't hold on to that code here. You can join from Circles once setup finishes.",
        );
      }
    },
    [auth.userId, scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  // Redeem a parked code the moment a vault token exists. Runs once per code:
  // it is cleared before the request so a rejection cannot loop, and a spent or
  // expired code simply fails closed with the circle unjoined.
  useEffect(() => {
    if (!vaultOwnerToken || !auth.userId) return;
    const pending = readPendingCircleJoin(auth.userId);
    if (!pending) return;
    // Recorded before the join is attempted: arriving on someone's circle code
    // is the viral acquisition, whether or not the code turns out to be spent.
    // Without this the invite_source dimension is never populated and viral
    // joins cannot be told apart from cold ones.
    rememberLocationInviteSource("circle_code");
    clearPendingCircleJoin(auth.userId);
    let cancelled = false;
    void OneLocationService.joinNamedCircle({ vaultOwnerToken, code: pending })
      .then((result) => {
        if (cancelled) return;
        scheduleNamedCircleStateRefresh();
        toast.success(`You joined ${result?.circle?.name ?? "the circle"}.`);
      })
      .catch(() => {
        if (cancelled) return;
        toast.error(
          "That circle code could not be used. Ask for a fresh one from Circles.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [auth.userId, scheduleNamedCircleStateRefresh, vaultOwnerToken]);

  const handlePrepareOnboardingCircleInvite =
    useCallback(async (): Promise<OnboardingCircleInvite> => {
      const ownerName = String(
        auth.user?.displayName || auth.user?.email || "",
      ).trim();
      const firstName = ownerName.split(/\s+/)[0] || "";
      const defaultCircleName = firstName
        ? `${firstName}'s Circle`
        : "My Circle";

      // No vault yet — the wizard only introduces one once /one/setup finishes,
      // so a first-run person has nothing but their sign-in. Bootstrap does the
      // same find-or-create server-side against their user id, and the Circle
      // rows it writes are the same rows the vault-gated calls below read later:
      // the vault gates access to them, it never stored them.
      if (!vaultOwnerToken) {
        const idToken = await auth.user?.getIdToken();
        if (!idToken) {
          throw new Error("Sign in to prepare your circle code.");
        }
        return OneLocationService.bootstrapOnboardingCircle({
          idToken,
          name: defaultCircleName,
        });
      }

      // Reuse the person's first owned Circle so re-entering onboarding never
      // spawns duplicates; fall back to any membership, else create one.
      //
      // Product-managed Circles are skipped, and that is load-bearing rather
      // than tidy. The SMS Circle and Trusted both arrive on their own -- the
      // second one the moment a connection is accepted, which is BEFORE most
      // people reach this screen -- so "the first Circle you own" is routinely
      // one of them. This screen then asks for its invite code, and neither has
      // one: a Circle holding everyone you are connected to must not be
      // shareable by a link, so `create_invite_code` refuses it outright and
      // the invite step failed with nothing on screen explaining why.
      let targetCircleId: string | null = null;
      try {
        const circles = await OneLocationService.listCircles(vaultOwnerToken);
        const shareable = circles.filter(
          (circle) => !circle.systemKind && !circle.isSystem,
        );
        targetCircleId =
          shareable.find((circle) => circle.role === "owner")?.id ??
          shareable[0]?.id ??
          null;
      } catch {
        // A listing hiccup shouldn't block setup — fall through to create.
        targetCircleId = null;
      }

      let circle: OneLocationCircleDetail;
      if (targetCircleId) {
        circle = await OneLocationService.getCircle({
          vaultOwnerToken,
          circleId: targetCircleId,
        });
      } else {
        circle = await OneLocationService.createNamedCircle({
          vaultOwnerToken,
          name: defaultCircleName,
          kind: "family",
        });
        scheduleNamedCircleStateRefresh();
      }

      let code = circle.activeInviteCode?.code ?? null;
      if (!code) {
        const generated = await OneLocationService.createNamedCircleInviteCode({
          vaultOwnerToken,
          circleId: circle.id,
          rotate: false,
        });
        code = generated.code;
      }
      if (!code) {
        throw new Error("Could not prepare an invite code for your circle.");
      }

      return { circleId: circle.id, circleName: circle.name, code };
    }, [auth.user, scheduleNamedCircleStateRefresh, vaultOwnerToken]);

  // Onboarding invite screen: reuse the same native/web share sheet copy the
  // Circle detail screen uses, so the shared message is consistent everywhere.
  const handleShareOnboardingCircleInvite = useCallback(
    async (invite: OnboardingCircleInvite) => {
      try {
        // See handleShareNamedCircleCode: the live origin is a Capacitor scheme
        // in the installed build, so the shared link has to come from here.
        const joinOrigin = resolveCircleJoinOrigin();
        const joinUrl = joinOrigin
          ? buildCircleJoinUrl(joinOrigin, invite.code)
          : undefined;
        const circleLabel = circleShareLabel(invite.circleName);
        const delivery = await shareNamedCircleCode({
          title: `Join ${invite.circleName} on One`,
          // Link in `url` only — see the note on handleShareNamedCircleCode.
          text: buildCircleInviteShareText({
            circleLabel,
            code: invite.code,
            hasJoinLink: Boolean(joinUrl),
          }),
          dialogTitle: "Share Circle code",
          url: joinUrl,
        });
        if (delivery === "copied") toast.success("Code copied.");
      } catch (error) {
        if (isShareCancellationError(error)) return;
        toast.error("Could not open the share sheet.");
      }
    },
    [],
  );

  // Share a Circle's invite code from a surface that only knows the circle id

  // (Check-In, SMS contacts, share composer). Loads the circle, reuses its
  // active member-visible code, and — for members allowed to view/rotate a code
  // when none is cached — generates one on demand before opening the share
  // sheet. Never fabricates a code the viewer is not permitted to see.
  const handleShareNamedCircleCodeById = useCallback(
    async (circleId: string): Promise<void> => {
      const circle = await handleLoadNamedCircle(circleId);
      const capabilities = circle.viewerCapabilities;
      const canViewInviteCode =
        capabilities?.canViewInviteCode ?? circle.role === "owner";
      const canRotateInviteCode =
        capabilities?.canRotateInviteCode ?? circle.role === "owner";
      if (!canViewInviteCode) {
        throw new Error(
          "Ask the Circle owner to share the invite code for this Circle.",
        );
      }
      let code = circle.activeInviteCode?.code ?? null;
      if (!code && canRotateInviteCode) {
        const generated = await handleGenerateNamedCircleCode(circleId, false);
        code = generated.code;
      }
      if (!code) {
        throw new Error(
          "This Circle has no invite code yet. Ask the owner to create one.",
        );
      }
      await handleShareNamedCircleCode(circle, code);
    },
    [
      handleGenerateNamedCircleCode,
      handleLoadNamedCircle,
      handleShareNamedCircleCode,
    ],
  );

  const handleRemoveNamedCircleMember = useCallback(
    async (circleId: string, memberUserId: string) => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before changing a Circle."));
      setBusy("namedCircle");
      try {
        await OneLocationService.removeNamedCircleMember({
          vaultOwnerToken,
          circleId,
          memberUserId,
        });
        trackOneLocationJourneyAction({
          action: "circle_member_removed",
          routeId: "one_location",
          targetType: "circle",
          countBucket: "1",
        });
        scheduleNamedCircleStateRefresh();
        await refreshSmsRoster();
        toast.success("Member removed.");
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not remove this member."),
        );
      } finally {
        setBusy(null);
      }
    },
    [refreshSmsRoster, scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  const handleLoadNamedCircleEligibleConnections = useCallback(
    async (circleId: string): Promise<OneLocationCircleEligibleConnections> => {
      if (!vaultOwnerToken) {
        throw new Error(vaultUnlockPrompt("before inviting people."));
      }
      try {
        return await OneLocationService.listNamedCircleEligibleConnections({
          vaultOwnerToken,
          circleId,
        });
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(
            error,
            "Could not load your eligible connections.",
          ),
        );
      }
    },
    [vaultOwnerToken],
  );

  const handleLoadNamedCircleEligibleConnectionsPage = useCallback(
    async (
      circleId: string,
      options: { page: number; limit: number; query?: string },
    ): Promise<OneLocationCircleEligibleConnectionsPage> => {
      if (!vaultOwnerToken) {
        throw new Error(vaultUnlockPrompt("before inviting people."));
      }
      try {
        return await OneLocationService.listNamedCircleEligibleConnectionsPage({
          vaultOwnerToken,
          circleId,
          ...options,
        });
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(
            error,
            "Could not load your eligible connections.",
          ),
        );
      }
    },
    [vaultOwnerToken],
  );

  const handleInviteNamedCircleConnections = useCallback(
    async (circleId: string, inviteeUserIds: string[]) => {
      if (!vaultOwnerToken) {
        throw new Error(vaultUnlockPrompt("before inviting people."));
      }
      if (!inviteeUserIds.length) return [];
      setBusy("circleMemberInvite");
      try {
        const { added: addedIds } = await OneLocationService.addNamedCircleMembers({
          vaultOwnerToken,
          circleId,
          inviteeUserIds,
        });
        if (addedIds.length > 0) {
          trackOneLocationJourneyAction({
            action: "circle_member_invited",
            routeId: "one_location",
            targetType: "circle",
            countBucket: oneLocationCountBucket(addedIds.length),
          });
        }
        scheduleNamedCircleStateRefresh();
        await refreshSmsRoster();
        return addedIds;
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not add them to the Circle."),
        );
      } finally {
        setBusy(null);
      }
    },
    [refreshSmsRoster, scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  const handleAcceptNamedCircleMemberInvite = useCallback(
    async (inviteId: string) => {
      if (!vaultOwnerToken) {
        throw new Error(vaultUnlockPrompt("before joining a Circle."));
      }
      setBusy("circleMemberInvite");
      try {
        const circle = await OneLocationService.acceptNamedCircleMemberInvite({
          vaultOwnerToken,
          inviteId,
        });
        trackOneLocationJourneyAction({
          action: "circle_joined",
          routeId: "one_location",
          targetType: "circle",
        });
        setIncomingCircleMemberInvites((current) =>
          current.filter((invite) => invite.id !== inviteId),
        );
        dispatchConsentStateChanged({
          action: "circle_member_invite_accepted",
          inviteId,
          source: "one_location_circle_member_invite",
        });
        scheduleNamedCircleStateRefresh();
        toast.success(`Joined ${circle.name}.`);
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not join the Circle."),
        );
      } finally {
        setBusy(null);
        void refreshIncomingCircleMemberInvites();
      }
    },
    [
      refreshIncomingCircleMemberInvites,
      scheduleNamedCircleStateRefresh,
      vaultOwnerToken,
    ],
  );

  const handleDeclineNamedCircleMemberInvite = useCallback(
    async (inviteId: string) => {
      if (!vaultOwnerToken) {
        throw new Error(vaultUnlockPrompt("before changing a Circle invitation."));
      }
      setBusy("circleMemberInvite");
      try {
        await OneLocationService.declineNamedCircleMemberInvite({
          vaultOwnerToken,
          inviteId,
        });
        trackOneLocationJourneyAction({
          action: "circle_invite_declined",
          routeId: "one_location",
          targetType: "circle",
        });
        setIncomingCircleMemberInvites((current) =>
          current.filter((invite) => invite.id !== inviteId),
        );
        dispatchConsentStateChanged({
          action: "circle_member_invite_declined",
          inviteId,
          source: "one_location_circle_member_invite",
        });
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(
            error,
            "Could not decline the Circle invitation.",
          ),
        );
      } finally {
        setBusy(null);
        void refreshIncomingCircleMemberInvites();
      }
    },
    [refreshIncomingCircleMemberInvites, vaultOwnerToken],
  );

  const handleCancelNamedCircleMemberInvite = useCallback(
    async (inviteId: string) => {
      if (!vaultOwnerToken) {
        throw new Error(vaultUnlockPrompt("before changing a Circle invitation."));
      }
      setBusy("circleMemberInvite");
      try {
        await OneLocationService.cancelNamedCircleMemberInvite({
          vaultOwnerToken,
          inviteId,
        });
        trackOneLocationJourneyAction({
          action: "circle_invite_cancelled",
          routeId: "one_location",
          targetType: "circle",
        });
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(
            error,
            "Could not cancel the Circle invitation.",
          ),
        );
      } finally {
        setBusy(null);
      }
    },
    [vaultOwnerToken],
  );

  const handleLeaveNamedCircle = useCallback(
    async (circleId: string) => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before leaving a Circle."));
      setBusy("namedCircle");
      try {
        await OneLocationService.leaveNamedCircle({
          vaultOwnerToken,
          circleId,
        });
        trackOneLocationJourneyAction({
          action: "circle_left",
          routeId: "one_location",
          targetType: "circle",
        });
        scheduleNamedCircleStateRefresh();
        toast.success("You left the Circle.");
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not leave the Circle."),
        );
      } finally {
        setBusy(null);
      }
    },
    [scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  const handleDeleteNamedCircle = useCallback(
    async (circleId: string) => {
      if (!vaultOwnerToken)
        throw new Error(vaultUnlockPrompt("before deleting a Circle."));
      setBusy("namedCircle");
      try {
        await OneLocationService.deleteNamedCircle({
          vaultOwnerToken,
          circleId,
        });
        trackOneLocationJourneyAction({
          action: "circle_deleted",
          routeId: "one_location",
          targetType: "circle",
        });
        scheduleNamedCircleStateRefresh({
          notificationType: "location_circle_deleted",
          circleId,
        });
        toast.success("Circle deleted.");
      } catch (error) {
        throw new Error(
          oneLocationErrorMessage(error, "Could not delete the Circle."),
        );
      } finally {
        setBusy(null);
      }
    },
    [scheduleNamedCircleStateRefresh, vaultOwnerToken],
  );

  const prepareNamedCircleShare = useCallback(
    async (circleId: string, recipientUserId: string): Promise<boolean> => {
      const owner = auth.userId;
      const revision = connectionGraphRefreshRevisionRef.current;
      const generation = shareComposerGenerationRef.current;
      const audienceRevision = confirmedAudienceRevisionRef.current;
      const isCurrent = () => owner === shareAudienceOwnerUserIdRef.current &&
        revision === connectionGraphRefreshRevisionRef.current &&
        audienceRevision === confirmedAudienceRevisionRef.current &&
        generation === shareComposerGenerationRef.current;
      setBusy("shareCircle");
      try {
        const selection = await handleResolveNamedCircleRecipients(
          circleId,
          "location",
        );
        if (!isCurrent()) return false;
        const target = selection.ready.find(
          ({ recipient }) => recipient.userId === recipientUserId,
        );
        if (!target) {
          throw new Error(
            "This Circle member is not ready to receive location yet.",
          );
        }
        setNamedCircleShareContext({
          circleId: selection.circle.id,
          circleName: selection.circle.name,
          recipientUserIds: [target.recipient.userId],
          recipients: [target.recipient],
        });
        setSelectedRecipientId(target.recipient.userId);
        setSelectedRecipientIds([target.recipient.userId]);
        setShareReviewOpen(false);
        setShareDurationHours(ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS);
        setShareMessage("");
        return true;
      } catch (error) {
        if (!isCurrent()) return false;
        toast.error(
          oneLocationErrorMessage(
            error,
            "Could not prepare this member for sharing.",
          ),
        );
        return false;
      } finally {
        if (generation === shareComposerGenerationRef.current) setBusy(null);
      }
    },
    [auth.userId, handleResolveNamedCircleRecipients, setSelectedRecipientIds],
  );

  const clearNamedCircleShareContext = useCallback(() => {
    setNamedCircleShareContext(null);
    setSelectedShareCircleSelections((current) =>
      current.length ? [] : current,
    );
  }, [setSelectedShareCircleSelections]);

  const handleRevokePublicInvite = useCallback(
    async (invite: OneLocationPublicInvite, context?: LocalOnboardingActionContext): Promise<LocalOnboardingActionResult> => {
      if (!vaultOwnerToken || !auth.userId) return {status:"blocked",summary:vaultUnlockPrompt("to revoke the public link.")};
      const owner=auth.userId;
      const current=()=>shareAudienceOwnerUserIdRef.current===owner && !context?.signal?.aborted;
      if (!current()) return {status:"blocked",summary:"The command was canceled."};
      if (context && (!context.operationId || context.preparedBinding?.owner !== owner))
        return {status:"blocked",summary:"Review this public link again."};
      const lease = publicLinkOperations.current.begin(owner);
      if (!lease) return {status:"blocked",summary:"A public-link operation is still finishing. Review its result first."};
      setBusy("publicRevoke");
      try {
        const result=await OneLocationService.revokePublicInvite({
          vaultOwnerToken,
          inviteId: invite.id,
          commandOperationId:context?.operationId,commandBinding:context?.preparedBinding,
        });
        if (context?.operationId) verifyPublicLinkReceipt(result.operationReceipt,context.operationId,result,"revoke");
        if (!current()) return {status:"failed",summary:"The command changed. Review the link after unlocking."};
        if (result.status!=="revoked") throw Error("The service did not confirm revocation.");
        trackOneLocationJourneyAction({
          action: "public_link_revoked",
          routeId: "one_location",
          targetType: "public",
        });
        scheduleOneLocationStateRefresh("location_public_invite_revoked");
        setCreatedPublicInvite(null);
        setStateEntry((current) =>
          current?.userId === auth.userId
            ? {
                ...current,
                state: {
                  ...current.state,
                  publicInvites: (current.state.publicInvites ?? []).filter(
                    (existing) => existing.id !== invite.id,
                  ),
                },
              }
            : current,
        );
        toast.success("Public location link revoked.");
        return {status:"succeeded",summary:"Public location link revoked."};
      } catch (error) {
        trackOneLocationJourneyAction({
          action: "public_link_revoked",
          result: "error",
          routeId: "one_location",
          targetType: "public",
        });
        if (context) return {status:"failed",summary:oneLocationErrorMessage(error,"The link outcome needs review. Open Links before retrying.")};
        toast.error(
          oneLocationErrorMessage(
            error,
            "Could not revoke public location link. Try again.",
          ),
          { id: "one-location-public-link" },
        );
        return {status:"failed",summary:"Could not revoke the public link."};
      } finally {
        publicLinkOperations.current.finish(owner, lease);
        setBusy((value) => (value === "publicRevoke" ? null : value));
      }
    },
    [auth.userId, scheduleOneLocationStateRefresh, vaultOwnerToken],
  );

  /**
   * Approve one incoming request: grant, then publish the first encrypted
   * point to the person who asked.
   *
   * Shared by the Approve button and by auto-approve, so both take exactly the
   * same path -- the automatic one differs only in what it says afterwards and
   * in not claiming the screen's `busy` slot, which belongs to whatever the
   * person is doing with their hands.
   */
  const approveAccessRequest = useCallback(
    async (
      request: OneLocationAccessRequest,
      options?: {
        automatic?: boolean;
        durationHoursOverride?: number;
        durationModeOverride?: OneLocationShareDurationMode;
        expectedRequestRevision?: number;
      },
    ): Promise<boolean> => {
      if (!vaultOwnerToken) return false;
      const automatic = options?.automatic === true;
      const cachedRequester = recipients.find(
        (recipient) => recipient.userId === request.requesterUserId,
      );
      if (!automatic) setBusy("approve");
      try {
        // Grant what they asked for. The owner is answering a request that
        // named an amount -- their own duration control belongs to shares
        // THEY start, and reading it here is how a person who asked for four
        // hours silently got one. Fall back to the owner's control only when
        // the ask carried no amount (older clients, referral requests).
        const requested = resolveRequestApprovalDuration(request, Number(durationHours));
        const approvedHours =
          options?.durationHoursOverride ?? requested.hours;
        const approvedMode =
          options?.durationModeOverride ?? requested.mode;
        const response = await OneLocationService.approveRequest({
          vaultOwnerToken,
          requestId: request.id,
          approvalMode: automatic ? "automatic" : "manual",
          // Automatic approval answers the locked request exactly; only a
          // manual owner action may override its duration.
          durationHours: automatic ? undefined : approvedHours,
          durationMode: automatic ? undefined : approvedMode,
          expectedRequestRevision: options?.expectedRequestRevision,
          autoApproveRuleVersion: automatic
            ? autoApprovePreference.ruleVersion
            : undefined,
        });
        scheduleOneLocationStateRefresh("location_access_approved");
        if (
          response.recipient &&
          (response.recipient.userId !== response.grant.recipientUserId ||
            response.recipient.keyId !== response.grant.recipientKeyId)
        ) {
          throw new Error("Approval key changed. Refresh and try again.");
        }
        const requester = response.recipient ?? cachedRequester;
        if (
          !requester?.keyId ||
          !requester.publicKeyJwk ||
          requester.userId !== response.grant.recipientUserId ||
          requester.keyId !== response.grant.recipientKeyId
        ) {
          throw new Error("Approval key changed. Refresh and try again.");
        }
        if (
          automatic &&
          (!automaticPrivatePublishingAllowedRef.current ||
            readOneLocationControlState(auth.userId).paused)
        ) {
          toast.success("Approved. Location stays paused.");
          return true;
        }
        try {
          await publishEnvelopeWithRetry(response.grant, requester, "manual");
        } catch (publishError) {
          if (response.grant?.id) {
            await OneLocationService.revokeGrant({
              vaultOwnerToken,
              grantId: response.grant.id,
            }).catch(() => undefined);
            scheduleOneLocationStateRefresh("location_access_approve_rollback");
          }
          throw publishError;
        }
        trackOneLocationJourneyAction({
          action: "location_request_fulfilled",
          routeId: "one_location",
          targetType: "person",
        });
        // Name the person. An automatic approval is still a share starting
        // without a tap, so it has to be legible as it happens rather than
        // discoverable later in a list.
        toast.success(
          automatic
            ? `Shared with ${recipientLabel(requester)} automatically.`
            : "Request approved and encrypted update published.",
        );
        // Non-blocking, per the latency fix on main: the approval is already
        // done and published, and holding the button through a full state
        // reload only makes it feel slower than it is.
        return true;
      } catch (error) {
        trackOneLocationJourneyAction({
          action: "location_request_fulfilled",
          result: "error",
          routeId: "one_location",
          targetType: "person",
        });
        toast.error(
          error instanceof Error
            ? error.message
            : automatic
              ? "Could not auto-approve request."
              : "Could not approve request.",
        );
        return false;
      } finally {
        if (!automatic) setBusy(null);
      }
    },
    [
      durationHours,
      autoApprovePreference.ruleVersion,
      auth.userId,
      publishEnvelopeWithRetry,
      recipients,
      scheduleOneLocationStateRefresh,
      vaultOwnerToken,
    ],
  );

  const handleApprove = useCallback(
    async (
      request: OneLocationAccessRequest,
      options?: {
        durationHoursOverride?: number;
        durationModeOverride?: OneLocationShareDurationMode;
        expectedRequestRevision?: number;
      },
    ) => {
      return approveAccessRequest(request, options);
    },
    [approveAccessRequest],
  );

  /**
   * Requests this device has already put through auto-approve, so a failure
   * (or the refresh that follows a success) cannot start the same approval a
   * second time. Attempted, not succeeded: a request that failed once will
   * keep failing, and retrying it on every state change would spam the person
   * with the same error until they gave up on the screen.
   */
  const autoApprovedRequestIdsRef = useRef<Set<string>>(new Set());
  const autoApproveRequestInFlightRef = useRef(false);
  const autoApprovePreferenceMutationRef = useRef(false);
  useEffect(() => {
    // A different account carries different standing permission.
    autoApprovedRequestIdsRef.current = new Set();
  }, [auth.userId]);

  useEffect(() => {
    // Approving needs vault authority anyway, so a locked vault is not a
    // separate policy decision -- it simply cannot proceed.
    if (!vaultOwnerToken) return;
    if (autoApproveRequestInFlightRef.current) return;
    if (
      !Number.isInteger(autoApprovePreference.ruleVersion) ||
      autoApprovePreference.ruleVersion < 1
    ) {
      return;
    }
    const approvable = selectAutoApprovableRequests({
      pendingRequests: pendingOwnerRequests,
      enabled: autoApprovePreference.enabled,
      enabledAt: autoApprovePreference.enabledAt,
      expiresAt: autoApprovePreference.expiresAt,
      scope: autoApprovePreference.scope,
      paused: locationControl.paused,
      alreadyAttemptedIds: autoApprovedRequestIdsRef.current,
    });
    if (approvable.length === 0) return;

    // Start one request only. Its terminal refresh re-runs this effect for the
    // next one against the current server rule. A queued client-side batch
    // could otherwise continue after the owner turned the rule off or changed
    // its scope.
    const [request] = approvable;
    if (!request) return;
    autoApprovedRequestIdsRef.current.add(request.id);
    autoApproveRequestInFlightRef.current = true;
    void approveAccessRequest(request, { automatic: true }).finally(() => {
      autoApproveRequestInFlightRef.current = false;
    });
  }, [
    approveAccessRequest,
    autoApprovePreference.enabled,
    autoApprovePreference.enabledAt,
    autoApprovePreference.expiresAt,
    autoApprovePreference.scope,
    autoApprovePreference.ruleVersion,
    locationControl.paused,
    pendingOwnerRequests,
    vaultOwnerToken,
  ]);

  const handleDeny = useCallback(
    async (requestId: string) => {
      if (!vaultOwnerToken) return false;
      setBusy("deny");
      try {
        await OneLocationService.denyRequest({ vaultOwnerToken, requestId });
        trackOneLocationJourneyAction({
          action: "location_request_denied",
          routeId: "one_location",
          targetType: "person",
        });
        scheduleOneLocationStateRefresh("location_access_denied");
        return true;
      } catch (error) {
        trackOneLocationJourneyAction({
          action: "location_request_denied",
          result: "error",
          routeId: "one_location",
          targetType: "person",
        });
        toast.error(
          error instanceof Error ? error.message : "Could not deny request.",
        );
        return false;
      } finally {
        setBusy(null);
      }
    },
    [scheduleOneLocationStateRefresh, vaultOwnerToken],
  );

  const handleRefer = useCallback(
    async (grant: OneLocationGrant) => {
      if (!vaultOwnerToken) return;
      const target = referralTargets[grant.id];
      if (!target) return;
      setBusy("refer");
      try {
        await OneLocationService.referRecipient({
          vaultOwnerToken,
          grantId: grant.id,
          referredUserId: target,
        });
        toast.success("Referral sent as an owner approval request.");
        void refresh().catch(() => null);
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not refer recipient.",
        );
      } finally {
        setBusy(null);
      }
    },
    [referralTargets, refresh, vaultOwnerToken],
  );

  const trackRecommendationSelection = useCallback(
    (
      recipient: OneLocationRecipient,
      action: ShareMode,
      selectionSurface: OneLocationSelectionSurface,
      selectedCount: number,
    ) => {
      trackEvent(
        "one_location_recommendation_selected",
        {
          route_id: "one_location",
          action,
          result: "success",
          selection_surface: selectionSurface,
          recommendation_category:
            recipient.recommendationCategory ?? "unknown",
          recommendation_tier: recipient.recommendationTier ?? "unknown",
          selected_count: selectedCount,
          can_receive_location: recipient.canReceiveLocation,
        },
        {
          dedupeKey: `one_location_recommendation_selected:${action}:${selectionSurface}:${recipient.recommendationRank ?? "rankless"}:${selectedCount}`,
        },
      );
    },
    [],
  );

  const startShareComposer = useCallback(
    (initialRecipientId?: string) => {
      const recipientId = initialRecipientId?.trim() || "";
      resetShareComposer(recipientId || undefined);
      if (!recipientId) return;
      const recipient = rankedRecipients.find(
        (item) => item.userId === recipientId,
      );
      if (recipient) {
        trackRecommendationSelection(recipient, "share", "section_list", 1);
      }
    },
    [rankedRecipients, resetShareComposer, trackRecommendationSelection],
  );

  const addShareRecipient = useCallback(
    (
      recipientId: string,
      selectionSurface: OneLocationSelectionSurface = "select_menu",
    ) => {
      const recipient = rankedRecipients.find(
        (item) => item.userId === recipientId,
      );
      const nextSelectedIds = setSelectedRecipientIds((current) =>
        addSelectedId(current, recipientId),
      );
      setSelectedRecipientId(recipientId);
      setShareReviewOpen(false);
      setShareCircleNotice(null);
      if (recipient) {
        trackRecommendationSelection(
          recipient,
          "share",
          selectionSurface,
          nextSelectedIds.length,
        );
      }
    },
    [rankedRecipients, setSelectedRecipientIds, trackRecommendationSelection],
  );
  const toggleShareRecipient = useCallback(
    (
      recipientId: string,
      selectionSurface: OneLocationSelectionSurface = "quick_circle",
    ) => {
      const recipient = rankedRecipients.find(
        (item) => item.userId === recipientId,
      );
      const nextSelectedIds = setSelectedRecipientIds((current) =>
        toggleSelectedId(current, recipientId),
      );
      setSelectedRecipientId(recipientId);
      setShareReviewOpen(false);
      setShareCircleNotice(null);
      if (recipient) {
        trackRecommendationSelection(
          recipient,
          "share",
          selectionSurface,
          nextSelectedIds.length,
        );
      }
    },
    [rankedRecipients, setSelectedRecipientIds, trackRecommendationSelection],
  );
  const removeShareRecipient = useCallback(
    (recipientId: string) => {
      const nextSelectedIds = setSelectedRecipientIds((current) =>
        current.filter((selectedId) => selectedId !== recipientId),
      );
      setSelectedRecipientId((current) =>
        current === recipientId ? nextSelectedIds[0] || "" : current,
      );
      setShareReviewOpen(false);
    },
    [setSelectedRecipientIds],
  );
  const addRequestOwner = useCallback(
    (
      recipientId: string,
      selectionSurface: OneLocationSelectionSurface = "select_menu",
    ) => {
      const recipient = rankedRecipients.find(
        (item) => item.userId === recipientId,
      );
      setSelectedRequestOwnerId(recipientId);
      // Functional update: a multi-person voice turn can resolve several
      // names in one handler invocation and call this once per person
      // before React re-renders. Computing the next array from the closed-
      // over `selectedRequestOwnerIds` (as this used to) would have every
      // call in that batch read the same stale array and overwrite each
      // other, silently keeping only the last person selected.
      setSelectedRequestOwnerIds((current) =>
        addSelectedId(current, recipientId),
      );
      if (recipient) {
        trackRecommendationSelection(
          recipient,
          "request",
          selectionSurface,
          addSelectedId(selectedRequestOwnerIds, recipientId).length,
        );
      }
    },
    [rankedRecipients, selectedRequestOwnerIds, trackRecommendationSelection],
  );
  const toggleRequestOwner = useCallback(
    (
      recipientId: string,
      selectionSurface: OneLocationSelectionSurface = "quick_circle",
    ) => {
      const recipient = rankedRecipients.find(
        (item) => item.userId === recipientId,
      );
      const nextSelectedIds = toggleSelectedId(
        selectedRequestOwnerIds,
        recipientId,
      );
      setSelectedRequestOwnerId(recipientId);
      setSelectedRequestOwnerIds(nextSelectedIds);
      if (recipient) {
        trackRecommendationSelection(
          recipient,
          "request",
          selectionSurface,
          nextSelectedIds.length,
        );
      }
    },
    [rankedRecipients, selectedRequestOwnerIds, trackRecommendationSelection],
  );
  const removeRequestOwner = useCallback(
    (recipientId: string) => {
      const nextSelectedIds = selectedRequestOwnerIds.filter(
        (selectedId) => selectedId !== recipientId,
      );
      setSelectedRequestOwnerIds(nextSelectedIds);
      setSelectedRequestOwnerId((current) =>
        current === recipientId ? nextSelectedIds[0] || "" : current,
      );
    },
    [selectedRequestOwnerIds],
  );

  // Private Check-In is an explicit second consent stage after optional nearby
  // presence. It shares live location only with the trusted contacts selected
  // on that screen, using the normal per-recipient grant + encrypted envelope
  // pipeline. A successful nearby check-in never authorizes this private share.
  const privateCheckInEnvelopeCacheRef = useRef(
    new Map<string, OneLocationEncryptedEnvelope>(),
  );
  useEffect(() => {
    privateCheckInEnvelopeCacheRef.current.clear();
  }, [auth.userId]);
  const discardPrivateCheckInOperation = useCallback(
    (operationId: string | null) => {
      const ownerPrefix = `${auth.userId ?? "anonymous"}:`;
      const operationPrefix = operationId
        ? `${ownerPrefix}${operationId}:`
        : ownerPrefix;
      for (const cacheKey of privateCheckInEnvelopeCacheRef.current.keys()) {
        if (cacheKey.startsWith(operationPrefix)) {
          privateCheckInEnvelopeCacheRef.current.delete(cacheKey);
        }
      }
    },
    [auth.userId],
  );

  const handleCheckIn = useCallback(
    async (request: PrivateCheckInRequest): Promise<PrivateCheckInResult> => {
      const {
        recipientIds,
        durationHours: durationHoursValue,
      } = request;
      const recipientPool = request.recipientSnapshots ?? sosActionRecipients;
      const selected = recipientPool
        .filter((recipient) => recipientIds.includes(recipient.userId))
        .filter(isShareReadyRecipient);
      const failedSelection: PrivateCheckInResult = {
        succeededRecipientIds: [],
        failedRecipientIds: recipientIds,
      };
      if (!vaultOwnerToken || locationPermissionBlocksSharing(permission)) {
        toast.error("Location permission is required to check in.", {
          id: "one-location-permission",
        });
        return failedSelection;
      }
      if (!selected.length || selected.length !== new Set(recipientIds).size) {
        toast.error(
          "Select at least one trusted contact who is ready to receive your location.",
        );
        return failedSelection;
      }
      const owner = auth.userId;
      const current = () => Boolean(owner && owner === shareAudienceOwnerUserIdRef.current && !request.commandSignal?.aborted
        && (!request.commandOperationId || request.commandOwner === owner));
      if (!owner || !current()) return failedSelection;
      const lease = checkInOperations.current.begin(owner);
      if (!lease) return failedSelection;
      setBusy("share");
      let succeededRecipientIds: string[] = [];
      const incomplete = () => ({ succeededRecipientIds, failedRecipientIds: recipientIds.filter((id)=>!succeededRecipientIds.includes(id)) });
      try {
        const readiness = await ensureForegroundLocationReady({
          capturePoint: false,
          autoOpenSettings: true,
          // Prints its own message below.
          announce: false,
        });
        if (!current()) return incomplete();
        // The location shown on the consent screen is the only point this
        // operation may encrypt; permission is rechecked without recapturing.
        if (!readiness.ready) {
          toast.error("Location permission is required to check in.", {
            id: "one-location-permission",
          });
          return failedSelection;
        }
        const result = await executePrivateCheckIn({
          ownerId: owner, token: vaultOwnerToken, request, recipients: selected,
          envelopeCache: privateCheckInEnvelopeCacheRef.current, isCurrent: current,
        });
        succeededRecipientIds = result.succeededRecipientIds;
        if (!current()) return incomplete();
        const { failedRecipientIds } = result;
        const successCount = succeededRecipientIds.length;
        const failureCount = failedRecipientIds.length;
        trackLocationShareConfirmed({
          route_id: "one_location",
          result: oneLocationEventResult(successCount, failureCount),
          selected_count: selected.length,
          success_count: successCount,
          failure_count: failureCount,
          duration_bucket: oneLocationDurationBucket(durationHoursValue),
          review_required: false,
        });
        // Emitted alongside the share event, not instead of it: a check-in *is*
        // a recipient-scoped share and still counts toward activation, but
        // without its own event Check-In and live sharing are indistinguishable
        // in reporting, so we cannot tell which feature people actually use.
        trackEvent("one_location_check_in_completed", {
          route_id: "one_location",
          result: oneLocationEventResult(successCount, failureCount),
          selected_count: selected.length,
          success_count: successCount,
          failure_count: failureCount,
          circle_targeted: Boolean(request.sourceCircleId),
        });
        if (failureCount === 0) {
          toast.success(
            `Checked in with ${peopleCountLabel(selected.length)}.`,
          );
          // Closes the Check-In flow and returns to its authored source.
          setShareCompletedTick((value) => value + 1);
        } else if (successCount > 0) {
          toast.warning(
            `Shared with ${peopleCountLabel(successCount)}. Retry ${peopleCountLabel(failureCount)}.`,
          );
        } else {
          toast.error(
            "Could not share with the selected people. Please retry.",
          );
        }
        void refresh().catch((refreshError) => {
          console.warn(
            "[OneLocationAgent] Private check-in state refresh failed.",
            refreshError,
          );
        });
        return result;
      } catch (error) {
        const remainingRecipientIds = selected
          .map((recipient) => recipient.userId)
          .filter(
            (recipientId) => !succeededRecipientIds.includes(recipientId),
          );
        if (!current()) return incomplete();
        trackLocationShareConfirmed({
          route_id: "one_location",
          result: oneLocationEventResult(
            succeededRecipientIds.length,
            remainingRecipientIds.length || 1,
          ),
          selected_count: selected.length,
          success_count: succeededRecipientIds.length,
          failure_count: remainingRecipientIds.length || 1,
          duration_bucket: oneLocationDurationBucket(durationHoursValue),
          review_required: false,
        });
        trackEvent("one_location_check_in_completed", {
          route_id: "one_location",
          result: oneLocationEventResult(
            succeededRecipientIds.length,
            remainingRecipientIds.length || 1,
          ),
          selected_count: selected.length,
          success_count: succeededRecipientIds.length,
          failure_count: remainingRecipientIds.length || 1,
          circle_targeted: Boolean(request.sourceCircleId),
        });
        toast.error(
          error instanceof Error ? error.message : "Could not check in.",
        );
        return {
          succeededRecipientIds,
          failedRecipientIds: remainingRecipientIds,
        };
      } finally {
        if (checkInOperations.current.finish(owner,lease) && current()) setBusy((value)=>value === "share" ? null : value);
      }
    },
    [
      auth.userId,
      vaultOwnerToken,
      permission,
      sosActionRecipients,
      ensureForegroundLocationReady,
      refresh,
    ],
  );

  const handleDriveTo = useCallback(
    async (
      destination: DriveDestination,
      recipientIds: string[],
      durationHoursValue: string,
      shareKind?: string,
    ) => {
      if (!vaultOwnerToken || locationPermissionBlocksSharing(permission)) {
        toast.error("Location permission is required to share your drive.", {
          id: "one-location-permission",
        });
        return;
      }
      const selected = sosActionRecipients
        .filter((recipient) => recipientIds.includes(recipient.userId))
        .filter(isShareReadyRecipient);
      if (!selected.length) {
        toast.error(
          "Select at least one trusted contact who is ready to receive your location.",
        );
        return;
      }
      setBusy("driveTo");
      try {
        if (pendingPrecisionUpdateRef.current) {
          await pendingPrecisionUpdateRef.current.catch(() => undefined);
        }
        const readiness = await ensureForegroundLocationReady({
          capturePoint: true,
          autoOpenSettings: true,
          // Prints its own message below.
          announce: false,
        });
        if (!readiness.ready || !readiness.point) {
          toast.error("Couldn't get your location — drive not shared.");
          return;
        }
        const sharePreference: LocationPublishPrecision =
          LocationAccountSettingsResource.peek(auth.userId).settings?.precision ??
          "precise";
        const sharePrecision = resolvePublishPrecision({
          preference: sharePreference,
        });
        const point =
          sharePrecision === "precise"
            ? readiness.point
            : coarsenPoint(readiness.point, sharePrecision);
        const durationHoursNum = Number(durationHoursValue) || 1;

        // Initial ETA (best-effort; the share still works without it).
        let etaSeconds: number | null = null;
        let distanceMeters: number | null = null;
        try {
          const eta = await OneLocationService.routeEta({
            vaultOwnerToken,
            originLat: point.latitude,
            originLng: point.longitude,
            destLat: destination.latitude,
            destLng: destination.longitude,
          });
          etaSeconds = eta.etaSeconds;
          distanceMeters = eta.distanceMeters;
        } catch {
          // ETA unavailable — proceed with destination only.
        }

        const etaComputedAt = new Date().toISOString();
        const drive: DriveSharePayload = {
          destination,
          etaSeconds,
          distanceMeters,
          etaComputedAt,
        };
        const drivePoint: PlainLocationPoint = { ...point, drive };
        const grantIds = new Set<string>();

        for (const recipient of selected) {
          const grant = await OneLocationService.createGrant({
            vaultOwnerToken,
            recipientUserId: recipient.userId,
            recipientKeyId: recipient.keyId,
            durationHours: durationHoursNum,
            reason: "drive_to",
            ...(shareKind ? { shareKind } : {}),
          });
          await publishEnvelopeWithRetry(
            grant,
            recipient,
            "manual",
            drivePoint,
          );
          grantIds.add(grant.id);
        }

        driveSessionRef.current = {
          grantIds,
          destination,
          etaSeconds,
          distanceMeters,
          etaComputedAt,
          lastEtaPoint: point,
          lastEtaAt: Date.now(),
        };
        // Persist the session so the live ETA survives a refresh/remount — the
        // watch loop rehydrates it on mount and keeps attaching the ETA payload.
        if (auth.userId) {
          void saveDriveSession(auth.userId, {
            grantIds: [...grantIds],
            destination,
            etaSeconds,
            distanceMeters,
            etaComputedAt,
          });
        }

        toast.success(
          `Sharing your drive with ${peopleCountLabel(selected.length)}.`,
        );
        setShareCompletedTick((value) => value + 1);
        void refresh().catch(() => null);
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not share your drive.",
        );
      } finally {
        setBusy(null);
      }
    },
    [
      vaultOwnerToken,
      permission,
      sosActionRecipients,
      ensureForegroundLocationReady,
      publishEnvelopeWithRetry,
      refresh,
      auth.userId,
    ],
  );

  // "I'm on my way" — helper-side reverse share: when a helper receives a
  // Pick Me Up grant they tap "I'm on my way" which drives this handler. It
  // creates a drive-style grant back to the requester (the grant owner) so the
  // requester can watch the helper approaching their pickup point in real time.
  const _handleImOnMyWay = useCallback(
    async (grant: OneLocationGrant) => {
      // grant.ownerUserId is the REQUESTER (who asked for the pickup); we (the
      // helper) share our live drive to their pickup point.
      const requesterUserId = String(grant.ownerUserId || "").trim();
      const point = decryptedPoints[grant.id];
      if (!requesterUserId || !point) {
        toast.error("Can't start yet — open their pickup first.");
        return;
      }
      const destination: DriveDestination = {
        label: `${receivedGrantOwnerLabel(grant)} · pickup`,
        latitude: point.latitude,
        longitude: point.longitude,
      };
      await handleDriveTo(
        destination,
        [requesterUserId],
        "4",
        "pickup_enroute",
      );
    },
    [decryptedPoints, handleDriveTo],
  );

  // Pick Me Up quick action (INBOUND help): share your LIVE location + a pickup
  // message so a trusted person can drive straight to you and watch you until
  // they arrive. Reuses the exact encrypted share pipeline (createGrant +
  // publish) as Check-In — no new crypto, no new consent surface. The live
  // foreground watch keeps the recipient's map moving as you (or they) move, and
  // sharing auto-expires when the timer ends. The pickup message rides along as
  // the grant reason so it surfaces in the recipient's notification
  // ("<You>: I need a ride now — please pick me up ASAP.").
  const _handlePickMeUp = useCallback(
    async (
      recipientIds: string[],
      durationHoursValue: string,
      messageValue?: string,
      pickupPoint?: { latitude: number; longitude: number; label?: string },
    ) => {
      if (!vaultOwnerToken || locationPermissionBlocksSharing(permission)) {
        toast.error("Location permission is required to request a pickup.", {
          id: "one-location-permission",
        });
        return;
      }
      const selected = sosActionRecipients
        .filter((recipient) => recipientIds.includes(recipient.userId))
        .filter(isShareReadyRecipient);
      if (!selected.length) {
        toast.error(
          "Select at least one trusted contact who is ready to receive your location.",
        );
        return;
      }
      const pickupMessage =
        (messageValue || "").trim().slice(0, 160) || undefined;
      setBusy("share");
      let successCount = 0;
      try {
        let point: PlainLocationPoint;
        if (pickupPoint) {
          // Adjusted fixed spot: share exactly this point (kept fixed by the watch loop).
          point = {
            latitude: pickupPoint.latitude,
            longitude: pickupPoint.longitude,
            capturedAt: new Date().toISOString(),
            sourcePlatform: "web",
          };
        } else {
          const readiness = await ensureForegroundLocationReady({
            capturePoint: true,
            autoOpenSettings: true,
            // Prints its own message below.
            announce: false,
          });
          if (!readiness.ready || !readiness.point) {
            toast.error(
              "Couldn't get your location — pickup request not sent.",
            );
            return;
          }
          point = readiness.point;
        }
        const durationHoursNum = Number(durationHoursValue) || 1;
        for (const recipient of selected) {
          const grant = await OneLocationService.createGrant({
            vaultOwnerToken,
            recipientUserId: recipient.userId,
            recipientKeyId: recipient.keyId,
            durationHours: durationHoursNum,
            reason: pickupMessage,
            shareKind: "pick_me_up",
          });
          // Anchor the grant to the fixed-pickup session BEFORE publishing so a
          // mid-publish failure can't leave a created grant drifting to live GPS
          // when the user chose a fixed spot.
          if (pickupPoint) {
            pickupSessionRef.current.set(grant.id, point);
          }
          await publishEnvelopeWithRetry(grant, recipient, "manual", point);
          successCount += 1;
        }
        trackLocationShareConfirmed({
          route_id: "one_location",
          result: oneLocationEventResult(successCount, 0),
          selected_count: selected.length,
          success_count: successCount,
          failure_count: 0,
          duration_bucket: oneLocationDurationBucket(durationHoursValue),
          review_required: false,
        });
        toast.success(
          `Pickup requested from ${peopleCountLabel(selected.length)}. They can see you live.`,
        );
        setShareCompletedTick((value) => value + 1);
        void refresh().catch(() => null);
      } catch (error) {
        const failureCount = selected.length - successCount || 1;
        trackLocationShareConfirmed({
          route_id: "one_location",
          result: oneLocationEventResult(successCount, failureCount),
          selected_count: selected.length,
          success_count: successCount,
          failure_count: failureCount,
          duration_bucket: oneLocationDurationBucket(durationHoursValue),
          review_required: false,
        });
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not request a pickup.",
        );
      } finally {
        setBusy(null);
      }
    },
    [
      vaultOwnerToken,
      permission,
      sosActionRecipients,
      ensureForegroundLocationReady,
      publishEnvelopeWithRetry,
      refresh,
    ],
  );

  // Safe Arrival quick action (OUTBOUND peace-of-mind): share your live journey
  // + live ETA to a destination until you arrive, so trusted people can watch
  // you get there safely. Mirrors handleDriveTo exactly (destination + ETA ride
  // INSIDE the encrypted envelope, and the drive session drives live ETA
  // recomputation via the foreground watch) — it is the same proven live-share
  // pipeline with an arrival-focused framing and its own busy key + note.
  const _handleSafeArrival = useCallback(
    async (
      destination: DriveDestination,
      recipientIds: string[],
      durationHoursValue: string,
      messageValue?: string,
    ) => {
      if (!vaultOwnerToken || locationPermissionBlocksSharing(permission)) {
        toast.error("Location permission is required to share your arrival.", {
          id: "one-location-permission",
        });
        return;
      }
      const selected = sosActionRecipients
        .filter((recipient) => recipientIds.includes(recipient.userId))
        .filter(isShareReadyRecipient);
      if (!selected.length) {
        toast.error(
          "Select at least one trusted contact who is ready to receive your location.",
        );
        return;
      }
      const arrivalMessage =
        (messageValue || "").trim().slice(0, 160) || undefined;
      setBusy("safeArrival");
      try {
        if (pendingPrecisionUpdateRef.current) {
          await pendingPrecisionUpdateRef.current.catch(() => undefined);
        }
        const readiness = await ensureForegroundLocationReady({
          capturePoint: true,
          autoOpenSettings: true,
          // Prints its own message below.
          announce: false,
        });
        if (!readiness.ready || !readiness.point) {
          toast.error(
            "Couldn't get your location — arrival watch not started.",
          );
          return;
        }
        const sharePreference: LocationPublishPrecision =
          LocationAccountSettingsResource.peek(auth.userId).settings?.precision ??
          "precise";
        const sharePrecision = resolvePublishPrecision({
          preference: sharePreference,
        });
        const point =
          sharePrecision === "precise"
            ? readiness.point
            : coarsenPoint(readiness.point, sharePrecision);
        const durationHoursNum = Number(durationHoursValue) || 1;

        // Initial ETA (best-effort; the share still works without it).
        let etaSeconds: number | null = null;
        let distanceMeters: number | null = null;
        try {
          const eta = await OneLocationService.routeEta({
            vaultOwnerToken,
            originLat: point.latitude,
            originLng: point.longitude,
            destLat: destination.latitude,
            destLng: destination.longitude,
          });
          etaSeconds = eta.etaSeconds;
          distanceMeters = eta.distanceMeters;
        } catch {
          // ETA unavailable — proceed with destination only.
        }

        const etaComputedAt = new Date().toISOString();
        const drive: DriveSharePayload = {
          destination,
          etaSeconds,
          distanceMeters,
          etaComputedAt,
        };
        const drivePoint: PlainLocationPoint = { ...point, drive };
        const grantIds = new Set<string>();

        for (const recipient of selected) {
          const grant = await OneLocationService.createGrant({
            vaultOwnerToken,
            recipientUserId: recipient.userId,
            recipientKeyId: recipient.keyId,
            durationHours: durationHoursNum,
            reason: arrivalMessage ?? "safe_arrival",
          });
          await publishEnvelopeWithRetry(
            grant,
            recipient,
            "manual",
            drivePoint,
          );
          grantIds.add(grant.id);
        }

        driveSessionRef.current = {
          grantIds,
          destination,
          etaSeconds,
          distanceMeters,
          etaComputedAt,
          lastEtaPoint: point,
          lastEtaAt: Date.now(),
        };
        // Persist the session so the live ETA survives a refresh/remount — the
        // watch loop rehydrates it on mount and keeps attaching the ETA payload.
        if (auth.userId) {
          void saveDriveSession(auth.userId, {
            grantIds: [...grantIds],
            destination,
            etaSeconds,
            distanceMeters,
            etaComputedAt,
          });
        }

        toast.success(
          `Safe Arrival started. ${peopleCountLabel(selected.length)} can watch you reach ${destination.label}.`,
        );
        setShareCompletedTick((value) => value + 1);
        void refresh().catch(() => null);
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not start Safe Arrival.",
        );
      } finally {
        setBusy(null);
      }
    },
    [
      vaultOwnerToken,
      permission,
      sosActionRecipients,
      ensureForegroundLocationReady,
      publishEnvelopeWithRetry,
      refresh,
      auth.userId,
    ],
  );

  const canShare = Boolean(
    vaultOwnerToken &&
    !shareDeliveryPending &&
    !pendingShareCircleIds.length &&
    selectedShareRecipients.length &&
    shareReadySelectedRecipients.length &&
    !setupNeededSelectedRecipients.length &&
    shareMessage.length <= ONE_LOCATION_SHARE_NOTE_MAX_LENGTH &&
    !locationPermissionBlocksSharing(permission),
  );
  // Marks the consent read-back as on screen and records that it was seen.
  //
  // Deliberately free of side effects: the redesign flow calls this when its
  // merged confirm step mounts, and a step that asked the OS for permission
  // just by being rendered would prompt before the person has done anything.
  // The permission work belongs to the share itself, which already runs the
  // same pre-flight inside `handleShare`.
  const announceShareReviewOpened = useCallback(() => {
    setShareReviewOpen(true);
    trackEvent(
      "one_location_share_review_opened",
      {
        route_id: "one_location",
        result: "success",
        selected_count: shareReadySelectedRecipients.length,
        duration_bucket: oneLocationDurationBucket(shareDurationHours),
        has_permission_warning: permission?.state !== "granted",
        has_professional_signal: shareReadySelectedRecipients.some(
          (recipient) =>
            recipient.recommendationCategory === "professional_network" ||
            recipient.recommendationTier === "kai_network" ||
            Boolean(
              recipient.relationshipType ||
              recipient.profileHeadline ||
              recipient.verificationBadge,
            ),
        ),
        has_setup_warning: Boolean(setupNeededSelectedRecipients.length),
      },
      {
        dedupeKey: `one_location_share_review_opened:${shareReadySelectedRecipients.length}:${shareDurationHours}`,
      },
    );
  }, [
    permission?.state,
    setupNeededSelectedRecipients.length,
    shareDurationHours,
    shareReadySelectedRecipients,
  ]);

  // Legacy single-screen composer: there the review IS a separate screen, so
  // opening it stays gated on the device pre-flight.
  const handleOpenShareReview = useCallback(async () => {
    if (!canShare) return;
    const attemptId = shareReviewAttemptRef.current + 1;
    shareReviewAttemptRef.current = attemptId;
    shareReviewPendingRef.current = true;
    setBusy("share");
    const readiness = await ensureForegroundLocationReady({
      capturePoint: false,
      autoOpenSettings: true,
      // Opening the review screen is not the owner asking for a fix. Failing
      // here used to toast before the screen they pressed had even appeared.
      announce: false,
    });
    if (shareReviewAttemptRef.current !== attemptId) return;
    shareReviewPendingRef.current = false;
    setBusy(null);
    if (!readiness.ready) return;
    announceShareReviewOpened();
  }, [announceShareReviewOpened, canShare, ensureForegroundLocationReady]);
  const dataState: "loading" | "loaded" | "unavailable-valid" = loadError
    ? "unavailable-valid"
    : state
      ? "loaded"
      : "loading";
  // Voice surface for the Location screen. Until this existed One could route
  // here and delegate to the Location specialist, but arrived blind: it knew
  // the screen's name and nothing about what was on it.
  //
  // Only the workspace instance publishes. `/one/setup/location` renders this
  // same component and publishes its own metadata, and two publishers on one
  // route is exactly the race that made One describe the wrong screen.
  const locationVoiceSurfaceMetadata = useMemo(() => {
    if (mode !== "workspace") return null;
    // Read from the hub's own params. This memo used to describe the legacy
    // compose/activity tabs, which USE_LOCATION_REDESIGN made unreachable, so
    // One was handed a confident account of a screen nobody could see.
    const hubTab = LOCATION_HUB_TAB_LABELS[
      String(searchParams.get("view") || "").trim()
    ]
      ? String(searchParams.get("view") || "").trim()
      : "now";
    const hubTabLabel = LOCATION_HUB_TAB_LABELS[hubTab];
    const openFlow = String(searchParams.get("action") || "").trim() || null;
    const openFlowLabel = openFlow
      ? (LOCATION_FLOW_LABELS[openFlow] ?? null)
      : null;
    const actions = LOCATION_VOICE_ACTIONS;
    const currentLocationState =
      permission?.state === "unavailable" ||
      permission?.locationServicesEnabled === false
        ? "unavailable"
        : myLocationPoint
          ? "available"
          : "unknown";
    const shareState = locationControl.paused
      ? "paused"
      : activeOwnerGrants.length > 0
        ? "sharing"
        : "unknown";
    // Location can only be shared with a connection or a circle member, so an
    // account with neither cannot finish either of these flows however long it
    // stays on them. The screen says "no connections" and stops; this is what
    // lets One finish the sentence and offer to open Connect.
    const hasSomeoneToShareWith =
      shareRecipientPool.length > 0 || namedCircles.length > 0;
    const deadEnd = (() => {
      if (!openFlow) return null;
      if (!hasSomeoneToShareWith) {
        if (openFlow === "sms-contacts") {
          return {
            reason:
              "There is no one to add as an emergency contact yet: contacts come from your connections and circles, and this account has neither.",
            remedyActionId: "location.add_connections",
          };
        }
        if (openFlow === "share") {
          return {
            reason:
              "There is no one to share location with yet: sharing needs a connection or a circle member, and this account has neither.",
            remedyActionId: "location.add_connections",
          };
        }
        return null;
      }
      // There ARE people to share with, but none are picked. Saying "share my
      // location" here refuses -- deliberately, because the recipient is never
      // a voice slot -- and without this the person just hears no twice and is
      // told nothing about which half is missing. Naming the remedy turns the
      // refusal into the next step.
      if (openFlow === "share" && shareReadySelectedRecipients.length === 0) {
        return {
          reason:
            "No one is chosen for this share yet. Pick who to share with.",
          remedyActionId: "location.select_share_recipient",
        };
      }
      return null;
    })();
    return {
      screenId: "one_location",
      title: "Location",
      purpose:
        "This screen shares live location with chosen people and reviews who currently has access.",
      // Deliberately null. The subjects here are people and places -- the
      // recipients of a share, their names, an address. None of that crosses
      // into what the model may say aloud, so this screen names only itself.
      primaryEntity: null,
      spokenSubject: openFlowLabel
        ? `Location, ${openFlowLabel}`
        : `Location, ${hubTabLabel} tab`,
      deadEnd,
      sections: [
        {
          id: "now",
          title: "Overview",
          purpose: "See current sharing status and start a quick action.",
        },
        {
          id: "people",
          title: "People",
          purpose: "See the people and circles you share location with.",
        },
        {
          id: "links",
          title: "Links",
          purpose: "See and create temporary sharing links.",
        },
      ],
      actions,
      controls: LOCATION_VOICE_CONTROLS,
      concepts: [
        {
          id: "location_share",
          label: "Location share",
          explanation:
            "A location share gives a chosen person time-limited access to your live location, and can be revoked at any time.",
          aliases: ["location", "share location", "live location"],
        },
        {
          id: "location_circle",
          label: "Circle",
          explanation:
            "A circle is a named group you can share location with at once. Members join by invite or code, and a circle member can be shared with even if they are not a connection.",
          aliases: ["circle", "group", "my circle"],
        },
      ],
      activeSection: openFlowLabel || hubTabLabel,
      activeTab: hubTab,
      selectedEntity: null,
      visibleModules: openFlowLabel
        ? [openFlowLabel]
        : LOCATION_TAB_MODULES[hubTab],
      focusedWidget: openFlowLabel || `${hubTabLabel} tab`,
      availableActions: actions.map((action) => action.label),
      activeControlId: null,
      lastInteractedControlId: null,
      busyOperations: [
        ...(dataState === "loading" ? ["location_state_load"] : []),
        ...(busy ? [`location_${busy}`] : []),
      ],
      // Counts only -- never who, never where.
      screenMetadata: {
        location_tab: hubTab,
        location_flow: openFlow,
        data_state: dataState,
        permission_state: permission?.state ?? null,
        current_location_state: currentLocationState,
        share_state: shareState,
        pending_request_count: pendingOwnerRequests.length,
        connection_count: shareRecipientPool.length,
        circle_count: namedCircles.length,
        has_load_error: Boolean(loadError),
      },
      // Deliberately offered to the agent, unlike screenMetadata above which
      // stays browser-local. Every value here already existed in this
      // component's render and was simply never sent, so One could list every
      // sharing action while being unable to answer "am I sharing right now".
      // These are the questions people actually ask this screen.
      //
      // Counts and flags only -- no names, no grant ids, no addresses. This
      // map is rendered into the model's prompt.
      screenState: {
        location_tab: hubTab,
        location_flow: openFlow ?? null,
        data_state: dataState,
        permission_state: permission?.state ?? null,
        pending_request_count: pendingOwnerRequests.length,
        connection_count: shareRecipientPool.length,
        circle_count: namedCircles.length,
        has_load_error: Boolean(loadError),
        sharing_enabled: locationEnabled,
        sharing_paused: locationControl.paused === true,
        active_share_count: activeOwnerGrants.length,
        live_share_active: Boolean(liveShareStatus),
        shared_with_me_count: visibleReceivedGrants.length,
        sos_active: sosActive,
        emergency_contact_count: smsContactUserIds.length,
      },
    };
  }, [
    busy,
    activeOwnerGrants.length,
    dataState,
    loadError,
    locationControl.paused,
    myLocationPoint,
    mode,
    namedCircles.length,
    pendingOwnerRequests.length,
    permission?.state,
    permission?.locationServicesEnabled,
    searchParams,
    shareRecipientPool.length,
    // Picking someone clears the dead end, so the metadata has to be rebuilt
    // when the selection changes -- not only when the pool does.
    shareReadySelectedRecipients.length,
    // Every published value needs its dependency here or the memo serves a
    // frozen number: a stale count is worse than an absent one, because the
    // model states it as fact.
    locationEnabled,
    liveShareStatus,
    visibleReceivedGrants.length,
    sosActive,
    smsContactUserIds.length,
  ]);
  usePublishVoiceSurfaceMetadata(locationVoiceSurfaceMetadata);

  // `location.open_compose` / `location.open_activity` used to be wired here.
  // They drove the legacy compose/activity page tabs, which USE_LOCATION_REDESIGN
  // made unreachable: `setLocationTab` wrote `?view=compose`, the hub read a value
  // it does not know and fell back to Now, so both actions silently landed the
  // person on the wrong screen. Every hub tab and action flow is now authored as
  // a `route` action in this surface's contract, addressed by the same
  // `?view=` / `?action=` params the hub already owns — so One can reach them
  // from anywhere, instead of only while standing on this page.
  useLocalOnboardingActionHandler("location.refresh", async () => {
    await refresh({ throwOnError: true });
    return { status: "succeeded", summary: "Location refreshed." };
  }, { prepare: () => ({ status: "ready", binding: { owner: auth.userId }, summary: "Refresh Location." }) });
  // Wired in the generated gateway as execution_target.path: "control" -- a
  // dropdown item the person taps directly, not a route or a distinct
  // local_handler-named function. handleSyncContactSignal already catches
  // its own failures internally (a device permission denial, a browser
  // blocking the Contact Picker without a direct tap) and reports them
  // through a toast + contactSignal error state, never throwing -- a voice
  // trigger degrades the same way a keyboard-activated tap already would,
  // not a new failure mode.
  useLocalOnboardingActionHandler("location.find_contacts", async () => {
    if (!auth.user?.getIdToken) {
      return {
        status: "blocked" as const,
        summary: "Sign in before syncing contacts.",
      };
    }
    await handleSyncContactSignal();
    return {
      status: "started" as const,
      summary: "Checking your contacts against Hushh.",
    };
  });
  const showInitialSkeleton =
    !loadError &&
    !state &&
    (auth.loading ||
      busy === "load" ||
      Boolean(auth.userId && vaultOwnerToken));
  const locationReadiness = useMemo(
    () => readinessCopy(permission, locationDenialObserved),
    [permission, locationDenialObserved],
  );
  const handleRequestLocationPermission = useCallback(async () => {
    setBusy("locationSettings");
    try {
      await ensureForegroundLocationReady({
        capturePoint: false,
        autoOpenSettings: true,
      });
    } finally {
      setBusy(null);
    }
  }, [ensureForegroundLocationReady]);

  // Returns its outcome so the voice handler below can report what actually
  // happened rather than assuming success. Tap call sites discard it.
  //
  // Turning Location on is a PREFERENCE, and the preference is local — nothing
  // about storing it needs the network. What takes time is the device: a cold
  // GPS fix is a second or two on a phone and can run the whole sampling budget
  // on a laptop with no GPS at all. Holding the switch until that fix arrives
  // is what made this control feel broken, identically, on every platform.
  //
  // So the switch moves first and the fix follows it. The one thing that could
  // make that flip wrong is the platform refusing outright, and that is
  // readable synchronously from state we already hold — so the common case
  // never shows an "on" it has to take back.
  const handleShowMyLiveLocation =
    useCallback(async (): Promise<LocalOnboardingActionResult> => {
      const intent = ++locationIntentSeqRef.current;
      const isStale = () => locationIntentSeqRef.current !== intent;
      const superseded: LocalOnboardingActionResult = {
        status: "blocked",
        summary: "A newer location change replaced this one.",
        data: { reason: "superseded" },
      };
      setMyLocationError(null);
      setLastLocationCheckedMessage(null);

      // Already-known refusal: do not claim an "on" the device cannot deliver.
      // Everything below still runs, so the person is routed to settings.
      const platformRefuses = Boolean(locationBlockReason(permission));
      const previous = locationControl;
      const previousAccountSettings = auth.userId
        ? LocationAccountSettingsResource.peek(auth.userId).settings
        : null;
      const hadServerTimedPause = Boolean(previousAccountSettings?.is_paused);
      const applyOptimisticOn = () => {
        if (platformRefuses) return;
        automaticPrivatePublishingAllowedRef.current = true;
        updateOneLocationControlState(auth.userId, (current) => ({
          ...current,
          paused: false,
          selfPreviewEnabled: true,
        }));
        if (auth.userId && previousAccountSettings && hadServerTimedPause) {
          LocationAccountSettingsResource.write(auth.userId, {
            ...previousAccountSettings,
            is_paused: false,
            paused_until: null,
          });
        }
      };
      const rollbackOptimisticOn = () => {
        if (platformRefuses) return;
        automaticPrivatePublishingAllowedRef.current = !previous.paused;
        updateOneLocationControlState(auth.userId, (current) => ({
          ...current,
          paused: previous.paused,
          selfPreviewEnabled: previous.selfPreviewEnabled,
        }));
        if (auth.userId && previousAccountSettings && hadServerTimedPause) {
          LocationAccountSettingsResource.write(auth.userId, previousAccountSettings);
        }
      };

      applyOptimisticOn();
      setBusy("selfLocation");
      try {
        const result = await ensureForegroundLocationReady({
          capturePoint: true,
          autoOpenSettings: true,
          isStale,
          // Renders its outcome inline on the switch itself.
          announce: false,
          fastNetworkFallback: true,
          // Turning location on must not succeed on a remembered position:
          // pause is a privacy control, and resuming a share on a coordinate
          // the owner has left starts telling people something untrue.
          requireMeasurement: true,
        });
        // A newer tap owns the control now. Reporting this one's outcome would
        // describe a state the person has already moved on from, and rolling
        // back would fight the newer intent.
        if (isStale()) return superseded;
        if (!result.ready || !result.point) {
          rollbackOptimisticOn();
          // Say which of the two it was. "Needs device Location permission"
          // was printed even when permission was fine and the device had
          // simply not answered yet, which sent people to a settings screen
          // with nothing to change on it.
          const message =
            result.failure === "no-fix"
              ? LOCATION_COPY.noFix
              : LOCATION_COPY.denied;
          setMyLocationError(message);
          if (result.failure !== "no-fix") {
            setLastLocationCheckedMessage("Still blocked. Checked just now.");
          }
          // A typed reason rides with the copy so a caller (voice) can report
          // the outcome without comparing sentences.
          return {
            status: "blocked",
            summary: message,
            data: {
              reason:
                result.failure === "no-fix" ? "no_fix" : "permission_denied",
            },
          };
        }
        if (hadServerTimedPause && auth.userId && vaultOwnerToken) {
          writeTimedPauseRestorePreviewPreference(auth.userId, null);
          void resumeLocationUpdates(vaultOwnerToken)
            .then((updated) => {
              if (auth.userId) {
                LocationAccountSettingsResource.write(auth.userId, updated);
              }
            })
            .catch(() => undefined);
        }
        setLastLocationCheckedMessage(null);
        setMapViewportResetKey((current) => current + 1);
        return {
          status: "succeeded",
          summary: "Location updates are on again for this device.",
        };
      } catch (error) {
        if (isStale()) return superseded;
        rollbackOptimisticOn();
        // The gate already decided whether this was a refusal; asserting a
        // cause from the error text guessed wrong on every timeout.
        const denied = isLocationPermissionDeniedError(error);
        const message = denied ? LOCATION_COPY.denied : LOCATION_COPY.noFix;
        setMyLocationError(message);
        if (denied) {
          setLastLocationCheckedMessage("Still blocked. Checked just now.");
        }
        toast.error(message, { id: "one-location-permission" });
        return {
          status: "failed",
          summary: message,
          data: { reason: denied ? "permission_denied" : "no_fix" },
        };
      } finally {
        // A newer intent owns `busy` and will clear it itself; clearing it here
        // would wipe the pending state of work that is still running.
        if (!isStale()) setBusy(null);
      }
    }, [
      auth.userId,
      ensureForegroundLocationReady,
      locationControl,
      permission,
      vaultOwnerToken,
    ]);

  // One coordinated pause owns every Location entry point. Private grants keep
  // their consent/expiry contract, but all new foreground/background updates
  // stop. Nearby presence is a separate authority and must explicitly check
  // out before the UI may claim that Nearby is clear.
  //
  // The ORDER here is the whole safety argument. Every part of a pause that
  // this device controls happens synchronously, before any await: someone who
  // says "stop showing me" should not stay visible locally for as long as a
  // round trip takes, and none of that state lives on a server anyway. What
  // genuinely is remote — nearby checkout — follows, and is still reported
  // exactly as honestly as before.
  //
  // The pause used to sit BEHIND two serialized nearby calls, which is what
  // made the switch take seconds to move.
  const handleHideMyLiveLocation =
    useCallback(async (): Promise<LocalOnboardingActionResult> => {
      if (!auth.userId) {
        return {
          status: "blocked",
          summary: "Sign in to pause your location.",
          data: { reason: "signed_out" },
        };
      }

      const userId = auth.userId;
      const intent = ++locationIntentSeqRef.current;
      const isStale = () =>
        locationIntentSeqRef.current !== intent || !readOneLocationControlState(userId).paused;
      // A capture still in flight from an earlier "on" no longer owns the pending
      // state, and its own `finally` will decline to clear it. Clear it here so
      // the control cannot be stranded looking busy.
      setBusy((current) => (current === "selfLocation" ? null : current));

      automaticPrivatePublishingAllowedRef.current = false;
      writeTimedPauseRestorePreviewPreference(auth.userId, null);
      updateOneLocationControlState(auth.userId, (current) => ({
        ...current,
        paused: true,
        selfPreviewEnabled: false,
        nearbyPresenceActive: false,
        nearbyCheckedInAt: null,
      }));
      clearMyLocationPreview();
      setBackgroundShareEnabled(false);
      setMyLocationError(null);
      setLastLocationCheckedMessage(null);

      // Nearby presence lives on the server under the vault's authority. A locked
      // vault means we cannot check out — but that is no longer a reason to
      // refuse the pause, which has already taken effect on this device. Refusing
      // outright left the person MORE exposed than telling them both halves does.
      if (nearbyCheckInAvailable && !vaultOwnerToken) {
        const message =
          "Location updates are paused on this device, but I could not check you out of nearby presence. Unlock your vault and pause again to finish that.";
        toast.error(message);
        return {
          status: "blocked",
          summary: message,
          data: { reason: "vault_locked" },
        };
      }

      // Checkout is idempotent server-side: it clears an ACTIVE row and reports
      // success either way. So the presence GET that used to precede it bought
      // nothing but a second serialized round trip inside the pause — and asking
      // first is strictly worse than just telling, because the answer can go
      // stale between the two calls. The dedupe window below keeps a flurry of
      // taps off the 6/minute nearby-write limit without letting this device act
      // on a stale belief about account-wide presence.
      const checkedOutRecently =
        nearbyCheckoutConfirmedAtRef.current > 0 &&
        Date.now() - nearbyCheckoutConfirmedAtRef.current <
          NEARBY_CHECKOUT_DEDUPE_MS;
      const shouldCheckOut =
        nearbyCheckInAvailable &&
        Boolean(vaultOwnerToken) &&
        !checkedOutRecently;
      if (shouldCheckOut && vaultOwnerToken) {
        nearbyPauseCheckoutRef.current = { userId, intent };
        try {
          await OneLocationService.checkoutNearby({ vaultOwnerToken });
          if (!isStale()) nearbyCheckoutConfirmedAtRef.current = Date.now();
        } catch {
          // Report the local pause and the unfinished remote checkout together.
          // A command stops here because the complete privacy change needs
          // review; the tap flow keeps the device paused.
          if (!isStale()) {
            const message =
              "Location updates are paused on this device, but I could not check you out of nearby presence -- you may still be visible to people around you.";
            toast.error(message);
            return {
              status: "blocked",
              summary: message,
              data: { reason: "nearby_checkout_failed" },
            };
          }
        } finally {
          if (nearbyPauseCheckoutRef.current?.intent === intent) {
            nearbyPauseCheckoutRef.current = null;
          }
        }
      }

      // The checkout still had to happen, but announcing a pause after the person
      // has already turned Location back on would describe a state that is no
      // longer true.
      if (isStale()) {
        return {
          status: "blocked",
          summary: "A newer location change replaced this one.",
          data: { reason: "superseded" },
        };
      }
      toast.success("Location updates are paused on this device.");
      return {
        status: "succeeded",
        summary: "Location updates are paused on this device.",
      };
    }, [
      auth.userId,
      clearMyLocationPreview,
      nearbyCheckInAvailable,
      vaultOwnerToken,
    ]);

  const handleResumeMyLocation = useCallback(() => {
    void handleShowMyLiveLocation();
  }, [handleShowMyLiveLocation]);

  // The Location surface's first two actions that DO something rather than
  // open something. Both delegate to the same callbacks the on-screen controls
  // use, so voice can never take a path a tap could not, and both report the
  // real outcome -- including a refusal -- instead of assuming success.
  //
  // Both controls match the same direct tap behavior. Resuming can publish
  // only under existing, eligible grants; it never creates sharing authority.
  useLocalOnboardingActionHandler("location.pause_updates", () =>
    handleHideMyLiveLocation(),
    { prepare: () => ({ status: "ready", binding: { owner: auth.userId }, summary: "Pause Location updates on this device." }) },
  );
  useLocalOnboardingActionHandler("location.set_ghost_mode", async (_slots, context) => {
    const enabled = context?.preparedBinding?.enabled;
    if (typeof enabled !== "boolean") return { status: "blocked", summary: "Choose whether Ghost Mode should be on or off." };
    await setMapPresence(!enabled);
    return { status: "succeeded", summary: enabled ? "Ghost Mode is on. Existing private shares remain active." : "Ghost Mode is off. Your existing private shares can show you on the map." };
  }, { prepare: async (slots) => {
    if (!vaultOwnerToken) return { status: "blocked", gate: "input", summary: vaultUnlockPrompt("to change Ghost Mode.") };
    if (slots.enabled !== "on" && slots.enabled !== "off") return { status: "blocked", gate: "input", summary: "Should Ghost Mode be on or off?" };
    const current = await OneLocationService.getMapPreferences(vaultOwnerToken);
    return { status: "ready", binding: { owner: auth.userId, enabled: slots.enabled === "on", current: current.presenceMode },
      summary: `Turn Ghost Mode ${slots.enabled}. Existing private shares keep their current access.` };
  } });
  const preparePublicLinkAction = (action: PublicLinkAction, slots: Record<string,unknown>, choice?: string) => preparePublicLink({
    owner:auth.userId,action,slots,choice,
    durationOptions:getKaiActionById("location.create_public_link")?.goal?.required_inputs.find((input)=>input.slot==="duration_hours")?.options || [],
    read:async()=>vaultOwnerToken ? (await OneLocationService.getState(vaultOwnerToken)).publicInvites : [],
    needsShareGesture: isWeb(),
    showReviewedLink: (link) => {
      if (link.ownerUserId === shareAudienceOwnerUserIdRef.current)
        setCreatedPublicInvite({url: link.publicUrl || "", inviteId: link.id, invite: link});
    },
  });
  useLocalOnboardingActionHandler("location.create_public_link", (_slots,context)=>handleCreatePublicInvite(context), {
    prepare:(slots,choice)=>preparePublicLinkAction("location.create_public_link",slots,choice),
  });
  useLocalOnboardingActionHandler("location.share_public_link", (_slots,context)=>handleSharePublicInvite(context), {
    prepare:(slots,choice)=>preparePublicLinkAction("location.share_public_link",slots,choice),
  });
  useLocalOnboardingActionHandler("location.revoke_public_link", async(_slots,context)=>{
    const binding=context?.preparedBinding as PublicLinkBinding | undefined;
    if (!binding?.activeInvite || !vaultOwnerToken) return {status:"blocked",summary:"Choose the live link to revoke."};
    const state=await OneLocationService.getState(vaultOwnerToken);
    const invite=state.publicInvites.find((item)=>item.id===binding.activeInvite?.id && item.ownerUserId===auth.userId);
    return invite ? handleRevokePublicInvite(invite,context) : {status:"blocked",summary:"That link changed. Review Links before continuing."};
  }, {prepare:(slots,choice)=>preparePublicLinkAction("location.revoke_public_link",slots,choice)});

  useLocalOnboardingActionHandler("location.resume_updates", () =>
    handleShowMyLiveLocation(),
    { prepare: () => ({ status: "ready", binding: { owner: auth.userId, grants: activeOwnerGrants.map((grant) => grant.id).sort() }, summary: `Enable Location on this device. ${activeOwnerGrants.length} existing shares may receive updates.` }) },
  );

  const prepareCommandAudience = async (kind: "share" | "ask", slots: Record<string, unknown>, choice?: string, selecting = false, resources?: LocalActionResources, continuation?: LocalActionContinuation): Promise<LocalActionPreparation> => {
    if (!auth.userId || !vaultOwnerToken) return { status: "blocked", gate: "input", summary: vaultUnlockPrompt("to choose the audience.") };
    const [pool, freshState] = await Promise.all([
      readAllCommandPeople((page) => OneLocationService.listRecipientsPage({ vaultOwnerToken, page, limit: 100 })),
      kind === "share" && !selecting ? OneLocationService.getState(vaultOwnerToken) : Promise.resolve(null),
    ]);
    const reviewedGrants = (freshState?.ownerGrants || []).filter((grant) => grant.status === "active" && grant.shareKind !== "sos"
      && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now()));
    const selectedIds = selecting ? [] : kind === "share" ? selectedRecipientIds : selectedRequestOwners.map((person) => person.userId);
    const prepared = await prepareLocationAudience({ owner: auth.userId, kind, slots, choice, selecting, resources, selectedIds, continuation,
      connectionPrerequisite: auth.user ? locationConnectionPrerequisite(()=>auth.user!.getIdToken()) : undefined,
      people: pool.map((person) => ({ id: person.userId, name: recipientLabel(person), detail: recipientSubjectDetail(person) || undefined,
        keyId: person.keyId, ready: isShareReadyRecipient(person) })),
      durations: [...(kind === "share" ? SHARE_VOICE_DURATION_VALUES : ASK_VOICE_DURATION_VALUES)],
      circles: () => OneLocationService.listCircles(vaultOwnerToken),
      members: (circleId) => readAllCommandPeople((page) => OneLocationService.listCircleMembersPage({ vaultOwnerToken, circleId, page, limit: 100 })),
      extra: { message: kind === "share" ? shareMessage : requestMessage,
        sourceCircleByRecipient: kind === "share" && !slots.person && !choice ? Object.fromEntries(selectedIds.map((id) => [id,
          namedCircleShareContext?.recipientUserIds.includes(id) ? namedCircleShareContext.circleId : sourceCircleIdForRecipient(selectedShareCircleSelectionsRef.current, id, selectedDirectRecipientIdsRef.current),
        ])) : {},
        replacements: kind === "share" ? reviewedGrants.map((grant) => ({ id: grant.id, recipientUserId: grant.recipientUserId, expiresAt: grant.expiresAt, durationMode: grant.durationMode })).sort((a, b) => a.id.localeCompare(b.id)) : [],
      },
    });
    if (prepared.status !== "ready" || selecting) return prepared;
    const ids = prepared.binding.recipientIds as string[];
    const losing = kind === "share" ? shareReplacementsLosingTime({ recipientUserIds: ids, activeOwnerGrants: reviewedGrants, durationValue: String(prepared.binding.duration), nowMs: Date.now() }) : [];
    return { ...prepared, summary: `${prepared.summary}${String(prepared.binding.message || "").trim() ? ` Note: ${prepared.binding.message}.` : ""}${losing.length ? " This replaces existing shares and shortens access already granted." : ""}` };
  };

  // Saying a name resolves to a SELECTION, never to a send.
  //
  // The obvious design -- One resolves "Sarah" to a user id and shares with
  // her -- would need the model to know who your connections are, and the
  // live-context boundary redacts exactly that: `selected_entity` and
  // `primary_entity` are stripped server-side because surfaces fill them with
  // real names and email addresses. Handing the model a contact list to search
  // would reverse that decision for the sake of one convenience.
  //
  // So the matching happens here, in the browser, against the list it already
  // holds. The model only ever echoes back a name the person just said out
  // loud, and gets no names in return: the summaries below deliberately count
  // people rather than name them, because the summary is relayed to the model
  // while the SCREEN is what shows the person who was picked.
  //
  // And it stops at selected. A misheard name becomes a wrong face on screen,
  // in front of someone who can see it, rather than a live location already
  // sent to the wrong person.
  useLocalOnboardingActionHandler(
    "location.select_share_recipient",
    async (slots, context) => {
      if (context?.preparedBinding) {
        const ids = context.preparedBinding.recipientIds as string[];
        resetShareComposer();
        setSelectedRecipientIds(ids);
        router.replace("/one/location?action=share", { scroll: false });
        return { status: "succeeded", summary: "Selected the people shown in your command.", routeAfter: "/one/location?action=share", screenAfter: "one_location" };
      }
      // The disambiguation card's tap re-runs this handler with the chosen id
      // and no `person` text at all -- the name that needed picking is settled,
      // and any OTHER names from the same turn already applied themselves
      // before the card was shown (see below), so this short-circuits straight
      // to applying the one id instead of re-parsing an empty utterance.
      const resolvedRecipientId = String(
        slots?.resolvedRecipientId ?? "",
      ).trim();
      if (resolvedRecipientId) {
        setSelectedRecipientIds((current) =>
          current.includes(resolvedRecipientId)
            ? current
            : [...current, resolvedRecipientId],
        );
        const chosen = rankedRecipients.find(
          (candidate) => candidate.userId === resolvedRecipientId,
        );
        const chosenName = chosen ? recipientLabel(chosen).trim() : "";
        return {
          status: "succeeded" as const,
          summary: `${chosenName ? `Matched ${chosenName}.` : "Matched."} Now start the share with location.share_selected and the duration they asked for; say who it is going to as you do it.`,
          data:
            chosen && chosenName
              ? {
                  subject: {
                    name: chosenName,
                    detail: recipientSubjectDetail(chosen),
                  },
                }
              : undefined,
        };
      }
      const raw = String(slots?.person ?? "").trim();
      if (!raw) {
        return {
          status: "blocked" as const,
          summary: "Say who you want to share with.",
        };
      }
      let { resolved, unresolved } = resolveSpokenNames(
        rankedRecipients,
        raw,
        recipientLabel,
        recommendationSearchText,
      );
      // Finding nobody while the vault is LOCKED says nothing about who the
      // person is connected to -- the protected recipient list cannot be read at
      // all without the owner token, so "nobody matches that name" would be a
      // statement about their connections made without being able to see them.
      // It reads as "that person is not your connection", which may be flatly
      // untrue, and sends someone off to re-add somebody they already have.
      if (
        resolved.length === 0 &&
        unresolved.every((entry) => entry.kind === "not_found") &&
        !vaultOwnerToken
      ) {
        return {
          status: "blocked" as const,
          summary:
            vaultUnlockPrompt("to check whether your connections are there."),
        };
      }
      // A navigation journey can arrive before the full Location workspace
      // snapshot has finished loading. Do one focused, server-authoritative
      // recipient read before concluding that a named connection is absent --
      // but only re-check the names that came back empty, not names that
      // already resolved or were ambiguous against the same pool, so a
      // multi-name turn does not redundantly re-resolve names that already
      // succeeded. This stays inside the browser's existing vault-authorized
      // boundary; the private agent still receives only the words the person
      // spoke.
      const stillMissing = unresolved.filter(
        (entry) => entry.kind === "not_found",
      );
      if (stillMissing.length > 0 && vaultOwnerToken) {
        try {
          const pages = await Promise.all(
            stillMissing.map((entry) =>
              OneLocationService.listRecipientsPage({
                vaultOwnerToken,
                page: 1,
                limit: 50,
                query: entry.spokenText,
              }),
            ),
          );
          if (pages.some((page) => page.hasMore)) {
            return {
              status: "blocked" as const,
              summary:
                "Too many connections match that name to choose safely. Open Location and select the person.",
            };
          }
          const freshRecipients = mergeRecipientsByUserId(
            ...pages.map((page) => page.items),
          );
          setPagedRecipientsByUserId((current) => {
            const next = new Map(current);
            for (const recipient of freshRecipients) {
              next.set(recipient.userId, recipient);
            }
            return next;
          });
          const freshPool = rankRecipientsForRecommendation(
            enrichRecipientsWithContactSignal(
              freshRecipients,
              contactMatchedUserIds,
            ),
            contactMatchedUserIds,
          );
          const retry = resolveSpokenNames(
            freshPool,
            stillMissing.map((entry) => entry.spokenText).join(", "),
            recipientLabel,
            recommendationSearchText,
          );
          resolved = [...resolved, ...retry.resolved];
          unresolved = [
            ...unresolved.filter((entry) => entry.kind !== "not_found"),
            ...retry.unresolved,
          ];
        } catch {
          return {
            status: "blocked" as const,
            summary:
              "Location is still loading your connections. Please try that name again in a moment.",
          };
        }
      }
      // A recipient name can also be a Circle name -- try any name that still
      // did not match a person (even after the fresh server-side retry above)
      // against the user's Circles, and on a match, add that Circle's
      // location-ready members the same way a tap on the Circle button would
      // (handleResolveNamedCircleRecipients, "location" purpose -- no phone
      // requirement, self and key-less members already excluded there).
      // Appended, never replacing: a person who already matched earlier in
      // the same turn ("share with Bob and Family") keeps their spot.
      const stillUnnamed = unresolved.filter(
        (entry) => entry.kind === "not_found",
      );
      const matchedCircleNames: string[] = [];
      if (stillUnnamed.length > 0 && namedCircles.length > 0) {
        const remaining: typeof unresolved = unresolved.filter(
          (entry) => entry.kind !== "not_found",
        );
        for (const entry of stillUnnamed) {
          const { match: circleMatch } = matchCircleByName(
            namedCircles,
            entry.spokenText,
          );
          if (!circleMatch) {
            remaining.push(entry);
            continue;
          }
          try {
            const selection = await handleResolveNamedCircleRecipients(
              circleMatch.id,
              "location",
            );
            if (!selection.ready.length) {
              remaining.push(entry);
              continue;
            }
            matchedCircleNames.push(selection.circle.name);
            for (const target of selection.ready) {
              if (
                !resolved.some(
                  (existing) => existing.userId === target.recipient.userId,
                )
              ) {
                resolved = [...resolved, target.recipient];
              }
            }
          } catch {
            remaining.push(entry);
          }
        }
        unresolved = remaining;
      }
      if (resolved.length === 0) {
        // Never guess between people. Two colleagues sharing a first name is
        // ordinary, and picking the wrong one here is not recoverable once the
        // share starts. Naming them is the point: "which Sarah?" is only
        // answerable if the person hears both.
        const ambiguous = unresolved.find(
          (entry) => entry.kind === "ambiguous",
        );
        if (ambiguous && ambiguous.kind === "ambiguous") {
          const names = ambiguousMatchNames(ambiguous.matches, recipientLabel);
          return {
            status: "blocked" as const,
            summary: names
              ? `${ambiguous.matches.length} people match that name: ${names}. Ask which one they meant.`
              : `${ambiguous.matches.length} people match that name. Ask which one they meant.`,
            data: {
              [VOICE_DISAMBIGUATION_DATA_KEY]: {
                actionId: "location.select_share_recipient",
                resolveSlot: "resolvedRecipientId",
                slots: {},
                prompt: `${ambiguous.matches.length} people match "${ambiguous.spokenText}".`,
                candidates: ambiguous.matches.map((candidate) => ({
                  id: candidate.userId,
                  name: recipientLabel(candidate).trim() || "Someone",
                  detail: recommendationSearchText(candidate) ?? null,
                  actionLabel: "Share",
                })),
              },
            },
          };
        }
        return {
          status: "blocked" as const,
          summary: "Nobody in your connections matches that name.",
        };
      }
      for (const match of resolved) {
        const matchedUserId = match.userId;
        if (!matchedUserId) continue;
        setSelectedRecipientIds((current) =>
          current.includes(matchedUserId)
            ? current
            : [...current, matchedUserId],
        );
      }
      // The RESOLVED names go back, and that is the safety mechanism rather
      // than a leak.
      //
      // Phase 4 deliberately counted people instead of naming them, to keep the
      // contact list out of the model's context. Echoing back what the person
      // already said verifies nothing though: "sarah" confirms only that we
      // heard a sound. Hearing "Sarah Chen" is what lets a wrong match die in
      // the question instead of on someone's phone.
      //
      // The disclosure is bounded to exactly that: the people the person's own
      // words just resolved, spoken back to them. No id, no address, no list of
      // anyone they did not name.
      const matchedNames = resolved
        .map((match) => recipientLabel(match).trim())
        .filter(Boolean);
      // A person can name several people in one turn ("Alice and Rahul") and
      // have one resolve while the other does not -- apply what worked and say
      // so, rather than failing the whole turn over the one name that did not
      // match.
      const problems = unresolved.map((entry) => {
        if (entry.kind === "not_found") {
          return `couldn't find anyone named "${entry.spokenText}"`;
        }
        const names = ambiguousMatchNames(entry.matches, recipientLabel);
        return names
          ? `${entry.matches.length} people match "${entry.spokenText}" (${names}) -- ask which one`
          : `${entry.matches.length} people match "${entry.spokenText}" -- ask which one`;
      });
      const matchedSentence = matchedNames.length
        ? `Matched ${joinNamesForSpeech(matchedNames)}.`
        : "Matched.";
      const problemSentence = problems.length
        ? ` Also, ${problems.join("; ")}.`
        : "";
      // A name that came back ambiguous alongside others that resolved cleanly
      // is still worth showing, not just naming: the already-resolved names
      // are already applied above, so the card only has to settle this one.
      const stillAmbiguous = unresolved.find(
        (entry) => entry.kind === "ambiguous",
      );
      return {
        status: "succeeded" as const,
        // Say the matched name(s) and keep going. This used to end "ask the
        // person to confirm that is who they meant", which was the design when
        // the question existed to catch a mis-heard name -- but a spoken yes to
        // a question One just asked adds nothing the original sentence did not,
        // and it was the last thing standing between this flow and hands-free.
        //
        // Naming the match out loud still does the work the question was for:
        // the person hears "Abdul Rashid" when they said "Abdul", and a wrong
        // match is audible at the moment it happens rather than after.
        summary: `${matchedSentence}${problemSentence} Now start the share with location.share_selected and the duration they asked for; say who it is going to as you do it.`,
        ...(stillAmbiguous && stillAmbiguous.kind === "ambiguous"
          ? {
              data: {
                [VOICE_DISAMBIGUATION_DATA_KEY]: {
                  actionId: "location.select_share_recipient",
                  resolveSlot: "resolvedRecipientId",
                  slots: {},
                  prompt: `${stillAmbiguous.matches.length} people match "${stillAmbiguous.spokenText}".`,
                  candidates: stillAmbiguous.matches.map((candidate) => ({
                    id: candidate.userId,
                    name: recipientLabel(candidate).trim() || "Someone",
                    detail: recommendationSearchText(candidate) ?? null,
                    actionLabel: "Share",
                  })),
                },
              },
            }
          : matchedNames.length
            ? {
                data: {
                  subject: {
                    name: joinNamesForSpeech(matchedNames),
                    detail:
                      resolved.length === 1
                        ? recipientSubjectDetail(resolved[0]!)
                        : null,
                  },
                },
              }
            : null),
      };
    },
    { prepare: (slots, choice, resources) => prepareCommandAudience("share", slots, choice, true, resources) },
  );

  useLocalOnboardingActionHandler("location.share_selected", async (slots, context) => {
    const requested = String(context?.preparedBinding?.duration ?? slots?.duration_hours ?? "").trim();
    // Only the durations the share composer itself offers. An unrecognised
    // value is ignored in favour of what is on screen rather than coerced
    // into some nearest number the person never asked for.
    //
    // This used to check DURATION_OPTIONS — a different list belonging to a
    // different screen — so "2 hours", "8 hours" and "until I stop" were all
    // refused by voice while "24 hours" was accepted and then silently
    // rewritten to 23h45m by the picker's grid.
    const duration = SHARE_VOICE_DURATION_VALUES.has(requested)
      ? requested
      : undefined;
    if (!duration) {
      // Never fall through to whatever duration happens to already be on
      // screen -- that is a guess about how long someone's live location
      // should be visible, made on their behalf. Ask, every time, exactly
      // like a name that never resolved.
      return {
        status: "blocked" as const,
        summary:
          "For how long? You can say 15 minutes, 30 minutes, 1 hour, 2 hours, 4 hours, 8 hours, 24 hours, or until you stop it.",
      };
    }
    setShareDurationHours(duration);

    // A hands-free share is otherwise invisible: One says it started and the
    // screen returns to a hub that looks exactly as it did before. Landing on
    // Active shares makes the result something the person can see and stop.
    // Only set for the voice path -- taps keep returning to the clean hub.
    const landOn = "/one/location?action=active-shares";
    const shareRecipients = selectedRecipientIds
      .map((id) =>
        rankedRecipients.find((candidate) => candidate.userId === id),
      )
      .filter((candidate): candidate is OneLocationRecipient =>
        Boolean(candidate),
      );
    // The same question the confirm step asks with a dialog, asked here with
    // words. Sharing again REPLACES a live share rather than extending it, so
    // a shorter duration ends time the person already gave -- and hands-free
    // is the lane where nothing is on screen to notice it. Saying the ask
    // again is the affirmative: the runtime's own confirmation is built from
    // the slots and has no field in which to state a loss it was never told
    // about, so the loss has to be spoken before the share, not after it.
    const replacementKey = `${[...selectedRecipientIds].sort().join(",")}|${duration}`;
    if (!(context?.operationId && context.preparedBinding && context.humanConfirmationToken) && shareReplacementAcknowledgedRef.current !== replacementKey) {
      const nowMs = Date.now();
      const losing = shareReplacementsLosingTime({
        recipientUserIds: shareRecipients.map((recipient) => recipient.userId),
        activeOwnerGrants,
        durationValue: duration,
        nowMs,
      });
      if (losing.length) {
        shareReplacementAcknowledgedRef.current = replacementKey;
        const newLabel = formatLocationDurationLabel(
          resolveShareDurationHours(duration),
        );
        const labelByUserId = new Map(
          shareRecipients.map((recipient) => [
            recipient.userId,
            recipientLabel(recipient).trim(),
          ]),
        );
        const named = losing
          .map(({ recipientUserId, grant, untilStopped }) => {
            const label =
              labelByUserId.get(recipientUserId) || "Someone you picked";
            if (untilStopped) return `${label} can see you until you stop`;
            const remaining =
              formatLocationRemaining(
                parseTimestamp(grant.expiresAt) ?? nowMs,
                nowMs,
              ) ?? "less than a minute more";
            return `${label} can see you for ${remaining}`;
          })
          .join(", and ");
        return {
          status: "blocked" as const,
          summary: `${named}. Sharing for ${newLabel} now would end that early. Say it again to go ahead, or name a longer time.`,
        };
      }
    }
    const executionContext = context?.preparedBinding ? {...context,preparedBinding:pendingAudienceBinding(context.preparedBinding,context.continuation)} : context;
    const result = await handleShare(duration, landOn, context?.operationId ? executionContext : undefined);
    // Spent. A later ask that would cut a live share short is a new decision
    // and has to be told about the loss again rather than inheriting somebody
    // else's "yes".
    shareReplacementAcknowledgedRef.current = null;
    if (result.status !== "succeeded") return result;
    // Declared only once the completion effect will really navigate there.
    // `routeAfter` makes the runtime WAIT for that settlement -- on an action
    // that does not navigate it waits for nothing and times out into a false
    // "started", which is why it cannot simply be returned unconditionally.
    const shareNames = shareRecipients
      .map((r) => recipientLabel(r).trim())
      .filter(Boolean);
    return {
      ...result,
      routeAfter: landOn,
      screenAfter: "one_location",
      data: {
        ...(result.data || {}),
        ...(shareNames.length
          ? {
              subject: {
                name: joinNamesForSpeech(shareNames),
                detail:
                  shareRecipients.length === 1
                    ? recipientSubjectDetail(shareRecipients[0]!)
                    : duration
                      ? shareVoiceDurationSpokenLabel(duration)
                      : null,
              },
            }
          : {}),
      },
    };
  }, { prepare: (slots, choice, resources, continuation) => prepareCommandAudience("share", slots, choice, false, resources, continuation) });

  const prepareLocationResource = (kind: "grant" | "request" | "approval", slots: Record<string, unknown>, choice?: string): LocalActionPreparation => {
    const person = String(slots.person ?? "").trim();

    const resources: Array<{
      id: string;
      personId: string;
      name: string;
      state: string;
      expiresAt?: string | null;
      requestRevision?: number;
      extendsGrantId?: string | null;
      extendsGrantExpiresAt?: string | null;
      approval?: ReturnType<typeof resolveRequestApprovalDuration>;
    }> = kind === "grant"
      ? activeOwnerGrants.map((value) => ({ id: value.id, personId: value.recipientUserId, name: value.recipientDisplayName || "", state: value.status, expiresAt: value.expiresAt }))
      : pendingOwnerRequests.map((value) => ({
          id: value.id,
          personId: value.requesterUserId,
          name: value.requesterDisplayName || "",
          state: value.status,
          expiresAt: value.expiresAt,
          requestRevision: value.requestRevision ?? 1,
          extendsGrantId: value.extendsGrantId ?? null,
          extendsGrantExpiresAt: value.extendsGrantExpiresAt ?? null,
          ...(kind === "approval" ? { approval: resolveRequestApprovalDuration(value, Number(durationHours)) } : {}),
        }));
    const matches = resources.filter((value) => choice ? value.id === choice || value.personId === choice : value.name.trim().toLocaleLowerCase() === person.toLocaleLowerCase());
    if (matches.length !== 1) return { status: "blocked", gate: "input", summary: "Choose the exact Location record.", choices: (matches.length ? matches : resources).map((value) => ({ id: value.id, label: value.name || "Location record", detail: `${value.state} · ${value.id.slice(-6)}` })) };
    const match = matches[0]!;
    if (kind === "approval" && match.extendsGrantId) {
      // The owning extension service preserves whichever share is live when
      // it runs. It cannot bind that changing grant to this command receipt.
      return { status: "blocked", gate: "navigation", route: "/one/location?action=requests", summary: "Review this extension against the current share before approving it." };
    }
    const approval = match.approval;
    const duration = approval
      ? approval.mode === "until_stopped" ? "until you stop it" : `for ${formatLocationDurationLabel(approval.hours)}`
      : null;
    return {
      status: "ready",
      binding: { owner: auth.userId, ...match },
      summary: duration
        ? `Approve ${match.name}'s Location request ${duration}${"extendsGrantId" in match && match.extendsGrantId ? " as an extension of their existing share" : ""}.`
        : `Confirm this Location action for ${match.name}.`,
    };
  };

  useLocalOnboardingActionHandler("location.stop_share", async (slots, context) => {
    const spoken = String(slots?.person ?? "").trim();
    const resolvedRecipientId = String(slots?.resolvedRecipientId ?? "").trim();
    if (!spoken && !resolvedRecipientId) {
      return {
        status: "blocked" as const,
        summary: "Say whose access you want to stop.",
      };
    }
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary: vaultUnlockPrompt("before stopping a share."),
      };
    }
    const boundGrantId = context?.preparedBinding?.id;
    const boundGrant = boundGrantId ? activeOwnerGrants.find((grant) => grant.id === boundGrantId) : null;
    if (boundGrantId && !boundGrant) return { status: "blocked", summary: "That share changed. Review it again." };
    const exactGrant = boundGrant || (resolvedRecipientId
      ? (activeOwnerGrants.find(
          (candidate) => candidate.recipientUserId === resolvedRecipientId,
        ) ?? null)
      : null);
    const resolved = exactGrant
      ? ({ kind: "one", match: exactGrant } as const)
      : resolveBySpokenName(
          activeOwnerGrants,
          spoken,
          (grant) => grant.recipientDisplayName,
        );
    if (resolved.kind === "none") {
      return {
        status: "blocked" as const,
        summary: "Nobody currently has your location shared with that name.",
      };
    }
    if (resolved.kind === "many") {
      // Never guess between people, same as picking a share recipient.
      const names = ambiguousMatchNames(
        resolved.matches,
        (grant) => grant.recipientDisplayName,
      );
      return {
        status: "blocked" as const,
        summary: names
          ? `${resolved.matches.length} active shares match that name: ${names}. Ask which one they meant.`
          : `${resolved.matches.length} active shares match that name. Ask which one they meant.`,
      };
    }
    const grant = resolved.match;
    // handleRevoke is best-effort (its own toast carries a real failure); the
    // same trust handleStopSos already gets for the identical shape.
    const revoked = await handleRevoke(grant.id);
    if (!revoked) return { status: "failed", summary: "The share outcome needs review." };
    return {
      status: "succeeded" as const,
      summary: `Stopped sharing your location with ${(grant.recipientDisplayName || "them").trim()}.`,
    };
  }, { prepare: (slots, choice) => prepareLocationResource("grant", slots, choice) });

  useLocalOnboardingActionHandler("location.approve_request", async (slots, context) => {
    const spoken = String(slots?.person ?? "").trim();
    if (!spoken) {
      return {
        status: "blocked" as const,
        summary: "Say whose request you want to approve.",
      };
    }
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary: vaultUnlockPrompt("before approving a request."),
      };
    }
    const boundId = context?.preparedBinding?.id;
    const bound = boundId ? pendingOwnerRequests.find((request) => request.id === boundId) : null;
    if (boundId && !bound) return { status: "blocked", summary: "That request changed. Review it again." };
    const resolved = bound ? ({ kind: "one", match: bound } as const) : resolveBySpokenName(
      pendingOwnerRequests,
      spoken,
      (request) => request.requesterDisplayName,
    );
    if (resolved.kind === "none") {
      return {
        status: "blocked" as const,
        summary: "Nobody is waiting on your decision with that name.",
      };
    }
    if (resolved.kind === "many") {
      const names = ambiguousMatchNames(
        resolved.matches,
        (request) => request.requesterDisplayName,
      );
      return {
        status: "blocked" as const,
        summary: names
          ? `${resolved.matches.length} requests match that name: ${names}. Ask which one they meant.`
          : `${resolved.matches.length} requests match that name. Ask which one they meant.`,
      };
    }
    const request = resolved.match;
    const approval = context?.preparedBinding?.approval as { hours: number; mode: OneLocationShareDurationMode } | undefined;
    const acknowledged = await handleApprove(request, approval ? {
      durationHoursOverride: approval.hours,
      durationModeOverride: approval.mode,
      expectedRequestRevision: Number(context?.preparedBinding?.requestRevision),
    } : undefined);
    if (!acknowledged) return { status: "failed", summary: "The request outcome needs review." };
    return {
      status: "succeeded" as const,
      summary: `Approved ${(request.requesterDisplayName || "their").trim()}'s request.`,
    };
  }, { prepare: (slots, choice) => prepareLocationResource("approval", slots, choice) });

  useLocalOnboardingActionHandler("location.decline_request", async (slots, context) => {
    const spoken = String(slots?.person ?? "").trim();
    if (!spoken) {
      return {
        status: "blocked" as const,
        summary: "Say whose request you want to decline.",
      };
    }
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary: vaultUnlockPrompt("before declining a request."),
      };
    }
    const boundId = context?.preparedBinding?.id;
    const bound = boundId ? pendingOwnerRequests.find((request) => request.id === boundId) : null;
    if (boundId && !bound) return { status: "blocked", summary: "That request changed. Review it again." };
    const resolved = bound ? ({ kind: "one", match: bound } as const) : resolveBySpokenName(
      pendingOwnerRequests,
      spoken,
      (request) => request.requesterDisplayName,
    );
    if (resolved.kind === "none") {
      return {
        status: "blocked" as const,
        summary: "Nobody is waiting on your decision with that name.",
      };
    }
    if (resolved.kind === "many") {
      const names = ambiguousMatchNames(
        resolved.matches,
        (request) => request.requesterDisplayName,
      );
      return {
        status: "blocked" as const,
        summary: names
          ? `${resolved.matches.length} requests match that name: ${names}. Ask which one they meant.`
          : `${resolved.matches.length} requests match that name. Ask which one they meant.`,
      };
    }
    const request = resolved.match;
    const acknowledged = await handleDeny(request.id);
    if (!acknowledged) return { status: "failed", summary: "The request outcome needs review." };
    return {
      status: "succeeded" as const,
      summary: `Declined ${(request.requesterDisplayName || "their").trim()}'s request.`,
    };
  }, { prepare: (slots, choice) => prepareLocationResource("request", slots, choice) });

  useLocalOnboardingActionHandler(
    "location.change_share_duration",
    async (slots) => {
      const spoken = String(slots?.person ?? "").trim();
      if (!spoken) {
        return {
          status: "blocked" as const,
          summary: "Say whose access time you want to change.",
        };
      }
      if (!vaultOwnerToken) {
        return {
          status: "blocked" as const,
          summary: vaultUnlockPrompt("before changing a share's time."),
        };
      }
      const requested = String(slots?.duration_hours ?? "").trim();
      if (!SHARE_VOICE_DURATION_VALUES.has(requested)) {
        return {
          status: "blocked" as const,
          summary:
            "Say how long: 15 minutes, 30 minutes, 1 hour, 2 hours, 4 hours, 8 hours, 24 hours, or until you stop it.",
        };
      }
      const resolved = resolveBySpokenName(
        activeOwnerGrants,
        spoken,
        (grant) => grant.recipientDisplayName,
      );
      if (resolved.kind === "none") {
        return {
          status: "blocked" as const,
          summary: "Nobody currently has your location shared with that name.",
        };
      }
      if (resolved.kind === "many") {
        const names = ambiguousMatchNames(
          resolved.matches,
          (grant) => grant.recipientDisplayName,
        );
        return {
          status: "blocked" as const,
          summary: names
            ? `${resolved.matches.length} active shares match that name: ${names}. Ask which one they meant.`
            : `${resolved.matches.length} active shares match that name. Ask which one they meant.`,
        };
      }
      const grant = resolved.match;
      const untilStopped = requested === SHARE_DURATION_UNTIL_STOP_VALUE;
      try {
        const updatedGrant = await OneLocationService.setGrantDuration({
          vaultOwnerToken,
          grantId: grant.id,
          durationHours: untilStopped ? null : Number(requested),
          durationMode: untilStopped ? "until_stopped" : "timed",
        });
        reconcileGrantDurationMutation(updatedGrant);
      } catch (error) {
        return {
          status: "blocked" as const,
          summary:
            error instanceof Error
              ? error.message
              : "Couldn't change the time. Try again.",
        };
      }
      const name = (grant.recipientDisplayName || "them").trim();
      return {
        status: "succeeded" as const,
        summary: untilStopped
          ? `Changed ${name}'s access to last until you stop it.`
          : `Changed ${name}'s access to ${shareVoiceDurationSpokenLabel(requested)}.`,
      };
    },
  );

  useLocalOnboardingActionHandler(
    "location.select_ask_recipient",
    async (slots, context) => {
      if (context?.preparedBinding) {
        const ids = context.preparedBinding.recipientIds as string[];
        setSelectedRequestOwnerIds(ids);
        router.replace("/one/location?action=ask", { scroll: false });
        return { status: "succeeded", summary: "Selected the people shown in your command.", routeAfter: "/one/location?action=ask", screenAfter: "one_location" };
      }
      // Mirrors location.select_share_recipient's own matching/ambiguity
      // rules exactly -- same connections list, same "never guess" discipline
      // -- because asking someone for location and sharing yours with
      // them draw from the identical pool of people.
      const resolvedRecipientId = String(
        slots?.resolvedRecipientId ?? "",
      ).trim();
      if (resolvedRecipientId) {
        addRequestOwner(resolvedRecipientId);
        const chosen = rankedRecipients.find(
          (candidate) => candidate.userId === resolvedRecipientId,
        );
        const chosenName = chosen ? recipientLabel(chosen).trim() : "";
        return {
          status: "succeeded" as const,
          summary: `${chosenName ? `Picked ${chosenName} to ask.` : "Picked one person to ask."} Say "send it" to send the request.`,
          data:
            chosen && chosenName
              ? {
                  subject: {
                    name: chosenName,
                    detail: recipientSubjectDetail(chosen),
                  },
                }
              : undefined,
        };
      }
      const raw = String(slots?.person ?? "").trim();
      if (!raw) {
        return {
          status: "blocked" as const,
          summary: "Say who you want to ask.",
        };
      }
      let { resolved, unresolved } = resolveSpokenNames(
        rankedRecipients,
        raw,
        recipientLabel,
        recommendationSearchText,
      );
      if (
        resolved.length === 0 &&
        unresolved.every((entry) => entry.kind === "not_found") &&
        !vaultOwnerToken
      ) {
        return {
          status: "blocked" as const,
          summary:
            vaultUnlockPrompt("to check whether your connections are there."),
        };
      }
      const stillMissing = unresolved.filter(
        (entry) => entry.kind === "not_found",
      );
      if (stillMissing.length > 0 && vaultOwnerToken) {
        try {
          const pages = await Promise.all(
            stillMissing.map((entry) =>
              OneLocationService.listRecipientsPage({
                vaultOwnerToken,
                page: 1,
                limit: 50,
                query: entry.spokenText,
              }),
            ),
          );
          if (pages.some((page) => page.hasMore)) {
            return {
              status: "blocked" as const,
              summary:
                "Too many connections match that name to choose safely. Open Location and select the person.",
            };
          }
          const freshRecipients = mergeRecipientsByUserId(
            ...pages.map((page) => page.items),
          );
          setPagedRecipientsByUserId((current) => {
            const next = new Map(current);
            for (const recipient of freshRecipients) {
              next.set(recipient.userId, recipient);
            }
            return next;
          });
          const freshPool = rankRecipientsForRecommendation(
            enrichRecipientsWithContactSignal(
              freshRecipients,
              contactMatchedUserIds,
            ),
            contactMatchedUserIds,
          );
          const retry = resolveSpokenNames(
            freshPool,
            stillMissing.map((entry) => entry.spokenText).join(", "),
            recipientLabel,
            recommendationSearchText,
          );
          resolved = [...resolved, ...retry.resolved];
          unresolved = [
            ...unresolved.filter((entry) => entry.kind !== "not_found"),
            ...retry.unresolved,
          ];
        } catch {
          return {
            status: "blocked" as const,
            summary:
              "Location is still loading your connections. Please try that name again in a moment.",
          };
        }
      }
      // A named Circle asks every location-ready member the same way naming
      // one asks that one person -- see location.select_share_recipient's own
      // Circle fallback just above, which this mirrors exactly.
      const stillUnnamedToAsk = unresolved.filter(
        (entry) => entry.kind === "not_found",
      );
      if (stillUnnamedToAsk.length > 0 && namedCircles.length > 0) {
        const remaining: typeof unresolved = unresolved.filter(
          (entry) => entry.kind !== "not_found",
        );
        for (const entry of stillUnnamedToAsk) {
          const { match: circleMatch } = matchCircleByName(
            namedCircles,
            entry.spokenText,
          );
          if (!circleMatch) {
            remaining.push(entry);
            continue;
          }
          try {
            const selection = await handleResolveNamedCircleRecipients(
              circleMatch.id,
              "location",
            );
            if (!selection.ready.length) {
              remaining.push(entry);
              continue;
            }
            for (const target of selection.ready) {
              if (
                !resolved.some(
                  (existing) => existing.userId === target.recipient.userId,
                )
              ) {
                resolved = [...resolved, target.recipient];
              }
            }
          } catch {
            remaining.push(entry);
          }
        }
        unresolved = remaining;
      }
      if (resolved.length === 0) {
        const ambiguous = unresolved.find(
          (entry) => entry.kind === "ambiguous",
        );
        if (ambiguous && ambiguous.kind === "ambiguous") {
          const names = ambiguousMatchNames(ambiguous.matches, recipientLabel);
          return {
            status: "blocked" as const,
            summary: names
              ? `${ambiguous.matches.length} people match that name: ${names}. Ask which one they meant.`
              : `${ambiguous.matches.length} people match that name. Ask which one they meant.`,
            data: {
              [VOICE_DISAMBIGUATION_DATA_KEY]: {
                actionId: "location.select_ask_recipient",
                resolveSlot: "resolvedRecipientId",
                slots: {},
                prompt: `${ambiguous.matches.length} people match "${ambiguous.spokenText}".`,
                candidates: ambiguous.matches.map((candidate) => ({
                  id: candidate.userId,
                  name: recipientLabel(candidate).trim() || "Someone",
                  detail: recommendationSearchText(candidate) ?? null,
                  actionLabel: "Ask",
                })),
              },
            },
          };
        }
        return {
          status: "blocked" as const,
          summary: "Nobody in your connections matches that name.",
        };
      }
      for (const match of resolved) {
        addRequestOwner(match.userId);
      }
      const matchedNames = resolved
        .map((match) => recipientLabel(match).trim())
        .filter(Boolean);
      const problems = unresolved.map((entry) => {
        if (entry.kind === "not_found") {
          return `couldn't find anyone named "${entry.spokenText}"`;
        }
        const names = ambiguousMatchNames(entry.matches, recipientLabel);
        return names
          ? `${entry.matches.length} people match "${entry.spokenText}" (${names}) -- ask which one`
          : `${entry.matches.length} people match "${entry.spokenText}" -- ask which one`;
      });
      const matchedSentence = matchedNames.length
        ? `Picked ${joinNamesForSpeech(matchedNames)} to ask.`
        : "Picked one person to ask.";
      const problemSentence = problems.length
        ? ` Also, ${problems.join("; ")}.`
        : "";
      const stillAmbiguous = unresolved.find(
        (entry) => entry.kind === "ambiguous",
      );
      return {
        status: "succeeded" as const,
        summary: `${matchedSentence}${problemSentence} Say "send it" to send the request.`,
        ...(stillAmbiguous && stillAmbiguous.kind === "ambiguous"
          ? {
              data: {
                [VOICE_DISAMBIGUATION_DATA_KEY]: {
                  actionId: "location.select_ask_recipient",
                  resolveSlot: "resolvedRecipientId",
                  slots: {},
                  prompt: `${stillAmbiguous.matches.length} people match "${stillAmbiguous.spokenText}".`,
                  candidates: stillAmbiguous.matches.map((candidate) => ({
                    id: candidate.userId,
                    name: recipientLabel(candidate).trim() || "Someone",
                    detail: recommendationSearchText(candidate) ?? null,
                    actionLabel: "Ask",
                  })),
                },
              },
            }
          : matchedNames.length
            ? {
                data: {
                  subject: {
                    name: joinNamesForSpeech(matchedNames),
                    detail:
                      resolved.length === 1
                        ? recipientSubjectDetail(resolved[0]!)
                        : null,
                  },
                },
              }
            : null),
      };
    },
    { prepare: (slots, choice, resources) => prepareCommandAudience("ask", slots, choice, true, resources) },
  );

  useLocalOnboardingActionHandler("location.send_request", async (slots, context) => {
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary: vaultUnlockPrompt("before sending a request."),
      };
    }
    // Ask for the length, never assume it -- the same rule
    // location.share_selected already follows, for the same reason. The
    // number here is what the other person is shown and approves, so a
    // guess is a question asked on their behalf. There is no Ask-screen
    // control to fall back to either: `durationHours` belongs to the
    // share composer and the link controls, so falling through would
    // request whatever an unrelated flow last set.
    //
    // "until you stop it" is deliberately absent: requestAccess is sent
    // as `requestedDurationMode: "timed"`, so an open-ended request has
    // nothing to map onto.
    const requestedDuration = String(context?.preparedBinding?.duration ?? slots?.duration_hours ?? "").trim();
    if (!ASK_VOICE_DURATION_VALUES.has(requestedDuration)) {
      return {
        status: "blocked" as const,
        summary:
          "For how long do you want location? You can say 15 minutes, 30 minutes, 1 hour, 2 hours, 4 hours, 8 hours, or 24 hours.",
      };
    }
    if (!context?.preparedBinding && !selectedRequestOwners.length) {
      return {
        status: "blocked" as const,
        summary: "Choose who you want to ask first.",
      };
    }
    const commandedOwners = context?.preparedBinding
      ? (context.preparedBinding.people as Array<{ id: string; name: string }>).map((person) => ({ userId: person.id, name: person.name }))
      : selectedRequestOwners.map((person) => ({ userId: person.userId, name: recipientLabel(person) }));
    const ownerNames = commandedOwners.map((person) => person.name.trim()).filter(Boolean);
    const names = ownerNames.join(", ");
    const executionContext = context?.preparedBinding ? {...context,preparedBinding:pendingAudienceBinding(context.preparedBinding,context.continuation)} : context;
    const result = await handleRequestAccess(null, requestedDuration, context?.operationId ? executionContext : undefined);
    if (!result.sent || (context?.operationId && !result.completed)) {
      return {
        status: "blocked" as const,
        summary: result.sent ? "Some requests were sent. Review Requests before taking another action." : "The request could not be confirmed. Review Requests before trying again.",
      };
    }
    return {
      status: "succeeded" as const,
      summary:
        commandedOwners.length === 1
          ? `Asked ${names || "them"} for location.`
          : `Asked ${commandedOwners.length} people for location.`,
      data: ownerNames.length
        ? {
            subject: {
              name: joinNamesForSpeech(ownerNames),
              detail:
                commandedOwners.length === 1
                  ? undefined
                  : `${commandedOwners.length} people`,
            },
          }
        : undefined,
    };
  }, { prepare: (slots, choice, resources, continuation) => prepareCommandAudience("ask", slots, choice, false, resources, continuation) });

  useLocalOnboardingActionHandler("location.stop_sos", async (_slots, context) => {
    const binding = context?.preparedBinding;
    if (!binding || typeof binding.startedAt !== "string" || !Array.isArray(binding.grantIds))
      return { status: "blocked", summary: "Review this SMS before stopping its shares." };
    const result = await handleStopSos(
      context?.signal,
      { startedAt: binding.startedAt, grantIds: binding.grantIds as string[] },
    );
    return { status: result.unresolved.length ? "blocked" : "succeeded",
      summary: result.unresolved.length
        ? `Stopped ${result.revoked.length} SMS shares. ${result.unresolved.length} remain unresolved; review the SMS screen.`
        : result.revoked.length
          ? `SMS stopped. Verified ${result.revoked.length} shares ended.`
          : "No active SMS shares matched that request.",
    };
  }, { prepare: () => {
    const grantIds = mergeSosGrantIds(sosIncident, activeSosGrants.map((grant) => grant.id));
    return !vaultOwnerToken || !grantIds.length
      ? { status: "blocked", gate: "input", summary: "There is no active SMS to stop, or One needs to be unlocked." }
      : { status: "ready", binding: { owner: auth.userId, startedAt: sosIncident?.startedAt ?? "", grantIds: [...grantIds].sort() },
          summary: `Stop this SMS and revoke its ${grantIds.length} live location shares.` };
  } });

  const resolveTriggerSos = useCallback(
    async (): Promise<LocalOnboardingActionResult> => {
      // Voice can never send SOS. It may only bring the owner to the governed
      // review surface; the explicit native Action Button path remains separate
      // and continues to use its system-confirmed adapter.
      router.replace(`${ROUTES.ONE_LOCATION}?action=sos`, { scroll: false });
      return {
        status: "succeeded" as const,
        summary: "Opening the SMS review screen. Nothing has been sent.",
      };
    },
    [router],
  );

  useLocalOnboardingActionHandler("location.trigger_sos", resolveTriggerSos);

  useLocalOnboardingActionHandler("location.sos_default", async (_slots) => {
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary: vaultUnlockPrompt("before sending an SMS alert."),
      };
    }
    // Never invented: an unreadable preference falls back to "open", the
    // same safe choice a person who never touched this setting already
    // gets -- never the more consequential "trigger" branch.
    let defaultAction: "open" | "trigger" = "open";
    try {
      const preference =
        await OneLocationService.getSosVoicePreference(vaultOwnerToken);
      defaultAction = preference.defaultAction;
    } catch {
      defaultAction = "open";
    }
    if (defaultAction === "trigger") {
      return resolveTriggerSos();
    }
    router.replace(`${ROUTES.ONE_LOCATION}?action=sos`, { scroll: false });
    return {
      status: "succeeded" as const,
      summary: "Opening the SMS screen.",
    };
  });

  const prepareEmergencyContact = async (adding: boolean, slots: Record<string, unknown>, choice?: string, resources?: LocalActionResources): Promise<LocalActionPreparation> => {
    if (!auth.userId || !vaultOwnerToken) return { status: "blocked", gate: "input", summary: vaultUnlockPrompt("to review emergency contacts.") };
    const [members, recipients] = await Promise.all([
      OneLocationService.getSmsContacts(vaultOwnerToken),
      readAllCommandPeople((page) => OneLocationService.listRecipientsPage({ vaultOwnerToken, page, limit: 100 })),
    ]);
    const pool = adding ? recipients.filter(isSosShareReadyRecipient) : recipients.filter((person) => members.includes(person.userId));
    const source = resources?.person;
    const exact = source?.length === 1 && source[0]?.kind === "person" ? source[0].id : choice;
    const prepared = prepareCommandPeople({ owner: auth.userId, person: slots.person, chosenResourceId: exact,
      selectedIds: [], people: pool.map((person) => ({ id: person.userId, name: recipientLabel(person), keyId: person.keyId,
        detail: recipientSubjectDetail(person) || undefined, ready: isSosShareReadyRecipient(person) })),
      requiresReady: adding, extra: { currentMembership: [...members].sort(), added: adding },
    });
    if (prepared.status !== "ready") return { ...prepared, summary: pool.length ? prepared.summary : adding
      ? "No eligible emergency contacts are available. Choose a connection ready to receive location in One."
      : "No matching emergency contact could be verified. Review your current SMS list." };
    return { ...prepared, summary: `${adding ? "Add" : "Remove"} ${(prepared.binding.people as Array<{name: string}>).map((person) => person.name).join(", ")} ${adding ? "to" : "from"} your emergency contacts. ${adding ? "They will receive your Location when you send an SMS." : "Future SMS alerts will no longer include them."}` };
  };
  useLocalOnboardingActionHandler("location.add_emergency_contact", async (_slots, context) => {
    const ids = context?.preparedBinding?.recipientIds as string[] | undefined;
    if (ids?.length !== 1 || !context?.operationId || !context.humanConfirmationToken)
      return { status: "blocked", summary: "Review the exact emergency contact first." };
    const added = await handleAddSmsContact(ids[0]!, context.operationId);
    return { status: added ? "succeeded" : "failed", summary: added ? "Emergency contact added." : "The contact change needs review." };
  }, { prepare: (slots, choice, resources) => prepareEmergencyContact(true, slots, choice, resources) });
  useLocalOnboardingActionHandler("location.remove_emergency_contact", async (_slots, context) => {
    const ids = context?.preparedBinding?.recipientIds as string[] | undefined;
    if (ids?.length !== 1 || !context?.operationId || !context.humanConfirmationToken)
      return { status: "blocked", summary: "Review the exact emergency contact first." };
    const removed = await handleRemoveSmsContact(ids[0]!, context.operationId);
    return { status: removed ? "succeeded" : "failed", summary: removed ? "Emergency contact removed." : "The contact change needs review." };
  }, { prepare: (slots, choice, resources) => prepareEmergencyContact(false, slots, choice, resources) });

  const prepareAutoApproval = (slots: Record<string, unknown>, chosenCircleId?: string) =>
    prepareAutoApprovalCommand({ owner: auth.userId, slots, ruleVersion: autoApprovePreference.ruleVersion,
      circles: namedCircles, chosenCircleId });
  useLocalOnboardingActionHandler("location.set_auto_share", async (slots, context) => {
    const prepared = prepareAutoApproval(slots, context?.chosenResourceId);
    if (prepared.status !== "ready") return { status: "blocked" as const, summary: prepared.summary };
    const saved = await handleAutoApproveChange({
      enabled: prepared.binding.enabled === true,
      scope: prepared.binding.scope as AutoApproveScope | null,
    });
    if (!saved) return { status: "failed" as const, summary: "Automatic approval was not saved. Review the current setting." };
    return { status: "succeeded" as const, summary: saved.enabled
      ? "Automatic approval is on for the selected scope. Waiting requests still need your answer."
      : "Automatic approval is off. Each new request will need your answer." };
  }, { prepare: prepareAutoApproval });

  /**
   * Shared by the add/remove circle voice handlers.
   *
   * Returns either the single circle the person meant, or the sentence One
   * should say instead of guessing. Membership changes are irreversible from
   * the other person's side, so an ambiguous circle name must stop the action
   * rather than resolve to whichever circle happens to sort first.
   */
  const resolveVoiceCircle = useCallback(
    (
      spoken: string,
    ): { circle: OneLocationCircleSummary } | { blocked: string } => {
      const circleNames = namedCircles.map((circle) => circle.name).join(", ");
      if (!namedCircles.length) {
        return {
          blocked:
            "You do not have any circles yet. Say create a circle first.",
        };
      }
      if (!spoken) {
        // One circle means there is nothing to disambiguate, so not naming it is
        // unambiguous rather than incomplete.
        const [onlyCircle] = namedCircles;
        if (onlyCircle && namedCircles.length === 1) {
          return { circle: onlyCircle };
        }
        return { blocked: `Say which circle: ${circleNames}.` };
      }
      const { match, ambiguous } = matchCircleByName(namedCircles, spoken);
      if (ambiguous.length) {
        return {
          blocked: `More than one circle matches that: ${ambiguous
            .map((circle) => circle.name)
            .join(", ")}. Say which one.`,
        };
      }
      if (!match) {
        return {
          blocked: `You do not have a circle by that name. Your circles are: ${circleNames}.`,
        };
      }
      return { circle: match };
    },
    [namedCircles],
  );

  /** Shared by the accept/decline circle-invitation voice handlers. */
  const resolveVoiceCircleInvite = useCallback(
    (
      spoken: string,
    ): { invite: OneLocationCircleMemberInvite } | { blocked: string } => {
      if (!incomingCircleMemberInvites.length) {
        return { blocked: "You do not have any pending circle invitations." };
      }
      if (!spoken) {
        const [onlyInvite] = incomingCircleMemberInvites;
        if (onlyInvite && incomingCircleMemberInvites.length === 1) {
          return { invite: onlyInvite };
        }
        return {
          blocked: `Say which circle: ${incomingCircleMemberInvites
            .map((invite) => invite.circleName)
            .join(", ")}.`,
        };
      }
      const resolved = resolveBySpokenName(
        incomingCircleMemberInvites,
        spoken,
        (invite) => invite.circleName,
      );
      if (resolved.kind === "none") {
        return {
          blocked: `No pending invitation matches that circle name. Your invitations are: ${incomingCircleMemberInvites
            .map((invite) => invite.circleName)
            .join(", ")}.`,
        };
      }
      if (resolved.kind === "many") {
        return {
          blocked: `More than one invitation matches that: ${ambiguousMatchNames(
            resolved.matches,
            (invite) => invite.circleName,
          )}. Say which one.`,
        };
      }
      return { invite: resolved.match };
    },
    [incomingCircleMemberInvites],
  );

  useLocalOnboardingActionHandler("location.create_circle", async (slots) => {
    const spokenName = String(slots?.name ?? "").trim();
    if (!spokenName) {
      return {
        status: "blocked" as const,
        summary: "Say what you want to call the circle.",
      };
    }
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary:
          vaultUnlockPrompt("to create a circle."),
      };
    }
    const spokenKind = String(slots?.kind ?? "")
      .trim()
      .toLowerCase();
    const kind: OneLocationCircleKind =
      spokenKind === "family"
        ? "family"
        : spokenKind === "friends"
          ? "friends"
          : "other";
    // Exact name only. A near match must still create the circle the person
    // asked for; silently treating "Family trip" as the existing "Family" would
    // leave them adding people to the wrong group.
    const duplicate = namedCircles.find(
      (circle) =>
        normalizeSpokenName(circle.name) === normalizeSpokenName(spokenName),
    );
    if (duplicate) {
      return {
        status: "succeeded" as const,
        summary: `You already have a circle called ${duplicate.name}.`,
      };
    }
    try {
      const circle = await handleCreateNamedCircle(spokenName, kind);
      return {
        status: "succeeded" as const,
        summary: `Created the circle ${circle.name}. Nobody is in it yet -- say who to add.`,
      };
    } catch (error) {
      return {
        status: "failed" as const,
        summary: oneLocationErrorMessage(error, "Could not create the circle."),
      };
    }
  });

  const prepareAddToCircle: import("@/lib/agent/local-onboarding-actions").LocalActionPreparer = (slots, choice, resources, continuation) =>
    prepareCircleMembership({ owner: vaultOwnerToken ? auth.userId : null, slots, choice, resources, continuation,
      ports: {
        connectionPrerequisite: auth.user ? locationConnectionPrerequisite(()=>auth.user!.getIdToken()) : undefined,
        circles: () => OneLocationService.listCircles(vaultOwnerToken!),
        overview: (circleId) => OneLocationService.getCircleOverview({ vaultOwnerToken: vaultOwnerToken!, circleId }),
        eligible: (circleId, page) => OneLocationService.listNamedCircleEligibleConnectionsPage({ vaultOwnerToken: vaultOwnerToken!, circleId, page, limit: 100 }),
        members: (circleId, page) => OneLocationService.listCircleMembersPage({ vaultOwnerToken: vaultOwnerToken!, circleId, page, limit: 100 }),
      },
    });
  useLocalOnboardingActionHandler("location.add_to_circle", async (slots, context) => {
    // The registry revalidates this exact owner-prepared audience immediately
    // before dispatch. A command never re-resolves its confirmed circle name.
    const prepared = context?.preparedBinding;
    if (!prepared || !vaultOwnerToken || prepared.owner !== auth.userId) {
      return { status: "blocked", summary: "Review the circle and everyone to add before continuing." };
    }
    const binding = prepared as CircleMembershipBinding;
    const result = await executeCircleMembership({ binding, signal: context.signal, continuation:context.continuation,
      add: (inviteeUserIds, batchIndex) => OneLocationService.addNamedCircleMembers({
        vaultOwnerToken, circleId: binding.circleId, inviteeUserIds,
        operationId: context.operationId, batchIndex, batchCount: Math.ceil(binding.people.filter((person) => !person.member).length / 20),
        commandDirectiveId: context.directiveId ?? undefined,
      }),
    });
    scheduleNamedCircleStateRefresh();
    const complete = !result.unknown.length && !result.notAttempted.length && !result.invited.length
      && result.skipped.every((id) => result.skippedReasons[id] === "already_member");
    const names = (ids: string[]) => ids.map((id) => binding.people.find((person) => person.userId === id)?.displayName || "a selected person").join(", ");
    const summary = [
      result.completedEarlier.length ? `${result.completedEarlier.length} earlier membership results were already recorded.` : "",
      result.added.length ? `Added ${names(result.added)} to ${binding.circleName}.` : "No new members were added.",
      result.skipped.length ? `Skipped ${names(result.skipped)}: ${[...new Set(result.skipped.map((id) => result.skippedReasons[id] === "already_member" ? "already in this circle" : "not currently eligible"))].join(", ")}.` : "",
      result.invited.length ? `${result.invited.length} invitations are pending; those people have not joined.` : "",
      result.unknown.length ? `The result for ${names(result.unknown)} could not be confirmed. Review this circle before retrying.` : "",
      result.notAttempted.length ? `${result.notAttempted.length} people were not attempted.` : "",
    ].filter(Boolean).join(" ");
    return { status: complete ? "succeeded" : "blocked", summary, data: { membership: result } };
  }, { prepare: prepareAddToCircle });

  const prepareCircleManagementAction = (action:CircleManagementAction,slots:Record<string,unknown>,choice?:string,resources?:LocalActionResources) =>
    prepareCircleManagement({owner:vaultOwnerToken ? auth.userId : null,action,slots,choice,resources,
      circles:()=>OneLocationService.listCircles(vaultOwnerToken!),
      overview:(circleId)=>OneLocationService.getCircleOverview({vaultOwnerToken:vaultOwnerToken!,circleId}),
      members:(circleId,page)=>OneLocationService.listCircleMembersPage({vaultOwnerToken:vaultOwnerToken!,circleId,page,limit:100}),
      invites:()=>OneLocationService.listNamedCircleMemberInvites({vaultOwnerToken:vaultOwnerToken!,direction:"incoming"}),
    });
  const executeCircleManagementAction = async(action:CircleManagementAction,context:LocalOnboardingActionContext):Promise<LocalOnboardingActionResult> => {
    const owner=auth.userId,binding=context.preparedBinding as CircleManagementBinding | undefined;
    const current=()=>shareAudienceOwnerUserIdRef.current===owner && !context.signal?.aborted;
    if (!owner || !vaultOwnerToken || !binding || binding.owner!==owner || binding.action!==action || !context.operationId || !current())
      return {status:"blocked",summary:"Review the exact circle change before continuing."};
    try {
      const receipt=await OneLocationService.executeCircleManagementCommand({vaultOwnerToken,operationId:context.operationId,binding});
      verifyCircleManagementReceipt(receipt,binding,context.operationId);
      if (!current()) return {status:"failed",summary:"The command or account changed. Review the recorded circle result after unlocking."};
      scheduleNamedCircleStateRefresh();
      const route = action==="location.delete_circle" || action==="location.leave_circle" || action==="location.decline_circle_invite"
        ? "/one/location?view=people" : `/one/location?${new URLSearchParams({action:"circle-detail",circleId:binding.circleId,view:"people"})}`;
      router.push(route);
      return {status:"succeeded",summary:circleManagementResult(binding),routeAfter:route,screenAfter:"one_location"};
    } catch(error) {
      return {status:"failed",summary:oneLocationErrorMessage(error,"The circle outcome needs review. Resume to check its recorded result.")};
    }
  };

  useLocalOnboardingActionHandler(
    "location.remove_from_circle",
    async (slots, context) => {
      if (context?.operationId || context?.preparedBinding) return executeCircleManagementAction("location.remove_from_circle",context);
      const spokenPerson = String(slots?.person ?? "").trim();
      if (!spokenPerson) {
        return {
          status: "blocked" as const,
          summary: "Say who you want to remove from the circle.",
        };
      }
      // Removal is destructive and its confirmation card names exactly one
      // person -- deliberately narrower than add_to_circle's multi-person
      // support rather than building a multi-subject confirmation UI here.
      if (splitSpokenNames(spokenPerson).length > 1) {
        return {
          status: "blocked" as const,
          summary: "Remove people from a circle one at a time.",
        };
      }
      if (!vaultOwnerToken) {
        return {
          status: "blocked" as const,
          summary:
            vaultUnlockPrompt("to see your circles."),
        };
      }
      const resolvedCircle = resolveVoiceCircle(
        String(slots?.circle ?? "").trim(),
      );
      if ("blocked" in resolvedCircle) {
        return { status: "blocked" as const, summary: resolvedCircle.blocked };
      }
      const circle = resolvedCircle.circle;
      if (circle.viewerCapabilities?.canManageCircle === false) {
        return {
          status: "blocked" as const,
          summary: `You cannot change who is in ${circle.name}. Only its owner can.`,
        };
      }
      let detail: OneLocationCircleDetail;
      try {
        detail = await handleLoadNamedCircle(circle.id);
      } catch (error) {
        return {
          status: "failed" as const,
          summary: oneLocationErrorMessage(
            error,
            "Could not load who is in that circle.",
          ),
        };
      }
      // Only people actually IN the circle. Matching the wider connection list
      // would let "remove Sarah" report success about somebody who was never a
      // member, leaving the real membership untouched and the person believing
      // otherwise.
      const { resolved: circleMatches, unresolved: circleUnresolved } =
        resolveSpokenNames(
          detail.members,
          spokenPerson,
          (member) => member.displayName,
        );
      if (circleMatches.length === 0) {
        const ambiguous = circleUnresolved.find(
          (entry) => entry.kind === "ambiguous",
        );
        if (ambiguous && ambiguous.kind === "ambiguous") {
          return {
            status: "blocked" as const,
            summary: `More than one person in ${circle.name} matches that name: ${ambiguous.matches
              .map((member) => member.displayName)
              .join(", ")}. Say which one.`,
          };
        }
        return {
          status: "blocked" as const,
          summary: `Nobody in ${circle.name} matches that name.`,
        };
      }
      const member = circleMatches[0];
      if (!member) {
        return {
          status: "blocked" as const,
          summary: `Nobody in ${circle.name} matches that name.`,
        };
      }
      if (member.role === "owner") {
        return {
          status: "blocked" as const,
          summary: `${member.displayName} owns ${circle.name}, so they cannot be removed from it.`,
        };
      }
      if (!context?.directiveId && !context?.humanConfirmationToken) {
        // Removing someone from a circle takes away what that circle shared
        // with them. It is not the person's own data to put back, so this is
        // shown before it happens rather than reported afterwards.
        return {
          status: "blocked" as const,
          summary: `Removing ${member.displayName} from ${circle.name} needs a confirmation.`,
          data: {
            [VOICE_CONFIRM_DATA_KEY]: {
              actionId: "location.remove_from_circle",
              slots: {
                person: spokenPerson,
                circle: String(slots?.circle ?? ""),
              },
              prompt: `Remove ${member.displayName} from ${circle.name}?`,
              subject: { name: member.displayName, detail: circle.name },
              consequence:
                getKaiActionById("location.remove_from_circle")?.meaning ??
                null,
              confirmLabel: "Remove",
            },
          },
        };
      }
      try {
        await handleRemoveNamedCircleMember(circle.id, member.userId);
      } catch (error) {
        return {
          status: "failed" as const,
          summary: oneLocationErrorMessage(
            error,
            "Could not remove that person from the circle.",
          ),
        };
      }
      return {
        status: "succeeded" as const,
        summary: `Removed ${member.displayName} from ${circle.name}. They no longer get your location through it.`,
      };
    },
    {prepare:(slots,choice,resources)=>prepareCircleManagementAction("location.remove_from_circle",slots,choice,resources)},
  );

  useLocalOnboardingActionHandler("location.rename_circle", async (slots, context) => {
      if (context?.operationId || context?.preparedBinding) return executeCircleManagementAction("location.rename_circle",context);
    const spokenName = String(slots?.name ?? "").trim();
    if (!spokenName) {
      return {
        status: "blocked" as const,
        summary: "Say what you want to rename the circle to.",
      };
    }
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary:
          vaultUnlockPrompt("to see your circles."),
      };
    }
    const resolvedCircleId = String(slots?.resolvedCircleId ?? "").trim();
    const exactCircle = resolvedCircleId
      ? (namedCircles.find((candidate) => candidate.id === resolvedCircleId) ??
        null)
      : null;
    const resolved = exactCircle
      ? ({ circle: exactCircle } as const)
      : resolveVoiceCircle(String(slots?.circle ?? "").trim());
    if ("blocked" in resolved) {
      return { status: "blocked" as const, summary: resolved.blocked };
    }
    const circle = resolved.circle;
    if (circle.viewerCapabilities?.canManageCircle === false) {
      return {
        status: "blocked" as const,
        summary: `You cannot rename ${circle.name}. Only its owner can.`,
      };
    }
    // Exact name only, same discipline as creating one -- a near match must
    // still rename to what was actually said rather than silently no-op'ing.
    if (normalizeSpokenName(circle.name) === normalizeSpokenName(spokenName)) {
      return {
        status: "succeeded" as const,
        summary: `${circle.name} is already called that.`,
      };
    }
    const duplicate = namedCircles.find(
      (other) =>
        other.id !== circle.id &&
        normalizeSpokenName(other.name) === normalizeSpokenName(spokenName),
    );
    if (duplicate) {
      return {
        status: "blocked" as const,
        summary: `You already have a circle called ${duplicate.name}. Pick a different name.`,
      };
    }
    try {
      const renamed = await handleRenameNamedCircle(circle.id, spokenName);
      return {
        status: "succeeded" as const,
        summary: `Renamed ${circle.name} to ${renamed.name}.`,
      };
    } catch (error) {
      return {
        status: "failed" as const,
        summary: oneLocationErrorMessage(error, "Could not rename the circle."),
      };
    }
  }, {prepare:(slots,choice,resources)=>prepareCircleManagementAction("location.rename_circle",slots,choice,resources)});

  useLocalOnboardingActionHandler("location.leave_circle", async (slots, context) => {
      if (context?.operationId || context?.preparedBinding) return executeCircleManagementAction("location.leave_circle",context);
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary:
          vaultUnlockPrompt("to see your circles."),
      };
    }
    const resolved = resolveVoiceCircle(String(slots?.circle ?? "").trim());
    if ("blocked" in resolved) {
      return { status: "blocked" as const, summary: resolved.blocked };
    }
    const circle = resolved.circle;
    if (circle.role === "owner") {
      return {
        status: "blocked" as const,
        summary: `You own ${circle.name}, so you cannot leave it. Delete it instead, or hand off ownership first.`,
      };
    }
    if (!context?.directiveId && !context?.humanConfirmationToken) {
      // Leaving takes away what this circle was sharing with the person, and
      // is not always reversible if the owner does not re-invite them.
      return {
        status: "blocked" as const,
        summary: `Leaving ${circle.name} needs a confirmation.`,
        data: {
          [VOICE_CONFIRM_DATA_KEY]: {
            actionId: "location.leave_circle",
            slots: { circle: String(slots?.circle ?? "") },
            prompt: `Leave ${circle.name}?`,
            subject: { name: circle.name, detail: null },
            consequence:
              getKaiActionById("location.leave_circle")?.meaning ?? null,
            confirmLabel: "Leave",
          },
        },
      };
    }
    try {
      await handleLeaveNamedCircle(circle.id);
    } catch (error) {
      return {
        status: "failed" as const,
        summary: oneLocationErrorMessage(error, "Could not leave the circle."),
      };
    }
    return {
      status: "succeeded" as const,
      summary: `You left ${circle.name}.`,
    };
  }, {prepare:(slots,choice,resources)=>prepareCircleManagementAction("location.leave_circle",slots,choice,resources)});

  useLocalOnboardingActionHandler("location.delete_circle", async (slots, context) => {
      if (context?.operationId || context?.preparedBinding) return executeCircleManagementAction("location.delete_circle",context);
    if (!vaultOwnerToken) {
      return {
        status: "blocked" as const,
        summary:
          vaultUnlockPrompt("to see your circles."),
      };
    }
    const resolved = resolveVoiceCircle(String(slots?.circle ?? "").trim());
    if ("blocked" in resolved) {
      return { status: "blocked" as const, summary: resolved.blocked };
    }
    const circle = resolved.circle;
    if (circle.role !== "owner") {
      return {
        status: "blocked" as const,
        summary: `You cannot delete ${circle.name}. Only its owner can -- leave it instead.`,
      };
    }
    if (!context?.directiveId && !context?.humanConfirmationToken) {
      return {
        status: "blocked" as const,
        summary: `Deleting ${circle.name} needs a confirmation.`,
        data: {
          [VOICE_CONFIRM_DATA_KEY]: {
            actionId: "location.delete_circle",
            slots: { circle: String(slots?.circle ?? "") },
            prompt: `Delete ${circle.name}? Everyone in it loses access through it.`,
            subject: {
              name: circle.name,
              detail: circleMemberCountLabel(circle.memberCount),
            },
            consequence:
              getKaiActionById("location.delete_circle")?.meaning ?? null,
            confirmLabel: "Delete",
          },
        },
      };
    }
    try {
      await handleDeleteNamedCircle(circle.id);
    } catch (error) {
      return {
        status: "failed" as const,
        summary: oneLocationErrorMessage(error, "Could not delete the circle."),
      };
    }
    return {
      status: "succeeded" as const,
      summary: `Deleted ${circle.name}.`,
    };
  }, {prepare:(slots,choice,resources)=>prepareCircleManagementAction("location.delete_circle",slots,choice,resources)});

  useLocalOnboardingActionHandler(
    "location.accept_circle_invite",
    async (slots, context) => {
      if (context?.operationId || context?.preparedBinding) return executeCircleManagementAction("location.accept_circle_invite",context);
      if (!vaultOwnerToken) {
        return {
          status: "blocked" as const,
          summary:
            vaultUnlockPrompt("to see your circle invitations."),
        };
      }
      const resolved = resolveVoiceCircleInvite(
        String(slots?.circle ?? "").trim(),
      );
      if ("blocked" in resolved) {
        return { status: "blocked" as const, summary: resolved.blocked };
      }
      try {
        await handleAcceptNamedCircleMemberInvite(resolved.invite.id);
      } catch (error) {
        return {
          status: "failed" as const,
          summary: oneLocationErrorMessage(error, "Could not join the circle."),
        };
      }
      return {
        status: "succeeded" as const,
        summary: `Joined ${resolved.invite.circleName}.`,
      };
    },
    {prepare:(slots,choice,resources)=>prepareCircleManagementAction("location.accept_circle_invite",slots,choice,resources)},
  );

  useLocalOnboardingActionHandler(
    "location.decline_circle_invite",
    async (slots, context) => {
      if (context?.operationId || context?.preparedBinding) return executeCircleManagementAction("location.decline_circle_invite",context);
      if (!vaultOwnerToken) {
        return {
          status: "blocked" as const,
          summary:
            vaultUnlockPrompt("to see your circle invitations."),
        };
      }
      const resolved = resolveVoiceCircleInvite(
        String(slots?.circle ?? "").trim(),
      );
      if ("blocked" in resolved) {
        return { status: "blocked" as const, summary: resolved.blocked };
      }
      try {
        await handleDeclineNamedCircleMemberInvite(resolved.invite.id);
      } catch (error) {
        return {
          status: "failed" as const,
          summary: oneLocationErrorMessage(
            error,
            "Could not decline the invitation.",
          ),
        };
      }
      return {
        status: "succeeded" as const,
        summary: `Declined the invitation to ${resolved.invite.circleName}.`,
      };
    },
    {prepare:(slots,choice,resources)=>prepareCircleManagementAction("location.decline_circle_invite",slots,choice,resources)},
  );

  useLocalOnboardingActionHandler(
    "location.save_current_location",
    async (slots) => {
      const spokenLabel = String(slots?.label ?? "").trim();
      if (!spokenLabel) {
        return {
          status: "blocked" as const,
          summary:
            "Say what to call this place -- home, work, or a name like the gym.",
        };
      }
      if (!vaultKey || !vaultOwnerToken || !auth.userId) {
        return {
          status: "blocked" as const,
          summary:
            vaultUnlockPrompt("to save a place."),
        };
      }
      const normalized = normalizeSpokenName(spokenLabel);
      const category: SavedLocationCategory =
        normalized === "home"
          ? "home"
          : normalized === "work"
            ? "work"
            : "other";
      const readiness = await ensureForegroundLocationReady({
        capturePoint: true,
        announce: false,
      });
      if (!readiness.ready || !readiness.point) {
        return {
          status: "failed" as const,
          summary:
            "Could not get your current location. Check that location access is on and try again.",
        };
      }
      try {
        await addSavedLocation({
          context: { userId: auth.userId, vaultKey, vaultOwnerToken },
          input: {
            category,
            label: spokenLabel,
            latitude: readiness.point.latitude,
            longitude: readiness.point.longitude,
          },
        });
      } catch (error) {
        if (error instanceof DuplicateSavedLocationError) {
          return {
            status: "succeeded" as const,
            summary: `You already have a saved place near here called ${error.existingLabel}.`,
          };
        }
        return {
          status: "failed" as const,
          summary: oneLocationErrorMessage(
            error,
            "Could not save this location.",
          ),
        };
      }
      return {
        status: "succeeded" as const,
        summary:
          category === "other"
            ? `Saved this location as ${spokenLabel}.`
            : `Saved this location as ${defaultLabelForCategory(category)}.`,
      };
    },
  );

  useLocalOnboardingActionHandler(
    "location.delete_saved_location",
    async (slots, context) => {
      const spokenLabel = String(slots?.label ?? "").trim();
      if (!vaultKey || !vaultOwnerToken || !auth.userId) {
        return {
          status: "blocked" as const,
          summary:
            vaultUnlockPrompt("to see your saved places."),
        };
      }
      let saved: SavedLocation[];
      try {
        saved = await loadSavedLocations({
          userId: auth.userId,
          vaultKey,
          vaultOwnerToken,
        });
      } catch (error) {
        return {
          status: "failed" as const,
          summary: oneLocationErrorMessage(
            error,
            "Could not load your saved places.",
          ),
        };
      }
      if (!saved.length) {
        return {
          status: "blocked" as const,
          summary: "You do not have any saved places yet.",
        };
      }
      let target: SavedLocation | undefined;
      if (!spokenLabel && saved.length === 1) {
        target = saved[0];
      } else {
        const resolved = resolveBySpokenName(
          saved,
          spokenLabel,
          (loc) => loc.label,
        );
        if (resolved.kind === "none") {
          return {
            status: "blocked" as const,
            summary: spokenLabel
              ? `No saved place matches that name. Your saved places are: ${saved
                  .map((loc) => loc.label)
                  .join(", ")}.`
              : `Say which saved place: ${saved.map((loc) => loc.label).join(", ")}.`,
          };
        }
        if (resolved.kind === "many") {
          return {
            status: "blocked" as const,
            summary: `More than one saved place matches that: ${ambiguousMatchNames(
              resolved.matches,
              (loc) => loc.label,
            )}. Say which one.`,
          };
        }
        target = resolved.match;
      }
      if (!target) {
        return {
          status: "blocked" as const,
          summary: "You do not have any saved places yet.",
        };
      }
      const resolvedTarget = target;
      if (!context?.directiveId && !context?.humanConfirmationToken) {
        return {
          status: "blocked" as const,
          summary: `Deleting ${resolvedTarget.label} needs a confirmation.`,
          data: {
            [VOICE_CONFIRM_DATA_KEY]: {
              actionId: "location.delete_saved_location",
              slots: { label: spokenLabel },
              prompt: `Delete the saved place called ${resolvedTarget.label}?`,
              subject: {
                name: resolvedTarget.label,
                detail: resolvedTarget.address ?? null,
              },
              consequence:
                getKaiActionById("location.delete_saved_location")?.meaning ??
                null,
              confirmLabel: "Delete",
            },
          },
        };
      }
      try {
        await removeSavedLocation({
          context: { userId: auth.userId, vaultKey, vaultOwnerToken },
          id: resolvedTarget.id,
        });
      } catch (error) {
        return {
          status: "failed" as const,
          summary: oneLocationErrorMessage(
            error,
            "Could not delete that saved place.",
          ),
        };
      }
      return {
        status: "succeeded" as const,
        summary: `Deleted ${resolvedTarget.label}.`,
      };
    },
  );

  const handleAutoApproveChange = useCallback(
    async (input: {
      enabled: boolean;
      scope?: AutoApproveScope | null;
      durationHours?: number | null;
    }) => {
      if (
        !vaultOwnerToken ||
        !auth.userId ||
        autoApprovePreferenceMutationRef.current
      ) return null;
      const enabled = Boolean(input.enabled && input.scope);
      const hasDuration =
        enabled &&
        typeof input.durationHours === "number" &&
        Number.isFinite(input.durationHours) &&
        input.durationHours > 0;
      autoApprovePreferenceMutationRef.current = true;
      try {
        const preference = await OneLocationService.updateAutoApprovePreference(
          {
            vaultOwnerToken,
            enabled,
            scope: enabled ? (input.scope ?? null) : null,
            ...(hasDuration ? { durationHours: input.durationHours! } : {}),
          },
        );
        OneLocationStateResource.mergeAutoApprovePreference(
          auth.userId,
          preference,
          stateEntry?.userId === auth.userId ? stateEntry.state : undefined,
        );
        // The PATCH result is the authority. Keep it visible even when the
        // broader workspace refresh fails after the rule has already changed;
        // otherwise the screen can say "off" while the server is still
        // automatically granting access.
        setStateEntry((current) =>
          current?.userId === auth.userId
            ? {
                ...current,
                state: {
                  ...current.state,
                  autoApprovePreference: preference,
                },
              }
            : current,
        );
        CacheSyncService.onOneLocationStateMutated(
          auth.userId,
          ["workspace"],
          { notificationType: "location_settings_changed" },
        );
        return preference;
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not update auto-approve.",
        );
        return null;
      } finally {
        autoApprovePreferenceMutationRef.current = false;
      }
    },
    [auth.userId, stateEntry, vaultOwnerToken],
  );

  useEffect(() => {
    if (
      locationExplicitlyActivatedRef.current &&
      accountSettingsSnapshot.settings?.sharing_state === "unset"
    ) {
      syncCanonicalSharingStateOn();
    }
  }, [
    accountSettingsSnapshot.settings?.sharing_state,
    syncCanonicalSharingStateOn,
  ]);

  // Reconcile server-authoritative timed pause into the local publish switch so
  // pausing updates on another device immediately halts publishing here as well,
  // without overriding a user's manual indefinite local hide/pause toggle.
  useEffect(() => {
    if (!auth.userId) return;
    const settings = accountSettingsSnapshot.settings;
    if (!settings?.is_paused) return;
    const pausedUntilMs = settings.paused_until ? Date.parse(settings.paused_until) : Number.NaN;
    if (Number.isFinite(pausedUntilMs) && pausedUntilMs <= Date.now()) return;
    updateOneLocationControlState(auth.userId, (current) =>
      current.paused ? current : { ...current, paused: true },
    );
  }, [
    accountSettingsSnapshot.settings,
    auth.userId,
  ]);

  const handleLoadLocationAccountSettings = useCallback(() => {
    if (!auth.userId || !vaultOwnerToken) return;
    const current = LocationAccountSettingsResource.peek(auth.userId);
    if (current.status === "ready" || current.status === "loading") return;
    void LocationAccountSettingsResource.load(auth.userId, vaultOwnerToken).catch(
      () => undefined,
    );
  }, [auth.userId, vaultOwnerToken]);

  useEffect(() => {
    handleLoadLocationAccountSettings();
  }, [handleLoadLocationAccountSettings]);

  const handleLocationPrecisionChange = useCallback(
    async (precision: LocationPrecision) => {
      const ownerId = auth.userId;
      const token = vaultOwnerToken;
      if (!ownerId || !token) return;
      const previousSettings = LocationAccountSettingsResource.peek(ownerId).settings;
      if (previousSettings) {
        LocationAccountSettingsResource.write(ownerId, {
          ...previousSettings,
          precision,
        });
      }
      setAccountSettingsBusy(true);
      let updateTask: Promise<void> | null = null;
      updateTask = (async () => {
        try {
          const result = await updateLocationAccountSettings(token, {
            precision,
          });
          LocationAccountSettingsResource.write(ownerId, result.settings);
        } catch (error) {
          if (previousSettings) {
            LocationAccountSettingsResource.write(ownerId, previousSettings);
          }
          toast.error(
            oneLocationErrorMessage(error, "Could not update location precision."),
          );
        } finally {
          if (pendingPrecisionUpdateRef.current === updateTask) {
            pendingPrecisionUpdateRef.current = null;
          }
          setAccountSettingsBusy(false);
        }
      })();
      pendingPrecisionUpdateRef.current = updateTask;
      await updateTask;
    },
    [auth.userId, vaultOwnerToken],
  );

  const handleTimedPauseLocationUpdates = useCallback(
    async (hours: number) => {
      if (!auth.userId || !vaultOwnerToken) return;
      const previousSettings = LocationAccountSettingsResource.peek(auth.userId).settings;
      const wasLocationActive = locationEnabled || locationControl.selfPreviewEnabled;
      if (previousSettings) {
        LocationAccountSettingsResource.write(auth.userId, {
          ...previousSettings,
          is_paused: true,
          paused_until: new Date(Date.now() + hours * 3_600_000).toISOString(),
        });
      }
      setAccountSettingsBusy(true);
      try {
        const updated = await pauseLocationUpdates(vaultOwnerToken, hours);
        LocationAccountSettingsResource.write(auth.userId, updated);
        writeTimedPauseRestorePreviewPreference(auth.userId, wasLocationActive);
        updateOneLocationControlState(auth.userId, (current) => ({
          ...current,
          paused: true,
        }));
        setBackgroundShareEnabled(false);
        toast.success(
          `Location updates paused for ${hours === 1 ? "1 hour" : `${hours} hours`}. SMS stays ready.`,
        );
      } catch (error) {
        if (previousSettings) {
          LocationAccountSettingsResource.write(auth.userId, previousSettings);
        }
        toast.error(
          oneLocationErrorMessage(error, "Could not pause location updates."),
        );
      } finally {
        setAccountSettingsBusy(false);
      }
    },
    [
      auth.userId,
      locationControl.selfPreviewEnabled,
      locationEnabled,
      vaultOwnerToken,
    ],
  );

  const handleResumeTimedLocationUpdates = useCallback(async () => {
    if (!auth.userId || !vaultOwnerToken) return;
    const previousSettings = LocationAccountSettingsResource.peek(auth.userId).settings;
    if (previousSettings) {
      LocationAccountSettingsResource.write(auth.userId, {
        ...previousSettings,
        is_paused: false,
        paused_until: null,
      });
    }
    setAccountSettingsBusy(true);
    try {
      const updated = await resumeLocationUpdates(vaultOwnerToken);
      LocationAccountSettingsResource.write(auth.userId, updated);
      const priorActive = readTimedPauseRestorePreviewPreference(auth.userId);
      writeTimedPauseRestorePreviewPreference(auth.userId, null);
      const canRestorePreview =
        priorActive === true && !locationBlockReason(permission);
      if (canRestorePreview) {
        automaticPrivatePublishingAllowedRef.current = true;
        updateOneLocationControlState(auth.userId, (current) => ({
          ...current,
          paused: false,
          selfPreviewEnabled: true,
        }));
        if (permission?.state === "granted") {
          void ensureForegroundLocationReady({
            capturePoint: true,
            autoOpenSettings: false,
            announce: false,
            fastNetworkFallback: true,
          }).catch(() => undefined);
        }
      } else {
        updateOneLocationControlState(auth.userId, (current) => ({
          ...current,
          paused: false,
        }));
      }
    } catch (error) {
      if (previousSettings) {
        LocationAccountSettingsResource.write(auth.userId, previousSettings);
      }
      toast.error(
        oneLocationErrorMessage(error, "Could not resume location updates."),
      );
    } finally {
      setAccountSettingsBusy(false);
    }
  }, [
    auth.userId,
    ensureForegroundLocationReady,
    permission,
    vaultOwnerToken,
  ]);

  useEffect(() => {
    if (isWeb()) return;
    const syncBackgroundPermissionOnResume = () => {
      if (!backgroundAwaitingResumeRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void OneLocationService.getPermissionState()
        .then((nextPerm) => {
          if (nextPerm.background === "available") {
            backgroundAwaitingResumeRef.current = false;
            setBackgroundShareEnabled(true);
            toast.success("Background sharing enabled.");
          }
        })
        .catch(() => {
          // Non-fatal; user can re-toggle at any time.
        });
    };
    window.addEventListener("focus", syncBackgroundPermissionOnResume);
    document.addEventListener("visibilitychange", syncBackgroundPermissionOnResume);
    return () => {
      window.removeEventListener("focus", syncBackgroundPermissionOnResume);
      document.removeEventListener("visibilitychange", syncBackgroundPermissionOnResume);
    };
  }, []);

  const handleBackgroundShareChange = useCallback(async (next: boolean) => {
    if (!next) {
      backgroundAwaitingResumeRef.current = false;
      setBackgroundShareEnabled(false);
      return;
    }
    if (isWeb()) {
      toast.message(
        "Background sharing runs in the Hushh iOS and Android apps.",
      );
      return;
    }
    try {
      const current = await OneLocationService.getPermissionState();
      if (current.background === "available") {
        setBackgroundShareEnabled(true);
        toast.success("Background sharing enabled.");
        return;
      }
    } catch {
      // Fall through to prominent disclosure before requesting OS permission.
    }
    setBackgroundDisclosureOpen(true);
  }, []);

  const handleConfirmBackgroundDisclosure = useCallback(async () => {
    setBackgroundDisclosurePending(true);
    try {
      let current = await OneLocationService.getPermissionState();
      if (current.state !== "granted") {
        current = await OneLocationService.requestLocationPermission();
      }
      if (current.background === "available") {
        setBackgroundDisclosureOpen(false);
        setBackgroundShareEnabled(true);
        toast.success("Background sharing enabled.");
        return;
      }
      const nextPermission = await OneLocationService.requestAlwaysAuthorization();
      setBackgroundDisclosureOpen(false);
      if (nextPermission.background === "available") {
        backgroundAwaitingResumeRef.current = false;
        setBackgroundShareEnabled(true);
        toast.success("Background sharing enabled.");
      } else {
        backgroundAwaitingResumeRef.current = true;
        toast.message(
          "Select Allow all the time in Location permissions, then return to Hussh One.",
        );
      }
    } catch (error) {
      setBackgroundDisclosureOpen(false);
      toast.error(
        oneLocationErrorMessage(
          error,
          "Could not enable background sharing.",
        ),
      );
    } finally {
      setBackgroundDisclosurePending(false);
    }
  }, []);

  const markLocationOnboardingSeen = useCallback(() => {
    // Persist only after completion so an interrupted first run can resume next
    // time. Explicit setup and workspace onboarding share the same authored
    // introduction, so finishing setup must also prevent the workspace from
    // immediately replaying it after the setup coordinator navigates there.
    if (typeof window !== "undefined" && auth.userId) {
      try {
        window.localStorage.setItem(
          locationIntroSeenKey(auth.userId),
          "1",
        );
      } catch {
        // localStorage may be unavailable (private mode); intro will simply
        // show again next time, which is acceptable.
      }
    }
  }, [auth.userId]);

  const dismissLocationOnboarding = useCallback(async () => {
    clearContactInvitations();
    if (mode === "setup") {
      await onSetupComplete?.();
      markLocationOnboardingSeen();
      clearLocationOnboardingProgress();
      return;
    }
    // Completing the introduction grants no sharing authority.
    markLocationOnboardingSeen();
    clearLocationOnboardingProgress();
    setLocationOnboardingGate("hidden");
  }, [
    clearContactInvitations,
    clearLocationOnboardingProgress,
    markLocationOnboardingSeen,
    mode,
    onSetupComplete,
  ]);

  const skipLocationOnboarding = useCallback(async () => {
    clearContactInvitations();
    if (mode === "setup") {
      await onSetupSkip?.();
      clearLocationOnboardingProgress();
      return;
    }
    markLocationOnboardingSeen();
    clearLocationOnboardingProgress();
    setLocationOnboardingGate("hidden");
  }, [
    clearContactInvitations,
    clearLocationOnboardingProgress,
    markLocationOnboardingSeen,
    mode,
    onSetupSkip,
  ]);

  const handleDismissFirstRunGuide = useCallback(() => {
    setFirstRunGuideDismissed(true);
    if (typeof window !== "undefined" && auth.userId) {
      try {
        window.localStorage.setItem(
          locationFirstRunGuideKey(auth.userId),
          "1",
        );
      } catch {
        // localStorage may be unavailable (private mode); the guide will simply
        // show again next time, which is acceptable.
      }
    }
  }, [auth.userId]);

  // Decide whether to show the first-run "how it works" guide. It appears only
  // for genuinely new customers (no shares, requests, or invites yet) who have
  // not dismissed it before. Returning/active users never see it.
  useEffect(() => {
    if (!auth.userId || !state) return;
    let alreadyDismissed = false;
    if (typeof window !== "undefined") {
      try {
        alreadyDismissed =
          window.localStorage.getItem(
            locationFirstRunGuideKey(auth.userId),
          ) === "1";
      } catch {
        alreadyDismissed = false;
      }
    }
    const hasAnyActivity = Boolean(
      (state.ownerGrants?.length ?? 0) ||
      (state.receivedGrants?.length ?? 0) ||
      (state.requests?.length ?? 0) ||
      (state.publicInvites?.length ?? 0) ||
      (state.circleInvites?.length ?? 0),
    );
    setFirstRunGuideDismissed(alreadyDismissed || hasAnyActivity);
  }, [auth.userId, state]);

  // The optional Now banner owns saving places after onboarding. Coalesce taps
  // and retain the account epoch while device/network work settles.
  const openSavedPlaceFromBanner = useCallback((activateLocation = true, showModal = true, retryCapture = false): Promise<boolean> => {
      if (savedLocationSessionUserId !== auth.userId || !auth.userId) {
        return Promise.resolve(false);
      }
      if (savedLocationPromptInFlightRef.current) {
        return savedLocationPromptInFlightRef.current;
      }
      // Root setup intentionally has no vault yet. Capture the owner-confirmed
      // point now, then stage it in process memory until Finish setup.
      if (!auth.userId) return Promise.resolve(false);

      const userId = auth.userId;
      const sessionEpoch = savedLocationSessionEpochRef.current;
      // Join an existing turn-on intent instead of stealing its optimistic
      // state/busy cleanup. A subsequent turn-off still supersedes this read.
      const locationIntent = locationIntentSeqRef.current;
      const sessionIsCurrent = () =>
        savedLocationSessionEpochRef.current === sessionEpoch &&
        savedLocationSessionUserId === userId;
      const intentIsCurrent = () =>
        sessionIsCurrent() && locationIntentSeqRef.current === locationIntent;
      setSavedPlaceCaptureBusy(true);
      let attempt: Promise<boolean>;
      attempt = (async (): Promise<boolean> => {
        const controlNow = readOneLocationControlState(userId);
        const alreadyHeldPoint: PlainLocationPoint | null =
          activateLocation &&
          !retryCapture &&
          !controlNow.paused &&
          controlNow.selfPreviewEnabled &&
          !observedLocationDenialRef.current &&
          myLocationPoint
            ? myLocationPoint
            : null;
        // One shared acquisition: browsers prompt through capture; native bridges
        // request their OS permission when needed. The returned fix is reused.
        const readiness = alreadyHeldPoint
          ? { ready: true as const, point: alreadyHeldPoint }
          : await ensureForegroundLocationReady({
              capturePoint: activateLocation,
              requirePoint: true,
              requireMeasurement: true,
              fastNetworkFallback: true,
              isStale: () => !intentIsCurrent(),
              autoOpenSettings: false,
              announce: showModal,
              userInitiated: activateLocation || showModal || retryCapture,
              ...(!showModal ? { getMaxAgeMs: () => 0 } : {}),
            });
        if (!intentIsCurrent()) return false;
        // Setup only previews the point until Save & continue. Recover a
        // recent same-session measurement if the next acquisition timed out.
        const recent = !retryCapture && readiness.failure === "no-fix"
          ? LocationBus.getRecentMeasuredFix(userId, 5 * 60_000) ?? myLocationPoint
          : null;
        const point: PlainLocationPoint | null = readiness.point ?? (recent
          ? { ...recent, sourcePlatform: recent.sourcePlatform ?? "unknown" }
          : null);
        if (!point) {
          if (retryCapture && (readiness.failure === "denied" || readiness.failure === "blocked")) {
            setLastLocationCheckedMessage("Still blocked. Enable Location using the steps above, then try again.");
          }
          return false;
        }

        if (!sessionIsCurrent()) return false;

        if (showModal) setSaveLocationModalOpen(true);
        savedLocationPointUserIdRef.current = userId;
        const addressResolutionId =
          savedLocationAddressResolutionIdRef.current + 1;
        savedLocationAddressResolutionIdRef.current = addressResolutionId;
        setSaveLocationPoint(point);
        setOnboardingPlaceSavedForUser(null);
        // The finale's copy. Same value, different lifetime: this one has to
        // outlive the modal below, because the map that uses it comes after it.
        setOnboardingConfirmedPoint(point);
        setSaveLocationAddress(null);
        setSaveLocationAddressLoading(true);

        // Resolve friendly copy while the modal remains usable. Exact
        // coordinates are never rendered or written to browser storage.
        if (!vaultOwnerToken) {
          // The map picker has a browser-side reverse-geocode fallback. Do not
          // invent vault authority during root setup just to resolve display
          // copy; the selected point stays process-memory-only until Finish.
          setSaveLocationAddressLoading(false);
          return true;
        }
        void OneLocationService.reverseGeocode({
          vaultOwnerToken,
          lat: point.latitude,
          lng: point.longitude,
        })
          .then((place) => {
            if (
              !sessionIsCurrent() ||
              savedLocationAddressResolutionIdRef.current !==
                addressResolutionId
            ) {
              return;
            }
            setSaveLocationAddress(
              place.formattedAddress || place.name || null,
            );
          })
          .catch(() => {
            if (
              !sessionIsCurrent() ||
              savedLocationAddressResolutionIdRef.current !==
                addressResolutionId
            ) {
              return;
            }
            setSaveLocationAddress(null);
          })
          .finally(() => {
            if (
              sessionIsCurrent() &&
              savedLocationAddressResolutionIdRef.current ===
                addressResolutionId
            ) {
              setSaveLocationAddressLoading(false);
            }
          });
        return true;
      })().finally(() => {
        if (savedLocationPromptInFlightRef.current === attempt) {
          savedLocationPromptInFlightRef.current = null;
          if (sessionIsCurrent()) setSavedPlaceCaptureBusy(false);
        }
      });

      savedLocationPromptInFlightRef.current = attempt;
      return attempt;
    }, [auth.userId, myLocationPoint, savedLocationSessionUserId, vaultOwnerToken, ensureForegroundLocationReady]);

  const handleSaveBannerLocation = useCallback(
    async (
      category: SavedLocationCategory,
      label: string,
      details?: SavedLocationAddressDetails,
      /**
       * The address line exactly as the modal had it when Save was pressed.
       * The modal already dropped this in favour of `saveLocationAddress`
       * state, which is null for the whole of root setup -- there is no vault
       * token yet, so nothing ever reverse-geocodes into it. The place then
       * saved with no address at all, which is what "address is not
       * populating" looked like once it reached the vault.
       */
      addressLine?: string | null,
      picked?: PickedLocation,
    ): Promise<boolean> => {
      const selectedPoint = picked
        ? {
            ...(saveLocationPoint ?? {
              accuracyM: null,
              capturedAt: new Date().toISOString(),
              sourcePlatform: "web" as const,
            }),
            latitude: picked.latitude,
            longitude: picked.longitude,
          }
        : saveLocationPoint;
      if (
        !auth.userId ||
        savedLocationSessionUserId !== auth.userId ||
        savedLocationPointUserIdRef.current !== auth.userId ||
        !selectedPoint
      ) {
        toast.error("Choose a location before continuing.");
        return false;
      }
      const savingUserId = auth.userId;
      const sessionEpoch = savedLocationSessionEpochRef.current;
      setSaveLocationSaving(true);
      try {
        // What was on screen wins over what state happened to hold.
        const composedFrom =
          (typeof addressLine === "string" ? addressLine.trim() : "") ||
          saveLocationAddress;
        const input = {
          category,
          label,
          latitude: selectedPoint.latitude,
          longitude: selectedPoint.longitude,
          address: details
            ? buildSavedLocationAddress(composedFrom, details)
            : composedFrom,
          addressBase: composedFrom,
          addressDetails: details ?? null,
        };
        const canPersistNow = Boolean(vaultKey && vaultOwnerToken);
        const inOnboarding = locationOnboardingGate === "show";
        if (vaultKey && vaultOwnerToken) {
          const existingOnboardingId =
            inOnboarding && onboardingSavedLocation?.userId === auth.userId
              ? onboardingSavedLocation.id
              : null;
          const savedLocations = existingOnboardingId
            ? await updateSavedLocation({
                context: {
                  userId: auth.userId,
                  vaultKey,
                  vaultOwnerToken,
                },
                id: existingOnboardingId,
                input,
              })
            : await addSavedLocation({
                context: {
                  userId: auth.userId,
                  vaultKey,
                  vaultOwnerToken,
                },
                input,
              });
          if (inOnboarding) {
            const nextId =
              category === "home" || category === "work"
                ? category
                : existingOnboardingId ??
                  savedLocations[savedLocations.length - 1]?.id ??
                  null;
            if (nextId) {
              setOnboardingSavedLocation({ userId: savingUserId, id: nextId });
            }
          }
        } else {
          // Root onboarding deliberately precedes vault creation. Keep the
          // owner-confirmed point and entrance details only in process memory;
          // existing Finish setup transaction commits it after vault unlock.
          PreVaultSensitiveDraftService.stageSavedLocation(auth.userId, input);
        }
        if (savedLocationSessionEpochRef.current !== sessionEpoch || savedLocationSessionUserId !== savingUserId) {
          return false;
        }
        // Saving a place does not turn on live preview or authorize sharing.
        if (typeof window !== "undefined") {
          try {
            window.localStorage.removeItem(
              savedLocationPromptKey(
                SAVED_LOCATION_PROMPT_LEGACY_KEY_PREFIX,
                auth.userId,
              ),
            );
            window.localStorage.removeItem(
              savedLocationPromptKey(
                SAVED_LOCATION_PROMPT_OUTCOME_KEY_PREFIX,
                auth.userId,
              ),
            );
          } catch {
            // Encrypted PKM remains the saved-state authority.
          }
        }
        savedLocationAddressResolutionIdRef.current += 1;
        setSaveLocationPoint(selectedPoint);
        setSaveLocationAddress(composedFrom);
        setOnboardingPlaceSavedForUser(savingUserId);
        setOnboardingConfirmedPoint(selectedPoint);
        setSaveLocationModalOpen(false);
        dismissPlacesBanner(false);
        if (!inOnboarding) {
          toast.success(
            canPersistNow
              ? "Location saved securely."
              : "Location ready. One will save it after your private vault is set up.",
          );
        }
        return true;
      } catch (error) {
        if (
          savedLocationSessionEpochRef.current !== sessionEpoch ||
          savedLocationSessionUserId !== savingUserId
        ) {
          return false;
        }
        if (mode === "setup" && error instanceof DuplicateSavedLocationError) {
          // Owner re-entered Location setup with this place (e.g. Home) already saved in
          // their vault: treat the place step as satisfied instead of blocking setup.
          setOnboardingPlaceSavedForUser(savingUserId);
          setOnboardingConfirmedPoint(selectedPoint);
          setSaveLocationModalOpen(false);
          dismissPlacesBanner(false);
          toast.success(`${error.message} Continuing setup.`);
          return true;
        }
        toast.error(
          error instanceof DuplicateSavedLocationError
            ? error.message
            : "Could not save this location. Please try again.",
        );
        return false;
      } finally {
        if (
          savedLocationSessionEpochRef.current === sessionEpoch &&
          savedLocationSessionUserId === savingUserId
        ) {
          setSaveLocationSaving(false);
        }
      }
    },
    [
      auth.userId,
      locationOnboardingGate,
      mode,
      onboardingSavedLocation,
      savedLocationSessionUserId,
      saveLocationAddress,
      saveLocationPoint,
      dismissPlacesBanner,
      vaultKey,
      vaultOwnerToken,
    ],
  );

  const closeSavedPlaceModal = useCallback(() => {
    if (saveLocationSaving) return;
    savedLocationAddressResolutionIdRef.current += 1;
    setSaveLocationModalOpen(false);
    setSaveLocationPoint(null);
    setSaveLocationAddress(null);
    setSaveLocationAddressLoading(false);
    savedLocationPointUserIdRef.current = null;
  }, [saveLocationSaving]);

  const searchBannerSavedPlaces = useCallback(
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

  const selectBannerSavedPlace = useCallback(
    async (placeId: string) => {
      if (
        !auth.userId ||
        savedLocationSessionUserId !== auth.userId ||
        !vaultOwnerToken ||
        (!saveLocationPoint && !saveLocationModalOpen)
      ) {
        throw new Error("Capture a location before changing the place.");
      }
      savedLocationPointUserIdRef.current = auth.userId;
      const sessionEpoch = savedLocationSessionEpochRef.current;
      const place = await OneLocationService.placeDetails({
        vaultOwnerToken,
        placeId,
      });
      if (
        savedLocationSessionEpochRef.current !== sessionEpoch ||
        savedLocationPointUserIdRef.current !== auth.userId
      ) {
        throw new Error("The location session changed. Try again.");
      }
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
      savedLocationAddressResolutionIdRef.current += 1;
      const selectedPoint: PlainLocationPoint = {
        ...(saveLocationPoint ?? { sourcePlatform: "web" as const }),
        latitude: place.latitude,
        longitude: place.longitude,
        accuracyM: null,
        capturedAt: new Date().toISOString(),
      };
      setSaveLocationPoint(selectedPoint);
      // Choosing a different address moves the finale's camera too: the point
      // the person confirmed is the one the last screen should show.
      setOnboardingConfirmedPoint(selectedPoint);
      setSaveLocationAddress(label);
      setSaveLocationAddressLoading(false);
    },
    [
      auth.userId,
      saveLocationModalOpen,
      saveLocationPoint,
      savedLocationSessionUserId,
      vaultOwnerToken,
    ],
  );

  // Drag-to-pin confirm replaces the coarse device fix with the map centre the
  // owner explicitly confirmed for this auth session.
  const handlePickExactSavedLocation = useCallback(
    (picked: PickedLocation) => {
      if (
        !auth.userId ||
        savedLocationSessionUserId !== auth.userId ||
        savedLocationPointUserIdRef.current !== auth.userId
      ) {
        return;
      }
      // Stamped once, outside the updater: a state updater has to be pure, and
      // one that reads the clock hands back a different point each time React
      // chooses to re-run it.
      const pickedAt = new Date().toISOString();
      setSaveLocationPoint((current) => ({
        latitude: picked.latitude,
        longitude: picked.longitude,
        accuracyM: null,
        capturedAt: pickedAt,
        sourcePlatform: current?.sourcePlatform ?? "web",
      }));
      // Dragging the pin is the most deliberate statement of "I am here" this
      // flow ever gets, so the finale honours it. Only the coordinate is read
      // there, which is why this copy does not need the platform above.
      setOnboardingConfirmedPoint({
        latitude: picked.latitude,
        longitude: picked.longitude,
        accuracyM: null,
        capturedAt: pickedAt,
        sourcePlatform: "web",
      });
      savedLocationAddressResolutionIdRef.current += 1;
      setSaveLocationAddress(picked.address);
      setSaveLocationAddressLoading(false);
    },
    [auth.userId, savedLocationSessionUserId],
  );

  const acceptSavedLocationMapRenderer = useCallback(async () => {
    // Root setup has no vault yet, so its acceptance intentionally lasts only
    // for this open modal. Once vault authority exists, reuse the canonical
    // durable renderer-consent preference used by Your Map.
    if (!vaultOwnerToken) return;
    const next = await OneLocationService.updateMapPreferences({
      vaultOwnerToken,
      rendererConsentVersion: GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
    });
    if (auth.userId) commitMapPreferences(next);
    setSavedLocationRendererAccepted(
      next.rendererConsentVersion === GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
    );
  }, [auth.userId, commitMapPreferences, vaultOwnerToken]);

  // "Locate me" inside the map picker — re-center on a fresh GPS fix.
  const locateMeForSavedLocation = useCallback(async () => {
    if (
      !auth.userId ||
      savedLocationSessionUserId !== auth.userId ||
      savedLocationPointUserIdRef.current !== auth.userId
    ) {
      return null;
    }
    const sessionEpoch = savedLocationSessionEpochRef.current;
    try {
      // "Locate me" drops a pin, so it needs a current fix — but only current,
      // not brand new. A reading from the last few seconds puts the pin in the
      // same place and saves the user a full acquisition.
      const point = await OneLocationService.captureCurrentPosition({
        fresh: true,
        requireMeasurement: true,
      });
      if (
        savedLocationSessionEpochRef.current !== sessionEpoch ||
        savedLocationPointUserIdRef.current !== auth.userId
      ) {
        return null;
      }
      return { latitude: point.latitude, longitude: point.longitude };
    } catch {
      return null;
    }
  }, [auth.userId, savedLocationSessionUserId]);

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

  useEffect(() => {
    // Observe permission changes on foreground return without prompting.
    let active = true;
    const refreshPermissionOnReturn = async () => {
      return refreshLocationPermission().then((next) => {
        if (!active) return;
        // Once it is actually granted, an old observed denial is history, so
        // the UI stops claiming "blocked" the moment that stops being true.
        if (next?.state === "granted") {
          observedLocationDenialRef.current = false;
          setLocationDenialObserved(false);
          setLastLocationCheckedMessage(null);
        }
      });
    };
    const refreshWhenVisible = (ensureAfterCurrent = false) => {
      if (document.visibilityState === "hidden") return;
      if (foregroundReconcileInFlightRef.current) {
        if (ensureAfterCurrent) foregroundReconcileQueuedRef.current = true;
        return;
      }
      const now = Date.now();
      if (
        !ensureAfterCurrent &&
        now - lastForegroundReconcileAtRef.current < 750
      ) {
        return;
      }
      lastForegroundReconcileAtRef.current = now;

      const run = async () => {
        do {
          foregroundReconcileQueuedRef.current = false;
          const owner = auth.userId;
          const priorStateRefresh = refreshInFlightRef.current;
          if (owner) OneLocationStateResource.invalidate(owner);
          const refreshStateThenRoster = async () => {
            if (priorStateRefresh) {
              await priorStateRefresh.catch(() => undefined);
              // The preceding request started before this foreground boundary.
              // Fence it again before the post-resume read so it cannot become
              // this generation's authoritative snapshot.
              if (owner) OneLocationStateResource.invalidate(owner);
            }
            await refresh({ background: true });
            if (owner && shareAudienceOwnerUserIdRef.current === owner) {
              recipientPageRequestRef.current += 1;
              shareRecipientPageRequestRef.current += 1;
              setRecipientDirectoryRevision((current) => current + 1);
            }
            await refreshSmsRoster();
          };
          await Promise.allSettled([
            refreshPermissionOnReturn(),
            refreshStateThenRoster(),
          ]);
        } while (foregroundReconcileQueuedRef.current);
      };
      const task = run()
        .finally(() => {
          if (foregroundReconcileInFlightRef.current === task) {
            foregroundReconcileInFlightRef.current = null;
          }
        });
      foregroundReconcileInFlightRef.current = task;
    };
    const refreshOnFocus = () => refreshWhenVisible();
    const refreshOnOnline = () => refreshWhenVisible(true);

    window.addEventListener("focus", refreshOnFocus);
    window.addEventListener("online", refreshOnOnline);
    document.addEventListener("visibilitychange", refreshOnFocus);
    const removeLifecycleListener =
      appInteractionCoordinator.subscribeLifecycle(() => {
        if (
          appInteractionCoordinator.getLifecycleSnapshot().state === "active"
        ) {
          refreshWhenVisible(true);
        }
      });

    return () => {
      active = false;
      window.removeEventListener("focus", refreshOnFocus);
      window.removeEventListener("online", refreshOnOnline);
      document.removeEventListener("visibilitychange", refreshOnFocus);
      removeLifecycleListener();
    };
  }, [auth.userId, refresh, refreshLocationPermission, refreshSmsRoster]);

  const nativeTestConfig: OneLocationNativeTestConfig = {
    routeId:
      surface === "map"
        ? "/one/location/map"
        : mode === "setup" && !onSetupBack
          ? "/one/setup/location"
          : "/one/location",
    marker:
      surface === "map"
        ? "native-route-one-location-map"
        : mode === "setup" && !onSetupBack
          ? "native-route-one-setup-location"
          : "native-route-one-location",
    authState: auth.loading
      ? "pending"
      : auth.isAuthenticated
        ? "authenticated"
        : "anonymous",
    dataState,
    errorCode: loadError ? "one_location_unavailable" : null,
    errorMessage: loadError,
  };

  // Use the saved-place acquisition owner without opening another surface.
  const handlePrepareOnboardingLocation = useCallback(
    (reason: "auto" | "retry" = "retry") =>
      openSavedPlaceFromBanner(false, false, reason === "retry"),
    [openSavedPlaceFromBanner],
  );

  const onboardingPlace = resolveOwnedOnboardingPlace(auth.userId, savedLocationSessionUserId, {
    point: saveLocationPoint,
    address: saveLocationAddress,
    loadingAddress: saveLocationAddressLoading,
    saving: saveLocationSaving,
    rendererDisclosureAccepted: savedLocationRendererAccepted,
  });

  const showLocationOnboarding =
    locationOnboardingGate === "show" &&
    Boolean(auth.userId && (mode === "setup" || isVaultUnlocked));

  if (showLocationOnboarding) {
    // Render the full-screen onboarding takeover through a portal to
    // document.body. The page content is mounted INSIDE the app shell's scroll
    // root (a `position: relative; z-10` stacking context in providers.tsx),
    // which traps any descendant's z-index — so the overlay's `z-[540]` only
    // competed *within* that context, while the global agent bar (z-[118]) and
    // bottom nav (z-[120]/[505]) live in the shell's root context and painted
    // OVER the onboarding footer, hiding the "Continue" button behind the
    // "Ask your agent anything" bar. Portaling to <body> lifts the overlay into
    // the document root so its z-index wins over all app chrome and the
    // Continue / Allow Location button is always tappable.
    return (
      <BodyPortal>
        <OneLocationOnboardingExperience
          key={auth.userId}
          startAt="features"
          activeScreen={locationOnboardingStep}
          onScreenChange={setLocationOnboardingStep}
          currentUserName={
            String(
              auth.user?.displayName || auth.user?.email || "You",
            ).trim() || "You"
          }
          nativeTest={nativeTestConfig}
          // Setup hands back to the wizard to finish the remaining capabilities;
          // the workspace lands on the Location hub. Naming the destination beats
          // a generic "Done" that leaves the person guessing.
          completeLabel={mode === "setup" ? "Finish" : "Open One Location"}
          completeControlId={mode === "setup" ? "one-setup-location-intro-terminal" : undefined}
          onBack={handleOnboardingBack}
          onComplete={dismissLocationOnboarding}
          onSkip={skipLocationOnboarding}
          // Keep the acquired point in the account-owned setup draft.
          mapPoint={onboardingPlace ? onboardingFinaleMapPoint : null}
          onPrepareLocation={savedLocationSessionUserId === auth.userId ? handlePrepareOnboardingLocation : undefined}
          savedPlace={onboardingPlaceSavedForUser === auth.userId && Boolean(onboardingPlace?.point)}
          place={{
            address: onboardingPlace?.address ?? null,
            loadingAddress: onboardingPlace?.loadingAddress ?? false,
            locationAccessBlocked: locationDenialObserved || Boolean(locationBlockReason(permission)),
            lastLocationCheckedMessage,
            onOpenLocationSettings: !isWeb() ? handleOpenLocationSettings : undefined,
            saving: onboardingPlace?.saving ?? false,
            mapInitial: onboardingPlace?.point ?? null,
            existingLocations:
              savedPlacesAvailability?.session === savedPlacesDisplaySession
                ? savedPlacesAvailability.places
                : [],
            onSearchPlaces: vaultOwnerToken ? searchBannerSavedPlaces : undefined,
            onSelectPlace: vaultOwnerToken ? selectBannerSavedPlace : undefined,
            reverseGeocode: vaultOwnerToken ? reverseGeocodeForSavedLocation : undefined,
            onLocateMe: locateMeForSavedLocation,
            onPickExactLocation: handlePickExactSavedLocation,
            deferredUntilVault: !vaultOwnerToken,
            initialAccuracyM: onboardingPlace?.point?.accuracyM,
            rendererDisclosureAccepted: onboardingPlace?.rendererDisclosureAccepted ?? false,
            onAcceptRendererDisclosure: acceptSavedLocationMapRenderer,
            onSave: handleSaveBannerLocation,
          }}
          contactsStepAvailable={contactsStepAvailable}
          contactsSource={googleContactsFallback ? "google" : "device"}
          onPreviewCircleCode={handlePreviewCircleCode}
          onAcceptCircleCode={handleAcceptCircleCode}
          onSyncOnboardingContacts={handleSyncOnboardingContacts}
          contactSyncResult={onboardingContactResult}
          showGoogleAccountSwitcher={onboardingGoogleEmpty}
          onAddOnboardingContact={handleAddOnboardingContact}
          onOpenContactSettings={(resume) =>
            void openContactSettingsAndWatch(resume)
          }
          onPrepareOnboardingCircleInvite={handlePrepareOnboardingCircleInvite}
          onCopyOnboardingCircleCode={handleCopyNamedCircleCode}
          onShareOnboardingCircleCode={handleShareOnboardingCircleInvite}
        />
        <ContactDiscoverabilityConsentDialog
          {...contactDiscoverabilityConsentDialogProps}
          takeover
        />
        <ContactSyncResultsSheet
          googleSync={googleContactSync}
          takeover
          invitations={contactInvitations}
          open={contactSyncResultsOpen}
          onOpenChange={setContactSyncResultsOpen}
          result={contactSyncResult}
          syncing={busy === "contactSync"}
          onSyncAgain={async (options) => {
            const result = await handleSyncOnboardingContacts(options);
            if (result.status === "failed") toast.error(result.message);
          }}
          onInvite={handleInviteContactCandidates}
          onRequestConnection={handleRequestContactMatch}
        />


      </BodyPortal>
    );
  }

  // ---------------------------------------------------------------------------
  // Mobile-first redesign (Figma: one_location_final_fixed_clean_navigation).
  // PRESENTATION ONLY: the view-model below wires the redesigned hub to the
  // EXACT existing state + handlers, so consent gating, crypto, analytics, and
  // routing are unchanged. The full original UI remains intact below and is
  // used for the loading/error states (and as a guaranteed fallback). The
  // global app footer is never touched. (USE_LOCATION_REDESIGN is defined at
  // module scope so notification/deep-link handlers above can branch on it.)
  // ---------------------------------------------------------------------------

  const locationHubVm: LocationHubViewModel = {
    loadError: !state ? loadError : null,
    onRetryLoad: () => refresh(),
    userId: auth.userId ?? null,
    canShare,
    savedPlacesBanner: {
      visible: Boolean(savedPlacesDisplaySession &&
        savedPlacesAvailability?.session === savedPlacesDisplaySession &&
        savedPlacesAvailability.revision === savedPlacesRevision &&
        savedPlacesAvailability.empty &&
        placesBannerEntry.key === placesBannerKey && !placesBannerEntry.dismissed),
      busy: savedPlaceCaptureBusy,
      onSave: () => openSavedPlaceFromBanner(),
      onDismiss: () => {
        savedLocationSessionEpochRef.current += 1;
        savedLocationPromptInFlightRef.current = null;
        setSavedPlaceCaptureBusy(false);
        dismissPlacesBanner();
      },
    },
    shareDeliveryPending,
    busy,
    revokingGrantId,
    withdrawingRequestId,
    shareCompletedTick,
    shareCompletedDestination: shareCompletedDestinationRef.current,
    readiness: {
      tone: locationReadiness.tone,
      title: locationReadiness.title,
      description: locationReadiness.description,
      actionLabel: locationReadiness.actionLabel ?? null,
    },
    permissionIsPrompt: permission?.state === "prompt",
    locationEnabled,
    locationBlocked:
      resolveLocationReadiness({
        permission,
        hasFix: Boolean(myLocationPoint),
        observedDenial: locationDenialObserved,
      }) === "blocked",
    autoApproveRequestsEnabled: autoApprovePreference.enabled && (!autoApprovePreference.expiresAt || Date.parse(autoApprovePreference.expiresAt) > nowMs),
    autoApproveUntil: autoApprovePreference.expiresAt ?? null,
    autoApproveScope: autoApprovePreference.scope,
    mapPresenceEnabled,
    onMapPresenceChange: handleMapPresenceChange,
    locationPaused: locationControl.paused,
    accountSharingOff: accountSettingsSnapshot.settings?.sharing_state === "off",
    locationAccuracyLimited,
    // The switch is already on and the device has not found us yet. This is the
    // honest replacement for the old disabled-and-pulsing switch: the control
    // stays live and the STATUS carries the waiting, instead of the person
    // being locked out of a control that looks stuck.
    locationAcquiring:
      busy === "selfLocation" && (!locationEnabled || !myLocationPoint),
    myLocationPoint,
    myLocationAddress,
    lastLocationCheckedMessage,
    myLocationError,
    recipients: shareRecipientPool,
    connectionGraphRevision,
    circleStateRevision,
    circles: namedCircles,
    selectedShareCircleSelections,
    pendingShareCircleIds,
    incomingCircleMemberInvites,
    incomingCircleMemberInvitesLoading,
    incomingCircleMemberInvitesError,
    incomingCircleMemberInviteFocusResolved:
      !focusedCircleMemberInviteId ||
      resolvedCircleMemberInviteFocusId === focusedCircleMemberInviteId,
    visibleRecipients,
    recipientPageHasMore,
    recipientPageTotalCount:
      recipientPageRows === null ? recipients.length : recipientPageTotalCount,
    recipientPageLoading,
    onLoadMoreRecipients: () =>
      loadRecipientPage({ page: recipientPage + 1, append: true }),
    visibleShareRecipients,
    activeOwnerGrants,
    activeOwnerPins,
    manageSharingGrants: [...liveOwnerGrantsForDisplay, ...activeOwnerPins],
    liveShare: liveShareStatus,
    onLiveShareEnded: handleLiveShareEnded,
    // Received grants stay reachable in their focused detail view. Dismissing
    // a preview never mutates the durable grant or its revocation state.
    receivedGrants: activeReceivedGrants,
    pendingOwnerRequests,
    requestedByMe,
    latestActivePublicInvite,
    activePublicInviteCount: activePublicInvites.length,
    latestActiveCircleInvite,
    activityReceipts: (locationActivity?.events ?? []).map((event) => ({
      id: event.id,
      title: event.title,
      detail: event.detail,
    })),
    recipientSearch,
    shareRecipientSearch,
    selectedDirectRecipientIds,
    selectedRecipientIds,
    selectedRequestOwnerIds,
    shareDurationHours,
    shareMessage,
    shareError,
    shareCircleNotice,
    durationHours,
    requestMessage,
    shareReviewOpen,
    publicInviteUrl,
    publicLinkDurationHours,
    inviteDurationHours: circleInviteDurationHours,
    circleInviteUrl,
    setRecipientSearch,
    setShareRecipientSearch,
    setShareDurationHours,
    setShareMessage,
    setDurationHours,
    setPublicLinkDurationHours,
    setInviteDurationHours: setCircleInviteDurationHours,
    setRequestMessage,
    setShareReviewOpen,
    resetShareComposer,
    resetRequestComposer,
    startShareComposer,
    setSelectedRequestOwnerIds,
    toggleShareRecipient: (id) => toggleShareRecipient(id, "section_list"),
    onSelectShareCircle: handleSelectNamedCircleForShare,
    onResolveNamedCircleRecipients: handleResolveNamedCircleRecipients,
    toggleRequestOwner: (id) => toggleRequestOwner(id, "section_list"),
    onShowMyLocation: () => void handleShowMyLiveLocation(),
    onHideMyLocation: () => void handleHideMyLiveLocation(),
    onResumeMyLocation: handleResumeMyLocation,
    onAutoApproveRequestsChange: handleAutoApproveChange,
    locationPrecision: accountSettingsSnapshot.settings?.precision ?? "precise",
    locationPausedUntil:
      accountSettingsSnapshot.settings?.is_paused
        ? (accountSettingsSnapshot.settings?.paused_until ?? null)
        : null,
    accountSettingsBusy,
    onLoadAccountSettings: handleLoadLocationAccountSettings,
    onLocationPrecisionChange: (precision) =>
      void handleLocationPrecisionChange(precision),
    onPauseLocationUpdates: (hours) =>
      void handleTimedPauseLocationUpdates(hours),
    onResumeLocationUpdates: () => void handleResumeTimedLocationUpdates(),
    backgroundShareEnabled,
    onBackgroundShareChange: (next) => void handleBackgroundShareChange(next),
    onRequestPermission: () => void handleRequestLocationPermission(),
    onOpenLocationSettings: () => void handleOpenLocationSettings(),
    onSyncContacts: () => void handleSyncContactSignal(),
    contactSyncSummary: contactSyncResult
      ? {
          matchedCount: contactSyncResult.matchedUserIds.length,
          connectedCount:
            contactSyncResult.autoConnectedCount +
            contactSyncResult.alreadyConnectedCount,
          unknownCount: contactSyncResult.unknownContactCount,
          partial: contactSyncResult.partial,
        }
      : null,
    onViewContactSyncResults: () => setContactSyncResultsOpen(true),
    onOpenShareReview: () => void handleOpenShareReview(),
    onEnterShareConfirm: announceShareReviewOpened,
    onConfirmShare: () => void handleShare(),
    onSendRequest: (reason) => handleRequestAccess(reason),
    onApprove: (request, options) => handleApprove(request, options),
    onDeny: (requestId) => handleDeny(requestId),
    onWithdrawRequest: (requestId) => void handleWithdrawRequest(requestId),
    onViewGrant: (grant) => void handleView(grant),
    onStopGrant: (grantId) => void handleRevoke(grantId),
    onStopAllShares: handleStopAllShares,
    onAskReshare: (grant) => void handleAskReshare(grant),
    editingGrantId,
    requestingMoreTimeKey,
    // Opens the row's expanded panel and nothing else. It used to seed an
    // absolute "New duration" picker from what the share had left; that
    // control is gone -- every amount the panel offers is now additive, so
    // there is no current value for it to open on. See
    // `redesign/request-more-time`.
    onEditGrantStart: (grantId) => setEditingGrantId(grantId),
    onEditGrantCancel: () => setEditingGrantId(null),
    liveShareDurationEditing,
    liveShareDurationGrantId,
    liveShareDurationHours,
    setLiveShareDurationHours,
    liveShareDurationSaving,
    onEditLiveShareDurationStart: handleEditLiveShareDurationStart,
    onEditLiveShareDurationCancel: () => {
      setLiveShareDurationEditing(false);
      setLiveShareDurationGrantId(null);
    },
    onSaveLiveShareDuration: () => void handleSaveLiveShareDuration(),
    onRequestMoreTime: handleRequestMoreTime,
    onCreatePublicInvite: () => void handleCreatePublicInvite(),
    onCopyPublicInvite: handleCopyPublicInvite,
    onSharePublicInvite: () => void handleSharePublicInvite(),
    onRevokePublicInvite: (invite) => void handleRevokePublicInvite(invite),
    onCreateCircleInvite: () => void handleCreateCircleInvite(),
    onCopyCircleInvite: handleCopyCircleInvite,
    onShareCircleInvite: () => void handleShareCircleInvite(),
    onRevokeCircleInvite: (invite) => void handleRevokeCircleInvite(invite),
    onLoadNamedCircle: handleLoadNamedCircle,
    onLoadNamedCircleOverview: handleLoadNamedCircleOverview,
    onLoadNamedCircleMembersPage: handleLoadNamedCircleMembersPage,
    onCreateNamedCircle: handleCreateNamedCircle,
    circleSessionScope: isVaultUnlocked
      ? `unlock:${vaultUnlockGeneration}`
      : null,
    onRenameNamedCircle: handleRenameNamedCircle,
    onResolveNamedCircleCode: handleResolveNamedCircleCode,
    onJoinNamedCircle: handleJoinNamedCircle,
    onGenerateNamedCircleCode: handleGenerateNamedCircleCode,
    onCopyNamedCircleCode: handleCopyNamedCircleCode,
    onShareNamedCircleCode: handleShareNamedCircleCode,
    onShareNamedCircleCodeById: handleShareNamedCircleCodeById,
    onConnectCircleMember: handleConnectCircleMember,
    onRemoveNamedCircleMember: handleRemoveNamedCircleMember,

    onLoadNamedCircleEligibleConnections:
      handleLoadNamedCircleEligibleConnections,
    onLoadNamedCircleEligibleConnectionsPage:
      handleLoadNamedCircleEligibleConnectionsPage,
    onInviteNamedCircleConnections: handleInviteNamedCircleConnections,
    onAcceptNamedCircleMemberInvite: handleAcceptNamedCircleMemberInvite,
    onDeclineNamedCircleMemberInvite: handleDeclineNamedCircleMemberInvite,
    onCancelNamedCircleMemberInvite: handleCancelNamedCircleMemberInvite,
    onRetryNamedCircleMemberInvites: () =>
      void refreshIncomingCircleMemberInvites(),
    onLeaveNamedCircle: handleLeaveNamedCircle,
    onDeleteNamedCircle: handleDeleteNamedCircle,
    prepareNamedCircleShare,
    clearNamedCircleShareContext,
    recipientLabel,
    recipientSubtitle: recipientRecommendationLine,
    isRecipientShareReady: isShareReadyRecipient,
    // Save My Soul uses the same receiving-key readiness as private sharing; the
    // panel's count and enabled state must match what handleTriggerSos accepts.
    isSosRecipientShareReady: isSosShareReadyRecipient,
    requestOwnerLabel: (request) => requestOwnerLabel(request, recipients),
    requesterLabel: requestLabel,
    grantRecipientLabel: grantCounterpartyLabel,
    grantOwnerLabel: receivedGrantOwnerLabel,
    formatDateTime,
    expiresLabel: (value) => formatExpiresAtLabel(value, nowMs),
    expiresCountdownLabel: (value) =>
      expiresCountdownLabel(value, nowMs) ?? "Active",
    ownerDisplayName: auth.user?.displayName ?? null,
    nowMs,
    renderMapPreview: (
      point,
      showNavigation,
      viewportResetKey,
      staleAction,
      nested,
      markerIdentity,
    ) => (
      <LocalMapPreview
        point={point}
        showNavigation={showNavigation}
        viewportResetKey={`${mapViewportResetKey}:${viewportResetKey ?? "default"}`}
        staleAction={staleAction}
        nested={nested}
        avatarUrl={markerIdentity?.avatarUrl}
        displayName={markerIdentity?.displayName}
      />
    ),
    mapLocationHref: googleMapsLocationUrl,
    decryptedPoints,
    // The page has always computed these on every five-second poll; until now
    // the only component that rendered them was the retired legacy UI below,
    // so a recipient waiting on a first point — the most common receiving
    // state — saw a card with a name, a date, and no explanation at all.
    grantViewStatuses: grantViewErrors,
    reverseGeocodePoint: (point) =>
      reverseGeocodeForSavedLocation(point.latitude, point.longitude),
    sosRecipients: sosActionRecipients,
    smsRecipients: smsActionRecipients,
    smsContactCount: smsContactUserIds.length,
    smsContactCandidates: sosActionRecipients,
    smsContactUserIds,
    smsContactsLoading: smsRosterLoading,
    onRefreshSmsContacts: refreshSmsRosterForSos,
    sosActive,
    sosDispatchStatus: sosDispatch && sosDispatch.owner === auth.userId &&
      (sosActive ? sosDispatch.incidentStartedAt === sosIncident?.startedAt
        : !sosDispatch.incidentStartedAt)
      ? sosDispatch.status : undefined,
    sosBusy: busy === "sos",
    sosEmergency,
    sosEmergencyStatus,
    onResolveSosLocation: resolveSosLocation,
    onTriggerSos: handleTriggerSos,
    onTriggerSosWithoutLocation: handleTriggerSosWithoutLocation,
    sosSentRecipientNames:
      sosSentRecipientNames.length > 0
        ? sosSentRecipientNames
        : [
            ...new Set(
              activeSosGrants
                .map((grant) => grantCounterpartyLabel(grant).trim())
                .filter(Boolean),
            ),
          ],
    onPrepareSosSend: prepareSosSend,
    onStopSos: async () => {
      try {
        await handleStopSos();
      } catch (caught) {
        toast.error(
          caught instanceof Error && caught.message
            ? caught.message
            : "Could not stop SMS alert.",
        );
      }
    },
    onAddSmsContact: (recipientUserId) =>
      void handleAddSmsContact(recipientUserId),
    onAddSmsCircle: handleAddSmsCircle,
    onRemoveSmsContact: handleRemoveSmsContact,
    onCheckIn: handleCheckIn,
    onDiscardPrivateCheckInOperation: discardPrivateCheckInOperation,
  };

  const publicLinkReview = linkReview && vaultOwnerToken && linkReview.owner === auth.userId &&
    linkReview.generation === getAuthSessionGeneration() && isVaultSessionEpochCurrent(linkReview.epoch) ? (
    <AlertDialog open onOpenChange={(open) => { if (!open) setLinkReview(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Share your live location?</AlertDialogTitle>
          <AlertDialogDescription>
            {locationControl.paused || !locationControl.selfPreviewEnabled ? "This turns on location sharing. " : ""}
            Anyone with the link can see your live location for {Math.round(linkReview.duration * 60)} minutes
            {" "}unless you stop it sooner. If a link already exists, this extends access for everyone who has it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy === "publicInvite" || linkReview.duration !== publicInviteDurationHours(publicLinkDurationHours)}
            onClick={() => {
              setLinkReview(null);
              void handleCreatePublicInvite(undefined, linkReview);
            }}
          >
            Share for {Math.round(linkReview.duration * 60)} minutes
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  ) : null;

  // The mobile-first redesign hub is the ONLY customer-facing UI. It renders in
  // every state — success, loading, AND error — so a load failure (e.g. the
  // vault-owner token is missing, or a backend/schema hiccup) surfaces as a
  // small inline banner on the current design, and NEVER drops the user back to
  // the retired legacy page. The `!loadError` fallthrough was the root cause of
  // the "old location UI reappears on error" bug. The legacy block below is kept
  // only as a compile-time fallback (guarded by the `boolean`-typed flag) and is
  // unreachable at runtime.
  if (USE_LOCATION_REDESIGN) {
    if (surface === "map") {
      return (
        <>
          <NativeTestBeacon {...nativeTestConfig} />
          <LocationImmersiveMap key={auth.userId ?? "anonymous"} />
        </>
      );
    }
    return (
      <AppPageShell
        ref={locationNativeFrame}
        width="agent"
        data-location-page
        data-location-type-scale="connect"
        headerContentSpacing="compact"
        fitContent
        className="relative isolate [--app-page-content-bottom-gap:0px]"
        nativeTest={nativeTestConfig}
      >
        {publicLinkReview}
        <AppPageContentRegion className="min-w-0 space-y-4 overflow-x-clip">
          {/* Only surface the load-failure banner on a genuine cold load (no
              data yet). Once `state` is populated the hub is fully usable, so a
              transient failure from the 5s background poll must NOT flash a
              scary red alert over working content — the next poll refreshes it
              silently. */}
          {loadError && !state ? (
            <div
              role="alert"
              data-location-type-role="helper"
              className="rounded-[20px] border border-[#ff3b30]/30 bg-[#ff3b30]/10 p-4 text-sm font-medium text-[#ff3b30] dark:text-[#ff9f9a]"
            >
              {loadError}
            </div>
          ) : null}

          {showInitialSkeleton ? (
            <>
              {/* A running share is the one thing here that cannot wait for the
                  network — it is already happening. Hiding a live privacy state
                  behind a spinner is exactly what made a one-hour share look
                  forgotten on the way back to this screen. Stopping works from
                  here too; it needs the grant id, not the workspace. */}
              {liveShareStatus ? (
                <LiveShareStatusCard
                  status={liveShareStatus}
                  onManage={() =>
                    router.push("/one/location?action=active-shares")
                  }
                  onStop={
                    liveShareStatus.grantCount === 1 &&
                    liveShareStatus.stoppableGrantId
                      ? () =>
                          void handleRevoke(
                            liveShareStatus.stoppableGrantId ?? "",
                          )
                      : undefined
                  }
                  stopBusy={
                    liveShareStatus.grantCount === 1 &&
                    Boolean(liveShareStatus.stoppableGrantId) &&
                    revokingGrantId === liveShareStatus.stoppableGrantId
                  }
                  onEnded={handleLiveShareEnded}
                />
              ) : null}
              <HushhLoader variant="page" label="Loading location" />
            </>
          ) : (
            <LocationRedesignHub vm={locationHubVm} nativeFrame={locationNativeFrame} />
          )}
        </AppPageContentRegion>
        <SaveLocationModal
          key={`saved-location-${auth.userId}`}
          open={saveLocationModalOpen && savedLocationSessionUserId === auth.userId}
          address={saveLocationAddress}
          loadingAddress={saveLocationAddressLoading}
          saving={saveLocationSaving}
          onSearchPlaces={
            vaultOwnerToken ? searchBannerSavedPlaces : undefined
          }
          onSelectPlace={
            vaultOwnerToken ? selectBannerSavedPlace : undefined
          }
          mapInitial={
            saveLocationPoint
              ? {
                  latitude: saveLocationPoint.latitude,
                  longitude: saveLocationPoint.longitude,
                }
              : null
          }
          reverseGeocode={
            vaultOwnerToken ? reverseGeocodeForSavedLocation : undefined
          }
          onLocateMe={locateMeForSavedLocation}
          onPickExactLocation={handlePickExactSavedLocation}
          startWithMapPicker
          initialAccuracyM={saveLocationPoint?.accuracyM}
          rendererDisclosureAccepted={savedLocationRendererAccepted}
          onAcceptRendererDisclosure={acceptSavedLocationMapRenderer}
          collectAddressDetails
          onSave={(category, label, details, addressLine, picked) =>
            handleSaveBannerLocation(
              category,
              label,
              details,
              addressLine,
              picked,
            )
          }
          onSkip={closeSavedPlaceModal}
        />
        <ContactSyncResultsSheet
          googleSync={googleContactSync}
          open={contactSyncResultsOpen}
          invitations={contactInvitations}
          onOpenChange={setContactSyncResultsOpen}
          result={contactSyncResult}
          syncing={busy === "contactSync"}
          onSyncAgain={handleSyncContactSignal}
          onInvite={handleInviteContactCandidates}
          onRequestConnection={handleRequestContactMatch}
        />
        <ContactDiscoverabilityConsentDialog
          {...contactDiscoverabilityConsentDialogProps}
        />
        <BackgroundLocationDisclosureDialog
          open={backgroundDisclosureOpen}
          pending={backgroundDisclosurePending}
          onOpenChange={setBackgroundDisclosureOpen}
          onContinue={handleConfirmBackgroundDisclosure}
        />
      </AppPageShell>
    );
  }

  return (
    <AppPageShell width="standard" nativeTest={nativeTestConfig}>
      {publicLinkReview}
      <CapabilityExploreCard capabilityId="location" />
      <AppPageHeaderRegion className="mx-auto w-full max-w-[720px] min-w-0 overflow-hidden">
        <PageHeader
          eyebrow="Private location sharing"
          title="Your circle, safely connected."
          description="Share only when you choose."
          icon={MapPin}
          accent="success"
          actionsInlineMobile
          actions={
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refresh().catch(() => null)}
              disabled={busy === "load"}
              className="h-9 rounded-full px-3"
              data-voice-control-id="one-location-refresh"
            >
              {busy === "load" ? (
                <Loader2
                  className="mr-2 h-4 w-4 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
              )}
              Refresh
            </Button>
          }
        />
      </AppPageHeaderRegion>

      <AppPageContentRegion className="mx-auto w-full max-w-[720px] min-w-0 space-y-6 overflow-x-clip pb-10 sm:pb-8">
        {loadError ? (
          <div className="rounded-[20px] border border-[#ff3b30]/30 bg-[#ff3b30]/10 p-4 text-sm text-[#ff3b30] dark:text-[#ff9f9a]">
            {loadError}
          </div>
        ) : null}

        {showInitialSkeleton ? (
          <OneLocationInitialSkeleton />
        ) : (
          <div className="flex min-w-0 max-w-full flex-col gap-6">
            <div className="px-1">
              <SegmentedTabs
                value={locationTab}
                onValueChange={(value) =>
                  setLocationTab(normalizeLocationTab(value))
                }
                options={
                  pendingOwnerRequests.length
                    ? LOCATION_TAB_OPTIONS.map((option) =>
                        option.value === "activity"
                          ? {
                              ...option,
                              label: `${option.label} (${pendingOwnerRequests.length})`,
                            }
                          : option,
                      )
                    : LOCATION_TAB_OPTIONS
                }
              />
            </div>

            {!firstRunGuideDismissed ? (
              <div className="px-1">
                <OneLocationFirstRunGuide
                  onDismiss={handleDismissFirstRunGuide}
                />
              </div>
            ) : null}

            <div className="px-1">
              <OneLocationTrustStrip />
            </div>
            {pendingOwnerRequests.length && locationTab !== "activity" ? (
              <button
                type="button"
                onClick={() => setLocationTab("activity")}
                className="mx-1 flex items-center gap-2 rounded-[14px] border border-[#ff3b30]/30 bg-[#ff3b30]/10 px-3.5 py-2.5 text-left text-[13px] font-semibold text-[#b42318] transition-colors hover:bg-[#ff3b30]/15 dark:text-[#ff9f9a]"
              >
                <UserRoundCheck
                  className="h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  {pendingOwnerRequests.length === 1
                    ? "1 location request waiting."
                    : `${pendingOwnerRequests.length} location requests waiting.`}
                </span>
                <span className="shrink-0 underline">Review</span>
              </button>
            ) : null}

            <div
              className={cn(
                "min-w-0 max-w-full space-y-7",
                locationTab === "compose" ? "" : "hidden",
              )}
            >
              <section className="min-w-0 max-w-full space-y-2 px-1">
                {sectionLabel("Device readiness")}

                <div
                  className={cn(
                    "flex min-w-0 max-w-full flex-col items-center gap-3 overflow-hidden rounded-[20px] border px-4 py-4 text-center shadow-sm sm:flex-row sm:justify-between sm:text-left",
                    locationReadiness.tone === "ready" &&
                      "border-[#34c759]/25 bg-[#34c759]/10 text-[#1c1c1e] dark:text-white",
                    locationReadiness.tone === "warning" &&
                      "border-[#ff9500]/30 bg-[#ff9500]/10 text-[#1c1c1e] dark:text-white",
                    locationReadiness.tone === "blocked" &&
                      "border-[#ff3b30]/30 bg-[#ff3b30]/10 text-[#1c1c1e] dark:text-white",
                    locationReadiness.tone === "checking" &&
                      "border-black/[0.04] bg-white/70 text-[#1c1c1e] dark:border-white/[0.08] dark:bg-white/[0.06] dark:text-white",
                  )}
                >
                  <div className="flex min-w-0 flex-col items-center gap-3 sm:flex-row sm:items-center">
                    <span
                      className={cn(
                        "flex h-10 w-10 shrink-0 items-center justify-center rounded-full",
                        locationReadiness.tone === "ready" &&
                          "bg-[#34c759]/15 text-[#2dbd5a]",
                        locationReadiness.tone === "warning" &&
                          "bg-[#ff9500]/15 text-[#ff9500]",
                        locationReadiness.tone === "blocked" &&
                          "bg-[#ff3b30]/15 text-[#ff3b30]",
                        locationReadiness.tone === "checking" &&
                          "bg-[color:var(--app-accent-surface)] text-[color:var(--app-accent)]",
                      )}
                    >
                      {locationReadiness.tone === "ready" ? (
                        <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                      ) : locationReadiness.tone === "checking" ? (
                        <Loader2
                          className="h-5 w-5 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0 space-y-1">
                      <h3 className="break-words text-[16px] font-semibold tracking-tight [overflow-wrap:anywhere]">
                        {locationReadiness.title}
                      </h3>
                      <p className="max-w-[34rem] break-words text-[12.5px] font-medium leading-5 text-[#5f6368] [overflow-wrap:anywhere] dark:text-white/55">
                        {locationReadiness.description}
                      </p>
                    </div>
                  </div>
                  {locationReadiness.actionLabel ? (
                    <ActionButton
                      busy={busy}
                      busyKey="locationSettings"
                      onClick={
                        permission?.state === "prompt"
                          ? () => void handleRequestLocationPermission()
                          : () => void handleOpenLocationSettings()
                      }
                      variant="outline"
                      className="h-10 w-full shrink-0 rounded-full border-black/[0.06] bg-white px-4 text-[13px] font-semibold text-[#1c1c1e] shadow-sm hover:bg-[#f2f2f7] hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                    >
                      {busy !== "locationSettings" ? (
                        <ExternalLink
                          className="mr-2 h-4 w-4"
                          aria-hidden="true"
                        />
                      ) : null}
                      {locationReadiness.actionLabel}
                    </ActionButton>
                  ) : null}
                </div>

                <div className="overflow-hidden rounded-[20px] border border-black/[0.06] bg-white shadow-[0_2px_12px_rgba(15,23,42,0.06)] dark:border-white/[0.08] dark:bg-[#1c1c1e]/90 dark:shadow-[0_12px_30px_rgba(0,0,0,0.22)]">
                  <div className="p-3.5">
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      onClick={() => void handleShowMyLiveLocation()}
                      disabled={busy !== null && busy !== "selfLocation"}
                      className="h-11 w-full shrink-0 rounded-full bg-[color:var(--app-accent)] px-4 text-[14px] font-semibold text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)]"
                    >
                      {busy === "selfLocation" ? (
                        <Loader2
                          className="mr-2 h-4 w-4 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <LocateFixed
                          className="mr-2 h-4 w-4"
                          aria-hidden="true"
                        />
                      )}
                      {myLocationPoint
                        ? "Refresh location"
                        : "Show my location"}
                    </Button>
                  </div>

                  {myLocationError ? (
                    <div className="mx-3.5 mb-3.5 rounded-[14px] border border-[#ff3b30]/25 bg-[#ff3b30]/10 px-3 py-2 text-[12px] font-medium text-[#b42318] dark:text-[#ff9f9a]">
                      {myLocationError}
                    </div>
                  ) : null}

                  {myLocationPoint ? (
                    <div className="px-3.5 pb-3.5">
                      <LocalMapPreview
                        point={myLocationPoint}
                        showNavigation={false}
                        viewportResetKey={mapViewportResetKey}
                        avatarUrl={selfAvatarUrl}
                        displayName={auth.user?.displayName ?? null}
                      />
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="min-w-0 max-w-full space-y-4 px-1">
                <SegmentedModeControl
                  value={activeMode}
                  onChange={setActiveMode}
                />

                <div className="flex min-w-0 max-w-full flex-col gap-3">
                  {sectionLabel("One Network")}
                  <div className="relative">
                    <Search className="absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-[#8e8e93]" />
                    <input
                      value={recipientSearch}
                      onChange={(event) =>
                        setRecipientSearch(event.target.value)
                      }
                      className="h-10 w-full rounded-[14px] border border-black/[0.04] bg-white pl-10 pr-4 text-[15px] text-[#1c1c1e] shadow-sm outline-none transition-shadow placeholder:text-[#8e8e93] focus:ring-2 focus:ring-inset focus:ring-[color:var(--app-accent-ring)] dark:border-white/[0.08] dark:bg-white/[0.07] dark:text-white"
                      placeholder="Search One Network"
                      type="text"
                    />
                  </div>

                  <div className="min-w-0 max-w-full overflow-hidden rounded-[14px] border border-black/[0.04] bg-white/70 p-3 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.06]">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <ActionButton
                        busy={busy}
                        busyKey="contactSync"
                        onClick={() => void handleSyncContactSignal()}
                        disabled={!auth.user || busy === "contactInvite"}
                        variant="outline"
                        className="h-10 w-full min-w-0 rounded-[12px] border-black/[0.06] bg-white text-[13px] font-semibold text-[#1c1c1e] shadow-sm hover:bg-[#f2f2f7] hover:text-[#1c1c1e] dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                      >
                        {busy !== "contactSync" ? (
                          <ContactsBookIcon
                            className="mr-2 h-4 w-4"
                            aria-hidden="true"
                          />
                        ) : null}
                        Sync Contacts
                      </ActionButton>
                      <ActionButton
                        busy={busy}
                        busyKey="contactInvite"
                        onClick={() => void handleShareContactInvite()}
                        disabled={!vaultOwnerToken || busy === "contactSync"}
                        variant="outline"
                        className="h-10 w-full min-w-0 rounded-[12px] border-black/[0.06] bg-white text-[13px] font-semibold text-[color:var(--app-accent)] shadow-sm hover:bg-[#f2f2f7] hover:text-[#1c1c1e] dark:border-white/[0.08] dark:bg-white/10 dark:text-[color:var(--app-accent-deep)] dark:hover:bg-white/15 dark:hover:text-white"
                      >
                        {busy !== "contactInvite" ? (
                          <Send className="mr-2 h-4 w-4" aria-hidden="true" />
                        ) : null}
                        Share to Contacts
                      </ActionButton>
                    </div>
                  </div>

                  <div
                    id="one-network-contact-list"
                    className={
                      showExpandedOneNetworkList
                        ? oneScrollablePanelClassName
                        : onePanelClassName
                    }
                  >
                    {visibleRecipients.length ? (
                      displayedVisibleRecipients.map((recipient, index) => {
                        const label = displayNameFromRecipient(recipient);
                        const selected =
                          activeMode === "share"
                            ? selectedRecipientIds.includes(recipient.userId)
                            : selectedRequestOwnerIds.includes(
                                recipient.userId,
                              );
                        const reasons = visibleRecommendationReasons(recipient);
                        return (
                          <div
                            key={recipient.userId}
                            className="relative flex min-w-0 max-w-full flex-col gap-2.5 overflow-hidden p-3.5 after:absolute after:bottom-0 after:left-[62px] after:right-0 after:border-b after:border-black/[0.05] last:after:hidden dark:after:border-white/[0.08]"
                          >
                            <div className="flex min-w-0 items-start gap-3">
                              <AvatarBubble userId={recipient.userId}
                                label={label}
                                index={index}
                                size="sm"
                                muted={!recipient.canReceiveLocation}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <span className="min-w-0 max-w-full break-words text-[16px] font-semibold tracking-tight text-[#1c1c1e] dark:text-white">
                                    {recipientLabel(recipient)}
                                  </span>
                                  <span className="rounded-md bg-[color:var(--app-accent-surface)] px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-[color:var(--app-accent)] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-deep)]">
                                    {recipient.phoneVerified
                                      ? "Verified"
                                      : "Contact"}
                                  </span>
                                  <span
                                    className={cn(
                                      "rounded-md px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider",
                                      recommendationToneClassName(
                                        recipient.recommendationTier,
                                      ),
                                    )}
                                  >
                                    {recommendationCategoryLabel(recipient)}
                                  </span>
                                </div>
                                <p className="mt-0.5 break-words text-[12px] font-medium text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
                                  {recipientRecommendationLine(recipient)}
                                </p>
                                {reasons.length ? (
                                  <div className="mt-2 flex flex-wrap gap-1.5">
                                    {reasons.map((reason) => (
                                      <span
                                        key={reason.code}
                                        className="rounded-full bg-[#f2f2f7] px-2 py-0.5 text-[11px] font-semibold text-[#636366] dark:bg-white/10 dark:text-white/65"
                                      >
                                        {reason.label}
                                      </span>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                              {selected ? (
                                <CheckCircle2 className="mt-1 h-[22px] w-[22px] shrink-0 text-[color:var(--app-accent)] dark:text-[color:var(--app-accent-deep)]" />
                              ) : (
                                <button
                                  type="button"
                                  aria-label={`Select ${recipientLabel(
                                    recipient,
                                  )} from One Network`}
                                  onClick={() => {
                                    if (activeMode === "share") {
                                      toggleShareRecipient(
                                        recipient.userId,
                                        "section_list",
                                      );
                                    } else {
                                      toggleRequestOwner(
                                        recipient.userId,
                                        "section_list",
                                      );
                                    }
                                  }}
                                  className="mt-0.5 inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-[#f2f2f7] px-3 text-[12px] font-semibold text-[color:var(--app-accent)] transition-colors hover:bg-[#e5e5ea] hover:text-[#1c1c1e] dark:bg-white/10 dark:text-[color:var(--app-accent-deep)] dark:hover:bg-white/15 dark:hover:text-white"
                                >
                                  <Plus className="h-3.5 w-3.5" />
                                  Select
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <EmptyOneState
                        icon={UsersRound}
                        title={
                          recipients.length
                            ? "No One Network matches"
                            : "One Network is empty"
                        }
                        description={
                          recipients.length
                            ? "Try another name, role, or recommendation signal."
                            : "Add people to start sharing."
                        }
                      />
                    )}
                  </div>

                  {hasMoreVisibleRecipients ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-controls="one-network-contact-list"
                      aria-expanded={showExpandedOneNetworkList}
                      onClick={() =>
                        setOneNetworkListExpanded((expanded) => !expanded)
                      }
                      className="h-9 w-full rounded-full border-black/[0.06] bg-white text-[13px] font-semibold text-[color:var(--app-accent)] shadow-sm hover:bg-[#f2f2f7] hover:text-[#1c1c1e] dark:border-white/[0.08] dark:bg-white/10 dark:text-[color:var(--app-accent-deep)] dark:hover:bg-white/15 dark:hover:text-white"
                    >
                      {showExpandedOneNetworkList ? (
                        <ChevronUp
                          className="mr-2 h-4 w-4"
                          aria-hidden="true"
                        />
                      ) : (
                        <ChevronDown
                          className="mr-2 h-4 w-4"
                          aria-hidden="true"
                        />
                      )}
                      {showExpandedOneNetworkList
                        ? "Show less"
                        : `View more (${visibleRecipients.length - ONE_NETWORK_PREVIEW_LIMIT})`}
                    </Button>
                  ) : null}

                  <div className="order-first min-w-0 max-w-full overflow-hidden rounded-[18px] border border-black/[0.04] bg-white/80 p-3.5 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.06]">
                    {activeMode === "share" ? (
                      <div className="space-y-3">
                        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
                          <Select
                            value={selectedRecipientId}
                            onValueChange={addShareRecipient}
                          >
                            <SelectTrigger className="h-10 min-h-10 w-full rounded-[12px] border-black/[0.04] bg-white shadow-sm dark:border-white/[0.08] dark:bg-white/[0.07]">
                              <SelectValue placeholder="Select verified person" />
                            </SelectTrigger>
                            <SelectContent>
                              {rankedRecipients.map((recipient) => (
                                <SelectItem
                                  key={recipient.userId}
                                  value={recipient.userId}
                                >
                                  {recipientLabel(recipient)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Select
                            value={durationHours}
                            onValueChange={setDurationHours}
                          >
                            <SelectTrigger className="h-10 min-h-10 w-full rounded-[12px] border-black/[0.04] bg-white shadow-sm dark:border-white/[0.08] dark:bg-white/[0.07]">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {DURATION_OPTIONS.map((option) => (
                                <SelectItem
                                  key={option.value}
                                  value={option.value}
                                >
                                  {option.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {selectedShareRecipients.length ? (
                          <div
                            aria-label="Selected share recipients"
                            className="flex flex-wrap gap-2"
                          >
                            {selectedShareRecipients.map((recipient) => (
                              <button
                                key={recipient.userId}
                                type="button"
                                onClick={() =>
                                  removeShareRecipient(recipient.userId)
                                }
                                className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full bg-[color:var(--app-accent-surface)] px-3 text-[12px] font-semibold text-[color:var(--app-accent-deep)] transition-colors hover:bg-[color:var(--app-accent-surface-strong)] hover:text-[#1c1c1e] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-bright)] dark:hover:bg-[color:var(--app-accent-surface-strong)] dark:hover:text-white"
                              >
                                <span className="min-w-0 break-words">
                                  {recipientLabel(recipient)}
                                </span>
                                <X className="h-3.5 w-3.5" aria-hidden="true" />
                                <span className="sr-only">
                                  Remove {recipientLabel(recipient)}
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : null}
                        {setupNeededSelectedRecipients.length ? (
                          <div className="rounded-[14px] border border-[#ff9500]/30 bg-[#ff9500]/10 p-3 text-xs leading-5 text-[#9a5a00] dark:text-[#ffd79a]">
                            {peopleCountLabel(
                              setupNeededSelectedRecipients.length,
                            )}{" "}
                            cannot receive private location sharing right now.
                          </div>
                        ) : null}
                        <p className="text-[12px] font-medium text-[#8e8e93] dark:text-white/55">
                          {selectedShareRecipients.length
                            ? `${peopleCountLabel(
                                selectedShareRecipients.length,
                              )} selected for private sharing.`
                            : "Select one or more One users for private sharing."}
                        </p>
                        {shareReviewOpen ? (
                          <div
                            role="region"
                            aria-label="Share safety review"
                            className="min-w-0 max-w-full space-y-3 overflow-hidden rounded-[14px] border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-surface)] p-3 text-[13px] leading-5 text-[color:var(--app-accent-deep)] dark:border-[color:var(--app-accent-border)] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-bright)]"
                          >
                            <div>
                              <p className="font-semibold text-[#0b3d70] dark:text-[#e6f2ff]">
                                Confirm private One user sharing
                              </p>
                              <p className="mt-1">
                                {peopleCountLabel(
                                  shareReadySelectedRecipients.length,
                                )}{" "}
                                will receive separate private location access
                                for{" "}
                                {
                                  DURATION_OPTIONS.find(
                                    (option) => option.value === durationHours,
                                  )?.label
                                }
                                .
                              </p>
                            </div>
                            <p className="flex items-center gap-1.5 text-[12px] font-medium text-[color:var(--app-accent-deep)]/80 dark:text-[color:var(--app-accent-bright)]/80">
                              <ShieldCheck
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              Encrypted end-to-end, auto-stops when the timer
                              ends, and you can stop early anytime.
                            </p>
                            <ActionButton
                              busy={busy}
                              busyKey="share"
                              onClick={() => void handleShare()}
                              disabled={!canShare}
                              className="h-10 w-full min-w-0 rounded-full bg-[color:var(--app-accent)] px-4 text-[13px] font-semibold text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)] sm:w-auto"
                            >
                              <Send
                                className="mr-2 h-4 w-4"
                                aria-hidden="true"
                              />
                              Confirm & Share Location
                            </ActionButton>
                          </div>
                        ) : null}
                        <ActionButton
                          busy={busy}
                          busyKey="share"
                          onClick={() => void handleOpenShareReview()}
                          disabled={!canShare}
                          className="h-12 w-full rounded-[16px] bg-gradient-to-b from-[color:var(--app-accent-bright)] to-[color:var(--app-accent)] text-[16px] font-semibold text-[color:var(--app-accent-fg)] shadow-[0_4px_14px_var(--app-accent-ring)] hover:opacity-95"
                        >
                          <Send className="mr-2 h-4 w-4" aria-hidden="true" />
                          Review Share
                          <span className="sr-only">
                            Share Encrypted Update
                          </span>
                        </ActionButton>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <Select
                          value={selectedRequestOwnerId}
                          onValueChange={addRequestOwner}
                        >
                          <SelectTrigger className="h-10 min-h-10 w-full rounded-[12px] border-black/[0.04] bg-white shadow-sm dark:border-white/[0.08] dark:bg-white/[0.07]">
                            <SelectValue placeholder="Select owner" />
                          </SelectTrigger>
                          <SelectContent>
                            {rankedRecipients.map((recipient) => (
                              <SelectItem
                                key={recipient.userId}
                                value={recipient.userId}
                              >
                                {recipientLabel(recipient)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {selectedRequestOwners.length ? (
                          <div
                            aria-label="Selected request owners"
                            className="flex flex-wrap gap-2"
                          >
                            {selectedRequestOwners.map((recipient) => (
                              <button
                                key={recipient.userId}
                                type="button"
                                onClick={() =>
                                  removeRequestOwner(recipient.userId)
                                }
                                className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full bg-[color:var(--app-accent-surface)] px-3 text-[12px] font-semibold text-[color:var(--app-accent-deep)] transition-colors hover:bg-[color:var(--app-accent-surface-strong)] hover:text-[#1c1c1e] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-bright)] dark:hover:bg-[color:var(--app-accent-surface-strong)] dark:hover:text-white"
                              >
                                <span className="min-w-0 break-words">
                                  {recipientLabel(recipient)}
                                </span>
                                <X className="h-3.5 w-3.5" aria-hidden="true" />
                                <span className="sr-only">
                                  Remove {recipientLabel(recipient)}
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : null}
                        <p className="text-[12px] font-medium text-[#8e8e93] dark:text-white/55">
                          {selectedRequestOwners.length
                            ? `${peopleCountLabel(
                                selectedRequestOwners.length,
                              )} selected for approval-first requests.`
                            : "Select one or more One users before requesting location access."}
                        </p>
                        <div className="space-y-1">
                          <Textarea
                            value={requestMessage}
                            onChange={(event) =>
                              setRequestMessage(
                                event.target.value.slice(
                                  0,
                                  REQUEST_MESSAGE_MAX_LENGTH,
                                ),
                              )
                            }
                            placeholder="Optional reason"
                            rows={3}
                            maxLength={REQUEST_MESSAGE_MAX_LENGTH}
                            className="rounded-[14px] border-black/[0.04] bg-white shadow-sm dark:border-white/[0.08] dark:bg-white/[0.07]"
                          />
                          <p className="px-1 text-right text-[11px] font-medium text-[#8e8e93] dark:text-white/45">
                            {requestMessage.length}/{REQUEST_MESSAGE_MAX_LENGTH}
                          </p>
                        </div>

                        <ActionButton
                          busy={busy}
                          busyKey="request"
                          onClick={() => void handleRequestAccess()}
                          disabled={
                            !vaultOwnerToken || !selectedRequestOwners.length
                          }
                          className="h-12 w-full rounded-[16px] bg-gradient-to-b from-[color:var(--app-accent-bright)] to-[color:var(--app-accent)] text-[16px] font-semibold text-[color:var(--app-accent-fg)] shadow-[0_4px_14px_var(--app-accent-ring)] hover:opacity-95"
                        >
                          <Send className="mr-2 h-4 w-4" aria-hidden="true" />
                          Send Request
                        </ActionButton>
                      </div>
                    )}
                  </div>
                </div>
              </section>
            </div>

            <div
              className={cn(
                "min-w-0 max-w-full space-y-6",
                locationTab === "activity" ? "" : "hidden",
              )}
            >
              {SHOW_LOCATION_ACTIVITY_SECTION ? (
                <section
                  ref={activitySectionRef}
                  tabIndex={-1}
                  className={cn(
                    "min-w-0 max-w-full outline-none",
                    sectionFocusClassName("activity"),
                  )}
                >
                  <OneLocationActivityDashboard
                    activity={locationActivity}
                    range={activityRange}
                    loading={activityLoading}
                    error={activityError}
                    onRangeChange={(value) => {
                      setActivityRange(value);
                      setActivitySnapshot(null);
                    }}
                  />
                </section>
              ) : null}

              {SHOW_OWNER_GRANTS_SECTION ? (
                <section
                  ref={peopleSectionRef}
                  tabIndex={-1}
                  className={cn(
                    "min-w-0 max-w-full space-y-2 px-1 outline-none",
                    sectionFocusClassName("people"),
                  )}
                >
                  {sectionLabel("People who can see me")}
                  {activeOwnerGrants.length > 0 ? (
                    <div className="px-1 pb-1">
                      <BackgroundShareToggle
                        enabled={backgroundShareEnabled}
                        onEnabledChange={setBackgroundShareEnabled}
                        requestAlwaysAuthorization={
                          OneLocationService.requestAlwaysAuthorization
                        }
                      />
                    </div>
                  ) : null}
                  <div className={oneScrollablePanelClassName}>
                    {(state?.ownerGrants ?? []).length ? (
                      state?.ownerGrants.map((grant, index) => (
                        <div
                          key={grant.id}
                          className="relative flex min-w-0 max-w-full flex-col gap-3 overflow-hidden p-3.5 after:absolute after:bottom-0 after:left-[62px] after:right-0 after:border-b after:border-black/[0.05] sm:flex-row sm:items-center last:after:hidden dark:after:border-white/[0.08]"
                        >
                          <AvatarBubble userId={grant.recipientUserId}
                            label={grantCounterpartyLabel(grant)}
                            index={index}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1">
                            <h3 className="break-words text-[16px] font-medium tracking-tight text-[#1c1c1e] [overflow-wrap:anywhere] dark:text-white">
                              {grantCounterpartyLabel(grant)}
                            </h3>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                              <Badge variant={statusVariant(grant.status)}>
                                {grant.status}
                              </Badge>
                              <span className="min-w-0 break-words text-[12px] font-medium text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
                                {expiresLabel(grant)}
                                {grant.durationMode === "until_stopped" ||
                                grant.durationHours == null
                                  ? ""
                                  : ` - ${grant.durationHours}h`}
                              </span>
                            </div>
                          </div>
                          {grant.status === "active" ? (
                            <div className="flex w-full shrink-0 justify-end gap-1.5 sm:w-auto">
                              <Button
                                aria-label="Update share"
                                variant="outline"
                                size="icon"
                                onClick={() => void handlePublish(grant)}
                                disabled={busy === "publish"}
                                className="h-8 w-8 rounded-full border-0 bg-[#f2f2f7] text-[#8e8e93] hover:bg-[#e5e5ea] hover:text-[#1c1c1e] dark:bg-white/10 dark:text-white/55 dark:hover:bg-white/15 dark:hover:text-white"
                              >
                                {busy === "publish" ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : (
                                  <Pencil className="h-4 w-4" />
                                )}
                              </Button>
                              <Button
                                aria-label={`Revoke access for ${grantCounterpartyLabel(grant)}`}
                                variant="outline"
                                size="icon"
                                onClick={() => void handleRevoke(grant.id)}
                                disabled={busy === "revoke"}
                                className="h-8 w-8 rounded-full border-0 bg-[#ff3b30]/10 text-[#ff3b30] hover:bg-[#ff3b30]/20 dark:bg-[#ff453a]/15 dark:text-[#ff9f9a]"
                              >
                                <X className="h-4 w-4" />
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      ))
                    ) : (
                      <EmptyOneState
                        icon={UsersRound}
                        title="No active shares"
                      />
                    )}
                  </div>
                </section>
              ) : null}

              <section
                ref={approvalsSectionRef}
                tabIndex={-1}
                className={cn(
                  "min-w-0 max-w-full space-y-2 px-1 outline-none",
                  sectionFocusClassName("approvals"),
                )}
              >
                {sectionLabel("Approvals", pendingOwnerRequests.length)}
                <div
                  className={cn(
                    oneScrollablePanelClassName,
                    pendingOwnerRequests.length &&
                      "relative before:absolute before:bottom-0 before:left-0 before:top-0 before:w-1 before:bg-[#ff3b30]",
                  )}
                >
                  {pendingOwnerRequests.length ? (
                    pendingOwnerRequests.map((request) => (
                      <div
                        key={request.id}
                        className="flex min-w-0 max-w-full items-start gap-3 overflow-hidden p-3.5"
                      >
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#f2f2f7] text-[#8e8e93] dark:bg-white/10 dark:text-white/55">
                          <UserRoundCheck className="h-[18px] w-[18px]" />
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <h3 className="break-words text-[16px] font-semibold tracking-tight text-[#1c1c1e] [overflow-wrap:anywhere] dark:text-white">
                            {requestLabel(request)}
                          </h3>
                          {/* What is being asked, before anything else. The
                              amount and whether it is extra time on a live
                              share are the whole decision; the free-text
                              note and timestamp are context underneath. */}
                          <p className="text-[13px] font-semibold leading-relaxed text-[#1c1c1e] dark:text-white">
                            {locationAskPromptLine(request, approvalsNowMs)}
                          </p>
                          <p className="text-[13px] font-medium leading-relaxed text-[#8e8e93] dark:text-white/55">
                            {request.message ||
                              `Requested ${formatDateTime(request.requestedAt)}`}
                          </p>
                          <div className="flex flex-col gap-2 pt-2 sm:flex-row">
                            <Button
                              variant="outline"
                              onClick={() => void handleDeny(request.id)}
                              disabled={busy === "deny"}
                              className="h-9 flex-1 rounded-[12px] border-0 bg-[#f2f2f7] font-semibold text-[#1c1c1e] hover:bg-[#e5e5ea] hover:text-[#1c1c1e] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                            >
                              Deny
                            </Button>
                            <ActionButton
                              busy={busy}
                              busyKey="approve"
                              onClick={() => void handleApprove(request)}
                              className="h-9 flex-1 rounded-[12px] bg-[color:var(--app-accent)] font-semibold text-[color:var(--app-accent-fg)] shadow-[0_2px_8px_var(--app-accent-ring)] hover:bg-[color:var(--app-accent-hover)]"
                            >
                              {/* The button names the amount, so pressing it is
                                  agreeing to a number rather than finding out
                                  which one afterwards. */}
                              {locationApproveActionLabel(
                                request,
                                approvalsNowMs,
                              )}
                            </ActionButton>
                          </div>
                        </div>
                      </div>
                    ))
                  ) : (
                    <EmptyOneState
                      icon={Clock3}
                      title="No pending requests"
                      description="Referral and direct access requests wait here."
                    />
                  )}
                </div>
              </section>

              <section className="min-w-0 max-w-full space-y-2 px-1">
                {sectionLabel("Invite to One")}
                <div className={cn(onePanelClassName, "space-y-4 p-3.5")}>
                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_150px]">
                    <div
                      className={cn(
                        oneInsetClassName,
                        "min-w-0 px-3 py-2 text-sm",
                      )}
                    >
                      {circleInviteUrl ? (
                        <span
                          title={circleInviteUrl}
                          aria-label={`Invite to One link ${circleInviteUrl}`}
                          className="block break-words text-[13px] font-medium text-[#1c1c1e] dark:text-white"
                        >
                          {formatCircleInviteDisplayUrl(circleInviteUrl)}
                        </span>
                      ) : (
                        <span
                          className={cn(
                            oneSecondaryTextClassName,
                            "block text-[13px] leading-5",
                          )}
                        >
                          Share an Invite to One link. After they sign in,
                          verify phone, and accept it, both of you become One
                          Network connections. Live location sharing still
                          starts only from an explicit Share Location action.
                        </span>
                      )}
                    </div>
                    <Select
                      value={durationHours}
                      onValueChange={setDurationHours}
                    >
                      <SelectTrigger className="h-10 w-full rounded-[12px] border-black/[0.04] bg-white shadow-sm dark:border-white/[0.08] dark:bg-white/[0.07]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DURATION_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="grid min-w-0 max-w-full grid-cols-1 gap-2 sm:flex sm:flex-wrap">
                    <ActionButton
                      busy={busy}
                      busyKey="circleInvite"
                      onClick={() => void handleCreateCircleInvite()}
                      disabled={!vaultOwnerToken}
                      className="w-full min-w-0 rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)] sm:w-auto"
                    >
                      <UserPlus className="mr-2 h-4 w-4" />
                      Create Circle Invite
                    </ActionButton>
                    <Button
                      variant="outline"
                      onClick={() => void handleShareCircleInvite()}
                      disabled={!circleInviteUrl}
                      className="w-full min-w-0 rounded-full border-black/[0.06] bg-[#f2f2f7] text-[#1c1c1e] hover:bg-white hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                    >
                      <Send className="mr-2 h-4 w-4" />
                      Share
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => void handleCopyCircleInvite()}
                      disabled={!circleInviteUrl}
                      className="w-full min-w-0 rounded-full border-black/[0.06] bg-[#f2f2f7] text-[#1c1c1e] hover:bg-white hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                    >
                      <Copy className="mr-2 h-4 w-4" />
                      Copy
                    </Button>
                  </div>
                  {latestActiveCircleInvite ? (
                    <div className="space-y-2">
                      <div className="flex flex-col gap-3 rounded-[14px] bg-[#f2f2f7] p-3 sm:flex-row sm:items-center sm:justify-between dark:bg-white/10">
                        <div className="min-w-0">
                          <p className="text-[14px] font-semibold text-[#1c1c1e] dark:text-white">
                            Latest active Invite to One link
                          </p>
                          <p className="break-words text-[12px] text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
                            Expires{" "}
                            {formatDateTime(latestActiveCircleInvite.expiresAt)}
                          </p>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            void handleRevokeCircleInvite(
                              latestActiveCircleInvite,
                            )
                          }
                          disabled={busy === "circleRevoke"}
                          className="w-full rounded-full border-black/[0.06] bg-white text-[#1c1c1e] hover:bg-[#f2f2f7] hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                        >
                          Revoke
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="min-w-0 max-w-full space-y-2 px-1">
                {sectionLabel("Create public link")}
                <div className={cn(onePanelClassName, "space-y-4 p-3.5")}>
                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_150px]">
                    <div
                      className={cn(
                        oneInsetClassName,
                        "min-w-0 px-3 py-2 text-sm",
                      )}
                    >
                      {publicInviteUrl ? (
                        <span
                          title={publicInviteUrl}
                          aria-label={`Public location link ${publicInviteUrl}`}
                          className="block break-words text-[13px] font-medium text-[#1c1c1e] dark:text-white"
                        >
                          {formatPublicInviteDisplayUrl(publicInviteUrl)}
                        </span>
                      ) : (
                        <span
                          className={cn(
                            oneSecondaryTextClassName,
                            "block text-[13px] leading-5",
                          )}
                        >
                          Create a fresh public location link to copy or share.
                        </span>
                      )}
                    </div>
                    <Select
                      value={durationHours}
                      onValueChange={setDurationHours}
                    >
                      <SelectTrigger className="h-10 w-full rounded-[12px] border-black/[0.04] bg-white shadow-sm dark:border-white/[0.08] dark:bg-white/[0.07]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DURATION_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="grid min-w-0 max-w-full grid-cols-1 gap-2 sm:flex sm:flex-wrap">
                    <ActionButton
                      busy={busy}
                      busyKey="publicInvite"
                      onClick={() => void handleCreatePublicInvite()}
                      disabled={!vaultOwnerToken}
                      className="w-full min-w-0 rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)] sm:w-auto"
                    >
                      <ExternalLink className="mr-2 h-4 w-4" />
                      Create Public Link
                    </ActionButton>
                    <Button
                      variant="outline"
                      onClick={() => void handleSharePublicInvite()}
                      disabled={!publicInviteUrl}
                      className="w-full min-w-0 rounded-full border-black/[0.06] bg-[#f2f2f7] text-[#1c1c1e] hover:bg-white hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                    >
                      <Send className="mr-2 h-4 w-4" />
                      Share
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => void handleCopyPublicInvite()}
                      disabled={!publicInviteUrl}
                      className="w-full min-w-0 rounded-full border-black/[0.06] bg-[#f2f2f7] text-[#1c1c1e] hover:bg-white hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                    >
                      <Copy className="mr-2 h-4 w-4" />
                      Copy
                    </Button>
                  </div>
                  {latestActivePublicInvite ? (
                    <div className="space-y-2">
                      <div className="flex flex-col gap-3 rounded-[14px] bg-[#f2f2f7] p-3 sm:flex-row sm:items-center sm:justify-between dark:bg-white/10">
                        <div className="min-w-0">
                          <p className="text-[14px] font-semibold text-[#1c1c1e] dark:text-white">
                            Latest active public link
                          </p>
                          <p className="break-words text-[12px] text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
                            Expires{" "}
                            {formatDateTime(latestActivePublicInvite.expiresAt)}
                          </p>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            void handleRevokePublicInvite(
                              latestActivePublicInvite,
                            )
                          }
                          disabled={busy === "publicRevoke"}
                          className="w-full rounded-full border-black/[0.06] bg-white text-[#1c1c1e] hover:bg-[#f2f2f7] hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                        >
                          Revoke
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>

              <section
                ref={sharedSectionRef}
                tabIndex={-1}
                className={cn(
                  "min-w-0 max-w-full space-y-2 px-1 outline-none",
                  sectionFocusClassName("shared"),
                )}
              >
                {sectionLabel("Shared with me")}
                <div className={oneScrollablePanelClassName}>
                  {visibleReceivedGrants.length ? (
                    visibleReceivedGrants.map((grant, index) => {
                      const point = decryptedPoints[grant.id];
                      const viewError = grantViewErrors[grant.id]?.message;
                      return (
                        <div
                          key={grant.id}
                          className="min-w-0 max-w-full overflow-hidden border-b border-black/[0.05] last:border-b-0 dark:border-white/[0.08]"
                        >
                          <div className="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center">
                            <AvatarBubble userId={grant.ownerUserId}
                              label={receivedGrantOwnerLabel(grant)}
                              index={index + 2}
                              size="sm"
                            />
                            <div className="min-w-0 flex-1">
                              <h3 className="break-words text-[16px] font-medium tracking-tight text-[#1c1c1e] [overflow-wrap:anywhere] dark:text-white">
                                {receivedGrantOwnerLabel(grant)}
                              </h3>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                                <Badge variant={statusVariant(grant.status)}>
                                  {grant.status}
                                </Badge>
                                {grant.status === "active" &&
                                expiresCountdownLabel(
                                  grant.expiresAt,
                                  nowMs,
                                ) ? (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-[#34c759]/12 px-2 py-0.5 text-[11px] font-semibold text-[#2dbd5a] dark:bg-[#34c759]/15">
                                    <Clock3
                                      className="h-3 w-3"
                                      aria-hidden="true"
                                    />
                                    {expiresCountdownLabel(
                                      grant.expiresAt,
                                      nowMs,
                                    )}
                                  </span>
                                ) : null}
                                <span className="min-w-0 break-words text-[12px] font-medium text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
                                  {expiresLabel(grant)}
                                </span>
                              </div>
                            </div>
                            {grant.status === "active" ? (
                              <div className="flex w-full shrink-0 flex-col gap-2 sm:w-auto sm:flex-row">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => void handleView(grant)}
                                  disabled={busy === "view"}
                                  className="w-full rounded-full border-black/[0.06] bg-[#f2f2f7] text-[#1c1c1e] hover:bg-white hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                                >
                                  {busy === "view" ? (
                                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                  ) : (
                                    <ShieldCheck className="mr-2 h-4 w-4" />
                                  )}
                                  View
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  aria-label={`Stop watching ${receivedGrantOwnerLabel(grant)}'s location`}
                                  onClick={() => handleUnwatch(grant)}
                                  className="w-full rounded-full border-black/[0.06] bg-transparent text-[#8e8e93] hover:bg-[#ff3b30]/10 hover:text-[#ff3b30] sm:w-auto dark:border-white/[0.08] dark:text-white/55 dark:hover:bg-[#ff453a]/15 dark:hover:text-[#ff9f9a]"
                                >
                                  <X className="mr-2 h-4 w-4" />
                                  Unwatch
                                </Button>
                              </div>
                            ) : null}
                          </div>
                          {point ? (
                            <div className="px-3.5 pb-3.5">
                              <LocalMapPreview
                                point={point}
                                avatarUrl={grant.ownerPhotoUrl}
                                displayName={receivedGrantOwnerLabel(grant)}
                                staleAction={
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => void handleAskReshare(grant)}
                                    disabled={busy === "request"}
                                    className="h-11 rounded-full border-amber-500/30 bg-white/70 px-3 text-[12px] font-semibold text-amber-800 hover:bg-white dark:border-amber-300/25 dark:bg-white/10 dark:text-amber-100 dark:hover:bg-white/15"
                                  >
                                    {busy === "request" ? (
                                      <Loader2
                                        className="mr-1.5 h-3.5 w-3.5 animate-spin"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <Send
                                        className="mr-1.5 h-3.5 w-3.5"
                                        aria-hidden="true"
                                      />
                                    )}
                                    Ask to refresh
                                  </Button>
                                }
                              />
                            </div>
                          ) : viewError && grant.status === "active" ? (
                            <div className="px-3.5 pb-3.5">
                              <div className="flex flex-col gap-2.5 rounded-2xl border border-[#ff9f0a]/25 bg-[#ff9f0a]/[0.08] p-3 sm:flex-row sm:items-center sm:justify-between">
                                <div className="flex items-start gap-2">
                                  <AlertTriangle
                                    className="mt-0.5 h-4 w-4 shrink-0 text-[#c77700] dark:text-[#ffb340]"
                                    aria-hidden="true"
                                  />
                                  <p className="min-w-0 break-words text-[12.5px] font-medium leading-snug text-[#8a5a00] [overflow-wrap:anywhere] dark:text-[#ffcf8a]">
                                    {viewError}
                                  </p>
                                </div>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => void handleAskReshare(grant)}
                                  disabled={busy === "request"}
                                  className="w-full shrink-0 rounded-full border-[#ff9f0a]/30 bg-white/70 text-[#8a5a00] hover:bg-white sm:w-auto dark:border-[#ffb340]/25 dark:bg-white/10 dark:text-[#ffcf8a] dark:hover:bg-white/15"
                                >
                                  {busy === "request" ? (
                                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                  ) : (
                                    <Send
                                      className="mr-2 h-4 w-4"
                                      aria-hidden="true"
                                    />
                                  )}
                                  Ask to share again
                                </Button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  ) : (
                    <EmptyOneState
                      icon={MapPin}
                      title={
                        unwatchedActiveReceivedGrantCount > 0
                          ? "You unwatched your active shares"
                          : "Nothing shared with you"
                      }
                      description={
                        unwatchedActiveReceivedGrantCount > 0
                          ? "Refresh to start watching a hidden share again, or ask them to re-share."
                          : "Shared locations appear here."
                      }
                    />
                  )}
                </div>
              </section>

              {SHOW_PUBLIC_RESPONSES_SECTION ? (
                <section
                  ref={publicResponsesSectionRef}
                  tabIndex={-1}
                  className={cn(
                    "min-w-0 max-w-full space-y-2 px-1 outline-none",
                    sectionFocusClassName("public_responses"),
                  )}
                >
                  {sectionLabel("Public link responses")}
                  <div className={oneScrollablePanelClassName}>
                    {publicSubmissions.length ? (
                      publicSubmissions.map((submission) => (
                        <div
                          key={submission.id}
                          className="flex min-w-0 max-w-full flex-col gap-3 overflow-hidden p-3.5 sm:flex-row sm:items-center"
                        >
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#f2f2f7] text-[#8e8e93] dark:bg-white/10 dark:text-white/55">
                            <ExternalLink className="h-[18px] w-[18px]" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <h3 className="break-words text-[16px] font-medium text-[#1c1c1e] [overflow-wrap:anywhere] dark:text-white">
                              {publicSubmissionLabel(submission)}
                            </h3>
                            <p className="break-words text-[12px] text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
                              {submission.message ||
                                `Status ${submission.status} - ${formatDateTime(submission.submittedAt)}`}
                            </p>
                          </div>
                          <Badge variant={statusVariant(submission.status)}>
                            {submission.requestStatus || submission.status}
                          </Badge>
                        </div>
                      ))
                    ) : (
                      <EmptyOneState
                        icon={ExternalLink}
                        title="No public responses"
                        description="Responses appear here."
                      />
                    )}
                  </div>
                </section>
              ) : null}

              {SHOW_REFERRAL_SECTION ? (
                <section className="min-w-0 max-w-full space-y-2 px-1">
                  {sectionLabel("Refer someone else")}
                  <div className={cn(onePanelClassName, "p-3.5")}>
                    {(state?.receivedGrants ?? []).filter(
                      (grant) => grant.status === "active",
                    ).length ? (
                      state?.receivedGrants
                        .filter((grant) => grant.status === "active")
                        .map((grant) => (
                          <div
                            key={grant.id}
                            className="grid min-w-0 max-w-full gap-3 sm:grid-cols-[minmax(0,1fr)_auto]"
                          >
                            <Select
                              value={referralTargets[grant.id] || ""}
                              onValueChange={(value) =>
                                setReferralTargets((current) => ({
                                  ...current,
                                  [grant.id]: value,
                                }))
                              }
                            >
                              <SelectTrigger className="h-10 w-full rounded-[12px] border-black/[0.04] bg-white shadow-sm dark:border-white/[0.08] dark:bg-white/[0.07]">
                                <SelectValue placeholder="Select referred person" />
                              </SelectTrigger>
                              <SelectContent>
                                {recipients
                                  .filter(
                                    (recipient) =>
                                      recipient.userId !== grant.ownerUserId,
                                  )
                                  .map((recipient) => (
                                    <SelectItem
                                      key={recipient.userId}
                                      value={recipient.userId}
                                    >
                                      {recipientLabel(recipient)}
                                    </SelectItem>
                                  ))}
                              </SelectContent>
                            </Select>
                            <ActionButton
                              busy={busy}
                              busyKey="refer"
                              variant="outline"
                              onClick={() => void handleRefer(grant)}
                              disabled={!referralTargets[grant.id]}
                              className="w-full min-w-0 rounded-full border-black/[0.06] bg-white text-[#1c1c1e] hover:bg-[#f2f2f7] hover:text-[#1c1c1e] sm:w-auto dark:border-white/[0.08] dark:bg-white/10 dark:text-white dark:hover:bg-white/15 dark:hover:text-white"
                            >
                              Refer
                            </ActionButton>
                          </div>
                        ))
                    ) : (
                      <EmptyOneState
                        icon={UsersRound}
                        title="No active received grant"
                        description="You can refer only from an active share, and the owner still decides."
                      />
                    )}
                  </div>
                </section>
              ) : null}

              {requestedByMe.length ? (
                <section
                  ref={myRequestsSectionRef}
                  tabIndex={-1}
                  className={cn(
                    "min-w-0 max-w-full space-y-2 px-1 outline-none",
                    sectionFocusClassName("my_requests"),
                  )}
                >
                  {sectionLabel("My requests")}
                  <div className={oneScrollablePanelClassName}>
                    {requestedByMe.map((request) => (
                      <div
                        key={request.id}
                        className="flex min-w-0 max-w-full flex-col gap-3 overflow-hidden p-3.5 sm:flex-row sm:items-center"
                      >
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#f2f2f7] text-[#8e8e93] dark:bg-white/10 dark:text-white/55">
                          <Clock3 className="h-[18px] w-[18px]" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <h3 className="break-words text-[16px] font-medium text-[#1c1c1e] [overflow-wrap:anywhere] dark:text-white">
                            {requestOwnerLabel(request, recipients)}
                          </h3>
                          <p className="break-words text-[12px] text-[#8e8e93] [overflow-wrap:anywhere] dark:text-white/55">
                            Status {request.status} -{" "}
                            {formatDateTime(request.requestedAt)}
                          </p>
                        </div>
                        <Badge variant={statusVariant(request.status)}>
                          {request.status}
                        </Badge>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          </div>
        )}
      </AppPageContentRegion>
    </AppPageShell>
  );
}

/** Canonical Location hub and root-setup onboarding surface. */
export function OneLocationAgentPage(props: OneLocationAgentPageProps = {}) {
  return (
    <LocationTypographyProvider>
      <OneLocationAgentPageContent {...props} />
    </LocationTypographyProvider>
  );
}

const LocationChatSetupJourney = dynamic(() => import("@/components/location/setup/location-chat-setup-journey").then((module) => module.LocationChatSetupJourney));

function LocationChatIntro({ complete, cancel }: LocationChatSetupIntroProps) {
  return <OneLocationAgentPage mode="setup" onSetupComplete={complete} onSetupSkip={cancel} onSetupBack={cancel} />;
}

/** Keep the established Location hub as the customer-facing route. */
export default function OneLocationPage(props: OneLocationAgentPageProps = {}) {
  const handoffId = useSearchParams()?.get(LOCATION_CHAT_SETUP_PARAM);
  if (handoffId) return <LocationChatSetupJourney handoffId={handoffId} Intro={LocationChatIntro} />;
  return <OneLocationAgentPage {...props} />;
}
