"use client";

import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { differenceInCalendarDays, format, isValid, parseISO } from "date-fns";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Progress } from "@/components/ui/progress";
import { approvalTier } from "@/lib/agent/approval-policy";
import { isChatCardAnswered, markChatCardAnswered } from "@/lib/agent/chat-card-ledger";
import { readVoicePreferences } from "@/lib/agent/voice-preferences";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { sameGoalTitle, type Goal } from "@/lib/goals/goal-model";
import type { SavedGoalsOffer } from "@/lib/agent/chat-action-cards";
import { beginGoalTaskReview, type GoalTaskReview } from "@/lib/goals/goal-task-review";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { GoalsPkmService, type GoalPlanInput } from "@/lib/services/goals-pkm-service";
import { TodoListPkmService, type TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";
import { GoalEditor } from "./goal-editor";

type Workspace = Awaited<ReturnType<typeof GoalsPkmService.loadWorkspace>>;
type SavedItem = Goal | TodoItem;

function isGoal(item: SavedItem): item is Goal {
  return "taskIds" in item;
}

function formatDetailDate(isoDate: string | null | undefined): string | null {
  if (!isoDate) return null;
  const parsed = parseISO(isoDate);
  return isValid(parsed) ? format(parsed, "MMM d, yyyy") : isoDate;
}

function itemDetail(item: SavedItem): string | null {
  const status = isGoal(item)
    ? { active: "Active", completed: "Completed", archived: "Archived", deleted: null }[item.status]
    : item.status === "done" ? "Completed" : null;
  const dateLabel = formatDetailDate(isGoal(item) ? item.targetDate : item.date);
  return [status, dateLabel].filter(Boolean).join(" · ") || null;
}

function GoalProgress({
  goal,
  tasks,
  busy = false,
  nested = false,
  onCompleteStep,
}: {
  goal: Goal;
  tasks: TodoItem[];
  busy?: boolean;
  nested?: boolean;
  onCompleteStep?: (task: TodoItem) => void;
}) {
  // Keep plan order even when the task store sorts by the last edit.
  const byId = new Map(tasks.filter(task => task.status !== "deleted").map(task => [task.id, task]));
  const linked = goal.taskIds.map(id => byId.get(id)).filter((task): task is TodoItem => !!task);
  const done = linked.filter(task => task.status === "done").length;
  const complete = linked.length === goal.taskIds.length;
  const pending = linked.filter(task => task.status === "pending");
  const next = goal.status === "active" && complete ? pending[0] : undefined;
  const today = new Date();
  const target = goal.status === "active" ? goal.targetDate : null;
  const rawDays = target ? differenceInCalendarDays(parseISO(target), today) : null;
  const days = rawDays !== null && Number.isFinite(rawDays) ? rawDays : null;
  const overdueTasks = pending.filter((task) => {
    if (!task.date) return false;
    const taskDays = differenceInCalendarDays(parseISO(task.date), today);
    return Number.isFinite(taskDays) && taskDays < 0;
  });
  // A deadline alone cannot establish whether undated steps are on track.
  let pace: string | undefined;
  if (complete && linked.length && target && days !== null) {
    if (days < 0 || overdueTasks.length > 0) {
      pace = "Behind";
    } else if (pending.every(task => task.date && task.date <= target)) {
      pace = "On track";
    }
  }
  const progressPct = linked.length > 0 ? Math.round((done / linked.length) * 100) : 0;
  // Concentric geometry: outer 24px - 16px inset = 8px; nested 14px - 12px inset = 6px.
  const stepContainerRadius = nested ? "rounded-[6px]" : "rounded-[8px]";
  return (
    <div className="space-y-3 text-one-body">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-one-caption text-[color:var(--app-secondary-label)]">
          <p className="font-medium text-foreground/85">
            {!complete ? "Some linked tasks are unavailable. Progress is unconfirmed." :
              linked.length ? `${done} of ${linked.length} steps complete` : "No steps yet"}
            {days !== null && Number.isFinite(days) && (
              <span className="font-normal text-[color:var(--app-secondary-label)]"> · {pace && `${pace} · `}{days === 0 ? "Due today" :
                `${Math.abs(days)} ${Math.abs(days) === 1 ? "day" : "days"} ${days > 0 ? "left" : "overdue"}`}</span>
            )}
          </p>
          {complete && linked.length > 0 ? (
            <span className="shrink-0 tabular-nums font-semibold text-[color:var(--app-secondary-label)]">
              {progressPct}%
            </span>
          ) : null}
        </div>
        {complete && linked.length > 0 ? (
          <Progress
            value={progressPct}
            aria-label="Goal progress"
            className="h-1.5 bg-foreground/[0.08]"
            indicatorClassName="bg-[color:var(--app-accent)]"
          />
        ) : null}
      </div>
      {overdueTasks.length > 0 ? (
        <p role="note" data-one-type-role="caption" className="rounded-[8px] border border-[color:var(--app-warning-border)] bg-[color:var(--app-warning-tint)] px-3 py-2 text-one-caption font-medium text-[color:var(--app-warning-deep)] dark:text-[color:var(--app-warning-bright)]">
          {overdueTasks.length === 1 ? "1 step is overdue." : `${overdueTasks.length} steps are overdue.`} Mark it done or update the goal date.
        </p>
      ) : null}
      {linked.length > 0 && (
        <div className={`${stepContainerRadius} border border-border/65 bg-background/70 px-3.5 py-3`}>
          <ol aria-label="Linked tasks" className="space-y-2.5 text-one-body">
            {linked.map((task, index) => {
              const isNext = task === next;
              const isDone = task.status === "done";
              return (
                <li key={task.id} className="flex items-center justify-between gap-3 leading-snug">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      data-one-type-role="caption"
                      className={
                        isNext
                          ? "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-one-caption font-semibold text-[color:color-mix(in_oklab,var(--app-accent-deep)_60%,var(--foreground))]"
                          : "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] text-one-caption font-semibold text-foreground/80"
                      }
                    >
                      {index + 1}
                    </span>
                    <div className="min-w-0 flex-1 break-words">
                      {isNext ? (
                        <span data-one-type-role="caption" className="mr-1.5 inline-flex items-center rounded-full bg-[color:var(--app-accent-tint)] px-2 py-0.5 align-middle text-one-caption font-semibold text-[color:color-mix(in_oklab,var(--app-accent-deep)_60%,var(--foreground))]">
                          Next
                        </span>
                      ) : null}
                      <span className={isDone ? "line-through text-[color:var(--app-secondary-label)]" : "text-foreground"}>
                        {task.title}
                      </span>
                    </div>
                  </div>
                  {isDone ? (
                    <span data-one-type-role="caption" className="shrink-0 rounded-full bg-[color:var(--app-success-tint)] px-2.5 py-0.5 text-one-caption font-medium text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]">
                      Done
                    </span>
                  ) : goal.status === "active" && onCompleteStep ? (
                    <Button
                      type="button"
                      size="compact"
                      variant="plain"
                      disabled={busy}
                      aria-label={`Done: ${task.title}`}
                      className="h-9 min-h-9 [@media(pointer:coarse)]:min-h-11 shrink-0 rounded-full border border-border/80 bg-background px-3 text-one-caption font-medium text-foreground shadow-xs hover:bg-muted"
                      onClick={() => onCompleteStep(task)}
                    >
                      Done
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </div>
  );
}

export function ChatSavedGoalsCard({
  cardId, offer, credentials, active, busy, onEditorOpenChange, receiptGoalId, finishesAlone = false, onFinishDecided,
}: {
  /** The server's id for this card, so what it did by itself is done once. */
  cardId?: string;
  offer: SavedGoalsOffer;
  /** The reply that asked for this just finished, so one clear match needs no question. */
  finishesAlone?: boolean;
  /** Called once, before anything is written, so the caller can take that permission back. */
  onFinishDecided?: () => void;
  receiptGoalId?: string;
  credentials: TodoWriteParams;
  active: boolean;
  busy: boolean;
  onEditorOpenChange: (open: boolean) => void;
}) {
  const [scope] = useState(() => ({
    owner: snapshotValidatedAuthSessionOwner(), unlock: snapshotVaultUnlockGeneration(),
  }));
  const activeRef = useRef(false);
  useLayoutEffect(() => {
    activeRef.current = active;
    return () => { activeRef.current = false; };
  }, [active]);
  const isCurrent = useCallback(() => activeRef.current && scope.owner?.userId === credentials.userId &&
    isValidatedAuthSessionOwnerCurrent(scope.owner) && isVaultUnlockGenerationCurrent(scope.unlock),
  [credentials.userId, scope]);

  const offerKey = `${offer.target}:${offer.intent}:${offer.query}:${receiptGoalId ?? ""}:${JSON.stringify(offer.updates ?? null)}`;
  const [prevOfferKey, setPrevOfferKey] = useState(offerKey);
  const [query, setQuery] = useState(offer.query);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [searching, setSearching] = useState(!offer.query);
  const [selectedId, setSelectedId] = useState("");
  const [editor, setEditor] = useState<{ goal: Goal; matchReview: GoalTaskReview | null } | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "reload">("loading");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmGoalId, setConfirmGoalId] = useState<string | null>(null);
  const [updatesApplied, setUpdatesApplied] = useState(false);
  const [undoTaskId, setUndoTaskId] = useState<string | null>(null);
  const inFlight = useRef(false);

  // BUG-011: Reset stale selection/query/editor whenever a new goal offer arrives
  // so editing one goal (e.g. Fremont) can never highlight a previously edited goal.
  if (prevOfferKey !== offerKey) {
    setPrevOfferKey(offerKey);
    setQuery(offer.query);
    setSearching(!offer.query);
    setSelectedId("");
    setEditor(null);
    setConfirmGoalId(null);
    setUpdatesApplied(false);
    setMessage("");
  }

  const reload = useCallback(async () => {
    if (!isCurrent()) return;
    setStatus("loading");
    try {
      const next = await GoalsPkmService.loadWorkspace(credentials, { fresh: true });
      if (isCurrent()) {
        setWorkspace(next);
        setStatus("ready");
      }
    } catch {
      if (isCurrent()) {
        setWorkspace(null);
        setStatus("reload");
        setMessage("Couldn’t load saved items. Refresh and try again.");
      }
    }
  }, [credentials, isCurrent]);

  useEffect(() => {
    if (active) void reload();
  }, [active, reload]);
  useLayoutEffect(() => {
    onEditorOpenChange(active && Boolean(editor));
    return () => onEditorOpenChange(false);
  }, [active, editor, onEditorOpenChange]);

  function closeEditor() {
    if (!inFlight.current) setEditor(null);
    return true;
  }
  useBackLayer(ROUTES.HOME, active && editor ? 3 : 0, closeEditor);

  async function confirm(
    change: () => Promise<{ success: boolean; conflict?: boolean }>, receipt: string, itemId: string, updatedTitle?: string,
  ) {
    if (!isCurrent() || busy || inFlight.current || status !== "ready") return;
    inFlight.current = true;
    setSaving(true);
    setMessage("");
    try {
      const result = await change();
      if (!isCurrent()) return;
      setEditor(null);
      if (result.success) {
        if (updatedTitle !== undefined) {
          setUpdatesApplied(true);
          setQuery(updatedTitle);
        }
        setSelectedId(itemId);
        setMessage(receipt);
        await reload();
      } else {
        setSelectedId("");
        setMessage(result.conflict
          ? "This item changed before it could be saved. Refresh to review the latest version."
          : "The save couldn’t be confirmed. Refresh to check the current item before trying again.");
        setStatus("reload");
      }
    } catch {
      if (isCurrent()) {
        setEditor(null);
        setSelectedId("");
        setMessage("The save couldn’t be confirmed. Refresh to check the current item before trying again.");
        setStatus("reload");
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  function saveEdit(plan: GoalPlanInput) {
    if (!editor) return;
    const savedTitle = plan.title.trim();
    void confirm(() => GoalsPkmService.savePlan({
      ...credentials, isCurrent, confirmedByUser: true, goalId: editor.goal.id,
      expectedRevision: editor.goal.revision, plan: { ...plan, category: plan.category?.trim() || null },
    }), "Goal updated.", editor.goal.id, savedTitle);
  }

  function applyProposedUpdates(goal: Goal) {
    if (!offer.updates || updatesApplied) return;
    const proposedSteps = (offer.updates.steps ?? []).map(step => step.trim()).filter(Boolean);
    const nextPlan: GoalPlanInput = {
      ...goal,
      ...offer.updates,
      title: (offer.updates.title ?? goal.title).trim(),
      outcome: (offer.updates.outcome ?? goal.outcome).trim(),
      category: (offer.updates.category !== undefined ? offer.updates.category : goal.category)?.trim() || null,
      targetDate: offer.updates.targetDate !== undefined ? offer.updates.targetDate : goal.targetDate,
      ...(proposedSteps.length > 0 ? { steps: proposedSteps } : {}),
    };
    void confirm(() => GoalsPkmService.savePlan({
      ...credentials, isCurrent, confirmedByUser: true, goalId: goal.id,
      expectedRevision: goal.revision, plan: nextPlan,
    }), proposedSteps.length > 0 ? (proposedSteps.length === 1 ? "Step added to goal." : "Steps added to goal.") : "Goal updated.", goal.id, nextPlan.title);
  }

  function setTaskStatus(task: TodoItem, next: "pending" | "done", ranFor?: string) {
    void confirm(async () => {
      const result = await TodoListPkmService.setStatus({
        ...credentials, isCurrent, task, expectedRevision: task.revision, status: next,
      });
      if (result.success) markChatCardAnswered(credentials.userId, ranFor);
      return result;
    }, next === "done" ? "Task marked complete." : "Task reopened.", task.id);
  }

  function complete(item: SavedItem) {
    if (!isGoal(item)) return setTaskStatus(item, "done");
    void confirm(() => GoalsPkmService.setStatus({
      ...credentials, isCurrent, confirmedByUser: true,
      goalId: item.id, expectedRevision: item.revision, status: "completed",
    }), "Goal marked complete.", item.id);
  }

  function completeLinkedStep(goalId: string, task: TodoItem) {
    void confirm(
      () =>
        TodoListPkmService.setStatus({
          ...credentials,
          isCurrent,
          task,
          expectedRevision: task.revision,
          status: "done",
        }),
      `Step completed: ${task.title}.`,
      goalId,
    );
  }

  const items = offer.target === "goal" ? workspace?.goals : workspace?.tasks;
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u);
  // Receipt IDs come only from this client's verified save, never the model.
  const matches = (items ?? []).filter(item => item.status !== "deleted" && (!receiptGoalId || item.id === receiptGoalId) &&
    terms.every(term => item.title.toLocaleLowerCase().includes(term)));
  const selected = matches.find(item => item.id === (receiptGoalId ?? selectedId)) ??
    (query.trim() && matches.length === 1 ? matches[0] : undefined);
  const linkedGoals = selected && !isGoal(selected) && selected.status === "done"
    ? workspace?.goals.filter(goal => goal.status === "active" && goal.taskIds.includes(selected.id)) : undefined;
  const linkedGoal = linkedGoals?.length === 1 ? linkedGoals[0] : undefined;
  const offerSteps = selected && isGoal(selected) && selected.status === "active" &&
    !selected.taskIds.length && offer.intent === "view";
  const proposedSteps = (offer.updates?.steps ?? []).map(step => step.trim()).filter(Boolean);
  const hasProposedUpdates = Boolean(
    selected && isGoal(selected) && !updatesApplied && offer.updates && (
      proposedSteps.length > 0 ||
      (offer.updates.title && offer.updates.title.trim() !== selected.title) ||
      (offer.updates.outcome && offer.updates.outcome.trim() !== selected.outcome) ||
      (offer.updates.targetDate !== undefined && offer.updates.targetDate !== selected.targetDate) ||
      (offer.updates.category !== undefined && offer.updates.category !== selected.category)
    ),
  );
  const completeLabel = selected && isGoal(selected) ? "Mark goal complete" : "Mark task complete";
  const heading = offer.target === "goal" ? "Saved goals" : "Saved tasks";
  const controlsDisabled = busy || saving || status !== "ready";

  // The owner asked for this in their own words and it can be undone, so one clear match just
  // happens. The search above is forgiving, because the owner picks from it. Finishing a task
  // needs its own title. Only the first look at the saved tasks counts. A second match, a failed
  // load or a later refresh leaves the card for the owner to tap.
  const onlyMatch = query === offer.query && offer.query && offer.intent === "complete" && matches.length === 1 &&
    selected && !isGoal(selected) && selected.status === "pending" &&
    sameGoalTitle(selected.title, offer.query) ? selected : undefined;
  const firstMatchId = useRef<string | null | undefined>(undefined);
  const decided = useRef(false);
  useEffect(() => {
    if (!active || status === "loading") return;
    if (firstMatchId.current === undefined) firstMatchId.current = (status === "ready" && onlyMatch?.id) || null;
    if (!finishesAlone || decided.current || (firstMatchId.current && controlsDisabled)) return;
    decided.current = true;
    onFinishDecided?.();
    if (!onlyMatch || onlyMatch.id !== firstMatchId.current || !cardId || inFlight.current || !isCurrent() ||
      isChatCardAnswered(credentials.userId, cardId) || approvalTier("tasks.complete") !== "auto_execute" ||
      readVoicePreferences(credentials.userId).requireTapConfirmation) return;
    setUndoTaskId(onlyMatch.id);
    setTaskStatus(onlyMatch, "done", cardId);
    // It is answered once the save succeeds, which also holds after a remount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, status, controlsDisabled, finishesAlone, onlyMatch?.id]);

  if (!active) return null;

  return (
    <section
      aria-label={heading}
      data-one-type-scale="16-14-12"
      className="my-3 max-w-xl space-y-3 rounded-[24px] border border-border/75 bg-card/95 p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 data-one-type-role="title" className="min-w-0 flex-1 break-words text-one-title font-semibold tracking-tight text-foreground">
          {editor ? editor.goal.title : selected && status === "ready" ? selected.title : heading}
        </h3>
        {!editor && selected && status === "ready" && itemDetail(selected) ? (
          <span data-one-type-role="caption" className="shrink-0 rounded-full border border-border/70 bg-foreground/[0.04] px-2.5 py-0.5 text-one-caption font-medium text-[color:var(--app-secondary-label)]">
            {itemDetail(selected)}
          </span>
        ) : null}
      </div>
      {message && (
        <p role="status" className="rounded-[8px] bg-foreground/[0.04] px-3 py-2 text-one-body text-foreground/90">
          {message}
        </p>
      )}
      {status === "loading" && <p role="status" data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]">Loading saved items…</p>}
      {status === "reload" && (
        <Button className="min-h-11 rounded-full border border-border/80 bg-background px-4 hover:bg-muted" type="button" variant="plain" onClick={() => {
          setMessage("");
          void reload();
        }}>Refresh saved items</Button>
      )}
      {status === "ready" && (editor ? (
        <GoalEditor key={editor.goal.id} editing initial={{
          ...editor.goal,
          ...(editor.goal.status === "active" && !editor.goal.taskIds.length ? { steps: [""] } : {}),
          ...(!updatesApplied && offer.updates),
        }} tasks={(workspace?.tasks ?? []).filter(task => task.status !== "deleted")}
          owner={credentials} matchReview={editor.matchReview} error={null} saving={saving || busy}
          onSave={saveEdit} onCancel={closeEditor} />
      ) : (
        <>
          {!receiptGoalId && (!selected || searching) && <input type="search" aria-label={offer.target === "goal" ? "Find a saved goal" : "Find a saved task"}
            placeholder={offer.target === "goal" ? "Find a saved goal" : "Find a saved task"}
            value={query} maxLength={160} disabled={saving}
            onChange={event => {
              setSearching(true);
              setQuery(event.target.value);
              setSelectedId("");
              setMessage("");
            }}
            className="min-h-11 w-full rounded-[8px] border border-border bg-background px-3.5 py-2 text-one-body" />}
          {selected ? (
            <div className="space-y-3 break-words">
              {isGoal(selected) && (
                <>
                  {selected.outcome ? (
                    <p className="text-one-body leading-relaxed text-foreground/85">{selected.outcome}</p>
                  ) : null}
                  <GoalProgress
                    goal={selected}
                    tasks={workspace?.tasks ?? []}
                    busy={controlsDisabled}
                    onCompleteStep={(task) => completeLinkedStep(selected.id, task)}
                  />
                  {hasProposedUpdates && offer.updates ? (
                    <div
                      aria-label="Proposed changes"
                      className="space-y-2 rounded-[8px] border border-[color:var(--app-accent)]/30 bg-[color:var(--app-accent-tint)]/35 px-3.5 py-3"
                    >
                      <p data-one-type-role="caption" className="text-one-caption font-semibold text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]">
                        {proposedSteps.length > 0 && !offer.updates.title && !offer.updates.outcome && offer.updates.targetDate === undefined
                          ? (proposedSteps.length === 1 ? "Proposed step to add" : "Proposed steps to add")
                          : "Proposed changes"}
                      </p>
                      {offer.updates.title && offer.updates.title.trim() !== selected.title ? (
                        <p className="text-one-body text-foreground">
                          <span className="font-medium text-[color:var(--app-secondary-label)]">Title: </span>
                          {offer.updates.title}
                        </p>
                      ) : null}
                      {offer.updates.outcome && offer.updates.outcome.trim() !== selected.outcome ? (
                        <p className="text-one-body text-foreground">
                          <span className="font-medium text-[color:var(--app-secondary-label)]">Outcome: </span>
                          {offer.updates.outcome}
                        </p>
                      ) : null}
                      {offer.updates.targetDate !== undefined && offer.updates.targetDate !== selected.targetDate ? (
                        <p className="text-one-body text-foreground">
                          <span className="font-medium text-[color:var(--app-secondary-label)]">Target date: </span>
                          {offer.updates.targetDate ? formatDetailDate(offer.updates.targetDate) : "Cleared"}
                        </p>
                      ) : null}
                      {proposedSteps.length > 0 ? (
                        <ul aria-label="Proposed steps" className="space-y-1.5 text-one-body text-foreground">
                          {proposedSteps.map((step, index) => (
                            <li key={`${step}-${index}`} className="flex items-start gap-2 break-words">
                              <span className="mt-2 size-1.5 shrink-0 rounded-full bg-[color:var(--app-accent)]" aria-hidden="true" />
                              <span>{step}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
              {linkedGoal && (
                <div className="space-y-2 rounded-[8px] border border-border/65 bg-background/60 p-3">
                  <p data-one-type-role="label" className="text-one-label font-medium text-foreground">{linkedGoal.title}</p>
                  <GoalProgress goal={linkedGoal} tasks={workspace?.tasks ?? []} nested />
                </div>
              )}
              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
                {!receiptGoalId && (matches.length > 1 || (!searching && items?.some(item => item.status !== "deleted" && item.id !== selected.id))) && (
                  <Button
                    className="h-auto min-h-11 rounded-full border border-border/80 bg-background px-4 py-2 hover:bg-muted"
                    type="button"
                    variant="plain"
                    disabled={saving}
                    onClick={() => { setSelectedId(""); setQuery(""); setSearching(true); }}
                  >
                    Choose another item
                  </Button>
                )}
                {!isGoal(selected) && selected.status === "done" && undoTaskId === selected.id && (
                  <Button
                    className="h-auto min-h-11 rounded-full border border-border/80 bg-background px-4 py-2 hover:bg-muted"
                    type="button"
                    variant="plain"
                    disabled={controlsDisabled}
                    onClick={() => { setUndoTaskId(null); setTaskStatus(selected, "pending"); }}
                  >
                    Undo
                  </Button>
                )}
                {isGoal(selected) && hasProposedUpdates && (
                  <Button
                    className="h-auto min-h-11 rounded-full px-4 py-2"
                    type="button"
                    disabled={controlsDisabled}
                    onClick={() => applyProposedUpdates(selected)}
                  >
                    {saving ? "Saving…" : "Confirm"}
                  </Button>
                )}
                {isGoal(selected) && offer.intent !== "complete" && (
                  <Button
                    className={
                      offerSteps && !hasProposedUpdates
                        ? "h-auto min-h-11 rounded-full px-4 py-2"
                        : "h-auto min-h-11 rounded-full border border-border/80 bg-background px-4 py-2 text-foreground hover:bg-muted"
                    }
                    type="button"
                    variant={offerSteps && !hasProposedUpdates ? undefined : "plain"}
                    disabled={controlsDisabled}
                    onClick={() => {
                      if (isCurrent()) {
                        setEditor({ goal: selected, matchReview: beginGoalTaskReview(credentials.userId) });
                      }
                    }}
                  >
                    {offerSteps ? "Add steps" : "Edit goal"}
                  </Button>
                )}
                {(selected.status === "active" || selected.status === "pending") && (
                  <Button
                    className={
                      offerSteps || hasProposedUpdates
                        ? "h-auto min-h-11 rounded-full border border-border/80 bg-background px-4 py-2 text-foreground hover:bg-muted"
                        : "h-auto min-h-11 rounded-full px-4 py-2"
                    }
                    type="button"
                    variant={offerSteps || hasProposedUpdates ? "plain" : undefined}
                    disabled={controlsDisabled}
                    onClick={() => isGoal(selected) ? setConfirmGoalId(selected.id) : complete(selected)}
                  >
                    {saving ? "Saving…" : completeLabel}
                  </Button>
                )}
              </div>
            </div>
          ) : matches.length > 0 ? (
            <div role="group" aria-label="Matching items" className="max-h-64 space-y-1.5 overflow-auto">
              {matches.map(item => (
                <Button key={item.id} type="button" variant={offerSteps ? undefined : "plain"} disabled={controlsDisabled}
                  className="h-auto min-h-11 w-full rounded-[8px] border border-border/65 bg-background/70 px-3.5 py-2.5 whitespace-normal break-words text-left hover:bg-muted/60 [&>span]:w-full"
                  onClick={() => { setSelectedId(item.id); setSearching(false); }}>
                  <span className="flex w-full items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 font-medium text-foreground">{item.title}</span>
                    {itemDetail(item) && <span data-one-type-role="caption" className="shrink-0 text-one-caption text-[color:var(--app-secondary-label)]">{itemDetail(item)}</span>}
                  </span>
                </Button>
              ))}
            </div>
          ) : (
            <p data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]">
              {receiptGoalId ? "This goal is no longer available." : query.trim() ? "No saved items match that search." : `No saved ${offer.target === "goal" ? "goals" : "tasks"} yet.`}
            </p>
          )}
        </>
      ))}
      <AlertDialog open={confirmGoalId !== null && selected?.id === confirmGoalId}
        onOpenChange={open => { if (!open) setConfirmGoalId(null); }}>
        <TaskAlertDialogContent taskSize="confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Mark this goal complete?</AlertDialogTitle>
            <AlertDialogDescription>Unfinished steps will stay in Tasks. You can reopen the goal later.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="standard">Cancel</AlertDialogCancel>
            <AlertDialogAction size="standard" disabled={controlsDisabled}
              onClick={() => { if (selected && isGoal(selected) && selected.id === confirmGoalId) complete(selected); }}>
              Mark complete
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
    </section>
  );
}