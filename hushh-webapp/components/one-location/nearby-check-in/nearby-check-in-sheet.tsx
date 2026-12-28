"use client";

import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import { uniquePlaces, NEARBY_EMPTY_MESSAGE } from "./place-results";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  Check,
  Compass,
  Loader2,
  LocateFixed,
  MapPin,
  Search,
  Star,
  UsersRound,
  X,
} from "@/components/icons";
import { useRouter } from "next/navigation";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { StarRatingInput } from "@/components/one-location/nearby-check-in/star-rating-input";
import { LocationAccountSettingsResource, resumeLocationUpdates } from "@/lib/location/account-settings";
import { LocationPermissionRecoveryCard } from "@/components/one-location/location-permission-recovery-card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  PLACE_RATING_CONSENT_VERSION,
  PLACE_RATING_PRIVACY_LINE,
} from "@/lib/one-location/place-rating-consent";
import { recordVisitNote } from "@/lib/one-location/visit-notes";
import { recordLiveActivity } from "@/lib/pkm/live-activity/live-activity-journal";
import { venueActivityLabel } from "@/lib/one-location/saved-place-activity";
import {
  trackOneLocationJourneyAction,
  trackReviewHandoffOpened,
  trackVisitRated,
} from "@/lib/observability/location-events";
import {
  CHECK_IN_NOTE_COUNTER_VISIBLE_AT,
  CHECK_IN_NOTE_MAX_LENGTH,
  CHECK_IN_NOTE_TEXTAREA_CLASSNAME,
  CHECK_IN_RATING_COMPOSER_CLASSNAME,
  CHECK_IN_CATEGORY_CHIP_CLASSNAME,
  CHECK_IN_CATEGORY_ROW_CLASSNAME,
  CHECK_IN_DRAWER_TITLE_CLASSNAME,
  CHECK_IN_PANEL_DESKTOP_WIDTH_REM,
  CHECK_IN_PLACE_DISTANCE_CLASSNAME,
  CHECK_IN_PLACE_META_CLASSNAME,
  CHECK_IN_PLACE_NAME_CLASSNAME,
  CHECK_IN_PLACE_ROW_CLASSNAME,
  CHECK_IN_PLACE_ROW_OFF_CLASSNAME,
  CHECK_IN_PLACE_ROW_ON_CLASSNAME,
  CHECK_IN_SECTION_TITLE_CLASSNAME,
  CHECK_IN_SUBSECTION_TITLE_CLASSNAME,
  CHECK_IN_VISIBILITY_SWITCH_CLASSNAME,
  CHECK_OUT_BUTTON_VARIANT,
} from "@/components/one-location/nearby-check-in/check-in-panel-layout";

import { Button } from "@/components/ui/button";
import { FlowActionGroup } from "@/components/app-ui/flow-actions";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { TaskSheetContent, TaskSurfaceBody } from "@hushh/morphy/ui/task-surfaces";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import sheetStyles from "./nearby-check-in-sheet.module.css";
import { Switch } from "@/components/ui/switch";
import {
  useLocalOnboardingActionHandler,
  type LocalOnboardingActionContext,
  type LocalOnboardingActionResult,
} from "@/lib/agent/local-onboarding-actions";
import { relationshipCta } from "@/lib/connections/relationship-label";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { LocationBus } from "@/lib/one-location/location-bus";
import {
  readOneLocationControlState,
  subscribeOneLocationControlState,
  updateOneLocationControlState,
} from "@/lib/one-location/location-control-state";
import {
  readLastKnownFix,
  rememberLastKnownFix,
  rememberLocationGrant,
} from "@/lib/one-location/location-grant-memory";
import { isLocationPermissionDeniedError, locationBlockReason } from "@/lib/one-location/location-readiness";
import {
  addSavedLocation,
  DuplicateSavedLocationError,
  findDuplicateSavedLocation,
  loadSavedLocations,
} from "@/lib/one-location/saved-locations";
import { splitCheckInPlaceLabel } from "@/lib/one-location/check-in-place-label";
import { stripPlusCodeSegment } from "@/lib/one-location/saved-location-address";
import { OneLocationService } from "@/lib/one-location/service";
import {
  PLACE_CATEGORIES,
  checkedInPlaceCategory,
  type CheckedInPlaceCategory,
  normalizeAutomaticPlaces,
  placesInCategory,
} from "@/lib/one-location/nearby-places";
import {
  prepareNearbyCommand,
  performNearbyCheckIn,
  prepareNearbyCheckout,
  performNearbyCheckout,
  type NearbyCommandBinding,
  type NearbyCheckoutBinding,
} from "@/lib/one-location/command-nearby";
import { ONE_LOCATION_NEARBY_MAX_ACCURACY_METERS } from "@/lib/one-location/nearby-check-in-availability";
import type {
  OneLocationNearbyAttendee,
  OneLocationNearbyPlaceCategory,
  OneLocationNearbyPlaceSuggestion,
  OneLocationNearbyPresenceState,
  OneLocationPlaceRatingSummary,
  OneLocationRateableVisit,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { isNative } from "@/lib/capacitor/platform";
import { ROUTES } from "@/lib/navigation/routes";
import { SEMANTIC_ROLE_CLASSES } from "@hushh/morphy/tokens/semantic-roles";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import { cn } from "@/lib/utils";

const SUCCESS_ROLE = SEMANTIC_ROLE_CLASSES.success;

/**
 * The three stay lengths, now offered as one dropdown instead of three cells.
 *
 * History: they were three cells in one row (after an earlier 2+1 scattered
 * grid), abbreviated to "30 min" / "1 hour" / "2 hours" for consistency. A
 * dropdown keeps all three reachable on the narrowest phone with no wrapping
 * at all, and the labels are unchanged so existing copy still reads.
 */
const DURATIONS = [
  { value: 30 as const, label: "30 min" },
  { value: 60 as const, label: "1 hour" },
  { value: 120 as const, label: "2 hours" },
];

function isCheckInDuration(value: number): value is 30 | 60 | 120 {
  return value === 30 || value === 60 || value === 120;
}

/**
 * Past this distance from the anchored place, "you're checked in here" stops
 * being a fair description of where the owner is, so the card says so plainly
 * instead of quietly leaving them visible somewhere they have left.
 */
const NEARBY_MOVEMENT_SAMPLE_MS = 15_000;

const EMPTY_NEARBY_STATE: OneLocationNearbyPresenceState = {
  presence: null,
  attendees: [],
};

type LocationRecovery = "app-settings" | "location-settings" | null;
type PresenceLoadResult = OneLocationNearbyPresenceState | "error" | null;
type ConfirmedPlaceAnchor = {
  placeId: string | null;
  placeLabel: string | null;
  checkedInAt: string | null;
  latitude: number;
  longitude: number;
};

/**
 * How the point driving the place list was obtained. A degraded fix still
 * produces a usable picker, so this drives an explanatory chip rather than an
 * error: the owner is the authority on which venue they are standing in, and
 * the backend still runs the authoritative plausibility check at check-in.
 */
type PointOrigin = "fresh" | "last-known";
type NearbyCheckInViewState = "loading" | "setup" | "active" | "completed";
type NearbyCheckInCompletionReason = "left" | "expired" | "ended";
/** Ties the star group to the visible question, and the note to its label. */
const VISIT_RATING_HEADING_ID = "one-location-visit-rating-heading";
const VISIT_RATING_NOTE_ID = "one-location-visit-rating-note";

type CompletedCheckIn = {
  placeLabel: string | null;
  reason: NearbyCheckInCompletionReason;
  saved: boolean;
  saveError: string | null;
  /**
   * The place just left, as the server described it on checkout. `null`
   * whenever nothing is rateable -- an expired presence, an unreadable visit,
   * a backend that predates ratings -- and the pane then simply does not ask.
   */
  rateable: OneLocationRateableVisit | null;
  /**
   * UI-only, and deliberately NOT a member of `NearbyCheckInViewState`. That
   * enum mirrors the presence lifecycle and is written from server responses
   * in six places, including a 15s poll that would otherwise be free to knock
   * somebody out of the step mid-note. This flag is orthogonal to presence and
   * cannot be clobbered by a presence read.
   */
  rating: 1 | 2 | 3 | 4 | 5 | null;
  ratingSaved: boolean;
  ratingError: string | null;
};

/**
 * A fix reused after a failed refresh is only honest for as long as the owner
 * plausibly has not moved. Past this we stop offering it as "where you are".
 */
const LAST_KNOWN_POINT_MAX_AGE_MS = 10 * 60 * 1_000;

/**
 * The same idea, for a fix restored from a previous session rather than taken
 * during this one.
 *
 * Deliberately longer. The in-session budget above governs a silent swap — the
 * drawer keeps working and says little — so it has to be tight. A restored fix
 * is always announced, always dated, and always requires the owner to choose a
 * specific place, which the backend then plausibility-checks at check-in. The
 * honest comparison is not "an hour-old fix versus a current one", it is "an
 * hour-old fix, labelled, versus a dead end" — which is what a cold start with
 * no GPS answer used to be.
 */
const RESTORED_POINT_MAX_AGE_MS = 60 * 60 * 1_000;

/** "just now" / "about 20 minutes ago" — how old a restored fix is. */
function restoredPointAgeLabel(capturedAt: string | null | undefined): string {
  const capturedMs = Date.parse(capturedAt ?? "");
  if (!Number.isFinite(capturedMs)) return "";
  const ageMinutes = Math.round((Date.now() - capturedMs) / 60_000);
  if (ageMinutes <= 1) return " from just now";
  if (ageMinutes < 60) return ` from about ${ageMinutes} minutes ago`;
  return " from about an hour ago";
}

export type NearbyCheckInPlaceFocus = {
  placeId: string;
  label: string;
  latitude: number;
  longitude: number;
  /** Straight-line metres from the owner's current point, when both are known. */
  distanceMeters: number | null;
  /** True once the check-in is live, false while the owner is still choosing. */
  active: boolean;
};

function distanceLabel(distanceMeters?: number | null): string {
  if (
    typeof distanceMeters !== "number" ||
    !Number.isFinite(distanceMeters) ||
    distanceMeters < 0
  ) {
    return "Nearby";
  }
  if (distanceMeters < 1_000) {
    return `${Math.max(1, Math.round(distanceMeters))} m away`;
  }
  return `${(distanceMeters / 1_000).toFixed(1)} km`;
}

/**
 * The same distance, for a column rather than a sentence.
 *
 * A place row is already a list of distances in one aligned column, so "away"
 * is the same word repeated on every line to say what the column is. Prose
 * still uses `distanceLabel`, where the word does work.
 */
function compactDistanceLabel(distanceMeters?: number | null): string {
  return distanceLabel(distanceMeters).replace(" away", "");
}

/**
 * Short display name for the post-checkout rating heading.
 *
 * The server's `placeLabel` is a full "name + address" string (e.g.
 * "Red Eagle Army Canteen, FVM7+4H7, Shivkuti Rd, ... 211004, India").
 * Rendering that whole blob in a semibold heading turns the question into a
 * 4-5 line bold paragraph that dominates the drawer on both mobile and the
 * 26rem desktop rail (see the check-in-ended rating screenshot). The heading
 * keeps only the venue segment before the first comma; the full label stays
 * visible as a muted supporting line underneath.
 */
export function shortRatingPlaceName(
  label: string | null | undefined,
): string | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (!trimmed) return null;
  const firstSegment = trimmed.split(",")[0]?.trim() || trimmed;
  if (firstSegment.length <= 48) return firstSegment;
  return `${firstSegment.slice(0, 47).trimEnd()}…`;
}

/** A checked_in label is the selected venue's structured name; an address-only prediction, or a venue named by its street address, gets none. */
export function checkInActivityLabel(place: Pick<OneLocationNearbyPlaceSuggestion, "name" | "address"> | null): string | null {
  return venueActivityLabel(shortRatingPlaceName(place?.name), place?.address);
}

function placePoint(
  place: OneLocationNearbyPlaceSuggestion | null,
): { latitude: number; longitude: number } | null {
  if (
    !place ||
    typeof place.latitude !== "number" ||
    typeof place.longitude !== "number" ||
    !Number.isFinite(place.latitude) ||
    !Number.isFinite(place.longitude)
  ) {
    return null;
  }
  return { latitude: place.latitude, longitude: place.longitude };
}

function presenceHasPlacePoint(
  presence: OneLocationNearbyPresenceState["presence"],
): boolean {
  return (
    !!presence &&
    typeof presence.placeLat === "number" &&
    typeof presence.placeLng === "number" &&
    Number.isFinite(presence.placeLat) &&
    Number.isFinite(presence.placeLng)
  );
}

function confirmedAnchorFromPresence(
  presence: OneLocationNearbyPresenceState["presence"],
): ConfirmedPlaceAnchor | null {
  if (!presenceHasPlacePoint(presence) || !presence) return null;
  return {
    placeId: presence.placeId?.trim() || null,
    placeLabel: presence.placeLabel?.trim() || null,
    checkedInAt: presence.checkedInAt || null,
    latitude: presence.placeLat!,
    longitude: presence.placeLng!,
  };
}

function confirmedAnchorFromPlace(
  place: OneLocationNearbyPlaceSuggestion,
): ConfirmedPlaceAnchor | null {
  const point = placePoint(place);
  if (!point) return null;
  return {
    placeId: place.placeId?.trim() || null,
    placeLabel: place.name?.trim() || place.text?.trim() || null,
    checkedInAt: null,
    latitude: point.latitude,
    longitude: point.longitude,
  };
}

function presenceMatchesConfirmedAnchor(
  presence: OneLocationNearbyPresenceState["presence"],
  anchor: ConfirmedPlaceAnchor,
): boolean {
  if (!presence) return false;
  if (
    anchor.checkedInAt &&
    presence.checkedInAt &&
    anchor.checkedInAt !== presence.checkedInAt
  ) {
    return false;
  }
  const presencePlaceId = presence.placeId?.trim();
  if (presencePlaceId && anchor.placeId) {
    return presencePlaceId === anchor.placeId;
  }
  const presenceLabel = presence.placeLabel?.trim();
  if (presenceLabel && anchor.placeLabel) {
    return presenceLabel === anchor.placeLabel;
  }
  return false;
}

function withPreservedConfirmedAnchor(
  state: OneLocationNearbyPresenceState,
  anchor: ConfirmedPlaceAnchor | null,
): OneLocationNearbyPresenceState {
  const presence = state.presence;
  if (!presence || !anchor || presenceHasPlacePoint(presence)) return state;
  if (!presenceMatchesConfirmedAnchor(presence, anchor)) return state;
  return {
    ...state,
    presence: {
      ...presence,
      placeId: presence.placeId || anchor.placeId || undefined,
      placeLabel: presence.placeLabel?.trim() || anchor.placeLabel || undefined,
      placeLat: anchor.latitude,
      placeLng: anchor.longitude,
    },
  };
}

/**
 * Keep the confirmed public venue authoritative even while deployments roll.
 *
 * Current servers echo the encrypted venue anchor in the successful check-in
 * response. If a web deployment reaches an older API instance during a rolling
 * release, that response can still say "active" without the optional
 * coordinates. Publishing it verbatim briefly leaves the map in selection
 * mode: the avatar stays at the device fix and the candidate place pin remains.
 * The owner has just confirmed this exact provider result, so use its public
 * coordinates as the response-local anchor until the next server read returns
 * the canonical values. This never substitutes the owner's private GPS point.
 */
function withConfirmedPlaceAnchor(
  state: OneLocationNearbyPresenceState,
  place: OneLocationNearbyPlaceSuggestion,
): OneLocationNearbyPresenceState {
  const presence = state.presence;
  if (!presence) return state;
  if (presenceHasPlacePoint(presence)) {
    return state;
  }
  const anchor = confirmedAnchorFromPlace(place);
  if (!anchor) return state;
  return {
    ...state,
    presence: {
      ...presence,
      placeId: presence.placeId || anchor.placeId || undefined,
      placeLabel:
        presence.placeLabel?.trim() || anchor.placeLabel || undefined,
      placeLat: anchor.latitude,
      placeLng: anchor.longitude,
    },
  };
}

