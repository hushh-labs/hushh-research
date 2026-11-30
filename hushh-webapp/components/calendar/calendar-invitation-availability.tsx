"use client";

import type { CalendarInvitationAvailability } from "@/lib/services/google-calendar-service";
import { timeRangeLabel } from "./calendar-schedule-presentation";
import styles from "./calendar-invitations.module.css";

/** What the accept review checked: every connected account, never an assumed-free calendar. */
export function CalendarInvitationAvailabilityNotice({ availability, zone }: { availability: CalendarInvitationAvailability; zone: string }) {
  const next = availability.state === "busy" ? availability.suggested_openings[0] : undefined;
  return <div className={styles.muted} data-availability-state={availability.state}>
    {availability.state === "unknown" ? <p role="alert">We could not confirm you are free. Some calendars could not be checked, so check them before accepting.</p> : null}
    {availability.state === "free" ? <p>No conflicts on {availability.accounts.length === 1 ? "this Google account" : `your ${availability.accounts.length} Google accounts`}. The organizer&apos;s availability is not checked.</p> : null}
    {next ? <p>Next time free on all your accounts: {new Date(next.start_at).toLocaleDateString(undefined, { timeZone: zone, dateStyle: "medium" })} · {timeRangeLabel(next.start_at, next.end_at, zone)}</p> : null}
    {availability.accounts.length ? <details>
      <summary>Calendars checked</summary>
      <ul>{availability.accounts.map(account => <li key={account.account_id}>
        <strong>{account.account_email || "Other Google accounts"}</strong>
        {account.calendars.length ? <span>: {account.calendars.map(calendar => calendar.name || calendar.id).join(", ")}</span> : null}
        {account.status !== "checked" ? <span role="note"> · Not fully checked{account.unchecked_calendars.length ? `: ${account.unchecked_calendars.map(calendar => calendar.name || calendar.id).join(", ")}` : account.status === "unavailable" ? ": account unavailable" : ""}</span> : null}
      </li>)}</ul>
    </details> : null}
  </div>;
}
