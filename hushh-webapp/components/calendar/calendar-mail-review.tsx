"use client";

import Link from "next/link";
import { ROUTES } from "@/lib/navigation/routes";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { openCalendarChat } from "@/lib/calendar/calendar-chat-handoff";
import type { MailRequest } from "@/lib/calendar/calendar-mail-requests";
import { MeetingTimeFields } from "./calendar-followup-meeting-review";
import { Sheet } from "./calendar-invitation-sheets";

/** Only the owner's words go to the existing Drive search in One. No mail text becomes a command. */
export function FindDocuments({ busy }: { busy: boolean }) {
  const [query, setQuery] = useState("");
  return <div className="space-y-2">
    <label className="grid gap-1 text-[12px]">Find documents in Drive
      <Input type="search" value={query} maxLength={160} placeholder="File name or topic"
        onChange={event => setQuery(event.target.value)} />
    </label>
    <Button type="button" className="rounded-[9px]" size="compact" variant="outline" disabled={busy || !query.trim()}
      onClick={() => openCalendarChat("Search my connected Google Drive for " + JSON.stringify(query.trim()) +
        ". Show matching files for my review. Do not send, attach or share anything.")}>Search Drive with One</Button>
  </div>;
}

export function CalendarMailReview({ request, zone, busy, onClose, onReview }: {
  request: MailRequest; zone: string; busy: boolean; onClose: () => void;
  onReview: (start: string, end: string, timeZone: string) => void;
}) {
  const mail = usePrivateMailSession();
  return <Sheet title={request.meeting ? "Meeting from email" : "Mail follow-up"} onClose={onClose} busy={busy}>
    <div className="space-y-2 break-words">
      <h3 className="text-[14px] font-semibold">{request.action.title}</h3>
      <p className="text-[12px]">{[request.person, request.detail].filter(Boolean).join(" · ")}</p>
    </div>
    {request.meeting && <MeetingTimeFields zone={zone} busy={busy} onReview={onReview} />}
    {request.documents && !request.action.mail?.waiting && <FindDocuments busy={busy} />}
    {mail && !busy && <Link href={ROUTES.GMAIL} className="inline-flex min-h-11 items-center rounded-[9px] text-[14px] font-semibold text-primary"
      onClick={() => mail.choose(request.mailbox)}>Open in Mail</Link>}
  </Sheet>;
}
