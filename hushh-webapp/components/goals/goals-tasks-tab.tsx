"use client";

import { useCallback, useMemo, useState } from "react";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText } from "@/components/app-ui/typography";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Button as ActionButton } from "@/components/ui/button";
import { Check, ChevronDown, ChevronRight } from "@/components/icons";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import { useAuth } from "@/hooks/use-auth";
import type { Goal } from "@/lib/goals/goal-model";
import { addDaysIso, formatGoalDayMonth } from "@/lib/goals/goal-presentation";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import {
  TodoListPkmService,
  TODO_SOURCE_LABELS,
  type TodoItem,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";
import { useTodoLiveTasks } from "@/lib/todos/use-todo-live-tasks";
import type { TaskCapability } from "@/lib/todos/task-suggestion-model";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { cn } from "@/lib/utils";
import { useClosingValue } from "./goal-form-sheet";
import { TaskEditorDialog, type TaskEditorValues } from "./task-editor-dialog";

const LIVE_SUGGESTION_CAPABILITIES: TaskCapability[] = ["calendar", "gmail"];

function formatDisplayTime(value: string | null): string | null {
  if (!value) return null;
  const match = /^(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return value.trim() || null;
  const hour24 = Number(match[1]);
  const minute = match[2];
  const suffix = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minute} ${suffix}`;
}

function sourceLabel(task: TodoItem): string | null {
  if (!task.sourceAgent) return null;
  return TODO_SOURCE_LABELS[task.sourceAgent] ?? null;
}

function sortPending(a: TodoItem, b: TodoItem): number {
  const dateA = a.date ?? "9999-12-31";
  const dateB = b.date ?? "9999-12-31";
  if (dateA !== dateB) return dateA.localeCompare(dateB);
  const timeA = a.time ?? "99:99";
  const timeB = b.time ?? "99:99";
  if (timeA !== timeB) return timeA.localeCompare(timeB);
  return a.title.localeCompare(b.title);
}

function TaskRow({
  task,
  subtitle,
  overdue,
  done,
  disabled,
  onToggle,
  onOpen,
}: {
  task: TodoItem;
  subtitle: string | null;
  overdue?: boolean;
  done?: boolean;
  disabled: boolean;
  onToggle: () => void;
  onOpen: () => void;
}) {
  return (
    <div className="flex items-center gap-1 px-3 py-2.5 first:rounded-t-[inherit] last:rounded-b-[inherit] sm:px-4">
      <ShellActionSurface
        role="checkbox"
        aria-checked={Boolean(done)}
        aria-label={done ? `Mark ${task.title} incomplete` : `Complete ${task.title}`}
        disabled={disabled}
        onClick={onToggle}
        className="group/task-check size-9 shrink-0 !border-transparent !bg-transparent !shadow-none hover:!bg-transparent"
      >
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-[20px] items-center justify-center rounded-full border-[1.75px] transition-colors",
            done
              ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
              : "border-foreground/25 text-transparent group-hover/task-check:border-[color:var(--app-accent)] dark:border-white/30",
          )}
        >
          {done ? <Check className="size-3" aria-hidden="true" /> : null}
        </span>
      </ShellActionSurface>

      <button
        type="button"
        disabled={disabled}
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-[8px] py-0.5 text-left transition-colors hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)] disabled:opacity-50"
      >
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block break-words text-[15px] font-medium leading-snug",
              done ? "text-[color:var(--app-secondary-label)] line-through" : "text-foreground",
            )}
          >
            {task.title}
          </span>
          {subtitle ? (
            <span
              className={cn(
                "mt-0.5 block truncate text-xs",
                overdue ? "font-medium text-destructive" : "text-[color:var(--app-secondary-label)]",
              )}
            >
              {subtitle}
            </span>
          ) : null}
        </span>
        <ChevronRight className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
      </button>
    </div>
  );
}

export function GoalsTasksTab({
  credentials,
  goals,
  tasks,
  onReload,
  readOnly = false,
}: {
  readOnly?: boolean;
  credentials: TodoWriteParams;
  goals: ReadonlyArray<Goal>;
  tasks: ReadonlyArray<TodoItem>;
  onReload: () => Promise<unknown>;
}) {
  const { user } = useAuth();
  const idTokenProvider = useCallback(async () => {
    if (!user) return "";
    return user.getIdToken();
  }, [user]);

  const liveTasks = useTodoLiveTasks({
    userId: credentials.userId,
    vaultOwnerToken: credentials.vaultOwnerToken,
    idTokenProvider: user ? idTokenProvider : null,
    enabled: Boolean(user) && !readOnly,
    tasks: tasks as TodoItem[],
    selectedCapabilities: LIVE_SUGGESTION_CAPABILITIES,
  });

  const [saving, setBusy] = useState(false);
  const busy = saving || readOnly;
  const [editorError, setEditorError] = useState<string | null>(null);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [editorState, setEditorState] = useState<{
    task: TodoItem | null;
    initialDraft?: { title: string; date?: string | null; time?: string | null } | null;
  } | null>(null);
  const editorSheet = useClosingValue(editorState);

  const todayIso = useMemo(() => addDaysIso(0), []);

  const goalByTaskId = useMemo(() => {
    const map = new Map<string, Goal>();
    for (const goal of goals) {
      if (goal.status === "deleted") continue;
      for (const taskId of goal.taskIds) {
        if (!map.has(taskId)) map.set(taskId, goal);
      }
    }
    return map;
  }, [goals]);

  const { overdueTasks, todayTasks, upcomingTasks, doneTasks } = useMemo(() => {
    const activeManual = tasks.filter((t) => t.status === "pending" && t.type === "manual");
    const completed = tasks
      .filter((t) => t.status === "done")
      .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt));

    const overdue: TodoItem[] = [];
    const today: TodoItem[] = [];
    const upcoming: TodoItem[] = [];

    for (const task of activeManual) {
      if (task.date && task.date < todayIso) {
        overdue.push(task);
      } else if (task.date && task.date > todayIso) {
        upcoming.push(task);
      } else {
        today.push(task);
      }
    }

    overdue.sort(sortPending);
    today.sort(sortPending);
    upcoming.sort(sortPending);

    return { overdueTasks: overdue, todayTasks: today, upcomingTasks: upcoming, doneTasks: completed };
  }, [tasks, todayIso]);

  const topSuggestion = useMemo(() => {
    const existingTitles = new Set(
      tasks
        .filter((t) => t.status !== "deleted")
        .map((t) => t.title.trim().toLocaleLowerCase()),
    );
    return (
      liveTasks.pending.find(
        (item) =>
          item.type === "automatic" &&
          !dismissedIds.has(item.id) &&
          !existingTitles.has(item.title.trim().toLocaleLowerCase()),
      ) ?? null
    );
  }, [dismissedIds, liveTasks.pending, tasks]);

  async function syncGoalLink(taskId: string, nextGoalId: string | null) {
    const previousGoal = goalByTaskId.get(taskId) ?? null;
    if (previousGoal?.id === nextGoalId) return;

    if (previousGoal) {
      await GoalsPkmService.setTaskLinks({
        ...credentials,
        confirmedByUser: true,
        goalId: previousGoal.id,
        expectedRevision: previousGoal.revision,
        taskIds: previousGoal.taskIds.filter((id) => id !== taskId),
      });
    }

    if (nextGoalId) {
      const targetGoal = goals.find((g) => g.id === nextGoalId && g.status !== "deleted");
      if (targetGoal && !targetGoal.taskIds.includes(taskId)) {
        await GoalsPkmService.setTaskLinks({
          ...credentials,
          confirmedByUser: true,
          goalId: targetGoal.id,
          expectedRevision: targetGoal.revision,
          taskIds: [...targetGoal.taskIds, taskId],
        });
      }
    }
  }

  async function handleToggle(task: TodoItem) {
    if (busy) return;
    setBusy(true);
    try {
      const nextStatus = task.status === "done" ? "pending" : "done";
      const result = await TodoListPkmService.setStatus({
        ...credentials,
        task,
        status: nextStatus,
        expectedRevision: task.revision,
      });
      if (result.success) {
        await onReload();
      } else {
        morphyToast.error("Couldn’t update task. Try again.");
      }
    } catch {
      morphyToast.error("Couldn’t update task. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEditor(values: TaskEditorValues): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setEditorError(null);
    try {
      const editing = editorState?.task ?? null;
      if (editing) {
        const result = await TodoListPkmService.update({
          ...credentials,
          taskId: editing.id,
          update: {
            title: values.title,
            date: values.date,
            time: values.time,
          },
          expectedRevision: editing.revision,
        });
        if (!result.success) {
          setEditorError("Couldn’t save changes. Refresh and try again.");
          return false;
        }
        await syncGoalLink(editing.id, values.linkedGoalId);
        await onReload();
        morphyToast.success("Task updated.");
        return true;
      }

      const { task: created, result } = await TodoListPkmService.create(
        {
          title: values.title,
          type: "manual",
          date: values.date,
          time: values.time,
        },
        credentials,
      );
      if (!result.success) {
        setEditorError("Couldn’t create task. Try again.");
        return false;
      }
      if (values.linkedGoalId) {
        await syncGoalLink(created.id, values.linkedGoalId);
      }
      await onReload();
      morphyToast.success("Task added.");
      return true;
    } catch {
      setEditorError("Couldn’t save task. Check the details and try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(task: TodoItem): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setEditorError(null);
    try {
      const result = await TodoListPkmService.remove({ ...credentials, task });
      if (!result.success) {
        setEditorError("Couldn’t delete task. Try again.");
        return false;
      }
      await onReload();
      morphyToast.success("Task deleted.");
      return true;
    } catch {
      setEditorError("Couldn’t delete task. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleAddSuggestion(item: TodoItem) {
    if (busy) return;
    setBusy(true);
    try {
      const { result } = await TodoListPkmService.create(
        {
          title: item.title,
          type: "manual",
          date: item.date ?? todayIso,
          time: item.time,
        },
        credentials,
      );
      if (result.success) {
        setDismissedIds((prev) => new Set(prev).add(item.id));
        await onReload();
        morphyToast.success("Task added.");
      } else {
        morphyToast.error("Couldn’t add suggestion.");
      }
    } catch {
      morphyToast.error("Couldn’t add suggestion.");
    } finally {
      setBusy(false);
    }
  }

  function taskSubtitle(task: TodoItem, mode: "today" | "overdue" | "upcoming" | "done"): string | null {
    const parts: string[] = [];
    if (mode === "today") {
      const t = formatDisplayTime(task.time);
      if (t) parts.push(t);
      const src = sourceLabel(task);
      const linked = goalByTaskId.get(task.id);
      if (linked) parts.push(linked.title);
      else if (src) parts.push(src);
    } else {
      if (task.date) parts.push(formatGoalDayMonth(task.date));
      if (mode === "overdue" || mode === "upcoming") {
        const t = formatDisplayTime(task.time);
        if (t) parts.push(t);
      }
      const linked = goalByTaskId.get(task.id);
      if (linked) parts.push(linked.title);
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  }

  const hasPending = todayTasks.length > 0 || overdueTasks.length > 0 || upcomingTasks.length > 0;

  return (
    <div className="space-y-5">
      <section aria-label="Today" className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-foreground">
              Today
            </h2>
            {todayTasks.length > 0 ? (
              <span className="text-sm font-medium tabular-nums text-[color:var(--app-secondary-label)]">
                {todayTasks.length}
              </span>
            ) : null}
          </div>
          <ActionButton
            type="button"
            size="compact"
            disabled={busy}
            onClick={() => {
              setEditorError(null);
              setEditorState({ task: null });
            }}
          >
            New task
          </ActionButton>
        </div>

        {todayTasks.length > 0 ? (
          <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
            {todayTasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                subtitle={taskSubtitle(task, "today")}
                disabled={busy}
                onToggle={() => void handleToggle(task)}
                onOpen={() => {
                  setEditorError(null);
                  setEditorState({ task });
                }}
              />
            ))}
          </SurfaceCard>
        ) : !hasPending ? (
          <SurfaceCard className="!overflow-hidden p-5 text-center sm:p-6">
            <p className="text-base font-semibold text-foreground">Add your first task</p>
            <HelperText className="mt-1">Keep daily steps and goal tasks in one place.</HelperText>
          </SurfaceCard>
        ) : null}
      </section>

      {overdueTasks.length > 0 ? (
        <section aria-label="Overdue" className="space-y-2">
          <h2 className="px-1 text-[15px] font-semibold tracking-[-0.01em] text-foreground">
            Overdue
          </h2>
          <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
            {overdueTasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                subtitle={taskSubtitle(task, "overdue")}
                overdue
                disabled={busy}
                onToggle={() => void handleToggle(task)}
                onOpen={() => {
                  setEditorError(null);
                  setEditorState({ task });
                }}
              />
            ))}
          </SurfaceCard>
        </section>
      ) : null}

      {topSuggestion ? (
        <SurfaceCard className="gap-0 !overflow-hidden p-0">
          <div className="space-y-3 p-4 sm:px-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <HushhMark className="size-5 shrink-0" />
                <span className="text-xs font-semibold text-foreground">From One</span>
              </div>
              {sourceLabel(topSuggestion) ? (
                <span className="text-xs text-[color:var(--app-secondary-label)]">
                  {sourceLabel(topSuggestion)}
                </span>
              ) : null}
            </div>
            <p className="text-[15px] font-semibold leading-snug text-foreground">
              {topSuggestion.title}
            </p>
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <div className="flex items-center gap-2">
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="compact"
                  disabled={busy}
                  onClick={() => void handleAddSuggestion(topSuggestion)}
                  className="bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] hover:bg-[color:var(--app-accent-tint)]/80 dark:text-[color:var(--app-accent)]"
                >
                  Add
                </ActionButton>
                <ActionButton
                  type="button"
                  variant="plain"
                  size="compact"
                  disabled={busy}
                  onClick={() => {
                    setEditorError(null);
                    setEditorState({
                      task: null,
                      initialDraft: {
                        title: topSuggestion.title,
                        date: topSuggestion.date ?? todayIso,
                        time: topSuggestion.time,
                      },
                    });
                  }}
                  className="text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
                >
                  Review
                </ActionButton>
              </div>
              <ActionButton
                type="button"
                variant="plain"
                size="compact"
                disabled={busy}
                onClick={() => setDismissedIds((prev) => new Set(prev).add(topSuggestion.id))}
                className="text-[color:var(--app-secondary-label)]"
              >
                Dismiss
              </ActionButton>
            </div>
          </div>
        </SurfaceCard>
      ) : null}

      {upcomingTasks.length > 0 ? (
        <section aria-label="Upcoming" className="space-y-2">
          <h2 className="px-1 text-[15px] font-semibold tracking-[-0.01em] text-foreground">
            Upcoming
          </h2>
          <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
            {upcomingTasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                subtitle={taskSubtitle(task, "upcoming")}
                disabled={busy}
                onToggle={() => void handleToggle(task)}
                onOpen={() => {
                  setEditorError(null);
                  setEditorState({ task });
                }}
              />
            ))}
          </SurfaceCard>
        </section>
      ) : null}

      {doneTasks.length > 0 ? (
        <section aria-label="Done" className="space-y-2">
          <button
            type="button"
            aria-expanded={doneExpanded}
            onClick={() => setDoneExpanded((prev) => !prev)}
            className="flex w-full items-center gap-2 rounded-[8px] px-1 py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
          >
            <span className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">
              Done
            </span>
            <span className="text-sm font-medium tabular-nums text-[color:var(--app-secondary-label)]">
              {doneTasks.length}
            </span>
            <ChevronDown
              className={cn(
                "ml-auto size-4 text-[color:var(--app-secondary-label)] transition-transform duration-150 motion-reduce:transition-none",
                doneExpanded && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>
          {doneExpanded ? (
            <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
              {doneTasks.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  subtitle={taskSubtitle(task, "done")}
                  done
                  disabled={busy}
                  onToggle={() => void handleToggle(task)}
                  onOpen={() => {
                    setEditorError(null);
                    setEditorState({ task });
                  }}
                />
              ))}
            </SurfaceCard>
          ) : null}
        </section>
      ) : null}

      {editorSheet.shown ? (
        <TaskEditorDialog
          key={editorSheet.visit}
          open={editorSheet.open}
          task={editorSheet.shown.task}
          initialDraft={editorSheet.shown.initialDraft}
          initialGoalId={editorSheet.shown.task ? (goalByTaskId.get(editorSheet.shown.task.id)?.id ?? null) : null}
          goals={goals}
          saving={busy}
          error={editorError}
          onSave={handleSaveEditor}
          onDelete={handleDelete}
          onClose={() => {
            if (!busy) {
              setEditorState(null);
              setEditorError(null);
            }
          }}
        />
      ) : null}
    </div>
  );
}
