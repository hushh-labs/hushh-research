"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CacheService } from "@/lib/services/cache-service";
import type { CalendarInvitationsResponse } from "@/lib/services/google-calendar-service";
import { scheduleRead } from "@/lib/services/google-calendar-transport";
import { calendarEventPeople, type CalendarHusshPeople } from "./calendar-hussh-people";
import { coalescedInsightsRead, insightsResourceKey, insightsSnapshot, storeInsightsSnapshot } from "./calendar-insights-resource";

type Visible = NonNullable<CalendarInvitationsResponse["people"]>;

/**
 * Hussh names and photos for one meeting's guests, matched on the address each person signs in
 * with today. A private agent's calendar stays in its agent: the server returns only the owner's
 * own connections and the match is made here. Otherwise the server matches the guests' addresses,
 * as it does for Invitations. No new Google permission is used. Anyone without a match, or before
 * the answer arrives, has no photo.
 */
export function useGuestPeople({ userId, guests, privateOwner, getIdToken }: {
  userId: string; guests: readonly string[]; privateOwner: boolean; getIdToken: () => Promise<string>;
}): CalendarHusshPeople {
  const emails = [...new Set(guests.map(email => email.trim().toLowerCase()))].sort().slice(0, 100);
  const key = emails.length ? insightsResourceKey(userId, ["guest-people", privateOwner ? "connections" : emails]) : "";
  // One string, so a new array holding the same guests does not ask again.
  const asked = emails.join("\n");
  const tokens = useRef(getIdToken);
  const [answer, setAnswer] = useState<{ key: string; visible: Visible | null }>({ key: "", visible: null });

  useEffect(() => { tokens.current = getIdToken; }, [getIdToken]);

  useEffect(() => {
    if (!key || CacheService.getInstance().peek(key)?.isFresh) return;
    const controller = new AbortController();
    void coalescedInsightsRead(key, controller.signal, async signal => {
      const result = await scheduleRead<{ people?: Visible }>(privateOwner ? "people/connections" : "people/lookup",
        privateOwner ? {} : { emails: asked.split("\n") }, { firebaseIdToken: await tokens.current(), signal });
      return result.people ?? {};
    }).then(visible => { storeInsightsSnapshot(key, visible); setAnswer({ key, visible }); }, () => undefined);
    return () => controller.abort();
  }, [asked, key, privateOwner]);

  const visible = answer.key === key ? answer.visible : key ? insightsSnapshot<Visible>(key) : null;
  return useMemo(() => calendarEventPeople(new Map(), visible ?? undefined, userId), [visible, userId]);
}
