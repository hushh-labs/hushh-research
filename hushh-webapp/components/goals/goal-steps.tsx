"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Check } from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { HelperText } from "@/components/app-ui/typography";
import { Button } from "@hushh/morphy/ui/button";
import type { Goal } from "@/lib/goals/goal-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";

export function goalProgress(goal: Goal, tasks: ReadonlyMap<string, TodoItem>): string {
  if (goal.status === "completed") return "Completed";
  if (!goal.taskIds.length) return "No steps yet. Add your first step.";
  return `${goal.taskIds.filter(id => tasks.get(id)?.status === "done").length} of ${goal.taskIds.length} steps done`;
}

export function GoalSteps({ goal, tasks, saving, showSummary = true, onToggle, onRename, onAdd, onRemoveUnavailable }: {
  goal: Goal; tasks: ReadonlyMap<string, TodoItem>; saving: boolean; showSummary?: boolean;
  onToggle: (task: TodoItem) => Promise<boolean>;
  onRename: (task: TodoItem, title: string) => Promise<boolean>;
  onAdd: (title: string) => Promise<boolean>;
  onRemoveUnavailable: (id: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const next = goal.taskIds.map(id => tasks.get(id)).find(task => task && task.status !== "done");
  const close = () => { setEditing(null); setName(""); };
  useBackLayer(ROUTES.ONE_GOALS, editing ? 3 : 0, () => {
    if (!editing) return false;
    if (!saving) close();
    return true;
  });
  return <section aria-label="Steps" className="space-y-3">
    {showSummary ? <p role="status">{goalProgress(goal, tasks)}</p> : null}
    {showSummary && goal.status === "active" && next ? <p className="text-sm"><span className="text-muted-foreground">Next step: </span>{next.title}</p> : null}
    <ul className="divide-y divide-border">
      {goal.taskIds.map(id => {
        const task = tasks.get(id);
        return <li key={id} className="flex min-h-11 items-center gap-3 py-2">
          {task ? <>
            <ShellActionSurface role="checkbox" aria-label={`Complete ${task.title}`} aria-checked={task.status === "done"}
              className="size-11 shrink-0" disabled={saving || goal.status !== "active"} onClick={() => void onToggle(task)}>
              <span className="grid size-5 place-items-center rounded border border-current" aria-hidden="true">
                {task.status === "done" ? <Check className="size-4" /> : null}
              </span>
            </ShellActionSurface>
            {editing === id ? <form className="flex min-w-0 flex-1 flex-wrap gap-2" onSubmit={event => {
              event.preventDefault();
              if (name.trim() && !saving) void onRename(task, name.trim()).then(saved => { if (saved) close(); });
            }}>
              <Input autoFocus aria-label="Step name" maxLength={240} value={name} disabled={saving} onChange={event => setName(event.target.value)} />
              <Button type="submit" disabled={saving || !name.trim()}>Save</Button>
              <Button type="button" variant="none" disabled={saving} onClick={close}>Cancel</Button>
            </form> : <Button variant="none" className="min-h-11 min-w-0 flex-1 justify-start whitespace-normal break-words text-left"
              disabled={saving || goal.status !== "active"} aria-label={`Rename ${task.title}`}
              onClick={() => { setEditing(id); setName(task.title); }}>{task.title}</Button>}
          </> : <>
            <HelperText className="flex-1">This step is no longer available.</HelperText>
            <Button variant="none" disabled={saving} onClick={() => void onRemoveUnavailable(id)}>Remove step</Button>
          </>}
        </li>;
      })}
    </ul>
    {goal.status === "active" ? editing === "new" ? <form className="flex flex-wrap gap-2" onSubmit={event => {
      event.preventDefault();
      if (name.trim() && !saving) void onAdd(name.trim()).then(saved => { if (saved) close(); });
    }}>
      <Input autoFocus aria-label="Write the step" placeholder="Write the step" value={name} maxLength={240}
        disabled={saving} onChange={event => setName(event.target.value)} />
      <Button type="submit" disabled={saving || !name.trim()}>Add</Button>
      <Button type="button" variant="none" disabled={saving} onClick={close}>Cancel</Button>
    </form> : <Button variant="none" disabled={saving} onClick={() => { setEditing("new"); setName(""); }}>Add step</Button> : null}
  </section>;
}
