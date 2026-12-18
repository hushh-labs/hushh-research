"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Calendar, ChevronDown, Mail, Play, Search, Users, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Button as MorphyButton } from "@/lib/morphy-ux/button";
import connectTypography from "@/lib/morphy-ux/ui/connect-type-scale.module.css";
import { MorphyCombobox } from "@/lib/morphy-ux/ui/searchable-combobox";
import { insightAttendees, type InsightEvent } from "@/lib/calendar/calendar-insights-model";
import {
  firstName, noun, savedLabel, seriesCadence, upperMeridiem, zoneAbbreviation, type LibraryEntry, type MeetingAction, type PastRow, type WeekSummary,
} from "@/lib/calendar/calendar-insights-library-model";
import { compactRange } from "@/lib/calendar/calendar-invitation-model";
import type { WorkspaceFollowup } from "@/lib/calendar/calendar-schedule-reads";
import type { ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import { eventInterval } from "@/lib/calendar/calendar-schedule-model";
import type { GoogleCalendarAccount } from "@/lib/services/google-calendar-service";
import { CalendarDateDialog } from "./calendar-date-dialog";
import { CalendarMeetingFiles } from "./calendar-meeting-files";
import { followupEvidence, followupTaskId } from "./calendar-meeting-notes";
import { useMeetingNotes } from "./use-meeting-notes";
import palette from "./calendar-insights-palette.module.css";
import styles from "./calendar-insights-sheets.module.css";

const dateText = (day: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
const longDay = (day: string) => new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));

/**
 * One frame for every Insights detail: a centred dialog (up to 480px) on a tablet or laptop and a
 * draggable bottom sheet on a phone. Both close the same way and keep focus inside until closed.
 */
export function InsightsFrame({ wide, title, onClose, plain, canvas = "canvas", children }: {
  wide: boolean; title: string; onClose: () => void;
  /** The content writes its own heading as the dialog title; the frame keeps only the close control. */
  plain?: boolean; canvas?: "canvas" | "card" | "detail"; children: ReactNode;
}) {
  const body = <div className={`${palette.palette} ${styles.frame} ${connectTypography.surface}`} data-canvas={canvas} data-one-type-scale="16-14-12" data-connect-type-scale="page">
    <header className={styles.head} data-plain={plain || undefined}>
      {plain ? null : <DialogTitle className={styles.title}>{title}</DialogTitle>}
      <button type="button" className={styles.close} aria-label="Close" onClick={onClose}><X aria-hidden size={20} strokeWidth={1.75} /></button>
    </header>
    <div className={styles.body}>{children}</div>
  </div>;
  const change = (open: boolean) => { if (!open) onClose(); };
  return wide
    ? <Dialog modal open onOpenChange={change}>
      <DialogContent showCloseButton={false} srDescription={title} className="sm:max-w-[480px] max-h-[min(86dvh,760px)] gap-0 overflow-hidden rounded-[26px] p-0">{body}</DialogContent>
    </Dialog>
    : <Sheet modal open onOpenChange={change}>
      <SheetContent side="bottom" showCloseButton={false} className="max-h-[92dvh] gap-0 overflow-hidden rounded-t-[26px] p-0">
        <DialogDescription className="sr-only">{title}</DialogDescription>
        {body}
      </SheetContent>
    </Sheet>;
}

/** A search field in the sheet's own look: a soft fill that turns white and rings blue on focus. */
function SheetSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className={styles.search}>
    <Search aria-hidden size={18} strokeWidth={1.75} />
    <Input type="search" aria-label={label} placeholder={label} maxLength={120} value={value} onChange={event => onChange(event.target.value)} />
  </label>;
}

const SORTS = [{ value: "newest", label: "Newest first" }, { value: "oldest", label: "Oldest first" }] as const;

function Sorter({ value, onChange }: { value: "newest" | "oldest"; onChange: (value: "newest" | "oldest") => void }) {
  return <MorphyCombobox aria-label="Sort order" size="sm" variant="ghost" align="end" value={value} options={SORTS}
    onValueChange={next => onChange(next === "oldest" ? "oldest" : "newest")} className={styles.sort} />;
}

const GROUPS = [["pinned", "Pinned series"], ["outside", "Outside organisations"], ["other", "Other meetings"]] as const;

