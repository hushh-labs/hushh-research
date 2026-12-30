"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle } from "@/components/icons";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { eventInterval, isBusyMeeting, occurrenceKey, overlaps, rangeLabel, sortByStart } from "@/lib/calendar/calendar-schedule-model";
import { attendingVersion, attendPlan, isAttendingAll, setAttendingAll, subscribeAttending } from "@/lib/calendar/calendar-attend-both";
import { calendarResponse } from "@/lib/calendar/calendar-event-status";
import { ownsMeeting } from "@/lib/calendar/calendar-meeting-reply";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import styles from "./calendar-overlap-cards.module.css";

/** Meetings that run into each other, one group per clash. Declined and free-time entries never clash. */
export function overlapClusters(events: readonly CalendarEventSummary[]): CalendarEventSummary[][] {
  const busy = sortByStart(events.filter(event => isBusyMeeting(event, event.account_email ?? undefined) && eventInterval(event)));
  const groups: CalendarEventSummary[][] = [];
  let group: CalendarEventSummary[] = [], end = -Infinity;
  for (const event of busy) {
    const interval = eventInterval(event)!;
    if (interval.start < end) { group.push(event); end = Math.max(end, interval.end); continue; }
    if (group.length > 1) groups.push(group);
    group = [event];
    end = interval.end;
  }
  if (group.length > 1) groups.push(group);
  return groups;
}

/** The meetings that run into this one. A chain also holds some that never meet it, and Keep leaves those. */
const clashingWith = (event: CalendarEventSummary, events: CalendarEventSummary[]) =>
  events.filter(other => other !== event && overlaps(eventInterval(event)!, eventInterval(other)!));

const nameOf = (event: CalendarEventSummary) => event.title?.trim() || "Untitled meeting";
const hosted = (event: CalendarEventSummary) => ownsMeeting(event, event.account_email ?? "");

export type KeepMeeting = (kept: CalendarEventSummary, others: CalendarEventSummary[]) => Promise<void>;

function hostContext(event: CalendarEventSummary): string {
  const guests = (event.attendees ?? []).filter(person => !person.self && person.email?.toLowerCase() !== event.account_email?.toLowerCase());
  const guestLabel = guests.length ? `${guests.length} ${guests.length === 1 ? "guest" : "guests"}` : "";
  if (hosted(event)) return guestLabel ? `Hosted by you · ${guestLabel}` : "Hosted by you";
  const org = event.organizer?.displayName?.trim() || event.organizer?.email?.split("@")[0]?.replace(/[._-]+/g, " ");
  if (org && guestLabel) return `Host: ${org} · ${guestLabel}`;
  if (org) return `Host: ${org}`;
  return guestLabel;
}

function overlapDateLabel(event: CalendarEventSummary | undefined, zone: string): string {
  const interval = event ? eventInterval(event) : null;
  if (!interval) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short" }).format(new Date(interval.start));
}

/** The owner's saved choice to go to all of these, shared by the Schedule and the meeting window. */
export function useAttending(userId: string) {
  useSyncExternalStore(subscribeAttending, attendingVersion, () => 0);
  return (events: readonly CalendarEventSummary[]) => isAttendingAll(userId, events);
}

/**
 * One card for one clash. Attend both changes nothing in Google: it writes down when to leave one meeting for
 * the other, and can be undone. Keep only this declines what overlaps the meeting, or cancels it when it is
 * the owner's. That reaches other people, so it asks first and names every meeting it will change.
 */
