"use client";

import dynamic from "next/dynamic";
import { useId, useMemo, useRef, useState } from "react";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { Bell, CalendarClock, CalendarPlus, Plus, X } from "@/components/icons";
import { mailDay } from "@/lib/mail/mail-time";
import { localDay, localInstant, suggestedReminderTime, type ReminderRow } from "@/lib/mail/mail-reminder-model";
import briefStyles from "./mail-brief.module.css";
import { BriefDialog, WhenChoices, remindChoices, whenLabel, ZoneNote, type WhenOption } from "./mail-brief-menu";
import menuStyles from "./mail-brief-menu.module.css";
import styles from "./mail-reminders.module.css";
import { MailOriginTag } from "./mail-origin-tag";
import { MAIL_NOTICE, UNDO_MS, NOT_UNDONE, dismissWithUndo, failedNotice, sessionGuard, startTurn, undoNotice } from "./mail-undo";
import { LIST_FIRST, MailListLine, useSpots } from "./mail-list";
import rowStyles from "./mail-list.module.css";

/** Loaded only when the owner asks for it: most visits never open Calendar from here. */
const MailReminderCalendar = dynamic(() => import("./mail-reminder-calendar").then((file) => file.MailReminderCalendar), { ssr: false });

export type ReminderActions = {
  /** Remind the owner at this time. Resolves when it is saved; rejects with a message to show. */
  set: (row: ReminderRow, when: Date) => Promise<void>;
  /** Hide a suggestion or delete one the owner wrote. Never touches the email. */
  dismiss: (row: ReminderRow) => Promise<void>;
  /** Undo a dismissal, with the time it had. */
  restore: (row: ReminderRow, isCurrent?: () => boolean) => Promise<void>;
  /** A reminder the owner writes themselves. */
  add: (input: { title: string; day: string; time: string }) => Promise<void>;
  openEmail: (row: ReminderRow) => void;
};

type Mode = "remind" | "change" | "add";
type Active = { mode: Mode; row: ReminderRow | null };

const KIND_LABEL: Record<NonNullable<ReminderRow["kind"]>, string> = {
  deadline: "Deadline",
  expiry: "Expires",
  event: "Event",
  expected: "Expected",
  delivery: "Delivery",
};

/** What the date is, and which day: the event's own date, kept apart from the time of the reminder. */
function kickerOf(row: ReminderRow, now: Date): string {
  const label = row.manual ? "Your reminder" : row.kind ? KIND_LABEL[row.kind] : "Date";
  return `${label} ${mailDay(row.date, now)}`;
}

/** The ready times for one reminder: the one One suggests, then a few more, never after its date. */
function remindOptions(row: ReminderRow, now: Date): { options: WhenOption[]; latest: Date | null } {
  const latest = localInstant(row.date, "23:59");
  const suggested = row.suggestion ? suggestedReminderTime(row.suggestion, now) : null;
  return { options: remindChoices(now, latest, suggested), latest };
}

const rowId = (row: ReminderRow) => `${row.origin?.account ?? ""}/${row.key}/${row.date}`;

