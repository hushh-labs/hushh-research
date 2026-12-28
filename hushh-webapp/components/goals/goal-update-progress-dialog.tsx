"use client";

import { useId, useState, type FormEvent } from "react";
import { Dialog, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button as ActionButton } from "@/components/ui/button";
import { HelperText } from "@/components/app-ui/typography";
import { TaskDialogContent, TaskSurfaceBody } from "@hushh/morphy/ui/task-surfaces";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { Goal } from "@/lib/goals/goal-model";
import { resolveGoalMetrics, resolveGoalVisualType } from "@/lib/goals/goal-presentation";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { GoalTypeIconBadge } from "./goal-type-icon";

export function GoalUpdateProgressDialog({
  goal,
  tasksById,
  saving,
  error,
  onSave,
  onClose,
}: {
  goal: Goal;
  tasksById: ReadonlyMap<string, TodoItem>;
  saving: boolean;
  error: string | null;
  onSave: (entry: { value: number; unit?: string; note: string }) => Promise<boolean>;
  onClose: () => void;
}) {
  const inputId = useId();
  const metrics = resolveGoalMetrics(goal, tasksById);
  const visualType = resolveGoalVisualType(goal);
  const [rawValue, setRawValue] = useState(() =>
    metrics.isNumeric ? String(metrics.current) : "",
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  useBackLayer(ROUTES.ONE_GOALS, 3, () => {
    if (!saving) onClose();
    return true;
  });

  const inputLabel = metrics.isCurrency && metrics.currency
    ? `Current amount (${metrics.currency})`
    : metrics.unit
      ? `Current ${metrics.unit}`
      : "Current progress";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const trimmed = rawValue.trim();
    const numeric = Number(trimmed);
    if (!trimmed || !Number.isFinite(numeric) || numeric < 0) {
      setValidationError("Enter 0 or a positive number.");
      return;
    }
    setValidationError(null);
    const note = metrics.unit
      ? `Updated progress to ${numeric} ${metrics.unit}`
      : `Updated progress to ${numeric}`;
    const ok = await onSave({
      value: numeric,
      ...(metrics.unit ? { unit: metrics.unit } : {}),
      note,
    });
    if (ok) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <TaskDialogContent
        size="form"
        srDescription={`Update progress for ${goal.title}.`}
        showCloseButton={!saving}
        className="max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-[24px]"
      >
        <DialogHeader>
          <DialogTitle>Update progress</DialogTitle>
        </DialogHeader>
        <TaskSurfaceBody>
          <form noValidate onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="flex items-center gap-3 rounded-[16px] border border-border/70 bg-[color:var(--app-neutral-fill)]/35 p-3.5">
              <GoalTypeIconBadge type={visualType} size="sm" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-foreground">{goal.title}</p>
                <p className="text-xs text-[color:var(--app-secondary-label)]">
                  {metrics.metricLabel}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor={inputId} className="text-sm font-medium text-foreground">
                {inputLabel}
              </Label>
              <Input
                id={inputId}
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                autoFocus
                disabled={saving}
                value={rawValue}
                placeholder="0"
                aria-invalid={Boolean(validationError)}
                className="h-10 rounded-[12px] text-base tabular-nums"
                onChange={(event) => {
                  setRawValue(event.target.value);
                  setValidationError(null);
                }}
              />
              {validationError ? (
                <HelperText role="alert" className="text-destructive">
                  {validationError}
                </HelperText>
              ) : null}
              {error ? (
                <HelperText role="alert" className="text-destructive">
                  {error}
                </HelperText>
              ) : null}
            </div>

            <ActionButton
              type="submit"
              size="prominent"
              disabled={saving}
              className="w-full justify-center"
            >
              {saving ? "Saving…" : "Save"}
            </ActionButton>
          </form>
        </TaskSurfaceBody>
      </TaskDialogContent>
    </Dialog>
  );
}
