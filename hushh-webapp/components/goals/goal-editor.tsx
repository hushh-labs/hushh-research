"use client";

import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { HelperText } from "@/components/app-ui/typography";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Plus, Trash2 } from "@/components/icons";
import { MAX_GOAL_STEPS } from "@/lib/goals/goal-model";
import { Button } from "@/lib/morphy-ux/button";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";

type DraftTask = { id: number; title: string };

/** Shared review form for a manual plan or a proposal supplied by a caller. */
export function GoalEditor({ initial, tasks, editing, saving, error, savedTasksState = "ready", saveRecovery, onRetrySavedTasks, onSave, onCancel }: {
  initial: GoalPlanInput;
  tasks: readonly TodoItem[];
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
    category: editing ? initial.category : initial.category?.trim() || "General",
    targetDate: initial.targetDate,
    taskIds: initial.taskIds,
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
  const [query, setQuery] = useState("");
  const saved = new Map(tasks.map(task => [task.id, task]));
  const selected = new Set(plan.taskIds);
  const search = query.trim().toLocaleLowerCase();
  const options = tasks.filter(task => !selected.has(task.id) && task.title.toLocaleLowerCase().includes(search));
  const visibleIds = [...plan.taskIds, ...options.slice(0, 16).map(task => task.id)];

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
    if (!saving && plan.title.trim() && plan.outcome.trim()) {
      onSave({ ...plan, steps: editing ? undefined : draftTasks.map(task => task.title.trim()).filter(Boolean) });
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5 p-4 sm:p-5" aria-label={editing ? "Edit goal" : "New goal"}>
      <fieldset disabled={saving || !!saveRecovery} className="min-w-0 space-y-4">
        <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`${id}-title`}>Goal name</Label>
            <Input id={`${id}-title`} required maxLength={240} value={plan.title}
              onChange={event => setPlan({ ...plan, title: event.target.value })} />
          </div>
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`${id}-category`}>Category (optional)</Label>
            <Input id={`${id}-category`} maxLength={80} value={plan.category ?? ""}
              onChange={event => setPlan({ ...plan, category: event.target.value })} />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-outcome`}>What would success look like?</Label>
          <Textarea id={`${id}-outcome`} required maxLength={4000} rows={3} value={plan.outcome}
            onChange={event => setPlan({ ...plan, outcome: event.target.value })} />
        </div>
        <div className="w-full max-w-xs space-y-2">
          <Label htmlFor={id + "-target-date"}>Target date (optional)</Label>
          <Input id={id + "-target-date"} type="date" value={plan.targetDate ?? ""}
            onChange={event => setPlan({ ...plan, targetDate: event.target.value || null })} />
        </div>
        {!editing ? (
          <fieldset className="min-w-0 space-y-2">
            <legend className="text-sm font-medium">{initial.steps ? "Proposed tasks" : "New tasks"}</legend>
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
              <Button ref={addTaskButton} type="button" size="compact" className="min-h-11"
                variant="none" disabled={!hasRoom} onClick={addTask}>
                <Plus className="size-4" aria-hidden="true" /> Add task
              </Button>
              {removedTask ? (
                <div className="flex items-center gap-1">
                  <HelperText role="status">Task removed.</HelperText>
                  <Button type="button" size="compact" className="min-h-11" variant="none"
                    aria-label="Undo task removal" disabled={!hasRoom} onClick={undoRemove}>Undo</Button>
                </div>
              ) : null}
            </div>
            {!hasRoom ? <HelperText>Up to {MAX_GOAL_STEPS} proposed tasks.</HelperText> : null}
          </fieldset>
        ) : null}
        <fieldset className="min-w-0 space-y-2">
          <legend className="text-sm font-medium">Linked tasks</legend>
          {savedTasksState === "loading" ? <HelperText role="status">Loading saved tasks…</HelperText> : null}
          {savedTasksState === "failed" ? (
            <div className="flex flex-wrap items-center gap-x-2">
              <HelperText role="status">Saved tasks couldn’t load.</HelperText>
              <Button type="button" size="compact" className="min-h-11" variant="none"
                onClick={onRetrySavedTasks}>Retry</Button>
            </div>
          ) : null}
          {savedTasksState === "ready" && tasks.length === 0 && visibleIds.length === 0 ? (
            <HelperText>No saved tasks to link yet.</HelperText>
          ) : null}
          {tasks.length > 16 ? (
            <Input type="search" value={query} onChange={event => setQuery(event.target.value)}
              aria-label="Find a saved task" placeholder="Find a saved task" />
          ) : null}
          {visibleIds.map(taskId => (
            <label key={taskId} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 text-sm hover:bg-muted/50">
              <input type="checkbox" checked={selected.has(taskId)} className="size-4 shrink-0 accent-primary"
                onChange={event => setPlan({ ...plan, taskIds: event.target.checked
                  ? [...plan.taskIds, taskId] : plan.taskIds.filter(id => id !== taskId) })} />
              <span className="min-w-0 break-words">{saved.get(taskId)?.title ?? "Unavailable task"}</span>
              {saved.get(taskId)?.status === "done" ? <span className="ml-auto text-muted-foreground">Done</span> : null}
            </label>
          ))}
          {options.length > 16 ? <HelperText>Search to find more tasks.</HelperText> : null}
        </fieldset>
      </fieldset>
      {error ? <HelperText as="p" role="alert">{error}</HelperText> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="none" onClick={onCancel} disabled={saving || saveRecovery?.checking}>
          {saveRecovery ? "Close review" : "Cancel"}
        </Button>
        {saveRecovery ? <Button type="button" variant="none" onClick={saveRecovery.onCheckStatus}
          disabled={saveRecovery.checking}>{saveRecovery.checking ? "Checking…" : "Check status"}</Button> : null}
        <Button type="submit" disabled={saving || !plan.title.trim() || !plan.outcome.trim() ||
          (saveRecovery && (saveRecovery.checking || !saveRecovery.canRetry))}>
          {saving ? "Saving…" : saveRecovery ? "Retry save" : "Save goal"}
        </Button>
      </div>
    </form>
  );
}
