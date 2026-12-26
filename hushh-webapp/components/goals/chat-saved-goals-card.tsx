"use client";

import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { differenceInCalendarDays, parseISO } from "date-fns";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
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

function itemDetail(item: SavedItem): string | null {
  const status = isGoal(item)
    ? { active: "Active", completed: "Completed", archived: "Archived", deleted: null }[item.status]
    : item.status === "done" ? "Completed" : null;
  return [status, isGoal(item) ? item.targetDate : item.date].filter(Boolean).join(" · ") || null;
}

function GoalProgress({
  goal,
  tasks,
  busy,
  onCompleteStep,
}: {
  goal: Goal;
  tasks: TodoItem[];
  busy?: boolean;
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
  return (
    <div className="space-y-1.5 text-one-body">
      <p>{!complete ? "Some linked tasks are unavailable. Progress is unconfirmed." :
        linked.length ? `${done} of ${linked.length} steps complete` : "No steps yet"}
        {days !== null && Number.isFinite(days) && (
          <span> · {pace && `${pace} · `}{days === 0 ? "Due today" :
            `${Math.abs(days)} ${Math.abs(days) === 1 ? "day" : "days"} ${days > 0 ? "left" : "overdue"}`}</span>
        )}
      </p>
      {overdueTasks.length > 0 ? (
        <p role="note" data-one-type-role="caption" className="text-one-caption font-medium text-amber-600 dark:text-amber-400">
          {overdueTasks.length === 1 ? "1 step is overdue." : `${overdueTasks.length} steps are overdue.`} Mark it done or update the goal date.
        </p>
      ) : null}
      {next && <p data-one-type-role="caption" className="text-one-caption text-muted-foreground">Tap Done on a step, or tell me in chat. I keep the count.</p>}
      {linked.length > 0 && (
        <ol aria-label="Linked tasks" className="list-decimal space-y-1.5 pl-5 text-one-body">
          {linked.map(task => (
            <li key={task.id} className="leading-snug">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {task === next && <strong>Next · </strong>}
                  {task.title}{task.status === "done" ? " · Done" : ""}
                </span>
                {task.status === "pending" && goal.status === "active" && onCompleteStep ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="plain"
                    disabled={busy}
                    aria-label={`Done: ${task.title}`}
                    onClick={() => onCompleteStep(task)}
                  >
                    Done
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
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
    <section aria-label={heading} data-one-type-scale="16-14-12" className="my-3 max-w-xl space-y-3">
      <h3 data-one-type-role="title" className="break-words text-one-title font-semibold">
        {editor ? editor.goal.title : selected && status === "ready" ? selected.title : heading}
      </h3>
      {message && <p role="status" className="text-one-body">{message}</p>}
      {status === "loading" && <p role="status" data-one-type-role="caption" className="text-one-caption text-muted-foreground">Loading saved items…</p>}
      {status === "reload" && (
        <Button className="min-h-11" type="button" variant="plain" onClick={() => {
          setMessage("");
          void reload();
        }}>Refresh saved items</Button>
      )}
      {status === "ready" && (editor ? (
        <GoalEditor key={editor.goal.id} editing initial={{
          ...editor.goal,
          ...(editor.goal.status === "active" && !editor.goal.taskIds.length ? { steps: [""] } : {}),
          ...(!updatesApplied && offer.updates),
        }} tasks={workspace?.tasks ?? []}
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
            className="min-h-11 w-full rounded-lg border border-border bg-background px-3 py-2 text-one-body" />}
          {selected ? (
            <div className="space-y-2 break-words">
              {itemDetail(selected) && <p data-one-type-role="caption" className="text-one-caption text-muted-foreground">{itemDetail(selected)}</p>}
              {isGoal(selected) && (
                <>
                  <p className="text-one-body">{selected.outcome}</p>
                  <GoalProgress
                    goal={selected}
                    tasks={workspace?.tasks ?? []}
                    busy={controlsDisabled}
                    onCompleteStep={(task) => completeLinkedStep(selected.id, task)}
                  />
                </>
              )}
              {linkedGoal && (
                <>
                  <p data-one-type-role="label" className="text-one-label font-medium">{linkedGoal.title}</p>
                  <GoalProgress goal={linkedGoal} tasks={workspace?.tasks ?? []} />
                </>
              )}
              <div className="flex flex-wrap gap-2">
                {isGoal(selected) && offer.intent !== "complete" && (
                  <Button className="min-h-11" type="button" variant={offerSteps ? undefined : "plain"} disabled={controlsDisabled}
                    onClick={() => {
                      if (isCurrent()) {
                        setEditor({ goal: selected, matchReview: beginGoalTaskReview(credentials.userId) });
                      }
                    }}>{offerSteps ? "Add steps" : "Edit goal"}</Button>
                )}
                {(selected.status === "active" || selected.status === "pending") && (
                  <Button className="min-h-11" type="button" variant={offerSteps ? "plain" : undefined} disabled={controlsDisabled}
                    onClick={() => isGoal(selected) ? setConfirmGoalId(selected.id) : complete(selected)}>{saving ? "Saving…" : completeLabel}</Button>
                )}
                {!isGoal(selected) && selected.status === "done" && undoTaskId === selected.id && (
                  <Button className="min-h-11" type="button" variant="plain" disabled={controlsDisabled}
                    onClick={() => { setUndoTaskId(null); setTaskStatus(selected, "pending"); }}>Undo</Button>
                )}
                {!receiptGoalId && (matches.length > 1 || (!searching && items?.some(item => item.status !== "deleted" && item.id !== selected.id))) && (
                  <Button className="min-h-11" type="button" variant="plain" disabled={saving}
                    onClick={() => { setSelectedId(""); setQuery(""); setSearching(true); }}>Choose another item</Button>
                )}
              </div>
            </div>
          ) : matches.length > 0 ? (
            <div role="group" aria-label="Matching items" className="max-h-64 space-y-1 overflow-auto">
              {matches.map(item => (
                <Button key={item.id} type="button" variant={offerSteps ? undefined : "plain"} disabled={controlsDisabled}
                  className="h-auto min-h-11 w-full justify-start whitespace-normal break-words text-left"
                  onClick={() => { setSelectedId(item.id); setSearching(false); }}>
                  <span>{item.title}</span>
                  {itemDetail(item) && <span className="text-muted-foreground">{itemDetail(item)}</span>}
                </Button>
              ))}
            </div>
          ) : (
            <p data-one-type-role="caption" className="text-one-caption text-muted-foreground">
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