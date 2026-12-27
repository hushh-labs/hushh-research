"use client";

import { useId, useState, type ReactNode } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { Check, ChevronRight } from "@/components/icons";
import { SNOOZE_LABEL, snoozeEnds, type SnoozePreset } from "@/lib/mail/mail-reminder-model";
import mailStyles from "./mail-workspace.module.css";
import styles from "./mail-brief-menu.module.css";

/** The small dialog the "…" buttons open: a title and a short list of what can be done. */
export function BriefDialog({
  open,
  onOpenChange,
  title,
  description,
  onCloseAutoFocus,
  className = "",
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  onCloseAutoFocus?: (event: Event) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <AdaptiveDetailSurface
      open={open}
      onCloseAutoFocus={onCloseAutoFocus}
      surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${className}`}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      // In the middle of the screen on a phone as well, never up from the bottom.
      mobilePresentation="dialog"
      desktopMaxWidthClassName="sm:!max-w-[560px]"
      headerTextOverflow="wrap"
    >
      {children}
    </AdaptiveDetailSurface>
  );
}

export function MenuList({ children, label }: { children: ReactNode; label: string }) {
  return (
    <ul className={styles.list} aria-label={label}>
      {children}
    </ul>
  );
}

export function MenuItem({
  icon,
  label,
  note,
  onSelect,
  disabled,
  danger,
  current,
  testId,
}: {
  icon?: ReactNode;
  label: string;
  note?: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** This is what is set now. */
  current?: boolean;
  testId?: string;
}) {
  return (
    <li>
      <button type="button" className={styles.item} data-danger={danger ? "true" : undefined} disabled={disabled} aria-current={current || undefined} onClick={onSelect} data-testid={testId}>
        {icon ? <span className={styles.itemIcon} aria-hidden="true">{icon}</span> : null}
        <span className={styles.itemText}>
          <span className={styles.itemLabel}>{label}</span>
          {note ? <span className={styles.itemNote}>{note}</span> : null}
        </span>
        {current ? <Check aria-hidden="true" className={styles.itemCheck} /> : <ChevronRight aria-hidden="true" className={styles.itemChevron} />}
      </button>
    </li>
  );
}

/** "Tomorrow, 9:00 AM": a time shown the way the owner reads it, in their own time zone. */
export function whenLabel(when: Date, now: Date = new Date()): string {
  const sameYear = when.getFullYear() === now.getFullYear();
  const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(when);
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(when);
  return `${day}, ${time}`;
}

/** "India Standard Time": the time zone this device is in on that day, or the one named. */
export const zoneName = (when: Date, timeZone?: string) =>
  new Intl.DateTimeFormat(undefined, { timeZoneName: "long", timeZone }).formatToParts(when).find(({ type }) => type === "timeZoneName")?.value ?? "your local time";

/** Said wherever a time is chosen, so a reminder rings when the owner meant it to. */
export function ZoneNote({ when, id }: { when: Date; id?: string }) {
  return <p id={id} className={styles.itemNote}>{`Times are in ${zoneName(Number.isFinite(when.getTime()) ? when : new Date())}.`}</p>;
}

/** A time as a `datetime-local` field holds it. */
export function localInput(when: Date): string {
  return new Date(when.getTime() - when.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export type WhenOption = { key: string; label: string; note?: string; when: Date };

/** The standard "Later today / Tomorrow / Next week" options with the time each one means. */
export function snoozeOptions(now: Date): WhenOption[] {
  const tomorrow = snoozeEnds("tomorrow", now).getTime();
  return (["later_today", "tomorrow", "next_week"] as SnoozePreset[]).flatMap((preset) => {
    const when = snoozeEnds(preset, now);
    // Late in the evening "Later today" is tomorrow morning, and on a Sunday so is "Next week".
    if (preset !== "tomorrow" && when.getTime() === tomorrow) return [];
    return [{ key: preset, label: SNOOZE_LABEL[preset], note: whenLabel(when, now), when }];
  });
}

/**
 * The ready times for a reminder: the one suggested (when there is one), then Later today, Tomorrow
 * and Next week, never after `latest` (the date the reminder is about) and never already past.
 */
export function remindChoices(now: Date, latest: Date | null, suggested: Date | null): WhenOption[] {
  const options: WhenOption[] = [];
  const taken = new Set<number>();
  const add = (option: WhenOption) => {
    const at = option.when.getTime();
    if ((latest && at > latest.getTime()) || at <= now.getTime() || taken.has(at)) return;
    taken.add(at);
    options.push(option);
  };
  if (suggested) add({ key: "suggested", label: "Suggested", note: whenLabel(suggested, now), when: suggested });
  for (const option of snoozeOptions(now)) add(option);
  return options;
}

/** Where the date field starts: the time already set, else an hour from now, and never after `latest`. */
function firstCustom(now: Date, current?: Date | null, latest?: Date): Date {
  if (current && current > now) return current;
  const hour = new Date(now.getTime() + 3_600_000);
  return latest && hour > latest ? latest : hour;
}

/**
 * Choose when. A few ready times, then "Choose date and time" for any other. Nothing is saved until
 * the owner picks one; a time that has already passed is never accepted, and it says so.
 */
export function WhenChoices({
  options,
  now,
  busy,
  onPick,
  latest,
  current,
  customLabel = "Choose date and time",
  onBack,
}: {
  options: WhenOption[];
  now: Date;
  busy?: boolean;
  onPick: (when: Date) => void;
  /** A time after this is never accepted (a reminder is never later than the date it is about). */
  latest?: Date;
  /** The time that is set now, when this changes one. It is ticked, and the date field starts there. */
  current?: Date | null;
  customLabel?: string;
  onBack?: () => void;
}) {
  const [custom, setCustom] = useState(false);
  const [value, setValue] = useState(() => localInput(firstCustom(now, current, latest)));
  const inputId = useId();
  const chosen = new Date(value);
  const real = Number.isFinite(chosen.getTime()) && localInput(chosen) === value;
  const problem = !real ? null
    : chosen.getTime() <= now.getTime() ? "Choose a time that has not passed."
    : latest && chosen.getTime() > latest.getTime() ? `Choose a time before ${whenLabel(latest, now)}.`
    : null;
  const valid = real && !problem;
  const ready = options.some((option) => option.when.getTime() === current?.getTime());
  if (custom) {
    return (
      <form
        className={styles.custom}
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && !busy) onPick(chosen);
        }}
      >
        <label htmlFor={inputId} className={styles.fieldLabel}>
          Date and time
        </label>
        <input
          id={inputId}
          type="datetime-local"
          required
          className={styles.field}
          min={localInput(now)}
          {...(latest ? { max: localInput(latest) } : {})}
          value={value}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? `${inputId}-zone ${inputId}-problem` : `${inputId}-zone`}
          onChange={(event) => setValue(event.target.value)}
        />
        <ZoneNote id={`${inputId}-zone`} when={chosen} />
        {problem ? <p id={`${inputId}-problem`} className={styles.problem} role="alert">{problem}</p> : null}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy || !valid}>
            Save
          </button>
          <button type="button" className={styles.quiet} disabled={busy} onClick={() => setCustom(false)}>
            Back
          </button>
        </div>
      </form>
    );
  }
  return (
    <>
    <ZoneNote when={now} />
    <MenuList label="When">
      {options.map((option) => (
        <MenuItem key={option.key} label={option.label} note={option.note} current={option.when.getTime() === current?.getTime()} disabled={busy} onSelect={() => onPick(option.when)} testId={`when-${option.key}`} />
      ))}
      <MenuItem label={customLabel} note={current && !ready ? whenLabel(current, now) : undefined} current={Boolean(current && !ready)} disabled={busy} onSelect={() => setCustom(true)} testId="when-custom" />
    </MenuList>
    {onBack ? <button type="button" className={styles.quiet} disabled={busy} onClick={onBack}>Back</button> : null}
    </>
  );
}
