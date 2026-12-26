"use client";

import { useEffect, useMemo, useState } from "react";
import { useFocusBlockState } from "@/components/calendar/use-schedule-brief";
import { useAuth } from "@/hooks/use-auth";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { shiftDate } from "@/lib/calendar/calendar-schedule-model";
import { endedFocusSteps } from "@/lib/goals/ended-focus-steps";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const DAY_MS = 86_400_000;

/** Reads the calendar only when a step's booked time ended within the last day. */
export function useEndedFocusSteps(steps: readonly TodoItem[], enabled: boolean): ReadonlySet<string> {
  const { user, userId } = useAuth();
  const [revision, setRevision] = useState(0);
  const now = Date.now();
  // A goal may stay open across either boundary. Wake once at the next change, never poll.
  let next = Infinity;
  const recent = enabled && user ? steps.filter(step => {
    if (step.status !== "pending" || !step.focusBlock) return false;
    const end = Date.parse(step.focusBlock.end);
    if (!Number.isFinite(end) || end + DAY_MS <= now) return false;
    next = Math.min(next, end > now ? end : end + DAY_MS);
    return end <= now;
  }) : [];
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setRevision(value => value + 1),
      Math.min(Math.max(next - Date.now(), 0), 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [next, revision]);

  const watching = recent.length > 0;
  useEffect(() => {
    if (!watching || !userId) return;
    return CacheService.getInstance().subscribe(event => {
      if (event.type === "set" && event.key === calendarRefreshKey(userId)) setRevision(value => value + 1);
    });
  }, [watching, userId]);

  const zone = calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  // Two days back covers a booking that crossed midnight and ended yesterday.
  const { events } = useFocusBlockState({
    enabled: watching, tasks: recent, revision, zone,
    today: shiftDate(bookingLocalFields(new Date(now).toISOString(), zone).date, -2),
    getIdToken: async () => {
      if (!user) throw new Error("Sign in to read your calendar.");
      return user.getIdToken();
    },
  });
  return useMemo(() => endedFocusSteps(steps, events, Date.now()), [steps, events]);
}
