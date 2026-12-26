"use client";

import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText, SectionLabel } from "@/components/app-ui/typography";
import {
  deriveGoalTruth,
  type Goal,
} from "@/lib/goals/goal-model";
import { getGoalZone } from "@/lib/goals/goal-playbooks";
import type { TodoItem } from "@/lib/todos/todo-list-model";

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
}: {
  goal: Goal;
  tasksById: ReadonlyMap<string, TodoItem>;
}) {
  const truth = deriveGoalTruth(goal, tasksById);
  const zone = getGoalZone(goal.zoneId);
  const entries = goal.entries ?? [];

  return (
    <div data-one-type-scale="16-14-12" className="space-y-4">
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

      {entries.length > 0 ? (
        <section aria-label="Earlier entries" className="space-y-2">
          <SectionLabel as="h3" compact>{`Entries · ${entries.length}`}</SectionLabel>
          <SurfaceCard className="p-4">
            <ul className="divide-y divide-border/60">
              {[...entries].reverse().map((entry) => (
                <li key={entry.id} className="py-2 first:pt-0 last:pb-0">
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="capitalize">{entry.kind}</span>
                    <time dateTime={entry.at}>{formatEntryDate(entry.at)}</time>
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
          </SurfaceCard>
        </section>
      ) : null}
    </div>
  );
}
