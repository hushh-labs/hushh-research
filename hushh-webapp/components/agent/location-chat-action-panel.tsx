"use client";

import { Capacitor } from "@capacitor/core";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { stripPlusCodeSegment } from "@/lib/one-location/saved-location-address";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { LocationChatActionCard, type LocationChatActionModel } from "@/components/agent/location-chat-action/location-chat-action-card";
import { LocationChatE2eActions, isE2eLocationAction } from "@/components/agent/location-chat-action/location-chat-e2e-actions";
import { LocationChatSharePicker, type PrivateLocationSelection } from "@/components/agent/location-chat-action/location-chat-share-picker";
import { LocationChatPublicShare } from "@/components/agent/location-chat-action/location-chat-public-share";
import { LocationChatPublicLinks } from "@/components/agent/location-chat-action/location-chat-public-links";
import { captureChatLocation, captureChatPublicLinkLocation, chatLocationPermissionIssue, detectBlockedChatLocationPermission, enableChatDeviceLocation, formatChatLocationPermissionBlock, LocationChatPermissionRecovery, useAutoResumeOnLocationPermissionGrant, type ChatLocationPermissionIssue } from "@/components/agent/location-chat-action/location-chat-permission";
import { LocationChatSend } from "./location-chat-action/location-chat-send";
import {
  DualModeChoicePills,
  DualModeDurationPills,
  DualModeInlineActions,
  DualModeShareChooser,
  type DualModeShareStep,
} from "@/components/agent/location-chat-action/location-chat-dual-mode-controls";
import { Button } from "@/components/ui/button";
import {
  isLocationProposalDismissed,
  markLocationProposalDismissed,
  markLocationProposalSettled,
  readLocationProposalSettlement,
} from "@/lib/agent/location-chat-cache-store";
import {
  formatPersonDisplayCase,
  directoryMatchNote,
  directoryRequestTargets,
  resolveUnconnectedLocationPeople,
  directoryPersonLabel,
  uncheckedPeopleNote,
  sendChatConnectionRequest,
  type DirectoryPersonMatch,
} from "@/lib/agent/location-people-resolution";
import { buildInviteToOneShare } from "@/lib/connect/invite-to-one";
import { shareLink } from "@/lib/share/share-link";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { formatLocationDurationLabel } from "@/lib/one-location/duration-copy";
import {
  loadLocationChatDirectory,
  peekLocationChatDirectory,
  warmLocationChatCache,
} from "@/lib/agent/location-chat-cache";
import { MapRendererAccess } from "@/components/one-location/map-renderer-access";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import { flushLocationStops, hasQueuedLocationStop, locationStopQueueRevision, queueLocationStop, subscribeLocationStopQueue } from "@/lib/location/pending-stops";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import { coarsenPoint, type LocationPublishPrecision } from "@/lib/location/coarsen";
import { getLocationAccountSettings, LocationAccountSettingsResource, resumeLocationUpdates, updateLocationAccountSettings } from "@/lib/location/account-settings";
import { LOCATION_SHARING_CONSENT_VERSION } from "@/lib/location/setup-progress";
import { dispatchLocationGeofencesChanged } from "@/lib/location/geofence-monitor";
import { decryptLocationEnvelope, encryptLocationForRecipient } from "@/lib/one-location/encryption";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import { liveFreshness } from "@/lib/one-location/freshness";
import { isFixedLocationGrant } from "@/lib/one-location/notifications";
import { readOneLocationControlState, updateOneLocationControlState } from "@/lib/one-location/location-control-state";
import { LocationBus } from "@/lib/one-location/location-bus";
import { readLocationWorkspaceMemory, writeLocationWorkspaceMemory } from "@/lib/one-location/location-workspace-memory";
import { GOOGLE_MAPS_RENDERER_CONSENT_VERSION } from "@/lib/one-location/map-renderer-consent";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationService } from "@/lib/one-location/service";
import { isShareableLocationCircle } from "@/lib/one-location/system-circles";
import { LOCATION_BLOCK_MESSAGE, locationBlockReason } from "@/lib/one-location/location-readiness";
import type { OneLocationEncryptedEnvelope, OneLocationState, PlainLocationPoint } from "@/lib/one-location/types";
import { publishOneLocationMapPreferences, useOneLocationMapPreferences } from "@/lib/one-location/use-one-location-map-preferences";
import {
  executeMainLocationPlan, expandMainLocationTarget, formatRequestStatusLabel, inspectMainLocationPlan, prepareMainLocationPlan, resolveMainLocationChoices,
  restoreMainLocationPlans, type MainLocationAction, type MainLocationChoice, type MainLocationPlan,
  type MainLocationContinuation, type MainLocationProposal, type MainLocationTarget,
} from "@/lib/agent/main-chat-location";
import { ApiError, apiErrorCode } from "@/lib/services/api-client";
import { settleMainLocationBatch } from "@/lib/agent/main-chat-location-batch";
import { exactDirectSharePlans, exactDirectShareTargets, formatLocationClockTime, literalShareProposal, locationAudienceNames, locationChoiceFromReply, locationConfirmActionLabel, locationDurationReply, locationPlanGroups, locationPlanSentence, locationReviewDecision, locationReviewText, locationTextPage, namesLocationAudience, nextLocationTextPage, parseQuickAudienceReply, parseShareAudienceModeReply, sameDirectShareRecipients, sameLocationAudienceName, stripUniqueMaskedPhone, type DirectLocationShare, type LocationAudienceName, type LocationConversationReply } from "@/lib/agent/main-chat-location-conversation";
import { locationApprovalTier } from "@/lib/agent/approval-policy";
import { AlwaysAllowToggle, AutoAllowedNote } from "@/components/agent/always-allow";
import { confirmAlwaysAllowed } from "@/lib/agent/confirmation-tap-policy";
import { locationYesNeedsTap } from "@/lib/agent/typed-confirmation";
import { isSmsTriggeredGrant } from "@/lib/one-location/notifications";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";

const LiveMap = dynamic(
  () => import("@/components/one-location/live-map").then((module) => module.LiveMap),
  {
    loading: () => (
      <div
        role="status"
        aria-label="Loading map preview"
        className="flex h-52 w-full items-center justify-center rounded-xl bg-muted/40 text-xs text-muted-foreground"
      >
        <div className="flex items-center gap-2 rounded-full border border-border/60 bg-background/85 px-3 py-1.5 shadow-xs">
          <span>Loading map</span>
        </div>
      </div>
    ),
  },
);
const LocationChatSafety = dynamic(() => import("@/components/agent/location-chat-action/location-chat-safety").then((module) => module.LocationChatSafety), {
  loading: () => <p role="status">Preparing Save My Soul</p>,
});
const LocationChatWorkspace = dynamic(() => import("@/components/agent/location-chat-action/location-chat-workspace").then((module) => module.LocationChatWorkspace), {
  loading: () => <p role="status">Opening Location</p>,
});
const LocationChatCheckIn = dynamic(() => import("@/components/agent/location-chat-action/location-chat-check-in").then((module) => module.LocationChatCheckIn), {
  loading: () => <p role="status">Opening check-in</p>,
});

const titles: Record<MainLocationAction, string> = {
  share_options: "Share your location", share_private: "Share privately", share_public: "Public location link",
  share_live: "Share live location", share_pin: "Location sharing", ask: "Ask for location",
  view: "View location", list_shares: "Location shares", list_requests: "Location requests",
  stop: "Stop sharing", set_duration: "Change end time", extend: "Add time",
  ask_extension: "Request extra time", approve: "Approve request", decline: "Decline request", withdraw_request: "Cancel location request",
  setup_location: "Set up Location", enable_location: "Turn on Location sharing", enable_device_location: "Enable device location",
  resume_updates: "Resume location updates", pause_updates: "Pause location updates",
  sos_review: "SMS", sos_stop: "Stop SMS alert", sos_test: "Test SMS alert", emergency_share: "SMS alert", sms_contacts: "Emergency contacts",
  manage_circles: "Location Circles", manage_places: "Saved places", manage_ratings: "Place ratings", manage_contacts: "Sync contacts", manage_settings: "Location settings", manage_links: "Public location links",
  enable_auto_approve: "Turn on automatic approval", disable_auto_approve: "Turn off automatic approval",
  check_in: "Check in nearby", nearby_check_in: "Check in nearby", checkout_nearby: "Check out",
  view_self: "Your current location",
  sharing_history: "Location sharing history", forget_location_history: "Forget location history",
  set_geofence: "Arrival rule", manage_geofences: "Arrival rules", block_location_peer: "Remove from Location",
  refer_location_share: "Refer location share", stop_viewing: "Stop viewing location", invite_to_one: "Invite to One",
};
const initialDurations = [15, 60, 480];
const editDurations = [15, 30, 60, 120, 480];
const isReadList = (action: MainLocationAction) => action === "list_shares" || action === "list_requests";
const isPublish = (action: MainLocationAction) => action === "share_live" || action === "share_pin";
const sharesPrivately = (action: MainLocationAction) => action === "share_live" || action === "share_private";
const needsTime = (action: MainLocationAction) =>
  action === "share_live" || action === "set_duration" || action === "extend" || action === "ask_extension";

class LocationReviewChanged extends Error {}