/** Straight-line metres between two points. */
function metresBetween(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
): number {
  const earthRadius = 6_371_000;
  const fromLat = (from.latitude * Math.PI) / 180;
  const toLat = (to.latitude * Math.PI) / 180;
  const deltaLat = ((to.latitude - from.latitude) * Math.PI) / 180;
  const deltaLng = ((to.longitude - from.longitude) * Math.PI) / 180;
  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(fromLat) * Math.cos(toLat) * Math.sin(deltaLng / 2) ** 2;
  const clamped = Math.min(1, Math.max(0, a));
  return (
    earthRadius * 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped))
  );
}

/**
 * Metres from the owner to the place they picked. Prefers the provider's own
 * measurement and falls back to a local computation for searched places.
 */
function offsetFromPoint(
  place: OneLocationNearbyPlaceSuggestion | null,
  point: PlainLocationPoint | null,
): number | null {
  if (!place) return null;
  if (
    typeof place.distanceMeters === "number" &&
    Number.isFinite(place.distanceMeters) &&
    place.distanceMeters >= 0
  ) {
    return place.distanceMeters;
  }
  const target = placePoint(place);
  if (!target || !point) return null;
  return metresBetween(point, target);
}

function hasCheckInAccuracy(point: Pick<PlainLocationPoint, "accuracyM">): boolean {
  return (
    typeof point.accuracyM === "number" &&
    Number.isFinite(point.accuracyM) &&
    point.accuracyM >= 0 &&
    point.accuracyM <= ONE_LOCATION_NEARBY_MAX_ACCURACY_METERS
  );
}

/**
 * Accept only the actual choices. Keep the exported name for existing callers;
 * unsupported durations require the user to choose, never silent rounding.
 */
export function nearestCheckInDurationMinutes(
  spoken: unknown,
): 30 | 60 | 120 | null {
  const raw = String(spoken ?? "").trim();
  if (!raw) return null;
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric === 30 || numeric === 60 || numeric === 120 ? numeric : null;
}

function formatClockTime(timestampMs: number, nowMs = Date.now()): string {
  const date = new Date(timestampMs);
  if (!Number.isFinite(date.getTime())) return "";
  const reference = new Date(nowMs);
  const differentDay =
    Number.isFinite(reference.getTime()) &&
    (date.getFullYear() !== reference.getFullYear() ||
      date.getMonth() !== reference.getMonth() ||
      date.getDate() !== reference.getDate());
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

function timeLeftLabel(expiresAt: string): string {
  const expiresMs = Date.parse(expiresAt);
  const remainingMs = expiresMs - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "Ending now";
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  const endClock = formatClockTime(expiresMs);
  const endSuffix = endClock ? ` · ends ${endClock}` : "";
  if (minutes < 60) return `${minutes} min left${endSuffix}`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder
    ? `${hours}h ${remainder}m left${endSuffix}`
    : `${hours}h left${endSuffix}`;
}

function peopleNearbyLabel(count: number): string | null {
  if (count <= 0) return null;
  return `${count} ${count === 1 ? "person" : "people"} nearby`;
}

function completionCopy(reason: NearbyCheckInCompletionReason | undefined) {
  if (reason === "expired") return "Your time ran out. Nobody can see it now.";
  return "Check-in ended. Nobody can see it now.";
}

function initials(label: string): string {
  return (
    label
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((word) => word[0] || "")
      .join("")
      .toUpperCase() || "?"
  );
}

function NearbyPersonRow({
  attendee,
  busy,
  interactionDisabled,
  onConnect,
  onRespond,
}: {
  attendee: OneLocationNearbyAttendee;
  busy: boolean;
  interactionDisabled: boolean;
  onConnect: () => void;
  onRespond: () => void;
}) {
  const cta = relationshipCta(attendee.relationship);
  const connectionUnavailable =
    cta.action === "connect" && !attendee.canConnect;
  const buttonLabel = connectionUnavailable
    ? "Connect unavailable"
    : cta.label;
  const accessibleLabel = connectionUnavailable
    ? `Connection requests unavailable for ${attendee.displayName}`
    : cta.action === "respond"
      ? `Respond to ${attendee.displayName}'s connection request`
      : `${cta.label} with ${attendee.displayName}`;
  return (
    <li className="flex min-h-14 items-center gap-3 border-b border-border/60 py-2.5 last:border-b-0">
      <span data-location-type-role="helper"
        className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[var(--app-accent-surface-strong)] text-xs font-semibold text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]"
        aria-hidden="true"
      >
        {initials(attendee.displayName)}
      </span>
      <span className="min-w-0 flex-1">
        <span data-location-type-role="row-title" className="block truncate text-sm font-semibold">
          {attendee.displayName}
        </span>
        <span data-location-type-role="row-description" className="block text-xs text-muted-foreground">
          At this place
        </span>
      </span>
      <Button
        type="button"
        size="compact"
        className="shrink-0"
        variant={cta.action === "connect" ? "default" : "secondary"}
        aria-label={accessibleLabel}
        disabled={interactionDisabled || cta.disabled || connectionUnavailable}
        onClick={cta.action === "respond" ? onRespond : onConnect}
      >
        {busy ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            <span data-location-type-role="compact-action" className="sr-only">{cta.label}</span>
          </>
        ) : (
          buttonLabel
        )}
      </Button>
    </li>
  );
}

/** A checked-out venue offered to Saved Places. */
type SavePlaceCandidate = {
  label: string;
  address: string | null;
  checkedInAt: string;
  placeId: string | null;
  placeCategory: CheckedInPlaceCategory | null;
  latitude: number;
  longitude: number;
};

/**
 * The venue a check-in was anchored to, as a Saved Places candidate.
 *
 * Must be read from the presence record BEFORE checkout runs, because checkout
 * clears it. `placeLat`/`placeLng` are the public venue the owner picked, never
 * their live position — which is the whole reason this is safe to offer: it
 * saves the bar they chose, not wherever they happened to be standing.
 *
 * Returns null for a check-in with no named anchor. A place with no label is
 * not worth prompting about, since Saved Places would show a blank row.
 */
function savePlaceCandidate(
  presence: OneLocationNearbyPresenceState["presence"],
  suggestions: OneLocationNearbyPlaceSuggestion[],
): SavePlaceCandidate | null {
  if (!presence) return null;
  const label = presence.placeLabel?.trim();
  const { placeLat, placeLng } = presence;
  if (
    !label ||
    typeof placeLat !== "number" ||
    typeof placeLng !== "number" ||
    !Number.isFinite(placeLat) ||
    !Number.isFinite(placeLng)
  ) {
    return null;
  }
  const legacy = splitCheckInPlaceLabel(label);
  const place = suggestions.find((candidate) => candidate.placeId === presence.placeId);
  return {
    label: place?.name?.trim() || legacy.name,
    address: place?.address?.trim() || legacy.address,
    checkedInAt: presence.checkedInAt,
    placeId: presence.placeId || null,
    placeCategory: checkedInPlaceCategory(place?.categories),
    latitude: placeLat,
    longitude: placeLng,
  };
}

