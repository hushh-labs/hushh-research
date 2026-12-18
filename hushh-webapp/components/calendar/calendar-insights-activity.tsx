"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Clock, FileText, RotateCcw, Search, ShieldAlert, ShieldCheck, Target } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CalendarCompactAction } from "./calendar-compact-action";
import { calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import connectTypography from "@/lib/morphy-ux/ui/connect-type-scale.module.css";
import { bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { archiveDay, firstFocusSlot, insightAttendees, insightKey, insightsFixes, insightsWeek,
  isArchiveMeeting, matchesArchive, topInsightPeople, type InsightEvent } from "@/lib/calendar/calendar-insights-model";
import { bookedLabel, eventInterval, meetingCountLabel, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import { changeCalendarActivity, readCalendarActivity, saveCalendarOutcome } from "@/lib/services/calendar-insights-activity-service";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import styles from "./calendar-insights-activity.module.css";

type Account = Pick<GoogleCalendarAccount, "account_id" | "google_email" | "connected" | "access_level" | "status" | "grant_generation" | "provider_subject_sha256">;
const readModes = ["activity", "history"] as const;
type ReadMode = typeof readModes[number];
type ReadSlice = {
  events: InsightEvent[]; complete: boolean; memoryComplete: boolean; next: number | null;
  loaded: boolean; updateRequired: boolean;
};
type State = Record<string, Partial<Record<ReadMode, ReadSlice>>>;
const needsRetry = (slice?: ReadSlice) => !!slice && (!slice.complete || !slice.memoryComplete);
const failedRead: ReadSlice = {
  events: [], complete: false, memoryComplete: false, next: null, loaded: false, updateRequired: false,
};
type HistoryFilter = "all" | "completed" | "cancelled";

const emptyState: State = {};
const hours = (minutes: number) => `${Math.round(minutes / 6) / 10} hrs`;
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const civil = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
const time = (value: number, zone: string) => new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(value);
const label = (item: Account) => item.google_email || "Google Calendar";

function Icon({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className={styles.icon} data-tone={tone} aria-hidden="true">{children}</span>;
}

function AccountPill({ event, accounts }: { event: InsightEvent; accounts: Account[] }) {
  const index = accounts.filter(account => account.account_id !== "default").findIndex(account => account.account_id === event.account_id);
  return <span className={styles.pill} data-account={event.account_id === "default" ? "primary" : index === 0 ? "secondary" : "third"}>
    {event.account_email || "Google Calendar"}
  </span>;
}

/** "14–20 Dec" when the week stays in one month, "28 Dec–3 Jan" when it does not. */
function weekRange(first: string, last: string) {
  const month = (value: string) => civil(value, { month: "short" });
  const day = (value: string) => String(Number(value.slice(8)));
  return month(first) === month(last) ? `${day(first)}–${day(last)} ${month(last)}` : `${day(first)} ${month(first)}–${day(last)} ${month(last)}`;
}

/** What One or the owner did to a meeting, in the words the owner uses: "Moved Sprint Retro to Thu 4:30 PM". */
function movedLabel(event: InsightEvent, zone: string) {
  const start = event.start?.dateTime;
  if (!start) return `Updated ${event.title}`;
  const instant = Date.parse(start);
  if (!Number.isFinite(instant)) return `Updated ${event.title}`;
  const day = civil(bookingLocalFields(new Date(instant).toISOString(), zone).date, { weekday: "short" });
  return `Moved ${event.title} to ${day} ${time(instant, zone)}`;
}

export function CalendarInsightsActivity({
  userId, accounts, scope, today, zone, now, revision, getIdToken, getVaultOwnerToken, recoverVaultOwnerToken,
  onReconnect, onChanged, files, initialFiles = false, followupsAvailable = false, coverageLimited = false,
}: {
  userId: string; accounts: Account[]; scope: string; today: string; zone: string; now: number; revision?: number;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null; recoverVaultOwnerToken?: () => Promise<string | null>;
  onReconnect?: (accountId: string) => void; onChanged?: () => void; files?: (close: () => void, showFollowups: boolean) => ReactNode; initialFiles?: boolean; followupsAvailable?: boolean; coverageLimited?: boolean;
}) {
  const accountList = useMemo(() => accounts.slice(0, 3), [accounts]);
  const authOwner = snapshotValidatedAuthSessionOwner();
  const epoch = snapshotVaultSessionEpoch();
  const identity = JSON.stringify([userId, authOwner?.generation, epoch, scope, today, zone, revision,
    accountList.map(item => [item.account_id, item.google_email, item.connected, item.grant_generation, item.provider_subject_sha256])]);
  const current = useRef(identity);
  current.current = identity;
  const inputs = useRef({ accountList, getIdToken });
  inputs.current = { accountList, getIdToken };
  const [result, setResult] = useState<{ key: string; data: State }>({ key: "", data: {} });
  const [selectedDay, setSelectedDay] = useState(today);
  const [pending, setPending] = useState<ScheduleInterval | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [person, setPerson] = useState("");
  const [agenda, setAgenda] = useState<{ key: string; text: string } | null>(null);
  const [outcome, setOutcome] = useState<{ key: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [showFiles, setShowFiles] = useState<"files" | "followups" | null>(initialFiles ? "files" : null);
  const [reload, setReload] = useState(0);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [visibleCount, setVisibleCount] = useState(40);
  const running = useRef(false);
  const data = result.key === identity ? result.data : emptyState;
  const read = useRef<AbortController | null>(null);
  const retryRead = useRef<((account: Account, modes: readonly ReadMode[]) => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    read.current = controller;
    const owner = snapshotValidatedAuthSessionOwner();
    const isCurrent = () => !controller.signal.aborted && current.current === identity &&
      isVaultSessionEpochCurrent(epoch) && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const inFlight = new Set<string>();
    async function load(account: Account, mode: ReadMode) {
      const accountId = account.account_id;
      const key = JSON.stringify([accountId, mode]);
      if (!isCurrent() || inFlight.has(key)) return;
      inFlight.add(key);
      let slice = failedRead;
      try {
        const value = await readCalendarActivity({
          accountId, accountEmail: account.google_email, today, timeZone: zone,
          getIdToken: inputs.current.getIdToken, signal: controller.signal, mode,
        });
        slice = {
          events: value.events, complete: value.complete, memoryComplete: value.memory_complete !== false,
          next: value.next_offset, loaded: true, updateRequired: value.schedule_only === true,
        };
      } catch (error) {
        if (error instanceof GoogleCalendarError && error.reasonCode === "calendar_insights_update_required") {
          slice = { ...failedRead, updateRequired: true };
        }
      } finally {
        inFlight.delete(key);
      }
      if (!isCurrent()) return;
      setResult(previous => {
        const old = previous.key === identity ? previous.data : emptyState;
        return { key: identity, data: { ...old, [accountId]: { ...old[accountId], [mode]: slice } } };
      });
    }
    retryRead.current = (account, modes) => {
      if (account.connected) modes.forEach(mode => { void load(account, mode); });
    };
    for (const account of inputs.current.accountList) retryRead.current(account, readModes);
    return () => { retryRead.current = null; controller.abort(); };
  }, [epoch, identity, reload, today, zone]);

  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === calendarRefreshKey(userId)) setReload(value => value + 1);
  }), [userId]);

  const selected = useMemo(() => accountList.filter(account => scope === "all" || account.account_id === scope), [accountList, scope]);
  const activityLoading = selected.some(account => account.connected && !data[account.account_id]?.activity);
  const historyLoading = selected.some(account => account.connected && !data[account.account_id]?.history);
  const failed = selected.flatMap(account => {
    const slices = data[account.account_id];
    const modes = readModes.filter(mode => needsRetry(slices?.[mode]));
    return !account.connected || modes.length ? [{ account, slices, modes }] : [];
  });
  const selectedEvents = useMemo(() => selected.flatMap(account => data[account.account_id]?.activity?.events ?? []), [selected, data]);
  const completeActivity = (account: Account) => data[account.account_id]?.activity?.complete === true;
  const verified = !coverageLimited && accounts.length > 0 && accounts.length <= 3 && accountList.every(completeActivity);
  const hasActivity = selectedEvents.length > 0 || selected.some(completeActivity);
  const complete = selected.length > 0 && selected.every(completeActivity) && (scope !== "all" || !coverageLimited);
  const recentComplete = complete && selected.every(account => data[account.account_id]?.activity?.memoryComplete);
  const historyComplete = selected.length > 0 && selected.every(account => {
    const history = data[account.account_id]?.history;
    return history?.complete && history.memoryComplete;
  }) && (scope !== "all" || !coverageLimited);
  const focusDestination = (scope === "all" ? accountList : selected).find(account => account.connected && account.access_level === "manage");
  const week = useMemo(() => insightsWeek(selectedEvents, today, zone), [selectedEvents, today, zone]);
  const currentDay = week.week.find(day => day.date === selectedDay) ?? week.week.find(day => day.date === today)!;
  const max = Math.max(1, ...week.week.flatMap(day => [day.meetingMinutes, day.focusMinutes]));
  const heaviest = week.week.reduce((highest, day) => day.meetingMinutes > highest.meetingMinutes ? day : highest);
  const fixes = insightsFixes(selectedEvents, now).filter(fix => selected.some(account => account.account_id === fix.event.account_id && account.access_level === "manage"));
  const recent = selectedEvents.flatMap(event => event.change && event.revision &&
    Date.parse(event.change.changed_at) >= now - 7 * 86400_000 ? [{ event, ...event.change }] : [])
    .sort((a, b) => b.changed_at.localeCompare(a.changed_at)).slice(0, 10);
  const archive = selected.flatMap(account => data[account.account_id]?.history?.events ?? []).filter(event => isArchiveMeeting(event, now, zone));
  const people = topInsightPeople(archive);
  const archiveRows = archive.filter(event => {
    if (filter === "cancelled" && event.status !== "cancelled" || filter === "completed" && event.status === "cancelled") return false;
    return (!person || insightAttendees(event).some(item => item.key === person)) && matchesArchive(event, query, zone);
  }).sort((a, b) => (archiveDay(b, zone) ?? "").localeCompare(archiveDay(a, zone) ?? "") ||
    (eventInterval(b)?.start ?? 0) - (eventInterval(a)?.start ?? 0));
  const hasOlder = selected.some(account => data[account.account_id]?.history?.next != null);

  async function loadEarlier() {
    const signal = read.current?.signal;
    if (historyBusy || !signal || signal.aborted) return;
    setHistoryBusy(true);
    await Promise.all(selected.map(async account => {
      const page = data[account.account_id]?.history, next = page?.next;
      if (next == null) return;
      try {
        const value = await readCalendarActivity({ accountId: account.account_id, accountEmail: account.google_email,
          today, timeZone: zone, getIdToken, mode: "history", offset: next, signal });
        if (!signal.aborted && current.current === identity && isVaultSessionEpochCurrent(epoch) &&
          (!authOwner || isValidatedAuthSessionOwnerCurrent(authOwner))) {
          setResult(previous => {
            const old = previous.data[account.account_id];
            if (previous.key !== identity || !old?.history || old.history !== page) return previous;
            const rows = new Map([...old.history.events, ...value.events].map(event => [insightKey(event), event]));
            const history = { ...old.history, events: [...rows.values()], next: value.next_offset,
              complete: old.history.complete && value.complete,
              memoryComplete: old.history.memoryComplete && value.memory_complete !== false };
            return { key: identity, data: { ...previous.data, [account.account_id]: { ...old, history } } };
          });
        }
      } catch {
        if (!signal.aborted && current.current === identity && isVaultSessionEpochCurrent(epoch) &&
          (!authOwner || isValidatedAuthSessionOwnerCurrent(authOwner))) setMessage(`Couldn't check older meetings for ${label(account)}. Try again.`);
      }
    }));
    setHistoryBusy(false);
  }

  async function change(accountId: string, change: Parameters<typeof changeCalendarActivity>[1], after: () => void) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    const controller = read.current;
    const isCurrent = () => current.current === identity && controller?.signal.aborted === false &&
      isVaultSessionEpochCurrent(epoch) && (!authOwner || isValidatedAuthSessionOwnerCurrent(authOwner));
    try {
      await changeCalendarActivity({ userId, accountId, zone, getVaultOwnerToken, recoverVaultOwnerToken, isCurrent }, change);
      if (!isCurrent()) return;
      after();
      setMessage(change.kind === "focus" ? "Focus time protected." : change.kind === "undo" ? "Previous time restored." : change.kind === "agenda" ? "Agenda saved to the invite." : "Meeting shortened.");
      if (onChanged) onChanged();
      else setReload(value => value + 1);
    } catch (error) {
      if (isCurrent()) setMessage(error instanceof Error ? error.message : "Calendar could not apply this change.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const eventDay = (event: InsightEvent) => archiveDay(event, zone) || today;

  async function saveOutcome(event: InsightEvent, value: string) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    const controller = read.current;
    const isCurrent = () => current.current === identity && controller?.signal.aborted === false &&
      isVaultSessionEpochCurrent(epoch) && (!authOwner || isValidatedAuthSessionOwnerCurrent(authOwner));
    try {
      const saved = await saveCalendarOutcome({
        userId, accountId: event.account_id, zone, getVaultOwnerToken, recoverVaultOwnerToken, isCurrent,
      }, event, eventDay(event), value);
      if (!isCurrent()) return;
      setOutcome(null);
      setResult(previous => {
        const entry = previous.data[event.account_id];
        if (previous.key !== identity || !entry?.history) return previous;
        const history = { ...entry.history, events: entry.history.events.map(row =>
          insightKey(row) === insightKey(event) ? { ...row, outcome: saved } : row) };
        return { ...previous, data: { ...previous.data, [event.account_id]: { ...entry, history } } };
      });
      setMessage("Outcome saved.");
    } catch (error) {
      if (isCurrent()) setMessage(error instanceof Error ? error.message : "The outcome could not be saved.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const accountPill = (event: InsightEvent) => <AccountPill event={event} accounts={accountList} />;
  const protect = () => {
    const slot = firstFocusSlot(accountList.flatMap(account => data[account.account_id]?.activity?.events ?? []), today, zone, now);
    setPending(slot);
    setMessage(slot ? "" : "No two-hour window is open this week.");
  };
  if (showFiles && files) return <div className={styles.stack}>{files(() => setShowFiles(null), showFiles === "followups")}</div>;

  return <div className={`${styles.stack} ${connectTypography.surface}`}>
    {failed.map(({ account, slices, modes }) => {
      const missing = [
        slices?.activity && !slices.activity.complete ? "weekly activity" : "",
        slices?.activity?.loaded && !slices.activity.memoryComplete && !slices.activity.updateRequired ? "recent changes" : "",
        needsRetry(slices?.history) ? "meeting history" : "",
      ].filter(Boolean);
      const updateRequired = modes.some(mode => slices?.[mode]?.updateRequired);
      return <div key={account.account_id} className={styles.banner} role="status">
        <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
        <span>{label(account)} {account.connected
          ? <>could only be checked in part. Limited coverage for {missing.join(", ")}.{updateRequired ? " More details need a private agent update." : ""}</>
          : "needs you to sign in again."}</span>
        <CalendarCompactAction onClick={() => account.connected
          ? retryRead.current?.(account, modes) : onReconnect?.(account.account_id)}>Retry</CalendarCompactAction>
      </div>;
    })}
    {message && <p className={styles.feedback} role="status">{message}</p>}
    <section className={styles.card} aria-labelledby="calendar-insights-week">
      <header className={styles.header}>
        <div><h2 id="calendar-insights-week">This week at a glance</h2>
          <p>{weekRange(week.week[0]!.date, week.week[6]!.date)} · Scheduled meetings &amp; uninterrupted ≥90m focus windows</p>
        </div>
        <CalendarCompactAction className={styles.protect} disabled={busy || !verified || !focusDestination} onClick={protect}>
          <Target size={14} strokeWidth={1.75} aria-hidden="true" /> + Protect 2h focus
        </CalendarCompactAction>
      </header>
      {pending && focusDestination && verified && <div className={styles.confirm} role="group" aria-label="Confirm focus time">
        <span>{civil(bookingLocalFields(new Date(pending.start).toISOString(), zone).date, { weekday: "short", day: "numeric", month: "short" })} · {time(pending.start, zone)}–{time(pending.end, zone)} · {label(focusDestination)}</span>
        <CalendarCompactAction disabled={busy} onClick={() => setPending(null)}>Cancel</CalendarCompactAction>
        <CalendarCompactAction disabled={busy} onClick={() => void change(focusDestination.account_id, {
          kind: "focus", ...pending, day: bookingLocalFields(new Date(pending.start).toISOString(), zone).date, accountIds: accountList.map(account => account.account_id),
        }, () => setPending(null))}>Confirm focus time</CalendarCompactAction>
      </div>}
      <div className={styles.tiles}>
        <div className={styles.tile}><Icon tone="blue"><Clock strokeWidth={1.75} /></Icon><div><p>Meeting time</p>
          <strong>{hasActivity ? hours(week.meetingMinutes) : activityLoading ? "…" : "—"}</strong>
          <small>{hasActivity ? meetingCountLabel(week.meetingCount) : "Calendar coverage unavailable"}{complete ? ` · ${week.delta === 0 ? "Same as last week" : `${bookedLabel(Math.abs(week.delta))} ${week.delta < 0 ? "lighter" : "more"} than last week`}` : ""}</small></div>
        </div>
        <div className={styles.tile}><Icon tone="teal"><Target strokeWidth={1.75} /></Icon><div><p>Deep focus</p>
          <strong>{hasActivity ? hours(week.focusMinutes) : "—"}</strong><small>{complete ? `${count(week.focusCount, "block")} of ≥90m uninterrupted time` : hasActivity ? "Estimate from available calendars" : "Waiting for calendar coverage"}</small></div>
        </div>
        <div className={styles.tile}><Icon tone={fixes.length ? "amber" : "teal"}>
          {fixes.length ? <ShieldAlert strokeWidth={1.75} /> : <ShieldCheck strokeWidth={1.75} />}</Icon>
          <div><p>Schedule health</p><strong className={fixes.length ? styles.warning : styles.focus}>
            {fixes.length ? count(fixes.length, "quick fix") : complete ? "All clear" : activityLoading ? "Checking calendars" : "Partial coverage"}
          </strong><small>{fixes.length ? "Review below" : complete ? "No quick fixes needed" : "Schedule coverage is partial"}</small></div>
        </div>
      </div>
      <div className={styles.legend}><span>Meetings</span><span>Deep focus (≥90m)</span><small>Tap a day</small></div>
      <div className={styles.chart} aria-label="Meeting and deep focus time by day">
        {week.week.map(day => <button key={day.date} type="button" className={styles.day} aria-pressed={currentDay.date === day.date}
          aria-label={`${civil(day.date, { weekday: "long", month: "long", day: "numeric" })}, ${hasActivity ? `${bookedLabel(day.meetingMinutes)} meetings, ${bookedLabel(day.focusMinutes)} focus` : "Calendar coverage unavailable"}`}
          onClick={() => setSelectedDay(day.date)}>
          <small className={styles.chartValue}>{currentDay.date === day.date ? (hasActivity ? `${bookedLabel(day.meetingMinutes)} / ${bookedLabel(day.focusMinutes)}` : "—") : "\u00a0"}</small>
          <span className={styles.bars} aria-hidden="true">
            <i style={{ height: `${Math.max(4, 100 * day.meetingMinutes / max)}%` }} data-empty={!day.meetingMinutes} />
            <i style={{ height: `${Math.max(4, hasActivity ? 100 * day.focusMinutes / max : 0)}%` }} data-empty={!hasActivity || !day.focusMinutes} />
          </span>
          <span className={styles.dayName}>{civil(day.date, { weekday: "short" })} {Number(day.date.slice(8))}{day.date === heaviest.date && day.meetingMinutes > 0 && <i title="Heaviest meeting day" />}</span>
          <span className={styles.today} data-today={day.date === today}>{day.date === today ? "Today" : "\u00a0"}</span>
        </button>)}
      </div>
      <div className={styles.daySummary} aria-live="polite">
        <strong>{civil(currentDay.date, { weekday: "short", day: "numeric", month: "short" })}{currentDay.date === today ? " (Today)" : ""}</strong>
        {" · "}{hasActivity ? `${bookedLabel(currentDay.meetingMinutes)} in ${meetingCountLabel(currentDay.meetings)}` : "Waiting for Calendar coverage"}
        {hasActivity && <> · <b className={styles.focus}>{bookedLabel(currentDay.focusMinutes)} deep focus</b> across {count(currentDay.focus.length, "open block")}</>}
      </div>
    </section>

    <section className={styles.card} aria-labelledby="calendar-insights-health">
      <header className={styles.header}><h2 id="calendar-insights-health">Schedule health &amp; recent changes
        {fixes.length > 0 && <small className={styles.healthBadge}>{count(fixes.length, "quick fix")}</small>}</h2><p>Live Calendar + Undo</p></header>
      {!fixes.length && !recent.length && <p className={styles.empty}>{recentComplete ? "No quick fixes or recent changes." : activityLoading ? "Checking your schedule…" : "Some schedule fixes or recent changes could not be checked."}</p>}
      {fixes.map(fix => {
        const key = `${fix.kind}:${insightKey(fix.event)}`;
        const editing = agenda?.key === key;
        return <div key={key} className={styles.row}>
          <Icon tone={fix.kind === "agenda" ? "indigo" : "amber"}>{fix.kind === "agenda" ? <FileText strokeWidth={1.75} /> : <AlertTriangle strokeWidth={1.75} />}</Icon>
          <div className={styles.rowMain}>
            <strong>{fix.kind === "agenda" ? "Missing agenda (<24h)" : "Back-to-back warning (0m gap)"}</strong>
            <p>{fix.event.title}{fix.kind === "shorten" ? ` into ${fix.next.title}` : ""} {accountPill(fix.event)}</p>
            {editing && <form className={styles.form} onSubmit={event => {
              event.preventDefault();
              const text = agenda.text.trim();
              if (text) void change(fix.event.account_id, { kind: "agenda", event: fix.event, day: eventDay(fix.event), text }, () => setAgenda(null));
            }}><Input aria-label="Meeting agenda" maxLength={320} value={agenda.text} onChange={event => setAgenda({ key, text: event.target.value })} autoFocus />
              <CalendarCompactAction type="submit" disabled={busy || !agenda.text.trim()}>Save to invite</CalendarCompactAction>
              <CalendarCompactAction onClick={() => setAgenda(null)}>Cancel</CalendarCompactAction>
            </form>}
          </div>
          {!editing && (fix.kind === "agenda" ? <CalendarCompactAction disabled={busy} onClick={() => setAgenda({ key, text: "" })}>Add agenda</CalendarCompactAction>
            : <CalendarCompactAction disabled={busy} onClick={() => {
              void change(fix.event.account_id, {
                kind: "shorten", event: fix.event, day: eventDay(fix.event), minutes: fix.minutes,
              }, () => undefined);
            }}>Shorten to {fix.minutes}m</CalendarCompactAction>)}
        </div>;
      })}
      {recent.map(item => <div key={insightKey(item.event)} className={styles.row}>
        <Icon tone="indigo"><RotateCcw strokeWidth={1.75} /></Icon><div className={styles.rowMain}>
          <strong><span className={styles.auditBadge}>{item.agent ? "One changed this" : "Calendar changed"}</span> {movedLabel(item.event, zone)}</strong>
          <p>{time(Date.parse(item.start_at), zone)}–{time(Date.parse(item.end_at), zone)}
            {item.event.start?.dateTime && item.event.end?.dateTime && <> → {time(Date.parse(item.event.start.dateTime), zone)}–{time(Date.parse(item.event.end.dateTime), zone)}</>} {accountPill(item.event)}</p>
        </div><CalendarCompactAction className={styles.undo} disabled={busy} onClick={() => void change(item.event.account_id,
          { kind: "undo", event: item.event, day: eventDay(item.event), startAt: item.start_at, endAt: item.end_at },
          () => undefined)}>Undo</CalendarCompactAction>
      </div>)}
    </section>

    <section className={styles.card} aria-labelledby="calendar-insights-archive">
      <header className={styles.header}>
        <div><h2 id="calendar-insights-archive">Past &amp; cancelled meetings</h2><p>Searchable 90+ day history with saved cancel reasons &amp; outcomes</p></div>
        <div className={styles.headerActions}>
          {files && <CalendarCompactAction onClick={() => setShowFiles("files")}>Meeting files</CalendarCompactAction>}
          {files && followupsAvailable && <CalendarCompactAction onClick={() => setShowFiles("followups")}>Follow-ups</CalendarCompactAction>}
        </div>
      </header>
      <div className={styles.filters}>
        <label className={styles.search}><Search size={16} strokeWidth={1.75} aria-hidden="true" /><Input type="search" aria-label="Search past meetings" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search person, topic, cancel reason, or date..." /></label>
        <div className={styles.segmented} role="group" aria-label="Meeting status">
          {(["all", "completed", "cancelled"] as const).map(value => <button type="button" key={value} aria-pressed={value === filter} onClick={() => setFilter(value)}>{value[0]!.toUpperCase() + value.slice(1)}</button>)}
        </div>
      </div>
      <div className={styles.people} role="group" aria-label="Top people">
        <button type="button" aria-pressed={!person} onClick={() => setPerson("")}>All people</button>
        {people.map((item, index) => <button key={item.key} type="button" aria-pressed={person === item.key} onClick={() => setPerson(item.key)}>
          <span data-tone={["blue", "teal", "indigo", "amber"][index % 4]}>{item.label.slice(0, 2).toUpperCase()}</span>{item.label} · {item.count}
        </button>)}
      </div>
      {!archiveRows.length && <p className={styles.empty}>{historyLoading ? "Checking past meetings…" : !historyComplete ? "Some meeting history could not be checked." : query || person || filter !== "all" ? "No meetings match these filters." : "No past meetings in this window."}</p>}
      {archiveRows.slice(0, visibleCount).map(event => {
        const date = archiveDay(event, zone), interval = eventInterval(event), cancelled = event.status === "cancelled";
        const attendees = insightAttendees(event).slice(0, 4);
        const editing = outcome?.key === insightKey(event);
        return <div className={styles.row} key={insightKey(event)}>
          <div className={styles.date}><span>{date ? civil(date, { month: "short" }) : "Date"}</span><b>{date ? Number(date.slice(8)) : "—"}</b></div>
          <div className={styles.rowMain}>
            <strong className={cancelled ? styles.cancelled : undefined}>{event.title}</strong>
            {cancelled && <small className={styles.cancelBadge}>Cancelled</small>} {accountPill(event)}
            <p>{interval ? `${time(interval.start, zone)}–${time(interval.end, zone)} · ${bookedLabel((interval.end - interval.start) / 60_000)}` : date ? "All day" : ""}
              {attendees.length > 0 && ` · With ${attendees.map(item => item.label).join(", ")}`}</p>
            {event.cancel_reason && <p className={styles.cancelBadge}>Reason: {event.cancel_reason}</p>}
            {event.outcome && <p className={styles.outcome}>Outcome: {event.outcome}{!cancelled && date && !editing && <> <button type="button" className={styles.editOutcome} disabled={busy} aria-label={`Edit outcome for ${event.title}`}
              onClick={() => setOutcome({ key: insightKey(event), text: event.outcome || "" })}>Edit</button></>}</p>}
            {editing && <form className={styles.form} onSubmit={submit => {
              submit.preventDefault();
              if (outcome.text.trim()) void saveOutcome(event, outcome.text);
            }}>
              <Input autoFocus aria-label="Meeting outcome" maxLength={320} value={outcome.text}
                onChange={input => setOutcome({ key: insightKey(event), text: input.target.value })} />
              <CalendarCompactAction type="submit" disabled={busy || !outcome.text.trim()}>Save outcome</CalendarCompactAction>
              <CalendarCompactAction onClick={() => setOutcome(null)}>Cancel</CalendarCompactAction>
            </form>}
          </div>
          {!cancelled && date && !editing && !event.outcome && <CalendarCompactAction disabled={busy}
            onClick={() => setOutcome({ key: insightKey(event), text: "" })}>
            + Add outcome
          </CalendarCompactAction>}
        </div>;
      })}
      {archiveRows.length > visibleCount && <CalendarCompactAction onClick={() => setVisibleCount(value => value + 40)}>Show more meetings</CalendarCompactAction>}
      {hasOlder && <CalendarCompactAction disabled={historyBusy} onClick={() => void loadEarlier()}>{historyBusy ? "Checking…" : "Load earlier meetings"}</CalendarCompactAction>}
    </section>
  </div>;
}
