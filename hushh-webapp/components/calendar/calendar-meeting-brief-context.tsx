"use client";

import { useEffect, useRef, useState } from "react";
import { readMeetingMail, type MeetingMail } from "@/lib/calendar/calendar-meeting-mail";
import { eventInterval, occurrenceKey } from "@/lib/calendar/calendar-schedule-model";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { CalendarMeetingFiles } from "./calendar-meeting-files";
import { calendarDate } from "./calendar-schedule-presentation";
import { useMeetingNotes } from "./use-meeting-notes";

/** Mounted only after the owner opens a brief. Optional sources settle independently. */
export function CalendarMeetingBriefContext({
  userId, account, event, source, zone, getIdToken, getVaultOwnerToken,
}: {
  userId: string;
  account: { account_id: string; google_email: string | null };
  event: CalendarEventSummary;
  source?: CalendarEventSummary;
  zone: string;
  getIdToken: () => Promise<string>;
  getVaultOwnerToken?: () => string | null;
}) {
  const [mail, setMail] = useState<MeetingMail[]>([]);
  const email = account.google_email || "";
  const organizer = event.organizer?.email;
  const token = useRef(getVaultOwnerToken);
  useEffect(() => { token.current = getVaultOwnerToken; });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readMeetingMail({ userId, accountEmail: email, title: event.title, organizer, signal,
      getVaultOwnerToken: () => token.current?.() ?? null })
      .then(items => { if (!signal.aborted) setMail(items); })
      .catch(() => { /* An unavailable mailbox leaves the Calendar brief intact. */ });
    return () => controller.abort();
  }, [userId, email, event.title, organizer]);

  const [ready, setReady] = useState("");
  const current = source ?? event;
  const start = eventInterval(current)?.start;
  const date = start === undefined ? "" : calendarDate(start, zone);
  const key = occurrenceKey(current);
  const notes = useMeetingNotes({
    enabled: Boolean(source && date && key === ready),
    userId, accountId: account.account_id, current: { event: current, date, timeZone: zone },
    earlier: [], known: [], getIdToken,
  });
  return <>
    {source && date ? <>
      {key !== occurrenceKey(event) ? <p>Previous meeting · {date}</p> : null}
      <CalendarMeetingFiles key={key} kind="brief" userId={userId} account={account} event={source}
        date={date} zone={zone} getIdToken={getIdToken} getVaultOwnerToken={getVaultOwnerToken}
        onFiles={files => setReady(files.notes === "available" ? key : "")} />
      {notes.workspace?.original?.text ? <p>Notes · {notes.workspace.original.text.slice(0, 400)}</p> : null}
    </> : null}
    {mail.length ? <div><strong>Related mail</strong>
      {mail.map((item, index) => <p key={index}>{item.subject} · {item.sender}</p>)}
    </div> : null}
  </>;
}
