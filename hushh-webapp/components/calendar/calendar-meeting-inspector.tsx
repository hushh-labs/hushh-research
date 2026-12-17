"use client";

import { useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, X } from "@/components/icons";
import { DialogTitle } from "@/components/ui/dialog";
import { calendarDate, calendarResponse, meetingProvider } from "./calendar-schedule-presentation";
import { CalendarJoinLink } from "./calendar-join-link";
import { bookingInstant, bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { isCalendarEventEnded } from "@/lib/calendar/calendar-event-status";
import { eventInterval, isCivilDate, meetingPhase, occurrenceKey, rangeLabel, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import { ACCOUNT_DOTS, accountSlot, clashesFor, dayLabel } from "@/lib/calendar/calendar-timeline-model";
import type { CalendarBoardAccount, CalendarBoardDay, CalendarEventSummary } from "@/lib/services/google-calendar-service";
import styles from "./calendar-schedule-side.module.css";

type Mode = "view" | "move" | "cancel";

/**
 * Whether the owner may move or cancel this meeting from the inspector: it has a time and an id, is still ahead,
 * was not declined or cancelled, and the owner manages it. Anything else stays read-only, here and in Free time.
 */
export function canChangeMeeting(event: CalendarEventSummary, now: number, zone: string): boolean {
  const response = calendarResponse(event, event.account_email) ?? (event as { self_response?: string }).self_response;
  const dimmed = Boolean(event.decline_view) || response === "declined" || event.status === "cancelled";
  return Boolean(eventInterval(event) && event.id && !dimmed && !isCalendarEventEnded(event, now, zone) && (event.can_manage ?? event.organizer?.self));
}

function VideoGlyph() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="14" height="12" rx="3" /><path d="m16 10 6-3v10l-6-3" /></svg>;
}

/**
 * The picked meeting, beside the timeline on a tablet or laptop and in a bottom sheet on a phone.
 * Move and Cancel are asked for here, with the live free/busy check across every connected calendar,
 * and then handed to the reviewed booking step: nothing is written to Google until the owner confirms it.
 */
export function CalendarMeetingInspector({ event, account, accountIds, zone, now, board, sheet, disabled, resolving = false, readDay, onClose, onReviewMove, onReviewCancel, children }: {
  event: CalendarEventSummary;
  account: CalendarBoardAccount | undefined;
  accountIds: string[];
  zone: string;
  now: number;
  /** The day the board already read. A move to the same day is checked against it with no further read. */
  board: CalendarBoardDay | null;
  sheet: boolean;
  disabled: boolean;
  /** The overlap resolver is open for this meeting: the card says so and leaves Join, Move and Cancel to the resolver. */
  resolving?: boolean;
  /** Reads another day for the clash check when the move changes the date. */
  readDay?: (date: string, signal: AbortSignal) => Promise<CalendarBoardDay>;
  onClose: () => void;
  onReviewMove?: (slot: ScheduleInterval, trigger: HTMLButtonElement) => void;
  onReviewCancel?: (reason: string, trigger: HTMLButtonElement) => void;
  /** Invitation response, overlaps, declines and meeting files, kept exactly as the detail always had them. */
  children?: ReactNode;
}) {
  const interval = useMemo(() => eventInterval(event), [event]);
  const email = account?.google_email || event.account_email || "";
  const phase = meetingPhase(event, now);
  const ended = isCalendarEventEnded(event, now, zone);
  const provider = meetingProvider(event);
  const guests = event.attendees?.filter(guest => !guest.self) ?? [];
  const guestCount = event.attendees ? guests.length : (event.attendee_count ?? 0);
  const canChange = !resolving && Boolean(onReviewMove && onReviewCancel) && canChangeMeeting(event, now, zone);
  const minutes = interval ? Math.round((interval.end - interval.start) / 60_000) : 0;
  const local = useMemo(() => interval ? bookingLocalFields(new Date(interval.start).toISOString(), zone) : null, [interval, zone]);
  const key = occurrenceKey(event);
  const [mode, setMode] = useState<Mode>("view");
  const [date, setDate] = useState(local?.date ?? "");
  const [time, setTime] = useState(local?.time ?? "");
  const [reason, setReason] = useState("");
  const [other, setOther] = useState<{ date: string; board: CalendarBoardDay | null } | null>(null);
  const ids = useId();

  const proposed = useMemo<{ slot: ScheduleInterval | null; problem: string | null }>(() => {
    if (!interval || !isCivilDate(date) || !/^\d{2}:\d{2}$/.test(time)) return { slot: null, problem: null };
    try {
      const start = Date.parse(bookingInstant(date, time, zone));
      return { slot: { start, end: start + minutes * 60_000 }, problem: null };
    } catch (failure) { return { slot: null, problem: failure instanceof Error ? failure.message : "Choose a valid time." }; }
  }, [interval, date, time, zone, minutes]);

  const sameDay = Boolean(board && board.date === date && board.time_zone === zone);
  useEffect(() => {
    if (mode !== "move" || sameDay || !readDay || !isCivilDate(date)) return;
    const controller = new AbortController();
    // A short pause keeps typing in the date field from reading every day it passes through.
    const timer = window.setTimeout(() => {
      readDay(date, controller.signal)
        .then(value => { if (!controller.signal.aborted) setOther({ date, board: value }); })
        .catch(() => { if (!controller.signal.aborted) setOther({ date, board: null }); });
    }, 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [mode, sameDay, date, readDay]);

  const source = sameDay ? board : other?.date === date ? other.board : null;
  const checking = mode === "move" && !sameDay && other?.date !== date && Boolean(readDay) && isCivilDate(date);
  const clashes = useMemo(() => proposed.slot && source ? clashesFor(source, proposed.slot, key) : [], [proposed.slot, source, key]);
  const past = Boolean(proposed.slot && proposed.slot.start <= now);
  const unchanged = Boolean(proposed.slot && interval && proposed.slot.start === interval.start);
  const verdict: { tone: "clear" | "clash" | "error" | "plain"; text: ReactNode } | null =
    mode !== "move" ? null
      : proposed.problem ? { tone: "error", text: proposed.problem }
        : past ? { tone: "error", text: "Choose a future time." }
          : checking ? { tone: "plain", text: "Checking every connected calendar…" }
            : clashes.length ? { tone: "clash", text: <ul>{clashes.slice(0, 2).map((clash, index) => <li key={index}>Overlaps {clash.title}{clash.accountEmail ? ` · ${clash.accountEmail}` : ""}</li>)}{clashes.length > 2 ? <li>and {clashes.length - 2} more</li> : null}</ul> }
              : !source || !source.complete ? { tone: "plain", text: "Not every calendar could be checked for that day. Review checks them again before anything changes." }
                : unchanged ? null : { tone: "clear", text: "Free on every connected calendar" };
  const reasonOk = reason.trim().length > 0 && !/[\r\n]/.test(reason);
  const headingText = resolving ? "Resolve overlapping meetings" : event.title;
  const heading = sheet ? <DialogTitle className={styles.title16}>{headingText}</DialogTitle> : <h3 className={styles.title16}>{headingText}</h3>;
  const when = interval ? `${dayLabel(calendarDate(interval.start, zone))} · ${rangeLabel(interval.start, interval.end, zone)}` : "All day";
  const dot = { "--dot": ACCOUNT_DOTS[accountSlot(accountIds, event.account_id)] } as CSSProperties;
  const Root = sheet ? "div" : "section";

  return <Root className={sheet ? styles.sheetBody : styles.card} {...(sheet ? {} : { "aria-label": "Meeting inspector" })} data-calendar-inspector data-mode={mode}>
    <header className={styles.inspHead}>
      <div className={styles.inspTitle}>
        {heading}
        <p className={styles.when}>{when}</p>
      </div>
      <button type="button" className={styles.close} aria-label="Close meeting details" onClick={onClose}><X aria-hidden size={16} strokeWidth={1.75} /></button>
    </header>

    <div className={styles.stack}>
      <div className={styles.chips}>
        {email ? <span className={styles.pill} style={dot}><i aria-hidden="true" /><span>{email}</span></span> : null}
        {ended ? <span className={styles.pill}>Ended</span> : phase === "live" ? <span className={styles.pillEmerald}>Live now</span> : null}
      </div>
      {!resolving && event.conference_url && !ended ? <CalendarJoinLink url={event.conference_url} accountEmail={email} label={provider ? `Join ${provider}` : "Join meeting"}
        className={`${styles.btn} ${styles.btnBlue} ${styles.btnFull} ${styles.join}`}><VideoGlyph />{provider ? `Join ${provider}` : "Join meeting"}</CalendarJoinLink> : null}
      {!resolving && guestCount > 0 ? <div className={styles.attendees} title={guests.map(guest => guest.display_name || guest.email).filter(Boolean).join(", ") || undefined}>
        <span className={styles.faces} aria-hidden="true">{guests.slice(0, 3).map((guest, index) => <span className={styles.face} key={index}>{(guest.display_name || guest.email || "?").slice(0, 1).toUpperCase()}</span>)}</span>
        <span>{guestCount} {guestCount === 1 ? "attendee" : "attendees"}</span>
      </div> : null}

      {canChange && mode === "view" ? <div className={styles.pair}>
        <button type="button" className={`${styles.btn} ${styles.btnSlate}`} disabled={disabled} aria-label={`Move ${event.title}`} onClick={() => setMode("move")}>Move</button>
        <button type="button" className={`${styles.btn} ${styles.btnRose}`} disabled={disabled} aria-label={`Cancel ${event.title}`} onClick={() => setMode("cancel")}>Cancel</button>
      </div> : null}

      {canChange && mode === "move" ? <form className={styles.form} aria-label="Move meeting" onSubmit={submit => {
        submit.preventDefault();
        const trigger = (submit.nativeEvent as SubmitEvent).submitter;
        if (proposed.slot && trigger instanceof HTMLButtonElement) onReviewMove?.(proposed.slot, trigger);
      }}>
        <div className={styles.formRow}>
          <label className={styles.field} htmlFor={`${ids}-date`}>Date<input id={`${ids}-date`} type="date" value={date} min={calendarDate(now, zone)} onChange={change => setDate(change.target.value)} /></label>
          <label className={styles.field} htmlFor={`${ids}-time`}>Start<input id={`${ids}-time`} type="time" step={300} value={time} onChange={change => setTime(change.target.value)} /></label>
        </div>
        {verdict ? <p className={styles.verdict} data-tone={verdict.tone} role="status">
          {verdict.tone === "clear" ? <CheckCircle2 aria-hidden size={14} strokeWidth={1.75} /> : verdict.tone === "clash" || verdict.tone === "error" ? <AlertTriangle aria-hidden size={14} strokeWidth={1.75} /> : null}
          <span>{verdict.text}</span>
        </p> : null}
        <div className={styles.formActions}>
          <button type="button" className={`${styles.btn} ${styles.btnSlate}`} onClick={() => setMode("view")}>Back</button>
          <button type="submit" className={`${styles.btn} ${styles.btnBlue}`} aria-haspopup="dialog"
            disabled={disabled || !proposed.slot || past || unchanged || checking || clashes.length > 0}>Move meeting</button>
        </div>
      </form> : null}

      {canChange && mode === "cancel" ? <form className={styles.form} aria-label="Cancel meeting" onSubmit={submit => {
        submit.preventDefault();
        const trigger = (submit.nativeEvent as SubmitEvent).submitter;
        if (reasonOk && trigger instanceof HTMLButtonElement) onReviewCancel?.(reason.trim(), trigger);
      }}>
        <label className={styles.field} htmlFor={`${ids}-reason`}>Reason for cancelling
          <input id={`${ids}-reason`} type="text" value={reason} maxLength={240} required autoFocus placeholder="One line, shown in Insights" onChange={change => setReason(change.target.value)} />
        </label>
        <div className={styles.formActions}>
          <button type="button" className={`${styles.btn} ${styles.btnSlate}`} onClick={() => setMode("view")}>Keep meeting</button>
          <button type="submit" className={`${styles.btn} ${styles.btnRose}`} aria-haspopup="dialog" disabled={disabled || !reasonOk}>Cancel meeting</button>
        </div>
      </form> : null}
    </div>

    {children ? <div className={styles.extra}>{children}</div> : null}
  </Root>;
}
