"use client";

import { useCallback, useLayoutEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { ScheduledRunActions, ScheduledRunInformation, runSummary, type useScheduledTasksModel } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { AgentRunResult } from "@/components/scheduled-tasks/agent-run-result";
import { ScheduledRunApprovalDialog } from "@/components/scheduled-tasks/scheduled-run-approval-dialog";
import { CalendarClock, CalendarDays, ChevronLeft, ClipboardList, RefreshCw } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { ONE_TASK_TEMPLATE, areScheduledTasksAvailable, type ScheduledRun, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";
import { normalizeTodoDate, TODO_SOURCE_LABELS, type TodoItem } from "@/lib/todos/todo-list-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import { groupByDate } from "./todo-list-presentation";
import styles from "./todo-workspace.module.css";
import { Input } from "@/components/ui/input";

/** One detail view; mutations keep their existing encrypted persistence owner. */
export function TodoTaskDetail({ task, busy, error, onBack, onToggle, onRemove, onRename, onDetailBackChange }: {
  task: TodoItem; busy: boolean; onBack: () => void;
  error?: string | null;
  onToggle: (task: TodoItem, complete: boolean) => void;
  onRemove: (task: TodoItem) => void;
  onRename?: (task: TodoItem, title: string) => Promise<boolean>;
  onDetailBackChange?: (handler: (() => boolean) | null) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(task.title);
  const pathname = usePathname() ?? "/one/todos";
  const date = normalizeTodoDate(task.date) ? groupByDate([task])[0]?.label : null;
  const time = task.time ? formatLocalDateTime(`1970-01-01T${task.time}:00`, { hour: "numeric", minute: "2-digit", hour12: true }) : null;
  const back = useCallback(() => {
    if (busy) return true;
    if (renaming) setRenaming(false);
    else onBack();
    return true;
  }, [busy, onBack, renaming]);
  useBackLayer(pathname, renaming ? 3 : 2, back);
  useLayoutEffect(() => {
    onDetailBackChange?.(back);
    return () => onDetailBackChange?.(null);
  }, [onDetailBackChange, back]);
  return <section aria-label="Task details" data-one-type-scale="16-14-12" className={styles.detail}>
    <header className={styles.detailHeader}><button type="button" data-one-type-role="action" className={styles.back} disabled={busy} onClick={onBack} aria-label="Back to tasks"><ChevronLeft aria-hidden /> To-do</button></header>
    <div className={styles.detailBody}>
      {renaming && onRename ? <form className="space-y-2" onSubmit={event => {
        event.preventDefault();
        if (!busy && name.trim()) void onRename(task, name.trim()).then(saved => { if (saved) setRenaming(false); });
      }}>
        <Input autoFocus aria-label="Task name" maxLength={240} value={name} disabled={busy} onChange={event => setName(event.target.value)} />
        <div className="flex gap-2"><Button type="submit" disabled={busy || !name.trim()}>Save</Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setRenaming(false)}>Cancel</Button></div>
      </form> : <h3 data-one-type-role="title" className={styles.detailTitle}>{task.title}</h3>}
      {date || time ? <p data-one-type-role="caption" className={styles.detailMeta}>{[date, time].filter(Boolean).join(" · ")}</p> : null}
      {task.sourceAgent ? <div data-one-type-role="caption" className={styles.sourceLabels}><span>{task.sourceAgent === "calendar" ? <CalendarDays aria-hidden /> : <ClipboardList aria-hidden />}{TODO_SOURCE_LABELS[task.sourceAgent]}</span></div> : null}
      <div className={styles.divider} />
      <p role="status" className="sr-only">{task.status === "done" ? "Completed" : "To do"}</p>
      {task.notes ? <div className={styles.information}><h4 data-one-type-role="heading">{task.sourceAgent === "calendar" ? "About the meeting" : "About this task"}</h4><p data-one-type-role="body">{task.notes}</p></div> : null}
    </div>
    <footer className={styles.detailFooter}>
      {error ? <p role="alert" data-one-type-role="caption" className="text-one-caption text-destructive">{error}</p> : null}
      <button type="button" data-one-type-role="action" className={styles.primary} disabled={busy} onClick={() => onToggle(task, task.status !== "done")}>{task.status === "done" ? "Mark as not completed" : "Mark as completed"}</button>
      {onRename && task.type === "manual" ? <Button variant="ghost" disabled={busy} onClick={() => { setName(task.title); setRenaming(true); }}>Rename</Button> : null}
      <button type="button" data-one-type-role="action" className={styles.remove} disabled={busy} onClick={() => onRemove(task)}>Remove task</button>
    </footer>
  </section>;
}

export function TodoScheduledRunDetail({ task, occurrenceId, model, vaultOwnerToken, onBack }: {
  task: ScheduledTask | undefined;
  occurrenceId?: string | null;
  model: ReturnType<typeof useScheduledTasksModel>;
  vaultOwnerToken: string | null;
  onBack: () => void;
}) {
  const [reviewOpen, setReviewOpen] = useState(false);
  const busy = Boolean(model.busy);
  const back = useCallback(() => {
    if (!busy) onBack();
    return true;
  }, [busy, onBack]);
  useBackLayer(ROUTES.ONE_TASKS, 2, back);
  const client = model.client;
  const linkedRun = occurrenceId
    ? task?.last_run?.id === occurrenceId ? task.last_run : task?.recent_runs?.find(run => run.id === occurrenceId)
    : null;
  // A notice about an agent update names a run that never started. Show the schedule itself,
  // and keep showing it once the owner has approved it.
  const onHold = !linkedRun && task?.state === "needs_review" && !task.review_available;
  const [openedOnHold, setOpenedOnHold] = useState(false);
  if (onHold && !openedOnHold) setOpenedOnHold(true);
  const showSchedule = !occurrenceId || onHold || openedOnHold;
  const canReview = task?.capability === ONE_TASK_TEMPLATE && task.state === "needs_review" &&
    task.last_run?.state === "needs_review" && task.review_available &&
    (!occurrenceId || occurrenceId === task.last_run.id) &&
    areScheduledTasksAvailable();
  const renderResult = task?.capability === ONE_TASK_TEMPLATE && client && areScheduledTasksAvailable()
    ? (run: ScheduledRun) => run.id && (run.state === "completed" || run.state === "failed") && (
      <AgentRunResult key={run.id} client={client} task={task} occurrenceId={run.id} className={styles.information} />
    ) : undefined;

  return (
    <section aria-label="Scheduled run details" className={styles.detail}>
      <header className={styles.detailHeader}>
        <button type="button" className={styles.back} disabled={busy} onClick={onBack} aria-label="Back to tasks">
          <ChevronLeft aria-hidden /> Tasks
        </button>
        <Button
          variant="plain"
          size="icon-touch"
          className="ml-auto"
          aria-label="Refresh scheduled run"
          title="Refresh scheduled run"
          disabled={busy || model.checking}
          onClick={model.refresh}
        >
          <RefreshCw className="size-4" aria-hidden="true" />
        </Button>
      </header>
      <div className={styles.detailBody}>
        <h3 className={styles.detailTitle}>{task?.title ?? "Scheduled run"}</h3>
        {task ? (
          <>
            <div className={styles.sourceLabels}><span><CalendarClock aria-hidden /> Scheduled run</span></div>
            <div className={styles.divider} />
            <div className={styles.detailMeta}>
              {!showSchedule ? linkedRun ? (
                <>
                  <p>{runSummary(linkedRun)}</p>
                  {renderResult?.(linkedRun)}
                </>
              ) : <p role="status">This run is no longer available.</p>
                : <ScheduledRunInformation task={task} renderResult={renderResult} />}
            </div>
          </>
        ) : (
          <p role="status" className={styles.detailMeta}>
            {model.message || model.placementMessage || (model.status ? "This scheduled task is unavailable." : "Loading scheduled work…")}
          </p>
        )}
      </div>
      {task && (
        <footer className={styles.detailFooter}>
          {canReview && client && (
            <Button disabled={busy || model.checking} onClick={() => setReviewOpen(true)}>Review action</Button>
          )}
          {showSchedule && <ScheduledRunActions task={task} model={model} />}
        </footer>
      )}
      {reviewOpen && canReview && task && client && (
        <ScheduledRunApprovalDialog
          key={`${task.id}:${task.revision}`}
          task={task}
          client={client}
          vaultOwnerToken={vaultOwnerToken}
          onExit={() => { setReviewOpen(false); model.refresh(); }}
        />
      )}
    </section>
  );
}
