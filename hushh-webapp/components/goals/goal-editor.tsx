"use client";

import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { HelperText } from "@/components/app-ui/typography";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import type { GoalTaskReview } from "@/lib/goals/goal-task-review";
import { GoalTaskLinks } from "./goal-task-links";
import { Plus, Trash2 } from "@/components/icons";
import { MAX_GOAL_STEPS } from "@/lib/goals/goal-model";
import { Button } from "@hushh/morphy/ui/button";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";

type DraftTask = { id: number; title: string };

/** Shared review form for a manual plan or a proposal supplied by a caller. */
export function GoalEditor({ initial, tasks, owner, matchReview, editing, saving, error, savedTasksState = "ready", saveRecovery, onRetrySavedTasks, onSave, onCancel }: {
  initial: GoalPlanInput;
  matchReview: GoalTaskReview | null;
  tasks: readonly TodoItem[];
  owner: { userId: string; vaultOwnerToken: string };
  editing: boolean;
  saving: boolean;
  error: string | null;
  savedTasksState?: "loading" | "failed" | "ready";
  saveRecovery?: { checking: boolean; canRetry: boolean; onCheckStatus: () => void };
  onRetrySavedTasks?: () => void;
  onSave: (plan: GoalPlanInput) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [plan, setPlan] = useState<Omit<GoalPlanInput, "steps">>(() => ({
    title: initial.title,
    outcome: initial.outcome,
    category: initial.category?.trim() ? initial.category : null,
    targetDate: initial.targetDate,
    taskIds: initial.taskIds,
    ...(initial.zoneId ? { zoneId: initial.zoneId } : {}),
    ...(initial.mode ? { mode: initial.mode } : {}),
    ...(initial.goalKind ? { goalKind: initial.goalKind } : {}),
    ...(initial.stages ? { stages: initial.stages } : {}),
  }));
  const [draftTasks, setDraftTasks] = useState<DraftTask[]>(() =>
    (initial.steps ?? []).map((title, id) => ({ id, title })),
  );
  const [removedTask, setRemovedTask] = useState<{ task: DraftTask; index: number } | null>(null);
  const nextTaskId = useRef(draftTasks.length);
  const taskInputs = useRef(new Map<number, HTMLInputElement>());
  const addTaskButton = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<number | "add" | null>(null);
  const hasRoom = draftTasks.length < MAX_GOAL_STEPS;

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target === "add") addTaskButton.current?.focus();
    else if (target !== null) taskInputs.current.get(target)?.focus();
  }, [draftTasks]);

  function addTask() {
    if (!hasRoom) return;
    const id = nextTaskId.current++;
    pendingFocus.current = id;
    setDraftTasks([...draftTasks, { id, title: "" }]);
  }

  function removeTask(index: number) {
    const task = draftTasks[index];
    if (!task) return;
    setRemovedTask({ task, index });
    pendingFocus.current = draftTasks[index + 1]?.id ?? draftTasks[index - 1]?.id ?? "add";
    setDraftTasks(draftTasks.filter(row => row.id !== task.id));
  }

  function undoRemove() {
    if (!removedTask || !hasRoom) return;
    const { index, task } = removedTask;
    pendingFocus.current = task.id;
    setDraftTasks([...draftTasks.slice(0, index), task, ...draftTasks.slice(index)]);
    setRemovedTask(null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanTitle = plan.title.trim();
    if (!saving && cleanTitle) {
      const cleanOutcome = plan.outcome.trim() || cleanTitle;
      onSave({
        ...plan,
        title: cleanTitle,
        outcome: cleanOutcome,
        steps: editing && !initial.steps ? undefined : draftTasks.map(task => task.title.trim()).filter(Boolean),
      });
    }
  }

  return (
    <form
      onSubmit={submit}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-label={editing ? "Edit goal" : "New goal"}
    >
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-5">
      <fieldset disabled={saving || !!saveRecovery} className="min-w-0 space-y-4">
        <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`${id}-title`} data-one-type-role="label">Goal name <span aria-hidden="true">*</span></Label>
            <Input id={`${id}-title`} aria-label="Goal name" required maxLength={240} value={plan.title}
              placeholder="e.g. Save for a new laptop"
              onChange={event => setPlan({ ...plan, title: event.target.value })} />
          </div>
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`${id}-category`} data-one-type-role="label">Category (optional)</Label>
            <Input id={`${id}-category`} maxLength={80} value={plan.category ?? ""}
              placeholder="e.g. Health, Career, Money"
              onChange={event => setPlan({ ...plan, category: event.target.value })} />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-outcome`} data-one-type-role="label">Success note (optional)</Label>
          <Textarea id={`${id}-outcome`} maxLength={4000} rows={2} value={plan.outcome}
            placeholder="What done looks like"
            onChange={event => setPlan({ ...plan, outcome: event.target.value })} />
        </div>
        <div className="w-full max-w-xs space-y-2">
          <Label htmlFor={id + "-target-date"} data-one-type-role="label">Target date (optional)</Label>
          <Input id={id + "-target-date"} type="date" value={plan.targetDate ?? ""}
            onChange={event => setPlan({ ...plan, targetDate: event.target.value || null })} />
        </div>
        {!editing || initial.steps ? (
          <fieldset className="min-w-0 space-y-2">
            <legend data-one-type-role="heading" className="ui-text-form-label">{initial.steps ? "Proposed tasks" : "New tasks"}</legend>
            {draftTasks.map((task, index) => (
              <div key={task.id} className="flex items-center gap-2">
                <Input ref={input => {
                  if (input) taskInputs.current.set(task.id, input);
                  else taskInputs.current.delete(task.id);
                }} className="min-w-0 flex-1" value={task.title} maxLength={240}
                  aria-label={`Task ${index + 1}`} placeholder="Describe the task"
                  onChange={event => {
                    const title = event.target.value;
                    setDraftTasks(rows => rows.map(row => row.id === task.id ? { ...row, title } : row));
                  }} />
                <ShellActionSurface className="size-11 hover:text-destructive"
                  aria-label={`Remove task ${index + 1}`} onClick={() => removeTask(index)}>
                  <Trash2 className="size-4" aria-hidden="true" />
                </ShellActionSurface>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-x-2">
              <Button ref={addTaskButton} type="button" size="compact"
                variant="none" disabled={!hasRoom} onClick={addTask}>
                <Plus className="size-4" aria-hidden="true" /> Add task
              </Button>
              {removedTask ? (
                <div className="flex items-center gap-1">
                  <HelperText role="status">Task removed.</HelperText>
                  <Button type="button" size="compact" variant="none"
                    aria-label="Undo task removal" disabled={!hasRoom} onClick={undoRemove}>Undo</Button>
                </div>
              ) : null}
            </div>
            {!hasRoom ? <HelperText>Up to {MAX_GOAL_STEPS} proposed tasks.</HelperText> : null}
          </fieldset>
        ) : null}
        <GoalTaskLinks goal={plan} tasks={tasks} linkedIds={plan.taskIds} owner={owner} review={matchReview}
          savedTasksState={savedTasksState} disabled={saving || !!saveRecovery} onRetry={onRetrySavedTasks}
          onToggle={(id, linked) => setPlan(previous => ({ ...previous, taskIds: linked
            ? [...previous.taskIds, id] : previous.taskIds.filter(taskId => taskId !== id) }))} />
      </fieldset>
      {error ? <HelperText as="p" role="alert" className="text-destructive">{error}</HelperText> : null}
      </div>
      <div className="sticky bottom-0 z-10 flex flex-wrap justify-end gap-2 border-t border-border/70 bg-background/95 px-4 py-3 backdrop-blur sm:px-5">
        <Button className="min-h-11 rounded-full border border-border/80 bg-background px-4 text-foreground hover:bg-muted" type="button" variant="plain" onClick={onCancel} disabled={saving || saveRecovery?.checking}>
          {saveRecovery ? "Close review" : "Cancel"}
        </Button>
        {saveRecovery ? <Button className="min-h-11 rounded-full border border-border/80 bg-background px-4 text-foreground hover:bg-muted" type="button" variant="plain" onClick={saveRecovery.onCheckStatus}
          disabled={saveRecovery.checking}>{saveRecovery.checking ? "Checking…" : "Check status"}</Button> : null}
        <Button className="min-h-11 rounded-full px-4" type="submit" disabled={saving || !plan.title.trim() ||
          (saveRecovery && (saveRecovery.checking || !saveRecovery.canRetry))}>
          {saving ? "Saving…" : saveRecovery ? "Retry save" : editing ? "Save changes" : "Save goal"}
        </Button>
      </div>
    </form>
  );
}
