"use client";

import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Copy, ExternalLink, MapPin, MoreVertical, Pencil, Users, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { MAX_REASON } from "@/lib/calendar/calendar-invitation-replies";
import {
  compactRange, friendlyName, intervalOf, organizerName,
  type InvitationClash, type InvitationOpening,
} from "@/lib/calendar/calendar-invitation-model";
import { seriesSummary } from "@/lib/calendar/invitation-series";
import type { Scope } from "@/lib/calendar/invitation-review";
import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import { CalendarGuestAvatar } from "./calendar-guest-avatar";
import { CalendarJoinLink } from "./calendar-join-link";
import { MeetingHeaderIllustration } from "./calendar-meeting-inspector";
import { MeetingBinIcon, MeetingCalendarIcon, MeetingCopyIcon, MeetingVideoIcon } from "./calendar-meeting-icons";
import { SeriesScope } from "./calendar-series-scope";
import presentationStyles from "./calendar-presentation.module.css";
import meeting from "./calendar-meeting-dialog.module.css";
import styles from "./calendar-invitation-detail-dialog.module.css";

const QUICK_REASONS = ["Another commitment", "Travelling"] as const;
const DEFAULT_DECLINE_REASON = "I'm unavailable at that time";

const ANSWERS = [
  { value: "accepted", label: "Yes" },
  { value: "declined", label: "No" },
  { value: "tentative", label: "Maybe" },
] as const;

function accountKindLabel(email?: string | null): string {
  if (!email) return "Calendar";
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  if (domain === "gmail.com" || domain === "googlemail.com") return "Gmail";
  return "Work";
}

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

