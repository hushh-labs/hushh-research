"use client";

import { useRef, type ReactNode } from "react";
import { CameraIcon, ChevronDown, ChevronRight, FileText, Search, TrendingUp } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { insightAttendees } from "@/lib/calendar/calendar-insights-model";
import { firstName, noun, savedLabel, upperMeridiem, type PastRow, type WeekSummary } from "@/lib/calendar/calendar-insights-library-model";
import { compactRange } from "@/lib/calendar/calendar-invitation-model";
import { eventInterval } from "@/lib/calendar/calendar-schedule-model";
import { CalendarBannerFigure, CalendarBannerLink, CalendarBannerSummary, CalendarHeroBanner } from "./calendar-hero-banner";
import { CalendarNotesIllustration, CalendarRecordingsIllustration } from "./calendar-insights-illustrations";
import palette from "./calendar-insights-palette.module.css";
import styles from "./calendar-insights-view.module.css";

export type NextStep = { id: string; title: string; detail: string };

/** The meetings shown on first sight. `View all meetings` opens every meeting loaded, ten to a page. */
export const PAST_PREVIEW = 8;
export const PAST_PAGE = 10;

/** Where the open list is, for the bar under it. `from` and `to` are 1-based and inclusive. */
export type PastPaging = { page: number; pages: number; from: number; to: number };

function MeetingCard({ row, zone, onOpen }: { row: PastRow; zone: string; onOpen: (row: PastRow) => void }) {
  const interval = eventInterval(row.event);
  const guests = insightAttendees(row.event);
  const names = guests.slice(0, 2).map(guest => firstName(guest.label)).join(", ");
  const more = guests.length > 2 ? ` +${guests.length - 2}` : "";
  const time = interval ? upperMeridiem(compactRange(interval, zone)) : "All day";
  const files = row.files;
  return <li>
    <button type="button" className={styles.card} onClick={() => onOpen(row)} data-account={row.event.account_id}
      aria-label={`${row.event.title}, ${time}${names ? `, with ${names}${more}` : ""}${row.cancelled ? ", cancelled" : row.openActions ? `, ${noun(row.openActions, "action")}` : ""}`}>
      <span className={styles.cardMain}>
        <span className={styles.cardTitle} data-cancelled={row.cancelled || undefined}>{row.event.title}</span>
        <span className={styles.meta}>{time}{names ? ` · ${names}${more}` : ""}</span>
        {files.length ? <span className={styles.links}>
          {files.includes("recording") ? <span className={styles.link} data-kind="recording"><CameraIcon aria-hidden size={16} strokeWidth={1.75} />Recording</span> : null}
          {files.includes("notes") ? <span className={styles.link} data-kind="notes"><FileText aria-hidden size={16} strokeWidth={1.75} />Notes</span> : null}
        </span> : null}
      </span>
      {row.cancelled ? <span className={styles.pill} data-tone="rose">Cancelled</span>
        : row.openActions ? <span className={styles.pill} data-tone="amber">{noun(row.openActions, "action")}</span> : null}
    </button>
  </li>;
}

/**
 * The Insights page: what needs you after meetings, the two libraries, this week, and past
 * meetings. Presentation only: every figure and handler arrives from the data layer, so the same
 * page renders with Calendar alone and gains files and email context only where they already exist.
 */
