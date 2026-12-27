"use client";

import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { PersonProfileButton } from "@/components/connections/person-profile-button";
import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import { MapPersonTrayChip, MapSharingPersonRow, activeSharePeopleFromGrants, type MapSharingPerson } from "./map-connection-rows";

import { isPersonProfilePreviewOpen } from "@/lib/connections/person-profile-preview";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  GoogleMap,
  LatLngBounds,
  type Circle,
  type Marker,
} from "@capacitor/google-maps";
import { Capacitor } from "@capacitor/core";
import { App as CapacitorApp } from "@capacitor/app";
import {
  ChevronDown,
  Eye,
  EyeOff,
  LocateFixed,
  Loader2,
  MapPin,
  Search,
  UsersRound,
  X,
} from "@/components/icons";
import { useRouter, useSearchParams } from "next/navigation";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { LocationMapCloseControl, LocationMapCheckInControl, LocationMapLocateControl } from "./location-map-stationary-controls";
import { LocationPermissionRecoveryCard } from "./location-permission-recovery-card";
import {
  MAP_RENDERER_CLASSNAME,
  MAP_SURFACE_CLASSNAME,
} from "@/components/one-location/map-consent-panel-layout";
import { MapPersonAvatarMarker } from "@/components/one-location/map-person-avatar-marker";
import { MapNameLabels } from "@/components/one-location/map-name-labels";
import { MapRendererAccess } from "@/components/one-location/map-renderer-access";
import {
  MapSelfAvatarLegend,
  MapSelfAvatarMarker,
  SELF_AVATAR_MARKER_SIZE_PX,
} from "@/components/one-location/map-self-avatar-marker";
import {
  NearbyCheckInSheet,
  type NearbyCheckInPlaceFocus,
} from "@/components/one-location/nearby-check-in/nearby-check-in-sheet";
import {
  CHECK_IN_LEGEND_CLASSNAME,
  CHECK_IN_LEGEND_FALLBACK_TOP,
} from "@/components/one-location/nearby-check-in/check-in-panel-layout";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useRequireAuth } from "@/hooks/use-auth";
import { useEffectiveAvatarUrl } from "@/hooks/use-effective-avatar-url";
import {
  decryptLocationEnvelope,
  encryptLocationForRecipient,
} from "@/lib/one-location/encryption";
import {
  buildCheckInHrefFromYourMap,
  checkInReturnHref,
  parseRequestedCheckInDurationMinutes,
} from "@/lib/one-location/check-in-navigation";
import {
  readLocationWorkspaceMemory,
  writeLocationWorkspaceMemory,
} from "@/lib/one-location/location-workspace-memory";
import {
  readOneLocationControlState,
  updateOneLocationControlState,
} from "@/lib/one-location/location-control-state";
import { resolvedAccentHex } from "@/lib/theme/accent";
import {
  firstNameFromLabel,
  isMapCameraProjectionSafe,
  layoutMapNameLabels,
  MAP_NAME_LABEL_CLUSTERED_ANCHOR_DISTANCE_PX,
  MAP_NAME_LABEL_MIN_ANCHOR_DISTANCE_PX,
  type MapNameLabelCamera,
  type PlacedMapNameLabel,
} from "@/lib/one-location/map-name-labels";
import {
  getBrowserMapsApiKey,
  getNativeMapsApiKey,
} from "@/lib/one-location/maps-config";
import { isOneLocationNearbyCheckInAvailable } from "@/lib/one-location/nearby-check-in-availability";
import { neutralWorldCamera, wrappedLongitude } from "@/lib/one-location/map-world-view";
import {
  attachWebPersonAvatarHosts,
  webPersonMarkerPlaceholder,
  type WebPersonAvatarBatch,
} from "@/lib/one-location/web-person-avatar-markers";
import {
  createWebSelfAvatarOverlay,
  type WebSelfAvatarOverlay,
} from "@/lib/one-location/web-self-avatar-overlay";
import {
  filterPeopleByQuery,
  sortPeopleByName,
} from "@/lib/one-location/people-search";
import {
  LOCATION_COPY,
  isLocationPermissionDeniedError,
} from "@/lib/one-location/location-readiness";
import {
  consumeNearbyPrivateReturn,
  NEARBY_PRIVATE_RESUME_PARAM,
} from "@/lib/one-location/nearby-private-navigation";
import { LocationBus } from "@/lib/one-location/location-bus";
import { OneLocationService } from "@/lib/one-location/service";
import { isFixedLocationGrant } from "@/lib/one-location/notifications";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { publishOneLocationMapPreferences } from "@/lib/one-location/use-one-location-map-preferences";
import type {
  OneLocationMapMarker,
  OneLocationMapPreferences,
  OneLocationNearbyAttendee,
  OneLocationNearbyPresenceState,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { getPlatform, isNative } from "@/lib/capacitor/platform";
import { ROUTES } from "@/lib/navigation/routes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import {
  isLocationMapDemoAvailable,
  isLocationMapDemoEnabled,
  locationMapDemoPeople,
} from "@/lib/testing/location-map-demo";
import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";
import {
  appInteractionCoordinator,
  useInteractionIntents,
} from "@/lib/interaction/interaction-intent-coordinator";
import { motionDurations, motionEasings } from "@hushh/morphy/tokens/motion";
import { roleClasses } from "@hushh/morphy/tokens/semantic-roles";
import { useVault } from "@/lib/vault/vault-context";
import {
  claimNativeMap,
  isNativeMapSuperseded,
  waitForLaidOutBox,
  withNativeMapLock,
} from "@/lib/one-location/native-map-lifecycle";
import {
  GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
  writeCachedRendererConsentAccepted,
} from "@/lib/one-location/map-renderer-consent";
import { registerPeriodicTask } from "@/lib/perf/idle-scheduler";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";

const MAP_ID = "one-location-private-map";

// Create and destroy for this id are serialized in `native-map-lifecycle`.
// The plugin addresses every native map by its string id alone and cannot
// cancel an in-flight create, so an unmount inside a create window used to let
// an abandoned instance destroy the map the NEXT mount had just created --
// leaving Your Map blank while the screen reported itself ready. See that
// module for the full contract and its latency budget.

const NEARBY_CHECK_IN_RADIUS_METERS = 500;

/**
 * The renderer-owned centre dot below the HTML owner avatar.
 *
 * This is intentionally a Circle rather than a Marker. Google markers are
 * tip-anchored (the wrong geometry for a centred avatar) and participate in
 * marker clustering. A circle stays centred on the GPS coordinate on web,
 * iOS, and Android, and clustering cannot absorb it while the camera moves.
 */
const SELF_FALLBACK_RADIUS_PX = 9;
const SELF_FALLBACK_FILL_OPACITY = 1;
const SELF_FALLBACK_STROKE_OPACITY = 1;
const SELF_FALLBACK_STROKE_WEIGHT = 2;
const WEB_CAMERA_SETTLE_FALLBACK_MS = 180;

/**
 * The check-in radius overlay, deliberately quiet.
 *
 * It answers "roughly this far", which is a background fact about the screen,
 * not its subject — the map underneath is what the person is reading, and the
 * owner avatar and place pin on it are what they are choosing between. The
 * boundary is a hairline and the fill is barely a tint. The radius itself is
 * unchanged:
 * `NEARBY_CHECK_IN_RADIUS_METERS` still drives the circle, and the server
 * still owns the 500 m the circle stands for.
 */
const NEARBY_CIRCLE_FILL_OPACITY = 0.06;
const NEARBY_CIRCLE_STROKE_OPACITY = 0.35;
const NEARBY_CIRCLE_STROKE_WEIGHT = 1.5;
/** The you→place connector. Slightly stronger: it is a specific answer. */
const NEARBY_CONNECTOR_STROKE_OPACITY = 0.45;
const NEARBY_CONNECTOR_STROKE_WEIGHT = 2;

/**
 * The check-in overlays go through `@capacitor/google-maps`, and neither
 * renderer resolves a CSS custom property: the web shim hands the string
 * straight to `new google.maps.Circle`, which silently falls back to its own
 * defaults on anything unparseable — a black ring over a heavy grey disc, which
 * is what shipped — and the iOS plugin does `UIColor(hex:) ?? .blue`. So the
 * previous `"var(--app-accent)"` and `"var(--app-accent-surface)"` never once
 * drew in the app's accent, and no opacity asked for here reached the fill it
 * actually produced.
 *
 * `resolvedAccentHex()` reads the computed token, so the accent preference
 * keeps working on this surface instead of being frozen to one palette.
 */

const TRAY_COLLAPSED_HEIGHT_PX = 56; // 3.5rem, the collapsed pill.
// The section's own `border` (1px top + 1px bottom) is border-box, so it
// eats into the content area rather than shrink it away from the header and
// scroll container. It is the one piece of the sheet's height that isn't a
// measured DOM element, so it stays a literal constant -- everything else
// below is read from the real, rendered header and body instead of guessed.
const TRAY_BORDER_HEIGHT_PX = 2;
/**
 * The check-in panel's footprint from `md` up, where it docks down the right
 * side instead of rising from the bottom. Read by both the camera padding and
 * the name-pill layer, because a strip of map one of them thinks is visible and
 * the other does not is exactly how a name ends up behind the panel.
 */
const DESKTOP_CHECK_IN_PANEL_WIDTH_PX = 436;
const MAP_ACCENT_CONTROL_CLASSNAME =
  "!border-[var(--app-accent-border)] !bg-[var(--app-accent-surface)] !text-[var(--app-accent-deep)] hover:!bg-[var(--app-accent-surface-strong)] dark:!text-[var(--app-accent-bright)]";
const MAP_ACCENT_ACTIVE_CLASSNAME =
  "border-[var(--app-accent)] bg-[var(--app-accent)] text-[var(--app-accent-fg)] hover:bg-[var(--app-accent-hover)]";
/** No map, nothing to act on — the resting tone, not an accent and not red. */
const UNAVAILABLE_TONE = roleClasses("neutral");

/**
 * The camera payload `onCameraIdle` and `onBoundsChanged` both deliver.
 *
 * Declared here rather than imported: @capacitor/google-maps keeps its callback
 * data types in `./definitions` and its package root re-exports only the map
 * primitives, so `CameraIdleCallbackData` is not importable at all. Naming just
 * the fields this layer reads is also the narrower contract -- the pills need a
 * viewport and an orientation, not a mapId or a centre.
 */
type MapCameraEvent = {
  bounds?: {
    northeast: { lat: number; lng: number };
    southwest: { lat: number; lng: number };
  };
  zoom?: number;
  bearing?: number;
  tilt?: number;
};

type RenderMarker = {
  key: string;
  avatarUrl?: string | null;
  userId?: string;
  point: PlainLocationPoint;
  label: string;
  /**
   * What the pill above this pin says, which is never the whole of `label`:
   * "Ankit Kumar Singh" is a form-field answer, and three words stacked over a
   * pin is how a map with four people on it stops being readable. A first name
   * for a person, "My location" for this device, the venue for a check-in.
   *
   * It stays in the WebView. The renderer is still handed the generic titles
   * below -- this is the label layer's own copy, not a relaxation of that line.
   */
  shortLabel: string;
  /**
   * `place` is the venue the owner is checking in to. It is deliberately
   * distinct from `self`: the two are frequently a street apart, and collapsing
   * them is what made the map unable to explain where a check-in actually is.
   */
  kind: "person" | "self" | "place";
  grantId?: string;
  tint?: { r: number; g: number; b: number; a: number };
  /**
   * When this position was taken, not when it was fetched. A person whose
   * phone locked keeps their last known pin instead of disappearing, and this
   * is what lets the map say so rather than quietly implying they are still
   * moving.
   */
  capturedAt?: string | null;
};

/**
 * Pin tints for the Capacitor Google Maps bridge.
 *
 * `tintColor` takes a literal {r,g,b,a} and is resolved by the native SDK, so
 * a CSS custom property cannot reach it — these mirror the light-theme value
 * of the semantic token named beside each one, and must be kept in step with
 * app/globals.css.
 *
 * The on-map legend reads these SAME constants (see `tintCss` below) instead
 * of the CSS tokens. That is deliberate: the accent token follows the user's
 * accent preference, so a token-painted swatch would turn gold while the pin
 * it names stayed blue — a legend that lies. One source, no drift.
 */
/** Grey (--app-tertiary-label). A pin whose owner has gone quiet stops claiming to be live. */
const STALE_TINT = { r: 142, g: 142, b: 147, a: 255 } as const;
/** Location blue (--app-accent). The established map accent — never cyan. */
const SELF_TINT = { r: 0, g: 122, b: 255, a: 255 } as const;
/** Green (--app-success). A live check-in is a settled positive fact. */
const PLACE_ACTIVE_TINT = { r: 52, g: 199, b: 89, a: 255 } as const;
/** Red marks the selected venue before the owner confirms their check-in. */
const PLACE_PENDING_TINT = { r: 234, g: 67, b: 53, a: 255 } as const;

/** The CSS form of a pin tint, so a legend swatch cannot drift from its pin. */
function tintCss(tint: { r: number; g: number; b: number }): string {
  return `rgb(${tint.r}, ${tint.g}, ${tint.b})`;
}

/** Literal hex works in both Google Maps JS and the native SDK bridges. */
function tintHex(tint: { r: number; g: number; b: number }): string {
  return `#${[tint.r, tint.g, tint.b]
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * Convert the desired on-screen dot radius to metres at a settled camera.
 * Google circles take geographic metres, so this preserves a compact puck
 * across zoom levels without writing across the native bridge every frame.
 */
function selfFallbackRadiusMeters(latitude: number, zoom: number): number {
  const clampedLatitude = Math.max(
    -85.05112878,
    Math.min(85.05112878, latitude),
  );
  const safeZoom = Number.isFinite(zoom) ? Math.max(0, zoom) : 0;
  const metresPerPixel =
    (156543.03392 * Math.cos((clampedLatitude * Math.PI) / 180)) /
    2 ** safeZoom;
  return Math.max(0.25, metresPerPixel * SELF_FALLBACK_RADIUS_PX);
}

/**
 * Approximate the zoom `fitBounds` will choose for a radius around one point.
 *
 * Compatibility bridges may accept `fitBounds` but never report the resulting
 * camera. The owner circle still needs a geographic radius in that case, and
 * reusing the neutral world zoom would turn its 9 px puck into a continent.
 * This is the same Web Mercator metres-per-pixel relationship used by the
 * circle conversion above, solved for the padded viewport's limiting edge.
 */
function zoomForRadiusBounds(
  latitude: number,
  radiusMeters: number,
  box: { width: number; height: number },
  paddingPx: number,
): number | null {
  if (!(radiusMeters > 0) || !Number.isFinite(radiusMeters)) return null;
  const fittedDiameterPx =
    Math.min(Number(box.width) || 0, Number(box.height) || 0) -
    Math.max(0, paddingPx) * 2;
  if (!(fittedDiameterPx > 0)) return null;

  const clampedLatitude = Math.max(
    -85.05112878,
    Math.min(85.05112878, latitude),
  );
  const metresPerPixelAtZoomZero =
    156543.03392 * Math.cos((clampedLatitude * Math.PI) / 180);
  const targetMetresPerPixel = radiusMeters / (fittedDiameterPx / 2);
  const zoom = Math.log2(metresPerPixelAtZoomZero / targetMetresPerPixel);
  return Number.isFinite(zoom) ? Math.max(0, zoom) : null;
}

/**
 * Approximate the zoom selected by `fitBounds` for arbitrary coordinates.
 *
 * Google Maps projects latitude through Web Mercator and longitude linearly
 * into a 256 px world tile. Solving that projection for the padded viewport
 * gives compatibility bridges (which may never report the fitted camera) a
 * conservative owner-circle scale once the renderer accepts the move.
 */
function zoomForCoordinateBounds(
  southwest: { lat: number; lng: number },
  northeast: { lat: number; lng: number },
  box: { width: number; height: number },
  paddingPx: number,
  longitudeSpanDegrees = Math.abs(northeast.lng - southwest.lng),
): number | null {
  const availableWidth = (Number(box.width) || 0) - Math.max(0, paddingPx) * 2;
  const availableHeight =
    (Number(box.height) || 0) - Math.max(0, paddingPx) * 2;
  if (!(availableWidth > 0) || !(availableHeight > 0)) return null;

  const mercatorY = (latitude: number) => {
    const clamped = Math.max(-85.05112878, Math.min(85.05112878, latitude));
    const sine = Math.sin((clamped * Math.PI) / 180);
    return 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI);
  };
  const longitudeFraction = Math.max(0, longitudeSpanDegrees) / 360;
  const latitudeFraction = Math.abs(
    mercatorY(northeast.lat) - mercatorY(southwest.lat),
  );
  const zoomForSpan = (pixels: number, fraction: number) =>
    fraction > 0
      ? Math.log2(pixels / (256 * fraction))
      : Number.POSITIVE_INFINITY;
  const zoom = Math.min(
    zoomForSpan(availableWidth, longitudeFraction),
    zoomForSpan(availableHeight, latitudeFraction),
  );
  if (zoom === Number.POSITIVE_INFINITY) return 21;
  return Number.isFinite(zoom) ? Math.min(21, Math.max(0, zoom)) : null;
}

function insetMapBox(
  box: { width: number; height: number },
  padding: { top: number; right: number; bottom: number; left: number },
): { width: number; height: number } {
  return {
    width: Math.max(0, box.width - padding.left - padding.right),
    height: Math.max(0, box.height - padding.top - padding.bottom),
  };
}

/** The shortest longitude arc containing every point, including date-line sets. */
function smallestLongitudeArc(longitudes: number[]): {
  west: number;
  east: number;
  center: number;
  spanDegrees: number;
} {
  if (longitudes.length === 0) {
    return { west: 0, east: 0, center: 0, spanDegrees: 0 };
  }
  const normalized = longitudes
    .map((longitude) => ((longitude % 360) + 360) % 360)
    .sort((left, right) => left - right);
  let largestGap = -1;
  let arcStartIndex = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    const current = normalized[index] ?? 0;
    const next =
      index === normalized.length - 1
        ? (normalized[0] ?? 0) + 360
        : (normalized[index + 1] ?? 0);
    const gap = next - current;
    if (gap > largestGap) {
      largestGap = gap;
      arcStartIndex = (index + 1) % normalized.length;
    }
  }
  const start = normalized[arcStartIndex] ?? 0;
  const spanDegrees = Math.max(0, 360 - largestGap);
  return {
    west: wrappedLongitude(start),
    east: wrappedLongitude(start + spanDegrees),
    center: wrappedLongitude(start + spanDegrees / 2),
    spanDegrees,
  };
}

/** "last seen 7m ago" -- a fact about their signal, not their intent. */
function lastSeenLabel(
  capturedAt: string | null | undefined,
  nowMs: number,
): string | null {
  if (!capturedAt) return null;
  const captured = Date.parse(capturedAt);
  if (!Number.isFinite(captured)) return null;
  const minutes = Math.floor(Math.max(0, nowMs - captured) / 60_000);
  if (minutes < 1) return "last seen just now";
  if (minutes < 60) return `last seen ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `last seen ${hours}h ago`;
  return `last seen ${Math.floor(hours / 24)}d ago`;
}

function isStaleAt(
  capturedAt: string | null | undefined,
  freshnessSeconds: number,
  nowMs: number,
): boolean {
  if (!capturedAt) return false;
  const captured = Date.parse(capturedAt);
  if (!Number.isFinite(captured)) return false;
  return nowMs - captured > freshnessSeconds * 1_000;
}

function displayLabel(marker: OneLocationMapMarker): string {
  return marker.grant.ownerDisplayName?.trim() || "A trusted person";
}

/** What this person's pin is called on the map itself. */
function displayShortLabel(marker: OneLocationMapMarker): string {
  const full = marker.grant.ownerDisplayName?.trim();
  // The unnamed case never goes through the first-name split: "A trusted
  // person" would come back as the single letter "A".
  return (full ? firstNameFromLabel(full) : "") || "Trusted person";
}

/** The pill over this device's own pin. */
const SELF_SHORT_LABEL = "My location";

function personInitials(label: string): string {
  return label
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toLocaleUpperCase() || "")
    .join("");
}

function nearbyRelationshipLabel(attendee: OneLocationNearbyAttendee): string {
  if (attendee.relationship === "connected") return "Connected";
  if (attendee.relationship === "pending_outgoing") return "Checked in nearby";
  if (attendee.relationship === "pending_incoming") return "Wants to connect";
  return attendee.canConnect ? "Available to connect" : "Checked in nearby";
}

function mapApiKey(): string {
  if (!isNative()) return getBrowserMapsApiKey();
  const platform = getPlatform();
  return platform === "ios" || platform === "android"
    ? getNativeMapsApiKey(platform)
    : "";
}

function markerSignature(markers: RenderMarker[]): string {
  return markers
    .map((marker) =>
      [
        marker.key,
        marker.label,
        marker.shortLabel,
        marker.avatarUrl ?? "",
        marker.point.latitude.toFixed(6),
        marker.point.longitude.toFixed(6),
        marker.point.capturedAt,
      ].join(":"),
    )
    .join("|");
}

/**
 * The box the renderer paints into, in CSS pixels.
 *
 * Falls back to the viewport when the element reports a degenerate box: the map
 * is `absolute inset-0` inside an `h-[100dvh]` root, so the window is the same
 * measurement by construction. jsdom is the case that always takes the
 * fallback -- it reports every rect as zero -- and a zero box would otherwise
 * hand `neutralWorldCamera` nothing to reason about.
 */
function measureMapBox(element: HTMLElement): {
  width: number;
  height: number;
} {
  const rect = element.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    return { width: rect.width, height: rect.height };
  }
  return {
    width: typeof window === "undefined" ? 0 : window.innerWidth,
    height: typeof window === "undefined" ? 0 : window.innerHeight,
  };
}

function zoomForAccuracy(accuracyM: number | null | undefined): number {
  if (!Number.isFinite(accuracyM)) return 16;
  if (Number(accuracyM) <= 40) return 16;
  if (Number(accuracyM) <= 150) return 15;
  if (Number(accuracyM) <= 1_000) return 14;
  return 12;
}

async function frameMarkers(
  map: GoogleMap,
  markers: RenderMarker[],
  prepareCamera?: (targetZoom: number) => void,
  box?: { width: number; height: number },
): Promise<void> {
  if (markers.length === 0) return;
  if (markers.length === 1) {
    const marker = markers[0];
    if (!marker) return;
    await map.setCamera({
      coordinate: {
        lat: marker.point.latitude,
        lng: marker.point.longitude,
      },
      zoom: 15,
      animate: true,
    });
    prepareCamera?.(15);
    return;
  }

  const latitudes = markers.map((marker) => marker.point.latitude);
  const longitudes = markers.map((marker) => marker.point.longitude);
  const longitudeArc = smallestLongitudeArc(longitudes);
  const southwest = {
    lat: Math.min(...latitudes),
    lng: longitudeArc.west,
  };
  const northeast = {
    lat: Math.max(...latitudes),
    lng: longitudeArc.east,
  };
  const center = {
    lat: (southwest.lat + northeast.lat) / 2,
    lng: longitudeArc.center,
  };
  const fittedZoom = box
    ? zoomForCoordinateBounds(
        southwest,
        northeast,
        box,
        24,
        longitudeArc.spanDegrees,
      )
    : null;
  await map.fitBounds(new LatLngBounds({ southwest, northeast, center }), 24);
  // Only publish the compatibility fallback after the renderer accepted the
  // fit. A rejected bridge call must leave the existing street-scale dot alone
  // rather than painting a continent-sized circle over an unmoved camera.
  if (fittedZoom !== null) prepareCamera?.(fittedZoom);
}

function radiusBounds(
  point: { latitude: number; longitude: number },
  radiusMeters: number,
) {
  const latitudeDelta = radiusMeters / 111_320;
  const longitudeScale = Math.abs(Math.cos((point.latitude * Math.PI) / 180));
  const longitudeDelta = Math.min(
    180,
    radiusMeters / (111_320 * Math.max(longitudeScale, 0.000001)),
  );
  const southwest = {
    lat: Math.max(-90, point.latitude - latitudeDelta),
    lng:
      longitudeDelta === 180
        ? -180
        : wrappedLongitude(point.longitude - longitudeDelta),
  };
  const northeast = {
    lat: Math.min(90, point.latitude + latitudeDelta),
    lng:
      longitudeDelta === 180
        ? 180
        : wrappedLongitude(point.longitude + longitudeDelta),
  };
  return new LatLngBounds({
    southwest,
    northeast,
    center: { lat: point.latitude, lng: point.longitude },
  });
}

