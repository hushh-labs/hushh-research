"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { MAX_REASON } from "@/lib/calendar/calendar-invitation-replies";
import {
  compactRange, dayLabel, intervalOf, openingLabel,
  type InvitationDayOpenings, type InvitationOpening,
} from "@/lib/calendar/calendar-invitation-model";
import {
  accountProblem, instantAt, overlaps, proposalProblem, PROPOSAL_HORIZON_DAYS, unreadAccounts, wallParts,
  type InvitationDayView, type Proposal,
} from "@/lib/calendar/calendar-invitation-day";
import { dayBounds, shiftDate, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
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
function useDayRead<T>(date: string, attempt: number, load: (date: string) => Promise<T>, whole: (value: T) => boolean): [Read<T>, (date: string) => void] {
  const [read, setRead] = useState<Read<T>>({ date, state: "loading" });
  const cache = useRef(new Map<string, T>());
  const latest = useRef({ load, whole });
  useEffect(() => { latest.current = { load, whole }; });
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
  }, [date, attempt]);
  return [read, (forgotten: string) => { cache.current.delete(forgotten); }];
}

function busySummary(busy: ScheduleInterval[], zone: string): string {
  return busy.length ? `busy ${busy.slice(0, 6).map(block => compactRange(block, zone)).join(", ")}${busy.length > 6 ? " and more" : ""}` : "free all day";
}

