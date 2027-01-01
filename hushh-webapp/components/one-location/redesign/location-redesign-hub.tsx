"use client";

import { useNativeWorkspaceEvent } from "@/lib/capacitor/use-native-workspace-handoff";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";


/**
 * LocationRedesignHub — mobile-first re-skin of the One Location feature.
 *
 * Figma source of truth: one_location_final_fixed_clean_navigation (node 10:1054),
 * Focused mobile screens organised around three hub tabs (Now | People | Links)
 * plus focused, full-screen task flows (Share / Ask / Invite / Public location link).
 *
 * STRICTLY PRESENTATION + LOCAL VIEW-ROUTING.
 * - All data and every action handler are passed in via `vm` from the existing
 *   page component (hushh-webapp/app/one/location/page.tsx). This component does
 *   NOT call services, encrypt, or mutate consent state. It only renders and
 *   delegates to the existing handlers, so the feature's functionality, consent
 *   gating, analytics, and crypto are unchanged.
 * - The Location hub owns the visible tab strip directly under its module
 *   header. It still consumes the central registry so labels, destinations,
 *   selection, swipes, and deep links cannot drift from the shared top shell.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { hasReservedOfferPrefill } from "@/lib/pkm/reserved-offer";
import {
  captureProductAttempt,
  type ProductAttempt,
} from "@/lib/observability/product-activity-client";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { isNative, getPlatform } from "@/lib/capacitor/platform";
import { resolveLocationRecoveryGuide } from "@/lib/one-location/location-permission-recovery";

import {
  Loader2,
  ContactsBookIcon,
  Copy,
  Link2,
  Pencil,
  RefreshCw,
  Share2,
  Check,
  ShieldCheck,
  UserRoundPlus,
  UsersRound,
  ChevronDown,
  ChevronRight,
  X,
} from "@/components/icons";

import {
  requestRecipientStatus,
  type RequestRecipientStatus,
} from "@/lib/one-location/request-recipient-status";
import { SmsTextIcon } from "@/components/one-location/redesign/sms-text-icon";
import { isLocationRequestPending } from "@/lib/one-location/request-expiry";
import { filterPeopleByQuery } from "@/lib/one-location/people-search";
import {
  formatPhoneLastFourHint,
  hasHumanPersonName,
} from "@/lib/connections/person-label";
import { isSmsTriggeredGrant } from "@/lib/one-location/notifications";
import {
  formatLocationDurationLabel,
  formatLocationRemaining,
  locationApproveActionLabel,
  locationAskPromptLine,
} from "@/lib/one-location/duration-copy";
import {
  grantLaneLabel,
  groupGrantsByCounterpart,
  type OneLocationGrantLaneGroup,
} from "@/lib/one-location/grant-lanes";
import {
  formatExpiresAtLabel,
  formatLocationPrecisionLabel,
  formatShareEndsAt,
  parseTimestamp,
  resolveEffectiveGrantPrecision,
  summarizeActiveSharesPrecision,
} from "@/lib/one-location/share-countdown";
import {
  resolveShareDurationHours,
  shareReplacementsLosingTime,
} from "@/lib/one-location/share-replacement";
import {
  ManageConnectionsIcon,
} from "@/components/icons/ui/people-action-icons";
import { FlowActionGroup } from "@/components/app-ui/flow-actions";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogContent as UnscopedStopAllDialogContent,
  AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter,
  AlertDialogCancel, AlertDialogAction,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import {
  Dialog,
  DialogContent as UnscopedDialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LocationPermissionRecoveryCard } from "@/components/one-location/location-permission-recovery-card";
import {
  FormLabel,
  MediumRowLabel,
  RowDescription,
  RowLabel,
  SectionLabel,
  TrailingValue,
} from "@/components/app-ui/typography";
import type {
  OneLocationAccessRequest,
  OneLocationCircleInvite,
  OneLocationCircleDetail,
  OneLocationCircleEligibleConnections,
  OneLocationCircleEligibleConnectionsPage,
  OneLocationCircleInviteCode,
  OneLocationCircleInvitePreview,
  OneLocationCircleMemberPage,
  OneLocationCircleOverview,
  OneLocationCircleKind,
  OneLocationCircleMemberInvite,
  OneLocationCircleSummary,
  OneLocationGrant,
  OneLocationPublicInvite,
  OneLocationRecipient,
  OneLocationShareDurationMode,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { NativeLocationRoute, NativeLocationLayer, NativeLocationReactOnly, nativeLocationDurationRows, useNativeLocationEnabled, useNativeLocationPaneActive } from "./native-location-workspace";
import type { NativeWorkspaceSurfaceSection } from "@/lib/capacitor/native-workspace-surface";
import { LocationHeaderActions, LocationPrimaryShareCard, LocationRequestDurationHeader } from "./location-hub-summary";
import type { CircleRecipientSelection } from "@/lib/one-location/circle-recipient-selection";
import type { AutoApproveScope } from "@/lib/one-location/location-control-state";
import {
  isForeignSmsSystemCircle,
  resolveOwnSmsSystemCircleId,
} from "@/lib/one-location/system-circles";
import {
  formatCircleInviteDisplayUrl,
  formatPublicInviteDisplayUrl,
} from "@/lib/one-location/public-invite-url";

import {
  Avatar,
  EmptyState,
  SectionCard,
  StatusPill,
  TaskFlowHeader,
} from "./primitives";
import { MUTED_TEXT, SUBCARD_SURFACE } from "./tokens";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { connectAvatarFallbackClassName } from "@/lib/connections/avatar-tone";
import { RequestCard, SharedWithMeCard, type GrantViewStatus } from "./cards";

export type { GrantViewStatus } from "./cards";
import {
  PersonShareLanes,
  ActiveShareComparison,
  ShareLanesDisclosure,
  useExpandedShareLanes,
} from "./share-lanes";
import {
  LOCATION_PEOPLE_ACTION_LABEL_CLASSNAME,
  LOCATION_PEOPLE_ACTION_TARGET_CLASSNAME,
} from "./location-action-styles";
import {
  ShareReplacementConfirmDialog,
  ShareReplacementNotice,
  type ShareReplacementRow,
} from "./share-replacement-notice";
// LocationTypeSelector stays exported from ./selectors, unused for now, so
// PR #4767 can wire it back to a real precision mode without rebuilding it.
import {
  DurationSelector,
  PersonSearchInput,
  ReasonChips,
  REASON_CHIPS,
  type ReasonValue,
} from "./selectors";
import {
  INLINE_LINK_COPY_BAR_CLASSNAME,
  INLINE_LINK_COPY_BUTTON_CLASSNAME,
  PUBLIC_LINK_CREATE_FORM_CLASSNAME,
  PUBLIC_LINK_DURATION_GROUP_CLASSNAME,
  PUBLIC_LINK_CREATE_BUTTON_CLASSNAME,
  PUBLIC_LINK_SELECT_CLASSNAME,
  PUBLIC_LINK_CONTROLS_CLASSNAME,
} from "./location-cta-layout";
import {
  CHANGE_TIME_DURATION_LADDER,
  SHARE_DURATION_LADDER,
  REQUEST_DURATION_LADDER,
  SHARE_DURATION_UNTIL_STOP_VALUE,
} from "./duration-presets";
import { approveShorterDurationOptions } from "@/lib/one-location/approve-duration-options";
import { AskForMoreTime, REQUEST_MORE_TIME_HOURS, requestMoreTimeLabel, requestMoreTimeKey, type RequestMoreTimeHours } from "./request-more-time";
import {
  LiveShareStatusCard,
  liveShareTitle,
  liveShareTimeSummary,
  ShareCountdownText,
  type LiveShareStatus,
} from "@/components/one-location/redesign/live-share-status-card";
import { SosPanel, type SosDispatchStatus } from "@/components/one-location/redesign/sos-panel";
import { SmsContactsFlow } from "@/components/one-location/redesign/sms-contacts-flow";
import { PlaceRatings } from "@/components/location/ratings/place-ratings";
import { PlacesVisitedFlow } from "@/components/one-location/redesign/places-visited-flow";
import { CheckInFlow } from "@/components/one-location/redesign/check-in-flow";
import { SavedLocationsSection } from "@/components/one-location/saved-locations-section";
import { SavedPlacesBanner, type SavedPlacesBannerProps } from "@/components/one-location/saved-places-banner";
import {
  SettingsGroup,
  SettingsPresentationProvider,
  SettingsRow,
} from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { roleClasses } from "@hushh/morphy/tokens/semantic-roles";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { VirtualContactList } from "@/components/one-location/redesign/contact-picker/virtual-list";
import {
  ContactAvatar,
  ContactGroup,
  ContactRow,
} from "@/components/one-location/redesign/contact-picker/atoms";
import {
  flattenRecipientSections,
  lastInteractionByUserId,
  sectionRecipients,
} from "@/lib/one-location/recipient-sections";
import { ROUTES } from "@/lib/navigation/routes";
import {
  circleMemberCountLabel,
  circleOthersLabel,
  circleSharePickerCountLabel,
} from "@/lib/one-location/circle-member-count";
import { useScrollReset } from "@/lib/navigation/use-scroll-reset";
import { usePageEnterAnimation } from "@hushh/morphy/ui/hooks/use-page-enter";
import { resolveSmsContactsBackAction } from "@/lib/navigation/top-shell-breadcrumbs";
import {
  CircleDetailFlow,
  CreateCircleFlow,
  JoinCircleFlow,
} from "@/components/one-location/redesign/circles/named-circle-flows";
import { isOneLocationNearbyCheckInAvailable } from "@/lib/one-location/nearby-check-in-availability";
import {
  buildNearbyCheckInResumeHref,
  isNearbyPrivateReturnToken,
  NEARBY_PRIVATE_RETURN_TOKEN_PARAM,
} from "@/lib/one-location/nearby-private-navigation";
import type {
  EmergencyInfo,
  EmergencyNumberLookupStatus,
} from "@/lib/one-location/emergency-numbers";
import { ONE_LOCATION_SHARE_NOTE_MAX_LENGTH } from "@/lib/one-location/message-limits";
import { CIRCLE_JOIN_CODE_PARAM } from "@/lib/one-location/circle-join-url";

type ReadinessTone = "ready" | "warning" | "blocked" | "checking";

export const ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS = "0.25";
const ONE_LOCATION_REQUEST_REASON_MAX_LENGTH = 80;
const ASK_FLOW_DRAFT_STORAGE_KEY = "hushh:one-location:ask-draft";
const CONNECT_SEARCH_QUERY_PARAM = "q";
const CONNECT_RETURN_PARAM = "return_to";

export type LocationRequestSendResult = {
  sent: boolean;
  completed: boolean;
};

type AskFlowDraft = {
  search: string;
  selectedOwnerIds: string[];
  durationHours: string;
  requestMessage: string;
  reason: ReasonValue | null;
};

function readStoredAskFlowDraft(): AskFlowDraft | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(ASK_FLOW_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AskFlowDraft>;
    return {
      search: typeof parsed.search === "string" ? parsed.search : "",
      selectedOwnerIds: Array.isArray(parsed.selectedOwnerIds)
        ? parsed.selectedOwnerIds.filter(
            (id): id is string => typeof id === "string",
          )
        : [],
      durationHours:
        typeof parsed.durationHours === "string" && parsed.durationHours
          ? parsed.durationHours
          : ONE_LOCATION_SHARE_DEFAULT_DURATION_HOURS,
      requestMessage:
        typeof parsed.requestMessage === "string" ? parsed.requestMessage : "",
      reason:
        parsed.reason === "Safety check-in" ||
        parsed.reason === "Meeting nearby" ||
        parsed.reason === "Pick-up" ||
        parsed.reason === "Other"
          ? parsed.reason
          : null,
    };
  } catch {
    return null;
  }
}

function writeStoredAskFlowDraft(draft: AskFlowDraft): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      ASK_FLOW_DRAFT_STORAGE_KEY,
      JSON.stringify(draft),
    );
  } catch {
    // Best effort: losing a draft is better than blocking the Ask flow.
  }
}

function clearStoredAskFlowDraft(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(ASK_FLOW_DRAFT_STORAGE_KEY);
  } catch {
    // Best effort only.
  }
}

function askFlowConnectRecoveryHref(query: string): string {
  const params = new URLSearchParams();
  params.set("tab", "all");
  const trimmed = query.trim();
  if (trimmed) params.set(CONNECT_SEARCH_QUERY_PARAM, trimmed);
  params.set(
    CONNECT_RETURN_PARAM,
    `${ROUTES.ONE_LOCATION}?view=now&action=ask`,
  );
  return `${ROUTES.CONNECT}?${params.toString()}`;
}

function peopleConnectRecoveryHref(query: string): string {
  const params = new URLSearchParams();
  params.set("tab", "all");
  const trimmed = query.trim();
  if (trimmed) params.set(CONNECT_SEARCH_QUERY_PARAM, trimmed);
  params.set(CONNECT_RETURN_PARAM, `${ROUTES.ONE_LOCATION}?view=people`);
  return `${ROUTES.CONNECT}?${params.toString()}`;
}

function connectCirclesHref(): string {
  const params = new URLSearchParams();
  params.set("tab", "circles");
  params.set(CONNECT_RETURN_PARAM, `${ROUTES.ONE_LOCATION}?view=people`);
  return `${ROUTES.CONNECT}?${params.toString()}`;
}

function waitingResponsesLabel(
  count: number,
  pendingNames: readonly string[] = [],
): string {
  const uniqueNames = Array.from(
    new Set(pendingNames.map((name) => name.trim()).filter(Boolean)),
  );
  if (uniqueNames.length === 1) {
    return `Waiting for ${uniqueNames[0]} to reply`;
  }
  if (uniqueNames.length === 2) {
    return `Waiting for ${uniqueNames[0]} and ${uniqueNames[1]} to reply`;
  }
  if (uniqueNames.length > 2) {
    const rest = uniqueNames.length - 1;
    return `Waiting for ${uniqueNames[0]} and ${rest} ${rest === 1 ? "other" : "others"} to reply`;
  }
  return `Waiting for ${count} ${count === 1 ? "response" : "responses"}`;
}

import type { PrivateCheckInRequest, PrivateCheckInResult } from "@/lib/one-location/command-private-check-in";
export type { PrivateCheckInRequest, PrivateCheckInResult } from "@/lib/one-location/command-private-check-in";

import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import {
  resolveRegisteredTopShellTabValue,
  TOP_SHELL_TAB_REGISTRY,
} from "@/lib/navigation/top-shell-tabs";
import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";
import { LocationTypographyProvider, withLocationTypography } from "./location-typography";

const DialogContent = withLocationTypography(UnscopedDialogContent);
const StopAllDialogContent = withLocationTypography(UnscopedStopAllDialogContent);

const LOCATION_TAB_DEFINITION = TOP_SHELL_TAB_REGISTRY.location;
type LocationHubTab = (typeof LOCATION_TAB_DEFINITION.tabs)[number]["value"];
const LOCATION_HUB_TAB_PARAM = LOCATION_TAB_DEFINITION.queryParam;
const LOCATION_SWIPE_OPTIONS = LOCATION_TAB_DEFINITION.tabs;

function resolveLocationHubTab(value: string | null): LocationHubTab {
  return resolveRegisteredTopShellTabValue(
    LOCATION_TAB_DEFINITION,
    value,
  ) as LocationHubTab;
}

export type LocationHubViewModel = {
  savedPlacesBanner?: SavedPlacesBannerProps & { visible: boolean };
  loadError?: string | null;
  onRetryLoad?: () => unknown;
  /* identity / gating */
  userId: string | null;
  canShare: boolean;
  shareDeliveryPending: boolean;
  busy: string | null;
  /** Id of the grant currently being revoked (per-grant Stop sharing spinner). */
  revokingGrantId: string | null;
  /** Id of the sent request currently being taken back, or null. */
  withdrawingRequestId: string | null;
  /** Bumped on each successful share so the hub can close the share flow. */
  shareCompletedTick: number;
  /** Where a completed share should land, when not the clean hub. */
  shareCompletedDestination?: string | null;

  /* device + self location */
  readiness: {
    tone: ReadinessTone;
    title: string;
    description: string;
    actionLabel?: string | null;
  };
  permissionIsPrompt: boolean;
  locationEnabled: boolean;
  /**
   * The device has refused location and only its settings can undo that.
   * Distinct from `locationEnabled`, which is the preview control's own state:
   * a user whose location works perfectly still starts with the preview off,
   * and must not be told location is blocked.
   */
  locationBlocked: boolean;
  /**
   * Approve incoming location requests without being asked each time. Applies
   * only to requests that arrive after it is switched on -- people already
   * waiting stay the person's own decision.
   */
  autoApproveRequestsEnabled: boolean;
  autoApproveUntil?: string | null;
  autoApproveScope: AutoApproveScope | null;
  /**
   * General map visibility -- Ghost Mode, inverted. `false` is Ghost.
   *
   * This used to be documented as "whether this person appears as a pin on the
   * maps of people they already share with", and the server enforced exactly
   * that, which was the bug. It made an opt-in preference that defaults to
   * Ghost the last word over a share its owner had explicitly created for one
   * named person -- so private sharing did nothing at all until the sharer
   * found a switch nothing had told them about, and the recipient saw
   * "sharing with you" beside an empty map.
   *
   * It now governs the GENERAL audience only: people who have not been handed
   * a share of their own. A private grant is delivered to the person it names
   * in either state, because creating it was already the decision to be seen
   * by them. See `list_map_state` in the backend service and the Ghost row on
   * the immersive map sheet, which states the rule where it is switched.
   *
   * Null while the preference is still loading.
   */
  mapPresenceEnabled: boolean | null;
  onMapPresenceChange: (next: boolean) => void;
  locationPaused: boolean;
  accountSharingOff?: boolean;
  locationAccuracyLimited: boolean;
  /**
   * Location is on and the device has not produced a fix yet. Drives the status
   * text only — never a disabled control, because this is exactly the window in
   * which someone is most likely to want to change their mind.
   */
  locationAcquiring: boolean;
  myLocationPoint: PlainLocationPoint | null;
  myLocationAddress?: string | null;
  lastLocationCheckedMessage?: string | null;
  myLocationError: string | null;

  /* data lists */
  recipients: OneLocationRecipient[];
  /** Bumps when the underlying connection graph changes in any open tab. */
  connectionGraphRevision: number;
  /** Bumps when a Circle lifecycle event changes an open roster or picker. */
  circleStateRevision: number;
  circles: OneLocationCircleSummary[];
  selectedShareCircleSelections: CircleRecipientSelection[];
  pendingShareCircleIds: string[];
  incomingCircleMemberInvites: OneLocationCircleMemberInvite[];
  incomingCircleMemberInvitesLoading: boolean;
  incomingCircleMemberInvitesError: string | null;
  incomingCircleMemberInviteFocusResolved: boolean;
  visibleRecipients: OneLocationRecipient[];
  recipientPageHasMore: boolean;
  recipientPageTotalCount: number;
  recipientPageLoading: boolean;
  onLoadMoreRecipients: () => void | Promise<void>;
  visibleShareRecipients: OneLocationRecipient[];
  activeOwnerGrants: OneLocationGrant[];
  activeOwnerPins?: OneLocationGrant[];
  /** Expiry-reconciled snapshot shared with the Now banner. */
  manageSharingGrants?: OneLocationGrant[];
  /**
   * Your running shares, restored from the device before the server answers.
   * The Location screen has to keep showing the hour you chose after you leave
   * and come back, so this survives the memory-only state snapshot expiring.
   * `null` when nothing of yours is live.
   */
  liveShare: LiveShareStatus | null;
  /** Called once when the live share's countdown reaches zero. */
  onLiveShareEnded: () => void;
  receivedGrants: OneLocationGrant[];
  pendingOwnerRequests: OneLocationAccessRequest[];
  requestedByMe: OneLocationAccessRequest[];
  latestActivePublicInvite: OneLocationPublicInvite | null;
  activePublicInviteCount?: number;
  latestActiveCircleInvite: OneLocationCircleInvite | null;
  activityReceipts: { id: string; title: string; detail: string }[];

  /* composer state */
  recipientSearch: string;
  shareRecipientSearch: string;
  selectedDirectRecipientIds: string[];
  selectedRecipientIds: string[];
  selectedRequestOwnerIds: string[];
  shareDurationHours: string;
  shareMessage: string;
  /** Last failed share attempt, rendered in-flow instead of over the header. */
  shareError: string | null;
  shareCircleNotice?: string | null;
  durationHours: string;
  requestMessage: string;
  shareReviewOpen: boolean;
  publicInviteUrl: string;
  /**
   * The public link's own duration, kept apart from `durationHours`.
   *
   * That one string is written by the Ask composer and the Circle invite screen
   * and read by all three lanes. The public-link control now sits permanently
   * on the Links tab rather than behind a button, so sharing the string would
   * mean anyone browsing past the tab rewrites what the other two screens
   * offer.
   */
  publicLinkDurationHours: string;
  setPublicLinkDurationHours: (value: string) => void;
  inviteDurationHours?: string;
  setInviteDurationHours?: (value: string) => void;
  circleInviteUrl: string;

  /* setters (presentation state owned by page) */
  setRecipientSearch: (v: string) => void;
  setShareRecipientSearch: (v: string) => void;
  setShareDurationHours: (v: string) => void;
  setShareMessage: (v: string) => void;
  setDurationHours: (v: string) => void;
  setRequestMessage: (v: string) => void;
  setShareReviewOpen: (v: boolean) => void;
  resetShareComposer: () => void;
  resetRequestComposer: () => void;
  startShareComposer: (initialRecipientId?: string) => void;
  setSelectedRequestOwnerIds: (ids: string[]) => void;

  /* selection */
  toggleShareRecipient: (id: string, surface?: string) => void;
  onSelectShareCircle: (circleId: string) => Promise<void>;
  onResolveNamedCircleRecipients: (
    circleId: string,
    purpose?: "location" | "sms",
  ) => Promise<CircleRecipientSelection>;
  toggleRequestOwner: (id: string, surface?: string) => void;

  /* actions — wired 1:1 to existing handlers */
  onShowMyLocation: () => void;
  onHideMyLocation: () => void;
  onResumeMyLocation: () => void;
  onAutoApproveRequestsChange: (input: {
    enabled: boolean;
    scope?: AutoApproveScope | null;
    durationHours?: number | null;
  }) => void;
  locationPrecision?: "precise" | "approximate";
  locationPausedUntil?: string | null;
  accountSettingsBusy?: boolean;
  onLoadAccountSettings?: () => void;
  onLocationPrecisionChange?: (precision: "precise" | "approximate") => void;
  onPauseLocationUpdates?: (hours: number) => void;
  onResumeLocationUpdates?: () => void;
  backgroundShareEnabled?: boolean;
  onBackgroundShareChange?: (enabled: boolean) => void;
  onRequestPermission: () => void;
  onOpenLocationSettings: () => void;
  onSyncContacts: () => void;
  contactSyncSummary?: {
    matchedCount: number;
    connectedCount: number;
    unknownCount: number;
    partial: boolean;
  } | null;
  onViewContactSyncResults?: () => void;
  /** Legacy composer only: pre-flights device permission, then opens review. */
  onOpenShareReview: () => void;
  /**
   * Records that the merged confirm step's consent read-back is on screen.
   * Side-effect free by design — see `announceShareReviewOpened`. Asking the OS
   * for permission here would prompt merely because a screen rendered; the
   * share itself runs that pre-flight when it actually needs the point.
   */
  onEnterShareConfirm: () => void;
  onConfirmShare: () => void;
  /** Reports whether any request reached the server, and whether all did. */
  onSendRequest: (reason?: string | null) => Promise<LocationRequestSendResult>;
  onAskReshare: (grant: OneLocationGrant) => void;
  onApprove: (
    request: OneLocationAccessRequest,
    options?: {
      durationHoursOverride?: number;
      durationModeOverride?: OneLocationShareDurationMode;
    },
  ) => void | boolean | Promise<void | boolean>;
  onDeny: (requestId: string) => void | boolean | Promise<void | boolean>;
  /**
   * Take back a request YOU sent. Not `onDeny`, which is the owner refusing an
   * ask made of them -- these are opposite ends of the same request.
   */
  onWithdrawRequest: (requestId: string) => void;
  onViewGrant: (grant: OneLocationGrant) => void;
  onStopGrant: (grantId: string) => void;
  onStopAllShares?: () => Promise<boolean>;
  /** Grant currently showing the duration editor, or null. */
  editingGrantId: string | null;
  /**
   * Which amount is in flight, as `grantId:hours`.
   *
   * The pair, not the grant: a row shows four amounts and only the tapped one
   * spins. It replaced a `savingGrantId` that the retired absolute-duration
   * editor owned -- and that flag was deliberately never `revokingGrantId`,
   * because one flag for both made Save and Remove spin together and left Save
   * stuck spinning on the next Edit of the same person. The same rule holds
   * here: asking for more time must not disable the control that stops it.
   */
  requestingMoreTimeKey: string | null;
  onEditGrantStart: (grantId: string) => void;
  onEditGrantCancel: () => void;
  /**
   * Ask the owner for more of a share that is already live.
   *
   * Additive: `additionalHours` goes on TOP of what is left, which is what
   * `extendsGrantId` means to the server. See `redesign/request-more-time`,
   * which owns the amounts and is the only thing that calls this.
   */
  onRequestMoreTime: (params: {
    ownerUserId: string;
    grantId: string;
    ownerLabel: string;
    additionalHours: RequestMoreTimeHours;
  }) => Promise<void>;
  /*
   * The same edit, for the share you are giving rather than the one you are
   * receiving. It is separate state because it is a different consent: the
   * block above asks someone else for more of location, this one revises
   * your own, so it applies straight away and never turns into a request.
   */
  /** True while the live share card's inline time editor is open. */
  liveShareDurationEditing: boolean;
  /** Grant currently being edited in the owner's duration editor. */
  liveShareDurationGrantId: string | null;
  /** Selected duration, in decimal hours, or "until_stopped". */
  liveShareDurationHours: string;
  setLiveShareDurationHours: (v: string) => void;
  liveShareDurationSaving: boolean;
  onEditLiveShareDurationStart: (
    grantId?: string,
    trigger?: HTMLElement,
  ) => void;
  onEditLiveShareDurationCancel: () => void;
  onSaveLiveShareDuration: () => void;
  onCreatePublicInvite: () => void;
  onCopyPublicInvite: () => boolean | Promise<boolean>;
  onSharePublicInvite: () => void;
  onRevokePublicInvite: (invite: OneLocationPublicInvite) => void;
  onCreateCircleInvite: () => void;
  onCopyCircleInvite: () => boolean | Promise<boolean> | void;
  onShareCircleInvite: () => void;
  onRevokeCircleInvite: (invite: OneLocationCircleInvite) => void;

  /* Durable named Circles. Legacy one-person Circle invites above remain
     isolated for backward compatibility. */
  onLoadNamedCircle: (circleId: string) => Promise<OneLocationCircleDetail>;
  onLoadNamedCircleOverview: (
    circleId: string,
  ) => Promise<OneLocationCircleOverview>;
  onLoadNamedCircleMembersPage: (
    circleId: string,
    options: { page: number; limit: number; query?: string },
  ) => Promise<OneLocationCircleMemberPage>;
  onCreateNamedCircle: (
    name: string,
    kind: OneLocationCircleKind,
    existingCircleId?: string,
  ) => Promise<OneLocationCircleDetail>;
  circleSessionScope: string | null;
  onRenameNamedCircle: (
    circleId: string,
    name: string,
  ) => Promise<OneLocationCircleDetail>;
  onResolveNamedCircleCode: (
    code: string,
  ) => Promise<OneLocationCircleInvitePreview>;
  onJoinNamedCircle: (
    code: string,
  ) => Promise<{ circle: OneLocationCircleDetail; joined: boolean }>;
  onGenerateNamedCircleCode: (
    circleId: string,
    rotate?: boolean,
  ) => Promise<OneLocationCircleInviteCode>;
  onCopyNamedCircleCode: (code: string) => Promise<void>;
  onShareNamedCircleCode: (
    circle: OneLocationCircleOverview,
    code: string,
  ) => Promise<void>;
  /** Share a Circle's invite code from a surface that only knows its id. */
  onShareNamedCircleCodeById: (circleId: string) => Promise<void>;

  /**
   * Sends a connection request to a co-member of a Circle.
   *
   * Being in the same Circle is not being connected, so this is the explicit
   * ask the roster offers -- answered by the other person, never assumed.
   */
  onConnectCircleMember: (
    circleId: string,
    memberUserId: string,
  ) => Promise<void>;
  onRemoveNamedCircleMember: (
    circleId: string,
    memberUserId: string,
  ) => Promise<void>;
  onLoadNamedCircleEligibleConnections: (
    circleId: string,
  ) => Promise<OneLocationCircleEligibleConnections>;
  onLoadNamedCircleEligibleConnectionsPage: (
    circleId: string,
    options: { page: number; limit: number; query?: string },
  ) => Promise<OneLocationCircleEligibleConnectionsPage>;
  onInviteNamedCircleConnections: (
    circleId: string,
    inviteeUserIds: string[],
  ) => Promise<string[]>;
  onAcceptNamedCircleMemberInvite: (inviteId: string) => Promise<void>;
  onDeclineNamedCircleMemberInvite: (inviteId: string) => Promise<void>;
  onCancelNamedCircleMemberInvite: (inviteId: string) => Promise<void>;
  onRetryNamedCircleMemberInvites: () => void;
  onLeaveNamedCircle: (circleId: string) => Promise<void>;
  onDeleteNamedCircle: (circleId: string) => Promise<void>;
  prepareNamedCircleShare: (
    circleId: string,
    recipientUserId: string,
  ) => Promise<boolean>;
  clearNamedCircleShareContext: () => void;

  /* Save My Soul (internal compatibility identifier remains SOS). */
  /** Connected, share-ready circle used by non-SMS quick actions. */
  sosRecipients: OneLocationRecipient[];
  /** Explicit owner-selected Save My Soul recipients. */
  smsRecipients: OneLocationRecipient[];
  smsContactCount?: number;
  smsContactCandidates: OneLocationRecipient[];
  smsContactUserIds: string[];
  smsContactsLoading: boolean;
  onRefreshSmsContacts: () => Promise<string[] | null>;
  sosActive: boolean;
  sosDispatchStatus?: SosDispatchStatus;
  sosBusy: boolean;
  sosEmergency: EmergencyInfo | null;
  sosEmergencyStatus: EmergencyNumberLookupStatus;
  onResolveSosLocation: (options?: { allowPermissionPrompt?: boolean }) => void;
  // Promise-returning on purpose: SosPanel awaits it to tell a real send from
  // an early bail-out, so narrowing it back to `void` here would strip the
  // signal the panel needs to release its fired latch.
  onTriggerSos: (message?: string | null) => void | Promise<void>;
  onTriggerSosWithoutLocation?: (message: string) => Promise<void> | void;
  sosSentRecipientNames?: string[];
  onPrepareSosSend?: (signal: AbortSignal) => void;
  onStopSos: () => void;
  onAddSmsContact: (recipientUserId: string) => void;
  /**
   * Adds a Circle's SMS-ready members. The picker passes the subset it
   * resolved; omitting it keeps the whole-Circle behaviour for callers that
   * still want it.
   */
  onAddSmsCircle: (
    circleId: string,
    memberUserIds?: readonly string[],
  ) => Promise<void>;
  onRemoveSmsContact: (recipientUserId: string) => Promise<boolean>;

  /* Check-In (quick action) — reuses the encrypted share pipeline. Circle
     provenance rides in the request's optional sourceCircleId. */
  onCheckIn: (request: PrivateCheckInRequest) => Promise<PrivateCheckInResult>;
  onDiscardPrivateCheckInOperation: (operationId: string | null) => void;
  /**
   * Bumped by the voice `location.send_check_in` action while this flow is
   * mounted. `CheckInFlow` watches it and submits its own local draft --
   * page.tsx has no reach into that component's selection state otherwise.
   */
  voiceCheckInSendRequestId?: number;

  /* label helpers (reuse existing formatting) */
  ownerDisplayName?: string | null;
  recipientLabel: (r: OneLocationRecipient) => string;
  recipientSubtitle: (r: OneLocationRecipient) => string;
  isRecipientShareReady: (r: OneLocationRecipient) => boolean;
  /**
   * Save My Soul readiness requires the recipient's encryption key. The
   * panel counts and enables from
   * this so what it offers is exactly what the trigger accepts. Falls back to
   * `isRecipientShareReady` for callers that do not distinguish.
   */
  isSosRecipientShareReady?: (r: OneLocationRecipient) => boolean;
  requestOwnerLabel: (r: OneLocationAccessRequest) => string;
  requesterLabel: (r: OneLocationAccessRequest) => string;
  grantRecipientLabel: (g: OneLocationGrant) => string;
  grantOwnerLabel: (g: OneLocationGrant) => string;
  formatDateTime: (value?: string | null) => string;
  expiresLabel: (value?: string | null) => string;
  expiresCountdownLabel: (value?: string | null) => string;
  /**
   * The page's ticking clock. Passed down rather than read per component so
   * every "45 more min left" on the screen moves together and agrees; a
   * component reading its own `Date.now()` at render freezes at whatever it
   * said when it mounted.
   */
  nowMs: number;

  /* map preview renderer (reuses page LocalMapPreview to keep crypto/view path) */
  renderMapPreview: (
    point: PlainLocationPoint,
    showNavigation?: boolean,
    viewportResetKey?: string | number,
    staleAction?: ReactNode,
    /** True when the caller already draws the card around the preview. */
    nested?: boolean,
    markerIdentity?: { avatarUrl?: string | null; displayName: string },
  ) => ReactNode;
  mapLocationHref: (point: PlainLocationPoint) => string;
  decryptedPoints: Record<string, PlainLocationPoint>;
  /**
   * Why a received share has no point on screen, keyed by grant id. Mirrors
   * `decryptedPoints`: a grant appears in exactly one of the two.
   *
   * Optional so an existing view model keeps type-checking, but leaving it out
   * is what produced the bug this exists to fix — the page computed these
   * statuses on every five-second poll and the only component that rendered
   * them was the retired legacy UI, so a recipient waiting on a first point,
   * or blocked by a rotated key, saw a card with a name and nothing else.
   */
  grantViewStatuses?: Record<string, GrantViewStatus>;
  /**
   * Reverse-geocode a decrypted shared point to a street address. Returns null
   * when unavailable (no vault token, provider error, or no match). Optional so
   * a view model without it degrades to the lat/lng fallback.
   */
  reverseGeocodePoint?: (point: PlainLocationPoint) => Promise<string | null>;
};

type FlowKind =
  | "none"
  | "share"
  | "ask"
  | "invite"
  | "create-circle"
  | "join-circle"
  | "circle-detail"
  | "check-in"
  | "sos"
  | "sms-contacts"
  | "settings"
  | "places-visited"
  | "ratings"
  | "active-shares"
  | "shared-with-me"
  | "needs-review";

// The open action flow is reflected in the URL as `?action=<slug>` so the single
// top-left back button in the app chrome (and the OS/hardware back button) knows
// to return to the Location hub instead of leaving the whole page to /one.
const FLOW_ACTION_PARAM = "action";
const FLOW_SOURCE_PARAM = "source";
const PRIVATE_CHECK_IN_ACTION = "private-check-in";
const NEARBY_CHECK_IN_SOURCE = "nearby";
// Emergency contacts is reachable from Settings AND from SOS, so its back arrow
// cannot be a constant. Recording the opener in the URL keeps the in-content
// arrow agreeing with the chrome and OS back buttons, which follow real history.
const SOS_FLOW_SOURCE = "sos";

/**
 * Commit query-only Location flows synchronously.
 *
 * These screens are local states of `/one/location`, not server routes. Using
 * `router.push` for them left an asynchronous RSC navigation in flight after
 * the next flow was already visible. A quick Shared-with-me -> Ask transition
 * could therefore be overwritten when the older Shared-with-me navigation
 * settled, and the URL-sync effect faithfully reopened the wrong screen.
 *
 * Next's patched native History API updates `useSearchParams` without a full
 * document navigation. Writing the URL in the same turn as the local state
 * removes that stale-navigation window while preserving push/replace history
 * semantics and the memory-only vault session.
 *
 * The state argument must be `null`. Next's patched History API only syncs
 * `useSearchParams` for calls that do NOT carry its own `__NA` marker, and
 * `window.history.state` does. Passing it through left the shell's top bar on
 * the stale URL, so Back from Share/Ask resolved as the Location hub and
 * jumped to the One dashboard.
 */
export function commitLocationFlowHistory(
  href: string,
  navigation: "push" | "replace",
): boolean {
  if (typeof window === "undefined") return false;
  if (navigation === "replace") {
    window.history.replaceState(null, "", href);
  } else {
    window.history.pushState(null, "", href);
  }
  return true;
}

const FLOW_TO_ACTION: Record<Exclude<FlowKind, "none">, string> = {
  share: "share",
  ask: "ask",
  invite: "invite",
  "create-circle": "create-circle",
  "join-circle": "join-circle",
  "circle-detail": "circle-detail",
  "check-in": "check-in",
  sos: "sos",
  "sms-contacts": "sms-contacts",
  settings: "settings",
  "places-visited": "places-visited",
  ratings: "ratings",
  "active-shares": "active-shares",
  "shared-with-me": "shared-with-me",
  "needs-review": "needs-review",
};

/**
 * Where the Emergency-contacts back arrow goes.
 *
 * It has two openers -- Settings and SOS -- so a fixed target is wrong for one
 * of them. This used to be hardcoded to Settings on the reasoning that contacts
 * were "only ever opened from Settings"; the SOS entry point was added later and
 * the assumption was never revisited, so anyone editing contacts mid-emergency
 * was dropped out of the SOS flow.
 *
 * Settings stays the default: an unknown or absent source means the person did
 * not arrive from SOS, and Settings is where the rest of the entry points live.
 */
export function resolveSmsContactsBackFlow(
  source: string | null | undefined,
): "sos" | "settings" {
  // Delegates so the rule has ONE implementation: the top bar is what actually
  // performs this navigation now, and it resolves the target the same way.
  return resolveSmsContactsBackAction(source);
}

/**
 * Actions whose screen was folded into a hub tab rather than removed.
 *
 * Different from `RETIRED_ACTIONS` below, and the difference is what the
 * person is told. A retired action is gone and says so. A relocated one still
 * exists -- it is just no longer its own screen -- so it lands on the tab that
 * absorbed it, quietly. "That's no longer there." would be a lie for these,
 * and a confusing one, since the thing they asked for is on the screen they
 * are now looking at.
 *
 * `temp-link` was the create-a-live-location-link screen. Its duration
 * question and its create button are now on the Links tab itself, so every
 * bookmark, history entry and Kai deep link pointing at it resolves there.
 */
const RELOCATED_ACTION_TABS: Readonly<Record<string, LocationHubTab>> = {
  "temp-link": "links",
};

const RETIRED_ACTIONS = new Set([
  "drive-to",
  "pick-me-up",
  "meeting",
  "safe-arrival",
]);

const ACTION_TO_FLOW: Record<string, FlowKind> = {
  ...Object.fromEntries(
    Object.entries(FLOW_TO_ACTION).map(([flow, action]) => [
      action,
      flow as FlowKind,
    ]),
  ),
  sms: "sos",
  [PRIVATE_CHECK_IN_ACTION]: "check-in",
};

const LEGACY_ACTION_TO_FLOW: Readonly<Partial<Record<string, FlowKind>>> = {
  privacy: "settings",
};

/**
 * Focus a One-Location notification "Open" deep link resolves to. `detailAction`
 * opens a focused flow (e.g. Shared with me / Needs my review); `nextTab`
 * selects a hub tab.
 */
export type LocationDeepLinkFocus = {
  detailAction: Extract<FlowKind, "needs-review" | "shared-with-me"> | null;
  nextTab: LocationHubTab | null;
};

/**
 * Resolve where a location deep link should land. An explicit `section` (set by
 * the notification "Open" action) ALWAYS wins over the id-presence heuristics:
 * an approval notification carries BOTH the newly created grantId and the
 * originating requestId, so only the section separates "Shared with me"
 * (section=shared) from "Needs my review" (section=approvals). Checking
 * `hasRequest` before the section — as the previous inline logic did — stranded
 * an approved requester on "Needs my review". The id checks remain as fallbacks
 * for legacy links that omit the section.
 */
export function resolveLocationDeepLinkFocus(input: {
  section: string;
  hasRequest: boolean;
  hasGrant: boolean;
  hasSubmission: boolean;
}): LocationDeepLinkFocus {
  const { section, hasRequest, hasGrant, hasSubmission } = input;
  if (section === "approvals" || section === "my_requests") {
    return { detailAction: "needs-review", nextTab: null };
  }
  if (section === "shared") {
    return { detailAction: "shared-with-me", nextTab: null };
  }
  if (section === "public_responses") {
    return { detailAction: null, nextTab: "links" };
  }
  if (section === "people") {
    return { detailAction: null, nextTab: "people" };
  }
  if (hasRequest) {
    return { detailAction: "needs-review", nextTab: null };
  }
  if (hasGrant) {
    return { detailAction: "shared-with-me", nextTab: null };
  }
  if (hasSubmission) {
    return { detailAction: null, nextTab: "links" };
  }
  return { detailAction: null, nextTab: null };
}

/** Resolve legacy notification intent without overriding a later explicit navigation. */
function resolveLocationNotificationFocus(
  params: Pick<URLSearchParams, "get">,
): LocationDeepLinkFocus {
  if (params.get(FLOW_ACTION_PARAM)?.trim()) {
    return { detailAction: null, nextTab: null };
  }
  const section = params.get("section")?.trim() ?? "";
  const view = params.get(LOCATION_HUB_TAB_PARAM)?.trim();
  // Back and tab changes can retain a notification's ids. A named hub view
  // closes that detail; an explicit notification section still names its target.
  if (!section && (view === "now" || view === "people" || view === "links")) {
    return { detailAction: null, nextTab: null };
  }
  return resolveLocationDeepLinkFocus({
    section,
    hasRequest: Boolean(params.get("requestId")?.trim()),
    hasGrant: Boolean(params.get("grantId")?.trim()),
    hasSubmission: Boolean(params.get("submissionId")?.trim()),
  });
}

// People lists (Ready people / Pending invites) can grow long. Cap their height
// and let them scroll internally so a large Circle doesn't stretch the page into
// an endless column. ~max-h fits roughly 5 cards before scrolling; a thin,
// touch-friendly scrollbar keeps it unobtrusive on mobile.
const FLOW_STEP_ONE_CLASSNAME =
  "min-w-0 w-full space-y-5 pb-[calc(env(safe-area-inset-bottom)+1rem)]";
// Ask details stays in document flow as its inline fields grow. The shared
// scroll root reserves bottom chrome; the action group adds keyboard clearance.
const FLOW_STEP_CONFIRM_CLASSNAME =
  "min-w-0 w-full space-y-5 pb-[var(--app-page-content-bottom-gap,24px)]";
/**
 * The pinned action bar for a flow step.
 *
 * Measured, not reasoned about. `[data-app-scroll-root]` already carries
 * `padding-bottom: var(--app-scroll-bottom-pad)`, and a scroll container's
 * bottom padding lifts a `sticky bottom-0` child by that much -- so the bar
 * clears the tab bar and the "Talk to One" bar for free. Its own reserve is
 * only ever for what the scroll root has NOT accounted for.
 *
 * The on-screen keyboard is exactly that. `html.kb-open` hides the whole bottom
 * shell (globals.css) but does not shrink the reserve it left, so a keyboard
 * taller than that reserve eats the difference -- and on a step carrying a
 * message field, the button a person just reached for went under the keyboard
 * they were typing on. Subtracting the reserve rather than adding to it is what
 * keeps the bar from floating a tab bar's height too high the rest of the time.
 *
 * The floor is `--app-safe-area-bottom-effective`, for the routes where the
 * scroll root reserves nothing at all and the home indicator is the only thing
 * underneath.
 *
 * Held by e2e/one-location-flow-action-footer.layout.spec.ts. Keyboard
 * clearance here has been written twice and lost twice (#5698, then
 * `9d67a4f20`), because nothing failed when it went.
 */
const STICKY_FLOW_ACTION_CLASSNAME =
  "sticky bottom-0 z-20 -mx-1 bg-[linear-gradient(to_bottom,transparent,rgba(242,242,247,0.92)_24%,rgba(242,242,247,0.98))] px-1 pb-[calc(max(var(--kb-height,0px)-var(--app-scroll-bottom-pad,0px),var(--app-safe-area-bottom-effective,0px))+0.75rem)] pt-3 dark:bg-[linear-gradient(to_bottom,transparent,color-mix(in_srgb,var(--background)_92%,transparent)_24%,var(--background))]";

/** Opaque frosted sticky bar scoped to ShareFlow so scrolled controls never bleed behind Start sharing + Cancel while leaving AskFlow's bar unchanged. */
const SHARE_FLOW_STICKY_ACTION_CLASSNAME =
  "sticky bottom-0 z-20 -mx-4 bg-[color:var(--app-grouped-background)]/95 px-4 pb-[calc(max(var(--kb-height,0px)-var(--app-scroll-bottom-pad,0px),var(--app-safe-area-bottom-effective,0px))+0.75rem)] pt-2.5 shadow-[0_-1px_0_var(--app-separator)] backdrop-blur-md dark:bg-[color:var(--background)]/95 sm:-mx-1 sm:px-1";

const PLAIN_STEP_EYEBROW_WRAPPER =
  "[&_.ui-text-eyebrow]:!text-[14px] [&_.ui-text-eyebrow]:!font-medium [&_.ui-text-eyebrow]:!normal-case [&_.ui-text-eyebrow]:!tracking-normal [&_.ui-text-eyebrow]:!text-[color:var(--app-secondary-label)]";

function recipientDisambiguator(
  recipient: OneLocationRecipient,
): string | null {
  const withOptionalEmail = recipient as OneLocationRecipient & {
    maskedEmail?: string | null;
  };
  const email =
    typeof withOptionalEmail.maskedEmail === "string"
      ? withOptionalEmail.maskedEmail.trim()
      : "";
  if (email) return email;
  const phone =
    typeof recipient.maskedPhone === "string"
      ? recipient.maskedPhone.trim()
      : "";
  if (phone) return formatPhoneLastFourHint(phone) ?? phone;
  return null;
}

function recipientRowIdentityHint(
  recipient: OneLocationRecipient,
  hasDuplicateName: boolean,
): string | null {
  if (!hasHumanPersonName(recipient)) {
    return (
      formatPhoneLastFourHint(recipient.maskedPhone) ??
      recipientDisambiguator(recipient)
    );
  }
  return hasDuplicateName ? recipientDisambiguator(recipient) : null;
}

const UNREADY_RECIPIENT_STATUS_COPY = "Needs to open One";

function shareAudienceSelectionCopy(circleCount: number, contactCount: number) {
  if (!circleCount && !contactCount) {
    return "Choose one or more Circles or contacts.";
  }

  const parts: string[] = [];
  if (circleCount) {
    parts.push(`${circleCount} ${circleCount === 1 ? "Circle" : "Circles"}`);
  }
  if (contactCount) {
    parts.push(
      `${contactCount} ${contactCount === 1 ? "contact" : "contacts"}`,
    );
  }
  return `${parts.join(" + ")} selected`;
}

export function LocationRedesignHub({ vm, nativeFrame }: { vm: LocationHubViewModel; nativeFrame?: RefObject<HTMLDivElement | null> }) {
  const localFrame = useRef<HTMLDivElement | null>(null);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const nearbyCheckInAvailable = isOneLocationNearbyCheckInAvailable();
  const nearbyPrivateCheckIn =
    searchParams.get(FLOW_ACTION_PARAM) === PRIVATE_CHECK_IN_ACTION &&
    searchParams.get(FLOW_SOURCE_PARAM) === NEARBY_CHECK_IN_SOURCE;
  const nearbyReturnToken = searchParams.get(NEARBY_PRIVATE_RETURN_TOKEN_PARAM);
  const nearbyCheckInReturnHref =
    nearbyPrivateCheckIn && isNearbyPrivateReturnToken(nearbyReturnToken)
      ? buildNearbyCheckInResumeHref(nearbyReturnToken)
      : ROUTES.ONE_LOCATION_CHECK_IN;
  const [tab, setTabState] = useState<LocationHubTab>(() =>
    resolveLocationHubTab(
      searchParams.get(LOCATION_HUB_TAB_PARAM) ?? searchParams.get("tab"),
    ),
  );
  const [flow, setFlow] = useState<FlowKind>(() => {
    const rawAction = searchParams.get(FLOW_ACTION_PARAM)?.trim() ?? "";
    const action = LEGACY_ACTION_TO_FLOW[rawAction] ?? rawAction;
    const requested = ACTION_TO_FLOW[action];
    // Notification detail and deep-linked task flows (circle-detail, sos/sms,
    // settings) are already known before Next normalizes the URL. Render them
    // on the first commit instead of flashing the hub or a blank frame.
    return requested === "shared-with-me" ||
      requested === "needs-review" ||
      requested === "circle-detail" ||
      requested === "sos" ||
      requested === "settings"
      ? requested
      : resolveLocationNotificationFocus(searchParams).detailAction ?? "none";
  });
  const [selectedCircleId, setSelectedCircleId] = useState<string | null>(() =>
    searchParams.get("circleId"),
  );
  const [flowSource, setFlowSource] = useState<string | null>(() =>
    searchParams.get(FLOW_SOURCE_PARAM),
  );
  // Editing emergency contacts from SOS is a detour, not a destination.
  //
  // "Edit contacts" opens ?action=circle-detail&source=sos directly, which
  // used to pin the hub tab to "people", because that is where circles live.
  // Closing therefore returned to the People tab and dropped the person out
  // of the SOS flow they were part-way through. The source param already rode
  // along; only the way back never read it. Mirrors nearbyPrivateCheckIn above.
  const editingSosContacts =
    (flow === "circle-detail" ||
      searchParams.get(FLOW_ACTION_PARAM) ===
        FLOW_TO_ACTION["circle-detail"]) &&
    (flowSource === SOS_FLOW_SOURCE ||
      searchParams.get(FLOW_SOURCE_PARAM) === SOS_FLOW_SOURCE);
  // Opening a flow (SOS, Share, Ask, ...) mounts a fresh subtree under
  // whatever scroll offset the Now/People/Links tab was left at -- the
  // app-shell scroll-reset instance only keys on tab identity, never on
  // `?action=`, so it never sees this transition. Without this, tapping an
  // action after scrolling down reads as an abrupt jump (#5430).
  useScrollReset(flow, { enabled: flow !== "none", behavior: "auto" });
  const flowContainerRef = useRef<HTMLDivElement | null>(null);
  // The bare conditional swap below had no enter transition at all, unlike
  // every route-level surface in the app. Same canonical Morphy page-enter
  // used by pkm-settings-shell.tsx and route navigation generally, keyed on
  // `flow` so swapping between task flows (not just entering/leaving one)
  // re-triggers it (#5430).
  usePageEnterAnimation(flowContainerRef, {
    key: flow,
    // The hub is also a destination: closing a focused flow should settle back
    // into it with the same page-enter beat used when opening that flow. This
    // removes the hard cut that made Location feel unlike the One home roster.
    enabled: true,
  });
  const liveShareDurationTriggerRef = useRef<HTMLElement | null>(null);
  const openLiveShareDuration = (
    grantId: string | undefined,
    trigger: HTMLElement,
  ) => {
    liveShareDurationTriggerRef.current = trigger;
    vm.onEditLiveShareDurationStart(grantId);
  };
  const recoveryGuide = resolveLocationRecoveryGuide({ userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent, isNativeApp: isNative(), nativePlatform: getPlatform() });
  const nativeRoot: NativeWorkspaceSurfaceSection[] = [{ key: "location-status", rows: [
    ...(vm.loadError ? [{ key: "load-error", label: "Location unavailable", detail: vm.loadError, run: vm.onRetryLoad }] : []),
    ...(vm.locationBlocked ? [
      { key: "permission-guide", label: recoveryGuide.title, detail: recoveryGuide.steps.join(" ") },
      { key: "permission-retry", label: "Check again", enabled: !vm.locationAcquiring, pending: vm.locationAcquiring, run: vm.onShowMyLocation },
      ...(recoveryGuide.canOpenSettings ? [{ key: "permission-settings", label: "Open Settings", run: vm.onOpenLocationSettings, web: true }] : []),
    ] : []),
    ...(tab === "now" && vm.savedPlacesBanner?.visible ? [
      { key: "saved-place-banner", label: "Save a place", detail: "Home, work and more.", enabled: !vm.savedPlacesBanner.busy, pending: vm.savedPlacesBanner.busy, run: vm.savedPlacesBanner.onSave, web: true },
      { key: "saved-place-dismiss", label: "Dismiss saved places reminder", enabled: !vm.savedPlacesBanner.busy, run: vm.savedPlacesBanner.onDismiss },
    ] : []),
  ] }];
  const renderLocationSurface = (children: ReactNode) => (
    <NativeLocationRoute model={{ close: () => closeFlow(), owner: vm.userId, tab, flow, select: next => setTab(next), root: nativeRoot }} frame={nativeFrame ?? localFrame}>
      <div ref={nativeFrame ? undefined : localFrame}>
        <LocationFeatureRoot vm={vm} liveShareDurationTriggerRef={liveShareDurationTriggerRef}>{children}</LocationFeatureRoot>
      </div>
    </NativeLocationRoute>
  );
  const focusedCircleMemberInviteId =
    String(searchParams.get("circleInviteId") || "").trim() || null;
  // Router state can settle one paint after a tap. Keep the local focused
  // surface alive (or closed) until its authored `?action=` update arrives so
  // a stale query snapshot cannot close a newly opened detail flow or re-open
  // a deleted circle while `router.replace` is settling.
  const pendingFlowRef = useRef<FlowKind | null>(null);
  const [sosCustomMessage, setSosCustomMessage] = useState("");
  const prevSosActiveRef = useRef(vm.sosActive);
  useEffect(() => {
    const wasActive = prevSosActiveRef.current;
    prevSosActiveRef.current = vm.sosActive;
    if (wasActive !== vm.sosActive) {
      setSosCustomMessage("");
    }
  }, [vm.sosActive]);
  useEffect(() => {
    setSosCustomMessage("");
  }, [vm.userId]);
  const [collapsedGrantIds, setCollapsedGrantIds] = useState<Set<string>>(
    () => new Set(),
  );

  const setTab = useCallback(
    (next: LocationHubTab) => {
      if (next === tab) return;
      setTabState(next);
      // Leaving a tab closes whatever flow was open on it.
      //
      // `?action=` and `?circleId=` used to survive a tab change, and the
      // effect that reads them opens the flow again -- so going Circle detail
      // -> another tab -> back put the person inside the same Circle instead
      // of at the list they were reaching for. `closeFlow` has always cleared
      // these; the tab strip did not.
      // `setFlow` only; the refs are the URL-sync effect's to move, and
      // reaching into them from here makes every other assignment to them a
      // lint error about a value that cannot be modified.
      setFlow("none");
      const params = new URLSearchParams(searchParams.toString());
      params.delete(FLOW_ACTION_PARAM);
      params.delete("circleId");
      params.delete(FLOW_SOURCE_PARAM);
      // Always name the tab, including the default one. Returning to Now by
      // deleting the parameter can leave the query empty, and the App Router
      // will not perform a navigation whose only change is that the whole
      // query string disappears -- the tab would highlight while the URL, and
      // anything reading it, stayed on the previous tab.
      params.set(LOCATION_HUB_TAB_PARAM, next);
      const query = params.toString();
      const href = query ? `${pathname}?${query}` : pathname;
      beginRouteTransition(
        href,
        () => router.replace(href, { scroll: false }),
        "tap",
        "contextual",
      );
    },
    [pathname, router, searchParams, tab],
  );

  useEffect(() => {
    const rawView = searchParams.get(LOCATION_HUB_TAB_PARAM);
    const rawLegacyTab = searchParams.get("tab");
    const next = resolveLocationHubTab(rawView ?? rawLegacyTab);
    setTabState((current) => (current === next ? current : next));
    if (rawLegacyTab !== null && !rawView?.trim()) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete("tab");
      params.set(LOCATION_HUB_TAB_PARAM, next);
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    }
  }, [pathname, router, searchParams]);
  // Notification links resolve to focused detail surfaces. The inbox was a mixed
  // catch-all, so incoming shares and requests now land on exactly the task the
  // notification describes. `view=inbox` remains a harmless legacy alias for
  // the compact Now hub.
  useEffect(() => {
    const { detailAction, nextTab } = resolveLocationNotificationFocus(searchParams);
    const legacyInbox = !searchParams.get(FLOW_ACTION_PARAM)?.trim() &&
      searchParams.get(LOCATION_HUB_TAB_PARAM) === "inbox";
    if (detailAction || nextTab || legacyInbox) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete("section");
      if (detailAction) {
        params.delete(LOCATION_HUB_TAB_PARAM);
        params.set(FLOW_ACTION_PARAM, FLOW_TO_ACTION[detailAction]);
      } else {
        params.delete(FLOW_ACTION_PARAM);
        // Name the tab, default included: a notification that resolves to the
        // plain hub would otherwise leave an empty query, which the App Router
        // declines to navigate to, stranding the person on the notification's
        // own URL.
        params.set(LOCATION_HUB_TAB_PARAM, nextTab ?? "now");
      }
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    }
  }, [pathname, router, searchParams]);

  const [shareStep, setShareStep] = useState<"person" | "details">("person");
  const [askInitialStep, setAskInitialStep] = useState<"person" | "details">(
    "person",
  );
  const [reason, setReason] = useState<ReasonValue | null>(null);
  const activeFlowRef = useRef<FlowKind>("none");
  const resetShareComposer = vm.resetShareComposer;
  const startShareComposer = vm.startShareComposer;

  const resetShareLocalState = useCallback(() => {
    setShareStep("person");
  }, []);
  const resetShareDraft = useCallback(() => {
    resetShareLocalState();
    resetShareComposer();
  }, [resetShareComposer, resetShareLocalState]);

  // A location action flow is a focused sub-screen of /one/location.
  // The open flow is mirrored into the URL (`?action=…`) so the SINGLE top-left
  // back button in the app chrome (and the OS/hardware back button) returns to
  // the Location hub instead of leaving to /one. Because that one chrome back
  // arrow now owns "return to hub", the redundant in-content back arrows have
  // been removed from the flows — each action screen shows exactly one back
  // affordance plus its own Cancel/Done control.
  const openFlow = useCallback(
    (
      next: Exclude<FlowKind, "none">,
      source?: string,
      navigation: "push" | "replace" = "push",
    ) => {
      setFlow(next);
      setSelectedCircleId(null);
      setFlowSource(source ?? null);
      activeFlowRef.current = next;
      pendingFlowRef.current = next;
      const params = new URLSearchParams(searchParams.toString());
      // Carrying no source is the normal case and must clear a stale one,
      // otherwise the previous flow's opener would be inherited by the next.
      if (source) {
        params.set(FLOW_SOURCE_PARAM, source);
      } else {
        params.delete(FLOW_SOURCE_PARAM);
      }
      if (source === "circle") {
        const parentSource = searchParams.get(FLOW_SOURCE_PARAM);
        if (parentSource === "settings" || parentSource === SOS_FLOW_SOURCE) params.set("parentSource", parentSource);
        else params.delete("parentSource");
      } else params.delete("parentSource");
      params.set(FLOW_ACTION_PARAM, FLOW_TO_ACTION[next]);
      if (source !== "circle") params.delete("circleId");
      const href = `${pathname}?${params.toString()}`;
      if (!commitLocationFlowHistory(href, navigation)) {
        router[navigation](href, { scroll: false });
      }
    },
    [pathname, router, searchParams],
  );

  const settingsAttempt = useRef<ProductAttempt | null>(null);
  const openSettings = () => {
    if (vm.userId && !settingsAttempt.current) {
      settingsAttempt.current = captureProductAttempt("location.open_settings", vm.userId);
      settingsAttempt.current.started();
    }
    openFlow("settings");
  };
  useEffect(() => {
    if (flow !== "settings") return;
    settingsAttempt.current?.settled("returned");
    settingsAttempt.current = null;
  }, [flow]);

  // A chat offer ("Add as Home in Location") staged a saved-place prefill in
  // memory (lib/pkm/reserved-offer.ts). Saved places live in Settings, so open
  // it once; SavedLocationsSection takes the prefill there.
  const offerPrefillOpenedRef = useRef(false);
  useEffect(() => {
    if (offerPrefillOpenedRef.current || !vm.userId || flow === "settings") return;
    if (!hasReservedOfferPrefill({ ownerUserId: vm.userId, ownerFeature: "location" })) return;
    offerPrefillOpenedRef.current = true;
    openFlow("settings", undefined, "replace");
  }, [flow, openFlow, vm.userId]);

  const openCircleDetail = useCallback(
    (
      circleId: string,
      navigation: "push" | "replace" = "push",
      source?: string,
    ) => {
      const next: FlowKind = "circle-detail";
      setFlow(next);
      setSelectedCircleId(circleId);
      setFlowSource(source ?? null);
      activeFlowRef.current = next;
      pendingFlowRef.current = next;
      const params = new URLSearchParams(searchParams.toString());
      params.set(FLOW_ACTION_PARAM, FLOW_TO_ACTION[next]);
      params.set("circleId", circleId);
      params.delete("parentSource");
      if (source) {
        params.set(FLOW_SOURCE_PARAM, source);
      } else {
        params.delete(FLOW_SOURCE_PARAM);
      }
      if (source !== SOS_FLOW_SOURCE && source !== "settings") {
        params.set(LOCATION_HUB_TAB_PARAM, "people");
      }
      const href = `${pathname}?${params.toString()}`;
      router[navigation](href, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  /**
   * `?action=sms-contacts` now opens the SMS Circle, not a screen of its own.
   *
   * Issue #5426 unifies contact management under Circles, and this is the
   * legacy entry point: the hub's own "SMS contacts" tile, the SOS flow's
   * "Edit contacts", voice actions, notifications and anything already shared.
   * Redirecting rather than 404-ing is the difference between "we moved this"
   * and "this is gone".
   *
   * `replace`, so Back leaves Location instead of bouncing off the old param
   * and redirecting again. And it waits for the Circle to exist -- provisioning
   * is a network call, and until it answers the old screen is still a working
   * answer to the same question rather than a dead end.
   *
   * Must be YOUR OWN system Circle -- see resolveOwnSmsSystemCircleId.
   */
  const smsSystemCircleId = useMemo(
    () => resolveOwnSmsSystemCircleId(vm.circles),
    [vm.circles],
  );
  // Trusted can grow to thousands of auto-synced connections. It is a useful
  // provenance view, not a safe "select everyone" source for emergency SMS.
  // Ordinary and SMS Circles remain available for deliberate roster choices.
  const smsCircleChoices = useMemo(
    () => vm.circles.filter((circle) => circle.systemKind !== "trusted"),
    [vm.circles],
  );
  useEffect(() => {
    if (flow !== "sms-contacts" || !smsSystemCircleId) return;
    const currentSource =
      flowSource ?? searchParams.get(FLOW_SOURCE_PARAM) ?? undefined;
    openCircleDetail(smsSystemCircleId, "replace", currentSource);
  }, [flow, flowSource, openCircleDetail, searchParams, smsSystemCircleId]);

  const openShareFlow = useCallback(
    (initialRecipientId?: string) => {
      setShareStep(initialRecipientId ? "details" : "person");
      startShareComposer(initialRecipientId);
      openFlow("share");
    },
    [openFlow, startShareComposer],
  );

  const openAskFlowForPerson = useCallback(
    (initialRecipientId?: string) => {
      const recipientId = initialRecipientId?.trim();
      if (recipientId) {
        // A named person action is an explicit new intent, just like the
        // direct Share action. Do not let a stale autosaved Ask draft replace
        // that person when the flow mounts.
        clearStoredAskFlowDraft();
        vm.resetRequestComposer();
        vm.setRecipientSearch("");
        vm.setSelectedRequestOwnerIds([recipientId]);
        setReason(null);
        setAskInitialStep("details");
      } else {
        setAskInitialStep("person");
      }
      openFlow("ask");
    },
    [openFlow, vm],
  );

  const closeFlow = useCallback(
    (nextTab?: LocationHubTab) => {
      if (flow === "share") {
        vm.clearNamedCircleShareContext();
      }
      if (flow === "ask") {
        clearStoredAskFlowDraft();
        vm.resetRequestComposer();
        vm.setSelectedRequestOwnerIds([]);
        setReason(null);
      }
      const parentCircleId = searchParams.get("circleId");
      if (flowSource === "circle" && parentCircleId) {
        const parentSource = searchParams.get("parentSource");
        openCircleDetail(parentCircleId, "replace", parentSource === "settings" || parentSource === SOS_FLOW_SOURCE ? parentSource : undefined);
        return;
      }
      if (flow === "places-visited" && flowSource === "settings") {
        openFlow("settings", undefined, "replace");
        return;
      }
      setFlow("none");
      setSelectedCircleId(null);
      setFlowSource(null);
      activeFlowRef.current = "none";
      const hasPendingUrlAction = Boolean(
        (searchParams.get(FLOW_ACTION_PARAM) || "").trim() ||
          resolveLocationNotificationFocus(searchParams).detailAction,
      );
      pendingFlowRef.current = hasPendingUrlAction ? "none" : null;
      setShareStep("person");
      setAskInitialStep("person");
      vm.setShareReviewOpen(false);
      if (nextTab) {
        setTabState(nextTab);
      }

      const params = new URLSearchParams(searchParams.toString());
      params.delete(FLOW_ACTION_PARAM);
      params.delete("circleId");
      params.delete(FLOW_SOURCE_PARAM);
      // Name the tab the flow is closing onto, default included. Dropping
      // `?action=` was often the only change left, and the App Router will not
      // perform a navigation whose only change is that the whole query string
      // disappears -- Cancel and Done would clear the flow's local state while
      // the URL kept it open, and re-render it straight back.
      params.set(LOCATION_HUB_TAB_PARAM, nextTab ?? tab);
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    },
    [flow, flowSource, openCircleDetail, openFlow, pathname, router, searchParams, tab, vm],
  );

  const dismissFocusedCircleMemberInvite = useCallback(() => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("circleInviteId");
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [pathname, router, searchParams]);

  const closeShareFlow = useNativeWorkspaceEvent(() => {
    resetShareDraft();
    closeFlow();
  });

  const returnToNearbyCheckIn = useCallback(() => {
    setFlow("none");
    activeFlowRef.current = "none";
    pendingFlowRef.current = "none";
    setShareStep("person");
    vm.setShareReviewOpen(false);
    router.replace(nearbyCheckInReturnHref, { scroll: false });
  }, [nearbyCheckInReturnHref, router, vm]);

  const setShareReviewOpenRef = useRef(vm.setShareReviewOpen);
  const clearNamedCircleShareContextRef = useRef(vm.clearNamedCircleShareContext);
  useLayoutEffect(() => {
    setShareReviewOpenRef.current = vm.setShareReviewOpen;
    clearNamedCircleShareContextRef.current = vm.clearNamedCircleShareContext;
  });
  const searchParamsKey = searchParams.toString();

  // Keep the flow view in sync with the URL action param: the chrome/OS back
  // button strips the param, which closes the flow back to the hub. A direct
  // deep-link to `?action=…` opens the matching flow on load. Resetting the
  // Share sub-step + review flag on close ensures re-opening Share always starts
  // clean at step 1 (never jumps back into the consent-review screen).
  // Query changes can reuse this mounted hub. Sync before paint so an incoming
  // notification cannot expose the previous hub while its URL is normalized.
  useLayoutEffect(() => {
    const rawAction = (searchParams.get(FLOW_ACTION_PARAM) || "").trim();
    const action = LEGACY_ACTION_TO_FLOW[rawAction] ?? rawAction;
    if (rawAction && rawAction !== action) {
      const params = new URLSearchParams(searchParams.toString());
      params.set(FLOW_ACTION_PARAM, action);
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    }
    const relocatedTab = RELOCATED_ACTION_TABS[action];
    if (relocatedTab) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete(FLOW_ACTION_PARAM);
      params.set(LOCATION_HUB_TAB_PARAM, relocatedTab);
      // No toast: the screen did not go away, it became this tab, and the
      // person is looking at it.
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
      return;
    }
    if (RETIRED_ACTIONS.has(action)) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete(FLOW_ACTION_PARAM);
      // Same reason as everywhere else in this file: dropping `?action=` was
      // often the only change, and that navigation does not happen. The toast
      // said the action was gone while the retired screen stayed on screen.
      params.set(LOCATION_HUB_TAB_PARAM, "now");
      const query = params.toString();
      toast.message("That's no longer there.");
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
      return;
    }
    const flowAction = action === "event-check-in" ? "check-in" : action;
    if (
      flowAction &&
      !ACTION_TO_FLOW[flowAction] &&
      action !== "check-in" &&
      action !== "event-check-in"
    ) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete(FLOW_ACTION_PARAM);
      params.delete("tab");
      const targetTab = resolveLocationHubTab(
        searchParams.get(LOCATION_HUB_TAB_PARAM) ?? searchParams.get("tab"),
      );
      params.set(LOCATION_HUB_TAB_PARAM, targetTab);
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
      return;
    }
    const requested: FlowKind = flowAction
      ? (ACTION_TO_FLOW[flowAction] ?? "none")
      : resolveLocationNotificationFocus(searchParams).detailAction ?? "none";
    if (
      nearbyCheckInAvailable &&
      (action === "check-in" || action === "event-check-in")
    ) {
      // Straight to the screen that owns the flow. This used to hand off to
      // `/one/location/map?action=check-in`, which mounts Your Map -- a screen
      // that structurally cannot show check-in, since the sheet and the place
      // list are withheld unless `surface="check-in"` -- and lets its own
      // redirect carry on to the same destination. The person saw the wrong
      // map appear and jump away, the Google renderer was built and torn down
      // for nothing, and an extra history entry was left behind. Anyone
      // arriving on `?action=check-in` from outside the app still gets that
      // legacy redirect; nothing inside the app should be using it.
      router.replace(ROUTES.ONE_LOCATION_CHECK_IN, {
        scroll: false,
      });
      return;
    }
    const desired = requested;
    if (
      pendingFlowRef.current !== null &&
      desired !== pendingFlowRef.current
    ) {
      return;
    }
    const wasPendingProgrammaticOpen =
      pendingFlowRef.current !== null && pendingFlowRef.current === desired;
    pendingFlowRef.current = null;
    const previousFlow = activeFlowRef.current;
    if (previousFlow === "share" && desired !== "share") {
      resetShareDraft();
    } else if (
      previousFlow !== "share" &&
      desired === "share" &&
      !wasPendingProgrammaticOpen
    ) {
      resetShareDraft();
    }
    activeFlowRef.current = desired;
    setFlow((current) => (current === desired ? current : desired));
    const urlCircleId = searchParams.get("circleId");
    setSelectedCircleId((current) =>
      desired === "circle-detail" && !urlCircleId ? current : urlCircleId,
    );
    setFlowSource(searchParams.get(FLOW_SOURCE_PARAM));
    if (desired === "none") {
      setShareStep("person");
      setShareReviewOpenRef.current(false);
      clearNamedCircleShareContextRef.current();
    }
  }, [
    nearbyCheckInAvailable,
    pathname,
    resetShareDraft,
    router,
    searchParams,
    searchParamsKey,
  ]);

  // When a share completes successfully (page bumps shareCompletedTick), close
  // the 2-step share flow and return to the main One Location hub.
  const lastShareTickRef = useRef(vm.shareCompletedTick);
  useEffect(() => {
    if (vm.shareCompletedTick !== lastShareTickRef.current) {
      lastShareTickRef.current = vm.shareCompletedTick;
      // Closing the flow returns to the hub; the share flow always launches
      // from the "Now" tab, so no explicit tab change is needed.
      setFlow("none");
      activeFlowRef.current = "none";
      const hasPendingUrlAction = Boolean(
        (searchParams.get(FLOW_ACTION_PARAM) || "").trim(),
      );
      pendingFlowRef.current = hasPendingUrlAction ? "none" : null;
      setShareStep("person");
      if (nearbyPrivateCheckIn) {
        router.replace(nearbyCheckInReturnHref, { scroll: false });
        return;
      }
      // An authored landing wins over the clean-up below, and has to be
      // decided HERE rather than pushed by the caller: this effect calls
      // router.replace on the very next render, so anything the caller
      // navigated to would simply be replaced away.
      if (vm.shareCompletedDestination) {
        router.replace(vm.shareCompletedDestination, { scroll: false });
        return;
      }
      // Drop the action param so the hub URL is clean after a completed share.
      if ((searchParams.get(FLOW_ACTION_PARAM) || "").trim()) {
        const params = new URLSearchParams(searchParams.toString());
        params.delete(FLOW_ACTION_PARAM);
        params.delete(FLOW_SOURCE_PARAM);
        const qs = params.toString();
        router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
      }
    }
  }, [
    vm.shareCompletedTick,
    vm.shareCompletedDestination,
    nearbyCheckInReturnHref,
    nearbyPrivateCheckIn,
    pathname,
    router,
    searchParams,
  ]);

  /* ----------------------------------------------------------------- */
  /* Task flows (full-screen, no local tabs)                           */
  /* ----------------------------------------------------------------- */
  if (flow !== "none") {
    return renderLocationSurface(
      <div
        ref={flowContainerRef}
        className="space-y-6 pt-2 pb-6 scroll-mt-[var(--top-shell-reserved-height)]"
        data-ambient-chrome-ignore
        data-testid="one-location-action-flow"
        data-location-type-scale="connect"
      >
        {flow === "share" ? (
          <ShareFlow
            vm={vm}
            step={shareStep}
            setStep={setShareStep}
            onClose={closeShareFlow}
            onOpenCircle={(circleId) => openCircleDetail(circleId, "push")}
            onAskPerson={openAskFlowForPerson}
            onManageConnections={() => router.push(ROUTES.CONNECT)}
          />
        ) : flow === "ask" ? (
          <AskFlow
            vm={vm}
            initialStep={askInitialStep}
            reason={reason}
            setReason={setReason}
            onClose={closeFlow}
          />
        ) : flow === "check-in" ? (
          <CheckInFlow
            vm={vm}
            entrySource={nearbyPrivateCheckIn ? "nearby" : undefined}
            onClose={
              nearbyPrivateCheckIn ? returnToNearbyCheckIn : () => closeFlow()
            }
          />
        ) : flow === "sos" ? (
          <SosFlow
            vm={vm}
            customMessage={sosCustomMessage}
            onCustomMessageChange={setSosCustomMessage}
            onClose={() => closeFlow("now")}
            onEditContacts={() => {
              if (smsSystemCircleId) {
                openCircleDetail(smsSystemCircleId, "push", SOS_FLOW_SOURCE);
              } else {
                openFlow("sms-contacts", SOS_FLOW_SOURCE);
              }
            }}
          />
        ) : flow === "sms-contacts" ? (
          <SmsContactsFlow
            recipients={vm.smsContactCandidates}
            circles={smsCircleChoices}
            selectedUserIds={vm.smsContactUserIds}
            busyKey={vm.busy}
            onAdd={vm.onAddSmsContact}
            onAddCircleMembers={(circleId, userIds) =>
              vm.onAddSmsCircle(circleId, userIds)
            }
            onLoadCircleMembers={(circleId) =>
              vm.onResolveNamedCircleRecipients(circleId, "sms")
            }
            onRemove={vm.onRemoveSmsContact}
            recipientLabel={vm.recipientLabel}
            recipientSubtitle={vm.recipientSubtitle}
            // The roster editor and the SOS panel must agree on who is ready:
            // both use the selected connections' encryption keys.
            isRecipientShareReady={
              vm.isSosRecipientShareReady ?? vm.isRecipientShareReady
            }
          />
        ) : flow === "create-circle" ? (
          <CreateCircleFlow
            key={`${vm.userId}:${vm.circleSessionScope}`}
            busy={vm.busy === "namedCircle" || vm.busy === "circleMemberInvite"}
            creationObservedByOwner
            showCircleType={false}
            onSubmit={vm.onCreateNamedCircle}
            onLoadPeople={vm.onLoadNamedCircleEligibleConnectionsPage}
            onAddPeople={vm.onInviteNamedCircleConnections}
            onComplete={(circleId) => openCircleDetail(circleId, "replace")}
          />
        ) : flow === "join-circle" ? (
          <JoinCircleFlow
            busy={vm.busy === "namedCircle"}
            initialCode={
              searchParams.get(CIRCLE_JOIN_CODE_PARAM)?.trim() || undefined
            }
            onResolve={vm.onResolveNamedCircleCode}
            onJoin={async (code) => {
              const result = await vm.onJoinNamedCircle(code);
              openCircleDetail(result.circle.id, "replace");
            }}
          />
        ) : flow === "circle-detail" ? (
          <CircleDetailFlow
            reloadSignal={
              vm.connectionGraphRevision + vm.circleStateRevision
            }
            circleId={
              selectedCircleId || String(searchParams.get("circleId") || "")
            }
            currentUserId={vm.userId}
            sessionScope={vm.circleSessionScope}
            initialCircleSummary={vm.circles.find((circle) => circle.id === (selectedCircleId || String(searchParams.get("circleId") || "")))}
            busy={vm.busy === "namedCircle"}
            onBack={() =>
              editingSosContacts
                ? openFlow("sos", undefined, "replace")
                : flowSource === "settings"
                  ? openFlow("settings", undefined, "replace")
                  : closeFlow("people")
            }
            onLoad={vm.onLoadNamedCircle}
            onLoadOverview={vm.onLoadNamedCircleOverview}
            onLoadMembersPage={vm.onLoadNamedCircleMembersPage}
            onRename={vm.onRenameNamedCircle}
            onGenerateCode={vm.onGenerateNamedCircleCode}
            onCopyCode={vm.onCopyNamedCircleCode}
            onShareCode={vm.onShareNamedCircleCode}
            onConnectMember={(circleId, memberUserId) =>
              vm.onConnectCircleMember(circleId, memberUserId)
            }
            onShareWithMember={(circleId, recipientUserId) => {
              void (async () => {
                const prepared = await vm.prepareNamedCircleShare(
                  circleId,
                  recipientUserId,
                );
                if (!prepared) return;
                setShareStep("details");
                openFlow("share", "circle");
              })();
            }}
            onRemoveMember={vm.onRemoveNamedCircleMember}
            onLoadEligibleConnections={vm.onLoadNamedCircleEligibleConnections}
            onLoadEligibleConnectionsPage={
              vm.onLoadNamedCircleEligibleConnectionsPage
            }
            onInviteConnections={vm.onInviteNamedCircleConnections}
            onCancelMemberInvite={vm.onCancelNamedCircleMemberInvite}
            onLeave={vm.onLeaveNamedCircle}
            onDelete={vm.onDeleteNamedCircle}
            onProceedToSms={
              editingSosContacts
                ? () => openFlow("sos", undefined, "replace")
                : undefined
            }
          />
        ) : flow === "active-shares" ||
          flow === "shared-with-me" ||
          flow === "needs-review" ? (
          <LocationDetailFlow
            kind={flow}
            vm={vm}
            collapsedGrantIds={collapsedGrantIds}
            onRequestLocation={() => openFlow("ask")}
            onStartShare={() => {
              vm.clearNamedCircleShareContext();
              openShareFlow();
            }}
            onEditLiveShareDurationStart={openLiveShareDuration}
            onCollapseGrant={(grantId) =>
              setCollapsedGrantIds((current) => new Set(current).add(grantId))
            }
            onExpandGrant={(grant) => {
              setCollapsedGrantIds((current) => {
                const next = new Set(current);
                next.delete(grant.id);
                return next;
              });
              if (!vm.decryptedPoints[grant.id]) vm.onViewGrant(grant);
            }}
          />
        ) : flow === "invite" ? (
          <InviteFlow vm={vm} />
        ) : flow === "settings" ? (
          <LocationSettingsFlow
            vm={vm}
            smsContactCount={vm.smsContactUserIds.length}
            onManageSmsContacts={() => {
              if (smsSystemCircleId) {
                openCircleDetail(smsSystemCircleId, "push", "settings");
              } else {
                openFlow("sms-contacts", "settings");
              }
            }}
            onOpenPlaceRatings={() => openFlow("places-visited", "settings")}
          />
        ) : flow === "places-visited" ? (
          <PlacesVisitedFlow />
        ) : flow === "ratings" ? (
          <PlaceRatings />
        ) : // Every FlowKind above is matched, and `none` never reaches here.
        // This used to fall through to the temporary-link screen, so any
        // flow slug nobody had wired up quietly rendered "Share outside your
        // Circle" instead of failing visibly.
        null}
      </div>,
    );
  }

  /* ----------------------------------------------------------------- */
  /* Hub (Now | People | Links)                                        */
  /* ----------------------------------------------------------------- */
  return renderLocationSurface(
    <div
      data-location-hub
      data-location-type-scale="connect"
      className="min-w-0 w-full"
    >
      <div className="contents" data-testid="one-location-status-row">
        <h1 className="sr-only">Location</h1>
        <LocationHeaderActions vm={vm} />
      </div>

      {tab === "now" && vm.savedPlacesBanner?.visible ? (
        <div className="mb-3">
          <SavedPlacesBanner {...vm.savedPlacesBanner} />
        </div>
      ) : null}

      {/*
        Directly under the header, above the tabs, because a blocked permission
        is not a detail of one tab — it is the reason every Location feature
        below is inert. It used to be announced only by the word "blocked" in
        the header status and a toast that had already gone, which is how
        someone ended up on this screen with nothing to act on.
      */}
      {vm.locationBlocked ? (
        <div className="mb-3">
          <LocationPermissionRecoveryCard
            blocked={vm.locationBlocked}
            busy={vm.locationAcquiring}
            onRetry={vm.onShowMyLocation}
            onOpenSettings={vm.onOpenLocationSettings}
            lastCheckedMessage={vm.lastLocationCheckedMessage}
          />
        </div>
      ) : null}

      <NativeLocationReactOnly>
        <TopBarRouteExtension width="agent" className="pb-0">
          <div data-top-chrome-collapse-consumer="">
            <TopShellTabs
              tabSet={{
                ...LOCATION_TAB_DEFINITION,
                activeValue: tab,
              }}
            />
          </div>
        </TopBarRouteExtension>
      </NativeLocationReactOnly>

      <div>
        <SwipeViews
          panelInset="page"
          tabSetId={LOCATION_TAB_DEFINITION.id}
          activeValue={tab}
          options={LOCATION_SWIPE_OPTIONS}
          onSelectionChange={(value) => setTab(value as LocationHubTab)}
          viewportMinHeight="fill"
          heightMode="active"
        >
          <LocationHubPanel>
            <NowHub
              vm={vm}
              onEditLiveShareDurationStart={openLiveShareDuration}
              onStartShare={() => {
                vm.clearNamedCircleShareContext();
                openShareFlow();
              }}
              onOpenMap={() => router.push(ROUTES.ONE_LOCATION_MAP)}
              // The app's own Location settings, not the OS permission
              // screen. This tile carries voiceActionId
              // "location.open_settings", a route action to
              // ?action=settings -- so asking for it by voice already
              // opened the right screen while tapping it left the app
              // entirely. onOpenLocationSettings stays where it belongs:
              // the permission recovery cards, whose whole job is sending
              // someone to the OS to grant access.
              onOpenSettings={openSettings}
              onCheckIn={() =>
                nearbyCheckInAvailable
                  ? router.push(ROUTES.ONE_LOCATION_CHECK_IN)
                  : openFlow("check-in")
              }
              onSos={() => openFlow("sos")}
              onOpenActiveShares={() => openFlow("active-shares")}
              onRequestLocation={() => openFlow("ask")}
              onOpenLinks={() => setTab("links")}
            />
          </LocationHubPanel>

          <LocationHubPanel>
            <PeopleHub
              vm={vm}
              onAddConnections={() => router.push(ROUTES.CONNECT)}
              onInvite={() => openFlow("invite")}
              onOpenCircleManager={() => router.push(connectCirclesHref())}
              focusedInviteId={focusedCircleMemberInviteId}
              onDismissFocusedInvite={dismissFocusedCircleMemberInvite}
              onStartShare={openShareFlow}
              onStartAsk={openAskFlowForPerson}
              onOpenActiveShares={() => openFlow("active-shares")}
              onOpenSharedWithMe={() => openFlow("shared-with-me")}
              onOpenNeedsReview={() => openFlow("needs-review")}
            />
          </LocationHubPanel>

          <LocationHubPanel>
            <LinksHub vm={vm} onInvite={() => openFlow("invite")} />
          </LocationHubPanel>
        </SwipeViews>
      </div>
    </div>,
  );
}

function LocationFeatureRoot({
  vm,
  liveShareDurationTriggerRef,
  children,
}: {
  vm: LocationHubViewModel;
  liveShareDurationTriggerRef: { current: HTMLElement | null };
  children: ReactNode;
}) {
  return (
    <>
      <LocationTypographyProvider>
      <SettingsPresentationProvider density="compact">
        {children}
        <LiveShareDurationDialog
          vm={vm}
          triggerRef={liveShareDurationTriggerRef}
        />
      </SettingsPresentationProvider>
      </LocationTypographyProvider>
    </>
  );
}

function LiveShareDurationDialog({
  vm,
  triggerRef,
}: {
  vm: LocationHubViewModel;
  triggerRef: { current: HTMLElement | null };
}) {
  const native = useNativeLocationEnabled();
  useBackLayer(ROUTES.ONE_LOCATION, native && vm.liveShareDurationEditing ? 4 : 0, () => { if (!vm.liveShareDurationSaving) vm.onEditLiveShareDurationCancel(); return true; });
  const grant = vm.liveShareDurationGrantId
    ? vm.activeOwnerGrants.find(
        (candidate) => candidate.id === vm.liveShareDurationGrantId,
      )
    : vm.liveShare?.stoppableGrantId
      ? vm.activeOwnerGrants.find(
          (candidate) => candidate.id === vm.liveShare?.stoppableGrantId,
        )
      : null;
  const title =
    grant?.durationMode === "until_stopped"
      ? "Set an end time"
      : "Change end time";

  return (
    <NativeLocationLayer overlay nested when={Boolean(grant && vm.liveShareDurationEditing)} title={title} viewKey={`duration:${grant?.id}`} sections={[{ key: "duration", rows: [{ key: "duration", label: title, detail: shareEndsAtLabel(vm.liveShareDurationHours, vm.nowMs), choices: [...CHANGE_TIME_DURATION_LADDER, { value: SHARE_DURATION_UNTIL_STOP_VALUE, label: "Until I stop" }, ...(![...CHANGE_TIME_DURATION_LADDER.map(option => option.value), SHARE_DURATION_UNTIL_STOP_VALUE].includes(vm.liveShareDurationHours) ? [{ value: vm.liveShareDurationHours, label: "Current duration" }] : [])].map(option => ({ key: option.value, label: option.label, selected: vm.liveShareDurationHours === option.value, run: () => vm.setLiveShareDurationHours(option.value) })), enabled: !vm.liveShareDurationSaving }] }, { key: "actions", rows: [{ key: "save-duration", label: "Save", prominent: true, enabled: !vm.liveShareDurationSaving, pending: vm.liveShareDurationSaving, run: vm.onSaveLiveShareDuration }, { key: "cancel-duration", label: "Cancel", enabled: !vm.liveShareDurationSaving, run: vm.onEditLiveShareDurationCancel }] }]}><Dialog
      modal
      open={Boolean(grant && vm.liveShareDurationEditing) && !native}
      onOpenChange={(open) => {
        if (!open && !vm.liveShareDurationSaving) {
          vm.onEditLiveShareDurationCancel();
        }
      }}
    >
      <DialogContent
        className="max-w-[min(560px,calc(100%-2rem))] gap-4 rounded-[18px] p-[18px] sm:max-w-[560px]"
        showCloseButton={!vm.liveShareDurationSaving}
        srDescription="Choose how long this live location share should continue."
        aria-modal="true"
        aria-busy={vm.liveShareDurationSaving}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = triggerRef.current;
          triggerRef.current = null;
          if (trigger?.isConnected) {
            trigger.focus();
          } else if (trigger?.dataset.shareDurationGrantId) {
            // Rotation can replace the mobile categories with the desktop
            // comparison while this dialog is open. Return to the same grant's
            // newly mounted control rather than its disconnected old trigger.
            const grantId = trigger.dataset.shareDurationGrantId;
            const replacement = Array.from(document.querySelectorAll<HTMLButtonElement>(
              "[data-share-duration-grant-id]",
            )).find((control) => control.dataset.shareDurationGrantId === grantId && !control.disabled);
            replacement?.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (vm.liveShareDurationSaving) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (vm.liveShareDurationSaving) event.preventDefault();
        }}
      >
        <DialogHeader className="gap-1 text-left">
          <DialogTitle data-location-type-role="overlay-title" className="text-[20px] font-semibold leading-[25px] text-[color:var(--app-primary-label)]">
            {title}
          </DialogTitle>
        </DialogHeader>
        <LiveShareDurationEditor
          value={vm.liveShareDurationHours}
          onChange={vm.setLiveShareDurationHours}
          onCancel={vm.onEditLiveShareDurationCancel}
          onSave={vm.onSaveLiveShareDuration}
          saving={vm.liveShareDurationSaving}
          surface={false}
        />
      </DialogContent>
    </Dialog></NativeLocationLayer>
  );
}

const LOCATION_GROUP_SURFACE =
  "overflow-hidden rounded-[16px] bg-[color:var(--app-primary-surface)] ring-1 ring-inset ring-[color:var(--app-separator)]";

const LOCATION_GROUP_SHELL_CLASSNAME =
  "[--settings-group-radius:var(--app-radius-md)] !rounded-[var(--app-radius-md)] !bg-[color:var(--app-primary-surface)] !shadow-[var(--app-card-shadow-standard)] ring-1 ring-inset ring-[color:var(--app-separator)] dark:!shadow-none";

function LocationHubPanel({ children }: { children: ReactNode }) {
  return (
    <div className="min-w-0 w-full space-y-3.5 overflow-x-clip">
      {children}
    </div>
  );
}

function describeStopAllSharesScope(params: {
  grants: readonly OneLocationGrant[];
  fallbackPeopleCount?: number;
  fallbackGrantCount?: number;
  fallbackHasSms?: boolean;
}): string {
  const groups = groupGrantsByCounterpart([...params.grants], "owner");
  const peopleCount = groups.length || params.fallbackPeopleCount || 0;
  const hasSms =
    params.grants.some(isSmsTriggeredGrant) || Boolean(params.fallbackHasSms);
  const peopleLabel =
    peopleCount === 1 ? "1 person" : `${peopleCount} people`;
  const tail = "Public links and nearby check-ins stay on.";
  if (hasSms) {
    return peopleCount > 0
      ? `Stops location sharing with ${peopleLabel} and your Save My Soul alert. ${tail}`
      : `Stops all location shares and your Save My Soul alert. ${tail}`;
  }
  return peopleCount > 0
    ? `Stops location sharing with ${peopleLabel}. ${tail}`
    : `Stops all active location shares. ${tail}`;
}

/* =================================================================== */
/* NOW HUB                                                              */
/* =================================================================== */

function LocationUpdatesPausedBanner({
  pausedUntil,
  busy,
  onResume,
  testId,
}: {
  pausedUntil: string;
  busy?: boolean;
  onResume?: () => void;
  testId: string;
}) {
  const pausedUntilMs = parseTimestamp(pausedUntil);
  const heading =
    pausedUntilMs !== null
      ? `Updates paused until ${formatShareEndsAt(pausedUntilMs)}`
      : "Location updates are paused";
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-amber-900 dark:text-amber-100"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
          />
          <p
            data-location-type-role="status"
            className="text-[13px] font-semibold uppercase leading-[18px] tracking-[0.06em] text-amber-800 dark:text-amber-200"
          >
            {heading}
          </p>
        </div>
        <p className="text-[13px] leading-[18px] text-amber-900/85 dark:text-amber-100/85">
          SMS alerts (Save My Soul) stay ready.
        </p>
      </div>
      {onResume ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-11 shrink-0 rounded-full"
          disabled={busy}
          onClick={onResume}
          data-testid={`${testId}-resume`}
        >
          Resume
        </Button>
      ) : null}
    </div>
  );
}

function NowHub({
  vm,
  onEditLiveShareDurationStart,
  onStartShare,
  onCheckIn,
  onSos,
  onOpenMap,
  onOpenSettings,
  onOpenActiveShares,
  onRequestLocation,
  onOpenLinks,
}: {
  vm: LocationHubViewModel;
  onEditLiveShareDurationStart: (
    grantId: string | undefined,
    trigger: HTMLElement,
  ) => void;
  onStartShare: () => void;
  onCheckIn: () => void;
  onSos: () => void;
  onOpenMap: () => void;
  onOpenSettings: () => void;
  onOpenActiveShares: () => void;
  onRequestLocation: () => void;
  onOpenLinks?: () => void;
}) {
  // Now stays focused on your own sharing actions, Map, and Settings.
  // Incoming shares live on Map and People; incoming requests live in People,
  // Feed, and Consent Center (while ?action=shared-with-me and ?action=needs-review
  // stay reachable from those surfaces, notifications, and voice/chat).
  const activityRows = [
    {
      leading: <LocationMenuListIcon name="pin" />,
      title: "Sent pins",
      value: vm.activeOwnerPins?.length ?? 0,
      ariaLabel: "Sent pins",
      onClick: onOpenActiveShares,
      voiceControlId: "one-location-action-sent-pins",
      voiceActionId: "location.open_active_shares",
    },
  ].filter((row) => row.value > 0);
  const moreRows = [
    {
      leading: <LocationMenuListIcon name="map" />,
      title: "Map",
      ariaLabel: "Map",
      onClick: onOpenMap,
      voiceControlId: "one-location-action-map",
      voiceActionId: "location.open_map",
    },
    {
      leading: <LocationMenuListIcon name="settings" />,
      title: "Settings",
      ariaLabel: "Settings",
      onClick: onOpenSettings,
      voiceControlId: "one-location-action-settings",
      voiceActionId: "location.open_settings",
    },
  ];
  const share = vm.liveShare;
  const [stopAllConfirmOpen, setStopAllConfirmOpen] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [pendingStopSingle, setPendingStopSingle] = useState<{
    grantId: string;
    name: string;
    isSms: boolean;
    expiresAt: string | null;
    durationMode: string | null;
  } | null>(null);
  const stoppingAllRef = useRef(false);
  useEffect(() => {
    setStopAllConfirmOpen(false);
    setPendingStopSingle(null);
  }, [vm.userId]);
  const confirmStopAllFromNow = async () => {
    if (stoppingAllRef.current || !vm.onStopAllShares) return;
    stoppingAllRef.current = true;
    setStoppingAll(true);
    try {
      if (await vm.onStopAllShares()) setStopAllConfirmOpen(false);
    } finally {
      stoppingAllRef.current = false;
      setStoppingAll(false);
    }
  };
  const managedOwnerGrants = useMemo(
    () => vm.manageSharingGrants ?? vm.activeOwnerGrants,
    [vm.activeOwnerGrants, vm.manageSharingGrants],
  );
  const nowStopAllDescription = describeStopAllSharesScope({
    grants: managedOwnerGrants,
    fallbackPeopleCount: vm.liveShare?.count,
    fallbackGrantCount: vm.liveShare?.grantCount,
    fallbackHasSms: Boolean(
      vm.liveShare?.singleGrantIsSms ||
        (vm.liveShare?.audience?.smsCount ?? 0) > 0,
    ),
  });
  const canStopAllFromNow =
    Boolean(vm.onStopAllShares) &&
    (managedOwnerGrants.length > 1 || (vm.liveShare?.grantCount ?? 0) > 1);
  const native = useNativeLocationEnabled();
  const [pendingRevokePublic, setPendingRevokePublic] =
    useState<OneLocationPublicInvite | null>(null);
  useEffect(() => {
    setPendingRevokePublic(null);
  }, [vm.userId]);
  useBackLayer(
    ROUTES.ONE_LOCATION,
    stopAllConfirmOpen || Boolean(pendingRevokePublic) || Boolean(pendingStopSingle) ? 3 : 0,
    () => {
      if (pendingStopSingle) {
        if (vm.revokingGrantId !== pendingStopSingle.grantId) setPendingStopSingle(null);
        return true;
      }
      if (pendingRevokePublic) {
        if (vm.busy !== "publicRevoke") setPendingRevokePublic(null);
        return true;
      }
      if (stopAllConfirmOpen) {
        if (!stoppingAllRef.current) setStopAllConfirmOpen(false);
        return true;
      }
      return false;
    },
  );
  const precisionLabel = formatLocationPrecisionLabel(vm.locationPrecision);
  const isLocationPaused = Boolean(vm.locationPaused || vm.locationPausedUntil);
  const resumeLocationUpdatesAction = vm.locationPausedUntil
    ? vm.onResumeLocationUpdates
    : vm.onShowMyLocation;
  const hasLivePublicLink = Boolean(
    vm.latestActivePublicInvite || vm.publicInviteUrl,
  );
  const livePublicLinkCount = Math.max(
    hasLivePublicLink ? 1 : 0,
    vm.activePublicInviteCount ?? 0,
  );
  const singleGrant = Boolean(share?.grantCount === 1 && share.stoppableGrantId);
  const endsAt = parseTimestamp(share?.endsAt);
  const startedAt = parseTimestamp(share?.startedAt);
  const footer = share ? !singleGrant && share.audience ? undefined :
    (!share.audience ? liveShareTimeSummary(share) : null) ?? (endsAt === null ? "Until you stop" : `Ends ${formatShareEndsAt(endsAt)}`) : undefined;
  const nativeSections: NativeWorkspaceSurfaceSection[] = [
    { key: "sharing", rows: share ? [{ key: "active", label: liveShareTitle(share), locationShare: {
      count: share.count, singleGrant, ...(startedAt === null ? {} : { startedAt }), ...(endsAt === null ? {} : { endsAt }),
      ...(footer ? { footer } : {}),
      people: (share.people?.length ? share.people.map(person => ({ name: person.displayName, photoUrl: person.photoUrl })) :
        share.names.map(name => ({ name }))).slice(0, 2),
      ...(share.audience ? { audience: { locationCount: share.audience.locationCount, smsCount: share.audience.smsCount, bothCount: share.audience.bothCount } } : {}),
    }, inlineActions: [
      singleGrant ? { key: "stop", label: share.singleGrantIsSms ? "Stop SMS" : "Stop", tone: "danger",
        enabled: vm.revokingGrantId !== share.stoppableGrantId, pending: vm.revokingGrantId === share.stoppableGrantId,
        run: () => vm.onStopGrant(share.stoppableGrantId!) } :
        { key: "manage", label: "Manage", tone: "ghost", run: onOpenActiveShares },
      { key: "share-more", label: "Share with more", tone: "primary", run: onStartShare },
      ...(singleGrant && !share.singleGrantIsSms ? [{ key: "duration", label: endsAt === null ? "Set an end time" : "Change end time", tone: "ghost" as const,
        run: () => vm.onEditLiveShareDurationStart(undefined) }] : []),
    ] }] : vm.latestActivePublicInvite ? [{
      key: "public-link", label: isLocationPaused ? "Public link paused" : "Public link active",
      inlineActions: [{ key: "stop-link", label: "Stop link", tone: "danger",
        pending: vm.busy === "publicRevoke", enabled: vm.busy !== "publicRevoke",
        run: () => { if (vm.latestActivePublicInvite) setPendingRevokePublic(vm.latestActivePublicInvite); } }],
    }] : [{ key: "share-intro", label: "You're not sharing", artworkId: "location-share-pulse",
      inlineActions: [{ key: "share", label: "Share location", tone: "primary", run: onStartShare }] }] },
    { key: "actions", layout: "tiles", rows: [
      { key: "ask", label: "Ask for location", symbol: "person.crop.circle.badge.questionmark", run: onRequestLocation },
      { key: "check-in", label: "Check in", symbol: "mappin.and.ellipse", run: onCheckIn },
      { key: "sos", label: "Emergency contact", detail: "Send your live location to emergency contacts.", symbol: "sos.circle", destructive: true, run: onSos },
    ] },
    { key: "more", rows: [
      ...activityRows.filter(row => row.value > 0).map(row => ({ key: row.voiceControlId, label: row.title, detail: String(row.value), run: row.onClick })),
      { key: "map", label: "Map", run: onOpenMap, web: true },
      { key: "settings", label: "Settings", run: onOpenSettings },
    ] },
  ];
  const nowNativeConfirmation = pendingRevokePublic
    ? {
        title: "Revoke public location link?",
        description: `Anyone holding this link will immediately lose access to your live location.${
          pendingRevokePublic.expiresAt
            ? ` Currently ${formatExpiresAtLabel(pendingRevokePublic.expiresAt, vm.nowMs).toLowerCase()}.`
            : ""
        }`,
        confirm: {
          key: "revoke-public-link",
          label: "Revoke link",
          destructive: true,
          enabled: vm.busy !== "publicRevoke",
          pending: vm.busy === "publicRevoke",
          run: () => {
            const target = pendingRevokePublic;
            setPendingRevokePublic(null);
            vm.onRevokePublicInvite(target);
          },
        },
        cancelLabel: "Keep link",
        cancel: () => {
          if (vm.busy !== "publicRevoke") setPendingRevokePublic(null);
        },
      }
    : undefined;
  return (
    <NativeLocationLayer tab="now" title="Location" sections={nativeSections} confirmation={nowNativeConfirmation}>
    <div className="min-w-0 w-full space-y-2.5 pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)] pt-4" data-testid="one-location-now-hub">
      {vm.locationPausedUntil && !vm.liveShare ? (
        <LocationUpdatesPausedBanner
          pausedUntil={vm.locationPausedUntil}
          busy={vm.accountSettingsBusy}
          onResume={resumeLocationUpdatesAction}
          testId="one-location-now-paused-banner"
        />
      ) : null}
      {/* Sharing is the one thing on this screen that keeps running after you
          leave it, so it reports itself first and keeps its own clock. */}
      {vm.liveShare ? (
        <>
          <LiveShareStatusCard
            status={vm.liveShare}
            paused={isLocationPaused}
            pausedUntil={vm.locationPausedUntil}
            precisionLabel={precisionLabel}
            onResume={resumeLocationUpdatesAction}
            onManage={onOpenActiveShares}
            onStop={
              vm.liveShare.grantCount === 1 && vm.liveShare.stoppableGrantId
                ? () => {
                    const grantId = vm.liveShare?.stoppableGrantId ?? "";
                    if (!grantId) return;
                    const singleName = vm.liveShare?.names?.[0]?.trim() || "this person";
                    const isSms = Boolean(vm.liveShare?.singleGrantIsSms);
                    const matchedGrant = managedOwnerGrants.find(
                      (grant) => grant.id === grantId,
                    );
                    if (!native) {
                      setPendingStopSingle({
                        grantId,
                        name: singleName,
                        isSms,
                        expiresAt: matchedGrant?.expiresAt ?? null,
                        durationMode: matchedGrant?.durationMode ?? null,
                      });
                      return;
                    }
                    vm.onStopGrant(grantId);
                  }
                : undefined
            }
            stopBusy={
              vm.liveShare.grantCount === 1 &&
              Boolean(vm.liveShare.stoppableGrantId) &&
              vm.revokingGrantId === vm.liveShare.stoppableGrantId
            }
            onStopAll={
              canStopAllFromNow
                ? () => setStopAllConfirmOpen(true)
                : undefined
            }
            stopAllBusy={stoppingAll}
            // Same gate as Stop, for the same reason: with several shares
            // running there is no single one for "change time" to mean.
            onChangeDuration={
              vm.liveShare.grantCount === 1 &&
              vm.liveShare.stoppableGrantId &&
              !vm.liveShare.singleGrantIsSms
                ? (trigger) => onEditLiveShareDurationStart(undefined, trigger)
                : undefined
            }
            onShareMore={onStartShare}
            onEnded={vm.onLiveShareEnded}
          />
          <AlertDialog
            open={Boolean(pendingStopSingle) && !native}
            onOpenChange={(open) => {
              if (!open && (!pendingStopSingle || vm.revokingGrantId !== pendingStopSingle.grantId)) {
                setPendingStopSingle(null);
              }
            }}
          >
            <StopAllDialogContent size="sm" data-location-type-scale="connect">
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {pendingStopSingle?.isSms
                    ? `Stop Save My Soul alert with ${pendingStopSingle.name}?`
                    : pendingStopSingle
                      ? `Stop sharing with ${pendingStopSingle.name}?`
                      : "Stop sharing?"}
                </AlertDialogTitle>
                <AlertDialogDescription className="sr-only">
                  Confirm stopping live location sharing.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel
                  disabled={Boolean(pendingStopSingle && vm.revokingGrantId === pendingStopSingle.grantId)}
                >
                  Keep sharing
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={Boolean(pendingStopSingle && vm.revokingGrantId === pendingStopSingle.grantId)}
                  onClick={(event) => {
                    event.preventDefault();
                    if (!pendingStopSingle) return;
                    const targetGrantId = pendingStopSingle.grantId;
                    setPendingStopSingle(null);
                    vm.onStopGrant(targetGrantId);
                  }}
                >
                  {pendingStopSingle && vm.revokingGrantId === pendingStopSingle.grantId
                    ? "Stopping"
                    : pendingStopSingle?.isSms
                      ? "Stop Save My Soul alert"
                      : "Stop sharing"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </StopAllDialogContent>
          </AlertDialog>
          <AlertDialog
            open={stopAllConfirmOpen}
            onOpenChange={(open) => {
              if (!stoppingAllRef.current) setStopAllConfirmOpen(open);
            }}
          >
            <StopAllDialogContent size="sm" data-location-type-scale="connect">
              <AlertDialogHeader>
                <AlertDialogTitle>Stop all shares?</AlertDialogTitle>
                <AlertDialogDescription>
                  {nowStopAllDescription}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={stoppingAll}>Keep sharing</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={stoppingAll}
                  onClick={(event) => {
                    event.preventDefault();
                    void confirmStopAllFromNow();
                  }}
                >
                  {stoppingAll ? "Stopping" : "Stop all"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </StopAllDialogContent>
          </AlertDialog>
        </>
      ) : null}
      {hasLivePublicLink ? (
        <section
          aria-label="Active public location link"
          data-testid="one-location-now-public-link"
          className="rounded-[20px] bg-[color:var(--app-primary-surface)] p-4 ring-1 ring-inset ring-[color:var(--app-separator)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className={cn(
                  "h-2 w-2 shrink-0 rounded-full",
                  isLocationPaused ? "bg-amber-500" : "bg-emerald-500",
                )}
              />
              <span
                data-location-type-role="status"
                className={cn(
                  "text-[13px] font-semibold uppercase leading-[18px] tracking-[0.06em]",
                  isLocationPaused
                    ? "text-amber-700 dark:text-amber-300"
                    : "text-emerald-700 dark:text-emerald-300",
                )}
              >
                {isLocationPaused
                  ? `Public link paused · ${livePublicLinkCount} active ${livePublicLinkCount === 1 ? "link" : "links"}`
                  : `Public link live · ${livePublicLinkCount} active ${livePublicLinkCount === 1 ? "link" : "links"}`}
              </span>
            </span>
            {onOpenLinks ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={onOpenLinks}
                className="h-auto p-0 text-[13px] font-semibold text-[color:var(--app-accent)]"
              >
                Manage
              </Button>
            ) : null}
          </div>
          <p className="mt-1.5 text-[14px] leading-[20px] text-[color:var(--app-secondary-label)]">
            {vm.latestActivePublicInvite?.linkLabel?.trim()
              ? `${vm.latestActivePublicInvite.linkLabel.trim()} · `
              : ""}
            {publicLinkExpirySummary(
              vm.latestActivePublicInvite,
              vm.expiresCountdownLabel,
              vm.publicLinkDurationHours,
              vm.nowMs,
            )}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {vm.publicInviteUrl ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={() => void vm.onCopyPublicInvite()}
              >
                Copy link
              </Button>
            ) : null}
            {!vm.liveShare ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={onStartShare}
              >
                Share with people
              </Button>
            ) : null}
            {vm.latestActivePublicInvite ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                disabled={vm.busy === "publicRevoke"}
                onClick={() => {
                  if (vm.latestActivePublicInvite) {
                    setPendingRevokePublic(vm.latestActivePublicInvite);
                  }
                }}
                className="h-auto px-2 text-[13px] font-medium text-[color:var(--app-destructive)]"
              >
                {vm.busy === "publicRevoke" ? "Revoking" : "Revoke link"}
              </Button>
            ) : null}
          </div>
          <AlertDialog
            open={Boolean(pendingRevokePublic) && !native}
            onOpenChange={(open) => {
              if (!open && vm.busy !== "publicRevoke") {
                setPendingRevokePublic(null);
              }
            }}
          >
            <StopAllDialogContent size="sm" data-location-type-scale="connect">
              <AlertDialogHeader>
                <AlertDialogTitle>Revoke public location link?</AlertDialogTitle>
                <AlertDialogDescription>
                  Anyone holding this link will immediately lose access to your live location.
                  {pendingRevokePublic?.expiresAt
                    ? ` Currently ${formatExpiresAtLabel(pendingRevokePublic.expiresAt, vm.nowMs).replace(/^Expires/, "expires")}.`
                    : ""}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={vm.busy === "publicRevoke"}>
                  Keep link
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={vm.busy === "publicRevoke"}
                  onClick={(event) => {
                    event.preventDefault();
                    if (!pendingRevokePublic) return;
                    const target = pendingRevokePublic;
                    setPendingRevokePublic(null);
                    vm.onRevokePublicInvite(target);
                  }}
                >
                  {vm.busy === "publicRevoke" ? "Revoking" : "Revoke link"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </StopAllDialogContent>
          </AlertDialog>
        </section>
      ) : null}
      {/* Every row and cell below carries the `control_ids` / `action_id` pair
          it was authored with in the Location voice action contract, so One and
          the search bar can name the individual control a person is asking for
          rather than only the screen it lives on. */}
      {!vm.liveShare && !hasLivePublicLink ? (
        <LocationPrimaryShareCard
          onClick={onStartShare}
        />
      ) : null}
      <LocationActionGrid
        items={[
          {
            title: "Ask for location",
            ariaLabel: "Ask for location",
            icon: <LocationMenuGlyph name="ask" size={21} />,
            tone: "blue",
            onClick: onRequestLocation,
            controlId: "one-location-action-ask",
            actionId: "location.open_ask",
            testId: "one-location-request-row",
          },
          {
            title: "Check in",
            ariaLabel: "Check in",
            icon: <LocationMenuGlyph name="checkIn" size={21} />,
            tone: "blue",
            onClick: onCheckIn,
            controlId: "one-location-action-check-in",
            actionId: "location.open_check_in",
          },
          {
            title: "Emergency contact",
            subtitle: "Send your live location to emergency contacts.",
            ariaLabel: "Emergency contact - Send your live location to emergency contacts.",
            icon: <SmsTextIcon bare className="text-[11px] tracking-[-0.02em]" />,
            tone: "red",
            onClick: onSos,
            controlId: "one-location-action-sos",
            actionId: "location.open_sos",
          },
        ]}
      />

      {activityRows.length ? (
        <div>
          <LocationMenuListGroup testId="one-location-now-activity">
            {activityRows.map((row) => (
              <LocationMenuListRow
                key={row.voiceControlId}
                leading={row.leading}
                title={row.title}
                trailingValue={row.value}
                ariaLabel={row.ariaLabel}
                onClick={row.onClick}
                voiceControlId={row.voiceControlId}
                voiceActionId={row.voiceActionId}
              />
            ))}
          </LocationMenuListGroup>
        </div>
      ) : null}
      <div>
        <LocationMenuListGroup testId="one-location-now-more">
          {moreRows.map((row) => (
            <LocationMenuListRow
              key={row.voiceControlId}
              leading={row.leading}
              title={row.title}
              ariaLabel={row.ariaLabel}
              onClick={row.onClick}
              voiceControlId={row.voiceControlId}
              voiceActionId={row.voiceActionId}
            />
          ))}
        </LocationMenuListGroup>
      </div>
    </div>
    </NativeLocationLayer>
  );
}

function LocationMenuListGroup({
  children,
  testId,
}: {
  children: ReactNode;
  testId: string;
}) {
  return (
    <div
      data-ui-role="grouped-card"
      data-testid={testId}
      className={LOCATION_GROUP_SURFACE}
    >
      {children}
    </div>
  );
}

function LocationMenuListRow({
  leading,
  title,
  trailingValue,
  ariaLabel,
  onClick,
  testId,
  voiceControlId,
  voiceActionId,
}: {
  leading: ReactNode;
  title: string;
  trailingValue?: number;
  ariaLabel: string;
  onClick: () => void;
  testId?: string;
  voiceControlId: string;
  voiceActionId: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-voice-control-id={voiceControlId}
      data-voice-action-id={voiceActionId}
      data-voice-label={ariaLabel}
      aria-label={ariaLabel}
      onClick={onClick}
      className="group flex min-h-12 w-full cursor-pointer items-center justify-between border-b border-[color:var(--app-separator)] px-[14px] py-2 text-left transition-colors last:border-b-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
    >
      <span className="flex min-w-0 items-center gap-3">
        {leading}
        <RowLabel
          as="span"
          className="min-w-0 group-hover:text-[color:var(--app-accent)]"
        >
          {title}
        </RowLabel>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {typeof trailingValue === "number" ? (
          <TrailingValue as="span" className="min-w-4 text-right">
            {trailingValue}
          </TrailingValue>
        ) : null}
        <ChevronRight
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 text-[color:var(--app-tertiary-label)] transition-transform group-active:translate-x-0.5"
        />
      </span>
    </button>
  );
}

type LocationActionGridItem = {
  title: string;
  subtitle?: string;
  ariaLabel: string;
  icon: ReactNode;
  tone: "blue" | "red";
  onClick: () => void;
  controlId: string;
  actionId: string;
  testId?: string;
};

function LocationActionGrid({ items }: { items: LocationActionGridItem[] }) {
  const regularItems = items.filter((item) => item.tone !== "red");
  const emergencyItem = items.find((item) => item.tone === "red");

  return (
    <section
      aria-label="Actions"
      className="space-y-2.5"
      data-testid="one-location-now-actions"
    >
      <div
        data-one-location-action-grid=""
        className="grid grid-cols-2 gap-2.5"
      >
        {regularItems.map((item) => (
          <button
            key={item.controlId}
            type="button"
            data-testid={item.testId}
            data-one-location-action-cell=""
            data-voice-control-id={item.controlId}
            data-voice-action-id={item.actionId}
            data-voice-label={item.ariaLabel}
            aria-label={item.ariaLabel}
            onClick={item.onClick}
            className="group flex h-[88px] min-h-[88px] min-w-0 flex-col items-center justify-center gap-1.5 rounded-[14px] bg-[color:var(--app-primary-surface)] px-3 py-3 text-center shadow-none ring-1 ring-inset ring-[color:var(--app-separator)] transition-[background-color,transform] [-webkit-tap-highlight-color:transparent] hover:bg-[color:var(--app-secondary-surface)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
          >
            <span
              aria-hidden
              data-one-location-action-icon=""
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center text-[color:var(--app-accent)] [&_svg]:h-[25px] [&_svg]:w-[25px] md:h-9 md:w-9 md:[&_svg]:h-7 md:[&_svg]:w-7"
            >
              {item.icon}
            </span>
            <span className="min-w-0">
              <RowLabel as="span" className="block min-w-0">
                {item.title}
              </RowLabel>
            </span>
          </button>
        ))}
      </div>
      {emergencyItem ? (
        <button
          key={emergencyItem.controlId}
          type="button"
          data-testid={emergencyItem.testId}
          data-one-location-sms-row=""
          data-one-location-emergency-cell=""
          data-voice-control-id={emergencyItem.controlId}
          data-voice-action-id={emergencyItem.actionId}
          data-voice-label={emergencyItem.ariaLabel}
          aria-label={emergencyItem.ariaLabel}
          onClick={emergencyItem.onClick}
          className="group mt-0 flex min-h-[68px] w-full items-center justify-between gap-3.5 rounded-[14px] bg-[color:var(--app-primary-surface)] px-4 py-2.5 text-left shadow-none ring-1 ring-inset ring-[color:var(--app-separator)] transition-[background-color,transform] [-webkit-tap-highlight-color:transparent] hover:bg-[color:var(--app-destructive-tint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-destructive-border)]"
        >
          <span className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden
                data-one-location-action-icon=""
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-destructive)] text-[color:var(--app-destructive-fg)] transition-transform"
            >
              {emergencyItem.icon}
            </span>
            <span className="min-w-0">
              <RowLabel
                as="span"
                className="block min-w-0"
              >
                {emergencyItem.title}
              </RowLabel>
              <RowDescription data-location-type-role="row-description"
                as="span"
                className="mt-0.5 block min-w-0 !text-[13px] !font-normal !leading-[18px] text-[color:var(--app-secondary-label)]"
              >
                {emergencyItem.subtitle}
              </RowDescription>
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className="h-5 w-5 shrink-0 text-[color:var(--app-tertiary-label)]"
          />
        </button>
      ) : null}
    </section>
  );
}

type LocationMenuGlyphName =
  | "share"
  | "ask"
  | "checkIn"
  | "active"
  | "pin"
  | "review"
  | "map"
  | "settings";

function LocationMenuGlyph({
  name,
  size,
}: {
  name: LocationMenuGlyphName;
  size: number;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      data-location-menu-icon={name}
      className="block"
    >
      {name === "share" ? (
        <path
          d="M20.7 3.3 3.9 10.4c-.8.3-.8 1.4.1 1.6l6.4 1.6 1.6 6.4c.2.9 1.3.9 1.6.1l7.1-16.8Z"
          fill="currentColor"
        />
      ) : null}
      {name === "ask" ? (
        <>
          <path
            d="M9.4 11.6a4.4 4.4 0 1 0 0-8.8 4.4 4.4 0 0 0 0 8.8Zm0 2C6.1 13.6 2 15.2 2 18.4V20h10.7a8.1 8.1 0 0 1-.7-3.2c0-1 .2-2 .6-2.9-1.1-.2-2.2-.3-3.2-.3Z"
            fill="currentColor"
          />
          <path
            d="M17.7 11.1c-2.9 0-5.2 2.3-5.2 5.1 0 3.8 5.2 7.8 5.2 7.8s5.2-4 5.2-7.8c0-2.8-2.3-5.1-5.2-5.1Zm0 6.9a1.8 1.8 0 1 1 0-3.6 1.8 1.8 0 0 1 0 3.6Z"
            fill="currentColor"
          />
        </>
      ) : null}
      {name === "checkIn" ? (
        <>
          <path
            d="M12 2C8.1 2 5 5.1 5 9c0 5.3 7 13 7 13s7-7.7 7-13c0-3.9-3.1-7-7-7Z"
            fill="currentColor"
          />
          <path
            d="m8.8 9.3 2.1 2.1 4.5-4.7"
            stroke="white"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : null}
      {name === "active" ? (
        <>
          <path
            d="M16 11c1.7 0 3-1.3 3-3s-1.3-3-3-3-3 1.3-3 3 1.3 3 3 3Zm-8 0c1.7 0 3-1.3 3-3S9.7 5 8 5 5 6.3 5 8s1.3 3 3 3Zm0 2c-2.3 0-7 1.2-7 3.5V19h14v-2.5C15 14.2 10.3 13 8 13Z"
            fill="currentColor"
          />
          <path
            d="M16 13c-.3 0-.7 0-1.1.1 1.2.9 2.1 2 2.1 3.4V19h6v-2.5c0-2.3-4.7-3.5-7-3.5Z"
            fill="currentColor"
            opacity=".72"
          />
        </>
      ) : null}
      {name === "pin" ? (
        <path
          d="M12 2C8.1 2 5 5.1 5 9c0 5.3 7 13 7 13s7-7.7 7-13c0-3.9-3.1-7-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6a2.5 2.5 0 0 1 0 5.5Z"
          fill="currentColor"
        />
      ) : null}
      {name === "review" ? (
        <>
          <path
            d="M12 1 4 4.6v5.4c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V4.6L12 1Z"
            fill="currentColor"
          />
          <path
            d="m8.8 10.7 2.2 2.1 4.3-4.5"
            stroke="white"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : null}
      {name === "map" ? (
        <path
          d="m20.5 3-.2.1L15 5.2 9 3 3.4 4.9c-.8.3-1.4 1-1.4 1.9V21l7-2.8 6 2.1 5.6-1.9c.8-.3 1.4-1 1.4-1.9V3.9c0-.7-.7-1.1-1.5-.9ZM15 18.3l-6-2.1V5.1l6 2.1v11.1Z"
          fill="currentColor"
        />
      ) : null}
      {name === "settings" ? (
        <path
          d="m19.4 13.5.1-1.5-.1-1.5 2.1-1.6-2-3.5-2.5 1a7.2 7.2 0 0 0-2.6-1.5L14 2h-4l-.4 2.9A7.2 7.2 0 0 0 7 6.4l-2.5-1-2 3.5 2.1 1.6-.1 1.5.1 1.5-2.1 1.6 2 3.5 2.5-1a7.2 7.2 0 0 0 2.6 1.5L10 22h4l.4-2.9a7.2 7.2 0 0 0 2.6-1.5l2.5 1 2-3.5-2.1-1.6ZM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Z"
          fill="currentColor"
        />
      ) : null}
    </svg>
  );
}

function LocationMenuListIcon({ name }: { name: LocationMenuGlyphName }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-[color:var(--app-secondary-surface)] text-[color:var(--app-secondary-label)]"
      data-location-menu-list-icon=""
    >
      <span className="inline-flex h-[18px] w-[18px] items-center justify-center">
        <LocationMenuGlyph name={name} size={18} />
      </span>
    </span>
  );
}

/** Focused detail surfaces replace the former mixed inbox tab. */
function LocationDetailFlow({
  kind,
  vm,
  focusGrantId,
  collapsedGrantIds,
  onRequestLocation,
  onStartShare,
  onEditLiveShareDurationStart,
  onCollapseGrant,
  onExpandGrant,
}: {
  kind: "active-shares" | "shared-with-me" | "needs-review";
  vm: LocationHubViewModel;
  /** Grant id from a notification deep link (?grantId=...) to scroll to and
   * briefly highlight once its card is on screen. */
  focusGrantId?: string | null;
  collapsedGrantIds: Set<string>;
  onRequestLocation?: () => void;
  /** Opens the share composer AND its flow. Seeding the composer alone
   *  leaves the person on the same screen with nothing visibly changed. */
  onStartShare?: () => void;
  onEditLiveShareDurationStart: (grantId: string, trigger: HTMLElement) => void;
  onCollapseGrant: (grantId: string) => void;
  onExpandGrant: (grant: OneLocationGrant) => void;
}) {
  const native = useNativeLocationEnabled();
  const [nativeMapGrantId, setNativeMapGrantId] = useState<string | null>(null);
  const [stopAllConfirmOpen, setStopAllConfirmOpen] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [pendingStopGrant, setPendingStopGrant] = useState<OneLocationGrant | null>(null);
  const stoppingAllRef = useRef(false);
  useEffect(() => {
    setStopAllConfirmOpen(false);
    setPendingStopGrant(null);
  }, [vm.userId]);
  const confirmStopAll = async () => {
    if (stoppingAllRef.current || !vm.onStopAllShares) return;
    stoppingAllRef.current = true;
    setStoppingAll(true);
    try {
      if (await vm.onStopAllShares()) setStopAllConfirmOpen(false);
    } finally {
      stoppingAllRef.current = false;
      setStoppingAll(false);
    }
  };
  // Match RequestCard: a completed decision stays latched until its read
  // model refresh removes the request. A native acknowledgement is not that refresh.
  const decisions = useRef({ owner: vm.userId, requests: new globalThis.Map<string, "pending" | "approved" | "declined">() });
  const [, renderDecision] = useState(0);
  if (decisions.current.owner !== vm.userId) decisions.current = { owner: vm.userId, requests: new globalThis.Map() };
  const decide = async (id: string, result: "approved" | "declined", action: () => void | boolean | Promise<void | boolean>) => {
    const scope = decisions.current;
    if (scope.requests.has(id) || !vm.pendingOwnerRequests.some(request => request.id === id)) return;
    scope.requests.set(id, "pending"); renderDecision(value => value + 1);
    try {
      const saved = await action();
      if (scope !== decisions.current) return;
      if (saved === false) scope.requests.delete(id); else scope.requests.set(id, result);
    } catch {
      if (scope === decisions.current) scope.requests.delete(id);
    } finally { if (scope === decisions.current) renderDecision(value => value + 1); }
  };
  useEffect(() => {
    const current = new Set(vm.pendingOwnerRequests.map(request => request.id));
    for (const id of decisions.current.requests.keys()) if (!current.has(id)) decisions.current.requests.delete(id);
  }, [vm.pendingOwnerRequests]);
  const [richReview, setRichReview] = useState(false);
  useBackLayer(ROUTES.ONE_LOCATION, (stopAllConfirmOpen || Boolean(pendingStopGrant)) ? 3 : (richReview || nativeMapGrantId) ? 2 : 0, () => {
    if (pendingStopGrant) { setPendingStopGrant(null); }
    else if (stopAllConfirmOpen) { if (!stoppingAllRef.current) setStopAllConfirmOpen(false); }
    else { setRichReview(false); setNativeMapGrantId(null); }
    return true;
  }, { action: kind });
  // One row/card per PERSON, not per grant. A pair can now hold two live
  // grants -- an ordinary share and an SMS (SOS) one -- and rendering a grant
  // list rendered the same person twice, each row offering a Stop that left the
  // other share running.
  const ownerGrantGroups = useMemo(
    () =>
      groupGrantsByCounterpart(vm.manageSharingGrants ?? vm.activeOwnerGrants, "owner"),
    [vm.activeOwnerGrants, vm.manageSharingGrants],
  );
  const receivedGrantGroups = useMemo(
    () => groupGrantsByCounterpart(vm.receivedGrants, "recipient"),
    [vm.receivedGrants],
  );
  const { expandedLaneUserIds, toggleLaneExpansion } = useExpandedShareLanes();

  const [grantViewportResetKeys, setGrantViewportResetKeys] = useState<
    Record<string, number>
  >({});
  const recenterGrantViewport = useCallback((grantId: string) => {
    setGrantViewportResetKeys((current) => ({
      ...current,
      [grantId]: (current[grantId] ?? 0) + 1,
    }));
  }, []);

  // Reverse-geocode each received share's decrypted point to a street address,
  // keyed by grant id + coordinates so a moved point re-resolves. The ref
  // dedupes in-flight/resolved coordinate pairs without re-triggering the effect.
  const [addressByGrant, setAddressByGrant] = useState<
    Record<
      string,
      { key: string; status: "loading" | "done"; text: string | null }
    >
  >({});
  const resolvedAddressKeyRef = useRef<Record<string, string>>({});
  const reverseGeocodePoint = vm.reverseGeocodePoint;
  useEffect(() => {
    if (kind !== "shared-with-me" || !reverseGeocodePoint) return;
    for (const grant of vm.receivedGrants) {
      const point = vm.decryptedPoints[grant.id];
      if (!point) continue;
      const key = `${point.latitude},${point.longitude}`;
      if (resolvedAddressKeyRef.current[grant.id] === key) continue;
      resolvedAddressKeyRef.current[grant.id] = key;
      setAddressByGrant((current) => ({
        ...current,
        [grant.id]: { key, status: "loading", text: null },
      }));
      // The skeleton has exactly one way to stop: this settling the entry. It
      // used to have three ways not to, and all three left it spinning
      // forever under a pin that never resolved.
      const settle = (text: string | null) => {
        setAddressByGrant((current) => {
          const entry = current[grant.id];
          // Still keyed to these coordinates? A newer position owns the row
          // now, and its own lookup will settle it.
          if (!entry || entry.key !== key) return current;
          return { ...current, [grant.id]: { key, status: "done", text } };
        });
      };
      void reverseGeocodePoint(point)
        .then(settle)
        .catch(() => {
          // 1. A rejected lookup never settled anything, so one network
          //    hiccup meant a permanent skeleton. Falling through to `done`
          //    with no text lets the card show the coordinates it already
          //    has, which is worse than a street name and far better than
          //    a grey bar.
          //
          // 2. The retry guard was claimed BEFORE the call, so a failure was
          //    permanent for those coordinates -- the loop skipped them on
          //    every later pass and never tried again. Releasing it here
          //    means the next refresh at this position gets another go.
          if (resolvedAddressKeyRef.current[grant.id] === key) {
            delete resolvedAddressKeyRef.current[grant.id];
          }
          settle(null);
        });
    }
    // 3. No `cancelled` flag. `vm.decryptedPoints` changes on the five-second
    //    live refresh, so this effect re-runs constantly; cancelling on
    //    cleanup abandoned every in-flight lookup, while the guard above
    //    stopped it being retried. That combination -- not a failing geocoder
    //    -- is what left the address loading indefinitely in normal use.
    //    `settle` is keyed by coordinates, so a late resolution either lands
    //    on the row it belongs to or is ignored.
  }, [kind, reverseGeocodePoint, vm.receivedGrants, vm.decryptedPoints]);

  // Deep links from Location notifications (?grantId=... or ?requestId=...)
  // scroll to and briefly ring the matching card once it is on screen.
  // Deliberately NOT keyed on
  // `vm.receivedGrants`: that array gets a new reference on every live poll
  // (LIVE_VIEW_REFRESH_INTERVAL_MS, ~5s), and re-running this per poll tick
  // would re-scroll and re-flash the ring for as long as `grantId` stays in
  // the URL. Instead this fires once per (kind, focusGrantId) and retries
  // briefly on its own if the card isn't in the DOM yet (state still loading).
  useEffect(() => {
    if (
      (kind !== "shared-with-me" && kind !== "needs-review") ||
      !focusGrantId
    ) {
      return;
    }
    let cancelled = false;
    let attempts = 0;
    const tryHighlight = () => {
      if (cancelled) return;
      const focusAttribute =
        kind === "needs-review" ? "data-request-id" : "data-grant-id";
      const node = document.querySelector(
        `[${focusAttribute}="${focusGrantId}"]`,
      );
      if (!node) {
        if (attempts++ < 20) setTimeout(tryHighlight, 250);
        return;
      }
      const prefersReducedMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      node.scrollIntoView({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "center",
      });
      node.classList.add(
        "ring-2",
        "ring-[color:var(--app-accent)]",
        "ring-offset-2",
      );
      setTimeout(() => {
        node.classList.remove(
          "ring-2",
          "ring-[color:var(--app-accent)]",
          "ring-offset-2",
        );
      }, 2400);
    };
    tryHighlight();
    return () => {
      cancelled = true;
    };
  }, [kind, focusGrantId]);
  const allOwnerGrants = useMemo(
    () => ownerGrantGroups.flatMap((group) => group.grants),
    [ownerGrantGroups],
  );
  const activePrecisionLabel = summarizeActiveSharesPrecision(
    allOwnerGrants,
    vm.locationPrecision,
    { serverLoaded: true },
  );
  const activeSharesPeopleLine =
    ownerGrantGroups.length === 1
      ? "1 person can see your location"
      : `${ownerGrantGroups.length} people can see your location`;
  const copy = {
    "active-shares": {
      title: "Active shares",
      description: activePrecisionLabel
        ? `${activeSharesPeopleLine} · ${activePrecisionLabel}.`
        : `${activeSharesPeopleLine}.`,
    },
    "shared-with-me": {
      title: "Shared with me",
      description:
        receivedGrantGroups.length === 1
          ? "1 person is sharing their location with you."
          : receivedGrantGroups.length > 1
            ? `${receivedGrantGroups.length} people are sharing their locations with you.`
            : "Locations shared with you appear here.",
    },
    "needs-review": {
      title: "Needs review",
      description: "Nothing is shared until you approve.",
    },
  }[kind];

  const activeSections: NativeWorkspaceSurfaceSection[] = ([false, true] as const).flatMap(sms => {
    const rows: NativeWorkspaceSurfaceSection["rows"] = ownerGrantGroups.flatMap(group => group.grants.filter(grant => isSmsTriggeredGrant(grant) === sms).map(grant => {
      const end = grant.durationMode === "until_stopped" ? null : parseTimestamp(grant.expiresAt);
      const start = parseTimestamp(grant.createdAt);
      const effectivePrecision = resolveEffectiveGrantPrecision(grant, vm.locationPrecision);
      const nativeRowDetail = [
        grant.shareKind === "pin" ? "Current location pin" : null,
        effectivePrecision !== "unknown" ? formatLocationPrecisionLabel(effectivePrecision) : null,
      ].filter(Boolean).join(" · ") || undefined;
      return { key: grant.id, label: vm.grantRecipientLabel(grant), detail: nativeRowDetail, locationShare: { count: 1, singleGrant: true,
        ...(start === null ? {} : { startedAt: start }), ...(end === null ? {} : { endsAt: end }),
        footer: end === null ? "Until you stop" : `Ends ${formatShareEndsAt(end)}`,
        people: [{ name: vm.grantRecipientLabel(grant), photoUrl: grant.recipientPhotoUrl }],
      }, inlineActions: [
        { key: `${grant.id}:stop`, label: sms ? "Stop SMS" : "Stop", tone: "danger" as const,
          enabled: vm.revokingGrantId !== grant.id, pending: vm.revokingGrantId === grant.id, run: () => vm.onStopGrant(grant.id) },
        ...(!sms && grant.shareKind !== "pin" ? [{ key: `${grant.id}:duration`, label: end === null ? "Set end time" : "Change time", tone: "ghost" as const,
          enabled: vm.revokingGrantId !== grant.id, run: () => vm.onEditLiveShareDurationStart(grant.id) }] : []),
      ] };
    }));
    return rows.length ? [{ key: sms ? "sms-shares" : "location-shares", title: sms ? "Save My Soul" : "Location shares", layout: "cards", rows }] : [];
  });
  const receivedSections: NativeWorkspaceSurfaceSection[] = receivedGrantGroups.map(group => ({ key: group.counterpartUserId, title: vm.grantOwnerLabel(group.primaryGrant), layout: "cards", rows: group.grants.map(grant => {
    const point = vm.decryptedPoints[grant.id], address = addressByGrant[grant.id];
    const expanded = Boolean(point) && !collapsedGrantIds.has(grant.id);
    const end = grant.durationMode === "until_stopped" ? null : parseTimestamp(grant.expiresAt);
    return { key: grant.id, label: isSmsTriggeredGrant(grant) ? "SMS location share" : grantLaneLabel(grant),
      detail: [end === null ? "Until stopped" : `Ends ${vm.formatDateTime(grant.expiresAt)}`, point?.checkIn?.message ?? grant.shareMessage, address?.status === "done" ? address.text : address?.status === "loading" ? "Finding address" : point ? `${point.latitude.toFixed(5)}, ${point.longitude.toFixed(5)}` : vm.grantViewStatuses?.[grant.id]].filter(Boolean).join(" · "),
      person: { name: vm.grantOwnerLabel(grant), photoUrl: grant.ownerPhotoUrl },
      inlineActions: [
        { key: "view", label: expanded ? "View map" : "View location", tone: "primary" as const, enabled: vm.busy !== "view", pending: vm.busy === "view", web: Boolean(point), run: () => { onExpandGrant(grant); if (point) setNativeMapGrantId(grant.id); } },
        ...(point ? [{ key: "recenter", label: "Recenter map", tone: "ghost" as const, web: true, run: () => { recenterGrantViewport(grant.id); setNativeMapGrantId(grant.id); } }] : []),
        { key: "refresh", label: "Ask to refresh", tone: "ghost" as const, enabled: vm.busy !== "request", pending: vm.busy === "request", run: () => vm.onAskReshare(grant) },
        { key: "remove", label: "Stop viewing", tone: "danger" as const, enabled: vm.revokingGrantId !== grant.id, pending: vm.revokingGrantId === grant.id, run: () => vm.onStopGrant(grant.id) },
        ...(expanded ? [{ key: "collapse", label: "Hide location", tone: "ghost" as const, run: () => onCollapseGrant(grant.id) }] : []),
      ],
    };
  }) }));
  const reviewSections: NativeWorkspaceSurfaceSection[] = vm.pendingOwnerRequests.map(request => ({ key: request.id, rows: [
    { key: request.id, label: vm.requesterLabel(request), detail: [decisions.current.requests.get(request.id) === "approved" ? "Approved" : decisions.current.requests.get(request.id) === "declined" ? "Declined" : locationAskPromptLine(request, vm.nowMs), request.message].filter(Boolean).join(" · "), person: { name: vm.requesterLabel(request), photoUrl: request.requesterPhotoUrl },
      enabled: !decisions.current.requests.has(request.id), pending: decisions.current.requests.get(request.id) === "pending", inlineActions: [{ key: "approve", label: locationApproveActionLabel(request, vm.nowMs), tone: "primary" as const, run: () => decide(request.id, "approved", () => vm.onApprove(request)) }, { key: "decline", label: "Decline", tone: "danger" as const, run: () => decide(request.id, "declined", () => vm.onDeny(request.id)) },
        ...approveShorterDurationOptions(request).map(option => ({ key: `shorter:${option.hours}`, label: `${request.isExtension || request.extendsGrantId ? "Add" : "Allow"} ${option.label}`, tone: "ghost" as const, placement: "menu" as const, run: () => decide(request.id, "approved", () => vm.onApprove(request, { durationHoursOverride: option.hours, durationModeOverride: "timed" })) }))] },
  ] }));
  const canStopAll = kind === "active-shares" && ownerGrantGroups.length > 0 && Boolean(vm.onStopAllShares);
  const stopAllDescription = describeStopAllSharesScope({
    grants: allOwnerGrants,
  });
  const nativeSections: NativeWorkspaceSurfaceSection[] = [{ key: "summary", rows: [{ key: "summary", label: copy.title, detail: copy.description },
    ...(canStopAll ? [{ key: "stop-all", label: "Stop all", destructive: true, enabled: !vm.busy && !vm.revokingGrantId && !stoppingAll, run: () => setStopAllConfirmOpen(true) }] : []),
  ] },
    ...(kind === "active-shares" ? activeSections : kind === "shared-with-me" ? receivedSections : reviewSections),
    ...(!(kind === "active-shares" ? activeSections : kind === "shared-with-me" ? receivedSections : reviewSections).length ? [{ key: "empty", rows: [{ key: "empty", label: kind === "needs-review" ? "No requests to review" : kind === "active-shares" ? (vm.latestActivePublicInvite ? "Public link active. No direct shares." : "Not sharing your location") : "No one is sharing with you" }] }] : []),
    ...(kind === "active-shares" && onStartShare ? [{ key: "share", rows: [{ key: "share", label: "Share location", run: onStartShare }] }] : []),
    ...(kind === "shared-with-me" && onRequestLocation ? [{ key: "ask", rows: [{ key: "ask", label: "Ask for location", run: onRequestLocation }] }] : []),
  ];
  const mapGrant = vm.receivedGrants.find(grant => grant.id === nativeMapGrantId);
  const mapPoint = mapGrant ? vm.decryptedPoints[mapGrant.id] : undefined;
  return (
    <NativeLocationLayer flow={kind} title={copy.title} sections={nativeSections} webChild={nativeMapGrantId !== null}
      confirmation={stopAllConfirmOpen ? { title: "Stop all shares?", description: stopAllDescription,
        confirm: { key: "stop-all", label: "Stop all", destructive: true, enabled: !stoppingAll, pending: stoppingAll, run: () => void confirmStopAll() },
        cancelLabel: "Keep sharing", cancel: () => { if (!stoppingAllRef.current) setStopAllConfirmOpen(false); },
      } : undefined}>
    {native ? nativeMapGrantId ? <div className="space-y-4"><TaskFlowHeader title={mapGrant ? vm.grantOwnerLabel(mapGrant) : "Location map"} /><Button onClick={() => setNativeMapGrantId(null)}>Done</Button>{mapPoint && mapGrant ? vm.renderMapPreview(mapPoint, false, `${mapGrant.id}:${grantViewportResetKeys[mapGrant.id] ?? 0}`) : <p>Location is no longer available.</p>}</div> : null : (
    <div className="space-y-5 pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)]" data-testid={`one-location-${kind}`}>
      {richReview ? <Button onClick={() => setRichReview(false)}>Back to list</Button> : null}
      <div className="flex items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        {kind === "active-shares" ? (
          <>
            <h1 className="sr-only">{copy.title}</h1>
            <p
              data-location-type-role="task-description"
              className="text-[14px] leading-5 text-[color:var(--app-secondary-label)]"
            >
              {copy.description}
            </p>
          </>
        ) : (
          <TaskFlowHeader
            title={copy.title}
            description={copy.description}
          />
        )}
      </div>
      {canStopAll ? <Button type="button" variant="secondary" size="standard" disableHoverRipple
        className="shrink-0 rounded-full border border-[color:var(--app-destructive)]/30 bg-[color:var(--app-destructive)]/10 px-4 text-[color:var(--app-destructive)] hover:bg-[color:var(--app-destructive)]/15"
        disabled={Boolean(vm.busy || vm.revokingGrantId) || stoppingAll}
        onClick={() => setStopAllConfirmOpen(true)}>
        Stop all
      </Button> : null}
      </div>
      <AlertDialog open={stopAllConfirmOpen && !native} onOpenChange={open => { if (!stoppingAllRef.current) setStopAllConfirmOpen(open); }}>
        <StopAllDialogContent size="sm" data-location-type-scale="connect">
          <AlertDialogHeader>
            <AlertDialogTitle>Stop all shares?</AlertDialogTitle>
            <AlertDialogDescription>{stopAllDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stoppingAll}>Keep sharing</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={stoppingAll} onClick={event => { event.preventDefault(); void confirmStopAll(); }}>
              {stoppingAll ? "Stopping" : "Stop all"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </StopAllDialogContent>
      </AlertDialog>
      {kind === "active-shares" ? (
        ownerGrantGroups.length ? (
          <div className="space-y-3">
            {vm.locationPaused || vm.locationPausedUntil ? (
              <div
                role="status"
                data-testid="one-location-active-shares-paused-banner"
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-200"
              >
                <span>
                  Location updates are paused on this device. Your listed shares stay active until you stop or resume them.
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="rounded-full"
                  onClick={() =>
                    vm.locationPausedUntil
                      ? vm.onResumeLocationUpdates?.()
                      : vm.onShowMyLocation()
                  }
                >
                  Resume
                </Button>
              </div>
            ) : null}
            <ActiveShareComparison
              groups={ownerGrantGroups}
              recipientName={vm.grantRecipientLabel}
              renderAvatar={(group, name) => (
                <ActiveShareAvatar userId={group.counterpartUserId} name={name} photoUrl={group.primaryGrant.recipientPhotoUrl} />
              )}
              accountPrecision={vm.locationPrecision}
              onStopGrant={(grantId) => {
                const target = (vm.manageSharingGrants ?? vm.activeOwnerGrants).find(
                  (row) => row.id === grantId,
                );
                if (target && !native) {
                  setPendingStopGrant(target);
                  return;
                }
                vm.onStopGrant(grantId);
              }}
              revokingGrantId={vm.revokingGrantId}
              onChangeEndTime={onEditLiveShareDurationStart}
            />
            <AlertDialog
              open={Boolean(pendingStopGrant) && !native}
              onOpenChange={(open) => {
                if (!open) setPendingStopGrant(null);
              }}
            >
              <StopAllDialogContent size="sm" data-location-type-scale="connect">
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {pendingStopGrant
                      ? `Stop sharing with ${vm.grantRecipientLabel(pendingStopGrant)}?`
                      : "Stop sharing?"}
                  </AlertDialogTitle>
                  <AlertDialogDescription className="sr-only">
                    Confirm stopping live location sharing.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep sharing</AlertDialogCancel>
                  <AlertDialogAction
                    variant="destructive"
                    onClick={(event) => {
                      event.preventDefault();
                      if (!pendingStopGrant) return;
                      const grantId = pendingStopGrant.id;
                      setPendingStopGrant(null);
                      vm.onStopGrant(grantId);
                    }}
                  >
                    Stop sharing
                  </AlertDialogAction>
                </AlertDialogFooter>
              </StopAllDialogContent>
            </AlertDialog>
          </div>
        ) : (
          <EmptyState
            title={vm.latestActivePublicInvite ? "No direct shares" : "No active shares"}
            description={vm.latestActivePublicInvite ? "Your public link is still active. Manage it in Links." : "No one can see your location."}
            action={
              <Button
                type="button"
                size="sm"
                className="rounded-full"
                // startShareComposer alone only seeds the draft -- it never
                // opened the flow, so this button did nothing at all.
                onClick={() =>
                  onStartShare ? onStartShare() : vm.startShareComposer()
                }
              >
                Share location
              </Button>
            }
          />
        )
      ) : null}
      {kind === "shared-with-me" ? (
        receivedGrantGroups.length ? (
          <div className="space-y-3">
            {receivedGrantGroups.map((group) => {
              // ONE card per OWNER, never one per grant. That person can now
              // be sharing with you twice at once -- an ordinary share and an
              // SMS (SOS) one -- and rendering the grant list rendered the
              // same name twice, two cards deep, each with its own map and its
              // own countdown and no way to tell which was which.
              //
              // `receivedGrants` is already sorted SMS-first, so the leading
              // grant of a group is the SMS one whenever there is one: the
              // card's map, its "view" affordance and its badge all follow the
              // share that matters most.
              const grant = group.primaryGrant;
              const multiLane = group.grants.length > 1;
              const lanesExpanded = expandedLaneUserIds.has(
                group.counterpartUserId,
              );
              const lanesId = `one-location-received-lanes-${group.counterpartUserId}`;
              const ownerName = vm.grantOwnerLabel(grant);
              const point = vm.decryptedPoints[grant.id];
              const addressEntry = addressByGrant[grant.id];
              const expanded =
                Boolean(point) && !collapsedGrantIds.has(grant.id);
              return (
                <div key={group.counterpartUserId} data-grant-id={grant.id}>
                  <SharedWithMeCard userId={group.counterpartUserId}
                    isSmsTriggered={Boolean(group.smsGrant)}
                    name={ownerName}
                    photoUrl={grant.ownerPhotoUrl}
                    grantStatus={
                      group.grants.some((row) => row.status === "active")
                        ? "active"
                        : grant.status === "expired"
                          ? "expired"
                          : "revoked"
                    }
                    statusLine={
                      multiLane ? (
                        `${group.grants.length} ${group.grants.some((row) => row.shareKind === "pin") ? "shares" : "live shares"}`
                      ) : grant.shareKind === "pin" ? (
                        "Current location pin"
                      ) : (
                        <ActiveShareMetadata
                          grant={grant}
                          formatEndsAt={vm.formatDateTime}
                          untilStoppedLabel="Until stopped"
                        />
                      )
                    }
                    shareLanes={
                      multiLane ? (
                        // One control per SHARE. The card's own Remove is a
                        // single button, and with two shares behind one card it
                        // could only ever drop one of them -- silently, since
                        // nothing on screen would say which. `revoke_grant`
                        // accepts the recipient as well as the owner (it records
                        // the difference as `recipient_revoke`), so these are
                        // real controls, not decoration.
                        <div data-testid="one-location-received-share-lanes">
                          <ShareLanesDisclosure
                            expanded={lanesExpanded}
                            onToggle={() =>
                              toggleLaneExpansion(group.counterpartUserId)
                            }
                            controlsId={lanesId}
                            label={`Show the shares ${ownerName} has with you`}
                          />
                          <div id={lanesId} hidden={!lanesExpanded}>
                            <PersonShareLanes
                              group={group}
                              counterpartName={ownerName}
                              formatEndsAt={vm.formatDateTime}
                              action="remove"
                              onStopGrant={vm.onStopGrant}
                              revokingGrantId={vm.revokingGrantId}
                            />
                          </div>
                        </div>
                      ) : null
                    }
                    previewExpanded={expanded}
                    mapHref={point ? vm.mapLocationHref(point) : undefined}
                    onView={() => onExpandGrant(grant)}
                    onDismiss={() => onCollapseGrant(grant.id)}
                    onRecenter={
                      point ? () => recenterGrantViewport(grant.id) : undefined
                    }
                    // Suppressed for a person holding two shares: the card's
                    // single Remove would silently act on only one of them, and
                    // the breakdown above already carries one per share.
                    onRemove={
                      multiLane ? undefined : () => vm.onStopGrant(grant.id)
                    }
                    removeBusy={vm.revokingGrantId === grant.id}
                    viewBusy={vm.busy === "view"}
                    message={
                      point?.checkIn?.message ?? grant.shareMessage ?? undefined
                    }
                    address={
                      addressEntry?.status === "done" ? addressEntry.text : null
                    }
                    addressLoading={
                      Boolean(point) && addressEntry?.status === "loading"
                    }
                    coordinatesFallback={
                      point
                        ? `${point.latitude.toFixed(5)}, ${point.longitude.toFixed(5)}`
                        : undefined
                    }
                    // Only while there is nothing to look at. Once a point lands
                    // it is the answer, and a leftover "waiting for their first
                    // update" line under a live map would contradict it.
                    viewStatus={
                      point ? null : (vm.grantViewStatuses?.[grant.id] ?? null)
                    }
                    onAskReshare={() => vm.onAskReshare(grant)}
                    askReshareBusy={vm.busy === "request"}
                  >
                    {expanded && point
                      ? vm.renderMapPreview(
                          point,
                          false,
                          `${grant.id}:${grantViewportResetKeys[grant.id] ?? 0}`,
                          <Button data-location-type-role="compact-action"
                            variant="outline"
                            size="sm"
                            onClick={() => vm.onAskReshare(grant)}
                            disabled={vm.busy === "request"}
                            className="h-11 rounded-full border-[color:var(--app-warning-border)] bg-[color:var(--app-card-surface-default-solid)]/85 px-3 text-[12px] font-semibold text-[color:var(--app-warning)] hover:bg-[color:var(--app-card-surface-default-solid)]"
                          >
                            <RefreshCw
                              className={cn(
                                "mr-1.5 h-3.5 w-3.5",
                                vm.busy === "request" && "animate-spin",
                              )}
                              aria-hidden="true"
                            />
                            Ask to refresh
                          </Button>,
                          // SharedWithMeCard already draws and clips the card
                          // around this preview.
                          true,
                          { avatarUrl: grant.ownerPhotoUrl, displayName: ownerName },
                        )
                      : null}
                  </SharedWithMeCard>
                </div>
              );
            })}
          </div>
        ) : (
          <EmptyState
            title="No one is sharing with you"
            description="Ask someone to share location."
            action={
              onRequestLocation ? (
                <Button
                  type="button"
                  size="sm"
                  className="rounded-full"
                  onClick={onRequestLocation}
                >
                  Ask for location
                </Button>
              ) : null
            }
          />
        )
      ) : null}
      {kind === "needs-review" ? (
        vm.pendingOwnerRequests.length ? (
          <div className="space-y-3">
            {vm.pendingOwnerRequests.map((request) => (
              <div key={request.id} data-request-id={request.id}>
                <RequestCard userId={request.requesterUserId}
                  name={vm.requesterLabel(request)}
                  photoUrl={request.requesterPhotoUrl}
                  // The amount, and whether it is extra time on a share already
                  // running. Every card used to read "Asks to see your location"
                  // whether the person wanted fifteen minutes or another day.
                  promptLine={locationAskPromptLine(request, vm.nowMs)}
                  reason={request.message ?? undefined}
                  approveLabel={locationApproveActionLabel(request, vm.nowMs)}
                  onApprove={() => vm.onApprove(request)}
                  // Every amount below what was asked, rather than the single
                  // hard-coded "Allow 1 hour" this replaced -- which was not a
                  // choice, and which disappeared entirely for anything asked
                  // at an hour or less. Reported as "if i want to edit the
                  // time, and want to approve req for shorter duration i am
                  // not allowed to do so".
                  //
                  // `durationModeOverride: "timed"` on every one of them, and
                  // that matters most on an `until_stopped` ask: naming an
                  // amount is exactly how an owner answers "forever?" with
                  // "two hours".
                  shorterApprovals={approveShorterDurationOptions(request)}
                  // An extension ADDS the approved amount to the share still
                  // running, so the rungs above are increments and have to say
                  // so -- the same word the primary button already uses.
                  isExtension={Boolean(
                    request.isExtension || request.extendsGrantId,
                  )}
                  onApproveShorter={(hours) =>
                    vm.onApprove(request, {
                      durationHoursOverride: hours,
                      durationModeOverride: "timed",
                    })
                  }
                  onDecline={() => vm.onDeny(request.id)}
                />
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            title="No requests to review"
            description="New requests will appear here."
          />
        )
      ) : null}
    </div>
    )}
    </NativeLocationLayer>
  );
}

/* =================================================================== */
/* PEOPLE HUB                                                           */
/* =================================================================== */

/* =================================================================== */
/* SETTINGS FLOW                                                        */
/* =================================================================== */

/** iOS-style switch (51×31, 27px knob) matching the Apple Blue v2 design. */
function LocationToggle({
  checked,
  onChange,
  label,
  disabled = false,
  voiceControlId,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  /** Anchors contract actions to this control so voice offers them only here. */
  voiceControlId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-voice-control-id={voiceControlId}
      onClick={(event) => {
        event.stopPropagation();
        onChange(!checked);
      }}
      className={cn(
        "relative h-[31px] w-[51px] shrink-0 rounded-full transition-colors duration-150",
        // Same tokens as the shared `Switch size="ios"`, not private literals.
        // This used to be `bg-[#34c759]` / `bg-black/15 dark:bg-white/20`, which
        // held the light-mode green in dark mode (where the system value is
        // #30d158) and used an off-track grey that matched no other switch — so
        // the Settings toggles and the header toggle, the same control in two
        // places, did not read as the same colour. Geometry, thumb, travel and
        // behaviour are unchanged.
        checked
          ? "bg-[color:var(--switch-on)]"
          : "bg-[color:var(--switch-off)]",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      <span
        className={cn(
          "absolute top-[2px] left-[2px] h-[27px] w-[27px] rounded-full bg-[color:var(--switch-thumb)] shadow-[0_1px_3px_rgba(0,0,0,0.15)] transition-transform duration-150",
          checked ? "translate-x-[20px]" : "translate-x-0",
        )}
      />
    </button>
  );
}

function ownedUserCircleScopeOptions(
  circles: readonly OneLocationCircleSummary[],
): OneLocationCircleSummary[] {
  return circles.filter(
    (circle) => circle.role === "owner" && circle.systemKind !== "trusted",
  );
}

function autoApproveScopeKey(scope: AutoApproveScope | null): string {
  if (!scope) return "";
  if (scope.kind === "circle") return `circle:${scope.circleId}`;
  if (scope.kind === "circles") {
    // Sorted: two picks of the same Circles in a different tap order are the
    // same scope, not two different ones the equality check would miss.
    return `circles:${[...scope.circleIds].sort().join(",")}`;
  }
  return "all_contacts";
}

function autoApproveScopeEqual(
  left: AutoApproveScope | null,
  right: AutoApproveScope | null,
): boolean {
  return autoApproveScopeKey(left) === autoApproveScopeKey(right);
}

/** The Circle ids a scope covers, regardless of whether it is the original
 * single-Circle shape or the multi-Circle one -- one read path for both. */
function autoApproveScopeCircleIds(scope: AutoApproveScope | null): string[] {
  if (scope?.kind === "circle") return [scope.circleId];
  if (scope?.kind === "circles") return scope.circleIds;
  return [];
}

/** Toggle one Circle in/out of a scope's selection, collapsing to `null`
 * (no scope) rather than an empty "circles" scope when the last one clears. */
function toggleAutoApproveCircle(
  scope: AutoApproveScope | null,
  circleId: string,
): AutoApproveScope | null {
  const current = autoApproveScopeCircleIds(scope);
  const next = current.includes(circleId)
    ? current.filter((id) => id !== circleId)
    : [...current, circleId];
  return next.length ? { kind: "circles", circleIds: next } : null;
}

function scopeMemberCountLabel(
  circle: Pick<OneLocationCircleSummary, "memberCount" | "systemKind" | "role">,
): string {
  if (circle.systemKind === "sms") {
    return circleSharePickerCountLabel(circle as OneLocationCircleSummary);
  }
  if (circle.memberCount <= 1) return "Only you · Add members first";
  return circleMemberCountLabel(circle.memberCount);
}

function sanitizeAutoApproveScopeForSelectableCircles(
  scope: AutoApproveScope | null,
  selectableCircleIds: ReadonlySet<string>,
): AutoApproveScope | null {
  if (!scope) return null;
  if (scope.kind === "all_contacts") return scope;
  const filtered = autoApproveScopeCircleIds(scope).filter((id) =>
    selectableCircleIds.has(id),
  );
  return filtered.length ? { kind: "circles", circleIds: filtered } : null;
}

function formatSettingsEndTime(iso: string): string {
  const timestampMs = Date.parse(iso);
  if (!Number.isFinite(timestampMs)) return "";
  const date = new Date(timestampMs);
  const now = new Date();
  const differentDay =
    date.getFullYear() !== now.getFullYear() ||
    date.getMonth() !== now.getMonth() ||
    date.getDate() !== now.getDate();
  try {
    return date.toLocaleTimeString([], {
      ...(differentDay ? { month: "short", day: "numeric" } : {}),
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZoneName: "short",
    });
  } catch {
    return date.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  }
}

const AUTO_APPROVE_DURATION_OPTIONS: ReadonlyArray<{
  value: number | null;
  label: string;
}> = [
  { value: 1, label: "1 hour" },
  { value: 4, label: "4 hours" },
  { value: 24, label: "24 hours" },
  { value: null, label: "No limit" },
];

function LocationSettingsFlow({
  vm,
  smsContactCount,
  onManageSmsContacts,
  onOpenPlaceRatings,
}: {
  vm: LocationHubViewModel;
  smsContactCount: number;
  onManageSmsContacts: () => void;
  onOpenPlaceRatings: () => void;
}) {
  const native = useNativeLocationEnabled();
  const [savedPlacesReview, setSavedPlacesReview] = useState(false);
  useBackLayer(ROUTES.ONE_LOCATION, savedPlacesReview ? 2 : 0, () => { setSavedPlacesReview(false); return true; }, { action: "settings" });
  const [scopeSheetOpen, setScopeSheetOpen] = useState(false);
  const [draftScope, setDraftScope] = useState<AutoApproveScope | null>(null);
  const [draftDurationHours, setDraftDurationHours] = useState<number | null>(1);
  const onLoadAccountSettings = vm.onLoadAccountSettings;
  useEffect(() => {
    onLoadAccountSettings?.();
  }, [onLoadAccountSettings]);
  const ownedCircles = useMemo(
    () => ownedUserCircleScopeOptions(vm.circles),
    [vm.circles],
  );
  const autoApproveScope = vm.autoApproveScope;
  // Only Circles the person still owns count -- one may have been deleted
  // since the rule was saved, and a stale id must not draw a blank row.
  const activeCircles = useMemo(() => {
    const ids = new Set(autoApproveScopeCircleIds(autoApproveScope));
    return ownedCircles.filter((circle) => ids.has(circle.id));
  }, [autoApproveScope, ownedCircles]);
  const activeScope =
    autoApproveScope?.kind === "all_contacts"
      ? autoApproveScope
      : activeCircles.length
        ? autoApproveScope
        : null;
  const activeScopeName = !vm.autoApproveRequestsEnabled
    ? "Choose a Circle or all contacts."
    : activeScope?.kind === "all_contacts"
      ? "All contacts"
      : activeCircles.length === 1
        ? (activeCircles[0]?.name ?? "Choose another scope.")
        : activeCircles.length > 1
          ? `${activeCircles.length} Circles`
          : "Choose another scope.";
  const timed = vm.autoApproveRequestsEnabled && Boolean(vm.autoApproveUntil);
  const activeScopeLabel = timed && vm.autoApproveUntil
    ? `${activeScopeName} until ${formatSettingsEndTime(vm.autoApproveUntil)}`
    : activeScopeName;
  const primaryScopeAction = timed ? "Save without a time limit" : vm.autoApproveRequestsEnabled ? "Save" : "Turn on";
  const allContactsScope = useMemo<AutoApproveScope>(
    () => ({ kind: "all_contacts" }),
    [],
  );
  const selectableOwnedCircles = useMemo(
    () => ownedCircles.filter((circle) => circle.memberCount > 1),
    [ownedCircles],
  );
  const selectableOwnedCircleIds = useMemo(
    () => new Set(selectableOwnedCircles.map((circle) => circle.id)),
    [selectableOwnedCircles],
  );
  const sanitizedActiveScope = useMemo(
    () =>
      sanitizeAutoApproveScopeForSelectableCircles(
        activeScope,
        selectableOwnedCircleIds,
      ),
    [activeScope, selectableOwnedCircleIds],
  );
  const sanitizedDraftScope = useMemo(
    () =>
      sanitizeAutoApproveScopeForSelectableCircles(
        draftScope,
        selectableOwnedCircleIds,
      ),
    [draftScope, selectableOwnedCircleIds],
  );
  useEffect(() => {
    setDraftScope((current) => {
      if (!current || current.kind === "all_contacts") return current;
      const next = sanitizeAutoApproveScopeForSelectableCircles(
        current,
        selectableOwnedCircleIds,
      );
      return autoApproveScopeEqual(current, next) ? current : next;
    });
  }, [selectableOwnedCircleIds]);
  const draftCircleIds = useMemo(
    () => autoApproveScopeCircleIds(sanitizedDraftScope),
    [sanitizedDraftScope],
  );
  const draftCircles = useMemo(
    () =>
      selectableOwnedCircles.filter((circle) =>
        draftCircleIds.includes(circle.id),
      ),
    [selectableOwnedCircles, draftCircleIds],
  );
  const allDraftCirclesSelected =
    selectableOwnedCircles.length > 0 &&
    draftCircleIds.length === selectableOwnedCircles.length &&
    selectableOwnedCircles.every((circle) => draftCircleIds.includes(circle.id));
  const toggleAllDraftCircles = useCallback(() => {
    setDraftScope(
      allDraftCirclesSelected
        ? null
        : selectableOwnedCircles.length
          ? {
              kind: "circles",
              circleIds: selectableOwnedCircles.map((circle) => circle.id),
            }
          : null,
    );
  }, [allDraftCirclesSelected, selectableOwnedCircles]);

  const openScopeSheet = useCallback(() => {
    setDraftScope(vm.autoApproveRequestsEnabled ? sanitizedActiveScope : null);
    setDraftDurationHours(
      vm.autoApproveRequestsEnabled && !vm.autoApproveUntil ? null : 1,
    );
    setScopeSheetOpen(true);
  }, [sanitizedActiveScope, vm.autoApproveRequestsEnabled, vm.autoApproveUntil]);

  const handleAutoApproveToggle = useCallback(
    (next: boolean) => {
      if (!next) {
        vm.onAutoApproveRequestsChange({ enabled: false, scope: null });
        return;
      }
      // Turning this on grants standing permission. Keep it off until the
      // person explicitly chooses who that permission covers.
      setDraftScope(sanitizedActiveScope);
      setDraftDurationHours(1);
      setScopeSheetOpen(true);
    },
    [sanitizedActiveScope, vm],
  );

  const commitAutoApproveScope = useCallback(() => {
    const scopeToSave = sanitizeAutoApproveScopeForSelectableCircles(
      draftScope,
      selectableOwnedCircleIds,
    );
    if (!scopeToSave) return;
    vm.onAutoApproveRequestsChange({
      enabled: true,
      scope: scopeToSave,
      ...(draftDurationHours !== null ? { durationHours: draftDurationHours } : {}),
    });
    setScopeSheetOpen(false);
  }, [draftDurationHours, draftScope, selectableOwnedCircleIds, vm]);

  useBackLayer(ROUTES.ONE_LOCATION, native && scopeSheetOpen ? 3 : 0, () => { setScopeSheetOpen(false); return true; }, { action: "settings" });
  const scopeSections: NativeWorkspaceSurfaceSection[] = [
    { key: "scope-description", rows: [{ key: "scope-description", label: "Approve automatically for", detail: "New requests from current and future contacts or Circle members will be approved automatically. Requests already waiting still need your answer." }] },
    { key: "scope-contacts", rows: [{ key: "all-contacts", label: "All contacts", selected: sanitizedDraftScope?.kind === "all_contacts", run: () => setDraftScope(sanitizedDraftScope?.kind === "all_contacts" ? null : allContactsScope) }] },
    ...(ownedCircles.length ? [{ key: "scope-circles", title: "Circles", rows: [
      ...(selectableOwnedCircles.length > 0 ? [{ key: "all-circles", label: allDraftCirclesSelected ? "Clear all" : "Select all", run: toggleAllDraftCircles }] : []),
      ...ownedCircles.map((circle) => {
        const isEmptyCircle = circle.memberCount <= 1;
        return {
          key: circle.id,
          label: circle.name,
          detail: scopeMemberCountLabel(circle),
          enabled: !isEmptyCircle,
          selected: !isEmptyCircle && draftCircleIds.includes(circle.id),
          run: () => {
            if (isEmptyCircle) return;
            setDraftScope((current) =>
              toggleAutoApproveCircle(
                sanitizeAutoApproveScopeForSelectableCircles(
                  current,
                  selectableOwnedCircleIds,
                ),
                circle.id,
              ),
            );
          },
        };
      }),
    ] }] : []),
    { key: "scope-actions", rows: [{ key: "scope-save", label: timed ? primaryScopeAction : "Turn on auto-approval", prominent: true, enabled: Boolean(sanitizedDraftScope), run: commitAutoApproveScope }, { key: "scope-cancel", label: "Cancel", run: () => setScopeSheetOpen(false) }] },
  ];
  const nativeSections: NativeWorkspaceSurfaceSection[] = [
    { key: "automatic-approval", title: "Automatic approval", rows: [
      { key: "auto-approve", label: "Auto-approve requests", detail: activeScopeLabel,
        toggle: { value: vm.autoApproveRequestsEnabled, change: handleAutoApproveToggle }, run: openScopeSheet },
      { key: "approval-scope", label: "Choose approval scope", detail: activeScopeLabel, run: openScopeSheet },
    ] },
    { key: "safety", title: "Safety", rows: [
      { key: "emergency-contacts", label: "Emergency contacts", detail: String(smsContactCount), run: onManageSmsContacts },
      { key: "saved-places", label: "Saved places", detail: "Home, work and map preferences", run: () => setSavedPlacesReview(true) },
    ] },
  ];
  return (
    <NativeLocationLayer flow="settings" title="Location settings" sections={scopeSheetOpen ? scopeSections : nativeSections} nested={scopeSheetOpen} viewKey={scopeSheetOpen ? "settings:approval-scope" : "settings"}>
    <div
      className="min-w-0 w-full space-y-6 pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)]"
      data-settings-titles="form-label"
    >
      <h1 className="sr-only">Settings</h1>
      {savedPlacesReview ? <Button onClick={() => setSavedPlacesReview(false)}>Back to settings</Button> : null}

      <LocationSettingSection title="Requests">
        <SettingsGroup
          embedded
          separatorInset
          shellClassName="[--settings-group-radius:16px] shadow-none"
          className="[--settings-row-description-gap:2px] [--type-row-description-line:18px]"
        >
          <SettingsRow
            title="Auto-approve requests"
            description={activeScopeLabel}
            trailing={
              <LocationToggle
                checked={vm.autoApproveRequestsEnabled}
                onChange={handleAutoApproveToggle}
                label="Auto-approve requests"
              />
            }
            trailingInteractive
            onClick={openScopeSheet}
            chevron
            density="compact"
            className="[--settings-row-px:16px] [--settings-row-py:10px]"
            testId="one-location-auto-approve-row"
          />
        </SettingsGroup>
      </LocationSettingSection>

      <LocationSettingSection title="Sharing & privacy">
        <SettingsGroup
          embedded
          separatorInset
          shellClassName="[--settings-group-radius:16px] shadow-none"
          className="[--settings-row-description-gap:2px] [--type-row-description-line:18px]"
        >
          <SettingsRow
            title="Location precision"
            description="Nearby area shows your neighbourhood, not your exact spot. Save My Soul alerts always send your exact spot."
            trailing={
              <div
                role="group"
                aria-label="Location precision"
                className="inline-flex rounded-full bg-[color:var(--app-secondary-surface)] p-0.5 ring-1 ring-inset ring-[color:var(--app-separator)]"
              >
                {(["precise", "approximate"] as const).map((option) => {
                  const active = (vm.locationPrecision ?? "precise") === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      disabled={vm.accountSettingsBusy}
                      aria-pressed={active}
                      onClick={() => vm.onLocationPrecisionChange?.(option)}
                      className={cn(
                        "min-h-11 rounded-full px-3.5 text-[13px] font-semibold transition-colors",
                        active
                          ? "bg-[color:var(--app-card-surface-default-solid)] text-[color:var(--app-label)] shadow-xs"
                          : "text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
                      )}
                    >
                      {option === "precise" ? "Exact spot" : "Nearby area (~1 km)"}
                    </button>
                  );
                })}
              </div>
            }
            trailingInteractive
            stackTrailingOnMobile
            density="compact"
            className="[--settings-row-px:16px] [--settings-row-py:10px]"
            testId="one-location-precision-row"
          />
          <SettingsRow
            title="Timed pause"
            description={
              vm.locationPausedUntil
                ? `Updates paused until ${formatSettingsEndTime(vm.locationPausedUntil)}. Save My Soul alerts stay ready.`
                : "Stop sharing for a while. Your shares start again after."
            }
            trailing={
              vm.locationPausedUntil ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="min-h-11"
                  disabled={vm.accountSettingsBusy}
                  onClick={() => vm.onResumeLocationUpdates?.()}
                  data-testid="one-location-resume-pause-btn"
                >
                  Resume
                </Button>
              ) : (
                <div className="inline-flex items-center gap-1.5">
                  {([1, 4] as const).map((hours) => (
                    <Button
                      key={hours}
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="min-h-11"
                      disabled={vm.accountSettingsBusy}
                      onClick={() => vm.onPauseLocationUpdates?.(hours)}
                      data-testid={`one-location-pause-${hours}h-btn`}
                    >
                      {hours === 1 ? "1 hour" : `${hours} hours`}
                    </Button>
                  ))}
                </div>
              )
            }
            trailingInteractive
            stackTrailingOnMobile
            density="compact"
            className="[--settings-row-px:16px] [--settings-row-py:10px]"
            testId="one-location-timed-pause-row"
          />
          {isNative() ? (
            <SettingsRow
              title="Keep sharing when the app is closed"
              description="Keep publishing active shares while the app is closed."
              trailing={
                <LocationToggle
                  checked={Boolean(vm.backgroundShareEnabled)}
                  onChange={(next) => vm.onBackgroundShareChange?.(next)}
                  label="Keep sharing when the app is closed"
                />
              }
              trailingInteractive
              density="compact"
              className="[--settings-row-px:16px] [--settings-row-py:10px]"
              testId="one-location-background-share-row"
            />
          ) : null}
        </SettingsGroup>
      </LocationSettingSection>

      <LocationSettingSection title="Safety">
        <SettingsGroup
          embedded
          separatorInset
          shellClassName="[--settings-group-radius:16px] shadow-none"
        >
          <SettingsRow
            title="Emergency contacts"
            trailing={
              <TrailingValue as="span">{smsContactCount}</TrailingValue>
            }
            onClick={onManageSmsContacts}
            chevron
            density="compact"
            className="[--settings-row-px:16px] [--settings-row-py:10px]"
            testId="one-location-sms-contacts-entry"
          />
        </SettingsGroup>
      </LocationSettingSection>

      <LocationSettingSection title="Places">
        <SettingsGroup
          embedded
          separatorInset
          shellClassName="[--settings-group-radius:16px] shadow-none"
        >
          <SettingsRow
            title="Place ratings"
            description="Places you rated after checking out."
            onClick={onOpenPlaceRatings}
            chevron
            density="compact"
            className="[--settings-row-px:16px] [--settings-row-py:10px]"
            testId="one-location-place-ratings-entry"
          />
        </SettingsGroup>
      </LocationSettingSection>

      <div>
        <SavedLocationsSection nativeActive={savedPlacesReview} onNativeBack={() => setSavedPlacesReview(false)} />
      </div>

      <Dialog modal open={scopeSheetOpen && !native} onOpenChange={setScopeSheetOpen}>
        <DialogContent
          className="max-w-[min(420px,calc(100vw-32px))] gap-5 rounded-[24px] p-5 sm:p-6 [&>[data-slot=dialog-close]]:size-10 [&>[data-slot=dialog-close]]:min-h-10 [&>[data-slot=dialog-close]]:min-w-10"
          showCloseButton
        >
          <DialogHeader className="gap-1 pr-12 text-left">
            <DialogTitle data-location-type-role="overlay-title" className="ui-text-card-title">
              Auto-approve for
            </DialogTitle>
            <DialogDescription data-location-type-role="task-description" className="ui-text-page-subtitle">
              All contacts, or any combination of your Circles.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <AutoApproveScopeOption
              title="All contacts"
              selected={autoApproveScopeEqual(sanitizedDraftScope, allContactsScope)}
              onSelect={() => setDraftScope((current) => current?.kind === "all_contacts" ? null : allContactsScope)}
              multi
            />

            {ownedCircles.length ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3 px-1">
                  <SectionLabel as="p" compact>
                    Circles
                  </SectionLabel>
                  {selectableOwnedCircles.length > 0 ? (
                    <button data-location-type-role="utility-action"
                      type="button"
                      onClick={toggleAllDraftCircles}
                      className="press-scale min-h-11 px-1 text-[13px] font-semibold text-[color:var(--app-accent)]"
                    >
                      {allDraftCirclesSelected ? "Clear all" : "Select all"}
                    </button>
                  ) : null}
                </div>
                <div className="overflow-hidden rounded-[18px] bg-[color:var(--app-card-surface-default-solid)] ring-1 ring-[color:var(--app-separator)]">
                  {ownedCircles.map((circle) => {
                    const isEmptyCircle = circle.memberCount <= 1;
                    return (
                      <AutoApproveScopeOption
                        key={circle.id}
                        title={circle.name}
                        description={scopeMemberCountLabel(circle)}
                        selected={!isEmptyCircle && draftCircleIds.includes(circle.id)}
                        disabled={isEmptyCircle}
                        onSelect={() => {
                          if (isEmptyCircle) return;
                          setDraftScope((current) =>
                            toggleAutoApproveCircle(
                              sanitizeAutoApproveScopeForSelectableCircles(
                                current,
                                selectableOwnedCircleIds,
                              ),
                              circle.id,
                            ),
                          );
                        }}
                        multi
                        inset
                      />
                    );
                  })}
                </div>
              </div>
            ) : null}
            {!sanitizedDraftScope ? (
              <p
                role="status"
                data-testid="one-location-auto-approve-empty-hint"
                className="ui-text-helper-text px-1 text-[color:var(--app-secondary-label)]"
              >
                Choose at least one.
              </p>
            ) : null}
          </div>

          <div className="space-y-2">
            <SectionLabel as="p" compact className="px-1">
              Duration window
            </SectionLabel>
            <div
              role="group"
              aria-label="Auto-approve duration"
              className="grid grid-cols-2 gap-2 sm:grid-cols-4"
            >
              {AUTO_APPROVE_DURATION_OPTIONS.map((option) => {
                const selected = draftDurationHours === option.value;
                return (
                  <button
                    key={option.label}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setDraftDurationHours(option.value)}
                    className={cn(
                      "min-h-11 rounded-[12px] border px-2.5 text-[13px] font-semibold transition-colors",
                      selected
                        ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-surface)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]"
                        : "border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-default-solid)] text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]",
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {sanitizedDraftScope ? (
            <p className="ui-text-helper-text">
              {sanitizedDraftScope.kind === "all_contacts"
                ? "New requests from current and future contacts will be approved automatically."
                : draftCircles.length === 1
                  ? `New requests from current and future members of ${draftCircles[0]?.name ?? "this Circle"} will be approved automatically.`
                  : `New requests from current and future members of these ${draftCircles.length} Circles will be approved automatically.`}{" "}
              Requests already waiting still need your answer.
            </p>
          ) : (
            <p className="ui-text-helper-text">
              Requests already waiting still need your answer.
            </p>
          )}

          <DialogFooter>
            <FlowActionGroup
              stacked
              separateSecondary={false}
              measure="decision"
              className="mx-auto max-w-44"
              primary={
                <Button
                  type="button"
                  size="prominent"
                  disabled={!sanitizedDraftScope}
                  onClick={commitAutoApproveScope}
                  className="disabled:!bg-muted disabled:!text-muted-foreground disabled:!opacity-100"
                >
                  {primaryScopeAction}
                </Button>
              }
              secondary={
                <Button
                  type="button"
                  variant="text"
                  size="standard"
                  onClick={() => setScopeSheetOpen(false)}
                  className="bg-transparent text-[color:var(--app-secondary-label)] hover:bg-transparent hover:text-[color:var(--app-label)]"
                >
                  Cancel
                </Button>
              }
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </NativeLocationLayer>
  );
}

function LocationSettingSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="w-full">
      <SectionLabel as="p" compact className="mb-2 px-[6px]">
        {title}
      </SectionLabel>
      {children}
    </section>
  );
}

function AutoApproveScopeOption({
  title,
  description,
  selected,
  disabled = false,
  onSelect,
  inset = false,
  multi = false,
}: {
  title: string;
  description?: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  inset?: boolean;
  /** Checkbox semantics (independently toggled, several may be selected)
   * instead of the default radio semantics (picking one clears the rest). */
  multi?: boolean;
}) {
  return (
    <button
      type="button"
      role={multi ? "checkbox" : "radio"}
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "flex min-h-[54px] w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors",
        inset
          ? "border-b border-[color:var(--app-separator)] last:border-b-0"
          : "rounded-[18px] bg-[color:var(--app-card-surface-default-solid)] ring-1 ring-[color:var(--app-separator)]",
        disabled && "cursor-not-allowed opacity-50",
      )}
      // No selected-row fill: the accent checkbox/radio + check below is the
      // whole selection signal (iOS checkmark convention). A full-row
      // accent-surface wash painted every chosen circle blue and read as an
      // error/hover state rather than a calm multi-select.
    >
      <span className="min-w-0">
        <MediumRowLabel as="span" className="block break-words">
          {title}
        </MediumRowLabel>
        {description ? (
          <RowDescription as="span" className="block break-words">
            {description}
          </RowDescription>
        ) : null}
      </span>
      <span
        data-auto-approve-scope-indicator=""
        className={cn(
          "flex h-6 w-6 shrink-0 items-center justify-center border transition-colors",
          multi ? "rounded-[7px]" : "rounded-full",
          selected
            ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent)] text-white"
            : "border-[color:var(--app-separator)] bg-transparent text-transparent",
        )}
      >
        <Check className="h-4 w-4" weight="bold" />
      </span>
    </button>
  );
}

/* =================================================================== */
/* PEOPLE HUB                                                           */
/* =================================================================== */

function personInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0];
  if (!first) return "?";
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  const last = parts[parts.length - 1] ?? first;
  return ((first[0] ?? "") + (last[0] ?? "")).toUpperCase();
}

function ActiveShareAvatar({
  userId,
  name,
  photoUrl,
}: {
  userId?: string;
  name: string;
  photoUrl?: string | null;
}) {
  return (
    <span className="relative inline-flex h-10 w-10 shrink-0 items-center justify-center">
      <Avatar userId={userId} initials={personInitials(name)} imageUrl={photoUrl} size={40} />
      <span className="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-[color:var(--app-card-surface-default-solid)] bg-[#34C759]" />
    </span>
  );
}

function ActiveShareMetadata({
  grant,
  formatEndsAt,
  untilStoppedLabel = "Until you stop",
}: {
  grant: OneLocationGrant;
  formatEndsAt?: (value?: string | null) => string;
  untilStoppedLabel?: string;
}) {
  const sms = isSmsTriggeredGrant(grant);
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span>Active</span>
      <span aria-hidden="true">·</span>
      {sms ? (
        <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-[rgba(255,59,48,0.12)] px-1.5 text-[10px] font-semibold leading-none text-[#FF3B30]">
          SMS
        </span>
      ) : null}
      <span className="break-words">{grantLaneLabel(grant)}</span>
      <span aria-hidden="true">·</span>
      {grant.durationMode === "until_stopped" ? (
        <span>{untilStoppedLabel}</span>
      ) : formatEndsAt ? (
        <span className="whitespace-nowrap">{`Access until ${formatEndsAt(grant.expiresAt)}`}</span>
      ) : (
        <ShareCountdownText expiresAt={grant.expiresAt} className="whitespace-nowrap" />
      )}
    </span>
  );
}

/** One person in the People list: avatar (+ live dot) · name · status · chevron. */
export function PersonRow({
  userId,
  name,
  photoUrl,
  verified,
  subtitle,
  active,
  first,
  onOpen,
  onAsk,
  onShare,
  onReview,
  onStop,
  stopBusy = false,
  stopLabel = "Stop",
  onShareUnavailable,
  shareReady = true,
}: {
  userId?: string;
  name: string;
  photoUrl?: string | null;
  verified?: boolean;
  subtitle: string | null;
  /** True when there's a live connection (you're sharing or they're sharing). */
  active: boolean;
  first: boolean;
  onOpen: () => void;
  onAsk?: () => void;
  onShare?: () => void;
  onReview?: () => void;
  onStop?: () => void;
  stopBusy?: boolean;
  stopLabel?: string;
  onShareUnavailable?: () => void;
  shareReady?: boolean;
}) {
  const hasQuickActions = Boolean(onAsk || onShare || onReview || onStop);
  const ariaLabel = subtitle
    ? `Open Location actions for ${name}. ${subtitle}`
    : `Open Location actions for ${name}`;
  return (
    <div
      className={cn(
        hasQuickActions
          ? "grid min-h-[68px] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 rounded-[var(--app-card-radius-standard,24px)] bg-[color:var(--app-card-surface-default-solid)] px-2 py-2.5 shadow-[var(--app-card-shadow-standard)] sm:px-3.5"
          : "relative",
        !first &&
          !hasQuickActions &&
          "before:absolute before:left-16 before:right-4 before:top-0 before:h-px before:bg-[color:var(--app-separator)] before:content-['']",
      )}
    >
      <PersonSelectionSurface
        type="button"
        onClick={onOpen}
        aria-label={ariaLabel}
        className={cn(
          "grid min-h-[54px] w-full items-center text-left outline-none transition-colors motion-reduce:transition-none",
          hasQuickActions
            ? "grid-cols-[auto_minmax(0,1fr)] gap-2 sm:gap-3"
            : "grid-cols-[auto_minmax(0,1fr)_auto] gap-3",
          "focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] focus-visible:ring-offset-2",
          "hover:[&_[data-location-row-title]]:text-[color:var(--app-accent)]",
        )}
      >
        <div className="relative shrink-0">
          <ConnectionPersonAvatar userId={userId}
            label={name}
            photoUrl={photoUrl}
            verified={verified}
            className="h-10 w-10 text-[13px]"
          />
          {active ? (
            <span
              aria-hidden="true"
              className={cn(
                "absolute h-3 w-3 rounded-full border-2 border-[color:var(--app-primary-surface)] bg-[color:var(--app-success)]",
                verified ? "-right-0.5 -top-0.5" : "bottom-0 right-0",
              )}
            />
          ) : null}
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p
            title={name}
            data-location-row-title=""
            className="min-w-0 break-words text-[17px] font-medium leading-[22px] tracking-[-0.3px] text-foreground"
          >
            {name}
          </p>
          {subtitle ? (
            <p
              data-location-row-description=""
              className="break-words text-[13px] font-normal leading-[18px] tracking-[-0.2px] text-[color:var(--app-secondary-label)]"
            >
              {subtitle}
            </p>
          ) : null}
        </div>
        {!hasQuickActions ? (
          <ChevronRight
            className="h-4 w-4 shrink-0 text-[color:var(--app-tertiary-label)]"
            aria-hidden="true"
          />
        ) : null}
      </PersonSelectionSurface>
      {hasQuickActions ? (
        <div
          className="flex w-auto items-center justify-end gap-2 [--type-compact-button-label-size:13px] [--type-compact-button-label-weight:500] sm:[--type-compact-button-label-size:15px]"
          role="group"
          aria-label={`Actions for ${name}`}
        >
          {onStop ? (
            <MorphyButton
              type="button"
              variant="plain"
              size="compact"
              onClick={onStop}
              disableHoverRipple
              disabled={stopBusy}
              className={cn(LOCATION_PEOPLE_ACTION_TARGET_CLASSNAME, "min-h-[44px]")}
              aria-label={
                stopLabel === "Manage"
                  ? `Manage active shares with ${name}`
                  : `Stop sharing your location with ${name}`
              }
            >
              <span
                data-location-type-role="compact-action"
                data-location-action-surface
                className={cn(
                  LOCATION_PEOPLE_ACTION_LABEL_CLASSNAME,
                  stopLabel !== "Manage" && "!text-[color:var(--app-destructive)]",
                )}
              >
                {stopBusy ? "Stopping" : stopLabel}
              </span>
            </MorphyButton>
          ) : onReview ? (
            <MorphyButton
              type="button"
              variant="plain"
              size="compact"
              onClick={onReview}
              disableHoverRipple
              className={cn(LOCATION_PEOPLE_ACTION_TARGET_CLASSNAME, "min-h-[44px]")}
              aria-label={`Review ${name}'s location request`}
            >
              <span
                data-location-type-role="compact-action"
                data-location-action-surface
                className={LOCATION_PEOPLE_ACTION_LABEL_CLASSNAME}
              >
                Review
              </span>
            </MorphyButton>
          ) : onShare ? (
            <MorphyButton
              type="button"
              variant="plain"
              size="compact"
              onClick={shareReady ? onShare : onShareUnavailable}
              disableHoverRipple
              disabled={!shareReady && !onShareUnavailable}
              aria-haspopup={!shareReady && onShareUnavailable ? "dialog" : undefined}
              className={cn(LOCATION_PEOPLE_ACTION_TARGET_CLASSNAME, "min-h-[44px]")}
              aria-label={`Share your location with ${name}`}
            >
              <span data-location-type-role="compact-action"
                data-location-action-surface
                className={LOCATION_PEOPLE_ACTION_LABEL_CLASSNAME}
              >
                Share
              </span>
            </MorphyButton>
          ) : null}
          {onStop && onReview ? (
            <MorphyButton
              type="button"
              variant="plain"
              size="compact"
              onClick={onReview}
              disableHoverRipple
              className={cn(LOCATION_PEOPLE_ACTION_TARGET_CLASSNAME, "min-h-[44px]")}
              aria-label={`Review ${name}'s location request`}
            >
              <span
                data-location-type-role="compact-action"
                data-location-action-surface
                className={LOCATION_PEOPLE_ACTION_LABEL_CLASSNAME}
              >
                Review
              </span>
            </MorphyButton>
          ) : onAsk ? (
            <MorphyButton
              type="button"
              variant="plain"
              size="compact"
              onClick={onAsk}
              className={cn(LOCATION_PEOPLE_ACTION_TARGET_CLASSNAME, "min-h-[44px]")}
              disableHoverRipple
              aria-label={`Ask ${name} for their location`}
            >
              <span data-location-type-role="compact-action"
                data-location-action-surface
                className={LOCATION_PEOPLE_ACTION_LABEL_CLASSNAME}
              >
                Ask
              </span>
            </MorphyButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function countdownAsLeft(label: string | null | undefined): string | null {
  if (!label) return null;
  if (/^Stops in\s+/i.test(label)) {
    return `${label.replace(/^Stops in\s+/i, "")} left`;
  }
  if (/^Stops\s+/i.test(label)) {
    return label.replace(/^Stops\s+/i, "Until ");
  }
  return label;
}

type PeopleDirectoryStatus = {
  label: string | null;
  active: boolean;
  kind: "both" | "outgoing" | "incoming" | "incoming-request" | "pending" | "neutral";
};

function shareGroupStatusLabel({
  group,
  countdownLabel,
  incoming,
  locationPaused = false,
}: {
  group: OneLocationGrantLaneGroup;
  countdownLabel: (value?: string | null) => string;
  incoming?: boolean;
  locationPaused?: boolean;
}): string {
  if (group.grants.length > 1) {
    return !incoming && locationPaused
      ? `${group.grants.length} shares paused`
      : `${group.grants.length} active shares`;
  }
  const grant = group.primaryGrant;
  const left =
    grant.durationMode === "until_stopped"
      ? incoming
        ? "Until they stop"
        : "Until you stop"
      : countdownAsLeft(countdownLabel(grant.expiresAt));
  const prefix = incoming
    ? "Sharing with you"
    : isSmsTriggeredGrant(grant)
      ? "Save My Soul"
      : locationPaused
        ? "Sharing paused"
        : "You’re sharing";
  return left ? `${prefix} · ${left}` : prefix;
}

function peopleDirectoryStatus(input: {
  outgoingGroup: OneLocationGrantLaneGroup | null;
  incomingGroup: OneLocationGrantLaneGroup | null;
  incomingRequest?: OneLocationAccessRequest | null;
  pendingRequest: OneLocationAccessRequest | null;
  countdownLabel: (value?: string | null) => string;
  locationPaused?: boolean;
}): PeopleDirectoryStatus {
  const {
    outgoingGroup,
    incomingGroup,
    incomingRequest = null,
    pendingRequest,
    countdownLabel,
    locationPaused = false,
  } = input;
  const incomingRequestLabel = incomingRequest
    ? incomingRequest.isExtension || incomingRequest.extendsGrantId
      ? "Asked for more time"
      : "Asked for your location"
    : null;
  const outgoingPaused =
    Boolean(locationPaused) &&
    Boolean(outgoingGroup) &&
    !isSmsTriggeredGrant(outgoingGroup!.primaryGrant);
  if (outgoingGroup && incomingGroup) {
    const base = outgoingPaused ? "Sharing paused · Sharing with you" : "Sharing both ways";
    return {
      label: incomingRequestLabel ? `${base} · ${incomingRequestLabel}` : base,
      active: true,
      kind: "both",
    };
  }
  if (outgoingGroup) {
    const base = shareGroupStatusLabel({
      group: outgoingGroup,
      countdownLabel,
      locationPaused: outgoingPaused,
    });
    return {
      label: incomingRequestLabel ? `${base} · ${incomingRequestLabel}` : base,
      active: !outgoingPaused,
      kind: "outgoing",
    };
  }
  if (incomingGroup) {
    const base = shareGroupStatusLabel({
      group: incomingGroup,
      countdownLabel,
      incoming: true,
    });
    return {
      label: incomingRequestLabel ? `${base} · ${incomingRequestLabel}` : base,
      active: true,
      kind: "incoming",
    };
  }
  if (incomingRequest && incomingRequestLabel) {
    return {
      label: pendingRequest
        ? `${incomingRequestLabel} · Waiting for response`
        : incomingRequestLabel,
      active: false,
      kind: "incoming-request",
    };
  }
  if (pendingRequest) {
    return { label: "Waiting for response", active: false, kind: "pending" };
  }
  return { label: null, active: false, kind: "neutral" };
}

function personalCircleSummary(circles: readonly OneLocationCircleSummary[]) {
  const personal = circles.filter((circle) => !isForeignSmsSystemCircle(circle));
  const created = personal.filter((circle) => circle.role === "owner").length;
  const joined = personal.filter((circle) => circle.role === "member").length;
  return { personal, created, joined };
}

function personalCircleCountLabel({
  created,
  joined,
}: {
  created: number;
  joined: number;
}): string {
  const parts: string[] = [];
  if (created) parts.push(`${created} created`);
  if (joined) parts.push(`${joined} joined`);
  return parts.length ? parts.join(" · ") : "Create or join a Circle";
}

function circleInitials(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

function circleFlowErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : fallback;
}

function circleSummaryPeopleLabel(circle: OneLocationCircleSummary): string {
  if (circle.systemKind === "sms" || circle.isSystem) {
    return circleSharePickerCountLabel({
      ...circle,
      systemKind: "sms",
    });
  }
  return circleOthersLabel(circle.memberCount);
}

export function CircleSummaryGroup({
  circles,
  invitationCount,
  onOpenCircles,
  onOpenInvitations,
}: {
  circles: readonly OneLocationCircleSummary[];
  invitationCount: number;
  onOpenCircles: () => void;
  onOpenInvitations: () => void;
}) {
  const { personal, created, joined } = personalCircleSummary(circles);
  const summary = personalCircleCountLabel({ created, joined });
  const visibleCircles = personal.slice(0, 3);
  const extraCircleCount = Math.max(0, personal.length - visibleCircles.length);
  const invitationTitle =
    invitationCount === 1 ? "Circle invitation" : "Circle invitations";
  return (
    <div
      className={LOCATION_GROUP_SURFACE}
      data-testid="one-location-circles-summary"
    >
      <button
        type="button"
        onClick={onOpenCircles}
        aria-label={`Circles, ${summary.replace(" · ", " and ")}`}
        className={cn(
          "block w-full text-left outline-none transition-colors motion-reduce:transition-none",
          "focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] focus-visible:ring-offset-2",
          "hover:[&_[data-location-row-title]]:text-[color:var(--app-accent)]",
        )}
      >
        <span className="flex min-h-[68px] w-full items-center justify-between gap-3 px-3 py-3 sm:px-3.5">
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
              <UsersRound className="h-5 w-5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="flex items-center gap-2">
                <span
                  data-location-row-title=""
                  className="break-words text-[17px] font-semibold leading-[22px] tracking-[-0.3px] text-foreground"
                >
                  Circles
                </span>
                {personal.length > 0 ? (
                  <span
                    data-testid="one-location-circles-total-count"
                    className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] px-1.5 text-[11px] font-semibold leading-none tabular-nums text-[color:var(--app-accent)]"
                  >
                    {personal.length}
                  </span>
                ) : null}
              </span>
              <span
                data-location-row-description=""
                className="mt-0.5 block break-words text-[13px] font-normal leading-[18px] tracking-[-0.2px] text-[color:var(--app-secondary-label)]"
              >
                {summary}
              </span>
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-[13px] font-medium leading-[18px] text-[color:var(--app-accent)]">
            <span>{personal.length > 0 ? "Manage" : "Open"}</span>
            <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </span>
        </span>
        {visibleCircles.length > 0 ? (
          <span
            data-testid="one-location-circles-preview-chips"
            className="flex w-full flex-wrap items-center gap-1.5 border-t border-[color:var(--app-separator)] px-3 py-2.5 sm:px-3.5"
          >
            {visibleCircles.map((circle) => {
              const isSms =
                circle.systemKind === "sms" || Boolean(circle.isSystem);
              return (
                <span
                  key={circle.id}
                  data-circle-preview-chip={circle.id}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-[color:var(--app-secondary-surface)] px-2.5 py-1 text-[12px] leading-4 ring-1 ring-inset ring-[color:var(--app-separator)]"
                >
                  {isSms ? (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[color:var(--app-danger,#ff3b30)]"
                      aria-hidden="true"
                    />
                  ) : null}
                  <span className="max-w-[140px] break-words font-medium text-foreground">
                    {circle.name}
                  </span>
                  <span className="shrink-0 font-normal text-[color:var(--app-secondary-label)]">
                    · {circleSummaryPeopleLabel(circle)}
                  </span>
                </span>
              );
            })}
            {extraCircleCount > 0 ? (
              <span
                data-testid="one-location-circles-extra-count"
                className="inline-flex items-center rounded-full px-1.5 py-1 text-[12px] font-medium leading-4 text-[color:var(--app-secondary-label)]"
              >
                +{extraCircleCount} more
              </span>
            ) : null}
          </span>
        ) : null}
      </button>
      {invitationCount > 0 ? (
        <button
          type="button"
          onClick={onOpenInvitations}
          aria-label={`${invitationTitle}, ${invitationCount} pending`}
          className={cn(
            "relative grid min-h-[56px] w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 px-2 py-2.5 text-left outline-none transition-colors motion-reduce:transition-none sm:px-3.5",
            "before:absolute before:left-2 before:right-2 before:top-0 before:h-px before:bg-[color:var(--app-separator)] before:content-[''] sm:before:left-3.5 sm:before:right-3.5",
            "focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] focus-visible:ring-offset-2",
            "hover:[&_[data-location-row-title]]:text-[color:var(--app-accent)]",
          )}
          data-testid="one-location-circle-invitations-summary"
        >
          <span data-location-row-title="" className="text-[15px] font-medium leading-5 text-foreground">
            {invitationTitle}
          </span>
          <span data-location-type-role="helper" className="text-[15px] font-semibold leading-5 text-[color:var(--app-accent)]">
            {invitationCount}
          </span>
          <ChevronRight
            className="h-4 w-4 text-[color:var(--app-tertiary-label)]"
            aria-hidden="true"
          />
        </button>
      ) : null}
    </div>
  );
}

function CircleInvitationsDialog({
  open,
  invites,
  loading,
  focusedInviteId,
  focusedInviteResolutionReady,
  inviteBusy,
  onOpenChange,
  onAcceptInvite,
  onDeclineInvite,
  onDismissFocusedInvite,
}: {
  open: boolean;
  invites: OneLocationCircleMemberInvite[];
  loading: boolean;
  focusedInviteId: string | null;
  focusedInviteResolutionReady: boolean;
  inviteBusy: boolean;
  onOpenChange: (open: boolean) => void;
  onAcceptInvite: (inviteId: string) => Promise<void>;
  onDeclineInvite: (inviteId: string) => Promise<void>;
  onDismissFocusedInvite: () => void;
}) {
  const native = useNativeLocationEnabled();
  const dismiss = () => { onOpenChange(false); if (focusedInviteId) onDismissFocusedInvite(); };
  useBackLayer(ROUTES.ONE_LOCATION, native && open ? 3 : 0, () => { dismiss(); return true; });
  const [respondingInviteId, setRespondingInviteId] = useState<string | null>(
    null,
  );
  const focusedInviteAvailable = focusedInviteId
    ? invites.some((invite) => invite.id === focusedInviteId)
    : true;
  const showUnavailable =
    Boolean(focusedInviteId) &&
    focusedInviteResolutionReady &&
    !loading &&
    !focusedInviteAvailable;

  const respondToInvite = async (
    inviteId: string,
    decision: "accept" | "decline",
  ) => {
    if (respondingInviteId || inviteBusy) return;
    setRespondingInviteId(inviteId);
    try {
      if (decision === "accept") {
        await onAcceptInvite(inviteId);
      } else {
        await onDeclineInvite(inviteId);
      }
    } catch (error) {
      toast.error(
        circleFlowErrorMessage(
          error,
          decision === "accept"
            ? "Could not join this Circle."
            : "Could not decline this invitation.",
        ),
      );
    } finally {
      setRespondingInviteId(null);
    }
  };

  return (
    <NativeLocationLayer tab="people" nested when={open} title="Circle invitations" viewKey="people:invitations" sections={[{ key: "invitations", layout: "cards", rows: showUnavailable ? [{ key: "unavailable", label: "This Circle invitation is no longer available." }] : loading ? [{ key: "loading", label: "Loading invitations" }] : invites.length ? invites.map(invite => ({ key: invite.id, label: invite.circleName?.trim() || "Circle", detail: `Invited by ${invite.inviterDisplayName?.trim() || "Someone you know"}`, symbol: "person.2.circle", inlineActions: [{ key: `join:${invite.id}`, label: "Join", tone: "primary" as const, enabled: !respondingInviteId && !inviteBusy, pending: respondingInviteId === invite.id, run: () => respondToInvite(invite.id, "accept") }, { key: `decline:${invite.id}`, label: "Decline", tone: "ghost" as const, enabled: !respondingInviteId && !inviteBusy, run: () => respondToInvite(invite.id, "decline") }] })) : [{ key: "empty", label: "No Circle invitations" }] }, { key: "close", rows: [{ key: "done", label: "Done", run: dismiss }] }]}><Dialog
      modal
      open={open && !native}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next && focusedInviteId) onDismissFocusedInvite();
      }}
    >
      <DialogContent className="max-w-[420px] rounded-[24px] p-0">
        <DialogHeader className="px-5 pb-2 pt-5 text-left">
          <DialogTitle data-location-type-role="overlay-title" className="text-[20px] font-semibold leading-[25px] tracking-[-0.3px]">
            Circle invitations
          </DialogTitle>
          {showUnavailable ? (
            <DialogDescription data-location-type-role="task-description">
              This Circle invitation is no longer available.
            </DialogDescription>
          ) : null}
        </DialogHeader>

        {showUnavailable ? (
          <div className="px-5 pb-5 pt-1">
            <Button
              type="button"
              onClick={() => {
                onOpenChange(false);
                onDismissFocusedInvite();
              }}
              className="h-12 w-full rounded-full text-[color:var(--app-accent-fg)]"
            >
              Done
            </Button>
          </div>
        ) : (
          <div
            className={cn("mx-4 mb-4", LOCATION_GROUP_SURFACE)}
            data-testid="one-location-circle-invitations-dialog-list"
          >
            {invites.map((invite, index) => {
              const responding = respondingInviteId === invite.id;
              const inviter =
                invite.inviterDisplayName?.trim() || "Someone you know";
              const circleName = invite.circleName?.trim() || "Circle";
              return (
                <div
                  key={invite.id}
                  className={cn(
                    "relative grid min-h-[68px] grid-cols-[auto_minmax(0,1fr)] gap-3 px-4 py-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]",
                    index > 0 &&
                      "before:absolute before:left-16 before:right-4 before:top-0 before:h-px before:bg-[color:var(--app-separator)] before:content-['']",
                  )}
                  tabIndex={invite.id === focusedInviteId ? -1 : undefined}
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex h-10 w-10 items-center justify-center rounded-[12px] bg-[#E5E5EA] text-[13px] font-semibold text-[#6E6E73] dark:bg-[rgba(142,142,147,0.28)] dark:text-[#F2F2F7]"
                  >
                    {circleInitials(circleName) || (
                      <UsersRound className="h-[17px] w-[17px]" />
                    )}
                  </span>
                  <div className="min-w-0">
                    <p data-location-row-title="" className="break-words text-[17px] font-medium leading-[22px] tracking-[-0.3px] text-foreground">
                      {circleName}
                    </p>
                    <p data-location-row-description="" className="mt-0.5 break-words text-[13px] leading-[18px] tracking-[-0.2px] text-[color:var(--app-secondary-label)]">
                      Invited by {inviter}
                    </p>
                  </div>
                  <div className="col-span-2 flex items-center justify-end gap-2 sm:col-span-1">
                    <Button data-location-type-role="utility-action"
                      type="button"
                      variant="link"
                      disableHoverRipple
                      size="compact"
                      disabled={responding || inviteBusy}
                      onClick={() => void respondToInvite(invite.id, "decline")}
                      className="h-11 rounded-full px-3 text-[15px] text-[color:var(--app-secondary-label)]"
                    >
                      {responding && inviteBusy ? "Declining" : "Decline"}
                    </Button>
                    <Button data-location-type-role="primary-action"
                      type="button"
                      size="prominent"
                      disabled={responding || inviteBusy}
                      onClick={() => void respondToInvite(invite.id, "accept")}
                      className="rounded-full bg-[color:var(--app-accent)] px-4 text-[color:var(--app-accent-fg)]"
                    >
                      {responding && inviteBusy ? "Joining" : "Join"}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog></NativeLocationLayer>
  );
}

function PersonActionsDialog({
  userId,
  open,
  name,
  identityHint,
  photoUrl,
  verified,
  status,
  shareReady,
  suppressReadinessNotice = false,
  incomingRequest,
  pendingRequest,
  withdrawingRequestId,
  nativeFlow,
  onOpenChange,
  onShare,
  onAsk,
  onReviewRequest,
  onManageSharing,
  onViewLocation,
  onManageConnection,
  onCancelRequest,
}: {
  userId?: string;
  open: boolean;
  name: string;
  identityHint?: string | null;
  photoUrl?: string | null;
  verified?: boolean;
  status: PeopleDirectoryStatus;
  shareReady: boolean;
  suppressReadinessNotice?: boolean;
  incomingRequest?: OneLocationAccessRequest | null;
  pendingRequest: OneLocationAccessRequest | null;
  withdrawingRequestId: string | null;
  nativeFlow?: "share";
  onOpenChange: (open: boolean) => void;
  onShare: () => void;
  onAsk: () => void;
  onReviewRequest?: () => void;
  onManageSharing: () => void;
  onViewLocation: () => void;
  onManageConnection: () => void;
  onCancelRequest: () => void;
}) {
  const native = useNativeLocationEnabled();
  const nativeRows: NativeWorkspaceSurfaceSection["rows"] = [];
  useBackLayer(ROUTES.ONE_LOCATION, native && open ? 3 : 0, () => { onOpenChange(false); return true; });
  const cancelBusy =
    Boolean(pendingRequest) && withdrawingRequestId === pendingRequest?.id;
  const primaryButtons: ReactNode[] = [];
  const actionRows: ReactNode[] = [];
  const action = (
    key: string,
    title: string,
    onClick: () => void,
    options?: { tone?: "default" | "destructive"; chevron?: boolean },
  ) => {
    nativeRows.push({ key, label: title, run: onClick, destructive: options?.tone === "destructive" });
    return (
      <SettingsRow
        key={key}
        title={title}
        density="compact"
        tone={options?.tone ?? "default"}
        chevron={options?.chevron ?? true}
        onClick={onClick}
        testId={`one-location-person-action-${key}`}
      />
    );
  };
  const pushReviewButton = () => {
    if (!onReviewRequest) return;
    nativeRows.push({ key: "review", label: "Review request", run: onReviewRequest });
    primaryButtons.push(
      <Button
        key="review"
        type="button"
        size="standard"
        onClick={onReviewRequest}
        data-testid="one-location-person-action-review"
        className="min-h-11 w-full rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)]"
      >
        Review request
      </Button>,
    );
  };
  const pushShareButton = () => {
    nativeRows.push({ key: "share", label: "Share my location", run: onShare });
    primaryButtons.push(
      <Button
        key="share"
        type="button"
        size="standard"
        onClick={onShare}
        data-testid="one-location-person-action-share"
        className="min-h-11 w-full rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)]"
      >
        Share my location
      </Button>,
    );
  };
  const pushAskButton = () => {
    nativeRows.push({ key: "ask", label: "Ask for location", run: onAsk });
    primaryButtons.push(
      <Button
        key="ask"
        type="button"
        variant="secondary"
        size="standard"
        onClick={onAsk}
        data-testid="one-location-person-action-ask"
        className="min-h-11 w-full rounded-full"
      >
        Ask for location
      </Button>,
    );
  };
  const pushCancelRequestRow = () => {
    if (!pendingRequest) return;
    nativeRows.push({ key: "cancel-request", label: cancelBusy ? "Cancelling" : "Cancel request", enabled: !cancelBusy, pending: cancelBusy, destructive: true, run: onCancelRequest });
    actionRows.push(
      <SettingsRow
        key="cancel"
        title={cancelBusy ? "Cancelling" : "Cancel request"}
        density="compact"
        tone="destructive"
        disabled={cancelBusy}
        onClick={onCancelRequest}
        testId="one-location-person-action-cancel"
      />,
    );
  };
  const hasIncomingRequestAction = Boolean(incomingRequest && onReviewRequest);

  if (status.kind === "both") {
    if (hasIncomingRequestAction) {
      pushReviewButton();
    }
    actionRows.push(action("view", "View their location", onViewLocation));
    actionRows.push(action("manage", "Manage my sharing", onManageSharing));
  } else if (status.kind === "outgoing") {
    if (hasIncomingRequestAction) {
      pushReviewButton();
    }
    actionRows.push(action("manage", "Manage my sharing", onManageSharing));
    if (!pendingRequest) {
      pushAskButton();
    }
  } else if (status.kind === "incoming") {
    actionRows.push(action("view", "View their location", onViewLocation));
    if (hasIncomingRequestAction) {
      pushReviewButton();
    } else if (shareReady) {
      pushShareButton();
    }
  } else if (status.kind === "incoming-request") {
    if (hasIncomingRequestAction) {
      pushReviewButton();
    } else if (shareReady) {
      pushShareButton();
    }
    if (pendingRequest) {
      pushCancelRequestRow();
    } else {
      pushAskButton();
    }
  } else if (status.kind === "pending" && pendingRequest) {
    if (shareReady) {
      pushShareButton();
    }
    pushCancelRequestRow();
  } else if (shareReady) {
    pushShareButton();
    pushAskButton();
  } else {
    // Everyone in this directory already has a relationship on One. A missing
    // receiving key cannot revoke it, and asking does not require their key.
    pushAskButton();
    actionRows.push(
      action("connection", "Manage connection", onManageConnection),
    );
  }

  return (
    <NativeLocationLayer
      {...(nativeFlow ? { flow: nativeFlow } : { tab: "people" as const })}
      nested
      when={open}
      title={name}
      viewKey={`person:${name}`}
      sections={[
        {
          key: "identity",
          rows: [
            {
              key: "person",
              label: name,
              detail: [
                identityHint,
                status.label,
                !shareReady && !incomingRequest && !suppressReadinessNotice
                  ? UNREADY_RECIPIENT_STATUS_COPY
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · "),
              person: { name, photoUrl, verified },
            },
          ],
        },
        {
          key: "actions",
          rows: [
            ...nativeRows,
            { key: "close", label: "Close", run: () => onOpenChange(false) },
          ],
        },
      ]}
    ><Dialog modal open={open && !native} onOpenChange={onOpenChange}>
      <DialogContent
        aria-label={`Location actions for ${name}`}
        className="max-w-[420px] rounded-[24px] p-0 [&>[data-slot=dialog-close]]:min-h-11 [&>[data-slot=dialog-close]]:min-w-11"
      >
        <DialogHeader className="pb-3 pl-5 pr-16 pt-5 text-left">
          <div className="flex items-center gap-3">
            <ConnectionPersonAvatar userId={userId}
              label={name}
              photoUrl={photoUrl}
              verified={verified}
              className="h-11 w-11 text-[14px]"
            />
            <div className="min-w-0">
              <DialogTitle data-location-type-role="overlay-title" className="break-words text-[20px] font-semibold leading-[25px] tracking-[-0.3px]">
                {name}
              </DialogTitle>
              {identityHint || status.label || (!shareReady && !incomingRequest && !suppressReadinessNotice) ? (
                <DialogDescription data-location-type-role="task-description" className="mt-0.5 space-y-2 text-[15px] leading-5 text-[color:var(--app-secondary-label)]">
                  {identityHint ? <span className="block">{identityHint}</span> : null}
                  {status.label ? <span className="block">{status.label}</span> : null}
                  {!shareReady && !incomingRequest && !suppressReadinessNotice ? (
                    <span className="block">
                      {`${name} is connected on One, but needs to open One before you can share your location privately. You can still ask for their location.`}
                    </span>
                  ) : null}
                </DialogDescription>
              ) : null}
            </div>
          </div>
        </DialogHeader>
        <div className="mx-4 mb-4 space-y-2.5">
          {primaryButtons.length ? (
            <div className="flex flex-col gap-2">{primaryButtons}</div>
          ) : null}
          {actionRows.length ? (
            <SettingsGroup
              separatorInset
              shellClassName={LOCATION_GROUP_SHELL_CLASSNAME}
            >
              {actionRows.slice(0, 3)}
            </SettingsGroup>
          ) : null}
        </div>
      </DialogContent>
    </Dialog></NativeLocationLayer>
  );
}

export function PeopleHub({
  vm,
  onAddConnections,
  onInvite,
  onOpenCircleManager,
  focusedInviteId,
  onDismissFocusedInvite,
  onStartShare,
  onStartAsk,
  onOpenActiveShares,
  onOpenSharedWithMe,
  onOpenNeedsReview,
}: {
  vm: LocationHubViewModel;
  onAddConnections: () => void;
  onInvite: () => void;
  onOpenCircleManager: () => void;
  focusedInviteId: string | null;
  onDismissFocusedInvite: () => void;
  onStartShare: (initialRecipientId?: string) => void;
  onStartAsk: (initialRecipientId?: string) => void;
  onOpenActiveShares: () => void;
  onOpenSharedWithMe: () => void;
  onOpenNeedsReview?: () => void;
}) {
  const nativePeople = useNativeLocationPaneActive("people");
  const hasSearch = vm.recipientSearch.trim().length > 0;
  const incomingRequestByRequesterId = useMemo(() => {
    const byUserId = new globalThis.Map<string, OneLocationAccessRequest>();
    for (const request of vm.pendingOwnerRequests ?? []) {
      if (
        !request.requesterUserId ||
        (vm.userId && request.requesterUserId === vm.userId) ||
        !isLocationRequestPending(request, vm.nowMs)
      ) {
        continue;
      }
      if (!byUserId.has(request.requesterUserId)) {
        byUserId.set(request.requesterUserId, request);
      }
    }
    return byUserId;
  }, [vm.nowMs, vm.pendingOwnerRequests, vm.userId]);
  const receivedGroupsByOwnerId = useMemo(() => {
    const byUserId = new globalThis.Map<string, OneLocationGrantLaneGroup>();
    for (const group of groupGrantsByCounterpart(
      vm.receivedGrants.filter((grant) => grant.status === "active"),
      "recipient",
    )) {
      byUserId.set(group.counterpartUserId, group);
    }
    return byUserId;
  }, [vm.receivedGrants]);
  const resolveRequesterLabel = vm.requesterLabel;
  const resolveGrantOwnerLabel = vm.grantOwnerLabel;
  const { filtered, synthesizedUserIds } = useMemo(() => {
    const visible = vm.visibleRecipients.filter(
      (recipient) => !vm.userId || recipient.userId !== vm.userId,
    );
    const synthesized = new Set<string>();
    if (
      hasSearch ||
      (incomingRequestByRequesterId.size === 0 && receivedGroupsByOwnerId.size === 0)
    ) {
      return { filtered: visible, synthesizedUserIds: synthesized };
    }
    const existingIds = new Set(visible.map((recipient) => recipient.userId));
    const recipientsById = new globalThis.Map(
      vm.recipients.map((recipient) => [recipient.userId, recipient] as const),
    );
    const missingPeople: OneLocationRecipient[] = [];
    for (const [requesterUserId, request] of incomingRequestByRequesterId.entries()) {
      if (existingIds.has(requesterUserId)) continue;
      existingIds.add(requesterUserId);
      const known = recipientsById.get(requesterUserId);
      if (known) {
        missingPeople.push(known);
      } else {
        synthesized.add(requesterUserId);
        missingPeople.push({
          userId: requesterUserId,
          displayName: resolveRequesterLabel?.(request) ?? request.requesterDisplayName ?? "One member",
          photoUrl: request.requesterPhotoUrl ?? null,
          phoneVerified: false,
          keyAlgorithm: "",
          canReceiveLocation: false,
        });
      }
    }
    for (const [ownerUserId, group] of receivedGroupsByOwnerId.entries()) {
      if (!ownerUserId || (vm.userId && ownerUserId === vm.userId) || existingIds.has(ownerUserId)) {
        continue;
      }
      existingIds.add(ownerUserId);
      const known = recipientsById.get(ownerUserId);
      if (known) {
        missingPeople.push(known);
      } else {
        synthesized.add(ownerUserId);
        missingPeople.push({
          userId: ownerUserId,
          displayName:
            resolveGrantOwnerLabel?.(group.primaryGrant) ??
            group.primaryGrant.ownerDisplayName ??
            "One member",
          photoUrl: group.primaryGrant.ownerPhotoUrl ?? null,
          phoneVerified: false,
          keyAlgorithm: "",
          canReceiveLocation: false,
        });
      }
    }
    return {
      filtered: missingPeople.length ? [...missingPeople, ...visible] : visible,
      synthesizedUserIds: synthesized,
    };
  }, [
    hasSearch,
    incomingRequestByRequesterId,
    receivedGroupsByOwnerId,
    resolveGrantOwnerLabel,
    resolveRequesterLabel,
    vm.recipients,
    vm.userId,
    vm.visibleRecipients,
  ]);
  const [nativePage, setNativePage] = useState(0);
  useEffect(() => setNativePage(0), [vm.recipientSearch]);
  const currentNativePage = Math.min(nativePage, Math.max(0, Math.ceil(filtered.length / 24) - 1));
  const nativeRecipients = filtered.slice(currentNativePage * 24, (currentNativePage + 1) * 24);
  const [selectedPersonId, setSelectedPersonId] = useState<string | null>(null);
  const [invitationsOpen, setInvitationsOpen] = useState(false);
  const [pendingStopPerson, setPendingStopPerson] = useState<{
    grantId: string;
    name: string;
    isSms: boolean;
    expiresAt: string | null;
    durationMode: string | null;
  } | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setPendingStopPerson(null);
  }, [vm.userId]);
  useBackLayer(
    ROUTES.ONE_LOCATION,
    pendingStopPerson ? 3 : 0,
    () => {
      if (pendingStopPerson) {
        if (vm.revokingGrantId !== pendingStopPerson.grantId) {
          setPendingStopPerson(null);
        }
        return true;
      }
      return false;
    },
  );

  const ownerGroupsByUserId = useMemo(() => {
    const byUserId = new globalThis.Map<string, OneLocationGrantLaneGroup>();
    for (const group of groupGrantsByCounterpart(
      vm.activeOwnerGrants.filter((grant) => grant.status === "active"),
      "owner",
    )) {
      byUserId.set(group.counterpartUserId, group);
    }
    return byUserId;
  }, [vm.activeOwnerGrants]);

  const pendingRequestByOwnerId = useMemo(() => {
    const byUserId = new globalThis.Map<string, OneLocationAccessRequest>();
    for (const request of vm.requestedByMe) {
      if (
        !isLocationRequestPending(request, vm.nowMs) ||
        request.extendsGrantId
      ) {
        continue;
      }
      if (!byUserId.has(request.ownerUserId)) {
        byUserId.set(request.ownerUserId, request);
      }
    }
    return byUserId;
  }, [vm.nowMs, vm.requestedByMe]);

  const selectedPerson = useMemo(() => {
    if (!selectedPersonId) return null;
    return (
      vm.recipients.find(
        (recipient) => recipient.userId === selectedPersonId,
      ) ??
      filtered.find((recipient) => recipient.userId === selectedPersonId) ??
      null
    );
  }, [filtered, selectedPersonId, vm.recipients]);

  const isPeopleLocationPaused = Boolean(vm.locationPaused || vm.locationPausedUntil);
  const selectedPersonName = selectedPerson
    ? vm.recipientLabel(selectedPerson)
    : "";
  const selectedPersonStatus = selectedPerson
    ? peopleDirectoryStatus({
        outgoingGroup: ownerGroupsByUserId.get(selectedPerson.userId) ?? null,
        incomingGroup:
          receivedGroupsByOwnerId.get(selectedPerson.userId) ?? null,
        incomingRequest:
          incomingRequestByRequesterId.get(selectedPerson.userId) ?? null,
        pendingRequest:
          pendingRequestByOwnerId.get(selectedPerson.userId) ?? null,
        countdownLabel: vm.expiresCountdownLabel,
        locationPaused: isPeopleLocationPaused,
      })
    : null;
  const selectedIncomingRequest = selectedPerson
    ? (incomingRequestByRequesterId.get(selectedPerson.userId) ?? null)
    : null;
  const selectedPendingRequest = selectedPerson
    ? (pendingRequestByOwnerId.get(selectedPerson.userId) ?? null)
    : null;

  useEffect(() => {
    if (!focusedInviteId) return;
    if (
      vm.incomingCircleMemberInvitesLoading ||
      !vm.incomingCircleMemberInviteFocusResolved
    ) {
      return;
    }
    setInvitationsOpen(true);
  }, [
    focusedInviteId,
    vm.incomingCircleMemberInviteFocusResolved,
    vm.incomingCircleMemberInvitesLoading,
  ]);

  const onLoadMoreRecipients = vm.onLoadMoreRecipients;
  useEffect(() => {
    if (
      nativePeople ||
      !vm.recipientPageHasMore ||
      vm.recipientPageLoading ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const node = loadMoreSentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void onLoadMoreRecipients();
        }
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [nativePeople, onLoadMoreRecipients, vm.recipientPageHasMore, vm.recipientPageLoading]);

  const addPeopleEmptyAction = hasSearch ? (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button
        type="button"
        variant="secondary"
        size="standard"
        onClick={() => vm.setRecipientSearch("")}
        data-testid="one-location-people-clear-search"
        className="h-11 min-h-11 rounded-full px-5"
      >
        Clear search
      </Button>
      <Button asChild size="standard" className="h-11 min-h-11 rounded-full px-5">
        <Link
          href={peopleConnectRecoveryHref(vm.recipientSearch)}
          data-testid="one-location-people-find-or-invite"
        >
          Find or invite someone
        </Link>
      </Button>
      <Button
        type="button"
        variant="secondary"
        size="standard"
        onClick={onInvite}
        data-testid="one-location-people-empty-invite"
        className="h-11 min-h-11 rounded-full px-5"
      >
        Create invite link
      </Button>
    </div>
  ) : (
    <Button
      type="button"
      size="standard"
      onClick={onAddConnections}
      data-voice-control-id="one-location-add-connections"
      className="h-11 min-h-11 rounded-full px-6"
    >
      Find or invite someone
    </Button>
  );
  const separatedPeopleActions = (
    <div
      className="flex flex-wrap items-center justify-center gap-2 pt-2"
      data-testid="one-location-people-secondary-actions"
    >
      <Button
        type="button"
        variant="secondary"
        size="compact"
        disabled={vm.busy === "contactSync"}
        aria-busy={vm.busy === "contactSync" || undefined}
        data-voice-control-id="one-location-find-contacts"
        onClick={() => vm.onSyncContacts()}
        className="min-h-11 rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-4 text-[color:var(--app-label)] hover:bg-[color:var(--app-neutral-fill)]"
      >
        <ContactsBookIcon aria-hidden="true" className="mr-1.5 size-4 shrink-0" />
        {vm.busy === "contactSync"
          ? "Syncing contacts"
          : vm.contactSyncSummary
            ? "Sync contacts again"
            : "Sync contacts"}
      </Button>
      {vm.contactSyncSummary && vm.onViewContactSyncResults ? (
        <Button
          type="button"
          variant="secondary"
          size="compact"
          onClick={() => vm.onViewContactSyncResults?.()}
          className="min-h-11 rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-4 text-[color:var(--app-label)] hover:bg-[color:var(--app-neutral-fill)]"
        >
          View contact sync results
        </Button>
      ) : null}
      <Button
        type="button"
        variant="secondary"
        size="compact"
        data-voice-control-id="one-location-add-connections"
        onClick={() => onAddConnections()}
        className="min-h-11 rounded-full border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-4 text-[color:var(--app-label)] hover:bg-[color:var(--app-neutral-fill)]"
      >
        <ManageConnectionsIcon aria-hidden="true" className="mr-1.5 size-5 shrink-0" />
        Manage connections
      </Button>
    </div>
  );

  const nativeSections: NativeWorkspaceSurfaceSection[] = [
    ...(!hasSearch ? [{ key: "circles", rows: [
      { key: "circles", label: "Circles", symbol: "person.2.circle", detail: personalCircleCountLabel(personalCircleSummary(vm.circles)), run: onOpenCircleManager },
      ...(vm.incomingCircleMemberInvites.length ? [{ key: "invitations", label: "Circle invitations", detail: String(vm.incomingCircleMemberInvites.length), run: () => setInvitationsOpen(true) }] : []),
    ] }] : []),
    { key: "people", title: "People", layout: "cards", rows: filtered.length ? nativeRecipients.map(person => {
      const incomingRequest = incomingRequestByRequesterId.get(person.userId) ?? null;
      const status = peopleDirectoryStatus({ outgoingGroup: ownerGroupsByUserId.get(person.userId) ?? null, incomingGroup: receivedGroupsByOwnerId.get(person.userId) ?? null,
        incomingRequest, pendingRequest: pendingRequestByOwnerId.get(person.userId) ?? null, countdownLabel: vm.expiresCountdownLabel, locationPaused: isPeopleLocationPaused });
      const pending = pendingRequestByOwnerId.get(person.userId) ?? null;
      const ready = vm.isRecipientShareReady(person);
      const canReview = Boolean(incomingRequest && onOpenNeedsReview);
      const personIdentityHint = recipientRowIdentityHint(person, false);
      const nativeDetail = [
        personIdentityHint,
        status.label ?? (!ready ? UNREADY_RECIPIENT_STATUS_COPY : null),
      ]
        .filter(Boolean)
        .join(" · ") || undefined;
      const command = (key: string, label: string, run: () => unknown, destructive = false) => ({ key: `menu:${key}:${person.userId}`, label, run, placement: "menu" as const, tone: destructive ? "danger" as const : "ghost" as const });
      const reviewMenu = canReview && onOpenNeedsReview ? [command("review", "Review request", onOpenNeedsReview)] : [];
      const menu = status.kind === "both" ? [...reviewMenu, command("view", "View their location", onOpenSharedWithMe), command("manage", "Manage my sharing", onOpenActiveShares)] :
        status.kind === "outgoing" ? [...reviewMenu, command("manage", "Manage my sharing", onOpenActiveShares), ...(!pending ? [command("ask", "Ask for location", () => onStartAsk(person.userId))] : [])] :
        status.kind === "incoming" ? [...reviewMenu, command("view", "View their location", onOpenSharedWithMe), ...(!canReview && ready ? [command("share", "Share my location", () => onStartShare(person.userId))] : [])] :
        status.kind === "incoming-request" ? [...reviewMenu, ...(pending ? [{ ...command("cancel", "Cancel request", () => vm.onWithdrawRequest(pending.id), true), enabled: vm.withdrawingRequestId !== pending.id, pending: vm.withdrawingRequestId === pending.id }] : [command("ask", "Ask for location", () => onStartAsk(person.userId))])] :
        status.kind === "pending" && pending ? [{ ...command("cancel", "Cancel request", () => vm.onWithdrawRequest(pending.id), true), enabled: vm.withdrawingRequestId !== pending.id, pending: vm.withdrawingRequestId === pending.id }, ...(ready ? [command("share", "Share my location", () => onStartShare(person.userId))] : [])] :
        ready ? [command("share", "Share my location", () => onStartShare(person.userId)), command("ask", "Ask for location", () => onStartAsk(person.userId))] :
        [command("ask", "Ask for location", () => onStartAsk(person.userId)), command("connection", "Manage connection", onAddConnections)];
      return { key: person.userId, label: vm.recipientLabel(person), detail: nativeDetail, menuOnTap: true,
        person: { name: vm.recipientLabel(person), photoUrl: person.photoUrl, verified: Boolean(person.isRia), active: status.active },
        run: () => setSelectedPersonId(person.userId),
        inlineActions: [
          ...(canReview && onOpenNeedsReview
            ? [{ key: `review:${person.userId}`, label: "Review", tone: "ghost" as const, run: onOpenNeedsReview }]
            : ready ? [{ key: `share:${person.userId}`, label: "Share", tone: "ghost" as const, run: () => onStartShare(person.userId) }] : []),
          { key: `ask:${person.userId}`, label: "Ask", tone: "ghost" as const, run: () => onStartAsk(person.userId) },
          ...menu,
        ] };
    }) : [{ key: "empty", label: hasSearch ? "No matching people" : "No people yet" }] },
    { key: "people-actions", rows: [
      ...(currentNativePage > 0 ? [{ key: "previous-page", label: "Previous people", run: () => setNativePage(currentNativePage - 1) }] : []),
      ...((currentNativePage + 1) * 24 < filtered.length ? [{ key: "next-page", label: "Next people", run: () => setNativePage(currentNativePage + 1) }] : []),
      ...(!filtered.length ? [{ key: "find-people", label: "Find or invite someone", run: () => hasSearch ? requestInternalAppNavigation({ href: peopleConnectRecoveryHref(vm.recipientSearch), replace: false, scroll: false, source: "tap", transitionMode: "full" }) : onAddConnections(), web: true }] : []),
      ...(vm.recipientPageHasMore ? [{ key: "more", label: vm.recipientPageLoading ? "Loading more" : "Load more people", pending: vm.recipientPageLoading, enabled: !vm.recipientPageLoading, run: vm.onLoadMoreRecipients }] : []),
      { key: "sync", label: vm.contactSyncSummary ? "Sync contacts again" : "Sync contacts", pending: vm.busy === "contactSync", enabled: vm.busy !== "contactSync", run: vm.onSyncContacts, web: true },
      ...(vm.contactSyncSummary && vm.onViewContactSyncResults ? [{ key: "sync-results", label: "View contact sync results", run: vm.onViewContactSyncResults, web: true }] : []),
      { key: "invite", label: "Invite to One", run: onInvite },
      { key: "connections", label: "Manage connections", run: onAddConnections, web: true },
    ] },
  ];
  const ownerDisplayKey = vm.ownerDisplayName?.trim().toLowerCase() ?? "";
  const peopleDisplayNameCounts = useMemo(() => {
    const counts = new globalThis.Map<string, number>();
    for (const person of filtered) {
      const key = vm.recipientLabel(person).trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [filtered, vm]);
  return (
    <NativeLocationLayer tab="people" title="Location" sections={nativeSections} search={{ query: vm.recipientSearch, label: "Search people", change: vm.setRecipientSearch }} >
    <div className="min-w-0 w-full pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)] pt-4" data-testid="one-location-people-hub">
      {/* Full-bleed body: same measure as the hub root (Now | People | Links
          tabs), so it is never a narrower shrinked column on desktop. */}
      <div className="w-full space-y-4 sm:space-y-5">
        {vm.locationPausedUntil ? (
          <LocationUpdatesPausedBanner
            pausedUntil={vm.locationPausedUntil}
            busy={vm.accountSettingsBusy}
            onResume={vm.onResumeLocationUpdates}
            testId="one-location-people-paused-banner"
          />
        ) : null}
        {!hasSearch ? (
          <CircleSummaryGroup
            circles={vm.circles}
            invitationCount={vm.incomingCircleMemberInvites.length}
            onOpenCircles={onOpenCircleManager}
            onOpenInvitations={() => setInvitationsOpen(true)}
          />
        ) : null}

        <section
          aria-labelledby="one-location-people-heading"
          className="space-y-2"
          data-testid="one-location-people-connections"
        >
          <SectionLabel
            as="h2"
            compact
            id="one-location-people-heading"
            className="sr-only"
          >
            People
          </SectionLabel>

          <div className="flex items-center gap-2">
            <div
              className={cn(
                "min-w-0 flex-1 [&_input]:h-[46px] [&_input]:rounded-[14px] [&_input]:border-0 [&_input]:bg-[color:var(--app-primary-surface)] [&_input]:pl-[36px] [&_input]:pr-[18px] sm:[&_input]:pl-[42px] dark:[&_input]:bg-[color:var(--app-secondary-surface)]",
                "[&_svg]:left-2 [&_svg]:text-[color:var(--app-tertiary-label)] sm:[&_svg]:left-3.5",
              )}
              data-testid="one-location-people-search"
            >
              <PersonSearchInput
                value={vm.recipientSearch}
                onChange={vm.setRecipientSearch}
                placeholder="Search people"
              />
            </div>
          </div>

          {filtered.length ? (
            <div
              className={cn(
                filtered.length ? "space-y-2" : LOCATION_GROUP_SURFACE,
              )}
              data-testid="one-location-people-list"
              aria-busy={vm.recipientPageLoading || undefined}
            >
              {filtered.map((recipient, index) => {
                const name = vm.recipientLabel(recipient);
                const nameKey = name.trim().toLowerCase();
                const needsDisambiguator =
                  (peopleDisplayNameCounts.get(nameKey) ?? 0) >= 2 ||
                  (Boolean(ownerDisplayKey) && nameKey === ownerDisplayKey);
                const shareReady = vm.isRecipientShareReady(recipient);
                const identityHint = recipientRowIdentityHint(
                  recipient,
                  needsDisambiguator,
                );
                const outgoingGroup =
                  ownerGroupsByUserId.get(recipient.userId) ?? null;
                const incomingRequest =
                  incomingRequestByRequesterId.get(recipient.userId) ?? null;
                const status = peopleDirectoryStatus({
                  outgoingGroup,
                  incomingGroup:
                    receivedGroupsByOwnerId.get(recipient.userId) ?? null,
                  incomingRequest,
                  pendingRequest:
                    pendingRequestByOwnerId.get(recipient.userId) ?? null,
                  countdownLabel: vm.expiresCountdownLabel,
                  locationPaused: isPeopleLocationPaused,
                });
                const outgoingEndsAtMs =
                  outgoingGroup &&
                  outgoingGroup.grants.length === 1 &&
                  outgoingGroup.primaryGrant.durationMode !== "until_stopped"
                    ? parseTimestamp(outgoingGroup.primaryGrant.expiresAt)
                    : null;
                const statusWithEnd =
                  status.label && outgoingEndsAtMs !== null
                    ? incomingRequest && status.label.includes(" · Asked for ")
                      ? status.label.replace(
                          " · Asked for ",
                          ` · Ends ${formatShareEndsAt(outgoingEndsAtMs, vm.nowMs)} · Asked for `,
                        )
                      : `${status.label} · Ends ${formatShareEndsAt(outgoingEndsAtMs, vm.nowMs)}`
                    : status.label;
                const effectiveStatus =
                  statusWithEnd ??
                  (!shareReady ? UNREADY_RECIPIENT_STATUS_COPY : null);
                const composedSubtitle =
                  [identityHint, effectiveStatus].filter(Boolean).join(" · ") ||
                  null;
                const isActivelySharing =
                  Boolean(outgoingGroup) &&
                  (status.kind === "outgoing" || status.kind === "both");
                const canReviewIncoming = Boolean(
                  incomingRequest && onOpenNeedsReview,
                );
                const singleOutgoingGrant =
                  outgoingGroup && outgoingGroup.grants.length === 1
                    ? outgoingGroup.primaryGrant
                    : null;
                return (
                  <PersonRow userId={recipient.userId}
                    key={recipient.userId}
                    name={name}
                    photoUrl={recipient.photoUrl}
                    verified={Boolean(recipient.isRia)}
                    subtitle={composedSubtitle}
                    active={status.active}
                    first={index === 0}
                    onOpen={() => setSelectedPersonId(recipient.userId)}
                    onAsk={
                      !(isActivelySharing && canReviewIncoming)
                        ? () => onStartAsk(recipient.userId)
                        : undefined
                    }
                    onReview={
                      canReviewIncoming && onOpenNeedsReview
                        ? onOpenNeedsReview
                        : undefined
                    }
                    onShare={
                      !isActivelySharing && !canReviewIncoming && shareReady
                        ? () => onStartShare(recipient.userId)
                        : undefined
                    }
                    onStop={
                      isActivelySharing
                        ? () =>
                            singleOutgoingGrant
                              ? setPendingStopPerson({
                                  grantId: singleOutgoingGrant.id,
                                  name,
                                  isSms:
                                    singleOutgoingGrant.shareKind === "sos" ||
                                    singleOutgoingGrant.shareKind === "emergency_override",
                                  expiresAt: singleOutgoingGrant.expiresAt ?? null,
                                  durationMode: singleOutgoingGrant.durationMode ?? null,
                                })
                              : onOpenActiveShares()
                        : undefined
                    }
                    stopBusy={
                      Boolean(singleOutgoingGrant) &&
                      vm.revokingGrantId === singleOutgoingGrant?.id
                    }
                    stopLabel={singleOutgoingGrant ? "Stop" : "Manage"}
                    shareReady={shareReady}
                  />
                );
              })}
              {vm.recipientPageHasMore ? (
                <div data-location-type-role="helper"
                  ref={loadMoreSentinelRef}
                  role="status"
                  data-testid="one-location-people-load-more-sentinel"
                  className="border-t border-[color:var(--app-separator)] px-4 py-3 text-center text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]"
                >
                  {vm.recipientPageLoading ? "Loading more" : ""}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="[&>[data-ui-role=grouped-card]]:rounded-[var(--app-radius-md)] [&>[data-ui-role=grouped-card]]:!bg-[color:var(--app-primary-surface)] [&>[data-ui-role=grouped-card]]:shadow-[var(--app-card-shadow-standard)] dark:[&>[data-ui-role=grouped-card]]:shadow-none">
              <EmptyState
                title={
                  hasSearch
                    ? `No match for “${vm.recipientSearch.trim()}”`
                    : "No people yet"
                }
                description={
                  hasSearch
                    ? "They may not be in your connections yet."
                    : "Find or invite someone to start sharing privately."
                }
                action={addPeopleEmptyAction}
              />
            </div>
          )}
          {!hasSearch ? separatedPeopleActions : null}
        </section>
      </div>

      <CircleInvitationsDialog
        open={invitationsOpen}
        invites={vm.incomingCircleMemberInvites}
        loading={vm.incomingCircleMemberInvitesLoading}
        focusedInviteId={focusedInviteId}
        focusedInviteResolutionReady={
          vm.incomingCircleMemberInviteFocusResolved
        }
        inviteBusy={vm.busy === "circleMemberInvite"}
        onOpenChange={setInvitationsOpen}
        onAcceptInvite={vm.onAcceptNamedCircleMemberInvite}
        onDeclineInvite={vm.onDeclineNamedCircleMemberInvite}
        onDismissFocusedInvite={onDismissFocusedInvite}
      />

      {selectedPerson && selectedPersonStatus ? (
        <PersonActionsDialog userId={selectedPerson.userId}
          open={Boolean(selectedPerson)}
          name={selectedPersonName}
          identityHint={recipientRowIdentityHint(selectedPerson, false)}
          photoUrl={selectedPerson.photoUrl}
          verified={Boolean(selectedPerson.isRia)}
          status={selectedPersonStatus}
          shareReady={vm.isRecipientShareReady(selectedPerson)}
          suppressReadinessNotice={Boolean(
            selectedIncomingRequest ||
              synthesizedUserIds.has(selectedPerson.userId),
          )}
          incomingRequest={selectedIncomingRequest}
          pendingRequest={selectedPendingRequest}
          withdrawingRequestId={vm.withdrawingRequestId}
          onOpenChange={(open) => {
            if (!open) setSelectedPersonId(null);
          }}
          onShare={() => {
            setSelectedPersonId(null);
            onStartShare(selectedPerson.userId);
          }}
          onAsk={() => {
            setSelectedPersonId(null);
            onStartAsk(selectedPerson.userId);
          }}
          onReviewRequest={
            onOpenNeedsReview
              ? () => {
                  setSelectedPersonId(null);
                  onOpenNeedsReview();
                }
              : undefined
          }
          onManageSharing={() => {
            setSelectedPersonId(null);
            onOpenActiveShares();
          }}
          onViewLocation={() => {
            setSelectedPersonId(null);
            onOpenSharedWithMe();
          }}
          onManageConnection={() => {
            setSelectedPersonId(null);
            onAddConnections();
          }}
          onCancelRequest={() => {
            if (selectedPendingRequest) {
              void vm.onWithdrawRequest(selectedPendingRequest.id);
            }
          }}
        />
      ) : null}

      <AlertDialog
        open={Boolean(pendingStopPerson) && !nativePeople}
        onOpenChange={(open) => {
          if (!open && (!pendingStopPerson || vm.revokingGrantId !== pendingStopPerson.grantId)) {
            setPendingStopPerson(null);
          }
        }}
      >
        <StopAllDialogContent size="sm" data-location-type-scale="connect">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingStopPerson?.isSms
                ? `Stop Save My Soul alert with ${pendingStopPerson.name}?`
                : pendingStopPerson
                  ? `Stop sharing with ${pendingStopPerson.name}?`
                  : "Stop sharing?"}
            </AlertDialogTitle>
            <AlertDialogDescription className="sr-only">
              Confirm stopping live location sharing.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={Boolean(pendingStopPerson && vm.revokingGrantId === pendingStopPerson.grantId)}
            >
              Keep sharing
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={Boolean(pendingStopPerson && vm.revokingGrantId === pendingStopPerson.grantId)}
              onClick={(event) => {
                event.preventDefault();
                if (!pendingStopPerson) return;
                const targetGrantId = pendingStopPerson.grantId;
                setPendingStopPerson(null);
                vm.onStopGrant(targetGrantId);
              }}
            >
              {pendingStopPerson && vm.revokingGrantId === pendingStopPerson.grantId
                ? "Stopping"
                : pendingStopPerson?.isSms
                  ? "Stop SMS"
                  : "Stop sharing"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </StopAllDialogContent>
      </AlertDialog>
    </div>
    </NativeLocationLayer>
  );
}

/* =================================================================== */
/* LINKS HUB                                                            */
/* =================================================================== */

const PUBLIC_LINK_DURATION_OPTIONS = [
  { value: "0.25", label: "15 min" },
  { value: "1", label: "1 hour" },
  { value: "2", label: "2 hours" },
] as const;

function publicLinkStatusLabel(label?: string | null): string {
  if (!label) return "Active";
  return label.replace(/^Stops in\b/i, "Expires in");
}

function publicLinkPreCreateEndSummary(
  durationHours: string,
  nowMs: number,
): string {
  const option = PUBLIC_LINK_DURATION_OPTIONS.find(
    (entry) => entry.value === durationHours,
  );
  const hours = Number(durationHours);
  if (!Number.isFinite(hours) || hours <= 0) {
    return option?.label ?? "";
  }
  const durationLabel =
    option?.label ??
    (hours < 1 ? `${Math.round(hours * 60)} min` : hours === 1 ? "1 hour" : `${hours} hours`);
  const endsAtMs = nowMs + Math.round(hours * 60) * 60_000;
  const formattedEndsAt = formatShareEndsAt(endsAtMs).replace(/\b(am|pm)\b/gi, (m) => m.toUpperCase());
  return `${durationLabel}, ends ${formattedEndsAt}`;
}

function publicLinkExpirySummary(
  invite: OneLocationPublicInvite | null,
  countdownLabel: (value?: string | null) => string,
  fallbackDurationHours?: string,
  nowMs?: number,
): string {
  if (!invite) {
    if (fallbackDurationHours && typeof nowMs === "number") {
      const hours = Number(fallbackDurationHours);
      if (Number.isFinite(hours) && hours > 0) {
        const endsAtIso = new Date(
          nowMs + Math.round(hours * 60) * 60_000,
        ).toISOString();
        const relative = publicLinkStatusLabel(countdownLabel(endsAtIso));
        const endsAtMs = parseTimestamp(endsAtIso);
        if (endsAtMs !== null) {
          return `${relative}, at ${formatShareEndsAt(endsAtMs)}.`;
        }
      }
    }
    return "Active";
  }
  const relative = publicLinkStatusLabel(countdownLabel(invite.expiresAt));
  const endsAtMs = parseTimestamp(invite.expiresAt);
  if (endsAtMs === null) return `${relative}.`;
  return `${relative}, at ${formatShareEndsAt(endsAtMs)}.`;
}

function LinkIdentityMark({
  tone = "accent",
}: {
  tone?: "accent" | "success";
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]",
        tone === "success"
          ? "bg-[color:var(--app-success)]/12 text-[color:var(--app-success)] dark:bg-[color:var(--app-success)]/15"
          : "bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]",
      )}
    >
      {tone === "success" ? (
        <ShieldCheck className="h-[17px] w-[17px]" strokeWidth={2.1} />
      ) : (
        <Link2 className="h-6 w-6" strokeWidth={2.1} />
      )}
    </span>
  );
}

export function PublicLinkActionRows({
  onCopy,
  onShare,
  onRevoke,
  revokeBusy,
  showCopy = true,
}: {
  onCopy: () => boolean | Promise<boolean>;
  onShare: () => void;
  onRevoke: () => void;
  revokeBusy?: boolean;
  showCopy?: boolean;
}) {
  const [copyLabel, setCopyLabel] = useState("Copy link");
  const [copyBusy, setCopyBusy] = useState(false);
  const copyResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetRef.current) {
        clearTimeout(copyResetRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    if (copyBusy) return;
    setCopyBusy(true);
    try {
      const copied = await onCopy();
      if (!copied) return;
      setCopyLabel("Copied");
      if (copyResetRef.current) {
        clearTimeout(copyResetRef.current);
      }
      copyResetRef.current = setTimeout(() => {
        setCopyLabel("Copy link");
      }, 1600);
    } finally {
      setCopyBusy(false);
    }
  };

  return (
    <div
      className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-1"
      data-testid="public-link-actions"
    >
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
        <button
          type="button"
          onClick={onShare}
          data-location-type-role="compact-action"
          className={LOCATION_TEXT_CTA_CLASSNAME}
        >
          <Share2 inheritColor className="h-4 w-4 shrink-0 text-black dark:text-white" aria-hidden="true" />
          <span>Share</span>
        </button>
        {showCopy ? (
          <button
            type="button"
            onClick={handleCopy}
            disabled={copyBusy}
            aria-busy={copyBusy || undefined}
            data-location-type-role="compact-action"
            className={LOCATION_TEXT_CTA_CLASSNAME}
          >
            {copyBusy ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{copyBusy ? "Copying" : copyLabel}</span>
          </button>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onRevoke}
        disabled={revokeBusy}
        data-location-type-role="compact-action"
        className={cn(LOCATION_DESTRUCTIVE_TEXT_CTA_CLASSNAME, "ml-auto")}
      >
        {revokeBusy ? "Revoking" : "Revoke link"}
      </button>
    </div>
  );
}

function InlineLinkCopyBar({
  href,
  displayUrl,
  onCopy,
  testId,
}: {
  href: string;
  displayUrl: string;
  onCopy: () => boolean | Promise<boolean> | void;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const resetRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetRef.current) clearTimeout(resetRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (copyBusy) return;
    setCopyBusy(true);
    try {
      const result = await onCopy();
      if (result !== true) return;
      setCopied(true);
      if (resetRef.current) clearTimeout(resetRef.current);
      resetRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      return;
    } finally {
      setCopyBusy(false);
    }
  };

  return (
    <div className="px-4 pb-3">
      <div className={INLINE_LINK_COPY_BAR_CLASSNAME}>
        <a
          href={href}
          title={href}
          target="_blank"
          rel="noopener noreferrer"
          data-testid={testId}
          className="min-w-0 flex-1 break-words py-2 text-[13px] font-medium text-[color:var(--app-accent)] underline-offset-2 hover:underline"
        >
          {displayUrl}
        </a>
        <button
          type="button"
          onClick={() => void handleCopy()}
          disabled={copyBusy}
          aria-busy={copyBusy || undefined}
          data-location-type-role="compact-action"
          className={INLINE_LINK_COPY_BUTTON_CLASSNAME}
        >
          {copyBusy ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
          ) : copied ? (
            <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Copy className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{copyBusy ? "Copying" : copied ? "Copied" : "Copy link"}</span>
        </button>
      </div>
    </div>
  );
}

const LOCATION_TEXT_CTA_CLASSNAME =
  "ui-text-button-label inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-lg px-1 text-[14px] font-medium text-[color:var(--app-accent)] transition-opacity hover:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 disabled:opacity-60";

const LOCATION_DESTRUCTIVE_TEXT_CTA_CLASSNAME =
  "ui-text-button-label inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-lg px-1 text-[14px] font-medium text-[color:var(--app-destructive)] transition-opacity hover:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-60";

/** One active-link row: shared grouped row · URL + inline copy · unified actions. */
function ActiveInviteLinkCard({
  subtitle,
  inviteUrl,
  revokeBusy,
  onShare,
  onCopy,
  onRevoke,
}: {
  subtitle: string;
  inviteUrl?: string;
  revokeBusy: boolean;
  onShare: () => void;
  onCopy: () => boolean | Promise<boolean> | void;
  onRevoke: () => void;
}) {
  const hasVisibleUrl = Boolean(inviteUrl?.trim());
  return (
    <>
      <SettingsRow
        density="compact"
        leading={<LinkIdentityMark tone="success" />}
        title={<span data-location-type-role="row-title">One-time invite</span>}
        description={<span data-location-type-role="row-description">{subtitle}</span>}
      />
      {hasVisibleUrl && inviteUrl ? (
        <InlineLinkCopyBar
          href={inviteUrl}
          displayUrl={formatCircleInviteDisplayUrl(inviteUrl)}
          onCopy={onCopy}
          testId="one-location-links-invite-url"
        />
      ) : (
        <p
          data-testid="one-location-links-invite-unavailable"
          className="px-4 pb-3 text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]"
        >
          Link created on another device. Revoke it to create a new invite on this device.
        </p>
      )}
      <div className="w-full border-t border-[color:var(--app-separator)]">
        <div
          className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-1"
          data-testid="invite-link-card-actions"
        >
          {hasVisibleUrl ? (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <button
                type="button"
                onClick={onShare}
                data-location-type-role="compact-action"
                className={LOCATION_TEXT_CTA_CLASSNAME}
              >
                <Share2 inheritColor className="h-4 w-4 shrink-0 text-black dark:text-white" aria-hidden="true" />
                <span>Share</span>
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={onRevoke}
            disabled={revokeBusy}
            data-location-type-role="compact-action"
            className={cn(LOCATION_DESTRUCTIVE_TEXT_CTA_CLASSNAME, "ml-auto")}
          >
            {revokeBusy ? "Revoking" : "Revoke link"}
          </button>
        </div>
      </div>
    </>
  );
}

/**
 * The Links tab, which is now the whole of the live-location-link flow.
 *
 * Making one used to take three screens: this tab, with a "Create link" button
 * that created nothing and only navigated; a separate `?action=temp-link`
 * screen carrying a warning, one duration question and the button that
 * actually created; and then that same screen again, showing the result with a
 * "Done" that returned here -- where the link appeared a third time, as a row,
 * with only a Copy button. Two of those three screens existed to ask one
 * question and to acknowledge its answer.
 *
 * The question is now asked here, and the answer replaces it in place.
 *
 * One live link at a time. While one is active there is no create control at
 * all: not disabled, absent. A second link is not a thing the product wants to
 * be able to make -- both stay independently resolvable, revoking the one on
 * screen leaves the other watching, and the tab can only ever show the newest.
 * The way to a different link is to end this one, which is a button already on
 * the card. The server refuses the second as well (`create_public_invite`
 * hands back the live one), because a rule that lives only in a component is
 * defeated by a stale tab.
 */
function LinksHub({ vm, onInvite }: { vm: LocationHubViewModel; onInvite: () => void }) {
  const native = useNativeLocationEnabled();
  const temp = vm.latestActivePublicInvite;
  const invite = vm.latestActiveCircleInvite;
  const [pendingRevokePublic, setPendingRevokePublic] =
    useState<OneLocationPublicInvite | null>(null);
  const [pendingRevokeCircle, setPendingRevokeCircle] =
    useState<OneLocationCircleInvite | null>(null);
  useEffect(() => {
    setPendingRevokePublic(null);
    setPendingRevokeCircle(null);
  }, [vm.userId]);
  useBackLayer(
    ROUTES.ONE_LOCATION,
    Boolean(pendingRevokePublic) || Boolean(pendingRevokeCircle) ? 3 : 0,
    () => {
      if (pendingRevokePublic) {
        if (vm.busy !== "publicRevoke") setPendingRevokePublic(null);
        return true;
      }
      if (pendingRevokeCircle) {
        if (vm.busy !== "circleRevoke") setPendingRevokeCircle(null);
        return true;
      }
      return false;
    },
  );
  // Two separate questions, and both have to be asked.
  //
  //   is a link live?      `temp` -- the server's row
  //   can we hand it over? `vm.publicInviteUrl` -- the URL itself
  //
  // Neither implies the other. An invite minted before its token could be
  // re-derived from its row is live with no recoverable URL, so Copy would
  // hand over nothing. And for one round trip after creating, the URL is known
  // while the row is not: `onCreatePublicInvite` fires its refresh without
  // awaiting it. Keying the whole tab on `temp` alone put the create form back
  // on screen during that window, which reads as "nothing happened" and
  // invites a second press.
  const hasLiveLink = Boolean(temp) || Boolean(vm.publicInviteUrl);
  const hasShareableLink = Boolean(vm.publicInviteUrl);
  const linksNowMs = useCoarseClock(30_000, { enabled: !hasLiveLink || !temp });
  const preCreateEndSummary = publicLinkPreCreateEndSummary(
    vm.publicLinkDurationHours,
    linksNowMs,
  );

  const liveLinkExpiryText = publicLinkExpirySummary(
    temp,
    vm.expiresCountdownLabel,
    vm.publicLinkDurationHours,
    linksNowMs,
  );
  const liveLinkHeading = temp?.linkLabel?.trim()
    ? `${temp.linkLabel.trim()} · Active`
    : "Active link";
  const liveLinkAudienceNote = temp?.intendedAudience?.trim()
    ? `For ${temp.intendedAudience.trim()} · `
    : "";
  const nativeLinkRows: NativeWorkspaceSurfaceSection["rows"] = hasLiveLink ? [
    { key: "status", label: liveLinkHeading, symbol: "link.circle.fill", iconHex: "#34c759", detail: hasShareableLink ? `${liveLinkAudienceNote}${liveLinkExpiryText} Anyone with this link can see your live location until it ends.` : "People with this link can still see your location until it expires. Stop it to create a new link." },
    ...(hasShareableLink ? [{ key: "copy", label: "Copy link", run: vm.onCopyPublicInvite }, { key: "share", label: "Share link", run: vm.onSharePublicInvite, web: true }] : []),
    { key: "stop", label: "Stop link", destructive: true, enabled: Boolean(temp) && vm.busy !== "publicRevoke", pending: vm.busy === "publicRevoke", run: () => { if (temp) setPendingRevokePublic(temp); } },
  ] : [
    { key: "intro", label: "Public location link", symbol: "link.circle", detail: "Anyone with the link can see your live location until the link ends." },
    { key: "duration", label: "Duration", detail: preCreateEndSummary, choices: PUBLIC_LINK_DURATION_OPTIONS.map(option => ({ key: option.value, label: option.label, selected: vm.publicLinkDurationHours === option.value, run: () => vm.setPublicLinkDurationHours(option.value) })) },
    { key: "create", label: vm.busy === "publicInvite" ? "Creating link" : "Create link", prominent: true, pending: vm.busy === "publicInvite", enabled: vm.busy !== "publicInvite", run: vm.onCreatePublicInvite },
  ];
  const hasShareableCircleInvite = Boolean(vm.circleInviteUrl?.trim());
  const nativeSections: NativeWorkspaceSurfaceSection[] = [
    { key: "temporary-link", title: "Public location link", rows: [...nativeLinkRows, { key: "invite", label: "Invite", run: onInvite }] },
    ...(invite ? [{
      key: "circle-invite",
      title: "Connection invite",
      rows: [
        ...(hasShareableCircleInvite
          ? [{ key: "copy-circle", label: "Copy invite link", detail: `${formatExpiresAtLabel(invite.expiresAt, linksNowMs)} · Single use`, run: () => void vm.onCopyCircleInvite() }]
          : [{ key: "circle-status", label: "One-time invite active", detail: `${formatExpiresAtLabel(invite.expiresAt, linksNowMs)} · Created on another device. Revoke it to create a new invite here.` }]),
        { key: "revoke-circle", label: "Revoke link", destructive: true, enabled: vm.busy !== "circleRevoke", pending: vm.busy === "circleRevoke", run: () => setPendingRevokeCircle(invite) },
      ],
    }] : []),
  ];
  const linksNativeConfirmation = pendingRevokePublic
    ? {
        title: "Revoke public location link?",
        description: `Anyone holding this link will immediately lose access to your live location.${
          pendingRevokePublic.expiresAt
            ? ` Currently ${formatExpiresAtLabel(pendingRevokePublic.expiresAt, linksNowMs).replace(/^Expires/, "expires")}.`
            : ""
        }`,
        confirm: {
          key: "revoke-public-link",
          label: "Revoke link",
          destructive: true,
          enabled: vm.busy !== "publicRevoke",
          pending: vm.busy === "publicRevoke",
          run: () => {
            const target = pendingRevokePublic;
            setPendingRevokePublic(null);
            vm.onRevokePublicInvite(target);
          },
        },
        cancelLabel: "Keep link",
        cancel: () => {
          if (vm.busy !== "publicRevoke") setPendingRevokePublic(null);
        },
      }
    : pendingRevokeCircle
      ? {
          title: "Revoke connection invite?",
          description: `Anyone holding this invite link will no longer be able to connect with you using it.${
            pendingRevokeCircle.expiresAt
              ? ` Currently ${formatExpiresAtLabel(pendingRevokeCircle.expiresAt, linksNowMs).replace(/^Expires/, "expires")}.`
              : ""
          }`,
          confirm: {
            key: "revoke-circle-invite",
            label: "Revoke link",
            destructive: true,
            enabled: vm.busy !== "circleRevoke",
            pending: vm.busy === "circleRevoke",
            run: () => {
              const target = pendingRevokeCircle;
              setPendingRevokeCircle(null);
              vm.onRevokeCircleInvite(target);
            },
          },
          cancelLabel: "Keep link",
          cancel: () => {
            if (vm.busy !== "circleRevoke") setPendingRevokeCircle(null);
          },
        }
      : undefined;
  return (
    <NativeLocationLayer tab="links" title="Location" sections={nativeSections} confirmation={linksNativeConfirmation}>
    <div className="min-w-0 w-full space-y-3 overflow-x-clip pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)] pt-4">
      <LocationPermissionRecoveryCard
        blocked={vm.locationBlocked}
        busy={vm.locationAcquiring}
        onRetry={vm.onShowMyLocation}
        onOpenSettings={vm.onOpenLocationSettings}
        lastCheckedMessage={vm.lastLocationCheckedMessage}
      />
      <SettingsGroup
        title={hasLiveLink ? "Public location link" : undefined}
        separatorInset={!hasLiveLink}
        density="compact"
        shellClassName={LOCATION_GROUP_SHELL_CLASSNAME}
        contentClassName={hasLiveLink ? "divide-y-0 py-1" : undefined}
        className="[&>div:first-child]:mt-0"
        testId="one-location-links-temporary-link"
      >
        {hasLiveLink ? (
          hasShareableLink ? (
            <>
              <SettingsRow
                density="compact"
                leading={<LinkIdentityMark />}
                title={
                  <span data-location-type-role="row-title" className="inline-flex items-center gap-2">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-[color:var(--app-success)]" aria-hidden="true" />
                    <span>{liveLinkHeading}</span>
                  </span>
                }
                description={
                  <span data-location-type-role="row-description" className="block space-y-0.5">
                    <span className="block">
                      {liveLinkAudienceNote}
                      {liveLinkExpiryText}
                    </span>
                    <span className="block">
                      Anyone with this link can see your live location until it ends.
                    </span>
                  </span>
                }
              />
              {vm.publicInviteUrl ? (
                <InlineLinkCopyBar
                  href={vm.publicInviteUrl}
                  displayUrl={formatPublicInviteDisplayUrl(vm.publicInviteUrl)}
                  onCopy={vm.onCopyPublicInvite}
                  testId="one-location-links-live-url"
                />
              ) : null}
              <div className={PUBLIC_LINK_CONTROLS_CLASSNAME}>
                <PublicLinkActionRows
                  showCopy={!vm.publicInviteUrl}
                  onCopy={vm.onCopyPublicInvite}
                  onShare={vm.onSharePublicInvite}
                  onRevoke={() => {
                    if (temp) setPendingRevokePublic(temp);
                  }}
                  revokeBusy={vm.busy === "publicRevoke"}
                />
              </div>
            </>
          ) : (
            <>
              <SettingsRow
                density="compact"
                leading={<LinkIdentityMark />}
                title={<span data-location-type-role="row-title">Active link</span>}
                description={<span data-location-type-role="row-description">People who have this link can still see your location until it expires. Stop it to create a new link.</span>}
              />
              <div className="px-4 pb-2 pt-1">
                <button data-location-type-role="compact-action"
                  type="button"
                  onClick={() => {
                    if (temp) setPendingRevokePublic(temp);
                  }}
                  disabled={vm.busy === "publicRevoke"}
                  className="ui-text-button-label min-h-11 w-full text-left text-[color:var(--app-destructive)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-60"
                >
                  {vm.busy === "publicRevoke"
                    ? "Stopping"
                    : "Stop link"}
                </button>
              </div>
            </>
          )
        ) : (
          <>
            <SettingsRow
              density="compact"
              leading={<LinkIdentityMark />}
              title={<span data-location-type-role="row-title">Public location link</span>}
              description={<span data-location-type-role="row-description">Anyone with the link can see your live location until the link ends.</span>}
              className="after:hidden pt-2"
            />
            <div className={PUBLIC_LINK_CREATE_FORM_CLASSNAME}>
              <DurationSelector
                value={vm.publicLinkDurationHours}
                onChange={vm.setPublicLinkDurationHours}
                options={PUBLIC_LINK_DURATION_OPTIONS.map((option) => option)}
                label="Duration"
                hint={preCreateEndSummary}
                presentation="select"
                inline
                maxWidthClassName={PUBLIC_LINK_DURATION_GROUP_CLASSNAME}
                selectClassName={PUBLIC_LINK_SELECT_CLASSNAME}
              />
              <Button
                onClick={vm.onCreatePublicInvite}
                size="standard"
                isLoading={vm.busy === "publicInvite"}
                data-ui-primary=""
                data-voice-control-id="one-location-action-temp-link"
                className={PUBLIC_LINK_CREATE_BUTTON_CLASSNAME}
              >
                {vm.busy === "publicInvite"
                  ? "Creating link"
                  : "Create link"}
              </Button>
            </div>
          </>
        )}
      </SettingsGroup>

      {/* A Connection invite is a different object from a public location link:
          it connects one person on One without sharing your location. */}
      {invite ? (
        <SettingsGroup
          title="Connection invite"
          separatorInset={false}
          density="compact"
          shellClassName={LOCATION_GROUP_SHELL_CLASSNAME}
          contentClassName="divide-y-0"
          testId="one-location-links-invite-link"
        >
          <ActiveInviteLinkCard
            subtitle={`${formatExpiresAtLabel(invite.expiresAt, linksNowMs)} · Single use · Connects on One (no location shared)`}
            inviteUrl={vm.circleInviteUrl}
            revokeBusy={vm.busy === "circleRevoke"}
            onShare={vm.onShareCircleInvite}
            onCopy={vm.onCopyCircleInvite}
            onRevoke={() => setPendingRevokeCircle(invite)}
          />
        </SettingsGroup>
      ) : (
        <SettingsGroup
          title="Connection invite"
          separatorInset={false}
          density="compact"
          shellClassName={LOCATION_GROUP_SHELL_CLASSNAME}
          contentClassName="divide-y-0"
          testId="one-location-links-invite-section"
        >
          <SettingsRow
            density="compact"
            leading={<LinkIdentityMark tone="success" />}
            title={<span data-location-type-role="row-title">Invite someone to One</span>}
            description={<span data-location-type-role="row-description">Create a single-use link to connect. Does not share your location.</span>}
            trailing={
              <button
                type="button"
                onClick={onInvite}
                data-voice-control-id="one-location-action-invite"
                data-ui-action-size="action"
                data-location-type-role="compact-action"
                className={LOCATION_TEXT_CTA_CLASSNAME}
              >
                Invite
              </button>
            }
          />
        </SettingsGroup>
      )}
      <AlertDialog
        open={Boolean(pendingRevokePublic) && !native}
        onOpenChange={(open) => {
          if (!open && vm.busy !== "publicRevoke") {
            setPendingRevokePublic(null);
          }
        }}
      >
        <StopAllDialogContent size="sm" data-location-type-scale="connect">
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke public location link?</AlertDialogTitle>
            <AlertDialogDescription>
              Anyone holding this link will immediately lose access to your live location.
              {pendingRevokePublic?.expiresAt
                ? ` Currently ${formatExpiresAtLabel(pendingRevokePublic.expiresAt, linksNowMs).replace(/^Expires/, "expires")}.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={vm.busy === "publicRevoke"}>
              Keep link
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={vm.busy === "publicRevoke"}
              onClick={(event) => {
                event.preventDefault();
                if (!pendingRevokePublic) return;
                const target = pendingRevokePublic;
                setPendingRevokePublic(null);
                vm.onRevokePublicInvite(target);
              }}
            >
              {vm.busy === "publicRevoke" ? "Revoking" : "Revoke link"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </StopAllDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(pendingRevokeCircle) && !native}
        onOpenChange={(open) => {
          if (!open && vm.busy !== "circleRevoke") {
            setPendingRevokeCircle(null);
          }
        }}
      >
        <StopAllDialogContent size="sm" data-location-type-scale="connect">
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke connection invite?</AlertDialogTitle>
            <AlertDialogDescription>
              Anyone holding this invite link will no longer be able to connect with you using it.
              {pendingRevokeCircle?.expiresAt
                ? ` Currently ${formatExpiresAtLabel(pendingRevokeCircle.expiresAt, linksNowMs).replace(/^Expires/, "expires")}.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={vm.busy === "circleRevoke"}>
              Keep link
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={vm.busy === "circleRevoke"}
              onClick={(event) => {
                event.preventDefault();
                if (!pendingRevokeCircle) return;
                const target = pendingRevokeCircle;
                setPendingRevokeCircle(null);
                vm.onRevokeCircleInvite(target);
              }}
            >
              {vm.busy === "circleRevoke" ? "Revoking" : "Revoke link"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </StopAllDialogContent>
      </AlertDialog>
    </div>
    </NativeLocationLayer>
  );
}

/* =================================================================== */
/* SAVE MY SOUL FLOW (internal action identifier remains `sos`)          */
/* =================================================================== */

function SosFlow({
  vm,
  customMessage,
  onCustomMessageChange,
  onClose,
  onEditContacts,
}: {
  vm: LocationHubViewModel;
  customMessage: string;
  onCustomMessageChange: (value: string) => void;
  onClose: () => void;
  onEditContacts?: () => void;
}) {
  const native = useNativeLocationEnabled();
  const onResolveSosLocation = vm.onResolveSosLocation;
  const onRefreshSmsContacts = vm.onRefreshSmsContacts;
  const [lookupStartedForMount, setLookupStartedForMount] = useState(false);
  const [contactsPickerOpen, setContactsPickerOpen] = useState(false);
  const [contactsSearch, setContactsSearch] = useState("");
  useEffect(() => {
    onResolveSosLocation({ allowPermissionPrompt: false });
    void onRefreshSmsContacts();
    setLookupStartedForMount(true);
  }, [onRefreshSmsContacts, onResolveSosLocation]);

  const allConnections = vm.recipients.length
    ? vm.recipients
    : vm.smsContactCandidates;
  const selectedContactIds = useMemo(
    () => new Set(vm.smsContactUserIds),
    [vm.smsContactUserIds],
  );
  const filteredConnections = useMemo(
    () =>
      filterPeopleByQuery(allConnections, contactsSearch, vm.recipientLabel),
    [allConnections, contactsSearch, vm.recipientLabel],
  );
  const isContactReady =
    vm.isSosRecipientShareReady ?? vm.isRecipientShareReady;
  const MAX_SOS_EMERGENCY_CONTACTS = 9;
  const atContactLimit = selectedContactIds.size >= MAX_SOS_EMERGENCY_CONTACTS;

  return (
    <>
      {/*
        SOS is the surface where a blocked permission costs the most and was
        explained the least. The recovery card lived only on the hub, so
        someone who opened Save my Soul with location blocked got a toast that
        vanished, two console warnings, and a button that refuses to send —
        with nothing on screen saying why or what to do. The card belongs
        wherever location can fail, not only where it was first added.
      */}
      {vm.locationBlocked ? (
        <div className="mb-4">
          <LocationPermissionRecoveryCard
            blocked
            busy={vm.locationAcquiring || vm.sosBusy}
            onRetry={onResolveSosLocation}
            onOpenSettings={vm.onOpenLocationSettings}
            lastCheckedMessage={vm.lastLocationCheckedMessage}
          />
        </div>
      ) : null}
      <SosPanel
        recipients={vm.smsRecipients}
        contactCount={vm.smsContactCount}
        recipientsLoading={vm.smsContactsLoading}
        active={vm.sosActive}
        dispatchStatus={vm.sosDispatchStatus}
        busy={vm.sosBusy}
        customMessage={customMessage}
        onCustomMessageChange={onCustomMessageChange}
        locationBlocked={vm.locationBlocked}
        accountSharingOff={vm.accountSharingOff}
        deviceLocationPaused={vm.locationPaused}
        onSendWithoutLocation={vm.onTriggerSosWithoutLocation}
        sentRecipientNames={vm.sosSentRecipientNames}
        onTrigger={vm.onTriggerSos}
        onPrepareSend={vm.onPrepareSosSend}
        onStopSos={vm.onStopSos}
        stopBusy={vm.sosBusy}
        onClose={onClose}
        onEditContacts={() => {
          if (native && onEditContacts) {
            onEditContacts();
            return;
          }
          setContactsSearch("");
          setContactsPickerOpen(true);
        }}
        recipientLabel={vm.recipientLabel}
        isRecipientShareReady={
          vm.isSosRecipientShareReady ?? vm.isRecipientShareReady
        }
        emergency={lookupStartedForMount ? vm.sosEmergency : null}
        emergencyStatus={lookupStartedForMount ? vm.sosEmergencyStatus : "idle"}
        onResolveEmergencyNumber={onResolveSosLocation}
      />
      <Dialog
        modal
        open={contactsPickerOpen && !native}
        onOpenChange={setContactsPickerOpen}
      >
        <DialogContent
          className="sm:max-w-md"
          data-testid="sos-contacts-picker-dialog"
        >
          <DialogHeader>
            <DialogTitle>Add emergency contacts</DialogTitle>
            <DialogDescription>
              Choose connections to alert during a Save My Soul emergency.
            </DialogDescription>
          </DialogHeader>
          {allConnections.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2.5">
                <div className="min-w-0 flex-1">
                  <PersonSearchInput
                    value={contactsSearch}
                    onChange={setContactsSearch}
                    placeholder="Search people"
                  />
                </div>
                <span
                  data-testid="sos-contacts-limit-counter"
                  className="shrink-0 rounded-full bg-[color:var(--app-secondary-surface)] px-2.5 py-1 text-[12px] font-semibold tabular-nums text-[color:var(--app-secondary-label)]"
                >
                  {selectedContactIds.size}/{MAX_SOS_EMERGENCY_CONTACTS}
                </span>
              </div>
              {atContactLimit ? (
                <p
                  role="status"
                  className="px-1 text-[12px] font-medium text-[color:var(--app-secondary-label)]"
                >
                  You can add up to 9 emergency contacts.
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="max-h-[55vh] overflow-y-auto">
            {filteredConnections.length > 0 ? (
              <ContactGroup>
                {filteredConnections.map((recipient) => (
                  <ContactRow
                    key={recipient.userId}
                    userId={recipient.userId}
                    label={vm.recipientLabel(recipient)}
                    photoUrl={recipient.photoUrl}
                    verified={Boolean(recipient.isRia)}
                    subtitle={null}
                    fromContacts={recipient.connectedFromContacts}
                    selected={selectedContactIds.has(recipient.userId)}
                    ready={isContactReady(recipient)}
                    addDisabled={atContactLimit}
                    busy={vm.busy === `sms-contact:${recipient.userId}`}
                    onAdd={() => vm.onAddSmsContact(recipient.userId)}
                    onRemove={() => void vm.onRemoveSmsContact(recipient.userId)}
                  />
                ))}
              </ContactGroup>
            ) : contactsSearch.trim() ? (
              <p className="py-6 text-center text-[13px] text-[color:var(--app-secondary-label)]">
                No matching connections.
              </p>
            ) : (
              <div className="flex flex-col items-center gap-3 py-6 text-center">
                <p className="text-[13px] text-[color:var(--app-secondary-label)]">
                  No connections yet.
                </p>
                <Button asChild size="standard">
                  <Link href={ROUTES.CONNECT}>Find or invite people</Link>
                </Button>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              size="standard"
              onClick={() => setContactsPickerOpen(false)}
            >
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* =================================================================== */
/* SHARE FLOW                                                           */
/* =================================================================== */

/**
 * Sharing has exactly one precision: the point the device gives us.
 *
 * This flow used to offer "Approximate area" beside "Precise live location",
 * echo the choice back on the review step, and then discard it —
 * `onConfirmShare` takes no arguments, the state never left this component,
 * and `handleShare` published the raw captured point either way. There is no
 * coarsening anywhere in the client, so "Approximate area" shared exact
 * coordinates. A privacy control that does nothing is worse than no control:
 * it is relied upon.
 *
 * The control is gone rather than repaired because the real implementation
 * already exists in PR #4767 — grid-snapped areas with a radius, an update
 * interval, and a recipient-visible `location_mode` on the grant so the other
 * side can render an area instead of a confident, wrong pin. Coarsening here
 * without that column would only move the deception to the recipient. Restore
 * this when that lands.
 */
function ShareFlow({
  vm,
  step,
  setStep,
  onClose,
  onOpenCircle,
  onAskPerson,
  onManageConnections,
}: {
  vm: LocationHubViewModel;
  step: "person" | "details";
  setStep: (s: "person" | "details") => void;
  onClose: () => void;
  onOpenCircle?: (circleId: string) => void;
  onAskPerson?: (recipientId: string) => void;
  onManageConnections?: () => void;
}) {
  // Ticks the "access ends" line so a screen left open for a while does not
  // quote a time that has already slipped past.
  //
  // Scoped to the details step and resynced on entry via useCoarseClock so
  // somebody who spent ten minutes picking people arrives with a fresh "now".
  const nowMs = useCoarseClock(30_000, { enabled: step === "details" });

  const setShareReviewOpen = vm.setShareReviewOpen;
  const backToPeople = useCallback(() => {
    // Leaving the confirm step means the person is no longer looking at what
    // they would be agreeing to, so the review flag must not stay latched.
    setShareReviewOpen(false);
    setStep("person");
  }, [setShareReviewOpen, setStep]);
  useBackLayer(ROUTES.ONE_LOCATION, step === "details" ? 2 : 0, () => { backToPeople(); return true; }, { action: "share" });

  // The consent read-back is now part of the confirm step rather than a screen
  // of its own, so entering that step is what "the review was shown" means.
  // Fired once per entry: the callback identity changes with the duration, and
  // re-announcing on every duration tweak would be a different claim.
  const onEnterShareConfirm = vm.onEnterShareConfirm;
  const announcedStepRef = useRef<string | null>(null);
  useEffect(() => {
    if (step !== "details") {
      announcedStepRef.current = null;
      return;
    }
    if (announcedStepRef.current === "details") return;
    announcedStepRef.current = "details";
    onEnterShareConfirm();
  }, [onEnterShareConfirm, step]);

  const filtered = useMemo(
    () =>
      vm.visibleShareRecipients.filter(
        (recipient) => !vm.userId || recipient.userId !== vm.userId,
      ),
    [vm.userId, vm.visibleShareRecipients],
  );
  const ownerDisplayKey = vm.ownerDisplayName?.trim().toLowerCase() ?? "";
  const displayNameCounts = useMemo(() => {
    const counts = new globalThis.Map<string, number>();
    for (const recipient of filtered) {
      const key = vm.recipientLabel(recipient).trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [filtered, vm]);
  const selectedCircleByRecipientId = new globalThis.Map<
    string,
    CircleRecipientSelection
  >();
  for (const selection of vm.selectedShareCircleSelections) {
    for (const target of selection.ready) {
      if (!selectedCircleByRecipientId.has(target.recipient.userId)) {
        selectedCircleByRecipientId.set(target.recipient.userId, selection);
      }
    }
  }
  /**
   * Who can already see you, by recipient — the same `activeOwnerGrants` the
   * Active shares screen lists, read here for the first time.
   *
   * This list used to render every trusted person as an identical row with an
   * identical Select control, so a screen you reached straight after sharing
   * with three people looked exactly like one where you had shared with
   * nobody. Two things went wrong with that. The obvious one is that there was
   * no way to tell, and no way at all on a long list. The one that costs
   * something is underneath: starting a second share would revoke the live
   * grant and restart its timer. These rows stay visible with their remaining
   * time, but cannot be selected again; changing a live share belongs in
   * Active shares.
   */
  //
  // A normal location share and an SMS alert are separate consent lanes. Only
  // an ordinary active grant makes someone unavailable in this picker; an SMS
  // alert must not prevent a person from being selected for a normal share.
  const activeOrdinaryGrantByRecipientId = new globalThis.Map(
    groupGrantsByCounterpart(vm.activeOwnerGrants, "owner")
      .filter((group) => group.ordinaryGrant)
      .map((group) => [
        group.counterpartUserId,
        group.ordinaryGrant as OneLocationGrant,
      ]),
  );
  const alreadySharing = filtered.filter((recipient) =>
    activeOrdinaryGrantByRecipientId.has(recipient.userId),
  );
  const notSharing = filtered.filter(
    (recipient) => !activeOrdinaryGrantByRecipientId.has(recipient.userId),
  );
  const readyToShare = notSharing.filter((recipient) =>
    vm.isRecipientShareReady(recipient),
  );
  const notReadyToShare = notSharing.filter(
    (recipient) => !vm.isRecipientShareReady(recipient),
  );
  const [inspectedUnreadyId, setInspectedUnreadyId] = useState<string | null>(
    null,
  );
  const inspectedUnreadyPerson = inspectedUnreadyId
    ? (notReadyToShare.find(
        (recipient) => recipient.userId === inspectedUnreadyId,
      ) ?? null)
    : null;
  /**
   * One row shape for all three Share picker sections (Already sharing,
   * ready People, and quiet Not ready yet). Keeping selection, accessibility,
   * and unready inspection in one renderer prevents drift across sections.
   */
  const renderShareRecipientRow = (
    r: OneLocationRecipient,
    activeGrant: OneLocationGrant | undefined,
  ) => {
    const selected = vm.selectedDirectRecipientIds.includes(r.userId);
    const includedThroughCircle = selectedCircleByRecipientId.get(r.userId);
    const ready = vm.isRecipientShareReady(r);
    const alreadyHasLocationShare = Boolean(activeGrant);
    const label = vm.recipientLabel(r);
    const labelKey = label.trim().toLowerCase();
    const hasDuplicateName =
      (displayNameCounts.get(labelKey) ?? 0) >= 2 ||
      (Boolean(ownerDisplayKey) && labelKey === ownerDisplayKey);
    const identityHint = recipientRowIdentityHint(r, hasDuplicateName);
    const secondaryDescription = activeGrant ? (
      activeGrant.durationMode === "until_stopped" ? (
        identityHint ? `${identityHint} · Until you stop` : "Until you stop"
      ) : identityHint ? (
        <>
          <span>{identityHint}</span>
          <span aria-hidden="true"> · </span>
          <ShareCountdownText expiresAt={activeGrant.expiresAt} />
        </>
      ) : (
        <ShareCountdownText expiresAt={activeGrant.expiresAt} />
      )
    ) : includedThroughCircle ? (
      identityHint
        ? `${identityHint} · Included through ${includedThroughCircle.circle.name}`
        : `Included through ${includedThroughCircle.circle.name}`
    ) : ready ? (
      identityHint ?? undefined
    ) : (
      [identityHint, UNREADY_RECIPIENT_STATUS_COPY].filter(Boolean).join(" · ")
    );
    return (
      <SettingsRow leadingInteractive
        key={r.userId}
        layout="person"
        disabled={alreadyHasLocationShare}
        className={cn(
          "[&>.grid]:!min-h-[48px] [&>.grid]:!px-3.5 [&>.grid]:!py-1.5 after:!left-[62px]",
          selected && ready && !alreadyHasLocationShare && "bg-[color:var(--app-accent)]/[0.06]",
          !ready && !alreadyHasLocationShare && "opacity-85",
        )}
        onClick={
          alreadyHasLocationShare
            ? undefined
            : ready
              ? () => vm.toggleShareRecipient(r.userId, "share_flow")
              : () => setInspectedUnreadyId(r.userId)
        }
        ariaPressed={
          ready && !alreadyHasLocationShare ? selected : undefined
        }
        ariaLabel={
          alreadyHasLocationShare
            ? `${label} is already sharing your location`
            : ready
              ? selected
                ? includedThroughCircle
                  ? `Remove ${label} as an individual contact; they will still be included through ${includedThroughCircle.circle.name}`
                  : `Deselect ${label} for private sharing`
                : includedThroughCircle
                  ? `Also select ${label} as an individual contact; already included through ${includedThroughCircle.circle.name}`
                  : `Select ${label} for private sharing`
              : `${label} needs to open One before receiving private location shares`
        }
        leading={
          <ConnectionPersonAvatar userId={r.userId}
            size="compact"
            className="!size-9 max-[350px]:!size-8"
            fallbackClassName={connectAvatarFallbackClassName(r.userId)}
            label={label}
            photoUrl={r.photoUrl}
            verified={Boolean(r.isRia)}
            fromContacts={r.connectedFromContacts}
          />
        }
        title={
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 break-words">{label}</span>
          </span>
        }
        // Only says something when there is something to say. A row that is
        // ready needs no sentence explaining that it is ready — but a row whose
        // share is already running has a number worth reading, and it is the
        // SAME number, from the same object, that the Active shares screen
        // shows. Two screens describing one grant must not disagree about how
        // long is left on it.
        description={secondaryDescription}
        trailing={
          <span className="flex shrink-0 items-center gap-3">
            {alreadyHasLocationShare ? (
              <StatusPill tone="live" className="px-2.5 py-0.5 text-[12px]">
                Sharing
              </StatusPill>
            ) : ready ? (
              selected ? (
                <SelectionDot selected />
              ) : includedThroughCircle ? (
                <span data-location-type-role="source-heading"
                  aria-label={`Included through ${includedThroughCircle.circle.name}`}
                  className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-full bg-[color:var(--app-accent-surface)] px-2 text-[11px] font-semibold text-[color:var(--app-accent)]"
                >
                  <UsersRound className="h-3.5 w-3.5" aria-hidden="true" />
                  Circle
                </span>
              ) : (
                <SelectionDot selected={false} />
              )
            ) : (
              <ChevronRight
                className="h-4 w-4 shrink-0 text-[color:var(--app-tertiary-label)]"
                aria-hidden="true"
              />
            )}
          </span>
        }
      />
    );
  };
  const recipientById = new globalThis.Map(
    vm.recipients.map((recipient) => [recipient.userId, recipient]),
  );
  const selectedReady = vm.selectedRecipientIds
    .map((recipientId) => recipientById.get(recipientId))
    .filter((recipient): recipient is OneLocationRecipient =>
      Boolean(recipient && vm.isRecipientShareReady(recipient)),
    );
  /**
   * Whose live share this one would CUT SHORT.
   *
   * Sharing again does not add to what somebody already has — the backend
   * revokes their live grant and inserts a new one — so picking a duration
   * shorter than what is still running gives time back rather than granting
   * it. Step 1 shows each row's remaining time, but the duration is chosen
   * here, and nothing compared the two until this. Empty for a first share and
   * for any extension, so the ordinary case stays silent.
   *
   * Reuses the `nowMs` this step already ticks every 30 seconds, so a screen
   * left open cannot quote a remaining time that has since run out.
   */
  const shareReplacementRows: ShareReplacementRow[] =
    shareReplacementsLosingTime({
      recipientUserIds: selectedReady.map((recipient) => recipient.userId),
      activeOwnerGrants: vm.activeOwnerGrants,
      durationValue: vm.shareDurationHours,
      nowMs,
    }).map(({ recipientUserId, grant, untilStopped }) => {
      const recipient = recipientById.get(recipientUserId);
      return {
        recipientUserId,
        label: recipient ? vm.recipientLabel(recipient) : "This person",
        untilStopped,
        // The two vocabularies this app already owns for the two kinds of live
        // share: "Until you stop" is what every surface that lists a share calls
        // an open-ended one, and `formatLocationRemaining` is what the approvals
        // card, the feed and the Consent Manager call the time left on a timed
        // one. A warning about a share must not be the one place that words it
        // differently.
        remainingLabel: untilStopped
          ? "Until you stop"
          : (formatLocationRemaining(
              parseTimestamp(grant.expiresAt) ?? nowMs,
              nowMs,
            ) ?? "less than a minute more"),
      };
    });
  const shareReplacementDurationLabel = formatLocationDurationLabel(
    resolveShareDurationHours(vm.shareDurationHours),
  );
  const [shareReplacementConfirmOpen, setShareReplacementConfirmOpen] =
    useState(false);
  // The dialog must never outlive the reason it opened. Leaving the confirm
  // step, or de-selecting the person whose share was at risk, both make it a
  // question about nothing.
  const shareReplacementCount = shareReplacementRows.length;
  useEffect(() => {
    if (!shareReplacementCount) {
      setShareReplacementConfirmOpen(false);
    }
  }, [shareReplacementCount]);
  const shareNoteLength = vm.shareMessage.length;
  const shareNoteLimitExceeded =
    shareNoteLength > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH;
  const [shareNoteFocused, setShareNoteFocused] = useState(false);
  const showShareNoteCount =
    shareNoteFocused ||
    shareNoteLength > 0 ||
    shareNoteLength >= ONE_LOCATION_SHARE_NOTE_MAX_LENGTH - 20 ||
    shareNoteLimitExceeded;
  // Circles stay atomic in the picker. Their recipients are expanded only for
  // review and encrypted delivery. Someone else's SMS Circle is hidden: it
  // cannot authorize recipients (see `circleCanAuthorizeRecipient`), so
  // offering it only sets up a refusal. The viewer's own SMS Circle stays
  // under "Your circles" and remains fully shareable.
  const shareableCircles = useMemo(
    () =>
      vm.circles.filter(
        (circle) =>
          circle.systemKind !== "trusted" &&
          !isForeignSmsSystemCircle(circle) &&
          circle.memberCount > 1,
      ),
    [vm.circles],
  );
  const filteredShareableCircles = useMemo(
    () =>
      filterPeopleByQuery(
        shareableCircles,
        vm.shareRecipientSearch,
        (circle) => circle.name,
      ),
    [shareableCircles, vm.shareRecipientSearch],
  );
  const shareCircleGroups = useMemo(() => {
    const ownedSystem: OneLocationCircleSummary[] = [];
    const ownedNamed: OneLocationCircleSummary[] = [];
    const joined: OneLocationCircleSummary[] = [];

    for (const circle of filteredShareableCircles) {
      if (circle.role !== "owner") {
        joined.push(circle);
      } else if (circle.systemKind === "trusted" || circle.systemKind === "sms" || circle.isSystem) {
        ownedSystem.push(circle);
      } else {
        ownedNamed.push(circle);
      }
    }
    ownedSystem.sort((a, b) => {
      const rank = (kind?: string | null) => (kind === "trusted" ? 0 : kind === "sms" ? 1 : 2);
      return rank(a.systemKind) - rank(b.systemKind);
    });

    return [
      {
        key: "owned",
        title: "Your circles",
        circles: [...ownedSystem, ...ownedNamed],
      },
      { key: "joined", title: "Joined circles", circles: joined },
    ].filter((group) => group.circles.length > 0);
  }, [filteredShareableCircles]);
  const nativeEnabled = useNativeLocationEnabled();
  const [customDuration, setCustomDuration] = useState(false);
  const [showAlreadySharing, setShowAlreadySharing] = useState(false);
  const [expandedCircleGroups, setExpandedCircleGroups] = useState<
    Record<string, boolean>
  >({});
  const nativeSections: NativeWorkspaceSurfaceSection[] = step === "details" ? [
    { key: "consent", rows: [{ key: "consent-summary", label: "Ready to share?", detail: `${shareAudienceSelectionCopy(vm.selectedShareCircleSelections.length, vm.selectedDirectRecipientIds.length)} ${shareEndsAtLabel(vm.shareDurationHours, nowMs)}. They'll be notified and see live updates. You can stop sharing at any time.` },
      { key: "change-people", label: "Change who can see you", run: backToPeople },
      ...(vm.shareError ? [{ key: "share-error", label: "Sharing didn’t start", detail: vm.shareError }] : []),
    ] },
    { key: "duration", rows: nativeLocationDurationRows("share-duration", vm.shareDurationHours, vm.setShareDurationHours, SHARE_DURATION_LADDER, customDuration, setCustomDuration, true) },
    { key: "recipients", title: "Can see you", rows: selectedReady.map(person => ({ key: person.userId, label: vm.recipientLabel(person), person: { name: vm.recipientLabel(person), photoUrl: person.photoUrl } })) },
    ...(shareReplacementRows.length ? [{ key: "replacement", title: "Existing sharing will change", rows: shareReplacementRows.map(row => ({ key: `replacement:${row.recipientUserId}`, label: row.label, detail: `${row.remainingLabel}. New duration: ${shareReplacementDurationLabel}.` })) }] : []),
  ] : [
    { key: "selection", rows: [{ key: "selection-summary", label: "Who can see you?", detail: shareAudienceSelectionCopy(vm.selectedShareCircleSelections.length, vm.selectedDirectRecipientIds.length) }] },
    ...shareCircleGroups.map(group => ({ key: group.key, title: group.title, rows: group.circles.map(circle => ({ key: circle.id, label: circle.name, detail: circle.systemKind === "sms" ? circleSharePickerCountLabel(circle) : circleMemberCountLabel(circle.memberCount),
      selected: vm.selectedShareCircleSelections.some(selection => selection.circle.id === circle.id), pending: vm.pendingShareCircleIds.includes(circle.id), enabled: !vm.pendingShareCircleIds.includes(circle.id), run: () => vm.onSelectShareCircle(circle.id) })) })),
    ...[
      { key: "already-sharing", title: "Already sharing", people: alreadySharing },
      { key: "people", title: alreadySharing.length ? "Other people" : "People", people: readyToShare },
      { key: "not-ready", title: "Not ready yet", people: notReadyToShare },
    ].filter(group => group.people.length).map((group, index) => ({ key: `recipients-${index}`, title: group.title, layout: "cards" as const, rows: group.people.map(person => {
      const active = activeOrdinaryGrantByRecipientId.get(person.userId), included = selectedCircleByRecipientId.get(person.userId);
      const ready = vm.isRecipientShareReady(person);
      const personIdentityHint = recipientRowIdentityHint(person, false);
      return { key: person.userId, label: vm.recipientLabel(person), person: { name: vm.recipientLabel(person), photoUrl: person.photoUrl, verified: Boolean(person.isRia) },
        selected: ready && !active && vm.selectedDirectRecipientIds.includes(person.userId), enabled: !active,
        detail: active
          ? active.durationMode === "until_stopped" ? "Until you stop" : vm.expiresCountdownLabel(active.expiresAt)
          : included
            ? `Included through ${included.circle.name}`
            : ready
              ? personIdentityHint ?? undefined
              : [personIdentityHint, UNREADY_RECIPIENT_STATUS_COPY].filter(Boolean).join(" · "),
        run: () => ready ? vm.toggleShareRecipient(person.userId, "share_flow") : setInspectedUnreadyId(person.userId) };
    }) })),
    ...(!filtered.length ? [{ key: "empty", rows: [{ key: "empty", label: vm.shareRecipientSearch.trim() ? "No matching people" : "No trusted people yet", detail: vm.shareRecipientSearch.trim() ? "Try a different name." : "Invite someone first." }] }] : []),
    { key: "continue", rows: [{ key: "continue", label: vm.shareDeliveryPending ? "Sharing" : "Continue", prominent: true,
      enabled: Boolean(selectedReady.length) && !vm.pendingShareCircleIds.length && !vm.shareDeliveryPending, run: () => setStep("details") }, { key: "cancel", label: "Cancel", run: onClose }] },
  ];
  // Step 2 of 2 — "Details" and the old separate "Consent check" merged.
  //
  // They were split as set-then-confirm, which put a screen transition between
  // choosing a duration and reading back what that duration meant. Merged, the
  // consent summary is LIVE: the recipient list and the "access ends" time sit
  // directly above the controls that set them, so the answer to "what am I
  // agreeing to" is on screen at the instant the button is pressed rather than
  // one navigation earlier. Nothing was dropped to achieve it — who can see
  // you, for how long, when it ends and that you can stop are all still stated
  // before the share starts, which is the property the consent step existed for.
  const renderNative = (children: ReactNode) => (<NativeLocationLayer flow="share" navigationDepth={step === "details" ? 4 : 3} title={step === "details" ? "Ready to share?" : "Who can see you?"} viewKey={`share:${step}`} sections={nativeSections} search={step === "person" ? { query: vm.shareRecipientSearch, label: "Search people", change: vm.setShareRecipientSearch } : undefined} textEditor={step === "details" ? { key: "share-note", label: "Optional note", placeholder: "On my way to the meeting", maximum: ONE_LOCATION_SHARE_NOTE_MAX_LENGTH, value: vm.shareMessage, change: vm.setShareMessage, busy: vm.busy === "share", enabled: vm.canShare && !shareNoteLimitExceeded, error: vm.shareError, submitLabel: "Start sharing", submit: () => shareReplacementRows.length ? setShareReplacementConfirmOpen(true) : vm.onConfirmShare(), cancel: onClose } : undefined} confirmation={shareReplacementConfirmOpen ? { title: "Replace existing sharing?", description: shareReplacementRows.map(row => `${row.label}: ${row.remainingLabel}. New duration: ${shareReplacementDurationLabel}.`).join("\n"), confirm: { key: "replace-share", label: "Start sharing", enabled: vm.canShare && !shareNoteLimitExceeded && vm.busy !== "share", run: () => { setShareReplacementConfirmOpen(false); vm.onConfirmShare(); } }, cancelLabel: "Keep current sharing", cancel: () => setShareReplacementConfirmOpen(false) } : undefined}>{children}</NativeLocationLayer>);
  const shareEndsHint = shareEndsAtLabel(vm.shareDurationHours, nowMs);
  const shareDurationHint =
    vm.shareDurationHours === SHARE_DURATION_UNTIL_STOP_VALUE
      ? shareEndsHint
      : shareEndsHint
        ? `${shareEndsHint}. You can stop anytime.`
        : "You can stop anytime.";
  return (
    renderNative(<>
      <header className="sr-only">
        <h1 className="sr-only">Share location</h1>
      </header>
      <div className={FLOW_STEP_ONE_CLASSNAME}>
      <LocationPermissionRecoveryCard
        blocked={vm.locationBlocked}
        busy={vm.locationAcquiring}
        onRetry={vm.onShowMyLocation}
        onOpenSettings={vm.onOpenLocationSettings}
        lastCheckedMessage={vm.lastLocationCheckedMessage}
      />
      <ShareReplacementNotice
        rows={shareReplacementRows}
        newDurationLabel={shareReplacementDurationLabel}
      />
      {vm.shareError ? (
        <div
          role="alert"
          className="rounded-[var(--app-radius-control)] border border-destructive/20 bg-destructive/[0.06] px-4 py-3"
        >
          <p data-location-type-role="section-heading" className="text-[14px] font-semibold leading-[19px] text-foreground">
            Sharing didn’t start
          </p>
          <p data-location-type-role="helper" className="mt-0.5 text-[13px] leading-[18px] text-muted-foreground">
            {vm.shareError}
          </p>
        </div>
      ) : null}
      <div className="space-y-2">
        <div className="px-1">
          <SectionLabel
            data-slot="settings-group-heading"
            role="heading"
            aria-level={2}
          >
            People
          </SectionLabel>
        </div>
        <PersonSearchInput
          value={vm.shareRecipientSearch}
          onChange={vm.setShareRecipientSearch}
          placeholder="Search people"
          voiceControlId="one-location-share-recipient-search"
        />
      </div>
      {/* Trusted is not a group you share with.
       *
       * It listed here with the same glyph and count as a Circle somebody
       * made, and one tap pre-selected every location-ready person in it --
       * which, for a Circle whose roster IS the connection graph, is
       * "everyone you know" behind a single press. The share then succeeded,
       * because those people satisfy the connection arm anyway, so nothing
       * refused it: this is the only place that says no.
       *
       * The eligibility SQL puts it plainly -- "Trusted records who you are
       * connected to; it never decides who can see you" -- and the onboarding
       * invite step already filters the same way. Only this picker is
       * narrowed: the People tab, SOS contacts and the SMS flow still list
       * every Circle. */}
      {filtered.length ? (
        <div className="space-y-3">
          {alreadySharing.length > 1 ? (
            <div
              data-testid="one-location-share-already-sharing"
              className="space-y-2"
            >
              <div className="flex min-h-11 items-center justify-between gap-2 rounded-[14px] border border-[color:var(--app-success)]/25 bg-[color:var(--app-success)]/[0.08] px-3.5 py-2">
                <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium leading-[18px] text-[color:var(--app-label)]">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-[color:var(--app-success)]"
                  />
                  <span className="min-w-0 break-words">
                    Already sharing with {alreadySharing.length} people
                  </span>
                </span>
                <button
                  type="button"
                  aria-expanded={showAlreadySharing}
                  onClick={() => setShowAlreadySharing((current) => !current)}
                  className="inline-flex min-h-9 shrink-0 items-center rounded-full px-2.5 text-[13px] font-semibold text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-accent-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
                >
                  {showAlreadySharing ? "Hide" : "Show"}
                </button>
              </div>
              {showAlreadySharing ? (
                <SettingsGroup
                  separatorInset
                  className="[&>div:first-child]:mt-0"
                  contentClassName={
                    alreadySharing.length > 6
                      ? "max-h-[280px] overflow-y-auto overscroll-contain [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-black/15 dark:[&::-webkit-scrollbar-thumb]:bg-white/20"
                      : undefined
                  }
                >
                  {alreadySharing.map((r) =>
                    renderShareRecipientRow(
                      r,
                      activeOrdinaryGrantByRecipientId.get(r.userId),
                    ),
                  )}
                </SettingsGroup>
              ) : null}
            </div>
          ) : alreadySharing.length === 1 ? (
            <SettingsGroup
              title="Already sharing"
              titleAction={
                <span className="ui-text-section-label font-normal text-muted-foreground tabular-nums">
                  {alreadySharing.length}
                </span>
              }
              headingClassName="items-center"
              testId="one-location-share-already-sharing"
              separatorInset
              className="[&>div:first-child]:mt-0"
            >
              {alreadySharing.map((r) =>
                renderShareRecipientRow(
                  r,
                  activeOrdinaryGrantByRecipientId.get(r.userId),
                ),
              )}
            </SettingsGroup>
          ) : null}
          {readyToShare.length ? (
            <SettingsGroup
              title={alreadySharing.length ? "Choose people" : undefined}
              testId="one-location-share-people"
              separatorInset
              className="[&>div:first-child]:mt-0"
              contentClassName={
                notSharing.length > 6
                  ? "max-h-[280px] overflow-y-auto overscroll-contain [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-black/15 dark:[&::-webkit-scrollbar-thumb]:bg-white/20"
                  : undefined
              }
            >
              {readyToShare.map((r) => renderShareRecipientRow(r, undefined))}
            </SettingsGroup>
          ) : null}
          {notReadyToShare.length ? (
            <SettingsGroup
              title="Not ready yet"
              titleAction={
                <span className="ui-text-section-label font-normal text-muted-foreground tabular-nums">
                  {notReadyToShare.length}
                </span>
              }
              headingClassName="items-center"
              testId="one-location-share-not-ready"
              separatorInset
              className="[&>div:first-child]:mt-0"
              contentClassName="max-h-[200px] overflow-y-auto overscroll-contain [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-black/15 dark:[&::-webkit-scrollbar-thumb]:bg-white/20"
            >
              {notReadyToShare.map((r) => renderShareRecipientRow(r, undefined))}
            </SettingsGroup>
          ) : null}
        </div>
      ) : vm.shareRecipientSearch.trim() ? (
        <EmptyState
          title="No matching people"
          description="Try a different name, sync contacts, or invite them on One."
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11 rounded-full px-4"
                disabled={vm.busy === "contactSync"}
                onClick={() => vm.onSyncContacts()}
              >
                <ContactsBookIcon aria-hidden="true" className="mr-1.5 size-4 shrink-0" />
                {vm.busy === "contactSync" ? "Syncing contacts" : "Sync contacts"}
              </Button>
              <Button asChild size="sm" className="min-h-11 rounded-full px-4">
                <Link href={peopleConnectRecoveryHref(vm.shareRecipientSearch)}>
                  Find or invite
                </Link>
              </Button>
            </div>
          }
        />
      ) : (
        <EmptyState
          title="No trusted people yet"
          description="Sync contacts or invite someone on One first."
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11 rounded-full px-4"
                disabled={vm.busy === "contactSync"}
                onClick={() => vm.onSyncContacts()}
              >
                <ContactsBookIcon aria-hidden="true" className="mr-1.5 size-4 shrink-0" />
                {vm.busy === "contactSync" ? "Syncing contacts" : "Sync contacts"}
              </Button>
              <Button asChild size="sm" className="min-h-11 rounded-full px-4">
                <Link href={ROUTES.CONNECT}>Find or invite</Link>
              </Button>
            </div>
          }
        />
      )}
      {shareCircleGroups.map((group) => {
        const isExpanded = Boolean(expandedCircleGroups[group.key]);
        return (
          <div
            key={group.key}
            className="overflow-hidden rounded-[var(--app-card-radius-standard,18px)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)]"
          >
            <button
              type="button"
              aria-expanded={isExpanded}
              onClick={() =>
                setExpandedCircleGroups((prev) => ({
                  ...prev,
                  [group.key]: !prev[group.key],
                }))
              }
              className="flex min-h-12 w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-[color:var(--app-neutral-fill)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="text-[14px] font-semibold text-[color:var(--app-label)]">
                  {group.title}
                </span>
                <span className="text-[12px] font-medium text-[color:var(--app-secondary-label)] tabular-nums">
                  {group.circles.length}
                </span>
              </span>
              <ChevronDown
                className={cn(
                  "h-4 w-4 shrink-0 text-[color:var(--app-secondary-label)] transition-transform duration-200",
                  isExpanded && "rotate-180",
                )}
                aria-hidden="true"
              />
            </button>
            {isExpanded ? (
              <div
                data-testid={`one-location-share-circles-${group.key}`}
                className="divide-y divide-[color:var(--app-separator)] border-t border-[color:var(--app-separator)]"
              >
                {group.circles.map((circle) => {
                  const selected = vm.selectedShareCircleSelections.some(
                    (selection) => selection.circle.id === circle.id,
                  );
                  const pending = vm.pendingShareCircleIds.includes(circle.id);
                  const isEmptyCircle = circle.memberCount <= 1;
                  const circleDisplayName = circle.name;
                  const circleSelectionDescription =
                    circle.systemKind === "sms"
                      ? circleSharePickerCountLabel(circle)
                      : circleMemberCountLabel(circle.memberCount);
                  const circleRole = roleClasses("people");
                  return (
                    <SettingsRow
                      key={circle.id}
                      density="compact"
                      disabled={pending}
                      trailingInteractive={isEmptyCircle && Boolean(onOpenCircle)}
                      className={
                        selected && !isEmptyCircle
                          ? "bg-[color:var(--app-accent)]/[0.06]"
                          : undefined
                      }
                      onClick={
                        isEmptyCircle
                          ? onOpenCircle
                            ? () => onOpenCircle(circle.id)
                            : undefined
                          : () => void vm.onSelectShareCircle(circle.id)
                      }
                      ariaPressed={isEmptyCircle ? undefined : selected}
                      ariaLabel={
                        isEmptyCircle
                          ? `Add members to ${circleDisplayName}`
                          : `${selected ? "Deselect" : "Select"} the ${circleDisplayName} Circle, ${circleSelectionDescription}`
                      }
                      leading={
                        circle.systemKind === "sms" ? (
                          <SmsTextIcon />
                        ) : (
                          <span
                            className={cn(
                              "flex h-9 w-9 shrink-0 items-center justify-center rounded-full",
                              circleRole.tile,
                              circleRole.glyph,
                            )}
                          >
                            <UsersRound className="h-[18px] w-[18px]" />
                          </span>
                        )
                      }
                      title={circleDisplayName}
                      description={
                        pending
                          ? "Adding"
                          : isEmptyCircle
                            ? "Only you · Add members to share"
                            : circleSelectionDescription
                      }
                      trailing={
                        isEmptyCircle ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => onOpenCircle?.(circle.id)}
                            data-testid={`one-location-share-circle-add-members-${circle.id}`}
                            className="min-h-11 rounded-full px-3 text-[13px] font-semibold"
                          >
                            Add members
                          </Button>
                        ) : (
                          <SelectionDot selected={selected} />
                        )
                      }
                    />
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
      {vm.shareCircleNotice && !selectedReady.length ? (
        <p
          role="status"
          data-testid="one-location-share-circle-notice"
          className="rounded-[14px] bg-[color:var(--app-secondary-surface)] px-3.5 py-2.5 text-[13px] leading-snug text-[color:var(--app-secondary-label)]"
        >
          {vm.shareCircleNotice}
        </p>
      ) : null}
      <SectionCard className="p-3.5 sm:p-4">
        <div className="flex min-w-0 flex-col gap-3.5">
          <DurationSelector
            value={vm.shareDurationHours}
            onChange={vm.setShareDurationHours}
            maxWidthClassName={null}
            label="How long"
            hint={shareDurationHint}
            presentation="ladder"
            untilStopValue="until_stopped"
            compact
            singleRow
          />
          {vm.onLocationPrecisionChange ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--app-separator)] pt-3.5"
              data-testid="one-location-share-precision-picker"
            >
              <FormLabel as="p" className="shrink-0">
                Location precision
              </FormLabel>
              <div
                role="radiogroup"
                aria-label="Location precision"
                className="inline-flex items-center gap-1 rounded-full bg-[color:var(--app-secondary-surface)] p-1 ring-1 ring-inset ring-[color:var(--app-separator)]"
              >
                {(["precise", "approximate"] as const).map((option) => {
                  const active = (vm.locationPrecision ?? "precise") === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      disabled={vm.accountSettingsBusy}
                      aria-checked={active}
                      onClick={() => vm.onLocationPrecisionChange?.(option)}
                      className={cn(
                        "min-h-9 whitespace-nowrap rounded-full px-3 text-[13px] font-semibold transition-colors",
                        active
                          ? "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-xs"
                          : "text-[color:var(--app-secondary-label)] hover:bg-[color:var(--app-neutral-fill)] hover:text-[color:var(--app-label)]",
                      )}
                    >
                      {option === "precise" ? "Exact spot" : "Nearby area (~1 km)"}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
          <div className="min-w-0 space-y-1.5 border-t border-[color:var(--app-separator)] pt-3.5">
            <div className="flex items-baseline justify-between gap-2">
              <FormLabel as="label" htmlFor="one-location-share-note">
                Optional note
              </FormLabel>
              {showShareNoteCount ? (
                <span data-location-type-role="helper"
                  id="one-location-share-note-count"
                  className={cn(
                    "text-xs tabular-nums",
                    shareNoteLimitExceeded
                      ? "text-destructive"
                      : "text-muted-foreground",
                  )}
                >
                  {shareNoteLength}/{ONE_LOCATION_SHARE_NOTE_MAX_LENGTH}
                </span>
              ) : null}
            </div>
            <textarea
              id="one-location-share-note"
              value={vm.shareMessage}
              onChange={(event) => vm.setShareMessage(event.target.value)}
              onFocus={() => setShareNoteFocused(true)}
              onBlur={() => setShareNoteFocused(false)}
              rows={1}
              aria-invalid={shareNoteLimitExceeded}
              aria-describedby={
                shareNoteLimitExceeded
                  ? "one-location-share-note-count one-location-share-note-error"
                  : showShareNoteCount
                    ? "one-location-share-note-count"
                    : undefined
              }
              placeholder="On my way to the meeting"
              className="ui-text-input-value block min-h-11 w-full resize-none rounded-[14px] border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-3.5 py-2.5 outline-none placeholder:text-muted-foreground/65 focus:ring-2 focus:ring-[color:var(--app-accent-ring)] aria-invalid:border-[color:var(--app-destructive)] aria-invalid:focus:ring-[color:var(--app-destructive-border)]"
            />
            {shareNoteLimitExceeded ? (
              <p data-location-type-role="helper"
                id="one-location-share-note-error"
                role="alert"
                className="text-right text-xs font-medium text-destructive"
              >
                Note is too long
              </p>
            ) : null}
          </div>
        </div>
      </SectionCard>
      <div className={cn(SHARE_FLOW_STICKY_ACTION_CLASSNAME, "flex flex-row items-center gap-3")}>
        {!selectedReady.length &&
        !vm.pendingShareCircleIds.length &&
        !vm.shareDeliveryPending ? (
          <p
            data-testid="one-location-share-continue-hint"
            className="sr-only"
          >
            Choose at least one person or circle.
          </p>
        ) : null}
        <button
          type="button"
          onClick={() => onClose()}
          className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-full px-3 text-[15px] font-medium text-[color:var(--app-secondary-label)] transition-colors hover:bg-[color:var(--app-neutral-fill)] hover:text-[color:var(--app-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
        >
          Cancel
        </button>
        <Button
          type="button"
          size="prominent"
          onClick={() => {
            if (shareReplacementRows.length) {
              setShareReplacementConfirmOpen(true);
              return;
            }
            vm.onConfirmShare();
          }}
          disabled={
            !selectedReady.length ||
            Boolean(vm.pendingShareCircleIds.length) ||
            vm.shareDeliveryPending ||
            !vm.canShare ||
            shareNoteLimitExceeded ||
            vm.busy === "share"
          }
          data-voice-control-id="one-location-confirm-share"
          className="min-h-11 flex-1 rounded-full px-5 text-[color:var(--app-accent-fg)] disabled:bg-black/10 disabled:text-black/35 disabled:opacity-100 dark:disabled:bg-white/10 dark:disabled:text-white/35"
        >
          {vm.busy === "share" ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              Starting sharing
            </>
          ) : vm.shareDeliveryPending ? (
            "Sharing"
          ) : vm.pendingShareCircleIds.length ? (
            "Adding Circle"
          ) : (
            <>
              Start sharing
              {selectedReady.length > 0 ? (
                <span
                  aria-hidden="true"
                  className="ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-white/20 px-1.5 text-[12px] font-semibold leading-none tabular-nums"
                >
                  {selectedReady.length}
                </span>
              ) : null}
            </>
          )}
        </Button>
      </div>
      <ShareReplacementConfirmDialog
        open={shareReplacementConfirmOpen && !nativeEnabled}
        onOpenChange={setShareReplacementConfirmOpen}
        rows={shareReplacementRows}
        newDurationLabel={shareReplacementDurationLabel}
        busy={vm.busy === "share"}
        onConfirm={() => {
          setShareReplacementConfirmOpen(false);
          vm.onConfirmShare();
        }}
      />
      {inspectedUnreadyPerson ? (
        <PersonActionsDialog
          userId={inspectedUnreadyPerson.userId}
          open={Boolean(inspectedUnreadyPerson)}
          name={vm.recipientLabel(inspectedUnreadyPerson)}
          identityHint={recipientRowIdentityHint(inspectedUnreadyPerson, false)}
          photoUrl={inspectedUnreadyPerson.photoUrl}
          verified={Boolean(inspectedUnreadyPerson.isRia)}
          status={{ kind: "neutral", label: null, active: false }}
          shareReady={false}
          pendingRequest={null}
          withdrawingRequestId={vm.withdrawingRequestId}
          nativeFlow="share"
          onOpenChange={(open) => {
            if (!open) setInspectedUnreadyId(null);
          }}
          onShare={() => setInspectedUnreadyId(null)}
          onAsk={() => {
            const personId = inspectedUnreadyPerson.userId;
            setInspectedUnreadyId(null);
            onAskPerson?.(personId);
          }}
          onManageSharing={() => setInspectedUnreadyId(null)}
          onViewLocation={() => setInspectedUnreadyId(null)}
          onManageConnection={() => {
            setInspectedUnreadyId(null);
            onManageConnections?.();
          }}
          onCancelRequest={() => setInspectedUnreadyId(null)}
        />
      ) : null}
    </div></>)
  );
}

/**
 * The new-end-time editor opened from the live share card.
 *
 * One compact dropdown replaces the five-button ladder so this modal remains
 * calm on a phone. It still opens on what the share actually has left; when
 * that value falls between the common presets, a temporary "Current" option
 * preserves the untouched value instead of silently changing the share.
 */
function LiveShareDurationEditor({
  value,
  onChange,
  onCancel,
  onSave,
  saving,
  surface = true,
}: {
  value: string;
  onChange: (next: string) => void;
  onCancel: () => void;
  onSave: () => void;
  saving: boolean;
  surface?: boolean;
}) {
  // Shared 30-second coarse clock so an open editor refreshes end times on one wake.
  const nowMs = useCoarseClock(30_000);

  const presetOptions = useMemo(
    () => [
      ...CHANGE_TIME_DURATION_LADDER,
      {
        value: SHARE_DURATION_UNTIL_STOP_VALUE,
        label: "Until I stop",
      },
    ],
    [],
  );
  const durationOptions = useMemo(() => {
    if (presetOptions.some((option) => option.value === value)) {
      return presetOptions;
    }

    const currentLabel = formatLocationDurationLabel(value);
    return [
      {
        value,
        label: currentLabel ? `Current · ${currentLabel}` : "Current time",
      },
      ...presetOptions,
    ];
  }, [presetOptions, value]);

  return (
    <div
      className={cn(
        surface ? SUBCARD_SURFACE : null,
        "space-y-4",
        surface ? "p-4" : null,
      )}
      data-testid="one-location-live-share-duration-editor"
      data-ui-contract="control-group"
      data-ui-id="location-live-share-duration-editor"
    >
      {/* The same five choices now live in one familiar control. The value and
          save handler are unchanged, so this remains a presentation-only UX
          refinement rather than a change to sharing consent or duration. */}
      <DurationSelector
        value={value}
        onChange={(next) => {
          if (!saving) onChange(next);
        }}
        presentation="select"
        options={durationOptions}
        disabled={saving}
        maxWidthClassName={null}
        label="New time"
        // Beside the label rather than on its own line under the control --
        // "New time … Ends 6:50 PM" is one statement, and it is how every
        // other ladder on these screens already reads.
        hint={shareEndsAtLabel(value, nowMs)}
      />
      <FlowActionGroup
        primary={
          <Button
            size="standard"
            onClick={onSave}
            isLoading={saving}
            data-testid="one-location-live-share-duration-save"
          >
            Save
          </Button>
        }
        secondary={
          <Button
            variant="text"
            size="standard"
            onClick={onCancel}
            disabled={saving}
            data-testid="one-location-live-share-duration-cancel"
            className="bg-transparent text-[color:var(--app-secondary-label)] hover:bg-transparent hover:text-[color:var(--app-label)]"
          >
            Cancel
          </Button>
        }
      />
    </div>
  );
}

/**
/**
 * "Ends 4:35 PM" — the read-back under a duration picker.
 *
 * A duration is a promise about a moment, and "4 hours" makes the reader do the
 * arithmetic. Stating the clock time is what lets someone notice that a share
 * they meant to end before a meeting actually runs past it. Over 12 hours the
 * weekday is included, because "8:00 AM" alone is ambiguous by then.
 *
 * It shares a line with the "How long" label now, so it is a fragment rather
 * than a sentence: "Sharing ends at 4:35 PM." repeated the word already in the
 * label and would not fit beside it at 320px.
 *
 * There is no "today" branch. `Number("today")` is NaN, so the picker resolves
 * that token to 15 minutes and writes "0.25" back over it the moment it
 * renders — the branch was unreachable, and the token is gone from every list.
 */
function shareEndsAtLabel(durationHours: string, nowMs: number): string {
  if (durationHours === SHARE_DURATION_UNTIL_STOP_VALUE) {
    return "Until you stop";
  }
  const hours = Number(durationHours);
  // Not defensive filler: a token that is neither a number nor the open-ended
  // sentinel has no honest end time, and inventing one is worse than saying
  // nothing. Add a branch here in the same commit as any new sentinel.
  if (!Number.isFinite(hours) || hours <= 0) return "";
  const endsAtMs = nowMs + Math.round(hours * 60) * 60_000;
  return `Ends ${formatShareEndsAt(endsAtMs, nowMs)}`;
}

/**
 * The trailing selector on a choose-people row.
 *
 * The rows used to end in the word "Select" / "Selected", which is a button
 * label doing a checkbox's job: it states the action on an unselected row and
 * the state on a selected one, so the column never means one thing. A dot is
 * the same affordance the rest of the app uses for a multi-select list, and it
 * reads down the column at a glance.
 *
 * Not colour-only: the ring thickens and fills, and the row still carries
 * aria-pressed for anything that cannot see either.
 */
function SelectionDot({ selected }: { selected: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors",
        selected
          ? "border-transparent bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
          : "border-[color:var(--app-tertiary-label)] bg-transparent",
      )}
    >
      {selected ? (
        <Check
          className="h-2.5 w-2.5"
          weight="bold"
        />
      ) : null}
    </span>
  );
}

function RequestRecipientListRow({
  userId,
  name,
  photoUrl,
  verified,
  fromContacts,
  subtitle,
  tone,
  statusLabel,
  selectable,
  selected,
  actionAriaLabel,
  onSelect,
  onEdit,
  editActive,
  onRemove,
  removeAriaLabel,
  removeBusy,
  expandedContent,
}: {
  userId?: string;
  name: string;
  photoUrl?: string | null;
  verified?: boolean;
  fromContacts?: boolean;
  subtitle?: string;
  tone: "ready" | "pending" | "neutral";
  statusLabel?: string;
  selectable: boolean;
  selected: boolean;
  actionAriaLabel: string;
  onSelect?: () => void;
  onEdit?: () => void;
  editActive?: boolean;
  onRemove?: () => void;
  removeAriaLabel?: string;
  removeBusy?: boolean;
  expandedContent?: ReactNode;
}) {
  const Row = selectable && onSelect ? PersonSelectionSurface : "div";
  const rowSelectable = Row === PersonSelectionSurface;
  const pillTone =
    statusLabel === "Live"
      ? "live"
      : tone === "pending"
        ? "pending"
        : "neutral";

  return (
    <div
      className={cn(
        "min-w-0 bg-transparent",
        selected && selectable && "bg-[color:var(--app-accent)]/[0.045]",
      )}
    >
      <Row
        type={rowSelectable ? "button" : undefined}
        onClick={rowSelectable ? onSelect : undefined}
        aria-label={rowSelectable ? actionAriaLabel : undefined}
        aria-pressed={rowSelectable ? selected : undefined}
        className="grid w-full min-h-[48px] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-3.5 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent-ring)]"
      >
        <ConnectionPersonAvatar
          userId={userId}
          size="list"
          className="!size-9"
          label={name}
          photoUrl={photoUrl}
          verified={verified}
          fromContacts={fromContacts}
        />
        <span className="min-w-0 flex-1 space-y-0.5">
          <RowLabel
            as="span"
            data-location-type-role="row-title"
            className="flex min-w-0 items-center gap-1.5"
          >
            <span className="min-w-0 break-words">{name}</span>
          </RowLabel>
          {subtitle ? (
            <RowDescription
              as="span"
              data-location-type-role="row-description"
              className="block break-words"
            >
              {subtitle}
            </RowDescription>
          ) : null}
        </span>
        <span className="col-start-3 row-start-1 flex shrink-0 items-center gap-1.5">
          {statusLabel ? (
            <StatusPill tone={pillTone} className="px-2 py-0 text-[12px]">
              {statusLabel}
            </StatusPill>
          ) : null}
          {!rowSelectable && onEdit ? (
            <ShellActionSurface
              variant="icon"
              className="h-11 w-11 shrink-0"
              aria-label={`${editActive ? "Cancel editing" : "Edit"} access for ${name}`}
              aria-pressed={editActive}
              onClick={onEdit}
            >
              <Pencil className="h-4 w-4" aria-hidden="true" />
            </ShellActionSurface>
          ) : null}
          {!rowSelectable && onRemove ? (
            <ShellActionSurface
              variant="icon"
              className="h-11 w-11 shrink-0 text-destructive"
              aria-label={removeAriaLabel ?? `Remove ${name}'s access`}
              onClick={onRemove}
              disabled={removeBusy}
            >
              {removeBusy ? (
                <Loader2
                  className="h-4 w-4 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <X className="h-4 w-4" aria-hidden="true" />
              )}
            </ShellActionSurface>
          ) : null}
          {rowSelectable ? (
            <span
              className="inline-flex size-[18px] shrink-0 items-center justify-center"
              aria-hidden="true"
            >
              <SelectionDot selected={selected} />
            </span>
          ) : null}
        </span>
      </Row>
      {expandedContent ? (
        <div className="border-t border-[color:var(--app-separator)] px-3.5 py-3">
          {expandedContent}
        </div>
      ) : null}
    </div>
  );
}

/* =================================================================== */
/* ASK FLOW                                                             */
/* =================================================================== */

function AskFlow({
  vm,
  initialStep,
  reason,
  setReason,
  onClose,
}: {
  vm: LocationHubViewModel;
  initialStep: "person" | "details";
  reason: ReasonValue | null;
  setReason: (r: ReasonValue) => void;
  onClose: (nextTab?: LocationHubTab) => void;
}) {
  const filtered = useMemo(
    () =>
      vm.visibleRecipients.filter(
        (recipient) => !vm.userId || recipient.userId !== vm.userId,
      ),
    [vm.userId, vm.visibleRecipients],
  );
  const askOwnerDisplayKey = vm.ownerDisplayName?.trim().toLowerCase() ?? "";
  const askDisplayNameCounts = useMemo(() => {
    const counts = new globalThis.Map<string, number>();
    for (const recipient of filtered) {
      const key = vm.recipientLabel(recipient).trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [filtered, vm]);
  const [step, setStep] = useState<"person" | "details">(initialStep);
  const askNowMs = useCoarseClock(30_000, { enabled: step === "details" });
  useBackLayer(ROUTES.ONE_LOCATION, step === "details" ? 2 : 0, () => { setStep("person"); return true; }, { action: "ask" });
  /**
   * The field is local; the FILTER is debounced.
   *
   * `setRecipientSearch` drives `visibleRecipients`, which re-runs
   * `filterPeopleByQuery` over the whole roster and re-renders every row. Wired
   * straight to `onChange` that happened once per keystroke, which is what a
   * hundred connections cannot afford. Typing stays instant because the input
   * reads local state; only the query that does the work is delayed.
   *
   * 250ms, close to Connect's 300: long enough to swallow a burst of typing,
   * short enough that the list feels answerable rather than laggy.
   */
  const [searchDraft, setSearchDraft] = useState(vm.recipientSearch);
  const debouncedSearch = useDebouncedValue(searchDraft, 250);
  const [askDraftReady, setAskDraftReady] = useState(false);
  useEffect(() => {
    if (debouncedSearch !== vm.recipientSearch) {
      vm.setRecipientSearch(debouncedSearch);
    }
    // `vm` is rebuilt every render; depending on it would re-fire this on every
    // render and defeat the debounce entirely.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch]);

  useEffect(() => {
    if (askDraftReady) return;
    const draft = readStoredAskFlowDraft();
    if (draft) {
      const knownRecipients = new Set(
        vm.recipients.map((recipient) => recipient.userId),
      );
      setSearchDraft(draft.search);
      vm.setRecipientSearch(draft.search);
      vm.setDurationHours(draft.durationHours);
      vm.setRequestMessage(draft.requestMessage);
      if (draft.reason) setReason(draft.reason);
      vm.setSelectedRequestOwnerIds(
        draft.selectedOwnerIds.filter((id) => {
          if (!knownRecipients.has(id)) return false;
          if (vm.userId && id === vm.userId) return false;
          return requestRecipientStatus({
            recipientUserId: id,
            requestedByMe: vm.requestedByMe,
            receivedGrants: vm.receivedGrants,
            nowMs: vm.nowMs,
          }).selectable;
        }),
      );
    }
    setAskDraftReady(true);
    // Restore once per flow mount. The view model object is intentionally not a
    // dependency because it is rebuilt by the page on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askDraftReady]);

  // Keep the person on this screen after sending, so the roster they just acted
  // on is still the thing in front of them and the next ask is one tap away
  // rather than a trip back through the hub.
  //
  // There is no `justSent` banner any more. `handleRequestAccess` already
  // raises a Sonner toast after a successful send, and every person asked carries the
  // outcome durably in their own row -- an "Asked" pill and "Asked just now for
  // 1 hour, waiting on them". So the banner was the third telling of the same
  // fact, and the only one that took permanent layout at the top of the screen
  // to say something that stopped being news a second later. Reported as
  // exactly that: "request sent is not looking cool, do you really think we
  // want a bar for this only".
  //
  // `frontend-pattern-catalog.md` has said so since before this screen existed:
  // "Do not create inline route banners for row-level saves... Inline errors
  // are for stable page-blocking states only." A sent request is neither.
  const selectedRequestOwnerIds = vm.selectedRequestOwnerIds;
  const selectedRequestRecipients = useMemo(() => {
    const byId = new globalThis.Map(
      vm.recipients.map((recipient) => [recipient.userId, recipient]),
    );
    return selectedRequestOwnerIds
      .map((recipientId) => byId.get(recipientId))
      .filter((recipient): recipient is OneLocationRecipient =>
        Boolean(recipient),
      );
  }, [selectedRequestOwnerIds, vm.recipients]);

  useEffect(() => {
    if (!askDraftReady) return;
    writeStoredAskFlowDraft({
      search: searchDraft,
      selectedOwnerIds: selectedRequestOwnerIds,
      durationHours: vm.durationHours,
      requestMessage: vm.requestMessage,
      reason,
    });
  }, [
    askDraftReady,
    reason,
    searchDraft,
    selectedRequestOwnerIds,
    vm.durationHours,
    vm.requestMessage,
  ]);
  // Guards a double-tap inside the same frame, where `vm.busy` has not yet
  // re-rendered the button as disabled.
  const sendInFlightRef = useRef(false);
  // "Asked 6m ago" is only true at the moment it renders. Without a clock the
  // list freezes at whatever it said when the screen opened, which is how a
  // request sent half an hour ago still reads as just now.
  //
  // Coarse on purpose: these labels move in minutes, so a 30s tick keeps them
  // honest without re-rendering a list of people every second.
  // Reuse the page clock, which refreshes on foreground as well as its timer.
  const statusNowMs = vm.nowMs;

  /**
   * Every live grant with each owner, indexed once.
   *
   * The row used to run `receivedGrants.find(...)` for itself, so a roster of R
   * people scanned the grant list R times per render. Worse, `find` was written
   * when a person and a grant were the same thing: an owner can now hold an
   * ordinary share and an SMS (SOS) one at the same time, and `find` bound the
   * row to whichever happened to come first.
   *
   * `groupGrantsByCounterpart` is the shared answer the People directory and
   * Shared-with-me already use, and its `primaryGrant` is `grants[0]` in the
   * caller's order -- the same grant `find` returned. So this indexes the work
   * without moving the answer, and the other lane is now reachable rather than
   * silently dropped.
   */
  /**
   * The roster, arranged.
   *
   * Recency comes from what this screen already holds -- a request you sent, a
   * share they gave you, a share you gave them -- so no new storage and no
   * invented "frequently contacted", which nothing in this product counts.
   *
   * While a query is active the arrangement is dropped: a search result is
   * ordered by how well each person matches, and headings over that would name
   * an order the list does not have.
   */
  const lastInteraction = useMemo(
    () =>
      lastInteractionByUserId({
        requestedByMe: vm.requestedByMe,
        receivedGrants: vm.receivedGrants,
        ownerGrants: vm.activeOwnerGrants,
      }),
    [vm.requestedByMe, vm.receivedGrants, vm.activeOwnerGrants],
  );
  const rosterRows = useMemo(
    () =>
      flattenRecipientSections(
        sectionRecipients({
          recipients: filtered,
          lastInteraction,
          label: vm.recipientLabel,
          querying: vm.recipientSearch.trim().length > 0,
        }),
      ),
    [filtered, lastInteraction, vm.recipientLabel, vm.recipientSearch],
  );
  const rosterRecipientRows = useMemo(
    () => rosterRows.filter((row) => row.kind === "recipient"),
    [rosterRows],
  );

  const receivedGroupsByOwner = useMemo(() => {
    const byOwner = new globalThis.Map<string, OneLocationGrantLaneGroup>();
    // `"recipient"` -- the side argument names WHICH SIDE I AM, so for grants
    // shared WITH me the counterpart to key on is the owner. Passing "owner"
    // here keys every group by my own id and the lookup finds nothing; the
    // Shared-with-me list a few hundred lines up passes "recipient" for the
    // same array, for the same reason.
    for (const group of groupGrantsByCounterpart(
      vm.receivedGrants,
      "recipient",
    )) {
      byOwner.set(group.counterpartUserId, group);
    }
    return byOwner;
  }, [vm.receivedGrants]);

  /**
   * What each visible row says, computed once per data change.
   *
   * `requestRecipientStatus` filters AND sorts `requestedByMe` on every call,
   * so calling it inside the render loop cost R x O(G log G) per render -- and
   * a 30-second tick paid it again whether or not anything had happened. The
   * inputs are the same for every row; only the recipient id differs.
   */
  const statusByRecipient = useMemo(() => {
    const byRecipient = new globalThis.Map<string, RequestRecipientStatus>();
    for (const recipient of filtered) {
      byRecipient.set(
        recipient.userId,
        requestRecipientStatus({
          recipientUserId: recipient.userId,
          requestedByMe: vm.requestedByMe,
          receivedGrants: vm.receivedGrants,
          nowMs: statusNowMs,
        }),
      );
    }
    return byRecipient;
  }, [filtered, vm.requestedByMe, vm.receivedGrants, statusNowMs]);

  const normalizedRecipientSearch = vm.recipientSearch.trim().toLowerCase();
  const searchActive = normalizedRecipientSearch.length > 0;
  const eligibleRecipientRows = useMemo(
    () =>
      rosterRecipientRows.filter(
        (row) => statusByRecipient.get(row.recipient.userId)?.selectable,
      ),
    [rosterRecipientRows, statusByRecipient],
  );
  const askRecipientRows = searchActive
    ? rosterRecipientRows
    : eligibleRecipientRows;
  const pendingNewRequests = useMemo(
    () =>
      vm.requestedByMe.filter(
        (request) =>
          isLocationRequestPending(request, statusNowMs) &&
          !request.extendsGrantId,
      ),
    [statusNowMs, vm.requestedByMe],
  );
  const pendingNewRequestCount = pendingNewRequests.length;
  const pendingNewRequestNames = useMemo(
    () => pendingNewRequests.map((request) => vm.requestOwnerLabel(request)),
    [pendingNewRequests, vm],
  );

  /**
   * The extension already waiting on each live grant, indexed once.
   *
   * The People tab keeps the same index for the same reason: with an ask
   * already pending, showing the amounts again is how one share collects four
   * identical requests the owner has to answer one at a time.
   */
  const pendingExtensionByGrantId = useMemo(() => {
    const byGrantId = new globalThis.Map<string, OneLocationAccessRequest>();
    for (const request of vm.requestedByMe) {
      if (
        !isLocationRequestPending(request, statusNowMs) ||
        !request.extendsGrantId
      )
        continue;
      if (!byGrantId.has(request.extendsGrantId)) {
        byGrantId.set(request.extendsGrantId, request);
      }
    }
    return byGrantId;
  }, [statusNowMs, vm.requestedByMe]);

  const isRequestFormValid = selectedRequestRecipients.length > 0 &&
    selectedRequestRecipients.length === selectedRequestOwnerIds.length;
  const sendingRequest = vm.busy === "request";
  const sendRequest = () => {
    // Never submit an incomplete form even if the click somehow reaches the
    // handler (e.g. keyboard/AT), and never double-fire.
    if (!isRequestFormValid || sendingRequest || sendInFlightRef.current)
      return;
    sendInFlightRef.current = true;
    void (async () => {
      try {
        // Confirm only what actually happened. `onSendRequest` resolves true
        // only once at least one request reached the server, and raises the
        // toast itself; a failure leaves the composer intact with its own error
        // toast and never moves the step.
        const result = await vm.onSendRequest(reason);
        if (result.completed) {
          clearStoredAskFlowDraft();
          onClose("now");
        } else if (result.sent) {
          setStep("details");
        }
      } finally {
        sendInFlightRef.current = false;
      }
    })();
  };

  const [customDuration, setCustomDuration] = useState(false);
  const nativeSections: NativeWorkspaceSurfaceSection[] = step === "details" ? [
    { key: "recipients", title: "Asking", rows: [...selectedRequestRecipients.map(person => ({ key: person.userId, label: vm.recipientLabel(person), person: { name: vm.recipientLabel(person), photoUrl: person.photoUrl } })),
      { key: "change-people", label: "Change who you are asking", run: () => setStep("person") }] },
    { key: "details", rows: [...nativeLocationDurationRows("request-duration", vm.durationHours, vm.setDurationHours, REQUEST_DURATION_LADDER, customDuration, setCustomDuration),
      { key: "reason", label: "Reason", detail: reason ?? "Pick a reason", choices: REASON_CHIPS.map(value => ({ key: value, label: value, selected: reason === value, run: () => { setReason(value); if (value !== "Other") vm.setRequestMessage(""); } })) },
    ] },
    ...(reason !== "Other" ? [{ key: "send", rows: [{ key: "send", label: "Send request", prominent: true, enabled: isRequestFormValid && !sendingRequest, pending: sendingRequest, run: sendRequest }, { key: "cancel", label: "Cancel", run: () => onClose() }] }] : []),
  ] : [
    { key: "summary", rows: [{ key: "summary", label: "Ask for location", detail: `${selectedRequestRecipients.length} selected` }] },
    { key: "people", layout: "cards", rows: askRecipientRows.map(row => {
      const person = row.recipient;
      const status = statusByRecipient.get(person.userId)!;
      const grant = receivedGroupsByOwner.get(person.userId)?.primaryGrant;
      const showActions = !status.selectable && searchActive && vm.recipientLabel(person).toLowerCase().includes(normalizedRecipientSearch);
      const pending = grant ? pendingExtensionByGrantId.get(grant.id) : undefined;
      const moreBusy = grant ? REQUEST_MORE_TIME_HOURS.some(hours => vm.requestingMoreTimeKey === requestMoreTimeKey(grant.id, hours)) : false;
      const inlineActions: NonNullable<NativeWorkspaceSurfaceSection["rows"][number]["inlineActions"]> = showActions ? [
        ...(grant ? [{ key: `edit:${grant.id}`, label: vm.editingGrantId === grant.id ? "Close more time" : "Ask for more time", tone: "ghost" as const, run: () => vm.editingGrantId === grant.id ? vm.onEditGrantCancel() : vm.onEditGrantStart(grant.id) },
          { key: `remove:${grant.id}`, label: "Stop viewing", tone: "danger" as const, enabled: vm.revokingGrantId !== grant.id, pending: vm.revokingGrantId === grant.id, run: () => vm.onStopGrant(grant.id) }] : []),
        ...(!grant && status.pendingRequestId ? [{ key: `withdraw:${status.pendingRequestId}`, label: "Cancel request", tone: "danger" as const, enabled: vm.withdrawingRequestId !== status.pendingRequestId, run: () => vm.onWithdrawRequest(status.pendingRequestId!) }] : []),
        ...(grant && vm.editingGrantId === grant.id ? pending ? [{ key: `withdraw-extension:${pending.id}`, label: `Take back ${requestMoreTimeLabel(pending.requestedDurationHours)} request`, tone: "ghost" as const, enabled: vm.withdrawingRequestId !== pending.id, run: () => vm.onWithdrawRequest(pending.id) }] : REQUEST_MORE_TIME_HOURS.map(hours => ({ key: `more:${grant.id}:${hours}`, label: requestMoreTimeLabel(hours), tone: "ghost" as const, placement: "menu" as const, enabled: !moreBusy, pending: vm.requestingMoreTimeKey === requestMoreTimeKey(grant.id, hours), run: () => vm.onRequestMoreTime({ ownerUserId: person.userId, grantId: grant.id, ownerLabel: vm.recipientLabel(person), additionalHours: hours }) })) : []),
      ] : [];
      return { key: person.userId, label: vm.recipientLabel(person), detail: status.subtitle ?? undefined, selected: vm.selectedRequestOwnerIds.includes(person.userId) && status.selectable,
        person: { name: vm.recipientLabel(person), photoUrl: person.photoUrl, verified: Boolean(person.isRia) },
        run: status.selectable ? () => vm.toggleRequestOwner(person.userId, "ask_flow") : undefined,
        ...(inlineActions.length ? { inlineActions } : {}),
      };
    }) },
    ...(!filtered.length ? [{ key: "empty", rows: [{ key: "empty", label: searchDraft.trim() ? "No one new to ask" : "No one to ask yet" }, { key: "connect", label: "Find or invite someone", run: () => requestInternalAppNavigation({ href: askFlowConnectRecoveryHref(searchDraft), source: "tap", transitionMode: "full" }) }] }] : []),
    { key: "continue", rows: [{ key: "continue", label: "Continue", prominent: true, enabled: Boolean(selectedRequestRecipients.length), run: () => setStep("details") }, { key: "cancel", label: "Cancel", run: () => onClose() }] },
  ];
  const renderNative = (children: ReactNode) => (<NativeLocationLayer flow="ask" navigationDepth={step === "details" ? 4 : 3} title="Ask for location" viewKey={`ask:${step}`} sections={nativeSections} search={step === "person" ? { query: searchDraft, label: "Search people", change: setSearchDraft } : undefined} textEditor={step === "details" && reason === "Other" ? { key: "request-reason", label: "Add reason", placeholder: "What should they know?", maximum: ONE_LOCATION_REQUEST_REASON_MAX_LENGTH, value: vm.requestMessage, normalize: value => value.slice(0, ONE_LOCATION_REQUEST_REASON_MAX_LENGTH), change: vm.setRequestMessage, busy: sendingRequest, enabled: isRequestFormValid, submitLabel: "Send request", submit: sendRequest, cancel: () => onClose() } : undefined}>{children}</NativeLocationLayer>);
  if (step === "details") {
    return (
      renderNative(<>
        <LocationRequestDurationHeader />
        <div className={FLOW_STEP_CONFIRM_CLASSNAME}>
        <SelectedRecipientsRail
          ariaLabel="People you are asking for location"
          recipients={selectedRequestRecipients}
          recipientLabel={vm.recipientLabel}
          trailing={
            <button data-location-type-role="utility-action"
              type="button"
              onClick={() => setStep("person")}
              aria-label="Change who you are asking"
              className="flex min-h-11 shrink-0 items-center rounded-full px-3 text-sm font-semibold text-[color:var(--app-accent)]"
            >
              Edit
            </button>
          }
        />

        <div className="space-y-3" data-testid="one-location-ask-form-actions">
          <SectionCard className="p-5 sm:p-6">
            <div className="flex min-w-0 flex-col gap-6">
              <DurationSelector
                value={vm.durationHours}
                onChange={vm.setDurationHours}
                maxWidthClassName={null}
                label="How long"
                hint={shareEndsAtLabel(vm.durationHours, askNowMs)}
                presentation="ladder"
                allowUntilStop={false}
                // Not FULL: the two lanes shared one constant for a moment, and
                // trimming this screen to four cells must not take rungs off the
                // owner's own "New time" editor, which has a card to itself.
                rungs={REQUEST_DURATION_LADDER}
              />
              <ReasonChips
                value={reason}
                onChange={(next) => {
                  setReason(next);
                  if (next !== "Other") vm.setRequestMessage("");
                }}
                label="Reason"
                optional
                presentation="buttons"
              />
              {reason === "Other" ? (
                <div className="min-w-0 space-y-2.5">
                  <FormLabel as="label" htmlFor="one-location-ask-other-reason">
                    Add reason
                  </FormLabel>
                  <textarea
                    id="one-location-ask-other-reason"
                    value={vm.requestMessage}
                    onChange={(e) =>
                      vm.setRequestMessage(
                        e.target.value.slice(
                          0,
                          ONE_LOCATION_REQUEST_REASON_MAX_LENGTH,
                        ),
                      )
                    }
                    rows={2}
                    maxLength={ONE_LOCATION_REQUEST_REASON_MAX_LENGTH}
                    placeholder="What should they know?"
                    className="ui-text-input-value block min-h-[88px] w-full resize-none rounded-[14px] border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-4 pb-8 pt-3.5 outline-none focus:ring-2 focus:ring-[color:var(--app-accent-ring)]"
                  />
                </div>
              ) : null}
            </div>
          </SectionCard>

          <div
            data-testid="one-location-ask-send-bar"
            className="pb-[calc(max(var(--kb-height,0px)-var(--app-scroll-bottom-pad,0px),var(--app-safe-area-bottom-effective,0px))+0.75rem)]"
          >
            <FlowActionGroup
              stacked
              separateSecondary={false}
              className="mx-auto max-w-[244px] [&>div]:gap-2"
              primary={
                <Button
                  onClick={sendRequest}
                  size="prominent"
                  disabled={!isRequestFormValid || sendingRequest}
                  aria-disabled={!isRequestFormValid || sendingRequest}
                  isLoading={sendingRequest}
                  className="text-[color:var(--app-accent-fg)] disabled:pointer-events-none disabled:bg-black/10 disabled:text-black/35 disabled:opacity-100 dark:disabled:bg-white/10 dark:disabled:text-white/35"
                >
                  Send request
                </Button>
              }
              secondary={
                <Button
                  variant="text"
                  size="standard"
                  onClick={() => onClose()}
                  className="h-9 min-h-9 w-full justify-center bg-transparent px-4 text-center text-[color:var(--app-secondary-label)] hover:bg-transparent hover:text-[color:var(--app-label)]"
                >
                  Cancel
                </Button>
              }
            />
          </div>
        </div>
      </div></>)
    );
  }

  return (
    renderNative(<div className={FLOW_STEP_ONE_CLASSNAME}>
      <div className={PLAIN_STEP_EYEBROW_WRAPPER}>
        <TaskFlowHeader title="Ask for location" />
      </div>

      {/* No confirmation banner here. The send raises a toast, and each person
          asked says so in their own row -- see the note beside `sendRequest`. */}
      <section className="space-y-3">
        <PersonSearchInput
          value={searchDraft}
          onChange={setSearchDraft}
          placeholder="Search people"
        />
        {!searchActive && pendingNewRequestCount > 0 ? (
          <div
            data-testid="one-location-ask-waiting-summary"
            className="rounded-[18px] border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-4 py-3"
          >
            <p data-location-type-role="section-heading" className="text-[15px] font-semibold leading-5 text-foreground">
              {waitingResponsesLabel(pendingNewRequestCount, pendingNewRequestNames)}
            </p>
          </div>
        ) : null}
        {askRecipientRows.length ? (
          <VirtualContactList
            items={askRecipientRows}
            getKey={(row) => row.key}
            testId="one-location-ask-recipients"
            ariaLabel="People you can ask"
            scrollMode="page"
            maxHeightClassName="max-h-[240px]"
            shellClassName="rounded-[var(--app-card-radius-standard,18px)] shadow-[var(--app-card-shadow-standard)]"
            insetSeparators
            renderItem={(row) => {
              const r = row.recipient;
              const selected = vm.selectedRequestOwnerIds.includes(r.userId);
              const status =
                statusByRecipient.get(r.userId) ??
                requestRecipientStatus({
                  recipientUserId: r.userId,
                  requestedByMe: vm.requestedByMe,
                  receivedGrants: vm.receivedGrants,
                  nowMs: statusNowMs,
                });
              const activeGrant = receivedGroupsByOwner.get(
                r.userId,
              )?.primaryGrant;
              const isEditingThis =
                Boolean(activeGrant) && vm.editingGrantId === activeGrant?.id;
              const pendingRequestId = status.pendingRequestId;
              const recipientLabel = vm.recipientLabel(r);
              const askDuplicateName =
                (askDisplayNameCounts.get(recipientLabel.trim().toLowerCase()) ??
                  0) >= 2 ||
                (Boolean(askOwnerDisplayKey) &&
                  recipientLabel.trim().toLowerCase() === askOwnerDisplayKey);
              const askDisambiguator = recipientRowIdentityHint(
                r,
                askDuplicateName,
              );
              const exactStatusSearch =
                searchActive &&
                recipientLabel
                  .toLowerCase()
                  .includes(normalizedRecipientSearch);
              const showStateActions = !status.selectable && exactStatusSearch;
              const baseSubtitle =
                status.selectable && status.tone === "ready"
                  ? undefined
                  : status.subtitle;
              const composedSubtitle = askDisambiguator
                ? baseSubtitle
                  ? `${askDisambiguator} · ${baseSubtitle}`
                  : askDisambiguator
                : baseSubtitle;
              return (
                <RequestRecipientListRow userId={r.userId}
                  key={r.userId}
                  name={recipientLabel}
                  photoUrl={r.photoUrl}
                  verified={Boolean(r.isRia)}
                  fromContacts={r.connectedFromContacts}
                  subtitle={composedSubtitle}
                  tone={status.tone}
                  statusLabel={status.statusLabel}
                  selectable={status.selectable}
                  actionAriaLabel={`${
                    selected ? "Deselect" : "Select"
                  } ${recipientLabel} for location request`}
                  onSelect={
                    status.selectable
                      ? () => vm.toggleRequestOwner(r.userId, "ask_flow")
                      : undefined
                  }
                  selected={selected && status.selectable}
                  onEdit={
                    showStateActions && activeGrant
                      ? () =>
                          isEditingThis
                            ? vm.onEditGrantCancel()
                            : vm.onEditGrantStart(activeGrant.id)
                      : undefined
                  }
                  editActive={isEditingThis}
                  onRemove={
                    showStateActions && activeGrant
                      ? () => vm.onStopGrant(activeGrant.id)
                      : showStateActions && pendingRequestId
                        ? () => vm.onWithdrawRequest(pendingRequestId)
                        : undefined
                  }
                  removeAriaLabel={
                    !activeGrant && pendingRequestId
                      ? `Take back your request to ${recipientLabel}`
                      : undefined
                  }
                  removeBusy={
                    activeGrant
                      ? vm.revokingGrantId === activeGrant.id
                      : vm.withdrawingRequestId === pendingRequestId
                  }
                  expandedContent={
                    showStateActions && isEditingThis && activeGrant ? (
                      /* Reported: "4 hours ke liye approval maine le liya toh
                         neeche ke time duration edit mein aana illogical ...
                         agar deni hain toh user can ask for more time".
                         Right on both counts. This slot held a `Select`
                         labelled "New duration" listing ABSOLUTE lengths
                         preselected to whatever the share had left, so the
                         obvious reading -- "this share is 4 hours" -- was the
                         wrong one: the request carries `extendsGrantId`, which
                         makes the number additive, and picking under what was
                         left silently shortened instead. One field, two
                         operations, and nothing on screen saying which.

                         It is the same control the People tab already used for
                         this exact decision. Ending the share early did not go
                         with it -- that is the row's own Remove, one line up
                         and unambiguous. */
                      <AskForMoreTime
                        grantId={activeGrant.id}
                        ownerUserId={r.userId}
                        ownerLabel={recipientLabel}
                        pendingExtension={pendingExtensionByGrantId.get(
                          activeGrant.id,
                        )}
                        requestingMoreTimeKey={vm.requestingMoreTimeKey}
                        withdrawingRequestId={vm.withdrawingRequestId}
                        onRequestMoreTime={vm.onRequestMoreTime}
                        onWithdrawRequest={vm.onWithdrawRequest}
                      />
                    ) : undefined
                  }
                />
              );
            }}
          />
        ) : (
          <div className="mt-3">
            {vm.recipientSearch.trim() ? (
              <EmptyState
                title="No one new to ask"
                description="Find or invite them in Connect."
              />
            ) : (
              <EmptyState
                title="No one to ask yet"
                description="Find or invite someone first."
              />
            )}
            <Link data-location-type-role="utility-action"
              href={askFlowConnectRecoveryHref(searchDraft)}
              data-testid="one-location-ask-find-or-invite"
              className="mt-3 inline-flex min-h-11 items-center gap-1 rounded-full px-1 text-[15px] font-medium text-[color:var(--app-accent)]"
            >
              Find or invite someone
              <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
            </Link>
          </div>
        )}
      </section>

      <div className={STICKY_FLOW_ACTION_CLASSNAME}>
        {!selectedRequestRecipients.length ? (
          <p
            data-testid="one-location-ask-continue-hint"
            className="mb-2 text-center text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]"
          >
            Choose one person to continue.
          </p>
        ) : null}
        <div className="flex justify-center">
          <Button
            size="standard"
            onClick={() => setStep("details")}
            disabled={!selectedRequestRecipients.length}
            className="w-auto px-6 text-[color:var(--app-accent-fg)] disabled:bg-black/10 disabled:text-black/35 disabled:opacity-100 dark:disabled:bg-white/10 dark:disabled:text-white/35"
          >
            Continue
          </Button>
        </div>
      </div>
    </div>)
  );
}

function SelectedRecipientsRail({
  title,
  ariaLabel,
  recipients,
  recipientLabel,
  trailing,
}: {
  title?: string;
  ariaLabel: string;
  recipients: OneLocationRecipient[];
  recipientLabel: (recipient: OneLocationRecipient) => string;
  trailing?: ReactNode;
}) {
  if (!recipients.length) return null;

  const compact = recipients.length > 3;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 px-1">
        {title ? (
          <p data-location-type-role="source-heading" className="text-[13px] font-normal leading-[18px] text-muted-foreground">
            {title}
          </p>
        ) : (
          <span aria-hidden="true" />
        )}
        {trailing}
      </div>
      {compact ? (
        <div
          aria-label={ariaLabel}
          aria-roledescription="recipient summary"
          role="list"
          className="flex min-h-14 items-center gap-3 rounded-[18px] bg-[color:var(--app-card-surface-default-solid)] px-4 py-3 shadow-[var(--app-card-shadow-standard)] dark:shadow-none"
        >
          <div className="flex shrink-0 -space-x-2">
            {recipients.slice(0, 3).map((recipient) => {
              const label = recipientLabel(recipient);
              return (
                <ContactAvatar userId={recipient.userId}
                  key={recipient.userId}
                  label={label}
                  photoUrl={recipient.photoUrl}
                  verified={Boolean(recipient.isRia)}
                  className="h-9 w-9 border-2 border-[color:var(--app-card-surface-default-solid)] text-[13px]"
                />
              );
            })}
            <span className="flex h-9 min-w-9 items-center justify-center rounded-full border-2 border-[color:var(--app-card-surface-default-solid)] bg-[color:var(--app-secondary-surface)] px-2 text-[13px] font-semibold text-[color:var(--app-secondary-label)]">
              +{recipients.length - 3}
            </span>
          </div>
          <div data-location-type-role="row-title" className="min-w-0 flex-1 text-[17px] leading-[22px] text-[color:var(--app-label)]">
            {recipients.map((recipient) => (
              <span key={recipient.userId} className="sr-only">
                {recipientLabel(recipient)}
              </span>
            ))}
            <span aria-hidden="true">{recipients.length} people</span>
          </div>
        </div>
      ) : (
        <div
          aria-label={ariaLabel}
          aria-roledescription="recipient summary"
          role="list"
          className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[18px] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)] dark:shadow-none"
        >
          {recipients.map((recipient) => {
            const label = recipientLabel(recipient);
            return (
              <div
                key={recipient.userId}
                role="listitem"
                className="flex min-h-14 items-center gap-3 px-4 py-2.5"
              >
                <ContactAvatar userId={recipient.userId}
                  label={label}
                  photoUrl={recipient.photoUrl}
                  verified={Boolean(recipient.isRia)}
                  fromContacts={recipient.connectedFromContacts}
                  className="h-8 w-8 text-[13px]"
                />
                <span data-location-type-role="row-title" className="flex min-w-0 flex-1 items-start gap-1.5 text-[17px] font-normal leading-[22px] text-[color:var(--app-label)]">
                  <span className="min-w-0 break-words">{label}</span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* =================================================================== */
/* INVITE FLOW                                                          */
/* =================================================================== */

export function InviteFlow({ vm }: { vm: LocationHubViewModel }) {
  const created =
    Boolean(vm.circleInviteUrl) || Boolean(vm.latestActiveCircleInvite);
  const inviteNowMs = useCoarseClock(30_000, { enabled: !created });
  const inviteDuration = vm.inviteDurationHours ?? vm.durationHours;
  const setInviteDuration = vm.setInviteDurationHours ?? vm.setDurationHours;
  const ownedCircles = useMemo(
    () => vm.circles.filter((circle) => circle.role === "owner" && !circle.isSystem && circle.systemKind !== "trusted"),
    [vm.circles],
  );
  const [selectedCircleId, setSelectedCircleId] = useState<string>("");
  const targetCircle = ownedCircles.find((circle) => circle.id === selectedCircleId) ?? ownedCircles[0] ?? null;
  const inviteScopeLabel = "Connection invite";
  const inviteDisclosure = targetCircle
    ? `This link connects you on One. It does not share your location. After they accept, you can add them to ${targetCircle.name}.`
    : "This link connects you on One. It does not share your location.";
  const inviteExpiryPreview = shareEndsAtLabel(inviteDuration, inviteNowMs).replace(/^Ends\s+/i, "Expires ");

  const hasVisibleInviteUrl = Boolean(vm.circleInviteUrl?.trim());
  const renderNative = (children: ReactNode) => <NativeLocationLayer flow="invite" title="Connection invite" viewKey={created ? "invite:created" : "invite:draft"} sections={[{ key: "invite", rows: created ? [
    { key: "summary", label: "Link created", detail: vm.latestActiveCircleInvite ? formatExpiresAtLabel(vm.latestActiveCircleInvite.expiresAt, vm.nowMs) : undefined },
    { key: "connection", label: "Connect first", detail: hasVisibleInviteUrl ? inviteDisclosure : "Link created on another device. Revoke it to create a new invite on this device." },
    ...(hasVisibleInviteUrl ? [{ key: "share", label: "Share", run: vm.onShareCircleInvite, web: true }, { key: "copy", label: "Copy link", run: () => void vm.onCopyCircleInvite() }] : []),
    ...(vm.latestActiveCircleInvite ? [{ key: "revoke", label: "Revoke link", destructive: true, enabled: vm.busy !== "circleRevoke", pending: vm.busy === "circleRevoke", run: () => vm.onRevokeCircleInvite(vm.latestActiveCircleInvite!) }] : []),
  ] : [{ key: "summary", label: "Connect first", detail: inviteDisclosure },
    { key: "expiry", label: "Expires after", choices: [{ key: "1", label: "1 hour", selected: inviteDuration === "1", run: () => setInviteDuration("1") }, { key: "24", label: "24 hours", selected: inviteDuration === "24", run: () => setInviteDuration("24") }] },
    { key: "create", label: "Create invite", prominent: true, enabled: vm.busy !== "circleInvite", pending: vm.busy === "circleInvite", run: vm.onCreateCircleInvite },
  ] }]}>{children}</NativeLocationLayer>;
  if (created) {
    const invite = vm.latestActiveCircleInvite;
    const hasVisibleUrl = hasVisibleInviteUrl;
    return renderNative(
      <div className="min-w-0 w-full space-y-5 pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)]">
        <TaskFlowHeader title="Link created" />
        <p className={MUTED_TEXT}>{inviteDisclosure}</p>
        <SectionCard className="p-0 overflow-hidden">
          <div className="flex items-center gap-3 px-4 py-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
              <UserRoundPlus className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p data-location-type-role="row-title" className="break-words text-base font-semibold text-foreground">
                {inviteScopeLabel}
              </p>
              <p className={MUTED_TEXT}>
                {invite
                  ? vm.expiresLabel(invite.expiresAt)
                  : "Expires soon · Single use"}
              </p>
            </div>
          </div>
          {hasVisibleUrl ? (
            <InlineLinkCopyBar
              href={vm.circleInviteUrl}
              displayUrl={formatCircleInviteDisplayUrl(vm.circleInviteUrl)}
              onCopy={vm.onCopyCircleInvite}
              testId="one-location-invite-created-url"
            />
          ) : (
            <p
              data-testid="one-location-invite-created-unavailable"
              className="px-4 pb-3 text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]"
            >
              Link created on another device. Revoke it to create a new invite on this device.
            </p>
          )}
          <div className="w-full border-t border-[color:var(--app-separator)]">
            <div
              className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-1"
              data-testid="circle-invite-actions"
            >
              {hasVisibleUrl ? (
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                  <button
                    type="button"
                    onClick={vm.onShareCircleInvite}
                    data-location-type-role="compact-action"
                    className={LOCATION_TEXT_CTA_CLASSNAME}
                  >
                    <Share2 inheritColor className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Share</span>
                  </button>
                </div>
              ) : null}
              {invite ? (
                <button
                  type="button"
                  onClick={() => vm.onRevokeCircleInvite(invite)}
                  disabled={vm.busy === "circleRevoke"}
                  data-location-type-role="compact-action"
                  className={cn(LOCATION_DESTRUCTIVE_TEXT_CTA_CLASSNAME, "ml-auto")}
                >
                  {vm.busy === "circleRevoke" ? "Revoking" : "Revoke link"}
                </button>
              ) : null}
            </div>
          </div>
        </SectionCard>
      </div>
    );
  }

  return renderNative(
    <>
      <h1 className="sr-only">Connection invite</h1>
      <div className="min-w-0 w-full space-y-5 pb-[calc(var(--app-scroll-bottom-pad,96px)+24px)]">
        <p className={MUTED_TEXT}>{inviteDisclosure}</p>
        <SettingsGroup
          headingClassName="mt-0"
          separatorInset
        >
          {ownedCircles.length > 0 ? (
            <SettingsRow
              title="Add to later"
              trailing={
                <Select
                  value={targetCircle?.id ?? ""}
                  onValueChange={setSelectedCircleId}
                >
                  <SelectTrigger
                    aria-label="Target circle"
                    className="data-[size=default]:h-11 data-[size=default]:min-h-11 w-auto min-w-[160px] max-w-[220px] rounded-xl border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-3 text-sm text-foreground shadow-none"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    {ownedCircles.map((circle) => (
                      <SelectItem key={circle.id} value={circle.id}>
                        {circle.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              }
            />
          ) : null}
          <SettingsRow
            title="Expires after"
            description={inviteExpiryPreview || undefined}
            stackTrailingOnMobile
            className="[&_[data-slot=settings-row-trailing]]:justify-end [&_[data-slot=settings-row-trailing]]:pl-0 [&_[role=radiogroup]]:justify-end"
            trailing={
              <div className="[&>div]:space-y-0 [&>div>div:first-child]:sr-only">
                <DurationSelector
                  value={inviteDuration}
                  onChange={setInviteDuration}
                  label="Expires after"
                  maxWidthClassName="w-max max-w-full"
                  // 24 hours is the ceiling, not a preference. The API rejects
                  // anything above it (`duration_hours … le=24` on
                  // CreateCircleInviteRequest) and `normalize_duration_hours` raises
                  // "between 15 minutes and 24 hours", so the "7 days" option that
                  // used to sit here could only ever return HTTP 422 — an invite the
                  // owner watched fail with no idea why.
                  options={[
                    { value: "1", label: "1 hour" },
                    { value: "24", label: "24 hours" },
                  ]}
                />
              </div>
            }
          />
        </SettingsGroup>
        <div className="flex justify-center">
          <Button
            size="standard"
            onClick={vm.onCreateCircleInvite}
            isLoading={vm.busy === "circleInvite"}
            className="w-auto px-6 text-[color:var(--app-accent-fg)]"
          >
            Create invite
          </Button>
        </div>
      </div>
    </>
  );
}

/* =================================================================== */
/* TEMPORARY LINK FLOW                                                  */
/* =================================================================== */

/** Same precision story as ShareFlow — see the note there. */
