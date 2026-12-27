"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarDays, ChevronDown, ChevronUp, Clock, Plus, RefreshCw } from "@/components/icons";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { calendarAccountLimit } from "@/lib/calendar/calendar-account-status";
import { isCountedBoardEvent, boardOccasionKind } from "@/lib/calendar/calendar-board-event";
import {
  clockLabel, dayBounds, dedupeOccurrences, eventInterval, isAllDayEvent, isBusyMeeting,
  meetingPhase, openingSlots, rangeLabel, sortByStart, summarizeDay, weekStart,
  timeSensitiveMeetings, occurrenceKey, type ScheduleInterval,
} from "@/lib/calendar/calendar-schedule-model";
import { layoutTimeline } from "@/lib/calendar/calendar-timeline-model";
import type { BriefItem } from "@/lib/calendar/calendar-schedule-brief";
import type { BriefState } from "./use-schedule-brief";
import type { CalendarBoardAccount, CalendarBoardDay, CalendarBoardRange, CalendarEventSummary, CalendarOpening, GoogleCalendarAccount, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { meetingProvider } from "./calendar-schedule-presentation";
import { CalendarDateDialog, CalendarDateTrigger } from "./calendar-date-dialog";
import { CalendarBannerCount, CalendarBannerHoliday, CalendarBannerSummary, CalendarBannerToday, CalendarHeroBanner } from "./calendar-hero-banner";
import heroStyles from "./calendar-hero-banner.module.css";
import { CalendarDayTimeline, CalendarDayTimelineSkeleton } from "./calendar-day-timeline";
import { CalendarOverlapCard, overlapClusters, type KeepMeeting } from "./calendar-overlap-cards";
import { MonthGrid, WeekBoard, WeekStrip } from "./calendar-schedule-periods";
import styles from "./calendar-schedule-view.module.css";

export type SchedulePeriod = "day" | "week" | "month" | "free";
export type { ScheduleFileKinds } from "./use-schedule-files";
const DURATIONS = [
  { value: 15, label: "15 min" }, { value: 30, label: "30 min" }, { value: 60, label: "1 hr" },
  { value: 90, label: "90 min" }, { value: 120, label: "2 hr" }, { value: 180, label: "3 hr" },
] as const;

function dateText(date: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }).format(new Date(`${date}T12:00:00Z`));
}

/** The accounts the Schedule is showing: one, or every connected account. */
export function scopeAccounts(board: CalendarBoardDay | null, scope: string): CalendarBoardAccount[] {
  const accounts = board?.accounts ?? [];
  return scope === "all" ? accounts : accounts.filter(account => account.account_id === scope);
}

export type OverlapConfirmation = {
  id: string;
  message: string;
  onUndo?: () => void;
};

