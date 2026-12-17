"use client";

import { useMemo, useState } from "react";
import { CalendarJoinLink } from "./calendar-join-link";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Clock, FileText, Layers, Play, Plus, RefreshCw } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MorphyCombobox, type MorphyComboboxOption } from "@/lib/morphy-ux/ui/searchable-combobox";
import { calendarAccountLimit } from "@/lib/calendar/calendar-account-status";
import { isCountedBoardEvent, boardOccasionKind } from "@/lib/calendar/calendar-board-event";
import {
  bookedLabel, clockLabel, dayBounds, dedupeOccurrences, eventInterval, isAllDayEvent, isBusyMeeting, longestOpening, meetingCountLabel,
  meetingPhase, openingSlots, overlappingEvents, rangeLabel, ribbonKind, shiftDate, shiftMonth, sortByStart, summarizeDay,
  timeSensitiveMeetings, occurrenceKey, type ScheduleInterval,
} from "@/lib/calendar/calendar-schedule-model";
import type { BriefItem } from "@/lib/calendar/calendar-schedule-brief";
import type { BriefState } from "./use-schedule-brief";
import type { CalendarBoardAccount, CalendarBoardDay, CalendarBoardRange, CalendarEventSummary, CalendarOpening, GoogleCalendarAccount, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { CalendarMeetingIcon, calendarResponse, meetingProvider } from "./calendar-schedule-presentation";
import { declineLabel } from "@/lib/calendar/calendar-decline-label";
import { MonthGrid, WeekBoard, WeekStrip } from "./calendar-schedule-periods";
import styles from "./calendar-schedule-view.module.css";

export type SchedulePeriod = "day" | "week" | "month" | "free";
export type { ScheduleFileKinds } from "./use-schedule-files";
import type { ScheduleFileKinds } from "./use-schedule-files";
const DURATIONS = [15, 30, 60] as const;
const SCHEDULE_VIEW_OPTIONS: readonly MorphyComboboxOption[] = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "free", label: "Free time" },
];

function dateText(date: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }).format(new Date(`${date}T12:00:00Z`));
}

function VideoGlyph() {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="14" height="12" rx="3" /><path d="m16 10 6-3v10l-6-3" /></svg>;
}

/** The accounts the Schedule is showing: one, or every connected account. */
export function scopeAccounts(board: CalendarBoardDay | null, scope: string): CalendarBoardAccount[] {
  const accounts = board?.accounts ?? [];
  return scope === "all" ? accounts : accounts.filter(account => account.account_id === scope);
}

export type CalendarScheduleViewProps = {
  date: string; today: string; zone: string; now: number; period: SchedulePeriod; disabled: boolean;
  onPeriod: (period: SchedulePeriod) => void; onDate: (date: string) => void;
  onAdd?: (trigger: HTMLButtonElement) => void;
  onChangeMeeting?: (event: CalendarEventSummary, kind: "reschedule" | "cancel", trigger: HTMLButtonElement) => void;
  onReviewClash?: () => void;
  scope: string; onScope: (scope: string) => void;
  status: GoogleCalendarStatus; accounts: GoogleCalendarAccount[];
  board: CalendarBoardDay | null; loading: boolean; error: string | null; onRetry: () => void;
  range: CalendarBoardRange | null; rangeError: string | null;
  brief: BriefState; briefKey: string; onBriefAction: (item: BriefItem, trigger: HTMLButtonElement) => void; briefBusy: boolean;
  fileKinds: (event: CalendarEventSummary) => ScheduleFileKinds | null;
  onOpenEvent: (event: CalendarEventSummary, trigger: HTMLButtonElement | null, file?: "notes" | "recording") => void;
  onOpenGroup: (events: CalendarEventSummary[], trigger: HTMLButtonElement) => void;
  onOpenOccasion: (accountId: string) => void;
  onBook: (slot: ScheduleInterval, accountId: string | null, trigger: HTMLButtonElement) => void;
  onRecover: (account: CalendarBoardAccount) => void;
  manage: { onAddAccount: () => void; onRefresh: () => void; onDisconnect: (accountId: string) => void; busy: boolean };
};

