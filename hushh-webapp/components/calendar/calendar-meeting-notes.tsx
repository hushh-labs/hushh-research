"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { FileText } from "@/components/icons";
import type { MeetingFollowup, TodoItem } from "@/lib/todos/todo-list-model";
import type { MeetingWorkspace, WorkspaceFollowup } from "@/lib/calendar/calendar-schedule-reads";
import type { FollowupTask, ScheduleTaskActions } from "@/lib/calendar/use-schedule-tasks";
import styles from "./calendar-meeting-workspace.module.css";

/** The id a follow-up is kept under: the one it already has, or one named by the obligation itself. */
export function followupTaskId(item: Pick<WorkspaceFollowup, "ref" | "known">): string {
  return item.known ? item.ref : `calendar_followup_${item.ref}`;
}

function evidence(item: WorkspaceFollowup, series: string): MeetingFollowup {
  const source = item.source;
  return { series, occurrenceRef: source.occurrence_ref, artifactRef: source.artifact_ref, revision: source.revision, passageId: source.passage_id,
    start: source.start, end: source.end, date: source.date, quote: item.quote, ownerQuote: item.owner_quote, dueWording: item.due_wording };
}

function weekday(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long" }).format(new Date(`${date}T12:00:00Z`));
}
function shortDate(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00Z`));
}

/** Follow-ups from notes this recent are kept as tasks; older notes are shown but only kept once the owner acts on them. */
const KEEP_WITHIN_DAYS = 30;

export function CalendarMeetingNotes({ workspace, status, series, today, tracked, actions, onOpenDate }: {
  workspace: MeetingWorkspace | null; status: "loading" | "ready" | "unavailable"; series: string; today: string;
  tracked: FollowupTask[]; actions: ScheduleTaskActions | null; onOpenDate: (date: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const keeping = useRef(new Set<string>());
  const findings = workspace?.developments ?? null;
  const followups = useMemo(() => findings?.followups ?? [], [findings]);

  // Keep a follow-up the notes assigned to the owner, once. Never reopens one already finished.
  useEffect(() => {
    if (!actions || !followups.length) return;
    const cutoff = Date.parse(`${today}T00:00:00Z`) - KEEP_WITHIN_DAYS * 86_400_000;
    void (async () => {
      for (const item of followups) {
        const id = followupTaskId(item);
        if (tracked.some(task => task.id === id) || keeping.current.has(id) || Date.parse(`${item.source.date}T00:00:00Z`) < cutoff) continue;
        keeping.current.add(id);
        try { await actions.trackFollowup({ id, title: item.text, followup: evidence(item, series) }); } catch { keeping.current.delete(id); }
      }
    })();
  }, [actions, followups, tracked, series, today]);

  if (status === "loading") return <p className={styles.empty} role="status">Reading the notes…</p>;
  if (!workspace) return status === "unavailable" ? <p className={styles.empty} role="status">These notes could not be read right now.</p> : null;
  const earliest = findings?.changes.map(change => change.earlier.source.date).sort()[0];
  const label = earliest ? `Since ${weekday(earliest)}` : "Meeting notes";
  const markDone = async (item: WorkspaceFollowup) => {
    if (!actions) return;
    const id = followupTaskId(item);
    setBusy(id); setFailed(null);
    try { await actions.completeFollowup({ id, title: item.text, followup: evidence(item, series) }); }
    catch { setFailed("This could not be saved. Try again."); }
    finally { setBusy(null); }
  };
  const doneIds = new Set(tracked.filter(task => task.done).map(task => task.id));
  return <section className={styles.summary} aria-label="Meeting notes">
    <div className={styles.summaryLabel}><FileText aria-hidden /><span>{label}</span></div>
    {findings?.lead ? <p className={styles.decision}>{findings.lead.text}</p> : null}
    {followups.map(item => {
      const done = doneIds.has(followupTaskId(item));
      return <div className={styles.task} key={item.ref}>
        <div><span className={styles.fieldLabel}>{done ? "Completed" : "Your follow-up"}</span>
          <p>{item.text}</p>{item.due_wording && !item.text.toLowerCase().includes(item.due_wording.toLowerCase()) ? <span className={styles.fieldLabel}>{item.due_wording}</span> : null}</div>
        {!done && actions ? <button type="button" disabled={busy === followupTaskId(item)} onClick={() => void markDone(item)}>Mark done</button> : null}
      </div>;
    })}
    {failed ? <p role="alert" className={styles.empty}>{failed}</p> : null}
    {workspace.has_notes && workspace.developments === null ? <p className={styles.empty} role="status">One could not read these notes into findings right now.</p> : null}
    {findings?.changes.length ? <details className={styles.thread}><summary>How this changed</summary><ol>
      {findings.changes.map((change, index) => <li key={index}>
        <button type="button" onClick={() => onOpenDate(change.earlier.source.date)}>{shortDate(change.earlier.source.date)}</button><p>{change.earlier.quote}</p>
        <button type="button" onClick={() => onOpenDate(change.source.date)}>{shortDate(change.source.date)}</button><p>{change.text}</p>
      </li>)}</ol></details> : null}
    {workspace.original ? <details className={styles.source}><summary>Original notes</summary>
      <div className={styles.document}>{workspace.original.text.split(/\n\s*\n/).filter(part => part.trim()).slice(0, 200).map((part, index) => <p key={index}>{part.trim()}</p>)}</div></details> : null}
  </section>;
}

export type { TodoItem };