function minutesOfDay(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

export type Proposed = { opening: InvitationOpening; message: string };
type Line = { tone: "ok" | "warn" | "error" | "info"; text: string; retry?: boolean };

/**
 * Google's Propose a new time, in One's own frame: the invitation and the proposal on the left (start
 * and end typed or picked, an optional message), the day on the right as a column per person so a slot
 * where everyone is free can be picked. Sending is the same two steps as before (review the email, then
 * decline, hold and email), and nothing here changes what those do. Free/busy only: nobody's meeting
 * titles are read. A person or an account that could not be read is shown as unknown or named with a way
 * to fix it, never as free.
 */
export function ProposeTimeSheet({ event, organizer, zone, today, now, initial, loadOpenings, loadDayView, onReconnect, busy, notice, onSend, onClose }: {
  event: CalendarInvitation; organizer: string; zone: string; today: string; now: number;
  /** What the owner had chosen, when they come back from reviewing the email. */
  initial?: Proposed;
  loadOpenings: (date: string) => Promise<InvitationDayOpenings>; loadDayView: (date: string) => Promise<InvitationDayView>;
  /** Sign an account of the owner's in again. Absent where that cannot be done from here. */
  onReconnect?: (accountId: string) => void;
  busy: boolean; notice: string | null; onSend: (proposed: Proposed) => void; onClose: () => void;
}) {
  const field = useId();
  const original = intervalOf(event.start, event.end);
  const minutes = original ? Math.max(1, Math.round((original.end - original.start) / 60_000)) : 30;
  const lastDay = shiftDate(today, PROPOSAL_HORIZON_DAYS);
  const [fields, setFields] = useState(() => {
    if (initial) {
      const start = wallParts(Date.parse(initial.opening.start_at), zone), end = wallParts(Date.parse(initial.opening.end_at), zone);
      return { startDate: start.date, startTime: start.time, endDate: end.date, endTime: end.time };
    }
    const day = original ? wallParts(original.start, zone).date : today, first = day < today ? today : day > lastDay ? lastDay : day;
    return { startDate: first, startTime: "", endDate: first, endTime: "" };
  });
  const [touched, setTouched] = useState(Boolean(initial));
  const [message, setMessage] = useState(initial?.message ?? "");
  const [attempt, setAttempt] = useState(0);
  const [checking, setChecking] = useState(false);
  const [late, setLate] = useState<string | null>(null);
  const date = fields.startDate;

  const [suggestions] = useDayRead(date, attempt, loadOpenings, value => value.complete);
  const [day, forgetDay] = useDayRead(date, attempt, loadDayView, value => value.you.complete);
  const ready = day.state === "ready" && day.date === date ? day.result : null;
  const offered = suggestions.state === "ready" && suggestions.date === date ? suggestions.result : null;
  const reading = day.state === "loading" || day.date !== date;
  const busyNow = busy || checking;

  const startAt = fields.startTime ? instantAt(fields.startDate, fields.startTime, zone) : null;
  const endAt = fields.endTime ? instantAt(fields.endDate, fields.endTime, zone) : null;
  const proposal: Proposal | null = startAt !== null && endAt !== null ? { start: startAt, end: endAt } : null;
  const problem = proposal ? proposalProblem(proposal, { now, zone, today }) : fields.startTime || fields.endTime ? "Choose a start and an end." : null;

  const set = (next: Proposal) => {
    const start = wallParts(next.start, zone), end = wallParts(next.end, zone);
    setTouched(true); setLate(null);
    setFields({ startDate: start.date, startTime: start.time, endDate: end.date, endTime: end.time });
  };
  const changeDay = (value: string) => { setLate(null); if (value) setFields(previous => ({ ...previous, startDate: value, endDate: value })); };
  const type = (change: Partial<typeof fields>) => { setTouched(true); setLate(null); setFields(previous => ({ ...previous, ...change })); };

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
  const busyPeople = proposal && ready ? ready.people.filter(person => person.state === "known" && overlaps(proposal, person.busy)) : [];
  const unseen = ready ? ready.people.filter(person => person.state === "unknown") : [];
  const names = (list: { label: string }[]) => list.length > 2 ? `${list.slice(0, 2).map(person => person.label).join(", ")} and ${list.length - 2} more` : list.map(person => person.label).join(" and ");
  const problems = unreadAccounts(ready?.you.accounts, offered?.accounts);
  const canSend = Boolean(proposal) && !problem && !busyNow && Boolean(ready?.you.complete) && !youBusy;

  const columns: TimelineColumn[] = ready ? [
    { key: "you", label: "You", state: ready.you.complete ? "known" : "unknown", hint: ready.you.complete ? undefined : "Not fully read", busy: ready.you.busy, summary: busySummary(ready.you.busy, zone) },
    ...ready.people.map(person => ({
      key: person.key, label: person.label, state: person.state, busy: person.busy,
      hint: person.state === "unknown" ? (person.reason === "not_shared" ? "Calendar not shared" : "Couldn’t be checked") : person.organizer ? "Organizer" : undefined,
      summary: person.state === "known" ? busySummary(person.busy, zone) : "not visible, so not shown as free",
    })),
  ] : [{ key: "you", label: "You", state: "unknown", hint: reading ? "Checking…" : "Couldn’t be checked", busy: [], summary: reading ? "still being read" : "could not be read" }];

  const status: Line[] = [];
  if (late) status.push({ tone: "error", text: late });
  else if (problem) status.push({ tone: "error", text: problem });
  else if (reading) status.push({ tone: "info", text: "Checking availability…" });
  else if (day.state === "failed") status.push({ tone: "error", text: "This day couldn’t be checked, so no time can be confirmed as free.", retry: true });
  else if (ready && !ready.you.complete) status.push({ tone: "error", text: "Some of your calendars couldn’t be checked, so this time can’t be confirmed as free." });
  else if (youBusy) status.push({ tone: "error", text: "You’re busy at this time. Pick a free time." });
  else if (proposal) status.push({ tone: "ok", text: `Free on your calendars. ${organizer} confirms after you send.` });
  else status.push({ tone: "info", text: "Pick a time on the day, or choose a suggestion." });
  if (!problem && busyPeople.length) status.push({ tone: "warn", text: `${names(busyPeople)} ${busyPeople.length === 1 ? "looks" : "look"} busy then.` });
  if (unseen.length) status.push({ tone: "info", text: `You can’t see ${names(unseen)}’s ${unseen.length === 1 ? "calendar" : "calendars"}.` });

  const aim = proposal?.start ?? original?.start ?? now;
  const chips = offered?.complete ? [...offered.openings].sort((a, b) => Math.abs(Date.parse(a.start_at) - aim) - Math.abs(Date.parse(b.start_at) - aim)).slice(0, 6).sort((a, b) => Date.parse(a.start_at) - Date.parse(b.start_at)) : [];

  const submit = async () => {
    if (!proposal || !canSend) return;
    setChecking(true); setLate(null);
    try {
      // The day is read again just before anything is held: a time taken since is found here, on every account.
      const fresh = await loadDayView(date);
      if (!fresh.you.complete || overlaps(proposal, fresh.you.busy)) {
        setLate("That time is no longer free on every calendar. Choose another time. Nothing was sent.");
        forgetDay(date); setAttempt(value => value + 1);
        return;
      }
    } catch { setLate("Your calendars couldn’t be re-checked just now. Nothing was sent. Try again."); return; }
    finally { setChecking(false); }
    onSend({ opening: { start_at: new Date(proposal.start).toISOString(), end_at: new Date(proposal.end).toISOString() }, message: message.trim() });
  };

  const bounds = dayBounds(date, zone);
  const when = original ? `${dayLabel(original.start, zone)} · ${compactRange(original, zone)}` : "";
  const retry = <> <button type="button" className={boardStyles.inlineLink} disabled={busyNow} onClick={() => setAttempt(value => value + 1)}>Try again</button></>;
  return <Sheet title="Propose a new time" wide onClose={onClose} busy={busyNow}
    footer={<>
      <button type="submit" form={`${field}-form`} className={boardStyles.primary} disabled={!canSend}>{busy ? "Drafting…" : checking ? "Checking…" : "Send proposal"}</button>
      <button type="button" className={boardStyles.link} disabled={busyNow} onClick={onClose}>Cancel</button>
    </>}>
    <div className={boardStyles.form}>
      <form id={`${field}-form`} className={styles.proposal} onSubmit={submitted => { submitted.preventDefault(); void submit(); }}>
        <div className={styles.top}>
          <div className={styles.eventHead}><strong>{event.title}</strong><span>{organizer}</span></div>
          <dl className={styles.facts}>
            <div className={styles.fact}><dt>Current event time</dt><dd>{when || "All day"}</dd></div>
            <div className={styles.fact}><dt>RSVP</dt><dd>Needs your reply</dd></div>
          </dl>
          <p className={styles.heading}>Your proposal</p>
          <div className={styles.group} role="group" aria-label="Starts">
            <span>Starts</span>
            <div className={styles.pair}>
              <input type="date" aria-label="Start date" required min={today} max={lastDay} value={fields.startDate} disabled={busyNow} onChange={changed => changeDay(changed.target.value)} />
              <input type="time" aria-label="Start time" required step={300} value={fields.startTime} disabled={busyNow} onChange={changed => type({ startTime: changed.target.value })} />
            </div>
          </div>
          <div className={styles.group} role="group" aria-label="Ends">
            <span>Ends</span>
            <div className={styles.pair}>
              <input type="date" aria-label="End date" required min={fields.startDate} max={shiftDate(lastDay, 1)} value={fields.endDate} disabled={busyNow} onChange={changed => { if (changed.target.value) type({ endDate: changed.target.value }); }} />
              <input type="time" aria-label="End time" required step={300} value={fields.endTime} disabled={busyNow} onChange={changed => type({ endTime: changed.target.value })} />
            </div>
          </div>
          <ul className={styles.notes} role="status" aria-live="polite">
            {status.map(line => <li key={line.text} data-tone={line.tone}>{line.text}{line.retry ? retry : null}</li>)}
          </ul>
          {problems.length ? <ul className={styles.problems} role="alert">
            {problems.map(account => { const known = accountProblem(account); return <li key={`${account.accountId}:${account.reason}`}>
              <span>{known.text}</span>
              {known.reconnect && onReconnect ? <button type="button" disabled={busyNow} onClick={() => onReconnect(account.accountId)}>Sign in again</button> : null}
            </li>; })}
            <li><button type="button" disabled={busyNow} onClick={() => setAttempt(value => value + 1)}>Try again</button></li>
          </ul> : null}
          {chips.length ? <div className={styles.suggested}><span>Suggested</span>
            <div className={styles.chips}>{chips.map(opening => {
              const picked = proposal !== null && Date.parse(opening.start_at) === proposal.start && Date.parse(opening.end_at) === proposal.end;
              return <button key={opening.start_at} type="button" className={styles.chip} aria-pressed={picked} disabled={busyNow}
                onClick={() => set({ start: Date.parse(opening.start_at), end: Date.parse(opening.end_at) })}>{openingLabel(opening, zone)}</button>;
            })}</div></div>
            : offered?.complete ? <p className={boardStyles.hint}>{`Nothing is free for the full ${minutes} minutes on this day. Pick any free time on the day.`}</p>
              : suggestions.state === "failed" ? <p className={boardStyles.hint}>Suggested times couldn’t be loaded.</p> : null}
        </div>
        <div className={styles.dayArea}>
          <div className={styles.timeline}>
            <div className={styles.bar}>
              <strong>{dayLabel(bounds.start, zone, { weekday: "long", day: "numeric", month: "short" })}</strong>
              <span className={styles.step}>
                <button type="button" aria-label="Previous day" disabled={busyNow || date <= today} onClick={() => changeDay(shiftDate(date, -1))}>‹</button>
                <button type="button" aria-label="Next day" disabled={busyNow || date >= lastDay} onClick={() => changeDay(shiftDate(date, 1))}>›</button>
              </span>
            </div>
            <ProposalTimeline date={date} zone={zone} columns={columns} original={ready?.original ?? original} proposal={proposal}
              minutes={proposal && proposal.end > proposal.start ? Math.max(5, Math.round((proposal.end - proposal.start) / 60_000)) : minutes} now={now} disabled={busyNow} onPick={set} />
          </div>
        </div>
        <div className={styles.bottom}>
          <div className={styles.group}>
            <label htmlFor={`${field}-message`}>Message (optional)</label>
            <textarea id={`${field}-message`} name="message" maxLength={Math.min(240, MAX_REASON)} placeholder={`A line for ${organizer}`} value={message} disabled={busyNow} onChange={changed => setMessage(changed.target.value)} />
            <p className={boardStyles.hint}>{`One declines this invite, holds the time for you and emails ${organizer}. You review the email first.`}</p>
          </div>
        </div>
      </form>
    </div>
    {notice ? <p role="alert" className={boardStyles.notice}>{notice}</p> : null}
  </Sheet>;
}