function Duration({ row }: { row: PastRow }) {
  const interval = eventInterval(row.event);
  return <>{interval ? ` · ${Math.round((interval.end - interval.start) / 60_000)} min` : ""}</>;
}

/** Notes or Recordings: meetings grouped as a pinned series, an outside organisation, or a one-off. */
export function LibrarySheet({ kind, entries, checking, wide, today, onClose, onOpen }: {
  kind: "notes" | "recordings"; entries: LibraryEntry[]; checking: boolean; wide: boolean; today: string;
  onClose: () => void; onOpen: (entry: LibraryEntry) => void;
}) {
  const [query, setQuery] = useState("");
  const [day, setDay] = useState("");
  const [picking, setPicking] = useState(false);
  const [sort, setSort] = useState<"newest" | "oldest">("newest");
  const notes = kind === "notes";
  const shown = useMemo(() => {
    const text = query.trim().toLocaleLowerCase();
    return entries.filter(entry => (!day || entry.rows.some(row => row.day === day))
      && (!text || entry.title.toLocaleLowerCase().includes(text) || entry.rows.some(row => `${row.event.title} ${row.event.outcome ?? ""} ${insightAttendees(row.event).map(person => person.label).join(" ")}`.toLocaleLowerCase().includes(text))))
      .sort((a, b) => sort === "newest" ? b.day.localeCompare(a.day) : a.day.localeCompare(b.day));
  }, [entries, query, day, sort]);
  return <InsightsFrame wide={wide} title={notes ? "Notes" : "Recordings"} onClose={onClose}>
    {notes ? <>
      <SheetSearch label="Search notes" value={query} onChange={setQuery} />
      <div className={styles.toolbar}>
        <button type="button" className={styles.dateChip} onClick={() => setPicking(true)} aria-haspopup="dialog">
          <Calendar aria-hidden size={18} strokeWidth={1.75} />{day ? dateText(day) : "Choose date"}
        </button>
        {day ? <button type="button" className={styles.clear} onClick={() => setDay("")}>All dates</button> : null}
        <Sorter value={sort} onChange={setSort} />
      </div>
      <CalendarDateDialog open={picking} onOpenChange={setPicking} value={day || today} today={today} onSelect={value => { setDay(value); setPicking(false); }} />
    </> : null}
    {GROUPS.map(([group, label]) => {
      const rows = shown.filter(entry => entry.group === group);
      if (!rows.length) return null;
      return <section key={group} className={styles.group} aria-label={label}>
        <h3 className={styles.groupTitle}>{label}</h3>
        <ul className={styles.library} data-group={group} data-kind={kind}>
          {rows.map(entry => <li key={entry.key}>
            <button type="button" className={styles.libraryRow} onClick={() => onOpen(entry)}>
              <span className={styles.rowCopy}>
                <span className={styles.rowTitle}>{entry.title}</span>
                <span className={styles.rowMeta}>
                  {dateText(entry.day)}{notes ? (group === "outside" ? ` · ${entry.rows[0]!.event.title}` : entry.topic ? ` · ${entry.topic}` : "") : <Duration row={entry.rows[0]!} />}
                </span>
                {notes ? <span className={styles.rowMeta}>
                  {group === "outside" ? <>{noun(entry.count, "call")}{entry.openActions ? " · " : ""}</> : null}
                  {entry.openActions ? <span className={styles.open}>{noun(entry.openActions, "action")} open</span> : group === "outside" ? null : noun(entry.count, "meeting")}
                </span> : null}
              </span>
              {notes ? null : <span className={styles.play} aria-hidden="true"><Play size={16} fill="currentColor" strokeWidth={0} /></span>}
            </button>
          </li>)}
        </ul>
      </section>;
    })}
    {!shown.length ? <p className={styles.empty} role="status">
      {checking ? "Checking your meetings…"
        : entries.length ? "Nothing matches that search."
          : notes ? "Notes from your meetings, and the outcomes you save, appear here." : "Recordings from your meetings appear here once Google has them."}
    </p> : null}
  </InsightsFrame>;
}

