"use client";

import { useEffect, useRef, useState } from "react";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { bookingWindow, dismissEmailMeeting, readEmailMeetings, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import { coalescedInsightsRead, insightsResourceKey } from "@/lib/calendar/calendar-insights-resource";
import { calendarDate } from "./calendar-schedule-presentation";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { upperMeridiem } from "@/lib/calendar/calendar-insights-library-model";
import { CacheService } from "@/lib/services/cache-service";
import type { FollowupRequest } from "@/lib/services/calendar-followups-service";
import { CalendarConnectorRequiredDialog } from "./calendar-connector-required-dialog";
import { EmailMeetingSheet } from "./calendar-invitation-sheets";
import styles from "./calendar-schedule-view.module.css";

type Suggestion = { accountId: string; meeting: EmailMeeting };
type Review = (request: FollowupRequest, startAt: string, endAt: string, timeZone: string) => void;

function waitingSince(start: number, now: number) {
  if (!start || start > now) return null;
  const minutes = Math.floor((now - start) / 60_000);
  const days = Math.floor(minutes / 1440);
  if (days) return "Waiting " + days + (days === 1 ? " day" : " days");
  return minutes >= 60 ? "Waiting " + Math.floor(minutes / 60) + " hr" : "Waiting " + minutes + " min";
}

/** Mount for one owner, account selection and connection revision. Booking stays with the source account. */
export function CalendarScheduleRequests({ userId, accountIds, now, zone, today, getIdToken, reviews, busy }: {
  userId: string; accountIds: string[]; now: number; zone: string; today: string;
  getIdToken: () => Promise<string>; reviews: ReadonlyMap<string, Review>; busy: boolean;
}) {
  const [rows, setRows] = useState<Suggestion[]>([]);
  const [more, setMore] = useState(false);
  const [selected, select] = useState<Suggestion | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [missing, setMissing] = useState(false);
  const [connect, setConnect] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const ids = JSON.stringify(accountIds);
  const current = useRef({ now, getIdToken });
  useEffect(() => { current.current = { now, getIdToken }; });
  useEffect(() => CacheService.getInstance().subscribe(event => {
    if (event.type === "set" && event.key === "calendar-mail-ready:" + userId) setRefresh(value => value + 1);
  }), [userId]);
  useEffect(() => {
    const owner = snapshotValidatedAuthSessionOwner();
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    const accounts: string[] = JSON.parse(ids);
    void Promise.allSettled(accounts.map(async accountId => {
      const key = insightsResourceKey(userId, ["mail-schedule", accountId, zone, today, refresh]);
      return coalescedInsightsRead(key, controller.signal, async signal => {
        const idToken = await current.current.getIdToken();
        let missingMail = false;
        const meetings = await readEmailMeetings({ userId, accountId, idToken, zone, now: current.current.now, signal,
          onMissingMail: () => { missingMail = true; } });
        return { missingMail, rows: meetings.map(meeting => ({ accountId, meeting })) };
      });
    })).then(results => {
      if (!active()) return;
      setMissing(results.some(result => result.status === "fulfilled" && result.value.missingMail));
      setRows(results.flatMap(result => result.status === "fulfilled" ? result.value.rows : [])
        .sort((a, b) => Date.parse(a.meeting.startAt) - Date.parse(b.meeting.startAt)));
    });
    return () => controller.abort();
  }, [ids, userId, zone, today, refresh]);

  const upcoming = rows.filter(row => Date.parse(row.meeting.startAt) > now);
  if (!upcoming.length && !missing) return null;
  const visible = more ? upcoming : upcoming.slice(0, 2);
  const dismiss = async (row: Suggestion) => {
    if (saving) return;
    setSaving(true);
    try {
      await dismissEmailMeeting({ userId, accountId: row.accountId, idToken: await getIdToken(), meeting: row.meeting });
      setRows(previous => previous.filter(item => item !== row));
      select(null);
    } catch { setNotice("Couldn’t dismiss this request. Try again."); }
    finally { setSaving(false); }
  };
  return <section className={styles.requests} aria-label="Meeting requests from Mail">
    <header><HushhMark className="size-5" aria-hidden="true" />From One
      {upcoming.length ? <small>{visible.length} of {upcoming.length}</small> : null}
      {upcoming.length > 2 && <button type="button" aria-expanded={more} onClick={() => setMore(value => !value)}>{more ? "Show less" : "See all"}</button>}
    </header>
    {visible.map(row => {
      const { meeting } = row;
      const start = Date.parse(meeting.startAt);
      const day = calendarDate(start, zone) === today ? null : new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "numeric", month: "short" }).format(start);
      return <button key={row.accountId + ":" + meeting.key} type="button" className={styles.request}
        disabled={busy || saving} onClick={() => { setNotice(null); select(row); }} aria-haspopup="dialog">
        <span>{meeting.request.title || meeting.subject}<small>{[waitingSince(meeting.request.source_internal_date_ms, now), day, upperMeridiem(clockLabel(start, zone))].filter(Boolean).join(" · ")}</small></span>
        <span>Schedule</span>
      </button>;
    })}
    {missing && <button type="button" className={styles.connectMail} onClick={() => setConnect(true)}>Connect Mail to see meeting requests</button>}
    {connect && <CalendarConnectorRequiredDialog open connector="mail" onClose={() => setConnect(false)} />}
    {selected && <EmailMeetingSheet meeting={selected.meeting} zone={zone} busy={saving || busy} notice={notice}
      onClose={() => select(null)} onDismiss={() => void dismiss(selected)} onAdd={minutes => {
        const slot = bookingWindow(selected.meeting, minutes);
        reviews.get(selected.accountId)?.(selected.meeting.request, slot.startAt, slot.endAt, slot.timeZone);
        select(null);
      }} />}
  </section>;
}
