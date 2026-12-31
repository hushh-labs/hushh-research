"use client";

import { useId, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button as ActionButton } from "@/components/ui/button";
import { HelperText } from "@/components/app-ui/typography";
import { TaskSurfaceBody, TaskSurfaceFooter } from "@hushh/morphy/ui/task-surfaces";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { Goal } from "@/lib/goals/goal-model";
import { resolveGoalMetrics, resolveGoalVisualType } from "@/lib/goals/goal-presentation";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { GoalFormSheet } from "./goal-form-sheet";
import { GoalTypeIconBadge } from "./goal-type-icon";

export function GoalUpdateProgressDialog({
  open,
  goal,
  tasksById,
  saving,
  error,
  onSave,
  onClose,
}: {
  /** Stays mounted while false so the sheet can slide away. */
  open: boolean;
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

  useBackLayer(ROUTES.ONE_GOALS, open ? 3 : 0, () => {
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
    <GoalFormSheet
      open={open}
      title="Update progress"
      description={`Update progress for ${goal.title}.`}
      busy={saving}
      onRequestClose={onClose}
    >
      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="contents">
        <TaskSurfaceBody className="space-y-4">
          <div className="flex items-center gap-3 rounded-[16px] border border-border/70 bg-[color:var(--app-neutral-fill)]/35 p-3.5">
            <GoalTypeIconBadge type={visualType} size="sm" />
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-semibold text-foreground">{goal.title}</p>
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
        </TaskSurfaceBody>

        <TaskSurfaceFooter>
          <ActionButton
            type="submit"
            size="prominent"
            disabled={saving || !rawValue.trim()}
            className="w-full justify-center"
          >
            {saving ? "Saving…" : "Save"}
          </ActionButton>
        </TaskSurfaceFooter>
      </form>
    </GoalFormSheet>
  );
}
