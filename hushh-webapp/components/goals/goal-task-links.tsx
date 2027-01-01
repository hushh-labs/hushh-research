"use client";

import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { HelperText } from "@/components/app-ui/typography";
import { ChevronDown } from "@/components/icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { areGoalsAvailable } from "@/lib/goals/availability";
import { isGoalTaskReviewCurrent, useCurrentGoalTaskReview, type GoalTaskReview } from "@/lib/goals/goal-task-review";
import { Button } from "@hushh/morphy/ui/button";
import { findRelevantGoalTasks, type GoalTaskMatch } from "@/lib/services/todo-suggestion-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const PAGE_SIZE = 16;
const MATCH_DELAY_MS = 500;

export function GoalTaskLinks({ goal, tasks, linkedIds, owner, review, savedTasksState, disabled, onRetry, onToggle }: {
  goal: { title: string; outcome: string };
  tasks: readonly TodoItem[];
  linkedIds: readonly string[];
  review: GoalTaskReview | null;
  owner: { userId: string; vaultOwnerToken: string };
  savedTasksState: "loading" | "failed" | "ready";
  disabled: boolean;
  onRetry?: () => void;
  onToggle: (id: string, linked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const title = goal.title.trim();
  const outcome = goal.outcome.trim();
  const { userId, vaultOwnerToken } = owner;
  const approval = useCurrentGoalTaskReview(review, userId);
  const linked = new Set(linkedIds);
  const unlinked = tasks.filter(task => !linked.has(task.id));
  const enabled = areGoalsAvailable();
  const ready = enabled && savedTasksState === "ready" && !disabled && unlinked.length > 0 &&
    Boolean(title && outcome && vaultOwnerToken);
  const [retry, setRetry] = useState(0);
  const context = useMemo(
    () => ({ title, outcome, tasks, userId, vaultOwnerToken, approval, ready, retry }),
    [title, outcome, tasks, userId, vaultOwnerToken, approval, ready, retry],
  );
  const [matches, setMatches] = useState<{
    context: typeof context;
    status: "loading" | "ready" | "failed";
    items: GoalTaskMatch[];
  } | null>(null);
  const focusTask = useRef<string | null>(null);
  const rowInputs = useRef(new Map<string, HTMLInputElement>());
  const otherTasksTrigger = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const id = focusTask.current;
    focusTask.current = null;
    if (id) (rowInputs.current.get(id) ?? otherTasksTrigger.current)?.focus();
  }, [linkedIds]);

  const assessment = matches?.context === context ? matches : null;
  const saved = new Map(tasks.map(task => [task.id, task]));
  const relevant = (assessment?.items ?? []).filter(({ taskId }) => saved.has(taskId) && !linked.has(taskId));
  const ranked = new Set(relevant.map(match => match.taskId));
  const other = unlinked.filter(task => !ranked.has(task.id));
  const search = query.trim().toLocaleLowerCase();
  const filtered = other.filter(task => task.title.toLocaleLowerCase().includes(search));

  const candidateTasks = useEffectEvent(() => unlinked);
  useLayoutEffect(() => {
    const review = context.approval;
    if (!review || !context.ready) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && isGoalTaskReviewCurrent(review, context.userId);
    const timer = window.setTimeout(() => {
      const candidates = candidateTasks();
      if (!candidates.length || !isCurrent()) return;
      setMatches({ context, status: "loading", items: [] });
      void findRelevantGoalTasks({
        vaultOwnerToken: context.vaultOwnerToken,
        allowModelProcessing: review.allowModelProcessing,
        goal: { title: context.title, outcome: context.outcome },
        tasks: candidates,
        signal: controller.signal,
        isCurrent,
      }).then(items => {
        if (isCurrent()) setMatches({ context, status: "ready", items });
      }).catch(() => {
        if (isCurrent()) setMatches({ context, status: "failed", items: [] });
      });
    }, MATCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [context]);

  function row(id: string, reason?: string) {
    const task = saved.get(id);
    return <label key={id} className={disabled ? "flex min-h-11 cursor-not-allowed items-center gap-3 rounded-[8px] px-2 text-one-body opacity-60" : "flex min-h-11 cursor-pointer items-center gap-3 rounded-[8px] px-2 text-one-body hover:bg-muted/50"}>
      <input type="checkbox" checked={linked.has(id)} className="size-4 shrink-0 accent-primary"
        ref={node => { if (node) rowInputs.current.set(id, node); else rowInputs.current.delete(id); }}
        onChange={event => {
          focusTask.current = id;
          onToggle(id, event.target.checked);
        }} />
      <span className="min-w-0 break-words">
        {task?.title ?? "Unavailable task"}
        {reason ? <span data-one-type-role="caption" className="block text-one-caption leading-relaxed text-[color:var(--app-secondary-label)]">{reason}</span> : null}
      </span>
      {task?.status === "done" ? <span data-one-type-role="caption" className="ml-auto shrink-0 whitespace-nowrap text-one-caption text-[color:var(--app-secondary-label)]">Done</span> : null}
    </label>;
  }

  return <fieldset className="min-w-0 space-y-2">
    <legend className={linkedIds.length ? "ui-text-form-label" : "sr-only"}>
      {linkedIds.length ? "Linked tasks" : "Saved tasks"}
    </legend>
    {linkedIds.map(id => row(id))}
    {savedTasksState === "loading" ? <HelperText role="status">Loading saved tasks…</HelperText> : null}
    {savedTasksState === "failed" ? (
      <div className="flex flex-wrap items-center gap-x-3">
        <HelperText role="status">Saved tasks couldn’t load.</HelperText>
        <Button type="button" size="compact" variant="none" onClick={onRetry}>Retry</Button>
      </div>
    ) : null}
    {savedTasksState === "ready" && !tasks.length && !linkedIds.length ? <HelperText>No saved tasks to link yet.</HelperText> : null}
    {savedTasksState === "ready" && tasks.length > 0 ? (
      <>
        {enabled ? <fieldset className="min-w-0 space-y-1">
          <legend className={relevant.length ? "ui-text-form-label" : "sr-only"}>
            Relevant tasks
          </legend>
          {relevant.map(({ taskId, reason }) => row(taskId, reason))}
          {approval && ready && (!assessment || assessment.status === "loading")
            ? <HelperText role="status">Finding relevant tasks…</HelperText> : null}
          {assessment?.status === "ready" && !assessment.items.length && unlinked.length > 0 ? <HelperText role="status">No relevant tasks found.</HelperText> : null}
          {assessment?.status === "failed" ? (
            <div className="flex flex-wrap items-center gap-x-3">
              <HelperText role="status">Couldn’t find relevant tasks.</HelperText>
              <Button type="button" size="compact" variant="none"
                onClick={() => setRetry(value => value + 1)}>Retry matching</Button>
            </div>
          ) : null}
        </fieldset> : null}
        {other.length > 0 ? (
          <Collapsible open={open} onOpenChange={setOpen} disabled={disabled}>
            <CollapsibleTrigger asChild>
              <Button ref={otherTasksTrigger} type="button" size="compact" variant="none">
                Other tasks <ChevronDown className={open ? "size-4 rotate-180" : "size-4"} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-1 pt-2">
              <Input type="search" value={query} aria-label="Find a saved task" placeholder="Find a saved task"
                onChange={event => { setQuery(event.target.value); setLimit(PAGE_SIZE); }} />
              {filtered.slice(0, limit).map(task => row(task.id))}
              {!filtered.length ? <HelperText role="status">No tasks match your search.</HelperText> : null}
              {filtered.length > limit ? (
                <Button type="button" variant="none" size="compact"
                  onClick={() => setLimit(count => count + PAGE_SIZE)}>Show more</Button>
              ) : null}
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </>
    ) : null}
  </fieldset>;
}
