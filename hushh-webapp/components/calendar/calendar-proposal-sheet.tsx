"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle, CalendarDays, ChevronLeft, ChevronRight, List } from "@/components/icons";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import {
  compactRange, dayLabel, intervalOf, openingLabel,
  type InvitationDayOpenings, type InvitationOpening,
} from "@/lib/calendar/calendar-invitation-model";
import {
  accountProblem, availabilityLine, dayBlocks, instantAt, overlaps, peopleRead, proposalProblem, PROPOSAL_HORIZON_DAYS, unreadAccounts, wallParts, wholeDayProblem,
  type InvitationDayView, type NamedMeeting, type Proposal,
} from "@/lib/calendar/calendar-invitation-day";
import { availabilityFor } from "@/lib/calendar/calendar-invitation-availability";
import { clockLabel, dayBounds, shiftDate, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import { CalendarGuestAvatar } from "./calendar-guest-avatar";
import { Sheet } from "./calendar-invitation-sheets";
import { ProposalTimeline, type TimelineColumn } from "./calendar-proposal-timeline";
import boardStyles from "./calendar-invitations-board.module.css";
import styles from "./calendar-proposal.module.css";

type Read<T> = { date: string; state: "loading" } | { date: string; state: "failed" } | { date: string; state: "ready"; result: T };

/**
 * One read per day, remembered only when the day was fully read, so "Try again" really reads it
 * again. A day that is still arriving, one that failed and one that came back partial are three
 * different things and are never collapsed into "nothing here".
 */
function useDayRead<T>(date: string, attempt: number, revision: number, load: (date: string) => Promise<T>, whole: (value: T) => boolean): [Read<T>, (date: string) => void] {
  const [read, setRead] = useState<Read<T>>({ date, state: "loading" });
  const cache = useRef(new Map<string, T>());
  const latest = useRef({ load, whole });
  useEffect(() => { latest.current = { load, whole }; });
  // A newly connected account can see more, so nothing read before it is kept.
  useEffect(() => { cache.current.clear(); }, [revision]);
  useEffect(() => {
    const known = cache.current.get(date);
    if (known) { setRead({ date, state: "ready", result: known }); return; }
    let current = true;
    setRead({ date, state: "loading" });
    latest.current.load(date).then(result => {
      if (!current) return;
      if (latest.current.whole(result)) cache.current.set(date, result);
      setRead({ date, state: "ready", result });
    }).catch(() => { if (current) setRead({ date, state: "failed" }); });
    return () => { current = false; };
  }, [date, attempt, revision]);
  return [read, (forgotten: string) => { cache.current.delete(forgotten); }];
}

function busySummary(busy: ScheduleInterval[], zone: string, events: NamedMeeting[] = []): string {
  if (events.length) {
    const blocks = dayBlocks(busy, events);
    return `${blocks.slice(0, 6).map(block => `${block.title} ${compactRange(block, zone)}`).join(", ")}${blocks.length > 6 ? " and more" : ""}`;
  }
  return busy.length ? `busy ${busy.slice(0, 6).map(block => compactRange(block, zone)).join(", ")}${busy.length > 6 ? " and more" : ""}` : "free all day";
}

function minutesOfDay(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

const MINUTE = 60_000;
/** Suggested times shown at once: enough to be a real choice, few enough to be one glance. */
const SUGGESTED = 6;

export type Proposed = { opening: InvitationOpening };
type Status = { tone: "ok" | "warn" | "error" | "info"; text: string; retry?: boolean };

/**
 * Offer another time: one screen. The times that suit everyone who could be read, who is free at the
 * chosen one, a date with its start and end, and the day itself with a column for the owner (every
 * connected account) and one for each other person whose calendar could be read. A calendar that could
 * not be read is named in the list, never drawn as a column and never shown as free. A meeting is named
 * where one of the owner's own accounts may see it, and reads "Busy" where it may not.
 *
 * The owner reviews the email before sending. A proposal leaves Calendar unchanged.
 */
export function ProposeTimeSheet({ event, organizer, zone, today, now, initial, loadOpenings, loadDayView, photoFor, onReconnect, onAddAccount, revision = 0, busy, notice, onSend, onClose }: {
  event: CalendarInvitation; organizer: string; zone: string; today: string; now: number;
  /** The time it opens on: the card's suggestion, or what the owner had chosen before reviewing the email. */
  initial?: Proposed;
  loadOpenings: (date: string) => Promise<InvitationDayOpenings>; loadDayView: (date: string) => Promise<InvitationDayView>;
  /** The HUSSH photo for a person in the "Who is free" list, if they have one. */
  photoFor?: (key: string, label: string) => string | null;
  /** Sign an account of the owner's in again. Absent where that cannot be done from here. */
  onReconnect?: (accountId: string) => void;
  /** Connect one more Google account, such as the work account that can see a colleague's calendar. */
  onAddAccount?: () => void;
  /** Changes when the owner's connected accounts do, so availability is read again. */
  revision?: number;
  busy: boolean; notice: string | null;
  onSend: (proposed: Proposed) => void; onClose: () => void;
}) {
  const field = useId();
  const original = intervalOf(event.start, event.end);
  const minutes = original ? Math.max(1, Math.round((original.end - original.start) / MINUTE)) : 30;
  const lastDay = shiftDate(today, PROPOSAL_HORIZON_DAYS);
  // One date, a start and an end on it. An end at 00:00 is the midnight that closes that same day.
  const [expanded, setExpanded] = useState(false);
  const [agenda, setAgenda] = useState(false);
  const agendaToggle = useRef<HTMLButtonElement>(null);
  const [browse, setBrowse] = useState<{ date: string; page: number } | null>(null);
  const [fields, setFields] = useState(() => {
    if (initial) {
      const start = wallParts(Date.parse(initial.opening.start_at), zone), end = wallParts(Date.parse(initial.opening.end_at), zone);
      return { date: start.date, startTime: start.time, endTime: end.time };
    }
    const day = original ? wallParts(original.start, zone).date : today, first = day < today ? today : day > lastDay ? lastDay : day;
    return { date: first, startTime: "", endTime: "" };
  });
  const [touched, setTouched] = useState(Boolean(initial));
  const [attempt, setAttempt] = useState(0);
  const [checking, setChecking] = useState(false);
  const [late, setLate] = useState<string | null>(null);
  const date = fields.date;

  const [suggestions] = useDayRead(date, attempt, revision, loadOpenings, value => value.complete);
  const [day, forgetDay] = useDayRead(date, attempt, revision, loadDayView, value => value.you.complete);
  const ready = day.state === "ready" && day.date === date ? day.result : null;
  const offered = suggestions.state === "ready" && suggestions.date === date ? suggestions.result : null;
  const reading = day.state === "loading" || day.date !== date;
  const busyNow = busy || checking;

  const endDate = fields.endTime === "00:00" && fields.startTime !== "00:00" ? shiftDate(fields.date, 1) : fields.date;
  const startAt = fields.startTime ? instantAt(fields.date, fields.startTime, zone) : null;
  const endAt = fields.endTime ? instantAt(endDate, fields.endTime, zone) : null;
  const proposal: Proposal | null = startAt !== null && endAt !== null ? { start: startAt, end: endAt } : null;
  const problem = proposal ? proposalProblem(proposal, { now, zone, today }) : fields.startTime || fields.endTime ? "Choose a start and an end." : null;
  // What a tap on the day, a new start time or a suggestion keeps: the proposal's own length, else the invitation's.
  const length = proposal && proposal.end > proposal.start ? proposal.end - proposal.start : minutes * MINUTE;

  const set = (next: Proposal) => {
    setBrowse(null);
    const start = wallParts(next.start, zone), end = wallParts(next.end, zone);
    setTouched(true); setLate(null);
    setFields({ date: start.date, startTime: start.time, endTime: end.time });
  };
  const changeDay = (value: string) => {
    setBrowse(null);
    setLate(null);
    if (value) setFields(previous => ({ ...previous, date: value }));
  };
  const type = (change: Partial<typeof fields>) => { setTouched(true); setLate(null); setFields(previous => ({ ...previous, ...change })); };
  // A new start moves the end with it, so the length stays the invitation's; the end can still be set on its own.
  const changeStart = (value: string) => {
    const start = value ? instantAt(fields.date, value, zone) : null;
    if (start === null) { type({ startTime: value }); return; }
    set({ start, end: Math.min(start + length, dayBounds(fields.date, zone).end) });
  };

  // Until the owner picks something, the suggestion nearest the requested time of day is the proposal.
  useEffect(() => {
    if (touched || fields.startTime || !offered?.complete || !offered.openings.length) return;
    const aim = original ? minutesOfDay(wallParts(original.start, zone).time) : 9 * 60;
    const distance = (opening: InvitationOpening) => Math.abs(minutesOfDay(wallParts(Date.parse(opening.start_at), zone).time) - aim);
    const nearest = [...offered.openings].sort((a, b) => distance(a) - distance(b))[0]!;
    set({ start: Date.parse(nearest.start_at), end: Date.parse(nearest.end_at) });
    // `set` only reads the zone; the suggestion arriving is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offered, touched]);

  const youBusy = Boolean(proposal && ready && overlaps(proposal, ready.you.busy));
  const known = ready ? ready.people.filter(person => person.state === "known") : [];
  const hidden = ready ? ready.people.filter(person => person.state === "unknown") : [];
  const busyPeople = proposal && !problem ? known.filter(person => overlaps(proposal, person.busy)) : [];
  const read = peopleRead(ready?.people ?? []);
  const problems = unreadAccounts(ready?.you.accounts, offered?.accounts);
  const canSend = Boolean(proposal) && !problem && !busyNow && Boolean(ready?.you.complete) && !youBusy;

  // Only readable calendars have columns. The roster includes everyone.
  const columns: TimelineColumn[] = ready ? [
    { key: "you", label: "You", state: ready.you.complete ? "known" : "unknown", hint: ready.you.complete ? undefined : "Not fully read", busy: ready.you.busy, events: ready.you.events, summary: ready.you.complete ? busySummary(ready.you.busy, zone, ready.you.events) : "Not fully read" },
    ...known.map(person => ({
      key: person.key, label: person.label, state: "known" as const, busy: person.busy, events: person.events,
      hint: person.organizer ? "Organizer" : undefined, summary: busySummary(person.busy, zone, person.events),
    })),
  ] : [{ key: "you", label: "You", state: "unknown", hint: reading ? "Checking…" : "Couldn’t be checked", busy: [], summary: reading ? "still being read" : "could not be read" }];

  // One line, in order of what matters most: a mistake, a read still in flight, then how the time suits people.
  let status: Status;
  if (late) status = { tone: "error", text: late };
  else if (problem) status = { tone: "error", text: problem };
  else if (reading) status = { tone: "info", text: "Checking availability…" };
  else if (day.state === "failed") status = { tone: "error", text: "This day couldn’t be checked, so no time can be confirmed as free.", retry: true };
  else if (ready && !ready.you.complete) status = { tone: "error", text: "Some of your calendars couldn’t be checked, so this time can’t be confirmed as free." };
  else if (proposal) status = availabilityLine({ youBusy, busy: busyPeople.map(person => person.label), read });
  else status = { tone: "info", text: "Pick a time on the day, or choose a suggestion." };

  // Everyone on the invitation in one list: free or busy at the chosen time, or why that cannot be said.
  const unreadable = new Map(hidden.map(person => [person.key, person.reason === "not_shared" ? "Not shared" : "Not checked"]));
  const who = ready ? availabilityFor(ready, proposal && !problem ? proposal : { start: 0, end: 0 }).rows.map(row => ({
    ...row, text: unreadable.get(row.key) ?? (!proposal || problem ? "" : row.state === "free" ? "Free" : row.state === "busy" ? "Busy" : "Not checked"),
  })) : [];
  const fit = (opening: InvitationOpening): string | null => {
    if (!ready) return null;
    const rows = availabilityFor(ready, { start: Date.parse(opening.start_at), end: Date.parse(opening.end_at) }).rows;
    if (rows.some(row => row.state === "busy")) return "Someone is busy";
    const unread = rows.filter(row => row.state === "unknown");
    if (!unread.length) return "Everyone free";
    // The list's own words: a calendar nobody shared is not one that failed to load.
    return `${unread.length} ${unread.every(row => unreadable.get(row.key) === "Not shared") ? "not shared" : "not checked"}`;
  };

  // Only highlight full-length suggestions that fit the calendars shown.
  // Manual proposals and the draft review keep their own existing checks.
  const options = useMemo(() => {
    if (!offered?.complete || !ready?.you.complete) return [];
    const day = dayBounds(date, zone);
    return offered.openings.filter(opening => {
      const start = Date.parse(opening.start_at), end = Date.parse(opening.end_at);
      if (start <= now || start < day.start || end > day.end || end - start !== minutes * MINUTE) return false;
      const span = { start, end };
      return !overlaps(span, ready.you.busy) && ready.people.every(p => p.state !== "known" || !overlaps(span, p.busy));
    }).sort((a, b) => Date.parse(a.start_at) - Date.parse(b.start_at));
  }, [offered, ready, date, zone, now, minutes]);
  const shared = Boolean(proposal && !problem && ready?.you.complete && !youBusy && !busyPeople.length);
  const aim = proposal?.start ?? original?.start ?? now;
  const nearest = options.reduce((best, item, i) => Math.abs(Date.parse(item.start_at) - aim) <
    Math.abs(Date.parse(options[best]!.start_at) - aim) ? i : best, 0);
  const pages = Math.ceil(options.length / SUGGESTED);
  const page = Math.max(0, Math.min(pages - 1, browse?.date === date ? browse.page : Math.floor(nearest / SUGGESTED)));
  const chips = options.slice(page * SUGGESTED, (page + 1) * SUGGESTED);
  const loadingChips = reading || suggestions.state === "loading" || suggestions.date !== date;

  const submit = async () => {
    if (!proposal || !canSend) return;
    setChecking(true); setLate(null);
    try {
      // The day is read again before the email review: a time taken since is found here, on every account.
      const fresh = await loadDayView(date);
      if (!fresh.you.complete || overlaps(proposal, fresh.you.busy)) {
        setLate("That time is no longer free on every calendar. Choose another time. Nothing was sent.");
        forgetDay(date); setAttempt(value => value + 1);
        return;
      }
    } catch { setLate("Your calendars couldn’t be re-checked just now. Nothing was sent. Try again."); return; }
    finally { setChecking(false); }
    onSend({ opening: { start_at: new Date(proposal.start).toISOString(), end_at: new Date(proposal.end).toISOString() } });
  };

  const bounds = dayBounds(date, zone);
  const when = original ? `${dayLabel(original.start, zone)} · ${compactRange(original, zone)}` : "All day";
  const retry = <> <button type="button" className={boardStyles.inlineLink} disabled={busyNow} onClick={() => setAttempt(value => value + 1)}>Try again</button></>;
  return <Sheet title="Offer another time" wide onClose={onClose} busy={busyNow}
    footer={<div className={styles.confirmBar}>
      <div><strong>{dayLabel(bounds.start, zone)}</strong>
        <span>{proposal && !problem ? compactRange(proposal, zone) : "Choose a time"}</span></div>
      <button type="submit" form={`${field}-form`} className={`${boardStyles.primary} ${styles.review}`} disabled={!canSend}>
      {busy ? "Drafting…" : checking ? "Checking…" : "Review draft"}
    </button></div>}>
    <div className={boardStyles.form}>
      <form id={`${field}-form`} className={styles.proposal} onSubmit={submitted => { submitted.preventDefault(); void submit(); }}>
        <div className={styles.top}>
          <div className={styles.eventHead}><strong>{event.title}</strong><span>{`${when} · From ${organizer}`}</span></div>
          {chips.length ? <div className={styles.suggested}>
            <div className={styles.openingHeading}>
              <strong>{known.length ? hidden.length ? "Shared openings" : "Free together" : "Your openings"}</strong>
              <span>{minutes} min</span>
              {pages > 1 ? <div className={styles.pageControls}>
                <button type="button" aria-label="Previous free times" disabled={busyNow || page === 0} onClick={() => setBrowse({ date, page: page - 1 })}><ChevronLeft size={16} aria-hidden /></button>
                <span aria-live="polite">{page + 1}/{pages}</span>
                <button type="button" aria-label="More free times" disabled={busyNow || page + 1 === pages} onClick={() => setBrowse({ date, page: page + 1 })}><ChevronRight size={16} aria-hidden /></button>
              </div> : null}
            </div>
            <div className={styles.chips} data-count={chips.length}>{chips.map(opening => {
              const picked = proposal !== null && Date.parse(opening.start_at) === proposal.start && Date.parse(opening.end_at) === proposal.end;
              const note = fit(opening);
              return <button key={opening.start_at} type="button" className={styles.chip} aria-pressed={picked} disabled={busyNow}
                onClick={() => set({ start: Date.parse(opening.start_at), end: Date.parse(opening.end_at) })}>
                <span aria-hidden>{clockLabel(Date.parse(opening.start_at), zone).toUpperCase()}</span>
                <span className="sr-only">{openingLabel(opening, zone)} {note}</span>
              </button>;
            })}</div></div>
            : offered?.complete && ready?.you.complete ? <div className={styles.noMatch}>
                <span>{`No shared ${minutes} min suggestion for this day.`}</span>
                {date < lastDay && <button type="button" disabled={busyNow} onClick={() => changeDay(shiftDate(date, 1))}>Check next day <ChevronRight size={14} aria-hidden /></button>}
              </div>
              : suggestions.state === "failed" ? <p className={boardStyles.hint}>Suggested times couldn’t be loaded.</p>
                : loadingChips ? <p className={boardStyles.hint}>Finding free times…</p> : null}
          <div className={styles.when} role="group" aria-label="Proposed time">
            <strong>Proposed time</strong>
            <input type="date" aria-label="Start date" required min={today} max={lastDay} value={fields.date} disabled={busyNow} onChange={changed => changeDay(changed.target.value)} />
            <div className={styles.span}>
              <input type="time" aria-label="Start time" required step={300} value={fields.startTime} disabled={busyNow} onChange={changed => changeStart(changed.target.value)} />
              <span aria-hidden="true">–</span>
              <input type="time" aria-label="End time" required step={300} value={fields.endTime} disabled={busyNow} onChange={changed => type({ endTime: changed.target.value })} />
            </div>
          </div>
          <p className={styles.line} data-tone={status.tone} role="status" aria-live="polite">
            {status.tone === "ok" ? <CheckCircle aria-hidden weight="fill" className={styles.lineIcon} /> : status.tone === "warn" || status.tone === "error" ? <AlertTriangle aria-hidden weight="fill" className={styles.lineIcon} /> : null}
            <span>{status.text}{status.retry ? retry : null}</span>
          </p>
          {who.length > 1 ? <>
            <button className={styles.participants} type="button" aria-expanded={expanded} aria-controls={`${field}-people`} onClick={() => setExpanded(!expanded)}>
              {who.length} participants <ChevronRight size={15} aria-hidden />
            </button>
            <ul id={`${field}-people`} className={styles.who} data-expanded={expanded} aria-label="Who is free">
            {who.map(row => <li key={row.key}>
              <CalendarGuestAvatar className={styles.whoAvatar} name={row.label} photoUrl={photoFor?.(row.key, row.label)} />
              <span className={styles.whoName}>{row.label}</span>
              <span className={styles.whoState} data-state={row.text ? row.state : undefined}>{row.text}</span>
            </li>)}
          </ul></> : null}
          {hidden.length && ready?.workspaceDomain ? <div className={styles.workspaceHint}>
            <span>{`Sign in with your @${ready.workspaceDomain} account to see teammate busy times.`}</span>
            {onAddAccount ? <button type="button" disabled={busyNow} onClick={onAddAccount}>Add account</button> : null}
          </div> : null}
          {problems.length ? <ul className={styles.problems} role="alert">
            {problems.map(account => { const fix = accountProblem(account); return <li key={`${account.accountId}:${account.reason}`}>
              <span>{fix.text}</span>
              {fix.reconnect && onReconnect ? <button type="button" disabled={busyNow} onClick={() => onReconnect(account.accountId)}>Reconnect</button> : null}
            </li>; })}
            <li><button type="button" disabled={busyNow} onClick={() => setAttempt(value => value + 1)}>Try again</button></li>
          </ul> : null}
          {notice ? <p role="alert" className={boardStyles.notice}>{notice}</p> : null}
        </div>
        <div className={styles.dayArea}>
          <div className={styles.timeline}>
            <div className={styles.bar}>
              <span className={styles.step}>
                <button type="button" aria-label="Previous day" disabled={busyNow || date <= today} onClick={() => changeDay(shiftDate(date, -1))}><ChevronLeft size={16} aria-hidden /></button>
                <strong>{dayLabel(bounds.start, zone, { weekday: "long", day: "numeric", month: "short" })}</strong>
                <button type="button" aria-label="Next day" disabled={busyNow || date >= lastDay} onClick={() => changeDay(shiftDate(date, 1))}><ChevronRight size={16} aria-hidden /></button>
              </span>
              <button ref={agendaToggle} className={styles.mode} type="button" onClick={() => setAgenda(!agenda)}>
                {agenda ? <><CalendarDays size={16} aria-hidden /> Day view</> : <><List size={16} aria-hidden /> All meetings</>}
              </button>
            </div>
            <ProposalTimeline onExpand={() => { setAgenda(true); agendaToggle.current?.focus({ preventScroll: true }); }} agenda={agenda} shared={shared}
              openings={options.map(o => ({ start: Date.parse(o.start_at), end: Date.parse(o.end_at) }))}
              date={date} zone={zone} columns={columns} original={ready?.original ?? original} proposal={proposal}
              minutes={proposal && proposal.end > proposal.start ? Math.max(5, Math.round((proposal.end - proposal.start) / MINUTE)) : minutes} now={now} disabled={busyNow} onPick={set} />
          </div>
        </div>
      </form>
    </div>
  </Sheet>;
}

/**
 * Offer another day: an all-day invitation is answered with one whole day, never a time slot. The
 * day must be clear on every calendar of the owner's, because it is held until the organizer replies.
 * What other people have that day only warns. The same two steps follow: review the email, then send.
 */
export function ProposeDaySheet({ event, organizer, zone, today, initial, loadDayView, onReconnect, revision = 0, busy, notice, onSend, onClose }: {
  event: CalendarInvitation; organizer: string; zone: string; today: string; initial?: Proposed;
  loadDayView: (date: string) => Promise<InvitationDayView>; onReconnect?: (accountId: string) => void; revision?: number;
  busy: boolean; notice: string | null;
  onSend: (proposed: Proposed) => void; onClose: () => void;
}) {
  const field = useId();
  const requested = event.start?.date, first = shiftDate(today, 1), lastDay = shiftDate(today, PROPOSAL_HORIZON_DAYS);
  const [date, setDate] = useState(() => {
    if (initial) return wallParts(Date.parse(initial.opening.start_at), zone).date;
    const next = requested && requested >= today ? shiftDate(requested, 1) : first;
    return next <= lastDay ? next : requested === first ? shiftDate(first, 1) : first;
  });
  const [attempt, setAttempt] = useState(0);
  const [checking, setChecking] = useState(false);
  const [late, setLate] = useState<string | null>(null);
  const [day, forgetDay] = useDayRead(date, attempt, revision, loadDayView, value => value.you.complete);
  const ready = day.state === "ready" && day.date === date ? day.result : null;
  const reading = day.state === "loading" || day.date !== date;
  const busyNow = busy || checking;
  const problem = wholeDayProblem(date, { today, requested });
  const whole = problem ? null : dayBounds(date, zone);
  const youBusy = Boolean(whole && ready && overlaps(whole, ready.you.busy));
  const busyPeople = whole && ready ? ready.people.filter(person => person.state === "known" && overlaps(whole, person.busy)) : [];
  const problems = unreadAccounts(ready?.you.accounts);
  const canSend = Boolean(whole && ready?.you.complete) && !youBusy && !busyNow;
  const change = (value: string) => { setLate(null); if (value) setDate(value); };

  let status: Status;
  if (late) status = { tone: "error", text: late };
  else if (problem) status = { tone: "error", text: problem };
  else if (reading) status = { tone: "info", text: "Checking this day…" };
  else if (!ready) status = { tone: "error", text: "This day couldn’t be checked, so it can’t be confirmed as free.", retry: true };
  else if (!ready.you.complete) status = { tone: "error", text: "Some of your calendars couldn’t be checked, so this day can’t be confirmed as free.", retry: true };
  else if (youBusy) status = { tone: "error", text: "You already have something that day. Choose a day that is clear." };
  else if (busyPeople.length) status = { tone: "warn", text: `Your day is clear. ${busyPeople.length === 1 ? `${busyPeople[0]!.label} has` : `${busyPeople.length} people have`} something that day.` };
  else status = { tone: "ok", text: "Your day is clear." };

  const submit = async () => {
    if (!whole || !canSend) return;
    setChecking(true); setLate(null);
    try {
      const fresh = await loadDayView(date);
      if (!fresh.you.complete || overlaps(whole, fresh.you.busy)) {
        setLate("That day is no longer clear on every calendar. Choose another day. Nothing was sent.");
        forgetDay(date); setAttempt(value => value + 1);
        return;
      }
    } catch { setLate("Your calendars couldn’t be re-checked just now. Nothing was sent. Try again."); return; }
    finally { setChecking(false); }
    onSend({ opening: { start_at: new Date(whole.start).toISOString(), end_at: new Date(whole.end).toISOString() } });
  };
  const words = (value: string) => dayLabel(Date.parse(`${value}T12:00:00Z`), "UTC", { weekday: "long", day: "numeric", month: "long" });
  return <Sheet title="Offer another day" onClose={onClose} busy={busyNow}
    footer={<button type="submit" form={`${field}-form`} className={`${boardStyles.primary} ${styles.review}`} disabled={!canSend}>
      {busy ? "Drafting…" : checking ? "Checking…" : "Review draft"}
    </button>}>
    <form id={`${field}-form`} className={boardStyles.form} onSubmit={submitted => { submitted.preventDefault(); void submit(); }}>
      <div className={styles.eventHead}><strong>{event.title}</strong><span>{`${requested ? `${words(requested)} · ` : ""}All day · From ${organizer}`}</span></div>
      <div className={styles.bar}>
        <strong>{words(date)}</strong>
        <span className={styles.step}>
          <button type="button" aria-label="Previous day" disabled={busyNow || date <= first} onClick={() => change(shiftDate(date, -1))}>‹</button>
          <button type="button" aria-label="Next day" disabled={busyNow || date >= lastDay} onClick={() => change(shiftDate(date, 1))}>›</button>
        </span>
      </div>
      <div className={styles.when} role="group" aria-label="Proposed day">
        <input type="date" aria-label="Day" required min={first} max={lastDay} value={date} disabled={busyNow} onChange={changed => change(changed.target.value)} />
      </div>
      <p className={styles.line} data-tone={status.tone} role="status" aria-live="polite">
        {status.tone === "ok" ? <CheckCircle aria-hidden weight="fill" className={styles.lineIcon} /> : status.tone === "warn" || status.tone === "error" ? <AlertTriangle aria-hidden weight="fill" className={styles.lineIcon} /> : null}
        <span>{status.text}{status.retry ? <> <button type="button" className={boardStyles.inlineLink} disabled={busyNow} onClick={() => setAttempt(value => value + 1)}>Try again</button></> : null}</span>
      </p>
      {problems.length ? <ul className={styles.problems} role="alert">
        {problems.map(account => { const fix = accountProblem(account); return <li key={`${account.accountId}:${account.reason}`}>
          <span>{fix.text}</span>
          {fix.reconnect && onReconnect ? <button type="button" disabled={busyNow} onClick={() => onReconnect(account.accountId)}>Reconnect</button> : null}
        </li>; })}
      </ul> : null}
      {notice ? <p role="alert" className={boardStyles.notice}>{notice}</p> : null}
    </form>
  </Sheet>;
}
