"use client";

import { useId, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { HelperText } from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import { Plus, Trash2 } from "@/components/icons";
import { MAX_GOAL_STEPS } from "@/lib/goals/goal-model";
import { GOAL_ZONES } from "@/lib/goals/goal-playbooks";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";

/** The manual screen edits names, outcomes, dates, optional zone, and optional initial steps. */
export function ManualGoalEditor({ initial, saving, error, onSave, onCancel }: {
  initial: GoalPlanInput; saving: boolean; error: string | null;
  onSave: (plan: GoalPlanInput) => void; onCancel: () => void;
}) {
  const id = useId();
  const isEditing = Boolean(initial.title);
  const [title, setTitle] = useState(initial.title);
  const [outcome, setOutcome] = useState(
    initial.outcome.trim() && initial.outcome !== initial.title ? initial.outcome : "",
  );
  const [category, setCategory] = useState(initial.category ?? "");
  const [date, setDate] = useState(initial.targetDate ?? "");
  const [steps, setSteps] = useState<string[]>(() => initial.steps ?? []);
  const [newStep, setNewStep] = useState("");
  const [invalid, setInvalid] = useState(false);

  function addStep() {
    const clean = newStep.trim();
    if (!clean || steps.length >= MAX_GOAL_STEPS) return;
    setSteps((prev) => [...prev, clean]);
    setNewStep("");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!title.trim()) { setInvalid(true); return; }
    const pendingSteps = newStep.trim() ? [...steps, newStep.trim()] : steps;
    const cleanSteps = pendingSteps.map((s) => s.trim()).filter(Boolean);
    const matchedZone = GOAL_ZONES.find(
      (z) => z.label.toLowerCase() === category.trim().toLowerCase(),
    );
    // Keep existing associations. A name-only manual goal uses that
    // owner-authored name as its outcome in the existing record contract.
    onSave({
      ...initial,
      title: title.trim(),
      outcome: outcome.trim() || title.trim(),
      category: category.trim() || null,
      ...(matchedZone ? { zoneId: matchedZone.id } : {}),
      targetDate: date || null,
      ...(!isEditing && cleanSteps.length > 0 ? { steps: cleanSteps } : {}),
    });
  }

  return (
    <form
      noValidate
      onSubmit={submit}
      data-one-type-scale="16-14-12"
      className="space-y-4"
      aria-label={isEditing ? "Edit goal" : "New goal"}
    >
      <fieldset disabled={saving} className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${id}-name`} data-one-type-role="label">
              Goal name <span aria-hidden="true">*</span>
            </Label>
            {title.length >= 180 ? (
              <span data-one-type-role="caption" className="text-one-caption tabular-nums text-[color:var(--app-secondary-label)]">
                {title.length} / 240
              </span>
            ) : null}
          </div>
          <Input
            className="h-11"
            id={`${id}-name`}
            aria-label="Goal name"
            autoFocus
            required
            maxLength={240}
            placeholder="e.g. Read 15 pages every evening"
            value={title}
            aria-invalid={invalid}
            aria-describedby={invalid ? `${id}-error` : undefined}
            onChange={event => { setTitle(event.target.value); setInvalid(false); }}
          />
          {invalid ? <HelperText id={`${id}-error`} role="alert">Write a goal name to save.</HelperText> : null}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${id}-outcome`} data-one-type-role="label">Why / outcome (optional)</Label>
            {outcome.length >= 180 ? (
              <span data-one-type-role="caption" className="text-one-caption tabular-nums text-[color:var(--app-secondary-label)]">
                {outcome.length} / 240
              </span>
            ) : null}
          </div>
          <Input
            className="h-11"
            id={`${id}-outcome`}
            aria-label="Why / outcome (optional)"
            maxLength={240}
            value={outcome}
            placeholder="What does success look like?"
            onChange={event => setOutcome(event.target.value)}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor={`${id}-category`} data-one-type-role="label">Category (optional)</Label>
            <Input
              className="h-11"
              id={`${id}-category`}
              aria-label="Category (optional)"
              maxLength={80}
              placeholder="e.g. Health, Finance, Reading"
              value={category}
              onChange={event => setCategory(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-date`} data-one-type-role="label">Target date (optional)</Label>
            <Input
              className="h-11"
              id={`${id}-date`}
              type="date"
              value={date}
              onChange={event => setDate(event.target.value)}
            />
          </div>
        </div>

        {!isEditing ? (
          <div className="space-y-2">
            <Label htmlFor={`${id}-new-step`} data-one-type-role="label">
              First steps (optional)
            </Label>
            {steps.length > 0 ? (
              <ul className="space-y-1.5">
                {steps.map((step, index) => (
                  <li
                    key={`${step}-${index}`}
                    className="flex items-center justify-between gap-2 rounded-[8px] border border-border/70 bg-[color:var(--app-neutral-fill)]/35 px-3 py-1.5 text-one-body"
                  >
                    <span className="min-w-0 flex-1 break-words text-foreground">{step}</span>
                    <button
                      type="button"
                      aria-label={`Remove step ${index + 1}`}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:text-destructive"
                      onClick={() => setSteps((prev) => prev.filter((_, i) => i !== index))}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            {steps.length < MAX_GOAL_STEPS ? (
              <div className="flex items-center gap-2">
                <Input
                  className="h-11 min-w-0 flex-1"
                  id={`${id}-new-step`}
                  aria-label="Add a first step (optional)"
                  maxLength={240}
                  placeholder="Add a step to start with..."
                  value={newStep}
                  onChange={event => setNewStep(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === "Enter" && newStep.trim()) {
                      event.preventDefault();
                      addStep();
                    }
                  }}
                />
                <Button
                  type="button"
                  size="action"
                  variant="secondary"
                  disabled={!newStep.trim()}
                  onClick={addStep}
                >
                  <Plus className="size-4" aria-hidden="true" />
                  Add
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </fieldset>
      {error ? <HelperText role="alert">{error}</HelperText> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!title.trim() ? (
          <HelperText as="p">Enter a goal name to enable saving.</HelperText>
        ) : <span />}
        <div className="flex justify-end gap-2">
          <Button type="button" size="action" variant="secondary" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" size="flow" disabled={saving || !title.trim()}>
            {saving ? "Saving…" : isEditing ? "Save" : "Save goal"}
          </Button>
        </div>
      </div>
    </form>
  );
}
