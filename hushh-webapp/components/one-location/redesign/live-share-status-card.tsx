"use client";

/**
 * LiveShareStatusCard — the running clock at the top of the Location screen.
 *
 * Choosing "1 hour" is a promise the product makes to the person sharing, and
 * the screen has to keep showing that promise being kept. Before this card, the
 * Now screen reported "Active shares: 1" and nothing else: no time left, no
 * moving number, and nothing at all during the second or two after re-entering
 * the route while the server state reloaded. This card paints from the durable
 * local record on the first frame and counts down every second until the share
 * ends.
 *
 * PRESENTATION ONLY. The window comes from the page; stopping delegates to the
 * page's existing revoke handler.
 */

import { type MouseEvent, useEffect, useRef } from "react";
import { PersonProfileButton } from "@/components/connections/person-profile-button";
import { Loader2, MapPin } from "@/components/icons";
import { SmsTextIcon } from "@/components/one-location/redesign/sms-text-icon";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type { OneLocationShareAudienceSummary, OneLocationShareTimeSummary } from "@/lib/one-location/grant-lanes";
import { TYPOGRAPHY_CLASSNAMES } from "@/components/app-ui/typography";
import {
  describeShareElapsed,
  describeShareRemaining,
  formatShareDuration,
  formatShareEndsAt,
  parseTimestamp,
} from "@/lib/one-location/share-countdown";
import { useShareClock } from "@/lib/one-location/use-share-clock";
import {
  LIVE_SHARE_ACTION_CLASSNAME,
  LIVE_SHARE_CARD_CLASSNAME,
  LIVE_SHARE_CLOCK_CLASSNAME,
  LIVE_SHARE_CLOCK_ROW_CLASSNAME,
  LIVE_SHARE_FOOTER_CLASSNAME,
  LIVE_SHARE_FOOTER_ROW_CLASSNAME,
  LIVE_SHARE_HEADER_CLASSNAME,
  LIVE_SHARE_PRIMARY_ACTION_CLASSNAME,
  LIVE_SHARE_PROGRESS_FILL_CLASSNAME,
  LIVE_SHARE_PROGRESS_TRACK_CLASSNAME,
  LIVE_SHARE_SECONDARY_ACTION_CLASSNAME,
  LIVE_SHARE_TITLE_CLASSNAME,
} from "./live-share-card-layout";
import { CARD_SURFACE } from "./tokens";

export type LiveShareStatus = {
  /** Unique people receiving your active shares. */
  count: number;
  /** Raw grant count. Can be higher than the person count. */
  grantCount: number;
  /**
   * Display labels for the people who can see you. Empty while the server state
   * is still loading — the count still renders, names are never persisted.
   */
  names: string[];
  people?: Array<{
    userId?: string | null;
    displayName: string;
    photoUrl?: string | null;
  }>;
  startedAt: string;
  /** `null` when a share runs until you stop it. */
  endsAt: string | null;
  timeSummary?: OneLocationShareTimeSummary | null;
  singleGrantIsSms?: boolean;
  /** Absent until server state identifies each live sharing channel. */
  audience?: OneLocationShareAudienceSummary | null;
  /**
   * Authoritative per-grant precision summary computed from live grants.
   * `null` means precision cannot be verified yet (e.g. cold start before
   * server grants load) and the card must withhold a precision badge.
   */
  precisionSummary?: string | null;
  /** Set only when exactly one share is live, so one tap can end it. */
  stoppableGrantId: string | null;
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * One share's remaining time, ticking — for the per-person rows on the Active
 * shares screen. Same clock as the hero card so the two never disagree.
 */
export function ShareCountdownText({
  expiresAt,
  className,
}: {
  expiresAt: string | null | undefined;
  className?: string;
}) {
  const endsAtMs = parseTimestamp(expiresAt ?? null);
  const rough = endsAtMs === null ? 0 : endsAtMs - Date.now();
  const nowMs = useShareClock(
    endsAtMs !== null,
    rough > HOUR_MS ? 15_000 : 1_000,
  );

  if (endsAtMs === null) return <span className={className}>Active</span>;
  const remainingMs = endsAtMs - nowMs;
  if (remainingMs <= 0) return <span className={className}>Stopping now</span>;

  return (
    <span className={className}>
      <span aria-hidden="true" className="tabular-nums">
        {formatShareDuration(remainingMs)} left
      </span>
      <span className="sr-only">{describeShareRemaining(remainingMs)}</span>
    </span>
  );
}

/** "Sharing with Rohan" / "Sharing with 3 people" — never a bare number. */
export function liveShareTitle(status: LiveShareStatus): string {
  const [only] = status.names;
  if (status.names.length === 1 && only) return `Sharing with ${only}`;
  const count = Math.max(status.names.length, status.count, 1);
  if (count === 1) return "Sharing with 1 person";
  return `Sharing with ${count} people`;
}

/** Readable recipient summary for multi-person shares (`Ankit and Kushal`, `Ankit, Kushal +1`). */
export function liveShareNamesSummary(status: LiveShareStatus): string | null {
  const cleanNames = status.names
    .map((name) => name.trim())
    .filter(Boolean);
  if (cleanNames.length < 2) return null;
  if (cleanNames.length === 2 && status.count <= 2) {
    return `${cleanNames[0]} and ${cleanNames[1]}`;
  }
  const visible = cleanNames.slice(0, 2);
  const remaining = Math.max(status.count, cleanNames.length) - visible.length;
  return remaining > 0
    ? `${visible.join(", ")} +${remaining}`
    : visible.join(", ");
}

function initialsForName(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join("") || "1"
  );
}

