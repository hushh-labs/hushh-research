"use client";

import { useId, useMemo, useState } from "react";

import { Bell, MoreHorizontal, Plus } from "@/components/icons";
import { localDay, localInstant, suggestedReminderTime, type ReminderRow } from "@/lib/mail/mail-reminder-model";
import briefStyles from "./mail-brief.module.css";
import { BriefDialog, MenuItem, MenuList, WhenChoices, remindChoices, whenLabel, type WhenOption } from "./mail-brief-menu";
import menuStyles from "./mail-brief-menu.module.css";
import styles from "./mail-reminders.module.css";
import { MailOriginTag } from "./mail-origin-tag";

/** How many reminders are shown before "Show all N". */
export const REMINDER_LIMIT = 4;

export type ReminderActions = {
  /** Remind the owner at this time. Resolves when it is saved; rejects with a message to show. */
  set: (row: ReminderRow, when: Date) => Promise<void>;
  /** Hide a suggestion or delete one the owner wrote. Never touches the email. */
  dismiss: (row: ReminderRow) => Promise<void>;
  /** A reminder the owner writes themselves. */
  add: (input: { title: string; day: string; time: string }) => Promise<void>;
  openEmail: (row: ReminderRow) => void;
};

type Mode = "remind" | "manage" | "change" | "snooze" | "add";
type Active = { mode: Mode; row: ReminderRow | null };

const MONTH = new Intl.DateTimeFormat(undefined, { month: "short" });

/** The tile shows when the owner is reminded, not the date of the event: the two are different things. */
function tileOf(when: Date): { month: string; date: string } {
  return { month: MONTH.format(when), date: String(when.getDate()) };
}

const KIND_LABEL: Record<NonNullable<ReminderRow["kind"]>, string> = {
  deadline: "Deadline",
  expiry: "Expires",
  event: "Event",
  expected: "Expected",
  delivery: "Delivery",
};

/** What the date is, and which day: the event's own date, kept apart from the time of the reminder. */
function kickerOf(row: ReminderRow, now: Date): string {
  if (row.manual) return "Your reminder";
  const label = row.kind ? KIND_LABEL[row.kind] : "Date";
  return `${label} ${dayLabel(row.date, now)}`;
}

function dayLabel(day: string, now: Date): string {
  const when = localInstant(day, "12:00");
  if (!when) return day;
  const sameYear = when.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(when);
}

/** The ready times for one reminder: the one One suggests, then a few more, never after its date. */
function remindOptions(row: ReminderRow, now: Date): { options: WhenOption[]; latest: Date | null } {
  const latest = localInstant(row.date, "23:59");
  const suggested = row.suggestion ? suggestedReminderTime(row.suggestion, now) : null;
  return { options: remindChoices(now, latest, suggested), latest };
}

function ReminderLine({ row, now, onRemind, onChange, onMore, onOpen }: { row: ReminderRow; now: Date; onRemind: () => void; onChange: () => void; onMore: () => void; onOpen: () => void }) {
  const tile = tileOf(row.effectiveAt);
  const titleId = useId();
  const when = row.remindAt;
  const suggested = !when && !row.manual;
  return (
    <li className={styles.row} data-testid="reminder-row" data-state={row.delivered ? "delivered" : when ? "set" : "open"}>
      <span className={styles.tile} aria-hidden="true">
        <span className={styles.tileMonth}>{tile.month}</span>
        <span className={styles.tileDay}>{tile.date}</span>
      </span>
      <div className={styles.text}>
        <p className={styles.kicker} data-testid="reminder-kicker">
          {kickerOf(row, now)}
        </p>
        <h3 id={titleId} className={styles.title}>
          {row.title}
        </h3>
        <p className={styles.line}>{row.reason ?? dayLabel(row.date, now)}</p>
        {row.suggestion?.revised ? (
          <p className={styles.line} data-testid="reminder-revised">
            Moved from {dayLabel(row.suggestion.revised.from, now)} by a later email.
          </p>
        ) : null}
        <MailOriginTag origin={row.origin} />
        {suggested ? (
          <p className={styles.schedule} data-testid="reminder-suggested-time">
            Suggested reminder {whenLabel(row.effectiveAt, now)}
          </p>
        ) : null}
        {row.source ? (
          <button type="button" className={styles.view} onClick={onOpen} data-testid="reminder-view-email">
            View email
          </button>
        ) : null}
      </div>
      <div className={styles.actions}>
        {when ? (
          <button type="button" className={styles.chip} onClick={onChange} aria-label={`${row.delivered ? "Reminded" : "Reminder set for"} ${whenLabel(when, now)}. ${row.delivered ? "Remind again" : "Change"}`} aria-haspopup="dialog" data-testid="reminder-time">
            <Bell aria-hidden="true" className="size-4" />
            {row.delivered ? "Reminded" : whenLabel(when, now)}
          </button>
        ) : (
          <button type="button" className={styles.remind} onClick={onRemind} aria-describedby={titleId} data-testid="reminder-remind">
            Remind me
          </button>
        )}
        <button type="button" className={styles.more} onClick={onMore} aria-label={`More for ${row.title}`} aria-haspopup="dialog" data-testid="reminder-more">
          <MoreHorizontal aria-hidden="true" className="size-5" />
        </button>
      </div>
    </li>
  );
}

