"use client";

import { useMemo, useState, type ComponentType } from "react";
import {
  Armchair,
  BookOpen,
  Briefcase,
  Compass,
  CreditCard,
  Heart,
  House,
  Moon,
  PencilSimple,
  Users,
} from "@/components/icons";
import { Dialog, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button as ActionButton } from "@/components/ui/button";
import { Button } from "@hushh/morphy/ui/button";
import { TaskDialogContent, TaskSurfaceBody } from "@hushh/morphy/ui/task-surfaces";
import { HelperText } from "@/components/app-ui/typography";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { Goal, GoalCheckinConfig, GoalStage, GoalZoneId } from "@/lib/goals/goal-model";
import {
  BUYING_GOAL_STAGES,
  BUYING_QUESTIONS,
  GOAL_ZONES,
  detectDuplicateActiveGoal,
  extractPersonalizedConstraints,
  getGoalZone,
  personalizeGoalStages,
} from "@/lib/goals/goal-playbooks";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";
import { cn } from "@/lib/utils";

type IntakePhase = "start" | "questions" | "preview";
type CheckinChoice = "none" | GoalCheckinConfig["cadence"];

const CHECKIN_CHOICES: readonly { value: CheckinChoice; label: string }[] = [
  { value: "none", label: "No reminders" },
  { value: "weekly", label: "Weekly" },
  { value: "biweekly", label: "Every 2 weeks" },
  { value: "monthly", label: "Monthly" },
] as const;

const EXAMPLE_GOAL_CHIPS = [
  "Buy an iPhone 16",
  "Lose 5 kg",
  "Land a staff role",
] as const;

const ZONE_ICON_MAP: Record<GoalZoneId, ComponentType<{ className?: string; weight?: "regular" }>> = {
  health: Heart,
  career: Briefcase,
  money: CreditCard,
  learning: BookOpen,
  relationships: Users,
  family: House,
  travel: Compass,
  home: Armchair,
  creativity: PencilSimple,
  mind: Moon,
};

function inferGoalZoneFromTitle(title: string): GoalZoneId | null {
  const q = title.trim().toLowerCase();
  if (!q) return null;
  if (/\b(buy|purchase|iphone|macbook|laptop|car|budget|save|saving|debt|invest|money|price)\b/.test(q)) {
    return "money";
  }
  if (/\b(kg|weight|run|gym|workout|sleep|fitness|health|marathon|diet)\b/.test(q)) {
    return "health";
  }
  if (/\b(role|job|career|promotion|interview|staff|resume|salary)\b/.test(q)) {
    return "career";
  }
  if (/\b(learn|course|study|language|spanish|cert|certification|read|book|skill)\b/.test(q)) {
    return "learning";
  }
  if (/\b(trip|travel|flight|kyoto|vacation|visit|hotel)\b/.test(q)) {
    return "travel";
  }
  if (/\b(family|parent|parents|kid|kids|baby|wedding)\b/.test(q)) {
    return "family";
  }
  if (/\b(friend|friends|partner|date|mentor|relationship)\b/.test(q)) {
    return "relationships";
  }
  if (/\b(home|house|move|apartment|declutter|clean|repair|room|kitchen)\b/.test(q)) {
    return "home";
  }
  if (/\b(write|writing|design|music|video|paint|draw|blog|podcast|project)\b/.test(q)) {
    return "creativity";
  }
  if (/\b(meditat|calm|focus|journal|mind|stress|tv|screen|habit)\b/.test(q)) {
    return "mind";
  }
  return null;
}

