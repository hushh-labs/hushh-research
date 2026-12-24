"use client";

import { Clock, Plus } from "@/components/icons";
import { bookedLabel, rangeLabel } from "@/lib/calendar/calendar-schedule-model";
import { dayLabel, type FreeWindow } from "@/lib/calendar/calendar-timeline-model";
import styles from "./calendar-schedule-side.module.css";

/** How many windows the card lists before it points to the full Free time view. */
const FULL_LIMIT = 6;
const SIDE_LIMIT = 4;

/**
 * Free time every checked calendar agrees on. Beside a picked meeting it is contextual: a window long
 * enough for that meeting offers Move here, and every window can still start a new booking.
 */
export function CalendarFreeTimeCard({ windows, complete, zone, date, today, disabled, contextual, moveMinutes, onBook, onMoveHere, onSeeAll }: {
  windows: FreeWindow[]; complete: boolean; zone: string; date: string; today: string; disabled: boolean; contextual: boolean;
  /** Length of the meeting being moved; a window shorter than this cannot take it. */
  moveMinutes?: number;
  onBook: (window: FreeWindow, trigger: HTMLButtonElement) => void;
  onMoveHere?: (window: FreeWindow, trigger: HTMLButtonElement) => void;
  onSeeAll?: () => void;
}) {
  const limit = contextual ? SIDE_LIMIT : FULL_LIMIT;
  const shown = windows.slice(0, limit);
  const title = date === today ? "Free time today" : `Free time · ${dayLabel(date)}`;
  const pill = !complete ? "Some calendars not checked" : contextual ? "All calendars free" : "All calendars checked";
  return <section className={styles.card} aria-label="Free time" data-calendar-free-time data-contextual={contextual || undefined}>
    <header className={styles.head}>
      <h3 className={styles.title14}>{title}</h3>
      <span className={complete ? styles.pillEmerald : styles.pillAmber}><Clock aria-hidden size={12} strokeWidth={1.75} />{pill}</span>
    </header>
    {!complete ? <p className={styles.note} role="status">Availability is incomplete until every account is checked.</p>
      : shown.length ? <ul className={styles.windows} data-count={shown.length}>
        {shown.map(window => {
          const fits = moveMinutes === undefined || window.minutes >= moveMinutes;
          const range = rangeLabel(window.start, window.end, zone);
          return <li key={window.start} className={styles.window}>
            <span className={styles.windowTime}><strong>{range}</strong><small>{bookedLabel(window.minutes)} free</small></span>
            {/* One row: the time on the left, Move here and Book side by side on the right. They never drop under the time. */}
            <span className={styles.windowActions}>
              {contextual && onMoveHere && fits ? <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnBlue}`} disabled={disabled} aria-haspopup="dialog" aria-label={`Move here, ${range}`}
                onClick={click => onMoveHere(window, click.currentTarget)}>Move here</button> : null}
              <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnTint}`} data-opening={window.start} disabled={disabled} aria-haspopup="dialog" aria-label={`Book ${range}`}
                onClick={click => onBook(window, click.currentTarget)}><Plus aria-hidden size={12} strokeWidth={1.75} />Book</button>
            </span>
          </li>;
        })}
      </ul> : <p className={styles.note}>{date < today ? "Choose today or a later date." : date === today ? "No shared openings left today." : "No shared openings on this day."}</p>}
    {complete && windows.length > shown.length && onSeeAll ? <footer className={styles.foot}>
      <button type="button" className={styles.link} onClick={onSeeAll}>See all {windows.length} windows</button>
    </footer> : null}
  </section>;
}
