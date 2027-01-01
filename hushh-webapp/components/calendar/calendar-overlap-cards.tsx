"use client";

import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle } from "@/components/icons";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { eventInterval, isBusyMeeting, occurrenceKey, overlaps, rangeLabel, sortByStart } from "@/lib/calendar/calendar-schedule-model";
import { attendingVersion, attendPlan, isAttendingAll, setAttendingAll, subscribeAttending } from "@/lib/calendar/calendar-attend-both";
import { calendarResponse } from "@/lib/calendar/calendar-event-status";
import { ownerSession, ownsMeeting } from "@/lib/calendar/calendar-meeting-reply";
import { byMeeting, fullNameOf, meetingCopies, nameOf, removalMark, removalsFor, tellApart, type Removal } from "@/lib/calendar/calendar-removal";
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
const clashingWith = (event: CalendarEventSummary, events: CalendarEventSummary[]) => {
  const own = eventInterval(event)!;
  return events.filter(other => other !== event && overlaps(own, eventInterval(other)!));
};

const hosted = (event: CalendarEventSummary) => ownsMeeting(event, event.account_email ?? "");

/** Runs exactly the changes the owner was shown, while `owner` still says the same person is signed in. */
export type KeepMeeting = (kept: CalendarEventSummary, going: Removal[], owner: () => boolean) => Promise<void>;
/** What removing a meeting would change in Google. Empty when it can't be declined or cancelled. */
export type RemovalsOf = (event: CalendarEventSummary) => Removal[];
/** What the owner is being asked, held still while the question is open. */
type Asked = { key: string; title: string; going: Removal[]; lines: Line[]; mark: string; owner: () => boolean; changed?: boolean };
/** One meeting that goes, and the accounts it goes from. */
type Line = { key: string; name: string; cancels: boolean; accounts: string[] };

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
export function CalendarOverlapCard({ userId, events, zone, now, disabled, removalsOf, onKeep, onOpen }: {
  userId: string; events: CalendarEventSummary[]; zone: string; now: number; disabled: boolean; onKeep: KeepMeeting;
  /** Keep only this is offered only when every meeting it overlaps can actually be declined or cancelled. */
  removalsOf?: RemovalsOf;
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
  // Worked out once for the card, not again for each pair of meetings on it.
  const removals = useMemo(() => {
    const copies = removalsOf ? null : meetingCopies(events);
    return new Map(events.map(event => [occurrenceKey(event), removalsOf ? removalsOf(event) : removalsFor(event, copies!)]));
  }, [events, removalsOf]);
  const canRemove = (event: CalendarEventSummary) => Boolean(removals.get(occurrenceKey(event))?.length);
  const goingFor = (kept: CalendarEventSummary) => clashingWith(kept, events).flatMap(event => removals.get(occurrenceKey(event)) ?? []);
  /** The name, with what tells it from another meeting of the same name on this card. */
  const fullName = (event: CalendarEventSummary) => fullNameOf(event, events, zone);
  const linesFor = (going: Removal[]): Line[] => byMeeting(going).map(group => ({
    key: occurrenceKey(group[0]!.event), name: fullName(group[0]!.event), cancels: group[0]!.action === "cancel",
    accounts: group.map(removal => removal.accountEmail).filter(Boolean),
  }));
  const [asked, setAsked] = useState<Asked | null>(null);
  const askedFrom = useRef<HTMLButtonElement | null>(null);
  const tapKeep = (kept: CalendarEventSummary, button: HTMLButtonElement) => {
    const going = goingFor(kept);
    askedFrom.current = button;
    setAsked({ key: occurrenceKey(kept), title: fullName(kept), going, lines: linesFor(going), mark: removalMark(going), owner: ownerSession(userId) });
  };
  const confirm = async () => {
    if (busy || !asked) return;
    // The day can be read again while the question is open. A yes covers only what the question showed.
    const kept = events.find(event => occurrenceKey(event) === asked.key);
    const going = kept && clashingWith(kept, events).every(canRemove) ? goingFor(kept) : [];
    if (!kept || removalMark(going) !== asked.mark) {
      setAsked({ ...asked, ...(kept ? { title: fullName(kept) } : {}), going, lines: linesFor(going), mark: removalMark(going), changed: true });
      return;
    }
    setAsked(null);
    setBusy(asked.key);
    try { await onKeep(kept, asked.going, asked.owner); }
    finally { setBusy(null); }
  };
  const plan = attendPlan(events, zone, now);
  const both = events.length > 2 ? `all ${events.length}` : "both";
  if (attending) return <div className={styles.attending} data-calendar-clash data-attending="true" role="status">
    <p><strong>{plan ? "Attending both" : `Keeping ${both}`}</strong><small>{plan ?? events.map(nameOf).join(", ")}</small></p>
    <button type="button" ref={land} className={styles.undo} onClick={() => choose(false)}>Undo</button>
  </div>;
  const dateLabel = overlapDateLabel(events[0], zone);
  const heading = `${events.length} meetings overlap${dateLabel ? ` · ${dateLabel}` : ""}`;
  const stuck = events.filter(event => !canRemove(event));
  const offered = new Set(events.filter(event => !clashingWith(event, stuck).length));
  // One meeting with a button and one without needs its reason, or the card looks broken.
  const fixed = offered.size > 0 && offered.size < events.length ? stuck : [];
  return <div className={styles.clash} data-calendar-clash data-leaving={busy ? "true" : undefined}>
    <h3><AlertTriangle aria-hidden />{heading}</h3>
    <ul>{events.map(event => {
      const interval = eventInterval(event)!;
      const title = nameOf(event);
      const context = hostContext(event);
      const range = rangeLabel(interval.start, interval.end, zone);
      // The row already says the time and the host. Two dates of one series on one slot also need their first date.
      const apart = tellApart(event, events, zone).filter(fact => fact.startsWith("first planned"));
      const meta = [range, ...apart, context].filter(Boolean).join(" · ");
      const copy = <><strong>{title}</strong><small>{meta}</small></>;
      return <li key={occurrenceKey(event)}>
        {onOpen ? <button type="button" className={styles.copy} aria-haspopup="dialog" aria-label={["Open " + title, range, ...apart].join(", ")} onClick={click => onOpen(event, click.currentTarget)}>{copy}</button> : <span className={styles.copy}>{copy}</span>}
        {offered.has(event) ? <button type="button" className={styles.keep} disabled={disabled || Boolean(busy)} aria-label={`Keep only this: ${fullName(event)}`} onClick={click => tapKeep(event, click.currentTarget)}>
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
    <AlertDialog open={asked !== null} onOpenChange={open => { if (!open) setAsked(null); }}>
      {asked ? <AlertDialogContent size="sm" className={styles.confirm}
        onCloseAutoFocus={event => {
          if (askedFrom.current?.isConnected) { event.preventDefault(); askedFrom.current.focus(); }
        }}>
        <AlertDialogHeader>
          <AlertDialogTitle className={styles.confirmTitle}>Keep only {asked.title}?</AlertDialogTitle>
          <AlertDialogDescription className={styles.confirmDetail}>
            {asked.changed ? <span role="alert">{asked.going.length ? "Your calendar changed. Check this again." : "Your calendar changed, so there is nothing to decline here now."}</span> : null}
            {asked.lines.map(({ key, name, cancels, accounts }) => <span key={key}>
              {name} will be {cancels ? "cancelled" : "declined"}{accounts.length ? " on " : "."}
              {accounts.map((email, index) => <bdi key={email}>{index && index === accounts.length - 1 ? "and " : ""}{email}{index === accounts.length - 1 ? "." : index === accounts.length - 2 ? " " : ", "}</bdi>)}
              {cancels ? " Google will email any guests." : null}
            </span>)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Go back</AlertDialogCancel>
          {/* The answer is checked against the day first, so a changed list is shown again and not acted on. */}
          {asked.going.length ? <AlertDialogAction variant="destructive" disabled={disabled || Boolean(busy)}
            onClick={click => { click.preventDefault(); void confirm(); }}>Keep only this</AlertDialogAction> : null}
        </AlertDialogFooter>
      </AlertDialogContent> : null}
    </AlertDialog>
  </div>;
}
