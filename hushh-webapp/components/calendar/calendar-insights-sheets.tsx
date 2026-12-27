"use client";

import { useMemo, useState, type ReactNode } from "react";
import { Calendar, ChevronRight, CameraIcon, Download, ExternalLink, FileText, Search, X } from "@/components/icons";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { calendarHusshPerson } from "@/lib/calendar/calendar-hussh-people";
import { insightAttendees, organiserAddress, type InsightEvent } from "@/lib/calendar/calendar-insights-model";
import {
  firstName, hoursLabel, noun, upperMeridiem, zoneAbbreviation, type PastRow, type WeekMeeting, type WeekSummary,
} from "@/lib/calendar/calendar-insights-library-model";
import { compactRange } from "@/lib/calendar/calendar-invitation-model";
import { meetingLinks, type MeetingLink } from "@/lib/calendar/calendar-meeting-links";
import { bookedLabel, eventInterval, weekDays } from "@/lib/calendar/calendar-schedule-model";
import { useGuestPeople } from "@/lib/calendar/use-guest-people";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { CalendarDateDialog } from "./calendar-date-dialog";
import { CalendarMeetingFiles } from "./calendar-meeting-files";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import palette from "./calendar-insights-palette.module.css";
import styles from "./calendar-insights-sheets.module.css";

const dateText = (day: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
const shortDay = (day: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
const longDay = (day: string) => new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));