function ScopeMenu({ accounts, scope, onScope, manage, disabled, status }: Pick<CalendarScheduleViewProps, "accounts" | "scope" | "onScope" | "manage" | "disabled" | "status">) {
  const connected = accounts.filter(account => account.connected);
  const selected = connected.find(account => account.account_id === scope);
  const label = connected.length < 2 ? (connected[0]?.google_email || "Calendar") : selected ? (selected.google_email || "Google account") : `All ${connected.length} calendars`;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><button type="button" className={styles.scopeTrigger} disabled={disabled} aria-label={`Show schedule for ${label}`}><span>{label}</span><ChevronDown aria-hidden /></button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className={styles.scopeMenu} data-one-type-scale="16-14-12">
      {connected.length > 1 ? <DropdownMenuRadioGroup value={scope} onValueChange={onScope}>
        <DropdownMenuRadioItem value="all" className={styles.scopeOption}><span><strong>All connected calendars</strong><small>{connected.length} accounts</small></span></DropdownMenuRadioItem>
        {connected.map(account => <DropdownMenuRadioItem key={account.account_id} value={account.account_id} className={styles.scopeOption}><span><strong>{account.google_email || "Google account"}</strong><small>Google Calendar</small></span></DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup> : null}
      {connected.length > 1 ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem disabled={manage.busy || accounts.length >= calendarAccountLimit(status)} onSelect={manage.onAddAccount}><Plus aria-hidden className="size-4" />Add account</DropdownMenuItem>
      <DropdownMenuItem disabled={manage.busy} onSelect={manage.onRefresh}><RefreshCw aria-hidden className="size-4" />Refresh</DropdownMenuItem>
      {accounts.map(account => <DropdownMenuItem key={account.account_id} variant="destructive" disabled={manage.busy} onSelect={() => manage.onDisconnect(account.account_id)}>Disconnect {account.google_email || "account"}</DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** What the calendar simply shows, in the same row shape, so it can never be mistaken for something One chose. */
function factRows(state: BriefState): BriefItem[] {
  return state.facts.map(fact => ({ key: fact.key, topic: "Overlap", title: fact.title, detail: fact.detail, note: "", when: fact.when, actionLabel: "Review overlap",
    action: { kind: "overlap" as const, events: fact.events, segment: fact.segment } }));
}

/** One reads the day in the background. Nothing is drawn until there is something real to show, so the page never flashes or jumps. */
function BriefPanel({ state, selectedKey, onSelect, onAction, busy }: { state: BriefState; selectedKey: string; onSelect: (key: string) => void; onAction: (item: BriefItem, trigger: HTMLButtonElement) => void; busy: boolean }) {
  if (state.status === "idle" || state.status === "loading") return null;
  const own = state.status === "ready";
  const items = own ? state.items : factRows(state);
  if (!items.length) return null;
  const selected = items.find(item => item.key === selectedKey) ?? items[0]!;
  return <section className={styles.brief} aria-labelledby="schedule-brief-sign" data-source={own ? "one" : "calendar"}>
    <header className={styles.briefHead}>
      {own ? <h2 id="schedule-brief-sign" className={styles.briefSign} aria-label="From One"><span>From</span> <span aria-hidden="true">🤫</span> <span>One</span></h2>
        : <h2 id="schedule-brief-sign" className={styles.briefSign}><span>On your calendar</span></h2>}
      {items.length > 1 ? <div className={styles.topics} role="group" aria-label="Choose a finding">
        {items.map(item => <button key={item.key} type="button" aria-pressed={item.key === selected.key} aria-controls="schedule-brief-message" onClick={() => onSelect(item.key)}>{item.topic}</button>)}
      </div> : null}
    </header>
    <div id="schedule-brief-message" className={styles.briefMessage} aria-live="polite" aria-atomic="true">
      <div><h3>{selected.title}</h3><p>{selected.detail}</p>{selected.note ? <p className={styles.briefNote}>{selected.note}</p> : null}</div>
      <div className={styles.briefAction}><button type="button" disabled={busy} aria-haspopup="dialog" onClick={event => onAction(selected, event.currentTarget)}>{selected.actionLabel}</button></div>
    </div>
  </section>;
}

function MeetingCard({ event, events, account, now, zone, nextKey, multiAccount, files, onOpen, onChange }: {
  event: CalendarEventSummary; events: CalendarEventSummary[]; account: CalendarBoardAccount | undefined; now: number; zone: string; nextKey: string | null; multiAccount: boolean;
  onChange?: CalendarScheduleViewProps["onChangeMeeting"];
  files: ScheduleFileKinds | null; onOpen: (event: CalendarEventSummary, trigger: HTMLButtonElement | null, file?: "notes" | "recording") => void;
}) {
  const interval = eventInterval(event)!;
  const phase = meetingPhase(event, now);
  const provider = meetingProvider(event);
  const clashes = overlappingEvents(event, events);
  const email = account?.google_email || event.account_email || "";
  const response = calendarResponse(event, email) ?? (event as { self_response?: string }).self_response;
  const declinedBy = declineLabel(event, email, response);
  const dimmed = Boolean(event.decline_view) || response === "declined" || event.status === "cancelled";
  const sourceIncluded = account?.calendar_options?.find(calendar => calendar.id === (event.source_calendar_id || event.calendar_id))?.availability_default_included !== false;
  const venue = provider || event.location || event.calendar_name || "Calendar";
  const timing = phase === "live" ? "Live now" : phase === "soon" ? `In ${Math.max(1, Math.ceil((interval.start - now) / 60_000))} min` : occurrenceKey(event) === nextKey ? "Up next" : "";
  const clashText = clashes.length > 1 ? `${clashes.length} overlaps` : clashes.length === 1 ? `Overlaps ${clashes[0]!.title}${clashes[0]!.account_email ? ` · ${clashes[0]!.account_email}` : ""}` : "";
  const status = event.status === "cancelled" ? "Cancelled" : declinedBy ?? (event.transparency === "transparent" ? "Shown as free time"
    : !sourceIncluded ? "This calendar is not used for your free time" : response === "tentative" ? "You said maybe" : "");
  const range = rangeLabel(interval.start, interval.end, zone);
  const label = [event.title, phase === "ended" ? "Ended" : timing, range, venue, clashText, status, multiAccount ? event.account_email : ""].filter(Boolean).join(", ");
  const minutes = Math.round((interval.end - interval.start) / 60_000);
  const guests = event.attendees?.filter(guest => !guest.self) || [];
  const guestCount = event.attendees ? guests.length : (event.attendee_count ?? 0);
  return <li className={styles.card} data-ribbon={ribbonKind(event)} data-phase={phase} data-declined={dimmed || undefined} data-ended={phase === "ended" || undefined} data-event={occurrenceKey(event)}>
    <button type="button" className={styles.cardMain} aria-haspopup="dialog" aria-label={label} title={multiAccount ? event.account_email : undefined} onClick={click => onOpen(event, click.currentTarget)}>
      <span className={styles.meetingTime} title={range}><strong>{clockLabel(interval.start, zone)}</strong><small>{minutes} min</small></span>
      <span className={styles.cardInfo}>
        {email ? <span className={styles.accountBadge}>{email}</span> : null}
        <strong>{event.title}</strong>
        <small className={styles.venue}>{provider ? <CalendarMeetingIcon provider={provider} /> : <VideoGlyph />}<span>{venue}</span></small>
      </span>
    </button>
    <div className={styles.meetingActions}>
      {event.conference_url && phase !== "ended" ? <CalendarJoinLink url={event.conference_url} accountEmail={email} label="Join" className={styles.fileLink} /> : null}
      {guestCount > 0 ? <span className={styles.guestCount} title={guests.map(guest => guest.display_name || guest.email).filter(Boolean).join(", ")}>
        {guests.slice(0, 3).map((guest, index) => <span className={styles.guestChip} aria-hidden="true" key={index}>{(guest.display_name || guest.email || "?").slice(0, 1).toUpperCase()}</span>)}
        {guestCount} {guestCount === 1 ? "attendee" : "attendees"}
      </span> : null}
      {onChange && event.id && !dimmed && phase !== "ended" && (event.can_manage ?? event.organizer?.self) ? <div className={styles.writeActions}>
        <button type="button" className={styles.rowAction} aria-label={`Move ${event.title}`} onClick={click => onChange(event, "reschedule", click.currentTarget)}>Move</button>
        <button type="button" className={styles.rowAction} aria-label={`Cancel ${event.title}`} onClick={click => onChange(event, "cancel", click.currentTarget)}>Cancel</button>
      </div> : null}
    </div>
    {timing || clashText || status || (phase === "ended" && files) ? <div className={styles.cardFoot}>
      {timing ? <span className={`${styles.timing} ${phase === "live" ? styles.live : phase === "soon" ? styles.soon : ""}`}>{timing}</span> : null}
      {clashText ? <span className={styles.overlap} title={clashText}><Layers aria-hidden />{clashText}</span> : null}
      {status ? <span className={styles.notice}>{status}</span> : null}
      {phase === "ended" && files && (files.notes || files.recording) ? <div className={styles.files} role="group" aria-label="Meeting files">
        {files.notes ? <button type="button" className={styles.fileLink} aria-haspopup="dialog" aria-label={`Open notes for ${event.title}`} onClick={click => onOpen(event, click.currentTarget, "notes")}><FileText aria-hidden /><span>Notes</span></button> : null}
        {files.recording ? <button type="button" className={styles.fileLink} aria-haspopup="dialog" aria-label={`Play recording for ${event.title}`} onClick={click => onOpen(event, click.currentTarget, "recording")}><Play aria-hidden /><span>Recording</span></button> : null}
      </div> : null}
    </div> : null}
  </li>;
}

function FreeTime({ props, events, openings, complete, accountId, scoped }: { props: CalendarScheduleViewProps; events: CalendarEventSummary[]; openings: CalendarOpening[]; complete: boolean; accountId: string | null; scoped: CalendarBoardAccount[] }) {
  const [minutes, setMinutes] = useState<number>(30);
  const { now, zone, date, today } = props;
  const slots = useMemo(() => complete ? openingSlots(openings, minutes, now, zone) : [], [complete, openings, minutes, now, zone]);
  const groups = [["Morning", slots.filter(slot => clockLabel(slot.start, zone).endsWith("am"))], ["Afternoon", slots.filter(slot => !clockLabel(slot.start, zone).endsWith("am"))]] as const;
  const signal = date === today ? timeSensitiveMeetings(events, now) : null;
  const busy = sortByStart(events.filter(event => isBusyMeeting(event)));
  return <section className={styles.free} aria-label="Available times">
    <header className={styles.freeHead}>
      <h2>Free time</h2>
      {signal ? <button type="button" className={styles.signal} data-phase={signal.phase} onClick={click => props.onOpenEvent(signal.meetings[0]!, click.currentTarget)}>
        <span className={styles.signalState}><i aria-hidden="true" />{signal.phase === "live" ? "Live now" : `In ${signal.startsInMinutes} min`}</span>
        <strong>{signal.meetings.length === 1 ? signal.meetings[0]!.title : `${signal.meetings.length} meetings`}</strong>
      </button> : null}
    </header>
    <div className={styles.freePanel}>
      <div className={styles.durations}><span><Clock aria-hidden />Duration</span>
        <div className={styles.durationSwitch} role="group" aria-label="Event duration">{DURATIONS.map(value => <button key={value} type="button" aria-pressed={value === minutes} onClick={() => setMinutes(value)}>{value} min</button>)}</div>
      </div>
      {!complete ? <p className={styles.empty} role="status">Availability is incomplete until every account is checked.</p>
        : slots.length ? groups.filter(([, list]) => list.length).map(([name, list]) => <div key={name} className={styles.slotGroup}><h3>{name}</h3>
          <div className={styles.slotGrid}>{list.map(slot => <button key={slot.start} type="button" className={styles.slot} data-opening={slot.start} aria-haspopup="dialog" disabled={props.disabled}
            onClick={click => props.onBook(slot, accountId, click.currentTarget)}>{rangeLabel(slot.start, slot.end, zone)}</button>)}</div></div>)
          : <p className={styles.empty}>{props.date < props.today ? "Choose today or a later date." : "No openings for this duration."}</p>}
      {busy.length ? <details className={styles.busy}><summary>Busy times</summary><ul>{busy.map(event => <li key={occurrenceKey(event)}><button type="button" onClick={click => props.onOpenEvent(event, click.currentTarget)}>
        <span>{event.title}<small>{[meetingProvider(event) || event.location, scoped.length > 1 ? event.account_email : ""].filter(Boolean).join(" · ")}</small></span><span>{rangeLabel(eventInterval(event)!.start, eventInterval(event)!.end, zone)}</span></button></li>)}</ul></details> : null}
    </div>
  </section>;
}

/** Heading and calendar selector, above the Calendar tabs. */
export function CalendarScheduleHeader(props: Pick<CalendarScheduleViewProps, "accounts" | "scope" | "onScope" | "manage" | "disabled" | "status">) {
  return <div className={styles.headRow}>
    <div className={styles.brand}><span className={styles.brandMark} aria-hidden="true"><CalendarDays /></span><h1 className={styles.brandTitle}>Calendar</h1></div>
    <div className={styles.scope}><ScopeMenu {...props} /></div>
  </div>;
}

/** Everything the Schedule lists for the day: every account in scope, once per occurrence. */
export function scopedDayEvents(board: CalendarBoardDay | null, scope: string): CalendarEventSummary[] {
  return sortByStart(dedupeOccurrences(scopeAccounts(board, scope).flatMap(account => account.events)));
}

export function CalendarScheduleView(props: CalendarScheduleViewProps) {
  const { date, today, zone, now, period, board, loading, error } = props;
  const [topic, setTopic] = useState<{ key: string; topic: string }>({ key: "", topic: "" });
  const scoped = useMemo(() => scopeAccounts(board, props.scope), [board, props.scope]);
  const multiAccount = scoped.length > 1;
  const dayEvents = useMemo(() => scopedDayEvents(board, props.scope), [board, props.scope]);
  const meetings = dayEvents.filter(event => isCountedBoardEvent(event) && !isAllDayEvent(event) && eventInterval(event));
  const otherItems = dayEvents.filter(event => isAllDayEvent(event) || (!isCountedBoardEvent(event) && boardOccasionKind(event) !== null));
  const bounds = dayBounds(date, zone);
  const summary = summarizeDay(dayEvents, bounds);
  const rangeEvents = useMemo(() => sortByStart(dedupeOccurrences(
    (props.range?.accounts ?? []).filter(account => props.scope === "all" || account.account_id === props.scope).flatMap(account => account.events))), [props.range, props.scope]);
  const stripEvents = rangeEvents.length || !props.range ? rangeEvents : dayEvents;
  const complete = Boolean(board?.complete) && (props.scope !== "all" || scoped.every(account => account.status === "complete"));
  const openings: CalendarOpening[] = props.scope === "all" ? (board?.shared_free_windows ?? []) : (scoped[0]?.free_windows ?? []);
  const accountId = props.scope === "all" ? (scoped.length === 1 ? scoped[0]!.account_id : null) : props.scope;
  const open = complete ? longestOpening(openings.filter(window => Date.parse(window.end_at) > now).map(window => ({ ...window, start_at: new Date(Math.max(Date.parse(window.start_at), Math.ceil(now / 60_000) * 60_000)).toISOString() })), 30) : null;
  const nextMeeting = date < today ? null : meetings.find(event => isBusyMeeting(event) && eventInterval(event)!.start > now && meetingPhase(event, now) === "scheduled");
  const phaseSummary = `${meetingCountLabel(summary.count)}${summary.bookedMinutes ? ` · ${bookedLabel(summary.bookedMinutes)} booked` : ""}`;
  const stepUnit = period === "month" ? "month" : period === "week" ? "week" : "day";
  const step = (direction: 1 | -1) => props.onDate(period === "month" ? shiftMonth(date, direction) : shiftDate(date, direction * (period === "week" ? 7 : 1)));
  const select = period === "free" ? "free" : period;
  const incomplete = scoped.filter(account => account.status !== "complete");
  const selectedTopic = topic.key === props.briefKey ? topic.topic : "";

  return <div className={styles.schedule} data-calendar-schedule data-period={period}>
    <section className={styles.sheet} aria-labelledby="schedule-heading">
      <header className={styles.dateHeader}>
        <h2 id="schedule-heading"><time dateTime={date.slice(0, 7)}>{dateText(date, { month: "long", year: "numeric" })}</time></h2>
        <div className={styles.controls}>
          <MorphyCombobox aria-label="Calendar view" size="sm" variant="pill" value={select}
            disabled={props.disabled} onValueChange={val => props.onPeriod(val as SchedulePeriod)} options={SCHEDULE_VIEW_OPTIONS} />
          <div className={styles.stepper}>
            <button type="button" className={styles.step} disabled={props.disabled} aria-label={`Previous ${stepUnit}`} onClick={() => step(-1)}><ChevronLeft aria-hidden className="size-4" /></button>
            <button type="button" className={styles.today} disabled={props.disabled} aria-label="Go to today" onClick={() => props.onDate(today)}>Today</button>
            <button type="button" className={styles.step} disabled={props.disabled} aria-label={`Next ${stepUnit}`} onClick={() => step(1)}><ChevronRight aria-hidden className="size-4" /></button>
          </div>
        </div>
      </header>
      {period === "month" ? <MonthGrid date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} />
        : period === "week" ? <WeekBoard date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} onOpenEvent={(event, trigger) => props.onOpenEvent(event, trigger)} onOpenGroup={props.onOpenGroup} />
        : <WeekStrip date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} />}
      {period !== "free" ? <header className={styles.agendaHead}>
        <div><h2>{date === today ? "Today's schedule" : dateText(date, { weekday: "long", day: "numeric", month: "long" })}</h2>
          {board ? <span>{phaseSummary} · {new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "short" }).formatToParts(new Date(now)).find(part => part.type === "timeZoneName")?.value || zone}</span> : null}
        </div>
        {props.onAdd ? <button type="button" className={styles.addMeeting} disabled={props.disabled} onClick={click => props.onAdd?.(click.currentTarget)}><Plus aria-hidden className="size-4" />Add</button> : null}
      </header> : null}
      {props.rangeError && !props.range ? <div className={styles.state} data-tone="warn" role="status"><p>Booked days could not be checked.</p></div> : null}
      {loading && !board ? <div className={styles.agenda} role="status" aria-label="Checking all connected calendars"><ul className={styles.grid}>{[0, 1, 2].map(index => <li key={index} className={styles.skeleton} />)}</ul></div>
        : !board && error ? <div className={styles.state} role="alert"><p>{error}</p><button type="button" className={styles.fileLink} onClick={props.onRetry}>Retry</button></div>
        : board ? <>
          {error ? <div className={styles.state} data-tone="warn" role="alert"><p>Latest refresh failed. Times below were last checked {board.checked_at ? clockLabel(Date.parse(board.checked_at), zone) : "earlier"}.</p><button type="button" className={styles.fileLink} onClick={props.onRetry}>Retry</button></div> : null}
          {incomplete.map(account => <div key={account.account_id} className={styles.state} data-tone="warn" role="status"><p>{account.error || `${account.google_email} could not be checked.`} Its time is not confirmed.</p><button type="button" className={styles.fileLink} onClick={() => props.onRecover(account)}>{account.status === "needs_reauth" ? "Reconnect" : "Retry check"}</button></div>)}
          {scoped.some(account => account.unreadable_calendars.length) ? <div className={styles.state} role="status"><p>Event details are not shared for {scoped.flatMap(account => account.unreadable_calendars).map(calendar => calendar.name || calendar.id).join(", ")}. Their busy time is still checked.</p></div> : null}
          {period !== "free" && board.conflicts.some(pair => [pair.left, pair.right].some(ref =>
            board.accounts.find(item => item.account_id === ref.account_id)?.events.some(event =>
              event.id === ref.event_id && (event.self_response === "needsAction" || calendarResponse(event, event.account_email ?? "") === "needsAction")))) ? (
            <div className={styles.clashNotice}><div><strong>From One</strong><p>An invitation overlaps a meeting across your calendars.</p></div>
              <button type="button" className={styles.rowAction} onClick={props.onReviewClash}>Review clash</button>
            </div>
          ) : null}
          {period === "free" ? null : <BriefPanel state={props.brief} selectedKey={selectedTopic} onSelect={key => setTopic({ key: props.briefKey, topic: key })} onAction={props.onBriefAction} busy={props.briefBusy || props.disabled} />}
          {period === "free" ? <FreeTime props={props} events={dayEvents} openings={openings} complete={complete} accountId={accountId} scoped={scoped} />
            : <section className={styles.agenda} aria-label="Selected day agenda">
              {otherItems.length ? <ul className={styles.allDay} aria-label="All-day and occasions">{otherItems.map(event => <li key={occurrenceKey(event)}>
                <button type="button" className={styles.chipButton} onClick={click => boardOccasionKind(event) ? props.onOpenOccasion(event.account_id || "default") : props.onOpenEvent(event, click.currentTarget)}>{event.title}</button></li>)}</ul> : null}
              {meetings.length ? <ol className={styles.grid}>{meetings.map(event => <MeetingCard key={occurrenceKey(event)} event={event} events={meetings} account={scoped.find(account => account.account_id === event.account_id)} now={now} zone={zone} nextKey={nextMeeting ? occurrenceKey(nextMeeting) : null} multiAccount={multiAccount} files={props.fileKinds(event)} onOpen={props.onOpenEvent} onChange={props.disabled ? undefined : props.onChangeMeeting} />)}</ol>
                : <p className={styles.empty}>{date === today ? "No meetings today." : "No meetings scheduled."}</p>}
              {open ? <button type="button" className={styles.open} aria-haspopup="dialog" disabled={props.disabled}
                aria-label={`${bookedLabel(open.minutes)} free, ${rangeLabel(Date.parse(open.start_at), Date.parse(open.end_at), zone)}. Review a 30-minute booking.`}
                onClick={click => props.onBook({ start: Date.parse(open.start_at), end: Date.parse(open.start_at) + 30 * 60_000 }, accountId, click.currentTarget)}>
                <span className={styles.openMark} aria-hidden="true"><Clock /></span>
                <span className={styles.openCopy}><strong>{bookedLabel(open.minutes)} free</strong><small>{rangeLabel(Date.parse(open.start_at), Date.parse(open.end_at), zone)}</small></span>
                {(() => { const next = meetings.find(event => eventInterval(event)!.start === Date.parse(open.end_at)); return next ? <span className={styles.openContext}>Before {next.title}</span> : null; })()}
                <ChevronRight aria-hidden />
              </button> : null}
            </section>}
        </> : null}
    </section>
  </div>;
}

