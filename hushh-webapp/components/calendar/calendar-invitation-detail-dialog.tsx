"use client";

import { canReplyToInvitation } from "@/lib/calendar/calendar-event-status";
import { useMemo } from "react";
import { Copy, MapPin, MoreHorizontal, Pencil, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import {
  allDayInvitationLabel, compactRange, friendlyName, intervalOf,
  type InvitationClash, type InvitationOpening,
} from "@/lib/calendar/calendar-invitation-model";

import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import { calendarDate, meetingProvider } from "./calendar-schedule-presentation";
import { MeetingBinIcon } from "./calendar-meeting-icons";
import {
  MeetingCalendar, MeetingCall, MeetingGuests, MeetingHeader, MeetingReplyRow,
} from "./calendar-meeting-parts";
import presentationStyles from "./calendar-presentation.module.css";
import meeting from "./calendar-meeting-dialog.module.css";
import styles from "./calendar-invitation-detail-dialog.module.css";

const ANSWERS = [
  { value: "accepted", label: "Yes" },
  { value: "declined", label: "No" },
  { value: "tentative", label: "Maybe" },
] as const;

function upperMeridiem(text: string): string {
  return text.replace(/\b(am|pm)\b/gi, match => match.toUpperCase());
}

function fullDateTimeLine(startMs: number, endMs: number, zone: string): string {
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(startMs);
  const range = upperMeridiem(compactRange({ start: startMs, end: endMs }, zone));
  const tzPart = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" })
    .formatToParts(startMs)
    .find(part => part.type === "timeZoneName")?.value ?? "";
  return `${day} · ${range}${tzPart ? ` ${tzPart}` : ""}`;
}

/**
 * The invitation window: the Schedule's meeting window, for an invitation that still needs a reply.
 * Same header, rows and reply control; the answer itself goes through the Invitations flows, which
 * check clashes and draft the email to the organizer.
 */
export function InvitationDetailDialog({
  event,
  zone,
  accountEmail,
  clashes,
  suggestedOpening,
  busy,
  photoFor,
  onAccept,
  onDeclineNo,
  onMaybe,
  onOfferTime,
  onClose,
}: {
  event: CalendarInvitation;
  zone: string;
  accountEmail?: string | null;
  clashes: InvitationClash[];
  suggestedOpening?: InvitationOpening;
  busy: boolean;
  /** A profile photo this screen already has; anyone without one gets their initials on a colour of their own. */
  photoFor?: (email: string) => string | null;
  onAccept: () => void;
  onDeclineNo: () => void;
  onMaybe?: () => void;
  onOfferTime?: () => void;
  onClose: () => void;
}) {
  const span = intervalOf(event.start, event.end);
  const title = event.title?.trim() || "Untitled invitation";
  const when = allDayInvitationLabel(event) || event.next_time || (span ? fullDateTimeLine(span.start, span.end, zone) : "");
  const allDay = Boolean(event.start?.date);
  const conferenceUrl = event.response_status === "accepted" ? safeMeetingUrl(event.conference_url) : null;
  const provider = conferenceUrl ? meetingProvider(event) : null;


  const guests = useMemo(() => {
    const list: { key: string; name: string; email?: string; isOrganizer: boolean }[] = [];
    const seen = new Set<string>();
    const orgEmail = event.organizer?.email?.toLowerCase();
    if (event.organizer && (event.organizer.displayName || event.organizer.email)) {
      const k = orgEmail || "organizer";
      seen.add(k);
      list.push({
        key: k,
        name: friendlyName(event.organizer.email, event.organizer.displayName),
        email: event.organizer.email || undefined,
        isOrganizer: true,
      });
    }
    for (const attendee of event.attendees ?? []) {
      const em = attendee.email?.toLowerCase();
      const k = em || attendee.display_name || String(list.length);
      if (seen.has(k)) continue;
      seen.add(k);
      list.push({
        key: k,
        name: friendlyName(attendee.email, attendee.display_name),
        email: attendee.email || undefined,
        isOrganizer: Boolean(orgEmail && em === orgEmail),
      });
    }
    return list;
  }, [event.organizer, event.attendees]);

  const offerRange = suggestedOpening
    ? upperMeridiem(compactRange({ start: Date.parse(suggestedOpening.start_at), end: Date.parse(suggestedOpening.end_at) }, zone))
    : "";

  const copy = async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      morphyToast.success(done);
    } catch {
      morphyToast.error("Couldn't copy.");
    }
  };
  const canDecide = event.can_respond && canReplyToInvitation(event.response_status, "declined");
  // A tap here saves nothing: each answer opens its reply, where Send saves it and emails the organizer.
  const answer = (value: (typeof ANSWERS)[number]["value"]) => {
    if (busy || !event.can_respond || !canReplyToInvitation(event.response_status, value)) return;
    if (value === "declined") onDeclineNo();
    else if (value === "accepted") onAccept();
    else onMaybe?.();
  };

  return (
    <Dialog modal open onOpenChange={next => { if (!next && !busy) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        className={`${styles.window} ${presentationStyles.portal} ${connectTypography.surface}`}
        data-one-type-scale="16-14-12"
        data-connect-type-scale="page"
        onEscapeKeyDown={down => { if (busy) down.preventDefault(); }}
        onInteractOutside={outside => { if (busy) outside.preventDefault(); }}
      >
        <DialogDescription className="sr-only">Invitation details</DialogDescription>
        <div className={meeting.dialogRoot} data-calendar-invitation-detail>
          <MeetingHeader title={title} when={when} date={event.start?.date ?? (span ? calendarDate(span.start, zone) : undefined)}>
            {canDecide && onOfferTime ? (
              <button type="button" className={meeting.circleBtn} aria-label={allDay ? "Offer another day" : "Edit invitation time"} disabled={busy} onClick={onOfferTime}>
                <Pencil aria-hidden size={17} strokeWidth={1.9} />
              </button>
            ) : null}
            {canDecide ? (
              <button type="button" className={meeting.circleBtn} aria-label="Decline invitation" disabled={busy} onClick={onDeclineNo}>
                <MeetingBinIcon size={17} />
              </button>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className={meeting.circleBtn} aria-label="More options" disabled={busy}>
                  <MoreHorizontal aria-hidden size={20} weight="bold" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" data-one-type-scale="16-14-12">
                <DropdownMenuItem onSelect={() => void copy([title, when, conferenceUrl ? `Link: ${conferenceUrl}` : ""].filter(Boolean).join("\n"), "Meeting details copied.")}>
                  <Copy aria-hidden size={14} className="mr-2" />Copy meeting details
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <button type="button" className={meeting.circleBtn} aria-label="Close" disabled={busy} onClick={onClose}>
              <X aria-hidden size={17} strokeWidth={2} />
            </button>
          </MeetingHeader>

          <div className={meeting.body}>
            {event.can_respond ? (
              <section className={styles.reply} aria-label="Your reply">
                <MeetingReplyRow>
                  {ANSWERS.map(option => (
                    <button key={option.value} type="button" role="radio" aria-checked={event.response_status === option.value}
                      disabled={busy || !canReplyToInvitation(event.response_status, option.value) || (option.value === "tentative" && !onMaybe)} onClick={() => answer(option.value)}>
                      {option.label}
                    </button>
                  ))}
                </MeetingReplyRow>
              </section>
            ) : null}

            {event.conflicts?.length && event.conflict_summary ? <p>{event.conflict_summary}</p> : clashes.length ? (
              <p className={styles.clashNote}>
                Overlaps {clashes.map(clash => clash.title).join(", ")}.{offerRange && onOfferTime ? ` ${offerRange} could work instead.` : ""}
              </p>
            ) : null}

            {conferenceUrl ? (
              <MeetingCall url={conferenceUrl} accountEmail={accountEmail} provider={provider}
                onCopy={() => void copy(conferenceUrl, "Link copied.")} />
            ) : null}

            {event.location ? (
              <div className={meeting.row}>
                <span className={meeting.rowIcon} aria-hidden="true"><MapPin size={17} strokeWidth={1.75} /></span>
                <span className={meeting.rowLabel}>{event.location}</span>
              </div>
            ) : null}

            <MeetingGuests guests={guests} photoFor={photoFor} />
            <MeetingCalendar email={accountEmail} />

            {canDecide && onOfferTime ? (
              <div className={meeting.actionPills}>
                <button type="button" className={meeting.pillPrimary} disabled={busy} onClick={onOfferTime}>{allDay ? "Offer another day" : "Offer another time"}</button>
              </div>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
