"use client";

import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown } from "@/components/icons";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { MorphyCombobox, type MorphyComboboxOption } from "@/lib/morphy-ux/ui/searchable-combobox";
import connectTypography from "@/lib/morphy-ux/ui/connect-type-scale.module.css";
import { monthFirst, monthGrid, shiftMonth } from "@/lib/calendar/calendar-schedule-model";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./calendar-date-dialog.module.css";

const WEEKDAYS = ["M", "T", "W", "T", "F", "S", "S"] as const;
/** Years offered around the one on screen. A date further out is reached month by month. */
const YEAR_SPAN = 10;

function text(date: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }).format(new Date(`${date}T12:00:00Z`));
}

/** `December 2026` as the Schedule and Invitations triggers write it, and `18 December 2026` for a day. */
export function calendarMonthTitle(date: string): string { return text(date, { month: "long", year: "numeric" }); }
export function calendarDateTitle(date: string): string { return text(date, { day: "numeric", month: "long", year: "numeric" }); }

function Body({ value, today, onSelect, onCancel }: { value: string; today: string; onSelect: (date: string) => void; onCancel: () => void }) {
  // The month on screen starts on the chosen day's month and moves without choosing anything.
  const [view, setView] = useState(() => monthFirst(value));
  const days = useMemo(() => monthGrid(view), [view]);
  const year = Number(view.slice(0, 4));
  const years = useMemo<MorphyComboboxOption[]>(() => {
    const first = year - YEAR_SPAN;
    return Array.from({ length: YEAR_SPAN * 2 + 1 }, (_, index) => ({ value: String(first + index), label: String(first + index) }));
  }, [year]);
  const previous = shiftMonth(view, -1), next = shiftMonth(view, 1);
  return <>
    <div className={styles.topRow}>
      <button type="button" className={styles.cancel} onClick={onCancel}>Cancel</button>
      <button type="button" className={styles.today} onClick={() => onSelect(today)}>Today</button>
    </div>
    <DialogTitle className={styles.title}>Choose date</DialogTitle>
    <div className={styles.monthBar}>
      <button type="button" className={styles.monthStep} aria-label={`Previous month, ${text(previous, { month: "long", year: "numeric" })}`} onClick={() => setView(previous)}>{text(previous, { month: "short" })}</button>
      <div className={styles.monthName}>
        <span>{text(view, { month: "long" })}</span>
        <MorphyCombobox aria-label="Year" size="sm" variant="ghost" value={String(year)} options={years} className={styles.year}
          onValueChange={chosen => setView(`${chosen}-${view.slice(5, 7)}-01`)} />
      </div>
      <button type="button" className={styles.monthStep} aria-label={`Next month, ${text(next, { month: "long", year: "numeric" })}`} onClick={() => setView(next)}>{text(next, { month: "short" })}</button>
    </div>
    <div className={styles.grid} role="group" aria-label={calendarMonthTitle(view)}>
      {WEEKDAYS.map((name, index) => <span key={index} className={styles.weekday} aria-hidden="true">{name}</span>)}
      {days.map(day => <button key={day} type="button" className={[styles.day, day.startsWith(view.slice(0, 7)) ? "" : styles.outside].filter(Boolean).join(" ")}
        aria-label={`${text(day, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}${day === today ? ", today" : ""}`}
        aria-pressed={day === value} aria-current={day === today ? "date" : undefined} data-date={day} onClick={() => onSelect(day)}>
        <span>{Number(day.slice(-2))}</span>
      </button>)}
    </div>
  </>;
}

/**
 * The one date picker of the Calendar: a centred dialog (never a bottom sheet) opened from the month on the
 * Schedule and from the date on Invitations. Cancel closes it untouched; Today and any day choose and close.
 */
export function CalendarDateDialog({ open, onOpenChange, value, today, onSelect }: {
  open: boolean; onOpenChange: (open: boolean) => void; value: string; today: string; onSelect: (date: string) => void;
}) {
  return <Dialog modal open={open} onOpenChange={onOpenChange}>
    <DialogContent showCloseButton={false} srDescription="Pick a day to show it. Today jumps back to the current day." className={`${styles.dialog} ${presentationStyles.portal} ${connectTypography.surface}`}
      data-one-type-scale="16-14-12" data-connect-type-scale="page" data-calendar-date-dialog>
      <Body value={value} today={today} onCancel={() => onOpenChange(false)} onSelect={date => { onSelect(date); onOpenChange(false); }} />
    </DialogContent>
  </Dialog>;
}

/** The month or date on the page, written as a button with a blue chevron that opens the dialog. */
export function CalendarDateTrigger({ children, onClick, disabled, size, "aria-label": ariaLabel }: {
  children: ReactNode; onClick: () => void; disabled?: boolean; size: "title" | "label"; "aria-label"?: string;
}) {
  return <button type="button" className={`${styles.trigger} ${size === "title" ? styles.triggerTitle : styles.triggerLabel}`} disabled={disabled}
    aria-haspopup="dialog" aria-label={ariaLabel} data-calendar-date-trigger onClick={onClick}>
    {children}<ChevronDown aria-hidden size={16} strokeWidth={2} />
  </button>;
}

/** The date row of Invitations: `18 December 2026` and a chevron, which open the same Choose date dialog as the Schedule's month. */
export function CalendarDateField({ date, today, disabled, onChange }: { date: string; today: string; disabled?: boolean; onChange: (date: string) => void }) {
  const [open, setOpen] = useState(false);
  return <>
    <CalendarDateTrigger size="label" disabled={disabled} onClick={() => setOpen(true)}>{calendarDateTitle(date)}</CalendarDateTrigger>
    <CalendarDateDialog open={open} onOpenChange={setOpen} value={date} today={today} onSelect={onChange} />
  </>;
}