function AddForm({ now, busy, error, onSave }: { now: Date; busy: boolean; error: string | null; onSave: (input: { title: string; day: string; time: string }) => void }) {
  const ids = { title: useId(), day: useId(), time: useId() };
  const today = localDay(now);
  const [title, setTitle] = useState("");
  const [day, setDay] = useState("");
  const [time, setTime] = useState("09:00");
  const when = day ? localInstant(day, time || "09:00") : null;
  const past = Boolean(when && when.getTime() <= now.getTime());
  const valid = title.trim().length > 0 && Boolean(when) && !past;
  return (
    <form
      className={menuStyles.custom}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !busy) onSave({ title: title.trim(), day, time: time || "09:00" });
      }}
    >
      <label htmlFor={ids.title} className={menuStyles.fieldLabel}>Title</label>
      <input id={ids.title} className={menuStyles.field} value={title} maxLength={240} required autoComplete="off" onChange={(event) => setTitle(event.target.value)} data-testid="add-reminder-title" />
      <label htmlFor={ids.day} className={menuStyles.fieldLabel}>Date</label>
      <input id={ids.day} type="date" className={menuStyles.field} value={day} min={today} required onChange={(event) => setDay(event.target.value)} data-testid="add-reminder-date" />
      <label htmlFor={ids.time} className={menuStyles.fieldLabel}>Time</label>
      <input id={ids.time} type="time" className={menuStyles.field} value={time} onChange={(event) => setTime(event.target.value)} data-testid="add-reminder-time" />
      {past ? <p className={styles.problem} role="alert">Choose a time that has not passed.</p> : null}
      {error ? <p className={styles.problem} role="alert">{error}</p> : null}
      <div className={menuStyles.actions}>
        <button type="submit" className={menuStyles.primary} disabled={busy || !valid} data-testid="add-reminder-save">
          Save reminder
        </button>
      </div>
    </form>
  );
}

/**
 * Reminders: dates the mail itself states that are still ahead, and the ones the owner writes, as one
 * compact timeline. One suggests; the owner decides. Nothing here changes an email.
 */