function ModalShell({
  open,
  title,
  maxWidth = "sm:max-w-[460px]",
  busy,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  maxWidth?: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog modal open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        srDescription={title}
        className={`${maxWidth} max-h-[min(86dvh,760px)] gap-0 overflow-hidden rounded-[24px] p-0 shadow-2xl ${connectTypography.surface}`}
        data-one-type-scale="16-14-12"
        data-connect-type-scale="page"
        onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
        onInteractOutside={event => { if (busy) event.preventDefault(); }}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The invitation window: the Schedule's meeting window, for an invitation that still needs a reply.
 * Same header, rows and reply control; the answer itself goes through the Invitations flows, which
 * check clashes, draft the email and hold an offered time.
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
  const [briefOpen, setBriefOpen] = useState(false);
  const [guestsOpen, setGuestsOpen] = useState(false);
  const span = intervalOf(event.start, event.end);
  const title = event.title?.trim() || "Untitled invitation";
  const when = event.next_time || (span ? fullDateTimeLine(span.start, span.end, zone) : "All day");
  const allDay = Boolean(event.start?.date);
  const orgName = organizerName(event.organizer);
  const conferenceUrl = event.response_status === "accepted" ? event.conference_url || null : null;
  const htmlLink = safeMeetingUrl(event.html_link);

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
  const answer = (value: (typeof ANSWERS)[number]["value"]) => {
    if (value === "accepted") onAccept();
    else if (value === "declined") onDeclineNo();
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
          <div className={meeting.headerBanner}>
            <MeetingHeaderIllustration />
            <div className={meeting.headerActions}>
              {onOfferTime ? (
                <button type="button" className={meeting.circleBtn} aria-label={allDay ? "Offer another day" : "Edit invitation time"} disabled={busy} onClick={onOfferTime}>
                  <Pencil aria-hidden size={15} strokeWidth={1.9} />
                </button>
              ) : null}
              {event.can_respond ? (
                <button type="button" className={meeting.circleBtn} aria-label="Decline invitation" disabled={busy} onClick={onDeclineNo}>
                  <MeetingBinIcon />
                </button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={meeting.circleBtn} aria-label="More options" disabled={busy}>
                    <MoreVertical aria-hidden size={15} strokeWidth={1.9} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" data-one-type-scale="16-14-12">
                  <DropdownMenuItem onSelect={() => void copy([title, when, conferenceUrl ? `Link: ${conferenceUrl}` : ""].filter(Boolean).join("\n"), "Meeting details copied.")}>
                    <Copy aria-hidden size={14} className="mr-2" />Copy meeting details
                  </DropdownMenuItem>
                  {htmlLink ? (
                    <DropdownMenuItem onSelect={() => window.open(htmlLink, "_blank", "noopener,noreferrer")}>
                      <ExternalLink aria-hidden size={14} className="mr-2" />Open in Google Calendar
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
              <button type="button" className={meeting.circleBtn} aria-label="Close" disabled={busy} onClick={onClose}>
                <X aria-hidden size={15} strokeWidth={2} />
              </button>
            </div>
          </div>

          <div className={meeting.body}>
            <div className={meeting.row}>
              <span className={meeting.rowIcon} aria-hidden="true"><span className={meeting.colorSquare} /></span>
              <div className={meeting.titleBlock}>
                <DialogTitle className={meeting.title}>{title}</DialogTitle>
                <p className={meeting.subtitle}>{when}</p>
                {event.recurring_event_id || event.series_available ? <p className={meeting.subtitle}>{seriesSummary(event)}</p> : null}
              </div>
            </div>

            {event.can_respond ? (
              <section className={styles.reply} aria-label="Your reply">
                <div className={styles.replyRow}>
                  <span>Going?</span>
                  <div className={styles.segments} role="radiogroup" aria-label="Going?">
                    {ANSWERS.map(option => (
                      <button key={option.value} type="button" role="radio" aria-checked={event.response_status === option.value}
                        disabled={busy || (option.value === "tentative" && !onMaybe)} onClick={() => answer(option.value)}>
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            ) : null}

            {event.conflict_summary ? <p>{event.conflict_summary}</p> : clashes.length ? (
              <p className={styles.clashNote}>
                Overlaps {clashes.map(clash => clash.title).join(", ")}.{offerRange && onOfferTime ? ` ${offerRange} could work instead.` : ""}
              </p>
            ) : null}

            {conferenceUrl ? (
              <div className={styles.meetRow}>
                <span className={`${meeting.rowIcon} ${meeting.meetIcon}`} aria-hidden="true"><MeetingVideoIcon /></span>
                <div className={meeting.meetBlock}>
                  <CalendarJoinLink url={conferenceUrl} accountEmail={accountEmail} label="Join with Google Meet" className={meeting.joinBtn}>
                    Join with Google Meet
                  </CalendarJoinLink>
                  <p className={meeting.muted}>{conferenceUrl.replace(/^https:\/\//, "")}</p>
                </div>
                <button type="button" className={styles.copyBtn} aria-label="Copy meeting link" onClick={() => void copy(conferenceUrl, "Link copied.")}>
                  <MeetingCopyIcon />
                </button>
              </div>
            ) : null}

            {event.location ? (
              <div className={meeting.row}>
                <span className={meeting.rowIcon} aria-hidden="true"><MapPin size={17} strokeWidth={1.75} /></span>
                <span className={meeting.rowLabel}>{event.location}</span>
              </div>
            ) : null}

            {/* Guests stay folded until asked for, as in the Schedule's meeting window. */}
            {guests.length ? (
              <div className={meeting.row}>
                <span className={meeting.rowIcon} aria-hidden="true"><Users size={17} strokeWidth={1.75} /></span>
                <div>
                  <button type="button" className={meeting.guestsToggle} aria-expanded={guestsOpen} onClick={() => setGuestsOpen(open => !open)}>
                    <span>{guests.length} {guests.length === 1 ? "guest" : "guests"}</span>
                    {guestsOpen ? <ChevronUp aria-hidden size={16} /> : <ChevronDown aria-hidden size={16} />}
                  </button>
                  {guestsOpen ? <ul className={meeting.guestList}>
                    {guests.map(guest => (
                      <li key={guest.key} className={meeting.guestRow}>
                        <CalendarGuestAvatar className={meeting.guestAvatar} name={guest.name} email={guest.email} photoUrl={guest.email && photoFor ? photoFor(guest.email) : null} />
                        <span className={meeting.guestCopy}>
                          <span className={meeting.guestName}>{guest.name}</span>
                          {guest.isOrganizer ? <span className={meeting.guestRole}>Organizer</span> : null}
                        </span>
                      </li>
                    ))}
                  </ul> : null}
                </div>
              </div>
            ) : null}

            <div className={meeting.row}>
              <span className={meeting.rowIcon} aria-hidden="true"><MeetingCalendarIcon /></span>
              <div className={meeting.titleBlock}>
                <span className={meeting.rowLabel}>{orgName}</span>
                <p className={meeting.muted}>Organizer&apos;s calendar · {calendarAccountKind(accountEmail)}{accountEmail ? ` · ${accountEmail}` : ""}</p>
              </div>
            </div>

            <div className={meeting.actionPills}>
              {onOfferTime ? (
                <button type="button" className={meeting.pillPrimary} disabled={busy} onClick={onOfferTime}>{allDay ? "Offer another day" : "Offer another time"}</button>
              ) : null}
              <button type="button" className={meeting.pillSoft} aria-expanded={briefOpen} onClick={() => setBriefOpen(open => !open)}>Prep brief</button>
            </div>

            {briefOpen ? (
              <section className={meeting.briefCard} aria-label="Invitation prep brief">
                <strong>{title}</strong>
                <p>{when}</p>
                {guests.length ? <p>Attendees: {guests.map(guest => guest.name).join(", ")}</p> : null}
                <p>{event.description?.trim() ? `Agenda: ${event.description.trim().slice(0, 280)}` : "No agenda notes on this invite yet."}</p>
              </section>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Decline an invitation. One tap answers on Calendar; the reason is optional and an email is a
 * separate choice. A repeating invitation asks whether every date or only the next one is meant,
 * and an email answers a single date only.
 */
export function DeclineInvitationDialog({
  event,
  organizer,
  accountEmail,
  initial,
  series,
  started = false,
  busy,
  notice,
  onDecline,
  onDraftEmail,
  onClose,
}: {
  event: CalendarInvitation;
  organizer: string;
  accountEmail?: string | null;
  initial?: string;
  /** Every date of this repeating invitation can be answered at once. */
  series: boolean;
  /** The next date has already begun, so only the whole series is left to answer. */
  started?: boolean;
  busy: boolean;
  notice: string | null;
  onDecline: (reason: string, scope: Scope) => void;
  onDraftEmail: (reason: string) => void;
  onClose: () => void;
}) {
  const inputId = useId();
  const [reason, setReason] = useState(initial?.trim() ?? "");
  // Coming back from the email means the owner had chosen the single date.
  const [scope, setScope] = useState<Scope>(series && !initial?.trim() ? "series" : "instance");
  const trimmed = reason.trim();
  const acctLabel = accountKindLabel(accountEmail);

  const submit = (submitted: FormEvent) => {
    submitted.preventDefault();
    if (!busy) onDecline(trimmed, scope);
  };

  return (
    <ModalShell open title="Decline invitation" maxWidth="sm:max-w-[440px]" busy={busy} onClose={onClose}>
      <form className={styles.declineShell} onSubmit={submit} data-calendar-decline-dialog>
        <header className={styles.declineHeader}>
          <DialogTitle className={styles.declineTitle}>Decline invitation</DialogTitle>
          <button
            type="button"
            className={styles.declineClose}
            aria-label="Close decline invitation"
            disabled={busy}
            onClick={onClose}
          >
            <X aria-hidden size={20} strokeWidth={1.85} />
          </button>
        </header>

        <div className={styles.declineMetaRow}>
          <p className={styles.declineEventTitle}>{event.title?.trim() || "Untitled invitation"}</p>
          <span className={styles.declineAccount}>{acctLabel}</span>
        </div>

        {series ? <SeriesScope event={event} scope={scope} started={started} busy={busy} onScope={setScope} /> : null}

        <div className={styles.reasonCard}>
          <label htmlFor={inputId} className={styles.reasonLabel}>
            One-line reason for {organizer} (optional)
          </label>
          <input
            id={inputId}
            name="reason"
            className={styles.reasonInput}
            maxLength={Math.min(240, MAX_REASON)}
            autoComplete="off"
            value={reason}
            onChange={change => setReason(change.target.value)}
          />
        </div>

        <div className={styles.quickPills} role="group" aria-label="Quick decline reasons">
          {QUICK_REASONS.map(option => (
            <button
              key={option}
              type="button"
              className={styles.quickPill}
              data-active={trimmed === option || undefined}
              aria-pressed={trimmed === option}
              disabled={busy}
              onClick={() => setReason(trimmed === option ? "" : option)}
            >
              {option}
            </button>
          ))}
        </div>

        {notice ? <p className={styles.notice} role="alert">{notice}</p> : null}

        <button type="submit" className={styles.draftBtn} disabled={busy}>
          {busy ? "Declining…" : scope === "series" ? "Decline whole series" : "Decline"}
        </button>
        {scope === "instance" ? (
          <button type="button" className={styles.quickPill} disabled={busy} onClick={() => onDraftEmail(trimmed || DEFAULT_DECLINE_REASON)}>
            Draft email
          </button>
        ) : null}
      </form>
    </ModalShell>
  );
}
