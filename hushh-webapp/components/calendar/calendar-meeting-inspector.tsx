"use client";

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  AlertTriangle, Bell, Calendar, CheckCircle2, ChevronDown, ChevronRight,
  Copy, ExternalLink, MoreVertical, Pencil, Trash2, Users, X,
} from "@/components/icons";
import { DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PersonAvatar } from "@/components/app-ui/person-avatar";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { calendarDate, calendarResponse, meetingProvider } from "./calendar-schedule-presentation";
import { CalendarJoinLink } from "./calendar-join-link";
import { bookingInstant, bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { isCalendarEventEnded } from "@/lib/calendar/calendar-event-status";
import { upperMeridiem, zoneAbbreviation } from "@/lib/calendar/calendar-insights-library-model";
import { friendlyName } from "@/lib/calendar/calendar-invitation-model";
import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";
import { calendarHusshPerson, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import {
  eventInterval, isBusyMeeting, isCivilDate, occurrenceKey, rangeLabel, seriesKey, shiftDate, sortByStart, type ScheduleInterval,
} from "@/lib/calendar/calendar-schedule-model";
import { CalendarMeetingBriefContext } from "./calendar-meeting-brief-context";
import { cadenceLabel } from "./calendar-meeting-workspace";
import { readScheduleRange, readPrivateEventDetail, type CalendarEventDetail } from "@/lib/calendar/calendar-schedule-reads";
import { CacheService } from "@/lib/services/cache-service";
import { ACCOUNT_DOTS, accountSlot, clashesFor } from "@/lib/calendar/calendar-timeline-model";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import type { FollowupTask, ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import type {
  CalendarBoardAccount, CalendarBoardDay, CalendarBoardRange, CalendarEventSummary,
} from "@/lib/services/google-calendar-service";
import styles from "./calendar-meeting-dialog.module.css";

type Mode = "view" | "move" | "cancel";

const REMINDER_OPTIONS = [
  { value: "default-10", label: "Default · 10 min before" },
  { value: "5", label: "5 min before" },
  { value: "15", label: "15 min before" },
  { value: "30", label: "30 min before" },
  { value: "none", label: "No reminder" },
] as const;

/**
 * Whether the owner may move or cancel this meeting from the dialog: it has a time and an id, is still ahead,
 * was not declined or cancelled, and the owner manages it. Anything else stays read-only.
 */
export function canChangeMeeting(event: CalendarEventSummary, now: number, zone: string): boolean {
  const response = calendarResponse(event, event.account_email) ?? (event as { self_response?: string }).self_response;
  const dimmed = Boolean(event.decline_view) || response === "declined" || event.status === "cancelled";
  return Boolean(eventInterval(event) && event.id && !dimmed && !isCalendarEventEnded(event, now, zone) && (event.can_manage ?? event.organizer?.self));
}

/** Office things on a sage desk: notebook, pencil, pages, watch, pass and clipboard. */
export function MeetingHeaderIllustration() {
  return (
    <svg className={styles.headerArt} viewBox="0 0 460 112" preserveAspectRatio="xMidYMid slice" fill="none" aria-hidden="true">
      <rect width="460" height="112" fill="var(--md-banner-bg)" />
      {/* Open spiral notebook on left */}
      <g transform="translate(-8, -6)">
        <rect x="0" y="6" width="84" height="112" rx="8" fill="#FAFBF8" stroke="#D1DFD4" strokeWidth="1.5" />
        <line x1="16" y1="30" x2="64" y2="30" stroke="#C5D5C8" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="46" x2="58" y2="46" stroke="#C5D5C8" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="62" x2="62" y2="62" stroke="#C5D5C8" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="78" x2="48" y2="78" stroke="#C5D5C8" strokeWidth="2.5" strokeLinecap="round" />
        <line x1="16" y1="94" x2="54" y2="94" stroke="#C5D5C8" strokeWidth="2.5" strokeLinecap="round" />
      </g>
      {/* Green diagonal pencil */}
      <g transform="translate(64, -4) rotate(26)">
        <rect x="0" y="0" width="94" height="10" rx="3" fill="#B5D89B" stroke="#537A5A" strokeWidth="1.5" />
        <polygon points="94,0 108,5 94,10" fill="#F4DFB0" stroke="#537A5A" strokeWidth="1.5" />
        <polygon points="103,3.2 108,5 103,6.8" fill="#3B4D42" />
      </g>
      {/* Blue sticky notepad top center */}
      <g transform="translate(152, -10) rotate(32)">
        <rect x="0" y="0" width="54" height="46" rx="4" fill="#F2F6EE" stroke="#9EB8A5" strokeWidth="1.5" />
        <rect x="4" y="4" width="46" height="10" rx="2" fill="#8BB9DC" />
      </g>
      {/* Purple alarm clock */}
      <g transform="translate(106, 52)">
        <path d="M8 22L28 4L50 18L44 48L10 44Z" fill="#5D59B0" />
        <circle cx="28" cy="40" r="24" fill="#F8FAF8" stroke="#4D489E" strokeWidth="4" />
        <line x1="28" y1="40" x2="28" y2="26" stroke="#4D489E" strokeWidth="2.4" strokeLinecap="round" />
        <line x1="28" y1="40" x2="39" y2="44" stroke="#4D489E" strokeWidth="2.4" strokeLinecap="round" />
        <circle cx="28" cy="40" r="2.5" fill="#4D489E" />
      </g>
      {/* Mini card */}
      <g transform="translate(182, 66) rotate(-14)">
        <rect x="0" y="0" width="36" height="24" rx="4" fill="#FFFFFF" stroke="#B7CCB9" strokeWidth="1.2" />
        <rect x="5" y="6" width="10" height="10" rx="2" fill="#7D98B6" />
        <line x1="19" y1="9" x2="31" y2="9" stroke="#C7D3DC" strokeWidth="2" strokeLinecap="round" />
        <line x1="19" y1="15" x2="28" y2="15" stroke="#C7D3DC" strokeWidth="2" strokeLinecap="round" />
      </g>
      {/* Blue clipboard / folder right */}
      <g transform="translate(232, 34) rotate(16)">
        <rect x="0" y="0" width="84" height="96" rx="8" fill="#1D67B5" />
        <rect x="8" y="24" width="68" height="64" rx="4" fill="#F8FAFC" />
        <rect x="26" y="-6" width="32" height="14" rx="4" fill="#164E8A" />
      </g>
    </svg>
  );
}

function VideoCameraIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="6" width="14" height="12" rx="3" />
      <path d="m16 10 6-3v10l-6-3" />
    </svg>
  );
}

function fullDateTimeLine(interval: ScheduleInterval, zone: string): string {
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, weekday: "long", month: "long", day: "numeric",
  }).format(new Date(interval.start));
  const tzName = zoneAbbreviation(zone, interval.start);
  const range = upperMeridiem(rangeLabel(interval.start, interval.end, zone));
  return `${day} · ${range}${tzName ? ` ${tzName}` : ""}`;
}