/** One reminder in two lines. The bell sets, changes or removes its time. Its reason, its email and the calendar open on tap. */
function ReminderLine({ row, now, onRemind, onCalendar, onDismiss, onOpen }: { row: ReminderRow; now: Date; onRemind: () => void; onCalendar: () => void; onDismiss: () => void; onOpen: () => void }) {
  const [open, setOpen] = useState(false);
  const ids = { title: useId(), detail: useId() };
  const when = row.remindAt;
  const set = when && !row.delivered ? whenLabel(when, now) : null;
  const [day] = when ? whenLabel(when, now).split(",") : [];
  return (
    <li className={rowStyles.row} data-testid="reminder-row" data-state={row.delivered ? "delivered" : when ? "set" : "open"}>
      <MailListLine
        Icon={CalendarClock}
        title={row.title}
        titleId={ids.title}
        note={(
          <>
            <span data-testid="reminder-kicker">{kickerOf(row, now)}</span>
            {when ? (
              <span className={styles.set} data-testid="reminder-time">
                <Bell aria-hidden="true" />
                <span className="sr-only">{row.delivered ? "" : "Reminder set for "}</span>
                {row.delivered ? "Reminded" : <><span className={styles.wide}>{whenLabel(when, now)}</span><span className={styles.narrow}>{day}</span></>}
              </span>
            ) : null}
          </>
        )}
        aria-expanded={open}
        aria-controls={ids.detail}
        onClick={() => setOpen(!open)}
        data-testid="reminder-open"
      >
        <button type="button" className={styles.choice} data-set={set ? "" : undefined} title={set ? `Reminder set, ${set}` : "Remind me"} aria-label={set ? `Reminder set for ${set}. Change or remove it: ${row.title}` : `Remind me about ${row.title}`} aria-haspopup="dialog" onClick={onRemind} data-testid="reminder-remind">
          <Bell aria-hidden="true" />
        </button>
        <button type="button" className={rowStyles.dismiss} aria-label={`Dismiss ${row.title}`} onClick={onDismiss} data-testid="reminder-dismiss">
          <X aria-hidden="true" className="size-4" />
        </button>
      </MailListLine>
      <div id={ids.detail} hidden={!open} className={rowStyles.detail}>
        {open ? (
          <>
            {row.reason ? <p>{row.reason}</p> : null}
            {row.suggestion?.revised ? (
              <p data-testid="reminder-revised">Moved from {mailDay(row.suggestion.revised.from, now)} by a later email.</p>
            ) : null}
            {set ? <p>Reminder set for {set}</p> : null}
            {!when && !row.manual ? <p data-testid="reminder-suggested-time">Suggested reminder {whenLabel(row.effectiveAt, now)}</p> : null}
            <MailOriginTag origin={row.origin} wrap />
            <div className={rowStyles.actions}>
              {row.source ? (
                <button type="button" className={briefStyles.link} onClick={onOpen} data-testid="reminder-view-email">View conversation</button>
              ) : null}
              <button type="button" className={briefStyles.link} aria-label={`Add ${row.title} to your calendar`} aria-haspopup="dialog" onClick={onCalendar} data-testid="reminder-calendar">
                <CalendarPlus aria-hidden="true" className="size-4" />
                Add to calendar
              </button>
            </div>
          </>
        ) : null}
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
      <ZoneNote when={when ?? now} />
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
 * Reminders: dates the mail itself states that are still ahead, and the ones the owner writes,
 * in one compact list, nearest first. One suggests; the owner decides. Nothing here changes an email.
 */
export function MailReminders({
  rows: given,
  reserve = false,
  loading = false,
  ended = true,
  away = false,
  now,
  actions,
  canWrite,
  onUnlock,
}: {
  rows: readonly ReminderRow[];
  /** The first check still runs, see `useSpots`. */
  reserve?: boolean;
  loading?: boolean;
  /** The check covered everything, so a free row means there is nothing more. */
  ended?: boolean;
  /** Another tab is open, so nothing here is in view. */
  away?: boolean;
  now: Date;
  actions: ReminderActions;
  /** False while the vault is locked: a reminder cannot be saved then. */
  canWrite: boolean;
  onUnlock: () => void;
}) {
  const [shown, setShown] = useState(LIST_FIRST);
  const [active, setActive] = useState<Active | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [dated, setDated] = useState<ReminderRow | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // One list, whatever comes first on top, so the count under it is the count of what is in it.
  const all = given.filter((row) => !hidden.has(rowId(row))).sort((a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime());
  const today = localDay(now);
  const spots = useSpots(all.map(rowId), { limit: LIST_FIRST, reserve, loading, away, pressing: (id) =>
    all.some((row) => rowId(row) === id && (row.date === today || localDay(row.effectiveAt) <= today)) });
  const { reserved, release } = spots;
  // What the owner writes themselves is never held back.
  const waiting = all.filter((item) => spots.waiting.includes(rowId(item)) && !item.manual);
  const list = reserved
    ? [...spots.shown, ...spots.rest].flatMap((id) => all.find((item) => rowId(item) === id) ?? [])
    : all.filter((item) => !waiting.includes(item));
  const visible = list.slice(0, shown);
  const complete = visible.length === list.length;
  const show = (count: number) => {
    // The rows on screen came as they were found. Asked for more, the soonest go first.
    if (reserved) release();
    setShown(count);
  };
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
  const dismiss = (item: ReminderRow) => {
    if (!canWrite) return onUnlock();
    startTurn(`reminder ${rowId(item)}`);
    const hide = (on: boolean) => setHidden((current) => {
      const next = new Set(current);
      if (on) next.add(rowId(item)); else next.delete(rowId(item));
      return next;
    });
    dismissWithUndo(`Reminder dismissed: ${item.title}`, {
      hide: () => hide(true),
      show: () => hide(false),
      remove: () => actions.dismiss(item),
      restore: (isCurrent) => actions.restore(item, isCurrent),
    });
    heading.current?.focus({ preventScroll: true });
  };
  /** Takes the time off. A date from the mail stays listed; one the owner wrote is only its time, so it goes. */
  const clear = (item: ReminderRow) => {
    if (!canWrite) return setError("Unlock your vault to save this.");
    setActive(null);
    if (item.manual) return dismiss(item);
    startTurn(`reminder ${rowId(item)}`);
    dismissWithUndo(`Reminder removed: ${item.title}`, {
      hide: () => undefined,
      show: () => undefined,
      remove: () => actions.restore({ ...item, remindAt: null }),
      restore: (isCurrent) => actions.restore(item, isCurrent),
    });
  };
  const said = (title: string, when: Date) => `Reminder set for ${whenLabel(when, now)}: ${title}`;
  const remind = async (item: ReminderRow, when: Date) => {
    const turn = startTurn(`reminder ${rowId(item)}`);
    const isCurrent = sessionGuard();
    await actions.set(item, when);
    // Undo gives back the time it had, or none.
    const notice = undoNotice(said(item.title, when), () => {
      if (!turn.current()) return;
      if (!isCurrent()) return failedNotice(NOT_UNDONE);
      void actions.restore(item, isCurrent).catch((failure: unknown) =>
        failedNotice(failure instanceof Error && failure.message ? failure.message : "That did not save. Try again."));
    });
    turn.offers(notice);
  };
  const row = active?.row ?? null;
  const choices = useMemo(() => (row ? remindOptions(row, now) : null), [row, now]);
  const title = active?.mode === "add" ? "Add reminder" : active?.mode === "change" ? "Change reminder" : "Remind me";

  return (
    <section className={briefStyles.section} aria-labelledby="brief-reminders-title" data-testid="reminders-section">
      <div className={briefStyles.head}>
        <h2 id="brief-reminders-title" ref={heading} tabIndex={-1} className={`${briefStyles.h2} ${rowStyles.heading}`}>
          Reminders
        </h2>
        <div className={styles.headActions} data-coming={waiting.length > 0 || undefined}>
          <span aria-live="polite">
            {waiting.length ? (
              <button type="button" className={rowStyles.fresh} data-testid="reminders-new" onClick={() => {
                release();
                // They take their place by date, so all of the list shows: what was asked for is never below the fold.
                setShown(Infinity);
                heading.current?.focus({ preventScroll: true });
              }}>
                {waiting.length} new
              </button>
            ) : null}
          </span>
          <button type="button" className={briefStyles.link} aria-label="Add reminder" aria-haspopup="dialog" onClick={() => open("add", null)} data-testid="add-reminder">
            <Plus aria-hidden="true" className="size-4" /><span>Add<span className={styles.wide}> reminder</span></span>
          </button>
          {list.length > LIST_FIRST ? (
            <button type="button" className={briefStyles.link} data-reserved={reserved || undefined} onClick={() => show(complete ? LIST_FIRST : Infinity)} aria-expanded={complete} data-testid="reminders-show-all">
              {complete ? "Show fewer" : `Show all ${list.length}`}
            </button>
          ) : reserved ? <span data-reserved="" /> : null}
        </div>
      </div>
      {list.length ? (
        <div className={rowStyles.panel} data-reserved={reserved || undefined}>
          <ul className={rowStyles.list} data-testid="reminders-list">
            {visible.map((item) => (
              <ReminderLine
                key={rowId(item)}
                row={item}
                now={now}
                onCalendar={() => setDated(item)}
                onRemind={() => open(item.remindAt && !item.delivered ? "change" : "remind", item)}
                onDismiss={() => dismiss(item)}
                onOpen={() => actions.openEmail(item)}
              />
            ))}
          </ul>
          {reserved && list.length <= LIST_FIRST ? <p className={rowStyles.left}>{loading ? "Still looking for dates" : ended ? "No other dates found." : null}</p> : null}
        </div>
      ) : (
        <p className={briefStyles.state} data-reserved={reserved || undefined} role="status" data-testid="reminders-empty">
          {reserved && loading ? "Looking for dates in your mail" : "No reminders yet. One adds the dates your mail states, like a deadline or an expiry."}
        </p>
      )}

      {dated ? <MailReminderCalendar row={dated} now={now} onClose={() => setDated(null)} onUnlock={onUnlock} /> : null}
      <BriefDialog
        open={active !== null}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        title={title}
        description={row && active?.mode !== "add" ? row.title : undefined}
      >
        {active?.mode === "add" ? (
          <AddForm now={now} busy={busy} error={error} onSave={(input) => void run(async () => { await actions.add(input);
            const when = localInstant(input.day, input.time);
            if (when) toast(said(input.title.trim(), when), { ...MAIL_NOTICE, duration: UNDO_MS });
          })} />
        ) : null}
        {row && choices ? (
          <WhenChoices
            options={choices.options}
            now={now}
            busy={busy}
            latest={choices.latest ?? undefined}
            current={active?.mode === "change" ? row.remindAt : null}
            onPick={(when) => void run(() => remind(row, when))}
          />
        ) : null}
        {row && active?.mode === "change" ? (
          <button type="button" className={styles.remove} disabled={busy} onClick={() => clear(row)} data-testid="reminder-remove">Remove reminder</button>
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
        {active ? (
          <p className={styles.note}>You are reminded in One while your vault is unlocked.</p>
        ) : null}
      </BriefDialog>
    </section>
  );
}
