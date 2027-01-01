"use client";

import { useLayoutEffect, useMemo, useRef } from "react";
import { calendarResponse, meetingProvider } from "./calendar-schedule-presentation";
import { SwipeKeepRemoveRow } from "@/components/app-ui/swipe-keep-remove-row";
import type { RemovalsOf } from "./calendar-overlap-cards";
import { declineLabel } from "@/lib/calendar/calendar-decline-label";
import { tellApart } from "@/lib/calendar/calendar-removal";
import { meetingPhase, occurrenceKey, overlappingEvents, rangeLabel, type MeetingPhase } from "@/lib/calendar/calendar-schedule-model";
import { hourLabel, timelineFocusMinute, timelineScrollTop, type TimelineBlock, type TimelineLayout, type TimelineVariant } from "@/lib/calendar/calendar-timeline-model";
import type { CalendarBoardAccount, CalendarEventSummary } from "@/lib/services/google-calendar-service";
import styles from "./calendar-day-timeline.module.css";

/**
 * What a block says: the label a screen reader hears and the short status a sighted owner reads on it
 * (who declined, a free-time marker). Both come from the same facts, so they can never disagree.
 */
function blockFacts({ event, events, account, now, zone, nextKey, multiAccount, phase }: {
  event: CalendarEventSummary; events: CalendarEventSummary[]; account: CalendarBoardAccount | undefined; now: number; zone: string;
  nextKey: string | null; multiAccount: boolean; phase: MeetingPhase;
}): { label: string; status: string } {
  const interval = { start: Date.parse(event.start!.dateTime!), end: Date.parse(event.end!.dateTime!) };
  const email = account?.google_email || event.account_email || "";
  const response = calendarResponse(event, email);
  const clashes = overlappingEvents(event, events);
  const sourceIncluded = account?.calendar_options?.find(calendar => calendar.id === (event.source_calendar_id || event.calendar_id))?.availability_default_included !== false;
  const timing = phase === "live" ? "Live now" : phase === "soon" ? `In ${Math.max(1, Math.ceil((interval.start - now) / 60_000))} min` : occurrenceKey(event) === nextKey ? "Up next" : "";
  const clashText = clashes.length > 1 ? `${clashes.length} overlaps` : clashes.length === 1 ? `Overlaps ${clashes[0]!.title}${clashes[0]!.account_email ? ` · ${clashes[0]!.account_email}` : ""}` : "";
  const status = event.status === "cancelled" ? "Cancelled" : declineLabel(event, email, response) ?? (event.transparency === "transparent" ? "Shown as free time"
    : !sourceIncluded ? "This calendar is not used for your free time" : response === "tentative" ? "You said maybe" : "");
  const venue = meetingProvider(event) || event.location || event.calendar_name || "Calendar";
  const title = event.title?.trim() || "Untitled meeting";
  const label = [title, phase === "ended" ? "Ended" : timing, rangeLabel(interval.start, interval.end, zone), venue, clashText, status, multiAccount ? event.account_email : ""].filter(Boolean).join(", ");
  return { label, status };
}

function Block({ block, startHour, hours, events, accounts, now, zone, nextKey, multiAccount, selected, onOpen, onRemove, onAskRemove, removalsOf }: {
  block: TimelineBlock; startHour: number; hours: number; events: CalendarEventSummary[]; accounts: CalendarBoardAccount[]; now: number; zone: string;
  nextKey: string | null; multiAccount: boolean; selected: boolean;
  onOpen: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
  onRemove?: (event: CalendarEventSummary) => Promise<void>;
  /** The question is opening: hold what it is about, so the answer covers only that. */
  onAskRemove?: (event: CalendarEventSummary) => void;
  /** What removing it would change. Empty when it can't be removed. */
  removalsOf?: RemovalsOf;
}) {
  const { event } = block;
  const phase = meetingPhase(event, now);
  const account = accounts.find(item => item.account_id === event.account_id);
  const email = account?.google_email || event.account_email || "";
  const response = calendarResponse(event, email);
  const dimmed = Boolean(event.decline_view) || response === "declined" || event.status === "cancelled";
  const variant: TimelineVariant = selected || phase === "live" ? "solid" : block.variant;
  const range = rangeLabel(Date.parse(event.start!.dateTime!), Date.parse(event.end!.dateTime!), zone);
  const width = 100 / block.lanes;
  const { label, status } = blockFacts({ event, events, account, now, zone, nextKey, multiAccount, phase });
  const rowProps = {
    "data-stack": block.lanes > 1 && block.minutes >= 55 || undefined, "data-event": occurrenceKey(event), "data-phase": phase, "data-variant": variant,
    "data-selected": selected || undefined, "data-ended": phase === "ended" || undefined, "data-declined": dimmed || undefined,
    style: {
      top: `${(block.startMinute - startHour * 60) / (hours * 60) * 100}%`, height: `${block.minutes / (hours * 60) * 100}%`,
      left: `calc(${block.lane * width}% + var(--tl-gutter))`, width: `calc(${width}% - var(--tl-gutter) - 2px)`,
    } as React.CSSProperties,
  };
  const name = event.title?.trim() || "Untitled meeting";
  const tooltip = [multiAccount ? event.account_email : "", status].filter(Boolean).join(" · ") || undefined;
  const content = <>
    <strong className={styles.title}>{name}</strong>
    <span className={styles.meta}><span className={styles.range}>{range}</span>{status ? <span className={styles.status}>{status}</span> : null}</span>
  </>;
  // Swipe or hold, as in Feed: one way removes (after asking), the other keeps the meeting as it is.
  const removals = onRemove && removalsOf ? removalsOf(event) : [];
  if (onRemove && removals.length) {
    const own = removals[0]!.action === "cancel";
    // The account it changes, always, and what tells it from another meeting of the same name.
    const emails = removals.map(removal => removal.accountEmail).filter(Boolean);
    const apart = tellApart(event, events, zone).filter(fact => fact !== range).map(fact => `, ${fact}`).join("");
    const accounts = `${apart}${emails.length ? `, on ${emails.join(" and ")}` : ""}`;
    return <SwipeKeepRemoveRow className={styles.item} surfaceClassName={styles.block} rowProps={rowProps} label={label}
      surfaceProps={{ title: tooltip, "aria-haspopup": "dialog", "aria-pressed": selected }} onOpen={trigger => onOpen(event, trigger)}
      confirmOnSwipe
      confirmTitle={own ? "Cancel this meeting?" : "Decline this meeting?"} confirmDetail={`${name}, ${range}${accounts}`} confirmAction={own ? "Cancel meeting" : "Decline"}
      onAskRemove={() => onAskRemove?.(event)} onRemove={() => onRemove(event)} onKeep={() => {}}>{content}</SwipeKeepRemoveRow>;
  }
  return <li className={styles.item} {...rowProps}>
    <button type="button" className={styles.block} aria-haspopup="dialog" aria-pressed={selected} title={tooltip}
      aria-label={label} onClick={click => onOpen(event, click.currentTarget)}>{content}</button>
  </li>;
}

