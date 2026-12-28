"use client";

import { useRef, type PointerEvent as ReactPointerEvent } from "react";
import Link from "next/link";
import { Calendar, Check, ClipboardCheck, Clock, ExternalLink, Mail, RotateCcw, Trash2 } from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import {
  CaptionText,
  HelperText,
  MediumRowLabel,
  SectionLabel,
} from "@/components/app-ui/typography";
import { goalHref } from "@/lib/goals/goal-navigation";
import { normalizeTodoDate, taskSort, TODO_SOURCE_LABELS, type TodoItem } from "@/lib/todos/todo-list-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import { cn } from "@/lib/utils";

/** Shared presentation and gestures only. The workspace/preview supplies all
 * read and mutation owners; importing a row never initializes a workspace. */
type DateGroup = {
  id: string;
  label: string;
  overdue: boolean;
  tasks: TodoItem[];
};

export function localDateKey(value: Date): string {
  return [
    value.getFullYear(),
    String(value.getMonth() + 1).padStart(2, "0"),
    String(value.getDate()).padStart(2, "0"),
  ].join("-");
}

function isSameLocalDay(left: Date, right: Date): boolean {
  return localDateKey(left) === localDateKey(right);
}

function dateFromKey(value: string | null): Date | null {
  const key = normalizeTodoDate(value);
  if (!key) return null;
  const date = new Date(`${key}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDateLabel(value: string | null): string {
  const date = dateFromKey(value);
  if (!date) return "No date";
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  if (isSameLocalDay(date, today)) return "Today";
  if (isSameLocalDay(date, tomorrow)) return "Tomorrow";
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(date);
}

function isOverdue(task: TodoItem): boolean {
  const date = dateFromKey(task.date);
  if (!date || task.status !== "pending") return false;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return date < startOfToday;
}

export { taskSort } from "@/lib/todos/todo-list-model";

export function groupByDate(tasks: TodoItem[]): DateGroup[] {
  const groups = new Map<string, DateGroup>();
  for (const task of [...tasks].sort(taskSort)) {
    const date = normalizeTodoDate(task.date);
    const id = date ?? "anytime";
    const group = groups.get(id) ?? {
      id,
      label: date ? formatDateLabel(date) : "Any time",
      overdue: isOverdue(task),
      tasks: [],
    };
    group.tasks.push(task);
    group.overdue ||= isOverdue(task);
    groups.set(id, group);
  }
  return [...groups.values()].sort((left, right) => {
    if (left.id === "anytime") return -1;
    if (right.id === "anytime") return 1;
    return left.id.localeCompare(right.id);
  });
}

/** Undated and overdue items stay actionable Today; future items are Upcoming. */
export function groupTasksForWorkspace(tasks: TodoItem[]): DateGroup[] {
  const today = localDateKey(new Date());
  const groups: [DateGroup, DateGroup, DateGroup] = [
    { id: "today", label: "Today", overdue: false, tasks: [] },
    { id: "upcoming", label: "Upcoming", overdue: false, tasks: [] },
    { id: "done", label: "Done", overdue: false, tasks: [] },
  ];
  for (const task of [...tasks].sort(taskSort)) {
    const date = normalizeTodoDate(task.date);
    const group = task.status === "done" ? groups[2] : date && date > today ? groups[1] : groups[0];
    group.tasks.push(task);
  }
  return groups.filter(group => group.tasks.length);
}

function hapticTick(): void {
  if (typeof navigator !== "undefined" && "vibrate" in navigator) {
    navigator.vibrate(8);
  }
}

function CircularCheckbox({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  return (
    <ShellActionSurface
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      data-todo-action={checked ? "restore" : "complete"}
      disabled={disabled}
      onClick={() => {
        hapticTick();
        onChange();
      }}
      className="group/todo-check h-10 w-10 shrink-0 !border-transparent !bg-transparent !shadow-none hover:!bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)] disabled:cursor-wait"
    >
      {checked ? (
        <span
          aria-hidden="true"
          className="inline-flex size-[22px] items-center justify-center rounded-full border-[1.5px] border-[color:var(--app-accent)]/45 bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)] transition-colors group-hover/todo-check:border-[color:var(--app-accent)] group-hover/todo-check:bg-[color:var(--app-accent)] group-hover/todo-check:text-[color:var(--app-accent-fg)]"
        >
          <RotateCcw className="size-3" aria-hidden="true" />
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="inline-flex size-[22px] items-center justify-center rounded-full border-[1.5px] border-foreground/25 text-muted-foreground transition-colors group-hover/todo-check:border-[color:var(--app-accent)] group-hover/todo-check:bg-[color:var(--app-accent-tint)] group-hover/todo-check:text-[color:var(--app-accent)] dark:border-white/30"
        >
          <Check className="size-3.5" aria-hidden="true" />
        </span>
      )}
    </ShellActionSurface>
  );
}

function useRowSwipe({
  enabled,
  onComplete,
  onDelete,
}: {
  enabled: boolean;
  onComplete: () => void;
  onDelete: () => void;
}) {
  const start = useRef<{ x: number; y: number; pointerId: number } | null>(
    null,
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled || event.pointerType === "mouse") return;
    if ((event.target as HTMLElement).closest("button, a, input, textarea"))
      return;
    start.current = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const initial = start.current;
    start.current = null;
    if (!initial || initial.pointerId !== event.pointerId) return;
    const dx = event.clientX - initial.x;
    const dy = event.clientY - initial.y;
    if (Math.abs(dx) < 64 || Math.abs(dx) <= Math.abs(dy)) return;
    if (dx > 0) onComplete();
    else onDelete();
  };

  return {
    onPointerDown,
    onPointerUp,
    onPointerCancel: () => {
      start.current = null;
    },
  };
}

export function TodoRow({
  task,
  parentGoal,
  saving,
  readOnly = false,
  onToggle,
  onDelete,
  onOpen,
}: {
  task: TodoItem;
  parentGoal?: { id: string; title: string };
  saving: boolean;
  readOnly?: boolean;
  onToggle: (task: TodoItem, complete: boolean) => void;
  onDelete: (task: TodoItem, trigger?: HTMLButtonElement) => void;
  onOpen?: (task: TodoItem) => void;
}) {
  const swipe = useRowSwipe({
    enabled: !saving && !readOnly,
    onComplete: () => onToggle(task, true),
    onDelete: () => onDelete(task),
  });
  const source = task.sourceAgent;
  const time = task.time
    ? formatLocalDateTime(`1970-01-01T${task.time}:00`, {
        hour: "numeric",
        minute: "2-digit",
      })
    : source === "calendar" && task.date
      ? "All day"
      : null;

  return (
    <div data-todo-item={task.id}>
      <div
        data-no-route-swipe
        className="grid touch-pan-y grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 px-4 py-2"
        {...swipe}
      >
        <div className="min-w-0">
          <MediumRowLabel
            as={onOpen ? "div" : "h3"}
            data-profile-role="name"
            className={cn(
              "break-words [overflow-wrap:anywhere]",
              task.status === "done" && "text-muted-foreground line-through",
            )}
          >
            {onOpen ? (
              <button
                type="button"
                className="min-h-10 w-full rounded-md py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                disabled={saving}
                onClick={() => onOpen(task)}
              >
                {task.title}
              </button>
            ) : (
              <span className="block py-2">{task.title}</span>
            )}
          </MediumRowLabel>
          {parentGoal || time || source || task.link ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 pb-0.5">
              {parentGoal ? (
                <Link
                  href={goalHref(parentGoal.id)}
                  data-profile-role="description"
                  aria-label={`Goal: ${parentGoal.title}`}
                  className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full bg-[color:var(--app-neutral-fill)] px-2 py-0.5 text-one-caption font-medium text-[color:var(--app-secondary-label)] transition-colors hover:text-[color:var(--app-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-[color:var(--app-accent)]" aria-hidden="true" />
                  <span className="truncate">{parentGoal.title}</span>
                </Link>
              ) : null}
              {time ? (
                <CaptionText
                  data-profile-role="description"
                  className="inline-flex items-center gap-1 tabular-nums !text-[color:var(--app-secondary-label)]"
                >
                  <Clock className="size-3.5" aria-hidden="true" />
                  {time}
                </CaptionText>
              ) : null}
              {source ? (
                <CaptionText data-profile-role="description" className="inline-flex items-center gap-1 !text-[color:var(--app-secondary-label)]">
                  {source === "calendar" ? (
                    <Calendar className="size-3.5" aria-hidden="true" />
                  ) : source === "gmail" ? (
                    <Mail className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ClipboardCheck className="size-3.5" aria-hidden="true" />
                  )}
                  {TODO_SOURCE_LABELS[source]}
                </CaptionText>
              ) : null}
              {task.link ? (
                task.link.startsWith("/") ? (
                  <Link
                    href={task.link}
                    data-profile-role="action"
                    data-todo-link-action="inline"
                    aria-label={`Open ${task.title}`}
                    className="inline-flex min-h-7 items-center gap-1 rounded-full px-1.5 py-0.5 text-[13px] font-medium leading-4 text-[color:var(--app-accent)] transition-opacity hover:opacity-80 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                  >
                    Open
                  </Link>
                ) : (
                  <a
                    href={task.link}
                    target="_blank"
                    rel="noreferrer"
                    data-profile-role="action"
                    data-todo-link-action="inline"
                    aria-label={`${source === "calendar" ? "Join" : "Open"} ${task.title}`}
                    className="inline-flex min-h-7 items-center gap-1 rounded-full px-1.5 py-0.5 text-[13px] font-medium leading-4 text-[color:var(--app-accent)] transition-opacity hover:opacity-80 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
                  >
                    {source === "calendar" ? "Join" : "Open"}
                    <ExternalLink
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                  </a>
                )
              ) : null}
            </div>
          ) : null}
          {task.notes ? (
            <HelperText as="p" data-profile-role="description" className="mt-0.5 break-words [overflow-wrap:anywhere]">
              {task.notes}
            </HelperText>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
          <CircularCheckbox
            checked={task.status === "done"}
            disabled={saving || readOnly}
            label={`Mark ${task.title} as ${task.status === "done" ? "not completed" : "completed"}`}
            onChange={() => onToggle(task, task.status !== "done")}
          />
          <ShellActionSurface
            className="h-10 w-10 shrink-0 !border-transparent !bg-transparent text-muted-foreground !shadow-none hover:!bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
            aria-label={`Delete ${task.title}`}
            onClick={(event) => onDelete(task, event.currentTarget)}
            disabled={saving || readOnly}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </ShellActionSurface>
        </div>
      </div>
    </div>
  );
}

export function TodoRows({
  tasks,
  goalByTaskId,
  savingTaskIds,
  readOnly = false,
  workspaceGroups = false,
  hideGroupHeaders = false,
  onToggle,
  onDelete,
  onOpen,
}: {
  tasks: TodoItem[];
  goalByTaskId?: ReadonlyMap<string, { id: string; title: string }>;
  workspaceGroups?: boolean;
  hideGroupHeaders?: boolean;
  savingTaskIds: ReadonlySet<string>;
  readOnly?: boolean;
  onToggle: (task: TodoItem, complete: boolean) => void;
  onDelete: (task: TodoItem, trigger?: HTMLButtonElement) => void;
  onOpen?: (task: TodoItem) => void;
}) {
  const groups = workspaceGroups ? groupTasksForWorkspace(tasks) : groupByDate(tasks);
  const anytimeGroup = groups.find((g) => g.id === "anytime");
  const datedGroups = groups.filter((g) => g.id !== "anytime");

  return (
    <div className="space-y-3" data-no-auto-fade="true">
      {anytimeGroup ? (
        <section
          key={anytimeGroup.id}
          aria-label={
            anytimeGroup.overdue
              ? `${anytimeGroup.label}, overdue`
              : anytimeGroup.label
          }
        >
          {!hideGroupHeaders ? (
            <div className="mb-2 flex items-center justify-between gap-3 px-1">
              <SectionLabel as="h2" data-profile-role="group-label" compact>
                <span
                  className={
                    anytimeGroup.overdue ? "text-destructive" : undefined
                  }
                >
                  {anytimeGroup.overdue
                    ? `${anytimeGroup.label} · Overdue`
                    : anytimeGroup.label}
                </span>
              </SectionLabel>
              <CaptionText data-profile-role="group-label" className="tabular-nums !text-[color:var(--app-secondary-label)]">
                {anytimeGroup.tasks.length}
              </CaptionText>
            </div>
          ) : null}
          <SurfaceInset className="divide-y divide-border/60 p-0">
            {anytimeGroup.tasks.map((task) => (
              <TodoRow
                key={task.id}
                task={task}
                parentGoal={goalByTaskId?.get(task.id)}
                saving={savingTaskIds.has(task.id)}
                readOnly={readOnly}
                onToggle={onToggle}
                onDelete={onDelete}
                onOpen={onOpen}
              />
            ))}
          </SurfaceInset>
        </section>
      ) : null}

      {datedGroups.map((group) => (
        <section
          key={group.id}
          aria-label={group.overdue ? `${group.label}, overdue` : group.label}
        >
          {!hideGroupHeaders ? (
            <div className="mb-2 flex items-center justify-between gap-3 px-1">
              <SectionLabel as="h2" data-profile-role="group-label" compact>
                <span className={group.overdue ? "text-destructive" : undefined}>
                  {group.overdue ? `${group.label} · Overdue` : group.label}
                </span>
              </SectionLabel>
              <CaptionText data-profile-role="group-label" className="tabular-nums !text-[color:var(--app-secondary-label)]">
                {group.tasks.length}
              </CaptionText>
            </div>
          ) : null}
          <SurfaceInset className="divide-y divide-border/60 p-0">
            {group.tasks.map((task) => (
              <TodoRow
                key={task.id}
                task={task}
                parentGoal={goalByTaskId?.get(task.id)}
                saving={savingTaskIds.has(task.id)}
                readOnly={readOnly}
                onToggle={onToggle}
                onDelete={onDelete}
                onOpen={onOpen}
              />
            ))}
          </SurfaceInset>
        </section>
      ))}
    </div>
  );
}
