"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import {
  AlertTriangle,
  LocateFixed,
  MapPin,
  Route,
  ShieldCheck,
} from "@/components/icons";


import { driveEtaText } from "@/app/one/location/drive-eta";
import { LiveMap } from "@/components/one-location/live-map";
import { preloadGoogleMaps } from "@/lib/one-location/use-google-maps";
import {
  AgentTitle,
  BodyText,
  CardTitle,
  Footnote,
  LegalText,
  RowDescription,
  SectionLabel,
} from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  roleClasses,
  type SemanticRole,
} from "@hushh/morphy/tokens/semantic-roles";
import { usePublicLocationInvite } from "@/lib/one-location/use-public-location-invite";
import type {
  OneLocationPublicInvite,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { trackOneLocationJourneyAction } from "@/lib/observability/location-events";

/**
 * The link resolved and the window is open — there is simply no snapshot on
 * it yet. That is an empty state, not a failure, so it takes the resting
 * neutral rather than the warning family it used to borrow. It also has to
 * agree with the header bubble above it, which reports the same state.
 */
const NO_SNAPSHOT_TONE = roleClasses("neutral");

/**
 * The live chip over the map, and the tone that sits on it.
 *
 * `success`, not `action`. The chip reports a settled fact -- this location is
 * updating -- and green is the colour this app has always given that; it also
 * stops the chip from following the accent preference, which had it rendering
 * gold on one account and blue on another for a state that is not a choice.
 * Solid rather than the tint wash: it sits on map tiles it cannot predict, and
 * a 10%-alpha fill leaves its label unreadable over dark satellite imagery.
 */
/**
 * How close to expiry the window starts reading as urgent rather than routine.
 * Fifteen minutes is the shortest span in which a recipient can still act on a
 * location — drive to it, or ask for a fresh link — so it is the point where
 * the badge stops being informational and starts being a warning.
 */
const EXPIRING_SOON_MS = 15 * 60 * 1000;

/**
 * How far the pin has to move before the map is re-pointed at it.
 *
 * The map is a Google embed in an iframe: changing its `src` reloads the
 * frame. A stationary phone still reports a slightly different fix every
 * poll, so re-pointing on any change would flicker the map every fifteen
 * seconds while nobody was going anywhere. Matches the movement threshold the
 * owner's own publisher uses (`LIVE_LOCATION_MIN_MOVE_METERS`), so the two
 * sides agree on what counts as having moved. The "Updated ..." line under
 * the map is not gated on this -- it tells the truth on every poll.
 */
const MAP_RECENTER_MIN_MOVE_METERS = 25;

function metersBetween(
  from: PlainLocationPoint,
  to: PlainLocationPoint,
): number {
  const earthRadiusM = 6_371_000;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const deltaLat = toRadians(to.latitude - from.latitude);
  const deltaLon = toRadians(to.longitude - from.longitude);
  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(toRadians(from.latitude)) *
      Math.cos(toRadians(to.latitude)) *
      Math.sin(deltaLon / 2) ** 2;
  return 2 * earthRadiusM * Math.asin(Math.min(1, Math.sqrt(a)));
}

type LinkLifecycle = "active" | "expiring" | "unknown";

function formatDateTime(value?: string | null): string {
  if (!value) return "Not set";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(date);
}

/**
 * Coarse above an hour, precise below it. A recipient reading "2h 14m" does not
 * need the seconds, but one reading "40s" is deciding whether to keep the tab
 * open, and a minutes-only countdown would sit on "0m" for a full minute while
 * the link was still live.
 */
function formatRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/**
 * Milliseconds left on the window, re-read every second.
 *
 * Deliberately null until after mount: the value depends on the reader's clock,
 * and rendering it during SSR would produce markup the client immediately
 * contradicts. Callers treat null as "not known yet" rather than "expired".
 */
function useRemainingMs(
  expiresAt?: string | null,
  trustedUntilMonoMs?: number | null,
): number | null {
  const [remainingMs, setRemainingMs] = useState<number | null>(null);

  useEffect(() => {
    if (trustedUntilMonoMs !== null && trustedUntilMonoMs !== undefined) {
      const tick = () => setRemainingMs(trustedUntilMonoMs - performance.now());
      tick();
      const timer = window.setInterval(tick, 1000);
      return () => window.clearInterval(timer);
    }
    if (!expiresAt) {
      setRemainingMs(null);
      return;
    }
    const expiryMs = new Date(expiresAt).getTime();
    if (Number.isNaN(expiryMs)) {
      setRemainingMs(null);
      return;
    }
    const tick = () => setRemainingMs(expiryMs - Date.now());
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt, trustedUntilMonoMs]);

  return remainingMs;
}

function lifecycleFor(remainingMs: number | null): LinkLifecycle {
  if (remainingMs === null || remainingMs <= 0) return "unknown";
  if (remainingMs <= EXPIRING_SOON_MS) return "expiring";
  return "active";
}

const LIFECYCLE_ROLE: Record<LinkLifecycle, SemanticRole> = {
  active: "success",
  expiring: "warning",
  unknown: "neutral",
};

/**
 * The window's state as one badge, rather than the two flat chips that used to
 * report an absolute timestamp and a duration the reader had to subtract for
 * themselves.
 */
function LinkStatusBadge({
  lifecycle,
  remainingMs,
  expiresAt,
}: {
  lifecycle: LinkLifecycle;
  remainingMs: number | null;
  expiresAt?: string | null;
}) {
  const tone = roleClasses(LIFECYCLE_ROLE[lifecycle]);
  const live = lifecycle === "active" || lifecycle === "expiring";
  const label = remainingMs === null || lifecycle === "unknown"
    ? "Checking link"
    : `Expires in ${formatRemaining(remainingMs)}`;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span
        className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 ${tone.tile} ${tone.glyph}`}
        // The countdown rewrites itself every second. Announcing each tick
        // would make the badge unusable with a screen reader, so the live
        // region is off and the absolute expiry beside it carries the same
        // fact in a form that does not move.
        aria-live="off"
      >
        {live ? (
          <span
            className="h-2 w-2 shrink-0 rounded-full bg-current motion-safe:animate-pulse"
            aria-hidden="true"
          />
        ) : null}
        <Footnote data-location-type-role="status" as="span" className="font-semibold">
          {label}
        </Footnote>
      </span>
      <RowDescription data-location-type-role="row-description" as="span">
        {formatDateTime(expiresAt)}
      </RowDescription>
    </div>
  );
}

/**
 * The sharer's name, or "" when the server had nothing real to hand over.
 *
 * `PUBLIC_INVITE_DEFAULT_OWNER_LABEL` on the server is a sentence fragment
 * ("A trusted person") that reads correctly mid-sentence and wrongly anywhere
 * a name belongs -- "A trusted person's live location". Callers that want a
 * name ask for one here and fall back on their own terms; callers that want a
 * sentence use `invite.ownerLabel` directly.
 */
function ownerNameOf(invite: OneLocationPublicInvite | null): string {
  const label = String(invite?.ownerLabel || "").trim();
  if (!label || label.toLowerCase() === "a trusted person") return "";
  return label;
}

function formatCoordinate(value: number): string {
  return Number.isFinite(value) ? value.toFixed(6) : "0.000000";
}

function coordinateQuery(point: PlainLocationPoint): string {
  return `${formatCoordinate(point.latitude)},${formatCoordinate(point.longitude)}`;
}

function googleMapsDirectionsUrl(point: PlainLocationPoint): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
    coordinateQuery(point),
  )}&travelmode=driving`;
}

function PublicLocationMap({
  point,
  ownerName,
}: {
  point: PlainLocationPoint;
  ownerName?: string;
}) {
  const [viewportResetKey, setViewportResetKey] = useState(0);
  // Keep recenter stability so stationary GPS jitter does not needlessly re-center.
  const [mapPoint, setMapPoint] = useState(point);
  useEffect(() => {
    setMapPoint((current) =>
      metersBetween(current, point) >= MAP_RECENTER_MIN_MOVE_METERS
        ? point
        : current,
    );
  }, [point]);
  const capturedAt = formatDateTime(point.capturedAt);
  const accuracy =
    typeof point.accuracyM === "number" && Number.isFinite(point.accuracyM)
      ? `Accuracy +/- ${Math.round(point.accuracyM)} m`
      : null;
  return (
    <div className="overflow-hidden rounded-[20px] border border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)]">
      <div className="relative h-[clamp(232px,48vw,320px)] overflow-hidden bg-[color:var(--app-card-surface-compact)]">
        <div
          title="Live location map"
          data-map-query={coordinateQuery(mapPoint)}
          data-viewport-reset-key={String(viewportResetKey)}
          className="peer/map h-full w-full"
        >
          <LiveMap
            point={mapPoint}
            viewportResetKey={viewportResetKey}
            displayName={ownerName || ""}
            hideRecenterControl
            className="h-full w-full"
          />
        </div>
        <div
          // No backdrop blur: the fill is opaque, so there is nothing behind it
          // to blur, and a solid pill is what stays legible over map imagery
          // this page cannot predict.
          className="pointer-events-none absolute left-3 top-3 inline-flex peer-has-[[aria-label='Loading_map_preview']]/map:hidden peer-has-[>[role=region]]/map:hidden items-center gap-2 rounded-full border border-white/70 bg-white/90 px-3 py-1.5 text-[color:var(--app-success)] shadow-[0_4px_16px_rgba(15,23,42,0.14)] backdrop-blur-md dark:border-white/15 dark:bg-black/70"
        >
          {/* Same foreground as the label beside it: the live dot reads as
              part of the chip, not as a second location colour. */}
          <span className="h-2 w-2 rounded-full bg-current motion-safe:animate-pulse" />
          <Footnote data-location-type-role="status"
            as="span"
            className="font-semibold !text-[color:var(--app-success)]"
          >
            {/* "Public location" described who could open the link. The person
                reading it has already opened it, and what they need to know is
                whether the pin moves. */}
            Live
          </Footnote>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="icon"
          aria-label="Recenter live location map"
          title="Reset map view"
          onClick={() => setViewportResetKey((current) => current + 1)}
          className="absolute right-3 top-3 z-10 h-11 w-11 rounded-full border border-white/70 bg-white/90 text-[color:var(--app-accent)] shadow-[0_4px_16px_rgba(15,23,42,0.14)] backdrop-blur-md hover:bg-white dark:border-white/15 dark:bg-black/70 dark:hover:bg-black/80"
        >
          <LocateFixed className="h-[18px] w-[18px]" aria-hidden="true" />
        </Button>
      </div>
      <div className="space-y-3 p-3.5 sm:p-4">
        <div className="min-w-0">
          <CardTitle data-location-type-role="section-heading" as="p">Latest update</CardTitle>
          <RowDescription data-location-type-role="row-description" className="mt-0.5">
            Updated {capturedAt}
            {accuracy ? ` - ${accuracy}` : ""}
          </RowDescription>
        </div>
        {point.drive ? (
          <div className="rounded-[12px] bg-[color:var(--app-accent-tint)] p-3">
            <Footnote data-location-type-role="helper"
              as="p"
              className="flex items-center gap-1.5 font-semibold text-[color:var(--app-accent)]"
            >
              <Route className="h-3.5 w-3.5" aria-hidden="true" />
              Driving to {point.drive.destination.label}
            </Footnote>
            <BodyText data-location-type-role="row-title" className="mt-0.5 font-semibold">
              {driveEtaText(point.drive.etaSeconds)}
            </BodyText>
          </div>
        ) : null}
        <div className="flex justify-center pt-1">
          <Button
            asChild
            variant="default"
            size="sm"
            className="h-11 w-fit min-w-36 rounded-full px-5"
          >
            <a data-location-type-role="primary-action"
              href={googleMapsDirectionsUrl(point)}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Route className="h-4 w-4" aria-hidden="true" />
              Directions
            </a>
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Compact reassurance shown on public shared-location links.
 */
function TrustFooter() {
  return (
    <footer className="mt-4 space-y-3 border-t border-border/60 pt-4">
      <div className="flex items-start gap-3">
        <ShieldCheck
          className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0 space-y-1">
          <Footnote data-location-type-role="helper" className="font-semibold">Shared securely through Hussh</Footnote>
          <LegalText data-location-type-role="row-description" as="p">
            This link shows a location, who shared it, and when it expires.
          </LegalText>
        </div>
      </div>
      <div
        data-testid="public-location-growth-cta"
        className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-[color:var(--app-secondary-surface)] px-3.5 py-3"
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <Footnote data-location-type-role="helper" className="font-semibold text-foreground">
            Share your own live location privately
          </Footnote>
          <LegalText data-location-type-role="row-description" as="p">
            Time-limited links, trusted Circles, and Save My Soul alerts in Hussh One.
          </LegalText>
        </div>
        <Button
          asChild
          variant="secondary"
          size="sm"
          className="min-h-11 shrink-0 rounded-full px-4"
        >
          <a href="/one/location?utm_source=public_location_link">
            Try Hussh Location
          </a>
        </Button>
      </div>
    </footer>
  );
}

export default function PublicLocationViewPageClient() {
  const params = useParams<{ token?: string }>();
  const publicToken = useMemo(
    () => String(params?.token || "").trim(),
    [params?.token],
  );
  const { invite, publicLocation, loading, error, confirmedExpired, trustedUntilMonoMs } =
    usePublicLocationInvite(publicToken);
  // Start downloading Google Maps JS immediately in parallel with invite resolution
  // so the interactive map renders as soon as the location snapshot lands.
  useEffect(() => {
    preloadGoogleMaps();
  }, []);
  const openedTrackedRef = useRef(false);
  const viewedTrackedRef = useRef(false);

  useEffect(() => {
    if (loading || openedTrackedRef.current) return;
    openedTrackedRef.current = true;
    trackOneLocationJourneyAction({
      action: "public_link_opened",
      result: invite ? "success" : error ? "error" : "expected_error",
      routeId: "one_location_public_request",
      entrySurface: "public_link",
      targetType: "public",
    });
  }, [error, invite, loading]);

  const ownerName = ownerNameOf(invite);
  const remainingMs = useRemainingMs(invite?.expiresAt, trustedUntilMonoMs);
  const lifecycle = lifecycleFor(remainingMs);
  const awaitingExpiryConfirmation =
    trustedUntilMonoMs !== null && remainingMs !== null && remainingMs <= 0 && !confirmedExpired;
  // A typed refusal can also be a revoked link. The viewer's clock cannot
  // disambiguate it, and a poll failure can leave the last active invite cached.
  const endedTitle = invite?.status === "revoked"
    ? "Link revoked"
    : invite?.status === "expired"
      ? "Link expired"
      : invite ? "Link expired or revoked" : "Link no longer active";
  const showLocation = !loading && !error && !confirmedExpired && !awaitingExpiryConfirmation &&
    invite?.status === "active" && publicLocation &&
    Number.isFinite(publicLocation.latitude) && Math.abs(publicLocation.latitude) <= 90 &&
    Number.isFinite(publicLocation.longitude) && Math.abs(publicLocation.longitude) <= 180;

  useEffect(() => {
    if (!showLocation || viewedTrackedRef.current) return;
    viewedTrackedRef.current = true;
    trackOneLocationJourneyAction({
      action: "location_share_viewed",
      routeId: "one_location_public_request",
      entrySurface: "public_link",
      targetType: "public",
    });
  }, [showLocation]);

  // Three opposite states shared one action-blue bubble, so an unusable link
  // was painted the same colour as a working one and only the glyph told the
  // truth. The glyph stays exactly as it is; the bubble now agrees with it.
  // No snapshot (and the checking-the-link moment) is an empty state, not an
  // action and not a failure — it rests on neutral.
  const headerRole: SemanticRole = error
    ? "danger"
    : confirmedExpired
      ? "danger"
      : showLocation
        ? "success"
        : "neutral";
  const headerTone = roleClasses(headerRole);

  const headline = loading
    ? "Checking this live location link."
    : error
      ? error
      : confirmedExpired
        ? "The viewing window closed. Ask the sender for a fresh link."
        : awaitingExpiryConfirmation
          ? "Checking whether this live location link is still active."
        : showLocation
          ? "Live updates appear here automatically while this link is active."
          : "This link is active, but no location has been attached to it yet.";

  return (
    <main data-location-type-scale="connect" data-location-type-context="flow" className="w-full text-foreground">
      <div className="mx-auto flex w-full max-w-[760px] flex-col px-3 pb-[max(2rem,calc(env(safe-area-inset-bottom)+1.25rem))] pt-[max(16px,calc(env(safe-area-inset-top)+12px))] sm:px-6 sm:pt-[max(32px,calc(env(safe-area-inset-top)+20px))]">
        <div className="rounded-[24px] border border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-default-solid)] p-4 shadow-[var(--app-card-shadow-standard)] sm:p-6">
          <div className="space-y-4">
            <div>
              <SectionLabel data-location-type-role="source-heading">{confirmedExpired || error ? "Location sharing" : "Live location"}</SectionLabel>
              <div className="mt-2 flex items-start gap-3">
                <div
                  className={`flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] ${headerTone.tile} ${headerTone.glyph}`}
                >
                  {error || confirmedExpired ? (
                    <AlertTriangle className="h-[17px] w-[17px]" aria-hidden="true" />
                  ) : (
                    <MapPin className="h-[17px] w-[17px]" aria-hidden="true" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <AgentTitle data-location-type-role="flow-title">
                    {confirmedExpired ? endedTitle : ownerName ? `${ownerName}'s live location` : "Shared location"}
                  </AgentTitle>
                  <BodyText data-location-type-role="row-description" className="mt-1 text-muted-foreground">
                    {headline}
                  </BodyText>
                </div>
              </div>
            </div>

            {loading ? (
              <div className="space-y-3">
                <Skeleton className="h-11 rounded-xl" />
                <Skeleton className="h-[clamp(208px,34vw,252px)] rounded-[var(--app-card-radius-compact)]" />
                <Skeleton className="h-10 w-36 rounded-xl" />
              </div>
            ) : null}

            {!loading && !confirmedExpired && invite ? (
              <div className="space-y-3">
                <LinkStatusBadge
                  lifecycle={lifecycle}
                  remainingMs={remainingMs}
                  expiresAt={invite.expiresAt}
                />
                {showLocation && publicLocation ? (
                  <PublicLocationMap
                    point={publicLocation}
                    ownerName={ownerName}
                  />
                ) : (
                  <div
                    className={`rounded-[var(--app-card-radius-compact)] p-4 ${NO_SNAPSHOT_TONE.tile} ${NO_SNAPSHOT_TONE.glyph}`}
                  >
                    <BodyText data-location-type-role="row-description">
                      {awaitingExpiryConfirmation
                        ? "The viewing window may have closed. Checking this link before showing the location again."
                        : "This link opened correctly, but no live location is attached to it. Ask the sender to share a fresh live location link."}
                    </BodyText>
                  </div>
                )}
              </div>
            ) : null}
          </div>

          {!confirmedExpired && !error ? <TrustFooter /> : null}
        </div>
      </div>
    </main>
  );
}