export function CalendarOverlapCard({ userId, events, zone, now, disabled, canRemove, onKeep, onOpen }: {
  userId: string; events: CalendarEventSummary[]; zone: string; now: number; disabled: boolean; onKeep: KeepMeeting;
  /** Keep only this is offered only when every meeting it overlaps can actually be declined or cancelled. */
  canRemove?: (event: CalendarEventSummary) => boolean;
  onOpen?: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const attending = useAttending(userId)(events);
  /** Only a tap moves focus to the button that replaced the one tapped, never a saved choice being drawn. */
  const tapped = useRef(false);
  const land = (node: HTMLButtonElement | null) => {
    if (node && tapped.current) { tapped.current = false; node.focus({ preventScroll: true }); }
  };
  const choose = (next: boolean) => { tapped.current = true; setAttendingAll(userId, events, next, now); };
  const keep = async (kept: CalendarEventSummary) => {
    if (busy) return;
    setBusy(occurrenceKey(kept));
    try { await onKeep(kept, clashingWith(kept, events)); }
    finally { setBusy(null); }
  };
  // Held by key, not by object: a re-read while the question is open must not count the kept meeting as a clash.
  const [asking, setAsking] = useState<string | null>(null);
  const askedFrom = useRef<HTMLButtonElement | null>(null);
  const asked = events.find(event => occurrenceKey(event) === asking) ?? null;
  const going = asked ? clashingWith(asked, events) : [];
  const tapKeep = (kept: CalendarEventSummary, button: HTMLButtonElement) => {
    // Nothing left to change (the other meeting moved while the card was on screen): nothing to ask.
    if (!clashingWith(kept, events).length) { void keep(kept); return; }
    askedFrom.current = button;
    setAsking(occurrenceKey(kept));
  };
  const plan = attendPlan(events, zone, now);
  const both = events.length > 2 ? `all ${events.length}` : "both";
  if (attending) return <div className={styles.attending} data-calendar-clash data-attending="true" role="status">
    <p><strong>{plan ? "Attending both" : `Keeping ${both}`}</strong><small>{plan ?? events.map(nameOf).join(", ")}</small></p>
    <button type="button" ref={land} className={styles.undo} onClick={() => choose(false)}>Undo</button>
  </div>;
  const dateLabel = overlapDateLabel(events[0], zone);
  const heading = `${events.length} meetings overlap${dateLabel ? ` · ${dateLabel}` : ""}`;
  const canKeepOnly = (event: CalendarEventSummary) => !canRemove || clashingWith(event, events).every(canRemove);
  const offered = events.filter(canKeepOnly);
  // One meeting with a button and one without needs its reason, or the card looks broken.
  const fixed = canRemove && offered.length > 0 && offered.length < events.length ? events.filter(event => !canRemove(event)) : [];
  return <div className={styles.clash} data-calendar-clash data-leaving={busy ? "true" : undefined}>
    <h3><AlertTriangle aria-hidden />{heading}</h3>
    <ul>{events.map(event => {
      const interval = eventInterval(event)!;
      const title = nameOf(event);
      const context = hostContext(event);
      const meta = [rangeLabel(interval.start, interval.end, zone), context].filter(Boolean).join(" · ");
      const copy = <><strong>{title}</strong><small>{meta}</small></>;
      return <li key={occurrenceKey(event)}>
        {onOpen ? <button type="button" className={styles.copy} aria-haspopup="dialog" aria-label={`Open ${title}, ${rangeLabel(interval.start, interval.end, zone)}`} onClick={click => onOpen(event, click.currentTarget)}>{copy}</button> : <span className={styles.copy}>{copy}</span>}
        {canKeepOnly(event) ? <button type="button" className={styles.keep} disabled={disabled || Boolean(busy)} aria-label={`Keep only this: ${title}`} onClick={click => tapKeep(event, click.currentTarget)}>
          {busy === occurrenceKey(event) ? "Keeping" : "Keep only this"}
        </button> : null}
      </li>;
    })}</ul>
    {fixed.map(event => <p key={occurrenceKey(event)} className={styles.fixed}>
      {calendarResponse(event, event.account_email) === "accepted" ? `You already said yes to ${nameOf(event)}, so it can't be declined here.` : `${nameOf(event)} can't be declined here.`}
    </p>)}
    <div className={styles.attend}>
      {plan ? <p>{plan}</p> : null}
      <button type="button" ref={land} className={styles.attendButton} disabled={disabled || Boolean(busy)} onClick={() => choose(true)}>
        {plan ? "Attend both" : events.length > 2 ? "Keep all" : "Keep both"}
      </button>
    </div>
    <AlertDialog open={going.length > 0} onOpenChange={open => { if (!open) setAsking(null); }}>
      {asked ? <AlertDialogContent size="sm" className={styles.confirm} overlayClassName={styles.confirmShade}
        onCloseAutoFocus={event => {
          if (askedFrom.current?.isConnected) { event.preventDefault(); askedFrom.current.focus(); }
        }}>
        <AlertDialogHeader>
          <AlertDialogTitle className={styles.confirmTitle}>Keep only {nameOf(asked)}?</AlertDialogTitle>
          <AlertDialogDescription className={styles.confirmDetail}>{going.map(other => <span key={occurrenceKey(other)}>
            {hosted(other) ? `${nameOf(other)} will be cancelled. Google will email any guests.` : `${nameOf(other)} will be declined.`}
          </span>)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Go back</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={disabled || Boolean(busy) || Boolean(canRemove && !going.every(canRemove))} onClick={() => void keep(asked)}>Keep only this</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent> : null}
    </AlertDialog>
  </div>;
}
