"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import { calendarHusshPerson, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { useCalendarSplit } from "@/lib/calendar/use-calendar-split";
import { availabilityFor } from "@/lib/calendar/calendar-invitation-availability";
import { overlaps, type InvitationDayView } from "@/lib/calendar/calendar-invitation-day";
import {
  civilDate, compactRange, dayLabel, friendlyName, intervalOf,
  type InvitationOpening,
} from "@/lib/calendar/calendar-invitation-model";
import { clockLabel, dayBounds, eventInterval, isBusyMeeting, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import type { CalendarEventSummary, CalendarInvitation } from "@/lib/services/google-calendar-service";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./calendar-offer-time-dialogs.module.css";

const MINUTE = 60_000;

function tzShort(instant: number, zone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" })
    .formatToParts(new Date(instant))
    .find(part => part.type === "timeZoneName")?.value ?? "";
}

function upperRange(interval: ScheduleInterval, zone: string): string {
  return compactRange(interval, zone).replace(/\b(am|pm)\b/gi, match => match.toUpperCase());
}

function shortDayStamp(instant: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, weekday: "short", day: "numeric", month: "short",
  }).formatToParts(new Date(instant));
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}`;
}

function compactDayOnly(instant: number, zone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, day: "numeric", month: "short",
  }).format(new Date(instant));
}

function ownerBusyTitle(slot: ScheduleInterval, ownerEvents: readonly CalendarEventSummary[]): string | null {
  for (const event of ownerEvents) {
    if (!isBusyMeeting(event)) continue;
    const span = eventInterval(event);
    if (span && overlaps(slot, [span]) && event.title?.trim()) {
      return event.title.trim();
    }
  }
  return null;
}

function DialogFrame({
  open,
  title,
  wideGrid = false,
  busy = false,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  wideGrid?: boolean;
  busy?: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const wide = useCalendarSplit();
  const contentClass = `${presentationStyles.portal} ${connectTypography.surface} ${styles.dialog}${wideGrid ? ` ${styles.dialogGrid}` : ""}`;
  if (wide) {
    return (
      <Dialog modal open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
        <DialogContent
          showCloseButton={false}
          className={contentClass}
          data-one-type-scale="16-14-12"
          data-connect-type-scale="page"
          onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
          onInteractOutside={event => { if (busy) event.preventDefault(); }}
        >
          <DialogDescription className="sr-only">{title}</DialogDescription>
          {children}
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Sheet modal open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        className={contentClass}
        data-one-type-scale="16-14-12"
        data-connect-type-scale="page"
        onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
        onInteractOutside={event => { if (busy) event.preventDefault(); }}
      >
        <DialogDescription className="sr-only">{title}</DialogDescription>
        {children}
      </SheetContent>
    </Sheet>
  );
}

/**
 * Centered Dialog #1 (`Offer another time`, Screenshot 10) and Dialog #2 (`Change time` interactive
 * multi-attendee availability grid, Screenshot 11).
 * Keeps Unknown strictly as Unknown (never Free), shows owner's real event titles ONLY on the owner's
 * own column and privacy-safe `Busy` on other guests, and hands off cleanly to `Review draft`.
 */
export function CalendarOfferTimeFlow({
  event,
  initialOpening,
  initialMode = "offer",
  initialDayView = null,
  ownerEvents = [],
  zone,
  now,
  busy,
  notice,
  loadDayView,
  onReviewDraft,
  onClose,
  people,
  userId,
}: {
  event: CalendarInvitation;
  initialOpening: InvitationOpening;
  initialMode?: "offer" | "change";
  initialDayView?: InvitationDayView | null;
  ownerEvents?: readonly CalendarEventSummary[];
  zone: string;
  now: number;
  busy: boolean;
  notice?: string | null;
  loadDayView: (date: string) => Promise<InvitationDayView>;
  onReviewDraft: (opening: InvitationOpening) => void;
  onClose: () => void;
  people?: CalendarHusshPeople;
  userId?: string;
}) {
  const original = useMemo(() => intervalOf(event.start, event.end), [event.start, event.end]);
  const durationMinutes = useMemo(() => {
    if (original) return Math.max(15, Math.round((original.end - original.start) / MINUTE));
    const initStart = Date.parse(initialOpening.start_at);
    const initEnd = Date.parse(initialOpening.end_at);
    return Number.isFinite(initStart) && Number.isFinite(initEnd) && initEnd > initStart
      ? Math.max(15, Math.round((initEnd - initStart) / MINUTE))
      : 30;
  }, [original, initialOpening]);

  const [step, setStep] = useState<"offer" | "change">(initialMode);
  const [selectedSlot, setSelectedSlot] = useState<ScheduleInterval>(() => ({
    start: Date.parse(initialOpening.start_at),
    end: Date.parse(initialOpening.end_at),
  }));

  const activeDate = useMemo(() => civilDate(selectedSlot.start, zone), [selectedSlot.start, zone]);
  const [dayViewState, setDayViewState] = useState<{ date: string; value: InvitationDayView | null; loading: boolean; failed: boolean }>(() =>
    initialDayView && initialDayView.date === activeDate
      ? { date: activeDate, value: initialDayView, loading: false, failed: false }
      : { date: activeDate, value: null, loading: true, failed: false }
  );

  useEffect(() => {
    if (initialDayView && initialDayView.date === activeDate) {
      setDayViewState({ date: activeDate, value: initialDayView, loading: false, failed: false });
      return;
    }
    let cancelled = false;
    setDayViewState(prev => prev.date === activeDate && prev.value ? prev : { date: activeDate, value: null, loading: true, failed: false });
    void loadDayView(activeDate)
      .then(value => { if (!cancelled) setDayViewState({ date: activeDate, value, loading: false, failed: false }); })
      .catch(() => { if (!cancelled) setDayViewState({ date: activeDate, value: null, loading: false, failed: true }); });
    return () => { cancelled = true; };
  }, [activeDate, initialDayView, loadDayView]);

  const dayView = dayViewState.date === activeDate ? dayViewState.value : null;

  // Build participant rows directly from real dayView (or fallback from invite attendees with Unknown status — never Free!).
  // The day read names each person by the invitation's own label, so a photo is shown
  // only when that label (or key) belongs to exactly one address.
  const photoFor = (key: string, name: string): string | null => {
    if (!people) return null;
    if (key === "you") return [...people.values()].find(person => person.userId === userId)?.photoUrl ?? null;
    if (key.includes("@")) return calendarHusshPerson(people, key)?.photoUrl ?? null;
    const invited = [
      { email: event.organizer?.email, label: event.organizer?.displayName },
      ...(event.attendees ?? []).map(person => ({ email: person.email, label: person.display_name })),
    ];
    const emails = new Set(invited.flatMap(({ email, label }) =>
      email && (label?.trim() || email).toLowerCase() === name.toLowerCase() ? [email.toLowerCase()] : []));
    return emails.size === 1 ? calendarHusshPerson(people, [...emails][0])?.photoUrl ?? null : null;
  };
  const participants = useMemo(() => {
    if (dayView) {
      return availabilityFor(dayView, selectedSlot).rows.map(row => ({
        key: row.key,
        name: row.label,
        state: row.state,
      }));
    }
    const fallback: { key: string; name: string; state: "free" | "busy" | "unknown" }[] = [
      { key: "you", name: "You", state: "unknown" },
    ];
    if (event.organizer?.email || event.organizer?.displayName) {
      fallback.push({
        key: event.organizer.email?.toLowerCase() || "organizer",
        name: friendlyName(event.organizer.email, event.organizer.displayName, true) || "Organizer",
        state: "unknown",
      });
    }
    for (const att of event.attendees ?? []) {
      if (att.self) continue;
      const k = att.email?.toLowerCase() || att.display_name || String(fallback.length);
      if (fallback.some(p => p.key === k)) continue;
      fallback.push({
        key: k,
        name: friendlyName(att.email, att.display_name, true) || "Guest",
        state: "unknown",
      });
    }
    return fallback;
  }, [dayView, selectedSlot, event.organizer, event.attendees]);

  // Interactive multi-attendee grid columns & 30-min slots centered around the selected time.
  const bounds = useMemo(() => dayBounds(activeDate, zone), [activeDate, zone]);
  const stepMinutes = durationMinutes <= 15 ? 15 : 30;
  const gridSlots = useMemo(() => {
    const step = stepMinutes * MINUTE;
    const list: ScheduleInterval[] = [];
    // Preserve off-hour openings (for example 10:15) on every step.
    const startOfWindow = selectedSlot.start - Math.min(4, Math.floor((selectedSlot.start - bounds.start) / step)) * step;
    for (let i = 0; i < 10; i++) {
      const start = startOfWindow + i * step;
      const end = start + durationMinutes * MINUTE;
      if (end <= bounds.end) list.push({ start, end });
    }
    return list;
  }, [bounds, selectedSlot.start, stepMinutes, durationMinutes]);

  const gridColumns = useMemo(() => {
    if (dayView) {
      return [
        {
          key: "you",
          name: "You",
          isOwner: true,
          known: dayView.you.complete,
          busy: dayView.you.busy,
        },
        ...dayView.people.map(person => ({
          key: person.key,
          name: person.label.split(/\s+/)[0] || person.label,
          isOwner: false,
          known: person.state === "known",
          busy: person.busy,
        })),
      ];
    }
    return participants.map((p, idx) => ({
      key: p.key,
      name: idx === 0 ? "You" : (p.name.split(/\s+/)[0] || p.name),
      isOwner: idx === 0,
      known: false,
      busy: [] as ScheduleInterval[],
    }));
  }, [dayView, participants]);

  const stepSlot = (delta: -1 | 1) => {
    const nextStart = selectedSlot.start + delta * stepMinutes * MINUTE;
    const nextEnd = nextStart + durationMinutes * MINUTE;
    if (nextStart >= Math.max(bounds.start, now) && nextEnd <= bounds.end) {
      setSelectedSlot({ start: nextStart, end: nextEnd });
    }
  };

  const canStepPrev = selectedSlot.start - stepMinutes * MINUTE >= Math.max(bounds.start, now);
  const canStepNext = selectedSlot.end + stepMinutes * MINUTE <= bounds.end;
  const tz = tzShort(selectedSlot.start, zone);
  const originalTz = original ? tzShort(original.start, zone) : "";
  const originalLine = original ? `${shortDayStamp(original.start, zone)} · ${upperRange(original, zone)}${originalTz ? ` ${originalTz}` : ""}` : "";
  const chosenRangeText = `${upperRange(selectedSlot, zone)}${tz ? ` ${tz}` : ""}`;
  const chosenShortRange = upperRange(selectedSlot, zone);

  const ownerBusy = Boolean(dayView && overlaps(selectedSlot, dayView.you.busy));
  const cannotReview = busy || ownerBusy || selectedSlot.start <= now;
  const handleReviewDraft = () => {
    if (cannotReview) return;
    const unchanged =
      selectedSlot.start === Date.parse(initialOpening.start_at) &&
      selectedSlot.end === Date.parse(initialOpening.end_at);
    onReviewDraft(
      unchanged
        ? initialOpening
        : {
            start_at: new Date(selectedSlot.start).toISOString(),
            end_at: new Date(selectedSlot.end).toISOString(),
          },
    );
  };

  if (step === "offer") {
    return (
      <DialogFrame open title="Offer another time" busy={busy} onClose={onClose}>
        <div className={styles.sheetHandle} aria-hidden="true" />
        <header className={styles.header}>
          <DialogTitle className={styles.title}>Offer another time</DialogTitle>
          <button type="button" className={styles.closeBtn} aria-label="Close offer another time" disabled={busy} onClick={onClose}>
            <X aria-hidden size={18} strokeWidth={2} />
          </button>
        </header>

        <div className={styles.eventMeta}>
          <p className={styles.eventTitle}>{event.title}</p>
          {originalLine ? <p className={styles.eventOriginal}>{originalLine}</p> : null}
        </div>

        <div className={styles.newTimeCard} data-offer-new-time>
          <span className={styles.newTimeLabel}>New time</span>
          <span className={styles.newTimeValue}>{chosenRangeText}</span>
        </div>

        {dayViewState.loading ? (
          <p className={styles.loadingText} role="status">Checking everyone&apos;s availability…</p>
        ) : null}

        <ul className={styles.peopleList} aria-label="Participant availability">
          {participants.map(person => (
            <li key={person.key} className={styles.personRow}>
              <span className={styles.personLeft}>
                <CalendarPersonAvatar className={styles.personAvatar} size="md" source="hussh" name={person.name} photoUrl={photoFor(person.key, person.name)} />
                <span className={styles.personName}>{person.name}</span>
              </span>
              <span className={styles.statusBadge} data-state={person.state}>
                {person.state === "free" ? "Free" : person.state === "busy" ? "Busy" : "Unknown"}
              </span>
            </li>
          ))}
        </ul>

        {notice ? <p className={styles.noticeText} role="alert">{notice}</p> : null}

        <div className={styles.actionsPair}>
          <button type="button" className={styles.btnSoft} disabled={busy} onClick={() => setStep("change")}>
            Change time
          </button>
          <button type="button" className={styles.btnPrimary} disabled={cannotReview} onClick={handleReviewDraft}>
            {busy ? "Preparing…" : "Review draft"}
          </button>
        </div>
      </DialogFrame>
    );
  }

  // Centered Dialog #2: `Change time` Interactive Multi-Attendee Availability Grid (Screenshot 11)
  const colTemplate = `70px repeat(${gridColumns.length}, minmax(68px, 1fr))`;
  const innerCols = `repeat(${gridColumns.length}, minmax(68px, 1fr))`;

  return (
    <DialogFrame open title="Change time" wideGrid busy={busy} onClose={onClose}>
      <div className={styles.sheetHandle} aria-hidden="true" />
      <header className={styles.header}>
        <DialogTitle className={styles.title}>Change time</DialogTitle>
        <button type="button" className={styles.closeBtn} aria-label="Close change time" disabled={busy} onClick={onClose}>
          <X aria-hidden size={18} strokeWidth={2} />
        </button>
      </header>

      <div className={styles.subHeader}>
        <span className={styles.subHeaderTitle}>{event.title}</span>
        <span className={styles.subHeaderMeta}>{compactDayOnly(selectedSlot.start, zone)} · {durationMinutes} min</span>
      </div>

      <div className={styles.gridWrap} data-change-time-grid>
        <div style={{ minWidth: 70 + gridColumns.length * 68 }}>
        <div className={styles.gridHead} style={{ gridTemplateColumns: colTemplate }}>
          <span className={styles.tzCell}>{tz || "Local"}</span>
          {gridColumns.map(col => {
            const state = participants.find(person => person.key === col.key)?.state ?? "unknown";
            return (
              <div key={col.key} className={styles.colHead}>
                <CalendarPersonAvatar className={styles.colAvatar} size="sm" source="hussh" name={col.name} photoUrl={photoFor(col.key, col.name)} />
                <span className={styles.colName}>{col.name}</span>
                <span className={styles.colStatus} data-state={state}>
                  {state === "free" ? "Free" : state === "busy" ? "Busy" : "Unknown"}
                </span>
              </div>
            );
          })}
        </div>

        <div className={styles.gridBody} role="listbox" aria-label="Choose a new time slot">
          {gridSlots.map(slot => {
            const isSelected = slot.start === selectedSlot.start;
            const slotLabel = clockLabel(slot.start, zone).replace(/\b(am|pm)\b/gi, m => m.toUpperCase());
            const isHour = slotLabel.includes(":00") || isSelected || (stepMinutes === 30 && slotLabel.includes(":15"));
            const axisText = isHour ? slotLabel.replace(/:00\s/, " ") : "";
            return (
              <button
                key={slot.start}
                type="button"
                role="option"
                aria-selected={isSelected}
                aria-label={`${dayLabel(slot.start, zone)}, ${upperRange(slot, zone)}`}
                className={styles.slotRow}
                style={{ gridTemplateColumns: `70px minmax(0, 1fr)` }}
                disabled={busy || slot.start <= now || Boolean(dayView && overlaps(slot, dayView.you.busy))}
                onClick={() => setSelectedSlot(slot)}
              >
                <span className={styles.axisCell} data-active={isSelected || undefined}>
                  {axisText}
                </span>
                <span
                  className={styles.slotCells}
                  style={{ gridTemplateColumns: innerCols }}
                  data-selected={isSelected || undefined}
                >
                  {gridColumns.map(col => {
                    const isColBusy = col.known && overlaps(slot, col.busy);
                    const blockTitle = isColBusy
                      ? (col.isOwner ? (ownerBusyTitle(slot, ownerEvents) || "Busy") : "Busy")
                      : null;
                    return (
                      <span key={col.key} className={styles.cell}>
                        {blockTitle ? <span className={styles.busyBlock}>{blockTitle}</span> : null}
                      </span>
                    );
                  })}
                </span>
              </button>
            );
          })}
        </div>
        </div>
      </div>

      {/* Slot stepper `< 2:00–2:30 PM >` */}
      <div className={styles.stepper}>
        <button
          type="button"
          className={styles.stepBtn}
          aria-label="Previous time slot"
          disabled={busy || !canStepPrev}
          onClick={() => stepSlot(-1)}
        >
          <ChevronLeft aria-hidden size={18} strokeWidth={2} />
        </button>
        <span className={styles.stepLabel} data-change-time-label>{chosenShortRange}</span>
        <button
          type="button"
          className={styles.stepBtn}
          aria-label="Next time slot"
          disabled={busy || !canStepNext}
          onClick={() => stepSlot(1)}
        >
          <ChevronRight aria-hidden size={18} strokeWidth={2} />
        </button>
      </div>

      {notice ? <p className={styles.noticeText} role="alert">{notice}</p> : null}

      <div className={styles.centerCta}>
        <button type="button" className={styles.btnPrimary} disabled={cannotReview} onClick={handleReviewDraft}>
          {busy ? "Preparing…" : "Review draft"}
        </button>
      </div>
    </DialogFrame>
  );
}
