"use client";

import { useRef, useState } from "react";
import { AlertTriangle } from "@/components/icons";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { eventInterval, isBusyMeeting, occurrenceKey, overlaps, rangeLabel, sortByStart } from "@/lib/calendar/calendar-schedule-model";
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

/**
 * One card for one clash: tap Keep and what overlaps it is declined, or cancelled when it is yours.
 * Either one reaches other people, so Keep always asks first and names every meeting it will change.
 */
export function CalendarOverlapCard({ events, zone, disabled, canRemove, onKeep, onKeepBoth, onOpen }: {
  events: CalendarEventSummary[]; zone: string; disabled: boolean; onKeep: KeepMeeting;
  /** Dismiss this overlap without changing any meeting. */
  onKeepBoth?: (events: CalendarEventSummary[]) => void;
  /** Keep is offered only when every meeting it overlaps can actually be declined or cancelled. */
  canRemove?: (event: CalendarEventSummary) => boolean;
  onOpen?: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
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
  const dateLabel = overlapDateLabel(events[0], zone);
  const heading = `${events.length} meetings overlap${dateLabel ? ` · ${dateLabel}` : ""}`;
  return <div className={styles.clash} data-calendar-clash data-leaving={busy ? "true" : undefined}>
    <div className={styles.clashHead}>
      <h3><AlertTriangle aria-hidden />{heading}</h3>
      {onKeepBoth ? <button type="button" className={styles.keepBoth} disabled={disabled || Boolean(busy)} onClick={() => onKeepBoth(events)}>
        {events.length > 2 ? "Keep all" : "Keep both"}
      </button> : null}
    </div>
    <ul>{events.map(event => {
      const interval = eventInterval(event)!;
      const title = nameOf(event);
      const context = hostContext(event);
      const meta = [rangeLabel(interval.start, interval.end, zone), context].filter(Boolean).join(" · ");
      const copy = <><strong>{title}</strong><small>{meta}</small></>;
      return <li key={occurrenceKey(event)}>
        {onOpen ? <button type="button" className={styles.copy} aria-haspopup="dialog" aria-label={`Open ${title}, ${rangeLabel(interval.start, interval.end, zone)}`} onClick={click => onOpen(event, click.currentTarget)}>{copy}</button> : <span className={styles.copy}>{copy}</span>}
        {!canRemove || clashingWith(event, events).every(canRemove) ? <button type="button" className={styles.keep} disabled={disabled || Boolean(busy)} aria-label={`Keep ${title}`} onClick={click => tapKeep(event, click.currentTarget)}>
          {busy === occurrenceKey(event) ? "Keeping…" : `Keep ${title}`}
        </button> : null}
      </li>;
    })}</ul>
    <AlertDialog open={going.length > 0} onOpenChange={open => { if (!open) setAsking(null); }}>
      {asked ? <AlertDialogContent size="sm" className={styles.confirm} overlayClassName={styles.confirmShade}
        onCloseAutoFocus={event => {
          if (askedFrom.current?.isConnected) { event.preventDefault(); askedFrom.current.focus(); }
        }}>
        <AlertDialogHeader>
          <AlertDialogTitle className={styles.confirmTitle}>Keep {nameOf(asked)}?</AlertDialogTitle>
          <AlertDialogDescription className={styles.confirmDetail}>{going.map(other => <span key={occurrenceKey(other)}>
            {hosted(other) ? `${nameOf(other)} will be cancelled. Any guests will be told.` : `${nameOf(other)} will be declined.`}
          </span>)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Go back</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={disabled || Boolean(busy) || Boolean(canRemove && !going.every(canRemove))} onClick={() => void keep(asked)}>Keep this one</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent> : null}
    </AlertDialog>
  </div>;
}
