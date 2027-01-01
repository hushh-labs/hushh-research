"use client";

import { useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Button as ActionButton } from "@/components/ui/button";
import { HelperText } from "@/components/app-ui/typography";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { TaskSurfaceBody, TaskSurfaceFooter } from "@hushh/morphy/ui/task-surfaces";
import { Bell, Calendar, ChevronRight, Clock, Target, Trash2 } from "@/components/icons";
import type { Goal } from "@/lib/goals/goal-model";
import { addDaysIso, formatGoalDayMonth } from "@/lib/goals/goal-presentation";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";
import { GoalFormSheet } from "./goal-form-sheet";

export interface TaskEditorValues {
  title: string;
  date: string | null;
  time: string | null;
  linkedGoalId: string | null;
  reminderEnabled: boolean;
}

function formatDisplayTime(value: string): string {
  const match = /^(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return value;
  const hour24 = Number(match[1]);
  const minute = match[2];
  const suffix = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minute} ${suffix}`;
}

export function TaskEditorDialog({
  open,
  task,
  initialDraft,
  initialGoalId,
  goals,
  saving,
  error,
  onSave,
  onDelete,
  onClose,
}: {
  /** Stays mounted while false so the sheet can slide away. */
  open: boolean;
  task: TodoItem | null;
  initialDraft?: { title: string; date?: string | null; time?: string | null } | null;
  initialGoalId: string | null;
  goals: ReadonlyArray<Goal>;
  saving: boolean;
  error: string | null;
  onSave: (values: TaskEditorValues) => Promise<boolean>;
  onDelete?: (task: TodoItem) => Promise<boolean>;
  onClose: () => void;
}) {
  const id = useId();
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const timeInputRef = useRef<HTMLInputElement | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement | null>(null);

  const todayIso = useMemo(() => addDaysIso(0), []);
  const tomorrowIso = useMemo(() => addDaysIso(1), []);

  const [title, setTitle] = useState(task?.title ?? initialDraft?.title ?? "");
  const [date, setDate] = useState(task?.date ?? initialDraft?.date ?? todayIso);
  const [time, setTime] = useState(task?.time ?? initialDraft?.time ?? "");
  const [showTimePicker, setShowTimePicker] = useState(Boolean(task?.time ?? initialDraft?.time));
  const [reminderEnabled, setReminderEnabled] = useState(
    Boolean(task?.personalReminder?.state === "pending"),
  );
  const [linkedGoalId, setLinkedGoalId] = useState<string>(initialGoalId ?? "__none__");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useBackLayer(ROUTES.ONE_GOALS, open ? 3 : 0, () => {
    if (!saving) onClose();
    return true;
  });

  const goalOptions = useMemo(
    () => [
      { value: "__none__", label: "None" },
      ...goals
        .filter((goal) => goal.status !== "deleted")
        .map((goal) => ({
          value: goal.id,
          label:
            goal.status === "archived"
              ? `${goal.title} (Paused)`
              : goal.status === "completed"
                ? `${goal.title} (Completed)`
                : goal.title,
        })),
    ],
    [goals],
  );

  const isCustomDate = Boolean(date && date !== todayIso && date !== tomorrowIso);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || deleting || confirmDelete) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setValidationError("Enter a task name.");
      return;
    }
    setValidationError(null);
    const ok = await onSave({
      title: cleanTitle,
      date: date || null,
      time: time || null,
      linkedGoalId: linkedGoalId === "__none__" ? null : linkedGoalId,
      reminderEnabled,
    });
    if (ok) onClose();
  }

  return (
    <GoalFormSheet
      open={open}
      title={task ? "Edit task" : "Create task"}
      description={task ? "Edit task details." : "Create a new task."}
      busy={saving}
      onRequestClose={onClose}
    >
      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="contents">
        <TaskSurfaceBody>
          <fieldset disabled={saving} className="space-y-4">
            <div className="space-y-1.5">
              <Input
                id={`${id}-title`}
                aria-label="Task name"
                placeholder="Task name"
                autoFocus
                maxLength={240}
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setValidationError(null);
                }}
                className="h-11 rounded-none border-0 border-b border-border bg-transparent px-0 text-lg font-medium shadow-none focus-visible:border-[color:var(--app-accent)] focus-visible:ring-0"
              />
            </div>

            <div className="space-y-2">
              <Label className="text-sm font-semibold text-foreground">When</Label>
              <div className="flex flex-wrap items-center gap-2">
                {[
                  { label: "Today", value: todayIso },
                  { label: "Tomorrow", value: tomorrowIso },
                  { label: "No date", value: "" },
                ].map((option) => {
                  const active = date === option.value;
                  return (
                    <button
                      key={option.label}
                      type="button"
                      onClick={() => setDate(option.value)}
                      className={cn(
                        "inline-flex min-h-9 items-center rounded-[10px] border px-3 text-xs font-medium transition-colors",
                        active
                          ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
                          : "border-border/80 bg-[color:var(--app-card-surface-default-solid)] text-foreground hover:bg-[color:var(--app-neutral-fill)]/45",
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => dateInputRef.current?.showPicker?.() ?? dateInputRef.current?.focus()}
                  className={cn(
                    "inline-flex min-h-9 items-center gap-1.5 rounded-[10px] border px-3 text-xs font-medium transition-colors",
                    isCustomDate
                      ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
                      : "border-border/80 bg-[color:var(--app-card-surface-default-solid)] text-foreground hover:bg-[color:var(--app-neutral-fill)]/45",
                  )}
                >
                  <Calendar className="size-3.5 shrink-0" aria-hidden="true" />
                  {isCustomDate ? formatGoalDayMonth(date) : "Date"}
                </button>
                <Input
                  ref={dateInputRef}
                  type="date"
                  aria-label="Custom date"
                  value={date}
                  onChange={(event) => setDate(event.target.value)}
                  className="sr-only"
                />
              </div>
            </div>

            <div className="divide-y divide-border/70 border-y border-border/70">
              <div className="flex min-h-[48px] items-center justify-between gap-3 py-1.5">
                <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
                  <Clock className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
                  Time
                </span>
                {showTimePicker ? (
                  <div className="flex items-center gap-2">
                    <Input
                      ref={timeInputRef}
                      type="time"
                      aria-label="Task time"
                      value={time}
                      onChange={(event) => setTime(event.target.value)}
                      className="h-8 w-auto rounded-[8px] px-2.5 text-sm"
                    />
                    {time ? (
                      <button
                        type="button"
                        onClick={() => {
                          setTime("");
                          setShowTimePicker(false);
                        }}
                        className="text-xs font-medium text-[color:var(--app-secondary-label)] hover:text-foreground"
                      >
                        Clear
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setShowTimePicker(true);
                      requestAnimationFrame(() => timeInputRef.current?.showPicker?.());
                    }}
                    className="inline-flex items-center gap-1 text-sm text-[color:var(--app-secondary-label)] hover:text-foreground"
                  >
                    <span>{time ? formatDisplayTime(time) : "Set time"}</span>
                    <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="flex min-h-[48px] items-center justify-between gap-3 py-1.5">
                <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
                  <Bell className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
                  Reminder
                </span>
                <Switch
                  aria-label="Reminder"
                  checked={reminderEnabled}
                  onCheckedChange={setReminderEnabled}
                />
              </div>

              <div className="flex min-h-[48px] items-center justify-between gap-3 py-1.5">
                <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
                  <Target className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
                  Link goal
                </span>
                <MorphyCombobox
                  value={linkedGoalId}
                  onValueChange={setLinkedGoalId}
                  options={goalOptions}
                  aria-label="Link goal"
                  align="end"
                  searchable="auto"
                  className="h-8 w-auto min-w-[140px] max-w-[200px] shrink-0 rounded-[10px]"
                />
              </div>

              {task && onDelete ? (
                confirmDelete ? (
                  <div
                    role="region"
                    aria-labelledby={`${id}-delete-prompt`}
                    className="space-y-2.5 rounded-[12px] border border-destructive/30 bg-destructive/5 p-3"
                  >
                    <p
                      id={`${id}-delete-prompt`}
                      className="break-words [overflow-wrap:anywhere] text-sm font-medium text-foreground"
                    >
                      Delete &ldquo;{task.title}&rdquo;?
                    </p>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <ActionButton
                        ref={cancelDeleteRef}
                        type="button"
                        size="compact"
                        variant="secondary"
                        disabled={saving || deleting}
                        className="rounded-[6px]"
                        onClick={() => {
                          setConfirmDelete(false);
                          requestAnimationFrame(() => deleteTriggerRef.current?.focus());
                        }}
                      >
                        Cancel
                      </ActionButton>
                      <ActionButton
                        type="button"
                        size="compact"
                        variant="destructive"
                        disabled={saving || deleting}
                        className="rounded-[6px] bg-red-700 text-white hover:bg-red-800 dark:bg-red-700 dark:text-white dark:hover:bg-red-600"
                        onClick={() => {
                          setDeleting(true);
                          void onDelete(task)
                            .then((ok) => {
                              if (ok) onClose();
                            })
                            .finally(() => setDeleting(false));
                        }}
                      >
                        {deleting ? "Deleting…" : "Delete task"}
                      </ActionButton>
                    </div>
                  </div>
                ) : (
                  <button
                    ref={deleteTriggerRef}
                    type="button"
                    disabled={saving || deleting}
                    onClick={() => {
                      setConfirmDelete(true);
                      requestAnimationFrame(() => cancelDeleteRef.current?.focus());
                    }}
                    className="flex min-h-[48px] w-full items-center gap-2 py-1.5 text-left text-sm font-medium text-red-700 transition-opacity hover:opacity-80 disabled:opacity-50 dark:text-red-400"
                  >
                    <Trash2 className="size-4 shrink-0" aria-hidden="true" />
                    <span>Delete task</span>
                  </button>
                )
              ) : null}
            </div>
          </fieldset>
        </TaskSurfaceBody>

        <TaskSurfaceFooter>
          {validationError ? (
            <HelperText role="alert" className="w-full text-center text-destructive">
              {validationError}
            </HelperText>
          ) : null}
          {error ? (
            <HelperText role="alert" className="w-full text-center text-destructive">
              {error}
            </HelperText>
          ) : null}

          <ActionButton
            type="submit"
            size="prominent"
            disabled={saving || deleting || confirmDelete || !title.trim()}
            className="w-full justify-center"
          >
            {deleting ? "Deleting…" : saving ? "Saving…" : task ? "Save changes" : "Save task"}
          </ActionButton>
        </TaskSurfaceFooter>
      </form>
    </GoalFormSheet>
  );
}
