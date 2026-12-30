"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Calendar, Check, CheckCircle, ChevronDown, Clock, Copy, FileText, Users, X } from "@/components/icons";
import { DialogTitle } from "@/components/ui/dialog";
import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";
import { CalendarGuestAvatar } from "./calendar-guest-avatar";
import { CalendarJoinLink } from "./calendar-join-link";
import { CalendarTeamSync } from "./calendar-meeting-art";
import { MeetingVideoIcon } from "./calendar-meeting-icons";
import styles from "./calendar-meeting-dialog.module.css";

/** Schedule and Invitations supply their own actions and retain their own permissions. */
export function MeetingHeader({ title, when, date, status, compact, children }: {
  title: string; when: string; date: string | undefined; status?: string; compact?: boolean; children: ReactNode;
}) {
  return <header className={styles.headerBanner} data-compact={compact || undefined}>
    {!compact ? <div className={styles.headerArt}><CalendarTeamSync day={Number(date?.slice(8, 10))} /></div> : null}
    <div className={styles.headerActions}>{children}</div>
    <div className={styles.heading}>
      <DialogTitle className={styles.title}>{title}</DialogTitle>
      {when ? <p className={styles.subtitle}>{when}</p> : null}
      {status ? <p className={styles.subtitle}>{status}</p> : null}
    </div>
  </header>;
}

export function MeetingReplyRow({ children }: { children: ReactNode }) {
  return <div className={styles.replyRow}>
    <CheckCircle aria-hidden size={21} />
    <span>Going?</span>
    <div className={styles.segments} role="radiogroup" aria-label="Going?" onKeyDown={event => {
      // Only explicit activation sends an RSVP. Arrow keys just move focus.
      const direction = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 :
        ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
      if (!direction) return;
      const answers = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled'));
      const index = answers.indexOf(event.target as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault();
      event.stopPropagation();
      answers[(index + direction + answers.length) % answers.length]?.focus();
    }}>{children}</div>
  </div>;
}

export function MeetingCall({ url, accountEmail, provider, declined, onCopy }: {
  url: string; accountEmail?: string | null; provider?: string | null; declined?: boolean; onCopy: () => void;
}) {
  return <div className={styles.meetRow}>
    <MeetingVideoIcon size={21} />
    <div className={styles.titleBlock}>
      <span className={styles.rowLabel}>{provider || "Video meeting"}</span>
      <p className={styles.meetUrl}>{url}</p>
    </div>
    <div className={styles.meetActions} data-declined={declined || undefined}>
      <button type="button" className={styles.copyBtn} aria-label="Copy meeting link" title="Copy meeting link" onClick={onCopy}>
        <Copy aria-hidden size={19} />
      </button>
      <CalendarJoinLink url={url} accountEmail={accountEmail} declined={declined}
        label={provider ? "Join with " + provider : "Join meeting"} />
    </div>
  </div>;
}

type MeetingGuest = {
  key: string; name: string; email?: string; isOrganizer: boolean; isSelf?: boolean; responseStatus?: string;
};

function GuestResponse({ answer }: { answer: string }) {
  const status = answer === "accepted" || answer === "declined" || answer === "tentative" ? answer : "needsAction";
  const Icon = status === "accepted" ? Check : status === "declined" ? X : Clock;
  return <span className={styles.rsvpBadge} data-status={status}>
    <Icon aria-hidden size={14} />
    {status === "accepted" ? "Yes" : status === "declined" ? "No" : status === "tentative" ? "Maybe" : "Awaiting"}
  </span>;
}

/** Only display identities already made available for this event. A count alone never opens an empty list. */
export function MeetingGuests({ guests, count = guests.length, summary, photoFor }: {
  guests: readonly MeetingGuest[]; count?: number; summary?: string; photoFor?: (email: string) => string | null;
}) {
  const [open, setOpen] = useState(false);
  const list = useId();
  if (!count) return null;
  const avatar = (guest: MeetingGuest) => (
    <CalendarGuestAvatar key={guest.key} className={styles.guestAvatar} name={guest.name}
      email={guest.email} photoUrl={guest.email ? photoFor?.(guest.email) : null} />
  );
  return <div className={styles.guests}>
    <button type="button" className={styles.guestsToggle} aria-expanded={open} aria-controls={open ? list : undefined}
      disabled={!guests.length} onClick={() => setOpen(value => !value)}>
      <Users aria-hidden size={21} />
      <span className={styles.titleBlock}>
        <span className={styles.rowLabel}>{count} {count === 1 ? "guest" : "guests"}</span>
        {summary ? <span className={styles.muted}>{summary}</span> : null}
      </span>
      {guests.length ? <span className={styles.guestPreview} aria-hidden="true">
        <span className={styles.stack}>
          {guests.slice(0, 3).map(avatar)}
          {count > 3 ? <span className={styles.more}>+{count - 3}</span> : null}
        </span>
        <ChevronDown size={16} />
      </span> : null}
    </button>
    {open ? <ul id={list} className={styles.guestList}>
      {guests.map(guest => <li key={guest.key} className={styles.guestRow}>
        {avatar(guest)}
        <span className={styles.guestCopy}>
          <span className={styles.guestName}>{guest.name}{guest.isSelf ? " (You)" : ""}</span>
          {guest.isOrganizer ? <span className={styles.guestRole}>Organizer</span> : null}
        </span>
        {guest.responseStatus ? <GuestResponse answer={guest.responseStatus} /> : null}
      </li>)}
    </ul> : null}
  </div>;
}

export function MeetingCalendar({ email }: { email?: string | null }) {
  return <div className={styles.row}>
    <Calendar aria-hidden size={21} />
    <div className={styles.titleBlock}>
      <span className={styles.rowLabel}>Calendar</span>
      {email && <p className={styles.muted}>{calendarAccountKind(email)} · {email}</p>}
    </div>
  </div>;
}

/** Never mount the Calendar, Mail or Drive context until the person opens this disclosure. */
export function MeetingBriefDisclosure({ open, onChange, label, children }: {
  open: boolean; onChange: (open: boolean) => void; label: string; children: ReactNode;
}) {
  const id = useId();
  const disclosure = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) disclosure.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return <div ref={disclosure} className={styles.brief}>
    <button type="button" className={styles.briefToggle} aria-expanded={open} aria-controls={id}
      onClick={() => onChange(!open)}>
      <FileText size={18} aria-hidden />Prep brief<ChevronDown size={17} aria-hidden />
    </button>
    <div id={id}>
      {open ? <section aria-label={label} className={styles.briefCard}>{children}</section> : null}
    </div>
  </div>;
}
