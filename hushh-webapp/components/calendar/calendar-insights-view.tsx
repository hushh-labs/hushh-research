"use client";

import { useRef, type ReactNode } from "react";
import { CameraIcon, ChevronRight, FileText, Search, TrendingUp } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { insightAttendees } from "@/lib/calendar/calendar-insights-model";
import { firstName, hoursLabel, noun, upperMeridiem, type PastRow, type TaskPeriod, type WeekSummary } from "@/lib/calendar/calendar-insights-library-model";
import { compactRange } from "@/lib/calendar/calendar-invitation-model";
import { eventInterval } from "@/lib/calendar/calendar-schedule-model";
import { CalendarBannerSummary, CalendarHeroBanner } from "./calendar-hero-banner";
import { CalendarNotesIllustration, CalendarRecordingsIllustration } from "./calendar-insights-illustrations";
import palette from "./calendar-insights-palette.module.css";
import styles from "./calendar-insights-view.module.css";

export type NextStep = { id: string; title: string; detail: string; fromMail?: boolean };
const PERIODS = [
  { value: "today", label: "Today" }, { value: "week", label: "This week" },
  { value: "month", label: "This month" }, { value: "all", label: "All time" },
] as const;

/** The meetings shown on first sight. `View all meetings` opens every meeting loaded, ten to a page. */
export const PAST_PREVIEW = 8;
export const PAST_PAGE = 10;

/** Where the open list is, for the bar under it. `from` and `to` are 1-based and inclusive. */
export type PastPaging = { page: number; pages: number; from: number; to: number };

export type PastFilter = "all" | "notes" | "recordings" | "cancelled";

