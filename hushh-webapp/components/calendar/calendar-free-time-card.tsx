"use client";

import { Clock, Plus, Target } from "@/components/icons";
import { bookedLabel, rangeLabel } from "@/lib/calendar/calendar-schedule-model";
import { dayLabel, windowFitting, type FreeWindow } from "@/lib/calendar/calendar-timeline-model";
import styles from "./calendar-schedule-side.module.css";

/** How many windows the card lists before it points to the full Free time view. */
const FULL_LIMIT = 6;
const SIDE_LIMIT = 4;
export const FOCUS_BLOCK_MINUTES = 120;

/**
 * Free time every checked calendar agrees on. Beside a picked meeting it is contextual: a window long
 * enough for that meeting offers Move here, and every window can still start a new booking.
 */
export function CalendarFreeTimeCard({ windows, complete, zone, date, today, disabled, contextual, moveMinutes, onBook, onMoveHere, onProtect, onSeeAll }: {
  windows: FreeWindow[]; complete: boolean; zone: string; date: string; today: string; disabled: boolean; contextual: boolean;
  /** Length of the meeting being moved; a window shorter than this cannot take it. */
  moveMinutes?: number;
  onBook: (window: FreeWindow, trigger: HTMLButtonElement) => void;
  onMoveHere?: (window: FreeWindow, trigger: HTMLButtonElement) => void;
  onProtect?: (window: FreeWindow, trigger: HTMLButtonElement) => void;
  onSeeAll?: () => void;
}) {
  const limit = contextual ? SIDE_LIMIT : FULL_LIMIT;
  const shown = windows.slice(0, limit);
  const focus = !contextual ? windowFitting(windows, FOCUS_BLOCK_MINUTES) : null;
  const title = date === today ? "Free time today" : `Free time · ${dayLabel(date)}`;
  const pill = !complete ? "Some calendars not checked" : contextual ? "All calendars free" : "All calendars checked";
  return <section className={styles.card} aria-label="Free time" data-calendar-free-time data-contextual={contextual || undefined}>
    <header className={styles.head}>
      <h3 className={styles.title16}>{title}</h3>
      <span className={complete ? styles.pillEmerald : styles.pillAmber}><Clock aria-hidden size={12} strokeWidth={1.75} />{pill}</span>
    </header>
    {!complete ? <p className={styles.note} role="status">Availability is incomplete until every account is checked.</p>
      : shown.length ? <ul className={styles.windows} data-count={shown.length}>
        {shown.map(window => {
          const fits = moveMinutes === undefined || window.minutes >= moveMinutes;
          const range = rangeLabel(window.start, window.end, zone);
          return <li key={window.start} className={styles.window}>
            <span className={styles.windowTime}><strong>{range}</strong><small>{bookedLabel(window.minutes)} free</small></span>
            <span className={styles.windowActions}>
              {contextual && onMoveHere && fits ? <button type="button" className={`${styles.btn} ${styles.btnBlue}`} disabled={disabled} aria-haspopup="dialog" aria-label={`Move here, ${range}`}
                onClick={click => onMoveHere(window, click.currentTarget)}>Move here</button> : null}
              <button type="button" className={`${styles.btn} ${styles.btnTint}`} data-opening={window.start} disabled={disabled} aria-haspopup="dialog" aria-label={`Book ${range}`}
                onClick={click => onBook(window, click.currentTarget)}><Plus aria-hidden size={14} strokeWidth={1.75} />Book</button>
            </span>
          </li>;
        })}
      </ul> : <p className={styles.note}>{date < today ? "Choose today or a later date." : date === today ? "No shared openings left today." : "No shared openings on this day."}</p>}
    {complete && (windows.length > shown.length || focus) ? <footer className={styles.foot}>
      {focus && onProtect ? <button type="button" className={`${styles.btn} ${styles.btnSlate}`} disabled={disabled} aria-haspopup="dialog"
        onClick={click => onProtect(focus, click.currentTarget)}><Target aria-hidden size={14} strokeWidth={1.75} />Protect 2h focus</button> : null}
      {windows.length > shown.length && onSeeAll ? <button type="button" className={styles.link} onClick={onSeeAll}>See all {windows.length} windows</button> : null}
    </footer> : null}
  </section>;
}