/** This week: what Calendar can confirm, what you closed, and the time that saved. */
export function WeekSheet({ week, days, scope, zone, now, wide, onClose }: {
  week: WeekSummary; days: { date: string; meetings: number; minutes: number }[]; scope: string; zone: string; now: number; wide: boolean; onClose: () => void;
}) {
  const [panel, setPanel] = useState<"attendance" | "daily" | null>(null);
  const toggle = (next: "attendance" | "daily") => setPanel(panel === next ? null : next);
  const bucket = { confirmed: "Confirmed", unknown: "Unknown", missed: "Missed" } as const;
  return <InsightsFrame wide={wide} title="This week" onClose={onClose} canvas="card">
    <p className={styles.weekHeadline}>{week.missed} missed · {week.closed.length} waiting closed · {savedLabel(week.minutesSaved)} saved</p>
    <p className={styles.weekMeta}>{scope} · {week.range} · {zoneAbbreviation(zone, now)}</p>
    <p className={styles.weekBody}>{week.confirmed} confirmed · {week.unknown} unknown. Recovery never removes a miss.</p>
    <h3 className={styles.sectionTitle}>Scheduling time</h3>
    <p className={styles.weekBody}>Estimates for follow-ups you closed this week. Each counts as five minutes of back and forth saved.</p>
    {week.closed.length ? <ul className={styles.timeList}>
      {week.closed.map(item => <li key={item.id}><span>{item.title}</span><b>5 min</b></li>)}
    </ul> : <p className={styles.empty}>No follow-ups closed this week yet.</p>}
    <div className={styles.weekActions}>
      <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.primary}`} aria-expanded={panel === "attendance"} onClick={() => toggle("attendance")}>Attendance</MorphyButton>
      <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.cta} ${styles.soft}`} aria-expanded={panel === "daily"} onClick={() => toggle("daily")}>Daily sync</MorphyButton>
    </div>
    {panel === "attendance" ? <>
      <h3 className={styles.sectionTitle}>Attendance</h3>
      {week.attendance.length ? <ul className={styles.timeList}>{week.attendance.map(row => <li key={row.key}>
        <span>{row.title}<small>{longDay(row.day)} · {upperMeridiem(compactRange({ start: row.start, end: row.end }, zone))}</small></span><b data-bucket={row.bucket}>{bucket[row.bucket]}</b>
      </li>)}</ul> : <p className={styles.empty}>No meetings on your calendars this week.</p>}
    </> : null}
    {panel === "daily" ? <>
      <h3 className={styles.sectionTitle}>Daily sync</h3>
      <ul className={styles.timeList}>{days.map(day => <li key={day.date}>
        <span>{longDay(day.date)}</span><b>{day.meetings ? `${noun(day.meetings, "meeting")} · ${savedLabel(day.minutes)}` : "No meetings"}</b>
      </li>)}</ul>
    </> : null}
  </InsightsFrame>;
}