function PastMeetingDeskIllustration() {
  return (
    <svg viewBox="0 0 460 112" fill="none" xmlns="http://www.w3.org/2000/svg" className={styles.heroSvg} aria-hidden="true">
      <rect width="460" height="112" fill="currentColor" fillOpacity="0" />
      <g transform="translate(8, -10) rotate(-14 60 60)">
        <rect x="0" y="14" width="94" height="122" rx="10" fill="#FFFDF7" stroke="#E2E8F0" strokeWidth="1.5" />
        <line x1="16" y1="38" x2="72" y2="38" stroke="#CBD5E1" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="54" x2="64" y2="54" stroke="#CBD5E1" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="70" x2="76" y2="70" stroke="#CBD5E1" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="86" x2="54" y2="86" stroke="#CBD5E1" strokeWidth="2.5" strokeLinecap="round" />
      </g>
      <g transform="translate(88, 2) rotate(24 45 14)">
        <rect x="0" y="6" width="84" height="10" rx="2" fill="#A3C586" stroke="#537A46" strokeWidth="1.2" />
        <polygon points="84,6 96,11 84,16" fill="#FDE68A" />
        <polygon points="92,9.5 96,11 92,12.5" fill="#1E293B" />
      </g>
      <g transform="translate(184, -14) rotate(36 30 22)">
        <rect x="0" y="0" width="54" height="58" rx="6" fill="#F8FAFC" stroke="#CBD5E1" strokeWidth="1.5" />
        <rect x="6" y="8" width="42" height="12" rx="3" fill="#93C5FD" />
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

/**
 * One frame for every Insights detail: a centred dialog on every screen size, phones included.
 * Its height stops short of the notch and the home bar.
 */
export function InsightsFrame({ title, onClose, plain, library, illustratedHeader = false, canvas = "canvas", children }: {
  title: string; onClose: () => void;
  /** The content writes its own heading as the dialog title; the frame keeps only the close control. */
  plain?: boolean; library?: boolean; illustratedHeader?: boolean; canvas?: "canvas" | "card" | "detail"; children: ReactNode;
}) {
  const body = <div className={`${palette.palette} ${styles.frame} ${connectTypography.surface}`} data-canvas={canvas} data-library={library || undefined} data-one-type-scale="16-14-12" data-connect-type-scale="page">
    {illustratedHeader ? (
      <div className={styles.heroBanner}>
        <PastMeetingDeskIllustration />
        <button type="button" className={styles.heroClose} aria-label="Close" onClick={onClose}>
          <X aria-hidden size={16} strokeWidth={2.2} />
        </button>
      </div>
    ) : (
      <header className={styles.head} data-plain={plain || undefined}>
        {plain ? null : <DialogTitle className={styles.title}>{title}</DialogTitle>}
        <button type="button" className={styles.close} aria-label="Close" onClick={onClose}><X aria-hidden size={20} strokeWidth={1.75} /></button>
      </header>
    )}
    <div className={styles.body}>{children}</div>
  </div>;
  return <Dialog modal open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent showCloseButton={false} srDescription={title} className={library
      ? "max-h-[min(92dvh,calc(100dvh-2rem-var(--app-safe-area-top-effective,0px)-env(safe-area-inset-bottom,0px)))] gap-0 overflow-hidden rounded-[18px] p-0 sm:max-w-[720px]"
      : "max-h-[min(86dvh,760px,calc(100dvh-2rem-var(--app-safe-area-top-effective,0px)-env(safe-area-inset-bottom,0px)))] gap-0 overflow-hidden rounded-[24px] p-0 shadow-2xl sm:max-w-[460px]"}>{body}</DialogContent>
  </Dialog>;
}

/** Which address a new email goes from, when Mail is not connected for the meeting's own account. */
export function SenderSheet({ own, boxes, onPick, onConnect, onClose }: {
  own: string; boxes: readonly FollowupMailbox[];
  onPick: (box: FollowupMailbox) => void; onConnect: () => void; onClose: () => void;
}) {
  return <InsightsFrame title="Send from" onClose={onClose}>
    <p className={styles.rowMeta}>{own ? `Mail isn’t connected for ${own}, this meeting’s account.` : "Choose the address to send from."}</p>
    <div className={styles.senders}>{boxes.map(box => <MorphyButton key={box.connection} type="button" variant="none" effect="fade" size="compact"
      className={`${styles.pill} ${styles.soft}`} onClick={() => onPick(box)}>{box.address}</MorphyButton>)}</div>
    <button type="button" className={styles.emailRow} onClick={onConnect}>Connect another account</button>
  </InsightsFrame>;
}

/** A search field in the sheet's own look: a soft fill that turns white and rings blue on focus. */
function SheetSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className={styles.search}>
    <Search aria-hidden size={18} strokeWidth={1.75} />
    <Input type="search" aria-label={label} placeholder={label} maxLength={120} value={value} onChange={event => onChange(event.target.value)} />
  </label>;
}

const SORTS = [{ value: "newest", label: "Newest first" }, { value: "oldest", label: "Oldest first" }] as const;

function Sorter({ value, onChange }: { value: "newest" | "oldest"; onChange: (value: "newest" | "oldest") => void }) {
  return <MorphyCombobox aria-label="Sort order" size="sm" variant="ghost" align="end" value={value} options={SORTS}
    onValueChange={next => onChange(next === "oldest" ? "oldest" : "newest")} className={styles.sort} />;
}

/** Filter the same occurrences that the tile counts, including separate dates in a series. */
export function LibrarySheet({ kind, rows, checking, today, zone, missingDrive, onConnect, onClose, onOpen }: {
  kind: "notes" | "recordings"; rows: PastRow[]; checking: boolean; today: string; zone: string;
  missingDrive: string[]; onConnect: () => void; onClose: () => void; onOpen: (row: PastRow, kind: "notes" | "recordings") => void;
}) {
  const [query, setQuery] = useState("");
  const [day, setDay] = useState("");
  const [picking, setPicking] = useState(false);
  const [sort, setSort] = useState<"newest" | "oldest">("newest");
  const text = query.trim().toLocaleLowerCase();
  const week = weekDays(today);
  const period = rows.length && rows.every(row => week.includes(row.day)) ? "This week" : "All dates";
  const shown = rows.filter(({ event, day: date }) => (!day || date === day) && (!text ||
    [event.title, event.calendar_name, dateText(date), ...insightAttendees(event).map(person => person.label)]
      .join(" ").toLocaleLowerCase().includes(text)));
  if (sort === "oldest") shown.reverse();
  return <InsightsFrame library title={kind === "notes" ? "Notes" : "Recordings"} onClose={onClose}>
    <SheetSearch label={`Search ${kind}`} value={query} onChange={setQuery} />
    <div className={styles.toolbar}>
      <button type="button" className={styles.dateChip} onClick={() => setPicking(true)} aria-haspopup="dialog">
        <Calendar aria-hidden size={16} strokeWidth={1.75} />{day ? dateText(day) : period}
      </button>
      {day ? <button type="button" className={styles.clear} onClick={() => setDay("")}>All dates</button> : null}
      <Sorter value={sort} onChange={setSort} />
    </div>
    <CalendarDateDialog open={picking} onOpenChange={setPicking} value={day || today} today={today} onSelect={value => { setDay(value); setPicking(false); }} />
    {missingDrive.length ? <button type="button" className={styles.emailRow} onClick={onConnect}>Connect Google Drive for {missingDrive.join(", ")}</button> : null}
    {shown.length ? <ul className={styles.library}>
      {shown.map(row => {
        const interval = eventInterval(row.event);
        const guests = insightAttendees(row.event);
        const names = guests.slice(0, 2).map(person => firstName(person.label)).join(", ") + (guests.length > 2 ? ` +${guests.length - 2}` : "");
        // A file Google attached to the meeting opens straight away in a new tab.
        const link = meetingLinks(row.event, row.event.account_email).find(item => item.kind === (kind === "notes" ? "notes" : "recording"));
        const copy = <>
          <span className={styles.rowCopy}>
            <span className={styles.rowTitle}>{row.event.title}</span>
            <span className={styles.rowMeta}>{[dateText(row.day), interval ? upperMeridiem(compactRange(interval, zone)) : "All day", names].filter(Boolean).join(" · ")}</span>
            <span className={styles.libraryFiles}>
              {row.files.includes("recording") ? <><CameraIcon size={14} aria-hidden />Recording</> : null}
              {row.files.includes("notes") ? <><FileText size={14} aria-hidden />Notes</> : null}
            </span>
          </span>
          {link ? <ExternalLink size={18} aria-hidden /> : <ChevronRight size={18} aria-hidden />}
        </>;
        return <li key={row.key} className={styles.libraryItem}>
          {link ? <a className={styles.libraryRow} href={link.open} target="_blank" rel="noopener noreferrer">{copy}</a>
            : <button type="button" className={styles.libraryRow} onClick={() => onOpen(row, kind)}>{copy}</button>}
          {link?.download ? <a className={styles.libraryDownload} href={link.download} target="_blank" rel="noopener noreferrer" aria-label={`Download ${link.title} from ${row.event.title}`}><Download size={18} aria-hidden /></a> : null}
        </li>;
      })}
    </ul> : <div className={styles.empty} role="status">
      <p>{checking ? "Checking your meetings… A large calendar can take a moment." : rows.length ? "Nothing matches that search."
        : kind === "notes" ? "Notes from your meetings appear here once Drive is connected or notes are attached in Google Meet."
        : "Recordings from your meetings appear here once recorded in Google Meet and saved to Drive."}</p>
      {!checking && !rows.length && missingDrive.length ? (
        <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.primary}`} onClick={onConnect}>Connect Google Drive</MorphyButton>
      ) : null}
    </div>}
  </InsightsFrame>;
}

/** This week: how many meetings and how long, day by day, which invitations have no reply, and what was finished. */
export function WeekSheet({ week, days, today, checking, scope, zone, now, onClose }: {
  week: WeekSummary; days: { date: string; meetings: number; minutes: number }[]; today: string; checking: boolean;
  scope: string; zone: string; now: number; onClose: () => void;
}) {
  const minutes = days.reduce((sum, day) => sum + day.minutes, 0);
  const longest = Math.max(1, ...days.map(day => day.minutes));
  const time = (meeting: WeekMeeting) => `${longDay(meeting.day)} · ${upperMeridiem(compactRange({ start: meeting.start, end: meeting.end }, zone))}`;
  return <InsightsFrame title="This week" onClose={onClose} canvas="card">
    <p className={styles.weekMeta}>{scope} · {week.range} · {zoneAbbreviation(zone, now)}</p>
    {checking ? <p className={styles.weekMeta} role="status">Checking your calendars…</p> : null}
    <dl className={styles.stats}>
      <div><dt>Meetings</dt><dd>{week.meetings.length}</dd></div>
      <div><dt>In meetings</dt><dd>{bookedLabel(minutes)}</dd></div>
      <div><dt>No reply</dt><dd>{week.unanswered.length}</dd></div>
    </dl>
    <h3 className={styles.sectionTitle}>By day</h3>
    <ul className={styles.weekDays}>{days.map(day => <li key={day.date} data-today={day.date === today || undefined}>
      <span className={styles.weekDay}>{shortDay(day.date)}</span>
      <span className={styles.weekBar} aria-hidden="true"><i style={{ width: `${(day.minutes / longest) * 100}%` }} /></span>
      <span className={styles.weekDayCount}>{day.meetings ? `${noun(day.meetings, "meeting")} · ${hoursLabel(day.minutes)}` : "No meetings"}</span>
    </li>)}</ul>
    {week.unanswered.length ? <>
      <h3 className={styles.sectionTitle}>No reply yet</h3>
      <ul className={styles.timeList}>{week.unanswered.map(meeting => <li key={meeting.key}>
        <span>{meeting.title}<small>{time(meeting)}</small></span>
      </li>)}</ul>
    </> : null}
    {week.closed.length ? <>
      <h3 className={styles.sectionTitle}>Follow-ups done</h3>
      <ul className={styles.timeList}>{week.closed.map(item => <li key={item.id}><span>{item.title}</span></li>)}</ul>
    </> : null}
  </InsightsFrame>;
}

const REPLY: Record<string, string> = { accepted: "Accepted", declined: "Declined", tentative: "Maybe" };

/** The other people invited, with what each answered. Rooms and the owner are not guests. */
function meetingGuests(event: InsightEvent) {
  const organizer = event.organizer?.email?.trim().toLowerCase();
  return insightAttendees(event).map(guest => {
    const answer = event.attendees?.find(person => person.email?.trim().toLowerCase() === guest.key)?.response_status;
    return { ...guest, reply: REPLY[answer ?? ""] ?? "No reply", organizer: guest.key === organizer };
  });
}

/** One file Google attached to the meeting: opens in a new tab, and downloads where Google allows it. */
function MeetingFileCard({ link }: { link: MeetingLink }) {
  return <li className={styles.fileCard}>
    <span className={styles.fileIcon} data-kind={link.kind} aria-hidden="true">
      {link.kind === "recording" ? <CameraIcon size={18} strokeWidth={1.75} /> : <FileText size={18} strokeWidth={1.75} />}
    </span>
    <span className={styles.rowCopy}>
      <span className={styles.rowTitle}>{link.title}</span>
      <span className={styles.rowMeta}>{link.kind === "recording" ? "Recording" : "Notes"}</span>
    </span>
    <span className={styles.fileActions}>
      <a className={styles.fileLink} href={link.open} target="_blank" rel="noopener noreferrer" aria-label={`Open ${link.title}`}><ExternalLink aria-hidden size={16} strokeWidth={2} />Open</a>
      {link.download ? <a className={styles.fileLink} href={link.download} target="_blank" rel="noopener noreferrer" aria-label={`Download ${link.title}`}><Download aria-hidden size={16} strokeWidth={2} />Download</a> : null}
    </span>
  </li>;
}

/**
 * One past meeting: when it was, who was invited, and its notes and recording when there are any.
 * Nothing here is edited or guessed. When files are missing it says so once and offers the one step
 * that can get them: connecting Drive for the owner's own meeting, or asking the organiser.
 */
export function MeetingSheet({
  row, zone, userId, account, accountDot, driveMissing = false, privateOwner = false, onConnectDrive, onAskOrganizer, getIdToken, getVaultOwnerToken, onClose,
}: {
  row: PastRow; zone: string; userId: string; account: Pick<GoogleCalendarAccount, "account_id" | "google_email"> | undefined;
  accountDot: string; driveMissing?: boolean; privateOwner?: boolean;
  onConnectDrive: () => void;
  /** Writes to the organiser, for when the in-app request is not available. */
  onAskOrganizer: () => void;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
  onClose: () => void;
}) {
  const guests = useMemo(() => meetingGuests(row.event), [row.event]);
  // Each guest as Hussh knows them: their own name and photo, else the calendar's name and an initial.
  const people = useGuestPeople({ userId, meeting: { accountId: row.event.account_id, calendarId: row.event.calendar_id, eventId: row.event.id },
    guests: guests.map(guest => guest.key), privateOwner, getIdToken });
  const shown = guests.map(guest => {
    const person = calendarHusshPerson(people, guest.key);
    return { ...guest, name: person?.displayName || guest.label, photoUrl: person?.photoUrl ?? null };
  });
  const interval = eventInterval(row.event);
  const when = `${longDay(row.day)}${interval ? ` · ${upperMeridiem(compactRange(interval, zone))} ${zoneAbbreviation(zone, interval.start)}` : ""}`;
  const links = useMemo(() => meetingLinks(row.event, account?.google_email ?? row.event.account_email), [row.event, account?.google_email]);
  // Files the meeting library found that the calendar event does not carry itself.
  const library = (["recording", "notes"] as const).filter(kind => row.files.includes(kind) && !links.some(link => link.kind === kind));
  const ownMeeting = row.event.organizer?.self === true;
  const organiser = organiserAddress(row.event);
  const nothing = !links.length && !library.length && !row.cancelled;
  // The shared agent's own request card asks a connected organiser from inside the app.
  const requestHere = nothing && !privateOwner && !ownMeeting && !driveMissing && account;
  // With no organiser to name, the owner chooses who to ask in the mail window.
  const ask = !ownMeeting && (organiser || guests.length)
    ? <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.soft}`} onClick={onAskOrganizer}>{organiser ? "Ask organiser" : "Ask by email"}</MorphyButton>
    : null;
  const files = (kind: "recording" | "notes") => account ? <CalendarMeetingFiles key={kind} userId={userId} account={account} event={row.event} date={row.day} zone={zone} kind={kind}
    getIdToken={getIdToken} getVaultOwnerToken={getVaultOwnerToken} remember /> : null;

  return <InsightsFrame title={row.event.title} onClose={onClose} plain canvas="detail">
    <div className={styles.meetingHead} style={{ borderBottom: "1px solid var(--ins-line)", paddingBottom: "12px", marginBottom: "4px" }}>
      <div className={styles.meetingCopy}>
        <DialogTitle className={styles.meetingTitle}>{row.event.title}</DialogTitle>
        <p className={styles.weekMeta}>{when}{account?.google_email ? ` · ${account.google_email}` : ""}</p>
        {row.cancelled ? <p className={styles.cancelNote}>Cancelled{row.event.cancel_reason ? ` · ${row.event.cancel_reason}` : ""}</p> : null}
      </div>
    </div>

    <section aria-label="Guests" className={styles.section}>
      <h3 className={styles.sectionTitle}>{guests.length ? noun(guests.length, "guest") : "No other guests"}</h3>
      {guests.length ? <ul className={styles.guestList}>{shown.map(guest => <li key={guest.key} className={styles.guestRow}>
        <CalendarPersonAvatar size="md" name={guest.name} photoUrl={guest.photoUrl} source="hussh" />
        <div className={styles.rowCopy}>
          <span className={styles.guestName}>{guest.name}</span>
          {guest.name !== guest.key ? <small>{guest.key}</small> : null}
        </div>
        <span className={styles.guestReply}>{guest.organizer ? "Organiser" : guest.reply}</span>
      </li>)}</ul> : null}
    </section>

    {links.length || library.length ? <section aria-label="Notes and recording" className={styles.section}>
      <h3 className={styles.sectionTitle}>Notes and recording</h3>
      {links.length ? <ul className={styles.fileCards}>{links.map(link => <MeetingFileCard key={link.open} link={link} />)}</ul> : null}
      {library.length ? <div className={styles.files}>{library.map(files)}</div> : null}
    </section> : null}

    {nothing && driveMissing ? <section className={styles.section} aria-label="Google Drive">
      <p className={styles.rowMeta}>Connect Google Drive to see this meeting’s notes and recording.</p>
      <div className={styles.choices}>
        <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.primary}`} onClick={onConnectDrive}>Connect Drive</MorphyButton>
        {ask}
      </div>
    </section> : null}
    {requestHere ? <div className={styles.files}>{files("notes")}</div> : null}
    {nothing && !driveMissing && !requestHere ? <section className={styles.section} aria-label="Notes and recording">
      <p className={styles.empty}>{ownMeeting ? "No notes or recordings were found for this meeting." : "No notes or recordings are shared with you for this meeting."}</p>
      {ask ? <div className={styles.choices}>{ask}</div> : null}
    </section> : null}
  </InsightsFrame>;
}
