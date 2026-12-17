"use client";

import { useMemo } from "react";
import { CalendarMeetingIcon, calendarResponse, meetingProvider } from "./calendar-schedule-presentation";
import { declineLabel } from "@/lib/calendar/calendar-decline-label";
import { meetingPhase, occurrenceKey, overlappingEvents, rangeLabel, type MeetingPhase } from "@/lib/calendar/calendar-schedule-model";
import { ACCOUNT_DOTS, accountSlot, hourLabel, type TimelineBlock, type TimelineLayout, type TimelineVariant } from "@/lib/calendar/calendar-timeline-model";
import type { CalendarBoardAccount, CalendarEventSummary } from "@/lib/services/google-calendar-service";
import styles from "./calendar-day-timeline.module.css";

/** A block tall enough to hold a second line (the time range) without crowding the title. */
const TALL_BLOCK_MINUTES = 30;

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
  const response = calendarResponse(event, email) ?? (event as { self_response?: string }).self_response;
  const clashes = overlappingEvents(event, events);
  const sourceIncluded = account?.calendar_options?.find(calendar => calendar.id === (event.source_calendar_id || event.calendar_id))?.availability_default_included !== false;
  const timing = phase === "live" ? "Live now" : phase === "soon" ? `In ${Math.max(1, Math.ceil((interval.start - now) / 60_000))} min` : occurrenceKey(event) === nextKey ? "Up next" : "";
  const clashText = clashes.length > 1 ? `${clashes.length} overlaps` : clashes.length === 1 ? `Overlaps ${clashes[0]!.title}${clashes[0]!.account_email ? ` · ${clashes[0]!.account_email}` : ""}` : "";
  const status = event.status === "cancelled" ? "Cancelled" : declineLabel(event, email, response) ?? (event.transparency === "transparent" ? "Shown as free time"
    : !sourceIncluded ? "This calendar is not used for your free time" : response === "tentative" ? "You said maybe" : "");
  const venue = meetingProvider(event) || event.location || event.calendar_name || "Calendar";
  const label = [event.title, phase === "ended" ? "Ended" : timing, rangeLabel(interval.start, interval.end, zone), venue, clashText, status, multiAccount ? event.account_email : ""].filter(Boolean).join(", ");
  return { label, status };
}

function Block({ block, startHour, hours, events, accounts, accountIds, now, zone, nextKey, multiAccount, selected, onOpen }: {
  block: TimelineBlock; startHour: number; hours: number; events: CalendarEventSummary[]; accounts: CalendarBoardAccount[]; accountIds: string[]; now: number; zone: string;
  nextKey: string | null; multiAccount: boolean; selected: boolean;
  onOpen: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
}) {
  const { event } = block;
  const phase = meetingPhase(event, now);
  const account = accounts.find(item => item.account_id === event.account_id);
  const email = account?.google_email || event.account_email || "";
  const response = calendarResponse(event, email) ?? (event as { self_response?: string }).self_response;
  const dimmed = Boolean(event.decline_view) || response === "declined" || event.status === "cancelled";
  const variant: TimelineVariant = selected || phase === "live" ? "solid" : block.variant;
  const provider = meetingProvider(event);
  const range = rangeLabel(Date.parse(event.start!.dateTime!), Date.parse(event.end!.dateTime!), zone);
  const width = 100 / block.lanes;
  const { label, status } = blockFacts({ event, events, account, now, zone, nextKey, multiAccount, phase });
  return <li className={styles.item} data-event={occurrenceKey(event)} data-phase={phase} data-variant={variant} data-selected={selected || undefined}
    data-ended={phase === "ended" || undefined} data-declined={dimmed || undefined}
    style={{
      top: `${(block.startMinute - startHour * 60) / (hours * 60) * 100}%`, height: `${block.minutes / (hours * 60) * 100}%`,
      left: `calc(${block.lane * width}% + var(--tl-gutter))`, width: `calc(${width}% - var(--tl-gutter) - 2px)`,
      "--dot": ACCOUNT_DOTS[accountSlot(accountIds, event.account_id)],
    } as React.CSSProperties}>
    <button type="button" className={styles.block} aria-haspopup="dialog" aria-pressed={selected} title={[multiAccount ? event.account_email : "", block.minutes < TALL_BLOCK_MINUTES ? status : ""].filter(Boolean).join(" · ") || undefined}
      aria-label={label} onClick={click => onOpen(event, click.currentTarget)}>
      <strong className={styles.title}>{event.title}</strong>
      {block.minutes >= TALL_BLOCK_MINUTES ? <span className={styles.meta}>{provider ? <CalendarMeetingIcon provider={provider} /> : null}<span>{range}</span>{status ? <span className={styles.status}>{status}</span> : null}</span> : null}
    </button>
    <i className={styles.dot} aria-hidden="true" />
  </li>;
}

/**
 * The day as an hourly timeline: the red current-time line sits behind the meeting blocks, which carry
 * the meeting's tint and an identity dot for the account that owns it.
 */
export function CalendarDayTimeline({ layout, accounts, accountIds, now, zone, nextKey, multiAccount, selectedKey, onOpen, emptyText }: {
  layout: TimelineLayout; accounts: CalendarBoardAccount[]; accountIds: string[]; now: number; zone: string; nextKey: string | null;
  multiAccount: boolean; selectedKey: string | null; emptyText: string;
  onOpen: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
}) {
  const { startHour, endHour, blocks } = layout;
  const hours = endHour - startHour;
  const events = useMemo(() => blocks.map(block => block.event), [blocks]);
  return <section className={styles.card} aria-label="Day timeline" data-calendar-timeline>
    <div className={styles.plot} style={{ height: layout.height }}>
      <div className={styles.axis} aria-hidden="true">
        {Array.from({ length: hours + 1 }, (_, index) => <span key={index} className={styles.hour} style={{ top: `${index / hours * 100}%` }}>{hourLabel(startHour + index)}</span>)}
      </div>
      <div className={styles.field}>
        {Array.from({ length: hours + 1 }, (_, index) => <i key={index} className={styles.rule} style={{ top: `${index / hours * 100}%` }} />)}
        {layout.nowOffset !== null ? <div className={styles.now} style={{ top: `${layout.nowOffset}%` }} data-now-line aria-hidden="true"><i /></div> : null}
        <ol className={styles.blocks} aria-label="Meetings">
          {blocks.map(block => <Block key={block.key} block={block} startHour={startHour} hours={hours} events={events} accounts={accounts} accountIds={accountIds} now={now} zone={zone}
            nextKey={nextKey} multiAccount={multiAccount} selected={selectedKey === block.key} onOpen={onOpen} />)}
        </ol>
        {!blocks.length ? <p className={styles.empty}>{emptyText}</p> : null}
      </div>
    </div>
  </section>;
}
