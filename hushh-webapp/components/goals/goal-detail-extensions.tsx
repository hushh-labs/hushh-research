"use client";

import { useEffect, useState } from "react";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText, SectionLabel } from "@/components/app-ui/typography";
import { Input } from "@/components/ui/input";
import { Button as ActionButton } from "@/components/ui/button";
import { Button } from "@hushh/morphy/ui/button";
import {
  deriveGoalTruth,
  type Goal,
  type GoalEntryKind,
} from "@/lib/goals/goal-model";
import { getGoalZone } from "@/lib/goals/goal-playbooks";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const ENTRY_PREVIEW_LIMIT = 10;
const ENTRY_DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function formatEntryDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso.slice(0, 10);
  }
  return ENTRY_DATE_FORMAT.format(parsed);
}

function isPercentUnit(unit: string | undefined): boolean {
  const normalized = (unit ?? "").trim().toLowerCase();
  return normalized === "%" || normalized === "percent" || normalized === "pct";
}

function formatEntryKindLabel(kind: GoalEntryKind): string {
  if (kind === "boundary") return "Rule / limit";
  if (kind === "progress") return "Progress";
  return "Note";
}

const ENTRY_VALUE_FORMAT = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });

function formatEntryMeasurement(value: number, unit?: string): string {
  const trimmedUnit = unit?.trim();
  const formatted = Number.isFinite(value) ? ENTRY_VALUE_FORMAT.format(value) : String(value);
  if (!trimmedUnit) return formatted;
  return trimmedUnit === "%" ? `${formatted}%` : `${formatted} ${trimmedUnit}`;
}

