"use client";

import { useEffect, useRef, useState } from "react";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import type { PrepSource } from "@/lib/calendar/calendar-schedule-brief";
import { readScheduleRange } from "@/lib/calendar/calendar-schedule-reads";
import { eventInterval, isBusyMeeting, meetingPhase, occurrenceKey, seriesKey, shiftDate } from "@/lib/calendar/calendar-schedule-model";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarBoardRange, CalendarEventSummary } from "@/lib/services/google-calendar-service";

const HISTORY_DAYS = 14;
const MAX_PREP = 2;
const PREP_RANGE_CACHE_PREFIX = "calendar_prep_range_";
const PREP_RANGE_TTL_MS = 60_000;
type PrepRangeFlight = {
  promise: Promise<CalendarBoardRange>;
  controller: AbortController;
  subscribers: number;
};
const prepRangeFlights = new Map<string, PrepRangeFlight>();

export function resetPrepRangeFlightsForTest(): void {
  for (const flight of prepRangeFlights.values()) flight.controller.abort();
  prepRangeFlights.clear();
}

/** The next upcoming meetings of recurring series: the only kind that has an earlier occurrence to prepare from. */
export function prepCandidates(events: CalendarEventSummary[], now: number): CalendarEventSummary[] {
  return events.filter(event => isBusyMeeting(event) && seriesKey(event) && ["scheduled", "soon"].includes(meetingPhase(event, now))).slice(0, MAX_PREP);
}

/**
 * The most recent earlier occurrence of each candidate's exact series, from one bounded calendar
 * read. Whether that occurrence has notes the owner can read is not decided here: the server reads
 * them, and One only ever hears of notes that were really read.
 */
export function usePrepSources(params: Parameters<typeof usePrepSourcesState>[0]): PrepSource[] {
  return usePrepSourcesState(params).sources;
}

/** The earlier-occurrence sources, and whether the read for them has answered (so One is not asked half way). */
export function usePrepSourcesState({ enabled, date, zone, candidates, getIdToken }: {
  enabled: boolean; date: string; zone: string; candidates: CalendarEventSummary[]; getIdToken: () => Promise<string>;
}): { sources: PrepSource[]; settled: boolean } {
  const key = enabled && candidates.length ? `${date}:${zone}:${candidates.map(occurrenceKey).join("|")}` : "";
  const [found, setFound] = useState<{ key: string; sources: PrepSource[] }>({ key: "", sources: [] });
  const token = useRef(getIdToken);
  useEffect(() => { token.current = getIdToken; });
  const held = useRef(candidates);
  useEffect(() => { held.current = candidates; });
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    let joinedFlight: PrepRangeFlight | null = null;
    const leaveFlight = () => {
      if (!joinedFlight) return;
      const flight = joinedFlight;
      joinedFlight = null;
      flight.subscribers = Math.max(0, flight.subscribers - 1);
      if (flight.subscribers === 0) flight.controller.abort();
    };
    void (async () => {
      try {
        const firebaseIdToken = await token.current();
        if (!isCurrent()) return;
        const first = held.current[0]!;
        const accountId = first.account_id || "default";
        const ownerScope = owner ? `${owner.userId}:${owner.generation}` : "anon";
        const cacheKey = `${PREP_RANGE_CACHE_PREFIX}${ownerScope}:${accountId}:${date}:${zone}`;
        const cached = CacheService.getInstance().peek<CalendarBoardRange>(cacheKey);
        let range: CalendarBoardRange;
        if (cached?.isFresh) {
          range = cached.data;
        } else {
          let flight = prepRangeFlights.get(cacheKey);
          if (!flight || flight.controller.signal.aborted) {
            const sharedController = new AbortController();
            const isSharedCurrent = () => !sharedController.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
            const nextFlight: PrepRangeFlight = {
              controller: sharedController,
              subscribers: 0,
              promise: Promise.resolve({} as CalendarBoardRange),
            };
            nextFlight.promise = readScheduleRange({
              firebaseIdToken, startDate: shiftDate(date, -HISTORY_DAYS), endDate: date, timeZone: zone,
              accounts: [{ account_id: accountId, google_email: first.account_email ?? null, connected: true }],
              signal: sharedController.signal, isEffectCurrent: isSharedCurrent,
            }).then(result => {
              if (result.complete) CacheService.getInstance().set(cacheKey, result, PREP_RANGE_TTL_MS);
              return result;
            }).finally(() => {
              if (prepRangeFlights.get(cacheKey) === nextFlight) prepRangeFlights.delete(cacheKey);
            });
            prepRangeFlights.set(cacheKey, nextFlight);
            flight = nextFlight;
          }
          flight.subscribers += 1;
          joinedFlight = flight;
          range = await flight.promise;
        }
        const past = range.accounts.flatMap(account => account.events);
        const sources = held.current.flatMap(meeting => {
          const start = eventInterval(meeting)!.start, series = seriesKey(meeting);
          const earlier = past.filter(item => seriesKey(item) === series && item.account_id === meeting.account_id && isBusyMeeting(item) && (eventInterval(item)?.end ?? Infinity) <= start)
            .sort((a, b) => eventInterval(b)!.start - eventInterval(a)!.start)[0];
          return earlier ? [{ meeting, earlier, sourceDate: bookingLocalFields(new Date(eventInterval(earlier)!.start).toISOString(), zone).date }] : [];
        });
        if (isCurrent()) setFound({ key, sources });
      } catch { if (isCurrent()) setFound({ key, sources: [] }); }
      finally { leaveFlight(); }
    })();
    return () => {
      controller.abort();
      leaveFlight();
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return found.key === key ? { sources: found.sources, settled: true } : { sources: NO_SOURCES, settled: !key };
}

const NO_SOURCES: PrepSource[] = [];