export function MailReminders({
  rows,
  now,
  actions,
  canWrite,
  onUnlock,
}: {
  rows: readonly ReminderRow[];
  now: Date;
  actions: ReminderActions;
  /** False while the vault is locked: a reminder cannot be saved then. */
  canWrite: boolean;
  onUnlock: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState<Active | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = expanded ? rows : rows.slice(0, REMINDER_LIMIT);
  const open = (mode: Mode, row: ReminderRow | null) => {
    setError(null);
    setActive({ mode, row });
  };
  const close = () => {
    if (!busy) setActive(null);
  };
  const run = async (work: () => Promise<void>) => {
    if (!canWrite) {
      setError("Unlock your vault to save this.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await work();
      setActive(null);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "That did not save. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const row = active?.row ?? null;
  const choices = useMemo(() => (row ? remindOptions(row, now) : null), [row, now]);
  const snooze = useMemo(
    () => (row ? remindOptions(row, now).options.filter((option) => option.key !== "suggested") : []),
    [row, now],
  );
  const title =
    active?.mode === "add" ? "Add reminder"
    : active?.mode === "remind" ? "Remind me"
    : active?.mode === "change" ? "Change reminder"
    : active?.mode === "snooze" ? "Snooze reminder"
    : "Manage reminder";

  return (
    <section className={briefStyles.section} aria-labelledby="brief-reminders-title" data-testid="reminders-section">
      <div className={briefStyles.head}>
        <h2 id="brief-reminders-title" className={briefStyles.h2}>
          Reminders
        </h2>
        <div className={styles.headActions}>
          {rows.length > REMINDER_LIMIT ? (
            <button type="button" className={briefStyles.link} onClick={() => setExpanded(!expanded)} aria-expanded={expanded} data-testid="reminders-show-all">
              {expanded ? "Show fewer" : `Show all ${rows.length}`}
            </button>
          ) : null}
          <button type="button" className={briefStyles.link} onClick={() => open("add", null)} data-testid="add-reminder">
            <Plus aria-hidden="true" className="size-4" />
            Add reminder
          </button>
        </div>
      </div>
      {rows.length ? (
        <ul className={styles.timeline} data-testid="reminders-list">
          {shown.map((item) => (
            <ReminderLine
              key={`${item.origin?.account ?? ""}/${item.key}`}
              row={item}
              now={now}
              onRemind={() => open("remind", item)}
              // The time on a row is the reminder itself: tapping it goes straight to choosing another
              // time. The ... control is the one that lists Change, Snooze, View email and Dismiss.
              onChange={() => open(item.delivered ? "remind" : "change", item)}
              onMore={() => open("manage", item)}
              onOpen={() => actions.openEmail(item)}
            />
          ))}
        </ul>
      ) : (
        <p className={briefStyles.state} role="status" data-testid="reminders-empty">
          No reminders yet. One adds the dates your mail states, like a deadline or an expiry.
        </p>
      )}

      <BriefDialog
        open={active !== null}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        title={title}
        description={row && active?.mode !== "add" ? row.title : undefined}
      >
        {active?.mode === "add" ? (
          <AddForm now={now} busy={busy} error={error} onSave={(input) => void run(() => actions.add(input))} />
        ) : null}
        {row && choices && (active?.mode === "remind" || active?.mode === "change") ? (
          <WhenChoices
            options={choices.options}
            now={now}
            busy={busy}
            latest={choices.latest ?? undefined}
            onPick={(when) => void run(() => actions.set(row, when))}
          />
        ) : null}
        {row && active?.mode === "snooze" ? (
          <WhenChoices options={snooze} now={now} busy={busy} latest={choices?.latest ?? undefined} onPick={(when) => void run(() => actions.set(row, when))} />
        ) : null}
        {row && active?.mode === "manage" ? (
          <MenuList label="Reminder">
            {row.remindAt && !row.delivered ? (
              <>
                <MenuItem label="Change reminder" note={whenLabel(row.remindAt, now)} onSelect={() => open("change", row)} testId="reminder-change" />
                <MenuItem label="Snooze" onSelect={() => open("snooze", row)} testId="reminder-snooze" />
              </>
            ) : (
              <MenuItem label="Remind me" onSelect={() => open("remind", row)} testId="reminder-remind-item" />
            )}
            {row.source ? <MenuItem label="View email" onSelect={() => { setActive(null); actions.openEmail(row); }} testId="reminder-open-email" /> : null}
            <MenuItem label="Dismiss" danger disabled={busy} onSelect={() => void run(() => actions.dismiss(row))} testId="reminder-dismiss" />
          </MenuList>
        ) : null}
        {error && active?.mode !== "add" ? (
          <p className={styles.problem} role="alert">
            {error}{" "}
            {!canWrite ? (
              <button type="button" className={briefStyles.link} onClick={onUnlock}>
                Unlock
              </button>
            ) : null}
          </p>
        ) : null}
        {active && active.mode !== "manage" ? (
          <p className={styles.note}>You are reminded in One while your vault is unlocked.</p>
        ) : null}
      </BriefDialog>
    </section>
  );
}
