"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Check, ClipboardCheck, Plus } from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText } from "@/components/app-ui/typography";
import { Button } from "@hushh/morphy/ui/button";
import { Button as ActionButton } from "@/components/ui/button";
import type { Goal } from "@/lib/goals/goal-model";
import { formatGoalDayMonth } from "@/lib/goals/goal-presentation";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";

export function goalProgress(goal: Goal, tasks: ReadonlyMap<string, TodoItem>): string {
  if (goal.status === "completed") return "Completed";
  if (!goal.taskIds.length) return "No steps yet. Add your first step.";
  return `${goal.taskIds.filter(id => tasks.get(id)?.status === "done").length} of ${goal.taskIds.length} steps done`;
}

export function GoalSteps({
  goal,
  tasks,
  saving,
  showSummary = true,
  endedFocus,
  onConfirmEnded,
  onEditPlan,
  onToggle,
  onRename,
  onAdd,
  onRemoveUnavailable,
}: {
  goal: Goal;
  tasks: ReadonlyMap<string, TodoItem>;
  saving: boolean;
  showSummary?: boolean;
  /** Open steps whose booked calendar time has ended. Each one asks; none completes by itself. */
  endedFocus?: ReadonlySet<string>;
  onConfirmEnded?: (task: TodoItem) => Promise<boolean>;
  onEditPlan?: () => void;
  onToggle: (task: TodoItem) => Promise<boolean>;
  onRename: (task: TodoItem, title: string) => Promise<boolean>;
  onAdd: (title: string) => Promise<boolean>;
  onRemoveUnavailable: (id: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const addInputRef = useRef<HTMLInputElement | null>(null);

  const doneCount = goal.taskIds.filter(id => tasks.get(id)?.status === "done").length;
  const totalCount = goal.taskIds.length;
  const next = goal.taskIds.map(id => tasks.get(id)).find(task => task && task.status !== "done");

  const stageByTaskId = useMemo(() => {
    const map = new Map<string, string>();
    for (const stage of goal.stages ?? []) {
      for (const step of stage.steps) {
        if (step.taskId) map.set(step.taskId, stage.name);
      }
    }
    return map;
  }, [goal.stages]);

  const close = () => {
    setEditing(null);
    setName("");
  };

  useEffect(() => {
    if (editing === "new") {
      addInputRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }, [editing]);

  useBackLayer(ROUTES.ONE_GOALS, editing ? 3 : 0, () => {
    if (!editing) return false;
    if (!saving) close();
    return true;
  });

  return (
    <section aria-label="Plan and tasks" className="space-y-2.5">
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="flex items-baseline gap-2">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">
            Plan &amp; tasks
          </h3>
          {totalCount > 0 ? (
            <span className="text-xs font-medium tabular-nums text-[color:var(--app-secondary-label)]">
              {doneCount}/{totalCount}
            </span>
          ) : null}
        </div>
        {onEditPlan && totalCount > 0 && goal.status === "active" ? (
          <button
            type="button"
            disabled={saving}
            onClick={onEditPlan}
            className="text-xs font-semibold text-[color:var(--app-accent-deep)] transition-opacity hover:opacity-80 disabled:opacity-50 dark:text-[color:var(--app-accent)]"
          >
            Edit plan
          </button>
        ) : null}
      </div>

      {showSummary ? (
        <p role="status" data-one-type-role="caption" className="px-1 text-one-caption text-[color:var(--app-secondary-label)]">
          {goalProgress(goal, tasks)}
        </p>
      ) : null}

      <SurfaceCard className="!overflow-hidden p-0">
        {goal.taskIds.length ? (
          <ul className="divide-y divide-border/70">
            {goal.taskIds.map(id => {
              const task = tasks.get(id);
              const done = task?.status === "done";
              const isNext = Boolean(task && !done && next?.id === task.id && goal.status === "active");
              const stageName = stageByTaskId.get(id);
              const dueLabel = task?.date ? formatGoalDayMonth(task.date) : null;
              const metaParts = [stageName, dueLabel].filter(Boolean) as string[];
              return (
                <li key={id} className="px-3 py-2 sm:px-4">
                  <div className="flex min-h-10 items-start gap-2">
                    {task ? (
                      <>
                        <ShellActionSurface
                          role="checkbox"
                          aria-label={`Complete ${task.title}`}
                          aria-checked={done}
                          className="group/step-check mt-0.5 size-10 shrink-0 !border-transparent !bg-transparent !shadow-none hover:!bg-transparent"
                          disabled={saving || goal.status !== "active"}
                          onClick={() => void onToggle(task)}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              "inline-flex size-[22px] items-center justify-center rounded-full border-[1.75px] transition-colors",
                              done
                                ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
                                : "border-foreground/25 text-transparent group-hover/step-check:border-[color:var(--app-accent)] dark:border-white/30",
                            )}
                          >
                            {done ? <Check className="size-3.5" aria-hidden="true" /> : null}
                          </span>
                        </ShellActionSurface>
                        {editing === id ? (
                          <form
                            className="flex min-w-0 flex-1 flex-wrap items-center gap-2 py-1"
                            onSubmit={event => {
                              event.preventDefault();
                              if (name.trim() && !saving) void onRename(task, name.trim()).then(saved => { if (saved) close(); });
                            }}
                          >
                            <Input
                              autoFocus
                              aria-label="Step name"
                              maxLength={240}
                              value={name}
                              disabled={saving}
                              className="min-w-[140px] flex-1"
                              onChange={event => setName(event.target.value)}
                              onKeyDown={event => {
                                if (event.key === "Escape" && !saving) {
                                  event.preventDefault();
                                  close();
                                }
                              }}
                            />
                            <ActionButton type="submit" size="compact" disabled={saving || !name.trim()}>Save</ActionButton>
                            <ActionButton type="button" variant="secondary" size="compact" disabled={saving} onClick={close}>Cancel</ActionButton>
                            {name.length >= 180 ? (
                              <span data-one-type-role="caption" className="w-full text-right text-one-caption tabular-nums text-[color:var(--app-secondary-label)]">
                                {name.length} / 240
                              </span>
                            ) : null}
                          </form>
                        ) : (
                          <div className="min-w-0 flex-1 py-1">
                            <button
                              type="button"
                              data-one-type-role="label"
                              className={cn(
                                "block min-h-7 w-full whitespace-normal break-words text-left text-one-label font-medium leading-5 transition-colors hover:text-[color:var(--app-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)] disabled:pointer-events-none disabled:opacity-60",
                                done ? "text-[color:var(--app-secondary-label)] line-through" : "text-foreground",
                              )}
                              disabled={saving || goal.status !== "active"}
                              aria-label={`Rename ${task.title}`}
                              onClick={() => { setEditing(id); setName(task.title); }}
                            >
                              {task.title}
                            </button>
                            {(isNext || metaParts.length > 0) ? (
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[color:var(--app-secondary-label)]">
                                {isNext ? (
                                  <span className="font-semibold text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]">
                                    Next
                                  </span>
                                ) : null}
                                {isNext && metaParts.length > 0 ? <span aria-hidden="true">·</span> : null}
                                {metaParts.length > 0 ? <span>{metaParts.join(" · ")}</span> : null}
                              </div>
                            ) : null}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <HelperText className="flex-1 px-1 py-2">This step is no longer available.</HelperText>
                        <Button variant="none" disabled={saving} onClick={() => void onRemoveUnavailable(id)}>Remove step</Button>
                      </>
                    )}
                  </div>
                  {task && !done && goal.status === "active" && editing !== id && onConfirmEnded && endedFocus?.has(id) ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-1 pl-12">
                      <HelperText as="p">The time you booked has ended. Is this done?</HelperText>
                      <ActionButton type="button" variant="secondary" size="compact" disabled={saving}
                        aria-label={`Mark ${task.title} done`} onClick={() => void onConfirmEnded(task)}>Mark done</ActionButton>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="flex items-center gap-3.5 px-4 py-4 sm:px-5">
            <span
              aria-hidden="true"
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-neutral-fill)] text-[color:var(--app-secondary-label)]"
            >
              <ClipboardCheck className="size-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p data-one-type-role="label" className="text-one-label font-semibold leading-5 text-foreground">Add your first step</p>
              <HelperText as="p" className="mt-0.5">Break this goal into small steps you can check off.</HelperText>
            </div>
          </div>
        )}
        {editing === "new" && goal.status === "active" ? (
          <div className="border-t border-border/70 bg-[color:var(--app-neutral-fill)]/35 px-4 py-2.5 sm:px-5">
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={event => {
                event.preventDefault();
                if (name.trim() && !saving) void onAdd(name.trim()).then(saved => { if (saved) close(); });
              }}
            >
              <Input
                ref={addInputRef}
                autoFocus
                aria-label="Write the step"
                placeholder="Write the step"
                value={name}
                maxLength={240}
                disabled={saving}
                className="min-w-[160px] flex-1 bg-[color:var(--app-card-surface-default-solid)]"
                onChange={event => setName(event.target.value)}
                onKeyDown={event => {
                  if (event.key === "Escape" && !saving) {
                    event.preventDefault();
                    close();
                  }
                }}
              />
              <ActionButton type="submit" size="compact" disabled={saving || !name.trim()}>Add</ActionButton>
              <ActionButton type="button" variant="secondary" size="compact" disabled={saving} onClick={close}>Cancel</ActionButton>
              {name.length >= 180 ? (
                <span data-one-type-role="caption" className="w-full text-right text-one-caption tabular-nums text-[color:var(--app-secondary-label)]">
                  {name.length} / 240
                </span>
              ) : null}
            </form>
          </div>
        ) : null}
      </SurfaceCard>

      {goal.status === "active" && editing !== "new" ? (
        <button
          type="button"
          disabled={saving}
          onClick={() => { setEditing("new"); setName(""); }}
          className="inline-flex min-h-9 items-center gap-1.5 px-1 text-sm font-semibold text-[color:var(--app-accent-deep)] transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)] disabled:pointer-events-none disabled:opacity-50 dark:text-[color:var(--app-accent)]"
        >
          <Plus className="size-4 shrink-0" aria-hidden="true" />
          Add step
        </button>
      ) : null}
    </section>
  );
}