function LiveShareIdentity({ status }: { status: LiveShareStatus }) {
  const people: NonNullable<LiveShareStatus["people"]> =
    status.people?.length
      ? status.people
      : status.names
          .filter(Boolean)
          .map((displayName) => ({ displayName, photoUrl: null }));
  const names = people.map((person) => person.displayName).filter(Boolean);
  if (status.count > 1 || people.length > 1) {
    // Keep the compact identity cluster legible. Two faces are enough to
    // identify the relationship; the remaining count carries the rest.
    const visiblePeople = people.slice(0, 2);
    const fallbackCount = Math.min(status.count, 2);
    const slots: NonNullable<LiveShareStatus["people"]> = visiblePeople.length
      ? visiblePeople
      : Array.from({ length: fallbackCount }, (_, index) => ({
          displayName: `${index + 1}`,
          photoUrl: null,
        }));
    const remaining = Math.max(status.count - slots.length, 0);
    return (
      <span
        className="flex h-7 shrink-0 items-center"
        data-testid="one-location-live-share-identities"
      >
        {slots.map((person, index) => (
          <PersonProfileButton userId={person.userId} label={person.displayName}
            key={`${person.displayName}-${index}`}
            data-live-share-avatar
            className="-ml-2 first:ml-0 inline-flex h-7 w-7 items-center justify-center rounded-full bg-[color:var(--app-secondary-surface)] text-[12px] font-semibold text-[color:var(--app-secondary-label)] ring-2 ring-[color:var(--app-primary-surface)]"
          >
            {person.photoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={person.photoUrl}
                alt=""
                className="h-full w-full rounded-full object-cover"
              />
            ) : (
              initialsForName(person.displayName)
            )}
          </PersonProfileButton>
        ))}
        {remaining > 0 ? (
          <span
            className="ml-1.5 inline-flex shrink-0 items-center text-[12px] font-semibold leading-none text-[color:var(--app-secondary-label)]"
            data-testid="one-location-live-share-remaining" data-location-type-role="row-description"
          >
            +{remaining}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <PersonProfileButton userId={people[0]?.userId} label={names[0] ?? "this person"}
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-secondary-surface)] text-[13px] font-semibold text-[color:var(--app-secondary-label)] ring-1 ring-inset ring-[color:var(--app-separator)]"
      data-testid="one-location-live-share-identities"
    >
      {people[0]?.photoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={people[0].photoUrl}
          alt=""
          className="h-full w-full rounded-full object-cover"
        />
      ) : (
        initialsForName(names[0] ?? "1")
      )}
    </PersonProfileButton>
  );
}

