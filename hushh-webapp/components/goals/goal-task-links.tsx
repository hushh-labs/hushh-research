"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { HelperText } from "@/components/app-ui/typography";
import { ChevronDown } from "@/components/icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { resolveAppEnvironment } from "@/lib/app-env";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { Button } from "@/lib/morphy-ux/button";
import { findRelevantGoalTasks, MAX_GOAL_TASK_CANDIDATES } from "@/lib/services/todo-suggestion-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

const PAGE_SIZE = 16;

export function GoalTaskLinks({ goal, tasks, linkedIds, owner, savedTasksState, disabled, onRetry, onToggle }: {
  goal: { title: string; outcome: string };
  tasks: readonly TodoItem[];
  linkedIds: readonly string[];
  owner: { userId: string; vaultOwnerToken: string };
  savedTasksState: "loading" | "failed" | "ready";
  disabled: boolean;
  onRetry?: () => void;
  onToggle: (id: string, linked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const { title, outcome } = goal;
  const { userId, vaultOwnerToken } = owner;
  const epoch = snapshotVaultSessionEpoch();
  const context = useMemo(
    () => ({ title, outcome, tasks, userId, vaultOwnerToken, epoch, disabled }),
    [title, outcome, tasks, userId, vaultOwnerToken, epoch, disabled],
  );
  const [matches, setMatches] = useState<{
    context: typeof context;
    status: "loading" | "ready" | "failed";
    ids: string[];
  } | null>(null);
  const active = useRef<AbortController | null>(null);
  const focusTask = useRef<string | null>(null);
  const rowInputs = useRef(new Map<string, HTMLInputElement>());
  const otherTasksTrigger = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => () => { active.current?.abort(); active.current = null; }, [context]);
  useLayoutEffect(() => {
    const id = focusTask.current;
    focusTask.current = null;
    if (id) (rowInputs.current.get(id) ?? otherTasksTrigger.current)?.focus();
  }, [linkedIds]);

  const assessment = matches?.context === context ? matches : null;
  const saved = new Map(tasks.map(task => [task.id, task]));
  const linked = new Set(linkedIds);
  const relevant = (assessment?.ids ?? []).filter(id => saved.has(id) && !linked.has(id));
  const ranked = new Set(relevant);
  const unlinked = tasks.filter(task => !linked.has(task.id));
  const other = unlinked.filter(task => !ranked.has(task.id));
  const search = query.trim().toLocaleLowerCase();
  const filtered = other.filter(task => task.title.toLocaleLowerCase().includes(search));

  async function assess() {
    const auth = snapshotValidatedAuthSessionOwner();
    if (active.current || disabled || !title.trim() || !outcome.trim() || auth?.userId !== userId) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted &&
      isValidatedAuthSessionOwnerCurrent(auth) && isVaultSessionEpochCurrent(epoch);
    active.current = controller;
    setMatches({ context, status: "loading", ids: [] });
    try {
      const ids = await findRelevantGoalTasks({
        vaultOwnerToken,
        goal: { title: title.trim(), outcome: outcome.trim() },
        tasks: unlinked,
        signal: controller.signal,
        isCurrent,
      });
      if (isCurrent()) setMatches({ context, status: "ready", ids });
    } catch {
      if (isCurrent()) setMatches({ context, status: "failed", ids: [] });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  function row(id: string) {
    const task = saved.get(id);
    return <label key={id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 text-sm hover:bg-muted/50">
      <input type="checkbox" checked={linked.has(id)} className="size-4 shrink-0 accent-primary"
        ref={node => { if (node) rowInputs.current.set(id, node); else rowInputs.current.delete(id); }}
        onChange={event => {
          focusTask.current = id;
          onToggle(id, event.target.checked);
        }} />
      <span className="min-w-0 break-words">{task?.title ?? "Unavailable task"}</span>
      {task?.status === "done" ? <span className="ml-auto text-muted-foreground">Done</span> : null}
    </label>;
  }

  return <fieldset className="min-w-0 space-y-2">
    <legend className="text-sm font-medium">{linkedIds.length ? "Linked tasks" : "Link existing tasks"}</legend>
    {linkedIds.map(row)}
    {savedTasksState === "loading" ? <HelperText role="status">Loading saved tasks…</HelperText> : null}
    {savedTasksState === "failed" ? (
      <div className="flex flex-wrap items-center gap-x-3">
        <HelperText role="status">Saved tasks couldn’t load.</HelperText>
        <Button type="button" size="compact" variant="none" className="min-h-11" onClick={onRetry}>Retry</Button>
      </div>
    ) : null}
    {savedTasksState === "ready" && !tasks.length && !linkedIds.length ? <HelperText>No saved tasks to link yet.</HelperText> : null}
    {savedTasksState === "ready" && unlinked.length > 0 ? (
      <>
        {resolveAppEnvironment() === "development" ? <section className="space-y-1" aria-label="Relevant tasks">
          {relevant.length > 0 ? <h3 className="text-sm font-medium">Relevant tasks</h3> : null}
          {relevant.map(row)}
          {assessment?.status === "ready" && !assessment.ids.length ? <HelperText role="status">No relevant tasks found.</HelperText> : null}
          {assessment?.status === "failed" ? <HelperText role="status">Couldn’t find relevant tasks. Try again.</HelperText> : null}
          {!assessment || assessment.status !== "ready" ? (
            <div className="space-y-1">
              <Button type="button" size="compact" variant="none" className="min-h-11"
                disabled={disabled || assessment?.status === "loading" || !title.trim() || !outcome.trim()}
                onClick={() => void assess()}>
                {assessment?.status === "loading" ? "Finding relevant tasks…" : "Find relevant tasks"}
              </Button>
              <HelperText>Use this goal and up to {MAX_GOAL_TASK_CANDIDATES} saved task titles to find matches.</HelperText>
            </div>
          ) : null}
        </section> : null}
        {other.length > 0 ? (
          <Collapsible open={open} onOpenChange={setOpen} disabled={disabled}>
            <CollapsibleTrigger asChild>
              <Button ref={otherTasksTrigger} type="button" size="compact" variant="none" className="min-h-11">
                Other tasks <ChevronDown className={open ? "size-4 rotate-180" : "size-4"} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-1">
              <Input type="search" value={query} aria-label="Find a saved task" placeholder="Find a saved task"
                onChange={event => { setQuery(event.target.value); setLimit(PAGE_SIZE); }} />
              {filtered.slice(0, limit).map(task => row(task.id))}
              {!filtered.length ? <HelperText role="status">No tasks match your search.</HelperText> : null}
              {filtered.length > limit ? (
                <Button type="button" variant="none" size="compact" className="min-h-11"
                  onClick={() => setLimit(count => count + PAGE_SIZE)}>Show more</Button>
              ) : null}
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </>
    ) : null}
  </fieldset>;
}
