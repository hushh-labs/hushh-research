"use client";

import { useEffect, useMemo, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { compactRange } from "@/lib/calendar/calendar-invitation-model";
import { dayBlocks, snapMinutes, type NamedMeeting, type Proposal } from "@/lib/calendar/calendar-invitation-day";
import { dayBounds, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import { CheckCircle } from "@/components/icons";
import styles from "./calendar-proposal.module.css";

/** One column of the day: the owner, or another person on the invitation. */
export type TimelineColumn = {
  key: string; label: string; hint?: string;
  /** `unknown` draws the column hatched: a calendar that was not read is never drawn as free. */
  state: "known" | "unknown"; busy: ScheduleInterval[]; summary: string;
  /** What the busy time is called, where the owner may see it. Busy time without a name reads "Busy". */
  events?: NamedMeeting[];
};

const HOUR_PX = 88;
/** The shortest block that still holds one line of text, and one line of it. */
const BLOCK_PX = 15;
const LINE_PX = 15;
const STEP = 15;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** One person's meetings for the day: solid blocks with the meeting's name, and its time when there is room for it. */
function DayBlocks({ column, day, zone, y, onExpand }: { onExpand: () => void; column: TimelineColumn; day: ScheduleInterval; zone: string; y: (instant: number) => number }) {
  const blocks = useMemo(() => {
    // Keep simultaneous events legible. Their exact names and ranges remain in All meetings.
    const groups: (NamedMeeting & { count: number })[] = [];
    for (const b of dayBlocks(column.busy, column.events)) {
      const last = groups.at(-1);
      if (last && b.start < last.end) {
        last.count++;
        last.end = Math.max(last.end, b.end);
      } else groups.push({ ...b, count: 1 });
    }
    return groups;
  }, [column.busy, column.events]);
  return blocks.map(block => {
    if (block.start >= day.end || block.end <= day.start) return null;
    const top = y(block.start) + 1, height = Math.max(y(block.end) - top - 1, BLOCK_PX);
    const lines = Math.floor((height - 4) / LINE_PX);
    if (block.count > 1) return <button type="button" key={block.start} className={`${styles.busy} ${styles.bundle}`}
      style={{ top, height }} aria-label={`Show ${block.count} overlapping meetings for ${column.label}`} onClick={onExpand}>
      <b>{block.count} meetings</b>{lines > 1 && <small>{compactRange(block, zone)}</small>}
    </button>;
    return <span key={`${block.start}:${block.end}:${block.title}`} className={styles.busy} title={`${block.title} · ${compactRange(block, zone)}`} data-event-title={block.title} data-short={lines < 2 || undefined}
      style={{ top, height }}>
      <b style={{ WebkitLineClamp: Math.max(1, lines) }}>{block.title}</b>
      {lines > 1 ? <small>{compactRange(block, zone)}</small> : null}
    </span>;
  });
}

function hourLabel(hour: number): string {
  if (hour === 0) return "12 am";
  if (hour === 12) return "12 pm";
  return hour < 12 ? `${hour} am` : `${hour - 12} pm`;
}

/**
 * The day as a column per person, the way Google's Propose a new time shows it. It only draws
 * what it is given (each person's meetings, the requested time, the proposal) and turns a click, a drag or
 * the arrow keys into a new proposal; it never decides what is free.
 */
export function ProposalTimeline({ date, zone, columns, original, proposal, minutes, now, disabled, onPick, onExpand, openings, agenda = false, shared = false }: {
  onExpand: () => void; openings: ScheduleInterval[]; agenda?: boolean; shared?: boolean;
  date: string; zone: string; columns: TimelineColumn[]; original: ScheduleInterval | null; proposal: Proposal | null;
  /** The length a click proposes: the proposal's own, else the invitation's. */
  minutes: number; now: number; disabled?: boolean; onPick: (proposal: Proposal) => void;
}) {
  const day = useMemo(() => dayBounds(date, zone), [date, zone]);
  const height = ((day.end - day.start) / HOUR) * HOUR_PX;
  const y = (instant: number) => Math.min(Math.max(((instant - day.start) / HOUR) * HOUR_PX, 0), height);
  const hours = useMemo(() => Array.from({ length: Math.round((day.end - day.start) / HOUR) }, (_, index) => index), [day]);
  const scroller = useRef<HTMLDivElement>(null), hit = useRef<HTMLDivElement>(null);
  const drag = useRef<{ from: number; moved: boolean } | null>(null);

  // Open on the part of the day that matters: the proposal, else the requested time, else the morning.
  const focus = proposal?.start ?? original?.start ?? day.start + 8 * HOUR;
  const focusY = y(focus);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = Math.max(0, focusY - 2.5 * HOUR_PX - 9);
    // Only a new day moves the view; picking a time must not scroll under the pointer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day.start, agenda]);

  // A proposal that lands out of sight, or near an edge, glides to the middle of the view. One already
  // comfortably in the middle half stays put, so choosing on screen never shifts the day under the pointer.
  const proposalMid = proposal ? y((proposal.start + proposal.end) / 2) : null;
  useEffect(() => {
    const view = scroller.current;
    if (!view || proposalMid === null) return;
    const top = view.scrollTop, height = view.clientHeight;
    if (height > 0 && proposalMid > top + height * 0.25 && proposalMid < top + height * 0.75) return;
    const center = proposalMid - (height || 5 * HOUR_PX) / 2;
    const target = Math.max(0, Math.floor(center / (HOUR_PX / 2)) * (HOUR_PX / 2) - 9);
    const still = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (typeof view.scrollTo === "function") view.scrollTo({ top: target, behavior: still ? "auto" : "smooth" });
    else view.scrollTop = target;
  }, [proposalMid, agenda]);

  const raw = (clientY: number) => day.start + ((clientY - hit.current!.getBoundingClientRect().top) / HOUR_PX) * HOUR;
  const room = (start: number) => Math.min(start + minutes * MINUTE, day.end);

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    drag.current = { from: Math.floor(raw(event.clientY) / (STEP * MINUTE)) * STEP * MINUTE, moved: false };
    if (event.pointerType !== "touch") event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    // A finger is for scrolling; only a mouse or a pen drags out a length.
    if (!state || event.pointerType === "touch") return;
    const to = snapMinutes(raw(event.clientY), STEP);
    if (Math.abs(to - state.from) < STEP * MINUTE) return;
    state.moved = true;
    onPick({ start: Math.min(state.from, to), end: Math.max(state.from, to) });
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (!state || state.moved || disabled) return;
    // A click or a tap: the same length from the clicked time, kept inside the day.
    onPick({ start: state.from, end: room(state.from) });
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const shift = (event.key === "ArrowUp" ? -1 : 1) * (event.shiftKey ? 60 : STEP) * MINUTE;
    const length = proposal ? proposal.end - proposal.start : minutes * MINUTE;
    const from = proposal ? proposal.start : Math.max(day.start, Math.ceil(now / (STEP * MINUTE)) * STEP * MINUTE);
    const start = Math.min(Math.max(from + (proposal ? shift : 0), day.start), day.end - length);
    onPick({ start, end: start + length });
  };

  if (agenda) return <div key="agenda" className={styles.agenda} aria-label="Meetings by person" role="region">
    {columns.map((column, i) => {
      const blocks = dayBlocks(column.busy, column.events).filter(b => b.start < day.end && b.end > day.start);
      return <section key={column.key} data-tone={i % 4}>
        <h3><i aria-hidden />{column.label}{column.hint && <small>{column.hint}</small>}</h3>
        {blocks.map((b, j) => <div className={styles.agendaRow} key={j}>
          <span>{b.title}</span><time>{compactRange(b, zone)}</time>
        </div>)}
        {!blocks.length ? <p>{column.state === "known" ? "No meetings" : column.summary}</p> : null}
      </section>;
    })}
  </div>;

  const pastTo = now > day.start ? y(now) : 0;
  const within = (span: ScheduleInterval | null) => (span && span.start < day.end && span.end > day.start ? span : null);
  const band = within(original), chosen = within(proposal);
  const conflict = chosen && columns.some(c => c.busy.some(b => b.start < chosen.end && b.end > chosen.start));
  // Merge touching suggestions into one quiet highlight. Taps keep the original time grid.
  const windows: ScheduleInterval[] = [];
  for (const opening of openings) {
    if (!within(opening) || opening.end - opening.start !== minutes * MINUTE ||
        (chosen && opening.start < chosen.end && opening.end > chosen.start)) continue;
    const last = windows.at(-1);
    if (last && last.end >= opening.start) last.end = Math.max(last.end, opening.end);
    else windows.push({ ...opening });
  }
  const same = chosen && band && band.start === chosen.start && band.end === chosen.end;
  return <div key="day" className={styles.scroller} ref={scroller} data-testid="proposal-timeline">
    <div className={styles.grid} style={{ gridTemplateColumns: `44px repeat(${columns.length}, minmax(74px, 1fr))` }}>
      <div className={styles.corner}>Time</div>
      {columns.map((column, i) => <div data-tone={i % 4} key={`head:${column.key}`} className={styles.colHead} title={column.label}>
        <strong><i aria-hidden />{column.label}</strong>{column.hint ? <small>{column.hint}</small> : null}
      </div>)}
      <div className={styles.axis} style={{ height }} aria-hidden="true">
        {hours.map(hour => <span key={hour} style={{ top: hour * HOUR_PX }}>{hour === 0 ? "" : hourLabel(hour)}</span>)}
      </div>
      {columns.map((column, index) => <div key={column.key} className={styles.col} data-tone={index % 4} style={{ height, backgroundSize: column.state === "known" ? `100% ${HOUR_PX}px` : `auto, 100% ${HOUR_PX}px`, gridColumn: index + 2, gridRow: 2 }} data-state={column.state} role="group" aria-label={`${column.label}: ${column.summary}`}>
        {/* Past time is shaded under the meetings, so their names stay easy to read. */}
        {pastTo ? <div className={styles.past} style={{ top: 0, height: pastTo }} /> : null}
        <DayBlocks onExpand={onExpand} column={column} day={day} zone={zone} y={y} />
      </div>)}
      <div ref={hit} className={styles.hit} style={{ height, gridColumn: `2 / span ${columns.length}`, gridRow: 2 }} role="application" tabIndex={disabled ? -1 : 0} data-disabled={disabled || undefined}
        aria-label="Day timeline. Click a time to propose it, drag to choose the length, or use the up and down arrow keys to move the proposed time."
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; }} onKeyDown={key}>
        {windows.map(window => <div key={window.start} className={styles.openBand} aria-hidden
          style={{ top: y(window.start) + 1, height: Math.max(0, y(window.end) - y(window.start) - 2) }}>
          {y(window.end) - y(window.start) > 26 ? <span>Free · {compactRange(window, zone)}</span> : null}
        </div>)}
        {band && !same ? <div className={`${styles.band} ${styles.original}`} style={{ top: y(band.start), height: Math.max(y(band.end) - y(band.start), 6) }}><span className="sr-only">Requested</span></div> : null}
        {chosen ? <div className={`${styles.band} ${styles.proposed}`} data-shared={shared} style={{ top: y(chosen.start), height: Math.max(y(chosen.end) - y(chosen.start), 6) }}><span className={conflict || y(chosen.end) - y(chosen.start) < 20 ? "sr-only" : styles.proposalLabel}>
          {shared ? <CheckCircle weight="fill" size={15} aria-hidden /> : null}
          Proposed · {compactRange(chosen, zone)}
        </span></div> : null}
      </div>
    </div>
  </div>;
}