export function liveShareTimeSummary(status: LiveShareStatus): string | null {
  if (status.grantCount === 1) return null;
  if (status.count === 1) {
    return `${status.grantCount} active shares`;
  }
  if (status.timeSummary?.kind === "same_timed") {
    const endsAtMs = parseTimestamp(status.timeSummary.endsAt);
    return endsAtMs === null ? "Different end times" : `All end at ${formatShareEndsAt(endsAtMs)}`;
  }
  if (status.timeSummary?.kind === "all_open_ended") return "Until you stop";
  return "Different end times";
}

export function LiveShareStatusCard({
  status,
  paused = false,
  pausedUntil = null,
  precisionLabel = null,
  onResume,
  onManage,
  onStop,
  stopBusy,
  onStopAll,
  stopAllBusy,
  onChangeDuration,
  onShareMore,
  onEnded,
}: {
  status: LiveShareStatus;
  /** True when live updates are paused on this device or account. */
  paused?: boolean;
  /** Optional ISO timestamp when a timed pause expires. */
  pausedUntil?: string | null;
  /** Precision currently active for ordinary shares (`Exact spot` / `Nearby area (~1 km)`). */
  precisionLabel?: string | null;
  /** Resumes live location updates when paused. */
  onResume?: () => void;
  /** Opens the Active shares screen. */
  onManage: () => void;
  /** Ends the single live share. Omitted when more than one is running. */
  onStop?: () => void;
  stopBusy?: boolean;
  /** Ends all active shares when more than one is running. */
  onStopAll?: () => void;
  stopAllBusy?: boolean;
  /**
   * Opens the editor for a new end time. Same single-share gate as `onStop`:
   * with several running there is no one share to change.
   *
   * Stop used to be the only thing this card offered. Choosing 30 minutes and
   * then wanting 45 meant ending the share and starting it again, which is a
   * different share to the person watching.
   */
  onChangeDuration?: (trigger: HTMLButtonElement) => void;
  /** Opens the existing share composer while a share is already live. */
  onShareMore?: () => void;
  /** Fired once when the countdown reaches zero, so the page can reconcile. */
  onEnded?: () => void;
}) {
  const startedAtMs = parseTimestamp(status.startedAt);
  const endsAtMs = parseTimestamp(status.endsAt);
  const openEnded = endsAtMs === null;
  const singleGrant = status.grantCount === 1 && Boolean(status.stoppableGrantId);
  const canChangeDuration =
    singleGrant && !status.singleGrantIsSms && Boolean(onChangeDuration);
  const canStopAll = !singleGrant && Boolean(onStopAll);
  const shareMoreOnly = Boolean(onShareMore) && !canChangeDuration && !canStopAll;

  // Seconds only matter inside the last hour. Above that they are noise, and a
  // once-a-second re-render for a 24-hour share is waste.
  const rough = endsAtMs !== null ? endsAtMs - Date.now() : 0;
  const nowMs = useShareClock(
    true,
    !openEnded && rough > HOUR_MS ? 15_000 : 1_000,
  );

  const remainingMs = endsAtMs === null ? null : endsAtMs - nowMs;
  const elapsedMs = startedAtMs === null ? 0 : Math.max(0, nowMs - startedAtMs);
  const ended = remainingMs !== null && remainingMs <= 0;
  const progress =
    startedAtMs !== null && endsAtMs !== null && endsAtMs > startedAtMs
      ? Math.min(
          1,
          Math.max(0, (nowMs - startedAtMs) / (endsAtMs - startedAtMs)),
        )
      : null;

  // Fires once per share window. The page reconciles against the server from
  // here, so a share that runs out while the screen is open clears itself
  // instead of sitting at "00:00".
  const endedRef = useRef(false);
  useEffect(() => {
    if (!ended) {
      endedRef.current = false;
      return;
    }
    if (endedRef.current) return;
    endedRef.current = true;
    onEnded?.();
  }, [ended, onEnded]);

  const clock = openEnded
    ? formatShareDuration(elapsedMs)
    : formatShareDuration(Math.max(0, remainingMs ?? 0));
  const spoken = openEnded
    ? describeShareElapsed(elapsedMs)
    : describeShareRemaining(remainingMs ?? 0);

  const title = liveShareTitle(status);
  const namesSummary = liveShareNamesSummary(status);
  const smsCount =
    status.audience?.smsCount ?? (status.singleGrantIsSms ? 1 : 0);
  const locationCount =
    status.audience?.locationCount ??
    (status.singleGrantIsSms ? 0 : Math.max(0, status.grantCount - smsCount));
  const hasSmsAudience = Boolean(status.audience && status.audience.smsCount > 0);
  const allGrantsAreSms = Boolean(
    status.singleGrantIsSms || (smsCount > 0 && locationCount === 0),
  );
  const hasMixedSmsAndLocation = smsCount > 0 && locationCount > 0;
  /*
   * Only render the channel breakdown when an SMS alert is active alongside or
   * instead of ordinary shares. Showing "3 Location shares" directly under
   * "Sharing with 3 people" repeated the same count three times while hiding
   * when sharing ends.
   */
  const foldedSummary = hasSmsAudience ? null : liveShareTimeSummary(status);
  const footer = !singleGrant && hasSmsAudience
    ? null
    : foldedSummary ?? (openEnded
        ? "Until you stop"
        : endsAtMs !== null ? `Ends ${formatShareEndsAt(endsAtMs, nowMs)}` : null);
  const showClock = singleGrant;
  const visiblePrecision =
    status.precisionSummary !== undefined
      ? (status.precisionSummary ?? undefined)
      : status.audience === null && !status.singleGrantIsSms
        ? undefined
        : allGrantsAreSms
          ? "Exact spot"
          : hasMixedSmsAndLocation
            ? precisionLabel
              ? precisionLabel === "Exact spot"
                ? "Exact spot"
                : `${precisionLabel} (SMS: exact spot)`
              : undefined
            : precisionLabel;

  const runChildAction =
    (action?: () => void) => (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      action?.();
    };
  const runDurationAction =
    (action?: (trigger: HTMLButtonElement) => void) =>
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      action?.(event.currentTarget);
    };

  const isUpdatesPaused = paused && !allGrantsAreSms;
  const pausedUntilMs = parseTimestamp(pausedUntil);
  const statusHeading = isUpdatesPaused
    ? pausedUntilMs !== null
      ? `Updates paused until ${formatShareEndsAt(pausedUntilMs)}`
      : "Updates paused"
    : "Sharing now";

  return (
    <section
      aria-label="Your live location share"
      data-testid="one-location-live-share"
      data-ui-contract="control-group"
      data-ui-id="location-live-share"
      className={cn(CARD_SURFACE, LIVE_SHARE_CARD_CLASSNAME)}
    >
      <div className={LIVE_SHARE_HEADER_CLASSNAME}>
        <span className="inline-flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              isUpdatesPaused
                ? "bg-amber-500"
                : "bg-emerald-500 motion-safe:animate-pulse",
            )}
          />
          <span
            data-location-type-role="status"
            className={cn(
              "text-[13px] font-semibold uppercase leading-[18px] tracking-[0.06em]",
              isUpdatesPaused
                ? "text-amber-700 dark:text-amber-300"
                : "text-emerald-700 dark:text-emerald-300",
            )}
          >
            {statusHeading}
          </span>
        </span>

        {isUpdatesPaused && onResume ? (
          <div className="flex shrink-0 items-center gap-3">
            <Button
              variant="link"
              disableHoverRipple
              size="sm"
              onClick={runChildAction(onResume)}
              className={cn(
                LIVE_SHARE_ACTION_CLASSNAME,
                "text-[color:var(--app-accent)]",
              )}
              data-ui-contract="occlusion-sensitive"
              data-ui-role="control"
              data-ui-id="location-live-share-resume" data-location-type-role="compact-action"
            >
              Resume
            </Button>
            {singleGrant && onStop ? (
              <Button
                variant="link"
                disableHoverRipple
                size="sm"
                onClick={runChildAction(onStop)}
                disabled={stopBusy}
                className={cn(
                  LIVE_SHARE_ACTION_CLASSNAME,
                  "text-[color:var(--app-destructive)] hover:text-[color:var(--app-destructive)]",
                )}
                data-ui-contract="occlusion-sensitive"
                data-ui-role="control"
                data-ui-id="location-live-share-stop" data-location-type-role="compact-action"
              >
                {stopBusy ? (
                  <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                ) : null}
                {status.singleGrantIsSms ? "Stop SMS" : "Stop"}
              </Button>
            ) : null}
          </div>
        ) : singleGrant && onStop ? (
          <Button
            variant="link"
            disableHoverRipple
            size="sm"
            onClick={runChildAction(onStop)}
            disabled={stopBusy}
            className={cn(
              LIVE_SHARE_ACTION_CLASSNAME,
              "text-[color:var(--app-destructive)] hover:text-[color:var(--app-destructive)]",
            )}
            data-ui-contract="occlusion-sensitive"
            data-ui-role="control"
            data-ui-id="location-live-share-stop" data-location-type-role="compact-action"
          >
            {stopBusy ? (
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
            ) : null}
            {status.singleGrantIsSms ? "Stop SMS" : "Stop"}
          </Button>
        ) : (
          <Button
            variant="link"
            disableHoverRipple
            size="sm"
            onClick={runChildAction(onManage)}
            className={cn(
              LIVE_SHARE_ACTION_CLASSNAME,
              "text-[color:var(--app-accent)]",
            )}
            data-ui-contract="occlusion-sensitive"
            data-ui-role="control"
            data-ui-id="location-live-share-manage" data-location-type-role="compact-action"
          >
            Manage
          </Button>
        )}
      </div>

      <div className="mt-3 flex items-start gap-2.5">
        <LiveShareIdentity status={status} />
        <div className="min-w-0 flex-1">
          <p
            data-ui-contract="required-copy"
            data-ui-id="location-live-share-title"
            data-ui-truncation="forbid"
            data-ui-role="label"
            className={LIVE_SHARE_TITLE_CLASSNAME}
          >
            {title}
          </p>
          {namesSummary ? (
            <p
              data-testid="one-location-live-share-names"
              data-location-type-role="row-description"
              className="mt-0.5 text-[13px] leading-[18px] text-[color:var(--app-secondary-label)] [overflow-wrap:anywhere]"
            >
              {namesSummary}
            </p>
          ) : null}
          {isUpdatesPaused ? (
            <p className="mt-1 text-[13px] leading-[18px] text-amber-700 dark:text-amber-300">
              Location updates are paused on this device. Resume to send fresh updates or stop this share.
            </p>
          ) : null}

          {showClock || footer || visiblePrecision ? <p className={LIVE_SHARE_CLOCK_ROW_CLASSNAME}>
            {showClock ? (
              <>
                <span
                  // The visible clock changes every second; a live region here would
                  // announce it every second too. The sentence below carries the value
                  // for assistive tech instead, at a pace a person can follow.
                  aria-hidden="true"
                  data-ui-contract="required-copy"
                  data-ui-id="location-live-share-countdown"
                  data-ui-truncation="forbid"
                  data-testid="one-location-live-share-countdown" data-location-type-role="helper"
                  className={LIVE_SHARE_CLOCK_CLASSNAME}
                >
                  {clock}
                </span>
                <span aria-hidden="true" className="shrink-0">
                  {openEnded ? "so far" : "left"}
                </span>
              </>
            ) : null}
            {footer ? (
              <>
                {showClock ? (
                  <span
                    aria-hidden="true"
                    className="text-[color:var(--app-tertiary-label)]"
                  >
                    ·
                  </span>
                ) : null}
                <span
                  data-ui-contract="required-copy"
                  data-ui-id="location-live-share-ends"
                  data-ui-truncation="forbid"
                  data-ui-role="description"
                  className={LIVE_SHARE_FOOTER_CLASSNAME}
                >
                  {footer}
                </span>
              </>
            ) : null}
            {visiblePrecision ? (
              <>
                {showClock || footer ? (
                  <span
                    aria-hidden="true"
                    className="text-[color:var(--app-tertiary-label)]"
                  >
                    ·
                  </span>
                ) : null}
                <span
                  data-testid="one-location-live-share-precision"
                  className="shrink-0 text-[color:var(--app-secondary-label)]"
                >
                  {visiblePrecision}
                </span>
              </>
            ) : null}
            {showClock ? <span className="sr-only">{spoken}</span> : null}
          </p> : null}
          {hasSmsAudience && status.audience ? (
            <div className="mt-1.5" data-testid="one-location-live-share-audience">
              <div className={cn(TYPOGRAPHY_CLASSNAMES.rowDescription, "flex flex-wrap items-center gap-x-4 gap-y-1")} aria-label="Sharing methods">
                {status.audience.locationCount > 0 ? (
                  <span className="inline-flex items-center gap-1.5" data-testid="one-location-location-count">
                    <MapPin aria-hidden="true" className="h-4 w-4 shrink-0 text-[color:var(--app-accent)]" />
                    {status.audience.locationCount} Location {status.audience.locationCount === 1 ? "share" : "shares"}
                  </span>
                ) : null}
                {status.audience.smsCount > 0 ? (
                  <span className="inline-flex items-center gap-1.5 text-[color:var(--app-destructive)]" data-testid="one-location-sms-count">
                    <SmsTextIcon size="xs" />
                    {status.audience.smsCount} Save My Soul {status.audience.smsCount === 1 ? "alert" : "alerts"}
                  </span>
                ) : null}
              </div>
              {status.audience.bothCount > 0 ? (
                <p className={cn(TYPOGRAPHY_CLASSNAMES.rowDescription, "mt-1 text-[color:var(--app-secondary-label)]")} data-testid="one-location-overlap-count">
                  {status.audience.bothCount} {status.audience.bothCount === 1 ? "person receives" : "people receive"} both
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {singleGrant && progress !== null ? (
        <div aria-hidden="true" className={LIVE_SHARE_PROGRESS_TRACK_CLASSNAME}>
          <div
            data-testid="one-location-live-share-progress"
            className={cn(LIVE_SHARE_PROGRESS_FILL_CLASSNAME, "w-full")}
            style={{ transform: `translateX(-${100 - Math.round(progress * 100)}%)` }}
          />
        </div>
      ) : null}

      {onShareMore || canChangeDuration || canStopAll ? (
        // Content-width actions wrap at narrow widths without shrinking targets.
        <div className={cn(LIVE_SHARE_FOOTER_ROW_CLASSNAME, shareMoreOnly && "items-start justify-start")}>
          {onShareMore ? (
            <Button
              type="button"
              size="standard"
              onClick={runChildAction(onShareMore)}
              className={cn(
                LIVE_SHARE_PRIMARY_ACTION_CLASSNAME,
                shareMoreOnly && "w-auto px-4",
                "inline-flex items-center justify-center font-[family-name:var(--font-app-body)] tracking-normal transition-[background-color,transform]",
              )}
              data-ui-contract="occlusion-sensitive"
              data-ui-role="control"
              data-ui-id="location-live-share-more" data-location-type-role="primary-action"
              data-testid="one-location-live-share-more"
            >
              Share with more
            </Button>
          ) : null}
          {canChangeDuration ? (
            <Button
              type="button"
              variant="secondary"
              size="standard"
              onClick={runDurationAction(onChangeDuration)}
              className={cn(
                LIVE_SHARE_ACTION_CLASSNAME,
                LIVE_SHARE_SECONDARY_ACTION_CLASSNAME,
                "inline-flex items-center text-[color:var(--app-accent)]",
              )}
              data-ui-contract="occlusion-sensitive"
              data-ui-role="control"
              data-ui-id="location-live-share-duration"
              data-testid="one-location-live-share-change-time"
            >
              {openEnded ? "Set an end time" : "Change end time"}
            </Button>
          ) : null}
          {canStopAll && onStopAll ? (
            <Button
              type="button"
              variant="secondary"
              size="standard"
              disabled={stopAllBusy}
              onClick={runChildAction(onStopAll)}
              className={cn(
                LIVE_SHARE_ACTION_CLASSNAME,
                "w-full justify-center bg-[color:var(--app-destructive)]/10 text-[color:var(--app-destructive)] hover:bg-[color:var(--app-destructive)]/15 min-[360px]:w-auto max-sm:px-3",
              )}
              data-ui-contract="occlusion-sensitive"
              data-ui-role="control"
              data-ui-id="location-live-share-stop-all"
              data-testid="one-location-live-share-stop-all"
            >
              {stopAllBusy ? (
                <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
              ) : null}
              {stopAllBusy ? "Stopping" : "Stop all"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
