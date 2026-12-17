"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { SectionCard } from "@/lib/morphy-ux/ui/surface-primitives";
import { CalendarInsightsService, type PastMeetings } from "@/lib/services/calendar-insights-service";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import styles from "./calendar-insights.module.css";

type Props = {
  accounts: GoogleCalendarAccount[]; today: string; zone: string; privateOwner: boolean;
  getIdToken: () => Promise<string>;
};

function AccountHistory({ account, today, zone, privateOwner, getIdToken, query }: Omit<Props, "accounts"> & { account: GoogleCalendarAccount; query: string }) {
  const [offset, setOffset] = useState(0);
  const [attempt, retry] = useState(0);
  const [history, setHistory] = useState<PastMeetings | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const token = useRef(getIdToken);
  token.current = getIdToken;
  useEffect(() => {
    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner();
    const current = () => !controller.signal.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    setLoading(true);
    setFailed(false);
    void (async () => {
      try {
        const idToken = await token.current();
        if (!current()) return;
        const page = await CalendarInsightsService.pastMeetings({
          date: today, account_id: account.account_id, time_zone: zone, query, history_offset: offset,
        }, privateOwner, idToken, controller.signal);
        if (!current()) return;
        setHistory(previous => {
          if (!offset || !previous) return page;
          const unique = new Map([...previous.meetings, ...page.meetings].map(row => [`${row.calendar_id}:${row.id}`, row]));
          return { ...page, meetings: [...unique.values()] };
        });
      } catch {
        if (current()) setFailed(true);
      } finally {
        if (current()) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [account.account_id, today, zone, query, privateOwner, offset, attempt]);

  const name = account.google_email || "Google calendar";
  return <section aria-label={name}>
    <h3 className={styles.rowTitle}>{name}</h3>
    {loading ? <p role="status" className={styles.muted}>Checking past meetings…</p> : null}
    {failed || history?.complete === false ? <p role="status" className={styles.muted}>Some meetings couldn’t be checked. <Button size="compact" variant="ghost" onClick={() => retry(value => value + 1)}>Retry</Button></p> : null}
    {!failed && !loading && history?.complete && !history.meetings.length ? <p className={styles.muted}>No meetings found in the dates checked.</p> : null}
    <ul>
      {history?.meetings.map(meeting => <li key={`${meeting.calendar_id}:${meeting.id}`} className={styles.row}>
        <div className={styles.copy}>
          <strong className={styles.rowTitle}>{meeting.title}</strong>
          <span className={styles.muted}>{meeting.start?.dateTime ? new Date(meeting.start.dateTime).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: zone }) : meeting.start?.date} · {name}</span>
          {meeting.cancel_reason ? <span>{meeting.cancel_reason}</span> : null}
        </div>
        {meeting.status === "cancelled" ? <span className="rounded-full bg-muted px-2 py-1 text-xs font-semibold">Cancelled</span> : null}
      </li>)}
    </ul>
    {history?.next_offset != null ? <Button size="compact" variant="outline" disabled={loading || failed} onClick={() => setOffset(history.next_offset!)}>Search earlier</Button> : null}
  </section>;
}

export function CalendarMeetingHistory({ accounts, ...props }: Props) {
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  return <SectionCard title="Past meetings">
    <form className="flex gap-2" onSubmit={event => { event.preventDefault(); setQuery(draft.trim()); }}>
      <Input aria-label="Search past meetings" type="search" value={draft} onChange={event => setDraft(event.target.value)} maxLength={120} placeholder="Search past meetings" />
      <Button type="submit" variant="outline">Search</Button>
    </form>
    <div className="grid gap-4">
      {accounts.map(account => <AccountHistory key={`${account.account_id}:${query}`} {...props} account={account} query={query} />)}
    </div>
  </SectionCard>;
}