export function GoalDetailExtensions({
  goal,
  tasksById,
  saving,
  onLogEntry,
}: {
  goal: Goal;
  tasksById: ReadonlyMap<string, TodoItem>;
  saving: boolean;
  onLogEntry: (entry: { kind: GoalEntryKind; note: string; value?: number; unit?: string }) => Promise<boolean>;
}) {
  const truth = deriveGoalTruth(goal, tasksById);
  const zone = getGoalZone(goal.zoneId);
  const [addingEntry, setAddingEntry] = useState(false);
  const [showAllEntries, setShowAllEntries] = useState(false);
  const [entryKind, setEntryKind] = useState<GoalEntryKind>("progress");
  const [entryNote, setEntryNote] = useState("");
  const [entryValue, setEntryValue] = useState("");
  const [entryUnit, setEntryUnit] = useState(goal.measureUnit ?? "");
  const [entryError, setEntryError] = useState<string | null>(null);

  useEffect(() => {
    if (!addingEntry) {
      setEntryUnit(goal.measureUnit ?? "");
      setEntryError(null);
    }
  }, [addingEntry, goal.measureUnit]);

  async function submitEntry(event: React.FormEvent) {
    event.preventDefault();
    if (!entryNote.trim() || saving || goal.status !== "active") return;
    const rawValue = entryValue.trim();
    const numeric = entryKind === "progress" && rawValue ? Number(rawValue) : undefined;
    if (numeric !== undefined) {
      if (!Number.isFinite(numeric) || numeric < 0) {
        setEntryError("Enter 0 or a positive number.");
        return;
      }
      if (isPercentUnit(entryUnit) && numeric > 100) {
        setEntryError("Enter a percentage between 0 and 100.");
        return;
      }
    }
    setEntryError(null);
    const ok = await onLogEntry({
      kind: entryKind,
      note: entryNote.trim(),
      ...(numeric !== undefined && Number.isFinite(numeric) ? { value: numeric } : {}),
      ...(entryKind === "progress" && entryUnit.trim() ? { unit: entryUnit.trim() } : {}),
    });
    if (ok) {
      setEntryKind("progress");
      setEntryNote("");
      setEntryValue("");
      setEntryError(null);
      setAddingEntry(false);
    }
  }

  const entries = goal.entries ?? [];
  const canLog = goal.status === "active";
  const visibleEntries = entries.slice(showAllEntries ? 0 : -ENTRY_PREVIEW_LIMIT).reverse();

  return (
    <div data-one-type-scale="16-14-12" className="space-y-4">
      {truth.isOverdue ? (
        <SurfaceCard className="!overflow-hidden border-[color:var(--app-warning-border)] bg-[color:var(--app-warning-tint)] p-4">
          <p role="note" data-one-type-role="label" className="text-one-label font-medium text-[color:var(--app-warning-deep)] dark:text-[color:var(--app-warning-bright)]">
            {truth.overdueSteps.length > 0
              ? `${truth.overdueSteps.length} ${truth.overdueSteps.length === 1 ? "step is" : "steps are"} overdue.`
              : "This goal’s target date has passed."}
          </p>
          <HelperText as="p" className="mt-1">
            {truth.overdueSteps.length > 0
              ? "Check off finished steps above, or open Tasks to reschedule overdue steps."
              : truth.nextStep
                ? "Finish remaining steps above, or tap Edit goal to adjust the target date."
                : "Tap Edit goal to adjust the target date, or mark this goal complete."}
          </HelperText>
        </SurfaceCard>
      ) : null}

      {goal.stages && goal.stages.length > 0 ? (
        <section aria-label="Goal stages" className="space-y-2">
          <div className="flex items-center justify-between px-1">
            <SectionLabel as="h3" compact>
              {zone ? `${zone.label} · Stages` : "Stages"}
            </SectionLabel>
          </div>
          <div className="space-y-2">
            {goal.stages.map((stage, stageIdx) => (
              <SurfaceCard key={`${stage.name}-${stageIdx}`} className="space-y-2 !overflow-hidden p-4">
                <p data-one-type-role="label" className="text-one-label font-semibold text-foreground">
                  {`Stage ${stageIdx + 1} - ${stage.name}${stage.timing ? ` (${stage.timing})` : ""}`}
                </p>
                <ul className="space-y-1.5 text-one-body">
                  {stage.steps.map((step, stepIdx) => (
                    <li key={`${step.title}-${stepIdx}`} className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-foreground">{step.title}</span>
                        {step.why ? (
                          <p data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]">{step.why}</p>
                        ) : null}
                      </div>
                      <span data-one-type-role="caption" className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-one-caption font-medium text-[color:var(--app-secondary-label)]">
                        {step.owner === "one" ? "One" : "You"}
                      </span>
                    </li>
                  ))}
                </ul>
              </SurfaceCard>
            ))}
          </div>
        </section>
      ) : null}

      {canLog || entries.length > 0 ? (
        <section aria-label="Progress log" className="space-y-2">
          <div className="flex items-center justify-between px-1">
            {entries.length > 0 ? (
              <SectionLabel as="h3" compact>
                Entries · {entries.length}
              </SectionLabel>
            ) : null}
            {canLog && !addingEntry ? (
              <ActionButton
                type="button"
                size="compact"
                variant="outline"
                disabled={saving}
                onClick={() => setAddingEntry(true)}
                className="rounded-full border-border/80 bg-background px-3.5 text-xs font-semibold text-foreground hover:bg-muted/60"
              >
                Log progress
              </ActionButton>
            ) : null}
          </div>
          {canLog && addingEntry ? (
            <SurfaceCard className="!overflow-hidden p-4">
              <form noValidate onSubmit={submitEntry} className="space-y-3">
                <div className="flex flex-wrap gap-1.5">
                  {(["progress", "note", "boundary"] as const).map((kind) => (
                    <Button
                      key={kind}
                      type="button"
                      size="compact"
                      variant={entryKind === kind ? undefined : "plain"}
                      className={
                        entryKind === kind
                          ? "rounded-full"
                          : "rounded-full border border-border/80 bg-background text-foreground hover:bg-muted"
                      }
                      aria-pressed={entryKind === kind}
                      disabled={saving}
                      onClick={() => {
                        setEntryKind(kind);
                        setEntryError(null);
                      }}
                    >
                      {formatEntryKindLabel(kind)}
                    </Button>
                  ))}
                </div>
                <HelperText as="p">
                  {entryKind === "progress"
                    ? "Log a number or milestone toward this goal."
                    : entryKind === "boundary"
                      ? "Save a personal rule or limit to stay on track (for example, max 30 min on weekdays)."
                      : "Add a quick note or reflection for this goal."}
                </HelperText>
                {entryKind === "progress" ? (
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <label htmlFor="goal-entry-value" data-one-type-role="caption" className="block text-one-caption font-medium text-[color:var(--app-secondary-label)]">
                        Value (optional)
                      </label>
                      <Input
                        id="goal-entry-value"
                        aria-label="Progress value"
                        type="number"
                        min={0}
                        max={isPercentUnit(entryUnit) ? 100 : undefined}
                        step="any"
                        placeholder="e.g. 500 or 20"
                        value={entryValue}
                        onChange={(event) => {
                          setEntryValue(event.target.value);
                          setEntryError(null);
                        }}
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="goal-entry-unit" data-one-type-role="caption" className="block text-one-caption font-medium text-[color:var(--app-secondary-label)]">
                        Unit (optional)
                      </label>
                      <Input
                        id="goal-entry-unit"
                        aria-label="Unit"
                        placeholder="kg, $, hrs, %"
                        maxLength={32}
                        value={entryUnit}
                        onChange={(event) => {
                          setEntryUnit(event.target.value);
                          setEntryError(null);
                        }}
                      />
                    </div>
                  </div>
                ) : null}
                {entryError ? (
                  <HelperText as="p" role="alert" className="text-destructive">
                    {entryError}
                  </HelperText>
                ) : null}
                <div className="space-y-1">
                  <label htmlFor="goal-entry-note" data-one-type-role="caption" className="block text-one-caption font-medium text-[color:var(--app-secondary-label)]">
                    {entryKind === "boundary" ? "Rule or limit" : "Update note"} <span aria-hidden="true">*</span>
                  </label>
                  <Input
                    id="goal-entry-note"
                    aria-label="Entry note"
                    required
                    maxLength={500}
                    placeholder={
                      entryKind === "boundary"
                        ? "e.g. Home workouts only, max 30 min on weekdays"
                        : "Write a quick update..."
                    }
                    value={entryNote}
                    onChange={(event) => setEntryNote(event.target.value)}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {!entryNote.trim() ? (
                    <HelperText as="p">
                      Add a short note above to enable Save entry.
                    </HelperText>
                  ) : <span />}
                  <div className="flex justify-end gap-2">
                    <ActionButton
                      type="button"
                      size="compact"
                      variant="secondary"
                      disabled={saving}
                      onClick={() => setAddingEntry(false)}
                    >
                      Cancel
                    </ActionButton>
                    <ActionButton type="submit" size="compact" disabled={saving || !entryNote.trim()}>
                      Save entry
                    </ActionButton>
                  </div>
                </div>
              </form>
            </SurfaceCard>
          ) : null}

          {entries.length > 0 ? (
            <>
              <ul className="divide-y divide-border/60">
                {visibleEntries.map((entry) => (
                  <li key={entry.id} className="py-2 first:pt-0 last:pb-0">
                    <div data-one-type-role="caption" className="flex items-center justify-between gap-2 text-one-caption text-[color:var(--app-secondary-label)]">
                      <span>{formatEntryKindLabel(entry.kind)}</span>
                      <time dateTime={entry.at}>{formatEntryDate(entry.at)}</time>
                    </div>
                    <p className="mt-0.5 text-one-body text-foreground">
                      {entry.value !== undefined ? (
                        <strong className="mr-1.5">
                          {formatEntryMeasurement(entry.value, entry.unit)}
                        </strong>
                      ) : null}
                      {entry.note}
                    </p>
                  </li>
                ))}
              </ul>
              {entries.length > ENTRY_PREVIEW_LIMIT ? (
                <div className="pt-1">
                  <Button
                    type="button"
                    size="compact"
                    variant="plain"
                    onClick={() => setShowAllEntries((prev) => !prev)}
                  >
                    {showAllEntries ? "Show less" : `Show all (${entries.length})`}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
