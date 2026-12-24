"use client";

import { useId, useMemo } from "react";
import Link from "next/link";
import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { applyA2uiMessage, ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import { Button } from "@hushh/morphy/ui/button";
import { areGoalsAvailable } from "@/lib/goals/availability";
import { goalHref } from "@/lib/goals/goal-navigation";
import { ROUTES } from "@/lib/navigation/routes";
import { scheduledTaskHref } from "@/lib/services/pod-scheduled-tasks";

export type ChatPlanningOutcome =
  | { kind: "goal"; state: "saved"; goalId: string; confirmedInText?: boolean }
  | { kind: "goal"; state: "dismissed" }
  | { kind: "files"; state: "dismissed" }
  | { kind: "files" | "schedule"; state: "scheduled" | "running" | "completed"; taskId: string }
  | { kind: "schedule_view"; taskId?: string }
  | { kind: "schedule_control"; state: "paused" | "scheduled" | "pending_delivery" | "cancelled" | "cancelling"; taskId: string };

export function ChatPlanningReceipt({ outcome, onOpenGoal }: { outcome: ChatPlanningOutcome; onOpenGoal?: (id: string) => void }) {
  if (outcome.kind === "schedule_view") return null;
  if (outcome.kind === "goal") {
    const saved = outcome.state === "saved";
    const action = saved && (onOpenGoal ? (
      <Button type="button" variant="plain" className="min-h-11" onClick={() => onOpenGoal(outcome.goalId)}>View goal</Button>
    ) : areGoalsAvailable() && (
      <Link className="inline-flex min-h-11 items-center font-medium text-primary hover:underline" href={goalHref(outcome.goalId)}>View goal</Link>
    ));
    if (saved && outcome.confirmedInText) return action || null;
    return <div className="my-2 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
      <span>{saved ? "Goal saved" : "Goal proposal dismissed"}</span>
      {action}
    </div>;
  }
  const label = outcome.kind === "schedule_control"
    ? {
        paused: "Run paused",
        scheduled: "Run resumed",
        pending_delivery: "Resuming run. Delivery is pending.",
        cancelled: "Run cancelled",
        cancelling: "Stopping run",
      }[outcome.state]
    : outcome.kind === "schedule"
    ? { scheduled: "Run scheduled", running: "Run started", completed: "Run completed" }[outcome.state]
    : { dismissed: "File schedule dismissed", scheduled: "File organization scheduled",
        running: "File run started", completed: "File run completed" }[outcome.state];
  const href = "taskId" in outcome
    ? scheduledTaskHref(outcome.taskId) : ROUTES.ONE_TASKS;

  return <p className="my-2 flex flex-wrap items-baseline gap-x-2 text-sm text-muted-foreground">
    <span>{label}</span>
    <Link className="font-medium text-primary hover:underline" href={href}>View in Tasks</Link>
  </p>;
}

const reviewActions = {
  goal: { label: "Review plan", dismiss: "Dismiss goal proposal" },
  files: { label: "Choose file", dismiss: "Dismiss" },
} as const;

export function ChatPlanningPreview({ kind, title, description, reviewLabel, onReview, onDismiss }: {
  kind: keyof typeof reviewActions;
  title: string;
  description: string;
  reviewLabel?: string;
  onReview: () => void;
  onDismiss: () => void;
}) {
  const surfaceId = useId();
  const surface = useMemo(() => {
    const action = reviewActions[kind];
    return applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId,
        catalogId: ONE_A2UI_CATALOG,
        components: [
          { id: "root", component: "SurfaceCard", title, subtitle: description,
            children: ["actions"] },
          { id: "actions", component: "ActionRow", actions: [
            { intent: "review", label: reviewLabel ?? action.label, variant: "primary", requiresConfirmation: true },
            { intent: "dismiss", label: action.dismiss, variant: "ghost" },
          ] },
        ],
      },
    }).get(surfaceId);
  }, [description, kind, reviewLabel, surfaceId, title]);

  if (!surface) return null;
  return <A2uiSurfaceView surfaceId={surfaceId} surface={surface} hostOnly
    onSurfaceAction={(id, intent) => {
      if (id !== surfaceId) return;
      if (intent === "review") onReview();
      if (intent === "dismiss") onDismiss();
    }} />;
}
