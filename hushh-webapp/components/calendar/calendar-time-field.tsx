"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Clock } from "@/components/icons";
import styles from "./calendar-fields.module.css";

const STEP = 15;

/** "14:30" as minutes from midnight, or null when it is not a time. */
export function minutesOf(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]), minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

export function timeOfMinutes(total: number): string {
  const value = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

export function clockText(value: string): string {
  const total = minutesOf(value);
  if (total === null) return value;
  const hours = Math.floor(total / 60);
  return `${hours % 12 || 12}:${String(total % 60).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

/** Reads what a person types: "3", "3pm", "15:45", "3.45 p.m.". */
export function readClockText(text: string): string | null {
  const match = text.trim().toLowerCase().match(/^(\d{1,2})(?:[:.]?(\d{2}))?\s*(?:([ap])\.?m?\.?)?$/);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  if (minutes > 59 || hours > 23 || (match[3] && (hours < 1 || hours > 12))) return null;
  if (match[3]) hours = (hours % 12) + (match[3] === "p" ? 12 : 0);
  return timeOfMinutes(hours * 60 + minutes);
}

/** A time that opens its list wherever it is clicked, and still takes typing. */
export function CalendarTimeField({ label, value, onChange, after, disabled }: {
  label: string; value: string; onChange: (value: string) => void;
  /** An end time: only times later than this are offered. */
  after?: string; disabled?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const floor = after ? minutesOf(after) ?? -1 : -1;
  // An end at midnight closes the day, so it is offered after the last quarter hour.
  const times = [...Array.from({ length: 1440 / STEP }, (_, index) => index * STEP), ...(after ? [1440] : [])].filter(total => total > floor);
  const current = minutesOf(value);
  useEffect(() => {
    if (!open || !list.current) return;
    const at = times.findIndex(total => total >= (current ?? 0));
    const row = list.current.children[Math.max(0, at)] as HTMLElement | undefined;
    if (row) list.current.scrollTop = row.offsetTop - (list.current.clientHeight - row.offsetHeight) / 2;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const commit = () => {
    if (typed === null) return;
    const next = readClockText(typed);
    if (next) onChange(next);
    setTyped(null);
  };
  return <div className={styles.field} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { commit(); setOpen(false); } }}>
    <label htmlFor={id}>{label}</label>
    <span className={styles.timeBox}>
      <input id={id} role="combobox" aria-expanded={open} aria-controls={`${id}-list`} autoComplete="off" disabled={disabled}
        value={typed ?? clockText(value)}
        onClick={event => { setOpen(true); event.currentTarget.select(); }}
        onChange={event => { setTyped(event.target.value); setOpen(false); }}
        onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); commit(); setOpen(false); }
          else if (event.key === "ArrowDown" && !open) { event.preventDefault(); setOpen(true); }
          // Escape closes the list only, never the dialog around it.
          else if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
        }} />
      <Clock aria-hidden className={styles.timeIcon} />
    </span>
    {open && !disabled ? <ul id={`${id}-list`} ref={list} role="listbox" aria-label={label} className={styles.times} data-swipe-views-horizontal-scroll>
      {times.map(total => <li key={total} role="presentation">
        <button type="button" role="option" aria-selected={total % 1440 === current} onMouseDown={event => event.preventDefault()}
          onClick={() => { onChange(timeOfMinutes(total)); setTyped(null); setOpen(false); }}>{clockText(timeOfMinutes(total))}</button>
      </li>)}
    </ul> : null}
  </div>;
}