export type CalendarScheduleViewProps = {
  date: string; today: string; zone: string; now: number; period: SchedulePeriod; disabled: boolean;
  onPeriod: (period: SchedulePeriod) => void; onDate: (date: string) => void;
  requests?: ReactNode;
  onAdd?: (trigger: HTMLButtonElement) => void;
  /** Keep one of the meetings that run into each other; the others are declined or cancelled. */
  onKeep?: KeepMeeting;
  overlapConfirmation?: OverlapConfirmation | null;
  onDismissOverlapConfirmation?: () => void;
  onRemove?: (event: CalendarEventSummary) => Promise<void>;
  canRemove?: (event: CalendarEventSummary) => boolean;
  scope: string; onScope: (scope: string) => void;
  status: GoogleCalendarStatus; accounts: GoogleCalendarAccount[];
  board: CalendarBoardDay | null; loading: boolean; error: string | null; onRetry: () => void;
  range: CalendarBoardRange | null; rangeError: string | null;
  brief: BriefState; briefKey: string; onBriefAction: (item: BriefItem, trigger: HTMLButtonElement) => void; briefBusy: boolean;
  selectedKey: string | null;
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
function BriefPanel({ state, clashes, confirmation, onDismissConfirmation, selectedKey, onSelect, onAction, busy }: {
  state: BriefState; clashes: ReactNode[]; confirmation?: OverlapConfirmation | null; onDismissConfirmation?: () => void;
  selectedKey: string; onSelect: (key: string) => void;
  onAction: (item: BriefItem, trigger: HTMLButtonElement) => void; busy: boolean;
}) {
  const settled = state.status !== "idle" && state.status !== "loading";
  // A clash is One's to raise, whether or not the day has been read yet.
  const own = state.status === "ready" || clashes.length > 0 || Boolean(confirmation);
  // Clashes have their own cards, so they are never repeated as a finding.
  const items = settled ? (state.status === "ready" ? state.items : factRows(state)).filter(item => !clashes.length || item.action.kind !== "overlap") : [];
  if (!items.length && !clashes.length && !confirmation) return null;
  const selected = items.find(item => item.key === selectedKey) ?? items[0];
  return <section className={styles.brief} aria-labelledby="schedule-brief-sign" data-source={own ? "one" : "calendar"}>
    <header className={styles.briefHead}>
      {own ? <h2 id="schedule-brief-sign" className={styles.briefSign} aria-label="From One"><span>From</span><HushhMark aria-hidden="true" className="h-5 w-5" /><span>One</span></h2>
        : <h2 id="schedule-brief-sign" className={styles.briefSign}><span>On your calendar</span></h2>}
      {clashes.length > 1 ? <small className={styles.clashCount}>{clashes.length} overlaps</small> : null}
      {items.length > 1 ? <div className={styles.topics} role="group" aria-label="Choose a finding">
        {items.map(item => <button key={item.key} type="button" aria-pressed={item.key === selected?.key} aria-controls="schedule-brief-message" onClick={() => onSelect(item.key)}>{item.topic}</button>)}
      </div> : null}
    </header>
    {confirmation ? <div className={styles.clashConfirmation} role="status" aria-live="polite" data-calendar-overlap-confirmation>
      <span>{confirmation.message}</span>
      <span className={styles.clashConfirmActions}>
        {confirmation.onUndo ? <button type="button" className={styles.clashUndoBtn} onClick={confirmation.onUndo}>Undo</button> : null}
        {onDismissConfirmation ? <button type="button" className={styles.clashDismissBtn} onClick={onDismissConfirmation}>Dismiss</button> : null}
      </span>
    </div> : null}
    {clashes.length ? <div className={styles.clashCards}>{clashes}</div> : null}
    {selected ? <div id="schedule-brief-message" className={styles.briefMessage} aria-live="polite" aria-atomic="true">
      <div><h3>{selected.title}</h3><p>{selected.detail}</p>{selected.note ? <p className={styles.briefNote}>{selected.note}</p> : null}</div>
      <div className={styles.briefAction}><button type="button" disabled={busy} aria-haspopup="dialog" onClick={event => onAction(selected, event.currentTarget)}>{selected.actionLabel}</button></div>
    </div> : null}
  </section>;
}

function FreeTimeDisclosure({ children, add }: { children: (close: () => void) => ReactNode; add: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <>
    <div className={styles.freeToggleRow}>
      <button type="button" className={styles.findFreeToggle} aria-expanded={open}
        data-calendar-find-free-toggle onClick={() => setOpen(value => !value)}>
        <Clock aria-hidden size={16} strokeWidth={1.9} />
        <span>Find free time</span>
        {open ? <ChevronUp aria-hidden size={16} strokeWidth={2} /> : <ChevronDown aria-hidden size={16} strokeWidth={2} />}
      </button>
      {add}
    </div>
    {open ? <div className={styles.freeBelow} ref={node => node?.scrollIntoView?.({ block: "nearest" })}>{children(() => setOpen(false))}</div> : null}
  </>;
}

function hourInZone(ms: number, zone: string): number {
  const part = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).find(p => p.type === "hour");
  return Number(part?.value ?? 0);
}

function periodBucket(ms: number, zone: string): "Morning" | "Afternoon" | "Evening" {
  const h = hourInZone(ms, zone);
  if (h < 12) return "Morning";
  if (h < 17) return "Afternoon";
  return "Evening";
}

function FreeTime({ props, events, openings, complete, accountId, scoped, onBack }: { props: CalendarScheduleViewProps; events: CalendarEventSummary[]; openings: CalendarOpening[]; complete: boolean; accountId: string | null; scoped: CalendarBoardAccount[]; onBack: () => void }) {
  const [minutes, setMinutes] = useState<number>(30);
  const [allHours, setAllHours] = useState(false);
  const [showAllGrid, setShowAllGrid] = useState(false);
  const { now, zone, date, today } = props;
  const slots = useMemo(() => complete ? openingSlots(openings, minutes, now, zone, allHours) : [], [complete, openings, minutes, now, zone, allHours]);
  // Early mornings, evenings and weekends stay one tap away, and are offered only when they hold an opening.
  const outside = useMemo(() => complete && openingSlots(openings, minutes, now, zone, true).length > openingSlots(openings, minutes, now, zone).length, [complete, openings, minutes, now, zone]);
  const recommended = slots.slice(0, 3);
  const groups = [
    ["Morning", slots.filter(slot => periodBucket(slot.start, zone) === "Morning")],
    ["Afternoon", slots.filter(slot => periodBucket(slot.start, zone) === "Afternoon")],
    ["Evening", slots.filter(slot => periodBucket(slot.start, zone) === "Evening")],
  ] as const;
  const signal = date === today ? timeSensitiveMeetings(events, now) : null;
  const busy = sortByStart(events.filter(event => isBusyMeeting(event)));
  const selectedDateLabel = date === today
    ? `Today · ${dateText(date, { weekday: "short", day: "numeric", month: "short" })}`
    : dateText(date, { weekday: "long", day: "numeric", month: "short" });
  const hasMoreGrid = slots.length > 3;
  return <section className={styles.free} aria-label="Free time" data-calendar-free-time>
    <header className={styles.freeHead}>
      <h2>Free time</h2>
      <button type="button" className={styles.backLink} onClick={onBack}>Back to schedule</button>
      {signal ? <button type="button" className={styles.signal} data-phase={signal.phase} onClick={click => props.onOpenEvent(signal.meetings[0]!, click.currentTarget)}>
        <span className={styles.signalState}><i aria-hidden="true" />{signal.phase === "live" ? "Live now" : `In ${signal.startsInMinutes} min`}</span>
        <strong>{signal.meetings.length === 1 ? signal.meetings[0]!.title : `${signal.meetings.length} meetings`}</strong>
      </button> : null}
    </header>
    <div className={styles.freePanel}>
      <div className={styles.freeStickyDate}>
        <div className={styles.freeDateLabel}>
          <span>{selectedDateLabel}</span>
          {slots.length ? <small style={{ fontWeight: 500, color: "var(--s-muted)" }}>{slots.length} {slots.length === 1 ? "slot" : "slots"}</small> : null}
        </div>
        <div className={styles.durationSwitch} role="group" aria-label="Meeting length">{DURATIONS.map(({ value, label }) => <button key={value} type="button" aria-pressed={value === minutes} onClick={() => setMinutes(value)}>{label}</button>)}</div>
      </div>
      {!complete ? <p className={styles.empty} role="status">Availability is incomplete until every account is checked.</p>
        : slots.length ? <>
          {hasMoreGrid && !showAllGrid ? <div className={styles.recommended}>
            <h3>Next openings</h3>
            {recommended.map(slot => <div key={slot.start} className={styles.recRow}>
              <span className={styles.recCopy}>
                <span>{rangeLabel(slot.start, slot.end, zone).replace(/\b(am|pm)\b/gi, m => m.toUpperCase())}</span>
                <small>{periodBucket(slot.start, zone)}</small>
              </span>
              <button type="button" className={styles.recBookBtn} data-opening={slot.start} aria-haspopup="dialog" disabled={props.disabled}
                onClick={click => props.onBook(slot, accountId, click.currentTarget)}>Book</button>
            </div>)}
          </div> : null}
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px", marginTop: "12px" }}>
            {hasMoreGrid ? <button type="button" className={styles.expandAllSlots} style={{ marginTop: 0 }} aria-expanded={showAllGrid} onClick={() => setShowAllGrid(v => !v)}>
              {showAllGrid ? "Hide full grid" : `Show all ${slots.length} slots`}
            </button> : null}
            {outside ? <button type="button" className={styles.backLink} onClick={() => setAllHours(value => !value)}>{allHours ? "Show weekday hours" : "Show all hours"}</button> : null}
          </div>
          {showAllGrid || !hasMoreGrid ? groups.filter(([, list]) => list.length).map(([name, list]) => <div key={name} className={styles.slotGroup}><h3>{name}</h3>
            <div className={styles.slotGrid}>{list.map(slot => <button key={slot.start} type="button" className={styles.slot} data-opening={slot.start} aria-haspopup="dialog" disabled={props.disabled}
              onClick={click => props.onBook(slot, accountId, click.currentTarget)}>{rangeLabel(slot.start, slot.end, zone).replace(/\b(am|pm)\b/gi, m => m.toUpperCase())}</button>)}</div></div>) : null}
        </>
          : <>
            <p className={styles.empty}>{props.date < props.today ? "Choose today or a later date." : outside && !allHours ? "No openings in weekday hours, 9 am to 6 pm." : "No openings this long."}</p>
            {outside ? <button type="button" className={styles.backLink} onClick={() => setAllHours(value => !value)}>{allHours ? "Show weekday hours" : "Show all hours"}</button> : null}
          </>}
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
  // Holidays sit in the banner. All-day meetings stay listed; office, focus and birthday entries do not.
  const holiday = dayEvents.find(event => boardOccasionKind(event) === "holiday");
  const otherItems = dayEvents.filter(event => isAllDayEvent(event) && isCountedBoardEvent(event));
  const bounds = dayBounds(date, zone);
  const summary = summarizeDay(dayEvents, bounds);
  const rangeEvents = useMemo(() => sortByStart(dedupeOccurrences(
    (props.range?.accounts ?? []).filter(account => props.scope === "all" || account.account_id === props.scope).flatMap(account => account.events))), [props.range, props.scope]);
  const stripEvents = rangeEvents.length || !props.range ? rangeEvents : dayEvents;
  // Account filters select visible meetings and the booking destination only.
  const complete = !error && Boolean(board?.complete && board.accounts.every(account => account.status === "complete"));
  const openings = board?.shared_free_windows;
  const accountId = props.scope === "all" ? (scoped.length === 1 ? scoped[0]!.account_id : null) : props.scope;
  const accountIds = useMemo(() => (props.accounts.length ? props.accounts : board?.accounts ?? []).map(account => account.account_id), [props.accounts, board]);
  const layout = useMemo(() => layoutTimeline(meetings, date, zone, now, today), [meetings, date, zone, now, today]);
  const nextMeeting = date < today ? null : meetings.find(event => isBusyMeeting(event) && eventInterval(event)!.start > now && meetingPhase(event, now) === "scheduled");
  const visibleCount = summary.count || meetings.length;
  const earliestMeeting = summary.count ? meetings.find(item => isBusyMeeting(item)) : meetings[0];
  const earliestInterval = earliestMeeting ? eventInterval(earliestMeeting) : null;
  const firstAtText = earliestInterval
    ? `First at ${clockLabel(earliestInterval.start, zone).replace(/\b(am|pm)\b/i, m => m.toUpperCase())}`
    : complete ? "All day open" : "Availability incomplete";
  const [picking, setPicking] = useState(false);
  const incomplete = scoped.filter(account => account.status !== "complete");
  const selectedTopic = topic.key === props.briefKey ? topic.topic : "";
  const sheet = useRef<HTMLElement>(null);
  const pointed = useRef(0);
  /** Each tap on the count brings the next counted meeting into view and lights it. */
  const showMeetings = () => {
    const list = summary.count ? meetings.filter(event => isBusyMeeting(event)) : meetings;
    const blocks = Array.from(sheet.current?.querySelectorAll<HTMLElement>("[data-calendar-timeline-scroll] [data-event]") ?? []);
    if (!list.length || !blocks.length) return;
    const wanted = occurrenceKey(list[pointed.current % list.length]!);
    pointed.current += 1;
    const block = blocks.find(node => node.dataset.event === wanted) ?? blocks[0]!;
    const calm = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    block.scrollIntoView?.({ block: "center", behavior: calm ? "auto" : "smooth" });
    blocks.forEach(node => node.removeAttribute("data-flash"));
    void block.offsetWidth;
    block.setAttribute("data-flash", "true");
    window.setTimeout(() => block.removeAttribute("data-flash"), 1600);
  };
  const [shownWeek, setShownWeek] = useState<string | null>(null);
  const [home, setHome] = useState(0);
  const [keptBothClusters, setKeptBothClusters] = useState<string[]>([]);
  const [localOverlapConfirm, setLocalOverlapConfirm] = useState<OverlapConfirmation | null>(null);
  const away = date !== today || Boolean(shownWeek && shownWeek !== weekStart(today));
  const goToday = () => { setShownWeek(null); setHome(value => value + 1); props.onDate(today); };
  const activeConfirmation = localOverlapConfirm ?? props.overlapConfirmation ?? null;
  const dismissConfirmation = () => {
    setLocalOverlapConfirm(null);
    props.onDismissOverlapConfirmation?.();
  };
  const clashes = props.onKeep ? overlapClusters(dayEvents.filter(event => (eventInterval(event)?.end ?? 0) > now))
    .filter(group => !keptBothClusters.includes(group.map(occurrenceKey).sort().join("|")))
    .map(group => {
      const clusterKey = group.map(occurrenceKey).sort().join("|");
      return <CalendarOverlapCard key={clusterKey} events={group} zone={zone} disabled={props.disabled}
        canRemove={props.canRemove} onKeep={props.onKeep!}
        onKeepBoth={() => {
          setKeptBothClusters(prev => [...prev, clusterKey]);
          setLocalOverlapConfirm({
            id: clusterKey,
            message: group.length > 2 ? `Keeping all ${group.length} meetings.` : "Keeping both meetings.",
            onUndo: () => {
              setKeptBothClusters(prev => prev.filter(k => k !== clusterKey));
              setLocalOverlapConfirm(null);
            },
          });
        }}
        onOpen={props.onOpenEvent} />;
    }) : [];
  // The week around the date is often read already: its count for this day stands in until the day's own read lands.
  const weekCount = useMemo(() => {
    const week = props.range;
    if (board || !week?.complete || date < week.start_date || date > week.end_date) return null;
    const day = dayBounds(date, zone);
    const listed = rangeEvents.filter(event => {
      const interval = isCountedBoardEvent(event) && !isAllDayEvent(event) ? eventInterval(event) : null;
      return Boolean(interval && interval.start < day.end && interval.end > day.start);
    });
    return summarizeDay(listed, day).count || listed.length;
  }, [board, props.range, rangeEvents, date, zone]);
  const scheduleBannerHeadline = board ? (
    visibleCount === 0 ? "No meetings" : <CalendarBannerCount onClick={showMeetings}>{visibleCount} {visibleCount === 1 ? "meeting" : "meetings"}</CalendarBannerCount>
  ) : weekCount === null ? "Meetings" : weekCount === 0 ? "No meetings" : `${weekCount} ${weekCount === 1 ? "meeting" : "meetings"}`;
  const live = meetings.filter(event => meetingPhase(event, now) === "live").length;
  const scheduleBannerDetail = !board ? "Checking schedule…" : live ? `${live} in progress` : firstAtText;

  const addButton = props.onAdd ? <button type="button" className={styles.addMeeting} disabled={props.disabled} onClick={click => props.onAdd?.(click.currentTarget)}><Plus aria-hidden size={14} strokeWidth={1.75} />Add</button> : null;
  return <div className={styles.schedule} data-calendar-schedule data-period={period}>
    <section ref={sheet} className={styles.sheet} aria-labelledby="schedule-heading">
      <CalendarHeroBanner kind="schedule"
        trailing={<h2 id="schedule-heading" className={heroStyles.trailingGroup}>
          {away ? <CalendarBannerToday onClick={goToday} /> : null}
          <CalendarDateTrigger size="title" disabled={props.disabled} onClick={() => setPicking(true)}>
            <time dateTime={date.slice(0, 7)}>{dateText(date, { month: "short", year: "numeric" })}</time>
          </CalendarDateTrigger>
        </h2>}
      >
        <CalendarBannerSummary busy={!board && loading} headline={scheduleBannerHeadline} detail={scheduleBannerDetail}
          note={holiday?.title ? <CalendarBannerHoliday name={holiday.title} onClick={() => props.onOpenOccasion(holiday.account_id || "default")} /> : null} />
      </CalendarHeroBanner>
      {period === "month" || period === "week" ? null
        : <WeekStrip date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} home={home} onShownWeek={setShownWeek} open read={props.range ? { from: props.range.start_date, to: props.range.end_date } : { from: date, to: date }} />}
      {period === "month" ? <MonthGrid date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} />
        : period === "week" ? <WeekBoard date={date} today={today} zone={zone} events={stripEvents} onPick={props.onDate} onOpenEvent={(event, trigger) => props.onOpenEvent(event, trigger)} onOpenGroup={props.onOpenGroup} /> : null}
      {period !== "free" ? <header className={styles.dateHeader}>
        <h2>{date === today ? "Today's schedule" : dateText(date, { weekday: "long", day: "numeric", month: "long" })}</h2>
        {date === today ? <span className={styles.dateSubtitle}>{dateText(date, { weekday: "long", day: "numeric", month: "long" })}</span> : null}
      </header> : null}
      {props.rangeError && !props.range ? <div className={styles.state} data-tone="warn" role="status"><p>Booked days could not be checked.</p></div> : null}
      {!board && period !== "free" ? addButton : null}
      {loading && !board ? <div className={styles.agenda} role="status" aria-label="Checking all connected calendars">{period === "free"
          ? <ul className={styles.grid}>{[0, 1, 2].map(index => <li key={index} className={styles.skeleton} />)}</ul>
          : <CalendarDayTimelineSkeleton />}</div>
        : !board && error ? <div className={styles.state} role="alert"><p>{error}</p><button type="button" className={styles.fileLink} onClick={props.onRetry}>Retry</button></div>
        : board ? <>
          {error ? <div className={styles.state} data-tone="warn" role="alert"><p>Latest refresh failed. Times below were last checked {board.checked_at ? clockLabel(Date.parse(board.checked_at), zone) : "earlier"}.</p><button type="button" className={styles.fileLink} onClick={props.onRetry}>Retry</button></div> : null}
          {incomplete.map(account => <div key={account.account_id} className={styles.state} data-tone="warn" role="status"><p>{account.error || `${account.google_email} could not be checked.`} Its time is not confirmed.</p><button type="button" className={styles.fileLink} onClick={() => props.onRecover(account)}>{account.status === "needs_reauth" ? "Reconnect" : "Retry check"}</button></div>)}
          {scoped.some(account => account.unreadable_calendars.length) ? <div className={styles.state} role="status"><p>Event details are not shared for {scoped.flatMap(account => account.unreadable_calendars).map(calendar => calendar.name || calendar.id).join(", ")}. Their busy time is still checked.</p></div> : null}
          {period === "free" ? <FreeTime props={props} events={dayEvents} openings={openings ?? []} complete={complete} accountId={accountId} scoped={scoped} onBack={() => props.onPeriod("day")} />
            : <section className={styles.agenda} aria-label="Selected day agenda">
              {otherItems.length ? <div className={styles.allDayRow}>
                <span className={styles.allDayLabel}>All day</span>
                <ul className={styles.allDay} aria-label="All-day meetings">{otherItems.map(event => <li key={occurrenceKey(event)}>
                  <button type="button" className={styles.chipButton} onClick={click => props.onOpenEvent(event, click.currentTarget)}>{event.title}</button></li>)}</ul>
              </div> : null}
              <div className={styles.dayLayout}>
                <div className={styles.dayMain}>
                  <CalendarDayTimeline layout={layout} accounts={scoped} accountIds={accountIds} now={now} zone={zone} date={date} today={today} nextKey={nextMeeting ? occurrenceKey(nextMeeting) : null}
                    multiAccount={multiAccount} selectedKey={props.selectedKey} onOpen={props.onOpenEvent} onRemove={props.onRemove} canRemove={props.canRemove} emptyText={date === today ? "No meetings today." : "No meetings scheduled."} />
                </div>
              </div>
              <FreeTimeDisclosure add={addButton} key={`${date}:${props.scope}:${zone}`}>{close => <FreeTime props={props} events={dayEvents} openings={openings ?? []} complete={complete} accountId={accountId} scoped={scoped} onBack={close} />}</FreeTimeDisclosure>
              {props.requests}
              <BriefPanel state={props.brief} clashes={clashes} confirmation={activeConfirmation} onDismissConfirmation={dismissConfirmation} selectedKey={selectedTopic} onSelect={key => setTopic({ key: props.briefKey, topic: key })} onAction={props.onBriefAction} busy={props.briefBusy || props.disabled} />

            </section>}
        </> : null}
    </section>
    <CalendarDateDialog open={picking} onOpenChange={setPicking} value={date} today={today} onSelect={props.onDate} />
  </div>;
}