export function GoalsIntakeSheet({
  open,
  existingGoals,
  saving,
  error,
  readbackPending = false,
  saveUncertain = false,
  onVerifyDraftStatus,
  onRetryReadback,
  onCloseReadback,
  onCloseUncertain,
  onSave,
  onClose,
}: {
  open: boolean;
  existingGoals: readonly Goal[];
  saving: boolean;
  error?: string | null;
  readbackPending?: boolean;
  saveUncertain?: boolean;
  onVerifyDraftStatus?: () => void;
  onRetryReadback?: () => void;
  onCloseReadback?: () => void;
  onCloseUncertain?: () => void;
  onSave: (plan: GoalPlanInput) => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<IntakePhase>("start");
  const [goalTitle, setGoalTitle] = useState("");
  const [zoneId, setZoneId] = useState<GoalZoneId | null>(null);
  const [isPurchase, setIsPurchase] = useState(false);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [freeText, setFreeText] = useState("");
  const [personalNotes, setPersonalNotes] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [targetDateTouched, setTargetDateTouched] = useState(false);
  const [checkinChoice, setCheckinChoice] = useState<CheckinChoice>("none");

  const inferredZoneId = useMemo(() => inferGoalZoneFromTitle(goalTitle), [goalTitle]);
  const activeZoneId: GoalZoneId = zoneId ?? inferredZoneId ?? "career";
  const activeZone = getGoalZone(activeZoneId) ?? GOAL_ZONES[0]!;
  const isBuying = activeZoneId === "money" && isPurchase;
  const duplicateGoal = useMemo(
    () => detectDuplicateActiveGoal(goalTitle, existingGoals),
    [goalTitle, existingGoals],
  );
  const questions = isBuying ? BUYING_QUESTIONS : activeZone.questions;
  const currentQuestion = questions[questionIndex] ?? null;

  const { suggestedTargetDate } = useMemo(
    () => extractPersonalizedConstraints(`${goalTitle} ${personalNotes}`),
    [goalTitle, personalNotes],
  );
  const effectiveTargetDate = targetDateTouched ? targetDate : targetDate || suggestedTargetDate || "";
  const previewStages: readonly GoalStage[] = personalizeGoalStages({
    title: goalTitle,
    baseStages: isBuying ? BUYING_GOAL_STAGES : activeZone.stages,
    extraNotes: personalNotes,
    targetDate: effectiveTargetDate || null,
  });
  const flattenedSteps = previewStages
    .flatMap((stage) => stage.steps.map((step) => step.title))
    .slice(0, 8);

  function handleClose() {
    if (saving) return;
    if (readbackPending && onCloseReadback) {
      onCloseReadback();
      return;
    }
    if (saveUncertain && onCloseUncertain) {
      onCloseUncertain();
      return;
    }
    onClose();
  }

  useBackLayer(ROUTES.ONE_GOALS, open ? 3 : 0, () => {
    if (saving) return true;
    if (readbackPending) {
      if (onCloseReadback) onCloseReadback();
      else onClose();
      return true;
    }
    if (saveUncertain) return true;
    if (phase === "preview") {
      setQuestionIndex(Math.max(0, questions.length - 1));
      setPhase("questions");
      return true;
    }
    if (phase === "questions") {
      if (questionIndex > 0) setQuestionIndex((idx) => idx - 1);
      else setPhase("start");
      return true;
    }
    onClose();
    return true;
  });

  function startQuestions(selectedZone: GoalZoneId) {
    setZoneId(selectedZone);
    if (selectedZone !== "money") setIsPurchase(false);
    setQuestionIndex(0);
    setAnswers({});
    setPhase("questions");
  }

  function advanceWithAnswer(slot: string, value: string) {
    const clean = value.trim();
    if (!clean) return;
    setAnswers((prev) => ({ ...prev, [slot]: clean }));
    setFreeText("");
    const nextIdx = questionIndex + 1;
    if (nextIdx < questions.length) {
      setQuestionIndex(nextIdx);
    } else {
      setPhase("preview");
    }
  }

  function buildFinalPlan(): GoalPlanInput {
    const cleanTitle = goalTitle.trim() || `${activeZone.label} goal`;
    const labelBySlot = new Map(questions.map((q) => [q.slot, q.label]));
    const summaryBits = Object.entries(answers)
      .filter(([, val]) => val && val !== "Skip - you decide")
      .map(([slot, val]) => `${labelBySlot.get(slot) ?? "Preference"}: ${val}`);
    if (personalNotes.trim()) {
      summaryBits.push(`Details: ${personalNotes.trim()}`);
    }
    const outcome = summaryBits.length
      ? `${cleanTitle} (${summaryBits.join(" · ")})`
      : cleanTitle;

    return {
      title: cleanTitle,
      outcome,
      category: activeZone.label,
      targetDate: effectiveTargetDate || null,
      taskIds: [],
      steps: flattenedSteps,
      zoneId: activeZone.id,
      kind: "goal",
      mode: activeZone.defaultMode,
      goalKind: isBuying ? "buying" : "general",
      stages: previewStages.map((stage) => ({
        ...stage,
        steps: stage.steps.map((step) => ({ ...step })),
      })),
      checkin:
        checkinChoice === "none"
          ? null
          : {
              enabled: true,
              channel: "feed",
              cadence: checkinChoice,
            },
    };
  }

  function handleSaveGoal() {
    if (saving || readbackPending) return;
    onSave(buildFinalPlan());
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) handleClose(); }}>
      <TaskDialogContent
        size="form"
        overlayClassName="backdrop-blur-xl bg-background/70 dark:bg-black/75"
        srDescription="Guided conversational goal planner across 10 life zones."
        showCloseButton={!saving}
      >
        <DialogHeader>
          {phase === "start" ? (
            <>
              <DialogTitle className="text-xs font-medium text-muted-foreground">
                New goal
              </DialogTitle>
              <Label
                htmlFor="guided-goal-title"
                className="text-xl font-semibold leading-tight tracking-tight text-foreground"
              >
                What do you want to work toward?
              </Label>
              <p className="text-sm text-muted-foreground">
                Say it in your own words. One will build the plan.
              </p>
            </>
          ) : (
            <DialogTitle>
              {phase === "questions" ? activeZone.label : "Review your goal"}
            </DialogTitle>
          )}
        </DialogHeader>
        <TaskSurfaceBody>
          {phase === "start" ? (
            <div className="space-y-4">
              <div className="space-y-2.5">
                <Input
                  id="guided-goal-title"
                  placeholder="Buy an iPhone 16"
                  className="h-11 rounded-2xl"
                  value={goalTitle}
                  maxLength={240}
                  onChange={(event) => setGoalTitle(event.target.value)}
                />
                <div className="flex flex-wrap gap-1.5" aria-label="Example goals">
                  {EXAMPLE_GOAL_CHIPS.map((example) => (
                    <button
                      key={example}
                      type="button"
                      onClick={() => setGoalTitle(example)}
                      className="rounded-full border border-border bg-foreground/[0.025] px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                    >
                      {example}
                    </button>
                  ))}
                </div>
                {duplicateGoal ? (
                  <HelperText role="status" className="text-amber-600 dark:text-amber-400">
                    You already have an active goal named “{duplicateGoal.title}”. You can still continue or rename this one.
                  </HelperText>
                ) : null}
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-foreground">Life zone</p>
                  <p className="text-xs text-muted-foreground">One picks it from your words</p>
                </div>
                <div role="group" aria-label="Life zones" className="grid grid-cols-2 gap-2">
                  {GOAL_ZONES.map((zone) => {
                    const selected = activeZoneId === zone.id && Boolean(zoneId || inferredZoneId);
                    const ZoneIcon = ZONE_ICON_MAP[zone.id];
                    return (
                      <button
                        key={zone.id}
                        type="button"
                        onClick={() => startQuestions(zone.id)}
                        className={cn(
                          "flex min-h-11 items-center gap-2.5 rounded-2xl border px-3 py-2 text-left transition-colors",
                          selected
                            ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)]/45 text-foreground"
                            : "border-border bg-foreground/[0.015] text-foreground/90 hover:bg-muted/50",
                        )}
                      >
                        <ZoneIcon className="size-4 shrink-0 text-muted-foreground" weight="regular" />
                        <span className="truncate text-[13px] font-medium">{zone.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="space-y-2 pt-1">
                {!goalTitle.trim() ? (
                  <p className="text-center text-xs text-muted-foreground">
                    Add your goal to continue
                  </p>
                ) : null}
                <div className="flex items-center gap-2.5">
                  <ActionButton type="button" variant="secondary" size="action" onClick={handleClose}>
                    Cancel
                  </ActionButton>
                  {goalTitle.trim() ? (
                    <ActionButton
                      type="button"
                      variant="secondary"
                      size="action"
                      disabled={saving || readbackPending}
                      onClick={handleSaveGoal}
                    >
                      Just save it
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    type="button"
                    size="flow"
                    className="flex-1"
                    disabled={!goalTitle.trim()}
                    onClick={() => startQuestions(activeZoneId)}
                  >
                    Continue
                  </ActionButton>
                </div>
              </div>
            </div>
          ) : phase === "questions" && currentQuestion ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5" aria-label="Question progress">
                  {questions.map((q, idx) => (
                    <span
                      key={q.slot}
                      className={cn(
                        "h-1.5 w-6 rounded-full transition-colors",
                        idx <= questionIndex ? "bg-[color:var(--app-accent)]" : "bg-muted",
                      )}
                    />
                  ))}
                </div>
                <Button
                  type="button"
                  size="compact"
                  variant="none"
                  onClick={() => setPhase("preview")}
                >
                  Save now
                </Button>
              </div>
              <p className="text-base font-medium text-foreground">{currentQuestion.question}</p>
              <div role="group" aria-label="Quick replies" className="flex flex-wrap gap-2">
                {currentQuestion.chips.map((chip) => (
                  <Button
                    key={chip}
                    type="button"
                    variant="plain"
                    className="h-auto min-h-10 rounded-full border border-border px-3.5 py-1.5 text-sm"
                    onClick={() => advanceWithAnswer(currentQuestion.slot, chip)}
                  >
                    {chip}
                  </Button>
                ))}
              </div>
              {activeZoneId === "money" && questionIndex === 0 ? (
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="compact"
                    variant={isPurchase ? undefined : "plain"}
                    aria-pressed={isPurchase}
                    className={cn(
                      "h-auto min-h-9 rounded-full px-3.5 py-1.5 text-xs font-medium",
                      !isPurchase && "border border-border bg-foreground/[0.03] hover:bg-foreground/[0.06]",
                    )}
                    onClick={() => {
                      setIsPurchase((prev) => !prev);
                      setQuestionIndex(0);
                      setAnswers({});
                    }}
                  >
                    {isPurchase ? "Planning a purchase ✓" : "Planning a purchase?"}
                  </Button>
                </div>
              ) : null}
              <form
                className="flex items-center gap-2 pt-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (freeText.trim()) advanceWithAnswer(currentQuestion.slot, freeText);
                }}
              >
                <Input
                  aria-label="Type your own answer"
                  placeholder="Or type your own answer..."
                  value={freeText}
                  maxLength={240}
                  onChange={(event) => setFreeText(event.target.value)}
                />
                <ActionButton type="submit" size="compact" disabled={!freeText.trim()}>
                  Next
                </ActionButton>
              </form>
              <div className="flex justify-between pt-2">
                <ActionButton
                  type="button"
                  variant="secondary"
                  size="compact"
                  onClick={() => {
                    if (questionIndex > 0) setQuestionIndex((idx) => idx - 1);
                    else setPhase("start");
                  }}
                >
                  Back
                </ActionButton>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-1.5 rounded-xl border border-border/70 bg-foreground/[0.02] p-3.5">
                <p className="text-xs font-medium text-muted-foreground">{activeZone.label}</p>
                <p className="text-base font-semibold text-foreground">
                  {goalTitle.trim() || `${activeZone.label} goal`}
                </p>
                <div className="space-y-2 pt-2">
                  <div>
                    <Label htmlFor="guided-goal-notes" className="text-xs text-muted-foreground">
                      Personalize details (optional)
                    </Label>
                    <Input
                      id="guided-goal-notes"
                      placeholder="e.g. Save 10,000 rupees for my watch for next month"
                      className="mt-1 h-9"
                      disabled={saving || readbackPending || saveUncertain}
                      value={personalNotes}
                      maxLength={240}
                      onChange={(event) => setPersonalNotes(event.target.value)}
                    />
                  </div>
                  <div>
                    <Label htmlFor="guided-goal-date" className="text-xs text-muted-foreground">
                      Target date (optional)
                    </Label>
                    <Input
                      id="guided-goal-date"
                      type="date"
                      className="mt-1 h-9 max-w-[200px]"
                      disabled={saving || readbackPending || saveUncertain}
                      value={effectiveTargetDate}
                      onChange={(event) => {
                        setTargetDateTouched(true);
                        setTargetDate(event.target.value);
                      }}
                    />
                  </div>
                  <div className="space-y-1.5 pt-1">
                    <p className="text-xs text-muted-foreground">Check-ins (optional)</p>
                    <div role="group" aria-label="Check-in cadence" className="flex flex-wrap gap-1.5">
                      {CHECKIN_CHOICES.map((option) => {
                        const selected = checkinChoice === option.value;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={selected}
                            disabled={saving || readbackPending || saveUncertain}
                            onClick={() => setCheckinChoice(option.value)}
                            className={cn(
                              "min-h-8 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                              selected
                                ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)]/55 text-foreground"
                                : "border-border bg-background text-muted-foreground hover:bg-muted/50",
                            )}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
              {previewStages[0]?.steps[0] ? (
                <div className="rounded-xl border border-[color:var(--app-accent)]/30 bg-[color:var(--app-accent-tint)]/20 px-3 py-2.5">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    First step
                  </p>
                  <p className="mt-0.5 text-sm font-medium text-foreground">
                    {previewStages[0].steps[0].title}
                  </p>
                </div>
              ) : null}
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Plan stages ({previewStages.length})
                </p>
                <div className="max-h-52 space-y-2 overflow-y-auto pr-1">
                  {previewStages.map((stage, stageIdx) => (
                    <div key={stage.name} className="rounded-xl border border-border/70 px-3 py-2">
                      <p className="text-xs font-semibold text-foreground">
                        {`Stage ${stageIdx + 1} - ${stage.name}${stage.timing ? ` (${stage.timing})` : ""}`}
                      </p>
                      <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
                        {stage.steps.map((step) => (
                          <li key={step.title} className="flex items-start justify-between gap-2">
                            <span>{step.title}</span>
                            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                              {step.owner === "one" ? "One" : "You"}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
              {error ? (
                <div className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3">
                  <HelperText as="p" role="alert" className="text-destructive">
                    {error}
                  </HelperText>
                  {readbackPending || saveUncertain ? (
                    <div className="flex flex-wrap justify-end gap-2">
                      {onCloseReadback && readbackPending ? (
                        <ActionButton
                          type="button"
                          variant="secondary"
                          size="compact"
                          disabled={saving}
                          onClick={onCloseReadback}
                        >
                          Close
                        </ActionButton>
                      ) : null}
                      {readbackPending && onRetryReadback ? (
                        <ActionButton
                          type="button"
                          size="compact"
                          disabled={saving}
                          onClick={onRetryReadback}
                        >
                          Retry refresh
                        </ActionButton>
                      ) : saveUncertain && onVerifyDraftStatus ? (
                        <ActionButton
                          type="button"
                          size="compact"
                          disabled={saving}
                          onClick={onVerifyDraftStatus}
                        >
                          Check save status
                        </ActionButton>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="flex flex-wrap justify-between gap-2 pt-2">
                <ActionButton
                  type="button"
                  variant="secondary"
                  size="action"
                  disabled={saving || readbackPending || saveUncertain}
                  onClick={() => setPhase("start")}
                >
                  Edit
                </ActionButton>
                <ActionButton
                  type="button"
                  size="flow"
                  disabled={saving || readbackPending}
                  onClick={handleSaveGoal}
                >
                  {saving ? "Saving…" : "Save goal"}
                </ActionButton>
              </div>
            </div>
          )}
        </TaskSurfaceBody>
      </TaskDialogContent>
    </Dialog>
  );
}
