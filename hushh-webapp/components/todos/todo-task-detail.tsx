"use client";

import { useCallback, useLayoutEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { ScheduledRunActions, ScheduledRunInformation, runSummary, type useScheduledTasksModel } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { AgentRunResult } from "@/components/scheduled-tasks/agent-run-result";
import { ScheduledRunApprovalDialog } from "@/components/scheduled-tasks/scheduled-run-approval-dialog";
import { CalendarClock, CalendarDays, Check, ChevronLeft, ClipboardList, Pencil, RefreshCw, Trash2 } from "@/components/icons";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { Button } from "@/components/ui/button";
import { CARD_SURFACE } from "@hushh/morphy/tokens/surfaces";
import { cn } from "@/lib/utils";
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
  const isDone = task.status === "done";
  return (
    <section
      aria-label="Task details"
      data-one-type-scale="16-14-12"
      className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 pb-36 pt-2 sm:px-6"
    >
      <header className="flex items-center">
        <button
          type="button"
          data-one-type-role="action"
          className="inline-flex min-h-11 items-center gap-1 rounded-[8px] px-1 text-one-action font-medium text-[color:var(--app-accent-deep)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)] disabled:pointer-events-none disabled:opacity-50 dark:text-[color:var(--app-accent)]"
          disabled={busy}
          onClick={onBack}
          aria-label="Back to tasks"
        >
          <ChevronLeft className="size-4 shrink-0" aria-hidden="true" />
          Tasks
        </button>
      </header>

      <SurfaceCard className="space-y-3 p-5 sm:p-6">
        {renaming && onRename ? (
          <form
            className="space-y-3"
            onSubmit={event => {
              event.preventDefault();
              if (!busy && name.trim()) void onRename(task, name.trim()).then(saved => { if (saved) setRenaming(false); });
            }}
          >
            <Input
              autoFocus
              aria-label="Task name"
              className="h-11"
              maxLength={240}
              value={name}
              disabled={busy}
              onChange={event => setName(event.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button type="button" size="action" variant="secondary" disabled={busy} onClick={() => setRenaming(false)}>
                Cancel
              </Button>
              <Button type="submit" size="flow" disabled={busy || !name.trim()}>
                Save
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex items-start justify-between gap-3">
            <h3 data-one-type-role="title" className="min-w-0 flex-1 break-words text-one-title font-semibold tracking-[-0.018em] text-foreground">
              {task.title}
            </h3>
            <span
              data-one-type-role="caption"
              className={cn(
                "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-one-caption font-semibold",
                isDone
                  ? "bg-[color:var(--app-success-tint)] text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]"
                  : "bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 rounded-full",
                  isDone
                    ? "bg-[color:var(--app-success-deep)] dark:bg-[color:var(--app-success-bright)]"
                    : "bg-[color:var(--app-accent)]",
                )}
              />
              {isDone ? "Completed" : "To do"}
            </span>
          </div>
        )}

        {date || time || task.sourceAgent ? (
          <div data-one-type-role="caption" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-one-caption text-[color:var(--app-secondary-label)]">
            {date || time ? <span>{[date, time].filter(Boolean).join(" · ")}</span> : null}
            {task.sourceAgent ? (
              <span className="inline-flex items-center gap-1.5">
                {task.sourceAgent === "calendar"
                  ? <CalendarDays className="size-3.5 shrink-0" aria-hidden="true" />
                  : <ClipboardList className="size-3.5 shrink-0" aria-hidden="true" />}
                {TODO_SOURCE_LABELS[task.sourceAgent]}
              </span>
            ) : null}
          </div>
        ) : null}

        <p role="status" className="sr-only">{isDone ? "Completed" : "To do"}</p>

        {task.notes ? (
          <div className="space-y-1.5 border-t border-border/70 pt-3">
            <h4 data-one-type-role="heading" className="text-one-heading font-semibold text-foreground">
              {task.sourceAgent === "calendar" ? "About the meeting" : "About this task"}
            </h4>
            <p data-one-type-role="body" className="whitespace-pre-wrap break-words text-one-body text-[color:var(--app-secondary-label)]">
              {task.notes}
            </p>
          </div>
        ) : null}
      </SurfaceCard>

      <footer className="space-y-2.5">
        {error ? <p role="alert" data-one-type-role="caption" className="text-one-caption text-destructive">{error}</p> : null}
        <div className="flex flex-wrap items-center gap-2.5 sm:flex-nowrap">
          <Button
            type="button"
            size="flow"
            className="min-h-11 flex-1 justify-center rounded-full"
            disabled={busy}
            onClick={() => onToggle(task, !isDone)}
          >
            <Check className="size-4 shrink-0" aria-hidden="true" />
            {isDone ? "Mark as not completed" : "Mark as completed"}
          </Button>
          {onRename && task.type === "manual" ? (
            <Button
              type="button"
              variant="secondary"
              size="flow"
              className="min-h-11 flex-1 justify-center rounded-full bg-[color:var(--app-card-surface-default-solid)]"
              disabled={busy}
              onClick={() => { setName(task.title); setRenaming(true); }}
            >
              <Pencil className="size-4 shrink-0" aria-hidden="true" />
              Rename
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="flow"
            disabled={busy}
            onClick={() => onRemove(task)}
            className={cn(
              CARD_SURFACE,
              "ui-text-button-label h-11 min-h-11 flex-1 justify-center rounded-full text-destructive hover:bg-destructive/10 hover:text-destructive",
            )}
          >
            <Trash2 className="size-4 shrink-0" aria-hidden="true" />
            Remove task
          </Button>
        </div>
      </footer>
    </section>
  );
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