function shortMeetingDate(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${day}T12:00:00Z`));
}

function MeetingCard({ row, zone, onOpen }: { row: PastRow; zone: string; onOpen: (row: PastRow) => void }) {
  const interval = eventInterval(row.event);
  const guests = insightAttendees(row.event);
  const names = guests.slice(0, 2).map(guest => firstName(guest.label)).join(", ");
  const more = guests.length > 2 ? ` +${guests.length - 2}` : "";
  const time = interval ? upperMeridiem(compactRange(interval, zone)) : "All day";
  const dateLabel = shortMeetingDate(row.day);
  const files = row.files;
  return <li>
    <button type="button" className={styles.card} onClick={() => onOpen(row)} data-account={row.event.account_id}
      aria-label={`${row.event.title}, ${dateLabel ? `${dateLabel}, ` : ""}${time}${names ? `, with ${names}${more}` : ""}${row.cancelled ? ", cancelled" : row.openActions ? `, ${noun(row.openActions, "action")}` : ""}`}>
      <span className={styles.cardMain}>
        <span className={styles.cardTitle} data-cancelled={row.cancelled || undefined}>{row.event.title}</span>
        <span className={styles.meta}>{[dateLabel, time].filter(Boolean).join(" · ")}{names ? ` · ${names}${more}` : ""}</span>
        {files.length ? <span className={styles.links}>
          {files.includes("recording") ? <span className={styles.link} data-kind="recording"><CameraIcon aria-hidden size={16} strokeWidth={1.75} />Recording</span> : null}
          {files.includes("notes") ? <span className={styles.link} data-kind="notes"><FileText aria-hidden size={16} strokeWidth={1.75} />Notes</span> : null}
        </span> : null}
      </span>
      {row.cancelled ? <span className={styles.pill} data-tone="rose">Cancelled</span>
        : row.openActions ? <span className={styles.pill} data-tone="amber">{noun(row.openActions, "action")} open</span> : null}
    </button>
  </li>;
}

/**
 * The Insights page: what needs you after meetings, the two libraries, this week, and past
 * meetings. Presentation only: every figure and handler arrives from the data layer, so the same
 * page renders with Calendar alone and gains files and email context only where they already exist.
 */
export function CalendarInsightsView({
  zone, next, nextBusy, partialMail, followupsChecking, openCount, waitingCount, onOpenWaiting, dueToday, notesCount, recordingsCount, filesChecking, week, weekMinutes, weekChecking,
  groups, shown, total, query, expanded, historyChecking, canLoadEarlier, earlierBusy, emptyText,
  paging, onPage, onQuery, onToggleAll, onLoadEarlier, onViewRequest, onMarkDone, onOpenFollowups, onOpenNotes, onOpenRecordings, onOpenWeek, onOpenMeeting, banner,
  period, onPeriod, onOpenTasks,
  pastFilter = "all", onPastFilter, personFilter = null, topPeople = [], onPersonFilter, onLoadMore, onClearFilters,
}: {
  zone: string;
  next: NextStep | null; nextBusy: boolean; partialMail?: boolean; followupsChecking: boolean; openCount: number; waitingCount: number; onOpenWaiting: () => void;
  /** Of the open steps, those due today or already past due. The rest are due later or have no date. */
  dueToday: number;
  notesCount: number; recordingsCount: number; filesChecking: boolean;
  week: WeekSummary;
  /** Time in meetings this week, and whether this week's Calendar read is still on its way. */
  weekMinutes: number; weekChecking: boolean;
  groups: { label: string; rows: PastRow[] }[]; shown: number; total: number; query: string; expanded: boolean;
  historyChecking: boolean; canLoadEarlier: boolean; earlierBusy: boolean; emptyText: string;
  /** Set while the full list is open and holds more than one page. */
  paging: PastPaging | null; onPage: (page: number) => void;
  onQuery: (value: string) => void; onToggleAll: () => void; onLoadEarlier: () => void;
  onViewRequest: (id: string) => void; onMarkDone: (id: string) => void; onOpenFollowups: () => void;
  onOpenNotes: () => void; onOpenRecordings: () => void; onOpenWeek: () => void; onOpenMeeting: (row: PastRow) => void;
  banner?: ReactNode;
  /** The span the banner counts over, and the list behind the count. */
  period: TaskPeriod; onPeriod: (value: TaskPeriod) => void; onOpenTasks: () => void;
  pastFilter?: PastFilter; onPastFilter?: (next: PastFilter) => void;
  personFilter?: string | null; topPeople?: string[]; onPersonFilter?: (name: string | null) => void;
  onLoadMore?: () => void; onClearFilters?: () => void;
}) {
  const meetings = (count: number) => count === 0 ? (filesChecking ? "Checking…" : "No meetings yet") : noun(count, "meeting");
  const canToggle = total > 0 || canLoadEarlier;
  const pastTop = useRef<HTMLElement | null>(null);
  // The list changes under the reader's thumb on every page: bring its top back into view.
  const turnPage = (next: number) => { onPage(next); pastTop.current?.scrollIntoView?.({ block: "start" }); };
  return <div className={`${palette.palette} ${styles.page} ${connectTypography.surface}`} data-one-type-scale="16-14-12" data-connect-type-scale="page">
    <CalendarHeroBanner kind="insights" trailing={<MorphyCombobox aria-label="Tasks period" variant="ghost" size="sm" align="end" value={period} options={PERIODS}
      onValueChange={value => onPeriod(value as TaskPeriod)} />}>
      <CalendarBannerSummary busy={followupsChecking}
        headline={<button type="button" className={styles.bannerTasks} aria-haspopup="dialog" onClick={onOpenTasks}>
          {followupsChecking && !openCount ? "Tasks for you" : `${noun(openCount, "task")} for you`}
          <ChevronRight aria-hidden size={16} strokeWidth={2.25} />
        </button>}
        detail={!followupsChecking ? `${dueToday} due today` : openCount ? `${dueToday} due today · Checking for more…` : "Checking…"} />
    </CalendarHeroBanner>
    {banner}
    <section className={styles.fromOne} aria-labelledby="insights-from-one-label">
      <div className={styles.request}>
        <div>
          <div className={styles.fromOneHead}><HushhMark aria-hidden="true" className="size-5" priority /><span id="insights-from-one-label">From One</span></div>
          <p className={styles.fromOneTitle}>{next?.title ?? (followupsChecking ? "Checking your follow-ups" : partialMail ? "Some Mail requests couldn’t be checked." : "Nothing needs you right now.")}</p>
          {next?.detail ? <p className={styles.fromOneDetail}>{next.detail}</p> : null}
        </div>
        {next ? <div className={styles.fromOneActions}>
          <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.primary}`} disabled={nextBusy} onClick={() => onViewRequest(next.id)}>View request</MorphyButton>
          {!next.fromMail ? <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} disabled={nextBusy} onClick={() => onMarkDone(next.id)}>Mark done</MorphyButton> : null}
        </div> : null}
      </div>
      <div className={styles.followHead}>
        <button type="button" className={styles.openLink} onClick={onOpenFollowups} aria-label={`My actions, ${openCount} open`}>My actions</button>
        <button type="button" className={styles.openLink} onClick={onOpenWaiting}>Waiting on others ({waitingCount})</button>
      </div>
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
    <button type="button" className={styles.week} aria-haspopup="dialog" onClick={onOpenWeek}>
      <TrendingUp aria-hidden size={18} strokeWidth={2} />
      <span className={styles.weekCopy}>
        <span className={styles.tileTitle}>This week</span>
        <span className={styles.weekLine}>{weekChecking && !week.meetings.length ? "Checking…" : !week.meetings.length ? "No meetings"
          : [noun(week.meetings.length, "meeting"), hoursLabel(weekMinutes), week.unanswered.length ? `${week.unanswered.length} with no reply` : ""].filter(Boolean).join(" · ")}</span>
      </span>
      <ChevronRight aria-hidden size={16} strokeWidth={2.25} />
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
      {onPastFilter ? (
        <div className={styles.filterRow} role="group" aria-label="Filter past meetings">
          {([["all", "All"], ["notes", "Notes"], ["recordings", "Recordings"], ["cancelled", "Cancelled"]] as const).map(([value, label]) => (
            <button key={value} type="button" className={styles.filterChip} aria-pressed={pastFilter === value && !personFilter}
              onClick={() => { onPastFilter(value); onPersonFilter?.(null); }}>
              {label}
            </button>
          ))}
          {topPeople.slice(0, 3).map(person => (
            <button key={person} type="button" className={styles.filterChip} aria-pressed={personFilter === person}
              onClick={() => onPersonFilter?.(personFilter === person ? null : person)}>
              {firstName(person)}
            </button>
          ))}
        </div>
      ) : null}
      {historyChecking && !total ? <p className={styles.status} role="status">Checking past meetings…</p> : null}
      {!historyChecking && !total ? (
        <div className={styles.emptyBox}>
          <p className={styles.status}>{emptyText}</p>
          {(query || pastFilter !== "all" || personFilter) && onClearFilters ? (
            <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} onClick={onClearFilters}>Clear filters</MorphyButton>
          ) : canLoadEarlier ? (
            <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} disabled={earlierBusy} onClick={onLoadEarlier}>Load earlier meetings</MorphyButton>
          ) : null}
        </div>
      ) : null}
      {groups.map(group => <div key={group.label} className={styles.group}>
        <h3>{group.label}</h3>
        <ul className={styles.cards}>{group.rows.map(row => <MeetingCard key={row.key} row={row} zone={zone} onOpen={onOpenMeeting} />)}</ul>
      </div>)}
      {onLoadMore && (shown < total || canLoadEarlier) ? (
        <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary} ${styles.loadMoreBtn}`} disabled={earlierBusy} onClick={onLoadMore}>
          {earlierBusy ? "Checking…" : shown < total ? `Load more (${total - shown} remaining)` : "Load earlier meetings"}
        </MorphyButton>
      ) : paging ? <nav className={styles.pager} aria-label="Past meetings pages">
        <p className={styles.pagerCount} role="status">Showing {paging.from}–{paging.to} of {total} {total === 1 ? "meeting" : "meetings"}</p>
        <div className={styles.pagerNav}>
          <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} disabled={paging.page <= 1} onClick={() => turnPage(paging.page - 1)}>Previous</MorphyButton>
          <span className={styles.pagerPage}>Page {paging.page} of {paging.pages}</span>
          <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.secondary}`} disabled={paging.page >= paging.pages} onClick={() => turnPage(paging.page + 1)}>Next</MorphyButton>
        </div>
      </nav> : null}
    </section>
  </div>;
}
