"use client";

import { emailHtmlToText } from "@/lib/mail/email-html";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronUp, Clock,
  Copy, ExternalLink, MoreVertical, Pencil, Users, X,
} from "@/components/icons";
import { DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { calendarDate, calendarResponse, meetingProvider } from "./calendar-schedule-presentation";
import { CalendarGuestAvatar } from "./calendar-guest-avatar";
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
import { CalendarMeetingReply } from "./calendar-meeting-reply";
import { ownsMeeting, type MeetingAnswer } from "@/lib/calendar/calendar-meeting-reply";
import { REMINDER_CHOICES, reminderChoice, setReminderChoice } from "@/lib/calendar/calendar-reminders";
import { readScheduleRange, readPrivateEventDetail, type CalendarEventDetail } from "@/lib/calendar/calendar-schedule-reads";
import { CacheService } from "@/lib/services/cache-service";
import { clashesFor } from "@/lib/calendar/calendar-timeline-model";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import type { FollowupTask, ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import type {
  CalendarBoardAccount, CalendarBoardDay, CalendarBoardRange, CalendarEventSummary,
} from "@/lib/services/google-calendar-service";
import { CANCEL_GUEST_NOTE, NO_CANCEL_REASON } from "./calendar-cancel-copy";
import { MeetingBellIcon, MeetingBinIcon, MeetingCalendarIcon, MeetingCopyIcon, MeetingVideoIcon } from "./calendar-meeting-icons";
import styles from "./calendar-meeting-dialog.module.css";

type Mode = "view" | "move" | "cancel";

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
    <svg className={styles.headerArt} viewBox="0 0 1000 312" preserveAspectRatio="xMidYMid slice" fill="none" aria-hidden="true">
      <rect width="1000" height="312" fill="var(--md-banner-bg)" />
      {/* Open notebook page on the left */}
      <path d="M0 0H76L187 279 92 312H0Z" fill="#B0CDB5" />
      <path d="M0 0H65L175 275 75 312H0Z" fill="#FDF9EC" />
      <path d="M18 30L80 302" stroke="#E2DCAB" strokeWidth="4" />
      <path d="M0 139l12-3M0 180l15-5M0 193l25-7M0 207l30-10M0 218l30-9M0 230l23-7M0 242l35-12" stroke="#B7CBBD" strokeWidth="5" />
      <path d="M75 208l26-9" stroke="#5A9BD5" strokeWidth="4" />
      {/* Stack of pages at the top */}
      <path d="M318 0L445 119 548 0Z" fill="#BFDAC4" />
      <path d="M336 0L445 103 540 0Z" fill="#FCF8EA" />
      <path d="M340 0l107 101M350 0l101 96M360 0l95 91" stroke="#B4AD7A" strokeWidth="2" />
      <path d="M451 63L483 26" stroke="#74B0E5" strokeWidth="17" />
      {/* Striped pencil */}
      <path d="M50 0H112L297 82 333 111 286 103Z" fill="#E3EEC0" />
      <path d="M94 0H112L297 82 293 89Z" fill="#B7D48C" />
      <path d="M70 0H94L293 89 289 97Z" fill="#84A462" />
      <path d="M50 0L286 103M112 0L297 82" stroke="#2B2F5E" strokeWidth="3" />
      <path d="M297 82L333 111 286 103Z" fill="#FDF6DF" />
      <path d="M321 101L333 111 317 108Z" fill="#2B2F5E" />
      {/* Watch */}
      <circle cx="312" cy="282" r="78" fill="#C0DBC3" />
      <path d="M205 152L266 140 285 205 222 218Z" fill="#6BADDE" />
      <path d="M256 141L297 162 282 190Z" fill="#3F3688" />
      <path d="M297 162C322 176 320 210 292 222L282 190Z" fill="#B6AC62" />
      <rect x="182" y="262" width="14" height="22" transform="rotate(-10 189 273)" fill="#2E2C6E" />
      <circle cx="265" cy="265" r="62" fill="#FEFCF0" stroke="#433891" strokeWidth="14" />
      <path d="M217 275A49 49 0 0 1 254 217" stroke="#5FA8D8" strokeWidth="3" />
      <path d="M256 219L265 265 233 276" stroke="#A8C8B4" strokeWidth="4" />
      <circle cx="265" cy="265" r="5" fill="#B5B35C" />
      {/* Pass card */}
      <path d="M354 216L437 201 445 254 362 268Z" fill="#FEFBEE" />
      <path d="M361 220L389 215 394 244 366 249Z" fill="#9FC7B8" />
      <path d="M366 255l27-5M367 262l15-3" stroke="#4F8FD0" strokeWidth="3" />
      <path d="M414 212L433 209 435 221 416 224ZM392 203L400 202 402 217 394 218Z" fill="#3F3688" />
      {/* Clipboard */}
      <path d="M513 183L645 232 621 312H470Z" fill="#FDF9EC" stroke="#B9B27C" strokeWidth="3" />
      <path d="M545 194L643 231 636 247Z" fill="#7FB2E8" />
      <path d="M495 147L679 215 668 247 480 179Z" fill="#3C79C3" />
      <path d="M538 163L547 150 622 178 620 193Z" fill="#3C79C3" />
      <path d="M561 169l45 17" stroke="#2C3A7A" strokeWidth="9" strokeLinecap="round" />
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
 * The meeting window: one centred dialog on every screen size.
 * Preserves live cross-calendar Move clash checks, 1-line Cancel review-first flow, real follow-ups
 * (`Still open` + `Mark done`), recurring series disclosure, and Mail/Drive-safe Meeting Brief preview.
 */
export function CalendarMeetingInspector({
  event,
  account,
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
  onEdit,
  onAnswered,
  onConnectMail,
  children,
}: {
  event: CalendarEventSummary;
  account: CalendarBoardAccount | undefined;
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
  /** Open the full edit form, with the meeting's own words and guests. Organisers only. */
  onEdit?: (details: { description: string; location: string; attendees: string[] }, trigger: HTMLButtonElement) => void;
  onAnswered?: (answer: MeetingAnswer) => void;
  onConnectMail?: () => Promise<void>;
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
  const [detailFailed, setDetailFailed] = useState(false);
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
        if (!controller.signal.aborted) setDetailFailed(true);
      }
    })();
    return () => controller.abort();
  }, [privateOwner, tokenGetter, event.id, event.account_id, event.attendees?.length, event.conference_url, event.description, account?.account_id, local?.date, zone]);

  // A private day lists no guests, so Edit waits for them: saving a list never seen would drop everyone.
  const guestsKnown = !privateOwner || Boolean(event.attendees?.length) || Boolean(podDetail && !podDetail.attendees_omitted);
  const editOff = disabled || (Boolean(onEdit) && !guestsKnown);
  const conferenceUrl = event.conference_url || podDetail?.conference_url || null;
  const provider = meetingProvider({ ...event, conference_url: conferenceUrl, conference_name: event.conference_name || podDetail?.conference_name || null });
  const description = event.description || podDetail?.description || "";
  const htmlLink = safeMeetingUrl(event.html_link || podDetail?.html_link);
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

  // Build ordered guest list (Organizer first when known, then remaining attendees) preserving RSVP status and self.
  const guests = useMemo(() => {
    type GuestRow = { key: string; name: string; email?: string; isOrganizer: boolean; isSelf: boolean; responseStatus?: string };
    const list: GuestRow[] = [];
    const seen = new Set<string>();
    const orgEmail = organizer?.email?.toLowerCase();
    const attendeeByEmail = new Map<string, (typeof rawAttendees)[number]>();
    for (const attendee of rawAttendees) {
      const ae = attendee.email?.toLowerCase();
      if (ae) attendeeByEmail.set(ae, attendee);
    }
    if (organizer && (organizer.displayName || organizer.email)) {
      const k = orgEmail || "organizer";
      seen.add(k);
      const matched = orgEmail ? attendeeByEmail.get(orgEmail) : undefined;
      list.push({
        key: k,
        name: friendlyName(organizer.email, organizer.displayName, true) || "Organizer",
        email: organizer.email,
        isOrganizer: true,
        isSelf: Boolean(organizer.self || (matched as { self?: boolean } | undefined)?.self || (email && orgEmail === email.toLowerCase())),
        responseStatus: matched?.response_status ?? "accepted",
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
        isSelf: Boolean((attendee as { self?: boolean }).self || (email && attEmail === email.toLowerCase())),
        responseStatus: attendee.response_status ?? "needsAction",
      });
    }
    return list;
  }, [organizer, rawAttendees, email]);

  const rsvpSummary = useMemo(() => {
    let yes = 0, no = 0, awaiting = 0;
    for (const g of guests) {
      if (g.responseStatus === "accepted") yes++;
      else if (g.responseStatus === "declined") no++;
      else awaiting++;
    }
    return [yes ? `${yes} yes` : "", no ? `${no} no` : "", awaiting ? `${awaiting} awaiting` : ""].filter(Boolean).join(", ");
  }, [guests]);
  const otherGuests = useMemo(() => guests.filter(g => !g.isSelf), [guests]);
  const affectedGuestsLabel = otherGuests.length === 0
    ? ""
    : otherGuests.length === 1
      ? otherGuests[0]!.name
      : otherGuests.length === 2
        ? `${otherGuests[0]!.name} and ${otherGuests[1]!.name}`
        : `${otherGuests[0]!.name} and ${otherGuests.length - 1} others`;

  const guestCount = guests.length || (event.attendee_count ?? 0);
  const series = seriesKey(event);
  const [briefOpen, setBriefOpen] = useState(false);
  const agenda = useMemo(() => {
    if (!briefOpen) return "";
    const text = /<[a-z][^>]*>/i.test(description) ? emailHtmlToText(description) : description;
    return text.trim().slice(0, 180);
  }, [briefOpen, description]);
  const [instances, setInstances] = useState<CalendarEventSummary[]>([]);
  const token = useRef(getIdToken);
  useEffect(() => { token.current = getIdToken; });
  // Load surrounding recurring-series dates only when the brief opens,
  // cached for 60s so opening a meeting never triggers a redundant schedule/today refetch.
  const accountId = account?.account_id;
  useEffect(() => {
    if (!series || !local?.date || !accountId || !briefOpen) return;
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
  }, [series, local?.date, zone, accountId, email, userId, briefOpen]);
  const family = useMemo(() => {
    if (!series) return [event];
    const visible = range?.accounts.find(row => row.account_id === accountId)?.events ?? [];
    const matches = [...visible, ...instances, event].filter(item =>
      seriesKey(item) === series && item.status !== "cancelled" && eventInterval(item));
    return sortByStart([...new Map(matches.map(item => [occurrenceKey(item), item])).values()]);
  }, [event, series, range, instances, accountId]);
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
  const [reminder, setReminder] = useState<string>(() => reminderChoice(key));
  const [guestsOpen, setGuestsOpen] = useState(false);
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

  const headingText = resolving ? "Resolve overlapping meetings" : (event.title?.trim() || "Untitled meeting");
  const when = interval ? fullDateTimeLine(interval, zone) : "All day";
  const calendarOwnerName = organizer ? (friendlyName(organizer.email, organizer.displayName, true) || email) : (email || "Calendar");
  const calendarKind = calendarAccountKind(email);
  const reminderLabel = REMINDER_CHOICES.find(option => option.value === reminder)?.label ?? REMINDER_CHOICES[0].label;
  const chooseReminder = (value: string) => {
    setReminder(value);
    const chosen = REMINDER_CHOICES.find(option => option.value === value);
    if (interval) {
      setReminderChoice(userId, {
        key,
        title: headingText,
        startAt: interval.start,
        endAt: interval.end,
        joinUrl: conferenceUrl,
        accountEmail: email,
        guestNames: otherGuests.map(g => g.name),
        guestCount: otherGuests.length,
        canManage: canChange,
        eventId: event.id ?? undefined,
        date: local?.date,
      }, value);
    }
    morphyToast.success(value === "none" ? "Reminder turned off." : `Reminder updated to ${(chosen?.label ?? value).replace(/^Default · /, "")}.`);
  };
  const mine = rawAttendees.find(person => (person as { self?: boolean }).self || (email && person.email?.toLowerCase() === email.toLowerCase()));
  const answered = calendarResponse(event, email) ?? (event as { self_response?: string }).self_response ?? mine?.response_status;
  const isDeclined = Boolean(event.decline_view) || answered === "declined" || event.status === "cancelled";
  const canReply = !resolving && !ended && event.status !== "cancelled" && Boolean(local) && !ownsMeeting(event, email) && !organizer?.self && Boolean(mine || event.can_decline);
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(conferenceUrl ?? "");
      morphyToast.success("Link copied.");
    } catch {
      morphyToast.error("Couldn't copy the link.");
    }
  };
  const edit = (button: HTMLButtonElement) => {
    if (!onEdit) { setMode("move"); return; }
    onEdit({ description, location: event.location || podDetail?.location || "", attendees: rawAttendees
      .filter(person => person.email && !(person as { self?: boolean }).self && person.email.toLowerCase() !== organizer?.email?.toLowerCase())
      .map(person => person.email!.toLowerCase()) }, button);
  };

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
      {mode === "view" ? (
        <div className={styles.headerBanner}>
          <MeetingHeaderIllustration />
        </div>
      ) : null}
      <div className={styles.compactHeader}>
        <div className={styles.compactHeaderMain}>
          <span className={`${styles.rowIcon} ${styles.titleIcon}`} aria-hidden="true">
            <MeetingCalendarIcon size={20} />
          </span>
          <div className={styles.titleBlock}>
            <DialogTitle className={styles.title}>{headingText}</DialogTitle>
            <p className={styles.subtitle}>{when}</p>
            {ended ? <p className={styles.muted}>Ended</p> : isDeclined ? <p className={styles.muted}>Declined</p> : null}
          </div>
        </div>
        <div className={styles.compactHeaderActions}>
          {canChange ? (
            <button
              type="button"
              className={styles.compactCircleBtn}
              aria-label={`Edit ${headingText}`}
              title="Edit meeting"
              disabled={editOff}
              onClick={click => edit(click.currentTarget)}
            >
              <Pencil aria-hidden size={15} strokeWidth={1.9} />
            </button>
          ) : null}
          {canChange ? (
            <button
              type="button"
              className={styles.compactCircleBtn}
              aria-label={`Cancel ${headingText}`}
              title="Cancel meeting"
              disabled={disabled}
              onClick={() => setMode(current => current === "cancel" ? "view" : "cancel")}
            >
              <MeetingBinIcon />
            </button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className={styles.compactCircleBtn} aria-label="More meeting options" title="More options">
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
            className={styles.compactCircleBtn}
            aria-label="Close meeting details"
            title="Close"
            onClick={onClose}
          >
            <X aria-hidden size={15} strokeWidth={2} />
          </button>
        </div>
      </div>

      {/* Scrollable white body */}
      <div className={styles.body}>
        {canReply && local ? <CalendarMeetingReply key={key} organizerEmail={organizer?.email ?? null}
          current={answered === "accepted" || answered === "declined" || answered === "tentative" ? answered : null} disabled={disabled}
          target={{ userId, accountId: event.account_id || account?.account_id || "default", accountEmail: email, event, date: local.date, zone, getIdToken, getVaultOwnerToken }}
          onAnswered={answer => onAnswered?.(answer)} onConnectMail={onConnectMail} /> : null}

        {/* Video Conferencing Block */}
        {!resolving && conferenceUrl && !ended ? (
          <div className={styles.meetRow}>
            <span className={`${styles.rowIcon} ${styles.meetIcon}`} aria-hidden="true">
              <MeetingVideoIcon />
            </span>
            <div className={styles.meetBlock}>
              <CalendarJoinLink
                url={conferenceUrl}
                accountEmail={email}
                label={provider ? `Join with ${provider}` : "Join meeting"}
                className={isDeclined ? styles.joinBtnDeclined : styles.joinBtn}
              >
                {provider ? `Join with ${provider}` : "Join meeting"}
              </CalendarJoinLink>
              <p className={styles.muted}>{conferenceUrl.replace(/^https:\/\//, "")}</p>
            </div>
            <button type="button" className={styles.copyBtn} aria-label="Copy meeting link" title="Copy meeting link" onClick={() => void copyLink()}>
              <MeetingCopyIcon />
            </button>
          </div>
        ) : null}

        {/* Guests stay folded until asked for. */}
        {!resolving && guestCount > 0 ? (
          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true">
              <Users size={17} strokeWidth={1.75} />
            </span>
            <div>
              <button type="button" className={styles.guestsToggle} aria-expanded={guestsOpen} disabled={!guests.length} onClick={() => setGuestsOpen(open => !open)}>
                <span>{guestCount} {guestCount === 1 ? "guest" : "guests"}{rsvpSummary ? <span className={styles.rsvpSummary}> · {rsvpSummary}</span> : null}</span>
                {guests.length ? (guestsOpen ? <ChevronUp aria-hidden size={16} /> : <ChevronDown aria-hidden size={16} />) : null}
              </button>
              {guestsOpen ? (
                <ul className={styles.guestList}>
                  {guests.map(guest => {
                    const photo = guest.email && people ? calendarHusshPerson(people, guest.email)?.photoUrl ?? null : null;
                    const status = guest.responseStatus === "accepted" ? "accepted" : guest.responseStatus === "declined" ? "declined" : guest.responseStatus === "tentative" ? "tentative" : "needsAction";
                    const statusLabel = status === "accepted" ? "Yes" : status === "declined" ? "No" : status === "tentative" ? "Maybe" : "Awaiting";
                    return (
                      <li key={guest.key} className={styles.guestRow}>
                        <CalendarGuestAvatar className={styles.guestAvatar} name={guest.name} email={guest.email} photoUrl={photo} />
                        <span className={styles.guestCopy}>
                          <span className={styles.guestName}>{guest.name}{guest.isSelf ? " (You)" : ""}</span>
                          {guest.isOrganizer ? <span className={styles.guestRole}>Organizer</span> : null}
                        </span>
                        <span className={styles.rsvpBadge} data-status={status}>
                          {status === "accepted" ? <Check aria-hidden size={12} /> : status === "declined" ? <X aria-hidden size={12} /> : <Clock aria-hidden size={12} />}
                          {statusLabel}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Reminder: a pop-up in One, no sound. */}
        {!resolving && !ended && interval ? (
          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true">
              <MeetingBellIcon />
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
                  <DropdownMenuRadioGroup value={reminder} onValueChange={chooseReminder}>
                    {REMINDER_CHOICES.map(option => (
                      <DropdownMenuRadioItem key={option.value} value={option.value}>
                        {option.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        ) : null}

        {/* Calendar Ownership Row */}
        {!resolving ? (
          <div className={styles.row}>
            <span className={styles.rowIcon} aria-hidden="true">
              <MeetingCalendarIcon />
            </span>
            <div className={styles.titleBlock}>
              <span className={styles.rowLabel}>{calendarOwnerName}</span>
              <p className={styles.muted}>{calendarKind}{email && email !== calendarOwnerName ? ` · ${email}` : ""}</p>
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

        {/* Action pills row (Screenshot 5) */}
        {!resolving && mode === "view" ? (
          <div className={styles.actionPills}>
            <button type="button" className={styles.pillPrimary} onClick={() => setBriefOpen(open => !open)}>
              Prep brief
            </button>
            {canChange ? (
              <>
                {onEdit ? (
                  <button type="button" className={styles.pillSoft} disabled={editOff} onClick={click => edit(click.currentTarget)}>
                    Edit
                  </button>
                ) : null}
                <button type="button" className={styles.pillSoft} disabled={disabled} aria-label={`Move ${headingText}`} onClick={() => setMode("move")}>
                  Move
                </button>
                <button type="button" className={styles.pillSoft} disabled={disabled} onClick={() => setMode("cancel")}>
                  Skip this meeting
                </button>
              </>
            ) : null}
          </div>
        ) : null}

        {canChange && onEdit && !guestsKnown && (detailFailed || podDetail) && mode === "view"
          ? <p className={styles.muted} role="status">Guest list unavailable, so Edit is off.</p> : null}

        {/* Consolidated Meeting Brief */}
        {!resolving && briefOpen && !isDeclined && mode === "view" ? (
          <section ref={briefPanel} tabIndex={-1} className={styles.briefCard} aria-label="Meeting brief">
            <div className={styles.briefCardHead}>
              <strong>Prep brief</strong>
              <button type="button" className={styles.viewBriefBtn} onClick={() => setBriefOpen(false)}>Hide</button>
            </div>
            <ul>
              {agenda ? <li>{agenda}</li> : null}
              {openFollowups.length ? <li>{openFollowups.length} open {openFollowups.length === 1 ? "follow-up" : "follow-ups"} from earlier meetings.</li> : null}
              {rsvpSummary ? <li>RSVPs: {rsvpSummary}.</li> : null}
            </ul>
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
            {interval && proposed.slot ? (
              <p className={styles.movePreview}>
                {upperMeridiem(rangeLabel(interval.start, interval.end, zone))} → {new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short" }).format(new Date(proposed.slot.start))} · {upperMeridiem(rangeLabel(proposed.slot.start, proposed.slot.end, zone))}
              </p>
            ) : null}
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
            if (submitter instanceof HTMLButtonElement) onReviewCancel?.(reason.trim() || NO_CANCEL_REASON, submitter);
          }}>
            {affectedGuestsLabel ? (
              <p className={styles.cancelAffected}>This cancels the meeting and notifies <strong>{affectedGuestsLabel}</strong>.</p>
            ) : (
              <p className={styles.cancelAffected}>This removes the meeting from your calendar.</p>
            )}
            <label className={styles.field} htmlFor={`${ids}-reason`}>
              Reason (optional)
              <input
                id={`${ids}-reason`}
                type="text"
                value={reason}
                maxLength={240}
                autoFocus
                aria-describedby={`${ids}-cancel-note`}
                placeholder="For you, shown in Insights"
                onChange={change => setReason(change.target.value)}
              />
            </label>
            <p id={`${ids}-cancel-note`} className={styles.muted}>{CANCEL_GUEST_NOTE}</p>
            <div className={styles.formActions}>
              <button type="button" className={styles.pillSoft} onClick={() => setMode("view")}>Keep meeting</button>
              <button type="submit" className={styles.pillRose} aria-haspopup="dialog" disabled={disabled}>
                {otherGuests.length === 1 ? `Cancel and tell ${otherGuests[0]!.name}` : otherGuests.length > 1 ? `Cancel and tell ${otherGuests.length} guests` : "Cancel meeting"}
              </button>
            </div>
          </form>
        ) : null}

        {children ? <div className={styles.extra}>{children}</div> : null}
      </div>
    </div>
  );
}
