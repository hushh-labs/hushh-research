"use client";

import { useId, useMemo } from "react";
import Link from "next/link";
import { CheckCircle } from "@/components/icons";
import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { applyA2uiMessage, ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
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

const RECEIPT_ACTION_CLASSNAME =
  "inline-flex min-h-11 shrink-0 items-center justify-center rounded-full border border-foreground/10 bg-background/80 px-4 text-xs font-medium text-foreground transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] dark:border-white/12 dark:bg-white/[0.08] dark:hover:bg-white/[0.14]";

export function ChatPlanningReceipt({ outcome, onOpenGoal }: { outcome: ChatPlanningOutcome; onOpenGoal?: (id: string) => void }) {
  if (outcome.kind === "schedule_view") return null;
  if (outcome.kind === "goal") {
    const saved = outcome.state === "saved";
    const action = saved && (onOpenGoal ? (
      <button type="button" className={RECEIPT_ACTION_CLASSNAME} onClick={() => onOpenGoal(outcome.goalId)}>
        View goal
      </button>
    ) : areGoalsAvailable() && (
      <Link className={RECEIPT_ACTION_CLASSNAME} href={goalHref(outcome.goalId)}>
        View goal
      </Link>
    ));
    if (saved && outcome.confirmedInText) return action || null;
    return (
      <div className="inline-flex w-fit max-w-full flex-wrap items-center gap-2.5 rounded-[6px_18px_18px_18px] bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] min-h-11 px-3.5 py-1 text-sm text-foreground">
        {saved ? <CheckCircle className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> : null}
        <span className="font-medium">{saved ? "Goal saved" : "Goal proposal dismissed"}</span>
        {action}
      </div>
    );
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

  return (
    <div className="inline-flex w-fit max-w-full flex-wrap items-center gap-2.5 rounded-[6px_18px_18px_18px] bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] min-h-11 px-3.5 py-1 text-sm text-foreground">
      <span className="font-medium">{label}</span>
      <Link className={RECEIPT_ACTION_CLASSNAME} href={href}>View in Tasks</Link>
    </div>
  );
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
