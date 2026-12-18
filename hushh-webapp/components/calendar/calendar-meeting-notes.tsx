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

/** The proof a kept follow-up carries: where in the notes the owner was given the step. */
export function followupEvidence(item: WorkspaceFollowup, series: string): MeetingFollowup {
  const source = item.source;
  return { series, occurrenceRef: source.occurrence_ref, artifactRef: source.artifact_ref, revision: source.revision, passageId: source.passage_id,
    start: source.start, end: source.end, date: source.date, quote: item.quote, ownerQuote: item.owner_quote, dueWording: item.due_wording };
}

function weekday(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long" }).format(new Date(`${date}T12:00:00Z`));
}

/** Follow-ups from notes this recent are kept as tasks; older notes are shown but only kept once the owner acts on them. */
const KEEP_WITHIN_DAYS = 30;

/**
 * What the selected occurrence's notes say, in a line or two, and the follow-up they assign to the owner.
 * Both come from One's cited findings and are shown only when the notes support them: with nothing clear
 * to say, nothing is said, and a follow-up appears only when the notes name the signed-in person.
 */
export function CalendarMeetingNotes({ workspace, status, series, today, tracked, actions }: {
  workspace: MeetingWorkspace | null; status: "loading" | "ready" | "unavailable"; series: string; today: string;
  tracked: FollowupTask[]; actions: ScheduleTaskActions | null;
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
        try { await actions.trackFollowup({ id, title: item.text, followup: followupEvidence(item, series) }); } catch { keeping.current.delete(id); }
      }
    })();
  }, [actions, followups, tracked, series, today]);

  if (status === "loading") return <p className={styles.empty} role="status">Reading the notes…</p>;
  if (!workspace) return status === "unavailable" ? <p className={styles.empty} role="status">These notes could not be read right now.</p> : null;
  // A change since an earlier occurrence is the most useful line when there is one; otherwise the decision.
  const change = findings?.changes[0];
  const headline = change?.text ?? findings?.lead?.text ?? null;
  const label = change ? `Since ${weekday(change.earlier.source.date)}` : "Meeting notes";
  const markDone = async (item: WorkspaceFollowup) => {
    if (!actions) return;
    const id = followupTaskId(item);
    setBusy(id); setFailed(null);
    try { await actions.completeFollowup({ id, title: item.text, followup: followupEvidence(item, series) }); }
    catch { setFailed("This could not be saved. Try again."); }
    finally { setBusy(null); }
  };
  const doneIds = new Set(tracked.filter(task => task.done).map(task => task.id));
  const open = followups.filter(item => !doneIds.has(followupTaskId(item)));
  return <section className={styles.summary} aria-label="Meeting notes">
    {headline ? <>
      <div className={styles.summaryLabel}><FileText aria-hidden /><span>{label}</span></div>
      <p className={styles.decision}>{headline}</p>
    </> : null}
    {open.map(item => <div className={styles.task} key={item.ref}>
      <div><span className={styles.fieldLabel}>Your follow-up</span>
        <p>{item.text}</p>{item.due_wording && !item.text.toLowerCase().includes(item.due_wording.toLowerCase()) ? <span className={styles.fieldLabel}>{item.due_wording}</span> : null}</div>
      {actions ? <button type="button" disabled={busy === followupTaskId(item)} onClick={() => void markDone(item)}>Mark done</button> : null}
    </div>)}
    {failed ? <p role="alert" className={styles.empty}>{failed}</p> : null}
    {workspace.has_notes && workspace.developments === null ? <p className={styles.empty} role="status">A summary isn’t available right now.</p> : null}
  </section>;
}

export type { TodoItem };