const URGENT_DISTRESS_RE = /\b(i['’]?m not safe|not safe|come get me|in danger|help me|need help|emergency|save my soul|save me)\b/i;

function isUrgentDistressText(value?: string | null): boolean {
  return Boolean(value && URGENT_DISTRESS_RE.test(value));
}

const STREET_OR_HOUSE_SEGMENT_RE =
  /^(?:[\d\s#./-]+|(?:(?:flat|apt|apartment|unit|floor|plot|house|h\.?\s*no\.?|qtr\.?\s*no\.?|block|tower|wing|shop|door|bldg|building|t\d+)\b.*)|(?:.*\b(?:rd|road|st|street|ln|lane|ave|avenue|pkwy|parkway|blvd|boulevard|dr|drive|ct|court|way|marg|gali|chowk)\b))$/i;

function compactChatAreaPreview(rawAddress: string): string {
  const cleaned = stripPlusCodeSegment(rawAddress)?.trim() || rawAddress.trim();
  const segments = cleaned
    .split(",")
    .map((part) => part.replace(/\b\d{5,6}\b/g, "").trim())
    .filter((part) => part.length > 0 && !/^(india|united states|usa|uk|united kingdom)$/i.test(part));
  if (segments.length <= 1) return cleaned;
  if (segments.length === 2) {
    const [first, second] = segments;
    return STREET_OR_HOUSE_SEGMENT_RE.test(first!) ? second! : `${first}, ${second}`;
  }
  if (segments.length >= 4) {
    const locality = segments[segments.length - 3]!;
    const city = segments[segments.length - 2]!;
    if (!STREET_OR_HOUSE_SEGMENT_RE.test(locality)) {
      return locality.toLowerCase() === city.toLowerCase() ? city : `${locality}, ${city}`;
    }
    return city;
  }
  const [first, second, third] = segments;
  if (STREET_OR_HOUSE_SEGMENT_RE.test(first!)) {
    return second!.toLowerCase() === third!.toLowerCase() ? second! : `${second}, ${third}`;
  }
  return first!.toLowerCase() === second!.toLowerCase() ? first! : `${first}, ${second}`;
}

const previewAddressByCoordKey = new Map<string, string>();
function previewCoordKey(lat: number, lng: number): string {
  return `${lat.toFixed(4)},${lng.toFixed(4)}`;
}

type CancelledActiveShareSummary = {
  grantId: string;
  label: string;
  expiresAt: string | null;
  untilStopped?: boolean;
  isReplacement?: boolean;
};

function formatCancelledActiveSharesMessage(
  shares: readonly CancelledActiveShareSummary[],
): string {
  if (!shares.length) return "Cancelled.";
  const isReplacement = shares.some((item) => item.isReplacement);
  if (shares.length === 1) {
    const only = shares[0]!;
    const timing = only.untilStopped
      ? "until you stop"
      : only.expiresAt
        ? `until ${formatLocationClockTime(only.expiresAt)}`
        : "right now";
    return isReplacement
      ? `Cancelled the new share. Your earlier live location share with ${only.label} is still active ${timing}. Tap Stop sharing below or say “Stop sharing with ${only.label}” to end it.`
      : `Cancelled. Your active live location share with ${only.label} is still running ${timing}. Tap Stop sharing below or say “Stop sharing with ${only.label}” to end it.`;
  }
  const names = shares.slice(0, 3).map((item) => item.label).join(", ");
  const extra = shares.length > 3 ? ` and ${shares.length - 3} more` : "";
  return isReplacement
    ? `Cancelled the new share. Your earlier live location shares with ${names}${extra} are still active. Tap Stop all shares below or say “Stop all location sharing” to end them.`
    : `Cancelled. Your active live location shares with ${names}${extra} are still running. Tap Stop all shares below or say “Stop all location sharing” to end them.`;
}

function errorMessage(error: unknown) {
  if (chatLocationPermissionIssue(error) === "denied") return "Location permission was denied.";
  if (!isNetworkOnline()) return "You’re offline. Reconnect and try again.";
  if (error instanceof Error && /^(?:failed to fetch|load failed|network(?:error| request failed))\b/i.test(error.message)) {
    return "I couldn’t confirm delivery. Check your connection and try again.";
  }
  if (error instanceof ApiError && error.status >= 500) return "Location is unavailable right now. Try again.";
  return error instanceof Error ? error.message : "Couldn’t complete this Location action. Try again.";
}

async function capturePoint(
  token: string,
  forSharing = false,
  requestedPrecision?: LocationPublishPrecision | null,
  forPublicLink = false,
): Promise<PlainLocationPoint> {
  const [{ point: position, reducedAccuracy }, settings] = await Promise.all([
    forPublicLink
      ? captureChatPublicLinkLocation()
      : captureChatLocation({ allowCachedFallback: !forSharing }),
    getLocationAccountSettings(token),
  ]);
  const settingsOwnerId = settings.user_id;
  if (
    settingsOwnerId &&
    settings.sharing_consent_accepted_at &&
    settings.os_permission_reported !== "granted" &&
    typeof updateLocationAccountSettings === "function"
  ) {
    void Promise.resolve(
      updateLocationAccountSettings(token, { osPermissionReported: "granted" }),
    )
      .then((outcome) => {
        if (outcome?.settings) LocationAccountSettingsResource.write(settingsOwnerId, outcome.settings);
      })
      .catch(() => undefined);
  }
  if (forSharing && settings.sharing_state !== "on") throw new Error("Location sharing is off in your account.");
  if (!Number.isFinite(position.latitude) || Math.abs(position.latitude) > 90 ||
      !Number.isFinite(position.longitude) || Math.abs(position.longitude) > 180) {
    throw new Error("Couldn’t get a current position. Try again.");
  }
  const effectivePrecision: LocationPublishPrecision = requestedPrecision
    ? requestedPrecision
    : settings.precision === "approximate" || reducedAccuracy || (position.accuracyM ?? 0) >= 1000
      ? "approximate"
      : "precise";
  const resolvedPoint = coarsenPoint(position, effectivePrecision);
  if (settingsOwnerId) {
    const workspace = readLocationWorkspaceMemory(settingsOwnerId);
    writeLocationWorkspaceMemory(settingsOwnerId, {
      ...workspace,
      myLocationPoint: resolvedPoint,
    });
  }
  return resolvedPoint;
}

function freshLocation(capturedAt: string) {
  return Math.abs(Date.now() - Date.parse(capturedAt)) <= 55_000;
}

async function publicationPosture(ownerId: string, token: string) {
  const [settings, permission] = await Promise.all([getLocationAccountSettings(token), OneLocationService.getPermissionState()]);
  if (settings.sharing_state !== "on") throw new Error("Location sharing is off in your account.");
  if (settings.is_paused || readOneLocationControlState(ownerId).paused) throw new Error("Location updates are paused on this device.");
  const blocked = locationBlockReason(permission);
  if (blocked) throw new Error(LOCATION_BLOCK_MESSAGE[blocked]);
  return { permission: permission.state, approximate: settings.precision === "approximate" || permission.precise === false };
}

function InlineLocationMap({ point, token, ownerId, label }: {
  point: PlainLocationPoint; token: string; ownerId: string; label: string;
}) {
  const { preferences, loading } = useOneLocationMapPreferences({ userId: ownerId, vaultOwnerToken: token });
  const [accessError, setAccessError] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const allowed = preferences?.rendererConsentVersion === GOOGLE_MAPS_RENDERER_CONSENT_VERSION;
  if (allowed) return <LiveMap point={point} displayName={label} className="h-52 overflow-hidden rounded-xl" />;
  return <div className={`${ONE_CHAT_MUSE_CARD_CLASSNAME} space-y-2 p-3.5 text-sm`}>
    <p>{point.precision === "approximate" ? "Approximate position" : "Position"} · {point.latitude.toFixed(point.precision === "approximate" ? 2 : 5)}, {point.longitude.toFixed(point.precision === "approximate" ? 2 : 5)}</p>
    {!loading && !accepting ? <MapRendererAccess inline onAccept={() => { void (async () => {
      setAccepting(true);
      setAccessError(false);
      try {
        const next = await OneLocationService.updateMapPreferences({
          vaultOwnerToken: token, rendererConsentVersion: GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
        });
        publishOneLocationMapPreferences(ownerId, next);
      } catch { setAccessError(true); }
      finally { setAccepting(false); }
    })(); }} /> : null}
    {accessError ? <p role="status">Couldn’t open the map. Try again.</p> : null}
  </div>;
}

function snapshotFor(state: OneLocationState | null, plan: MainLocationPlan) {
  const requestId = plan.receipt?.requestId ?? plan.requestId;
  const request = state?.requests.find((row) => row.id === requestId);
  const id = request?.approvedGrantId ?? plan.receipt?.grantId ?? plan.grantId;
  const grant = id ? [...(state?.ownerGrants ?? []), ...(state?.receivedGrants ?? [])].find((row) => row.id === id) : undefined;
  return { request, grant, id };
}

type ExactShareReview = { share: DirectLocationShare; targets: MainLocationTarget[]; expanded: MainLocationTarget[] };

type PanelProps = {
  sendHost?: HTMLElement | null;
  proposal: MainLocationProposal;
  companionProposals?: MainLocationProposal[];
  ownerId: string | null;
  token: string | null;
  vaultKey?: string | null;
  onUnlock: () => void;
  allowReview: boolean;
  paused?: boolean;
  onReviewFinished?: (
    proposalId: string,
    finished: boolean,
    outcome?: "settled" | "cancelled" | "completed-all",
    consumedIds?: readonly string[],
    remainingProposals?: readonly MainLocationProposal[],
  ) => void;
  onContinuationChange?: (proposalId: string, context: MainLocationContinuation | null) => void;
  claimDirectShare?: (proposal: MainLocationProposal) => DirectLocationShare | null;
  onFirstUse?: (proposal: MainLocationProposal) => Promise<boolean>;
  onOpenLocation?: () => void;
  onNearbyReady?: (proposal: MainLocationProposal) => void;
  afterSetup?: boolean;
  isFreshProposal?: boolean;
  onConversationReply?: (proposalId: string, handler: LocationConversationReply | null) => void;
  onConversationText?: (proposalId: string, text: string) => void;
  persistedSettlement?: { title?: string; status: string } | null;
};

const locationShortcuts = [
  ["Share", "share_options"], ["Request", "ask"], ["Circles", "manage_circles"], ["Places", "manage_places"],
] as const satisfies readonly (readonly [string, MainLocationAction])[];

export function LocationChatActionPanel(props: PanelProps) {
  if (!props.proposal.showShortcuts) return <LocationReviewPanel {...props} />;
  if (!props.allowReview || props.paused || props.persistedSettlement || !props.ownerId) return null;
  return <LocationCapabilityMenu key={JSON.stringify([props.ownerId, props.proposal.id])} {...props} />;
}

function LocationCapabilityMenu(props: PanelProps) {
  const [choice, setChoice] = useState<MainLocationProposal | null>(null);
  if (choice) return <LocationReviewPanel {...props} proposal={choice} isFreshProposal companionProposals={undefined} />;
  return (
    <section aria-label="Location shortcuts" className="space-y-2 text-sm">
      <p>Share your location, request someone’s location, manage Circles or save places.</p>
      <div className="flex flex-wrap gap-2">
        {locationShortcuts.map(([label, action]) => (
          <Button key={action} type="button" variant="outline" onClick={() => {
            setChoice({ id: props.proposal.id, action, conversation: props.proposal.conversation });
          }}>{label}</Button>
        ))}
      </div>
    </section>
  );
}

function LocationReviewPanel(props: PanelProps) {
  const { onConversationText, onConversationReply, onReviewFinished, ownerId, token, proposal } = props;
  const publish = useCallback((text: string) => onConversationText?.(proposal.id, text), [onConversationText, proposal.id]);
  const register = useCallback((handler: LocationConversationReply | null) => onConversationReply?.(proposal.id, handler), [onConversationReply, proposal.id]);
  const reportSafetyFinished = useCallback((finished: boolean) => onReviewFinished?.(proposal.id, finished),
    [onReviewFinished, proposal.id]);
  const childConversation = onConversationText && props.allowReview && !props.paused ? { onConversationText: publish, onConversationReply: register } : {};
  const node = useRef<HTMLDivElement>(null);
  const [activated, setActivated] = useState(props.allowReview);
  const [nearViewport, setNearViewport] = useState(props.allowReview);
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") { setActivated(true); setNearViewport(true); return; }
    if (props.allowReview) setActivated(true);
    if (!node.current) return;
    const observer = new IntersectionObserver((entries) => {
      const near = entries.some((entry) => entry.isIntersecting);
      setNearViewport(near);
      if (near) setActivated(true);
    }, { rootMargin: "120px" });
    observer.observe(node.current);
    return () => observer.disconnect();
  }, [props.allowReview]);
  const action = props.proposal.action;
  const firstUse = props.allowReview && props.onFirstUse && [
    "share_private", "share_live", "share_public", "setup_location", "enable_location", "enable_device_location",
    "check_in", "nearby_check_in", "sos_review", "resume_updates",
  ].includes(action) ? props.onFirstUse : undefined;
  const [checkedSetup, setCheckedSetup] = useState<{ proposalId: string; settings: Awaited<ReturnType<typeof getLocationAccountSettings>>; observedAt: number } | null>(() => {
    if (
      firstUse &&
      !props.paused &&
      token &&
      ownerId &&
      typeof LocationAccountSettingsResource.peek === "function"
    ) {
      const peeked = LocationAccountSettingsResource.peek(ownerId);
      if (
        peeked?.settings &&
        (peeked.settings.sharing_state === "on" || peeked.settings.sharing_consent_accepted_at)
      ) {
        return { proposalId: proposal.id, settings: peeked.settings, observedAt: Date.now() };
      }
    }
    return null;
  });
  const [setupRequiredProposalId, setSetupRequiredProposalId] = useState<string | null>(null);
  const [dismissedSetupProposalId, setDismissedSetupProposalId] = useState<string | null>(() =>
    ownerId && isLocationProposalDismissed(ownerId, proposal.id) ? proposal.id : null,
  );
  const [followUpSmsAlert, setFollowUpSmsAlert] = useState<{ proposalId: string; note?: string } | null>(null);
  const [setupOpening, setSetupOpening] = useState(false);
  const [setupError, setSetupError] = useState("");
  useEffect(() => {
    if (!firstUse || props.paused || !token || !ownerId) return;
    let active = true;
    const peeked =
      typeof LocationAccountSettingsResource.peek === "function"
        ? LocationAccountSettingsResource.peek(ownerId)
        : null;
    if (
      peeked?.settings &&
      (peeked.settings.sharing_state === "on" || peeked.settings.sharing_consent_accepted_at)
    ) {
      setSetupRequiredProposalId((current) => (current === proposal.id ? null : current));
      setCheckedSetup((current) =>
        current?.proposalId === proposal.id
          ? current
          : { proposalId: proposal.id, settings: peeked.settings!, observedAt: Date.now() },
      );
    }
    void getLocationAccountSettings(token).then(settings => {
      if (!active) return;
      if (settings.sharing_state !== "on" && !settings.sharing_consent_accepted_at) {
        const control = readOneLocationControlState(ownerId);
        // F31: If Location is already active on this device (e.g., enabled in /one/location
        // self-preview while account settings remained "unset"), treat setup as satisfied
        // and sync account settings quietly in the background.
        if (settings.sharing_state === "unset" && !control.paused && control.selfPreviewEnabled) {
          const syncedSettings = {
            ...settings,
            sharing_state: "on" as const,
            sharing_enabled: true,
            sharing_consent_version: LOCATION_SHARING_CONSENT_VERSION,
            sharing_consent_accepted_at: settings.sharing_consent_accepted_at ?? new Date().toISOString(),
          };
          void Promise.resolve(
            updateLocationAccountSettings(token, {
              sharingState: "on",
              consentVersion: LOCATION_SHARING_CONSENT_VERSION,
            }),
          )
            .then((outcome) => {
              if (outcome?.settings) LocationAccountSettingsResource.write(ownerId, outcome.settings);
            })
            .catch(() => undefined);
          setSetupRequiredProposalId((current) => (current === proposal.id ? null : current));
          setCheckedSetup({ proposalId: proposal.id, settings: syncedSettings, observedAt: Date.now() });
          return;
        }
        // Chat-first: stage setup behind an explicit tap button instead of
        // auto-navigating the owner out of Chat on mount.
        setSetupRequiredProposalId(proposal.id);
        return;
      }
      setSetupRequiredProposalId((current) => (current === proposal.id ? null : current));
      setCheckedSetup({ proposalId: proposal.id, settings, observedAt: Date.now() });
    }).catch(() => { if (active) setSetupError("I couldn’t check your Location setup. Please send your request again."); });
    return () => { active = false; };
  }, [firstUse, props.paused, proposal.id, ownerId, token]);
  useEffect(() => {
    if (setupError) {
      onConversationText?.(proposal.id, setupError);
    } else if (
      firstUse &&
      token &&
      setupRequiredProposalId === proposal.id &&
      dismissedSetupProposalId !== proposal.id
    ) {
      onConversationText?.(proposal.id, "Set up Location before running this action.");
    }
  }, [dismissedSetupProposalId, firstUse, onConversationText, proposal.id, setupError, setupRequiredProposalId, token]);
  useEffect(() => {
    if (!props.allowReview || props.paused || !activated) return;
    const el = node.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    const frame = window.requestAnimationFrame(() => {
      try {
        el.scrollIntoView({ block: "nearest", behavior: "auto" });
      } catch {
        // Ignore non-browser environments.
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activated, props.allowReview, props.paused, proposal.id]);
  const restoredCheckInSettlement =
    !props.allowReview &&
    ["nearby_check_in", "check_in", "checkout_nearby"].includes(action)
      ? (readLocationProposalSettlement(ownerId, proposal.id) ?? props.persistedSettlement ?? null)
      : null;
  if (restoredCheckInSettlement) {
    return (
      <div ref={node} hidden={props.paused}>
        <LocationChatActionCard
          model={{
            phase: "result",
            title: restoredCheckInSettlement.title ?? titles[action],
            status: restoredCheckInSettlement.status,
          }}
        />
      </div>
    );
  }
  if (firstUse && props.token && setupRequiredProposalId === proposal.id) {
    if (dismissedSetupProposalId === proposal.id) return <div ref={node} hidden={props.paused} />;
    const canInlineEnableShare = [
      "share_options",
      "share_live",
      "share_private",
      "share_public",
      "check_in",
      "nearby_check_in",
    ].includes(action);
    return (
      <div ref={node} hidden={props.paused} className="scroll-mb-64 pb-24">
        <LocationChatActionCard
          model={{
            phase: "recovery",
            title: "Set up Location first",
            description: canInlineEnableShare
              ? "Location isn’t set up yet. Turn on Location sharing now to continue right here, or open full Location setup."
              : "Complete Location setup before running this action.",
            ...(setupError ? { error: setupError } : {}),
            actions: canInlineEnableShare
              ? [
                  { id: "quick_enable", label: "Turn on & continue", variant: "primary" },
                  { id: "setup", label: "Open Location setup" },
                  { id: "cancel", label: "Not now" },
                ]
              : [
                  { id: "setup", label: "Open Location setup", variant: "primary" },
                  { id: "cancel", label: "Not now" },
                ],
          }}
          busy={setupOpening}
          onRecover={(choice) => {
            if (choice === "cancel") {
              markLocationProposalDismissed(ownerId, proposal.id);
              setDismissedSetupProposalId(proposal.id);
              onConversationText?.(proposal.id, "Cancelled.");
              onReviewFinished?.(proposal.id, true);
              return;
            }
            if (choice === "quick_enable") {
              if (!ownerId || !token) return;
              setSetupError("");
              setSetupOpening(true);
              void (async () => {
                try {
                  await Promise.resolve(
                    bootstrapCurrentUserLocationRecipientKey({
                      userId: ownerId,
                      vaultOwnerToken: token,
                      vaultKey: props.vaultKey,
                    }),
                  ).catch(() => undefined);
                  const outcome = await updateLocationAccountSettings(token, {
                    sharingState: "on",
                    consentVersion: LOCATION_SHARING_CONSENT_VERSION,
                  });
                  const nextSettings = outcome?.settings;
                  if (!nextSettings || nextSettings.sharing_state !== "on") {
                    setSetupError("I couldn’t turn on Location sharing. Please try again.");
                    return;
                  }
                  LocationAccountSettingsResource.write(ownerId, nextSettings);
                  setSetupRequiredProposalId((current) => (current === proposal.id ? null : current));
                  setCheckedSetup({ proposalId: proposal.id, settings: nextSettings, observedAt: Date.now() });
                } catch {
                  setSetupError("I couldn’t turn on Location sharing. Please try again.");
                } finally {
                  setSetupOpening(false);
                }
              })();
              return;
            }
            setSetupError("");
            setSetupOpening(true);
            void firstUse(proposal)
              .then((opened) => {
                if (!opened) {
                  setSetupError("I couldn’t open Location setup. Please send your request again.");
                }
              })
              .catch(() => {
                setSetupError("I couldn’t open Location setup. Please send your request again.");
              })
              .finally(() => setSetupOpening(false));
          }}
        />
      </div>
    );
  }
  if (firstUse && props.token && checkedSetup?.proposalId !== proposal.id)
    return (
      <div ref={node} hidden={props.paused}>
        {setupError ? (
          !onConversationText ? <p role="status">{setupError}</p> : null
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Checking Location
          </p>
        )}
      </div>
    );
  const activeFollowUpSms = followUpSmsAlert?.proposalId === proposal.id ? followUpSmsAlert : null;
  const safety = action === "sos_review" || action === "sos_stop" || action === "sms_contacts";
  const e2e = isE2eLocationAction(proposal);
  return <div ref={node} hidden={props.paused} className="scroll-mb-64 pb-24">{activated ? activeFollowUpSms
    ? props.ownerId && props.token
      ? <LocationChatSafety key={`${props.ownerId}:followup:${proposal.id}`} action="sos_review" ownerId={props.ownerId} token={props.token} allowReview={props.allowReview} sendHost={props.sendHost} hidden={props.paused} initialNote={activeFollowUpSms.note} onFinished={reportSafetyFinished} {...childConversation} />
      : props.allowReview ? <UnlockLocationCard onUnlock={props.onUnlock} /> : null
    : e2e
    ? props.ownerId && props.token
      ? <LocationChatE2eActions proposal={proposal} ownerId={props.ownerId} token={props.token} vaultKey={props.vaultKey} allowReview={props.allowReview} onConversationText={onConversationText ? publish : undefined} onFinished={reportSafetyFinished} onStartSmsAlert={props.allowReview ? (note) => setFollowUpSmsAlert({ proposalId: proposal.id, note }) : undefined} />
      : props.allowReview ? <UnlockLocationCard onUnlock={props.onUnlock} /> : null
    : safety
      ? props.ownerId && props.token
        ? <LocationChatSafety key={props.ownerId} action={action} ownerId={props.ownerId} token={props.token} allowReview={props.allowReview} sendHost={props.sendHost} hidden={props.paused} initialNote={props.proposal.checkInMessage} onFinished={reportSafetyFinished} {...childConversation} />
        : props.allowReview ? <UnlockLocationCard onUnlock={props.onUnlock} /> : null
      : <LocationChatActionContent {...props} firstObservation={firstUse ? checkedSetup : null} nearViewport={nearViewport} childConversation={childConversation} /> : null}</div>;
}

function UnlockLocationCard({ onUnlock }: { onUnlock: () => void }) {
  return <LocationChatActionCard model={{
    phase: "recovery", title: "Unlock Location in this chat",
    description: "Unlock your vault to review the Location action.",
    actions: [{ id: "unlock", label: "Unlock vault", variant: "primary" }],
  }} onRecover={onUnlock} />;
}

const withdrawnLocationRequestIds = new Set<string>();
const withdrawnRequestListeners = new Set<() => void>();
let withdrawnRequestsVersion = 0;

function markLocationRequestWithdrawn(requestId: string): void {
  if (!requestId || withdrawnLocationRequestIds.has(requestId)) return;
  withdrawnLocationRequestIds.add(requestId);
  withdrawnRequestsVersion += 1;
  withdrawnRequestListeners.forEach((listener) => listener());
}

function subscribeWithdrawnLocationRequests(listener: () => void): () => void {
  withdrawnRequestListeners.add(listener);
  return () => {
    withdrawnRequestListeners.delete(listener);
  };
}

type CompanionAskAudience = { targets: MainLocationTarget[]; unmatched: string[] };

/**
 * People only the request names. The names it shares with the share follow the owner's
 * own pick instead. Null means a name still needs that pick, so it is never guessed.
 */
async function resolveRequestOnlyAudience(
  token: string,
  ownerId: string,
  share: MainLocationProposal,
  ask: MainLocationProposal,
  loadState: () => Promise<OneLocationState>,
): Promise<CompanionAskAudience | null> {
  const requestOnly = (names?: string[], circle = false) =>
    (names ?? []).filter((name) => !namesLocationAudience(share, { name, circle }));
  const people = requestOnly(ask.people);
  const circles = requestOnly(ask.circles, true);
  const audience: CompanionAskAudience = { targets: [], unmatched: [] };
  if (!people.length && !circles.length) return audience;
  const choices = await resolveMainLocationChoices({
    token,
    ownerId,
    proposal: { ...ask, action: "ask", people, circles },
    loadState,
  });
  for (const choice of choices) {
    const [only] = choice.targets;
    if (!only) {
      if (choice.label.trim()) audience.unmatched.push(choice.label.trim());
      continue;
    }
    if (choice.targets.length > 1 || choice.requiresSelection) return null;
    const members = await expandMainLocationTarget(token, ownerId, only);
    if (!members.length) return null;
    audience.targets.push(...members);
  }
  return audience;
}

function distinctRequestTargets(targets: MainLocationTarget[]): MainLocationTarget[] {
  const labels = targets.map((item) => item.label).filter(Boolean);
  const byPerson = new Map<string, MainLocationTarget>();
  for (const item of targets) {
    if (!item.personUserId || byPerson.has(item.personUserId)) continue;
    byPerson.set(item.personUserId, { ...item, label: stripUniqueMaskedPhone(item.label, labels) || item.label });
  }
  return [...byPerson.values()];
}

function LocationChatActionContent({ sendHost, paused, onReviewFinished, proposal, companionProposals, ownerId, token, vaultKey, onUnlock, allowReview, onContinuationChange, claimDirectShare, onOpenLocation, afterSetup, isFreshProposal, onConversationReply, onConversationText, nearViewport, childConversation, firstObservation }: PanelProps & {
  firstObservation: { settings: Awaited<ReturnType<typeof getLocationAccountSettings>>; observedAt: number } | null;
  nearViewport: boolean;
  childConversation: { onConversationText?: (text: string) => void; onConversationReply?: (handle: LocationConversationReply | null) => void };
}) {
  const conversational = Boolean(onConversationText);
  const reportChildFinished = useCallback(
    (finished: boolean) => {
      onReviewFinished?.(proposal.id, finished);
    },
    [onReviewFinished, proposal.id],
  );
  const initialPosture = useRef(firstObservation);
  function preparationSettings(currentToken: string) {
    const observed = initialPosture.current;
    initialPosture.current = null;
    const promise = observed && Date.now() - observed.observedAt < 5_000 ? Promise.resolve(observed.settings) : getLocationAccountSettings(currentToken);
    return promise.then((settings) => {
      if (alive.current && settings?.precision) setAccountPrecision(settings.precision);
      return settings;
    });
  }
  const now = useCoarseClock(15_000);
  useSyncExternalStore(subscribeLocationStopQueue, locationStopQueueRevision, () => 0);
  useSyncExternalStore(subscribeWithdrawnLocationRequests, () => withdrawnRequestsVersion, () => 0);
  const [intent, setIntent] = useState(proposal);
  const requestInSameReply = companionProposals?.find((item) => item.action === "ask");
  const requestedWithShare = sharesPrivately(intent.action) ? requestInSameReply : undefined;
  // One tap covers the request only once its people are known. Until then it keeps its own card.
  const [pairedRequestId, setPairedRequestId] = useState<string | null>(null);
  const companionAskProposal = requestedWithShare &&
    (pairedRequestId === requestedWithShare.id || !locationAudienceNames(requestedWithShare).length)
    ? requestedWithShare
    : undefined;
  const companionAskHasExplicitAudience = Boolean(
    companionAskProposal && locationAudienceNames(companionAskProposal).length,
  );
  const remainingCompanionsAfterAsk = (companionProposals ?? []).filter(
    (item) => item.id !== proposal.id && item.id !== companionAskProposal?.id,
  );
  const [companionAskSummary, setCompanionAskSummary] = useState<string | null>(null);
  const [companionAskTargets, setCompanionAskTargets] = useState<MainLocationTarget[]>([]);
  const [companionAskUnmatched, setCompanionAskUnmatched] = useState<string[]>([]);
  const requestOnlyAudience = useRef<Promise<CompanionAskAudience | null> | null>(null);
  /** The name in the share that each choice answers, in the same order as `choices`. */
  const choiceNames = useRef<LocationAudienceName[]>([]);
  const [independentAskIds, setIndependentAskIds] = useState<Set<string | undefined>>(new Set());
  const requestsWithShare = Boolean(companionAskProposal) && (!companionAskHasExplicitAudience || companionAskTargets.length > 0);
  const resolvedTierKeyRef = useRef<string | null>(null);
  const [tier2Matches, setTier2Matches] = useState<DirectoryPersonMatch[]>([]);
  const [tier3NotOnHussh, setTier3NotOnHussh] = useState<string[]>([]);
  const [uncheckedPeople, setUncheckedPeople] = useState<string[]>([]);
  const [sendingConnectId, setSendingConnectId] = useState<string | null>(null);
  const [sentConnectIds, setSentConnectIds] = useState<string[]>([]);
  const [chosenMatchIds, setChosenMatchIds] = useState<string[]>([]);
  const [copiedInviteNotice, setCopiedInviteNotice] = useState<string | null>(null);
  const [creatingSuggestedCircle, setCreatingSuggestedCircle] = useState(false);
  const [createdSuggestedCircleName, setCreatedSuggestedCircleName] = useState<string | null>(null);
  const autoStopExecutedRef = useRef(false);
  const [withdrawableRequests, setWithdrawableRequests] = useState<
    Array<{ requestId: string; label: string; expiresAt?: string | null }>
  >([]);
  const [withdrawingRequestId, setWithdrawingRequestId] = useState<string | null>(null);
  const [state, setState] = useState<OneLocationState | null>(null);
  const [choices, setChoices] = useState<MainLocationChoice[] | null>(null);
  const [unmatchedRecipients, setUnmatchedRecipients] = useState<string[]>([]);
  const [allMissingRecipients, setAllMissingRecipients] = useState<string[]>([]);
  // Names the share already reports as missing are not repeated for the request.
  const requestOnlyMissing = companionAskHasExplicitAudience ? companionAskUnmatched
    .filter((name) => !unmatchedRecipients.some((missing) => missing.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase()))
    .map(formatPersonDisplayCase) : [];
  const notRequested = requestOnlyMissing.length
    ? `Note: ${requestOnlyMissing.join(", ")} ${requestOnlyMissing.length === 1 ? "isn’t" : "aren’t"} in your connections yet,`
    : "";
  const [selected, setSelected] = useState<MainLocationTarget[]>([]);
  const [listPage, setListPage] = useState(0);
  const [membersPage, setMembersPage] = useState<number | null>(null);
  const [pickerDraft, setPickerDraft] = useState<PrivateLocationSelection | null>(null);
  const [plans, setPlans] = useState<MainLocationPlan[] | null>(null);
  const [settled, setSettled] = useState<MainLocationPlan[]>([]);
  const [retryRevision, setRetryRevision] = useState(0);
  const [stage, setStage] = useState<"loading" | "choose" | "terms" | "review" | "settled" | "cancelled" | "error" | "sharing-off" | "setup-offer" | "setup" | "device-paused" | "device-permission" | "share-menu" | "private-picker" | "public-share" | "workspace" | "links" | "check-in" | "self-location">(() => {
    if (!conversational && ownerId && isLocationProposalDismissed(ownerId, proposal.id)) {
      return "cancelled";
    }
    if (proposal.action === "view_self" && allowReview) {
      return "self-location";
    }
    return "loading";
  });
  const settledInitKeyRef = useRef<string | null>(null);
  const [error, setError] = useState<string>();
  const [permissionIssue, setPermissionIssue] = useState<ChatLocationPermissionIssue>(null);
  const [standaloneStatus, setStandaloneStatus] = useState<string>();
  useEffect(() => {
    if (!allowReview) return;
    if (stage === "cancelled") {
      onReviewFinished?.(proposal.id, true, "cancelled");
    } else if (stage === "settled") {
      if (ownerId) {
        markLocationProposalSettled(ownerId, proposal.id, {
          status: standaloneStatus || "Completed",
        });
      }
      if (companionAskProposal && remainingCompanionsAfterAsk.length > 0) {
        onReviewFinished?.(
          proposal.id,
          true,
          "settled",
          [companionAskProposal.id],
          remainingCompanionsAfterAsk,
        );
      } else {
        onReviewFinished?.(
          proposal.id,
          true,
          companionAskProposal ? "completed-all" : "settled",
        );
      }
    } else {
      onReviewFinished?.(proposal.id, false);
    }
  }, [allowReview, companionAskProposal, onReviewFinished, ownerId, proposal.id, remainingCompanionsAfterAsk, stage, standaloneStatus]);
  const [publicDraftHours, setPublicDraftHours] = useState<number>();
  const [staleReview, setStaleReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<PlainLocationPoint | null>(null);
  const [previewAddress, setPreviewAddress] = useState<string | null>(null);
  const [showExactReviewAddress, setShowExactReviewAddress] = useState(false);
  useEffect(() => {
    setShowExactReviewAddress(false);
  }, [proposal.id]);
  const [cancelledActiveShares, setCancelledActiveShares] = useState<CancelledActiveShareSummary[]>([]);
  const [stoppingCancelledShares, setStoppingCancelledShares] = useState(false);
  const [points, setPoints] = useState<Record<string, PlainLocationPoint>>({});
  const [failedLabels, setFailedLabels] = useState<string[]>([]);
  const [online, setOnline] = useState(true);
  const [replySeq, setReplySeq] = useState(0);
  const [dualShareStep, setDualShareStep] = useState<DualModeShareStep>("mode");
  const [locationPosture, setLocationPosture] = useState<"on" | "off" | "paused">(() => {
    const initial = firstObservation?.settings;
    if (initial?.sharing_state === "off") return "off";
    if (initial?.is_paused || (ownerId && readOneLocationControlState(ownerId).paused)) return "paused";
    return "on";
  });
  const [postureBusy, setPostureBusy] = useState(false);
  useEffect(() => {
    const observed =
      firstObservation?.settings ??
      (ownerId && typeof LocationAccountSettingsResource.peek === "function"
        ? LocationAccountSettingsResource.peek(ownerId)?.settings
        : null);
    if (observed?.sharing_state === "off") {
      setLocationPosture("off");
    } else if (observed?.is_paused || (ownerId && readOneLocationControlState(ownerId).paused)) {
      setLocationPosture("paused");
    } else if (observed?.sharing_state === "on") {
      setLocationPosture("on");
    }
  }, [firstObservation?.settings, ownerId]);
  const [viewDecryptError, setViewDecryptError] = useState<string>();
  const [accountPrecision, setAccountPrecision] = useState<"precise" | "approximate">("precise");
  const encryptedAttempts = useRef(new Map<string, OneLocationEncryptedEnvelope>());
  const viewKeyBootstrapped = useRef(false);
  const busyRef = useRef(false);
  const autoResumeCommitOnGrantRef = useRef(false);
  const exactReview = useRef<ExactShareReview | undefined>(undefined);
  const revision = useRef(0);
  const alive = useRef(false);
  const dismiss = () => {
    revision.current += 1;
    if (ownerId && !settled.length) {
      markLocationProposalDismissed(ownerId, proposal.id);
    }
    const stillActive: CancelledActiveShareSummary[] = [];
    if (!settled.length && ownerId && (isPublish(intent.action) || intent.action === "share_private" || intent.action === "share_options")) {
      const seenGrantIds = new Set<string>();
      const nowMs = Date.now();
      for (const plan of plans ?? []) {
        if (!plan.grantId || seenGrantIds.has(plan.grantId)) continue;
        if (plan.currentExpiresAt && Date.parse(plan.currentExpiresAt) <= nowMs) continue;
        seenGrantIds.add(plan.grantId);
        const rawLabel = plan.personDisplayLabel || "Recipient";
        stillActive.push({
          grantId: plan.grantId,
          label: stripUniqueMaskedPhone(rawLabel, [rawLabel]),
          expiresAt: plan.currentExpiresAt ?? null,
          untilStopped: !plan.currentExpiresAt,
          isReplacement: true,
        });
      }
      const knownGrants =
        state?.ownerGrants ??
        (typeof OneLocationStateResource.peek === "function"
          ? OneLocationStateResource.peek(ownerId)?.data?.ownerGrants
          : undefined) ??
        [];
      const grantLabelsPool = knownGrants.map((g) => g.recipientDisplayName || "").filter(Boolean);
      for (const grant of knownGrants) {
        if (
          grant.ownerUserId !== ownerId ||
          grant.status !== "active" ||
          !grant.id ||
          seenGrantIds.has(grant.id)
        ) {
          continue;
        }
        if (grant.expiresAt && Date.parse(grant.expiresAt) <= nowMs) continue;
        seenGrantIds.add(grant.id);
        const rawLabel = grant.recipientDisplayName || "Recipient";
        stillActive.push({
          grantId: grant.id,
          label: stripUniqueMaskedPhone(rawLabel, grantLabelsPool.length ? grantLabelsPool : [rawLabel]),
          expiresAt: grant.expiresAt ?? null,
          untilStopped: grant.durationMode === "until_stopped" || !grant.expiresAt,
        });
      }
    }
    setCancelledActiveShares(stillActive);
    setStoppingCancelledShares(false);
    autoResumeCommitOnGrantRef.current = false;
    setBusy(false);
    setError(undefined);
    setPermissionIssue(null);
    encryptedAttempts.current.clear();
    setStage(settled.length ? "settled" : "cancelled");
    setPreview(null);
    setPreviewAddress(null);
  };
  const stopCancelledActiveShares = () => {
    if (!token || !ownerId || !cancelledActiveShares.length || stoppingCancelledShares) return;
    setStoppingCancelledShares(true);
    setError(undefined);
    const targetsToStop = [...cancelledActiveShares];
    void (async () => {
      try {
        if (targetsToStop.length === 1) {
          await OneLocationService.revokeGrant({
            vaultOwnerToken: token,
            grantId: targetsToStop[0]!.grantId,
          });
        } else {
          await Promise.all(
            targetsToStop.map((item) =>
              OneLocationService.revokeGrant({
                vaultOwnerToken: token,
                grantId: item.grantId,
              }),
            ),
          );
        }
        if (!alive.current) return;
        const stoppedLabels = targetsToStop.map((item) => item.label);
        setCancelledActiveShares([]);
        setStandaloneStatus(
          stoppedLabels.length === 1
            ? `Stopped sharing your location with ${stoppedLabels[0]}.`
            : `Stopped sharing your location with ${stoppedLabels.join(", ")}.`,
        );
        setStage("settled");
        announce();
        refresh();
      } catch (caught) {
        if (!alive.current) return;
        setError(errorMessage(caught));
      } finally {
        if (alive.current) setStoppingCancelledShares(false);
      }
    })();
  };
  const completeWorkspace = () => {
    revision.current += 1;
    setBusy(false);
    setError(undefined);
    setPermissionIssue(null);
    setStandaloneStatus("Done.");
    setStage("settled");
    setPreview(null);
    setPreviewAddress(null);
  };
  const backToSharing = () => {
    setError(undefined);
    if (intent.action === "ask" || proposal.action === "share_public") { dismiss(); return; }
    setStage(proposal.action === "manage_links" ? "links" : "share-menu");
  };
  useBackLayer(ROUTES.HOME, allowReview && !paused && token && [
    "choose", "terms", "review", "setup-offer", "setup", "sharing-off", "device-paused", "device-permission",
    "share-menu", "private-picker", "public-share", "workspace", "links", "check-in", "self-location",
  ].includes(stage) ? 1 : 0, () => {
    if (busyRef.current) return true;
    if (stage === "private-picker" || stage === "public-share") backToSharing();
    else dismiss();
    return true;
  });
  const loadState = useCallback(async () => {
    if (!ownerId || !token) throw new Error("Unlock your vault to continue.");
    return OneLocationStateResource.load(ownerId, () => OneLocationService.getState(token));
  }, [ownerId, token]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; revision.current += 1; };
  }, []);

  useEffect(() => {
    const network = () => setOnline(isNetworkOnline());
    network();
    window.addEventListener("online", network);
    window.addEventListener("offline", network);
    return () => {
      window.removeEventListener("online", network);
      window.removeEventListener("offline", network);
    };
  }, []);

  const refresh = useCallback(() => {
    if (!token || !ownerId || !isNetworkOnline()) return;
    const request = revision.current;
    void loadState().then((next) => {
      if (alive.current && request === revision.current) setState(next);
    }).catch(() => undefined);
  }, [loadState, ownerId, token]);

  const tracksCurrentActivity = isReadList(intent.action) || settled.some((plan) => {
    const { grant, request, id } = snapshotFor(state, plan);
    return Boolean(request?.status === "pending" || (grant?.status === "active" &&
      (!grant.expiresAt || Date.parse(grant.expiresAt) > now)) || (!state && id));
  });

  useEffect(() => {
    if (!ownerId || !token || (stage !== "settled" && stage !== "choose")) return;
    const unsubscribe = subscribeToOneLocationStateChanges((event) => {
      if (event.userId === ownerId) refresh();
    });
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => { unsubscribe(); window.removeEventListener("online", refresh); window.removeEventListener("focus", refresh); };
  }, [ownerId, refresh, stage, token]);

  useEffect(() => {
    if (!nearViewport || !ownerId || !token || !tracksCurrentActivity) return;
    const refreshVisible = () => { if (document.visibilityState === "visible") refresh(); };
    const timer = window.setInterval(refreshVisible, 10_000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refreshVisible); };
  }, [nearViewport, ownerId, refresh, token, tracksCurrentActivity]);

  useEffect(() => {
    if (!token || !ownerId) return;
    const initRunKey = `${ownerId}:${proposal.id}:${proposal.action}:${retryRevision}:${allowReview ? "1" : "0"}:${conversational ? "1" : "0"}`;
    if (settledInitKeyRef.current === initRunKey) return;
    const version = ++revision.current;
    requestOnlyAudience.current = null;
    const markInitialized = () => {
      if (alive.current && version === revision.current) {
        settledInitKeyRef.current = initRunKey;
      }
    };
    if (!conversational && isLocationProposalDismissed(ownerId, proposal.id)) {
      setStage("cancelled");
      settledInitKeyRef.current = initRunKey;
      return;
    }
    setStage("loading");
    setSettled([]);
    setPlans(null);
    setListPage(0); setMembersPage(null);
    setState(null);
    setError(undefined);
    setStandaloneStatus(undefined);
    void (async () => {
      try {
        if (proposal.action === "view_self") { setStage(allowReview ? "self-location" : "cancelled"); markInitialized(); return; }
        if (["manage_circles", "manage_places", "manage_ratings", "manage_contacts", "manage_settings", "enable_auto_approve", "disable_auto_approve"].includes(proposal.action)) {
          setStage(allowReview ? "workspace" : "cancelled");
          markInitialized();
          return;
        }
        if (proposal.action === "manage_links") { setStage(allowReview ? "links" : "cancelled"); markInitialized(); return; }
        if (proposal.action === "checkout_nearby") {
          setStage(allowReview ? "check-in" : "cancelled");
          markInitialized();
          return;
        }
        if (proposal.action === "check_in" || proposal.action === "nearby_check_in") {
          if (!allowReview) { setStage("cancelled"); markInitialized(); return; }
          const settings = await preparationSettings(token).catch(() => null);
          if (!stillCurrent(version)) return;
          if (settings?.sharing_state === "off") { setStage("sharing-off"); markInitialized(); return; }
          if (settings?.is_paused || readOneLocationControlState(ownerId).paused) { setStage("device-paused"); markInitialized(); return; }
          setStage("check-in");
          markInitialized();
          return;
        }
        if (proposal.action === "setup_location" || proposal.action === "enable_location" ||
            proposal.action === "enable_device_location" || proposal.action === "resume_updates") {
          if (!allowReview) { setStage("cancelled"); markInitialized(); return; }
          if (proposal.action === "setup_location") {
            const settings = await preparationSettings(token);
            if (!stillCurrent(version)) return;
            if (settings.sharing_state !== "unset" || settings.sharing_consent_accepted_at) {
              setStandaloneStatus("Location setup is complete."); setStage("settled");
            } else { setStage("setup-offer"); }
            markInitialized();
            return;
          }
          if (proposal.action === "resume_updates" && conversational) { await reviewResumeState(version); markInitialized(); return; }
          if (proposal.action === "enable_device_location" && conversational) {
            setStage("device-permission");
            markInitialized();
            return;
          }
          const settings = await preparationSettings(token);
          if (!alive.current || version !== revision.current) return;
          if (proposal.action === "enable_device_location" && settings.sharing_consent_accepted_at) {
            setStage("device-permission");
          } else if (settings.sharing_state !== "on") {
            setStage(settings.sharing_state === "off" ? "sharing-off" : "setup-offer");
          } else if (conversational && proposal.action === "enable_location") {
            setStage("device-permission");
          } else if (settings.is_paused || readOneLocationControlState(ownerId).paused) {
            setStage("device-paused");
          } else {
            setStandaloneStatus(proposal.action === "resume_updates" ? "Location updates are already resumed." : "Location sharing is on.");
            setStage("settled");
          }
          markInitialized();
          return;
        }
        const needsPlanRestore = !isFreshProposal && ![
          "share_options", "share_private", "share_public", "list_shares", "list_requests", "share_pin",
        ].includes(proposal.action);
        const previous = needsPlanRestore ? await restoreMainLocationPlans(token, proposal.id) : [];
        if (!alive.current || version !== revision.current) return;
        const completed = previous.filter((plan) => plan.status === "executed");
        const pending = allowReview ? previous.filter((plan) => plan.action !== "share_pin" && plan.status === "pending" &&
          (!plan.expiresAt || Date.parse(plan.expiresAt) > Date.now())) : [];
        const next = pending[0];
        if (next && !afterSetup) {
          const resumable = pending.filter((plan) => plan.attemptId === next.attemptId && plan.action === next.action);
          const reviewed = resumable.map((plan) => ({
            label: plan.personDisplayLabel || "Recipient", personUserId: plan.personUserId ?? undefined,
            grantId: plan.grantId ?? undefined, requestId: plan.requestId ?? undefined, circleId: plan.circleId ?? undefined,
          }));
          await pairRequestWithShare(next.action, reviewed, version);
          if (!alive.current || version !== revision.current) return;
          setIntent({ ...proposal, action: next.action, durationHours: next.durationHours ?? undefined,
            durationMode: next.durationMode ?? undefined, attemptId: next.attemptId ?? undefined });
          setSelected(reviewed);
          setPlans(resumable);
          setSettled(completed);
          setStage("review");
          refresh();
          markInitialized();
          return;
        }
        if (completed.length) {
          setSettled(completed);
          setStage("settled");
          refresh();
          markInitialized();
          return;
        }
        if (!allowReview) { setStage("cancelled"); markInitialized(); return; }
        if (proposal.action === "share_pin") {
          setStandaloneStatus("Location sharing is live. To start a live share, tell me who to share with and for how long.");
          setStage("settled");
          markInitialized();
          return;
        }
        if (proposal.action === "share_options" && !conversational) { setStage("share-menu"); markInitialized(); return; }
        if (proposal.action === "share_public") { setStage("public-share"); markInitialized(); return; }
        if ((proposal.action === "share_private" && !conversational) ||
            ((proposal.action === "share_options" || proposal.action === "share_private" || isPublish(proposal.action) || proposal.action === "ask") && !proposal.people?.length && !proposal.circles?.length)) {
          setDualShareStep("mode");
          if (conversational) {
            warmLocationChatCache(ownerId, token);
          }
          setStage("private-picker");
          markInitialized();
          return;
        }
        const draft = conversational && (proposal.action === "share_private" || proposal.action === "share_options")
          ? { ...proposal, action: "share_live" as const } : proposal;
        const direct = !afterSetup && !previous.length && conversational && draft.action === "share_live" && claimDirectShare?.(proposal);
        // Look up people only the request names while the share's own lookup runs.
        if (requestInSameReply && sharesPrivately(draft.action)) void loadRequestOnlyAudience(requestInSameReply);
        // Kick off state prefetch in parallel for 'ask' so prepare() avoids a
        // second sequential round-trip when checking existing incoming shares.
        if (draft.action === "ask") {
          void loadState().catch(() => undefined);
        }
        const lookup = direct ? literalShareProposal(draft, direct) : draft;
        const available = await resolveMainLocationChoices({ token, ownerId, proposal: lookup, loadState });
        if (!alive.current || version !== revision.current) return;
        const canPartialContinue = ["share_live", "share_pin", "ask"].includes(draft.action) && available.length > 1;
        const matchedChoices = canPartialContinue ? available.filter((choice) => choice.targets.length > 0) : available;
        const missingChoices = canPartialContinue ? available.filter((choice) => choice.targets.length === 0) : [];
        const partialContinuation = canPartialContinue && matchedChoices.length > 0 && missingChoices.length > 0;
        const allMissing = canPartialContinue && matchedChoices.length === 0 && missingChoices.length > 0;
        const effectiveChoices = partialContinuation ? matchedChoices : available;
        const initialUnresolvedNames = partialContinuation
          ? missingChoices.map((choice) => choice.label)
          : allMissing
            ? missingChoices.map((choice) => choice.label)
            : effectiveChoices.length === 1 &&
                effectiveChoices[0]!.targets.length === 0 &&
                !effectiveChoices[0]!.emptyCircle &&
                !effectiveChoices[0]!.unavailableReason &&
                ["share_live", "share_pin", "share_private", "share_options", "ask"].includes(draft.action)
              ? [effectiveChoices[0]!.label]
              : [];
        const tierPreload = initialUnresolvedNames.length > 0
          ? await Promise.race([
              resolveUnconnectedLocationPeople(ownerId, initialUnresolvedNames).catch(() => null),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_500)),
            ])
          : null;
        if (!alive.current || version !== revision.current) return;
        if (tierPreload) {
          resolvedTierKeyRef.current = JSON.stringify(initialUnresolvedNames);
          setTier2Matches(tierPreload.onHussh);
          setTier3NotOnHussh(tierPreload.notOnHussh);
          setUncheckedPeople(tierPreload.unchecked);
        }
        setUnmatchedRecipients(partialContinuation ? missingChoices.map((choice) => choice.label) : []);
        setAllMissingRecipients(allMissing ? missingChoices.map((choice) => choice.label) : []);
        const lookedUp = locationAudienceNames(lookup);
        choiceNames.current = effectiveChoices.map((choice) => lookedUp[available.indexOf(choice)] ?? { name: choice.label, circle: false });
        setChoices(effectiveChoices);
        setSelected([]);
        setIntent(draft);
        if (draft.action === "stop" && draft.direction === "all" && !draft.people?.length && !draft.circles?.length) {
          const outgoing = effectiveChoices.flatMap(choice => choice.targets);
          if (!outgoing.length) {
            setStandaloneStatus("You have no active outgoing location shares.");
            setStage("settled");
          } else {
            setSelected(outgoing);
            await withPending(requestVersion => prepare(draft, outgoing, requestVersion));
          }
          markInitialized();
          return;
        }
        if (direct && direct.current()) {
          const exact = exactDirectShareTargets(direct, effectiveChoices);
          if (exact) {
            setSelected(exact);
            await withPending(requestVersion => prepare(draft, exact, requestVersion, false, direct));
            markInitialized();
            return;
          }
        }
        if (
          draft.action === "share_live" &&
          draft.shareMode === "task_bound" &&
          available.length > 0 &&
          available.every((choice) => choice.targets.length === 0)
        ) {
          // Non-connection task recipients (e.g. a pickup/delivery driver) seamlessly
          // get a task-bound temporary public link instead of a dead-end lookup failure.
          setIntent({ ...draft, action: "share_public" });
          setStage("public-share");
          markInitialized();
          return;
        }
        if (
          ["stop", "extend", "set_duration", "ask_extension", "approve", "decline"].includes(draft.action) &&
          effectiveChoices.length > 0 &&
          effectiveChoices.every((choice) => choice.targets.length === 0 && Boolean(choice.unavailableReason))
        ) {
          setStandaloneStatus(
            effectiveChoices
              .map((choice) => choice.unavailableReason?.trim())
              .filter(Boolean)
              .join(" "),
          );
          setStage("settled");
          markInitialized();
          return;
        }
        setStage(isReadList(proposal.action) ? "settled" : "choose");
        if (isReadList(proposal.action)) refresh();
        markInitialized();
      } catch (caught) {
        if (!alive.current || version !== revision.current) return;
        setStage("error");
        setError(errorMessage(caught));
        markInitialized();
      }
    })();
    return () => { revision.current += 1; };
  // refresh only restates canonical records; allowReview is checked when a fresh card opens.
  // Preparation consumes only a fresh, single-use composer authorization.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowReview, claimDirectShare, conversational, loadState, ownerId, proposal, refresh, retryRevision, token]);

  async function withPending(run: (version: number) => Promise<void>) {
    if (busyRef.current || !token || !ownerId) return;
    if (!online) {
      setError("You’re offline. Reconnect and try again.");
      setReplySeq((seq) => seq + 1);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    setPermissionIssue(null);
    const version = revision.current;
    try { await run(version); }
    catch (caught) {
      if (alive.current && version === revision.current) {
        const issue = chatLocationPermissionIssue(caught);
        setError(errorMessage(caught));
        setPermissionIssue(issue);
        if (issue === "denied" || issue === "services-off") {
          autoResumeCommitOnGrantRef.current = true;
        }
      }
    } finally {
      busyRef.current = false;
      if (alive.current && version === revision.current) setBusy(false);
    }
  }

  const stillCurrent = (version: number) => alive.current && version === revision.current;
  function announce() {
    if (ownerId) CacheSyncService.onOneLocationStateMutated(ownerId, ["workspace"]);
    dispatchFeedStateChanged("arrived");
    refresh();
  }

  async function continueAfterRecovery(version: number) {
    if (!stillCurrent(version) || !ownerId) return;
    switch (intent.action) {
      case "setup_location":
        setStandaloneStatus("Location setup is complete.");
        setStage("settled");
        return;
      case "enable_location":
      case "resume_updates":
        if (intent.action === "resume_updates" && conversational) { await reviewResumeState(version); return; }
        if (intent.action === "enable_location" && conversational) { await finishDeviceEnable(version); return; }
        if (readOneLocationControlState(ownerId).paused) { setStage("device-paused"); return; }
        setStandaloneStatus(intent.action === "resume_updates" ? "Location updates are resumed." : "Location sharing is on.");
        setStage("settled");
        return;
      case "enable_device_location":
        setStage("device-permission");
        return;
      case "check_in":
      case "nearby_check_in":
        setStage("check-in");
        return;
      default:
        await prepare(intent, selected, version, true);
    }
  }

  async function finishDeviceEnable(version: number) {
    if (!ownerId || !token || !stillCurrent(version)) return;
    await enableChatDeviceLocation(() => stillCurrent(version));
    if (!stillCurrent(version)) return;
    if (intent.action === "resume_updates") { await reviewResumeState(version, true); return; }
    const settings = await getLocationAccountSettings(token).catch(() => null);
    if (!stillCurrent(version)) return;
    if (intent.action === "enable_location" && (settings?.is_paused || readOneLocationControlState(ownerId).paused)) {
      setStage("device-paused");
      return;
    }
    setStandaloneStatus(intent.action === "enable_location" ? "Location is on for this device and your account." : "Device location permission is on.");
    setStage("settled");
  }

  async function reviewResumeState(version: number, deviceGranted = false) {
    if (!ownerId || !token || !stillCurrent(version)) return;
    const [settings, permission] = await Promise.all([
      getLocationAccountSettings(token), deviceGranted ? null : OneLocationService.getPermissionState().catch(() => null),
    ]);
    if (!stillCurrent(version)) return;
    if (settings.sharing_state !== "on") { setStage(settings.sharing_state === "off" ? "sharing-off" : "setup-offer"); return; }
    if (settings.is_paused || readOneLocationControlState(ownerId).paused) { setStage("device-paused"); return; }
    if (!deviceGranted && (permission?.state !== "granted" || locationBlockReason(permission))) { setStage("device-permission"); return; }
    setStandaloneStatus("Location updates are on for this device.");
    setStage("settled");
  }

  async function recoverConversation(version: number) {
    if (!ownerId || !token) return;
    if (stage === "device-permission") { await finishDeviceEnable(version); return; }
    if (stage === "setup-offer") { setStage("setup"); return; }
    if (stage === "device-paused") {
      await enableChatDeviceLocation(() => stillCurrent(version));
      if (!stillCurrent(version)) return;
      const settings = await getLocationAccountSettings(token);
      if (!stillCurrent(version)) return;
      if (settings.sharing_state !== "on") { setStage(settings.sharing_state === "off" ? "sharing-off" : "setup-offer"); return; }
      if (settings.is_paused) {
        const resumed = await resumeLocationUpdates(token);
        if (!stillCurrent(version)) return;
        LocationAccountSettingsResource.write(ownerId, resumed);
      }
      updateOneLocationControlState(ownerId, current => ({ ...current, paused: false }));
      announce();
      if (intent.action === "resume_updates") {
        setStandaloneStatus("Location updates are on for this device.");
        setStage("settled");
        return;
      }
      if (intent.action === "enable_location") {
        setStandaloneStatus("Location is on for this device and your account."); setStage("settled"); return;
      }
    } else {
      try {
        const outcome = await updateLocationAccountSettings(token, { sharingState: "on" });
        if (!stillCurrent(version)) return;
        LocationAccountSettingsResource.write(ownerId, outcome.settings);
        if (outcome.settings.sharing_state !== "on") throw new Error("Location sharing is still off.");
      } catch (caught) {
        if (!stillCurrent(version)) return;
        if (apiErrorCode(caught) !== "LOCATION_SHARING_CONSENT_REQUIRED") throw caught;
        setStage("setup"); return;
      }
    }
    await continueAfterRecovery(version);
  }

  async function prepare(next: MainLocationProposal, targets: MainLocationTarget[], version: number, setupReady = false, direct?: DirectLocationShare) {
    if (!token || !ownerId) return;
    if (next.action === "share_pin") throw new Error("Location sharing is live. Ask to start a live share.");
    const startsSharing = isPublish(next.action) || next.action === "share_public" || (next.action === "approve" &&
      targets.some((item) => !item.request?.isExtension && !item.request?.extendsGrantId));
    if (startsSharing && !setupReady) {
      const settings = await preparationSettings(token);
      if (!stillCurrent(version)) return;
      if (settings.sharing_state !== "on") {
        const control = readOneLocationControlState(ownerId);
        if (settings.sharing_state === "unset" && !settings.sharing_consent_accepted_at && !control.paused && control.selfPreviewEnabled) {
          void Promise.resolve(
            updateLocationAccountSettings(token, {
              sharingState: "on",
              consentVersion: LOCATION_SHARING_CONSENT_VERSION,
            }),
          )
            .then((outcome) => {
              if (outcome?.settings) LocationAccountSettingsResource.write(ownerId, outcome.settings);
            })
            .catch(() => undefined);
        } else {
          setIntent(next);
          setSelected(targets);
          setStage(settings.sharing_state === "off" ? "sharing-off" : "setup-offer");
          return;
        }
      }
    }
    if (next.action === "share_public") {
      setStage("public-share");
      return;
    }
    if (startsSharing && readOneLocationControlState(ownerId).paused) {
      setIntent(next);
      setSelected(targets);
      setStage("device-paused");
      return;
    }
    const expansion = await settleMainLocationBatch(targets, async (item) => {
      if (!stillCurrent(version)) throw new Error("The chat changed before this audience could be reviewed.");
      return expandMainLocationTarget(token, ownerId, item);
    });
    const expansionFailure = expansion.find((result) => result.status === "rejected");
    if (expansionFailure?.status === "rejected") throw expansionFailure.reason;
    const expanded = expansion.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    const circleAudience = targets.length > 0 && targets.every((item) => Boolean(item.circleId));
    const resetAudienceForRecovery = () => {
      if (!conversational) return;
      if (next.action === "share_live" || next.action === "share_private" || next.action === "share_options" || next.action === "ask") {
        setSelected([]);
        setDualShareStep(circleAudience ? "circles" : "mode");
        setStage("share-menu");
      }
    };
    // Follow the actual share expansion. A second Circle read could return different members.
    if (!stillCurrent(version)) return;
    if (requestInSameReply && sharesPrivately(next.action)) {
      await pairRequestWithShare(next.action, expanded, version, !direct && locationAudienceNames(next).length
        ? (name) => {
            const index = choiceNames.current.findIndex(item => sameLocationAudienceName(item, name));
            const group = expansion[index];
            return group?.status === "fulfilled" ? group.value : undefined;
          }
        : undefined);
      if (!stillCurrent(version)) return;
    }
    const distinct = [...new Map(expanded.map((item) => [
      item.grantId || item.requestId || item.personUserId, item,
    ])).values()];
    if (!distinct.length) {
      resetAudienceForRecovery();
      throw new Error(
        circleAudience
          ? "There’s nobody else eligible in this Circle yet. Choose another Circle or pick individual connections."
          : "There’s nobody eligible in this audience.",
      );
    }
    let workingTargets = distinct;
    if (next.action === "ask") {
      const snapshot = await loadState();
      if (!stillCurrent(version)) return;
      const incoming = distinct.flatMap((target) => snapshot.receivedGrants.flatMap((grant) =>
        grant.ownerUserId === target.personUserId && grant.status === "active" && !isFixedLocationGrant(grant) &&
        (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now())
          ? [{ ...target, grantId: grant.id, grant,
            detail: grant.expiresAt
              ? `Live until ${new Date(grant.expiresAt).toLocaleString()}` : "Live until stopped" }]
          : []));
      const existing = new Set(incoming.map((target) => target.personUserId));
      workingTargets = distinct.filter((target) => !existing.has(target.personUserId));
      const existingPendingRows = workingTargets.flatMap((target) => {
        const hit = (snapshot.requests ?? []).find(
          (row) =>
            row.requesterUserId === ownerId &&
            row.ownerUserId === target.personUserId &&
            row.status === "pending" &&
            (!row.expiresAt || Date.parse(row.expiresAt) > Date.now()),
        );
        return hit
          ? [{ requestId: hit.id, label: target.label, expiresAt: hit.expiresAt ?? null, personUserId: target.personUserId }]
          : [];
      });
      if (existingPendingRows.length) {
        const pendingUserIds = new Set(existingPendingRows.map((row) => row.personUserId));
        workingTargets = workingTargets.filter((target) => !pendingUserIds.has(target.personUserId));
        setWithdrawableRequests((prev) => [
          ...prev.filter((item) => !existingPendingRows.some((row) => row.requestId === item.requestId)),
          ...existingPendingRows.map(({ requestId, label, expiresAt }) => ({ requestId, label, expiresAt })),
        ]);
        if (!workingTargets.length && !incoming.length) {
          const summary = existingPendingRows
            .map((row) => {
              const exp = row.expiresAt
                ? ` (expires ${formatLocationClockTime(row.expiresAt)})`
                : "";
              const cleanLabel = stripUniqueMaskedPhone(row.label, [row.label]);
              return `You already have a pending location request to ${cleanLabel}${exp}.`;
            })
            .join(" ");
          setStandaloneStatus(
            `${summary} They’ll be notified to share when ready, or you can withdraw it below.`,
          );
          setStage("settled");
          refresh();
          return;
        }
      }
      if (incoming.length) {
        const view = { ...next, action: "view" as const, durationHours: undefined, durationMode: undefined };
        if (!workingTargets.length && incoming.length > 1) {
          setIntent(view);
          setSelected([]);
          setChoices([{ label: "Already sharing with you", targets: incoming, requiresSelection: true }]);
          setStage("choose");
          return;
        }
        const opened = await settleMainLocationBatch(incoming, async (target) => {
          if (!stillCurrent(version)) throw new Error("The chat changed before this share could be opened.");
          const plan = await prepareMainLocationPlan(token, view, target);
          if (!stillCurrent(version)) throw new Error("The chat changed before this share could be opened.");
          return executeMainLocationPlan(token, plan.planId);
        });
        if (!stillCurrent(version)) return;
        const records = opened.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
        setSettled((prior) => [...prior.filter((record) => !records.some((row) => row.planId === record.planId)), ...records]);
        const failed = opened.find((item) => item.status === "rejected");
        if (!workingTargets.length) {
          if (!records.length) throw failed?.reason ?? new Error("The existing share could not be opened.");
          setStage("settled");
          refresh();
          return;
        }
      }
      if (!next.durationHours && next.durationMode !== "until_stopped") {
        setSelected(workingTargets);
        setStage("terms");
        return;
      }
    }
    if (!stillCurrent(version)) return;
    const outcomes = await settleMainLocationBatch(workingTargets, async (item) => {
      if (!stillCurrent(version)) throw new Error("The chat changed before this audience could be reviewed.");
      return prepareMainLocationPlan(token, next, item);
    });
    if (!stillCurrent(version)) return;
    const prepared = outcomes.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    if (!prepared.length) {
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      const reason = failure?.reason;
      const errCode = apiErrorCode(reason);
      const isAudienceDenied =
        errCode === "LOCATION_RECIPIENT_NOT_CONNECTED" ||
        (reason instanceof ApiError && (reason.status === 403 || reason.status === 404));
      if (isAudienceDenied) {
        resetAudienceForRecovery();
        if (circleAudience) {
          throw new Error(
            "This Circle isn’t available for this location action. Choose another Circle or pick individual connections instead.",
          );
        }
      }
      throw reason ?? new Error("No Location actions could be prepared.");
    }
    setFailedLabels(outcomes.flatMap((result, index) => result.status === "rejected" ? [workingTargets[index]?.label ?? "Recipient"] : []));
    setIntent(next);
    if (next.action === "view") {
      const results = await settleMainLocationBatch(prepared, async (plan) => {
        if (!stillCurrent(version)) throw new Error("The chat changed before this share could be opened.");
        return executeMainLocationPlan(token, plan.planId);
      });
      if (!stillCurrent(version)) return;
      const opened = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      if (!opened.length) {
        const failure = results.find((result) => result.status === "rejected");
        throw failure?.reason ?? new Error("The shares could not be opened.");
      }
      setSettled((prior) => [...prior, ...opened]);
      setStage("settled");
      refresh();
      return;
    }
    setSelected(targets);
    setPlans(prepared);
    setStaleReview(false);
    setPreview(null);
    setPreviewAddress(null);
    exactReview.current = undefined;
    if (direct && (!direct.current() || !exactDirectSharePlans(direct, expanded, prepared))) {
      setStaleReview(true);
      setError("The audience or sharing terms changed. Tap Try again for a fresh review.");
    } else if (direct) {
      exactReview.current = { share: direct, targets, expanded };
    }
    setStage("review");
    const hasImmediatePublishPlan =
      isPublish(next.action) &&
      prepared.some((plan) => !plan.startsAt || !(Date.parse(plan.startsAt) > Date.now()));
    if (hasImmediatePublishPlan && typeof OneLocationService.getPermissionState === "function") {
      void OneLocationService.getPermissionState()
        .then((perm) => {
          if (!stillCurrent(version)) return;
          const blocked = detectBlockedChatLocationPermission(perm);
          if (blocked) setPermissionIssue(blocked);
        })
        .catch(() => undefined);
    }
    if (
      hasImmediatePublishPlan &&
      ownerId &&
      typeof OneLocationService.getRecentSosPosition === "function" &&
      typeof OneLocationService.reverseGeocode === "function"
    ) {
      const cachedPoint = OneLocationService.getRecentSosPosition(ownerId);
      if (cachedPoint) {
        void OneLocationService.reverseGeocode({
          vaultOwnerToken: token!,
          lat: cachedPoint.latitude,
          lng: cachedPoint.longitude,
        })
          .then((geo) => {
            if (!stillCurrent(version)) return;
            const addr = geo.formattedAddress?.trim() || geo.name?.trim() || null;
            if (addr) setPreviewAddress(addr);
          })
          .catch(() => undefined);
      }
    }
  }

  function loadRequestOnlyAudience(ask: MainLocationProposal): Promise<CompanionAskAudience | null> {
    if (!token || !ownerId) return Promise.resolve(null);
    return requestOnlyAudience.current ??=
      resolveRequestOnlyAudience(token, ownerId, proposal, ask, loadState).catch(() => null);
  }

  /**
   * The request goes to the people the owner picked for the share, never to an earlier
   * match for the same name. `pickFor` gives the pick for one name. Without it the picks
   * stand for the whole share. A request that cannot be paired this way keeps its own card.
   */
  async function pairRequestWithShare(
    action: MainLocationAction,
    picks: MainLocationTarget[],
    version: number,
    pickFor?: (name: LocationAudienceName) => MainLocationTarget[] | undefined,
  ) {
    const ask = requestInSameReply;
    const requested = ask ? locationAudienceNames(ask) : [];
    if (!ask || !sharesPrivately(action) || !requested.length || !token || !ownerId) return;
    setPairedRequestId(null);
    const shared = requested.filter((name) => namesLocationAudience(proposal, name));
    const wholeShare = locationAudienceNames(proposal).every((name) => namesLocationAudience(ask, name));
    if (shared.length && !pickFor && !wholeShare) return;
    if (pickFor && shared.some(name => choiceNames.current.filter(item => sameLocationAudienceName(item, name)).length > 1)) return;
    const followed = !shared.length ? [] : pickFor ? shared.flatMap((name) => pickFor(name) ?? []) : picks;
    const requestOnly = await loadRequestOnlyAudience(ask);
    if (!stillCurrent(version) || !requestOnly) return;
    setIndependentAskIds(new Set(requestOnly.targets.map(target => target.personUserId)));
    setCompanionAskTargets(distinctRequestTargets([...followed, ...requestOnly.targets]));
    setCompanionAskUnmatched([...requestOnly.unmatched, ...(pickFor ? shared.filter(name => !pickFor(name)).map(item => item.name) : [])]);
    setPairedRequestId(ask.id);
  }

  async function start(next: MainLocationProposal, targets: MainLocationTarget[], version: number) {
    setIntent(next);
    setSelected(targets);
    setFailedLabels([]);
    if (
      next.action !== "ask" &&
      needsTime(next.action) &&
      !next.durationHours &&
      next.durationMode !== "until_stopped" &&
      next.shareMode !== "static_pin" &&
      !next.endsAt
    ) {
      setStage("terms");
    } else {
      await prepare(next, targets, version);
    }
  }

  const chooseIndex = selected.length;
  const currentChoice = choices?.[chooseIndex];
  const chosenOrSingle = currentChoice?.targets.length === 1 && !currentChoice.requiresSelection
      ? currentChoice.targets[0] : null;

  function selectChoice(target: MainLocationTarget) {
    if (!choices) return;
    setListPage(0);
    const next = [...selected, target];
    if (next.length < choices.length) setSelected(next);
    else void withPending((version) => start(intent, next, version));
  }

  useEffect(() => {
    if (!allowReview || stage !== "choose" || !chosenOrSingle || !choices?.length) return;
    const next = [...selected, chosenOrSingle];
    if (next.length < choices.length) { setSelected(next); return; }
    void withPending((version) => start(intent, next, version));
    // Only auto-advance exact server-resolved single matches, once per choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, chosenOrSingle, choices, chooseIndex, allowReview]);

  async function commit(version: number, reviewed = plans, direct = exactReview.current) {
    if (!reviewed || !token || !ownerId) return;
    const current = () => stillCurrent(version) && document.visibilityState !== "hidden" && (!direct || direct.share.current());
    const pending = reviewed.filter((plan) => plan.status === "pending");
    if (!pending.length) { setStage("settled"); return; }
    if (pending.some(plan => plan.action === "share_pin")) throw new Error("Location sharing is live. Ask to start a live share.");
    if (!current()) return;
    const prepared = new Map<string, OneLocationEncryptedEnvelope>();
    const measuredEnvelopes = new WeakSet<OneLocationEncryptedEnvelope>();
    let measurement: Promise<PlainLocationPoint> | undefined;
    let checking: ReturnType<typeof publicationPosture> | undefined;
    const posture = () => checking ??= publicationPosture(ownerId, token).finally(() => { checking = undefined; });
    async function envelopeFor(plan: MainLocationPlan, cached?: OneLocationEncryptedEnvelope) {
      const state = await posture();
      if (!current()) throw new Error("The chat changed before this action could be sent.");
      if (!plan.recipientKey) throw new Error("The recipient’s secure location key is unavailable.");
      if (cached && state.permission === "denied") throw new Error("Location permission was denied.");
      const requestedPrecision = (plan.precision ?? intent.precision ?? null) as LocationPublishPrecision | null;
      const targetPrecision: LocationPublishPrecision = requestedPrecision
        ? requestedPrecision
        : state.approximate ? "approximate" : "precise";
      if (cached && state.permission === "granted" && freshLocation(cached.capturedAt) &&
          cached.recipientKeyId === plan.recipientKey.keyId &&
          (cached.metadata?.precision === targetPrecision || (!requestedPrecision && (!state.approximate || cached.metadata?.precision === "approximate")))) return cached;
      // WebKit can report 'prompt' even immediately after a successful fix.
      // Only a live measurement in this confirmation can prove that permission.
      const validPreview = !cached && state.permission === "granted" && preview && freshLocation(preview.capturedAt) &&
        (preview.precision === targetPrecision || (!requestedPrecision && (!state.approximate || preview.precision === "approximate")));
      const measured = validPreview ? preview : await (measurement ??= capturePoint(token!, true, targetPrecision));
      const point = coarsenPoint(measured, targetPrecision);
      if (!freshLocation(point.capturedAt)) throw new Error("The location measurement expired. Try again for a fresh position.");
      const encrypted = await encryptLocationForRecipient({
        point, recipientKeyId: plan.recipientKey.keyId, recipientPublicKeyJwk: plan.recipientKey.publicKeyJwk,
      });
      const envelope = { ...encrypted, metadata: { precision: point.precision ?? "precise" }, publicationContext: "foreground_map_visible" } as const;
      if (!validPreview) measuredEnvelopes.add(envelope);
      return envelope;
    }
    const isFutureScheduled = (plan: MainLocationPlan): boolean =>
      Boolean(plan.startsAt && Number.isFinite(Date.parse(plan.startsAt)) && Date.parse(plan.startsAt) > Date.now());
    if (direct) {
      // Prepare all encryption locally before the first grant can be created.
      const immediatePending = pending.filter((plan) => !isFutureScheduled(plan));
      const envelopes = await settleMainLocationBatch(immediatePending, async plan => prepared.set(plan.planId, await envelopeFor(plan)));
      const failure = envelopes.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      if (!current()) return;
      const [latestDirectory, membership, settings] = await Promise.all([
        resolveMainLocationChoices({ token, ownerId, loadState, proposal: literalShareProposal(proposal, direct.share) }),
        settleMainLocationBatch(direct.targets, target => expandMainLocationTarget(token, ownerId, target)),
        getLocationAccountSettings(token),
      ]);
      const fresh = membership.flatMap(result => result.status === "fulfilled" ? result.value : []);
      if (!current()) return;
      const latestTargets = exactDirectShareTargets(direct.share, latestDirectory);
      if (settings.sharing_state !== "on" || settings.is_paused || readOneLocationControlState(ownerId).paused ||
          pending.some((plan) => {
            const envelope = prepared.get(plan.planId);
            if (!envelope) return false;
            const expectedPrecision = plan.precision ?? (settings.precision === "approximate" ? "approximate" : "precise");
            return !freshLocation(envelope.capturedAt) || envelope.metadata?.precision !== expectedPrecision;
          }) ||
          !latestTargets || !sameDirectShareRecipients(direct.targets, latestTargets) ||
          membership.some(result => result.status === "rejected") || !sameDirectShareRecipients(direct.expanded, fresh) ||
          !exactDirectSharePlans(direct.share, fresh, pending)) {
        setStaleReview(true);
        setError("The audience or sharing terms changed. Tap Try again for a fresh review.");
        return;
      }
    } else {
      // Pre-capture GPS and encrypt all immediate publish envelopes BEFORE executing any
      // server grant so a location/GPS failure can never leave partial live shares active.
      const immediatePublish = pending.filter(
        (plan) => isPublish(plan.action) && !isFutureScheduled(plan) && !encryptedAttempts.current.has(plan.planId),
      );
      if (immediatePublish.length > 0) {
        const preEnvelopes = await settleMainLocationBatch(immediatePublish, async (plan) => {
          prepared.set(plan.planId, await envelopeFor(plan));
        });
        const preFailure = preEnvelopes.find((result) => result.status === "rejected");
        if (preFailure?.status === "rejected") throw preFailure.reason;
        if (!current()) return;
      }
    }
    // Subsequent retries reconcile only the unconfirmed plan receipts.
    exactReview.current = undefined;
    const results = await settleMainLocationBatch(pending, async (reviewedPlan) => {
      if (!current()) throw new Error("The chat changed before this action could be sent.");
      let plan = reviewedPlan;
      const cached = encryptedAttempts.current.get(plan.planId);
      if (cached) {
        // A lost POST response can conceal an already-committed grant.
        // Read its exact owner-scoped receipt before any permission or GPS work.
        const existing = await inspectMainLocationPlan(token, plan.planId);
        if (!current()) throw new Error("The chat changed before this action could be sent.");
        if (existing.planId !== plan.planId || existing.action !== plan.action || existing.personUserId !== plan.personUserId ||
            existing.circleId !== plan.circleId || existing.durationHours !== plan.durationHours || existing.durationMode !== plan.durationMode)
          throw new LocationReviewChanged("The reviewed Location terms changed. Tap Try again for a fresh review.");
        if (existing.status === "executed" && existing.receipt?.grantId) return existing;
        if (existing.status !== "pending" || !(Date.parse(existing.expiresAt ?? "") > Date.now()))
          throw new LocationReviewChanged("This Location review is no longer available. Tap Try again for a fresh review.");
        plan = existing;
      }
      let envelope: OneLocationEncryptedEnvelope | undefined;
      if (isPublish(plan.action) && !isFutureScheduled(plan)) {
        envelope = prepared.get(plan.planId) ?? await envelopeFor(plan, cached);
        const state = await posture();
        if (
          state.permission !== "granted" &&
          !((state.permission === "prompt" || state.permission === "unavailable") && measuredEnvelopes.has(envelope))
        )
          throw new Error("Location permission was not granted. Check this device’s permission.");
        const expectedPrecision = plan.precision ?? (state.approximate ? "approximate" : "precise");
        if (envelope.metadata?.precision !== expectedPrecision || !freshLocation(envelope.capturedAt))
          throw new Error("The location accuracy or measurement changed. Try again for a fresh position.");
        if (readOneLocationControlState(ownerId).paused) throw new Error("Location updates are paused on this device.");
        if (plan.expiresAt && !(Date.parse(plan.expiresAt) > Date.now()))
          throw new LocationReviewChanged("This Location review expired. Tap Try again for a fresh review.");
      } else if (isPublish(plan.action) && isFutureScheduled(plan)) {
        if (plan.expiresAt && !(Date.parse(plan.expiresAt) > Date.now()))
          throw new LocationReviewChanged("This Location review expired. Tap Try again for a fresh review.");
      }
      if (!current()) throw new Error("The chat changed before this action could be sent.");
      if (envelope) encryptedAttempts.current.set(plan.planId, envelope);
      const outcome = await executeMainLocationPlan(token, plan.planId, envelope);
      if (outcome.status !== "executed" || outcome.planId !== plan.planId) throw new Error("The Location action has no confirmed receipt yet.");
      return outcome;
    });
    const delivered = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    if (delivered.length) {
      for (const outcome of delivered) encryptedAttempts.current.delete(outcome.planId);
      if (intent.action === "share_live" && intent.autoStopOnArrival && intent.destination?.trim()) {
        const destLabel = intent.destination.trim();
        const isHome = /^(?:my\s+)?home$/i.test(destLabel);
        void (async () => {
          try {
            let publicLat: number | null = null;
            let publicLng: number | null = null;
            let publicPlaceId: string | null = null;
            let resolvedLabel = isHome ? "Home" : destLabel;
            if (!isHome) {
              const suggestions = await OneLocationService.placesAutocomplete({
                vaultOwnerToken: token,
                input: destLabel,
              });
              const topMatch = suggestions.find((item) => Boolean(item.placeId));
              if (topMatch?.placeId) {
                const details = await OneLocationService.placeDetails({
                  vaultOwnerToken: token,
                  placeId: topMatch.placeId,
                });
                if (
                  typeof details.latitude === "number" && Number.isFinite(details.latitude) &&
                  typeof details.longitude === "number" && Number.isFinite(details.longitude)
                ) {
                  publicLat = details.latitude;
                  publicLng = details.longitude;
                  publicPlaceId = details.placeId ?? topMatch.placeId;
                  resolvedLabel = details.label || topMatch.name || topMatch.text || destLabel;
                }
              }
            }
            if (isHome || (publicLat !== null && publicLng !== null)) {
              await OneLocationService.createGeofence({
                vaultOwnerToken: token,
                triggerType: "stop_on_arrival",
                placeKind: isHome ? "saved_home" : "public_place",
                placeLabel: resolvedLabel,
                publicPlaceId,
                publicLat,
                publicLng,
              });
              dispatchLocationGeofencesChanged(ownerId);
              if (stillCurrent(version)) {
                setStandaloneStatus(`Live location sharing active · auto-stops on arrival at ${resolvedLabel}.`);
              }
            }
          } catch {
            // Companion geofence is best-effort; live share already succeeded cleanly.
          }
        })();
      }
      if (intent.action === "ask") {
        const allRaw = delivered.map((o) => o.personDisplayLabel || "").filter(Boolean);
        const newRequests = delivered.flatMap((outcome) => {
          const reqId = outcome.receipt?.requestId ?? outcome.requestId;
          if (!reqId) return [];
          const cleanLabel = outcome.personDisplayLabel
            ? stripUniqueMaskedPhone(outcome.personDisplayLabel, allRaw)
            : "Recipient";
          return [{
            requestId: reqId,
            label: cleanLabel,
            expiresAt: outcome.nextExpiresAt ?? null,
          }];
        });
        if (newRequests.length) {
          setWithdrawableRequests((prev) => [
            ...prev.filter((item) => !newRequests.some((row) => row.requestId === item.requestId)),
            ...newRequests,
          ]);
        }
      }
      if (companionAskProposal && delivered.length > 0) {
        // Execute the companion location request automatically in the same confirmation
        // so the user never has to click a second card for compound share+request turns.
        try {
          const snap = await loadState().catch(() => null);
          const askDurationHours =
            companionAskProposal.durationHours ??
            intent.durationHours ??
            1;
          const askDurationText = formatLocationDurationLabel(askDurationHours) || `${askDurationHours} hours`;
          const askDraft: MainLocationProposal = {
            ...companionAskProposal,
            action: "ask",
            durationHours: askDurationHours,
            durationMode: undefined,
          };
          const askNotes: string[] = [];
          const newAskWithdrawables: Array<{ requestId: string; label: string; expiresAt?: string | null }> = [];
          let askTargetsToRequest: MainLocationTarget[] = [];
          if (companionAskHasExplicitAudience) {
            const deliveredIds = new Set(delivered.map(outcome => outcome.personUserId));
            askTargetsToRequest = companionAskTargets.filter(target =>
              independentAskIds.has(target.personUserId) || deliveredIds.has(target.personUserId));
            if (notRequested) askNotes.push(`${notRequested} so no location request was sent to them.`);
          } else {
            const seenUserIds = new Set<string>();
            const deliveredLabelsPool = delivered
              .map((outcome) => outcome.personDisplayLabel || "")
              .filter(Boolean);
            for (const outcome of delivered) {
              const uid = outcome.personUserId;
              if (!uid || seenUserIds.has(uid)) continue;
              seenUserIds.add(uid);
              askTargetsToRequest.push({
                label: outcome.personDisplayLabel
                  ? stripUniqueMaskedPhone(outcome.personDisplayLabel, deliveredLabelsPool)
                  : "Recipient",
                personUserId: uid,
              });
            }
          }
          for (const target of askTargetsToRequest) {
            if (!stillCurrent(version)) break;
            const alreadySharing = (snap?.receivedGrants ?? []).some(
              (grant) =>
                grant.ownerUserId === target.personUserId &&
                grant.status === "active" &&
                (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now()),
            );
            if (alreadySharing) {
              askNotes.push(`${target.label} is already sharing their live location with you.`);
              continue;
            }
            const existingPending = (snap?.requests ?? []).find(
              (row) =>
                row.requesterUserId === ownerId &&
                row.ownerUserId === target.personUserId &&
                row.status === "pending" &&
                (!row.expiresAt || Date.parse(row.expiresAt) > Date.now()),
            );
            if (existingPending) {
              newAskWithdrawables.push({
                requestId: existingPending.id,
                label: target.label,
                expiresAt: existingPending.expiresAt ?? null,
              });
              const exp = existingPending.expiresAt
                ? ` (expires ${formatLocationClockTime(existingPending.expiresAt)})`
                : "";
              askNotes.push(`You already have a pending location request to ${target.label}${exp}.`);
              continue;
            }
            try {
              const askPlan = await prepareMainLocationPlan(token, askDraft, target);
              if (!stillCurrent(version)) break;
              const askOutcome = await executeMainLocationPlan(token, askPlan.planId);
              if (askOutcome.status === "executed") {
                const reqId = askOutcome.receipt?.requestId ?? askOutcome.requestId;
                const expIso = askOutcome.nextExpiresAt ?? null;
                if (reqId) {
                  newAskWithdrawables.push({ requestId: reqId, label: target.label, expiresAt: expIso });
                }
                const expLabel = expIso
                  ? ` (request expires ${formatLocationClockTime(expIso)})`
                  : "";
                askNotes.push(
                  `Also sent a location request to ${target.label} for ${askDurationText}${expLabel}. They’ll be notified to share when ready.`,
                );
              }
            } catch {
              askNotes.push(`Couldn’t send the follow-up location request to ${target.label}.`);
            }
          }
          if (newAskWithdrawables.length && stillCurrent(version)) {
            setWithdrawableRequests((prev) => [
              ...prev.filter((item) => !newAskWithdrawables.some((row) => row.requestId === item.requestId)),
              ...newAskWithdrawables,
            ]);
          }
          if (askNotes.length && stillCurrent(version)) {
            setCompanionAskSummary(askNotes.join(" "));
          }
        } catch {
          // Primary live share succeeded; companion ask is best-effort and reported cleanly.
        }
      }
      announce();
    }
    if (!stillCurrent(version)) return;
    const nextSettled = [...new Map([...settled, ...delivered].map((plan) => [plan.planId, plan])).values()];
    setSettled(nextSettled);
    setPlans(pending.filter((_, index) => results[index]?.status === "rejected"));
    if (delivered.length === results.length) {
      autoResumeCommitOnGrantRef.current = false;
      setPermissionIssue(null);
      setStage("settled");
    } else {
      const failure = results.find((outcome) => outcome.status === "rejected");
      const issue = chatLocationPermissionIssue(failure?.reason);
      setStaleReview(failure?.reason instanceof LocationReviewChanged || failure?.reason instanceof ApiError && [409, 410].includes(failure.reason.status));
      setPermissionIssue(issue);
      if (issue === "denied" || issue === "services-off") {
        autoResumeCommitOnGrantRef.current = true;
      }
      setError(errorMessage(failure?.reason));
    }
  }

  const [hiddenViewIds, setHiddenViewIds] = useState<string[]>([]);
  useEffect(() => {
    if (!ownerId || typeof window === "undefined") return;
    const onStopViewing = (event: Event) => {
      const detail = (event as CustomEvent<{ ownerId?: string; people?: string[] }>).detail;
      if (detail?.ownerId && detail.ownerId !== ownerId) return;
      const targets = (detail?.people ?? []).map((name) => name.trim().toLocaleLowerCase());
      const matching = settled
        .filter((plan) => plan.action === "view")
        .filter((plan) => !targets.length || targets.some((target) =>
          (plan.personDisplayLabel ?? "").trim().toLocaleLowerCase().includes(target)))
        .map((plan) => snapshotFor(state, plan).id)
        .filter((id): id is string => Boolean(id));
      if (matching.length) {
        setHiddenViewIds((previous) => [...new Set([...previous, ...matching])]);
      }
    };
    window.addEventListener("hushh:location-stop-viewing", onStopViewing);
    return () => window.removeEventListener("hushh:location-stop-viewing", onStopViewing);
  }, [ownerId, settled, state]);

  const viewIds = settled.filter((plan) => plan.action === "view" && (!conversational || allowReview)).flatMap((plan) => {
    const { grant, id } = snapshotFor(state, plan);
    if (!id || hiddenViewIds.includes(id)) return [];
    return (!grant || (grant.status === "active" && (!grant.expiresAt || Date.parse(grant.expiresAt) > now))) ? [id] : [];
  }).join(",");
  useEffect(() => {
    if (!token || !ownerId || !viewIds) { setPoints({}); setViewDecryptError(undefined); return; }
    if (!nearViewport) return;
    const ids = viewIds.split(",");
    let cancelled = false;
    let running = false;
    const lastEnvelopeIds = new Map<string, string>();
    const etags = new Map<string, string>();
    async function decryptWithKeyRecovery(envelope: OneLocationEncryptedEnvelope) {
      try {
        return await decryptLocationEnvelope({ userId: ownerId!, envelope });
      } catch (firstError) {
        if (!viewKeyBootstrapped.current && vaultKey && token) {
          viewKeyBootstrapped.current = true;
          try {
            await bootstrapCurrentUserLocationRecipientKey({
              userId: ownerId!,
              vaultOwnerToken: token,
              vaultKey,
            });
            return await decryptLocationEnvelope({ userId: ownerId!, envelope });
          } catch {
            // Fall through to surface decryption error cleanly.
          }
        }
        throw firstError;
      }
    }
    async function read() {
      if (cancelled || running || !isNetworkOnline() || document.visibilityState === "hidden") return;
      running = true;
      try {
        const next = await settleMainLocationBatch(ids, async (id) => {
          if (cancelled) throw new Error("The Location view was closed.");
          const lastEnvelopeId = lastEnvelopeIds.get(id);
          const ifNoneMatch = etags.get(id);
          const response = await OneLocationService.viewEnvelope({
            vaultOwnerToken: token!,
            grantId: id,
            ...(ifNoneMatch ? { ifNoneMatch } : {}),
            ...(lastEnvelopeId ? { lastEnvelopeId } : {}),
          });
          if (response.etag) etags.set(id, response.etag);
          if (response.status === "not_modified") {
            return [id, "not_modified"] as const;
          }
          if (response.envelope?.id) lastEnvelopeIds.set(id, response.envelope.id);
          return [id, response.envelope ? await decryptWithKeyRecovery(response.envelope) : null] as const;
        });
        if (!cancelled) {
          const hadDecryptFailure = next.some(
            (result) => result.status === "rejected" && !(result.reason instanceof ApiError),
          );
          setViewDecryptError(
            hadDecryptFailure
              ? "Couldn’t decrypt this shared location on this device yet. Re-unlock your vault or open Location to sync your key."
              : undefined,
          );
          setPoints((previous) => Object.fromEntries(next.flatMap((result, index) => {
            if (result.status === "fulfilled") {
              const [grantId, value] = result.value;
              if (value === "not_modified") {
                return previous[grantId] ? [[grantId, previous[grantId]]] : [];
              }
              return value ? [[grantId, value]] : [];
            }
            if (result.reason instanceof ApiError && [401, 403, 404, 410].includes(result.reason.status)) return [];
            const id = ids[index];
            return id && previous[id] ? [[id, previous[id]]] : [];
          })));
        }
      } finally { running = false; }
    }
    void read();
    const timer = window.setInterval(() => { void read(); }, 5_000);
    window.addEventListener("online", read);
    window.addEventListener("focus", read);
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener("online", read); window.removeEventListener("focus", read); };
  }, [nearViewport, ownerId, token, vaultKey, viewIds]);

  useEffect(() => {
    if (!allowReview || !ownerId || !token || !onContinuationChange) return;
    const step = stage === "share-menu" ? "visibility"
      : stage === "private-picker" || stage === "choose" ? "audience"
        : stage === "terms" ? "duration"
          : stage === "public-share" || stage === "review" ? "review"
            : stage === "settled" && settled.length ? "receipt" : null;
    if (!step) return;
    const usePicker = stage === "private-picker";
    const action = usePicker ? pickerDraft?.mode ?? (conversational
      ? (intent.action === "ask" ? "ask" : "share_live") : "share_private")
      : stage === "public-share" ? "share_public" : intent.action;
    const audience = usePicker ? pickerDraft?.targets ?? [] : selected;
    const people = audience.filter((target) => target.personUserId).map((target) => target.label);
    const circles = audience.filter((target) => target.circleId && !target.personUserId).map((target) => target.label);
    const lastPerson = settled.length === 1 ? settled[0]?.personDisplayLabel : undefined;
    onContinuationChange(proposal.id, {
      step, action,
      people: (people.length ? people : intent.people ?? (step === "receipt" && lastPerson ? [lastPerson] : [])).slice(0, 20),
      circles: (circles.length ? circles : intent.circles ?? []).slice(0, 5),
      durationHours: action === "share_pin" ? undefined : intent.durationHours,
      ...(action === "share_live" || action === "set_duration" ? { durationMode: intent.durationMode } : {}),
      ...(intent.shareMode ? { shareMode: intent.shareMode } : {}),
      ...(intent.precision ? { precision: intent.precision } : {}),
      ...(intent.startsAt ? { startsAt: intent.startsAt } : {}),
      ...(intent.endsAt ? { endsAt: intent.endsAt } : {}),
      ...(intent.taskLabel ? { taskLabel: intent.taskLabel } : {}),
      ...(intent.includeEta ? { includeEta: true } : {}),
      ...(intent.destination ? { destination: intent.destination } : {}),
      ...(intent.autoStopOnArrival ? { autoStopOnArrival: true } : {}),
    });
    return () => onContinuationChange(proposal.id, null);
  }, [allowReview, conversational, intent, onContinuationChange, ownerId, pickerDraft, proposal.id, selected, settled, stage, token]);

  function follow(action: MainLocationAction, target: MainLocationTarget) {
    const next = { id: proposal.id, attemptId: crypto.randomUUID(), action };
    void withPending((version) => start(next, [target], version));
  }

  const inRecovery = ["device-permission", "setup-offer", "sharing-off", "device-paused"].includes(stage);
  // Same-name candidates the person chose between still need masked digits.
  const reviewedText = plans?.length
    ? locationReviewText(plans, [...selected, ...(choices ?? []).flatMap(choice => choice.targets)]) : "";
  const choicePage = locationTextPage(currentChoice?.targets ?? [], listPage, (item, index) =>
    `${index + 1}. ${item.label}${item.detail ? ` (${item.detail})` : ""}`);
  const activityPage = locationTextPage(isReadList(intent.action) ? choices?.[0]?.targets ?? [] : [], listPage,
    item => `${item.label}${item.detail ? ` · ${item.detail}` : ""}`);
  const subject = selected.map(target => target.label).join(", ");
  const delivered = settled.filter(plan => plan.status === "executed");
  const receiptText = locationPlanGroups(delivered).map(group => locationPlanSentence(group, selected, true)).filter(Boolean).join(" ");
  const unconfirmed = error && delivered.length && stage === "review" ? plans ?? [] : [];
  const roster = unconfirmed.length ? [...delivered, ...unconfirmed] : stage === "settled" ? delivered : stage === "review" ? plans ?? [] : [];
  const rawRosterLabels = roster.map(
    (plan) => plan.personDisplayLabel || selected.find((target) => target.personUserId === plan.personUserId)?.label || "",
  );
  const rosterPool = rawRosterLabels.filter(Boolean);
  const memberLabel = (plan: MainLocationPlan) => {
    const raw = plan.personDisplayLabel || selected.find(target => target.personUserId === plan.personUserId)?.label || "";
    return raw ? stripUniqueMaskedPhone(raw, rosterPool) : "";
  };
  const memberNames = roster.map(memberLabel);
  const memberPage = locationTextPage(memberNames, membersPage ?? 0, (name, index) => unconfirmed.length
    ? `${name} · ${roster[index]?.status === "executed" ? "confirmed" : "unconfirmed"}` : name);
  const showMemberDetails = allowReview && memberPage.hasPages && memberNames.every(Boolean) &&
    (stage === "settled" || unconfirmed.length > 0 || (!error && !staleReview && !failedLabels.length));
  const viewCanOfferAsk = stage === "choose" && !chosenOrSingle && Boolean(currentChoice) && !choicePage.text && intent.action === "view";
  function switchViewToAsk(label: string) {
    if (!token || !ownerId) return;
    const askDraft: MainLocationProposal = {
      id: proposal.id,
      attemptId: crypto.randomUUID(),
      action: "ask",
      people: [label],
      conversation: intent.conversation,
    };
    void withPending(async (version) => {
      const available = await resolveMainLocationChoices({ token, ownerId, proposal: askDraft, loadState });
      if (!stillCurrent(version)) return;
      setIntent(askDraft);
      setChoices(available);
      setSelected([]);
      setStage("choose");
    });
  }

  let question = "";
  if (conversational) {
    if (stage === "private-picker" || stage === "share-menu") {
      if (intent.action === "ask") {
        question = dualShareStep === "connections"
          ? "Choose a connection below or type their name to ask for their location."
          : dualShareStep === "circles"
            ? "Choose a Circle below or type its name to ask for their location."
            : "Whose location would you like to request? Choose from your connections or a Circle below, or type a name.";
      } else {
        question = dualShareStep === "connections"
          ? "Choose a connection below to share your location with, or type their name."
          : dualShareStep === "circles"
            ? "Choose a Circle below to share your location with, or type its name."
            : "Which person or circle would you like to share your location with? Choose an option below or type a name.";
      }
    }
    const urgentDistressDetected =
      isUrgentDistressText(intent.checkInMessage) ||
      isUrgentDistressText(proposal.checkInMessage) ||
      isUrgentDistressText(intent.taskLabel);
    const urgentSafetyPrefix = urgentDistressDetected
      ? "If you're in immediate danger, call 112 (or your local emergency number) right now, or open SMS alert (Save My Soul) below to alert your emergency contacts with your live location. "
      : "";
    if (stage === "choose" && !chosenOrSingle && currentChoice) {
      if (allMissingRecipients.length > 1) {
        const formattedMissing = allMissingRecipients.map(formatPersonDisplayCase);
        const namesList =
          formattedMissing.length === 2
            ? `${formattedMissing[0]} and ${formattedMissing[1]}`
            : `${formattedMissing.slice(0, -1).join(", ")} and ${formattedMissing[formattedMissing.length - 1]}`;
        const actionClause = requestedWithShare
          ? "nothing was shared or requested"
          : intent.action === "ask"
            ? "no location request was sent"
            : "nothing was shared";
        const tierNotes: string[] = [];
        if (tier2Matches.length > 0) {
          tierNotes.push(
            directoryMatchNote(tier2Matches, " — tap below to send a connection request right here."),
          );
        }
        if (tier3NotOnHussh.length > 0) {
          tierNotes.push(
            `I couldn’t find ${tier3NotOnHussh.join(", ")} among people I can search. You can copy an invite link, or create a temporary public link below (anyone with the link can see your live location until it ends).`,
          );
        }
        if (uncheckedPeople.length > 0) tierNotes.push(uncheckedPeopleNote(uncheckedPeople));
        question = urgentSafetyPrefix + (tierNotes.length
          ? `${namesList} aren’t in your connections yet, so ${actionClause}. ${tierNotes.join(" ")}`
          : `${namesList} aren’t in your connections yet, so ${actionClause}. You can pick from your connections below, share an invite link, or create a temporary public link (anyone with the link can see your live location until it ends).`);
      } else {
        const displayMissing = formatPersonDisplayCase(currentChoice.label);
        const singleTier2 =
          tier2Matches.length === 1 && !tier2Matches[0]?.similar && !tier2Matches[0]?.ambiguous
            ? tier2Matches[0]
            : undefined;
        const openTierNote = [
          tier2Matches.length > 0 ? directoryMatchNote(tier2Matches, "") : "",
          uncheckedPeopleNote(uncheckedPeople),
        ].filter(Boolean).join(" ");
        question = urgentSafetyPrefix + (choicePage.text
          ? `${currentChoice.promptQuestion ?? `Which ${displayMissing} did you mean? Reply with the number.`}\n${choicePage.text}`
          : viewCanOfferAsk
            ? `${displayMissing} isn’t sharing their location with you right now. Would you like me to ask ${displayMissing} to share their location? Reply yes to ask or no to cancel.`
            : currentChoice.unavailableReason ??
              (singleTier2
                ? singleTier2.relationship === "pending_outgoing"
                  ? `You already sent a connection request to ${singleTier2.displayName} (waiting for them to accept). Once they accept, you can share right away, or create a temporary public link below.`
                  : `${singleTier2.displayName} is on Hussh (not connected yet). Tap below to send a connection request — once they accept, you can share right away, or send a temporary public link now.`
                : openTierNote
                  ? `${displayMissing} isn’t in your connections yet. ${openTierNote}`
                : intent.action === "share_live" || intent.action === "share_pin"
                  ? `${displayMissing} isn’t in your connections yet. You can copy an invite link, pick from your connections below, or create a temporary public link (anyone with the link can see your live location until it ends).`
                  : intent.action === "ask"
                    ? `${displayMissing} isn’t in your connections yet. Pick from your connections below, or copy an invite link to connect with them first.`
                    : `I couldn’t find an eligible match for ${displayMissing}. What name should I look for?`));
      }
    }
    if (stage === "terms") question = intent.action === "ask" ? `How long would you like ${subject} to share their location?`
      : intent.action === "extend" || intent.action === "ask_extension" ? `How much extra time would you like for the location share with ${subject}?`
      : `How long would you like to share your location with ${subject}?`;
    if (stage === "review") {
      const shortReviewArea = previewAddress ? compactChatAreaPreview(previewAddress) : null;
      const pinNote =
        isPublish(intent.action) && previewAddress
          ? showExactReviewAddress
            ? ` Exact address: ${previewAddress}.`
            : ` Near ${shortReviewArea || previewAddress}.`
          : "";
      const nextCompanion = remainingCompanionsAfterAsk[0];
      const nextStepNote = nextCompanion
        ? ["check_in", "nearby_check_in"].includes(nextCompanion.action)
          ? ` Next up: your nearby check-in${nextCompanion.checkInPlace ? ` at ${nextCompanion.checkInPlace}` : ""}.`
          : ` Next up: ${titles[nextCompanion.action] ?? "your next Location action"}.`
        : "";
      if (failedLabels.length) {
        question = `I couldn’t prepare ${failedLabels.join(", ")}. Please send the intended audience again.`;
      } else if (staleReview) {
        question = "The Location details changed. Tap Try again for a fresh review.";
      } else if (reviewedText && companionAskProposal) {
        const askHours = companionAskProposal.durationHours ?? intent.durationHours ?? 1;
        const askDur = formatLocationDurationLabel(askHours) || `${askHours} hours`;
        const cleanBase = reviewedText.replace(/\s*Tap [^.]+to confirm, or Cancel\.$/i, "").trim();
        const unrequestedNote = notRequested ? ` ${notRequested} so no location request will be sent to them.` : "";
        const sameAudienceAsShare =
          companionAskTargets.length > 0 &&
          selected.length === companionAskTargets.length &&
          companionAskTargets.every((askItem) =>
            selected.some((shareItem) => shareItem.personUserId && shareItem.personUserId === askItem.personUserId),
          );
        const askClause = !requestsWithShare
          ? ""
          : companionAskHasExplicitAudience && !sameAudienceAsShare
            ? ` We’ll also request ${companionAskTargets.map((item) => item.label).join(", ")}’s location for ${askDur} right away. The request expires in 24 hours if they don’t respond.`
            : ` We’ll also request their location for ${askDur} right away. The request expires in 24 hours if they don’t respond.`;
        question = `${cleanBase}${pinNote}${askClause}${unrequestedNote}${nextStepNote} Tap ${
          requestsWithShare ? "Share & request to confirm both" : `${locationConfirmActionLabel(plans?.[0] ?? intent)} to confirm`}, or Cancel.`;
      } else if (reviewedText) {
        const idx = reviewedText.search(/\s+Tap [^.]+to confirm, or Cancel\.$/i);
        question =
          pinNote && idx > 0
            ? `${reviewedText.slice(0, idx)}${pinNote}${nextStepNote}${reviewedText.slice(idx)}`
            : `${reviewedText}${pinNote}${nextStepNote}`;
      } else {
        question = "I couldn’t verify the recipients. Please send the request again.";
      }
    }
    if (stage === "settled") {
      const baseSettled = standaloneStatus || receiptText;
      const settledPinNote =
        !standaloneStatus &&
        !error &&
        isPublish(intent.action) &&
        previewAddress &&
        baseSettled &&
        !baseSettled.includes("Current pin:")
          ? `Current pin: ${previewAddress}.`
          : "";
      const askExtra =
        intent.action === "ask" && !standaloneStatus && delivered.length > 0
          ? (() => {
              const firstExp = delivered[0]?.nextExpiresAt ?? delivered[0]?.expiresAt;
              const expLabel = firstExp
                ? ` Request expires ${formatLocationClockTime(firstExp)}.`
                : "";
              return `They’ll get a notification and can share when ready.${expLabel}`;
            })()
          : "";
      question = [baseSettled, settledPinNote, askExtra, companionAskSummary].filter(Boolean).join(" ");
    }
    if (stage === "settled" && isReadList(intent.action)) {
      const requestTargetsList = intent.action === "list_requests" ? choices?.[0]?.targets ?? [] : [];
      const pendingRequestCount = requestTargetsList.filter(
        (item) => item.request?.status === "pending",
      ).length;
      const pastRequestCount = Math.max(0, requestTargetsList.length - pendingRequestCount);
      const listHeading =
        intent.action === "list_requests" && requestTargetsList.length > 0
          ? `${titles[intent.action]} (${pendingRequestCount} pending${pastRequestCount ? `, ${pastRequestCount} past` : ""})`
          : titles[intent.action];
      question = activityPage.total
        ? `${listHeading}\n${activityPage.text}`
        : intent.action === "list_shares"
          ? intent.direction === "incoming"
            ? "No one is currently sharing their location with you."
            : "There are no active location shares, temporary links, or check-ins."
          : "There are no location requests.";
    }
    if (stage === "cancelled" && allowReview) {
      question = cancelledActiveShares.length
        ? formatCancelledActiveSharesMessage(cancelledActiveShares)
        : "Cancelled.";
    }
    if (stage === "device-permission") question = permissionIssue === "denied" || permissionIssue === "services-off"
      ? formatChatLocationPermissionBlock(permissionIssue, { canAutoResume: false })
      : "Allow this device to use Location? Tap Allow location to confirm, or Cancel.";
    if (stage === "device-paused") question = "Location updates are paused. Resuming can restart active shares on this device. Tap Resume updates to confirm, or Cancel.";
    if (stage === "setup-offer") question = "Location needs your sharing consent first. Tap Open setup to continue, or Cancel.";
    if (stage === "sharing-off") question = "Location sharing is off in your account. Tap Turn on location to continue, or Cancel.";
    if (permissionIssue === "denied" || permissionIssue === "services-off") {
      const canAutoResumeShare = stage === "review" && Boolean(plans?.length);
      const blockText = formatChatLocationPermissionBlock(permissionIssue, { canAutoResume: canAutoResumeShare });
      question = [receiptText, blockText].filter(Boolean).join(" ");
    } else if (error) {
      const remaining = unconfirmed.map(memberLabel);
      const remainingLabel = remaining.length > 5 || remaining.some(name => !name) ? `${remaining.length} recipients` : remaining.join(", ");
      const signalGuidance =
        permissionIssue === "timeout" || permissionIssue === "unavailable"
          ? formatChatLocationPermissionBlock(permissionIssue, { canAutoResume: false })
          : "";
      const normalizedError = signalGuidance || error;
      const retryHint = allowReview && stage === "review" && staleReview
        ? /try again/i.test(normalizedError) ? "" : "Tap Try again for a fresh review."
        : allowReview && stage === "review"
          ? /try again/i.test(normalizedError) ? "" : "Tap Try again to retry."
          : allowReview && inRecovery
            ? "Tap the button below to try again."
            : "";
      question = [receiptText, remaining.length ? `I couldn’t confirm the action for ${remainingLabel}.` : "", normalizedError, retryHint].filter(Boolean).join(" ");
    }
    if (showMemberDetails && question) question = membersPage === null ? `${question} Type “names” for the recipients.`
      : stage === "settled" ? `Recipients\n${memberPage.text}` : `${question}\n${memberPage.text}`;
    if (
      unmatchedRecipients.length > 0 &&
      question &&
      (stage === "choose" || stage === "terms" || stage === "review" || stage === "settled")
    ) {
      const formattedMissing = unmatchedRecipients.map(formatPersonDisplayCase);
      const missingList = formattedMissing.join(", ");
      const verb = formattedMissing.length === 1 ? "isn’t" : "aren’t";
      const scopeBit = requestedWithShare
        ? "so nothing was shared with or requested from them; we’re handling your connected recipient"
        : "so we’re continuing with your connected recipient";
      const tier2Text = tier2Matches.length
        ? ` ${directoryMatchNote(tier2Matches, " — you can send a connection request right below.")}`
        : "";
      const uncheckedText = uncheckedPeople.length ? ` ${uncheckedPeopleNote(uncheckedPeople)}` : "";
      const tier3Text = tier3NotOnHussh.length
        ? ` I couldn’t find ${tier3NotOnHussh.join(", ")} among people I can search. You can copy an invite link below.`
        : tier2Matches.length === 0 && !uncheckedText
          ? ` You can send ${missingList} a temporary public link or copy an invite link below.`
          : "";
      question = `${question} Note: ${missingList} ${verb} in your connections yet, ${scopeBit}${selected.length === 1 ? "" : "s"}.${tier2Text}${tier3Text}${uncheckedText}`;
    }
    if (
      stage === "settled" &&
      !error &&
      !standaloneStatus &&
      (intent.action === "share_live" || intent.action === "share_pin") &&
      delivered.length >= 2 &&
      selected.length >= 2 &&
      selected.every((target) => Boolean(target.personUserId) && !target.circleId) &&
      question
    ) {
      question = createdSuggestedCircleName
        ? `${question} Created ${createdSuggestedCircleName} Circle with them so you can share in one tap next time.`
        : `${question} Want me to make a Circle with them so you can share in one tap next time?`;
    }
  }
  // Resolve Tier 2 (Find people) & Tier 3 (Invite to One) whenever recipients aren't connected yet.
  const unresolvedTierNamesKey = JSON.stringify(
    unmatchedRecipients.length > 0
      ? unmatchedRecipients
      : allMissingRecipients.length > 0
        ? allMissingRecipients
        : stage === "choose" &&
            currentChoice &&
            currentChoice.targets.length === 0 &&
            !currentChoice.emptyCircle &&
            !currentChoice.unavailableReason &&
            !viewCanOfferAsk &&
            ["share_live", "share_pin", "share_private", "share_options", "ask"].includes(intent.action)
          ? [currentChoice.label]
          : [],
  );
  useEffect(() => {
    const names = JSON.parse(unresolvedTierNamesKey) as string[];
    if (!ownerId || !names.length) {
      resolvedTierKeyRef.current = null;
      setTier2Matches([]);
      setTier3NotOnHussh([]);
      setUncheckedPeople([]);
      return;
    }
    if (resolvedTierKeyRef.current === unresolvedTierNamesKey) return;
    let active = true;
    void resolveUnconnectedLocationPeople(ownerId, names)
      .then((res) => {
        if (!active) return;
        resolvedTierKeyRef.current = unresolvedTierNamesKey;
        setTier2Matches(res.onHussh);
        setTier3NotOnHussh(res.notOnHussh);
        setUncheckedPeople(res.unchecked);
      })
      .catch(() => {
        if (!active) return;
        setTier2Matches([]);
        setTier3NotOnHussh([]);
        setUncheckedPeople(names.map(formatPersonDisplayCase));
      });
    return () => { active = false; };
  }, [ownerId, unresolvedTierNamesKey]);
  // Ending or shortening a share, or turning a request away, runs on the owner's own request.
  // A new end time only counts once the prepared times show every share ending sooner.
  const endsSmsAlert = selected.some((target) => Boolean(target.grant && isSmsTriggeredGrant(target.grant)));
  const approvalFacts = { changes: plans ?? [], endsSmsAlert };
  const [askedByItself, setAskedByItself] = useState(false);
  const asksWithoutQuestion = intent.action === "ask" && proposal.action === "ask" && Boolean(ownerId) &&
    proposal.people?.length === 1 && !proposal.circles?.length && plans?.length === 1 && !companionProposals?.length;
  const runsOnRequest = proposal.autoExecute === true && intent.action === proposal.action && !companionProposals?.length &&
    (asksWithoutQuestion || (["stop", "decline", "set_duration"].includes(intent.action) &&
      locationApprovalTier(intent, approvalFacts) === "auto_execute"));
  useEffect(() => {
    if (
      !runsOnRequest ||
      stage !== "review" ||
      !allowReview ||
      !plans?.length ||
      Boolean(error) ||
      staleReview ||
      busy ||
      autoStopExecutedRef.current
    ) {
      return;
    }
    autoStopExecutedRef.current = true;
    void withPending(async (version) => {
      if (asksWithoutQuestion) {
        if (!await confirmAlwaysAllowed(ownerId, "location.send_request")) return;
        setAskedByItself(true);
      }
      await commit(version);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowReview, busy, error, plans, runsOnRequest, stage, staleReview]);
  useEffect(() => {
    if (
      stage !== "review" ||
      !isPublish(intent.action) ||
      previewAddress ||
      !ownerId ||
      !token ||
      typeof OneLocationService.reverseGeocode !== "function"
    ) {
      return;
    }
    let active = true;
    const resolveFromPoint = (lat: number, lng: number) => {
      const key = previewCoordKey(lat, lng);
      const cachedAddr = previewAddressByCoordKey.get(key);
      if (cachedAddr) {
        setPreviewAddress(cachedAddr);
        return true;
      }
      void OneLocationService.reverseGeocode({
        vaultOwnerToken: token,
        lat,
        lng,
      })
        .then((geo) => {
          if (!active || !alive.current) return;
          const addr = geo.formattedAddress?.trim() || geo.name?.trim() || null;
          if (addr) {
            previewAddressByCoordKey.set(key, addr);
            setPreviewAddress(addr);
          }
        })
        .catch(() => undefined);
      return true;
    };
    const pickDisplayPoint = (): { latitude: number; longitude: number } | null => {
      const recent =
        typeof OneLocationService.getRecentSosPosition === "function"
          ? OneLocationService.getRecentSosPosition(ownerId)
          : null;
      if (recent) return recent;
      const snap =
        typeof LocationBus.getState === "function" ? LocationBus.getState().snapshot : null;
      if (snap) {
        const snapMs = Date.parse(snap.capturedAt);
        if (Number.isFinite(snapMs) && Date.now() - snapMs <= 30 * 60_000) {
          return snap;
        }
      }
      return null;
    };
    const initialPoint = pickDisplayPoint();
    if (initialPoint) {
      resolveFromPoint(initialPoint.latitude, initialPoint.longitude);
      return () => {
        active = false;
      };
    }
    const unsubscribe =
      typeof LocationBus.subscribe === "function"
        ? LocationBus.subscribe((busState) => {
            if (!active || !busState.snapshot) return;
            const snapMs = Date.parse(busState.snapshot.capturedAt);
            if (Number.isFinite(snapMs) && Date.now() - snapMs <= 30 * 60_000) {
              resolveFromPoint(busState.snapshot.latitude, busState.snapshot.longitude);
              unsubscribe();
            }
          })
        : () => undefined;
    return () => {
      active = false;
      unsubscribe();
    };
  }, [intent.action, ownerId, previewAddress, stage, token]);
  useEffect(() => {
    if (question && !busy && ownerId && token) onConversationText?.(proposal.id, question);
  }, [busy, onConversationText, ownerId, proposal.id, question, replySeq, token]);
  useEffect(() => {
    if (stage === "setup" && allowReview && !paused) onOpenLocation?.();
  }, [stage, allowReview, paused, onOpenLocation]);

  const reprepareStaleReview = () => {
    if (!plans?.length) return;
    setMembersPage(null);
    // After a partial send, only the unconfirmed people are reviewed again.
    const retryTargets: MainLocationTarget[] = selected.length && !delivered.length
      ? selected
      : plans.map((plan) => ({
          label: plan.personDisplayLabel || "Recipient",
          personUserId: plan.personUserId ?? undefined,
          grantId: plan.grantId ?? undefined,
          requestId: plan.requestId ?? undefined,
          circleId: plan.circleId ?? undefined,
        }));
    void withPending((version) =>
      prepare(
        { ...intent, attemptId: crypto.randomUUID() },
        retryTargets,
        version,
      ),
    );
  };

  useLayoutEffect(() => {
    if (paused || !conversational || stage === "setup" || stage === "workspace" || stage === "links" || stage === "public-share" ||
        stage === "check-in" || stage === "self-location" ||
        !allowReview || !ownerId || !token || !onConversationReply) return;
    const inOwnWords = stage === "review" && !staleReview && Boolean(reviewedText && plans?.length) && !failedLabels.length &&
      locationApprovalTier(intent, approvalFacts) === "smart_approval" && !locationYesNeedsTap(ownerId, intent, approvalFacts);
    const handle: LocationConversationReply = (text, displayedQuestion, answer) => {
      if (!alive.current || busyRef.current) return false;
      if (answer) {
        if (!inOwnWords) return false;
        if (answer === "cancel") { dismiss(); return true; }
        setMembersPage(null);
        void withPending(version => commit(version));
        return true;
      }
      if (displayedQuestion !== undefined && displayedQuestion !== question) return false;
      // A review the owner can answer in their own words is read by One, never by a word list.
      const decision = inOwnWords ? null : locationReviewDecision(text, intent.action.startsWith("share"));
      const page = stage === "choose" ? choicePage : stage === "settled" && isReadList(intent.action) ? activityPage : null;
      if (page?.hasPages) {
        const next = nextLocationTextPage(text, page);
        if (next !== null) { setListPage(next); return true; }
      }
      if (showMemberDetails) {
        if (membersPage === null && ["names", "members", "recipients"].includes(text.trim().toLowerCase())) { setMembersPage(0); return true; }
        if (membersPage !== null) {
          const next = nextLocationTextPage(text, memberPage);
          if (next !== null) { setMembersPage(next); return true; }
        }
      }
      if (decision === "cancel" && stage !== "settled" && stage !== "cancelled" && stage !== "loading") { dismiss(); return true; }
      if (stage === "private-picker" || stage === "share-menu") {
        const modeChoice = parseShareAudienceModeReply(text);
        if (modeChoice) {
          if (modeChoice === "public" && intent.action !== "ask") {
            setIntent({ ...intent, action: "share_public" });
            setStage("public-share");
            return true;
          }
          if (modeChoice !== "public") {
            setDualShareStep(modeChoice);
            setReplySeq((seq) => seq + 1);
            return true;
          }
        }
        const quick = parseQuickAudienceReply(text);
        const cachedDir = ownerId ? peekLocationChatDirectory(ownerId) : null;
        if (quick && cachedDir) {
          const needle = quick.query.normalize("NFKC").trim().toLocaleLowerCase();
          const eligibleRecipients =
            intent.action === "ask"
              ? cachedDir.recipients
              : cachedDir.recipients.filter((person) => person.canReceiveLocation !== false);
          const allPeopleLabels = cachedDir.recipients.map((item) => item.displayName);
          const matchPeople: MainLocationTarget[] = eligibleRecipients
            .filter((person) => {
              const norm = stripUniqueMaskedPhone(person.displayName, allPeopleLabels)
                .normalize("NFKC")
                .trim()
                .toLocaleLowerCase();
              return (
                norm === needle ||
                norm.startsWith(`${needle} `) ||
                norm.split(" ").includes(needle)
              );
            })
            .map((person) => ({
              label: stripUniqueMaskedPhone(person.displayName, allPeopleLabels),
              personUserId: person.userId,
              detail: person.maskedPhone ? `Connection · ${person.maskedPhone}` : "Connection",
            }));
          const matchedShareableCircles = cachedDir.circles
            .filter((circle) => isShareableLocationCircle(circle))
            .filter((circle) => {
              const norm = circle.name.normalize("NFKC").trim().toLocaleLowerCase();
              const strippedNorm = norm.replace(/\s+circle$/u, "");
              const strippedNeedle = needle.replace(/\s+circle$/u, "");
              return (
                norm === needle ||
                strippedNorm === strippedNeedle ||
                norm.startsWith(`${needle} `) ||
                norm.split(" ").includes(needle)
              );
            });
          const emptyMatchedCircle = matchedShareableCircles.find(
            (circle) => typeof circle.memberCount === "number" && circle.memberCount <= 1,
          );
          if (emptyMatchedCircle && !matchPeople.length && matchedShareableCircles.length === 1) {
            setChoices([
              {
                label: emptyMatchedCircle.name,
                targets: [],
                requiresSelection: true,
                exactMatch: false,
                emptyCircle: { id: emptyMatchedCircle.id, name: emptyMatchedCircle.name },
                unavailableReason: `${emptyMatchedCircle.name} doesn’t have any other members yet. Add members to ${emptyMatchedCircle.name} in Circles, or pick from your connections below.`,
              },
            ]);
            setSelected([]);
            setStage("choose");
            return true;
          }
          const matchCircles: MainLocationTarget[] = matchedShareableCircles
            .filter((circle) => !(typeof circle.memberCount === "number" && circle.memberCount <= 1))
            .map((circle) => ({
              label: circle.name,
              circleId: circle.id,
              ...(circle.systemKind === "trusted" ? { isTrustedCircle: true } : {}),
              detail: [
                circle.role === "owner" ? "Owner" : "Member",
                Number.isFinite(circle.memberCount)
                  ? `${circle.memberCount} ${circle.memberCount === 1 ? "member" : "members"}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · "),
            }));
          const candidates = quick.explicitCircle || dualShareStep === "circles"
            ? (matchCircles.length ? matchCircles : matchPeople)
            : dualShareStep === "connections"
              ? (matchPeople.length ? matchPeople : matchCircles)
              : [...matchPeople, ...matchCircles];
          const nextAction = intent.action === "ask" ? ("ask" as const) : ("share_live" as const);
          const nextDraft: MainLocationProposal = {
            ...intent,
            action: nextAction,
            people: undefined,
            circles: undefined,
            ...(quick.durationHours
              ? { durationHours: quick.durationHours, durationMode: quick.durationMode ?? "timed" }
              : quick.durationMode === "until_stopped"
                ? { durationHours: undefined, durationMode: "until_stopped" }
                : {}),
          };
          if (candidates.length === 1 && candidates[0]) {
            void withPending((version) => start(nextDraft, [candidates[0]!], version));
            return true;
          }
          if (candidates.length > 1) {
            setIntent(nextDraft);
            setChoices([{ label: quick.query, targets: candidates, requiresSelection: true }]);
            setSelected([]);
            setStage("choose");
            return true;
          }
        }
      }
      if (stage === "choose" && currentChoice && !chosenOrSingle) {
        const target = locationChoiceFromReply(text, currentChoice.targets, choicePage);
        if (target) { selectChoice(target); return true; }
      }
      if ((stage === "terms" || stage === "review") && selected.length) {
        const cleaned = text.trim().toLowerCase().replace(/[.!]+$/, "");
        if (
          /^(?:(?:make it|change(?: it)? to|set(?: it)? to)\s+)?(?:until i stop|until stopped|indefinitely|forever)$/.test(cleaned) &&
          (intent.action === "share_live" || intent.action === "set_duration")
        ) {
          void withPending(version => prepare({ ...intent, durationHours: undefined, durationMode: "until_stopped" }, selected, version));
          return true;
        }
        const hours = locationDurationReply(text);
        if (hours && (stage === "terms" || intent.action === "share_live" || intent.action === "ask" || intent.action === "set_duration" || intent.action === "extend")) {
          void withPending(version => prepare({ ...intent, durationHours: hours, durationMode: "timed" }, selected, version));
          return true;
        }
      }
      if (decision !== "confirm") return false;
      if (viewCanOfferAsk && currentChoice) { switchViewToAsk(currentChoice.label); return true; }
      if (inRecovery) return recoveryConfirmLabel ? { tap: recoveryConfirmLabel } : false;
      // Same as Try again: only prepares a fresh review, which still needs its own yes.
      if (stage === "review" && staleReview && plans?.length && !failedLabels.length) { reprepareStaleReview(); return true; }
      if (stage !== "review" || !reviewedText || !plans?.length || failedLabels.length) return false;
      if (locationYesNeedsTap(ownerId, intent, approvalFacts)) {
        return conversationalConfirmLabel ? { tap: conversationalConfirmLabel } : false;
      }
      setMembersPage(null);
      void withPending(version => commit(version));
      return true;
    };
    handle.waiting = inOwnWords
      ? { actionId: "location.send_request", names: plans!.map((plan) => plan.personDisplayLabel || "") } : null;
    onConversationReply(proposal.id, handle);
    return () => onConversationReply(proposal.id, null);
  });

  useEffect(() => {
    if (!allowReview || paused || !ownerId || !token || stage !== "device-permission") return;
    if (typeof OneLocationService.getPermissionState !== "function") return;
    let active = true;
    void OneLocationService.getPermissionState()
      .then((perm) => {
        if (!active) return;
        const blocked = detectBlockedChatLocationPermission(perm);
        if (blocked) setPermissionIssue(blocked);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [allowReview, ownerId, paused, stage, token]);

  useAutoResumeOnLocationPermissionGrant({
    active: Boolean(
      allowReview &&
        !paused &&
        ownerId &&
        token &&
        (permissionIssue === "denied" || permissionIssue === "services-off"),
    ),
    onGranted: () => {
      if (!alive.current || busyRef.current || !ownerId || !token) return;
      setPermissionIssue(null);
      setError(undefined);
      if (stage === "device-permission") {
        void withPending(finishDeviceEnable);
        return;
      }
      if (stage === "review" && plans?.length) {
        const shouldCommit = autoResumeCommitOnGrantRef.current;
        autoResumeCommitOnGrantRef.current = false;
        const anyExpired = plans.some(
          (plan) => plan.expiresAt && !(Date.parse(plan.expiresAt) > Date.now()),
        );
        if (shouldCommit) {
          if (anyExpired) {
            const retryTargets: MainLocationTarget[] = selected.length && !delivered.length
              ? selected
              : plans.map((plan) => ({
                  label: plan.personDisplayLabel || "Recipient",
                  personUserId: plan.personUserId ?? undefined,
                  grantId: plan.grantId ?? undefined,
                  requestId: plan.requestId ?? undefined,
                  circleId: plan.circleId ?? undefined,
                }));
            void withPending(async (version) => {
              const outcomes = await settleMainLocationBatch(retryTargets, async (item) => {
                if (!stillCurrent(version)) throw new Error("The chat changed before this audience could be reviewed.");
                return prepareMainLocationPlan(token, { ...intent, attemptId: crypto.randomUUID() }, item);
              });
              if (!stillCurrent(version)) return;
              const freshPlans = outcomes.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
              if (!freshPlans.length) {
                reprepareStaleReview();
                return;
              }
              setPlans(freshPlans);
              setStaleReview(false);
              await commit(version, freshPlans, undefined);
            });
          } else {
            // Pass direct=undefined: returning from Settings fires visibilitychange
            // which invalidates the single-turn composer witness, while the owner's
            // explicit confirmation / Settings recovery stays authoritative.
            void withPending((version) => commit(version, plans, undefined));
          }
          return;
        }
        if (anyExpired || staleReview) {
          reprepareStaleReview();
        }
      }
    },
  });

  if (!ownerId || !token) return allowReview ? <UnlockLocationCard onUnlock={onUnlock} /> : null;
  const conversationalConfirmLabel =
    stage === "review" && (Boolean(error) || staleReview)
      ? "Try again"
      : stage === "review" && requestsWithShare
        ? "Share & request"
        : locationConfirmActionLabel(plans?.[0] ?? intent);
  const recoveryConfirmLabel =
    stage === "device-permission"
      ? "Allow location"
      : stage === "device-paused"
        ? "Resume updates"
        : stage === "setup-offer"
          ? "Open setup"
          : stage === "sharing-off"
            ? "Turn on location"
            : null;
  function handleInlineFixPosture() {
    if (!ownerId || !token || postureBusy) return;
    setPostureBusy(true);
    setError(undefined);
    void (async () => {
      try {
        if (locationPosture === "paused") {
          const current = await getLocationAccountSettings(token);
          if (current.is_paused) {
            const resumed = await resumeLocationUpdates(token);
            LocationAccountSettingsResource.write(ownerId, resumed);
          }
          updateOneLocationControlState(ownerId, (stateRow) => ({ ...stateRow, paused: false }));
          setLocationPosture("on");
          announce();
        } else {
          const outcome = await updateLocationAccountSettings(token, { sharingState: "on" });
          if (outcome?.settings) {
            LocationAccountSettingsResource.write(ownerId, outcome.settings);
            if (outcome.settings.sharing_state === "on") {
              setLocationPosture("on");
              announce();
            }
          }
        }
      } catch (caught) {
        if (apiErrorCode(caught) === "LOCATION_SHARING_CONSENT_REQUIRED") {
          setStage("setup");
        } else {
          setError(errorMessage(caught));
        }
      } finally {
        setPostureBusy(false);
      }
    })();
  }

  const showDualChoicePills =
    !paused && allowReview && stage === "choose" && !chosenOrSingle && Boolean(currentChoice) && !viewCanOfferAsk;
  const { connect: pendingTier2Matches, choose: unsettledTier2Matches } =
    directoryRequestTargets(tier2Matches, chosenMatchIds);
  const hasUrgentSafetyNeed =
    isUrgentDistressText(intent.checkInMessage) ||
    isUrgentDistressText(proposal.checkInMessage) ||
    isUrgentDistressText(intent.taskLabel);
  const hasThreeTierActions =
    !paused &&
    allowReview &&
    (stage === "choose" || stage === "terms" || stage === "review" || stage === "settled") &&
    (hasUrgentSafetyNeed || pendingTier2Matches.length > 0 || unsettledTier2Matches.length > 0 || tier3NotOnHussh.length > 0 || Boolean(copiedInviteNotice));
  const embedThreeTierInChoicePills =
    showDualChoicePills && (currentChoice?.targets.length ?? 0) === 0;
  const threeTierActionButtons = hasThreeTierActions ? (
    <>
      {hasUrgentSafetyNeed ? (
        <>
          <Button
            asChild
            size="sm"
            variant="destructive"
            className="min-h-11 rounded-full px-4"
            data-testid="location-chat-urgent-sms-cta"
          >
            <Link href={`${ROUTES.ONE_LOCATION}?action=sos`}>
              Open SMS alert (Save My Soul)
            </Link>
          </Button>
          <Button
            asChild
            size="sm"
            variant="outline"
            className="min-h-11 rounded-full border-destructive/40 px-4 text-destructive"
            data-testid="location-chat-urgent-dial-cta"
          >
            <a href="tel:112">Dial 112</a>
          </Button>
        </>
      ) : null}
      {unsettledTier2Matches.map((match) => (
        <Button
          key={match.userId}
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setChosenMatchIds((prev) => [...prev, match.userId])}
          className="min-h-11 rounded-full px-4"
        >
          {`I mean ${directoryPersonLabel(match)}`}
        </Button>
      ))}
      {pendingTier2Matches.map((match) => {
        const alreadySent = sentConnectIds.includes(match.userId);
        return (
          <Button
            key={match.userId}
            type="button"
            size="sm"
            variant="default"
            disabled={alreadySent || sendingConnectId !== null}
            onClick={async () => {
              if (!ownerId || alreadySent || sendingConnectId) return;
              setSendingConnectId(match.userId);
              setError(undefined);
              try {
                await sendChatConnectionRequest({
                  ownerId,
                  addresseeUserId: match.userId,
                });
                setSentConnectIds((prev) => [...prev, match.userId]);
                setCopiedInviteNotice(
                  `Connection request sent to ${directoryPersonLabel(match)}. Once they accept, you can share your location with them right away.`,
                );
              } catch (caught) {
                setError(
                  caught instanceof Error
                    ? caught.message
                    : `Couldn’t send connection request to ${match.displayName}.`,
                );
              } finally {
                setSendingConnectId(null);
              }
            }}
            className="min-h-11 rounded-full px-4"
          >
            {alreadySent
              ? `Request sent to ${directoryPersonLabel(match)}`
              : sendingConnectId === match.userId
                ? `Sending to ${directoryPersonLabel(match)}`
                : `Send connection request to ${directoryPersonLabel(match)}`}
          </Button>
        );
      })}
      {tier3NotOnHussh.length > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            const invite = buildInviteToOneShare();
            if (!invite) return;
            void navigator.clipboard
              ?.writeText(invite.url)
              .then(() => {
                setCopiedInviteNotice(
                  `Invite link copied for ${tier3NotOnHussh.join(", ")} (${invite.url}).`,
                );
              })
              .catch(() => shareLink(invite).catch(() => undefined));
          }}
          className="min-h-11 rounded-full px-4"
        >
          {tier3NotOnHussh.length === 1
            ? `Copy invite link for ${tier3NotOnHussh[0]}`
            : `Copy invite link (${tier3NotOnHussh.length} people)`}
        </Button>
      ) : null}
    </>
  ) : null;
  const threeTierStatusNotice = copiedInviteNotice ? (
    <p role="status" className="w-full text-xs text-muted-foreground">
      {copiedInviteNotice}
    </p>
  ) : null;

  if (conversational && stage !== "setup" && stage !== "workspace" && stage !== "links" && stage !== "public-share" && stage !== "check-in" && stage !== "self-location") return <>
    <LocationChatPermissionRecovery
      issue={permissionIssue}
      autoResume={stage === "review" && Boolean(plans?.length)}
      onOpenSettings={() => {
        if (stage === "review" && plans?.length) {
          autoResumeCommitOnGrantRef.current = true;
        }
      }}
    />
    {stage === "loading" && !paused ? (
      <p role="status" className="text-sm text-muted-foreground">
        {intent.action === "view_self" ? "Finding your location" : "Checking Location"}
      </p>
    ) : null}
    {!paused && allowReview && (stage === "private-picker" || stage === "share-menu") ? (
      <DualModeShareChooser
        host={sendHost}
        ownerId={ownerId}
        token={token}
        step={dualShareStep}
        requesting={intent.action === "ask"}
        busy={busy}
        locationPosture={locationPosture}
        postureBusy={postureBusy}
        onFixPosture={handleInlineFixPosture}
        onStepChange={(nextStep) => {
          setDualShareStep(nextStep);
          setReplySeq((seq) => seq + 1);
        }}
        onSelectTarget={(target) => {
          const nextAction = intent.action === "ask" ? ("ask" as const) : ("share_live" as const);
          void withPending((version) =>
            start(
              { ...intent, action: nextAction, people: undefined, circles: undefined },
              [target],
              version,
            ),
          );
        }}
        onChoosePublicLink={
          intent.action === "ask"
            ? undefined
            : () => {
                setIntent({ ...intent, action: "share_public" });
                setStage("public-share");
              }
        }
        onCancel={dismiss}
      />
    ) : null}
    {!paused && allowReview && stage === "terms" && selected.length > 0 ? (
      <DualModeDurationPills
        host={sendHost}
        options={intent.action === "share_live" || intent.action === "ask" ? [15, 30, 60, 120, 480] : editDurations}
        allowUntilStopped={intent.action === "share_live" || intent.action === "set_duration"}
        busy={busy}
        onSelect={(durationMinutes, durationMode) => {
          void withPending((version) =>
            prepare(
              {
                ...intent,
                durationHours: durationMinutes ? durationMinutes / 60 : undefined,
                durationMode: durationMode ?? "timed",
              },
              selected,
              version,
            ),
          );
        }}
        onCancel={dismiss}
      />
    ) : null}
    {showDualChoicePills && currentChoice ? (
      <DualModeChoicePills
        host={sendHost}
        targets={(currentChoice.targets ?? []).slice(choicePage.start, choicePage.end)}
        startIndex={choicePage.start}
        busy={busy}
        emptyCircle={currentChoice.emptyCircle}
        primaryActions={embedThreeTierInChoicePills ? threeTierActionButtons : undefined}
        statusNotice={embedThreeTierInChoicePills ? threeTierStatusNotice : undefined}
        canOfferPublicFallback={
          currentChoice.targets.length === 0 &&
          (intent.action === "share_live" || intent.action === "share_private" || intent.action === "share_options")
        }
        canOfferConnectionsFallback={
          currentChoice.targets.length === 0 &&
          (intent.action === "share_live" || intent.action === "share_private" || intent.action === "share_options" || intent.action === "ask")
        }
        onSelectTarget={selectChoice}
        onChoosePublicLink={() => {
          setIntent({ ...intent, action: "share_public", people: undefined, circles: undefined });
          setStage("public-share");
        }}
        onChooseConnections={() => {
          setDualShareStep("connections");
          setChoices(null);
          setSelected([]);
          setStage("private-picker");
          void loadLocationChatDirectory(ownerId, token).catch(() => undefined);
        }}
        onCancel={dismiss}
      />
    ) : null}
    {!paused && allowReview && stage === "review" && plans?.length && !failedLabels.length && staleReview ? (
      <LocationChatSend host={sendHost}
        label="Try again" busy={busy}
        onSend={reprepareStaleReview}
        onCancel={dismiss} />
    ) : null}
    {!paused && allowReview && stage === "review" && reviewedText && plans?.length && !staleReview && !failedLabels.length &&
      conversationalConfirmLabel ? <LocationChatSend host={sendHost}
        label={conversationalConfirmLabel} busy={busy}
        onSend={() => { setMembersPage(null); void withPending(version => commit(version)); }}
        onCancel={dismiss}
        footer={
          <>
            {isPublish(intent.action) && previewAddress && compactChatAreaPreview(previewAddress) !== previewAddress ? (
              <button
                type="button"
                onClick={() => setShowExactReviewAddress((prev) => !prev)}
                data-testid="location-chat-toggle-exact-address"
                className="text-xs font-medium text-[color:var(--app-accent)] underline underline-offset-2"
              >
                {showExactReviewAddress ? "Hide exact address" : "Show exact address"}
              </button>
            ) : null}
            {asksWithoutQuestion ? <AlwaysAllowToggle ownerId={ownerId} category="location_requests" /> : null}
          </>
        } /> : null}
    {askedByItself && settled.length ? <AutoAllowedNote ownerId={ownerId} category="location_requests" /> : null}
    {!paused && allowReview && inRecovery && recoveryConfirmLabel ? (
      <LocationChatSend host={sendHost}
        label={recoveryConfirmLabel} busy={busy}
        onSend={() => { void withPending(recoverConversation); }}
        onCancel={dismiss} />
    ) : null}
    {!paused && allowReview && stage === "cancelled" && cancelledActiveShares.length > 0 ? (
      <LocationChatSend
        host={sendHost}
        label={
          cancelledActiveShares.length === 1
            ? `Stop sharing with ${cancelledActiveShares[0]!.label}`
            : "Stop all active shares"
        }
        busy={stoppingCancelledShares}
        onSend={stopCancelledActiveShares}
      />
    ) : null}
    {!paused && allowReview && viewCanOfferAsk && currentChoice ? (
      <LocationChatSend host={sendHost}
        label={`Ask ${currentChoice.label}`} busy={busy}
        onSend={() => switchViewToAsk(currentChoice.label)}
        onCancel={dismiss} />
    ) : null}
    {hasThreeTierActions && !embedThreeTierInChoicePills ? (
      <DualModeInlineActions
        host={sendHost}
        testId="location-chat-three-tier-actions"
        ariaLabel="Connection and invite actions"
      >
        {threeTierActionButtons}
        {threeTierStatusNotice}
      </DualModeInlineActions>
    ) : null}
    {stage === "settled" &&
    !error &&
    !standaloneStatus &&
    !createdSuggestedCircleName &&
    (intent.action === "share_live" || intent.action === "share_pin") &&
    delivered.length >= 2 &&
    selected.length >= 2 &&
    selected.every((target) => Boolean(target.personUserId) && !target.circleId) ? (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={creatingSuggestedCircle}
          onClick={async () => {
            if (!token || creatingSuggestedCircle) return;
            setCreatingSuggestedCircle(true);
            try {
              const names = selected.map((target) => target.label.split(" ")[0] || target.label);
              const circleName = names.slice(0, 2).join(" & ");
              const created = await OneLocationService.createNamedCircle({
                vaultOwnerToken: token,
                name: circleName,
                kind: "other",
              });
              const userIds = selected
                .map((target) => target.personUserId)
                .filter((id): id is string => Boolean(id));
              if (userIds.length) {
                await OneLocationService.addNamedCircleMembers({
                  vaultOwnerToken: token,
                  circleId: created.id,
                  inviteeUserIds: userIds,
                });
              }
              setCreatedSuggestedCircleName(created.name);
              announce();
            } catch (caught) {
              setError(errorMessage(caught));
            } finally {
              setCreatingSuggestedCircle(false);
            }
          }}
          className="inline-flex min-h-10 items-center rounded-full border border-border/70 bg-background px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        >
          {creatingSuggestedCircle ? "Creating Circle" : "Create Circle with them"}
        </button>
      </div>
    ) : null}
    {stage === "settled" &&
    withdrawableRequests.some((req) => !withdrawnLocationRequestIds.has(req.requestId)) ? (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {withdrawableRequests
          .filter((req) => !withdrawnLocationRequestIds.has(req.requestId))
          .map((req) => (
          <button
            key={req.requestId}
            type="button"
            disabled={withdrawingRequestId !== null}
            onClick={async () => {
              if (!token || withdrawingRequestId) return;
              setWithdrawingRequestId(req.requestId);
              try {
                await OneLocationService.withdrawRequest({
                  vaultOwnerToken: token,
                  requestId: req.requestId,
                });
                markLocationRequestWithdrawn(req.requestId);
                setWithdrawableRequests((prev) => prev.filter((item) => item.requestId !== req.requestId));
                if (companionAskSummary) {
                  setCompanionAskSummary(`Withdrew your location request to ${req.label}.`);
                } else {
                  setStandaloneStatus(`Withdrew your location request to ${req.label}.`);
                }
                announce();
              } catch (caught) {
                setError(errorMessage(caught));
              } finally {
                setWithdrawingRequestId(null);
              }
            }}
            className="inline-flex min-h-9 items-center rounded-full border border-border/70 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {withdrawingRequestId === req.requestId
              ? "Withdrawing"
              : `Withdraw request to ${req.label}`}
          </button>
        ))}
      </div>
    ) : null}
    {stage === "settled" && isReadList(intent.action) && activityPage.hasPages ? (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {listPage > 0 ? (
          <button
            type="button"
            onClick={() => setListPage((page) => Math.max(0, page - 1))}
            className="inline-flex min-h-9 items-center rounded-full border border-border/70 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            Previous
          </button>
        ) : null}
        {activityPage.end < activityPage.total ? (
          <button
            type="button"
            onClick={() => setListPage((page) => page + 1)}
            className="inline-flex min-h-9 items-center rounded-full border border-border/70 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            Show next page
          </button>
        ) : null}
      </div>
    ) : null}
    {stage === "settled" &&
    intent.action === "list_requests" &&
    (choices?.[0]?.targets ?? []).some(
      (item) => item.request?.requesterUserId === ownerId && item.request?.status === "pending" && item.requestId,
    ) ? (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {(choices?.[0]?.targets ?? [])
          .filter(
            (item) =>
              item.request?.requesterUserId === ownerId &&
              item.request?.status === "pending" &&
              Boolean(item.requestId),
          )
          .slice(0, 4)
          .map((item) => (
            <button
              key={item.requestId}
              type="button"
              disabled={withdrawingRequestId !== null}
              onClick={async () => {
                if (!token || !item.requestId || withdrawingRequestId) return;
                setWithdrawingRequestId(item.requestId);
                try {
                  await OneLocationService.withdrawRequest({
                    vaultOwnerToken: token,
                    requestId: item.requestId,
                  });
                  markLocationRequestWithdrawn(item.requestId);
                  setChoices((prev) =>
                    prev
                      ? prev.map((choice) => ({
                          ...choice,
                          targets: choice.targets.map((target) =>
                            target.requestId === item.requestId
                              ? { ...target, detail: "Withdrawn", request: target.request ? { ...target.request, status: "cancelled" } : target.request }
                              : target,
                          ),
                        }))
                      : prev,
                  );
                  announce();
                } catch (caught) {
                  setError(errorMessage(caught));
                } finally {
                  setWithdrawingRequestId(null);
                }
              }}
              className="inline-flex min-h-9 items-center rounded-full border border-border/70 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              {withdrawingRequestId === item.requestId
                ? "Withdrawing"
                : `Withdraw ${item.label}`}
            </button>
          ))}
      </div>
    ) : null}
    {viewDecryptError ? <p role="alert" className="mt-2 text-sm text-destructive">{viewDecryptError}</p> : null}
    {settled.filter(plan => plan.action === "view").map(plan => {
      const { id } = snapshotFor(state, plan);
      if (id && hiddenViewIds.includes(id)) return null;
      const point = id && points[id];
      return point ? <InlineLocationMap key={plan.planId} point={point} token={token} ownerId={ownerId}
        label={plan.personDisplayLabel || "Shared location"} /> : null;
    })}
  </>;
  if (!allowReview && stage === "cancelled" && !settled.length) return null;
  if (stage === "loading") return <LocationChatActionCard model={{ phase: "result", title: titles[intent.action], status: "Getting Location details" }} busy />;
  if (stage === "error") return <LocationChatActionCard model={{
    phase: "recovery", title: titles[intent.action], error,
    actions: [{ id: "retry", label: "Try again", variant: "primary" }],
  }} onRecover={() => setRetryRevision((value) => value + 1)} />;
  if (stage === "workspace" && allowReview) {
    const workspaceMode = proposal.action === "manage_circles" ? "circles" : proposal.action === "manage_places" ? "saved_places"
      : proposal.action === "manage_ratings" ? "ratings" : proposal.action === "manage_contacts" ? "contacts" : "settings";
    const needsVaultKey = workspaceMode === "circles" || workspaceMode === "saved_places" || workspaceMode === "ratings";
    const initialPlaceDraft =
      workspaceMode === "saved_places" &&
      proposal.placeOp !== "delete" &&
      (proposal.placeLabel || (proposal.placeLatitude != null && proposal.placeLongitude != null))
        ? {
            label: proposal.placeLabel,
            latitude: proposal.placeLatitude,
            longitude: proposal.placeLongitude,
          }
        : undefined;
    const initialDeletePlaceLabel =
      workspaceMode === "saved_places" && proposal.placeOp === "delete"
        ? proposal.placeLabel
        : undefined;
    return !needsVaultKey || vaultKey ? <LocationChatWorkspace
      {...childConversation}
      sendHost={sendHost}
      mode={workspaceMode}
      ownerId={ownerId} token={token} vaultKey={vaultKey ?? ""} onBack={completeWorkspace} onChanged={announce}
      onFinished={reportChildFinished}
      autoApprovalIntent={proposal.action === "enable_auto_approve" ? "enable" : proposal.action === "disable_auto_approve" ? "disable" : undefined}
      autoApprovalHours={proposal.action === "enable_auto_approve" ? proposal.durationHours : undefined}
      autoExecute={proposal.autoExecute === true}
      suggestedAutoApprovalCircles={proposal.action === "enable_auto_approve" ? proposal.circles : undefined}
      suggestedCircleName={proposal.circles?.[0]} suggestedPersonName={proposal.people?.[0]}
      initialPlaceDraft={initialPlaceDraft}
      initialDeletePlaceLabel={initialDeletePlaceLabel} /> :
      <UnlockLocationCard onUnlock={onUnlock} />;
  }
  if (stage === "links" && allowReview) return <LocationChatPublicLinks {...childConversation}
    sendHost={sendHost}
    ownerId={ownerId} token={token} loadState={loadState} onChanged={announce} onBack={dismiss}
    onFinished={reportChildFinished}
    onCreate={() => { setIntent({ ...proposal, action: "share_public" }); setStage("public-share"); }} />;
  if (stage === "check-in" && allowReview) return <LocationChatCheckIn
    proposal={proposal} ownerId={ownerId} token={token} vaultKey={vaultKey} capturePoint={() => capturePoint(token)}
    sendHost={sendHost}
    onBack={dismiss} onChanged={announce} onFinished={reportChildFinished}
    onContinuationChange={(next) => onContinuationChange?.(proposal.id, next)}
    onConversationText={childConversation.onConversationText}
    onConversationReply={childConversation.onConversationReply}
    renderPoint={(point) => <InlineLocationMap point={point} ownerId={ownerId} token={token} label="You" />} />;
  if (stage === "self-location" && !allowReview && preview) {
    return (
      <LocationChatActionCard
        model={{
          phase: "result",
          title: "Your current location",
          description: previewAddress ?? undefined,
          mode: "current",
          updatedAt: preview.capturedAt,
        }}
        map={<InlineLocationMap point={preview} ownerId={ownerId} token={token} label="You" />}
      />
    );
  }
  if (stage === "self-location" && allowReview) {
    const busSnapshot = !preview ? LocationBus.getState().snapshot : null;
    const effectivePreview: PlainLocationPoint | null =
      preview ??
      (busSnapshot &&
      Number.isFinite(busSnapshot.latitude) &&
      Number.isFinite(busSnapshot.longitude)
        ? {
            latitude: busSnapshot.latitude,
            longitude: busSnapshot.longitude,
            accuracyM: busSnapshot.accuracyM,
            capturedAt: busSnapshot.capturedAt,
            sourcePlatform: busSnapshot.sourcePlatform ?? "web",
          }
        : null);
    const selfLocationError = error
      ? permissionIssue === "denied" || permissionIssue === "services-off"
        ? `${error} Turn on Location access for this device or browser, then try again.`
        : error
      : undefined;
    return <>
    <LocationChatActionCard model={{
      phase: "result",
      title: "Your current location",
      description: previewAddress ?? (!effectivePreview ? "Shows your current position privately in this chat. Nothing is shared with anyone." : undefined),
      mode: "current",
      updatedAt: effectivePreview?.capturedAt,
      error: selfLocationError,
      actions: [{ id: "capture", label: effectivePreview ? "Refresh location" : "Show current location", variant: "primary" },
        { id: "cancel", label: "Close" }],
    }} busy={busy} onRecover={(action, event) => {
      if (action === "cancel") { dismiss(); return; }
      if (!event.nativeEvent.isTrusted) return;
      void withPending(async (version) => {
        const point = await capturePoint(token);
        if (!stillCurrent(version)) return;
        setPreview(point);
        setPreviewAddress(null);
        if (typeof OneLocationService.reverseGeocode === "function") {
          void Promise.resolve(
            OneLocationService.reverseGeocode({
              vaultOwnerToken: token,
              lat: point.latitude,
              lng: point.longitude,
            }),
          )
            .then((place) => {
              if (!stillCurrent(version) || !place) return;
              const name = place.name?.trim() || "";
              const formatted = place.formattedAddress?.trim() || "";
              const resolved =
                name && formatted && !formatted.toLowerCase().startsWith(name.toLowerCase())
                  ? `${name} · ${formatted}`
                  : formatted || name || null;
              if (resolved) setPreviewAddress(resolved);
            })
            .catch(() => undefined);
        }
      });
    }} map={effectivePreview ? <InlineLocationMap point={effectivePreview} ownerId={ownerId} token={token} label="You" /> : undefined} />
    <LocationChatPermissionRecovery issue={permissionIssue} />
  </>;
  }

  function renderRecord(plan: MainLocationPlan, display?: MainLocationTarget) {
    const snapshot = snapshotFor(state, plan);
    const { id } = snapshot;
    const grant = snapshot.grant ?? (!state ? display?.grant : undefined);
    const request = snapshot.request ?? (!state ? display?.request : undefined);
    const rawLabel = plan.personDisplayLabel || (grant?.ownerUserId === ownerId ? grant?.recipientDisplayName : grant?.ownerDisplayName) || "Location";
    const label = stripUniqueMaskedPhone(rawLabel, [rawLabel]);
    const incoming = grant?.recipientUserId === ownerId;
    const queued = Boolean(id && hasQueuedLocationStop(ownerId, id));
    const active = grant?.status === "active" && (!grant.expiresAt || Date.parse(grant.expiresAt) > now);
    const point = id && active && online && incoming ? points[id] : null;
    const liveStatus = plan.action === "view" && incoming
      ? !point ? "Waiting for a location update"
        : liveFreshness(point.capturedAt, now, 60_000).state === "paused" ? "Last known location" : "Live"
      : "Live";
    const actionButtons = request?.status === "pending" && request.ownerUserId === ownerId
      ? [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }]
      : request?.status === "pending" && request.requesterUserId === ownerId
        ? [{ id: "withdraw_request", label: "Cancel request" }]
        : active && incoming
          ? [{ id: "view", label: "View location" }, ...(grant.shareKind !== "pin" && grant.expiresAt ? [{ id: "ask_extension", label: "Ask for more time" }] : [])]
          : active
            ? [...(grant.shareKind !== "pin"
              ? [{ id: "set_duration", label: "Change end time" }, ...(grant.expiresAt ? [{ id: "extend", label: "Add time" }] : [])] : [])]
            : [];
    const requesting = plan.action === "ask" || plan.action === "ask_extension";
    const status = queued ? "Stopped on this device. Waiting to sync." : request
      ? request.status === "pending" && request.ownerUserId !== ownerId ? "Waiting for a response" : formatRequestStatusLabel(request.status)
      : grant ? active ? grant.shareKind === "pin" ? "Current pin" : liveStatus : grant.status === "revoked" ? "Stopped" : "Ended"
        : plan.action === "stop" ? "Stopped" : requesting ? "Request sent"
          : state && id ? "Location no longer available"
          : plan.action === "view" ? "Waiting for a location update"
            : plan.action === "decline" ? "Declined" : plan.action === "approve" ? "Approved"
              : isPublish(plan.action) ? "Sent" : "Updated";
    const phase: "active" | "result" = active && !queued && grant?.shareKind !== "pin" ? "active" : "result";
    const recordFacts = request?.requestedAt && Number.isFinite(Date.parse(request.requestedAt))
      ? [{ label: "Sent", value: new Date(request.requestedAt).toLocaleString() }]
      : undefined;
    const model: LocationChatActionModel = {
      phase,
      mode: grant?.shareKind === "pin" || plan.action === "share_pin" ? "current" : grant ? "live" : undefined,
      title: display?.request
        ? "Location request"
        : plan.action === "stop" && phase === "result"
          ? "Sharing stopped"
          : titles[plan.action],
      subject: { label },
      status,
      ...(recordFacts ? { facts: recordFacts } : {}),
      endAt: grant?.expiresAt ?? plan.nextExpiresAt,
      untilStopped: grant?.durationMode === "until_stopped",
      updatedAt: point?.capturedAt,
      actions: queued ? [] : actionButtons,
      canStop: Boolean(active && !queued && !incoming && grant),
    };
    return <LocationChatActionCard key={plan.planId} model={model}
      onStop={(event) => {
        if (!event.nativeEvent.isTrusted || !grant || !ownerId || !token || queued) return;
        if (online) {
          follow("stop", { label, grant, grantId: grant.id, personUserId: grant.recipientUserId });
          return;
        }
        queueLocationStop(ownerId, grant.id);
        void flushLocationStops(ownerId, token).catch(() => undefined);
      }}
      onRecover={(action, event) => {
        if (!event.nativeEvent.isTrusted) return;
        if (action === "withdraw_request" && request?.id && token) {
          void withPending(async () => {
            await OneLocationService.withdrawRequest({ vaultOwnerToken: token, requestId: request.id });
            announce();
          });
          return;
        }
        follow(action as MainLocationAction, {
          label, grant, request, grantId: grant?.id ?? undefined, requestId: request?.id ?? undefined,
          personUserId: incoming ? grant?.ownerUserId : grant?.recipientUserId,
        });
      }}
      map={point ? <InlineLocationMap point={point} ownerId={ownerId!} token={token!} label={label} /> : undefined}
    />;
  }

  const results = settled.map((plan) => renderRecord(plan));
  if (stage === "share-menu") return <LocationChatActionCard model={{
    phase: "recovery", title: "Share your location", description: "Who should be able to open your location?",
    actions: [{ id: "private", label: "Share privately", variant: "primary" }, { id: "public", label: "Create a public link" }],
  }} onRecover={(action) => setStage(action === "private" ? "private-picker" : "public-share")} />;
  if (stage === "private-picker") return <LocationChatSharePicker token={token} ownerId={ownerId} busy={busy} error={error}
    suggestedPeople={proposal.people} suggestedCircles={proposal.circles}
    onSelectionChange={setPickerDraft}
    initialMode={proposal.action === "ask" ? "ask" : "share_live"} onBack={backToSharing}
    onContinue={(action, targets) => {
      void withPending((version) => start({
        ...proposal, action, people: undefined, circles: undefined,
      }, targets, version));
    }} />;
  if (stage === "public-share") {
    if (!allowReview) {
      if (conversational) return null;
      return (
        <LocationChatActionCard
          model={{
            phase: "result",
            title: "Public location link",
            status: isLocationProposalDismissed(ownerId, proposal.id)
              ? "Cancelled. No public link was created."
              : "Proposed in an earlier turn.",
          }}
        />
      );
    }
    const resolvedIntendedAudience =
      proposal.intendedAudience?.trim() ||
      [...(proposal.people ?? []), ...(proposal.circles ?? [])].filter(Boolean).join(", ") ||
      undefined;
    return <LocationChatPublicShare {...childConversation} sendHost={sendHost} token={token} ownerId={ownerId} proposalId={proposal.id} allowReview={allowReview} initialHours={publicDraftHours ?? proposal.durationHours}
      linkLabel={proposal.placeLabel?.trim() || proposal.taskLabel?.trim() || undefined}
      intendedAudience={resolvedIntendedAudience}
      onCancelled={() => {
        markLocationProposalDismissed(ownerId, proposal.id);
        setStage("cancelled");
        onReviewFinished?.(proposal.id, true, "cancelled");
      }}
      onSharePrivately={() => {
        setIntent({
          ...intent,
          action: "share_live",
          circles: resolvedIntendedAudience ? [resolvedIntendedAudience] : undefined,
          people: undefined,
        });
        setStage("private-picker");
      }}
      onDurationChange={(minutes) => setPublicDraftHours(minutes / 60)}
      onFinished={reportChildFinished}
      loadState={loadState} capture={async () => {
        const settings = await getLocationAccountSettings(token);
        if (settings.sharing_state === "on") return capturePoint(token, false, undefined, true);
        setIntent({ ...proposal, action: "share_public" });
        setSelected([]);
        setStage(settings.sharing_state === "off" ? "sharing-off" : "setup-offer");
        throw new Error("Location sharing requires setup.");
      }} messageForError={errorMessage} onChanged={announce} onBack={backToSharing}
      renderPoint={(point) => <InlineLocationMap point={point} ownerId={ownerId} token={token} label="You" />} />;
  }
  if (stage === "setup") return <>{results}</>;
  if (stage === "setup-offer" || stage === "sharing-off" || stage === "device-paused" || stage === "device-permission") return <>{results}<LocationChatActionCard model={{
    phase: "recovery", title: stage === "setup-offer" ? "Set up Location" : stage === "device-paused" ? "Location updates are paused"
      : stage === "device-permission" ? "Device location" : "Location sharing is off",
    description: stage === "setup-offer" ? "Review your sharing consent and device permissions here, then continue with this action."
      : stage === "device-paused" ? "Resuming updates can also restart any active shares on this device."
        : stage === "device-permission" ? "Check whether this device can get your location."
          : "Turn on Location sharing in Hussh to continue.",
    actions: [{ id: "enable", label: stage === "setup-offer" ? "Start setup" : stage === "device-paused" ? "Resume updates"
      : stage === "device-permission" ? "Check device location" : "Turn on sharing", variant: "primary" }, { id: "cancel", label: "Cancel" }],
    error,
  }} busy={busy} onRecover={(action, event) => {
    if (action === "cancel") { dismiss(); return; }
    if (!event.nativeEvent.isTrusted) return;
    if (stage === "setup-offer") { setStage("setup"); return; }
    void withPending(async (version) => {
      if (stage === "device-paused" || stage === "device-permission") {
        if (stage === "device-permission") {
          await enableChatDeviceLocation(() => stillCurrent(version));
          if (!stillCurrent(version)) return;
          setStandaloneStatus("Device location is available.");
          setStage("settled");
          return;
        }
        await enableChatDeviceLocation(() => stillCurrent(version));
        if (!stillCurrent(version)) return;
        const currentSettings = await getLocationAccountSettings(token);
        if (!stillCurrent(version)) return;
        if (currentSettings.is_paused) {
          const resumed = await resumeLocationUpdates(token);
          if (!stillCurrent(version)) return;
          LocationAccountSettingsResource.write(ownerId, resumed);
        }
        updateOneLocationControlState(ownerId, (current) => ({ ...current, paused: false }));
        announce();
      } else {
        try {
          const outcome = await updateLocationAccountSettings(token, { sharingState: "on" });
          if (!stillCurrent(version)) return;
          LocationAccountSettingsResource.write(ownerId, outcome.settings);
        } catch (caught) {
          if (!stillCurrent(version)) return;
          if (apiErrorCode(caught) !== "LOCATION_SHARING_CONSENT_REQUIRED") throw caught;
          setStage("setup");
          return;
        }
      }
      await continueAfterRecovery(version);
    });
  }} /><LocationChatPermissionRecovery
    issue={permissionIssue}
    autoResume={stage === "device-permission"}
  /></>;
  const retryOrReview = (durationMinutes?: number, durationMode?: "timed" | "until_stopped") => withPending((version) => prepare({
    ...intent, durationHours: durationMinutes ? durationMinutes / 60 : undefined,
    durationMode: durationMode ?? "timed",
  }, selected, version));
  if (stage === "cancelled") {
    if (cancelledActiveShares.length > 0) {
      return (
        <LocationChatActionCard
          model={{
            phase: "recovery",
            title: titles[intent.action],
            description: formatCancelledActiveSharesMessage(cancelledActiveShares),
            actions: [
              {
                id: "stop-active",
                label:
                  cancelledActiveShares.length === 1
                    ? `Stop sharing with ${cancelledActiveShares[0]!.label}`
                    : "Stop all active shares",
                variant: "primary",
              },
            ],
            error,
          }}
          busy={stoppingCancelledShares}
          onRecover={(actionId) => {
            if (actionId === "stop-active") stopCancelledActiveShares();
          }}
        />
      );
    }
    return <LocationChatActionCard model={{ phase: "result", title: titles[intent.action], status: "Cancelled" }} />;
  }
  if (stage === "settled" && standaloneStatus) {
    return <LocationChatActionCard model={{ phase: "result", title: titles[intent.action], status: standaloneStatus }} />;
  }
  if (stage === "choose" && choices?.length) {
    const group = currentChoice ?? choices[0];
    if (!group) return null;
    const items = group.targets;
    if (!items.length && intent.shareMode === "task_bound") {
      return <LocationChatActionCard model={{
        phase: "recovery",
        title: "Not a Hussh connection",
        subject: { label: group.label },
        description: `${group.label} isn’t in your Hussh connections. You can create a revocable 2-hour public link to share for this pickup instead.`,
        actions: [{ id: "public_fallback", label: "Create 2-hour revocable link", variant: "primary" }, { id: "cancel", label: "Cancel" }],
      }} busy={busy} onRecover={(actionId, event) => {
        if (actionId === "cancel") { dismiss(); return; }
        if (!event.nativeEvent.isTrusted) return;
        setPublicDraftHours(2);
        setIntent({ ...intent, action: "share_public", durationHours: 2 });
        setStage("public-share");
      }} />;
    }
    if (!items.length && intent.action === "view" && intent.people?.length) {
      return <LocationChatActionCard model={{
        phase: "recovery", title: "No active share", subject: { label: group.label },
        actions: [{ id: "ask", label: "Ask for location", variant: "primary" }],
        description: error,
      }} busy={busy} onRecover={(_, event) => {
        if (!event.nativeEvent.isTrusted) return;
        void withPending(async (version) => {
          const next = { ...intent, action: "ask" as const, id: proposal.id };
          const resolved = await resolveMainLocationChoices({ token, ownerId, proposal: next, loadState });
          if (!stillCurrent(version)) return;
          setIntent(next); setSelected([]); setChoices(resolved); setStage("choose");
        });
      }} />;
    }
    return <>
      {results}
      <LocationChatActionCard key={`pick-${chooseIndex}`} model={{
        phase: items.length ? "review" : "recovery", title: titles[intent.action],
        description: items.length ? undefined : group.unavailableReason ?? `No eligible match for ${group.label}. Try a name as it appears in your connections.`,
        ...(items.length ? { confirmLabel: "Continue", choiceLabel: group.label, choices: items.map((item, index) => ({
          id: String(index), label: item.label, detail: item.detail,
        })) } : group.emptyCircle ? {
          actions: [
            {
              id: "add-members",
              label: `Add members to ${group.emptyCircle.name}`,
              variant: "primary" as const,
              href: `${ROUTES.ONE_LOCATION}?tab=people&action=circle&circleId=${encodeURIComponent(group.emptyCircle.id)}`,
            },
            { id: "cancel", label: "Cancel" },
          ],
        } : {}),
        ...(error ? { description: error } : {}),
      } as LocationChatActionModel} busy={busy} onDismiss={dismiss} onRecover={(actionId) => {
        if (actionId === "cancel") dismiss();
      }} onConfirm={({ choiceId }) => {
        const target = items[Number(choiceId)];
        if (!target) return;
        selectChoice(target);
      }} />
    </>;
  }
  if (stage === "terms") return <>
    {results}
    <LocationChatActionCard key={intent.id} model={{
      phase: "review", title: titles[intent.action], subject: { label: selected.map((item) => item.label).join(", ") },
      confirmLabel: "Review", description: error,
      duration: {
        kind: intent.action === "extend" || intent.action === "ask_extension" ? "extension" : "duration",
        options: intent.action === "share_live" ? initialDurations : editDurations,
        currentEndAt: selected.length === 1 ? selected[0]?.grant?.expiresAt : undefined,
        allowUntilStopped: intent.action === "set_duration",
      },
    }} busy={busy} onDismiss={dismiss}
      onConfirm={({ durationMinutes, durationMode }) => { void retryOrReview(durationMinutes, durationMode); }} />
  </>;

  const first = plans?.[0];
  if (stage === "review" && plans && first) {
    const fallbackLabel = first.personDisplayLabel ? stripUniqueMaskedPhone(first.personDisplayLabel, [first.personDisplayLabel]) : "Location";
    const label = selected.map((item) => item.label).join(", ") || fallbackLabel;
    const end = plans.length === 1 ? first.nextExpiresAt ?? undefined : undefined;
    const oldEnd = plans.length === 1 ? first.currentExpiresAt : null;
    const effectiveShareMode = first.shareMode ?? intent.shareMode ?? "live";
    const effectivePrecision = first.precision ?? intent.precision ?? null;
    const isExactOverride = effectivePrecision === "precise" && accountPrecision === "approximate";
    const facts = [
      ...(effectiveShareMode === "static_pin"
        ? [{ label: "Mode", value: "Sent once · Will not update" }]
        : effectiveShareMode === "task_bound"
          ? [{ label: "Mode", value: first.taskLabel || intent.taskLabel ? `Task-bound · ${first.taskLabel ?? intent.taskLabel}` : "Task-bound (max 6h)" }]
          : []),
      ...(effectivePrecision === "city"
        ? [{ label: "Precision", value: "City-level only (~10 km)" }]
        : effectivePrecision === "approximate"
          ? [{ label: "Precision", value: "Approximate (~1 km)" }]
          : isExactOverride
            ? [{ label: "Precision override", value: "Exact location for this share only (your default stays approximate)" }]
            : []),
      ...(first.startsAt ? [{ label: "Starts", value: new Date(first.startsAt).toLocaleString() }] : []),
      ...(intent.includeEta ? [{ label: "ETA", value: "Live arrival ETA included" }] : []),
      ...(intent.autoStopOnArrival && intent.destination ? [{ label: "Auto-stop", value: `Automatically stops on arrival at ${intent.destination}` }] : []),
      ...(first.durationMode === "until_stopped" ? [{ label: "Duration", value: "Until you stop" }]
        : effectiveShareMode !== "static_pin" && first.durationHours ? [{ label: intent.action === "extend" || intent.action === "ask_extension" ? "Extra time" : "Duration",
          value: `${Math.round(first.durationHours * 60)} minutes` }] : []),
      ...(plans.length > 1 ? [{ label: "Recipients", value: plans.map((item) => item.personDisplayLabel ||
        selected.find((target) => target.personUserId === item.personUserId)?.label || "Circle member").join(", ") }] : []),
      ...(failedLabels.length ? [{ label: "Couldn’t prepare", value: failedLabels.join(", ") }] : []),
    ];
    return <>
      {results}
      <LocationChatActionCard key={first.planId} model={{
        phase: "review", title: effectiveShareMode === "static_pin" ? "Send current location" : titles[intent.action], subject: { label }, facts, endAt: end, currentEndAt: oldEnd || undefined,
        mode: intent.action === "share_live" ? (effectiveShareMode === "static_pin" ? "current" : "live") : undefined,
        description: error ?? (isExactOverride
          ? "Confirming shares your exact coordinates for this share only; your account default remains approximate."
          : effectiveShareMode === "static_pin"
            ? "Sends one static snapshot of where you are right now. It will not update as you move."
            : intent.action === "share_live"
              ? Capacitor.isNativePlatform() ? "Background updates depend on this device’s Location permissions." : "Keep this page visible to publish live updates."
              : intent.action === "ask_extension" ? "The current end time stays in effect while approval is pending." : undefined),
        confirmLabel: staleReview ? "Review again" : titles[intent.action],
        confirmTone: intent.action === "stop" || intent.action === "decline" ? "destructive" : "default",
        error: !online && intent.action !== "stop" ? "You’re offline." : undefined,
      }} busy={busy} onDismiss={dismiss} onConfirm={(_, event) => {
        if (!event.nativeEvent.isTrusted) return;
        if (!online && intent.action === "stop") {
          for (const plan of plans) {
            if (!plan.grantId) continue;
            queueLocationStop(ownerId, plan.grantId);
          }
          setSettled((rows) => [...rows, ...plans]);
          setStage("settled");
          return;
        }
        void withPending(async (version) => {
          if (staleReview) {
            await prepare({ ...intent, attemptId: crypto.randomUUID() }, plans.map((plan) => ({
              label: plan.personDisplayLabel || "Recipient", personUserId: plan.personUserId ?? undefined,
              grantId: plan.grantId ?? undefined, requestId: plan.requestId ?? undefined,
              circleId: plan.circleId ?? undefined,
            })), version);
            return;
          }
          await commit(version);
        });
      }} />
      <LocationChatPermissionRecovery
        issue={permissionIssue}
        autoResume={Boolean(plans?.length)}
        onOpenSettings={() => {
          if (plans?.length) {
            autoResumeCommitOnGrantRef.current = true;
          }
        }}
      />
    </>;
  }

  if (isReadList(intent.action)) {
    const listed = choices?.[0]?.targets ?? [];
    if (!listed.length) return <LocationChatActionCard model={{
      phase: "result", title: titles[intent.action], status: "Nothing to show yet.",
    }} />;
    return <div aria-label={titles[intent.action]} className="space-y-2">
      {listed.map((target) => {
        if (target.publicInviteId || target.nearbyCheckInId) {
          return (
            <LocationChatActionCard
              key={target.publicInviteId ?? target.nearbyCheckInId}
              model={{
                phase: "active",
                mode: target.nearbyCheckInId ? "current" : "live",
                title: target.nearbyCheckInId ? "Nearby check-in" : "Temporary public link",
                subject: { label: target.label, detail: target.detail },
                status: "Active",
              }}
            />
          );
        }
        const recordId = target.grantId ?? target.requestId;
        if (!recordId) return null;
        const action = target.request ? "ask"
          : target.grant?.recipientUserId === ownerId ? "view"
            : target.grant?.shareKind === "pin" ? "share_pin" : "share_live";
        return renderRecord({
          planId: recordId, status: "executed", action,
          grantId: target.grantId, requestId: target.requestId, personDisplayLabel: target.label,
        }, target);
      })}
    </div>;
  }
  return <>{results}{failedLabels.length ? <p role="status" className="text-sm text-muted-foreground">Couldn’t prepare for {failedLabels.join(", ")}.</p> : null}</>;
}
