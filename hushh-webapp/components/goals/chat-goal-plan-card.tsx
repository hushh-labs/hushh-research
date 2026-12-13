"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChatPlanningPreview, ChatPlanningReceipt, type ChatPlanningOutcome } from "@/components/agent/chat-planning-preview";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { GoalEditor } from "./goal-editor";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { areGoalsAvailable } from "@/lib/goals/availability";
import { beginGoalTaskReview, GOAL_MATCH_DESCRIPTION, type GoalTaskReview } from "@/lib/goals/goal-task-review";
import type { GoalPlanProposal } from "@/lib/goals/goal-plan-proposal";
import { Button } from "@/lib/morphy-ux/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { GoalsPkmService, type GoalPlanInput } from "@/lib/services/goals-pkm-service";
import type { TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

const NO_SAVED_TASKS: readonly TodoItem[] = [];

export function ChatGoalPlanCard({
  proposal, credentials, onSettled, onEditorOpenChange, hidden, conversational = false,
  actionsDisabled = false, onAnswer, onRefine,
}: {
  proposal: GoalPlanProposal;
  credentials: TodoWriteParams;
  onSettled?: (outcome: ChatPlanningOutcome) => void;
  onEditorOpenChange?: (open: boolean) => void;
  hidden?: boolean;
  conversational?: boolean;
  actionsDisabled?: boolean;
  onAnswer?: (answer: string) => void;
  onRefine?: (approach?: string) => void;
}) {
  const { approaches, clarification, ...basePlan } = proposal;
  const [open, setOpen] = useState(false);
  const [matchReview, setMatchReview] = useState<GoalTaskReview | null>(null);
  const matchAvailable = areGoalsAvailable();
  const [selection, setSelection] = useState("");
  const [draft, setDraft] = useState<GoalPlanInput | null>(null);
  const [submitted, setSubmitted] = useState<GoalPlanInput | null>(null);
  const approachPickerId = useId();
  const chosenApproach = selection === "" ? undefined : approaches?.[Number(selection)];
  const inlinePlan = chosenApproach ? { ...basePlan, steps: chosenApproach.steps } : basePlan;
  useLayoutEffect(() => {
    onEditorOpenChange?.(open);
    return () => onEditorOpenChange?.(false);
  }, [onEditorOpenChange, open]);
  const [outcome, setOutcome] = useState<ChatPlanningOutcome | null>(null);
  const [tasks, setTasks] = useState<TodoItem[] | null>(null);
  const [tasksFailed, setTasksFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftId] = useState(() => crypto.randomUUID());
  const [admission] = useState(() => ({
    owner: snapshotValidatedAuthSessionOwner(),
    epoch: snapshotVaultSessionEpoch(),
  }));
  const reviewVersion = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => () => { reviewVersion.current += 1; }, []);

  function currentReview() {
    const { owner, epoch } = admission;
    const version = reviewVersion.current;
    return () => reviewVersion.current === version && owner?.userId === credentials.userId &&
      isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch);
  }

  function close() {
    if (!inFlight.current) {
      reviewVersion.current += 1;
      setMatchReview(null);
      setOpen(false);
    }
    return true;
  }

  function backToApproaches() {
    if (inFlight.current || submitted) return;
    reviewVersion.current += 1;
    setMatchReview(null);
    setDraft(null);
  }

  function back() {
    if (approaches && draft && !submitted && !inFlight.current) {
      backToApproaches();
      return true;
    }
    return close();
  }

  useBackLayer(ROUTES.HOME, open ? 3 : 0, back);

  function settle(next: Extract<ChatPlanningOutcome, { kind: "goal" }>) {
    setOutcome(next);
    onSettled?.(next);
  }

  async function loadSavedTasks() {
    const current = currentReview();
    if (!current()) return;
    setTasks(null);
    setTasksFailed(false);
    try {
      const workspace = await GoalsPkmService.loadWorkspace(credentials);
      if (current()) setTasks(workspace.tasks.filter(task => task.status !== "deleted"));
    } catch {
      if (current()) setTasksFailed(true);
    }
  }

  function openReview() {
    if (!currentReview()()) return;
    setOpen(true);
    if (submitted) {
      if (tasks === null && !tasksFailed) void loadSavedTasks();
      return;
    }
    setError(null);
    if (!conversational) setSelection("");
    const initialPlan = conversational && chosenApproach ? inlinePlan : approaches ? null : basePlan;
    setDraft(initialPlan);
    if (initialPlan) {
      setMatchReview(beginGoalTaskReview(credentials.userId));
      void loadSavedTasks();
    }
  }

  function reviewApproach() {
    if (!chosenApproach || !currentReview()()) return;
    setMatchReview(beginGoalTaskReview(credentials.userId));
    setDraft({ ...basePlan, steps: chosenApproach.steps });
    void loadSavedTasks();
  }

  function completeSave(goalId: string) {
    setOpen(false);
    setMatchReview(null);
    setTasks(null);
    settle({ kind: "goal", state: "saved", goalId });
  }

  async function checkSaveStatus() {
    const current = currentReview();
    if (!submitted || inFlight.current || !current()) return;
    inFlight.current = true;
    setChecking(true);
    setCanRetry(false);
    setError(null);
    try {
      const goal = await GoalsPkmService.findByDraft({ ...credentials, draftId });
      if (!current()) return;
      if (goal?.status === "deleted") {
        setError("The saved goal was deleted.");
      } else if (goal) {
        completeSave(goal.id);
      } else {
        setCanRetry(true);
        setError("No saved goal was found. Retry this plan to confirm the save.");
      }
    } catch {
      if (current()) setError("Couldn’t check the save. Try checking again.");
    } finally {
      inFlight.current = false;
      if (current()) setChecking(false);
    }
  }

  async function save(plan: GoalPlanInput) {
    const current = currentReview();
    if (clarification || (submitted && !canRetry) || inFlight.current || !current()) return;
    // The first request may have persisted even if its response was lost.
    const submission = submitted ?? { ...plan, category: plan.category?.trim() || null };
    inFlight.current = true;
    setSubmitted(submission);
    setSaving(true);
    setCanRetry(false);
    setError(null);
    try {
      const { goalId, result, rejection } = await GoalsPkmService.create(
        submission,
        { ...credentials, confirmedByUser: true, draftId },
      );
      if (!current()) return;
      // A pre-write rejection only clears the lock when no earlier write is uncertain.
      if (!result.success && !submitted && rejection === "task_unavailable") {
        setSubmitted(null);
        setError("A linked task is no longer available. Remove its link to save this goal.");
        void loadSavedTasks();
        return;
      }
      if (!result.success) throw new Error("GOAL_SAVE_UNCONFIRMED");
      completeSave(goalId);
    } catch {
      if (current()) setError("Couldn’t confirm the save. Check its status before retrying.");
    } finally {
      inFlight.current = false;
      if (current()) setSaving(false);
    }
  }

  const stepCount = basePlan.steps?.length ?? 0;
  const description = submitted ? "Save needs confirmation" : approaches ? `${approaches.length} approaches` :
    stepCount ? `${stepCount} proposed ${stepCount === 1 ? "task" : "tasks"}` : "Goal proposal";
  const inlineDisabled = Boolean(hidden || actionsDisabled || saving || checking || open);
  const canSaveInline = !clarification && (!approaches || Boolean(chosenApproach));
  const visible = !hidden || (conversational && Boolean(submitted));
  const shownPlan = submitted ?? inlinePlan;
  return (
    <div hidden={!visible && !outcome}>
      {outcome ? <ChatPlanningReceipt outcome={outcome} /> : conversational && visible ? (
        <section aria-label="Draft goal" className="my-3 max-w-xl space-y-3">
          <div className="min-w-0 space-y-1 break-words">
            <p className="text-xs font-medium text-muted-foreground">Draft goal</p>
            <h3 className="text-base font-semibold">{shownPlan.title}</h3>
            <p className="whitespace-pre-wrap text-sm">{shownPlan.outcome}</p>
            {shownPlan.targetDate && (
              <p className="text-sm text-muted-foreground">Target <time dateTime={shownPlan.targetDate}>{shownPlan.targetDate}</time></p>
            )}
          </div>
          {approaches && !submitted && (
            <div role="group" aria-label="Goal approaches" className="grid min-w-0 grid-cols-1 gap-2">
              {approaches.map((approach, index) => (
                <Button key={approach.label} type="button" variant="plain"
                  aria-pressed={selection === String(index)} disabled={inlineDisabled}
                  aria-labelledby={`${approachPickerId}-choice-${index}`}
                  aria-describedby={`${approachPickerId}-effect-${index}`}
                  className="h-auto min-h-11 w-full min-w-0 justify-start rounded-xl border border-border px-3 py-2.5 text-left aria-pressed:bg-muted [&>span]:min-w-0 [&>span]:w-full"
                  onClick={() => {
                    if (onAnswer) onAnswer(`I prefer ${approach.label}. Update the goal and tasks for that approach.`);
                    else setSelection(String(index));
                  }}>
                  <span className="min-w-0 w-full space-y-0.5 whitespace-normal text-left [overflow-wrap:anywhere]">
                    <span id={`${approachPickerId}-choice-${index}`} className="block text-sm font-medium">{approach.label}</span>
                    <span id={`${approachPickerId}-effect-${index}`} className="block text-sm font-normal text-muted-foreground">{approach.tradeoff}</span>
                  </span>
                </Button>
              ))}
            </div>
          )}
          {(!approaches || chosenApproach || submitted) && Boolean(shownPlan.steps?.length) && (
            <ul aria-label="Proposed tasks" className="list-disc space-y-1 break-words pl-5 text-sm">
              {shownPlan.steps?.map(step => <li key={step}>{step}</li>)}
            </ul>
          )}
          {clarification && (
            <div className="space-y-2">
              <p className="break-words text-sm font-medium">{clarification.question}</p>
              <div role="group" aria-label="Answers" className="flex flex-wrap gap-2">
                {clarification.answers.map(answer => (
                  <Button key={answer} type="button" variant="plain" disabled={inlineDisabled || !onAnswer}
                    className="h-auto min-h-11 max-w-full rounded-2xl border border-border py-2 text-left aria-pressed:bg-muted [&>span]:min-w-0"
                    onClick={() => onAnswer?.(answer)}>
                    <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{answer}</span>
                  </Button>
                ))}
                {stepCount > 0 && (
                  <Button type="button" variant="none" disabled={inlineDisabled || !onAnswer}
                    onClick={() => onAnswer?.("Use the current goal draft with the steps shown.")}>Use this draft</Button>
                )}
              </div>
            </div>
          )}
          {error && !open && <p role="alert" className="text-sm text-muted-foreground">{error}</p>}
          {submitted && !open ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="plain" disabled={checking || saving || actionsDisabled}
                onClick={() => void checkSaveStatus()}>{checking ? "Checking…" : "Check status"}</Button>
              {canRetry && (
                <Button type="button" disabled={inlineDisabled}
                  onClick={() => void save(submitted)}>Retry save</Button>
              )}
            </div>
          ) : canSaveInline && !submitted ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={inlineDisabled} onClick={() => void save(inlinePlan)}>Save goal</Button>
              {onRefine && (
                <Button type="button" variant="plain" disabled={inlineDisabled} onClick={() => onRefine(chosenApproach?.label)}>Refine in Chat</Button>
              )}
              <Button type="button" variant="none" disabled={inlineDisabled} onClick={openReview}>Edit details</Button>
            </div>
          ) : null}
        </section>
      ) : !hidden ? (
        <ChatPlanningPreview kind="goal" title={proposal.title}
          description={matchAvailable && !approaches && !submitted ? description + ". " + GOAL_MATCH_DESCRIPTION : description}
          reviewLabel={matchAvailable && !approaches && !submitted ? "Review with task suggestions" : undefined}
          onReview={openReview} onDismiss={() => settle({ kind: "goal", state: "dismissed" })} />
      ) : null}
      <Dialog modal open={open} onOpenChange={value => { if (!value) close(); }}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto p-0 sm:max-w-xl" showCloseButton={!saving && !checking}
          onEscapeKeyDown={event => { event.preventDefault(); back(); }}>
          <DialogHeader className="px-4 pt-4 sm:px-5 sm:pt-5">
            <DialogTitle>{draft ? "Review goal plan" : "Choose an approach"}</DialogTitle>
            <DialogDescription>{draft
              ? "Edit the plan before saving. These tasks are for you to complete."
              : "Choose how you want to work toward this goal."}</DialogDescription>
          </DialogHeader>
          {draft ? (
            <>
              {approaches && chosenApproach ? (
                <div className="flex items-center justify-between gap-3 px-4 pt-3 sm:px-5">
                  <span className="min-w-0 break-words text-sm font-medium">{chosenApproach.label}</span>
                  {submitted ? null : <Button type="button" variant="none" size="compact"
                    className="min-h-11 shrink-0" onClick={backToApproaches}>Change approach</Button>}
                </div>
              ) : null}
              <GoalEditor matchReview={submitted ? null : matchReview} initial={submitted ?? draft} tasks={tasks ?? NO_SAVED_TASKS} owner={credentials}
                editing={false} saving={saving} error={error}
                saveRecovery={submitted && !saving ? { checking, canRetry, onCheckStatus: () => void checkSaveStatus() } : undefined}
                savedTasksState={tasks ? "ready" : tasksFailed ? "failed" : "loading"}
                onRetrySavedTasks={() => void loadSavedTasks()} onCancel={close} onSave={plan => void save(plan)} />
            </>
          ) : approaches ? (
            <div className="space-y-4 p-4 sm:p-5">
              <RadioGroup aria-label="Goal approaches" value={selection} onValueChange={setSelection}>
                {approaches.map((approach, index) => {
                  const value = String(index);
                  const id = approachPickerId + "-approach-" + value;
                  return (
                    <label key={value} htmlFor={id} data-selected={selection === value}
                      className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 data-[selected=true]:border-primary">
                      <RadioGroupItem id={id} value={value}
                        aria-labelledby={id + "-title"} aria-describedby={id + "-tradeoff"} className="mt-0.5" />
                      <span className="min-w-0 space-y-1.5 break-words text-sm">
                        <span id={id + "-title"} className="block font-medium">{approach.label}</span>
                        <span id={id + "-tradeoff"} className="block text-muted-foreground">{approach.tradeoff}</span>
                        <span className="block text-muted-foreground">First step · {approach.steps[0]}</span>
                      </span>
                    </label>
                  );
                })}
              </RadioGroup>
              {matchAvailable ? <p className="text-sm text-muted-foreground">{GOAL_MATCH_DESCRIPTION}</p> : null}
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="none" onClick={close}>Cancel</Button>
                <Button type="button" disabled={!chosenApproach} onClick={reviewApproach}>
                  {matchAvailable ? "Review approach with suggestions" : "Review selected approach"}
                </Button>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