function shortDateFormat(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC", day: "numeric", month: "short", year: "numeric",
  }).format(new Date(`${isoDate}T12:00:00Z`));
}

/**
 * Centered Meeting Detail Dialog (Screenshots 4 & 5) on Tablet/Laptop and bottom Sheet on Mobile.
 * Preserves live cross-calendar Move clash checks, 1-line Cancel review-first flow, real follow-ups
 * (`Still open` + `Mark done`), recurring series disclosure, and Mail/Drive-safe Meeting Brief preview.
 */
export function CalendarMeetingInspector({
  event,
  account,
  accountIds,
  zone,
  now,
  board,
  range,
  people,
  followups = [],
  taskActions = null,
  privateOwner = false,
  userId,
  getVaultOwnerToken,
  getIdToken,
  onChat,
  disabled,
  resolving = false,
  readDay,
  onClose,
  onReviewMove,
  onReviewCancel,
  children,
}: {
  event: CalendarEventSummary;
  account: CalendarBoardAccount | undefined;
  accountIds: string[];
  zone: string;
  now: number;
  board: CalendarBoardDay | null;
  range?: CalendarBoardRange | null;
  people?: CalendarHusshPeople;
  followups?: readonly FollowupTask[];
  taskActions?: ScheduleTaskActions | null;
  privateOwner?: boolean;
  userId: string;
  getIdToken: () => Promise<string>;
  getVaultOwnerToken?: () => string | null;
  onChat?: (prompt?: string) => void;
  disabled: boolean;
  resolving?: boolean;
  readDay?: (date: string, signal: AbortSignal) => Promise<CalendarBoardDay>;
  onClose: () => void;
  onReviewMove?: (slot: ScheduleInterval, trigger: HTMLButtonElement) => void;
  onReviewCancel?: (reason: string, trigger: HTMLButtonElement) => void;
  children?: ReactNode;
}) {
  const interval = useMemo(() => eventInterval(event), [event]);
  const email = account?.google_email || event.account_email || "";
  const ended = isCalendarEventEnded(event, now, zone);
  const canChange = !resolving && Boolean(onReviewMove && onReviewCancel) && canChangeMeeting(event, now, zone);
  const minutes = interval ? Math.round((interval.end - interval.start) / 60_000) : 0;
  const local = useMemo(() => interval ? bookingLocalFields(new Date(interval.start).toISOString(), zone) : null, [interval, zone]);
  const key = occurrenceKey(event);
  const ids = useId();

  // Enrich lean private-pod events with full attendees/conference/description without triggering OAuth.
  const [podDetail, setPodDetail] = useState<CalendarEventDetail["detail"] | null>(null);
  const tokenGetter = getIdToken;
  useEffect(() => {
    if (!privateOwner || !tokenGetter || !event.id || !local?.date) return;
    if (event.attendees?.length && event.conference_url && event.description) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await readPrivateEventDetail({
          firebaseIdToken: await tokenGetter(),
          id: event.id!,
          date: local.date,
          timeZone: zone,
          accountId: event.account_id || account?.account_id || "default",
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setPodDetail(result.detail);
      } catch {
        // Keep base event summary cleanly when single-event detail is unavailable.
      }
    })();
    return () => controller.abort();
  }, [privateOwner, tokenGetter, event.id, event.account_id, event.attendees?.length, event.conference_url, event.description, account?.account_id, local?.date, zone]);

  const conferenceUrl = event.conference_url || podDetail?.conference_url || null;
  const provider = meetingProvider({ ...event, conference_url: conferenceUrl, conference_name: event.conference_name || podDetail?.conference_name || null });
  const description = event.description || podDetail?.description || "";
  const htmlLink = safeMeetingUrl(event.html_link || podDetail?.html_link);
  const calendarLink = htmlLink && ["calendar.google.com", "www.google.com"].includes(new URL(htmlLink).hostname) ? htmlLink : null;
  const organizer = useMemo(
    () =>
      event.organizer ||
      (podDetail?.organizer
        ? {
            email: podDetail.organizer.email,
            displayName: podDetail.organizer.display_name,
            self: podDetail.organizer.self,
          }
        : undefined),
    [event.organizer, podDetail?.organizer],
  );
  const rawAttendees = useMemo(() => {
    if (event.attendees?.length) return event.attendees;
    if (podDetail?.attendees?.length) {
      return podDetail.attendees.map(person => ({
        email: person.email,
        display_name: person.display_name,
        response_status: person.response_status,
        self: person.self,
      }));
    }
    return [];
  }, [event.attendees, podDetail?.attendees]);

  // Build ordered guest list (Organizer first when known, then remaining attendees).
  const guests = useMemo(() => {
    const list: { key: string; name: string; email?: string; isOrganizer: boolean }[] = [];
    const seen = new Set<string>();
    const orgEmail = organizer?.email?.toLowerCase();
    if (organizer && (organizer.displayName || organizer.email)) {
      const k = orgEmail || "organizer";
      seen.add(k);
      list.push({
        key: k,
        name: friendlyName(organizer.email, organizer.displayName, true) || "Organizer",
        email: organizer.email,
        isOrganizer: true,
      });
    }
    for (const attendee of rawAttendees) {
      const attEmail = attendee.email?.toLowerCase() || "";
      if (attEmail && seen.has(attEmail)) continue;
      if (attEmail) seen.add(attEmail);
      const isOrg = Boolean(orgEmail && attEmail === orgEmail);
      list.push({
        key: attEmail || attendee.display_name || String(list.length),
        name: friendlyName(attendee.email, attendee.display_name, true) || "Guest",
        email: attendee.email ?? undefined,
        isOrganizer: isOrg,
      });
    }
    return list;
  }, [organizer, rawAttendees]);

  const guestCount = guests.length || (event.attendee_count ?? 0);
  const isRecurring = Boolean(event.recurring_event_id || podDetail?.is_recurring);
  const series = seriesKey(event);
  const [seriesOpen, setSeriesOpen] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const [instances, setInstances] = useState<CalendarEventSummary[]>([]);
  const token = useRef(getIdToken);
  useEffect(() => { token.current = getIdToken; });
  // Load surrounding recurring-series dates on demand (when expanding series or opening brief),
  // cached for 60s so opening the event inspector never triggers a redundant schedule/today refetch.
  const accountId = account?.account_id;
  useEffect(() => {
    if (!series || !local?.date || !accountId || (!seriesOpen && !briefOpen)) return;
    const day = local.date;
    const cacheKey = `calendar_inspector_series:${userId}:${accountId}:${day}:${zone}`;
    const cached = CacheService.getInstance().peek<CalendarEventSummary[]>(cacheKey);
    if (cached?.isFresh) {
      setInstances(cached.data);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void token.current().then(firebaseIdToken => readScheduleRange({
      firebaseIdToken, startDate: shiftDate(day, -14), endDate: shiftDate(day, 14), timeZone: zone,
      accounts: [{ account_id: accountId, google_email: email, connected: true }],
      signal, isEffectCurrent: () => !signal.aborted,
    })).then(result => {
      if (!signal.aborted) {
        const events = result.accounts.find(row => row.account_id === accountId)?.events ?? [];
        if (result.complete) CacheService.getInstance().set(cacheKey, events, 60_000);
        setInstances(events);
      }
    }).catch(() => { /* Keep the dates already on the Schedule. */ });
    return () => controller.abort();
  }, [series, local?.date, zone, accountId, email, userId, seriesOpen, briefOpen]);
  const family = useMemo(() => {
    if (!series) return [event];
    const visible = range?.accounts.find(row => row.account_id === accountId)?.events ?? [];
    const matches = [...visible, ...instances, event].filter(item =>
      seriesKey(item) === series && item.status !== "cancelled" && eventInterval(item));
    return sortByStart([...new Map(matches.map(item => [occurrenceKey(item), item])).values()]);
  }, [event, series, range, instances, accountId]);
  const cadence = isRecurring ? cadenceLabel(family, zone) : null;
  const seriesDates = family.flatMap(item => {
    const time = eventInterval(item);
    return time ? [{ key: occurrenceKey(item), day: calendarDate(time.start, zone),
      time: upperMeridiem(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(time.start)) }] : [];
  });
  const briefSource = ended ? event : family.filter(item =>
    isBusyMeeting(item, email) && (eventInterval(item)?.end ?? Infinity) <= now).at(-1);
  const openFollowups = followups.filter(task => {
    const saved = task.item.meetingFollowup;
    return !task.done && task.item.status === "pending" && saved &&
      (saved.series === (series ?? key) || (event.occurrence_ref && saved.occurrenceRef === event.occurrence_ref));
  });

  const [mode, setMode] = useState<Mode>("view");
  const [date, setDate] = useState(local?.date ?? "");
  const [time, setTime] = useState(local?.time ?? "");
  const [reason, setReason] = useState("");
  const [other, setOther] = useState<{ date: string; board: CalendarBoardDay | null } | null>(null);
  const [reminder, setReminder] = useState<string>("default-10");
  const briefPanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (briefOpen) briefPanel.current?.focus();
  }, [briefOpen]);
  const [completingId, setCompletingId] = useState<string | null>(null);

  const proposed = useMemo<{ slot: ScheduleInterval | null; problem: string | null }>(() => {
    if (!interval || !isCivilDate(date) || !/^\d{2}:\d{2}$/.test(time)) return { slot: null, problem: null };
    try {
      const start = Date.parse(bookingInstant(date, time, zone));
      return { slot: { start, end: start + minutes * 60_000 }, problem: null };
    } catch (failure) { return { slot: null, problem: failure instanceof Error ? failure.message : "Choose a valid time." }; }
  }, [interval, date, time, zone, minutes]);

  const sameDay = Boolean(board && board.date === date && board.time_zone === zone);
  useEffect(() => {
    if (mode !== "move" || sameDay || !readDay || !isCivilDate(date)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      readDay(date, controller.signal)
        .then(value => { if (!controller.signal.aborted) setOther({ date, board: value }); })
        .catch(() => { if (!controller.signal.aborted) setOther({ date, board: null }); });
    }, 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [mode, sameDay, date, readDay]);

  const source = sameDay ? board : other?.date === date ? other.board : null;
  const checking = mode === "move" && !sameDay && other?.date !== date && Boolean(readDay) && isCivilDate(date);
  const clashes = useMemo(() => proposed.slot && source ? clashesFor(source, proposed.slot, key) : [], [proposed.slot, source, key]);
  const past = Boolean(proposed.slot && proposed.slot.start <= now);
  const unchanged = Boolean(proposed.slot && interval && proposed.slot.start === interval.start);
  const verdict: { tone: "clear" | "clash" | "error" | "plain"; text: ReactNode } | null =
    mode !== "move" ? null
      : proposed.problem ? { tone: "error", text: proposed.problem }
        : past ? { tone: "error", text: "Choose a future time." }
          : checking ? { tone: "plain", text: "Checking every connected calendar…" }
            : clashes.length ? { tone: "clash", text: <ul>{clashes.slice(0, 2).map((clash, index) => <li key={index}>Overlaps {clash.title}{clash.accountEmail ? ` · ${clash.accountEmail}` : ""}</li>)}{clashes.length > 2 ? <li>and {clashes.length - 2} more</li> : null}</ul> }
              : !source || !source.complete ? { tone: "plain", text: "Not every calendar could be checked for that day. Review checks them again before anything changes." }
                : unchanged ? null : { tone: "clear", text: "Free on every connected calendar" };
  const reasonOk = reason.trim().length > 0 && !/[\r\n]/.test(reason);

  const headingText = resolving ? "Resolve overlapping meetings" : (event.title?.trim() || "Untitled meeting");
  const when = interval ? fullDateTimeLine(interval, zone) : "All day";
  const dotColor = ACCOUNT_DOTS[accountSlot(accountIds, event.account_id)] ?? "var(--app-accent)";
  const calendarOwnerName = organizer ? (friendlyName(organizer.email, organizer.displayName, true) || email) : (email || "Calendar");
  const calendarKind = calendarAccountKind(email);
  const reminderLabel = REMINDER_OPTIONS.find(opt => opt.value === reminder)?.label ?? REMINDER_OPTIONS[0].label;

  const copyDetails = async () => {
    const lines = [headingText, when, conferenceUrl ? `Link: ${conferenceUrl}` : "", guests.length ? `Guests: ${guests.map(g => g.name).join(", ")}` : ""].filter(Boolean).join("\n");
    try {
      await navigator.clipboard.writeText(lines);
      morphyToast.success("Meeting details copied.");
    } catch {
      morphyToast.error("Could not copy meeting details.");
    }
  };

  const completeFollowup = async (task: FollowupTask) => {
    if (!task.item.meetingFollowup || !taskActions) return;
    setCompletingId(task.id);
    try {
      await taskActions.completeFollowup({ id: task.id, title: task.title, followup: task.item.meetingFollowup });
      morphyToast.success("Marked done.");
    } catch {
      morphyToast.error("Could not update follow-up.");
    } finally {
      setCompletingId(null);
    }
  };

  const openChatBrief = () => {
    if (!onChat) return;
    onChat(`Prepare a concise meeting brief for "${headingText}" (${when})${guests.length ? ` with ${guests.map(g => g.name).join(", ")}` : ""}. Use only my already-connected Calendar, Mail, and Drive context; do not ask to connect any new service.`);
  };

  return (
    <div className={styles.dialogRoot} data-calendar-inspector data-calendar-meeting-dialog data-mode={mode}>
      {/* Illustrated sage-mint header banner with 4 circular dark-tinted action buttons */}
      <div className={styles.headerBanner}>
        <MeetingHeaderIllustration />
        <div className={styles.headerActions}>
          {canChange ? (
            <button
              type="button"
              className={styles.circleBtn}
              aria-label={`Edit ${headingText}`}
              disabled={disabled}
              onClick={() => setMode(current => current === "move" ? "view" : "move")}
            >
              <Pencil aria-hidden size={15} strokeWidth={1.9} />
            </button>
          ) : null}
          {canChange ? (
            <button
              type="button"
              className={styles.circleBtn}
              aria-label={`Cancel ${headingText}`}
              disabled={disabled}
              onClick={() => setMode(current => current === "cancel" ? "view" : "cancel")}
            >
              <Trash2 aria-hidden size={15} strokeWidth={1.9} />
            </button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className={styles.circleBtn} aria-label="More meeting options">
                <MoreVertical aria-hidden size={15} strokeWidth={1.9} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" data-one-type-scale="16-14-12">
              <DropdownMenuItem onSelect={() => void copyDetails()}>
                <Copy aria-hidden size={14} className="mr-2" />Copy meeting details
              </DropdownMenuItem>
              {safeMeetingUrl(htmlLink) ? (
                <DropdownMenuItem onSelect={() => window.open(htmlLink!, "_blank", "noopener,noreferrer")}>
                  <ExternalLink aria-hidden size={14} className="mr-2" />Open in Google Calendar
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            type="button"
            className={styles.circleBtn}
            aria-label="Close meeting details"
            onClick={onClose}
          >
            <X aria-hidden size={15} strokeWidth={2} />
          </button>
        </div>
      </div>

      {/* Scrollable white body */}
      <div className={styles.body}>
        {/* Title & schedule */}
        <div className={styles.row}>
          <span className={styles.rowIcon} aria-hidden="true">
            <span className={styles.colorSquare} style={{ "--dot": dotColor } as CSSProperties} />
          </span>
          <div className={styles.titleBlock}>
            <DialogTitle className={styles.title}>{headingText}</DialogTitle>
            <p className={styles.subtitle}>{when}</p>
            {isRecurring ? <p className={styles.muted}>{cadence ?? "Recurring"}</p> : null}
            {ended ? <p className={styles.muted}>Ended</p> : null}
          </div>
        </div>

        {/* Video Conferencing Block */}
        {!resolving && conferenceUrl && !ended ? (
          <div className={styles.row}>
            <span className={`${styles.rowIcon} ${styles.meetIcon}`} aria-hidden="true">
              <VideoCameraIcon />
            </span>
            <div className={styles.meetBlock}>
              <CalendarJoinLink
                url={conferenceUrl}
                accountEmail={email}
                label={provider ? `Join with ${provider}` : "Join meeting"}
                className={styles.joinBtn}
              >
                {provider ? `Join with ${provider}` : "Join meeting"}
              </CalendarJoinLink>
              <p className={styles.muted}>Meeting room · Preview</p>
            </div>
          </div>
        ) : null}

        {/* Guests List */}
        {!resolving && guestCount > 0 ? (
          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true">
              <Users size={17} strokeWidth={1.75} />
            </span>
            <div>
              <p className={styles.guestsHeader}>{guestCount} {guestCount === 1 ? "guest" : "guests"}</p>
              {guests.length ? (
                <ul className={styles.guestList}>
                  {guests.map(guest => {
                    const photo = guest.email && people ? calendarHusshPerson(people, guest.email)?.photoUrl ?? null : null;
                    return (
                      <li key={guest.key} className={styles.guestRow}>
                        <PersonAvatar fallback="initials" className={styles.guestAvatar} name={guest.name} email={guest.email} photoUrl={photo} />
                        <span className={styles.guestCopy}>
                          <span className={styles.guestName}>{guest.name}</span>
                          {guest.isOrganizer ? <span className={styles.guestRole}>Organizer</span> : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Reminder Row */}
        {!resolving ? (
          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true">
              <Bell size={17} strokeWidth={1.75} />
            </span>
            <div className={styles.reminderRow}>
              <span className={styles.rowLabel}>Reminder</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={styles.reminderTrigger} aria-label="Change reminder">
                    <span>{reminderLabel}</span>
                    <ChevronDown aria-hidden size={14} strokeWidth={2} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" data-one-type-scale="16-14-12">
                  <DropdownMenuRadioGroup value={reminder} onValueChange={setReminder}>
                    {REMINDER_OPTIONS.map(opt => (
                      <DropdownMenuRadioItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {reminder !== "default-10" ? (
              <p className={styles.subtitle} role="status">
                Preview only. {calendarLink
                  ? <a href={calendarLink} target="_blank" rel="noopener noreferrer">Set this reminder in Google Calendar</a>
                  : "Set this reminder in Google Calendar."}
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Calendar Ownership Row */}
        {!resolving ? (
          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true">
              <Calendar size={17} strokeWidth={1.75} />
            </span>
            <div className={styles.titleBlock}>
              <span className={styles.rowLabel}>{calendarOwnerName}</span>
              <p className={styles.muted}>Organizer&apos;s calendar · {calendarKind}{email && email !== calendarOwnerName ? ` · ${email}` : ""}</p>
            </div>
          </div>
        ) : null}

        {/* Still open follow-ups (Screenshot 5) */}
        {!resolving && openFollowups.length > 0 ? (
          <section className={styles.stillOpen} aria-label="Still open follow-ups">
            <h4 className={styles.sectionHeading}>Still open</h4>
            <ul className={styles.followupList}>
              {openFollowups.map(task => {
                const meta = [
                  task.item.meetingFollowup?.ownerQuote || "You",
                  task.item.date ? `Due ${shortDateFormat(task.item.date)}` : "",
                  task.item.meetingFollowup?.date ? `From ${shortDateFormat(task.item.meetingFollowup.date)}` : "",
                ].filter(Boolean).join(" · ");
                return (
                  <li key={task.id} className={styles.followupItem}>
                    <div className={styles.followupCopy}>
                      <span className={styles.followupTitle}>{task.title}</span>
                      {meta ? <span className={styles.followupMeta}>{meta}</span> : null}
                    </div>
                    <button
                      type="button"
                      className={styles.markDoneBtn}
                      disabled={!taskActions || completingId === task.id}
                      onClick={() => void completeFollowup(task)}
                    >
                      {completingId === task.id ? "Saving…" : "Mark done"}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {/* Recurring series disclosure (Screenshot 5) */}
        {!resolving && isRecurring ? (
          <div>
            <button
              type="button"
              className={styles.seriesTrigger}
              aria-expanded={seriesOpen}
              onClick={() => setSeriesOpen(open => !open)}
            >
              {seriesOpen ? <ChevronDown aria-hidden size={14} strokeWidth={2.2} /> : <ChevronRight aria-hidden size={14} strokeWidth={2.2} />}
              <span>{cadence ?? "Recurring"} series · {Math.max(seriesDates.length, 1)} {Math.max(seriesDates.length, 1) === 1 ? "date" : "dates"}</span>
            </button>
            {seriesOpen ? (
              <ul className={styles.seriesList}>
                {seriesDates.map(instance => (
                  <li key={instance.key} aria-current={instance.key === key ? "date" : undefined}>{shortDateFormat(instance.day)} · {instance.time}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {/* Action pills row (Screenshot 5) */}
        {!resolving && mode === "view" ? (
          <div className={styles.actionPills}>
            <button type="button" className={styles.pillPrimary} onClick={() => setBriefOpen(open => !open)}>
              Prep brief
            </button>
            {canChange ? (
              <>
                <button type="button" className={styles.pillSoft} disabled={disabled} onClick={() => setMode("move")}>
                  Edit this one
                </button>
                {isRecurring && calendarLink ? (
                  <a className={styles.pillSoft} href={calendarLink} target="_blank" rel="noopener noreferrer" aria-label="Edit all in Google Calendar">
                    Edit all <ExternalLink aria-hidden size={12} />
                  </a>
                ) : null}
                {isRecurring ? (
                  <button type="button" className={styles.pillSoft} disabled={disabled} onClick={() => setMode("cancel")}>
                    {cadence === "Weekly" ? "Skip this week" : "Skip this meeting"}
                  </button>
                ) : null}
                <button type="button" className={styles.pillSoft} disabled={disabled} aria-label={`Move ${headingText}`} onClick={() => setMode("move")}>
                  Move
                </button>
              </>
            ) : null}
          </div>
        ) : null}

        {/* Calendar-backed Meeting Brief preview (zero OAuth prompts when Mail/Drive not connected) */}
        {!resolving && briefOpen ? (
          <section ref={briefPanel} tabIndex={-1} className={styles.briefCard} aria-label="Meeting brief">
            <div className={styles.briefCardHead}>
              <strong>Meeting brief</strong>
              <button type="button" className={styles.viewBriefBtn} onClick={() => setBriefOpen(false)}>Hide</button>
            </div>
            <p>{headingText} · {when}</p>
            {guests.length ? <p>Attendees: {guests.map(g => g.name).join(", ")}</p> : null}
            {description.trim() ? <p>Agenda: {description.trim().slice(0, 280)}</p> : <p>No agenda notes on this invite yet.</p>}
            {openFollowups.length ? <p>{openFollowups.length} open {openFollowups.length === 1 ? "follow-up" : "follow-ups"} carried into this meeting.</p> : null}
            {account ? <CalendarMeetingBriefContext key={JSON.stringify([userId, account.account_id, account.google_email, event.title, organizer?.email])}
              userId={userId} account={account}
              event={{ ...event, organizer }} source={briefSource} zone={zone} getIdToken={getIdToken}
              getVaultOwnerToken={getVaultOwnerToken} /> : null}
            {onChat ? (
              <div className={styles.briefCardActions}>
                <button type="button" className={styles.pillPrimary} onClick={openChatBrief}>
                  Ask One for deeper brief
                </button>
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Inline Move form */}
        {canChange && mode === "move" ? (
          <form className={styles.form} aria-label="Move meeting" onSubmit={submit => {
            submit.preventDefault();
            const submitter = (submit.nativeEvent as SubmitEvent).submitter;
            if (proposed.slot && submitter instanceof HTMLButtonElement) onReviewMove?.(proposed.slot, submitter);
          }}>
            <div className={styles.formRow}>
              <label className={styles.field} htmlFor={`${ids}-date`}>
                Date
                <input id={`${ids}-date`} type="date" value={date} min={calendarDate(now, zone)} onChange={change => setDate(change.target.value)} />
              </label>
              <label className={styles.field} htmlFor={`${ids}-time`}>
                Start
                <input id={`${ids}-time`} type="time" step={300} value={time} onChange={change => setTime(change.target.value)} />
              </label>
            </div>
            {verdict ? (
              <div className={styles.verdict} data-tone={verdict.tone} role="status">
                {verdict.tone === "clear" ? <CheckCircle2 aria-hidden size={14} strokeWidth={1.75} /> : verdict.tone === "clash" || verdict.tone === "error" ? <AlertTriangle aria-hidden size={14} strokeWidth={1.75} /> : null}
                <span>{verdict.text}</span>
              </div>
            ) : null}
            <div className={styles.formActions}>
              <button type="button" className={styles.pillSoft} onClick={() => setMode("view")}>Back</button>
              <button
                type="submit"
                className={styles.pillPrimary}
                aria-haspopup="dialog"
                disabled={disabled || !proposed.slot || past || unchanged || checking || clashes.length > 0}
              >
                Move meeting
              </button>
            </div>
          </form>
        ) : null}

        {/* Inline Cancel form */}
        {canChange && mode === "cancel" ? (
          <form className={styles.form} aria-label="Cancel meeting" onSubmit={submit => {
            submit.preventDefault();
            const submitter = (submit.nativeEvent as SubmitEvent).submitter;
            if (reasonOk && submitter instanceof HTMLButtonElement) onReviewCancel?.(reason.trim(), submitter);
          }}>
            <label className={styles.field} htmlFor={`${ids}-reason`}>
              Reason for cancelling
              <input
                id={`${ids}-reason`}
                type="text"
                value={reason}
                maxLength={240}
                required
                autoFocus
                placeholder="One line, shown in Insights"
                onChange={change => setReason(change.target.value)}
              />
            </label>
            <div className={styles.formActions}>
              <button type="button" className={styles.pillSoft} onClick={() => setMode("view")}>Keep meeting</button>
              <button type="submit" className={styles.pillRose} aria-haspopup="dialog" disabled={disabled || !reasonOk}>
                Cancel meeting
              </button>
            </div>
          </form>
        ) : null}

        {children ? <div className={styles.extra}>{children}</div> : null}
      </div>

      {/* Sticky soft-blue brief bar inside dialog bottom (Screenshots 4 & 5) */}
      {!resolving ? (
        <div className={styles.stickyBrief}>
          <span className={styles.stickyBriefLeft}>
            <HushhMark aria-hidden="true" className="h-5 w-5" />
            <span>Your meeting brief is ready.</span>
          </span>
          <button type="button" className={styles.viewBriefBtn} onClick={() => setBriefOpen(open => !open)}>
            {briefOpen ? "Hide brief" : "View brief"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
