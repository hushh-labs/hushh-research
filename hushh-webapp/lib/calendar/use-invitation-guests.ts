"use client";

import { useEffect, useRef, useState } from "react";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { civilDate, intervalOf } from "./calendar-invitation-model";
import { readPrivateEventDetail } from "./calendar-schedule-reads";

type Attendees = NonNullable<CalendarInvitation["attendees"]>;

/** "ankit.singh@…" as "Ankit Singh": the name the invitation list already shows for a guest who set none. */
function nameOf(email: string): string {
  const local = email.split("@")[0]!.split("+")[0]!;
  return (local.match(/\p{L}+/gu) ?? []).map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(" ");
}

/**
 * A private agent's invitation list names the guests without their addresses, so only the organizer can be matched
 * to a photo. When one invitation is opened, its own guests are read from the same agent (the Calendar access it
 * already has, nothing sent to the hub) and the photos are matched on this device. Until that answers, or if it
 * cannot, the invitation stays exactly as the list gave it.
 */
export function useInvitationGuests<T extends CalendarInvitation>({ event, enabled, zone, accountId, getIdToken }: {
  event: T | null; enabled: boolean; zone: string; accountId: string; getIdToken: () => Promise<string>;
}): T | null {
  const tokens = useRef(getIdToken);
  useEffect(() => { tokens.current = getIdToken; }, [getIdToken]);
  const [known, setKnown] = useState<{ key: string; attendees: Attendees } | null>(null);
  const id = enabled ? event?.id ?? "" : "";
  const start = event ? intervalOf(event.start, event.end)?.start ?? null : null;
  const date = event?.start?.date ?? (start === null ? "" : civilDate(start, zone));
  const lacking = Boolean(event?.attendees?.some(guest => !guest.email));
  const key = id && date && lacking ? `${accountId}|${id}|${date}` : "";

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const { detail } = await readPrivateEventDetail({ firebaseIdToken: await tokens.current(), id, date, timeZone: zone, accountId, signal: controller.signal });
        if (controller.signal.aborted || detail.attendees_omitted) return;
        setKnown({ key, attendees: detail.attendees
          .filter(guest => guest.email && !guest.email.toLowerCase().endsWith("@resource.calendar.google.com"))
          .map(guest => ({ ...guest, display_name: guest.self ? "You" : guest.display_name || nameOf(guest.email!) })) });
      } catch { /* Names and initials from the list stay; only photos are missing. */ }
    })();
    return () => controller.abort();
  }, [key, id, date, zone, accountId]);

  return event && key && known?.key === key && known.attendees.length ? { ...event, attendees: known.attendees } : event;
}