export function CalendarInsightsView({
  zone, next, nextBusy, followupsChecking, openCount, dueToday, notesCount, recordingsCount, filesChecking, week,
  groups, shown, total, query, expanded, historyChecking, canLoadEarlier, earlierBusy, emptyText,
  paging, onPage, onQuery, onToggleAll, onLoadEarlier, onViewRequest, onMarkDone, onOpenFollowups, onOpenNotes, onOpenRecordings, onOpenWeek, onOpenMeeting, banner,
}: {
  zone: string;
  next: NextStep | null; nextBusy: boolean; followupsChecking: boolean; openCount: number;
  /** Of the open steps, those due today or already past due. The rest are due later or have no date. */
  dueToday: number;
  notesCount: number; recordingsCount: number; filesChecking: boolean;
  week: WeekSummary;
  groups: { label: string; rows: PastRow[] }[]; shown: number; total: number; query: string; expanded: boolean;
  historyChecking: boolean; canLoadEarlier: boolean; earlierBusy: boolean; emptyText: string;
  /** Set while the full list is open and holds more than one page. */
  paging: PastPaging | null; onPage: (page: number) => void;
  onQuery: (value: string) => void; onToggleAll: () => void; onLoadEarlier: () => void;
  onViewRequest: (id: string) => void; onMarkDone: (id: string) => void; onOpenFollowups: () => void;
  onOpenNotes: () => void; onOpenRecordings: () => void; onOpenWeek: () => void; onOpenMeeting: (row: PastRow) => void;
  banner?: ReactNode;
}) {
  const meetings = (count: number) => count === 0 ? (filesChecking ? "Checking…" : "No meetings yet") : noun(count, "meeting");
  const canToggle = total > 0 || canLoadEarlier;
  const pastTop = useRef<HTMLElement | null>(null);
  // The list changes under the reader's thumb on every page: bring its top back into view.
  const turnPage = (next: number) => { onPage(next); pastTop.current?.scrollIntoView?.({ block: "start" }); };
  return <div className={`${palette.palette} ${styles.page} ${connectTypography.surface}`} data-one-type-scale="16-14-12" data-connect-type-scale="page">
    <CalendarHeroBanner kind="insights" trailing={<CalendarBannerLink aria-haspopup="dialog" onClick={onOpenWeek}>This week<ChevronDown aria-hidden size={16} strokeWidth={2} /></CalendarBannerLink>}>
      <CalendarBannerSummary busy={followupsChecking}
        headline={followupsChecking ? <>You have <CalendarBannerFigure value={null} /> pending actions</> : openCount === 0 ? "You're all caught up" : `You have ${openCount} pending ${openCount === 1 ? "action" : "actions"}`}
        detail={followupsChecking ? <><CalendarBannerFigure value={null} /> due today · <CalendarBannerFigure value={null} /> due later</> : openCount === 0 ? "Nothing is waiting on you" : `${dueToday} due today · ${openCount - dueToday} due later`} />
    </CalendarHeroBanner>
    {banner}
    <div className={styles.hero}>
      <h2 className={styles.afterTitle} id="insights-after-meetings">After meetings</h2>
      <div className={styles.followHead}>
        <h2 id="insights-followups">Follow-ups</h2>
        <button type="button" className={styles.openLink} onClick={onOpenFollowups} aria-label={`Follow-ups, ${openCount} open`}>
          {followupsChecking ? "Checking" : `${openCount} open`}<ChevronRight aria-hidden size={16} strokeWidth={2} />
        </button>
      </div>

      <section className={styles.fromOne} aria-labelledby="insights-from-one-label" data-empty={!next || undefined}>
        <div className={styles.fromOneHead}><HushhMark aria-hidden="true" className="h-10 w-10" priority /><span id="insights-from-one-label">From One</span></div>
        {next ? <>
          <p className={styles.fromOneTitle}>{next.title}</p>
          <p className={styles.fromOneDetail}>{next.detail}</p>
          <div className={styles.fromOneActions}>
            <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.primary}`} disabled={nextBusy} onClick={() => onViewRequest(next.id)}>View request</MorphyButton>
            <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} disabled={nextBusy} onClick={() => onMarkDone(next.id)}>Mark done</MorphyButton>
          </div>
        </> : <>
          <p className={styles.fromOneTitle}>{followupsChecking ? "Checking your follow-ups" : "Nothing needs you right now."}</p>
          <p className={styles.fromOneDetail}>{followupsChecking ? "One is reading the steps your meetings left." : "When a meeting leaves you a next step, One puts it here."}</p>
        </>}
      </section>

      <div className={styles.tiles}>
        <button type="button" className={styles.tile} data-kind="notes" onClick={onOpenNotes} aria-label={`Notes, ${meetings(notesCount)}`}>
          <CalendarNotesIllustration />
          <span className={styles.tileTitle}>Notes</span>
          <span className={styles.tileCount}>{meetings(notesCount)}</span>
        </button>
        <button type="button" className={styles.tile} data-kind="recordings" onClick={onOpenRecordings} aria-label={`Recordings, ${meetings(recordingsCount)}`}>
          <CalendarRecordingsIllustration />
          <span className={styles.tileTitle}>Recordings</span>
          <span className={styles.tileCount}>{meetings(recordingsCount)}</span>
        </button>
      </div>
    </div>

    <button type="button" className={styles.week} onClick={onOpenWeek} aria-label={`This week, ${week.missed} missed, ${week.closed.length} waiting closed, ${savedLabel(week.minutesSaved)} saved. Details`}>
      <span className={styles.weekIcon} aria-hidden="true"><TrendingUp size={22} strokeWidth={1.75} /></span>
      <span className={styles.weekCopy}>
        <span className={styles.weekTitle}>This week</span>
        <span className={styles.weekMetrics}>{week.missed} missed · {week.closed.length} waiting closed · {savedLabel(week.minutesSaved)} saved</span>
      </span>
      <span className={styles.weekDetails}>Details<ChevronRight aria-hidden size={16} strokeWidth={2} /></span>
    </button>

    <section className={styles.past} aria-labelledby="insights-past-meetings" ref={pastTop}>
      <div className={styles.pastHead} data-all={canToggle || undefined}>
        <h2 id="insights-past-meetings">Past meetings</h2>
        <label className={styles.search}>
          <Search aria-hidden size={18} strokeWidth={1.75} />
          <Input type="search" aria-label="Search meetings" placeholder="Search meetings" maxLength={120} value={query} onChange={event => onQuery(event.target.value)} />
        </label>
        {canToggle ? <button type="button" className={styles.seeAll} aria-expanded={expanded} onClick={onToggleAll}>{expanded ? "Show less" : "See all"}</button> : null}
      </div>
      {historyChecking && !total ? <p className={styles.status} role="status">Checking past meetings…</p> : null}
      {!historyChecking && !total ? <p className={styles.status}>{emptyText}</p> : null}
      {groups.map(group => <div key={group.label} className={styles.group}>
        <h3>{group.label}</h3>
        <ul className={styles.cards}>{group.rows.map(row => <MeetingCard key={row.key} row={row} zone={zone} onOpen={onOpenMeeting} />)}</ul>
      </div>)}
      {paging ? <nav className={styles.pager} aria-label="Past meetings pages">
        <p className={styles.pagerCount} role="status">Showing {paging.from}–{paging.to} of {total} {total === 1 ? "meeting" : "meetings"}</p>
        <div className={styles.pagerNav}>
          <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} disabled={paging.page <= 1} onClick={() => turnPage(paging.page - 1)}>Previous</MorphyButton>
          <span className={styles.pagerPage}>Page {paging.page} of {paging.pages}</span>
          <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} disabled={paging.page >= paging.pages} onClick={() => turnPage(paging.page + 1)}>Next</MorphyButton>
        </div>
      </nav> : null}
      {expanded && canLoadEarlier && (!paging || paging.page >= paging.pages) ? <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary} ${styles.earlier}`} disabled={earlierBusy} onClick={onLoadEarlier}>{earlierBusy ? "Checking…" : "Load earlier meetings"}</MorphyButton> : null}
      {!expanded && shown < total ? <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary} ${styles.viewAll}`} onClick={onToggleAll}>View all meetings ({total})</MorphyButton> : null}
    </section>
  </div>;
}