/**
 * The day as an hourly timeline inside a fixed-height card. The card scrolls inside itself, so the page
 * never grows to midnight, and it opens on the first meeting still ahead (or the clock, or 8 AM) so a late
 * meeting is in view without hunting. The red current-time line sits behind the meeting blocks, which carry
 * the meeting's tint. The tooltip and accessible name identify its account.
 */
/**
 * The day timeline while its meetings load: the same card, at the same height and radius, with the hour
 * rules drawn, so the settled timeline replaces it in place instead of growing out of a different shape.
 */
export function CalendarDayTimelineSkeleton() {
  return <div className={styles.card} data-calendar-timeline-skeleton aria-hidden="true">
    <div className={styles.scroller}>
      <div className={styles.loadingPlot}>
        {Array.from({ length: 5 }, (_, index) => <i key={index} className={styles.loadingRule} style={{ top: `${index * 25}%` }} />)}
        <span className={styles.loadingBlock} style={{ top: "12%", height: "16%" }} />
        <span className={styles.loadingBlock} style={{ top: "48%", height: "22%" }} />
      </div>
    </div>
  </div>;
}

export function CalendarDayTimeline({ layout, accounts, now, zone, date, today, nextKey, multiAccount, selectedKey, onOpen, onRemove, onAskRemove, removalsOf, emptyText }: {
  layout: TimelineLayout; accounts: CalendarBoardAccount[]; now: number; zone: string; date: string; today: string; nextKey: string | null;
  multiAccount: boolean; selectedKey: string | null; emptyText: string;
  onOpen: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
  onRemove?: (event: CalendarEventSummary) => Promise<void>;
  /** The question is opening: hold what it is about, so the answer covers only that. */
  onAskRemove?: (event: CalendarEventSummary) => void;
  /** What removing it would change. Empty when it can't be removed. */
  removalsOf?: RemovalsOf;
}) {
  const { startHour, endHour, blocks } = layout;
  const hours = endHour - startHour;
  const events = useMemo(() => blocks.map(block => block.event), [blocks]);
  const scroller = useRef<HTMLElement>(null);
  const opened = useRef("");
  // Scroll once per day, account selection, and when its meetings first arrive. A clock tick or a pick never moves the card under the owner's hand.
  const firstMinute = blocks.length ? Math.min(...blocks.map(block => block.startMinute)) : "none";
  const scopeSig = accounts.map(account => account.account_id).join(",");
  const focusKey = `${date}|${zone}|${scopeSig}|${blocks.length}|${firstMinute}`;
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || opened.current === focusKey) return;
    opened.current = focusKey;
    const top = timelineScrollTop(layout, timelineFocusMinute(layout, { date, today, now, zone }));
    node.scrollTop = top;
  }, [focusKey, layout, date, today, now, zone]);
  return <div className={styles.card} data-calendar-timeline>
    {/* The frame is fixed and rounded; the section inside scrolls. A keyboard reaches it with Tab and moves it with the arrow keys. */}
    <section ref={scroller} className={styles.scroller} aria-label="Day timeline" tabIndex={0} data-calendar-timeline-scroll>
      <div className={styles.plot} style={{ height: layout.height }}>
        <div className={styles.axis} aria-hidden="true">
          {Array.from({ length: hours + 1 }, (_, index) => <span key={index} className={styles.hour} style={{ top: `${index / hours * 100}%` }}>{hourLabel(startHour + index)}</span>)}
        </div>
        <div className={styles.field}>
          {Array.from({ length: hours + 1 }, (_, index) => <i key={index} className={styles.rule} style={{ top: `${index / hours * 100}%` }} />)}
          {layout.nowOffset !== null ? <div className={styles.now} style={{ top: `${layout.nowOffset}%` }} data-now-line aria-hidden="true"><i /></div> : null}
          <ol className={styles.blocks} aria-label="Meetings">
            {blocks.map(block => <Block key={block.key} block={block} startHour={startHour} hours={hours} events={events} accounts={accounts} now={now} zone={zone}
              nextKey={nextKey} multiAccount={multiAccount} selected={selectedKey === block.key} onOpen={onOpen} onRemove={onRemove} onAskRemove={onAskRemove} removalsOf={removalsOf} />)}
          </ol>
        </div>
      </div>
    </section>
    {!blocks.length ? <p className={styles.empty}>{emptyText}</p> : null}
  </div>;
}
