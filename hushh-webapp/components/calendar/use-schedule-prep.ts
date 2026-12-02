"use client";

import { useEffect, useRef, useState } from "react";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import type { SchedulePrep } from "@/lib/calendar/calendar-schedule-brief";
import { readScheduleRange } from "@/lib/calendar/calendar-schedule-reads";
import { eventInterval, isBusyMeeting, meetingPhase, occurrenceKey, seriesKey, shiftDate } from "@/lib/calendar/calendar-schedule-model";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { meetingFor, readLibrary } from "./calendar-meeting-files";

const HISTORY_DAYS = 14;

/** The next upcoming meeting of a recurring series: the only kind that has an earlier occurrence to prepare from. */
export function prepCandidate(events: CalendarEventSummary[], now: number): CalendarEventSummary | null {
  return events.find(event => isBusyMeeting(event) && seriesKey(event) && ["scheduled", "soon"].includes(meetingPhase(event, now))) ?? null;
}

/**
 * Meeting prep from the person's own earlier notes. The suggestion exists only when the most recent
 * earlier occurrence of this exact series has notes the person's Google account can read, and it
 * names that occurrence. Nothing about the earlier discussion is written here: One reads the
 * exact notes when asked, with their source.
 */
export function useSchedulePrep({ userId, event, zone, enabled, getIdToken }: {
  userId: string; event: CalendarEventSummary | null; zone: string; enabled: boolean; getIdToken: () => Promise<string>;
}): SchedulePrep | null {
  const key = event && enabled ? `${userId}:${occurrenceKey(event)}:${zone}` : "";
  const [found, setFound] = useState<{ key: string; prep: SchedulePrep | null }>({ key: "", prep: null });
  const token = useRef(getIdToken); token.current = getIdToken;
  useEffect(() => {
    if (!key || !event) return;
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const series = seriesKey(event), start = eventInterval(event)!.start;
    const day = bookingLocalFields(new Date(start).toISOString(), zone).date;
    void (async () => {
      try {
        const firebaseIdToken = await token.current();
        if (!isCurrent()) return;
        const range = await readScheduleRange({ firebaseIdToken, startDate: shiftDate(day, -HISTORY_DAYS), endDate: day, timeZone: zone, accountId: event.account_id, accountEmail: event.account_email, signal: controller.signal, isEffectCurrent: isCurrent });
        const earlier = range.accounts.flatMap(account => account.events)
          .filter(item => seriesKey(item) === series && item.account_id === event.account_id && (eventInterval(item)?.end ?? Infinity) <= start && isBusyMeeting(item))
          .sort((a, b) => eventInterval(b)!.start - eventInterval(a)!.start)[0];
        if (!earlier || !isCurrent()) { if (isCurrent()) setFound({ key, prep: null }); return; }
        const earlierDate = bookingLocalFields(new Date(eventInterval(earlier)!.start).toISOString(), zone).date;
        const library = await readLibrary(userId, earlier.account_id || "default", earlierDate, zone, () => token.current(), controller.signal);
        const notes = meetingFor(library, earlier)?.artifact_kinds.includes("notes");
        if (!isCurrent()) return;
        const label = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${earlierDate}T12:00:00Z`));
        setFound({ key, prep: notes ? { eventKey: occurrenceKey(event), eventTitle: event.title, startAt: start, sourceDate: earlierDate, sourceLabel: label, summary: `Your notes from ${label} are ready to prepare from.` } : null });
      } catch { if (isCurrent()) setFound({ key, prep: null }); }
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return found.key === key ? found.prep : null;
}
