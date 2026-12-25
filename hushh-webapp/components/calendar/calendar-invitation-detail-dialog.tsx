"use client";

import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Copy, ExternalLink, MapPin, MoreVertical, Pencil, Users, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PersonAvatar } from "@/components/app-ui/person-avatar";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { MAX_REASON } from "@/lib/calendar/calendar-invitation-replies";
import {
  compactRange, friendlyName, intervalOf, organizerName,
  type InvitationClash, type InvitationOpening,
} from "@/lib/calendar/calendar-invitation-model";
import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";
import { REMINDER_CHOICES, reminderChoice, setReminderChoice } from "@/lib/calendar/calendar-reminders";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import { CalendarJoinLink } from "./calendar-join-link";
import { MeetingHeaderIllustration } from "./calendar-meeting-inspector";
import { MeetingBellIcon, MeetingBinIcon, MeetingCalendarIcon, MeetingCopyIcon, MeetingVideoIcon } from "./calendar-meeting-icons";
import presentationStyles from "./calendar-presentation.module.css";
import meeting from "./calendar-meeting-dialog.module.css";
import reply from "./calendar-meeting-reply.module.css";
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
  userId,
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
  userId: string;
  event: CalendarInvitation;
  zone: string;
  accountEmail?: string | null;
  clashes: InvitationClash[];
  suggestedOpening?: InvitationOpening;
  busy: boolean;
  /** A profile photo this screen already has; anyone without one gets their generated cartoon. */
  photoFor?: (email: string) => string | null;
  onAccept: () => void;
  onDeclineNo: () => void;
  onMaybe?: () => void;
  onOfferTime?: () => void;
  onClose: () => void;
}) {
  const key = `invitation:${event.calendar_id}:${event.id}`;
  const [reminder, setReminder] = useState<string>(() => reminderChoice(key));
  const [briefOpen, setBriefOpen] = useState(false);
  const [guestsOpen, setGuestsOpen] = useState(false);
  const span = intervalOf(event.start, event.end);
  const title = event.title?.trim() || "Untitled invitation";
  const when = span ? fullDateTimeLine(span.start, span.end, zone) : "All day";
  const orgName = organizerName(event.organizer);
  const conferenceUrl = event.conference_url || null;
  const htmlLink = safeMeetingUrl(event.html_link);
  const reminderLabel = REMINDER_CHOICES.find(option => option.value === reminder)?.label ?? REMINDER_CHOICES[0].label;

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

  const chooseReminder = (value: string) => {
    setReminder(value);
    if (span) setReminderChoice(userId, { key, title, startAt: span.start, joinUrl: conferenceUrl, accountEmail: accountEmail || "" }, value);
  };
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
                <button type="button" className={meeting.circleBtn} aria-label="Edit invitation time" disabled={busy} onClick={onOfferTime}>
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
              <span className={`${meeting.rowIcon} ${meeting.titleIcon}`} aria-hidden="true"><MeetingCalendarIcon size={20} /></span>
              <div className={meeting.titleBlock}>
                <DialogTitle className={meeting.title}>{title}</DialogTitle>
                <p className={meeting.subtitle}>{when}</p>
              </div>
            </div>

            {event.can_respond ? (
              <section className={reply.reply} aria-label="Your reply">
                <div className={reply.row}>
                  <span>Going?</span>
                  <div className={reply.segments} role="radiogroup" aria-label="Going?">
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

            {clashes.length ? (
              <p className={styles.clashNote}>
                Overlaps {clashes.map(clash => clash.title).join(", ")}.{offerRange && onOfferTime ? ` ${offerRange} could work instead.` : ""}
              </p>
            ) : null}

            {conferenceUrl ? (
              <div className={meeting.meetRow}>
                <span className={`${meeting.rowIcon} ${meeting.meetIcon}`} aria-hidden="true"><MeetingVideoIcon /></span>
                <div className={meeting.meetBlock}>
                  <CalendarJoinLink url={conferenceUrl} accountEmail={accountEmail} label="Join with Google Meet" className={meeting.joinBtn}>
                    Join with Google Meet
                  </CalendarJoinLink>
                  <p className={meeting.muted}>{conferenceUrl.replace(/^https:\/\//, "")}</p>
                </div>
                <button type="button" className={meeting.copyBtn} aria-label="Copy meeting link" onClick={() => void copy(conferenceUrl, "Link copied.")}>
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

            {guests.length ? (
              <div className={meeting.row}>
                <span className={meeting.rowIcon} aria-hidden="true"><Users size={17} strokeWidth={1.75} /></span>
                <div>
                  <button type="button" className={meeting.guestsToggle} aria-expanded={guestsOpen} onClick={() => setGuestsOpen(open => !open)}>
                    <span>{guests.length} {guests.length === 1 ? "guest" : "guests"}</span>
                    {guestsOpen ? <ChevronUp aria-hidden size={16} /> : <ChevronDown aria-hidden size={16} />}
                  </button>
                  {guestsOpen ? (
                    <ul className={meeting.guestList}>
                      {guests.map(guest => (
                        <li key={guest.key} className={meeting.guestRow}>
                          <PersonAvatar fallback="initials" className={meeting.guestAvatar} name={guest.name} email={guest.email} photoUrl={guest.email && photoFor ? photoFor(guest.email) : null} />
                          <span className={meeting.guestCopy}>
                            <span className={meeting.guestName}>{guest.name}</span>
                            {guest.isOrganizer ? <span className={meeting.guestRole}>Organizer</span> : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </div>
            ) : null}

            {span ? (
              <div className={meeting.row}>
                <span className={meeting.rowIcon} aria-hidden="true"><MeetingBellIcon /></span>
                <div className={meeting.reminderRow}>
                  <span className={meeting.rowLabel}>Reminder</span>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button type="button" className={meeting.reminderTrigger} aria-label={`Reminder: ${reminderLabel}`}>
                        <span>{reminderLabel}</span>
                        <ChevronDown aria-hidden size={14} strokeWidth={2} />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" data-one-type-scale="16-14-12">
                      <DropdownMenuRadioGroup value={reminder} onValueChange={chooseReminder}>
                        {REMINDER_CHOICES.map(option => (
                          <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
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
                <button type="button" className={meeting.pillPrimary} disabled={busy} onClick={onOfferTime}>Offer another time</button>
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
 * Screenshot 7: Exact `Decline invitation` Dialog.
 * Triggered automatically when clicking `No` in Screenshot 6 or `Decline` on an invitation card.
 */
export function DeclineInvitationDialog({
  title,
  organizer,
  accountEmail,
  initial,
  busy,
  notice,
  onDraftEmail,
  onClose,
}: {
  title: string;
  organizer: string;
  accountEmail?: string | null;
  initial?: string;
  busy: boolean;
  notice: string | null;
  onDraftEmail: (reason: string) => void;
  onClose: () => void;
}) {
  const inputId = useId();
  const [reason, setReason] = useState(initial?.trim() || DEFAULT_DECLINE_REASON);
  const trimmed = reason.trim();
  const acctLabel = accountKindLabel(accountEmail);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (trimmed) onDraftEmail(trimmed);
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
          <p className={styles.declineEventTitle}>{title}</p>
          <span className={styles.declineAccount}>{acctLabel}</span>
        </div>

        <div className={styles.reasonCard}>
          <label htmlFor={inputId} className={styles.reasonLabel}>
            One-line reason for {organizer}
          </label>
          <input
            id={inputId}
            name="reason"
            className={styles.reasonInput}
            maxLength={Math.min(240, MAX_REASON)}
            required
            autoComplete="off"
            value={reason}
            onChange={event => setReason(event.target.value)}
          />
        </div>

        <div className={styles.quickPills} role="group" aria-label="Quick decline reasons">
          {QUICK_REASONS.map(option => (
            <button
              key={option}
              type="button"
              className={styles.quickPill}
              data-active={trimmed === option || undefined}
              disabled={busy}
              onClick={() => setReason(option)}
            >
              {option}
            </button>
          ))}
        </div>

        {notice ? <p className={styles.notice} role="alert">{notice}</p> : null}

        <button type="submit" className={styles.draftBtn} disabled={busy || !trimmed}>
          {busy ? "Drafting…" : "Draft email"}
        </button>
      </form>
    </ModalShell>
  );
}
