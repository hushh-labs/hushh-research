"use client";

import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText, SectionLabel } from "@/components/app-ui/typography";
import {
  deriveGoalTruth,
  type Goal,
  type GoalEntryKind,
} from "@/lib/goals/goal-model";
import { getGoalZone } from "@/lib/goals/goal-playbooks";
import type { TodoItem } from "@/lib/todos/todo-list-model";

export function GoalDetailExtensions({
  goal,
  tasksById,
}: {
  goal: Goal;
  tasksById: ReadonlyMap<string, TodoItem>;
  saving?: boolean;
  onLogEntry?: (entry: { kind: GoalEntryKind; note: string; value?: number; unit?: string }) => Promise<boolean>;
}) {
  const truth = deriveGoalTruth(goal, tasksById);
  const zone = getGoalZone(goal.zoneId);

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
    </div>
  );
}