/** Follow-ups: the steps your meetings left, with the Mail follow-ups view one step away when Mail is already connected. */
export function FollowupsSheet({ actions, titles, wide, checking, emailAvailable, busy, onMarkDone, onOpenEmail, onClose }: {
  actions: MeetingAction[]; titles: ReadonlyMap<string, string>; wide: boolean; checking: boolean; emailAvailable: boolean; busy: string | null;
  onMarkDone: (id: string) => void; onOpenEmail: () => void; onClose: () => void;
}) {
  return <InsightsFrame wide={wide} title="Follow-ups" onClose={onClose}>
    {actions.length ? <ul className={styles.followups}>{actions.map(action => <li key={action.id}>
      <span className={styles.rowCopy}>
        <span className={styles.rowTitle}>{action.title}</span>
        <span className={styles.rowMeta}>{titles.get(action.id) ?? "Meeting"}{action.due ? ` · Due ${dateText(action.due)}` : ""}</span>
      </span>
      <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.soft}`} disabled={busy === action.id} onClick={() => onMarkDone(action.id)}>Mark done</MorphyButton>
    </li>)}</ul> : <p className={styles.empty} role="status">{checking ? "Checking your follow-ups…" : "Nothing open. When a meeting leaves you a next step, it shows here."}</p>}
    {emailAvailable ? <button type="button" className={styles.emailRow} onClick={onOpenEmail}><Mail aria-hidden size={18} strokeWidth={1.75} />Follow-ups from email</button> : null}
  </InsightsFrame>;
}

type Entry = { row: PastRow; steps: MeetingAction[] };

/**
 * One meeting, and the other times its series met. Decisions and next steps appear only where the
 * owner's notes or saved outcomes say them; with Calendar alone the sheet still shows the meeting,
 * its guests, any outcome saved here and any step kept from it.
 */
export function MeetingSheet({
  row, series, zone, today, userId, account, accountDot, calendarLabel, actions, taskActions, filesFor, focus, busy,
  wide, onSaveOutcome, onMarkDone, onDraftMail, getIdToken, getVaultOwnerToken, onClose,
}: {
  row: PastRow; series: PastRow[]; zone: string; today: string; userId: string; account: Pick<GoogleCalendarAccount, "account_id" | "google_email"> | undefined;
  accountDot: string; calendarLabel: string; actions: MeetingAction[]; taskActions: ScheduleTaskActions | null;
  filesFor: (row: PastRow) => ("notes" | "recording")[]; focus: "notes" | "recording" | null; busy: string | null; wide: boolean;
  onSaveOutcome: (event: InsightEvent, text: string) => Promise<boolean>;
  onMarkDone: (id: string) => void; onDraftMail: (subject: string, body: string, to: string[]) => void;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [day, setDay] = useState(row.day);
  const [picking, setPicking] = useState(false);
  const [sort, setSort] = useState<"newest" | "oldest">("oldest");
  const [guestsOpen, setGuestsOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [taskBusy, setTaskBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState("");
  const [created, setCreated] = useState<ReadonlySet<string>>(new Set());
  const guests = insightAttendees(row.event);
  const family = useMemo(() => series.length ? series : [row], [series, row]);
  const cadence = useMemo(() => row.series ? seriesCadence(family.map(item => item.day)) : null, [row.series, family]);
  const interval = eventInterval(row.event);
  const when = `${longDay(row.day)}${interval ? ` · ${upperMeridiem(compactRange(interval, zone))} ${zoneAbbreviation(zone, interval.start)}` : ""}`;
  const entries = useMemo<Entry[]>(() => {
    const text = query.trim().toLocaleLowerCase();
    return family.filter(item => (!day || item.day === day)
      && (!text || `${item.event.title} ${item.event.outcome ?? ""} ${item.event.cancel_reason ?? ""} ${item.actions.map(action => action.title).join(" ")}`.toLocaleLowerCase().includes(text)))
      .sort((a, b) => sort === "newest" ? b.day.localeCompare(a.day) : a.day.localeCompare(b.day))
      .map(item => ({ row: item, steps: item.actions.filter(action => !action.done) }));
  }, [family, query, day, sort]);

  const rowFiles = filesFor(row);
  const notes = useMeetingNotes({
    enabled: rowFiles.includes("notes"), userId, accountId: row.event.account_id,
    current: { event: row.event, date: row.day, timeZone: zone }, earlier: [],
    known: actions.map(action => ({ ref: action.id, text: action.title })), getIdToken,
  });
  const findings = notes.workspace?.developments ?? null;
  const seriesId = row.series ?? [row.event.account_id || "default", row.event.calendar_id || "primary", row.event.id].join("\u001f");
  const untracked = (findings?.followups ?? []).filter(item => !actions.some(action => action.id === followupTaskId(item)));
  const tracked = (findings?.followups ?? []).filter(item => actions.some(action => action.id === followupTaskId(item) && !action.done));
  const summary = notes.workspace?.original?.text?.trim().slice(0, 420) || row.event.description?.trim().slice(0, 420) || "";

  useEffect(() => { setDay(row.day); }, [row.day]);
  const mail = (title: string) => onDraftMail(`Follow-up: ${row.event.title}`, title, guests.map(person => person.key));
  const create = async (item: WorkspaceFollowup) => {
    if (!taskActions) { setFailed("Unlock your vault to save this task."); return; }
    setTaskBusy(item.ref); setFailed("");
    try { await taskActions.trackFollowup({ id: followupTaskId(item), title: item.text, followup: followupEvidence(item, seriesId) }); setCreated(previous => new Set(previous).add(item.ref)); }
    catch { setFailed("This could not be saved. Try again."); }
    finally { setTaskBusy(null); }
  };
  const finish = async (item: WorkspaceFollowup) => {
    if (!taskActions) { setFailed("Unlock your vault to save this."); return; }
    setTaskBusy(item.ref); setFailed("");
    try { await taskActions.completeFollowup({ id: followupTaskId(item), title: item.text, followup: followupEvidence(item, seriesId) }); }
    catch { setFailed("This could not be saved. Try again."); }
    finally { setTaskBusy(null); }
  };
  const save = async (event: InsightEvent) => {
    if (!draft.trim()) return;
    setSaving(true);
    const saved = await onSaveOutcome(event, draft.trim());
    setSaving(false);
    if (saved) { setEditing(null); setDraft(""); }
  };

  return <InsightsFrame wide={wide} title={row.event.title} onClose={onClose} plain canvas="detail">
    <div className={styles.meetingHead}>
      <span className={styles.accountDot} style={{ background: accountDot }} aria-hidden="true" />
      <div className={styles.meetingCopy}>
        <DialogTitle className={styles.meetingTitle}>{row.event.title}</DialogTitle>
        <p className={styles.weekMeta}>{when}</p>
        {cadence ? <p className={styles.weekMeta}>{cadence}</p> : null}
        {row.cancelled ? <p className={styles.cancelNote}>Cancelled{row.event.cancel_reason ? ` · ${row.event.cancel_reason}` : ""}</p> : null}
      </div>
    </div>

    <div className={styles.facts}>
      <button type="button" className={styles.fact} aria-expanded={guestsOpen} disabled={!guests.length} onClick={() => setGuestsOpen(open => !open)}>
        <Users aria-hidden size={20} strokeWidth={1.75} />
        <span className={styles.rowCopy}>
          <span className={styles.factTitle}>{guests.length ? noun(guests.length, "guest") : "No guests"}</span>
          {guests.length ? <span className={styles.rowMeta}>{guests.slice(0, 3).map(guest => firstName(guest.label)).join(", ")}{guests.length > 3 ? ` +${guests.length - 3}` : ""}</span> : null}
        </span>
        {guests.length ? <ChevronDown aria-hidden size={18} strokeWidth={2} className={styles.chevron} data-open={guestsOpen || undefined} /> : null}
      </button>
      {guestsOpen ? <ul className={styles.guestList}>{guests.map(guest => <li key={guest.key}><span>{guest.label}</span>{guest.label !== guest.key ? <small>{guest.key}</small> : null}</li>)}</ul> : null}
      <div className={styles.fact} data-static>
        <Calendar aria-hidden size={20} strokeWidth={1.75} />
        <span className={styles.factTitle}>{calendarLabel}</span>
      </div>
    </div>

    <SheetSearch label="Search notes" value={query} onChange={setQuery} />
    <div className={styles.toolbar}>
      <button type="button" className={styles.dateChip} onClick={() => setPicking(true)} aria-haspopup="dialog">
        <Calendar aria-hidden size={18} strokeWidth={1.75} />{day ? dateText(day) : "Choose date"}
      </button>
      {day !== "" && family.length > 1 ? <button type="button" className={styles.clear} onClick={() => setDay("")}>All dates</button> : null}
      <Sorter value={sort} onChange={setSort} />
    </div>
    <CalendarDateDialog open={picking} onOpenChange={setPicking} value={day || row.day || today} today={today} onSelect={value => { setDay(value); setPicking(false); }} />

    {failed ? <p className={styles.problem} role="alert">{failed}</p> : null}
    {entries.map(({ row: item, steps }) => {
      const current = item.key === row.key;
      const outcome = item.event.outcome?.trim();
      const open = editing === item.key;
      return <section key={item.key} className={styles.note} aria-label={`${item.event.title}, ${dateText(item.day)}`}>
        <h3 className={styles.noteTitle}>{current && findings?.lead ? dateText(item.day) : item.event.title === row.event.title ? dateText(item.day) : item.event.title}</h3>
        <div className={styles.noteCard}>
          {current && findings?.lead ? <div className={styles.block}><span className={styles.label}>Decision</span><p className={styles.noteText}>{findings.lead.text}</p></div> : null}
          {outcome && !open ? <div className={styles.block}><span className={styles.label}>Outcome</span><p className={styles.noteText}>{outcome}</p></div> : null}
          {current ? tracked.map(step => <div className={styles.block} key={step.ref}>
            <span className={styles.label}>Next step</span>
            <p className={styles.noteText}>{step.text}</p>
            <p className={styles.rowMeta}>You{step.due_wording ? ` · ${step.due_wording}` : ""}</p>
            <div className={styles.stepActions}>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.primary}`} onClick={() => mail(step.text)}>Draft mail</MorphyButton>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.soft}`} disabled={taskBusy === step.ref} onClick={() => void finish(step)}>Mark done</MorphyButton>
            </div>
          </div>) : null}
          {current ? untracked.map(step => <div className={styles.block} key={step.ref}>
            <span className={styles.label}>Next step</span>
            <p className={styles.noteText}>{step.text}</p>
            <p className={styles.rowMeta}>You{step.due_wording ? ` · ${step.due_wording}` : ""}</p>
            <div className={styles.stepActions}>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.primary}`} onClick={() => mail(step.text)}>Draft mail</MorphyButton>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.soft}`} disabled={taskBusy === step.ref || created.has(step.ref)} onClick={() => void create(step)}>{created.has(step.ref) ? "In tasks" : "Create task"}</MorphyButton>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.soft}`} disabled={taskBusy === step.ref} onClick={() => void finish(step)}>Mark done</MorphyButton>
            </div>
          </div>) : null}
          {steps.filter(step => !(current && (tracked.some(item => followupTaskId(item) === step.id) || untracked.some(item => followupTaskId(item) === step.id)))).map(step => <div className={styles.block} key={step.id}>
            <span className={styles.label}>Next step</span>
            <p className={styles.noteText}>{step.title}</p>
            <p className={styles.rowMeta}>You{step.due ? ` · Due ${dateText(step.due)}` : ""}</p>
            <div className={styles.stepActions}>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.primary}`} onClick={() => mail(step.title)}>Draft mail</MorphyButton>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.soft}`} disabled={busy === step.id} onClick={() => onMarkDone(step.id)}>Mark done</MorphyButton>
            </div>
          </div>)}
          {!item.cancelled && item.day ? open
            ? <form className={styles.outcomeForm} onSubmit={event => { event.preventDefault(); void save(item.event); }}>
              <Input autoFocus aria-label="Meeting outcome" maxLength={320} value={draft} onChange={event => setDraft(event.target.value)} />
              <MorphyButton type="submit" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.primary}`} disabled={saving || !draft.trim()}>Save outcome</MorphyButton>
              <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${styles.pill} ${styles.soft}`} onClick={() => setEditing(null)}>Cancel</MorphyButton>
            </form>
            : <button type="button" className={styles.addOutcome} onClick={() => { setEditing(item.key); setDraft(outcome ?? ""); }}>{outcome ? "Edit outcome" : "+ Add outcome"}</button> : null}
          {item.cancelled && item.event.cancel_reason ? <div className={styles.block}><span className={styles.label}>Cancelled</span><p className={styles.noteText}>{item.event.cancel_reason}</p></div> : null}
        </div>
      </section>;
    })}
    {!entries.length ? <p className={styles.empty} role="status">{query ? "Nothing matches that search." : "No notes for this date."}</p> : null}
    {summary && isShown(row, entries) ? <section className={styles.summary} aria-label="Summary"><h3 className={styles.summaryTitle}>Summary</h3><p className={styles.noteText}>{summary}</p></section> : null}
    {rowFiles.includes("recording") && account ? <section className={styles.files} aria-label="Recording">
      <CalendarMeetingFiles userId={userId} account={account} event={row.event} date={row.day} zone={zone} kind="recording" getIdToken={getIdToken}
        getVaultOwnerToken={getVaultOwnerToken} />
    </section> : null}
    {rowFiles.includes("notes") && account && focus !== "recording" ? <section className={styles.files} aria-label="Meeting notes">
      <CalendarMeetingFiles userId={userId} account={account} event={row.event} date={row.day} zone={zone} kind="notes" getIdToken={getIdToken}
        getVaultOwnerToken={getVaultOwnerToken} />
    </section> : null}
  </InsightsFrame>;
}

function isShown(row: PastRow, entries: Entry[]) {
  return entries.some(entry => entry.row.key === row.key);
}
