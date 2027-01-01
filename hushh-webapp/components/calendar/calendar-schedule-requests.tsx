"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { bookingWindow, dismissEmailMeeting, readScheduleProposals, type EmailMeeting, type EmailProposal } from "@/lib/calendar/calendar-invitation-email";
import { coalescedInsightsRead, insightsResourceKey } from "@/lib/calendar/calendar-insights-resource";
import { calendarDate } from "./calendar-schedule-presentation";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { upperMeridiem } from "@/lib/calendar/calendar-insights-library-model";
import { CacheService } from "@/lib/services/cache-service";
import type { FollowupRequest } from "@/lib/services/calendar-followups-service";
import { CalendarConnectorRequiredDialog } from "./calendar-connector-required-dialog";
import { MeetingReview } from "./calendar-followup-meeting-review";
import { EmailMeetingSheet, Sheet } from "./calendar-invitation-sheets";
import styles from "./calendar-schedule-view.module.css";

type Suggestion = { accountId: string; meeting: EmailProposal };
type Review = (request: FollowupRequest, startAt: string, endAt: string, timeZone: string) => void;

function waitingSince(start: number, now: number) {
  if (!start || start > now) return null;
  const minutes = Math.floor((now - start) / 60_000);
  const days = Math.floor(minutes / 1440);
  if (days) return "Waiting " + days + (days === 1 ? " day" : " days");
  return minutes >= 60 ? "Waiting " + Math.floor(minutes / 60) + " hr" : "Waiting " + minutes + " min";
}

/** Mount for one owner, account selection and connection revision. Booking stays with the source account. */
export function CalendarScheduleRequests({ userId, accountIds, now, zone, today, getIdToken, reviews, busy, onShown }: {
  userId: string; accountIds: string[]; now: number; zone: string; today: string;
  getIdToken: () => Promise<string>; reviews: ReadonlyMap<string, Review>; busy: boolean;
  /** Whether there is anything to show, so the one From One panel around it appears only then. */
  onShown?: (shown: boolean) => void;
}) {
  const [rows, setRows] = useState<Suggestion[]>([]);
  const [partial, setPartial] = useState(false);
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
        let incomplete = false;
        const meetings = await readScheduleProposals({ userId, accountId, idToken, zone, now: current.current.now, signal,
          onPartial: () => { incomplete = true; }, onMissingMail: () => { missingMail = true; } });
        return { missingMail, incomplete, rows: meetings.map(meeting => ({ accountId, meeting })) };
      });
    })).then(results => {
      if (!active()) return;
      setPartial(results.some(result => result.status === "rejected" || result.value.incomplete));
      setMissing(results.some(result => result.status === "fulfilled" && result.value.missingMail));
      setRows(results.flatMap(result => result.status === "fulfilled" ? result.value.rows : [])
        .sort((a, b) => {
          const left = a.meeting.startAt, right = b.meeting.startAt;
          if (left && right) return Date.parse(left) - Date.parse(right);
          return left ? 1 : right ? -1 : b.meeting.request.source_internal_date_ms - a.meeting.request.source_internal_date_ms;
        }));
    });
    return () => controller.abort();
  }, [ids, userId, zone, today, refresh]);

  const activeSelection = selected && rows.find(row => row.accountId === selected.accountId &&
    row.meeting.key === selected.meeting.key && row.meeting.request.revision === selected.meeting.request.revision);
  const upcoming = rows.filter(row => !row.meeting.startAt || Date.parse(row.meeting.startAt) > now);
  const shown = Boolean(upcoming.length || missing || partial);
  // Before paint, so the panel and its rows arrive in the same frame.
  useLayoutEffect(() => { onShown?.(shown); return () => onShown?.(false); }, [onShown, shown]);
  if (!shown) return null;
  const dismiss = async (row: Suggestion) => {
    if (saving) return;
    setSaving(true);
    try {
      await dismissEmailMeeting({ userId, accountId: row.accountId, idToken: await getIdToken(), meeting: row.meeting });
      setRows(previous => previous.filter(item => item.accountId !== row.accountId || item.meeting.key !== row.meeting.key));
      select(null);
    } catch { setNotice("Couldn’t dismiss this request. Try again."); }
    finally { setSaving(false); }
  };
  const entries = upcoming.map(row => {
    const { meeting } = row;
    const start = meeting.startAt ? Date.parse(meeting.startAt) : null;
    const day = start && calendarDate(start, zone) !== today
      ? new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "numeric", month: "short" }).format(start) : null;
    const time = start ? upperMeridiem(clockLabel(start, zone)) : "Choose a time";
    return { id: row.accountId + ":" + meeting.key, title: meeting.request.title || meeting.subject,
      detail: [waitingSince(meeting.request.source_internal_date_ms, now), day, time].filter(Boolean).join(" · "),
      open: () => { setNotice(null); select(row); } };
  });
  return <ScheduleRequestList entries={entries} busy={busy || saving}>
    {partial && <button type="button" className={styles.connectMail} onClick={() => setRefresh(value => value + 1)}>Some Mail requests couldn’t be checked. Retry</button>}
    {missing && <button type="button" className={styles.connectMail} onClick={() => setConnect(true)}>Connect Gmail to see meeting requests</button>}
    {connect && <CalendarConnectorRequiredDialog open connector="mail" onClose={() => setConnect(false)} />}
    {selected && activeSelection && (selected.meeting.startAt ? <EmailMeetingSheet meeting={selected.meeting as EmailMeeting} zone={zone} busy={saving || busy} notice={notice}
      onClose={() => select(null)} onDismiss={() => void dismiss(selected)} onAdd={minutes => {
        const slot = bookingWindow(selected.meeting as EmailMeeting, minutes);
        reviews.get(selected.accountId)?.(selected.meeting.request, slot.startAt, slot.endAt, slot.timeZone);
        select(null);
      }} /> : <Sheet title="Meeting from email" onClose={() => select(null)} busy={busy || saving}>
        <h3 className="text-[14px] font-semibold">{selected.meeting.request.title}</h3>
        {selected.meeting.request.source_excerpt && <p className="text-[12px]">{selected.meeting.request.source_excerpt}</p>}
        <MeetingReview request={selected.meeting.request} zone={zone} busy={busy || saving}
          onReview={(request, start, end, tz) => { reviews.get(selected.accountId)?.(request, start, end, tz); select(null); }} />
        <button type="button" className={styles.connectMail} disabled={busy || saving} onClick={() => void dismiss(selected)}>Dismiss</button>
        {notice && <p role="alert">{notice}</p>}
      </Sheet>)}
  </ScheduleRequestList>;
}

/** The meeting requests group. It sits inside the Schedule's From One panel, which carries the only From One sign. */
export function ScheduleRequestList({ entries, busy, children }: {
  entries: { id: string; title: string; detail: string; open: () => void }[]; busy: boolean; children: React.ReactNode;
}) {
  const [more, setMore] = useState(false);
  const visible = more ? entries : entries.slice(0, 2);
  return <section className={styles.requests} aria-label="Meeting requests from Mail">
    {entries.length ? <header><span>Meeting requests</span>
      <small>{visible.length} of {entries.length}</small>
      {entries.length > 2 && <button type="button" aria-expanded={more} onClick={() => setMore(value => !value)}>{more ? "Show less" : "See all"}</button>}
    </header> : null}
    {visible.map(entry => <button key={entry.id} type="button" className={styles.request}
      disabled={busy} onClick={entry.open} aria-haspopup="dialog">
      <span>{entry.title}<small>{entry.detail}</small></span><span>Schedule</span>
    </button>)}
    {children}
  </section>;
}
