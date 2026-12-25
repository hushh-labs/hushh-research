"use client";

import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Bell, Calendar, CameraIcon, ChevronDown, MapPin, MoreVertical, Pencil, Trash2, Users, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import { calendarHusshPerson, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { MAX_REASON } from "@/lib/calendar/calendar-invitation-replies";
import {
  compactRange, friendlyName, intervalOf, organizerName,
  type InvitationClash, type InvitationOpening,
} from "@/lib/calendar/calendar-invitation-model";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { useCalendarSplit } from "@/lib/calendar/use-calendar-split";
import { CalendarJoinLink } from "./calendar-join-link";
import styles from "./calendar-invitation-detail-dialog.module.css";

const REMINDER_OPTIONS = [
  { value: "default", label: "Default · 10 min before" },
  { value: "5", label: "5 min before" },
  { value: "15", label: "15 min before" },
  { value: "30", label: "30 min before" },
  { value: "none", label: "No reminder" },
] as const;

const QUICK_REASONS = ["Another commitment", "Travelling"] as const;
const DEFAULT_DECLINE_REASON = "I'm unavailable at that time";

function accountKindLabel(email?: string | null): string {
  if (!email) return "Calendar";
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  if (domain === "gmail.com" || domain === "googlemail.com") return "Gmail";
  return "Work";
}

function fullDateTimeLine(startMs: number, endMs: number, zone: string): string {
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(startMs);
  const range = compactRange({ start: startMs, end: endMs }, zone).replace(/\b(am|pm)\b/gi, m => m.toUpperCase());
  const tzPart = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" })
    .formatToParts(startMs)
    .find(part => part.type === "timeZoneName")?.value ?? "";
  return `${day} · ${range}${tzPart ? ` ${tzPart}` : ""}`;
}

function InvitationDeskIllustration() {
  return (
    <svg viewBox="0 0 460 112" fill="none" xmlns="http://www.w3.org/2000/svg" className={styles.heroSvg} aria-hidden="true">
      <g transform="translate(8, -10) rotate(-14 60 60)">
        <rect x="0" y="14" width="94" height="122" rx="10" fill="#FFFDF7" stroke="#E2E8F0" strokeWidth="1.5" />
        <line x1="16" y1="38" x2="72" y2="38" stroke="#CBD5E1" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="54" x2="64" y2="54" stroke="#CBD5E1" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="70" x2="76" y2="70" stroke="#CBD5E1" strokeWidth="2.5" strokeLinecap="round" />
      </g>
      <g transform="translate(88, 2) rotate(24 45 14)">
        <rect x="0" y="6" width="84" height="10" rx="2" fill="#A3C586" stroke="#537A46" strokeWidth="1.2" />
        <polygon points="84,6 96,11 84,16" fill="#FDE68A" />
        <polygon points="92,9.5 96,11 92,12.5" fill="#1E293B" />
      </g>
      <g transform="translate(116, 48)">
        <rect x="26" y="-8" width="18" height="22" rx="4" fill="#2563EB" transform="rotate(-12 35 3)" />
        <circle cx="38" cy="40" r="28" fill="#4338CA" />
        <circle cx="38" cy="40" r="22" fill="#FFFFFF" />
        <line x1="38" y1="40" x2="38" y2="25" stroke="#1E293B" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="38" y1="40" x2="49" y2="45" stroke="#1E293B" strokeWidth="2.5" strokeLinecap="round" />
        <circle cx="38" cy="40" r="2.5" fill="#1E293B" />
      </g>
      <g transform="translate(206, 56) rotate(-10 20 14)">
        <rect x="0" y="0" width="38" height="26" rx="4" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="1.5" />
        <circle cx="10" cy="13" r="4.5" fill="#94A3B8" />
        <line x1="19" y1="10" x2="32" y2="10" stroke="#94A3B8" strokeWidth="2" strokeLinecap="round" />
        <line x1="19" y1="16" x2="29" y2="16" stroke="#CBD5E1" strokeWidth="2" strokeLinecap="round" />
      </g>
      <g transform="translate(256, 36) rotate(18 40 40)">
        <rect x="0" y="8" width="84" height="106" rx="10" fill="#FFFDF7" stroke="#CBD5E1" strokeWidth="1.5" />
        <rect x="14" y="-4" width="56" height="20" rx="5" fill="#1D4ED8" />
        <rect x="28" y="-10" width="28" height="10" rx="4" fill="#1E40AF" />
      </g>
    </svg>
  );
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
  const wide = useCalendarSplit();
  const handleChange = (next: boolean) => {
    if (!next && !busy) onClose();
  };
  if (wide) {
    return (
      <Dialog modal open={open} onOpenChange={handleChange}>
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
  return (
    <Sheet modal open={open} onOpenChange={handleChange}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        className={`max-h-[92dvh] gap-0 overflow-hidden rounded-t-[24px] p-0 ${connectTypography.surface}`}
        data-one-type-scale="16-14-12"
        data-connect-type-scale="page"
      >
        <DialogDescription className="sr-only">{title}</DialogDescription>
        {children}
      </SheetContent>
    </Sheet>
  );
}

/**
 * Screenshot 6: Exact Invitation Detail Dialog on `Invitations`.
 * Includes illustrated sage-mint header with 4 circular dark controls, guests + Organizer,
 * Reminder selector, organizer calendar row, Prep brief + Move pills, explicit `Going? Yes | No | Maybe`
 * RSVP bar (where `No` transitions straight into Screenshot 7 `Decline invitation`), and the soft-blue
 * bottom `One` contextual suggestion bar (`Offer time` / `Remind me` / `Prep brief`).
 */
export function InvitationDetailDialog({
  event,
  zone,
  accountEmail,
  clashes,
  suggestedOpening,
  people,
  busy,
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
  people?: CalendarHusshPeople;
  busy: boolean;
  onAccept: () => void;
  onDeclineNo: () => void;
  onMaybe?: () => void;
  onOfferTime?: () => void;
  onClose: () => void;
}) {
  const [reminder, setReminder] = useState<string>("default");
  const [briefOpen, setBriefOpen] = useState(false);
  const [leaveReminderSet, setLeaveReminderSet] = useState(false);
  const span = intervalOf(event.start, event.end);
  const when = span ? fullDateTimeLine(span.start, span.end, zone) : "All day";
  const orgName = organizerName(event.organizer);
  const acctKind = accountKindLabel(accountEmail);
  const reminderLabel = REMINDER_OPTIONS.find(opt => opt.value === reminder)?.label ?? REMINDER_OPTIONS[0].label;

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

  const leaveTime = useMemo(() => {
    if (!span || !event.location || event.conference_url) return null;
    return clockLabel(span.start - 25 * 60_000, zone).replace(/\b(am|pm)\b/gi, m => m.toUpperCase());
  }, [span, event.location, event.conference_url, zone]);

  const offerRange = suggestedOpening
    ? compactRange({ start: Date.parse(suggestedOpening.start_at), end: Date.parse(suggestedOpening.end_at) }, zone)
        .replace(/\b(am|pm)\b/gi, m => m.toUpperCase())
    : "";

  const suggestion = clashes.length > 0 && onOfferTime
    ? {
        text: offerRange
          ? `Overlaps ${clashes[0]!.title}. Offer ${offerRange} when everyone is free?`
          : `Overlaps ${clashes[0]!.title}. Offer another time?`,
        cta: "Offer time",
        onClick: onOfferTime,
      }
    : leaveTime
      ? {
          text: leaveReminderSet
            ? `Reminder set for 5 minutes before ${leaveTime}.`
            : `Leave by ${leaveTime}. Get a reminder 5 minutes before you leave?`,
          cta: leaveReminderSet ? "Set ✓" : "Remind me",
          onClick: () => setLeaveReminderSet(true),
        }
      : {
          text: "Your meeting brief is ready for this invitation.",
          cta: briefOpen ? "Hide brief" : "Prep brief",
          onClick: () => setBriefOpen(open => !open),
        };

  return (
    <ModalShell open title={event.title} busy={busy} onClose={onClose}>
      <div className={styles.shell} data-calendar-invitation-detail>
        <div className={styles.hero}>
          <InvitationDeskIllustration />
          <div className={styles.heroActions}>
            {onOfferTime ? (
              <button type="button" className={styles.circleBtn} aria-label="Edit invitation time" disabled={busy} onClick={onOfferTime}>
                <Pencil aria-hidden size={15} strokeWidth={2} />
              </button>
            ) : null}
            <button type="button" className={styles.circleBtn} aria-label="Decline invitation" disabled={busy} onClick={onDeclineNo}>
              <Trash2 aria-hidden size={15} strokeWidth={2} />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className={styles.circleBtn} aria-label="More options" disabled={busy}>
                  <MoreVertical aria-hidden size={15} strokeWidth={2} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setBriefOpen(open => !open)}>
                  {briefOpen ? "Hide prep brief" : "View prep brief"}
                </DropdownMenuItem>
                {onOfferTime ? (
                  <DropdownMenuItem onSelect={onOfferTime}>Offer another time</DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            <button type="button" className={styles.circleBtn} aria-label="Close" disabled={busy} onClick={onClose}>
              <X aria-hidden size={16} strokeWidth={2.2} />
            </button>
          </div>
        </div>

        <div className={styles.body}>
          <div className={styles.titleBlock}>
            <span className={styles.colorSq} aria-hidden="true" />
            <div className={styles.titleCopy}>
              <DialogTitle className={styles.title}>{event.title}</DialogTitle>
              <p className={styles.meta}>{when}</p>
            </div>
          </div>

          {event.location ? (
            <div className={styles.row}>
              <span className={styles.rowIcon} aria-hidden="true"><MapPin size={18} strokeWidth={1.8} /></span>
              <div className={styles.rowContent}>
                <span className={styles.rowMain}>{event.location}</span>
              </div>
            </div>
          ) : null}

          {event.conference_url ? (
            <div className={styles.row}>
              <span className={styles.rowIcon} aria-hidden="true"><CameraIcon size={18} strokeWidth={1.8} /></span>
              <div className={styles.rowContent}>
                <CalendarJoinLink url={event.conference_url} accountEmail={accountEmail} label="Join with Google Meet" className={styles.pillPrimary} />
              </div>
            </div>
          ) : null}

          {guests.length ? (
            <div className={styles.row}>
              <span className={styles.rowIcon} aria-hidden="true"><Users size={18} strokeWidth={1.8} /></span>
              <div className={styles.rowContent}>
                <span className={styles.rowMain}>{guests.length} {guests.length === 1 ? "guest" : "guests"}</span>
                <ul className={styles.guestsList}>
                  {guests.map(guest => (
                    <li key={guest.key} className={styles.guestItem}>
                      <CalendarPersonAvatar className={styles.guestAvatar} size="md" source="hussh" name={guest.name}
                        photoUrl={people && guest.email ? calendarHusshPerson(people, guest.email)?.photoUrl ?? null : null} />
                      <div>
                        <span className={styles.guestName}>{guest.name}</span>
                        {guest.isOrganizer ? <span className={styles.guestRole}>Organizer</span> : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true"><Bell size={18} strokeWidth={1.8} /></span>
            <div className={styles.rowContent}>
              <div className={styles.reminderRow}>
                <span className={styles.rowMain}>Reminder</span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button type="button" className={styles.reminderTrigger} aria-label={`Reminder: ${reminderLabel}`}>
                      <span>{reminderLabel}</span>
                      <ChevronDown aria-hidden size={14} strokeWidth={2.2} />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {REMINDER_OPTIONS.map(option => (
                      <DropdownMenuItem key={option.value} onSelect={() => setReminder(option.value)}>
                        {option.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          </div>

          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true"><Calendar size={18} strokeWidth={1.8} /></span>
            <div className={styles.rowContent}>
              <span className={styles.rowMain}>{orgName}</span>
              <p className={styles.meta}>Organizer&apos;s calendar · {acctKind}</p>
            </div>
          </div>

          <div className={styles.pillsRow}>
            <button type="button" className={styles.pillPrimary} onClick={() => setBriefOpen(open => !open)}>
              Prep brief
            </button>
            {onOfferTime ? (
              <button type="button" className={styles.pillSoft} disabled={busy} onClick={onOfferTime}>
                Move
              </button>
            ) : null}
          </div>

          {briefOpen ? (
            <div className={styles.briefBox} role="region" aria-label="Invitation prep brief">
              <strong>{event.title}</strong>
              <div>{when}</div>
              {event.description ? <div>{event.description.slice(0, 260)}</div> : null}
              {clashes.length ? <div>Overlaps: {clashes.map(c => c.title).join(", ")}</div> : null}
            </div>
          ) : null}
        </div>

        <div className={styles.rsvpBar} role="group" aria-label="Going?">
          <span className={styles.rsvpLabel}>Going?</span>
          <div className={styles.rsvpChoices}>
            <button type="button" className={styles.rsvpPill} disabled={busy} onClick={onAccept}>Yes</button>
            <button type="button" className={styles.rsvpPill} disabled={busy} onClick={onDeclineNo}>No</button>
            <button type="button" className={styles.rsvpPill} disabled={busy || !onMaybe} onClick={onMaybe}>Maybe</button>
          </div>
        </div>

        <div className={styles.suggestWrap}>
          <div className={styles.suggestBar}>
            <div className={styles.suggestLeft}>
              <HushhMark aria-hidden="true" className="h-6 w-6 flex-none" />
              <p className={styles.suggestText}>{suggestion.text}</p>
            </div>
            <button type="button" className={styles.suggestAction} onClick={suggestion.onClick}>
              {suggestion.cta}
            </button>
          </div>
        </div>
      </div>
    </ModalShell>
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
        <div className={styles.handle} aria-hidden="true" />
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
