"use client";

import { Calendar, Clock, MapPin, Users } from "@/components/icons";
import { eventInterval } from "@/lib/calendar/calendar-schedule-model";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { meetingProvider } from "./calendar-schedule-presentation";
import styles from "./calendar-meeting-info.module.css";

/** The video-call glyph the reference uses for "Where"; the icon set has no camera. */
function VideoGlyph() {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="6.5" width="12.5" height="11" rx="2.5" /><path d="m15.5 10.5 5-2.5v8l-5-2.5" />
  </svg>;
}

/** An agenda is the organizer's own text; Google may send it as simple HTML, so show it as plain text. */
export function agendaText(description: string | null | undefined): string {
  return String(description ?? "")
    .replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|ul|ol|h[1-6])\s*>/gi, "\n").replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n").trim();
}

/** "Thu 26 Nov · 9:30 am – 10:00 am IST", read in the schedule's own time zone. */
export function whenLabel(event: CalendarEventSummary, zone: string): string {
  const interval = eventInterval(event);
  if (!interval) return "";
  const day = (value: number) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short" }).format(new Date(value));
  const clock = (value: number) => new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(new Date(value)).replace(" AM", " am").replace(" PM", " pm");
  // The zone is named the way the person's own locale names it (IST, GMT, PST), not in a fixed language.
  const zoneName = (value: number) => new Intl.DateTimeFormat(undefined, { timeZone: zone, timeZoneName: "short" }).formatToParts(new Date(value)).find(part => part.type === "timeZoneName")?.value ?? "";
  if (event.start?.date && !event.start.dateTime) return `${day(interval.start)} · All day`;
  const sameDay = day(interval.start) === day(interval.end - 1);
  return `${day(interval.start)} · ${clock(interval.start)} – ${sameDay ? "" : `${day(interval.end)} · `}${clock(interval.end)} ${zoneName(interval.end)}`.trim();
}

/** The people the provider lets this account see, the viewer as "You", resource rooms left out. */
export function withLabel(event: CalendarEventSummary, viewerEmail: string): string {
  const viewer = viewerEmail.toLowerCase();
  const guests = (event.attendees || []).filter(guest => guest.email && !(guest as { resource?: boolean }).resource);
  const others = guests.filter(guest => !guest.self && guest.email!.toLowerCase() !== viewer);
  const organizer = event.organizer?.email?.toLowerCase();
  const name = (guest: (typeof guests)[number]) => guest.display_name || guest.email!.split("@")[0]!;
  // The organizer is one of the people even when the provider leaves them out of the guest list.
  if (organizer && organizer !== viewer && !others.some(guest => guest.email!.toLowerCase() === organizer)) {
    others.push({ email: event.organizer!.email!, display_name: event.organizer!.displayName ?? null, response_status: null, self: false } as (typeof guests)[number]);
  }
  const ordered = [...others].sort((a, b) => Number(b.email!.toLowerCase() === organizer) - Number(a.email!.toLowerCase() === organizer));
  const shown = ordered.slice(0, 3).map(name);
  const more = ordered.length - shown.length;
  const you = guests.some(guest => guest.self || guest.email!.toLowerCase() === viewer);
  if (!shown.length && !you) return event.organizer?.displayName || event.organizer?.email || "";
  return [...shown, ...(more > 0 ? [`+${more} more`] : []), ...(you ? ["You"] : [])].join(", ");
}

/**
 * The compact detail for a meeting that does not repeat: when, where, with whom, on which calendar and
 * the agenda the organizer wrote. Everything comes from the event itself; a row without a fact is left out.
 */
export function CalendarMeetingInfo({ event, zone, viewerEmail, calendarLabel, ended }: {
  event: CalendarEventSummary; zone: string; viewerEmail: string; calendarLabel: string; ended: boolean;
}) {
  const provider = meetingProvider(event);
  const where = provider || event.location?.trim() || "";
  const people = withLabel(event, viewerEmail);
  const agenda = agendaText(event.description);
  const rows = [
    { key: "when", label: "When", icon: <Clock aria-hidden />, value: <>{whenLabel(event, zone)}{ended ? <span className={styles.ended}>Ended</span> : null}</> },
    where ? { key: "where", label: "Where", icon: provider ? <VideoGlyph /> : <MapPin aria-hidden />, value: <>{where}{provider && event.location?.trim() ? <small>{event.location.trim()}</small> : null}</> } : null,
    people ? { key: "with", label: "With", icon: <Users aria-hidden />, value: people } : null,
    calendarLabel ? { key: "calendar", label: "Calendar", icon: <Calendar aria-hidden />, value: calendarLabel } : null,
  ].filter((row): row is NonNullable<typeof row> => row !== null);
  return <section className={styles.info} aria-label="Meeting details">
    <dl>
      {rows.map(row => <div key={row.key} className={styles.row}>
        <span className={styles.icon}>{row.icon}</span>
        <div><dt>{row.label}</dt><dd>{row.value}</dd></div>
      </div>)}
    </dl>
    {agenda ? <details className={styles.agenda}><summary>Agenda</summary><p>{agenda}</p></details> : null}
  </section>;
}
