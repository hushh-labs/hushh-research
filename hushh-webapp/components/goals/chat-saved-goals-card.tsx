"use client";

import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { differenceInCalendarDays, parseISO } from "date-fns";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { goalInput, goalStepTitles, type Goal } from "@/lib/goals/goal-model";
import type { GoalWorkspaceOffer } from "@/lib/goals/goal-plan-proposal";
import { beginGoalTaskReview, type GoalTaskReview } from "@/lib/goals/goal-task-review";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { GoalsPkmService, type GoalPlanInput } from "@/lib/services/goals-pkm-service";
import { TodoListPkmService, type TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { GoalEditor } from "./goal-editor";

type Workspace = Awaited<ReturnType<typeof GoalsPkmService.loadWorkspace>>;
type SavedItem = Goal | TodoItem;

function isGoal(item: SavedItem): item is Goal {
  return "taskIds" in item;
}

function matchesReviewedChange(
  workspace: Workspace, item: SavedItem, plan?: GoalPlanInput, appendedStepIds: readonly string[] = [],
) {
  const revision = (item.revision ?? 0) + 1;
  if (!isGoal(item)) {
    const task = workspace.tasks.find(row => row.id === item.id);
    return task?.revision === revision && task.status === "done" && task.title === item.title;
  }
  const goal = workspace.goals.find(row => row.id === item.id);
  if (!goal || goal.revision !== revision) return false;
  if (!plan) return goal.status === "completed" && goal.title === item.title;

  const expected = { ...item, ...goalInput(plan) };
  const steps = goalStepTitles(plan.steps ?? []);
  if (goal.status !== item.status || goal.title !== expected.title || goal.outcome !== expected.outcome ||
    goal.category !== expected.category || (goal.targetDate ?? null) !== (expected.targetDate ?? null) ||
    appendedStepIds.length !== steps.length || goal.taskIds.length !== plan.taskIds.length + steps.length ||
    !plan.taskIds.every((id, index) => goal.taskIds[index] === id)) return false;
  return steps.every((title, index) => {
    const id = appendedStepIds[index];
    if (goal.taskIds[plan.taskIds.length + index] !== id) return false;
    const task = workspace.tasks.find(row => row.id === id);
    return task?.revision === 1 && task.status === "pending" && task.title === title;
  });
}

function itemDetail(item: SavedItem): string | null {
  const status = isGoal(item)
    ? { active: "Active", completed: "Completed", archived: "Archived", deleted: null }[item.status]
    : item.status === "done" ? "Completed" : null;
  return [status, isGoal(item) ? item.targetDate : item.date].filter(Boolean).join(" · ") || null;
}

function GoalProgress({ goal, tasks }: { goal: Goal; tasks: TodoItem[] }) {
  // Keep plan order even when the task store sorts by the last edit.
  const byId = new Map(tasks.filter(task => task.status !== "deleted").map(task => [task.id, task]));
  const linked = goal.taskIds.map(id => byId.get(id)).filter((task): task is TodoItem => !!task);
  const done = linked.filter(task => task.status === "done").length;
  const complete = linked.length === goal.taskIds.length;
  const pending = linked.filter(task => task.status === "pending");
  const next = goal.status === "active" && complete ? pending[0] : undefined;
  const today = new Date();
  const target = goal.status === "active" ? goal.targetDate : null;
  const days = target ? differenceInCalendarDays(parseISO(target), today) : null;
  // A deadline alone cannot establish whether undated steps are on track.
  let pace: string | undefined;
  if (complete && linked.length && target && days !== null) {
    if (days < 0 || pending.some(task => task.date && differenceInCalendarDays(parseISO(task.date), today) < 0)) {
      pace = "Behind";
    } else if (pending.every(task => task.date && task.date <= target)) {
      pace = "On track";
    }
  }
  return (
    <div className="space-y-1 text-sm">
      <p>{!complete ? "Some linked tasks are unavailable. Progress is unconfirmed." :
        linked.length ? `${done} of ${linked.length} steps complete` : "No steps yet"}
        {days !== null && Number.isFinite(days) && (
          <span> · {pace && `${pace} · `}{days === 0 ? "Due today" :
            `${Math.abs(days)} ${Math.abs(days) === 1 ? "day" : "days"} ${days > 0 ? "left" : "overdue"}`}</span>
        )}
      </p>
      {next && <p className="text-muted-foreground">Tell me when you finish a step.</p>}
      {linked.length > 0 && (
        <ol aria-label="Linked tasks" className="list-decimal space-y-1 pl-5">
          {linked.map(task => <li key={task.id}>{task === next && <strong>Next · </strong>}
            {task.title}{task.status === "done" ? " · Done" : ""}</li>)}
        </ol>
      )}
    </div>
  );
}

export function ChatSavedGoalsCard({
  offer, credentials, active, busy, onEditorOpenChange, receiptGoalId,
}: {
  offer: GoalWorkspaceOffer["workspace"];
  receiptGoalId?: string;
  credentials: TodoWriteParams;
  active: boolean;
  busy: boolean;
  onEditorOpenChange: (open: boolean) => void;
}) {
  const [scope] = useState(() => ({
    owner: snapshotValidatedAuthSessionOwner(), epoch: snapshotVaultSessionEpoch(),
  }));
  const activeRef = useRef(false);
  useLayoutEffect(() => {
    activeRef.current = active;
    return () => { activeRef.current = false; };
  }, [active]);
  const isCurrent = useCallback(() => activeRef.current && scope.owner?.userId === credentials.userId &&
    isValidatedAuthSessionOwnerCurrent(scope.owner) && isVaultSessionEpochCurrent(scope.epoch),
  [credentials.userId, scope]);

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
  const inFlight = useRef(false);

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
    change: () => Promise<{ success: boolean; conflict?: boolean; appendedStepIds?: readonly string[] }>,
    receipt: string, item: SavedItem, plan?: GoalPlanInput,
  ) {
    if (!isCurrent() || busy || inFlight.current || status !== "ready") return;
    inFlight.current = true;
    setSaving(true);
    setMessage("");
    try {
      const result = await change();
      if (!isCurrent()) return;
      setEditor(null);
      if (!result.success) {
        setSelectedId("");
        setMessage(result.conflict
          ? "This item changed before it could be saved. Refresh to review the latest version."
          : "The save couldn’t be confirmed. Refresh to check the current item before trying again.");
        setStatus("reload");
        return;
      }
      // An acknowledged edit may already have appended steps even if the read fails.
      if (plan) setUpdatesApplied(true);
      setStatus("loading");
      const next = await GoalsPkmService.loadWorkspace(credentials, { fresh: true });
      if (!isCurrent()) return;
      if (!matchesReviewedChange(next, item, plan, result.appendedStepIds)) {
        throw new Error("Unconfirmed saved item");
      }
      setWorkspace(next);
      setStatus("ready");
      if (plan) setQuery(plan.title.trim());
      setSelectedId(item.id);
      setMessage(receipt);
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
    const reviewed = { ...plan, category: plan.category?.trim() || null };
    void confirm(() => GoalsPkmService.savePlan({
      ...credentials, isCurrent, confirmedByUser: true, goalId: editor.goal.id,
      expectedRevision: editor.goal.revision, plan: reviewed,
    }), "Goal updated.", editor.goal, reviewed);
  }

  function complete(item: SavedItem) {
    void confirm(() => isGoal(item)
      ? GoalsPkmService.setStatus({
          ...credentials, isCurrent, confirmedByUser: true,
          goalId: item.id, expectedRevision: item.revision, status: "completed",
        })
      : TodoListPkmService.setStatus({
          ...credentials, isCurrent, task: item, expectedRevision: item.revision, status: "done",
        }),
    isGoal(item) ? "Goal marked complete." : "Task marked complete.", item);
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

  if (!active) return null;

  return (
    <section aria-label={heading} className="my-3 max-w-xl space-y-3">
      <h3 className="break-words text-base font-semibold">{selected && status === "ready" && !editor ? selected.title : heading}</h3>
      {message && <p role="status" className="text-sm">{message}</p>}
      {status === "loading" && <p role="status" className="text-sm text-muted-foreground">Loading saved items…</p>}
      {status === "reload" && (
        <Button className="min-h-11" type="button" variant="plain" onClick={() => {
          setMessage("");
          void reload();
        }}>Refresh saved items</Button>
      )}
      {status === "ready" && (editor ? (
        <GoalEditor editing initial={{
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
            className="min-h-11 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />}
          {selected ? (
            <div className="space-y-2 break-words">
              {itemDetail(selected) && <p className="text-sm text-muted-foreground">{itemDetail(selected)}</p>}
              {isGoal(selected) && (
                <>
                  <p className="text-sm">{selected.outcome}</p>
                  <GoalProgress goal={selected} tasks={workspace?.tasks ?? []} />
                </>
              )}
              {linkedGoal && (
                <>
                  <p className="font-medium">{linkedGoal.title}</p>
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
                {!receiptGoalId && (matches.length > 1 || (!searching && items?.some(item => item.status !== "deleted" && item.id !== selected.id))) && (
                  <Button className="min-h-11" type="button" variant="plain" disabled={saving}
                    onClick={() => { setSelectedId(""); setQuery(""); setSearching(true); setMessage(""); }}>Choose another item</Button>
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
            <p className="text-sm text-muted-foreground">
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
            <AlertDialogCancel size="action">Cancel</AlertDialogCancel>
            <AlertDialogAction size="flow" disabled={controlsDisabled}
              onClick={() => { if (selected && isGoal(selected) && selected.id === confirmGoalId) complete(selected); }}>
              Mark complete
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
    </section>
  );
}