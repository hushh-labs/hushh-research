"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { readPrivateEventDetail, readScheduleRange } from "@/lib/calendar/calendar-schedule-reads";
import { seriesKey, shiftDate, dayBounds, occurrenceKey } from "@/lib/calendar/calendar-schedule-model";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import styles from "./calendar-account-board.module.css";

export type MeetingExtras = {
  /** The opened event with whatever the private pod added for this one meeting. */
  event: CalendarEventSummary;
  /** Other occurrences of the same recurring series, from the owner's own calendar reads. */
  occurrences: CalendarEventSummary[];
  privateOwner: boolean;
};

/** One calendar month before a civil date, with the day held to that month's length (31 Mar gives 28 Feb). */
export function monthBefore(date: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const first = new Date(Date.UTC(year, month - 2, 1));
  const length = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(day, length)).padStart(2, "0")}`;
}
/** How far ahead to look for the next occurrence of a series. */
const AHEAD_DAYS = 28;

/**
 * What the meeting detail needs beyond the day read.
 *
 * A shared owner's day read already carries guests and notes. A private owner's day read is
 * deliberately lean, so the one opened meeting's detail is read from their own agent by its
 * keyed identifier. The occurrences of a recurring meeting come from two bounded range reads: the
 * preceding calendar month up to yesterday, and the next few weeks. Each keeps its own event id, so
 * files are never matched by title.
 */
export function useMeetingExtras({ userId, event, date, zone, accountEmail, getIdToken }: {
  userId: string; event: CalendarEventSummary | null; date: string; zone: string; accountEmail: string | null; getIdToken: () => Promise<string>;
}): MeetingExtras | null {
  const privateOwner = knownConnectorCustody(userId) === true;
  const today = bookingLocalFields(new Date().toISOString(), zone).date;
  const key = event ? `${occurrenceKey(event)}:${date}:${zone}:${today}` : "";
  const [state, setState] = useState<{ key: string; detail: Partial<CalendarEventSummary> | null; occurrences: CalendarEventSummary[] }>({ key: "", detail: null, occurrences: [] });
  const token = useRef(getIdToken);
  useEffect(() => { token.current = getIdToken; });
  useEffect(() => {
    if (!event || !key) return;
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const series = seriesKey(event);
    void (async () => {
      const idToken = await token.current().catch(() => "");
      if (!idToken || !isCurrent()) return;
      const auth = { firebaseIdToken: idToken, signal: controller.signal, isEffectCurrent: isCurrent };
      const [detail, range] = await Promise.all([
        privateOwner && event.id ? readPrivateEventDetail({ ...auth, id: event.id, date, timeZone: zone, accountId: event.account_id }).then(value => ({
          description: value.detail.description, location: value.detail.location, html_link: value.detail.html_link,
          conference_url: value.detail.conference_url ?? event.conference_url, conference_name: value.detail.conference_name ?? event.conference_name,
          organizer: value.detail.organizer ? { email: value.detail.organizer.email, displayName: value.detail.organizer.display_name } : event.organizer,
          attendees: value.detail.attendees.map(person => ({ email: person.email, display_name: person.display_name ?? null, response_status: person.response_status ?? null, self: person.self === true })),
        } as Partial<CalendarEventSummary>)).catch(() => null) : Promise.resolve(null),
        series ? Promise.all([
          readScheduleRange({ ...auth, startDate: monthBefore(today), endDate: shiftDate(today, -1), timeZone: zone, accounts: [{ account_id: event.account_id || "default", google_email: accountEmail, connected: true }] }),
          readScheduleRange({ ...auth, startDate: today, endDate: shiftDate(today, AHEAD_DAYS), timeZone: zone, accounts: [{ account_id: event.account_id || "default", google_email: accountEmail, connected: true }] }),
        ].map(read => read.then(value => value.accounts.flatMap(account => account.events).filter(item => seriesKey(item) === series)).catch(() => [] as CalendarEventSummary[])))
          .then(parts => parts.flat()) : Promise.resolve([] as CalendarEventSummary[]),
      ]);
      if (isCurrent()) setState({ key, detail, occurrences: range });
    })();
    return () => controller.abort();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => {
    if (!event) return null;
    const here = state.key === key ? state : null;
    return { event: here?.detail ? { ...event, ...here.detail } : event, occurrences: here?.occurrences ?? [], privateOwner };
  }, [event, key, state, privateOwner]);
}

const RESPONSES: Record<string, string> = { accepted: "Going", declined: "Declined", tentative: "Maybe", needsAction: "No reply" };

/** The organizer and guests the person is allowed to see, with each reply. */
export function MeetingPeople({ event, viewerEmail }: { event: CalendarEventSummary; viewerEmail: string }) {
  const viewer = viewerEmail.toLowerCase();
  // The person looking is not their own guest: list only the others.
  const guests = (event.attendees || []).filter(guest => guest.email && !(guest as { resource?: boolean }).resource && !guest.self && guest.email.toLowerCase() !== viewer);
  if (!guests.length) return null;
  const shown = guests.slice(0, 8);
  return <section className={styles.people} aria-label="Guests">
    <h3>Guests ({guests.length})</h3>
    <ul>{shown.map(guest => <li key={guest.email!}>
      <span>{guest.display_name || guest.email}</span>
      <small>{guest.email!.toLowerCase() === event.organizer?.email?.toLowerCase() ? "Organizer" : RESPONSES[guest.response_status || ""] || ""}</small>
    </li>)}</ul>
    {guests.length > shown.length ? <p>+{guests.length - shown.length} more</p> : null}
  </section>;
}

export { dayBounds };