export function NearbyCheckInSheet({
  open,
  initialRequestedDurationMinutes = null,
  ownerId,
  vaultOwnerToken,
  vaultKey = null,
  captureCurrentPosition,
  onOpenChange,
  onExit,
  onStateChange,
  onSearchAreaChange,
  onPlaceFocusChange,
  presentationReady = true,
  onStartupReadyChange,
  rendererAccess,
  portalContainer,
}: {
  open: boolean;
  /**
   * Optional duration (in minutes) carried from a voice or chat handoff.
   * Supported values (30, 60, 120) preselect that duration; unsupported values
   * require explicit reselection rather than silently defaulting to 60 minutes.
   */
  initialRequestedDurationMinutes?: number | null;
  /** Bootstrap can run before the parent reveals the map and sheet together. */
  presentationReady?: boolean;
  onStartupReadyChange?: (ready: boolean) => void;
  rendererAccess?: ReactNode;
  portalContainer?: HTMLElement | null;
  ownerId: string | null;
  vaultOwnerToken: string | null;
  /**
   * Passed in rather than read from `useVault()` so this sheet stays free of
   * the vault provider, matching how it already receives `ownerId` and
   * `vaultOwnerToken`. Null simply means Saved Places is unavailable this
   * session, and the post-checkout offer is skipped.
   */
  vaultKey?: string | null;
  captureCurrentPosition: (options?: {
    maxAgeMs?: number;
    fresh?: boolean;
    requireMeasurement?: boolean;
    fastNetworkFallback?: boolean;
  }) => Promise<PlainLocationPoint>;
  onOpenChange: (open: boolean) => void;
  onExit?: () => void;
  onStateChange?: (state: OneLocationNearbyPresenceState, confirmedCheckIn?: true) => void;
  /** Transient renderer hint; never persisted or published. */
  onSearchAreaChange?: (point: PlainLocationPoint | null) => void;
  /**
   * The place the map should pin — the one being chosen, or the live check-in
   * anchor. Separate from `onSearchAreaChange` because the owner's position and
   * the venue they check in to are genuinely two different points.
   */
  onPlaceFocusChange?: (focus: NearbyCheckInPlaceFocus | null) => void;
}) {
  const router = useRouter();
  const clockNowMs = useCoarseClock(30_000, { enabled: open });
  const ownerEpochRef = useRef(0);
  const requestGenerationRef = useRef(0);
  const presenceReadGenerationRef = useRef(0);
  const presenceMutationGenerationRef = useRef(0);
  const mutationInFlightRef = useRef(false);
  const searchGenerationRef = useRef(0);
  const placeFocusGenerationRef = useRef(0);
  const confirmedPlaceAnchorRef = useRef<ConfirmedPlaceAnchor | null>(null);
  /**
   * Best fix seen this session. Reused when a refresh fails so a transient
   * geolocation hiccup degrades the drawer instead of emptying it.
   */
  const lastKnownPointRef = useRef<PlainLocationPoint | null>(null);
  const [point, setPoint] = useState<PlainLocationPoint | null>(null);
  const [pointOrigin, setPointOrigin] = useState<PointOrigin>("fresh");
  const [automaticPlaces, setAutomaticPlaces] = useState<
    OneLocationNearbyPlaceSuggestion[]
  >([]);
  const [searchResults, setSearchResults] = useState<
    OneLocationNearbyPlaceSuggestion[]
  >([]);
  const [resolvedPlacePoints, setResolvedPlacePoints] = useState<
    Record<string, { latitude: number; longitude: number }>
  >({});
  const [selectedPlaceId, setSelectedPlaceId] = useState("");
  const [search, setSearch] = useState("");
  const [category, setCategory] =
    useState<OneLocationNearbyPlaceCategory>("all");
  const [searching, setSearching] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [loadingPresence, setLoadingPresence] = useState(false);
  const [viewState, setViewState] = useState<NearbyCheckInViewState>("loading");
  const [state, setState] =
    useState<OneLocationNearbyPresenceState>(EMPTY_NEARBY_STATE);
  const resolvedInitialDuration: 30 | 60 | 120 | null =
    initialRequestedDurationMinutes == null
      ? 60
      : isCheckInDuration(initialRequestedDurationMinutes)
        ? initialRequestedDurationMinutes
        : null;
  const unsupportedRequestedDurationMinutes =
    initialRequestedDurationMinutes != null &&
    Number.isFinite(initialRequestedDurationMinutes) &&
    initialRequestedDurationMinutes > 0 &&
    !isCheckInDuration(initialRequestedDurationMinutes)
      ? Math.round(initialRequestedDurationMinutes)
      : null;
  const [durationMinutes, setDurationMinutes] = useState<30 | 60 | 120 | null>(
    resolvedInitialDuration,
  );
  const [resumingPausedUpdates, setResumingPausedUpdates] = useState(false);
  const [pauseResumeRev, setPauseResumeRev] = useState(0);
  const [allowConnectionRequests, setAllowConnectionRequests] = useState(false);
  const [addTimeOpen, setAddTimeOpen] = useState(false);
  const [addTimeBusy, setAddTimeBusy] = useState<30 | 60 | null>(null);
  const [busy, setBusy] = useState<"check-in" | "checkout" | string | null>(
    null,
  );
  const [completedCheckIn, setCompletedCheckIn] =
    useState<CompletedCheckIn | null>(null);
  /**
   * The post-checkout Saved Places offer. Null whenever there is nothing to
   * offer — no anchor, vault locked, or the place is already saved — so the
   * banner's presence alone is the whole condition for showing it.
   */
  const [savePlaceCandidateState, setSavePlaceCandidateState] =
    useState<SavePlaceCandidate | null>(null);
  const savePlaceGenerationRef = useRef(0);
  const [savingPlace, setSavingPlace] = useState(false);
  const [savedFavoritePlaceIds, setSavedFavoritePlaceIds] = useState<
    Record<string, boolean>
  >({});
  const [savingSelectedFavorite, setSavingSelectedFavorite] = useState(false);
  useEffect(() => {
    setSavedFavoritePlaceIds({});
    setSavingSelectedFavorite(false);
  }, [ownerId]);
  // The note is component state rather than part of `completedCheckIn` so a
  // keystroke does not rebuild that object 280 times.
  const [ratingNote, setRatingNote] = useState("");
  const [savingRating, setSavingRating] = useState(false);
  /**
   * Anonymous per-place averages for the rows currently on screen.
   *
   * Keyed by place id rather than held as a list, because the projection only
   * returns places that have cleared the publication threshold -- most rows
   * will have nothing, and a row with nothing shows nothing rather than "no
   * ratings yet", which would both add noise and tell a reader exactly which
   * places nobody has rated.
   */
  const [ratingSummaries, setRatingSummaries] = useState<
    Record<string, OneLocationPlaceRatingSummary>
  >({});
  const [locationError, setLocationError] = useState<string | null>(null);
  const [permissionBlocked, setPermissionBlocked] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [locationRecovery, setLocationRecovery] =
    useState<LocationRecovery>(null);
  const [presenceLoadError, setPresenceLoadError] = useState<string | null>(
    null,
  );
  const [placesError, setPlacesError] = useState<string | null>(null);
  const [discoveryIncomplete, setDiscoveryIncomplete] = useState(false);
  const typedSearchActive = search.trim().length >= 2;

  /**
   * The rows on screen. Derived rather than stored: the merged nearby sweep is
   * the single source of truth and a chip only narrows the view of it, so
   * switching chips can neither drop places nor cost a provider call.
   */
  const places = useMemo(() => {
    const visible = typedSearchActive
      ? searchResults
      : placesInCategory(automaticPlaces, category);
    // Coordinates resolved on demand for searched places, which arrive without
    // them, so the map can pin whatever the owner is looking at.
    return uniquePlaces(visible).map((place) => {
      if (placePoint(place)) return place;
      const resolved = resolvedPlacePoints[place.placeId];
      return resolved ? { ...place, ...resolved } : place;
    });
  }, [
    automaticPlaces,
    category,
    resolvedPlacePoints,
    searchResults,
    typedSearchActive,
  ]);
  /**
   * Fetch the anonymous averages for whatever rows are on screen.
   *
   * One call for the whole list rather than one per row: twenty round trips
   * for a decoration is a waste, and it would also hand an observer a
   * per-place timing signal they do not otherwise get. Silent on every
   * failure -- an average is an ornament on this list, and a list that
   * refuses to render because an ornament could not load is worse than a list
   * without the ornament.
   */
  useEffect(() => {
    if (!vaultOwnerToken || !places.length) return;
    const placeIds = places.map((place) => place.placeId).filter(Boolean);
    if (!placeIds.length) return;
    let cancelled = false;
    void OneLocationService.listPlaceRatingSummaries({
      vaultOwnerToken,
      placeIds,
    })
      .then((summaries) => {
        if (cancelled) return;
        setRatingSummaries((current) => {
          const next = { ...current };
          // The response is authoritative for every queried id. Clear first
          // so a summary withdrawn below the anonymity threshold cannot stay
          // rendered from an earlier request.
          for (const placeId of placeIds) delete next[placeId];
          for (const summary of summaries) next[summary.placeId] = summary;
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // `places` is rebuilt on every render of its inputs; keying the effect on
    // the ids alone stops a re-render with identical rows from re-fetching.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultOwnerToken, places.map((place) => place.placeId).join(",")]);

  /**
   * Voice handlers below run inside plain async closures, not renders --
   * `automaticPlaces` read directly there would be whatever it was when the
   * handler function was created, not what a `captureAndLoadPlaces()` this
   * same handler just awaited actually produced. Mirrored into a ref so the
   * handler can read the value React has not necessarily re-rendered with yet.
   */
  const automaticPlacesRef = useRef(automaticPlaces);
  useEffect(() => {
    automaticPlacesRef.current = automaticPlaces;
  }, [automaticPlaces]);
  /**
   * Same staleness problem as automaticPlacesRef, for the specific reason
   * zero candidates came back. Collapsing every cause into one generic
   * "nothing plausible nearby" message hid a permission-denied or
   * GPS-accuracy failure behind a sentence that sounds like the person is
   * simply somewhere with no restaurants around them.
   */
  const locationErrorRef = useRef(locationError);
  useEffect(() => {
    locationErrorRef.current = locationError;
  }, [locationError]);
  const placesErrorRef = useRef(placesError);
  useEffect(() => {
    placesErrorRef.current = placesError;
  }, [placesError]);

  const publishState = useCallback(
    (next: OneLocationNearbyPresenceState, confirmedCheckIn?: true) => {
      const nextWithAnchor = withPreservedConfirmedAnchor(
        next,
        confirmedPlaceAnchorRef.current,
      );
      confirmedPlaceAnchorRef.current = confirmedAnchorFromPresence(
        nextWithAnchor.presence,
      );
      setState(nextWithAnchor);
      if (confirmedCheckIn) onStateChange?.(nextWithAnchor, true);
      else onStateChange?.(nextWithAnchor);
    },
    [onStateChange],
  );

  const loadPresence = useCallback(
    async (
      background = false,
      expectedOwnerEpoch = ownerEpochRef.current,
    ): Promise<PresenceLoadResult> => {
      if (!ownerId || !vaultOwnerToken || mutationInFlightRef.current) {
        return null;
      }
      const ownerToken = vaultOwnerToken;
      const generation = ++presenceReadGenerationRef.current;
      if (!background) {
        setLoadingPresence(true);
        setPresenceLoadError(null);
      }
      try {
        const next = await OneLocationService.getNearbyPresence({
          vaultOwnerToken: ownerToken,
        });
        if (
          ownerEpochRef.current !== expectedOwnerEpoch ||
          presenceReadGenerationRef.current !== generation
        ) {
          return null;
        }
        publishState(next);
        return next;
      } catch {
        if (
          !background &&
          ownerEpochRef.current === expectedOwnerEpoch &&
          presenceReadGenerationRef.current === generation
        ) {
          const message =
            "Nearby check-in could not be loaded. Check your connection and retry.";
          setPresenceLoadError(message);
          toast.error(message);
        }
        return "error";
      } finally {
        if (
          !background &&
          ownerEpochRef.current === expectedOwnerEpoch &&
          presenceReadGenerationRef.current === generation
        ) {
          setLoadingPresence(false);
        }
      }
    },
    [ownerId, publishState, vaultOwnerToken],
  );

  /**
   * Load every check-in-able place around a point in one pass.
   *
   * Always requests the merged "all" sweep, never the active chip: the backend
   * sweeps each category with its own result budget, so one fetch is both more
   * complete than a per-chip query and enough to serve every chip locally.
   */
  const loadPlaces = useCallback(
    async (
      nextPoint: PlainLocationPoint,
      generation: number,
      expectedOwnerEpoch: number,
    ) => {
      if (!ownerId || !vaultOwnerToken) return;
      const ownerToken = vaultOwnerToken;
      setPlacesError(null);
      try {
        const suggestions = await OneLocationService.nearbyPlaces({
          vaultOwnerToken: ownerToken,
          lat: nextPoint.latitude,
          lng: nextPoint.longitude,
          category: "all",
        });
        if (
          ownerEpochRef.current !== expectedOwnerEpoch ||
          requestGenerationRef.current !== generation
        ) {
          return;
        }
        const boundedSuggestions = normalizeAutomaticPlaces(suggestions);
        automaticPlacesRef.current = boundedSuggestions;
        setAutomaticPlaces(boundedSuggestions);
        setDiscoveryIncomplete(suggestions.discoveryIncomplete === true);
        return boundedSuggestions;
      } catch (error) {
        if (
          ownerEpochRef.current !== expectedOwnerEpoch ||
          requestGenerationRef.current !== generation
        ) {
          return;
        }
        setAutomaticPlaces([]);
        setDiscoveryIncomplete(false);
        setPlacesError(OneLocationService.placesSearchErrorMessage(error));
      }
      return undefined;
    },
    [ownerId, vaultOwnerToken],
  );

  /**
   * Fall back to the last good fix instead of emptying the drawer.
   *
   * A stale-but-recent position still lists the right venues, and the owner --
   * who can see which building they are in -- is a better judge of that than a
   * receiver having a bad second. The backend still verifies plausibility at
   * check-in.
   *
   * Two sources, in order of confidence: a fix taken during this session, then
   * the sealed one carried over from the last. The second is why a cold start
   * no longer dead-ends. Before it existed the fallback lived only in a ref, so
   * the very first capture after a reload had nothing behind it -- and on any
   * machine without a GPS radio that first capture routinely fails with
   * `kCLErrorLocationUnknown`. A device that knew exactly where it was ten
   * minutes ago showed "we couldn't get a location reading".
   *
   * Returns true when the caller must NOT write a location error -- either a
   * point was adopted, or the request was superseded while reading storage and
   * no longer owns the screen.
   */
  const adoptLastKnownPoint = useCallback(
    async (
      generation: number,
      expectedOwnerEpoch: number,
    ): Promise<boolean> => {
      const superseded = () =>
        ownerEpochRef.current !== expectedOwnerEpoch ||
        requestGenerationRef.current !== generation;

      const sessionFix = lastKnownPointRef.current;
      const sessionFixAt = Date.parse(sessionFix?.capturedAt ?? "");
      if (
        sessionFix &&
        Number.isFinite(sessionFixAt) &&
        Date.now() - sessionFixAt <= LAST_KNOWN_POINT_MAX_AGE_MS
      ) {
        setPoint(sessionFix);
        setPointOrigin("last-known");
        setLocationError(null);
        await loadPlaces(sessionFix, generation, expectedOwnerEpoch);
        return true;
      }

      const restored = await readLastKnownFix({
        userId: ownerId,
        maxAgeMs: RESTORED_POINT_MAX_AGE_MS,
      }).catch(() => null);
      if (superseded()) return true;
      if (!restored) return false;

      setPoint(restored);
      setPointOrigin("last-known");
      setLocationError(null);
      await loadPlaces(restored, generation, expectedOwnerEpoch);
      return true;
    },
    [loadPlaces, ownerId],
  );

  const captureAndLoadPlaces = useCallback(
    async (nextCategory: OneLocationNearbyPlaceCategory = "all") => {
      if (!ownerId || !vaultOwnerToken) return;
      const expectedOwnerEpoch = ownerEpochRef.current;
      const generation = ++requestGenerationRef.current;
      searchGenerationRef.current += 1;
      setCapturing(true);
      setCategory(nextCategory);
      setSearch("");
      setSearchResults([]);
      setSearching(false);
      setLocationError(null);
      setPermissionBlocked(false);
      setLocationRecovery(null);
      setPresenceLoadError(null);
      setPlacesError(null);
      let permission: Awaited<
        ReturnType<typeof OneLocationService.getPermissionState>
      > | null = null;
      try {
        try {
          permission = await OneLocationService.getPermissionState();
        } catch {
          // The actual one-shot capture remains authoritative if a platform
          // cannot report permission state separately.
        }
        if (
          ownerEpochRef.current !== expectedOwnerEpoch ||
          requestGenerationRef.current !== generation
        ) {
          return;
        }
        if (permission?.state === "granted" && permission.precise === false) {
          setLocationRecovery(isNative() ? "app-settings" : null);
          if (!(await adoptLastKnownPoint(generation, expectedOwnerEpoch))) {
            setPoint(null);
            setLocationError(
              "Precise location is off, so we can't see what's around you yet. Turn it on and we'll pick this up automatically.",
            );
          }
          return;
        }
        // Only refuse what asking cannot fix. A read-back `denied` is not
        // proof — Safari cannot report the value at all, and both browsers and
        // Android re-prompt — so it falls through to the capture below, which
        // is what actually surfaces the permission prompt. This comment's own
        // promise, that "the one-shot capture remains authoritative", was not
        // being kept: the check-in sheet refused here before ever attempting.
        if (locationBlockReason(permission ?? null)) {
          setLocationRecovery(isNative() ? "app-settings" : null);
          if (!(await adoptLastKnownPoint(generation, expectedOwnerEpoch))) {
            setPoint(null);
            setLocationError(
              isNative()
                ? "Location access is off, so we can't list what's around you. Allow it in app settings."
                : "Location access is off, so we can't list what's around you. Allow it in your browser's site settings.",
            );
          }
          return;
        }
        if (
          permission?.state === "unavailable" &&
          permission.locationServicesEnabled === false
        ) {
          setLocationRecovery(isNative() ? "location-settings" : null);
          if (!(await adoptLastKnownPoint(generation, expectedOwnerEpoch))) {
            setPoint(null);
            setLocationError(
              isNative()
                ? "Location services are off, so we can't list what's around you. Turn them on to continue."
                : "Location isn't available in this browser, so we can't list what's around you.",
            );
          }
          return;
        }

        // Keep held fixes on the labelled last-known path. The map and
        // nearby search must use the same measured point when available.
        const nextPoint = await captureCurrentPosition({
          fresh: true,
          requireMeasurement: true,
          fastNetworkFallback: true,
        });
        if (
          ownerEpochRef.current !== expectedOwnerEpoch ||
          requestGenerationRef.current !== generation
        ) {
          return;
        }
        try {
          const settledPermission =
            await OneLocationService.getPermissionState();
          if (
            ownerEpochRef.current !== expectedOwnerEpoch ||
            requestGenerationRef.current !== generation
          ) {
            return;
          }
          if (
            settledPermission.state === "granted" &&
            settledPermission.precise === false
          ) {
            setLocationRecovery(isNative() ? "app-settings" : null);
            if (!(await adoptLastKnownPoint(generation, expectedOwnerEpoch))) {
              setPoint(null);
              setLocationError(
                "Precise location is off, so we can't see what's around you yet. Turn it on and we'll pick this up automatically.",
              );
            }
            return;
          }
        } catch {
          // Accuracy below remains the fail-closed quality gate when permission
          // precision cannot be queried separately.
        }
        if (!hasCheckInAccuracy(nextPoint)) {
          setLocationRecovery(isNative() ? "app-settings" : null);
          if (!(await adoptLastKnownPoint(generation, expectedOwnerEpoch))) {
            setPoint(null);
            setLocationError(
              "We can't pin down where you are just yet. Stepping outside or near a window usually fixes it.",
            );
          }
          return;
        }
        // A broad-but-usable fix must never withhold the place list. Blocking
        // here was why a browser (wifi/IP trilateration, routinely >100 m) saw
        // an error and zero places instead of the venues it is standing in --
        // the owner still needs to pick where they are, and the backend does the
        // authoritative plausibility check at check-in.
        lastKnownPointRef.current = nextPoint;
        // Carry it past this page. The next cold start reads this instead of
        // starting from nothing, which is what turns a failed first GPS read
        // from a dead end into a labelled fallback.
        void rememberLastKnownFix({ userId: ownerId, point: nextPoint });
        // The grant belongs next to the fix, not to whichever surface happens
        // to run key bootstrap. This drawer reaches the device directly and is
        // routinely the FIRST place an account ever produces a coordinate, so
        // omitting it here left the account's own record of "location works for
        // me" empty on the surface most likely to prove it. Verified against
        // live UAT: the sealed fix was written and the grant was not.
        rememberLocationGrant(ownerId);
        setPointOrigin("fresh");
        setPoint(nextPoint);
        return await loadPlaces(nextPoint, generation, expectedOwnerEpoch);
      } catch (error) {
        if (
          ownerEpochRef.current !== expectedOwnerEpoch ||
          requestGenerationRef.current !== generation
        ) {
          return;
        }
        setLocationRecovery(isNative() ? "app-settings" : null);
        if (
          isLocationPermissionDeniedError(error) ||
          permission?.state === "denied"
        ) {
          setPoint(null);
          setAutomaticPlaces([]);
          setDiscoveryIncomplete(false);
          setSearchResults([]);
          setSelectedPlaceId("");
          setLocationError(null);
          setPermissionBlocked(true);
          return;
        }
        if (await adoptLastKnownPoint(generation, expectedOwnerEpoch)) return;
        setPoint(null);
        setAutomaticPlaces([]);
        setDiscoveryIncomplete(false);
        setSearchResults([]);
        setSelectedPlaceId("");
        setLocationError(
          "Couldn't get your location. Check that Location is on, then tap Try again.",
        );
      } finally {
        if (
          ownerEpochRef.current === expectedOwnerEpoch &&
          requestGenerationRef.current === generation
        ) {
          setCapturing(false);
        }
      }
      return undefined;
    },
    [
      adoptLastKnownPoint,
      captureCurrentPosition,
      loadPlaces,
      ownerId,
      vaultOwnerToken,
    ],
  );

  /**
   * Chips narrow the already-loaded sweep. No request, no re-truncation, no
   * spinner -- and nothing the sweep found can disappear behind a chip.
   */
  const selectCategory = useCallback(
    (nextCategory: OneLocationNearbyPlaceCategory) => {
      setCategory(nextCategory);
      setSearch("");
      setSearchResults([]);
      setSearching(false);
      setPlacesError(null);
      searchGenerationRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    ownerEpochRef.current += 1;
    requestGenerationRef.current += 1;
    presenceReadGenerationRef.current += 1;
    presenceMutationGenerationRef.current += 1;
    mutationInFlightRef.current = false;
    searchGenerationRef.current += 1;
    placeFocusGenerationRef.current += 1;
    lastKnownPointRef.current = null;
    setPoint(null);
    setPointOrigin("fresh");
    setAutomaticPlaces([]);
    setDiscoveryIncomplete(false);
    setSearchResults([]);
    setResolvedPlacePoints({});
    setSelectedPlaceId("");
    setSearch("");
    setCategory("all");
    setSearching(false);
    setCapturing(false);
    setLoadingPresence(false);
    setViewState("loading");
    setAllowConnectionRequests(false);
    setAddTimeOpen(false);
    setAddTimeBusy(null);
    setDurationMinutes(resolvedInitialDuration);
    setBusy(null);
    setCompletedCheckIn(null);
    setSavePlaceCandidateState(null);
    setSavingPlace(false);
    setLocationError(null);
    setPermissionBlocked(false);
    setSubmitError(null);
    setLocationRecovery(null);
    setPresenceLoadError(null);
    setPlacesError(null);
    publishState(EMPTY_NEARBY_STATE);
    return () => {
      requestGenerationRef.current += 1;
      presenceReadGenerationRef.current += 1;
      presenceMutationGenerationRef.current += 1;
      mutationInFlightRef.current = false;
      searchGenerationRef.current += 1;
    };
  }, [ownerId, publishState, resolvedInitialDuration, vaultOwnerToken]);

  useEffect(() => {
    savePlaceGenerationRef.current += 1;
    setSavingPlace(false);
    setSavePlaceCandidateState(null);
  }, [ownerId, vaultKey, vaultOwnerToken]);

  useEffect(() => {
    onStartupReadyChange?.(!open);
    if (!ownerId || !vaultOwnerToken) {
      onStartupReadyChange?.(true);
      return;
    }
    const expectedOwnerEpoch = ownerEpochRef.current;
    let cancelled = false;
    let startupSettled = !open;
    const settleStartup = () => {
      if (startupSettled || cancelled || ownerEpochRef.current !== expectedOwnerEpoch) return;
      startupSettled = true;
      onStartupReadyChange?.(true);
    };
    // Never trap the user indefinitely behind the full-screen "Finding places near you..."
    // overlay on slow desktop geolocation or backend Places latency.
    const startupSafetyTimer = open
      ? window.setTimeout(() => {
          if (cancelled || ownerEpochRef.current !== expectedOwnerEpoch) return;
          setViewState((current) => (current === "loading" ? "setup" : current));
          settleStartup();
        }, 6_000)
      : null;
    requestGenerationRef.current += 1;
    searchGenerationRef.current += 1;
    setPoint(null);
    setPointOrigin("fresh");
    setAutomaticPlaces([]);
    setDiscoveryIncomplete(false);
    setSearchResults([]);
    setResolvedPlacePoints({});
    setSelectedPlaceId("");
    setSearch("");
    setCategory("all");
    setSearching(false);
    setAllowConnectionRequests(false);
    setAddTimeOpen(false);
    setAddTimeBusy(null);
    setDurationMinutes(resolvedInitialDuration);
    setCompletedCheckIn(null);
    setSavePlaceCandidateState(null);
    setLocationError(null);
    setPermissionBlocked(false);
    setSubmitError(null);
    setLocationRecovery(null);
    setPresenceLoadError(null);
    setPlacesError(null);
    if (open) setViewState("loading");
    void loadPresence(!open, expectedOwnerEpoch).then(async (next) => {
      if (cancelled || next === "error" || ownerEpochRef.current !== expectedOwnerEpoch) {
        return;
      }
      if (next?.presence) {
        setViewState("active");
        return;
      }
      if (!open) return;
      setViewState("setup");
      await captureAndLoadPlaces("all");
    }).finally(() => {
      if (startupSafetyTimer !== null) window.clearTimeout(startupSafetyTimer);
      // Both success and failure reveal the existing setup/recovery controls.
      settleStartup();
    });
    return () => {
      cancelled = true;
      if (startupSafetyTimer !== null) window.clearTimeout(startupSafetyTimer);
      requestGenerationRef.current += 1;
      presenceReadGenerationRef.current += 1;
      searchGenerationRef.current += 1;
    };
  }, [captureAndLoadPlaces, loadPresence, onStartupReadyChange, open, ownerId, resolvedInitialDuration, vaultOwnerToken]);

  useEffect(() => {
    onSearchAreaChange?.(
      open && viewState === "setup" && !state.presence ? point : null,
    );
  }, [onSearchAreaChange, open, point, state.presence, viewState]);

  useEffect(() => {
    return () => onSearchAreaChange?.(null);
  }, [onSearchAreaChange]);

  useEffect(() => {
    if (!state.presence || !ownerId || !vaultOwnerToken) return;
    const expectedOwnerEpoch = ownerEpochRef.current;
    let inFlight = false;
    const poll = async () => {
      if (
        document.visibilityState !== "visible" ||
        inFlight ||
        mutationInFlightRef.current
      ) {
        return;
      }
      inFlight = true;
      const previousPresence = state.presence;
      try {
        const next = await loadPresence(true, expectedOwnerEpoch);
        if (
          open &&
          next !== null &&
          next !== "error" &&
          !next.presence &&
          ownerEpochRef.current === expectedOwnerEpoch
        ) {
          setViewState((current) => {
            if (current === "completed") return current;
            return previousPresence ? "completed" : "setup";
          });
          if (previousPresence) {
            const expiresMs = Date.parse(previousPresence.expiresAt);
            setCompletedCheckIn({
              placeLabel: previousPresence.placeLabel ?? null,
              reason:
                Number.isFinite(expiresMs) && expiresMs <= Date.now()
                  ? "expired"
                  : "ended",
              saved: false,
              saveError: null,
              rateable: null,
              rating: null,
              ratingSaved: false,
              ratingError: null,
            });
          } else {
            void captureAndLoadPlaces();
          }
        }
      } finally {
        inFlight = false;
      }
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void poll();
    };
    const removeLifecycleListener =
      appInteractionCoordinator.subscribeLifecycle(() => {
        if (
          appInteractionCoordinator.getLifecycleSnapshot().state === "active"
        ) {
          void poll();
          return;
        }
        presenceReadGenerationRef.current += 1;
        requestGenerationRef.current += 1;
        searchGenerationRef.current += 1;
      });
    // Poll on a timer ONLY while the drawer is actually on screen.
    //
    // The guard above is `state.presence`, not `open`, so this effect also runs
    // for a checked-in owner who has the sheet mounted but closed — and the
    // sheet is mounted by every map surface. At 15s that is 4 reads a minute
    // each, against a server budget of 8 a minute for this route, keyed per
    // ACCOUNT rather than per tab. Two mounted-but-closed sheets therefore
    // spend the entire allowance on nobody looking at anything, and the hub's
    // own presence read comes back 429. That is what put three
    // "429 (Too Many Requests)" lines on the Location screen.
    //
    // Closed, the sheet still refreshes on the two events that actually matter
    // — the tab becoming visible and the app returning to the foreground —
    // which is where a stale presence would otherwise be noticed. Nothing is
    // lost except requests nobody was waiting for.
    const timer = open ? window.setInterval(() => void poll(), 15_000) : null;
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      removeLifecycleListener();
    };
  }, [
    captureAndLoadPlaces,
    loadPresence,
    open,
    ownerId,
    state.presence,
    vaultOwnerToken,
  ]);

  useEffect(() => {
    if (!open || state.presence || !locationRecovery) return;
    return appInteractionCoordinator.subscribeLifecycle(() => {
      if (appInteractionCoordinator.getLifecycleSnapshot().state === "active") {
        void captureAndLoadPlaces();
      }
    });
  }, [captureAndLoadPlaces, locationRecovery, open, state.presence]);

  useEffect(() => {
    const query = search.trim();
    if (!open || !ownerId || !vaultOwnerToken || !point) return;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const ownerToken = vaultOwnerToken;
    const generation = ++searchGenerationRef.current;
    if (query.length < 2) {
      setSearching(false);
      setPlacesError(null);
      setSearchResults([]);
      return;
    }
    const timer = window.setTimeout(() => {
      setSearching(true);
      setPlacesError(null);
      void OneLocationService.placesAutocomplete({
        vaultOwnerToken: ownerToken,
        input: query,
        lat: point.latitude,
        lng: point.longitude,
        nearbyOnly: true,
      })
        .then((suggestions) => {
          if (
            ownerEpochRef.current !== expectedOwnerEpoch ||
            searchGenerationRef.current !== generation
          ) {
            return;
          }
          setSearchResults(suggestions);
        })
        .catch((error) => {
          if (
            ownerEpochRef.current !== expectedOwnerEpoch ||
            searchGenerationRef.current !== generation
          ) {
            return;
          }
          setSearchResults([]);
          setPlacesError(OneLocationService.placesSearchErrorMessage(error));
        })
        .finally(() => {
          if (
            ownerEpochRef.current === expectedOwnerEpoch &&
            searchGenerationRef.current === generation
          ) {
            setSearching(false);
          }
        });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [open, ownerId, point, search, vaultOwnerToken]);

  // Keep the selection inside whatever is on screen without making a choice for
  // the owner. If a chip switch, search, or reload hides the selected row, the
  // owner must intentionally choose another place before checking in.
  useEffect(() => {
    setSelectedPlaceId((current) =>
      places.some((place) => place.placeId === current) ? current : "",
    );
  }, [places]);

  const selectedPlace = useMemo(
    () => places.find((place) => place.placeId === selectedPlaceId) ?? null,
    [places, selectedPlaceId],
  );
  const selectedPlaceOffsetMeters = useMemo(
    () => offsetFromPoint(selectedPlace, point),
    [point, selectedPlace],
  );

  const { status: presenceStatus, checkedInAt, placeLat, placeLng, radiusMeters } = state.presence ?? {};
  const [awayVisit, setAwayVisit] = useState<{ ownerId: string; checkedInAt: string } | null>(null);
  const movedAway = open && presenceStatus === "active" && awayVisit !== null &&
    awayVisit.ownerId === ownerId && awayVisit.checkedInAt === checkedInAt;
  useEffect(() => {
    setAwayVisit(null);
    if (!open || !ownerId || !vaultOwnerToken || presenceStatus !== "active" || !checkedInAt ||
        typeof placeLat !== "number" || typeof placeLng !== "number" ||
        !Number.isFinite(placeLat) || !Number.isFinite(placeLng) ||
        typeof radiusMeters !== "number" || !Number.isFinite(radiusMeters) || radiusMeters <= 0) return;

    const ownerEpoch = ownerEpochRef.current;
    let lastSample = Date.now();
    let paused = readOneLocationControlState(ownerId).paused;
    let outsideSince: number | null = null;
    const reset = () => {
      outsideSince = null;
      setAwayVisit(null);
    };
    const resetSamples = () => {
      lastSample = Date.now();
      reset();
    };

    const unsubscribeControl = subscribeOneLocationControlState(ownerId, (next) => {
      if (next.paused === paused) return;
      paused = next.paused;
      resetSamples();
    });
    // The reminder can use readings another Location flow already took.
    // A Nearby check-in never starts or keeps a device watch alive.
    const unsubscribeLocation = LocationBus.subscribe((next) => {
      if (ownerEpochRef.current !== ownerEpoch ||
          readOneLocationControlState(ownerId).paused ||
          document.visibilityState !== "visible" ||
          appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;
      const sample = next.status === "ready"
        ? LocationBus.getRecentMeasuredFix(ownerId, NEARBY_MOVEMENT_SAMPLE_MS)
        : null;
      if (!sample || !hasCheckInAccuracy(sample)) {
        reset();
        return;
      }
      const measuredAt = Date.parse(sample.capturedAt);
      if (measuredAt <= lastSample) return;
      if (measuredAt - lastSample > NEARBY_MOVEMENT_SAMPLE_MS * 3) reset();
      lastSample = measuredAt;
      const distance = metresBetween(sample, { latitude: placeLat, longitude: placeLng });
      if (!Number.isFinite(distance) || distance - (sample.accuracyM ?? 0) <= radiusMeters) {
        reset();
        return;
      }
      outsideSince ??= measuredAt;
      if (measuredAt - outsideSince >= NEARBY_MOVEMENT_SAMPLE_MS) {
        setAwayVisit((current) => current ?? { ownerId, checkedInAt });
      }
    });
    const unsubscribeLifecycle = appInteractionCoordinator.subscribeLifecycle(resetSamples);
    document.addEventListener("visibilitychange", resetSamples);
    return () => {
      unsubscribeLocation();
      unsubscribeControl();
      unsubscribeLifecycle();
      document.removeEventListener("visibilitychange", resetSamples);
    };
  }, [checkedInAt, open, ownerId, placeLat, placeLng, presenceStatus, radiusMeters, vaultOwnerToken]);

  /**
   * Resolve a searched place's coordinates on demand.
   *
   * Autocomplete returns an id and a label but no point, so a place picked from
   * search could not be pinned. One details lookup for the row the owner
   * actually selected is the cheapest way to keep the map honest.
   */
  useEffect(() => {
    if (!open || !vaultOwnerToken || !selectedPlace) return;
    if (placePoint(selectedPlace)) return;
    const placeId = selectedPlace.placeId;
    if (resolvedPlacePoints[placeId]) return;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const generation = ++placeFocusGenerationRef.current;
    // Wrapped so a synchronous throw becomes a rejection: the map pin is an
    // enhancement, and losing it must never take the picker down with it.
    void Promise.resolve()
      .then(() => OneLocationService.placeDetails({ vaultOwnerToken, placeId }))
      .then((details) => {
        if (
          ownerEpochRef.current !== expectedOwnerEpoch ||
          placeFocusGenerationRef.current !== generation ||
          typeof details?.latitude !== "number" ||
          typeof details?.longitude !== "number"
        ) {
          return;
        }
        setResolvedPlacePoints((current) => ({
          ...current,
          [placeId]: {
            latitude: details.latitude,
            longitude: details.longitude,
          },
        }));
      })
      .catch(() => {
        // The row stays selectable and check-in still works; only the map pin
        // is unavailable for this place.
      });
  }, [open, resolvedPlacePoints, selectedPlace, vaultOwnerToken]);

  /**
   * Tell the map which place to pin.
   *
   * While choosing, that is the highlighted row. Once checked in, it is the
   * live anchor from the server, so the pin survives a reload and keeps
   * describing where the owner checked in rather than where they now stand.
   */
  /**
   * Retire the Saved Places offer when the sheet closes. It belongs to the
   * checkout that just happened; re-opening the sheet an hour later should not
   * resurface a decision the person already walked away from.
   */
  useEffect(() => {
    if (!open) {
      setAddTimeOpen(false);
      setSavePlaceCandidateState(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      onPlaceFocusChange?.(null);
      return;
    }
    const presence = state.presence;
    if (presence) {
      const latitude = presence.placeLat;
      const longitude = presence.placeLng;
      if (
        typeof latitude !== "number" ||
        typeof longitude !== "number" ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude)
      ) {
        onPlaceFocusChange?.(null);
        return;
      }
      onPlaceFocusChange?.({
        placeId: "",
        label: presence.placeLabel || "Your check-in place",
        latitude,
        longitude,
        distanceMeters: point
          ? Math.round(metresBetween(point, { latitude, longitude }))
          : null,
        active: true,
      });
      return;
    }
    const target = placePoint(selectedPlace);
    if (!selectedPlace || !target) {
      onPlaceFocusChange?.(null);
      return;
    }
    onPlaceFocusChange?.({
      placeId: selectedPlace.placeId,
      label: selectedPlace.name?.trim() || selectedPlace.text,
      latitude: target.latitude,
      longitude: target.longitude,
      distanceMeters:
        selectedPlaceOffsetMeters === null
          ? null
          : Math.round(selectedPlaceOffsetMeters),
      active: false,
    });
  }, [
    onPlaceFocusChange,
    open,
    point,
    selectedPlace,
    selectedPlaceOffsetMeters,
    state.presence,
  ]);

  useEffect(() => {
    return () => onPlaceFocusChange?.(null);
  }, [onPlaceFocusChange]);

  const retryPresenceLoad = async () => {
    if (!open || !ownerId || !vaultOwnerToken) return;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const next = await loadPresence(false, expectedOwnerEpoch);
    if (
      next === null ||
      next === "error" ||
      ownerEpochRef.current !== expectedOwnerEpoch
    ) {
      return;
    }
    setViewState(next.presence ? "active" : "setup");
    if (next.presence) return;
    void captureAndLoadPlaces();
  };

  const checkIn = async () => {
    if (
      !ownerId ||
      !vaultOwnerToken ||
      !point ||
      !selectedPlace ||
      durationMinutes === null
    ) {
      return;
    }
    if (mutationInFlightRef.current) return;
    // A new check-in supersedes any offer left over from the previous one, so
    // the banner never sits above an active check-in naming a different venue.
    setSavePlaceCandidateState(null);
    const ownerToken = vaultOwnerToken;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const generation = ++presenceMutationGenerationRef.current;
    presenceReadGenerationRef.current += 1;
    mutationInFlightRef.current = true;
    setBusy("check-in");
    setSubmitError(null);
    let confirmationPoint: PlainLocationPoint | null = null;
    let captureError: string | null = null;
    try {
      const completed = await performNearbyCheckIn({
        placeId: selectedPlace.placeId,
        durationMinutes,
        consentAccepted: true,
        allowConnectionRequests,
        capture: async (forceNew) => {
          try {
            const sample = await captureCurrentPosition(forceNew
              ? { maxAgeMs: 0, requireMeasurement: true, fastNetworkFallback: true }
              : { fresh: true, requireMeasurement: true, fastNetworkFallback: true });
            if (!hasCheckInAccuracy(sample)) {
              captureError = "Turn on precise location, then try again.";
              throw new Error(captureError);
            }
            confirmationPoint = sample;
            return sample;
          } catch (error) {
            captureError ??= isLocationPermissionDeniedError(error)
              ? "Allow location access, then try again."
              : "Couldn’t get a current location. Try checking in again.";
            throw error;
          }
        },
        current: () =>
          ownerEpochRef.current === expectedOwnerEpoch &&
          presenceMutationGenerationRef.current === generation,
        save: (point) =>
          OneLocationService.checkInNearby({
            vaultOwnerToken: ownerToken,
            placeId: selectedPlace.placeId,
            point,
            durationMinutes,
            consentAccepted: true,
            allowConnectionRequests,
          }),
      });
      const next = withConfirmedPlaceAnchor(completed.state, selectedPlace);
      if (
        ownerEpochRef.current !== expectedOwnerEpoch ||
        presenceMutationGenerationRef.current !== generation
      ) {
        return;
      }
      publishState(next, true);
      trackOneLocationJourneyAction({
        action: "nearby_check_in_result",
        result: "success",
        routeId: "one_location_check_in",
      });
      recordLiveActivity({ kind: "checked_in", label: checkInActivityLabel(selectedPlace) });
      setViewState("active");
      setCompletedCheckIn(null);
      setAddTimeOpen(false);
      setAddTimeBusy(null);
      setPoint(completed.point);
      setAutomaticPlaces([]);
      setDiscoveryIncomplete(false);
      setSearchResults([]);
      setSelectedPlaceId("");
      setSearch("");
      toast.success("You're checked in nearby.");
    } catch (error) {
      if (
        ownerEpochRef.current !== expectedOwnerEpoch ||
        presenceMutationGenerationRef.current !== generation
      ) {
        return;
      }
      const details = OneLocationService.nearbyCheckInErrorDetails(error);
      trackOneLocationJourneyAction({
        action: "nearby_check_in_result",
        result: "error",
        routeId: "one_location_check_in",
      });
      if (captureError || details.retryLocation) {
        setSubmitError(captureError || details.message);
        return;
      }
      if (details.retryPlaces) {
        setAutomaticPlaces([]);
        setDiscoveryIncomplete(false);
        setSearchResults([]);
        setSelectedPlaceId("");
        if (confirmationPoint && hasCheckInAccuracy(confirmationPoint)) {
          const reloadGeneration = ++requestGenerationRef.current;
          searchGenerationRef.current += 1;
          setPoint(confirmationPoint);
          setSearch("");
          setSearching(false);
          setCapturing(true);
          void loadPlaces(
            confirmationPoint,
            reloadGeneration,
            expectedOwnerEpoch,
          ).finally(() => {
            if (
              ownerEpochRef.current === expectedOwnerEpoch &&
              requestGenerationRef.current === reloadGeneration
            ) {
              setCapturing(false);
            }
          });
        } else {
          void captureAndLoadPlaces(category);
        }
      } else if (details.message.toLowerCase().includes("closer place")) {
        setPlacesError(details.message);
      }
      toast.error(details.message);
    } finally {
      if (
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation
      ) {
        mutationInFlightRef.current = false;
        setBusy(null);
      }
    }
  };

  useLocalOnboardingActionHandler(
    "location.nearby_check_in",
    async (slots, context) => {
      if (!ownerId || !vaultOwnerToken || context?.signal?.aborted)
        return {
          status: "blocked",
          summary: vaultUnlockPrompt("to find nearby places."),
        };
      const expectedOwnerEpoch = ownerEpochRef.current;
      // Use the exact completed provider read. A React effect may still hold the
      // previous search while this promise resolves.
      const observed = await captureAndLoadPlaces();
      if (
        ownerEpochRef.current !== expectedOwnerEpoch ||
        context?.signal?.aborted
      )
        return { status: "blocked", summary: "The search was interrupted." };
      if (!observed)
        return {
          status: "blocked",
          summary:
            "A fresh nearby search could not finish. Review Location access and try again.",
        };
      const venueType = String(slots.venue_type || "all");
      const count = Number(slots.count || "10");
      const candidates = observed
        .filter(
          (place) =>
            venueType === "all" ||
            place.primaryType === venueType ||
            place.primaryType?.endsWith(`_${venueType}`),
        )
        .slice(0, count);
      const observedAt = new Date().toISOString();
      return {
        status: "succeeded",
        summary: candidates.length
          ? candidates
              .map(
                (place, index) => `${index + 1}. ${place.name || place.text}`,
              )
              .join("\n")
          : "No matching places were returned nearby. Try another category or search on this screen.",
        data: {
          command_observations: candidates.map((place) => ({
            reference: `candidate_${crypto.randomUUID().replaceAll("-", "")}`,
            kind: "place",
            id: place.placeId,
            name: (place.name || place.text).slice(0, 120),
            observed_at: observedAt,
          })),
        },
      };
    },
    {
      prepare: () => ({
        status: "ready",
        binding: { owner: ownerId, read: "nearby_places" },
        summary:
          "Find current nearby places. This does not publish a check-in.",
      }),
    },
  );

  useLocalOnboardingActionHandler(
    "location.confirm_nearby_check_in",
    async (_slots, context) => {
      const binding = context?.preparedBinding as
        NearbyCommandBinding | undefined;
      if (
        !ownerId ||
        !vaultOwnerToken ||
        !binding ||
        !context?.operationId ||
        !context.humanConfirmationToken
      )
        return {
          status: "blocked",
          summary:
            "Review this place and Nearby visibility before checking in.",
        };
      if (mutationInFlightRef.current)
        return {
          status: "blocked",
          summary: "A check-in is already finishing. Review its result first.",
        };
      const expectedOwnerEpoch = ownerEpochRef.current;
      const generation = ++presenceMutationGenerationRef.current;
      presenceReadGenerationRef.current += 1;
      mutationInFlightRef.current = true;
      setBusy("check-in");
      const current = () =>
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation;
      let accuracyUnavailable = false;
      try {
        const completed = await performNearbyCheckIn({
          placeId: binding.placeId,
          durationMinutes: binding.durationMinutes,
          allowConnectionRequests: binding.allowConnectionRequests,
          consentAccepted: true,
          consentVersion: binding.consentVersion,
          operationId: context.operationId,
          signal: context.signal,
          current,
          capture: async (forceNew) => {
            const point = await captureCurrentPosition(forceNew
              ? { maxAgeMs: 0, requireMeasurement: true, fastNetworkFallback: true }
              : { fresh: true, requireMeasurement: true, fastNetworkFallback: true });
            if (!hasCheckInAccuracy(point)) {
              accuracyUnavailable = true;
              throw Error(
                "A precise location reading is needed before check-in.",
              );
            }
            return point;
          },
          save: (point) =>
            OneLocationService.checkInNearby({
              vaultOwnerToken,
              placeId: binding.placeId,
              point,
              durationMinutes: binding.durationMinutes,
              consentAccepted: true,
              allowConnectionRequests: binding.allowConnectionRequests,
              commandOperationId: context.operationId,
              consentVersion: binding.consentVersion,
            }),
        });
        setPoint(completed.point);
        publishState(completed.state);
        setViewState(completed.state.presence ? "active" : "setup");
        setCompletedCheckIn(null);
        setAddTimeOpen(false);
        setAddTimeBusy(null);
        setAutomaticPlaces([]);
        setDiscoveryIncomplete(false);
        setSearchResults([]);
        setSelectedPlaceId("");
        setSearch("");
        trackOneLocationJourneyAction({
          action: "nearby_check_in_result",
          result: "success",
          routeId: "one_location_check_in",
          entrySurface: "agent",
        });
        recordLiveActivity({ kind: "checked_in" }); // The binding's placeLabel may carry an address.
        return {
          status: "succeeded",
          summary: `Check-in saved at ${binding.placeLabel} for ${binding.durationMinutes} minutes.`,
        };
      } catch (error) {
        if (current() && !context.signal?.aborted) {
          trackOneLocationJourneyAction({
            action: "nearby_check_in_result",
            result: accuracyUnavailable ? "expected_error" : "error",
            routeId: "one_location_check_in",
            entrySurface: "agent",
          });
        }
        return {
          status: "failed",
          summary: OneLocationService.nearbyCheckInErrorDetails(error).message,
        };
      } finally {
        if (current()) {
          mutationInFlightRef.current = false;
          setBusy(null);
        }
      }
    },
    {
      prepare: (slots, choice, resources) =>
        prepareNearbyCommand({
          owner: ownerId,
          slots,
          choice,
          resources,
          candidates: [...automaticPlacesRef.current, ...searchResults].map(
            (place) => ({
              placeId: place.placeId,
              name: place.name || place.text,
            }),
          ),
          currentPresence: state.presence?.checkedInAt || null,
          details: (placeId) =>
            OneLocationService.placeDetails({
              vaultOwnerToken: vaultOwnerToken || "",
              placeId,
            }),
        }),
    },
  );

  /**
   * Decide whether the checked-out venue is worth offering to Saved Places.
   *
   * Silent on every "no": a locked vault, a read failure, or a place already
   * saved within {@link SAVED_LOCATION_DUPLICATE_RADIUS_METERS} all just skip
   * the banner. This runs after a checkout the person already saw succeed, so
   * a follow-up nicety must never produce an error toast of its own.
   */
  const offerSavePlace = useCallback(
    async (candidate: SavePlaceCandidate | null) => {
      if (!candidate || !ownerId || !vaultKey || !vaultOwnerToken) return;
      const generation = savePlaceGenerationRef.current;
      try {
        const existing = await loadSavedLocations({
          userId: ownerId,
          vaultKey,
          vaultOwnerToken,
        });
        if (savePlaceGenerationRef.current !== generation) return;
        if (findDuplicateSavedLocation(existing, candidate)) return;
        setSavePlaceCandidateState(candidate);
      } catch {
        // Reading Saved Places is best-effort here. If it fails we simply do
        // not offer, rather than reporting a second failure for something the
        // person never asked for.
      }
    },
    [ownerId, vaultKey, vaultOwnerToken],
  );

  const saveSelectedPlaceAsFavorite = async () => {
    const target = placePoint(selectedPlace);
    if (
      !selectedPlace ||
      !target ||
      !ownerId ||
      !vaultKey ||
      !vaultOwnerToken ||
      savingSelectedFavorite
    ) {
      return;
    }
    const placeId = selectedPlace.placeId;
    if (savedFavoritePlaceIds[placeId]) return;
    const label =
      selectedPlace.name?.trim() ||
      shortRatingPlaceName(selectedPlace.text) ||
      "Saved place";
    const expectedOwnerEpoch = ownerEpochRef.current;
    setSavingSelectedFavorite(true);
    try {
      let address = selectedPlace.address?.trim() || null;
      let placeCategory = selectedPlace.category
        ? checkedInPlaceCategory([selectedPlace.category])
        : null;
      if ((!address || !placeCategory) && placeId) {
        try {
          const details = await OneLocationService.placeDetails({
            vaultOwnerToken,
            placeId,
          });
          if (!address) {
            address = details.label?.trim() || null;
          }
          if (!placeCategory) {
            placeCategory = checkedInPlaceCategory(details.categories);
          }
        } catch {
          // Proceed with the coordinates and display name we already have.
        }
      }
      if (ownerEpochRef.current !== expectedOwnerEpoch) return;
      await addSavedLocation({
        context: { userId: ownerId, vaultKey, vaultOwnerToken },
        input: {
          category: "other",
          label,
          placeName: label,
          placeId,
          placeCategory,
          address,
          addressBase: address,
          latitude: target.latitude,
          longitude: target.longitude,
        },
      });
      if (ownerEpochRef.current !== expectedOwnerEpoch) return;
      setSavedFavoritePlaceIds((current) => ({ ...current, [placeId]: true }));
      toast.success(`Saved ${label} to Favorite Places.`);
    } catch (error) {
      if (ownerEpochRef.current !== expectedOwnerEpoch) return;
      if (error instanceof DuplicateSavedLocationError) {
        setSavedFavoritePlaceIds((current) => ({ ...current, [placeId]: true }));
        toast.info(`${label} is already in Favorite Places.`);
      } else {
        toast.error("Couldn’t save this place right now. Try again.");
      }
    } finally {
      if (ownerEpochRef.current === expectedOwnerEpoch) {
        setSavingSelectedFavorite(false);
      }
    }
  };

  const saveCheckedOutPlace = async () => {
    if (
      !savePlaceCandidateState ||
      !ownerId ||
      !vaultKey ||
      !vaultOwnerToken ||
      savingPlace
    ) {
      return;
    }
    const candidate = savePlaceCandidateState;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const generation = savePlaceGenerationRef.current;
    const current = () => ownerEpochRef.current === expectedOwnerEpoch &&
      savePlaceGenerationRef.current === generation;
    setSavingPlace(true);
    try {
      let placeCategory = candidate.placeCategory;
      if (!placeCategory && candidate.placeId) {
        try {
          const details = await OneLocationService.placeDetails({
            vaultOwnerToken,
            placeId: candidate.placeId,
          });
          placeCategory = checkedInPlaceCategory(details.categories);
        } catch {
          // Saving remains available when venue enrichment is unavailable.
        }
      }
      if (!current()) return;
      let address = candidate.address;
      if (!address) {
        // Name-only responses still save a usable address before the next view.
        try {
          const place = await OneLocationService.reverseGeocode({
            vaultOwnerToken,
            lat: candidate.latitude,
            lng: candidate.longitude,
          });
          address = place.formattedAddress?.trim() || null;
        } catch {
          // Preserve the save when the provider is unavailable; Settings retries.
        }
      }
      if (!current()) return;
      await addSavedLocation({
        context: { userId: ownerId, vaultKey, vaultOwnerToken },
        input: {
          // Pinned to "other" rather than `defaultSavedLocationCategory`, which
          // returns "home" whenever no home is set yet. A venue you checked out
          // of is not your home, and silently filing the first one as Home
          // would be a wrong answer that is tedious to undo.
          category: "other",
          savedFrom: "check_in",
          label: candidate.label,
          placeName: candidate.label,
          placeId: candidate.placeId,
          placeCategory,
          address,
          addressBase: address,
          checkedInAt: candidate.checkedInAt,
          latitude: candidate.latitude,
          longitude: candidate.longitude,
        },
      });
      if (!current()) return;
      toast.success("Saved.");
      setCompletedCheckIn((current) =>
        current ? { ...current, saved: true, saveError: null } : current,
      );
      setSavePlaceCandidateState(null);
    } catch (error) {
      if (!current()) return;
      if (error instanceof DuplicateSavedLocationError) {
        // Saved from somewhere else between the offer and the tap. The intent
        // is satisfied either way, so retire the banner without an error.
        setCompletedCheckIn((current) =>
          current ? { ...current, saved: true, saveError: null } : current,
        );
        setSavePlaceCandidateState(null);
        return;
      }
      setCompletedCheckIn((current) =>
        current
          ? { ...current, saveError: "Couldn't save this place." }
          : current,
      );
      toast.error("Couldn't save this place.");
    } finally {
      if (current()) setSavingPlace(false);
    }
  };

  const addTime = async (incrementMinutes: 30 | 60) => {
    if (!ownerId || !vaultOwnerToken || mutationInFlightRef.current) return;
    const ownerToken = vaultOwnerToken;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const generation = ++presenceMutationGenerationRef.current;
    presenceReadGenerationRef.current += 1;
    mutationInFlightRef.current = true;
    setAddTimeBusy(incrementMinutes);
    setBusy(`add-time:${incrementMinutes}`);
    try {
      const next = await OneLocationService.extendNearbyPresence({
        vaultOwnerToken: ownerToken,
        incrementMinutes,
      });
      if (
        ownerEpochRef.current !== expectedOwnerEpoch ||
        presenceMutationGenerationRef.current !== generation
      ) {
        return;
      }
      publishState(next);
      if (next.presence) {
        setViewState("active");
      } else {
        setViewState("completed");
        setCompletedCheckIn({
          placeLabel: state.presence?.placeLabel ?? null,
          reason: "ended",
          saved: false,
          saveError: null,
          rateable: null,
          rating: null,
          ratingSaved: false,
          ratingError: null,
        });
      }
      setAddTimeOpen(false);
      toast.success(
        incrementMinutes === 60 ? "1 hour added." : "30 minutes added.",
      );
    } catch {
      if (
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation
      ) {
        toast.error("Couldn't add time.");
      }
    } finally {
      if (
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation
      ) {
        mutationInFlightRef.current = false;
        setAddTimeBusy(null);
        setBusy(null);
      }
    }
  };

  const finishCompletedCheckIn = () => {
    setCompletedCheckIn(null);
    setSavePlaceCandidateState(null);
    setRatingNote("");
    setViewState("setup");
    onOpenChange(false);
  };

  /**
   * Save the star rating, and the note if there is a vault to put it in.
   *
   * The two halves go to different places on purpose. The star reaches the
   * server, because an average and one-vote-per-place cannot be computed on a
   * device. The note stays in the owner's vault, client-side encrypted, and
   * the rating endpoint has no field for it to arrive in -- free text about a
   * named business, sitting in plaintext beside a venue and a timestamp, is a
   * movement log with commentary.
   *
   * A locked vault therefore costs the note and nothing else.
   */
  const saveVisitRating = async () => {
    const rateable = completedCheckIn?.rateable;
    const rating = completedCheckIn?.rating;
    if (!rateable || !rating || !vaultOwnerToken || savingRating) return;
    const ownerToken = vaultOwnerToken;
    const note = ratingNote.trim();
    setSavingRating(true);
    try {
      await OneLocationService.ratePlace({
        vaultOwnerToken: ownerToken,
        placeId: rateable.placeId,
        rating,
        consentVersion: PLACE_RATING_CONSENT_VERSION,
      });
      if (note && ownerId && vaultKey) {
        // Best-effort, and deliberately after the rating: a vault write that
        // fails must not lose the star the person already chose.
        await recordVisitNote({
          context: { userId: ownerId, vaultKey, vaultOwnerToken: ownerToken },
          entry: {
            placeId: rateable.placeId,
            label: rateable.placeLabel ?? "",
            rating,
            note,
            visitedAt: rateable.visitedAt ?? null,
          },
        }).catch(() => undefined);
      }
      setCompletedCheckIn((current) =>
        current
          ? { ...current, ratingSaved: true, ratingError: null }
          : current,
      );
      trackVisitRated({
        route_id: "one_location_check_in",
        result: "success",
        stars: rating,
        has_note: Boolean(note),
        has_place_id: Boolean(rateable.googleReviewUrl),
      });
      toast.success("Rated.");
    } catch {
      // The stars stay set. Clearing somebody's input because the network
      // failed is how a retry becomes a re-decision.
      setCompletedCheckIn((current) =>
        current
          ? { ...current, ratingError: "Couldn't save your rating." }
          : current,
      );
      trackVisitRated({
        route_id: "one_location_check_in",
        result: "error",
        stars: rating,
        has_note: Boolean(note),
        has_place_id: Boolean(rateable.googleReviewUrl),
      });
    } finally {
      setSavingRating(false);
    }
  };

  const checkout = async (
    context?: LocalOnboardingActionContext,
  ): Promise<LocalOnboardingActionResult> => {
    if (!ownerId || !vaultOwnerToken || mutationInFlightRef.current)
      return {
        status: "blocked",
        summary:
          vaultUnlockPrompt("and wait for the current Nearby operation to finish."),
      };
    const binding = context?.preparedBinding as
      NearbyCheckoutBinding | undefined;
    if (
      context &&
      (!context.operationId ||
        binding?.owner !== ownerId ||
        !context.humanConfirmationToken)
    )
      return {
        status: "blocked",
        summary: "Review the current Nearby check-in before ending it.",
      };
    const ownerToken = vaultOwnerToken;
    // Snapshot the anchor before checkout clears the presence record.
    const savedPlaceOffer = savePlaceCandidate(state.presence, [
      ...automaticPlacesRef.current,
      ...searchResults,
    ]);
    const savePlaceGeneration = savePlaceGenerationRef.current;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const generation = ++presenceMutationGenerationRef.current;
    presenceReadGenerationRef.current += 1;
    mutationInFlightRef.current = true;
    setBusy("checkout");
    const current = () =>
      ownerEpochRef.current === expectedOwnerEpoch &&
      presenceMutationGenerationRef.current === generation;
    try {
      const next = await performNearbyCheckout({
        binding,
        operationId: context?.operationId,
        signal: context?.signal,
        current,
        save: () =>
          OneLocationService.checkoutNearby({
            vaultOwnerToken: ownerToken,
            ...(context?.operationId
              ? {
                  commandOperationId: context.operationId,
                  presenceId: binding!.presenceId,
                  presenceVersion: binding!.presenceVersion,
                }
              : {}),
          }),
      });
      if (
        ownerEpochRef.current !== expectedOwnerEpoch ||
        presenceMutationGenerationRef.current !== generation
      ) {
        return {
          status: "blocked",
          summary: "Your account changed. Review Nearby after unlocking.",
        };
      }
      publishState(next);
      if (context) {
        setViewState(next.presence ? "active" : "setup");
        return {
          status: "succeeded",
          summary: next.presence
            ? "The earlier checkout is complete. A newer Nearby check-in is active."
            : binding?.presenceId
              ? "That Nearby check-in has ended."
              : "You have no active Nearby check-in.",
        };
      }
      setViewState("completed");
      setCompletedCheckIn({
        placeLabel:
          next.reviewPrompt?.placeLabel ??
          savedPlaceOffer?.label ??
          state.presence?.placeLabel ??
          null,
        reason: "left",
        saved: false,
        saveError: null,
        // The server names the place it just closed the visit on. The client
        // never held a place id -- the presence payload carries a label and a
        // point and nothing else -- so guessing one here would be how a Google
        // review ends up attached to the wrong venue.
        rateable: next.reviewPrompt ?? null,
        rating: null,
        ratingSaved: false,
        ratingError: null,
      });
      setRatingNote("");
        setAllowConnectionRequests(false);
      setAddTimeOpen(false);
      setAddTimeBusy(null);
      toast.success("Check-in ended.");
      if (savePlaceGenerationRef.current === savePlaceGeneration) {
        void offerSavePlace(savedPlaceOffer);
      }
      return {
        status: "succeeded",
        summary: "Your Nearby check-in has ended.",
      };
    } catch (error) {
      if (
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation
      ) {
        if (!context)
          toast.error(
            "Couldn't end the check-in. You may still be visible nearby.",
          );
      }
      return {
        status: "failed",
        summary:
          error instanceof Error
            ? error.message
            : "Checkout could not be verified. Review Nearby before trying again.",
      };
    } finally {
      if (
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation
      ) {
        mutationInFlightRef.current = false;
        setBusy(null);
      }
    }
  };

  useLocalOnboardingActionHandler(
    "location.checkout_nearby",
    (_slots, context) => {
      if (!context)
        return {
          status: "blocked",
          summary: "Review the current Nearby check-in first.",
        };
      return checkout(context);
    },
    {
      prepare: () =>
        prepareNearbyCheckout({
          owner: ownerId,
          read: () =>
            OneLocationService.getNearbyPresence({
              vaultOwnerToken: vaultOwnerToken || "",
            }),
        }),
    },
  );

  const connect = async (attendee: OneLocationNearbyAttendee) => {
    if (
      !ownerId ||
      !vaultOwnerToken ||
      busy !== null ||
      mutationInFlightRef.current
    ) {
      return;
    }
    const ownerToken = vaultOwnerToken;
    const expectedOwnerEpoch = ownerEpochRef.current;
    const generation = ++presenceMutationGenerationRef.current;
    presenceReadGenerationRef.current += 1;
    mutationInFlightRef.current = true;
    const key = `connect:${attendee.participantAlias}`;
    setBusy(key);
    try {
      const result = await OneLocationService.requestNearbyConnection({
        vaultOwnerToken: ownerToken,
        participantAlias: attendee.participantAlias,
      });
      if (
        ownerEpochRef.current !== expectedOwnerEpoch ||
        presenceMutationGenerationRef.current !== generation
      ) {
        return;
      }
      setState((current) => {
        const next = {
          ...current,
          attendees: current.attendees.map((item) =>
            item.participantAlias === attendee.participantAlias
              ? { ...item, relationship: result.relationship }
              : item,
          ),
        };
        onStateChange?.(next);
        return next;
      });
      toast.success("Connection request sent.");
    } catch {
      if (
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation
      ) {
        toast.error(
          "That person may no longer be nearby. Refreshing the list.",
        );
        setBusy(null);
        mutationInFlightRef.current = false;
        void loadPresence(true, expectedOwnerEpoch);
      }
    } finally {
      if (
        ownerEpochRef.current === expectedOwnerEpoch &&
        presenceMutationGenerationRef.current === generation
      ) {
        mutationInFlightRef.current = false;
        setBusy(null);
      }
    }
  };

  const openRecoverySettings = async () => {
    if (!locationRecovery || busy !== null) return;
    setBusy("settings");
    try {
      if (locationRecovery === "location-settings") {
        await OneLocationService.openLocationSettings();
      } else {
        await OneLocationService.openAppSettings();
      }
    } catch {
      toast.error("Settings could not be opened. Please open them manually.");
    } finally {
      setBusy(null);
    }
  };

  const hasDraft =
    (viewState === "setup" &&
      (search.length > 0 || selectedPlaceId !== "" || category !== "all" ||
        durationMinutes !== resolvedInitialDuration || allowConnectionRequests)) ||
    (viewState === "completed" && completedCheckIn?.rateable &&
      !completedCheckIn.ratingSaved && (completedCheckIn.rating !== null || ratingNote.length > 0));
  const emptyResults = point && !capturing && !searching && !placesError && !places.length;

  // Deliberately NOT modal, and deliberately without a scrim.
  //
  // Check-in is a question about the map -- "which of these nearby places are
  // you at?" -- so the map has to stay readable and pannable to answer it. The
  // map already proves that intent elsewhere: it publishes camera padding from
  // this sheet's own rect so the pins stay framed above it. A modal sheet
  // contradicted that with a `fixed inset-0 z-[711] touch-none` scrim over the
  // whole screen, which blurred the very map it was asking about and left the
  // map's close X, Locate and Check-in controls visible but completely
  // untappable underneath it.
  //
  // Outside interactions are swallowed instead of dismissing, so panning or
  // zooming to find a place cannot close the sheet mid-answer. That makes the
  // close X the dismissal, which is why it needed a real 44px target (see
  // SheetContent).
  return (
    <>
      <Sheet modal={false} open={open && presentationReady} onOpenChange={onOpenChange}>
        <TaskSheetContent data-location-type-scale="connect" data-location-type-context="overlay"
          side="bottom"
          // Handle-only, not the whole body.
          //
          // This sheet owns an inner scroll container (see below), so its own
          // `scrollTop` never leaves 0 — and the body-drag rule engages on
          // exactly that condition. Enabled for the body, every downward swipe
          // over the place list would have dismissed the sheet instead of
          // scrolling it. `contentDragDismiss={false}` leaves the handle as the
          // only drag surface: the phone gets the native grab-and-pull it
          // expects, the list scrolls, and dismissal still leaves the map
          // standing with its "Check in" pill to re-open.
          //
          // The panel used to pass `dragDismiss={false}`, which switched the
          // gesture off AND took the grab handle with it — a phone bottom sheet
          // with no affordance to put it away.
          contentDragDismiss={false}
          showOverlay={false}
          portalContainer={portalContainer}
          onCloseButtonClick={onExit}
          onEscapeKeyDown={(event) => {
            if (!hasDraft) return;
            event.preventDefault();
            if (!event.repeat) toast.info("Your edits are still here. Choose Close to discard them.");
          }}
          onInteractOutside={(event) => event.preventDefault()}
          // The map is a native view below the WebView, so a tap that lands on it
          // never reaches Radix as a normal outside-pointer event on some
          // platforms and does on others. Refusing both keeps dismissal identical
          // on web and on device instead of platform-dependent.
          onPointerDownOutside={(event) => event.preventDefault()}
          // Stop short of the map header and nearby legend pill instead of the
          // default 85dvh. With the scrim gone the controls behind are live
          // again, so the sheet must not cover them: max(1rem, safe-top) + 11rem
          // clears the 56px control row + 16px gap + every legend state (up to
          // 80px in the checked-in summary / 76px in 3-line venue focus) with at
          // least 24px of breathing room on both web (safe-top=0) and notched
          // phones. Phone-only; the md rail sets max-h-none.
          //
          // The desktop rail width comes from the shared constant so the browser
          // contract that asserts the map keeps the majority of the viewport is
          // measuring the number that actually ships.
          style={
            {
              "--check-in-rail-width": `${CHECK_IN_PANEL_DESKTOP_WIDTH_REM}rem`,
            } as CSSProperties
          }
          className={cn(sheetStyles.rail, "max-h-[calc(100dvh-max(1rem,env(safe-area-inset-top))-11rem-var(--kb-height,0px))] md:inset-y-0 md:left-auto md:right-0 md:h-full md:max-h-none md:w-[var(--check-in-rail-width)] md:border-l md:border-t-0 md:data-[state=closed]:slide-out-to-right md:data-[state=open]:slide-in-from-right", portalContainer && cn(sheetStyles.framedRail, "absolute max-h-[calc(100%-12rem-var(--kb-height,0px))] md:max-h-none"))}
          data-testid="one-location-nearby-check-in-sheet"
          data-one-location-nearby-check-in-sheet=""
          aria-describedby={undefined}
        >
          {/* No build-stage badge. "Preview" reported how finished the FEATURE
            is, which is a fact about our roadmap, not about the person or the
            decision in front of them — and it sat in the highest-priority slot
            on the screen, beside the title. Admission to nearby check-in is
            already gated by a build flag and a server cohort, so nobody
            reaches this sheet who was not meant to. */}
          <SheetHeader className="border-b border-border/60 px-5 pb-4 pt-5 sm:pt-6">
            <div className="flex min-h-9 flex-col justify-center gap-1">
              <SheetTitle asChild>
                <h1 className={CHECK_IN_DRAWER_TITLE_CLASSNAME}>
                  Check in nearby
                </h1>
              </SheetTitle>
              {!state.presence && viewState !== "completed" ? (
                <SheetDescription className="sr-only">
                  Let people checked in nearby know you&apos;re here.
                </SheetDescription>
              ) : null}
            </div>
          </SheetHeader>

          <TaskSurfaceBody className={sheetStyles.body}>
            {rendererAccess}
            {(() => {
              void pauseResumeRev;
              const accountPaused = Boolean(
                ownerId &&
                  typeof LocationAccountSettingsResource.peek === "function" &&
                  LocationAccountSettingsResource.peek(ownerId).settings?.is_paused,
              );
              const localPaused = Boolean(
                ownerId && readOneLocationControlState(ownerId).paused,
              );
              if (!accountPaused && !localPaused) return null;
              return (
                <div
                  role="status"
                  data-testid="one-location-check-in-paused-banner"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200"
                >
                  <span>Location updates are paused. Resume updates to check in.</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 rounded-full px-3 text-xs"
                    disabled={resumingPausedUpdates}
                    onClick={() => {
                      if (!ownerId || resumingPausedUpdates) return;
                      setResumingPausedUpdates(true);
                      updateOneLocationControlState(ownerId, (current) => ({
                        ...current,
                        paused: false,
                        selfPreviewEnabled: true,
                      }));
                      const prev =
                        typeof LocationAccountSettingsResource.peek === "function"
                          ? LocationAccountSettingsResource.peek(ownerId).settings
                          : null;
                      if (prev?.is_paused) {
                        LocationAccountSettingsResource.write(ownerId, {
                          ...prev,
                          is_paused: false,
                          paused_until: null,
                        });
                      }
                      void (vaultOwnerToken && prev?.is_paused
                        ? resumeLocationUpdates(vaultOwnerToken)
                            .then((updated) => {
                              LocationAccountSettingsResource.write(ownerId, updated);
                            })
                            .catch(() => undefined)
                        : Promise.resolve()
                      ).finally(() => {
                        setResumingPausedUpdates(false);
                        setPauseResumeRev((value) => value + 1);
                      });
                    }}
                  >
                    {resumingPausedUpdates ? "Resuming…" : "Resume"}
                  </Button>
                </div>
              );
            })()}
            <p data-location-type-role="helper" className="sr-only" aria-live="polite" aria-atomic="true">
              {state.presence
                ? `Checked in. ${state.attendees.length} ${
                    state.attendees.length === 1 ? "person" : "people"
                  } nearby.`
                : "Not checked in nearby."}
            </p>
            {loadingPresence && !state.presence ? (
              <div data-location-type-role="row-description" className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Checking your current status…
              </div>
            ) : null}

            {presenceLoadError && !state.presence ? (
              <div
                className="mb-4 rounded-2xl border border-destructive/20 bg-destructive/10 p-3"
                role="alert"
              >
                <p data-location-type-role="row-description" className="text-sm text-destructive">{presenceLoadError}</p>
                <Button data-location-type-role="compact-action"
                  type="button"
                  size="compact"
                  variant="secondary"
                  className="mt-2"
                  disabled={loadingPresence}
                  onClick={() => void retryPresenceLoad()}
                >
                  {loadingPresence ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : null}
                  Retry status
                </Button>
              </div>
            ) : null}

            {viewState === "completed" ? (
              <div
                className="space-y-4"
                data-testid="nearby-presence-completed"
              >
                <section className="rounded-[18px] border border-border/60 bg-card p-4">
                  <div className="flex items-start gap-3">
                    <span
                      className={cn(
                        "mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full",
                        SUCCESS_ROLE.tile,
                        SUCCESS_ROLE.glyph,
                      )}
                      aria-hidden="true"
                    >
                      <Check className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2 data-location-type-role="section-heading" className={CHECK_IN_SUBSECTION_TITLE_CLASSNAME}>
                        Check-in ended
                      </h2>
                      {completedCheckIn?.placeLabel ? (
                        <p data-location-type-role="row-title" className="mt-0.5 truncate text-sm font-medium">
                          {completedCheckIn.placeLabel}
                        </p>
                      ) : null}
                      <p data-location-type-role="row-description" className="mt-0.5 text-sm text-muted-foreground">
                        {completionCopy(completedCheckIn?.reason)}
                      </p>
                      {completedCheckIn?.saved ? (
                        <p data-location-type-role="helper" className="mt-2 text-xs font-medium text-muted-foreground">
                          Saved for next time.
                        </p>
                      ) : null}
                      {completedCheckIn?.saveError ? (
                        <p data-location-type-role="helper"
                          className="mt-2 text-xs font-medium text-destructive"
                          role="alert"
                        >
                          {completedCheckIn.saveError}
                        </p>
                      ) : null}
                    </div>
                  </div>
                </section>
                {completedCheckIn?.rateable ? (
                  <section
                    className="space-y-3"
                    data-testid="nearby-visit-rating"
                  >
                    <div className="min-w-0">
                      <h2 data-location-type-role="section-heading"
                        id={VISIT_RATING_HEADING_ID}
                        className={cn(
                          CHECK_IN_SECTION_TITLE_CLASSNAME,
                          "line-clamp-2 break-words text-pretty",
                        )}
                      >
                        {(() => {
                          const shortName = shortRatingPlaceName(
                            completedCheckIn.placeLabel ??
                              completedCheckIn.rateable?.placeLabel ??
                              null,
                          );
                          return shortName
                            ? `How was ${shortName}?`
                            : "How was it?";
                        })()}
                      </h2>
                      {(() => {
                        const fullLabel =
                          completedCheckIn.placeLabel?.trim() || null;
                        const shortName = shortRatingPlaceName(fullLabel);
                        if (!fullLabel || !shortName || fullLabel === shortName)
                          return null;
                        return (
                          <p data-location-type-role="row-description" className="mt-1 line-clamp-2 break-words text-xs leading-4 text-muted-foreground">
                            {fullLabel}
                          </p>
                        );
                      })()}
                    </div>

                    <StarRatingInput
                      labelledBy={VISIT_RATING_HEADING_ID}
                      value={completedCheckIn.rating}
                      disabled={savingRating || completedCheckIn.ratingSaved}
                      onChange={(next) =>
                        setCompletedCheckIn((current) =>
                          current
                            ? { ...current, rating: next, ratingError: null }
                            : current,
                        )
                      }
                    />

                    {/* One slot, one height, whatever is in it. The map reads
                        this sheet's rect and republishes its camera padding on
                        every height change, so a pane that grows as you use it
                        settles the camera three times for one interaction. */}
                    <div className={CHECK_IN_RATING_COMPOSER_CLASSNAME}>
                      {completedCheckIn.ratingSaved ? (
                        <p data-location-type-role="row-description" className="text-sm text-muted-foreground">
                          {completedCheckIn.rateable.googleReviewUrl
                            ? "Opens Google Maps — you'll type it there."
                            : "Saved to your places."}
                        </p>
                      ) : completedCheckIn.rating ? (
                        <>
                          <Label data-location-type-role="form-label"
                            htmlFor={VISIT_RATING_NOTE_ID}
                            className="sr-only"
                          >
                            Add a note (optional)
                          </Label>
                          <Textarea data-location-type-role="input"
                            id={VISIT_RATING_NOTE_ID}
                            rows={2}
                            maxLength={CHECK_IN_NOTE_MAX_LENGTH}
                            disabled={savingRating}
                            placeholder="Anything worth remembering"
                            className={CHECK_IN_NOTE_TEXTAREA_CLASSNAME}
                            value={ratingNote}
                            onChange={(event) =>
                              setRatingNote(event.target.value)
                            }
                          />
                          {ratingNote.length >=
                          CHECK_IN_NOTE_COUNTER_VISIBLE_AT ? (
                            <p data-location-type-role="helper"
                              aria-live="polite"
                              className="mt-1 text-right text-xs tabular-nums text-muted-foreground"
                            >
                              {CHECK_IN_NOTE_MAX_LENGTH - ratingNote.length}{" "}
                              left
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <p
                          id="nearby-visit-rating-hint"
                          data-location-type-role="row-description"
                          className="text-sm text-muted-foreground"
                        >
                          Tap a star to save your rating. {PLACE_RATING_PRIVACY_LINE}
                        </p>
                      )}
                    </div>

                    {completedCheckIn.ratingError ? (
                      <p data-location-type-role="helper"
                        className="text-xs font-medium text-destructive"
                        role="alert"
                      >
                        {completedCheckIn.ratingError}
                      </p>
                    ) : null}
                  </section>
                ) : null}

                {completedCheckIn?.rateable && !completedCheckIn.ratingSaved ? (
                  <FlowActionGroup
                    stacked
                    secondary={
                      <Button
                        type="button"
                        variant="link"
                        disableHoverRipple
                        size="standard"
                        className="rounded-full text-muted-foreground"
                        onClick={finishCompletedCheckIn}
                      >
                        Not now
                      </Button>
                    }
                    primary={
                      <Button
                        type="button"
                        size="prominent"
                        disabled={!completedCheckIn.rating}
                        aria-describedby={
                          !completedCheckIn.rating
                            ? "nearby-visit-rating-hint"
                            : undefined
                        }
                        isLoading={savingRating}
                        onClick={() => void saveVisitRating()}
                      >
                        Save
                      </Button>
                    }
                  />
                ) : completedCheckIn?.ratingSaved &&
                  completedCheckIn.rateable?.googleReviewUrl ? (
                  /* An anchor, not `window.open`: on iOS Capacitor cancels
                     the top-level navigation and hands it to
                     `UIApplication.open`, which honours the universal link
                     into the Maps app; on Android it becomes an
                     `Intent.ACTION_VIEW`. `_blank` is dropped on native
                     because this app never enables multiple windows. */
                  <FlowActionGroup
                    stacked
                    secondary={
                      <Button
                        type="button"
                        variant="link"
                        disableHoverRipple
                        size="standard"
                        className="rounded-full text-muted-foreground"
                        onClick={finishCompletedCheckIn}
                      >
                        Done
                      </Button>
                    }
                    primary={
                      <Button asChild size="prominent">
                        <a
                          href={completedCheckIn.rateable.googleReviewUrl}
                          target={isNative() ? undefined : "_blank"}
                          rel="noopener noreferrer"
                          onClick={() => trackReviewHandoffOpened()}
                        >
                          Also post on Google
                        </a>
                      </Button>
                    }
                  />
                ) : (
                  <Button data-location-type-role="primary-action"
                    type="button"
                    size="prominent"
                    className="w-full"
                    onClick={finishCompletedCheckIn}
                  >
                    Done
                  </Button>
                )}
                {savePlaceCandidateState && !completedCheckIn?.saved ? (
                  <Button data-location-type-role="utility-action"
                    type="button"
                    variant="link"
                    disableHoverRipple
                    size="standard"
                    className="w-full rounded-full text-muted-foreground"
                    isLoading={savingPlace}
                    onClick={() => void saveCheckedOutPlace()}
                  >
                    <Star className="h-4 w-4" />
                    Save for faster check-ins
                  </Button>
                ) : null}
              </div>
            ) : viewState === "loading" ||
              (loadingPresence && !state.presence) ? null : state.presence ? (
              <div className="space-y-4" data-testid="nearby-presence-active">
                <section className="rounded-[18px] border border-border/60 bg-card p-4">
                  <div className="flex items-start gap-3">
                    <span
                      className={cn(
                        "mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full",
                        SUCCESS_ROLE.tile,
                        SUCCESS_ROLE.glyph,
                      )}
                      aria-hidden="true"
                    >
                      <Check className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2 data-location-type-role="section-heading" className={CHECK_IN_SUBSECTION_TITLE_CLASSNAME}>
                        You’re checked in
                      </h2>
                      <p data-location-type-role="row-title"
                        className="mt-0.5 break-words text-sm font-medium leading-5"
                        title={state.presence.placeLabel || undefined}
                      >
                        {state.presence.placeLabel || "Your place"}
                      </p>
                      <p data-location-type-role="row-description" className="mt-0.5 text-sm text-muted-foreground">
                        {[
                          timeLeftLabel(state.presence.expiresAt),
                          peopleNearbyLabel(state.attendees.length),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      <p data-location-type-role="row-description" className="mt-1 text-xs text-muted-foreground">
                        {state.presence.allowConnectionRequests
                          ? "People nearby see your name. Connection requests are allowed."
                          : "People nearby see your name. Connection requests are off."}
                      </p>
                      {movedAway ? (
                        <p
                          className="mt-2 flex items-start gap-1.5 text-xs leading-4 text-muted-foreground"
                          data-testid="nearby-active-drift"
                        >
                          <LocateFixed
                            className="mt-px h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span data-location-type-role="row-description">
                            You’ve moved away. People still see you here.
                          </span>
                        </p>
                      ) : null}
                    </div>
                  </div>
                </section>

                <FlowActionGroup
                  stacked
                  measure="decision"
                  className="max-w-[244px]"
                  secondary={
                    <Button
                      type="button"
                      variant="link"
                      disableHoverRipple
                      size="standard"
                      className="rounded-full text-[color:var(--app-accent)]"
                      disabled={busy !== null}
                      onClick={() => setAddTimeOpen(true)}
                    >
                      Add time (30 min / 1h)
                    </Button>
                  }
                  primary={
                    <Button
                      type="button"
                      size="standard"
                      variant={CHECK_OUT_BUTTON_VARIANT}
                      disabled={busy !== null}
                      onClick={() => void checkout()}
                    >
                      {busy === "checkout" ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : null}
                      {busy === "checkout" ? "Ending…" : "End check-in"}
                    </Button>
                  }
                />

                <section aria-labelledby="nearby-people-title">
                  {/* The privacy mechanism used to be spelled out here in two
                    sentences, every time. The behaviour is unchanged — an
                    attendee object carries a name and nothing else, never a
                    coordinate — but a person reading a roster of names is not
                    asking how the roster is built. The count keeps its badge
                    only once there is a count worth reading; beside an empty
                    state that already says "nobody", a "0" is the same word
                    twice. */}
                  <div className="flex items-center justify-between gap-3">
                    <h2 data-location-type-role="section-heading"
                      id="nearby-people-title"
                      className={CHECK_IN_SECTION_TITLE_CLASSNAME}
                    >
                      People nearby
                    </h2>
                    {state.attendees.length ? (
                      <span data-location-type-role="helper" className="rounded-full bg-muted px-2.5 py-1 text-xs font-semibold">
                        {state.attendees.length}
                      </span>
                    ) : null}
                  </div>
                  {state.attendees.length ? (
                    <ul className="mt-2" data-testid="nearby-attendee-roster">
                      {state.attendees.map((attendee) => (
                        <NearbyPersonRow
                          key={attendee.participantAlias}
                          attendee={attendee}
                          busy={busy === `connect:${attendee.participantAlias}`}
                          interactionDisabled={busy !== null}
                          onConnect={() => void connect(attendee)}
                          onRespond={() =>
                            // Back from Consent Center returns to the screen this
                            // was opened from -- check-in's own route. Naming Your
                            // Map here sent the person to a screen that withholds
                            // the check-in sheet, which then redirected on to the
                            // same place: the flow they had left visibly rebuilt
                            // itself twice before reappearing.
                            router.push(
                              buildConsentCenterHref("pending", {
                                from: ROUTES.ONE_LOCATION_CHECK_IN,
                              }),
                            )
                          }
                        />
                      ))}
                    </ul>
                  ) : (
                    <div className="mt-3 rounded-2xl bg-muted/70 px-4 py-5 text-center">
                      <UsersRound className="mx-auto h-5 w-5 text-muted-foreground" />
                      {/* The auto-refresh line is gone. The list refreshes on a
                        timer whether or not it is advertised, and telling
                        someone their empty list will keep checking itself is
                        an implementation detail dressed as reassurance. */}
                      <p data-location-type-role="row-title" className="mt-2 text-sm font-medium">
                        Nobody nearby yet
                      </p>
                      <p data-location-type-role="row-description" className="mt-1 text-sm text-muted-foreground">
                        Check back later or end your check-in when you leave.
                      </p>
                    </div>
                  )}
                </section>
              </div>
            ) : (
              <div className="space-y-5" data-testid="nearby-presence-setup">
                <section>
                  {/* "Places within 500 m" restated the circle the map is
                    already drawing directly behind this panel, in the units
                    the backend happens to use. The radius is unchanged and
                    still named on the map's own legend; the heading only has
                    to say what the list is. */}
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h2 data-location-type-role="section-heading" className={cn(CHECK_IN_SECTION_TITLE_CLASSNAME, "sr-only")}>
                        Nearby places
                      </h2>
                    </div>
                    {/* Keep provider credit visible when the mobile sheet covers map credits. */}
                    {places.length ? (
                      <span data-location-type-exception="provider-credit" translate="no" className="ml-auto whitespace-nowrap text-xs font-normal text-[#5e5e5e] dark:text-white">Google Maps</span>
                    ) : null}
                    {capturing ? (
                      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                    ) : null}
                  </div>

                  {/*
                  A location problem is a state to work through, not a failure
                  to alarm about: the owner has done nothing wrong and can
                  usually resolve it in one tap. It is therefore rendered in the
                  neutral surface style with the recovery actions attached,
                  never as a destructive alert.
                */}
                  {permissionBlocked ? (
                    <div className="mt-3">
                      <LocationPermissionRecoveryCard
                        blocked
                        busy={capturing}
                        onRetry={() => void captureAndLoadPlaces(category)}
                        onOpenSettings={
                          locationRecovery && isNative()
                            ? () => void openRecoverySettings()
                            : undefined
                        }
                      />
                    </div>
                  ) : locationError ? (
                    <div
                      className="mt-3 rounded-2xl border border-border/60 bg-muted/50 p-4"
                      role="status"
                      data-testid="nearby-location-fallback"
                    >
                      <div className="flex items-start gap-3">
                        <span
                          className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-background text-muted-foreground"
                          aria-hidden="true"
                        >
                          <Compass className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <h3 data-location-type-role="section-heading" className={CHECK_IN_SUBSECTION_TITLE_CLASSNAME}>
                            Still finding you
                          </h3>
                          <p data-location-type-role="row-description" className="mt-0.5 text-sm leading-5 text-muted-foreground">
                            {locationError}
                          </p>
                        </div>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button data-location-type-role="compact-action"
                          type="button"
                          size="compact"
                          disabled={capturing || busy === "settings"}
                          onClick={() => void captureAndLoadPlaces(category)}
                        >
                          {capturing ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : null}
                          Try again
                        </Button>
                        {locationRecovery && isNative() ? (
                          <Button data-location-type-role="compact-action"
                            type="button"
                            size="compact"
                            variant="secondary"
                            disabled={busy === "settings"}
                            onClick={() => void openRecoverySettings()}
                          >
                            {busy === "settings" ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : null}
                            Open settings
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <>
                      {pointOrigin === "last-known" && point ? (
                        <p
                          className="mt-3 flex items-start gap-2 rounded-2xl border border-border/60 bg-muted/40 p-3 text-xs leading-4 text-muted-foreground"
                          role="status"
                          data-testid="nearby-last-known-notice"
                        >
                          <LocateFixed
                            className="mt-px h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span data-location-type-role="row-description">
                            Showing places around your last known position
                            {restoredPointAgeLabel(point.capturedAt)} — we
                            couldn’t refresh it just now. Pick where you
                            actually are, or{" "}
                            <button data-location-type-role="utility-action"
                              type="button"
                              className="font-semibold underline underline-offset-2"
                              disabled={capturing}
                              onClick={() =>
                                void captureAndLoadPlaces(category)
                              }
                            >
                              update your location
                            </button>
                            .
                          </span>
                        </p>
                      ) : null}
                      <label className="relative mt-3 block">
                        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                        <span data-location-type-role="row-description" className="sr-only">Search</span>
                        <Input data-location-type-role="input"
                          value={search}
                          onChange={(event) => {
                            const nextSearch = event.target.value;
                            searchGenerationRef.current += 1;
                            setSearch(nextSearch);
                            setPlacesError(null);
                            if (nextSearch.trim().length >= 2) {
                              setSearching(true);
                              setSearchResults([]);
                            } else {
                              setSearching(false);
                            }
                          }}
                          disabled={!point || capturing}
                          placeholder="Search places"
                          className="h-11 rounded-full pl-9"
                        />
                        {searching ? (
                          <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" />
                        ) : null}
                      </label>

                      <div
                        className={CHECK_IN_CATEGORY_ROW_CLASSNAME}
                        role="group"
                        aria-label="Nearby place categories"
                      >
                        {typedSearchActive ? (
                          <span data-location-type-role="row-description"
                            className={cn(
                              CHECK_IN_CATEGORY_CHIP_CLASSNAME,
                              "inline-flex h-9 items-center bg-primary px-3 text-primary-foreground",
                            )}
                          >
                            Search results
                          </span>
                        ) : null}
                        {PLACE_CATEGORIES.map((option) => (
                          <Button data-location-type-role="compact-action"
                            key={option.value}
                            type="button"
                            size="sm"
                            variant={
                              !typedSearchActive && category === option.value
                                ? "default"
                                : "secondary"
                            }
                            className={CHECK_IN_CATEGORY_CHIP_CLASSNAME}
                            aria-pressed={
                              !typedSearchActive && category === option.value
                            }
                            disabled={!point || capturing || typedSearchActive}
                            onClick={() => selectCategory(option.value)}
                          >
                            {option.label}
                          </Button>
                        ))}
                      </div>

                      <div
                        className="mt-3 max-h-[35vh] space-y-2 overflow-y-auto pr-2"
                        role="radiogroup"
                        aria-label="Nearby places"
                      >
                        {places.map((place) => {
                          const selected = place.placeId === selectedPlaceId;
                          const name = place.name?.trim() || place.text;
                          // One supporting line, not two joined by a middot.
                          //
                          // The row is a choice between venues the person can
                          // see out of the window, so the useful cue is what
                          // kind of place it is. A postal address is longer than
                          // the row, always truncates, and the tail that gets
                          // cut is the part that would have disambiguated it —
                          // so it cost a line and answered nothing. The address
                          // still shows when there is no category to show
                          // instead, and the full pair stays in the title
                          // attribute for a pointer and for assistive tech.
                          const category = place.category?.trim() || "";
                          const address = stripPlusCodeSegment(place.address?.trim() || "") || "";
                          const metadataLabel = Array.from(
                            new Set([category, address].filter(Boolean)),
                          ).join(" · ");
                          const ratingSummary = ratingSummaries[place.placeId];
                          const metadataTitle = metadataLabel;
                          return (
                            <button
                              key={place.placeId}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              className={cn(
                                CHECK_IN_PLACE_ROW_CLASSNAME,
                                selected
                                  ? CHECK_IN_PLACE_ROW_ON_CLASSNAME
                                  : CHECK_IN_PLACE_ROW_OFF_CLASSNAME,
                              )}
                              disabled={busy !== null}
                              onClick={() => {
                                setSubmitError(null);
                                setSelectedPlaceId(place.placeId);
                              }}
                            >
                              <MapPin className="h-4 w-4 shrink-0 text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]" />
                              <span className="min-w-0 flex-1">
                                <span data-location-type-role="row-title"
                                  title={name}
                                  className={CHECK_IN_PLACE_NAME_CLASSNAME}
                                >
                                  {name}
                                </span>
                                {metadataLabel || ratingSummary ? (
                                  <span data-location-type-role="row-description"
                                    title={metadataTitle}
                                    className={CHECK_IN_PLACE_META_CLASSNAME}
                                  >
                                    {metadataLabel}
                                    {ratingSummary ? (
                                      <>
                                        {metadataLabel ? " · " : null}
                                        {/* A bucket, never an exact count:
                                              an exact count beside an exact
                                              average lets somebody watching
                                              the list recover each new rating
                                              by subtraction. */}
                                        <span data-location-type-exception="rating-star-glyph" aria-hidden="true">★</span>
                                        {ratingSummary.average.toFixed(
                                          1,
                                        )} · {ratingSummary.countBucket}
                                        <span data-location-type-role="row-description" className="sr-only">
                                          {` Hushh rating ${ratingSummary.average.toFixed(1)} out of 5, from ${ratingSummary.countBucket} people`}
                                        </span>
                                      </>
                                    ) : null}
                                  </span>
                                ) : null}
                              </span>
                              <span data-location-type-role="helper"
                                className={CHECK_IN_PLACE_DISTANCE_CLASSNAME}
                              >
                                {compactDistanceLabel(selected ? selectedPlaceOffsetMeters : place.distanceMeters)}
                              </span>
                              {selected ? (
                                <Check className="h-4 w-4 shrink-0 text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]" />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                      {!places.length &&
                      !capturing &&
                      !searching &&
                      !typedSearchActive &&
                      automaticPlaces.length ? (
                        <div
                          className="mt-3 rounded-2xl bg-muted/60 px-4 py-5 text-center"
                          data-testid="nearby-category-empty"
                        >
                          <h3 data-location-type-role="section-heading" className={CHECK_IN_SUBSECTION_TITLE_CLASSNAME}>
                            Nothing here
                          </h3>
                          <Button data-location-type-role="compact-action"
                            type="button"
                            size="compact"
                            variant="secondary"
                            className="mt-3"
                            onClick={() => selectCategory("all")}
                          >
                            See all {automaticPlaces.length}
                          </Button>
                        </div>
                      ) : null}
                      {typedSearchActive && emptyResults ? (
                        <p role="status" data-location-type-role="row-description" className="mt-2 text-sm text-muted-foreground">
                          {NEARBY_EMPTY_MESSAGE} Try another name or clear your search to browse nearby places.
                        </p>
                      ) : null}
                      {!typedSearchActive && (discoveryIncomplete
                        ? places.length < 4
                        : emptyResults && !automaticPlaces.length) ? (
                        <div className="mt-2 space-y-2" role="status">
                          <p data-location-type-role="row-description" className="text-sm text-muted-foreground">
                            {discoveryIncomplete
                              ? "Some nearby places may be missing. Retry or search by name."
                              : "No places found within 500 m. Search by name or retry with your current location."}
                          </p>
                          <Button data-location-type-role="compact-action"
                            type="button"
                            size="compact"
                            variant="secondary"
                            data-voice-control-id="one-location-check-in-retry-places"
                            disabled={capturing}
                            onClick={() => void captureAndLoadPlaces(category)}
                          >
                            Retry nearby places
                          </Button>
                        </div>
                      ) : null}
                      {placesError ? (
                        <p data-location-type-role="row-description" className="mt-2 text-sm text-muted-foreground">
                          {placesError}
                        </p>
                      ) : null}
                    </>
                  )}
                </section>

                <section>
                  {/* Matches the "Nearby places" heading above it: a plain word
                    pair, no leading glyph. One of the two section headings
                    carrying an icon and the other not was the only reason
                    they did not read as a pair. */}
                  <h2 data-location-type-role="section-heading"
                    className={CHECK_IN_SECTION_TITLE_CLASSNAME}
                    id="nearby-check-in-duration-label"
                  >
                    Visible for
                  </h2>
                  <div className="mt-3">
                    <MorphyCombobox
                      data-location-type-role="input"
                      aria-labelledby="nearby-check-in-duration-label"
                      value={durationMinutes !== null ? String(durationMinutes) : ""}
                      placeholder="Choose a duration"
                      options={DURATIONS.map((duration) => ({
                        value: String(duration.value),
                        label: duration.label,
                      }))}
                      onValueChange={(val) => {
                        const parsed = Number(val);
                        if (isCheckInDuration(parsed)) {
                          setDurationMinutes(parsed);
                        }
                      }}
                      className="h-10 min-h-10 border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] text-sm shadow-none focus-visible:border-[color:var(--accent-preview-blue)] focus-visible:ring-0"
                    />
                  </div>
                  <p
                    data-location-type-role="helper"
                    data-testid="nearby-visible-until"
                    className="mt-1.5 text-xs text-muted-foreground"
                  >
                    {durationMinutes !== null ? (
                      <>
                        {DURATIONS.find((d) => d.value === durationMinutes)?.label ?? "1 hour"}
                        {" · Ends "}
                        {formatClockTime(
                          (clockNowMs || Date.parse("2026-01-01T00:00:00Z")) + durationMinutes * 60_000,
                          clockNowMs || Date.parse("2026-01-01T00:00:00Z"),
                        )}
                        .
                      </>
                    ) : unsupportedRequestedDurationMinutes !== null ? (
                      `Nearby check-ins support 30 minutes, 1 hour, or 2 hours (${unsupportedRequestedDurationMinutes} minutes isn’t available). Choose a duration above.`
                    ) : (
                      "Choose 30 minutes, 1 hour, or 2 hours above."
                    )}
                  </p>
                </section>

                <section>
                  <h2 data-location-type-role="section-heading" className={cn(CHECK_IN_SECTION_TITLE_CLASSNAME, "sr-only")}>
                    Visibility
                  </h2>
                  <div className="mt-3 rounded-2xl border border-border/60">
                    <div className="flex min-h-14 items-center justify-between gap-4 p-4">
                      <span className="min-w-0">
                        <span data-location-type-role="section-heading"
                          className={cn(
                            CHECK_IN_SUBSECTION_TITLE_CLASSNAME,
                            "block",
                          )}
                        >
                          Allow connection requests
                        </span>
                        <span data-location-type-role="row-description" className="mt-0.5 block text-xs leading-4 text-muted-foreground">
                          Available when both people have verified their phone numbers.
                        </span>
                      </span>
                      <Switch
                        className={CHECK_IN_VISIBILITY_SWITCH_CLASSNAME}
                        checked={allowConnectionRequests}
                        onCheckedChange={setAllowConnectionRequests}
                        aria-label="Allow nearby connection requests"
                      />
                    </div>
                  </div>
                </section>

                <p id="nearby-name-visibility" data-location-type-role="row-description" className="text-center text-xs text-muted-foreground">
                  People checked in nearby will see your name and photo.
                </p>
                {submitError ? <p role="alert" data-location-type-role="row-description" className="text-center text-xs text-destructive">{submitError}</p> : null}
                <Button data-location-type-role="primary-action"
                  aria-describedby="nearby-name-visibility"
                  type="button"
                  size="prominent"
                  className="w-full disabled:!bg-muted disabled:!text-muted-foreground disabled:!opacity-100"
                  disabled={
                    busy !== null ||
                    capturing ||
                    searching ||
                    !point ||
                    !selectedPlace ||
                    durationMinutes === null
                  }
                  onClick={() => void checkIn()}
                >
                  {busy === "check-in" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <UsersRound className="h-4 w-4" />
                  )}
                  Check in
                </Button>
                {selectedPlace &&
                placePoint(selectedPlace) &&
                ownerId &&
                vaultKey &&
                vaultOwnerToken ? (
                  <Button
                    data-location-type-role="utility-action"
                    data-testid="nearby-save-selected-favorite"
                    type="button"
                    variant="link"
                    disableHoverRipple
                    size="standard"
                    className="min-h-11 w-full rounded-full text-muted-foreground"
                    disabled={
                      savingSelectedFavorite ||
                      Boolean(savedFavoritePlaceIds[selectedPlace.placeId])
                    }
                    isLoading={savingSelectedFavorite}
                    onClick={() => void saveSelectedPlaceAsFavorite()}
                  >
                    <Star className="h-4 w-4" aria-hidden="true" />
                    {savedFavoritePlaceIds[selectedPlace.placeId]
                      ? "Saved to favorites"
                      : "Save to favorites"}
                  </Button>
                ) : null}
              </div>
            )}
          </TaskSurfaceBody>
        </TaskSheetContent>
      </Sheet>
      <Sheet
        open={addTimeOpen}
        onOpenChange={(nextOpen) => {
          if (busy === null) setAddTimeOpen(nextOpen);
        }}
      >
        <TaskSheetContent data-location-type-scale="connect" data-location-type-context="overlay"
          side="bottom"
          size="sm"
          className="mx-auto w-full sm:max-w-md md:left-auto md:right-6 md:max-w-sm md:rounded-[var(--app-card-radius-feature)]"
          aria-describedby={undefined}
          showCloseButton={false}
        >
          <SheetHeader>
            <div className="flex items-center justify-between gap-3">
              <SheetTitle className={CHECK_IN_DRAWER_TITLE_CLASSNAME}>Add time</SheetTitle>
              <Button
                type="button"
                variant="text"
                size="icon"
                aria-label="Close"
                className="min-h-11 min-w-11"
                disabled={busy !== null}
                onClick={() => setAddTimeOpen(false)}
              >
                <X className="size-4" aria-hidden />
              </Button>
            </div>
          </SheetHeader>
          <div className={sheetStyles.extension}>
            {([30, 60] as const).map((increment) => (
              <Button
                data-location-type-role="task-action"
                key={increment}
                type="button"
                variant="secondary"
                size="standard"
                disabled={busy !== null}
                onClick={() => void addTime(increment)}
              >
                {addTimeBusy === increment ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : null}
                {increment === 60 ? "Add 1 hour" : "Add 30 min"}
              </Button>
            ))}
          </div>
        </TaskSheetContent>
      </Sheet>
    </>
  );
}
