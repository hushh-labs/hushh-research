"use client";

import { useMemo, useState, type ReactNode } from "react";
import { CalendarDays, ChevronDown, ChevronUp, Clock, Plus, RefreshCw } from "@/components/icons";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { calendarAccountLimit } from "@/lib/calendar/calendar-account-status";
import { isCountedBoardEvent, boardOccasionKind } from "@/lib/calendar/calendar-board-event";
import {
  clockLabel, dayBounds, dedupeOccurrences, eventInterval, isAllDayEvent, isBusyMeeting,
  meetingPhase, openingSlots, rangeLabel, sortByStart, summarizeDay,
  timeSensitiveMeetings, occurrenceKey, type ScheduleInterval,
} from "@/lib/calendar/calendar-schedule-model";
import { freeWindows, layoutTimeline, slotWithin, type FreeWindow } from "@/lib/calendar/calendar-timeline-model";
import type { BriefItem } from "@/lib/calendar/calendar-schedule-brief";
import type { BriefState } from "./use-schedule-brief";
import type { CalendarBoardAccount, CalendarBoardDay, CalendarBoardRange, CalendarEventSummary, CalendarOpening, GoogleCalendarAccount, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { calendarResponse, meetingProvider } from "./calendar-schedule-presentation";
import { CalendarDateDialog, CalendarDateTrigger, calendarMonthTitle } from "./calendar-date-dialog";
import { CalendarBannerFigure, CalendarBannerHeadline, CalendarHeroBanner } from "./calendar-hero-banner";
import { CalendarDayTimeline, CalendarDayTimelineSkeleton } from "./calendar-day-timeline";
import { CalendarFreeTimeCard } from "./calendar-free-time-card";
import { MonthGrid, WeekBoard, WeekStrip } from "./calendar-schedule-periods";
import styles from "./calendar-schedule-view.module.css";

export type SchedulePeriod = "day" | "week" | "month" | "free";
export type { ScheduleFileKinds } from "./use-schedule-files";
const DURATIONS = [15, 30, 60] as const;

function dateText(date: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }).format(new Date(`${date}T12:00:00Z`));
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
  onReviewClash?: () => void;
  scope: string; onScope: (scope: string) => void;
  status: GoogleCalendarStatus; accounts: GoogleCalendarAccount[];
  board: CalendarBoardDay | null; loading: boolean; error: string | null; onRetry: () => void;
  range: CalendarBoardRange | null; rangeError: string | null;
  brief: BriefState; briefKey: string; onBriefAction: (item: BriefItem, trigger: HTMLButtonElement) => void; briefBusy: boolean;
  /** Identity of the picked meeting and the inspector that describes it (built by the board, which owns the selection). */
  selectedKey: string | null; inspector: ReactNode;
  /** True on a tablet or laptop: the inspector sits beside the day timeline instead of rising as a sheet. */
  inline: boolean;
  onMoveHere: (event: CalendarEventSummary, window: FreeWindow, trigger: HTMLButtonElement) => void;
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
      {own ? <h2 id="schedule-brief-sign" className={styles.briefSign} aria-label="From One"><span>From</span> <HushhMark aria-hidden="true" className="h-5 w-5" /> <span>One</span></h2>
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
      <button type="button" className={styles.backLink} onClick={() => props.onPeriod("day")}>Back to schedule</button>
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
  const meetings = useMemo(() => dayEvents.filter(event => isCountedBoardEvent(event) && !isAllDayEvent(event) && eventInterval(event)), [dayEvents]);
  const otherItems = dayEvents.filter(event => isAllDayEvent(event) || (!isCountedBoardEvent(event) && boardOccasionKind(event) !== null));
  const bounds = dayBounds(date, zone);
  const summary = summarizeDay(dayEvents, bounds);
  const rangeEvents = useMemo(() => sortByStart(dedupeOccurrences(
    (props.range?.accounts ?? []).filter(account => props.scope === "all" || account.account_id === props.scope).flatMap(account => account.events))), [props.range, props.scope]);
  const stripEvents = rangeEvents.length || !props.range ? rangeEvents : dayEvents;
  const complete = props.scope === "all"
    ? Boolean(board?.complete) && scoped.every(account => account.status === "complete")
    : scoped.length > 0 && scoped.every(account => account.status === "complete" && !account.unreadable_calendars.length);
  const sharedWindows = board?.shared_free_windows;
  const ownWindows = scoped[0]?.free_windows;
  const openings = useMemo<CalendarOpening[]>(() => (props.scope === "all" ? sharedWindows : ownWindows) ?? [], [props.scope, sharedWindows, ownWindows]);
  const accountId = props.scope === "all" ? (scoped.length === 1 ? scoped[0]!.account_id : null) : props.scope;
  const windows = useMemo(() => complete ? freeWindows(openings, { now, date, today }) : [], [complete, openings, now, date, today]);
  const accountIds = useMemo(() => (props.accounts.length ? props.accounts : board?.accounts ?? []).map(account => account.account_id), [props.accounts, board]);
  const layout = useMemo(() => layoutTimeline(meetings, date, zone, now, today), [meetings, date, zone, now, today]);
  const nextMeeting = date < today ? null : meetings.find(event => isBusyMeeting(event) && eventInterval(event)!.start > now && meetingPhase(event, now) === "scheduled");
  const visibleCount = summary.count || meetings.length;
  const earliestMeeting = meetings[0];
  const earliestInterval = earliestMeeting ? eventInterval(earliestMeeting) : null;
  const firstAtText = earliestInterval
    ? `First at ${clockLabel(earliestInterval.start, zone).replace(/\b(am|pm)\b/i, m => m.toUpperCase())}`
    : "All day open";
  const [picking, setPicking] = useState(false);
  // Find free time is collapsed by default on load and resets cleanly whenever the date or account changes.
  const freeScopeKey = `${date}:${props.scope}`;
  const [freeExpandedKey, setFreeExpandedKey] = useState<string | null>(null);
  const freeTimeOpen = freeExpandedKey === freeScopeKey;
  const toggleFreeTime = () => setFreeExpandedKey(current => current === freeScopeKey ? null : freeScopeKey);
  const incomplete = scoped.filter(account => account.status !== "complete");
  const selectedTopic = topic.key === props.briefKey ? topic.topic : "";
  const bookWindow = (window: FreeWindow, trigger: HTMLButtonElement) => props.onBook(slotWithin(window, 30), accountId, trigger);
  const freeCard = <CalendarFreeTimeCard windows={windows} complete={complete} zone={zone} date={date} today={today}
    disabled={props.disabled} contextual={false}
    onBook={bookWindow}
    onSeeAll={() => props.onPeriod("free")} />;
  const scheduleBannerHeadline = board ? (
    visibleCount === 0 ? "No meetings" : <>{visibleCount} {visibleCount === 1 ? "meeting" : "meetings"}</>
  ) : (
    <><CalendarBannerFigure value={null} /> meetings</>
  );
  const scheduleBannerDetail = board ? firstAtText : "Checking schedule…";

  return <div className={styles.schedule} data-calendar-schedule data-period={period}>
    <section className={styles.sheet} aria-labelledby="schedule-heading">
      {/* The hero: Pacifico meeting summary in center, month trigger top-right, day strip below. */}
      <CalendarHeroBanner
        kind="schedule"
        center={<CalendarBannerHeadline align="center" busy={!board && loading} headline={scheduleBannerHeadline} detail={scheduleBannerDetail} />}
        trailing={<h2 id="schedule-heading"><CalendarDateTrigger size="title" disabled={props.disabled} onClick={() => setPicking(true)}>
          <time dateTime={date.slice(0, 7)}>{calendarMonthTitle(date)}</time></CalendarDateTrigger></h2>}
      >
        {period === "month" || period === "week" ? null
          : <WeekStrip banner date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} open read={props.range ? { from: props.range.start_date, to: props.range.end_date } : { from: date, to: date }} />}
      </CalendarHeroBanner>
      {period === "month" ? <MonthGrid date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} />
        : period === "week" ? <WeekBoard date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} onOpenEvent={(event, trigger) => props.onOpenEvent(event, trigger)} onOpenGroup={props.onOpenGroup} /> : null}
      {period !== "free" ? <header className={styles.agendaHead}>
        <div><h2>{date === today ? "Today's schedule" : dateText(date, { weekday: "long", day: "numeric", month: "long" })}</h2></div>
        {props.onAdd ? <button type="button" className={styles.addMeeting} disabled={props.disabled} onClick={click => props.onAdd?.(click.currentTarget)}><Plus aria-hidden size={14} strokeWidth={1.75} />Add</button> : null}
      </header> : null}
      {props.rangeError && !props.range ? <div className={styles.state} data-tone="warn" role="status"><p>Booked days could not be checked.</p></div> : null}
      {loading && !board ? <div className={styles.agenda} role="status" aria-label="Checking all connected calendars">{period === "free"
          ? <ul className={styles.grid}>{[0, 1, 2].map(index => <li key={index} className={styles.skeleton} />)}</ul>
          : <CalendarDayTimelineSkeleton />}</div>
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
              <div className={styles.dayLayout}>
                <div className={styles.dayMain}>
                  <CalendarDayTimeline layout={layout} accounts={scoped} accountIds={accountIds} now={now} zone={zone} date={date} today={today} nextKey={nextMeeting ? occurrenceKey(nextMeeting) : null}
                    multiAccount={multiAccount} selectedKey={props.selectedKey} onOpen={props.onOpenEvent} emptyText={date === today ? "No meetings today." : "No meetings scheduled."} />
                </div>
              </div>
              <div className={styles.freeToggleRow}>
                <button
                  type="button"
                  className={styles.findFreeToggle}
                  aria-expanded={freeTimeOpen}
                  data-calendar-find-free-toggle
                  onClick={toggleFreeTime}
                >
                  <Clock aria-hidden size={16} strokeWidth={1.9} />
                  <span>Find free time</span>
                  {freeTimeOpen ? <ChevronUp aria-hidden size={16} strokeWidth={2} /> : <ChevronDown aria-hidden size={16} strokeWidth={2} />}
                </button>
              </div>
              {freeTimeOpen ? <div className={styles.freeBelow}>{freeCard}</div> : null}
            </section>}
        </> : null}
    </section>
    <CalendarDateDialog open={picking} onOpenChange={setPicking} value={date} today={today} onSelect={props.onDate} />
  </div>;
}
