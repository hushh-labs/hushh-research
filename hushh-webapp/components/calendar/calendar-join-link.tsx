"use client";

import { Button } from "@/components/ui/button";
import { MeetingVideoIcon } from "./calendar-meeting-icons";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";

/** Build the direct Meet URL routed through the event's Calendar account without confirmation. */
export function calendarJoinHref(url: string | null | undefined, accountEmail?: string | null): string | null {
  const safe = safeMeetingUrl(url);
  if (!safe) return null;
  const meeting = new URL(safe);
  const email = accountEmail?.trim() || "";
  if (meeting.origin === "https://meet.google.com" && email) {
    meeting.searchParams.set("authuser", email);
    // Meet alone can fall back to the default session when this account is absent.
    // Google's account handoff skips its chooser when the hinted session exists.
    const account = new URL("https://accounts.google.com/AccountChooser");
    account.searchParams.set("Email", email);
    account.searchParams.set("continue", meeting.href);
    return account.href;
  }
  return safe;
}

/** Let Google reuse the calendar account's session or handle sign-in itself. */
export function CalendarJoinLink({ url, accountEmail, label = "Join meeting", declined, sameTab }: {
  url: string | null | undefined;
  accountEmail?: string | null;
  label?: string;
  declined?: boolean;
  sameTab?: boolean;
}) {
  const href = calendarJoinHref(url, accountEmail);
  if (!href) return null;
  return (
    <Button asChild size="standard" className="[@media(pointer:coarse)]:min-h-11" variant={declined ? "outline" : "default"}>
      <a href={href} target={sameTab ? undefined : "_blank"} rel="noopener noreferrer" aria-label={label} title={label}>
        <MeetingVideoIcon />
        <span>Join</span>
      </a>
    </Button>
  );
}