/**
 * Bounds that contain two points with breathing room around them.
 *
 * Used while previewing a place before check-in, when the owner still needs to
 * compare their live device fix with the venue they are about to choose.
 */
function pairBounds(
  first: { lat: number; lng: number },
  second: { lat: number; lng: number },
) {
  const minimumSpanDegrees = 400 / 111_320;
  const longitudeArc = smallestLongitudeArc([first.lng, second.lng]);
  const latitudePad = Math.max(
    minimumSpanDegrees,
    Math.abs(first.lat - second.lat) * 0.35,
  );
  const longitudePad = Math.max(
    minimumSpanDegrees,
    longitudeArc.spanDegrees * 0.35,
  );
  const paddedLongitudeSpan = longitudeArc.spanDegrees + longitudePad * 2;
  const southwest = {
    lat: Math.max(-90, Math.min(first.lat, second.lat) - latitudePad),
    lng:
      paddedLongitudeSpan >= 360
        ? -180
        : wrappedLongitude(longitudeArc.west - longitudePad),
  };
  const northeast = {
    lat: Math.min(90, Math.max(first.lat, second.lat) + latitudePad),
    lng:
      paddedLongitudeSpan >= 360
        ? 180
        : wrappedLongitude(
            longitudeArc.west + longitudeArc.spanDegrees + longitudePad,
          ),
  };
  const center = {
    lat: (first.lat + second.lat) / 2,
    lng: longitudeArc.center,
  };
  return {
    bounds: new LatLngBounds({ southwest, northeast, center }),
    southwest,
    northeast,
    longitudeSpanDegrees: Math.min(360, paddedLongitudeSpan),
  };
}

/**
 * Full-screen private-map surface. It only receives ciphertext for active
 * recipient-scoped grants, decrypts it in foreground memory, and destroys both
 * renderer and coordinates on unmount. Opening this route requests one
 * foreground location fix so the initial camera settles on the current device;
 * it never starts a background watcher or publishes that fix to recipients.
 */
/**
 * `surface` decides which product this screen is.
 *
 * "map" is Your Map: the people who already share location with you,
 * pinned, plus your own position. "check-in" is the nearby flow: a place you
 * pick, the 500 m area around it, and a list of opted-in people there. They
 * were the same route with a drawer on top, so both read as one feature and QA
 * could not tell them apart. The private-share pins and the people tray belong
 * to Your Map only, and are withheld here.
 */
