"use client";

import { useState } from "react";
import { AlertTriangle } from "@/components/icons";
import { eventInterval, isBusyMeeting, occurrenceKey, rangeLabel, sortByStart } from "@/lib/calendar/calendar-schedule-model";
import { ownsMeeting } from "@/lib/calendar/calendar-meeting-reply";
import type { CalendarEventSummary } from "@/lib/services/google-calendar-service";
import styles from "./calendar-overlap-cards.module.css";

/** Meetings that run into each other, one group per clash. Declined and free-time entries never clash. */
export function overlapClusters(events: readonly CalendarEventSummary[]): CalendarEventSummary[][] {
  const busy = sortByStart(events.filter(event => isBusyMeeting(event, event.account_email ?? undefined) && eventInterval(event)));
  const groups: CalendarEventSummary[][] = [];
  let group: CalendarEventSummary[] = [], end = -Infinity;
  for (const event of busy) {
    const interval = eventInterval(event)!;
    if (interval.start < end) { group.push(event); end = Math.max(end, interval.end); continue; }
    if (group.length > 1) groups.push(group);
    group = [event];
    end = interval.end;
  }
  if (group.length > 1) groups.push(group);
  return groups;
}

export type KeepMeeting = (kept: CalendarEventSummary, others: CalendarEventSummary[]) => Promise<void>;

/** One card for one clash: tap Keep and the others are declined, or cancelled when they are yours. */
export function CalendarOverlapCard({ events, zone, disabled, canRemove, onKeep, onOpen }: {
  events: CalendarEventSummary[]; zone: string; disabled: boolean; onKeep: KeepMeeting;
  /** Keep is offered only when every other meeting in the clash can actually be declined or cancelled. */
  canRemove?: (event: CalendarEventSummary) => boolean;
  onOpen?: (event: CalendarEventSummary, trigger: HTMLButtonElement) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const keep = async (kept: CalendarEventSummary) => {
    if (busy) return;
    setBusy(occurrenceKey(kept));
    try { await onKeep(kept, events.filter(event => event !== kept)); }
    finally { setBusy(null); }
  };
  return <div className={styles.clash} data-calendar-clash data-leaving={busy ? "true" : undefined}>
    <h3><AlertTriangle aria-hidden />These overlap. Keep one.</h3>
    <ul>{events.map(event => {
      const interval = eventInterval(event)!;
      const title = event.title?.trim() || "Untitled meeting";
      const copy = <><strong>{title}</strong><small>{rangeLabel(interval.start, interval.end, zone)}{ownsMeeting(event, event.account_email ?? "") ? " · Yours" : ""}</small></>;
      return <li key={occurrenceKey(event)}>
        {onOpen ? <button type="button" className={styles.copy} aria-haspopup="dialog" aria-label={`Open ${title}, ${rangeLabel(interval.start, interval.end, zone)}`} onClick={click => onOpen(event, click.currentTarget)}>{copy}</button> : <span className={styles.copy}>{copy}</span>}
        {!canRemove || events.every(other => other === event || canRemove(other)) ? <button type="button" className={styles.keep} disabled={disabled || Boolean(busy)} aria-label={`Keep ${title}`} onClick={() => void keep(event)}>
          {busy === occurrenceKey(event) ? "Keeping…" : "Keep"}
        </button> : null}
      </li>;
    })}</ul>
  </div>;
}
