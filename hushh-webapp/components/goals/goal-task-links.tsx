"use client";

import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { HelperText } from "@/components/app-ui/typography";
import { ChevronDown } from "@/components/icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { resolveAppEnvironment } from "@/lib/app-env";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration, type AuthSessionOwnerSnapshot } from "@/lib/auth/session-owner";
import { Button } from "@/lib/morphy-ux/button";
import { findRelevantGoalTasks, MAX_GOAL_TASK_CANDIDATES } from "@/lib/services/todo-suggestion-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

const PAGE_SIZE = 16;
const MATCH_DELAY_MS = 500;
type MatchApproval = { owner: AuthSessionOwnerSnapshot; epoch: number };
let matchApproval: MatchApproval | null = null;
const approvalListeners = new Set<() => void>();

function subscribeApproval(listener: () => void) {
  approvalListeners.add(listener);
  const unsubscribeOwner = subscribeAuthSessionGeneration(listener);
  const unsubscribeVault = subscribeVaultSessionEpoch(listener);
  return () => {
    approvalListeners.delete(listener);
    unsubscribeOwner();
    unsubscribeVault();
  };
}

function currentApproval() {
  return matchApproval && isValidatedAuthSessionOwnerCurrent(matchApproval.owner) &&
    isVaultSessionEpochCurrent(matchApproval.epoch) ? matchApproval : null;
}

function allowAutomaticMatching(userId: string, allowed: boolean) {
  const owner = snapshotValidatedAuthSessionOwner();
  if (owner?.userId !== userId) return;
  matchApproval = allowed ? { owner, epoch: snapshotVaultSessionEpoch() } : null;
  for (const listener of approvalListeners) listener();
}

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
  const title = goal.title.trim();
  const outcome = goal.outcome.trim();
  const { userId, vaultOwnerToken } = owner;
  const approved = useSyncExternalStore(subscribeApproval, currentApproval, () => null);
  const approval = approved?.owner.userId === userId ? approved : null;
  const enabled = resolveAppEnvironment() === "development";
  const ready = enabled && savedTasksState === "ready" && !disabled && Boolean(title && outcome && vaultOwnerToken);
  const [retry, setRetry] = useState(0);
  const context = useMemo(
    () => ({ title, outcome, tasks, vaultOwnerToken, approval, ready, retry }),
    [title, outcome, tasks, vaultOwnerToken, approval, ready, retry],
  );
  const [matches, setMatches] = useState<{
    context: typeof context;
    status: "loading" | "ready" | "failed";
    ids: string[];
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
  const linked = new Set(linkedIds);
  const relevant = (assessment?.ids ?? []).filter(id => saved.has(id) && !linked.has(id));
  const ranked = new Set(relevant);
  const unlinked = tasks.filter(task => !linked.has(task.id));
  const other = unlinked.filter(task => !ranked.has(task.id));
  const search = query.trim().toLocaleLowerCase();
  const filtered = other.filter(task => task.title.toLocaleLowerCase().includes(search));

  const candidateTasks = useEffectEvent(() => unlinked);
  useLayoutEffect(() => {
    if (!context.approval || !context.ready || !candidateTasks().length) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && context.approval === currentApproval();
    const timer = window.setTimeout(() => {
      const candidates = candidateTasks();
      if (!candidates.length || !isCurrent()) return;
      setMatches({ context, status: "loading", ids: [] });
      void findRelevantGoalTasks({
        vaultOwnerToken: context.vaultOwnerToken,
        goal: { title: context.title, outcome: context.outcome },
        tasks: candidates,
        signal: controller.signal,
        isCurrent,
      }).then(ids => {
        if (isCurrent()) setMatches({ context, status: "ready", ids });
      }).catch(() => {
        if (isCurrent()) setMatches({ context, status: "failed", ids: [] });
      });
    }, MATCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [context]);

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
    <legend className={linkedIds.length ? "ui-text-form-label" : "sr-only"}>
      {linkedIds.length ? "Linked tasks" : "Saved tasks"}
    </legend>
    {linkedIds.map(row)}
    {savedTasksState === "loading" ? <HelperText role="status">Loading saved tasks…</HelperText> : null}
    {savedTasksState === "failed" ? (
      <div className="flex flex-wrap items-center gap-x-3">
        <HelperText role="status">Saved tasks couldn’t load.</HelperText>
        <Button type="button" size="compact" variant="none" className="min-h-11" onClick={onRetry}>Retry</Button>
      </div>
    ) : null}
    {savedTasksState === "ready" && !tasks.length && !linkedIds.length ? <HelperText>No saved tasks to link yet.</HelperText> : null}
    {savedTasksState === "ready" && tasks.length > 0 ? (
      <>
        {enabled ? <fieldset className="min-w-0 space-y-1">
          <legend className={relevant.length ? "ui-text-form-label" : "sr-only"}>
            Relevant tasks
          </legend>
          {relevant.map(row)}
          {approval && ready && unlinked.length > 0 && (!assessment || assessment.status === "loading")
            ? <HelperText role="status">Finding relevant tasks…</HelperText> : null}
          {assessment?.status === "ready" && !assessment.ids.length ? <HelperText role="status">No relevant tasks found.</HelperText> : null}
          {assessment?.status === "failed" ? (
            <div className="flex flex-wrap items-center gap-x-3">
              <HelperText role="status">Couldn’t find relevant tasks.</HelperText>
              <Button type="button" size="compact" variant="none" className="min-h-11"
                onClick={() => setRetry(value => value + 1)}>Retry matching</Button>
            </div>
          ) : null}
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={Boolean(approval)}
              disabled={disabled || !vaultOwnerToken}
              onChange={event => allowAutomaticMatching(userId, event.target.checked)} />
            Suggest relevant tasks automatically
          </label>
          {!approval ? <HelperText>Let your private agent use each open goal and up to {MAX_GOAL_TASK_CANDIDATES} saved task titles during this vault session.</HelperText> : null}
        </fieldset> : null}
        {other.length > 0 ? (
          <Collapsible open={open} onOpenChange={setOpen} disabled={disabled}>
            <CollapsibleTrigger asChild>
              <Button ref={otherTasksTrigger} type="button" size="compact" variant="none" className="min-h-11">
                Other tasks <ChevronDown className={open ? "size-4 rotate-180" : "size-4"} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-1 pt-2">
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