export function LocationImmersiveMap({
  surface = "map",
  frameOnWeb = false,
}: {
  surface?: "map" | "check-in";
  frameOnWeb?: boolean;
} = {}) {
  const isCheckInSurface = surface === "check-in";
  const framed = frameOnWeb && !Capacitor.isNativePlatform();
  const [frameElement, setFrameElement] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!frameElement) return;
    const scrollRoot = frameElement.closest<HTMLElement>("[data-app-scroll-root]");
    const spacer = scrollRoot?.querySelector("[data-app-shell-top-spacer]");
    const fitToViewport = () => {
      const rootBottom = scrollRoot?.getBoundingClientRect().bottom ?? window.innerHeight;
      const frameTop = frameElement.getBoundingClientRect().top + (scrollRoot?.scrollTop ?? 0);
      const available = Math.max(0, Math.min(rootBottom, window.innerHeight) - frameTop);
      frameElement.style.setProperty("--location-map-frame-height", `${available}px`);
    };
    fitToViewport();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fitToViewport);
    if (scrollRoot) observer?.observe(scrollRoot);
    if (spacer) observer?.observe(spacer);
    window.addEventListener("resize", fitToViewport);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", fitToViewport);
    };
  }, [frameElement]);
  const searchParams = useSearchParams();
  const router = useRouter();
  const auth = useRequireAuth();
  // The same avatar the top bar and the profile screen already render. Read
  // from the app's existing identity cache — no request is made on behalf of
  // the map, and none is added by drawing the owner's pin as their face.
  const selfAvatarUrl = useEffectiveAvatarUrl();
  const selfDisplayName = auth.user?.displayName ?? null;
  const { vaultOwnerToken, vaultKey } = useVault();
  const demoAvailable = isLocationMapDemoAvailable();
  const nearbyCheckInAvailable = isOneLocationNearbyCheckInAvailable();
  const initialDemoMode = isLocationMapDemoEnabled(searchParams.get("demo"));
  const cachedLocationState = auth.userId
    ? OneLocationStateResource.readPresentation(auth.userId)
    : null;
  const cachedActiveSharePeople = cachedLocationState
    ? activeSharePeopleFromGrants(cachedLocationState.ownerGrants)
    : null;
  const mapElement = useRef<HTMLElement | null>(null);
  const mapRef = useRef<GoogleMap | null>(null);
  // SDK minZoom is fixed for this renderer instance; compatibility fits use it too.
  const mapMinimumZoomRef = useRef(0);
  const placeholderCameraRetiredRef = useRef(false);
  const [webAvatarOverlay, setWebAvatarOverlay] =
    useState<WebSelfAvatarOverlay | null>(null);
  const webAvatarOverlayRef = useRef<WebSelfAvatarOverlay | null>(null);
  const webPersonAvatarBatchRef = useRef<WebPersonAvatarBatch | null>(null);
  const [webPersonAvatarHosts, setWebPersonAvatarHosts] =
    useState<ReadonlyMap<string, HTMLElement>>(new Map());
  const topControlsRef = useRef<HTMLElement | null>(null);
  const peopleTrayRef = useRef<HTMLElement | null>(null);
  // Measures the tray's real rendered pieces -- the toggle header and the
  // body's natural (unclipped) content -- so the sheet can size itself to
  // its content instead of a hand-computed guess at their heights (a guess
  // that was previously off by the section's own border-width). Reading the
  // DOM directly here means there is nothing left to keep in sync by hand.
  const trayHeaderRef = useRef<HTMLButtonElement | null>(null);
  const trayContentRef = useRef<HTMLDivElement | null>(null);
  const [trayHeaderHeight, setTrayHeaderHeight] = useState(0);
  const [trayContentHeight, setTrayContentHeight] = useState(0);
  const markerIdsRef = useRef<string[]>([]);
  const lastMarkerBatchFingerprintRef = useRef<string | null>(null);
  const markerGenerationRef = useRef(0);
  const markerCommandRef = useRef<Promise<void>>(Promise.resolve());
  // The owner's renderer-owned centre dot has a separate lifecycle from every
  // marker. It cannot be clustered and camera gestures never rewrite the whole
  // marker batch just to hand visual ownership to/from the HTML avatar.
  const selfCircleIdRef = useRef<string | null>(null);
  const selfCircleGenerationRef = useRef(0);
  const selfCircleCommandRef = useRef<Promise<void>>(Promise.resolve());
  const nearbyCircleIdsRef = useRef<string[]>([]);
  const nearbyConnectorIdsRef = useRef<string[]>([]);
  const nearbyCircleGenerationRef = useRef(0);
  const nearbyCircleCommandRef = useRef<Promise<void>>(Promise.resolve());
  const markerByMapIdRef = useRef<Map<string, RenderMarker>>(new Map());
  const framedInitialMarkersRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const refreshGenerationRef = useRef(0);
  const preferenceRevisionRef = useRef(0);
  /** A tick that arrived mid-refresh, to be served once the current one ends. */
  const refreshRequestedWhileBusyRef = useRef(false);
  /** Lets the finally block re-enter refresh without depending on itself. */
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const markerSignatureRef = useRef("");
  const initialDemoModeRef = useRef(initialDemoMode);
  const closeRequestedRef = useRef(false);
  const closeNavigationIdRef = useRef<string | null>(null);
  const nearbyHistoryPreparedRef = useRef(false);
  // Whether the person has dismissed the sheet on check-in's own route. Held in
  // a ref, not the URL: the route-sync effect below re-runs whenever Next hands
  // back a fresh `searchParams` object, and without this the dismiss would be
  // undone on the next render.
  const checkInSheetDismissedRef = useRef(false);
  const entryLocationRequestedRef = useRef(false);
  const locationCaptureRef = useRef<Promise<PlainLocationPoint> | null>(null);
  const nearbyConnectInFlightRef = useRef(false);
  const nearbyConnectGenerationRef = useRef(0);
  const nearbyConnectOwnerRef = useRef({
    userId: auth.userId,
    vaultOwnerToken,
  });
  const [demoMode, setDemoMode] = useState(initialDemoMode);
  // Seeded from the local cache so a returning owner's map starts
  // initializing immediately instead of waiting on the consent re-check
  // below. That fetch still runs and remains authoritative.
  // Coordinates stay gated until the server confirms consent for this account.
  // The device mirror must never override a revoked or outdated server value.
  const [acceptedRenderer, setAcceptedRenderer] = useState(false);
  const [rendererPreparationPending, setRendererPreparationPending] = useState(!initialDemoMode);
  const [rendererPreparationError, setRendererPreparationError] = useState<string | null>(null);
  const [rendererPreparationRetry, setRendererPreparationRetry] = useState(0);
  const rendererAcceptanceInFlightRef = useRef(false);
  const [preferences, setPreferences] = useState<OneLocationMapPreferences>({
    presenceMode: "ghost",
  });
  const [markers, setMarkers] = useState<RenderMarker[]>([]);
  // The server's own definition of live, rather than a second copy of 90 in
  // the client that could drift away from it.
  const [freshnessSeconds, setFreshnessSeconds] = useState(90);
  // Staleness is a function of time passing, not of new data arriving -- a pin
  // has to go grey while nothing at all is happening. The marker refresh alone
  // would never notice, because a phone that stopped publishing sends nothing
  // to notice.
  // One shared 15 s clock for every consumer of a coarse "now" (lib/perf),
  // instead of a private interval that re-rendered this component alone.
  const staleClockMs = useCoarseClock(15_000);
  const [selfMarker, setSelfMarker] = useState<RenderMarker | null>(null);
  /**
   * What the renderer is currently showing, so the HTML name pills can be put
   * over the right pins. Null until the first camera report lands, which is
   * also why the layer simply does not exist on a renderer too old to send one.
   */
  const [mapCamera, setMapCamera] = useState<MapNameLabelCamera | null>(null);
  /**
   * The renderer owns the authoritative in-flight transform. Even where bounds
   * arrive every frame, React and the basemap can paint different frames during
   * a fast pan. HTML overlays therefore yield from move-start through idle.
   */
  const [cameraMoving, setCameraMoving] = useState(false);
  /**
   * The renderer has reported its camera at least once, so a coordinate can be
   * projected into the map box.
   *
   * Latches true and never goes back. It is what decides whether the owner's
   * own position is drawn as their avatar in HTML or left to the renderer's
   * generic pin: a renderer too old to emit `onBoundsChanged`/`onCameraIdle`
   * (both wrapped in a try/catch at create) can project nothing, and losing the
   * "you are here" marker entirely would be a far worse outcome than keeping
   * the plain pin on that renderer.
   */
  const [cameraReported, setCameraReported] = useState(false);
  const [cameraProjectionEnabled, setCameraProjectionEnabled] = useState(false);
  // Updated only at idle. The renderer circle therefore keeps one geographic
  // radius throughout a gesture instead of issuing bridge writes per frame.
  const [settledCameraZoom, setSettledCameraZoom] = useState<number | null>(
    null,
  );
  const [mapBox, setMapBox] = useState({
    width: 0,
    height: 0,
    insetTop: 0,
    insetBottom: 0,
    insetLeft: 0,
    insetRight: 0,
  });
  /**
   * Web fires a bounds report per animation frame of a pan. Coalescing them
   * into one state update per frame is what keeps a drag at 60fps with a
   * screenful of names on it.
   */
  const cameraFrameRef = useRef<number | null>(null);
  const cameraSettleTimerRef = useRef<number | null>(null);
  const pendingCameraRef = useRef<MapNameLabelCamera | null>(null);
  const settledCameraRevisionRef = useRef(0);
  const cameraCommandGenerationRef = useRef(0);
  const initialFrameCommandRef = useRef<{
    cameraRevision: number;
    generation: number;
  } | null>(null);
  const nativeMapPaddingRef = useRef({
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  });
  const nativeMapPaddingCommandRef = useRef<Promise<void>>(Promise.resolve());
  // Count of the account's own ACTIVE outgoing shares (people it is sharing
  // its location WITH). Sourced from the full getState (map-state only carries
  // incoming markers), so it's fetched on a lighter cadence than the 5s marker
  // refresh — the map surfaces it as a "Sharing with N" status, since outgoing
  // shares carry no coordinate to plot.
  const [activeShareCount, setActiveShareCount] = useState<number | null>(
    cachedActiveSharePeople?.length ?? null,
  );
  const [activeSharePeople, setActiveSharePeople] = useState<MapSharingPerson[]>(
    cachedActiveSharePeople ?? [],
  );
  /**
   * The same number, resolved and named for what it is to the reader.
   *
   * "Private sharing with 2 people" and "3 people sharing with you" are two
   * different facts about two different audiences, and the sheet used to
   * present neither: one was a floating chip over the map, the other was only
   * inferable from how many pins happened to be drawn. They are two labelled
   * rows now, above the Ghost control, because the whole point of the rule
   * Ghost obeys is that these two audiences are not the same audience.
   *
   * Null means "not fetched yet", which is not the same as zero and must not
   * be rendered as "sharing with 0".
   */
  const privateShareCount = activeShareCount ?? 0;
  const privateShareCountKnown = activeShareCount !== null;

  // Auth may settle one render after this retained route mounts. Hydrate the
  // count at that boundary too, so returning to Map never paints an unknown
  // placeholder while the same-session Location snapshot is already present.
  useEffect(() => {
    if (!auth.userId || demoMode) return;
    const snapshot = OneLocationStateResource.readPresentation(auth.userId);
    if (!snapshot) return;
    const people = activeSharePeopleFromGrants(snapshot.ownerGrants);
    setActiveShareCount(people.length);
    setActiveSharePeople(people);
  }, [auth.userId, demoMode]);
  const [sharingPopoverOpen, setSharingPopoverOpen] = useState(false);
  /** The in-sheet twin of `sharingPopoverOpen`: the header chip's popover
   *  opens over the map, which is the wrong place to answer a question asked
   *  from a row at the bottom of the sheet. Collapsed by default so the sheet
   *  keeps its height until somebody asks who the shares are with. */
  const [privateSharesExpanded, setPrivateSharesExpanded] = useState(false);
  const [selected, setSelected] = useState<RenderMarker | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [trayExpanded, setTrayExpanded] = useState(true);
  const [closing, setClosing] = useState(false);
  const interactionIntents = useInteractionIntents();
  const [mapReady, setMapReady] = useState(false);
  const [entryLocationSettled, setEntryLocationSettled] = useState(false);
  const [entryMarkersSettled, setEntryMarkersSettled] = useState(false);
  const [status, setStatus] = useState<
    "idle" | "loading" | "ready" | "unavailable" | "error"
  >("idle");
  // Why the map is unavailable. Both causes used to render the same card, which
  // told the user "no location was captured or exposed" when location was
  // fine and the build simply had no Maps key — sending them to debug the wrong
  // thing entirely.
  const [unavailableReason, setUnavailableReason] = useState<
    "maps-key" | "renderer"
  >("maps-key");
  // Bumped by the "Try again" control on the unavailable overlay to
  // re-run the map-creation effect. Only meaningful for the "renderer"
  // reason -- a missing Maps key is a build-time problem retrying cannot fix.
  const [mapRetryToken, setMapRetryToken] = useState(0);
  const handleRetryMap = useCallback(() => {
    // The create effect itself clears "unavailable" on success (see its
    // success path below); this only asks it to run again.
    setMapRetryToken((token) => token + 1);
  }, []);
  const [busy, setBusy] = useState<"presence" | "locate" | null>(null);
  const [locatePermissionBlocked, setLocatePermissionBlocked] = useState(false);
  const [nearbyConnectionBusyAlias, setNearbyConnectionBusyAlias] = useState<
    string | null
  >(null);
  const [nearbyCheckInOpen, setNearbyCheckInOpen] = useState(false);
  const [checkInStartupReady, setCheckInStartupReady] = useState(false);
  const [nearbySearchPoint, setNearbySearchPoint] =
    useState<PlainLocationPoint | null>(null);
  const [nearbyPlaceFocus, setNearbyPlaceFocus] =
    useState<NearbyCheckInPlaceFocus | null>(null);
  const [nearbyPresenceState, setNearbyPresenceState] =
    useState<OneLocationNearbyPresenceState>({
      presence: null,
      attendees: [],
    });
  const nearbyPresenceStateRef = useRef(nearbyPresenceState);
  const mountedRef = useRef(true);
  const rendererReady = acceptedRenderer || demoMode;
  const rendererReadyRef = useRef(rendererReady);
  const previousRendererReadyRef = useRef(rendererReady);
  const cameraReportsAuthorizedRef = useRef(rendererReady);
  rendererReadyRef.current = rendererReady;

  useLayoutEffect(() => {
    const wasRendererReady = previousRendererReadyRef.current;
    previousRendererReadyRef.current = rendererReady;
    if (!wasRendererReady && rendererReady) {
      // The consent screen's neutral world zoom is not authority for sizing a
      // private owner circle. Wait for a consented camera target/report before
      // the fallback becomes eligible to draw.
      cameraReportsAuthorizedRef.current = false;
      if (cameraFrameRef.current !== null) {
        window.cancelAnimationFrame(cameraFrameRef.current);
        cameraFrameRef.current = null;
      }
      if (cameraSettleTimerRef.current !== null) {
        window.clearTimeout(cameraSettleTimerRef.current);
        cameraSettleTimerRef.current = null;
      }
      pendingCameraRef.current = null;
      setSettledCameraZoom(null);
      return;
    }
    if (!wasRendererReady || rendererReady) return;

    // Consent revocation is fail-closed for the whole third-party renderer,
    // not just the owner's circle. Cover it before paint, invalidate late
    // decryptions, clear every private presentation input, then recreate the
    // map at its neutral camera. Renderer teardown is the only transactional
    // purge when a native removeMarkers/removeCircles call rejects or hangs.
    preferenceRevisionRef.current += 1;
    refreshGenerationRef.current += 1;
    refreshInFlightRef.current = false;
    refreshRequestedWhileBusyRef.current = false;
    markerGenerationRef.current += 1;
    selfCircleGenerationRef.current += 1;
    nearbyCircleGenerationRef.current += 1;
    cameraCommandGenerationRef.current += 1;
    cameraReportsAuthorizedRef.current = false;
    markerCommandRef.current = Promise.resolve();
    selfCircleCommandRef.current = Promise.resolve();
    nearbyCircleCommandRef.current = Promise.resolve();
    nativeMapPaddingCommandRef.current = Promise.resolve();
    markerIdsRef.current = [];
    lastMarkerBatchFingerprintRef.current = null;
    selfCircleIdRef.current = null;
    nearbyCircleIdsRef.current = [];
    nearbyConnectorIdsRef.current = [];
    markerByMapIdRef.current.clear();
    locationCaptureRef.current = null;
    markerSignatureRef.current = "";
    framedInitialMarkersRef.current = false;
    initialFrameCommandRef.current = null;
    entryLocationRequestedRef.current = false;
    setMapReady(false);
    setCameraProjectionEnabled(false);
    setMarkers([]);
    setSelfMarker(null);
    setSelected(null);
    setEntryLocationSettled(false);
    setEntryMarkersSettled(false);
    setMapRetryToken((token) => token + 1);
  }, [rendererReady]);

  useEffect(() => {
    nearbyConnectOwnerRef.current = {
      userId: auth.userId,
      vaultOwnerToken,
    };
  }, [auth.userId, vaultOwnerToken]);

  useEffect(() => {
    nearbyPresenceStateRef.current = nearbyPresenceState;
  }, [nearbyPresenceState]);

  useEffect(() => {
    const action = searchParams.get("action");
    if (
      !nearbyCheckInAvailable &&
      (action === "check-in" || action === "event-check-in")
    ) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete("action");
      const query = params.toString();
      router.replace(
        query ? `${ROUTES.ONE_LOCATION_MAP}?${query}` : ROUTES.ONE_LOCATION_MAP,
        { scroll: false },
      );
      setNearbyCheckInOpen(false);
      return;
    }
    if (action === "event-check-in") {
      const params = new URLSearchParams(searchParams.toString());
      params.set("action", "check-in");
      router.replace(`${ROUTES.ONE_LOCATION_MAP}?${params.toString()}`, {
        scroll: false,
      });
      return;
    }
    // `?action=check-in` on the map route is the old entry point. Rather than
    // chase every caller -- the hub, breadcrumbs, notification deep links, and
    // anything already shared -- send them all to the destination that now owns
    // the flow. One redirect keeps old links working and stops the map from
    // rendering check-in over Your Map ever again.
    if (!isCheckInSurface && action === "check-in") {
      const params = new URLSearchParams(searchParams.toString());
      params.delete("action");
      const query = params.toString();
      router.replace(
        query
          ? `${ROUTES.ONE_LOCATION_CHECK_IN}?${query}`
          : ROUTES.ONE_LOCATION_CHECK_IN,
        { scroll: false },
      );
      return;
    }
    // On its own route the sheet opens with the screen, but it is not welded to
    // it: once dismissed it stays dismissed until the person re-opens it, and
    // the check-in map is left standing underneath.
    if (!isCheckInSurface) {
      // Leaving the route retires the dismissal, so arriving at check-in always
      // arrives with the flow open.
      checkInSheetDismissedRef.current = false;
    }
    const requested = isCheckInSurface && !checkInSheetDismissedRef.current;
    setNearbyCheckInOpen(requested);
    if (
      !requested ||
      nearbyHistoryPreparedRef.current ||
      typeof window === "undefined"
    ) {
      return;
    }

    if (isCheckInSurface) {
      // A real route is already its own history entry: Back leaves check-in
      // without help. The synthetic boundary below existed only because the
      // sheet had no URL of its own, and re-creating it here would cost a
      // second Back press to escape. Consume any resume token and strip it so
      // a refresh cannot replay it.
      const surfaceResumeToken = searchParams.get(NEARBY_PRIVATE_RESUME_PARAM);
      if (surfaceResumeToken && typeof window !== "undefined") {
        consumeNearbyPrivateReturn(surfaceResumeToken);
        const resumedUrl = new URL(window.location.href);
        resumedUrl.searchParams.delete(NEARBY_PRIVATE_RESUME_PARAM);
        window.history.replaceState(null, "", resumedUrl.href);
      }
      nearbyHistoryPreparedRef.current = true;
      return;
    }

    const resumeToken = searchParams.get(NEARBY_PRIVATE_RESUME_PARAM);
    if (resumeToken) {
      const resumed = consumeNearbyPrivateReturn(resumeToken);
      const resumedUrl = new URL(window.location.href);
      resumedUrl.searchParams.delete(NEARBY_PRIVATE_RESUME_PARAM);
      window.history.replaceState(null, "", resumedUrl.href);
      if (resumed) {
        nearbyHistoryPreparedRef.current = true;
        return;
      }
    }

    // A direct/deep-linked check-in still gets a local Map history boundary:
    // first Back closes the sheet, the next Back leaves Your Map.
    const actionUrl = new URL(window.location.href);
    actionUrl.searchParams.delete(NEARBY_PRIVATE_RESUME_PARAM);
    const plainMapUrl = new URL(actionUrl.href);
    plainMapUrl.searchParams.delete("action");
    window.history.replaceState(null, "", plainMapUrl.href);
    window.history.pushState(null, "", actionUrl.href);
    nearbyHistoryPreparedRef.current = true;
  }, [isCheckInSurface, nearbyCheckInAvailable, router, searchParams]);

  const openNearbyCheckIn = useCallback(() => {
    // Check-in's own route opens its sheet as the screen itself: the map
    // behind is context, not the gate. Requiring renderer consent here is what
    // held the whole flow behind Your Map's Continue on a fresh session.
    if (!nearbyCheckInAvailable || demoMode) {
      return;
    }
    if (!isCheckInSurface && !rendererReady) {
      return;
    }
    // Already on the flow's own route: re-opening is a state change, not a
    // navigation. This is the way back in after a dismiss -- the "Check in"
    // pill in the top controls renders here too -- and pushing the route onto
    // itself would only stack a duplicate history entry.
    if (isCheckInSurface) {
      checkInSheetDismissedRef.current = false;
      setCheckInStartupReady(false);
      setNearbyCheckInOpen(true);
      return;
    }
    if (searchParams.get("action") === "check-in") {
      return;
    }
    setTrayExpanded(false);
    // Recording Your Map as the opener is what lets dismiss come back here
    // instead of dropping the person on the Location hub.
    router.push(buildCheckInHrefFromYourMap(searchParams), {
      scroll: false,
    });
  }, [
    demoMode,
    isCheckInSurface,
    nearbyCheckInAvailable,
    rendererReady,
    router,
    searchParams,
  ]);

  const closeNearbyCheckIn = useCallback(() => {
    // Closing a drawer is not a request to leave the screen behind it.
    //
    // On its own route dismiss used to navigate -- first to the Location hub
    // for everyone, then to whichever screen a `?source=` param said had opened
    // the flow. Both were answering the wrong question. Someone who has just
    // checked in and swiped the sheet away wants the sheet away; the map they
    // were standing on, with where they are and the place they picked, is
    // already the right screen. Sending them anywhere -- especially back to the
    // Location hub, two screens from the flow they just completed -- reads as
    // the app throwing them out.
    //
    // What is left behind is a real screen, not a bare map: the top controls
    // still carry the "Check in" pill that re-opens the sheet, the locate
    // button, and an explicit "Back to Location" X for people who do want out.
    if (isCheckInSurface) {
      checkInSheetDismissedRef.current = true;
      setNearbyCheckInOpen(false);
      return;
    }
    setNearbyCheckInOpen(false);
    if (
      typeof window !== "undefined" &&
      new URL(window.location.href).searchParams.get("action") === "check-in"
    ) {
      window.history.back();
    }
  }, [isCheckInSurface]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const mobileQuery = window.matchMedia("(max-width: 767px)");
    const syncTouchState = () => {
      if (nearbyCheckInOpen && mobileQuery.matches) {
        void map.disableTouch();
        return;
      }
      if (!closing) void map.enableTouch();
    };
    syncTouchState();
    mobileQuery.addEventListener("change", syncTouchState);
    return () => mobileQuery.removeEventListener("change", syncTouchState);
  }, [closing, mapReady, nearbyCheckInOpen]);

  useEffect(() => {
    nearbyConnectGenerationRef.current += 1;
    nearbyConnectInFlightRef.current = false;
    setNearbyConnectionBusyAlias(null);
    const emptyPresenceState: OneLocationNearbyPresenceState = {
      presence: null,
      attendees: [],
    };
    // Clear the synchronous race guard with the owner/session boundary too.
    // Otherwise an old account's venue could suppress the new account's first
    // legitimate camera focus until React commits the reset state.
    nearbyPresenceStateRef.current = emptyPresenceState;
    setNearbyPresenceState(emptyPresenceState);
  }, [auth.userId, demoMode, nearbyCheckInAvailable, vaultOwnerToken]);

  const captureCurrentLocation = useCallback(
    (options?: {
      maxAgeMs?: number;
      fresh?: boolean;
      requireMeasurement?: boolean;
      fastNetworkFallback?: boolean;
    }): Promise<PlainLocationPoint> => {
      // A caller demanding a genuinely fresh fix must not be handed the
      // in-flight one this ref is holding — that is how the check-in anchor
      // silently became "wherever we already were".
      if (
        locationCaptureRef.current &&
        options?.maxAgeMs !== 0 &&
        !options?.fresh &&
        !options?.requireMeasurement
      ) {
        return locationCaptureRef.current;
      }
      const request = OneLocationService.captureCurrentPosition(options);
      locationCaptureRef.current = request;
      void request.then(
        () => {
          if (locationCaptureRef.current === request) {
            locationCaptureRef.current = null;
          }
        },
        () => {
          if (locationCaptureRef.current === request) {
            locationCaptureRef.current = null;
          }
        },
      );
      return request;
    },
    [],
  );

  // Forwards `options` deliberately. Declared with no parameters, this silently
  // dropped a caller's `maxAgeMs: 0` — TypeScript accepts the narrower arity, so
  // it compiled clean while the check-in anchor quietly used a cached fix.
  const captureAndRememberCurrentLocation = useCallback(
    async (options?: {
      maxAgeMs?: number;
      fresh?: boolean;
      requireMeasurement?: boolean;
      fastNetworkFallback?: boolean;
    }) => {
      const point = await captureCurrentLocation(options);
      if (auth.userId) {
        const workspace = readLocationWorkspaceMemory(auth.userId);
        writeLocationWorkspaceMemory(auth.userId, {
          ...workspace,
          myLocationPoint: point,
        });
      }
      return point;
    },
    [auth.userId, captureCurrentLocation],
  );

  const handleNearbyStateChange = useCallback(
    (next: OneLocationNearbyPresenceState, confirmedCheckIn?: true) => {
      // Keep the ref current in the same turn as the callback. The entry GPS
      // request can already be in flight here, and waiting for the state-sync
      // effect would leave a small window where its late result can still move
      // the camera away from a venue that has just been restored.
      nearbyPresenceStateRef.current = next;
      setNearbyPresenceState(next);
      if (!auth.userId) return;
      updateOneLocationControlState(auth.userId, (current) => ({
        ...current,
        paused: confirmedCheckIn && next.presence ? false : current.paused,
        nearbyPresenceActive: Boolean(next.presence),
        nearbyCheckedInAt: next.presence?.checkedInAt ?? null,
      }));
    },
    [auth.userId],
  );

  const moveCameraAndPublishZoom = useCallback(
    async (
      map: GoogleMap,
      camera: {
        coordinate: { lat: number; lng: number };
        zoom: number;
        animate: boolean;
      },
    ) => {
      const cameraRevision = settledCameraRevisionRef.current;
      const cameraCommandGeneration = ++cameraCommandGenerationRef.current;
      try {
        await map.setCamera(camera);
      } catch (error) {
        const pendingInitialFrame = initialFrameCommandRef.current;
        if (
          pendingInitialFrame &&
          !framedInitialMarkersRef.current &&
          mapRef.current === map &&
          rendererReadyRef.current &&
          cameraCommandGenerationRef.current === cameraCommandGeneration
        ) {
          // A rejected explicit move never took ownership of the viewport. Let
          // the already-reserved first-load frame inherit this generation so a
          // queued/future marker pass can still leave the neutral world camera.
          pendingInitialFrame.generation = cameraCommandGeneration;
          pendingInitialFrame.cameraRevision = settledCameraRevisionRef.current;
        }
        throw error;
      }
      // Compatibility bridges can accept a camera command without ever
      // reporting idle. Publish that target only after acceptance, and never
      // overwrite a newer authoritative report (or a replacement/revoked map)
      // when this promise resolves late.
      if (
        mapRef.current === map &&
        rendererReadyRef.current &&
        cameraCommandGenerationRef.current === cameraCommandGeneration &&
        settledCameraRevisionRef.current === cameraRevision
      ) {
        cameraReportsAuthorizedRef.current = true;
        setSettledCameraZoom(camera.zoom);
      }
    },
    [],
  );

  const focusSelfPoint = useCallback(
    async (
      point: PlainLocationPoint,
      options: {
        animate: boolean;
        select: boolean;
        moveCamera?: boolean;
      },
    ) => {
      const currentLocation: RenderMarker = {
        key: "current-device-location",
        kind: "self",
        label: "You",
        shortLabel: SELF_SHORT_LABEL,
        point,
        tint: SELF_TINT,
      };
      setSelfMarker(currentLocation);
      if (options.select) setSelected(currentLocation);
      if (auth.userId) {
        const workspace = readLocationWorkspaceMemory(auth.userId);
        writeLocationWorkspaceMemory(auth.userId, {
          ...workspace,
          myLocationPoint: point,
        });
      }
      if (options.moveCamera === false) return;
      const targetZoom = zoomForAccuracy(point.accuracyM);
      const map = mapRef.current;
      if (!map || !rendererReadyRef.current) return;
      await moveCameraAndPublishZoom(map, {
        coordinate: { lat: point.latitude, lng: point.longitude },
        zoom: targetZoom,
        animate: options.animate,
      });
    },
    [auth.userId, moveCameraAndPublishZoom],
  );

  useEffect(() => {
    if (!auth.userId || demoMode) return;
    const point = readLocationWorkspaceMemory(auth.userId).myLocationPoint;
    if (!point) return;
    setSelfMarker({
      key: "current-device-location",
      kind: "self",
      label: "You",
      shortLabel: SELF_SHORT_LABEL,
      point,
      tint: SELF_TINT,
    });
  }, [auth.userId, demoMode]);

  const refresh = useCallback(async () => {
    if (!vaultOwnerToken || !auth.userId || !rendererReady) return;
    if (refreshInFlightRef.current) {
      // A slow refresh used to swallow every tick that landed during it, and
      // the map then sat on whatever it had until some later tick happened to
      // find the door open. Remember that someone asked instead, and run once
      // more as soon as this one finishes, so the map converges on the truth
      // rather than on timing.
      refreshRequestedWhileBusyRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    const refreshGeneration = ++refreshGenerationRef.current;
    const preferenceRevision = preferenceRevisionRef.current;
    setStatus((current) => current === "unavailable" ? current : "loading");
    try {
      if (demoMode) {
        const demoMarkers = locationMapDemoPeople().map((person) => ({
          ...person,
          kind: "person" as const,
          shortLabel: firstNameFromLabel(person.label) || person.label,
        }));
        markerSignatureRef.current = markerSignature(demoMarkers);
        setMarkers(demoMarkers);
        setEntryMarkersSettled(true);
        setStatus((current) => current === "unavailable" ? current : "ready");
        return;
      }
      const state = await OneLocationService.getMapState(vaultOwnerToken);
      const resolved = await Promise.all(
        state.markers.map(async (marker): Promise<RenderMarker | null> => {
          try {
            const point = await decryptLocationEnvelope({
              userId: auth.userId!,
              envelope: marker.envelope,
            });
            return {
              key:
                marker.envelope.id ||
                `${marker.grant.id}:${marker.envelope.capturedAt}`,
              point,
              avatarUrl: marker.grant.ownerPhotoUrl ?? null,
              userId: marker.grant.ownerUserId,
              label: displayLabel(marker),
              shortLabel: displayShortLabel(marker),
              kind: "person",
              grantId: marker.grant.id,
              capturedAt: marker.envelope.capturedAt ?? null,
            } satisfies RenderMarker;
          } catch {
            // A device without the recipient private key must not show a stale or
            // guessed marker. The owner can re-share after the recipient restores it.
            return null;
          }
        }),
      );
      if (
        !mountedRef.current ||
        !rendererReadyRef.current ||
        refreshGenerationRef.current !== refreshGeneration ||
        preferenceRevisionRef.current !== preferenceRevision
      ) {
        return;
      }
      const nextMarkers = resolved.filter(
        (item): item is RenderMarker => item !== null,
      );
      setPreferences(state.preferences);
      if (
        Number.isFinite(state.freshnessSeconds) &&
        state.freshnessSeconds > 0
      ) {
        setFreshnessSeconds(state.freshnessSeconds);
      }
      const nextSignature = markerSignature(nextMarkers);
      if (nextSignature !== markerSignatureRef.current) {
        markerSignatureRef.current = nextSignature;
        setMarkers(nextMarkers);
      }
      setEntryMarkersSettled(true);
      setStatus((current) => current === "unavailable" ? current : "ready");
    } catch {
      if (
        mountedRef.current &&
        rendererReadyRef.current &&
        refreshGenerationRef.current === refreshGeneration
      ) {
        setEntryMarkersSettled(true);
        setStatus((current) => current === "unavailable" ? current : "error");
      }
    } finally {
      if (refreshGenerationRef.current === refreshGeneration) {
        refreshInFlightRef.current = false;
        // Serve the tick that arrived while this one was running. Chained
        // rather than recursive, so a permanently slow backend cannot stack
        // calls on top of each other.
        if (
          refreshRequestedWhileBusyRef.current &&
          mountedRef.current &&
          rendererReadyRef.current
        ) {
          refreshRequestedWhileBusyRef.current = false;
          void refreshRef.current?.();
        }
      }
    }
  }, [auth.userId, demoMode, rendererReady, vaultOwnerToken]);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  const refreshShareCount = useCallback(async () => {
    if (demoMode || !vaultOwnerToken || !auth.userId) return;
    try {
      const state = await OneLocationStateResource.load(auth.userId, () =>
        OneLocationService.getState(vaultOwnerToken),
      );
      if (!mountedRef.current) return;
      const people = activeSharePeopleFromGrants(state.ownerGrants);
      setActiveShareCount(people.length);
      setActiveSharePeople(people);
    } catch {
      // A status count is non-critical; leave the last-known value in place.
    }
  }, [auth.userId, demoMode, vaultOwnerToken]);

  useEffect(() => {
    if (!auth.userId || !vaultOwnerToken || demoMode) return;
    return subscribeToOneLocationStateChanges((detail) => {
      if (detail.userId !== auth.userId) return;
      if (detail.domains.includes("workspace")) {
        void refreshShareCount();
        void refreshRef.current?.();
      }
      if (!detail.domains.includes("map_preferences")) return;
      const revision = ++preferenceRevisionRef.current;
      void OneLocationService.getMapPreferences(vaultOwnerToken)
        .then((next) => {
          if (!mountedRef.current || preferenceRevisionRef.current !== revision)
            return;
          const accepted =
            next.rendererConsentVersion ===
            GOOGLE_MAPS_RENDERER_CONSENT_VERSION;
          setPreferences(next);
          setAcceptedRenderer(accepted);
          setRendererPreparationPending(false);
          setRendererPreparationError(null);
          writeCachedRendererConsentAccepted(auth.userId, accepted);
        })
        .catch(() => {
          if (!mountedRef.current || preferenceRevisionRef.current !== revision) return;
          setRendererPreparationPending(false);
          setRendererPreparationError("Your map could not be prepared. Check your connection and try again.");
        });
    });
  }, [auth.userId, demoMode, refreshShareCount, vaultOwnerToken]);

  useEffect(() => {
    if (!sharingPopoverOpen) return;
    const close = () => { if (!isPersonProfilePreviewOpen()) setSharingPopoverOpen(false); };
    window.addEventListener("scroll", close, true);
    return () => window.removeEventListener("scroll", close, true);
  }, [sharingPopoverOpen]);

  useEffect(() => {
    if ((activeShareCount ?? 0) === 0 && sharingPopoverOpen) {
      setSharingPopoverOpen(false);
    }
  }, [activeShareCount, sharingPopoverOpen]);

  useEffect(() => {
    const markerIndex = markerByMapIdRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      markerIdsRef.current = [];
      lastMarkerBatchFingerprintRef.current = null;
      selfCircleIdRef.current = null;
      nearbyCircleIdsRef.current = [];
      markerIndex.clear();
      // Deliberately does NOT destroy the map. The create effect's cleanup is
      // the single teardown owner and also runs on unmount, through the lock
      // that keeps destroys ordered against the next mount's create. A second
      // owner destroying MAP_ID unlocked from here is exactly how a live map
      // used to get torn down behind a screen that thought it was ready.
      // Android draws the native map behind the WebView. Restore every layer on
      // exit so no other Hussh surface becomes transparent.
      document.documentElement.classList.remove("one-location-map-native");
      document.body.classList.remove("one-location-map-native");
    };
  }, []);

  // Open the neutral renderer directly, but only read existing acceptance.
  // Reopening or retrying must never replace revoked/outdated consent.
  useEffect(() => {
    const userId = auth.userId;
    if (!vaultOwnerToken || !userId) return;
    const revision = ++preferenceRevisionRef.current;
    if (demoMode) {
      setPreferences({ presenceMode: "ghost" });
      setRendererPreparationPending(false);
      return;
    }
    let cancelled = false;
    setRendererPreparationPending(true);
    setRendererPreparationError(null);
    void OneLocationService.getMapPreferences(vaultOwnerToken)
      .then((current) => {
        if (cancelled || preferenceRevisionRef.current !== revision) return;
        const accepted = current.rendererConsentVersion === GOOGLE_MAPS_RENDERER_CONSENT_VERSION;
        setPreferences(current);
        setAcceptedRenderer(accepted);
        setRendererPreparationPending(false);
        writeCachedRendererConsentAccepted(userId, accepted);
      })
      .catch(() => {
        if (cancelled || preferenceRevisionRef.current !== revision) return;
        setRendererPreparationPending(false);
        setRendererPreparationError("Your map could not be prepared. Check your connection and try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [auth.userId, demoMode, rendererPreparationRetry, vaultOwnerToken]);

  useEffect(() => {
    markerSignatureRef.current = "";
    framedInitialMarkersRef.current = false;
    initialFrameCommandRef.current = null;
    setMarkers([]);
    setSelected(null);
    setSearchQuery("");
  }, [demoMode]);

  useEffect(() => {
    setEntryMarkersSettled(false);
  }, [auth.userId, demoMode, vaultOwnerToken]);

  useEffect(() => {
    if (!vaultOwnerToken || !rendererReady) return;
    void refresh();
    if (demoMode) return;
    void refreshShareCount();
    // Both polls ride the shared idle clock: one wake, after a frame, never
    // while hidden (lib/perf/idle-scheduler.ts). The outgoing-share count
    // changes far less often than live positions, so it keeps the slower
    // cadence.
    const unregisterRefresh = registerPeriodicTask({
      id: "location-map:markers",
      intervalMs: 5_000,
      run: () => refresh(),
    });
    const unregisterShareCount = registerPeriodicTask({
      id: "location-map:share-count",
      intervalMs: 30_000,
      run: () => refreshShareCount(),
    });
    // Returning to the app is exactly when the map is most wrong, and the
    // interval only ever checked visibility on its own schedule -- so coming
    // back showed a position up to five seconds stale before anything moved.
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      void refresh();
      void refreshShareCount();
    };
    document.addEventListener("visibilitychange", onVisibility);
    let appListener: { remove: () => Promise<void> } | undefined;
    if (isNative()) {
      void CapacitorApp.addListener("appStateChange", ({ isActive }) => {
        if (isActive) {
          void refresh();
          void refreshShareCount();
        }
      }).then((listener) => {
        appListener = listener;
      });
    }
    return () => {
      unregisterRefresh();
      unregisterShareCount();
      document.removeEventListener("visibilitychange", onVisibility);
      void appListener?.remove();
    };
  }, [demoMode, refresh, refreshShareCount, rendererReady, vaultOwnerToken]);

  useEffect(() => {
    // The renderer itself may initialize before consent -- what stays gated
    // behind rendererReady is any real coordinate. Below, a neutral world
    // view with zero markers is used until consent is given (same principle
    // demo mode already relies on: engaging the SDK is not the sensitive
    // part, showing this owner's own private data on it is). Real position
    // and recipient markers are set later, entirely by the separate
    // rendererReady-gated effects below, once this same map instance exists.
    if (!mapElement.current) return;
    const element = mapElement.current;
    const apiKey = mapApiKey();
    if (!apiKey) {
      setUnavailableReason("maps-key");
      setStatus("unavailable");
      return;
    }
    let cancelled = false;
    const markerIndex = markerByMapIdRef.current;
    // Claimed before any await, so a later mount always wins the id even if
    // React runs this effect before the previous instance's cleanup.
    const claim = claimNativeMap(MAP_ID);
    if (isNative()) {
      document.documentElement.classList.add("one-location-map-native");
      document.body.classList.add("one-location-map-native");
    }
    // Only ever reads this device's OWN last-known point, and only once
    // consent already exists (a returning session via the cache above) --
    // never before the person has agreed to use this renderer at all.
    const busSnapshot = LocationBus.getState().snapshot;
    const cachedPoint = rendererReady
      ? readLocationWorkspaceMemory(auth.userId).myLocationPoint ??
        (busSnapshot
          ? {
              latitude: busSnapshot.latitude,
              longitude: busSnapshot.longitude,
              accuracyM: busSnapshot.accuracyM ?? null,
              capturedAt: busSnapshot.capturedAt,
              sourcePlatform: busSnapshot.sourcePlatform ?? "web",
            }
          : null)
      : null;
    const superseded = () => cancelled || isNativeMapSuperseded(MAP_ID, claim);

    void withNativeMapLock(MAP_ID, async () => {
      // Never touch the bridge on behalf of a mount that is already gone: the
      // point of the lock is that a superseded instance cannot register a map
      // the live instance would then inherit and destroy out from under.
      if (superseded()) return;
      await waitForLaidOutBox(element);
      if (superseded()) return;
      // The renderer is laid out by now (that is what the await above is for),
      // so the neutral view can be derived from the box it will actually paint
      // into instead of assuming one. A fixed `{ lat: 20, lng: 0 }, zoom: 2`
      // showed Google's out-of-world backdrop as a blank strip above the map on
      // any viewport taller than ~908 px — see `map-world-view.ts` for the
      // arithmetic and why it fails per-device rather than per-build.
      const worldView = neutralWorldCamera(measureMapBox(element));
      const initialCenter = cachedPoint
        ? { lat: cachedPoint.latitude, lng: cachedPoint.longitude }
        : initialDemoModeRef.current
          ? { lat: 37.7749, lng: -122.4194 }
          : worldView.center;
      const initialZoom = cachedPoint
        ? zoomForAccuracy(cachedPoint.accuracyM)
        : initialDemoModeRef.current
          ? 11
          : worldView.zoom;
      const map = await GoogleMap.create({
        id: MAP_ID,
        element,
        apiKey,
        forceCreate: true,
        config: {
          center: initialCenter,
          zoom: initialZoom,
          // Keep the renderer from shrinking the world below its viewport.
          minZoom: worldView.zoom,
          disableDefaultUI: true,
          // `styles` is deliberately NOT passed.
          //
          // @capacitor/google-maps sets its own `mapId` because advanced
          // markers require one, and Google ignores `styles` entirely whenever
          // a mapId is present — logging "A Map's styles property cannot be
          // set when a mapId is present" on every single map create. So this
          // was never theming anything: it was dead config that produced a
          // warning each time the map mounted, and made the console look like
          // the map was failing when it was not.
          //
          // Restoring a dark map means styling the mapId in the Google Cloud
          // console, which is where a mapId's appearance now lives. Passing
          // DARK_MAP_STYLES here cannot do it.
        },
      });
      if (superseded()) {
        // Still holding the lock, so this can only be destroying the map this
        // very call created -- never one a later mount registered.
        await map.destroy().catch(() => undefined);
        return;
      }
      mapRef.current = map;
      if (!isCheckInSurface && !framedInitialMarkersRef.current && !initialFrameCommandRef.current) {
        // Reserve entry before the renderer becomes interactive. Explicit camera
        // actions can then supersede it while location/decryption is still pending.
        initialFrameCommandRef.current = {
          cameraRevision: settledCameraRevisionRef.current,
          generation: ++cameraCommandGenerationRef.current,
        };
      }
      mapMinimumZoomRef.current = worldView.zoom;
      placeholderCameraRetiredRef.current = Boolean(
        cachedPoint || initialDemoModeRef.current,
      );
      if (!isNative()) {
        try {
          const overlay = await createWebSelfAvatarOverlay(
            map,
            element,
            initialCenter,
          );
          if (superseded()) {
            overlay.destroy();
            return;
          }
          webAvatarOverlayRef.current = overlay;
          setWebAvatarOverlay(overlay);
        } catch {
          // Legacy web adapters retain the existing safe geographic fallback.
        }
      }
      if (superseded()) return;
      cameraReportsAuthorizedRef.current = rendererReady;
      const currentInstance = () => !superseded() && mapRef.current === map;
      setCameraProjectionEnabled(false);
      // Gives the renderer-owned owner dot a correct initial scale even on an
      // older bridge that never emits camera callbacks. A neutral camera has
      // no authority to size a private location, even for a returning consented
      // session with no cached device point, so it stays null until a real
      // camera target is known.
      setSettledCameraZoom(
        rendererReady && (cachedPoint || initialDemoModeRef.current)
          ? initialZoom
          : null,
      );
      // The name pills and owner avatar are HTML above the map, so they need to
      // know what the renderer is showing. Bounds may arrive during a gesture,
      // but they are not a proof that React and the renderer will paint the same
      // frame. Move-start hides those overlays on every platform; only idle
      // publishes the settled camera and makes them eligible to return.
      //
      // Each listener is optional on compatibility bridges. Register them
      // independently so one missing callback cannot leave a successfully
      // registered sibling in a half-working state.
      const readCamera = (
        data: MapCameraEvent | null,
      ): MapNameLabelCamera | null => {
        const bounds = data?.bounds;
        if (!bounds) return null;
        return {
          north: bounds.northeast.lat,
          south: bounds.southwest.lat,
          east: bounds.northeast.lng,
          west: bounds.southwest.lng,
          zoom: Number(data.zoom) || 0,
          bearing: Number(data.bearing) || 0,
          tilt: Number(data.tilt) || 0,
        };
      };
      let cameraGestureSinceSettle = false;
      const publishCameraSettled = (nextCamera: MapNameLabelCamera) => {
        if (!currentInstance()) return;
        if (rendererReadyRef.current && !cameraReportsAuthorizedRef.current) {
          return;
        }
        if (cameraFrameRef.current !== null) {
          window.cancelAnimationFrame(cameraFrameRef.current);
          cameraFrameRef.current = null;
        }
        if (cameraSettleTimerRef.current !== null) {
          window.clearTimeout(cameraSettleTimerRef.current);
          cameraSettleTimerRef.current = null;
        }
        pendingCameraRef.current = null;
        const cameraRevision = ++settledCameraRevisionRef.current;
        const initialFrameCommand = initialFrameCommandRef.current;
        if (initialFrameCommand) {
          if (
            cameraGestureSinceSettle ||
            initialFrameCommand.generation !==
              cameraCommandGenerationRef.current
          ) {
            // A genuine gesture or a newer explicit camera command owns the
            // viewport. Retire the automatic first-load fit instead of letting
            // it move the camera back over that user intent.
            initialFrameCommandRef.current = null;
            framedInitialMarkersRef.current = true;
          } else {
            // Creation can emit its first idle/bounds report while native marker
            // or padding writes are still pending. Keep the shared reservation
            // current so every queued marker pass does not reject it forever.
            initialFrameCommand.cameraRevision = cameraRevision;
          }
        }
        cameraGestureSinceSettle = false;
        setMapCamera(nextCamera);
        setCameraReported(true);
        setSettledCameraZoom(nextCamera.zoom);
        setCameraMoving(false);
      };
      let idleListenerRegistered = false;
      const publishMovingCamera = (data: MapCameraEvent | null) => {
        if (!currentInstance()) return;
        const nextCamera = readCamera(data);
        if (!nextCamera) return;

        // Both native SDK adapters emit bounds from their camera-idle callback
        // (iOS before idle, Android after it). Treat that native bounds payload
        // as authoritative even when idle registration succeeded: older bridge
        // versions can accept the listener and then never deliver it.
        if (isNative()) {
          publishCameraSettled(nextCamera);
          return;
        }

        // Capacitor web derives move-start from `center_changed`, but fixed-
        // centre wheel/pinch zoom can emit only bounds. Hide HTML overlays on
        // every bounds frame, then settle from the last frame if idle is
        // unsupported or never emitted.
        if (!isNative()) {
          setCameraMoving(true);
          if (cameraSettleTimerRef.current !== null) {
            window.clearTimeout(cameraSettleTimerRef.current);
          }
          cameraSettleTimerRef.current = window.setTimeout(() => {
            cameraSettleTimerRef.current = null;
            if (!currentInstance()) return;
            const settled = pendingCameraRef.current ?? nextCamera;
            publishCameraSettled(settled);
          }, WEB_CAMERA_SETTLE_FALLBACK_MS);
        }
        pendingCameraRef.current = nextCamera;
        if (cameraFrameRef.current !== null) return;
        cameraFrameRef.current = window.requestAnimationFrame(() => {
          cameraFrameRef.current = null;
          if (!currentInstance()) return;
          const next = pendingCameraRef.current;
          if (!next) return;
          setMapCamera(next);
          setCameraReported(true);
        });
      };
      const publishSettledCamera = (data: MapCameraEvent | null) => {
        if (!currentInstance()) return;
        const nextCamera = readCamera(data);
        if (nextCamera) publishCameraSettled(nextCamera);
      };
      let boundsListenerRegistered = false;
      try {
        await map.setOnBoundsChangedListener(publishMovingCamera);
        boundsListenerRegistered = true;
      } catch {
        // The idle listener below may still provide a complete camera.
      }
      try {
        await map.setOnCameraIdleListener(publishSettledCamera);
        idleListenerRegistered = true;
      } catch {
        // Web debounces bounds; native treats its trailing bounds as settled.
      }
      let moveStartedListenerRegistered = false;
      if (boundsListenerRegistered || idleListenerRegistered) {
        try {
          await map.setOnCameraMoveStartedListener((event) => {
            if (!currentInstance()) return;
            if (event.isGesture && rendererReadyRef.current &&
              (isNative() || isCheckInSurface || initialDemoModeRef.current)) {
              // Native reports genuine gestures; Web also labels programmatic
              // center_changed as gestures, so placeholder ownership uses DOM input.
              if (isNative()) placeholderCameraRetiredRef.current = true;
              cameraGestureSinceSettle = true;
              cameraReportsAuthorizedRef.current = true;
              cameraCommandGenerationRef.current += 1;
              initialFrameCommandRef.current = null;
              framedInitialMarkersRef.current = true;
            }
            setCameraMoving(true);
          });
          moveStartedListenerRegistered = true;
        } catch {
          // Bounds still protects web. Native cannot safely project HTML
          // without move-start because its bounds callback trails the gesture.
        }
      }
      if (!currentInstance()) return;
      setCameraProjectionEnabled(
        isNative()
          ? moveStartedListenerRegistered &&
              (boundsListenerRegistered || idleListenerRegistered)
          : boundsListenerRegistered,
      );
      await map.setOnMarkerClickListener((event) => {
        if (!currentInstance()) return;
        const marker = markerByMapIdRef.current.get(event.markerId);
        if (!marker) return;
        setSelected(marker);
        void moveCameraAndPublishZoom(map, {
          coordinate: {
            lat: marker.point.latitude,
            lng: marker.point.longitude,
          },
          zoom: 15,
          animate: true,
        }).catch(() => undefined);
      });
      if (!currentInstance()) return;
      setMapReady(true);
      // Clears a prior "unavailable" from a retried create. status is also
      // driven by the marker-refresh effect below, which only runs once on
      // mount (keyed on rendererReady, not mapReady) -- a retry that
      // recovers after that effect already ran would otherwise sit on
      // stale/no data forever, so ask it to run again here too.
      setStatus((current) => (current === "unavailable" ? "idle" : current));
      void refresh();
    }).catch(() => {
      if (cancelled) return;
      setUnavailableReason("renderer");
      setStatus("unavailable");
    });
    return () => {
      cancelled = true;
      setMapReady(false);
      webAvatarOverlayRef.current?.destroy();
      webAvatarOverlayRef.current = null;
      setWebAvatarOverlay(null);
      webPersonAvatarBatchRef.current?.destroy();
      webPersonAvatarBatchRef.current = null;
      setWebPersonAvatarHosts(new Map());
      if (cameraFrameRef.current !== null) {
        window.cancelAnimationFrame(cameraFrameRef.current);
        cameraFrameRef.current = null;
      }
      if (cameraSettleTimerRef.current !== null) {
        window.clearTimeout(cameraSettleTimerRef.current);
        cameraSettleTimerRef.current = null;
      }
      pendingCameraRef.current = null;
      settledCameraRevisionRef.current += 1;
      cameraCommandGenerationRef.current += 1;
      cameraReportsAuthorizedRef.current = false;
      nativeMapPaddingRef.current = { top: 0, right: 0, bottom: 0, left: 0 };
      nativeMapPaddingCommandRef.current = Promise.resolve();
      setMapCamera(null);
      setCameraReported(false);
      setCameraProjectionEnabled(false);
      setSettledCameraZoom(null);
      // Destroy the native map instance and drop the ref on teardown. Without
      // this, closing Your Map left the @capacitor/google-maps instance
      // (registered under MAP_ID) alive; re-opening then raced a fresh create()
      // against the stale instance and rendered a blank canvas the second time.
      //
      // This effect is the single owner of teardown -- it runs on unmount as
      // well as on re-run -- and the destroy goes through the lock so it can
      // never interleave with a create the next mount has already started.
      const staleMap = mapRef.current;
      mapRef.current = null;
      markerIdsRef.current = [];
      lastMarkerBatchFingerprintRef.current = null;
      selfCircleIdRef.current = null;
      nearbyCircleIdsRef.current = [];
      nearbyConnectorIdsRef.current = [];
      markerIndex.clear();
      if (staleMap) {
        void withNativeMapLock(MAP_ID, () => staleMap.destroy()).catch(
          () => undefined,
        );
      }
    };
    // rendererReady is read once, at creation time, only to decide the
    // starting center -- intentionally not a dependency. Consent flips this
    // value later without tearing the map instance down and rebuilding it;
    // the entry-location effect below re-centers the existing instance once
    // consent and a real position both land. mapRetryToken exists purely to
    // force a re-run from the unavailable overlay's "Try again" control --
    // the effect already tears down and recreates cleanly on every re-run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.userId, mapRetryToken]);

  useEffect(() => {
    if (
      !rendererReady ||
      !mapReady ||
      !auth.userId ||
      entryLocationRequestedRef.current
    ) {
      return;
    }
    entryLocationRequestedRef.current = true;
    const userId = auth.userId;
    const deferEntryCamera = !isCheckInSurface && !demoMode;
    if (readOneLocationControlState(userId).paused) {
      setEntryLocationSettled(true);
      return;
    }
    let cancelled = false;
    const busSnapshot = LocationBus.getState().snapshot;
    const cachedPoint =
      readLocationWorkspaceMemory(userId).myLocationPoint ??
      (busSnapshot
        ? {
            latitude: busSnapshot.latitude,
            longitude: busSnapshot.longitude,
            accuracyM: busSnapshot.accuracyM ?? null,
            capturedAt: busSnapshot.capturedAt,
            sourcePlatform: busSnapshot.sourcePlatform ?? "web",
          }
        : null);
    const shouldMoveCameraToDevice = () => {
      if (!isCheckInSurface) return true;
      const activePresence = nearbyPresenceStateRef.current.presence;
      return !(
        typeof activePresence?.placeLat === "number" &&
        typeof activePresence.placeLng === "number" &&
        Number.isFinite(activePresence.placeLat) &&
        Number.isFinite(activePresence.placeLng)
      );
    };

    void (async () => {
      let settledFromCache = false;
      if (cachedPoint) {
        if (!deferEntryCamera) {
          framedInitialMarkersRef.current = true;
          initialFrameCommandRef.current = null;
        }
        await focusSelfPoint(cachedPoint, {
          animate: false,
          select: false,
          moveCamera: !deferEntryCamera && shouldMoveCameraToDevice(),
        });
        if (!cancelled) {
          settledFromCache = true;
          setEntryLocationSettled(true);
        }
      }
      try {
        if (cancelled || readOneLocationControlState(userId).paused) return;
        const point = await captureCurrentLocation();
        if (cancelled || readOneLocationControlState(userId).paused) return;
        if (!deferEntryCamera) {
          framedInitialMarkersRef.current = true;
          initialFrameCommandRef.current = null;
        }
        await focusSelfPoint(point, {
          animate: true,
          select: false,
          // Presence and GPS load concurrently. If presence won the race, keep
          // the freshly captured point as device state without letting its late
          // completion pan away from the active venue.
          moveCamera: !deferEntryCamera && shouldMoveCameraToDevice(),
        });
      } catch {
        // Entry focus is best-effort. The explicit Locate control remains
        // available for denied permissions, disabled services, or timeouts.
      } finally {
        if (!cancelled && !settledFromCache) setEntryLocationSettled(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    auth.userId,
    captureCurrentLocation,
    demoMode,
    focusSelfPoint,
    isCheckInSurface,
    mapReady,
    rendererReady,
  ]);

  /**
   * Accept a new focus only when something actually changed.
   *
   * The drawer republishes on every presence poll (every 15 s while checked
   * in). Storing each fresh object would retear and redraw the circle, the
   * connector and the pin on a timer, which reads as a flicker on the map.
   */
  const handlePlaceFocusChange = useCallback(
    (focus: NearbyCheckInPlaceFocus | null) => {
      setNearbyPlaceFocus((current) => {
        if (current === focus) return current;
        if (!current || !focus) return focus;
        const unchanged =
          current.placeId === focus.placeId &&
          current.label === focus.label &&
          current.latitude === focus.latitude &&
          current.longitude === focus.longitude &&
          current.distanceMeters === focus.distanceMeters &&
          current.active === focus.active;
        return unchanged ? current : focus;
      });
    },
    [],
  );

  const hasActivePresence = Boolean(nearbyPresenceState.presence);
  const activePlaceLatitude = nearbyPresenceState.presence?.placeLat;
  const activePlaceLongitude = nearbyPresenceState.presence?.placeLng;
  const activePlaceLabel = nearbyPresenceState.presence?.placeLabel;
  const activeCheckedInAt = nearbyPresenceState.presence?.checkedInAt;
  const activeCheckInLabel = hasActivePresence
    ? activePlaceLabel?.trim() || "Your check-in place"
    : nearbyPlaceFocus?.active ? nearbyPlaceFocus.label : null;

  /**
   * The sheet publishes selection focus only while it is open, but the active
   * presence is authoritative and survives dismiss/reopen. Build the live
   * venue focus from that server state so closing the drawer cannot snap the
   * avatar back to the device's GPS coordinate mid check-in.
   */
  const displayedPlaceFocus = useMemo<NearbyCheckInPlaceFocus | null>(() => {
    if (!isCheckInSurface || !hasActivePresence) {
      return nearbyPlaceFocus;
    }
    if (
      typeof activePlaceLatitude !== "number" ||
      typeof activePlaceLongitude !== "number" ||
      !Number.isFinite(activePlaceLatitude) ||
      !Number.isFinite(activePlaceLongitude)
    ) {
      return nearbyPlaceFocus;
    }
    return {
      placeId: nearbyPlaceFocus?.active ? nearbyPlaceFocus.placeId : "",
      label: activePlaceLabel?.trim() || "Your check-in place",
      latitude: activePlaceLatitude,
      longitude: activePlaceLongitude,
      distanceMeters: nearbyPlaceFocus?.active
        ? nearbyPlaceFocus.distanceMeters
        : null,
      active: true,
    };
  }, [
    activePlaceLabel,
    activePlaceLatitude,
    activePlaceLongitude,
    hasActivePresence,
    isCheckInSurface,
    nearbyPlaceFocus,
  ]);

  /**
   * The owner marker shown on this map.
   *
   * Before confirmation it is the device's live fix, so the owner can judge
   * the distance to a candidate place. Once the check-in is active, the public
   * product fact is the venue they chose. Move only the presentation marker to
   * that anchor; `selfMarker` remains the untouched GPS fix used by Locate Me,
   * workspace memory, and every non-check-in workflow.
   *
   * The server-backed venue also makes this resilient when location permission
   * is later unavailable: a live check-in can still show the owner's avatar at
   * the place where they deliberately checked in.
   */
  const mapSelfMarker = useMemo<RenderMarker | null>(() => {
    if (!isCheckInSurface || !displayedPlaceFocus?.active) return selfMarker;
    return {
      key: selfMarker?.key ?? "active-check-in-owner",
      kind: "self",
      label: selfMarker?.label ?? "You",
      shortLabel: selfMarker?.shortLabel ?? SELF_SHORT_LABEL,
      point: {
        latitude: displayedPlaceFocus.latitude,
        longitude: displayedPlaceFocus.longitude,
        capturedAt:
          activeCheckedInAt ??
          selfMarker?.point.capturedAt ??
          new Date(0).toISOString(),
        sourcePlatform: selfMarker?.point.sourcePlatform ?? "unknown",
      },
      tint: SELF_TINT,
    };
  }, [isCheckInSurface, displayedPlaceFocus, activeCheckedInAt, selfMarker]);

  /** The selected venue has its own pin until the check-in becomes active. */
  const nearbyPlaceMarker = useMemo<RenderMarker | null>(() => {
    if (!displayedPlaceFocus) return null;
    if (isCheckInSurface && displayedPlaceFocus.active) return null;
    if (!nearbyCheckInOpen && !displayedPlaceFocus.active) return null;
    return {
      key: `nearby-place:${displayedPlaceFocus.placeId || "active"}`,
      kind: "place",
      label: displayedPlaceFocus.label,
      // A venue is a public place the owner picked, so the pill may name it in
      // full -- unlike a person, whose full name stays in the tray.
      shortLabel: displayedPlaceFocus.label,
      point: {
        latitude: displayedPlaceFocus.latitude,
        longitude: displayedPlaceFocus.longitude,
        // A published venue location, not a reading from any receiver.
        capturedAt: new Date(0).toISOString(),
        sourcePlatform: "unknown",
      },
      tint: displayedPlaceFocus.active ? PLACE_ACTIVE_TINT : PLACE_PENDING_TINT,
    };
  }, [displayedPlaceFocus, isCheckInSurface, nearbyCheckInOpen]);

  const visibleMarkers = useMemo(() => {
    // Private-share pins are Your Map's answer to "where are the people who
    // share with me". Drawing them behind the check-in flow put that answer on
    // both screens and made the two read as one feature. Check-in previews the
    // owner and candidate separately, then collapses them into the owner's
    // avatar at the venue once the check-in becomes active.
    const next = isCheckInSurface ? [] : [...markers];
    if (mapSelfMarker) next.push(mapSelfMarker);
    if (nearbyPlaceMarker) next.push(nearbyPlaceMarker);
    return next;
  }, [isCheckInSurface, mapSelfMarker, markers, nearbyPlaceMarker]);

  /**
   * Web uses a renderer-owned overlay throughout gestures. The legacy/native
   * HTML avatar is visible only while the camera is safe to project. Its circle remains
   * geographically anchored underneath it and takes over whenever the camera
   * moves or rotates. Keeping that fallback alive removes the asynchronous
   * remove/add handoff that could blink or redraw every private pin during a
   * gesture. Unlike a marker, the circle is centre-anchored and never clusters.
   */
  const selfPinDrawnAsAvatar =
    rendererReady &&
    cameraProjectionEnabled &&
    cameraReported &&
    !cameraMoving &&
    Boolean(mapCamera && isMapCameraProjectionSafe(mapCamera));

  const selfMarkerAccessibleLabel =
    isCheckInSurface && displayedPlaceFocus?.active
      ? `Your check-in at ${displayedPlaceFocus.label}`
      : "Your location";

  const checkInDetailsRef = useRef<HTMLDetailsElement>(null);
  const selectSelfMarker = useCallback(() => {
    if (isCheckInSurface && displayedPlaceFocus?.active && checkInDetailsRef.current) {
      checkInDetailsRef.current.open = true;
      checkInDetailsRef.current.querySelector("summary")?.focus({ preventScroll: true });
      return;
    }
    // A cached point may exist before consent or after it is revoked. Never let
    // even a stale queued activation disclose that coordinate to the renderer.
    if (!rendererReady || !mapSelfMarker) return;
    setSelected(mapSelfMarker);
    const map = mapRef.current;
    if (!map) return;
    void moveCameraAndPublishZoom(map, {
      coordinate: {
        lat: mapSelfMarker.point.latitude,
        lng: mapSelfMarker.point.longitude,
      },
      zoom: 15,
      animate: true,
    }).catch(() => undefined);
  }, [displayedPlaceFocus?.active, isCheckInSurface, mapSelfMarker, moveCameraAndPublishZoom, rendererReady]);

  /**
   * Non-owner pins managed as one renderer batch. The owner fallback is a
   * separate circle below so camera events cannot churn this array.
   */
  const rendererMarkers = useMemo(
    () =>
      rendererReady
        ? visibleMarkers.filter((marker) => marker.kind !== "self")
        : [],
    [rendererReady, visibleMarkers],
  );

  /**
   * Past this many pins the renderer merges neighbours into cluster bubbles, so
   * a pin is no longer drawn at its own coordinate. Shared with the pill layer,
   * which has to spread its names further apart while that is true or it would
   * label bubbles that stand for four people with the name of one.
   */
  const clusteringActive = rendererMarkers.length > 8;
  const personAvatarMarkers = useMemo(
    () => isCheckInSurface ? [] : markers.filter(
      marker => webPersonAvatarHosts.has(marker.key) || !clusteringActive,
    ),
    [isCheckInSurface, markers, webPersonAvatarHosts, clusteringActive],
  );

  /**
   * The names floating over the pins.
   *
   * Order and overlap are decided in `layoutMapNameLabels`, which is where the
   * zoomed-out case is actually handled: at world zoom fifty shares fall within
   * a few hundred pixels of each other, and the answer is a handful of readable
   * names rather than fifty pills in a heap.
   */
  const nameLabels = useMemo<PlacedMapNameLabel[]>(() => {
    if (
      !mapCamera ||
      !rendererReady ||
      !cameraProjectionEnabled ||
      status === "unavailable"
    ) {
      return [];
    }
    return layoutMapNameLabels({
      // "My location" over the owner's own avatar is the same fact twice, and
      // the pill is the half that carries no information the face does not.
      labels: (selfPinDrawnAsAvatar
        ? visibleMarkers.filter((marker) => marker.kind !== "self")
        : visibleMarkers
      ).map((marker) => ({
        key: marker.key,
        text: marker.shortLabel,
        kind: marker.kind,
        point: {
          latitude: marker.point.latitude,
          longitude: marker.point.longitude,
        },
        stale: isStaleAt(marker.capturedAt, freshnessSeconds, staleClockMs),
        tintCss: marker.tint ? tintCss(marker.tint) : undefined,
      })),
      camera: mapCamera,
      viewport: mapBox,
      reservedMarker:
        webAvatarOverlay && mapSelfMarker
          ? {
              point: mapSelfMarker.point,
              radiusPx: SELF_AVATAR_MARKER_SIZE_PX / 2,
            }
          : undefined,
      reservedMarkers: (!clusteringActive && (webPersonAvatarHosts.size > 0 || selfPinDrawnAsAvatar))
        ? personAvatarMarkers.map(marker => ({
            key: marker.key,
            point: marker.point,
            radiusPx: SELF_AVATAR_MARKER_SIZE_PX / 2,
            offsetYPx: -SELF_AVATAR_MARKER_SIZE_PX / 2,
          }))
        : [],
      minAnchorDistancePx: clusteringActive
        ? MAP_NAME_LABEL_CLUSTERED_ANCHOR_DISTANCE_PX
        : MAP_NAME_LABEL_MIN_ANCHOR_DISTANCE_PX,
    });
  }, [
    clusteringActive,
    cameraProjectionEnabled,
    freshnessSeconds,
    mapBox,
    mapCamera,
    mapSelfMarker,
    rendererReady,
    selfPinDrawnAsAvatar,
    staleClockMs,
    status,
    visibleMarkers,
    webAvatarOverlay,
    webPersonAvatarHosts,
    personAvatarMarkers,
  ]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    let paddingTimer: number | null = null;
    let lastPaddingKey = "";
    // The people tray is a bottom-sheet overlay that animates its height when
    // expanded. Anchor the camera's bottom inset to the tray's stable bottom
    // edge plus its COLLAPSED footprint, never its live expanded height, so
    // toggling the tray open/closed never re-frames (zooms/pans) the map.
    const COLLAPSED_TRAY_HEIGHT = TRAY_COLLAPSED_HEIGHT_PX;
    const publishPadding = () => {
      const top = topControlsRef.current?.getBoundingClientRect().bottom ?? 72;
      const trayRect = peopleTrayRef.current?.getBoundingClientRect();
      const trayBottomInset = trayRect
        ? Math.max(0, window.innerHeight - trayRect.bottom)
        : 12;
      const desktopCheckInOpen =
        nearbyCheckInOpen && window.matchMedia("(min-width: 768px)").matches;
      const mobileCheckInOpen =
        nearbyCheckInOpen && window.matchMedia("(max-width: 767px)").matches;
      const checkInSheet = mobileCheckInOpen
        ? document.querySelector<HTMLElement>(
            "[data-one-location-nearby-check-in-sheet]",
          )
        : null;
      const mobileSheetInset = checkInSheet
        ? Math.max(
            0,
            window.innerHeight - checkInSheet.getBoundingClientRect().top,
          )
        : 0;
      const padding = {
        top: Math.ceil(top + 12),
        right: desktopCheckInOpen ? DESKTOP_CHECK_IN_PANEL_WIDTH_PX : 20,
        bottom: Math.ceil(
          Math.max(
            trayBottomInset + COLLAPSED_TRAY_HEIGHT + 12,
            mobileSheetInset + 12,
          ),
        ),
        left: 20,
      };
      const key = `${padding.top}:${padding.right}:${padding.bottom}:${padding.left}`;
      // Never re-hit the native bridge with identical padding: a redundant
      // setPadding can still nudge the camera on some SDK versions.
      if (key === lastPaddingKey) return;
      lastPaddingKey = key;
      // NATIVE ONLY. On iOS/Android `setPadding` is a true camera inset
      // (GMSMapView.padding / GoogleMap.setPadding): the zoom is untouched and
      // the map still paints edge to edge, it just keeps the centre and the
      // controls clear of the floating chrome. The @capacitor/google-maps WEB
      // shim is a different operation entirely —
      //
      //   async setPadding({id, padding}) {
      //     const bounds = maps[id].map.getBounds();
      //     if (bounds !== undefined) maps[id].map.fitBounds(bounds, padding);
      //   }
      //
      // — i.e. it re-fits the already-visible world into a box shrunk by this
      // padding. That is a ZOOM-OUT, and a raster map snaps to a whole integer
      // zoom, so the world (z2) drops to z1 and no longer fills the container:
      // Google's own out-of-world grey shows as a band above and below the map
      // and the world repeats horizontally. That is the "gap at top and bottom"
      // QA reported on uat.one.hushh.ai/one/location/map. The container itself
      // is correct and untouched (`h-[100dvh]`, map `absolute inset-0`).
      if (!isNative()) return;
      // Serialize native writes. A resize can publish new geometry while an
      // older bridge call is pending; allowing them to overlap lets the older
      // failure roll back a newer success. The ref records only padding the
      // renderer actually accepted, and a failed write retains the last known
      // applied value rather than guessing that the SDK reset itself to zero.
      nativeMapPaddingCommandRef.current = nativeMapPaddingCommandRef.current
        .then(async () => {
          if (mapRef.current !== map) return;
          await map.setPadding(padding);
          if (mapRef.current === map) nativeMapPaddingRef.current = padding;
        })
        .catch(() => {
          // Retry identical geometry on the next observed layout event. Until
          // then, fits use the last padding the renderer confirmed.
          if (mapRef.current === map && lastPaddingKey === key) {
            lastPaddingKey = "";
          }
        });
    };
    const schedulePadding = () => {
      if (paddingTimer !== null) window.clearTimeout(paddingTimer);
      // ResizeObserver fires throughout the top-controls layout settle. Publish
      // only after geometry settles so the native bridge does not receive a call
      // on every animation frame.
      paddingTimer = window.setTimeout(publishPadding, 80);
    };
    publishPadding();
    // Observe only the top controls (a stable input). The people tray is left
    // out on purpose: its expand/collapse animation must not drive the camera.
    const observer = new ResizeObserver(schedulePadding);
    if (topControlsRef.current) observer.observe(topControlsRef.current);
    const checkInSheet = document.querySelector<HTMLElement>(
      "[data-one-location-nearby-check-in-sheet]",
    );
    if (nearbyCheckInOpen && checkInSheet) observer.observe(checkInSheet);
    window.addEventListener("resize", schedulePadding);
    return () => {
      if (paddingTimer !== null) window.clearTimeout(paddingTimer);
      observer.disconnect();
      window.removeEventListener("resize", schedulePadding);
    };
  }, [mapReady, nearbyCheckInOpen]);

  // The pill layer is positioned in the map box's own pixels, so it needs that
  // box's size and the room the floating chrome takes out of it. Measured from
  // the real elements rather than assumed: the top controls are one row on a
  // desktop and two on a phone, and that ~60px difference decides where the
  // highest name on the map is allowed to sit.
  useEffect(() => {
    const element = mapElement.current;
    if (!element || !mapReady) return;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const rect = element.getBoundingClientRect();
      const controlsBottom =
        topControlsRef.current?.getBoundingClientRect().bottom ?? rect.top;
      const trayRect = peopleTrayRef.current?.getBoundingClientRect();
      // The tray's COLLAPSED footprint, not its live height -- opening the
      // people list must not wipe every name out of the lower half of the map.
      const trayInset = trayRect
        ? Math.max(0, rect.bottom - trayRect.bottom) + TRAY_COLLAPSED_HEIGHT_PX
        : TRAY_COLLAPSED_HEIGHT_PX;
      // Check-in docks to the right from `md` up and rises from the bottom
      // below it, so the room it takes is a different edge on each.
      const checkInSheet = nearbyCheckInOpen
        ? document.querySelector<HTMLElement>(
            "[data-one-location-nearby-check-in-sheet]",
          )
        : null;
      const desktopCheckInOpen =
        nearbyCheckInOpen && window.matchMedia("(min-width: 768px)").matches;
      const mobileSheetInset =
        checkInSheet && !desktopCheckInOpen
          ? Math.max(0, rect.bottom - checkInSheet.getBoundingClientRect().top)
          : 0;
      const next = {
        width: rect.width,
        height: rect.height,
        insetTop: Math.max(0, controlsBottom - rect.top) + 8,
        insetBottom: Math.max(trayInset, mobileSheetInset) + 8,
        insetLeft: 8,
        insetRight:
          (desktopCheckInOpen ? DESKTOP_CHECK_IN_PANEL_WIDTH_PX : 0) + 8,
      };
      setMapBox((current) =>
        current.width === next.width &&
        current.height === next.height &&
        current.insetTop === next.insetTop &&
        current.insetBottom === next.insetBottom &&
        current.insetLeft === next.insetLeft &&
        current.insetRight === next.insetRight
          ? current
          : next,
      );
    };
    const scheduleMeasure = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(measure);
    };
    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(element);
    if (topControlsRef.current) observer.observe(topControlsRef.current);
    const checkInSheet = document.querySelector<HTMLElement>(
      "[data-one-location-nearby-check-in-sheet]",
    );
    if (nearbyCheckInOpen && checkInSheet) observer.observe(checkInSheet);
    window.addEventListener("resize", scheduleMeasure);
    window.addEventListener("orientationchange", scheduleMeasure);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("orientationchange", scheduleMeasure);
    };
    // rendererReady and isCheckInSurface decide whether the top controls and
    // the people tray are mounted at all, and the check-in panel changes which
    // edge of the map is spoken for, so all three have to re-run the measure.
  }, [isCheckInSurface, mapReady, nearbyCheckInOpen, rendererReady]);

  useEffect(() => {
    const element = mapElement.current;
    if (!element || isNative()) return;
    const retirePlaceholder = () => {
      if (!rendererReadyRef.current) return;
      placeholderCameraRetiredRef.current = true;
      if (!isCheckInSurface && !demoMode) {
        // Web labels programmatic center_changed as gestures. Actual DOM input
        // is the authority for retiring the pending entry view on Your Map.
        cameraCommandGenerationRef.current += 1;
        initialFrameCommandRef.current = null;
        framedInitialMarkersRef.current = true;
      }
    };
    const onMapKeyDown = (event: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "+", "-", "="].includes(event.key)) {
        retirePlaceholder();
      }
    };
    element.addEventListener("pointerdown", retirePlaceholder, { passive: true });
    element.addEventListener("wheel", retirePlaceholder, { passive: true });
    element.addEventListener("keydown", onMapKeyDown, true);
    return () => {
      element.removeEventListener("pointerdown", retirePlaceholder);
      element.removeEventListener("wheel", retirePlaceholder);
      element.removeEventListener("keydown", onMapKeyDown, true);
    };
  }, [demoMode, isCheckInSurface, mapReady]);

  /**
   * Keep the neutral world view filling the box after the box changes size.
   *
   * The camera chosen at create is correct for the box that existed then. A
   * rotation or a window resize changes the arithmetic, and a taller box at the
   * same zoom is exactly how the blank strip above the map comes back.
   *
   * Only the placeholder camera is ours to adjust. It can remain visible after
   * consent while the first location is still pending. A real focus, people
   * frame, or gesture retires it; resizing may never take that camera back.
   */
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    // Real coordinates and actual user input permanently retire this placeholder.
    if (rendererReady && (mapSelfMarker || visibleMarkers.length || nearbySearchPoint || displayedPlaceFocus)) {
      placeholderCameraRetiredRef.current = true;
    }
    if (rendererReady && placeholderCameraRetiredRef.current) return;
    if (!(mapBox.width > 0) || !(mapBox.height > 0)) return;
    const worldView = neutralWorldCamera({
      width: mapBox.width,
      height: mapBox.height,
    });
    const previousGeneration = cameraCommandGenerationRef.current;
    const generation = ++cameraCommandGenerationRef.current;
    const pendingInitialFrame = initialFrameCommandRef.current;
    if (pendingInitialFrame?.generation === previousGeneration) {
      // Resizing the neutral placeholder is not a new user camera intent.
      pendingInitialFrame.generation = generation;
    }
    void map
      .setCamera({
        coordinate: worldView.center,
        zoom: worldView.zoom,
        animate: false,
      })
      .catch(() => undefined);
  }, [mapBox.height, mapBox.width, mapReady, rendererReady, mapSelfMarker, visibleMarkers.length, nearbySearchPoint, displayedPlaceFocus]);

  // The tray body's rendered box is height-clamped by its scroll container,
  // so its own size never reflects how tall its content actually is. Track
  // the header and the body's content directly instead, synchronously
  // before paint so there is no grow-in flash, and again whenever either
  // changes size (chips added/removed, search narrows the list, nearby
  // results arrive). The tray section itself only mounts once the renderer
  // is ready, so the dependencies below -- its exact mount condition --
  // make sure this attaches once the refs actually exist, not just once on
  // the component's own first render.
  useLayoutEffect(() => {
    const header = trayHeaderRef.current;
    const content = trayContentRef.current;
    if (!header || !content) return;
    const measure = () => {
      setTrayHeaderHeight(
        Math.max(header.offsetHeight, trayExpanded ? 72 : TRAY_COLLAPSED_HEIGHT_PX),
      );
      setTrayContentHeight(content.offsetHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    observer.observe(content);
    return () => observer.disconnect();
  }, [rendererReady, status, isCheckInSurface, trayExpanded]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const generation = ++nearbyCircleGenerationRef.current;
    const searchPoint = nearbyCheckInOpen ? nearbySearchPoint : null;
    const placeFocus =
      nearbyCheckInOpen || displayedPlaceFocus?.active
        ? displayedPlaceFocus
        : null;
    const placeCenter = placeFocus
      ? { lat: placeFocus.latitude, lng: placeFocus.longitude }
      : null;
    // Discovery is anchored on the *place* once a check-in is live -- that is
    // what the backend matches people against. While the owner is still
    // choosing, it is anchored on them, because that is what bounds the search.
    const circleCenter = rendererReady
      ? placeFocus?.active && placeCenter
        ? placeCenter
        : searchPoint
          ? { lat: searchPoint.latitude, lng: searchPoint.longitude }
          : placeCenter
      : null;
    // Reserve the camera intent synchronously with the state that requested
    // this frame. Primitive writes and the serialized queue can both suspend;
    // an explicit camera action issued afterward must remain newer than this
    // automatic nearby/check-in frame.
    const nearbyFrameCommand = circleCenter
      ? {
          cameraRevision: settledCameraRevisionRef.current,
          generation: ++cameraCommandGenerationRef.current,
        }
      : null;
    let addedIds: string[] = [];
    let addedLineIds: string[] = [];

    const enqueue = (command: () => Promise<void>): Promise<void> => {
      const next = nearbyCircleCommandRef.current
        .catch(() => undefined)
        .then(command);
      nearbyCircleCommandRef.current = next.catch(() => undefined);
      return next;
    };
    const removeSafely = async (ids: string[], lineIds: string[]) => {
      if (ids.length) await map.removeCircles(ids).catch(() => undefined);
      if (lineIds.length)
        await map.removePolylines(lineIds).catch(() => undefined);
    };

    void enqueue(async () => {
      const previousIds = nearbyCircleIdsRef.current;
      const previousLineIds = nearbyConnectorIdsRef.current;
      nearbyCircleIdsRef.current = [];
      nearbyConnectorIdsRef.current = [];
      await removeSafely(previousIds, previousLineIds);
      if (generation !== nearbyCircleGenerationRef.current || !circleCenter) {
        return;
      }

      const active = Boolean(placeFocus?.active);
      const accent = resolvedAccentHex();
      const circle: Circle = {
        center: circleCenter,
        radius: NEARBY_CHECK_IN_RADIUS_METERS,
        fillColor: accent,
        fillOpacity: NEARBY_CIRCLE_FILL_OPACITY,
        strokeColor: accent,
        strokeOpacity: NEARBY_CIRCLE_STROKE_OPACITY,
        strokeWeight: NEARBY_CIRCLE_STROKE_WEIGHT,
        clickable: false,
        title: active
          ? "500 m check-in area around your place"
          : "500 m check-in search area",
      };
      addedIds = await map.addCircles([circle]);
      if (generation !== nearbyCircleGenerationRef.current) {
        await removeSafely(addedIds, []);
        addedIds = [];
        return;
      }
      nearbyCircleIdsRef.current = addedIds;

      // Draw the gap the owner is being asked to confirm. Below ~25 m the two
      // pins overlap and a line is just noise.
      const connectorWorthDrawing =
        !placeFocus?.active &&
        searchPoint &&
        placeCenter &&
        (placeFocus?.distanceMeters ?? Number.POSITIVE_INFINITY) >= 25;
      if (connectorWorthDrawing && searchPoint && placeCenter) {
        addedLineIds = await map
          .addPolylines([
            {
              path: [
                { lat: searchPoint.latitude, lng: searchPoint.longitude },
                placeCenter,
              ],
              strokeColor: accent,
              strokeOpacity: NEARBY_CONNECTOR_STROKE_OPACITY,
              strokeWeight: NEARBY_CONNECTOR_STROKE_WEIGHT,
              geodesic: true,
              clickable: false,
            },
          ])
          .catch(() => [] as string[]);
        if (generation !== nearbyCircleGenerationRef.current) {
          await removeSafely([], addedLineIds);
          addedLineIds = [];
        } else {
          nearbyConnectorIdsRef.current = addedLineIds;
        }
      }

      // Frame both points only during selection. Once active there is one
      // presentation point -- the venue-anchored avatar -- and the map should
      // frame the check-in radius rather than the owner's earlier GPS fix.
      const fitPaddingPx = 48;
      if (isNative()) await nativeMapPaddingCommandRef.current;
      if (
        !nearbyFrameCommand ||
        generation !== nearbyCircleGenerationRef.current ||
        mapRef.current !== map ||
        !rendererReadyRef.current ||
        cameraCommandGenerationRef.current !== nearbyFrameCommand.generation ||
        settledCameraRevisionRef.current !== nearbyFrameCommand.cameraRevision
      ) {
        return;
      }
      const candidatePair =
        !placeFocus?.active && searchPoint && placeCenter
          ? pairBounds(
              { lat: searchPoint.latitude, lng: searchPoint.longitude },
              placeCenter,
            )
          : null;
      const bounds =
        candidatePair?.bounds ??
        radiusBounds(
          {
            latitude: circleCenter.lat,
            longitude: circleCenter.lng,
          },
          NEARBY_CHECK_IN_RADIUS_METERS,
        );
      let fittedZoom: number | null = null;
      if (mapElement.current && (candidatePair || placeFocus?.active)) {
        const measuredBox = measureMapBox(mapElement.current);
        const fittingBox = isNative()
          ? insetMapBox(measuredBox, nativeMapPaddingRef.current)
          : measuredBox;
        if (candidatePair) {
          // A coarse device fix may start at zoom 12, while this owner/place
          // pair fits at street level. Derive the accepted fit's scale so the
          // opaque renderer puck remains 9 px instead of growing across the
          // candidate map when camera callbacks are unavailable.
          fittedZoom = zoomForCoordinateBounds(
            candidatePair.southwest,
            candidatePair.northeast,
            fittingBox,
            fitPaddingPx,
            candidatePair.longitudeSpanDegrees,
          );
        } else {
          // A restored venue intentionally prevents the late entry GPS fix
          // from moving the camera. Publish the radius-bound target instead so
          // an old bridge with no idle callback never sizes the owner puck from
          // the neutral world camera it started on.
          fittedZoom = zoomForRadiusBounds(
            circleCenter.lat,
            NEARBY_CHECK_IN_RADIUS_METERS,
            fittingBox,
            fitPaddingPx,
          );
        }
      }
      await map.fitBounds(bounds, fitPaddingPx);
      if (
        fittedZoom !== null &&
        generation === nearbyCircleGenerationRef.current &&
        mapRef.current === map &&
        cameraCommandGenerationRef.current === nearbyFrameCommand.generation &&
        settledCameraRevisionRef.current === nearbyFrameCommand.cameraRevision
      ) {
        cameraReportsAuthorizedRef.current = true;
        setSettledCameraZoom(Math.max(mapMinimumZoomRef.current, fittedZoom));
      }
    }).catch(() => {
      // Place discovery remains usable from the drawer if an older renderer
      // cannot draw the visual boundary. Never convert this into map data.
    });

    return () => {
      if (nearbyCircleGenerationRef.current === generation) {
        nearbyCircleGenerationRef.current += 1;
      }
      void enqueue(async () => {
        const ownsCurrentIds =
          addedIds.length > 0 &&
          addedIds.every((id) => nearbyCircleIdsRef.current.includes(id));
        if (ownsCurrentIds) nearbyCircleIdsRef.current = [];
        const ownsCurrentLineIds =
          addedLineIds.length > 0 &&
          addedLineIds.every((id) =>
            nearbyConnectorIdsRef.current.includes(id),
          );
        if (ownsCurrentLineIds) nearbyConnectorIdsRef.current = [];
        await removeSafely(addedIds, addedLineIds);
        addedIds = [];
        addedLineIds = [];
      }).catch(() => undefined);
    };
  }, [
    displayedPlaceFocus,
    mapReady,
    nearbyCheckInOpen,
    nearbySearchPoint,
    rendererReady,
  ]);

  const selfRendererMarkerStale = Boolean(
    mapSelfMarker &&
    !(isCheckInSurface && displayedPlaceFocus?.active) &&
    isStaleAt(mapSelfMarker.point.capturedAt, freshnessSeconds, staleClockMs),
  );

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    // Web OverlayView already owns an always-visible geographic avatar and
    // needs no dot underneath it (a meter-radius dot grows during zoom). Native
    // and compatibility adapters retain the geographic fallback.
    // Keep the geographically authoritative owner dot out of the shared marker
    // batch. A Circle is centred on its coordinate and cannot join a marker
    // cluster. It is replaced only when the coordinate, settled zoom, or stale
    // colour changes; panning never crosses an async bridge boundary.
    const generation = ++selfCircleGenerationRef.current;
    let cancelled = false;
    const enqueue = (command: () => Promise<void>): Promise<void> => {
      const next = selfCircleCommandRef.current
        .catch(() => undefined)
        .then(command);
      selfCircleCommandRef.current = next.catch(() => undefined);
      return next;
    };
    const removeTrackedCircle = async (id: string): Promise<boolean> => {
      // A bridge can reject while its camera transaction is settling. Retry
      // once, but never forget an ID that may still be painted: the next queued
      // lifecycle pass must be able to remove it before adding a replacement.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await map.removeCircles([id]);
          if (mapRef.current === map && selfCircleIdRef.current === id) {
            selfCircleIdRef.current = null;
          }
          return true;
        } catch {
          if (attempt === 0) await Promise.resolve();
        }
      }
      if (mapRef.current === map && rendererReadyRef.current) {
        selfCircleIdRef.current = id;
      }
      return false;
    };

    void enqueue(async () => {
      const staleId = selfCircleIdRef.current;
      if (staleId && !(await removeTrackedCircle(staleId))) {
        // Replacements remain transactional. Consent revocation separately
        // destroys and recreates the whole renderer, which purges every private
        // primitive even when this targeted bridge removal cannot be confirmed.
        return;
      }
      if (
        generation !== selfCircleGenerationRef.current ||
        cancelled ||
        !rendererReady ||
        !mapSelfMarker ||
        webAvatarOverlay ||
        settledCameraZoom === null
      ) {
        return;
      }

      const isActiveCheckInOwner =
        isCheckInSurface && Boolean(displayedPlaceFocus?.active);
      const tint = selfRendererMarkerStale
        ? STALE_TINT
        : isActiveCheckInOwner
          ? PLACE_ACTIVE_TINT
          : (mapSelfMarker.tint ?? SELF_TINT);
      const circle: Circle = {
        center: {
          lat: mapSelfMarker.point.latitude,
          lng: mapSelfMarker.point.longitude,
        },
        radius: selfFallbackRadiusMeters(
          mapSelfMarker.point.latitude,
          settledCameraZoom,
        ),
        fillColor: tintHex(tint),
        fillOpacity: SELF_FALLBACK_FILL_OPACITY,
        strokeColor: "#ffffff",
        strokeOpacity: SELF_FALLBACK_STROKE_OPACITY,
        strokeWeight: SELF_FALLBACK_STROKE_WEIGHT,
        clickable: false,
        title: isActiveCheckInOwner ? "Your check-in place" : "Your location",
      };
      let id: string | undefined;
      for (let attempt = 0; attempt < 2 && !id; attempt += 1) {
        try {
          [id] = await map.addCircles([circle]);
        } catch (error) {
          if (attempt > 0) throw error;
          await Promise.resolve();
          if (
            generation !== selfCircleGenerationRef.current ||
            cancelled ||
            !rendererReadyRef.current ||
            mapRef.current !== map
          ) {
            return;
          }
        }
      }

      if (!id) return;
      if (
        generation !== selfCircleGenerationRef.current ||
        cancelled ||
        !rendererReadyRef.current ||
        mapRef.current !== map
      ) {
        await removeTrackedCircle(id);
        return;
      }
      selfCircleIdRef.current = id;
    }).catch(() => {
      if (!cancelled) setStatus("error");
    });

    return () => {
      cancelled = true;
    };
  }, [
    displayedPlaceFocus?.active,
    isCheckInSurface,
    mapReady,
    mapSelfMarker,
    rendererReady,
    selfRendererMarkerStale,
    settledCameraZoom,
    webAvatarOverlay,
  ]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    // Marker writes must be serialized. Two overlapping runs could each remove
    // the ids they captured on entry and then add their own, so a batch added
    // by the slower run stayed on the map with nothing tracking its ids --
    // ghost pins that no later pass could remove. That showed up as a second
    // "Your location" sitting where the device used to be. The check-in place
    // pin made it routine: `visibleMarkers` now also changes on every place
    // selection and presence poll, not just on a position update.
    const generation = ++markerGenerationRef.current;
    // The tray becomes interactive from React state before native marker and
    // clustering writes finish. Claim a possible one-time auto-frame now, so a
    // later explicit Locate/marker command can supersede it while those bridge
    // writes are still pending.
    const initialFrameEligible =
      // Check-in has a separate radius/pair framing owner below. Letting the
      // generic people auto-frame claim that camera as the venue marker appears
      // would cancel the authoritative check-in fit.
      !isCheckInSurface &&
      rendererReady &&
      entryLocationSettled &&
      entryMarkersSettled &&
      !framedInitialMarkersRef.current;
    if (isCheckInSurface || framedInitialMarkersRef.current) initialFrameCommandRef.current = null;
    let initialFrameCommand = initialFrameEligible ? initialFrameCommandRef.current : null;
    if (initialFrameEligible && !initialFrameCommand) {
      initialFrameCommand = {
        cameraRevision: settledCameraRevisionRef.current,
        generation: ++cameraCommandGenerationRef.current,
      };
      initialFrameCommandRef.current = initialFrameCommand;
    }
    // Avoid tearing down and re-adding identical markers on periodic staleness
    // clock ticks or stationary map polls when neither coordinates, staleness,
    // avatar hosts, nor clustering changed.
    const nextBatchFingerprint = [
      clusteringActive ? "cluster" : "plain",
      webAvatarOverlay ? "web-avatar" : "default",
      rendererReady ? "ready" : "pending",
      isNative() ? "native" : "web",
      ...rendererMarkers.map((marker) =>
        [
          marker.key,
          marker.kind,
          marker.point.latitude.toFixed(6),
          marker.point.longitude.toFixed(6),
          isStaleAt(marker.capturedAt, freshnessSeconds, staleClockMs) ? "1" : "0",
          marker.tint ? tintHex(marker.tint) : "",
          marker.avatarUrl ?? "",
        ].join(":"),
      ),
    ].join("|");
    if (
      !initialFrameCommand &&
      lastMarkerBatchFingerprintRef.current === nextBatchFingerprint &&
      markerIdsRef.current.length === rendererMarkers.length
    ) {
      return;
    }
    let cancelled = false;
    const avatarController = new AbortController();
    const enqueue = (command: () => Promise<void>): Promise<void> => {
      const next = markerCommandRef.current
        .catch(() => undefined)
        .then(command);
      markerCommandRef.current = next.catch(() => undefined);
      return next;
    };
    void enqueue(async () => {
      if (cancelled || generation !== markerGenerationRef.current || mapRef.current !== map) return;
      lastMarkerBatchFingerprintRef.current = null;
      webPersonAvatarBatchRef.current?.destroy();
      webPersonAvatarBatchRef.current = null;
      setWebPersonAvatarHosts(new Map());
      if (markerIdsRef.current.length) {
        const stale = markerIdsRef.current;
        markerIdsRef.current = [];
        stale.forEach((id) => markerByMapIdRef.current.delete(id));
        await map.removeMarkers(stale).catch(() => undefined);
      }
      if (
        generation !== markerGenerationRef.current ||
        !rendererReadyRef.current
      ) {
        return;
      }
      const avatarTitles = new Map(rendererMarkers.flatMap(marker =>
        !isNative() && webAvatarOverlay && marker.kind === "person"
          ? [[marker.key, `one-private-pin-${crypto.randomUUID()}`] as const]
          : [],
      ));
      const mapMarkers: Marker[] = rendererMarkers.map((marker) => {
        // Private names stay in the local tray and avatar overlays.
        const title = marker.kind === "place"
          ? "Selected check-in place"
          : "Private location";
        return {
          coordinate: {
            lat: marker.point.latitude,
            lng: marker.point.longitude,
          },
          // Native uses generic info-window copy. Web uses an opaque locator
          // with a neutral icon until local avatar content replaces it. Never
          // let a real label enter the web pin's single-character glyph slot.
          ...(isNative()
            ? {
                title,
                snippet: marker.kind === "place"
                  ? "Confirm your check-in in the drawer"
                  : "Sharing privately now",
              }
              : avatarTitles.has(marker.key)
              ? {
                  title: avatarTitles.get(marker.key),
                  iconUrl: webPersonMarkerPlaceholder(isStaleAt(marker.capturedAt, freshnessSeconds, staleClockMs)),
                  iconSize: { width: 44, height: 44 },
                }
              : {}),
          // Grey once the position is older than live. tintColor is the only
          // per-pin styling this bridge exposes -- `title` cannot carry it,
          // because the web renderer paints titles across the map as a glyph
          // (see above) -- so the colour is where staleness has to be said.
          tintColor: isStaleAt(
            marker.capturedAt,
            freshnessSeconds,
            staleClockMs,
          )
            ? STALE_TINT
            : marker.tint,
          zIndex: 1,
        };
      });
      const ids = mapMarkers.length ? await map.addMarkers(mapMarkers) : [];
      // A superseded run must take its own markers back off the map. Returning
      // early here is what stranded them.
      if (
        generation !== markerGenerationRef.current ||
        cancelled ||
        !rendererReadyRef.current ||
        mapRef.current !== map
      ) {
        if (ids.length) await map.removeMarkers(ids).catch(() => undefined);
        return;
      }
      const batch = mapElement.current && avatarTitles.size
        ? await attachWebPersonAvatarHosts(mapElement.current, avatarTitles, avatarController.signal)
        : null;
      if (cancelled || generation !== markerGenerationRef.current || !rendererReadyRef.current || mapRef.current !== map) {
        batch?.destroy();
        if (ids.length) await map.removeMarkers(ids).catch(() => undefined);
        return;
      }
      webPersonAvatarBatchRef.current = batch;
      setWebPersonAvatarHosts(batch?.hosts ?? new Map());
      markerIdsRef.current = ids;
      lastMarkerBatchFingerprintRef.current = nextBatchFingerprint;
      // Indexed against `rendererMarkers`, not `visibleMarkers`: the owner is
      // a separately managed renderer circle and has no marker-click id.
      ids.forEach((id, index) => {
        const marker = rendererMarkers[index];
        if (marker) markerByMapIdRef.current.set(id, marker);
      });
      if (clusteringActive) {
        await map.enableClustering(4);
      } else {
        await map.disableClustering();
      }
      if (initialFrameCommand && !framedInitialMarkersRef.current) {
        if (isNative()) await nativeMapPaddingCommandRef.current;
        if (
          cancelled ||
          generation !== markerGenerationRef.current ||
          mapRef.current !== map ||
          !rendererReadyRef.current ||
          cameraCommandGenerationRef.current !==
            initialFrameCommand.generation ||
          settledCameraRevisionRef.current !==
            initialFrameCommand.cameraRevision
        ) {
          return;
        }
        // Only consume the shared one-time frame once at least one real marker
        // exists to frame; otherwise keep it reserved until the first self or
        // shared person marker arrives so the map does not lock at global z=2.
        if (visibleMarkers.length === 0) {
          return;
        }
        framedInitialMarkersRef.current = true;
        if (initialFrameCommandRef.current === initialFrameCommand) {
          initialFrameCommandRef.current = null;
        }
        if (!visibleMarkers.some((marker) => marker.kind === "person")) {
          const owner = visibleMarkers.find((marker) => marker.kind === "self");
          if (owner) {
            await moveCameraAndPublishZoom(map, {
              coordinate: { lat: owner.point.latitude, lng: owner.point.longitude },
              zoom: zoomForAccuracy(owner.point.accuracyM),
              animate: false,
            }).catch(() => undefined);
          }
          return;
        }
        const measuredBox = mapElement.current
          ? measureMapBox(mapElement.current)
          : undefined;
        const fittingBox =
          measuredBox && isNative()
            ? insetMapBox(measuredBox, nativeMapPaddingRef.current)
            : measuredBox;
        await frameMarkers(
          map,
          visibleMarkers,
          (targetZoom) => {
            if (
              mapRef.current === map &&
              rendererReadyRef.current &&
              cameraCommandGenerationRef.current ===
                initialFrameCommand.generation &&
              settledCameraRevisionRef.current ===
                initialFrameCommand.cameraRevision
            ) {
              cameraReportsAuthorizedRef.current = true;
              setSettledCameraZoom(Math.max(mapMinimumZoomRef.current, targetZoom));
            }
          },
          fittingBox,
        );
      }
    }).catch(() => {
      if (!cancelled) setStatus("error");
    });
    return () => {
      cancelled = true;
      avatarController.abort();
    };
    // staleClockMs and freshnessSeconds are dependencies because a pin has to
    // change colour while nothing else changes at all. Without them the tint
    // is decided once, when the marker is drawn, and a person who went quiet
    // keeps a live-coloured pin until some unrelated refresh happens to redraw
    // it.
  }, [
    clusteringActive,
    entryLocationSettled,
    entryMarkersSettled,
    isCheckInSurface,
    mapReady,
    rendererReady,
    rendererMarkers,
    moveCameraAndPublishZoom,
    visibleMarkers,
    freshnessSeconds,
    staleClockMs,
    webAvatarOverlay,
  ]);

  const retryRendererPreparation = useCallback(() => {
    setRendererPreparationPending(true);
    setRendererPreparationError(null);
    setRendererPreparationRetry((attempt) => attempt + 1);
  }, []);

  const acceptRenderer = useCallback(async () => {
    const userId = auth.userId;
    if (!vaultOwnerToken || !userId || rendererPreparationPending || rendererAcceptanceInFlightRef.current) return;
    rendererAcceptanceInFlightRef.current = true;
    const revision = ++preferenceRevisionRef.current;
    setRendererPreparationPending(true);
    setRendererPreparationError(null);
    try {
      const next = await OneLocationService.updateMapPreferences({
        vaultOwnerToken,
        rendererConsentVersion: GOOGLE_MAPS_RENDERER_CONSENT_VERSION,
      });
      if (!mountedRef.current || preferenceRevisionRef.current !== revision) return;
      if (next.rendererConsentVersion !== GOOGLE_MAPS_RENDERER_CONSENT_VERSION) {
        throw new Error("Renderer acceptance was not confirmed");
      }
      setPreferences(next);
      setAcceptedRenderer(true);
      setRendererPreparationPending(false);
      writeCachedRendererConsentAccepted(userId, true);
      publishOneLocationMapPreferences(userId, next);
    } catch {
      if (!mountedRef.current || preferenceRevisionRef.current !== revision) return;
      setRendererPreparationPending(false);
      setRendererPreparationError("Your map could not be prepared. Check your connection and try again.");
    } finally {
      rendererAcceptanceInFlightRef.current = false;
    }
  }, [auth.userId, rendererPreparationPending, vaultOwnerToken]);

  const setPresence = useCallback(async () => {
    if (!vaultOwnerToken) return;
    setBusy("presence");
    const revision = ++preferenceRevisionRef.current;
    try {
      const nextMode =
        preferences.presenceMode === "ghost" ? "foreground_private" : "ghost";
      if (demoMode) {
        setPreferences((current) => ({
          ...current,
          presenceMode: nextMode,
        }));
        toast.success(
          nextMode === "ghost"
            ? "Demo location hiding is on."
            : "Demo visibility is on.", { className: connectTypography.toast },
        );
        return;
      }
      const next = await OneLocationService.updateMapPreferences({
        vaultOwnerToken,
        presenceMode: nextMode,
      });
      if (!mountedRef.current || preferenceRevisionRef.current !== revision)
        return;
      setPreferences(next);
      if (auth.userId) publishOneLocationMapPreferences(auth.userId, next);
      toast.success(
        nextMode === "ghost"
          ? privateShareCount > 0
            ? `Your live location is hidden. The ${privateShareCount === 1 ? "person" : `${privateShareCount} people`} you share with privately can still see you.`
            : "Your live location stays hidden from your connections."
          : "You are visible to your connections again.", { className: connectTypography.toast },
      );
    } catch {
      toast.error("Map visibility could not be updated.", { className: connectTypography.toast });
    } finally {
      setBusy(null);
    }
  }, [
    auth.userId,
    demoMode,
    preferences.presenceMode,
    privateShareCount,
    vaultOwnerToken,
  ]);

  const focusMarker = useCallback(
    async (marker: RenderMarker) => {
      setSelected(marker);
      setSearchQuery("");
      setTrayExpanded(false);
      const map = mapRef.current;
      if (!map || !rendererReadyRef.current) return;
      await moveCameraAndPublishZoom(map, {
        coordinate: {
          lat: marker.point.latitude,
          lng: marker.point.longitude,
        },
        zoom: 15,
        animate: true,
      });
    },
    [moveCameraAndPublishZoom],
  );

  const locateMe = useCallback(async () => {
    const activeUserId = auth.userId;
    if (!vaultOwnerToken || !activeUserId) return;
    setBusy("locate");
    // On the active Check-in surface the avatar intentionally represents the
    // chosen venue, not the device's live GPS fix. Keep this control aligned
    // with what is actually visible instead of panning to an unmarked point and
    // making the avatar appear lost. Locate Me retains its original publish
    // behavior everywhere else, including the pre-confirmation preview.
    if (isCheckInSurface && displayedPlaceFocus?.active && mapSelfMarker) {
      try {
        await focusMarker(mapSelfMarker);
      } finally {
        setBusy(null);
      }
      return;
    }
    // Getting a position and telling other people about it are two different
    // jobs that used to share one catch, so a failed network call and a device
    // that would not answer produced the same sentence: "we could not update
    // your location". Only one of those is about location.
    let point: PlainLocationPoint;
    try {
      point = await captureCurrentLocation();
      setLocatePermissionBlocked(false);
    } catch (error) {
      if (isLocationPermissionDeniedError(error)) {
        setLocatePermissionBlocked(true);
        setBusy(null);
        return;
      }
      toast.error(LOCATION_COPY.noFix, { className: connectTypography.toast });
      setBusy(null);
      return;
    }
    try {
      await focusSelfPoint(point, { animate: true, select: true });
      if (demoMode) {
        toast.success("Centered on your device location.", { className: connectTypography.toast });
        return;
      }
      // Ghost Mode used to stop here, and that was the bug.
      //
      // Every envelope below is encrypted to ONE named recipient's key and
      // exists only because this person created a grant for them, for a
      // duration they chose. Withholding it did not protect anybody: it broke
      // the share they had already agreed to, on the default setting
      // (`presenceMode` defaults to "ghost"), while the recipient's Location
      // screen went on saying "sharing with you". Reported from the other end
      // as "Ankit is sharing his location privately with me but I can not see
      // him on my map"; the server half of the same gate is gone from
      // `list_map_state`.
      //
      // Ghost Mode is a control over the GENERAL audience -- people who were
      // never handed a share -- and it does not reach in here.
      const state = await OneLocationService.getState(vaultOwnerToken);
      OneLocationStateResource.write(activeUserId, state);
      const recipientsByKey = new Map(
        state.recipients.map((recipient) => [
          `${recipient.userId}:${recipient.keyId}`,
          recipient,
        ]),
      );
      const grants = state.ownerGrants.filter(
        (grant) => grant.status === "active" && !!grant.id && !isFixedLocationGrant(grant),
      );
      // Keep the on-map "Sharing with N" status in sync off this same fetch.
      if (mountedRef.current) {
        const people = activeSharePeopleFromGrants(state.ownerGrants);
        setActiveShareCount(people.length);
        setActiveSharePeople(people);
      }
      // Nothing to send is not a failure, and it must not be reported as one.
      // It is also the one place Ghost Mode is worth mentioning on this path:
      // with no grants the only thing keeping you off every map is the general
      // audience, which is exactly what the toggle governs.
      if (grants.length === 0) {
        toast.message(
          preferences.presenceMode === "ghost"
            ? "Your live location stays hidden, and you aren't sharing with anyone yet."
            : "You aren't sharing your location with anyone yet.", { className: connectTypography.toast },
        );
        return;
      }
      await Promise.all(
        grants.map(async (grant) => {
          const recipient = recipientsByKey.get(
            `${grant.recipientUserId}:${grant.recipientKeyId}`,
          );
          if (!recipient?.publicKeyJwk || !recipient.keyId) return;
          const envelope = await encryptLocationForRecipient({
            point,
            recipientPublicKeyJwk: recipient.publicKeyJwk,
            recipientKeyId: recipient.keyId,
          });
          envelope.publicationContext = "foreground_map_visible";
          await OneLocationService.storeEnvelope({
            vaultOwnerToken,
            grantId: grant.id,
            envelope,
          });
        }),
      );
      // Keeps the fact that other PEOPLE received it — that is the privacy-
      // relevant half. "Location updated" would hide it.
      toast.success("Sent to the people you share with.", { className: connectTypography.toast });
    } catch {
      // The map has already moved to the new position; what failed is telling
      // the people it is shared with.
      toast.error("Couldn't send the update.", { className: connectTypography.toast });
    } finally {
      setBusy(null);
    }
  }, [
    auth.userId,
    captureCurrentLocation,
    demoMode,
    displayedPlaceFocus?.active,
    focusMarker,
    focusSelfPoint,
    isCheckInSurface,
    mapSelfMarker,
    preferences.presenceMode,
    vaultOwnerToken,
  ]);

  // A–Z before the query, so the tray has somewhere to start looking; the
  // filter then keeps that order inside each of its relevance groups. Applied
  // here rather than to `markers` itself, because the pin layer and the
  // three-avatar preview above read that list positionally.
  const filteredPeople = useMemo(
    () =>
      filterPeopleByQuery(
        sortPeopleByName(markers, (marker) => marker.label),
        searchQuery,
        (marker) => marker.label,
      ),
    [markers, searchQuery],
  );

  const nearbyAttendees = useMemo(
    () => (nearbyPresenceState.presence ? nearbyPresenceState.attendees : []),
    [nearbyPresenceState],
  );

  // One search box sits above both lists, so both have to narrow the same way.
  // This one kept a private `includes()` after the pins moved to
  // `filterPeopleByQuery`, which left a single box behaving as two: typing "n"
  // narrowed the pins to Neelesh and left every "n"-containing name standing in
  // Around you.
  const filteredNearbyAttendees = useMemo(
    () =>
      filterPeopleByQuery(
        sortPeopleByName(nearbyAttendees, (attendee) => attendee.displayName),
        searchQuery,
        (attendee) => attendee.displayName,
      ),
    [nearbyAttendees, searchQuery],
  );

  const drawerEntryCount = markers.length + nearbyAttendees.length;

  // One number, one word for what it counts. The screen is already the map and
  // the tray is already the people, so "live locations on your map" spent five
  // words restating both. Everything the row used to explain in a subtitle now
  // either shows here or is not worth a line.
  const peopleDrawerLabel = useMemo(() => {
    if (nearbyPresenceState.presence) {
      if (nearbyAttendees.length > 0 && markers.length > 0) {
        return `${nearbyAttendees.length} nearby · ${markers.length} sharing`;
      }
      if (nearbyAttendees.length > 0) {
        return `${nearbyAttendees.length} nearby`;
      }
      if (markers.length > 0) {
        return `${markers.length} sharing · none nearby`;
      }
      return "No one nearby";
    }
    return markers.length > 0
      ? `${markers.length} on your map`
      : "No one sharing with you";
  }, [markers.length, nearbyAttendees.length, nearbyPresenceState.presence]);

  // Only when it adds something the title cannot. Restating the title in
  // smaller grey type is the noise this tray had most of.
  /**
   * INCOMING: people whose live location is on this map.
   *
   * `markers` is exactly that -- it is built from grants where the viewer is
   * the recipient -- so this number is never affected by the viewer's own
   * Ghost Mode, and the empty-state line under it says so, because "I turned
   * on Ghost and now my map is empty" is the confusion the old two-pill row
   * invited.
   */
  const incomingShareLabel =
    markers.length === 0
      ? "No one is sharing their location"
      : markers.length === 1
        ? "1 person sharing with you"
        : `${markers.length} people sharing with you`;

  /** OUTGOING: people this account is sharing with. A different audience from
   *  the one above, and the reason the two get separate rows. */
  const privateShareLabel = !privateShareCountKnown
    ? "Location sharing"
    : privateShareCount === 0
      ? "Not sharing with anyone"
      : privateShareCount === 1
        ? "Location sharing with 1 person"
        : `Location sharing with ${privateShareCount} people`;

  const privateShareHint = !privateShareCountKnown
    ? "Checking your active shares…"
    : privateShareCount > 0
      ? // Nothing. The row expands to the names, which is what a person opens
        // it for; a line about the lifetime of a share they can see listed
        // was one more sentence to read past.
        null
      : "Start a share to appear on their map";

  /** Anything other than an explicit "visible" is treated as hidden, so an
   *  unrecognised value from an older server errs toward privacy. */
  const isGhostMode = preferences.presenceMode !== "foreground_private";

  /** Check-in is a separate one-time share, and this is the one place that
   *  decides whether it has a control on this sheet at all. */
  const checkInActionAvailable =
    !isCheckInSurface && nearbyCheckInAvailable && !demoMode;

  const connectNearbyAttendee = useCallback(
    async (attendee: OneLocationNearbyAttendee) => {
      const ownerSnapshot = nearbyConnectOwnerRef.current;
      const presenceCheckedInAt =
        nearbyPresenceStateRef.current.presence?.checkedInAt;
      if (
        !ownerSnapshot.userId ||
        !ownerSnapshot.vaultOwnerToken ||
        !presenceCheckedInAt ||
        !attendee.canConnect ||
        nearbyConnectInFlightRef.current
      ) {
        return;
      }

      const generation = ++nearbyConnectGenerationRef.current;
      nearbyConnectInFlightRef.current = true;
      setNearbyConnectionBusyAlias(attendee.participantAlias);
      const requestIsCurrent = () => {
        const currentOwner = nearbyConnectOwnerRef.current;
        const currentPresence = nearbyPresenceStateRef.current;
        return (
          mountedRef.current &&
          nearbyConnectGenerationRef.current === generation &&
          currentOwner.userId === ownerSnapshot.userId &&
          currentOwner.vaultOwnerToken === ownerSnapshot.vaultOwnerToken &&
          currentPresence.presence?.checkedInAt === presenceCheckedInAt &&
          currentPresence.attendees.some(
            (item) => item.participantAlias === attendee.participantAlias,
          )
        );
      };
      try {
        const result = await OneLocationService.requestNearbyConnection({
          vaultOwnerToken: ownerSnapshot.vaultOwnerToken,
          participantAlias: attendee.participantAlias,
        });
        if (!requestIsCurrent()) return;
        setNearbyPresenceState((current) => ({
          ...current,
          attendees: current.attendees.map((item) =>
            item.participantAlias === attendee.participantAlias
              ? {
                  ...item,
                  relationship: result.relationship,
                  canConnect:
                    result.relationship === "none" ? item.canConnect : false,
                }
              : item,
          ),
        }));
        toast.success("Connection request sent.", { className: connectTypography.toast });
      } catch {
        if (requestIsCurrent()) {
          toast.error(
            "That person may no longer be nearby. Open Check in and refresh the list.", { className: connectTypography.toast },
          );
        }
      } finally {
        if (nearbyConnectGenerationRef.current === generation) {
          nearbyConnectInFlightRef.current = false;
          if (mountedRef.current) setNearbyConnectionBusyAlias(null);
        }
      }
    },
    [],
  );

  const returnHref = isCheckInSurface ? checkInReturnHref(searchParams) : ROUTES.ONE_LOCATION;
  const closeMap = useCallback(() => {
    if (closeRequestedRef.current) return;
    closeRequestedRef.current = true;
    setClosing(true);
    // Tear the native map down immediately. The @capacitor/google-maps view
    // renders BELOW the WebView; if it lingers it can swallow the very taps that
    // should dismiss the overlay (the on-device "X does nothing" report), and it
    // must never cover the next screen. Destroying it up front frees the touch
    // surface before we navigate.
    //
    // Through the lock, and dropping the ref first, so that closing and
    // immediately re-opening the map cannot land this destroy on top of the
    // next entry's create.
    const closingMap = mapRef.current;
    mapRef.current = null;
    if (closingMap) {
      void withNativeMapLock(MAP_ID, async () => {
        await closingMap.disableTouch().catch(() => undefined);
        await closingMap.destroy().catch(() => undefined);
      });
    }
    try {
      beginRouteTransition(
        returnHref,
        () => router.replace(returnHref, { scroll: false }),
        "tap",
        "full",
      );
    } catch {
      // Reduced-motion navigation can reject before an intent can be captured.
      // Keep a user-controlled exit available without reloading or auto-retry.
      closeRequestedRef.current = false;
      closeNavigationIdRef.current = null;
      setClosing(false);
      toast.error("Couldn’t leave the map. Try again.", { className: connectTypography.toast });
      return;
    }
    closeNavigationIdRef.current =
      appInteractionCoordinator.getSnapshot().find(
        (intent) =>
          intent.kind === "navigation" &&
          intent.target === returnHref &&
          (intent.status === "accepted" || intent.status === "committing"),
      )?.id ?? null;
    // The shared navigation owner handles delayed settlement and cancellation.
    // A route-local hard reload would discard the memory-only unlocked vault
    // and could fire after this map unmounts or another navigation supersedes it.
  }, [returnHref, router]);

  useEffect(() => {
    const intent = interactionIntents.find(
      (candidate) => candidate.id === closeNavigationIdRef.current,
    );
    if (
      !intent ||
      !["cancelled", "rejected", "superseded"].includes(intent.status)
    ) {
      return;
    }
    // Only the owning transition's terminal outcome permits another attempt.
    // Never automatically replay navigation or recreate the destroyed map.
    closeNavigationIdRef.current = null;
    closeRequestedRef.current = false;
    setClosing(false);
  }, [interactionIntents]);

  // All Back surfaces share the map owner, after the topmost sheet has dismissed.
  useBackLayer(
    isCheckInSurface ? ROUTES.ONE_LOCATION_CHECK_IN : ROUTES.ONE_LOCATION_MAP,
    100,
    () => {
      const details = checkInDetailsRef.current;
      if (details?.open) {
        details.open = false;
        return true;
      }
      if (nearbyCheckInOpen) {
        closeNearbyCheckIn();
        return true;
      }
      closeMap();
      return true;
    },
  );

  const toggleDemoPeople = useCallback(() => {
    if (!demoAvailable) return;
    const nextEnabled = !demoMode;
    if (!entryLocationSettled) entryLocationRequestedRef.current = false;
    markerSignatureRef.current = "";
    framedInitialMarkersRef.current = false;
    initialFrameCommandRef.current = null;
    setDemoMode(nextEnabled);
    setTrayExpanded(true);
    toast.message(
      nextEnabled
        ? "Showing fictional people. Locate Me still uses this device."
        : "Fictional people hidden.", { className: connectTypography.toast },
    );
  }, [demoAvailable, demoMode, entryLocationSettled]);

  /**
   * A name in the "Sharing with" list belongs to someone this account shares
   * its location WITH. That is a different direction from the pins, which are
   * people who share with THIS account, so the same person only has a pin when
   * the sharing is mutual. Matched on the display label, which is the only
   * identity both sides carry here.
   */
  const markerForSharedPerson = useCallback(
    (name: string): RenderMarker | null => {
      const wanted = name.trim().toLocaleLowerCase();
      if (!wanted) return null;
      return (
        markers.find(
          (marker) => marker.label.trim().toLocaleLowerCase() === wanted,
        ) ?? null
      );
    },
    [markers],
  );

  const openSharedPerson = useCallback(
    async (name: string) => {
      setSharingPopoverOpen(false);
      const pin = markerForSharedPerson(name);
      if (pin) {
        await focusMarker(pin);
        return;
      }
      // No pin means no coordinate to fly to. Leaving the tap inert would put
      // this row right back where it started, so it goes to the one screen that
      // can actually answer for this share.
      closeMap();
    },
    [closeMap, focusMarker, markerForSharedPerson],
  );

  const showEveryone = useCallback(async () => {
    const map = mapRef.current;
    if (!map || !rendererReadyRef.current) return;
    setSelected(null);
    setSearchQuery("");
    setTrayExpanded(false);
    // Everyone was `disabled` whenever there was nothing to frame, and silent
    // whenever the only thing to frame was you. Both are the same experience
    // from the outside -- press it, nothing happens, no reason given -- and
    // both are exactly the state a new account is in. That is the reported
    // "everyone is not working on your map, why does it so?".
    //
    // So the control is never disabled, and it answers the question it was
    // asked. `markers` is the incoming set: people who chose to share with this
    // account. Your own pin is not "everyone".
    if (markers.length === 0) {
      toast.message("No one is sharing a live location with you yet.", { className: connectTypography.toast });
    }
    if (visibleMarkers.length > 0) {
      const cameraRevision = settledCameraRevisionRef.current;
      // Reserve this intent before the native padding queue. Otherwise a slow
      // padding bridge lets this older Everyone press wake up after a newer
      // Locate/marker action and move the camera back over the user's choice.
      const cameraCommandGeneration = ++cameraCommandGenerationRef.current;
      if (isNative()) await nativeMapPaddingCommandRef.current;
      if (
        mapRef.current !== map ||
        !rendererReadyRef.current ||
        cameraCommandGenerationRef.current !== cameraCommandGeneration ||
        settledCameraRevisionRef.current !== cameraRevision
      ) {
        return;
      }
      const measuredBox = mapElement.current
        ? measureMapBox(mapElement.current)
        : undefined;
      const fittingBox =
        measuredBox && isNative()
          ? insetMapBox(measuredBox, nativeMapPaddingRef.current)
          : measuredBox;
      try {
        await frameMarkers(
          map,
          visibleMarkers,
          (targetZoom) => {
            if (
              mapRef.current === map &&
              rendererReadyRef.current &&
              cameraCommandGenerationRef.current === cameraCommandGeneration &&
              settledCameraRevisionRef.current === cameraRevision
            ) {
              cameraReportsAuthorizedRef.current = true;
              setSettledCameraZoom(Math.max(mapMinimumZoomRef.current, targetZoom));
            }
          },
          fittingBox,
        );
      } catch {
        const pendingInitialFrame = initialFrameCommandRef.current;
        if (
          pendingInitialFrame &&
          !framedInitialMarkersRef.current &&
          mapRef.current === map &&
          rendererReadyRef.current &&
          cameraCommandGenerationRef.current === cameraCommandGeneration
        ) {
          // A rejected fit never took ownership of the viewport. Preserve the
          // first-load frame exactly as rejected setCamera commands do.
          pendingInitialFrame.generation = cameraCommandGeneration;
          pendingInitialFrame.cameraRevision = settledCameraRevisionRef.current;
        }
        toast.error("Map could not frame everyone.", { className: connectTypography.toast });
      }
      return;
    }
    // Nothing on the map at all, not even this device. Still put the camera
    // somewhere true rather than leaving the press unanswered.
    try {
      const point = await captureAndRememberCurrentLocation();
      await focusSelfPoint(point, { animate: true, select: false });
    } catch {
      // Locate owns the permission and no-fix copy; repeating it here would
      // give one tap two competing explanations.
    }
  }, [
    captureAndRememberCurrentLocation,
    focusSelfPoint,
    markers.length,
    visibleMarkers,
  ]);

  return (
    <main
      ref={framed ? setFrameElement : undefined}
      className={framed
        ? "one-location-map relative mx-auto h-[var(--location-map-frame-height,calc(100dvh-var(--app-top-content-offset)))] w-full max-w-[var(--app-shell-agent)] overflow-hidden bg-muted"
        : MAP_SURFACE_CLASSNAME}
      data-location-map-frame={framed ? "web" : undefined}
      data-testid="one-location-map" data-location-type-scale="connect"
      data-map-ready={mapReady && status === "ready" ? "true" : "false"}
      data-map-marker-count={markers.length}
      data-map-demo={demoMode ? "true" : undefined}
      data-map-closing={closing ? "true" : undefined}
      data-ambient-chrome-ignore
    >
      <capacitor-google-map
        ref={(element: HTMLElement | null) => {
          mapElement.current = element;
        }}
        className={`${MAP_RENDERER_CLASSNAME} ${
          closing ? "pointer-events-none" : ""
        }`}
      />
      {/*
        Who each pin is. A coloured pin says somebody is here; on a map with
        two people on it that is not the question being asked. The names live
        in the WebView above the map -- never handed to the renderer, which
        keeps the private-share boundary exactly where the marker effect above
        put it -- and are inert, so they cannot swallow a pan or a tap.
      */}
      {rendererReady && mapReady && status !== "unavailable" && !closing ? (
        <MapNameLabels labels={nameLabels} stalePositions={cameraMoving} />
      ) : null}
      {/*
        You, as yourself.

        Web name labels reserve the renderer-owned avatar's footprint. The
        legacy/native avatar paints after the pills once a safe camera exists.
        Once renderer consent exists, the same semantic button stays
        mounted through motion; when its photo cannot be projected it becomes a
        keyboard-only control while the separately managed renderer circle
        stays tied to the coordinate.
      */}
      {rendererReady && mapReady && status !== "unavailable" && !closing
        ? personAvatarMarkers.map(person => (
            <MapPersonAvatarMarker
              key={person.grantId ?? person.key}
              rendererElement={webPersonAvatarHosts.get(person.key) ?? null}
              point={person.point}
              camera={mapCamera}
              viewport={mapBox}
              avatarUrl={person.avatarUrl ?? null}
              displayName={person.label}
              accessibleLabel={`Location of ${person.label}`}
              stale={isStaleAt(person.capturedAt, freshnessSeconds, staleClockMs)}
              showAvatar={selfPinDrawnAsAvatar}
              onSelect={() => { void focusMarker(person).catch(() => undefined); }}
            />
          ))
        : null}
      {rendererReady &&
      mapSelfMarker &&
      mapReady &&
      status !== "unavailable" &&
      !closing ? (
        <MapSelfAvatarMarker
          point={mapSelfMarker.point}
          camera={mapCamera}
          rendererOverlay={webAvatarOverlay}
          viewport={mapBox}
          avatarUrl={selfAvatarUrl}
          displayName={selfDisplayName}
          accessibleLabel={selfMarkerAccessibleLabel}
          stale={
            isCheckInSurface && displayedPlaceFocus?.active
              ? false
              : isStaleAt(
                  mapSelfMarker.point.capturedAt,
                  freshnessSeconds,
                  staleClockMs,
                )
          }
          showAvatar={selfPinDrawnAsAvatar}
          onSelect={selectSelfMarker}
        />
      ) : null}
      <header
        ref={topControlsRef}
        aria-label={
          isCheckInSurface ? "Check in map controls" : "Location map controls"
        }
        // z-30 (above the z-20 map loading/error overlay and people tray): at
        // equal z-index the later-in-DOM full-screen overlay painted on top of
        // the close X and could swallow the tap that dismisses the map. Keeping
        // the controls strictly above every map layer guarantees the back/X and
        // locate buttons stay tappable in every state (loading, error, tray open).
        //
        // A grid, not a flex row: with flex + justify-between, three-plus items
        // of uneven width get spread by *equal gaps*, which is what dragged
        // Check-in and Sharing out of place in the first place.
        //
        // From `sm` up, `1fr auto 1fr` forces the two outer columns to the same
        // width regardless of what they contain, which puts the middle (auto)
        // column -- Sharing -- at the header's true visual center no matter how
        // wide the close X or the Check-in+Locate group are.
        //
        // Below `sm` -- i.e. every phone -- that same symmetry is what broke the
        // header. Making the left column (one 56px X) as wide as the right one
        // (Check-in + Locate) burns ~95px on empty space, and the leftover
        // centre column could not hold "Sharing with 2" AND let Check-in keep
        // its label. Measured in Chromium against this stylesheet, "Check in"
        // was truncated at EVERY phone width tested -- 320, 360, 375, 390 and
        // 430 -- reaching the reporter as the single letter "C".
        // A product-owned action word is not an acceptable thing to truncate,
        // so the phone layout gives row 1 to the controls at their natural
        // widths and drops Sharing onto its own full-width row beneath them.
        // Nothing truncates, and the Sharing popover gains the room it needs to
        // open without being clipped by the screen edge.
        className="pointer-events-none absolute inset-x-0 top-0 z-30 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 p-4 pt-[max(1rem,env(safe-area-inset-top))] sm:grid-cols-[1fr_auto_1fr]"
      >
        <div className="col-start-1 row-start-1 flex min-w-0 items-center">
          {!framed ? (
            <LocationMapCloseControl owner={auth.userId} surface={surface} toneClassName={MAP_ACCENT_CONTROL_CLASSNAME} closing={closing} onClose={closeMap} />
          ) : null}
        </div>
        {/*
          Hidden on a phone while the check-in sheet is open.

          Reported from the check-in drawer: "Check in ka icon and text,
          Sharing with 1 ka text, You are here wala block ... yeh sb ek sath
          dikh rha, bahut hi bheed bhaad jesa lag rha hai." On a phone that
          sheet takes roughly three quarters of the screen, so five floating
          controls compete for the ~250px strip left above it.

          This one goes because it is about a DIFFERENT audience. "Sharing
          with 1" counts people watching your live location; check-in is a
          separate one-time share to whoever is nearby. It answers a question
          nobody is asking mid-check-in, and its popover opens over the sheet.

          `max-md:hidden` rather than an unmount: `display:none` takes it out
          of the accessibility tree and out of tab order too, and it costs no
          state to bring back when the sheet closes. From `md` up the sheet is
          a side panel with the map beside it, so there is nothing to declutter.
        */}
        <div
          className={cn(
            "col-span-2 col-start-1 row-start-2 flex min-w-0 items-center justify-center sm:col-span-1 sm:col-start-2 sm:row-start-1",
            nearbyCheckInOpen && "max-md:hidden",
          )}
        >
          {!demoMode && (activeShareCount ?? 0) > 0 ? (
            <Popover
              open={sharingPopoverOpen}
              onOpenChange={setSharingPopoverOpen}
              modal={false}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  data-testid="one-location-map-sharing-status"
                  aria-label={`Show who you are sharing your location with. ${activeShareCount} ${
                    activeShareCount === 1 ? "person" : "people"
                  }.`}
                  aria-expanded={sharingPopoverOpen}
                  className="pointer-events-auto press-scale flex min-w-0 shrink items-center gap-1.5 truncate rounded-full border border-[var(--app-accent-border)] bg-background/85 px-3 py-1.5 text-[12px] font-semibold text-[var(--app-accent-deep)] shadow-lg backdrop-blur-md transition-colors hover:bg-background/95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-accent)] focus-visible:ring-offset-2 dark:text-[var(--app-accent-bright)]"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--app-accent)] motion-safe:animate-pulse"
                    aria-hidden="true"
                  />
                  <span data-location-type-role="compact-action" className="truncate">
                    Sharing with {activeShareCount}
                  </span>
                  <span data-location-type-role="status" className="sr-only" role="status" aria-live="polite">
                    You are sharing your location with {activeShareCount}{" "}
                    {activeShareCount === 1 ? "person" : "people"}.
                  </span>
                </button>
              </PopoverTrigger>
              <PopoverContent data-location-type-scale="connect" data-location-type-context="overlay"
                align="center"
                side="bottom"
                sideOffset={8}
                onOpenAutoFocus={(event) => event.preventDefault()}
                className="pointer-events-auto w-[min(17rem,calc(100vw-2rem))] rounded-[18px] border border-[var(--app-accent-border)] bg-background/92 p-2 text-foreground shadow-xl backdrop-blur-md"
              >
                <p data-location-type-role="helper" className="px-2 py-1 text-[13px] font-semibold leading-[18px] text-muted-foreground">
                  Sharing with
                </p>
                <ul
                  className="grid gap-1"
                  aria-label="People you are sharing with"
                >
                  {activeSharePeople.map((person, index) => {
                    const name = person.label;
                    const pin = markerForSharedPerson(name);
                    return (
                      <li key={`${name}-${index}`}>
                        {/*
                          A row here names a real person, so it has to behave
                          like one: tapping "Ankit Kumar Singh" should take you
                          to Ankit Kumar Singh. It used to be inert text, which
                          is the worst of both worlds -- it looks like a list
                          you can act on and answers nothing when you press it.

                          The two destinations are the only two that exist. If
                          they share back, they have a pin, so the tap flies the
                          camera to it. If they do not, there is nothing to fly
                          to, and the only useful place is the Location screen
                          where that share is managed -- so the tap goes there
                          rather than pretending to do something on the map.
                          min-h-11 keeps the row a 44px touch target.
                        */}
                        <MapSharingPersonRow person={person} hasPin={Boolean(pin)} compact={false}
                          onOpen={() => void openSharedPerson(name)} />
                      </li>
                    );
                  })}
                </ul>
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
        {rendererReady ? (
          <div className="col-start-2 row-start-1 flex min-w-0 items-center justify-end gap-3 sm:col-start-3">
            {/*
              Your Map keeps this control in the tray below, not up here. Two
              floating pills plus the Sharing status is a second row of chrome
              across the top of a screen whose whole job is to show the map,
              and it is the arrangement that has been truncating "Check in" to
              "C" on phone widths for as long as it has existed.

              Check-in's own route still needs it here: that surface renders no
              tray (see the `!isCheckInSurface` gate on the tray section), and
              this pill is the only way back into the sheet after dismissing it.
            */}
            {/*
              `!nearbyCheckInOpen`: while the sheet is open this pill is the
              one control on screen that does nothing. Its whole reason for
              being here is stated below -- a way back INTO the sheet after
              dismissing it -- so it has no job while the sheet is up, and on a
              phone it was taking a third of the only strip of map still
              visible. Hidden at every width, because it is redundant at every
              width; the crowding is just where it was noticed.
            */}
            {rendererReady &&
            nearbyCheckInAvailable &&
            !demoMode &&
            isCheckInSurface &&
            !nearbyCheckInOpen ? (
              <LocationMapCheckInControl owner={auth.userId} toneClassName={nearbyPresenceState.presence ? MAP_ACCENT_ACTIVE_CLASSNAME : MAP_ACCENT_CONTROL_CLASSNAME}
                checkedIn={Boolean(nearbyPresenceState.presence)} count={nearbyPresenceState.attendees.length} onOpen={openNearbyCheckIn} />
            ) : null}
            {rendererReady ? (
              <LocationMapLocateControl owner={auth.userId} toneClassName={MAP_ACCENT_CONTROL_CLASSNAME} busy={busy === "locate"}
                placeFocused={Boolean(isCheckInSurface && displayedPlaceFocus?.active)} onLocate={() => void locateMe()} />
            ) : null}
          </div>
        ) : null}
      </header>
      {locatePermissionBlocked ? (
        <div
          className="pointer-events-auto absolute inset-x-4 z-30 mx-auto max-w-md"
          style={{
            top: "calc(max(1rem, env(safe-area-inset-top)) + 4.5rem)",
          }}
          data-testid="one-location-map-permission-recovery"
        >
          <div className="relative rounded-2xl bg-background/95 shadow-xl backdrop-blur-md">
            <button
              type="button"
              aria-label="Dismiss location help"
              onClick={() => setLocatePermissionBlocked(false)}
              className="absolute right-2 top-2 z-10 inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
            <LocationPermissionRecoveryCard
              blocked={locatePermissionBlocked}
              busy={busy === "locate"}
              onRetry={() => void locateMe()}
              onOpenSettings={
                isNative()
                  ? () => {
                      void OneLocationService.openAppSettings().catch(() => {
                        toast.error("Settings could not be opened. Please open them manually.", { className: connectTypography.toast });
                      });
                    }
                  : undefined
              }
            />
          </div>
        </div>
      ) : null}
      {/*
        Two markers on one map need naming, or the owner cannot tell which is
        "me" and which is "the place I'm checking in to" -- and those are
        routinely a street apart.

        This one STAYS when the sheet is open, and it is the only thing up
        there that does. It is the sole explanation of what the owner marker is
        and how far "nearby" reaches -- 500 m -- and the sheet below states
        neither. Cutting it with the other two would have tidied the screen by
        removing the only part of it that was answering a question.
      */}
      {rendererReady &&
      (activeCheckInLabel || (nearbyCheckInOpen && (nearbySearchPoint || displayedPlaceFocus))) ? (
        <div
          className={CHECK_IN_LEGEND_CLASSNAME}
          style={{
            top:
              mapBox.insetTop > 8
                ? `${Math.round(mapBox.insetTop - 8)}px`
                : CHECK_IN_LEGEND_FALLBACK_TOP,
          }}
          data-testid="one-location-nearby-search-area-legend"
        >
          {activeCheckInLabel ? (
            <details
              key={activeCheckInLabel}
              ref={checkInDetailsRef}
              className="pointer-events-auto min-w-0"
              data-testid="one-location-nearby-place-legend"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                <MapSelfAvatarLegend avatarUrl={selfAvatarUrl} displayName={selfDisplayName} />
                <span data-location-type-role="row-description" className="min-w-0 flex-1">You’re checked in</span>
                <ChevronDown className="size-4 shrink-0" aria-hidden />
              </summary>
              <p data-location-type-role="row-description" className="max-h-[30dvh] overflow-y-auto overscroll-contain pb-1 text-foreground [overflow-wrap:anywhere]">
                {activeCheckInLabel}
              </p>
            </details>
          ) : nearbySearchPoint ? (
            <span className="flex items-center gap-2">
              <MapSelfAvatarLegend
                avatarUrl={selfAvatarUrl}
                displayName={selfDisplayName}
                stale={isStaleAt(
                  nearbySearchPoint?.capturedAt,
                  freshnessSeconds,
                  staleClockMs,
                )}
              />
              <span data-location-type-role="row-description" className="truncate text-foreground">You are here</span>
            </span>
          ) : null}
          {!activeCheckInLabel && displayedPlaceFocus ? (
            <span
              className="flex items-center gap-2"
              data-testid="one-location-nearby-place-legend"
            >
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{
                  backgroundColor: tintCss(PLACE_PENDING_TINT),
                }}
                aria-hidden="true"
              />
              <span data-location-type-role="row-description" className="truncate text-foreground">
                Checking in at {displayedPlaceFocus.label}
              </span>
            </span>
          ) : null}
          {(nearbyCheckInOpen || (isCheckInSurface && displayedPlaceFocus?.active)) ? <span data-location-type-role="row-description" className="pl-[1.125rem] font-normal text-muted-foreground">
            {/* "match" is the backend's word for how it pairs attendees, and it
                also hid a real difference: the live circle is drawn around the
                PLACE, the search circle around the PERSON (see the circle title
                at ~1396). Naming the anchor says both things in plain words. */}
            {displayedPlaceFocus?.active
              ? "500 m around your place"
              : "500 m around you"}
          </span> : null}
        </div>
      ) : null}
      {status !== "unavailable" && (!mapReady || rendererPreparationPending || (isCheckInSurface && nearbyCheckInOpen && !checkInStartupReady)) ? (
        // The map now starts initializing as soon as this screen opens --
        // before consent it's a neutral world view with zero markers, no
        // different in privacy terms from Preview-with-fictional-people,
        // which already loads this same renderer with no consent gate at
        // all. What consent actually governs is this owner's own coordinate
        // and private recipient markers, applied later by the entry-location
        // and marker effects below, never by this one. Until GoogleMap.create()
        // resolves (a real async wait either way) this covers the native
        // view, which is composited under the WebView and stays fully
        // transparent until then -- without this the whole surface reads as
        // a blank flash of the app's native background.
        <div
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#eef2f7] px-6 text-center dark:bg-[#10151d]"
          data-testid="one-location-map-loading"
          role="status"
          aria-live="polite"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 opacity-[0.5] [background-image:linear-gradient(to_right,color-mix(in_srgb,var(--foreground)_8%,transparent)_1px,transparent_1px),linear-gradient(to_bottom,color-mix(in_srgb,var(--foreground)_8%,transparent)_1px,transparent_1px)] [background-size:32px_32px]"
          />
          <span className="relative flex h-14 w-14 items-center justify-center rounded-full bg-background text-[color:var(--app-accent)] shadow-lg">
            <Loader2
              className="h-7 w-7 animate-spin"
              strokeWidth={2}
              aria-hidden
            />
          </span>
          {isCheckInSurface ? (
            <>
              <p data-location-type-role="row-title" className="relative text-[17px] font-semibold leading-[22px] text-foreground">
                Finding places near you…
              </p>
              <p data-location-type-role="row-description" className="relative -mt-1.5 text-sm font-normal leading-5 text-muted-foreground">
                Getting the map and nearby places ready.
              </p>
            </>
          ) : (
            <p data-location-type-role="row-title" className="relative text-sm font-medium text-muted-foreground">
              Loading your map…
            </p>
          )}
        </div>
      ) : null}
      {!rendererReady && !rendererPreparationPending && rendererPreparationError ? (
        <section
          role="alert"
          data-testid="one-location-map-preparation-error"
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-[color:var(--app-primary-surface)] px-6 text-center"
        >
          <p data-location-type-role="row-description" className="max-w-sm text-sm text-[color:var(--app-secondary-label)]">
            {rendererPreparationError}
          </p>
          <Button data-location-type-role="primary-action" size="standard" onClick={retryRendererPreparation}>Try again</Button>
        </section>
      ) : null}
      {!rendererReady && !rendererPreparationPending && !rendererPreparationError && mapReady && status !== "unavailable" && !(isCheckInSurface && nearbyCheckInOpen) ? (
        <MapRendererAccess onAccept={() => void acceptRenderer()} />
      ) : null}
      {/*
        Was `rendererReady && status === "unavailable"`, which left one state
        with nothing in it: no Maps key AND consent not yet given rendered the
        bare `bg-muted` canvas with the consent panel floating on it. The
        loading overlay bails on `status === "unavailable"` and this branch
        needed consent, so neither drew. A person met a blank screen asking
        them to agree to a renderer that was never going to start.

        The placeholder says nothing private -- it is a grid, a pin and "Maps
        isn't available" -- so there is no reason it should have waited for
        consent to say the map is broken.

        A preference-read failure owns the recovery surface until it settles;
        the unavailable placeholder must not cover that surface's retry action.
      */}
      {status === "unavailable" && !(!rendererReady && !rendererPreparationPending && rendererPreparationError) ? (
        // Full-bleed styled fallback. Previously only a small bottom card sat
        // over the (blank) native canvas, so most of Your Map read as a blank
        // white screen when the Maps key was missing. Cover the whole surface
        // with an intentional muted placeholder (subtle grid + pin) so it never
        // looks broken, and center the explanation.
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#eef2f7] px-6 text-center dark:bg-[#10151d]">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 opacity-[0.5] [background-image:linear-gradient(to_right,color-mix(in_srgb,var(--foreground)_8%,transparent)_1px,transparent_1px),linear-gradient(to_bottom,color-mix(in_srgb,var(--foreground)_8%,transparent)_1px,transparent_1px)] [background-size:32px_32px]"
          />
          {/* There is no map and nothing to tap: an unavailable surface takes
              the resting neutral, not the accent that promises an action.
              Red would be wrong too — this placeholder exists precisely so
              the screen never reads as broken. */}
          <span
            className={`relative flex h-14 w-14 items-center justify-center rounded-full bg-background shadow-lg ${UNAVAILABLE_TONE.glyph}`}
          >
            <MapPin className="h-7 w-7" strokeWidth={2} aria-hidden />
          </span>
          <h1 data-location-type-role="flow-title" className="relative font-semibold">
            {/* "build" and "Maps key" are engineering words on a full-bleed
                screen an ordinary person is looking at. The distinction the two
                branches exist to make — this is our problem, not your device or
                your permission — is what the replacement keeps. */}
            {unavailableReason === "maps-key"
              ? "Maps isn't available"
              : "The map could not start"}
          </h1>
          <p data-location-type-role="row-description" className="relative max-w-sm text-sm text-muted-foreground">
            {unavailableReason === "maps-key"
              ? "Nothing is wrong with your location."
              : "Check your connection and try again."}
          </p>
          {unavailableReason === "renderer" ? (
            <Button data-location-type-role="utility-action"
              type="button"
              variant="secondary"
              size="standard"
              className="relative"
              data-testid="one-location-map-unavailable-retry"
              onClick={handleRetryMap}
            >
              Try again
            </Button>
          ) : null}
        </div>
      ) : null}
      {rendererReady && status !== "unavailable" && !isCheckInSurface ? (
        <section
          ref={peopleTrayRef}
          className="absolute left-1/2 z-20 isolate flex min-h-0 flex-col overflow-hidden border border-[var(--app-accent-border)] bg-background/95 shadow-[0_18px_60px_color-mix(in_oklab,var(--app-accent)_18%,transparent)] backdrop-blur-xl motion-reduce:transition-none"
          data-testid="one-location-map-people-tray"
          data-state={trayExpanded ? "expanded" : "collapsed"}
          style={{
            bottom: "max(0.75rem, env(safe-area-inset-bottom))",
            transform: "translateX(-50%)",
            width: trayExpanded
              ? "min(34rem, calc(100% - 1.5rem - env(safe-area-inset-left) - env(safe-area-inset-right)))"
              : "3.5rem",
            // Fit the sheet to its content (header + measured body), not the
            // viewport's full allowance -- that fixed allowance is what left
            // a slab of dead space below the last row of buttons whenever
            // the content was shorter than the available height. The
            // viewport calc and 29.5rem figure now only cap it: a short list
            // shrinks the sheet, a long one still stops short of the notch
            // and scrolls internally.
            height: trayExpanded
              ? `clamp(${TRAY_COLLAPSED_HEIGHT_PX}px, ${Math.max(trayHeaderHeight, 72) + trayContentHeight + TRAY_BORDER_HEIGHT_PX}px, min(29.5rem, calc(${framed ? "100% - 5.5rem" : "100dvh - 6.5rem"} - env(safe-area-inset-top) - env(safe-area-inset-bottom))))`
              : "3.5rem",
            borderRadius: trayExpanded ? "18px" : "999px",
            transition: [
              `width ${motionDurations.xl}ms ${motionEasings.emphasized}`,
              `height ${motionDurations.xl}ms ${motionEasings.emphasized}`,
              `border-radius ${motionDurations.xl}ms ${motionEasings.emphasized}`,
              `box-shadow ${motionDurations.md}ms ${motionEasings.emphasized}`,
            ].join(", "),
            willChange: "width, height, border-radius",
          }}
        >
          <PersonSelectionSurface preserveChildPositioning
            ref={trayHeaderRef}
            type="button"
            className={`group relative flex w-full shrink-0 touch-manipulation items-center text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/70 motion-reduce:transition-none ${
              trayExpanded
                ? "h-[4.5rem] px-3 pb-2 pt-2.5"
                : "h-14 justify-center p-0"
            }`}
            style={{
              transition: [
                `height ${motionDurations.xl}ms ${motionEasings.emphasized}`,
                `padding ${motionDurations.xl}ms ${motionEasings.emphasized}`,
              ].join(", "),
            }}
            aria-expanded={trayExpanded}
            // This control expands and collapses the PEOPLE list, not the map
            // controls — the section it opens is labelled "People checked in
            // nearby" / "Live locations shared with you". A screen-reader user
            // was being told the wrong thing about what the button does.
            aria-label={trayExpanded ? "Hide people" : "Show people"}
            data-testid="one-location-map-tray-toggle"
            onClick={() => setTrayExpanded((current) => !current)}
          >
            <span
              className={`absolute left-1/2 top-1.5 h-1 w-10 -translate-x-1/2 rounded-full bg-[var(--app-accent-border)] transition-[opacity,transform,background-color] duration-150 group-hover:bg-[var(--app-accent)] ${
                trayExpanded
                  ? "scale-x-100 opacity-100"
                  : "scale-x-75 opacity-0"
              }`}
            />
            <span
              className={`absolute inset-0 grid place-items-center transition-[opacity,transform] duration-150 ${
                trayExpanded
                  ? "pointer-events-none scale-75 opacity-0"
                  : "scale-100 opacity-100"
              }`}
              aria-hidden={trayExpanded}
            >
              <UsersRound className="h-6 w-6 stroke-[2.25] text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]" />
              {drawerEntryCount > 0 ? (
                <span data-location-type-exception="avatar-initial" className="absolute right-1.5 top-1.5 grid min-h-5 min-w-5 place-items-center rounded-full bg-[var(--app-accent)] px-1 text-[10px] font-semibold leading-none text-[var(--app-accent-fg)]">
                  {drawerEntryCount > 9 ? "9+" : drawerEntryCount}
                </span>
              ) : null}
            </span>
            <span
              className={`mt-2 flex min-w-0 flex-1 items-center gap-3 transition-[opacity,transform] duration-150 ${
                trayExpanded
                  ? "translate-y-0 opacity-100"
                  : "pointer-events-none translate-y-2 opacity-0"
              }`}
              aria-hidden={!trayExpanded}
            >
              <span className="flex shrink-0 -space-x-2">
                {markers.slice(0, 3).map((person) => (
                  <PersonProfileButton userId={trayExpanded ? person.userId : undefined} label={person.label} data-location-type-exception="avatar-initial"
                    key={person.key}
                    className="grid h-8 w-8 place-items-center rounded-full border-2 border-background text-[10px] font-semibold text-white"
                    style={{
                      backgroundColor: person.tint
                        ? `rgba(${person.tint.r}, ${person.tint.g}, ${person.tint.b}, ${person.tint.a / 255})`
                        : "var(--app-accent)",
                    }}
                  >
                    {personInitials(person.label)}
                  </PersonProfileButton>
                ))}
                {nearbyAttendees
                  .slice(0, Math.max(0, 3 - markers.length))
                  .map((attendee) => (
                    <span data-location-type-exception="avatar-initial"
                      key={attendee.participantAlias} aria-hidden="true"
                      className="grid h-8 w-8 place-items-center rounded-full border-2 border-background bg-[var(--app-accent)] text-[10px] font-semibold text-[var(--app-accent-fg)]"
                    >
                      {personInitials(attendee.displayName)}
                    </span>
                  ))}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span data-location-type-role="row-title" className="truncate text-sm font-semibold">
                    {peopleDrawerLabel}
                  </span>
                  {demoMode ? (
                    <span data-location-type-role="helper" className="rounded-full bg-[var(--app-accent-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]">
                      Demo
                    </span>
                  ) : null}
                </span>
              </span>
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--app-accent-surface)] text-[var(--app-accent-deep)] transition-colors group-hover:bg-[var(--app-accent-surface-strong)] dark:text-[var(--app-accent-bright)]">
                <ChevronDown className="h-4 w-4" />
              </span>
            </span>
          </PersonSelectionSurface>

          <div
            className={`flex min-h-0 flex-1 flex-col overflow-hidden motion-reduce:transition-none ${
              trayExpanded
                ? "translate-y-0 opacity-100"
                : "pointer-events-none translate-y-2 opacity-0"
            }`}
            data-testid="one-location-map-tray-body"
            style={{
              transition: [
                `opacity ${motionDurations.sm}ms ${motionEasings.emphasized}`,
                `transform ${motionDurations.md}ms ${motionEasings.emphasized}`,
              ].join(", "),
            }}
            aria-hidden={!trayExpanded}
            inert={!trayExpanded}
          >
            <div
              className="h-full min-h-0 overflow-y-auto overscroll-contain"
              data-testid="one-location-map-tray-scroll"
            >
              {/* Unconstrained by the scroll container's fixed height above,
                  so its offsetHeight is the content's true natural size,
                  padding included since that padding lives here now. */}
              <div ref={trayContentRef} className="px-3 pb-3.5 pt-2">
                {markers.length > 0 || nearbyAttendees.length > 0 ? (
                  <label className="relative block">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <span data-location-type-role="row-description" className="sr-only">Find a person</span>
                    <Input data-location-type-role="input"
                      className="h-11 rounded-full border-border/60 bg-muted/80 pl-9 pr-4 focus-visible:ring-2 focus-visible:ring-inset"
                      data-testid="one-location-map-search"
                      inputMode="search"
                      placeholder="Search people"
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                    />
                  </label>
                ) : null}

                {nearbyPresenceState.presence ? (
                  <section
                    className="mt-2"
                    data-testid="one-location-map-nearby-people"
                    aria-label="People checked in nearby"
                  >
                    {filteredNearbyAttendees.length > 0 ? (
                      <div className="space-y-1">
                        {filteredNearbyAttendees.map((attendee) => {
                          const connectionBusy =
                            nearbyConnectionBusyAlias ===
                            attendee.participantAlias;
                          return (
                            <div
                              key={attendee.participantAlias}
                              className="flex min-h-11 items-center gap-1 rounded-xl px-1.5 focus-within:ring-2 focus-within:ring-accent/70"
                              data-testid="one-location-map-nearby-person"
                            >
                              <button
                                type="button"
                                className="group/nearby-person flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none"
                                aria-label={`Open nearby actions for ${attendee.displayName}`}
                                onClick={openNearbyCheckIn}
                              >
                                <span data-location-type-exception="avatar-initial" className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--app-accent)] text-[11px] font-semibold text-[var(--app-accent-fg)]">
                                  {personInitials(attendee.displayName)}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span data-location-type-role="row-title" className="block truncate text-sm font-medium group-hover/nearby-person:text-[color:var(--app-accent)]">
                                    {attendee.displayName}
                                  </span>
                                  <span data-location-type-role="row-description" className="block truncate text-xs text-muted-foreground">
                                    {nearbyRelationshipLabel(attendee)}
                                  </span>
                                </span>
                              </button>
                              {attendee.canConnect &&
                              attendee.relationship === "none" ? (
                                <Button
                                  type="button"
                                  size="compact"
                                  variant="secondary"
                                  className="shrink-0"
                                  aria-label={`Connect with ${attendee.displayName}`}
                                  disabled={nearbyConnectionBusyAlias !== null}
                                  onClick={() =>
                                    void connectNearbyAttendee(attendee)
                                  }
                                >
                                  {connectionBusy ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    "Connect"
                                  )}
                                </Button>
                              ) : attendee.relationship ===
                                "pending_outgoing" ? (
                                <span data-location-type-role="helper" className="shrink-0 px-2 text-xs font-medium text-muted-foreground">
                                  Requested
                                </span>
                              ) : attendee.relationship ===
                                "pending_incoming" ? (
                                <Button data-location-type-role="compact-action"
                                  type="button"
                                  size="compact"
                                  variant="secondary"
                                  className="shrink-0"
                                  aria-label={`Respond to ${attendee.displayName}`}
                                  onClick={openNearbyCheckIn}
                                >
                                  Respond
                                </Button>
                              ) : (
                                <ChevronDown className="h-4 w-4 shrink-0 -rotate-90 text-muted-foreground" />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p data-location-type-role="row-description" className="px-1 py-2 text-sm text-muted-foreground">
                        {nearbyAttendees.length > 0
                          ? "No matches."
                          : "No one else here yet."}
                      </p>
                    )}
                  </section>
                ) : null}

                {/* The heading, the count badge and the two-sentence pin rule
                  all used to sit here, and all three said what the row above
                  already says: how many people are on this map. What survives
                  is the list itself, plus the pin rule in the one state where
                  it answers a real question -- "why is this list empty when
                  people are checked in nearby?" -- phrased once, in a line. */}
                <section
                  className="mt-3"
                  aria-label="Live locations shared with you"
                >
                  <div
                    className="mt-2 flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                    data-testid="one-location-map-people"
                  >
                    {filteredPeople.map((person) => {
                      const selectedPerson = selected?.key === person.key;
                      // The tray is where identity lives, because it is the only
                      // part of this screen that is real DOM. Map pins come from
                      // the Capacitor bridge, which offers a tint and nothing
                      // else -- no avatar, no badge, and no hover at all on a
                      // touch device.
                      const personStale = isStaleAt(
                        person.capturedAt,
                        freshnessSeconds,
                        staleClockMs,
                      );
                      const lastSeen = personStale
                        ? lastSeenLabel(person.capturedAt, staleClockMs)
                        : null;
                      return (
                          <MapPersonTrayChip key={person.key} person={person}
                            initials={personInitials(person.label)} selectedPerson={selectedPerson} personStale={personStale}
                            lastSeen={lastSeen} selectedClassName={MAP_ACCENT_ACTIVE_CLASSNAME} onFocus={() => void focusMarker(person)} />
                      );
                    })}
                    {filteredPeople.length === 0 ? (
                      <p data-location-type-role="row-description" className="py-2 pl-1 text-sm text-muted-foreground">
                        {markers.length > 0
                          ? "No matches."
                          : // The header already says no one is sharing. This
                            // line spends itself on the part the header cannot:
                            // what it takes to appear here.
                            "Pins appear when someone shares."}
                      </p>
                    ) : null}
                  </div>
                </section>

                {selected ? (
                  <div
                    className="mt-3 flex min-h-11 items-center justify-between gap-3 rounded-2xl bg-muted/80 px-3"
                    data-testid="one-location-map-selection"
                  >
                    <div className="min-w-0">
                      <p data-location-type-role="row-title" className="truncate text-sm font-medium">
                        {selected.label}
                      </p>
                      {/* The self marker is already labelled "You"; captioning it
                        "Your current location" was the same fact twice. */}
                      {selected.kind === "self" ? null : (
                        <p data-location-type-role="row-description" className="text-xs text-muted-foreground">
                          Sharing now
                        </p>
                      )}
                    </div>
                  </div>
                ) : null}

                {/*
                Three audiences, three rows, in the order a person asks about
                them. Reported as "this interface gives an illusion of a
                check-in page and creates a little bit of confusion", and it
                did, in two ways at once.

                It read as a check-in page because the only filled, full-width,
                accent-coloured control on the sheet said "Check in" -- the
                strongest thing on screen was the one thing on it that is not
                about the map. Check-in is a separate, one-time share, so it is
                a secondary action down here now, next to Demo where the other
                occasional actions live.

                And the row above it, "Ghost | Everyone", read as a two-state
                segmented control -- pick one -- when the two are not even the
                same KIND of thing: Ghost writes a stored visibility
                preference, "Everyone" moves the camera. Two adjacent equal
                pills is the shape UI uses for "these are alternatives", and
                the reporter read it exactly that way ("ghost, everyone mode").

                What replaces them is the answer to the question the sheet was
                being asked: who can see me, and who can I see. Those are three
                independent facts and they are three labelled rows --

                  - N people sharing with you   (incoming; frames them)
                  - Private sharing with N      (outgoing; expands to names)
                  - Ghost Mode                  (general visibility; a switch)

                -- because the rule they obey is that they are NOT the same
                audience. Ghost Mode governs general visibility. It does not
                touch a private share, and the line under the switch says so
                where the switch is, directly under the count it does not
                affect. The gate that used to make that false lived in
                `list_map_state` and in this file's `locateMe`, and is gone
                from both.
              */}
                <section
                  className="mt-3 space-y-2"
                  aria-label="Who can see you, and who you can see"
                  data-testid="one-location-map-visibility"
                >
                  {/* Incoming. Only shown when someone is sharing; empty state
                    already says "No one sharing yet" + "Pins appear when someone shares." */}
                  {markers.length > 0 ? (
                    <button
                      type="button"
                      className="flex min-h-[52px] w-full items-center gap-3 rounded-2xl bg-muted/70 px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
                      data-testid="one-location-map-show-everyone"
                      aria-label={`${incomingShareLabel}. Fit them all on the map.`}
                      onClick={() => void showEveryone()}
                    >
                      <span
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--app-accent-surface)] text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]"
                        aria-hidden="true"
                      >
                        <UsersRound className="h-[18px] w-[18px]" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span data-location-type-role="row-title" className="block truncate text-sm font-medium">
                          {incomingShareLabel}
                        </span>
                        <span data-location-type-role="row-description" className="block truncate text-xs text-muted-foreground">
                          Tap to fit everyone on the map
                        </span>
                      </span>
                      <ChevronDown
                        className="h-4 w-4 shrink-0 -rotate-90 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </button>
                  ) : null}

                  {/* Outgoing. Hidden in demo, where the count is never fetched
                    and a number would be fiction. */}
                  {!demoMode ? (
                    <div className="rounded-2xl bg-muted/70">
                      <div className="flex min-h-[52px] items-center gap-1 pr-2">
                        <button
                          type="button"
                          className="flex min-h-[52px] min-w-0 flex-1 items-center gap-3 rounded-2xl px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 disabled:cursor-default disabled:hover:bg-transparent"
                          data-testid="one-location-map-private-shares"
                          aria-expanded={privateSharesExpanded}
                          disabled={privateShareCount === 0}
                          aria-label={privateShareLabel}
                          onClick={() =>
                            setPrivateSharesExpanded((open) => !open)
                          }
                        >
                          <span
                            className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--app-accent-surface)] text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]"
                            aria-hidden="true"
                          >
                            <LocateFixed className="h-[18px] w-[18px]" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span data-location-type-role="row-title" className="block truncate text-sm font-medium">
                              {privateShareLabel}
                            </span>
                            {privateShareHint ? (
                              <span data-location-type-role="row-description" className="block truncate text-xs text-muted-foreground">
                                {privateShareHint}
                              </span>
                            ) : null}
                          </span>
                          {privateShareCount > 0 ? (
                            <ChevronDown
                              className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${
                                privateSharesExpanded ? "" : "-rotate-90"
                              }`}
                              aria-hidden="true"
                            />
                          ) : null}
                        </button>
                        {privateShareCount > 0 ? (
                          <button
                            type="button"
                            data-testid="one-location-map-manage-shares"
                            data-location-type-role="compact-action"
                            onClick={() =>
                              router.push(
                                `${ROUTES.ONE_LOCATION}?action=active-shares`,
                              )
                            }
                            className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-full px-3 text-xs font-semibold text-[color:var(--app-accent)] transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
                          >
                            Manage
                          </button>
                        ) : null}
                      </div>
                      {privateSharesExpanded && privateShareCount > 0 ? (
                        <ul
                          className="grid gap-0.5 px-2 pb-2"
                          aria-label="People you are sharing with privately"
                        >
                          {activeSharePeople.map((person, index) => {
                    const name = person.label;
                            const pin = markerForSharedPerson(name);
                            return (
                              <li key={`${name}-${index}`}>
                                {/* Same two destinations as the header popover,
                                  for the same reason: a row that names a person
                                  has to go to that person. */}
                        <MapSharingPersonRow person={person} hasPin={Boolean(pin)} compact={true}
                          onOpen={() => void openSharedPerson(name)} />
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}

                  {/* General visibility. A switch, not a pill in a pair: it is a
                    standing setting with an on and an off, and it is the only
                    control here that changes what anyone else sees. */}
                  <div
                    className="flex min-h-[52px] items-center gap-3 rounded-2xl bg-muted/70 px-3 py-2"
                    data-testid="one-location-map-ghost"
                  >
                    <span
                      className={cn(
                        "grid h-9 w-9 shrink-0 place-items-center rounded-full transition-colors duration-[160ms]",
                        isGhostMode
                          ? "bg-[var(--app-accent-surface)] text-[var(--app-accent-deep)] dark:text-[var(--app-accent-bright)]"
                          : "bg-foreground/[0.06] text-muted-foreground dark:bg-white/[0.08]",
                      )}
                      aria-hidden="true"
                    >
                      {isGhostMode ? (
                        <EyeOff className="h-[18px] w-[18px]" />
                      ) : (
                        <Eye className="h-[18px] w-[18px]" />
                      )}
                    </span>
                    <label data-location-type-role="form-label"
                      className="min-w-0 flex-1 cursor-pointer"
                      htmlFor="one-location-map-ghost-toggle"
                    >
                      <span data-location-type-role="row-title" className="block truncate text-sm font-medium">
                        {isGhostMode && privateShareCount > 0 ? "Hidden on general map" : "Hide my location"}
                      </span>
                      <span data-location-type-role="row-description" className="block whitespace-normal leading-snug text-xs text-muted-foreground">
                        {isGhostMode && privateShareCount > 0
                          ? `General map visibility is off. You are still sharing live with ${privateShareCount} ${privateShareCount === 1 ? "person" : "people"}.`
                          : isGhostMode
                            ? "General map visibility is off. Only people you directly share with can see you."
                            : "Visible on general map to eligible connections."}
                      </span>
                    </label>
                    <Switch
                      id="one-location-map-ghost-toggle"
                      data-testid="one-location-map-ghost-toggle"
                      checked={isGhostMode}
                      onCheckedChange={() => void setPresence()}
                    />
                  </div>
                </section>

                {!demoMode && markers.length === 0 ? (
                  <div className="mt-3">
                    <Button
                      type="button"
                      size="standard"
                      variant="default"
                      data-location-type-role="primary-action"
                      data-testid="one-location-map-share-location"
                      className="w-full"
                      onClick={() => router.push(`${ROUTES.ONE_LOCATION}?action=share`)}
                    >
                      Share my location
                    </Button>
                  </div>
                ) : null}

                {checkInActionAvailable || demoAvailable ? (
                  <div
                    className={`mt-2.5 flex items-center gap-2.5 ${
                      checkInActionAvailable && demoAvailable
                        ? "justify-between"
                        : "justify-center"
                    }`}
                  >
                    {demoAvailable ? (
                      <Button
                        size="standard"
                        className={`min-w-0 px-3 ${
                          demoMode ? MAP_ACCENT_ACTIVE_CLASSNAME : ""
                        }`}
                        variant="secondary"
                        aria-pressed={demoMode}
                        data-testid="one-location-map-demo-toggle"
                        onClick={toggleDemoPeople}
                      >
                        <UsersRound className="h-4 w-4 shrink-0" />
                        {/* Pressed state is already carried by the accent fill and
                          aria-pressed; the label need not say it too. */}
                        <span data-location-type-role="utility-action" className="truncate">Demo</span>
                      </Button>
                    ) : null}
                    {checkInActionAvailable ? (
                      <Button
                        type="button"
                        size="standard"
                        className="min-w-0 flex-1"
                        variant="secondary"
                        aria-label={
                          nearbyPresenceState.presence
                            ? `View check-in${
                                nearbyPresenceState.attendees.length > 0
                                  ? `, ${nearbyPresenceState.attendees.length} nearby`
                                  : ""
                              }`
                            : "Check in"
                        }
                        data-testid="one-location-map-nearby-check-in"
                        onClick={openNearbyCheckIn}
                      >
                        <span data-location-type-role="compact-action" className="truncate">
                          {nearbyPresenceState.presence
                            ? "View check-in"
                            : "Check in"}
                        </span>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {status === "error" ? (
                  <p data-location-type-role="row-description" className="mt-2 text-center text-xs text-destructive">
                    Some locations didn&apos;t refresh.
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        </section>
      ) : null}
      {(isCheckInSurface ? true : rendererReady) &&
      nearbyCheckInAvailable &&
      !demoMode ? (
        <NearbyCheckInSheet
          portalContainer={frameElement}
          open={nearbyCheckInOpen}
          initialRequestedDurationMinutes={
            isCheckInSurface ? parseRequestedCheckInDurationMinutes(searchParams) : null
          }
          presentationReady={isCheckInSurface ? checkInStartupReady && (mapReady || status === "unavailable") && !rendererPreparationPending && !rendererPreparationError : true}
          onStartupReadyChange={setCheckInStartupReady}
          rendererAccess={!rendererReady && !rendererPreparationPending && !rendererPreparationError && mapReady && status !== "unavailable" ? <MapRendererAccess inline onAccept={() => void acceptRenderer()} /> : undefined}
          ownerId={auth.userId}
          vaultOwnerToken={vaultOwnerToken}
          vaultKey={vaultKey}
          captureCurrentPosition={captureAndRememberCurrentLocation}
          onOpenChange={(nextOpen) => {
            if (nextOpen) {
              openNearbyCheckIn();
              return;
            }
            closeNearbyCheckIn();
          }}
          onExit={isCheckInSurface ? closeMap : undefined}
          onStateChange={handleNearbyStateChange}
          onSearchAreaChange={setNearbySearchPoint}
          onPlaceFocusChange={handlePlaceFocusChange}
        />
      ) : null}
    </main>
  );
}
