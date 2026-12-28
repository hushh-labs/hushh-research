"use client";

import { format, isValid, parseISO } from "date-fns";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChatPlanningPreview, ChatPlanningReceipt, type ChatPlanningOutcome } from "@/components/agent/chat-planning-preview";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { GoalEditor } from "./goal-editor";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { areGoalsAvailable } from "@/lib/goals/availability";
import { beginGoalTaskReview, GOAL_MATCH_DESCRIPTION, type GoalTaskReview } from "@/lib/goals/goal-task-review";
import type { GoalPlanProposal } from "@/lib/goals/goal-plan-proposal";
import { Button } from "@hushh/morphy/ui/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { GoalsPkmService, type GoalPlanInput } from "@/lib/services/goals-pkm-service";
import type { TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

const NO_SAVED_TASKS: readonly TodoItem[] = [];

function formatTargetDateLabel(isoDate: string): string {
  const parsed = parseISO(isoDate);
  return isValid(parsed) ? format(parsed, "MMM d, yyyy") : isoDate;
}

// Earlier turns share the same layout, without credentials, editor state or live actions.
export function ChatGoalDraft({ plan, controls }: {
  plan: GoalPlanProposal;
  controls?: {
    selection: string;
    disabled: boolean;
    choose: (index: number) => void;
    onAnswer?: (answer: string) => void;
    save: () => void;
    edit: () => void;
    error: string | null;
    recovery?: ReactNode;
  };
}) {
  const approachPickerId = useId();
  const { approaches, clarification, stages, goalKind } = plan;
  const disabled = !controls || controls.disabled;
  const onAnswer = controls?.onAnswer;
  const showActions = !clarification && (!approaches || Boolean(controls?.selection));
  const hasStages = Boolean(stages?.length);
  const isBuying = goalKind === "buying";
  return (
    <section
      aria-label={controls ? "Draft goal" : "Earlier goal draft"}
      data-one-type-scale="16-14-12"
      className="my-3 max-w-xl space-y-3 rounded-[24px] border border-border/75 bg-card/95 p-4 shadow-sm"
    >
      <div className="min-w-0 space-y-1.5 break-words">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p data-one-type-role="caption" className="inline-flex items-center rounded-full border border-border/70 bg-foreground/[0.04] px-2.5 py-0.5 text-one-caption font-medium text-[color:var(--app-secondary-label)]">
            {controls ? "Review goal before saving" : "Earlier draft"}
          </p>
          {plan.targetDate && (
            <p data-one-type-role="caption" className="text-one-caption font-medium text-[color:var(--app-secondary-label)]">
              Target <time dateTime={plan.targetDate}>{formatTargetDateLabel(plan.targetDate)}</time>
            </p>
          )}
        </div>
        <h3 data-one-type-role="title" className="text-one-title font-semibold tracking-tight text-foreground">{plan.title}</h3>
        <p className="whitespace-pre-wrap text-one-body leading-relaxed text-foreground/85">{plan.outcome}</p>
      </div>
      {approaches && (
        <div role="group" aria-label="Goal approaches" className="grid min-w-0 grid-cols-1 gap-2">
          {approaches.map((approach, index) => (
            <Button key={approach.label} type="button" variant="plain"
              aria-pressed={controls?.selection === String(index)} disabled={disabled}
              aria-labelledby={`${approachPickerId}-choice-${index}`}
              aria-describedby={`${approachPickerId}-effect-${index}`}
              className="h-auto min-h-11 w-full min-w-0 justify-start rounded-[8px] border border-border px-3 py-2.5 text-left aria-pressed:bg-muted [&>span]:min-w-0 [&>span]:w-full"
              onClick={controls && (() => controls.choose(index))}>
              <span className="min-w-0 w-full space-y-0.5 whitespace-normal text-left [overflow-wrap:anywhere]">
                <span id={`${approachPickerId}-choice-${index}`} data-one-type-role="label" className="block text-one-label font-medium">{approach.label}</span>
                <span id={`${approachPickerId}-effect-${index}`} data-one-type-role="caption" className="block text-one-caption font-normal text-[color:var(--app-secondary-label)]">{approach.tradeoff}</span>
              </span>
            </Button>
          ))}
        </div>
      )}
      {(!approaches || controls?.selection) && hasStages && stages ? (
        <div aria-label="Goal stages" className="space-y-2.5">
          {stages.map((stage, stageIndex) => (
            <div key={`${stage.name}-${stageIndex}`} className="rounded-[8px] border border-border/70 bg-foreground/[0.02] px-3 py-2.5">
              <p data-one-type-role="caption" className="text-one-caption font-semibold text-foreground/90">
                {`Stage ${stageIndex + 1} - ${stage.name}${stage.timing ? ` (${stage.timing})` : ""}`}
              </p>
              <ul className="mt-1.5 space-y-1 text-one-body">
                {stage.steps.map((step, stepIndex) => (
                  <li key={`${step.title}-${stepIndex}`} className="flex items-start justify-between gap-2 break-words">
                    <span>{step.title}</span>
                    <span data-one-type-role="caption" className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-one-caption font-medium text-foreground/80">
                      {step.owner === "one" ? "One" : "You"}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (!approaches || controls?.selection) && Boolean(plan.steps?.length) ? (
        <div className="rounded-[8px] border border-border/70 bg-foreground/[0.02] px-3 py-2.5">
          <p data-one-type-role="caption" className="text-one-caption font-semibold text-foreground/90">Plan steps</p>
          <ul aria-label="Proposed tasks" className="mt-1.5 space-y-1.5 text-one-body">
            {plan.steps?.map(step => (
              <li key={step} className="flex items-start gap-2 break-words">
                <span className="mt-2 size-1.5 shrink-0 rounded-full bg-[color:var(--app-accent)]" aria-hidden="true" />
                <span>{step}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {clarification && (
        <div className="space-y-2">
          <p data-one-type-role="label" className="break-words text-one-label font-medium">{clarification.question}</p>
          <div role="group" aria-label="Answers" className="flex flex-wrap gap-2">
            {clarification.answers.map(answer => (
              <Button key={answer} type="button" variant="plain" disabled={disabled || !onAnswer}
                className="h-auto min-h-11 max-w-full rounded-[8px] border border-border px-3.5 py-2 text-left aria-pressed:bg-muted [&>span]:min-w-0"
                onClick={() => onAnswer?.(answer)}>
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{answer}</span>
              </Button>
            ))}
            {Boolean(plan.steps?.length) && (
              <Button
                type="button"
                variant="plain"
                disabled={disabled || !onAnswer}
                className="h-auto min-h-11 max-w-full rounded-[8px] border border-border/80 bg-background px-3.5 py-2 text-left hover:bg-muted [&>span]:min-w-0"
                onClick={() => onAnswer?.("Use the current goal draft with the steps shown.")}
              >
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">Use this draft</span>
              </Button>
            )}
          </div>
        </div>
      )}
      {controls?.error && <p role="alert" data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]">{controls.error}</p>}
      {controls?.recovery ?? (showActions && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
          {isBuying && onAnswer ? (
            <Button
              type="button"
              variant="plain"
              className="h-auto min-h-11 rounded-full border border-border/80 bg-background px-3.5 py-2 text-foreground hover:bg-muted"
              disabled={disabled}
              onClick={() => onAnswer(`Compare current prices now for ${plan.title}.`)}
            >
              Compare prices now
            </Button>
          ) : plan.targetDate && onAnswer ? (
            <>
              <Button
                type="button"
                variant="plain"
                className="h-auto min-h-11 rounded-full border border-border/80 bg-background px-3.5 py-2 text-foreground hover:bg-muted"
                disabled={disabled}
                onClick={() => onAnswer(`Change the target date for ${plan.title}.`)}
              >
                Change time
              </Button>
              <Button
                type="button"
                variant="plain"
                className="h-auto min-h-11 rounded-full border border-border/80 bg-background px-3.5 py-2 text-foreground hover:bg-muted"
                disabled={disabled}
                onClick={() => onAnswer(`Add a reminder for ${plan.title}.`)}
              >
                Add reminder
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="plain"
            className="h-auto min-h-11 rounded-full border border-border/80 bg-background px-4 py-2 text-foreground hover:bg-muted"
            disabled={disabled}
            onClick={controls?.edit}
          >
            Edit details
          </Button>
          <Button type="button" className="h-auto min-h-11 rounded-full px-4 py-2" disabled={disabled} onClick={controls?.save}>Save goal</Button>
        </div>
      ))}
    </section>
  );
}

export function ChatGoalPlanCard({
  draftId, restored = false, answered = false, proposal, credentials, onSettled, onEditorOpenChange, hidden, conversational = false,
  actionsDisabled = false, onAnswer, earlierTurn = false,
}: {
  /** The goal is saved under this id, so saving this card twice still makes one goal. */
  draftId: string;
  /** Read back from an earlier session, where the owner may already have saved it. */
  restored?: boolean;
  /** The owner finished with this draft on this device. It shows what came of it, not Save. */
  answered?: boolean;
  proposal: GoalPlanProposal;
  credentials: TodoWriteParams;
  /** `found` means an earlier save turned up. Nothing was saved just now. */
  onSettled?: (outcome: ChatPlanningOutcome, found?: boolean) => void;
  onEditorOpenChange?: (open: boolean) => void;
  hidden?: boolean;
  earlierTurn?: boolean;
  conversational?: boolean;
  actionsDisabled?: boolean;
  onAnswer?: (answer: string) => void;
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
  const [mustCheck] = useState(restored || answered);
  const [checkingSaved, setCheckingSaved] = useState(mustCheck);
  const [removed, setRemoved] = useState(false);
  // A silent token renewal keeps the review. Locking, or another owner, ends it.
  const [admission] = useState(() => ({
    owner: snapshotValidatedAuthSessionOwner(),
    unlock: snapshotVaultUnlockGeneration(),
  }));
  const reviewVersion = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => () => { reviewVersion.current += 1; }, []);
  // Ask once whether this draft was already saved. Saving again is safe either way.
  const settledRef = useRef(settle);
  settledRef.current = settle;
  const checkedFor = useRef(credentials);
  useEffect(() => {
    if (!mustCheck) return;
    let current = true;
    GoalsPkmService.findSavedDraft({ ...checkedFor.current, draftId, title: proposal.title }).then(goal => {
      if (!current) return;
      if (goal && goal.status !== "deleted") settledRef.current({ kind: "goal", state: "saved", goalId: goal.id }, true);
      else if (goal || answered) setRemoved(true);
    }).catch(() => { if (current && answered) setRemoved(true); }).finally(() => { if (current) setCheckingSaved(false); });
    return () => { current = false; };
  }, [mustCheck, answered, draftId, proposal.title]);

  function currentReview() {
    const { owner, unlock } = admission;
    const version = reviewVersion.current;
    return () => reviewVersion.current === version && owner?.userId === credentials.userId &&
      isValidatedAuthSessionOwnerCurrent(owner) && isVaultUnlockGenerationCurrent(unlock);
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

  function settle(next: Extract<ChatPlanningOutcome, { kind: "goal" }>, found?: boolean) {
    setOutcome(next);
    onSettled?.(next, found);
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
  const inlineDisabled = Boolean(hidden || actionsDisabled || saving || checking || checkingSaved || open);
  if ((earlierTurn || removed) && !submitted && !outcome) return <ChatGoalDraft plan={proposal} />;
  // A different review can temporarily own the controls. Keep the agent's question in the transcript.
  if (conversational && hidden && clarification && !submitted && !outcome) {
    return <p className="my-2 break-words text-one-body">{clarification.question}</p>;
  }
  const visible = !hidden || (conversational && Boolean(submitted));
  return (
    <div data-one-type-scale="16-14-12" hidden={!visible && !outcome}>
      {outcome ? <ChatPlanningReceipt outcome={outcome} /> : conversational && visible ? (
        <ChatGoalDraft plan={submitted ?? { ...inlinePlan, approaches, clarification }} controls={{
          selection,
          disabled: inlineDisabled,
          choose: index => {
            const choice = approaches?.[index];
            if (!choice) return;
            if (onAnswer) onAnswer(`I prefer ${choice.label}. Update the goal and tasks for that approach.`);
            else setSelection(String(index));
          },
          onAnswer,
          save: () => void save(inlinePlan),
          edit: openReview,
          error: open ? null : error,
          recovery: submitted && !open ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="plain" disabled={checking || saving || actionsDisabled}
                onClick={() => void checkSaveStatus()}>{checking ? "Checking…" : "Check status"}</Button>
              {canRetry && (
                <Button type="button" disabled={inlineDisabled}
                  onClick={() => void save(submitted)}>Retry save</Button>
              )}
            </div>
          ) : undefined,
        }} />
      ) : !hidden ? (
        <ChatPlanningPreview kind="goal" title={proposal.title}
          description={matchAvailable && !approaches && !submitted ? description + ". " + GOAL_MATCH_DESCRIPTION : description}
          reviewLabel={matchAvailable && !approaches && !submitted ? "Review with task suggestions" : undefined}
          onReview={openReview} onDismiss={() => settle({ kind: "goal", state: "dismissed" })} />
      ) : null}
      <Dialog modal open={open} onOpenChange={value => { if (!value) close(); }}>
        <DialogContent data-one-type-scale="16-14-12" className="flex max-h-[85dvh] flex-col overflow-hidden p-0 sm:max-w-xl" showCloseButton={!saving && !checking}
          onEscapeKeyDown={event => { event.preventDefault(); back(); }}>
          <DialogHeader className="shrink-0 px-4 pt-4 sm:px-5 sm:pt-5">
            <DialogTitle>{draft ? "Review goal plan" : "Choose an approach"}</DialogTitle>
            <DialogDescription>{draft
              ? "Edit the plan before saving. These tasks are for you to complete."
              : "Choose how you want to work toward this goal."}</DialogDescription>
          </DialogHeader>
          {draft ? (
            <>
              {approaches && chosenApproach ? (
                <div className="flex items-center justify-between gap-3 px-4 pt-3 sm:px-5">
                  <span data-one-type-role="label" className="min-w-0 break-words text-one-label font-medium">{chosenApproach.label}</span>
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
                      className="flex cursor-pointer items-start gap-3 rounded-[8px] border border-border p-3 data-[selected=true]:border-primary">
                      <RadioGroupItem id={id} value={value}
                        aria-labelledby={id + "-title"} aria-describedby={id + "-tradeoff"} className="mt-0.5" />
                      <span className="min-w-0 space-y-1.5 break-words text-one-body">
                        <span id={id + "-title"} data-one-type-role="label" className="block text-one-label font-medium">{approach.label}</span>
                        <span id={id + "-tradeoff"} data-one-type-role="caption" className="block text-one-caption text-[color:var(--app-secondary-label)]">{approach.tradeoff}</span>
                        <span data-one-type-role="caption" className="block text-one-caption text-[color:var(--app-secondary-label)]">First step · {approach.steps[0]}</span>
                      </span>
                    </label>
                  );
                })}
              </RadioGroup>
              {matchAvailable ? <p data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]">{GOAL_MATCH_DESCRIPTION}</p> : null}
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
