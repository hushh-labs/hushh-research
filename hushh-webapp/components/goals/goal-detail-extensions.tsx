"use client";

import { useState } from "react";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText, SectionLabel } from "@/components/app-ui/typography";
import { Input } from "@/components/ui/input";
import { Button as ActionButton } from "@/components/ui/button";
import { Button } from "@hushh/morphy/ui/button";
import {
  deriveGoalTruth,
  type Goal,
  type GoalCheckinConfig,
  type GoalEntryKind,
} from "@/lib/goals/goal-model";
import { getGoalZone, trackGoalAnalyticsEvent } from "@/lib/goals/goal-playbooks";
import type { TodoItem } from "@/lib/todos/todo-list-model";

export function GoalDetailExtensions({
  goal,
  tasksById,
  saving,
  onLogEntry,
  onUpdateCheckin,
}: {
  goal: Goal;
  tasksById: ReadonlyMap<string, TodoItem>;
  saving: boolean;
  onLogEntry: (entry: { kind: GoalEntryKind; note: string; value?: number; unit?: string }) => Promise<boolean>;
  onUpdateCheckin: (checkin: GoalCheckinConfig | null) => Promise<boolean>;
}) {
  const truth = deriveGoalTruth(goal, tasksById);
  const zone = getGoalZone(goal.zoneId);
  const [addingEntry, setAddingEntry] = useState(false);
  const [entryKind, setEntryKind] = useState<GoalEntryKind>("progress");
  const [entryNote, setEntryNote] = useState("");
  const [entryValue, setEntryValue] = useState("");
  const [entryUnit, setEntryUnit] = useState(goal.measureUnit ?? "");

  async function submitEntry(event: React.FormEvent) {
    event.preventDefault();
    if (!entryNote.trim() || saving) return;
    const numeric = entryValue.trim() ? Number(entryValue) : undefined;
    const ok = await onLogEntry({
      kind: entryKind,
      note: entryNote.trim(),
      ...(numeric !== undefined && Number.isFinite(numeric) ? { value: numeric } : {}),
      ...(entryUnit.trim() ? { unit: entryUnit.trim() } : {}),
    });
    if (ok) {
      trackGoalAnalyticsEvent("entry_logged", { zoneId: goal.zoneId ?? null, kind: entryKind });
      setEntryNote("");
      setEntryValue("");
      setAddingEntry(false);
    }
  }

  async function setCheckin(channel: "off" | "feed" | "feed_push") {
    const next: GoalCheckinConfig | null =
      channel === "off"
        ? null
        : {
            enabled: true,
            channel,
            cadence: goal.checkin?.cadence ?? "weekly",
            dayOfWeek: goal.checkin?.dayOfWeek ?? 0,
            hourLocal: goal.checkin?.hourLocal ?? 9,
            unansweredCount: 0,
          };
    const ok = await onUpdateCheckin(next);
    if (ok) {
      trackGoalAnalyticsEvent("checkin_configured", {
        zoneId: goal.zoneId ?? null,
        channel,
      });
    }
  }

  const entries = goal.entries ?? [];
  const activeChannel = goal.checkin?.enabled ? goal.checkin.channel : "off";

  return (
    <div className="space-y-4">
      {truth.isOverdue ? (
        <SurfaceCard className="border-amber-500/40 bg-amber-500/5 p-4">
          <p role="note" className="text-sm font-medium text-amber-700 dark:text-amber-300">
            {truth.overdueSteps.length > 0
              ? `${truth.overdueSteps.length} ${truth.overdueSteps.length === 1 ? "step is" : "steps are"} overdue.`
              : "This goal’s target date has passed."}
          </p>
          <HelperText as="p" className="mt-1">
            Check off finished steps above, or tap Edit goal to adjust the target date.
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
                <p className="text-sm font-semibold text-foreground">
                  {`Stage ${stageIdx + 1} - ${stage.name}${stage.timing ? ` (${stage.timing})` : ""}`}
                </p>
                <ul className="space-y-1.5 text-sm">
                  {stage.steps.map((step, stepIdx) => (
                    <li key={`${step.title}-${stepIdx}`} className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-foreground">{step.title}</span>
                        {step.why ? (
                          <p className="text-xs text-muted-foreground">{step.why}</p>
                        ) : null}
                      </div>
                      <span className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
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

      <section aria-label="Progress log" className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <SectionLabel as="h3" compact>
            {entries.length ? `Entries · ${entries.length}` : "Entries"}
          </SectionLabel>
          {goal.status === "active" && !addingEntry ? (
            <Button
              type="button"
              size="compact"
              variant="plain"
              disabled={saving}
              onClick={() => setAddingEntry(true)}
            >
              + Log entry
            </Button>
          ) : null}
        </div>
        <SurfaceCard className="space-y-3 p-4">
          {addingEntry ? (
            <form onSubmit={submitEntry} className="space-y-3">
              <div className="flex flex-wrap gap-1.5">
                {(["progress", "note", "boundary"] as const).map((kind) => (
                  <Button
                    key={kind}
                    type="button"
                    size="compact"
                    variant={entryKind === kind ? undefined : "plain"}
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
          ) : null}

          {entries.length > 0 ? (
            <ul className="divide-y divide-border/60">
              {[...entries].reverse().slice(0, 10).map((entry) => (
                <li key={entry.id} className="py-2 first:pt-0 last:pb-0">
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="capitalize">{entry.kind}</span>
                    <time dateTime={entry.at}>{entry.at.slice(0, 10)}</time>
                  </div>
                  <p className="mt-0.5 text-sm text-foreground">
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
          ) : !addingEntry ? (
            <HelperText>
              Log progress numbers, milestones, or personal boundaries to keep this goal grounded.
            </HelperText>
          ) : null}
        </SurfaceCard>
      </section>

      {goal.status === "active" ? (
        <SurfaceCard className="space-y-2 p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">Check-ins</p>
            <span className="text-xs text-muted-foreground">
              {activeChannel === "off" ? "Off" : "Sundays 9 AM local"}
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {([
              { id: "off", label: "Off" },
              { id: "feed", label: "Feed only" },
              { id: "feed_push", label: "Feed + Push" },
            ] as const).map((option) => (
              <Button
                key={option.id}
                type="button"
                size="compact"
                variant={activeChannel === option.id ? undefined : "plain"}
                disabled={saving}
                onClick={() => void setCheckin(option.id)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </SurfaceCard>
      ) : null}
    </div>
  );
}
