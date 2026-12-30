"use client";

import { useMemo, useRef, type CSSProperties, type KeyboardEvent } from "react";
import { DayArt } from "./calendar-day-art";
import { clockLabel, rangeLabel, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import styles from "./calendar-opening-list.module.css";

const periods = ["Night", "Morning", "Afternoon", "Evening"].map(label => ({ label }));

type PickerProps = {
  slots: ScheduleInterval[];
  index: number;
  zone: string;
  disabled: boolean;
  onSelect: (index: number) => void;
};

function openingsByPeriod(slots: ScheduleInterval[], zone: string) {
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "numeric", hourCycle: "h23" });
  const buckets = periods.map(part => ({ ...part, entries: [] as number[] }));
  slots.forEach(({ start }, i) => {
    const h = Number(clock.format(start));
    buckets[h < 6 ? 0 : h < 12 ? 1 : h < 17 ? 2 : 3]!.entries.push(i);
  });
  return buckets.filter(group => group.entries.length);
}

export function OpeningList({ slots, index, zone, disabled, onSelect }: PickerProps) {
  const groups = useMemo(() => openingsByPeriod(slots, zone), [slots, zone]);
  const preferred = useRef(new Map<string, number>());
  const active = groups.findIndex(group => group.entries.includes(index));
  const current = groups[active];
  if (!current) return null;
  const labels = current.entries.map(i => clockLabel(slots[i]!.start, zone).toUpperCase());
  const cols = 4;
  const panel = {
    "--parts": groups.length,
    "--part": active,
  } as CSSProperties;

  function changeGroup(part: number) {
    if (part === active) return;
    const next = groups[part]!;
    preferred.current.set(groups[active]!.label, slots[index]!.start);
    const previous = preferred.current.get(next.label);
    // A remembered time must still be open at this duration and in this filter.
    onSelect(next.entries.find(i => slots[i]!.start === previous) ?? next.entries[0]!);
  }

  function move(event: KeyboardEvent<HTMLButtonElement>, at: number) {
    const entries = groups[active]!.entries;
    const targets: Record<string, number> = {
      ArrowLeft: at - 1, ArrowRight: at + 1,
      ArrowUp: at - cols, ArrowDown: at + cols,
      Home: 0, End: entries.length - 1,
    };
    if (!Object.prototype.hasOwnProperty.call(targets, event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    event.stopPropagation();
    const target = targets[event.key]!;
    if (entries[target] == null) return;
    const button = event.currentTarget.parentElement?.children[target] as HTMLButtonElement | undefined;
    button?.focus();
    onSelect(entries[target]!);
  }

  return (
    <div data-opening-list className={styles.picker} style={panel} role="group" aria-label="Free openings">
      {groups.length > 1 ? (
        <div className={styles.periods} data-count={groups.length} role="group" aria-label="Time of day">
          {groups.map(({ label, entries }, i) => (
            <button type="button" key={label} aria-label={label} aria-description={entries.length + (entries.length === 1 ? " opening" : " openings")} disabled={disabled} aria-pressed={active === i}
              onClick={() => changeGroup(i)}>
              <DayArt phase={label}/><span>{label} <i aria-hidden>{entries.length}</i></span>
            </button>
          ))}
        </div>
      ) : (
        <div className={styles.single}><DayArt phase={current.label}/>{current.label}</div>
      )}
      <div key={current.label} className={styles.times} role="group" aria-label={current.label + " start times"}>
        {current.entries.map((i, position) => {
          const item = slots[i]!;
          const label = labels[position]!;
          const [time, suffix] = label.split(" ");
          // Distinguish the two occurrences of an hour when clocks go back.
          const offset = labels.indexOf(label) === labels.lastIndexOf(label) ? ""
            : new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" })
              .formatToParts(item.start).find(part => part.type === "timeZoneName")?.value;
          const full = rangeLabel(item.start, item.end, zone).toUpperCase();
          return (
            <button key={item.start} type="button" disabled={disabled} data-opening={item.start}
              aria-current={i === index ? "time" : undefined} aria-pressed={i === index}
              aria-label={offset ? full + ", " + offset : full}
              onClick={() => onSelect(i)}
              onKeyDown={event => move(event, position)}>
              <span>{time} <small>{suffix}</small></span>
              {offset ? <small>{offset}</small> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
