"use client";

import { useId, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { HelperText } from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";

/** The manual screen edits names, outcomes, and dates; Chat retains its separate plan review. */
export function ManualGoalEditor({ initial, saving, error, onSave, onCancel }: {
  initial: GoalPlanInput; saving: boolean; error: string | null;
  onSave: (plan: GoalPlanInput) => void; onCancel: () => void;
}) {
  const id = useId();
  const [title, setTitle] = useState(initial.title);
  const [outcome, setOutcome] = useState(
    initial.outcome.trim() && initial.outcome !== initial.title ? initial.outcome : "",
  );
  const [date, setDate] = useState(initial.targetDate ?? "");
  const [invalid, setInvalid] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!title.trim()) { setInvalid(true); return; }
    // Keep existing associations. A name-only manual goal uses that
    // owner-authored name as its outcome in the existing record contract.
    onSave({ ...initial, title: title.trim(), outcome: outcome.trim() || title.trim(),
      category: initial.category ?? null, targetDate: date || null });
  }
  return <form noValidate onSubmit={submit} data-one-type-scale="16-14-12" className="space-y-5" aria-label={initial.title ? "Edit goal" : "New goal"}>
    <fieldset disabled={saving} className="space-y-4">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`${id}-name`} data-one-type-role="label">Goal name <span aria-hidden="true">*</span></Label>
          {title.length >= 180 ? (
            <span data-one-type-role="caption" className="text-one-caption tabular-nums text-[color:var(--app-secondary-label)]">
              {title.length} / 240
            </span>
          ) : null}
        </div>
        <Input className="h-11" id={`${id}-name`} aria-label="Goal name" autoFocus required maxLength={240} value={title}
          aria-invalid={invalid} aria-describedby={invalid ? `${id}-error` : undefined}
          onChange={event => { setTitle(event.target.value); setInvalid(false); }} />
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
        <Input className="h-11" id={`${id}-outcome`} aria-label="Why / outcome (optional)" maxLength={240} value={outcome}
          placeholder="What does success look like?"
          onChange={event => setOutcome(event.target.value)} />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${id}-date`} data-one-type-role="label">Target date (optional)</Label>
        <Input className="h-11" id={`${id}-date`} type="date" value={date} onChange={event => setDate(event.target.value)} />
      </div>
    </fieldset>
    {error ? <HelperText role="alert">{error}</HelperText> : null}
    <div className="flex justify-end gap-2">
      <Button type="button" size="action" variant="secondary" disabled={saving} onClick={onCancel}>Cancel</Button>
      <Button type="submit" size="flow" disabled={saving || !title.trim()}>{saving ? "Saving…" : initial.title ? "Save" : "Save goal"}</Button>
    </div>
  </form>;
}
