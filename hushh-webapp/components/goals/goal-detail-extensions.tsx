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

  useEffect(() => {
    if (!addingEntry) {
      setEntryUnit(goal.measureUnit ?? "");
    }
  }, [addingEntry, goal.measureUnit]);

  async function submitEntry(event: React.FormEvent) {
    event.preventDefault();
    if (!entryNote.trim() || saving || goal.status !== "active") return;
    const numeric = entryKind === "progress" && entryValue.trim() ? Number(entryValue) : undefined;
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
      setAddingEntry(false);
    }
  }

  const entries = goal.entries ?? [];
  const canLog = goal.status === "active";
  const visibleEntries = entries.slice(showAllEntries ? 0 : -ENTRY_PREVIEW_LIMIT).reverse();

  return (
    <div data-one-type-scale="16-14-12" className="space-y-4">
      {truth.isOverdue ? (
        <SurfaceCard className="border-[color:var(--app-warning-border)] bg-[color:var(--app-warning-tint)] p-4">
          <p role="note" data-one-type-role="label" className="text-one-label font-medium text-[color:var(--app-warning-deep)] dark:text-[color:var(--app-warning-bright)]">
            {truth.overdueSteps.length > 0
              ? `${truth.overdueSteps.length} ${truth.overdueSteps.length === 1 ? "step is" : "steps are"} overdue.`
              : "This goal’s target date has passed."}
          </p>
          <HelperText as="p" className="mt-1">
            Check off finished steps above, or tap Rename to adjust the target date.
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
              <SurfaceCard key={`${stage.name}-${stageIdx}`} className="space-y-2 p-4">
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
              <Button
                type="button"
                size="compact"
                variant="plain"
                className="min-h-10 [@media(pointer:coarse)]:min-h-11 rounded-full border border-border/80 bg-background px-3.5 text-foreground hover:bg-muted"
                disabled={saving}
                onClick={() => setAddingEntry(true)}
              >
                Log progress
              </Button>
            ) : null}
          </div>
          {canLog && addingEntry ? (
            <SurfaceCard className="p-4">
              <form onSubmit={submitEntry} className="space-y-3">
                <div className="flex flex-wrap gap-1.5">
                  {(["progress", "note", "boundary"] as const).map((kind) => (
                    <Button
                      key={kind}
                      type="button"
                      size="compact"
                      variant={entryKind === kind ? undefined : "plain"}
                      className={
                        entryKind === kind
                          ? "min-h-9 [@media(pointer:coarse)]:min-h-11 rounded-full px-3"
                          : "min-h-9 [@media(pointer:coarse)]:min-h-11 rounded-full border border-border/80 bg-background px-3 text-foreground hover:bg-muted"
                      }
                      aria-pressed={entryKind === kind}
                      disabled={saving}
                      onClick={() => setEntryKind(kind)}
                    >
                      {kind === "progress" ? "Progress" : kind === "boundary" ? "Boundary" : "Note"}
                    </Button>
                  ))}
                </div>
                {entryKind === "progress" ? (
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      aria-label="Progress value"
                      type="number"
                      step="any"
                      placeholder="Value (optional)"
                      value={entryValue}
                      onChange={(event) => setEntryValue(event.target.value)}
                    />
                    <Input
                      aria-label="Unit"
                      placeholder="Unit (kg, $, hrs)"
                      maxLength={32}
                      value={entryUnit}
                      onChange={(event) => setEntryUnit(event.target.value)}
                    />
                  </div>
                ) : null}
                <Input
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
              </form>
            </SurfaceCard>
          ) : null}

          {entries.length > 0 ? (
            <>
              <ul className="divide-y divide-border/60">
                {visibleEntries.map((entry) => (
                  <li key={entry.id} className="py-2 first:pt-0 last:pb-0">
                    <div data-one-type-role="caption" className="flex items-center justify-between gap-2 text-one-caption text-[color:var(--app-secondary-label)]">
                      <span className="capitalize">{entry.kind}</span>
                      <time dateTime={entry.at}>{formatEntryDate(entry.at)}</time>
                    </div>
                    <p className="mt-0.5 text-one-body text-foreground">
                      {entry.value !== undefined ? (
                        <strong className="mr-1.5">
                          {entry.value}
                          {entry.unit ? ` ${entry.unit}` : ""}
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
