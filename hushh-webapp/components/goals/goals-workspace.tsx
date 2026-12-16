"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { NativeWorkspaceRoute, type NativeWorkspaceSurfaceSection } from "@/lib/capacitor/native-workspace-surface";
import { AppPageContentRegion, AppPageHeaderRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText } from "@/components/app-ui/typography";
import { useAuth } from "@/hooks/use-auth";
import type { Goal, GoalStatus } from "@/lib/goals/goal-model";
import { goalTasksHref, readGoalLinkId } from "@/lib/goals/goal-navigation";
import { Button } from "@/lib/morphy-ux/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { usePkmDomainChangeRevision } from "@/lib/pkm/use-pkm-domain-change-revision";
import { GoalsPkmService, type GoalPlanInput } from "@/lib/services/goals-pkm-service";
import { readGoalsPlanFromPodCustody } from "@/lib/services/pod-goals-plan-sync";
import { TODO_LIST_PKM_DOMAIN, type TodoItem, type TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { areGoalsAvailable } from "@/lib/goals/availability";
import { beginGoalTaskReview, GOAL_MATCH_DESCRIPTION, type GoalTaskReview } from "@/lib/goals/goal-task-review";
import { resolveDiagnosticEnvironment } from "@/lib/app-env";
import { GoalEditor } from "./goal-editor";
import { scheduledRunSummary, scheduledStateLabel } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { scheduledTaskHref } from "@/lib/navigation/scheduled-run-link";
import { GoalScheduledRuns, useGoalScheduledRuns } from "./goal-scheduled-runs";

type Workspace = Awaited<ReturnType<typeof GoalsPkmService.loadWorkspace>>;
type Draft = { id: string; goal: Goal | null; initial: GoalPlanInput; matchReview: GoalTaskReview | null };
const EMPTY_PLAN: GoalPlanInput = { title: "", outcome: "", category: null, taskIds: [] };
const STATUS_LABEL = { active: "Active", completed: "Completed", archived: "Archived" } as const;
const TARGET_DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });

function targetDateLabel(value: string): string {
  return "Target " + TARGET_DATE_FORMAT.format(new Date(value + "T12:00:00Z"));
}

function GoalsShell({ title = "Goals", actions, dataState, children, frame }: {
  frame?: React.RefObject<HTMLDivElement | null>;
  title?: string;
  actions?: React.ReactNode;
  dataState: "loading" | "loaded" | "empty-valid" | "unavailable-valid";
  children: React.ReactNode;
}) {
  return (
    <AppPageShell ref={frame} width="reading" fitContent data-one-type-scale="16-14-12" nativeTest={{
      routeId: ROUTES.ONE_GOALS, marker: "native-route-one-goals", authState: "authenticated", dataState,
    }}>
      <AppPageHeaderRegion>
        <PageHeader title={title} titleRole="agent" actionsInlineMobile actions={actions} />
      </AppPageHeaderRegion>
      <AppPageContentRegion className="space-y-4 pb-6">{children}</AppPageContentRegion>
    </AppPageShell>
  );
}

export function GoalsWorkspace() {
  const { userId } = useAuth();
  const requestedId = readGoalLinkId(useSearchParams()?.get("goal"));
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const currentUserKey = userId ?? null;
  const [lockState, setLockState] = useState(() => ({
    userId: currentUserKey,
    wasUnlocked: isVaultUnlocked,
    explicitlyLocked: false,
  }));
  let explicitlyLocked = lockState.explicitlyLocked;
  if (lockState.userId !== currentUserKey) {
    explicitlyLocked = false;
    setLockState({
      userId: currentUserKey,
      wasUnlocked: isVaultUnlocked,
      explicitlyLocked: false,
    });
  } else if (isVaultUnlocked && (!lockState.wasUnlocked || lockState.explicitlyLocked)) {
    explicitlyLocked = false;
    setLockState({
      userId: currentUserKey,
      wasUnlocked: true,
      explicitlyLocked: false,
    });
  } else if (!isVaultUnlocked && lockState.wasUnlocked && !lockState.explicitlyLocked) {
    explicitlyLocked = true;
    setLockState({
      userId: currentUserKey,
      wasUnlocked: true,
      explicitlyLocked: true,
    });
  }
  const credentials = useMemo(() => userId && isVaultUnlocked && vaultKey && vaultOwnerToken
    ? { userId, vaultKey, vaultOwnerToken } : null, [userId, isVaultUnlocked, vaultKey, vaultOwnerToken]);

  if (!credentials) {
    if (userId && !explicitlyLocked) {
      return (
        <ColdPodGoalsWorkspace
          key={`cold:${userId}:${requestedId ?? ""}`}
          userId={userId}
          requestedId={requestedId}
        />
      );
    }
    return (
      <GoalsShell dataState="unavailable-valid">
        <SurfaceCard className="p-4"><HelperText>Unlock your vault to view and edit your goals.</HelperText></SurfaceCard>
      </GoalsShell>
    );
  }
  return <OwnerGoalsWorkspace key={`${credentials.userId}:${requestedId ?? ""}`}
    credentials={credentials} requestedId={requestedId} />;
}

function ColdPodGoalsWorkspace({
  userId,
  requestedId,
}: {
  userId: string;
  requestedId: string | null;
}) {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState(requestedId);
  const [projected, setProjected] = useState<{
    available: boolean;
    goals: Goal[];
    tasks: TodoItem[];
  } | null>(null);

  useEffect(() => {
    const epoch = snapshotVaultSessionEpoch();
    const controller = new AbortController();
    void readGoalsPlanFromPodCustody({ userId, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted && isVaultSessionEpochCurrent(epoch) && result.available) {
          setProjected({ available: true, goals: result.goals, tasks: result.tasks });
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [userId]);

  const goals = useMemo(
    () =>
      (projected?.goals ?? [])
        .filter((goal) => goal.status !== "deleted")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [projected],
  );
  const selected = goals.find((goal) => goal.id === selectedId);
  const tasksById = useMemo(
    () => new Map((projected?.tasks ?? []).map((task) => [task.id, task])),
    [projected],
  );
  const showAllGoals = useCallback(() => {
    setSelectedId(null);
    if (requestedId) router.replace(ROUTES.ONE_GOALS, { scroll: false });
  }, [requestedId, router]);

  useBackLayer(ROUTES.ONE_GOALS, selectedId ? 2 : 0, () => {
    showAllGoals();
    return true;
  });

  if (!projected?.available) {
    return (
      <GoalsShell dataState="unavailable-valid">
        <SurfaceCard className="p-4">
          <HelperText>Unlock your vault to view and edit your goals.</HelperText>
        </SurfaceCard>
      </GoalsShell>
    );
  }

  const tasksHref = goalTasksHref(selected?.id);
  const statusLabel = (goal: Goal) =>
    goal.status === "deleted" ? "Unavailable" : STATUS_LABEL[goal.status];
  const completedSteps = (goal: Goal) =>
    goal.taskIds.filter((id) => tasksById.get(id)?.status === "done").length;

  return (
    <GoalsShell
      title={selected ? selected.title : "Goals"}
      dataState={goals.length ? "loaded" : "empty-valid"}
      actions={
        !selectedId ? (
          <>
            <Link
              href={tasksHref}
              className="inline-flex min-h-11 items-center px-3 text-sm font-medium text-primary hover:underline"
            >
              Tasks
            </Link>
            <Button disabled>New goal</Button>
          </>
        ) : null
      }
    >
      <HelperText as="p" role="status">
        Synced from your private agent. Unlock your vault to add or edit goals.
      </HelperText>
      {selected ? (
        <SurfaceCard>
          <div className="grid min-w-0 gap-5 p-4 sm:gap-6 sm:p-6">
            <div className="grid gap-3">
              <p className="whitespace-pre-wrap break-words leading-relaxed">{selected.outcome}</p>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                <span className="rounded-full bg-muted px-2.5 py-1 font-medium text-foreground">
                  {statusLabel(selected)}
                </span>
                {selected.targetDate ? (
                  <time className="whitespace-nowrap" dateTime={selected.targetDate}>
                    {targetDateLabel(selected.targetDate)}
                  </time>
                ) : null}
              </div>
            </div>
            <section aria-label="Linked tasks" className="border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <h2 className="font-semibold">Linked tasks</h2>
                  {selected.taskIds.length ? (
                    <HelperText>
                      {completedSteps(selected)} of {selected.taskIds.length} done
                    </HelperText>
                  ) : null}
                </div>
                <Link
                  href={tasksHref}
                  className="inline-flex min-h-11 items-center rounded-md px-1 text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2"
                >
                  Open Tasks
                </Link>
              </div>
              {selected.taskIds.length ? (
                <ul className="divide-y divide-border">
                  {selected.taskIds.map((id) => {
                    const task = tasksById.get(id);
                    return (
                      <li
                        key={id}
                        className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 py-3 text-sm leading-relaxed"
                      >
                        <span className="min-w-0 break-words">
                          {task?.title ?? "Unavailable task"}
                        </span>
                        {task ? (
                          <span className="whitespace-nowrap text-muted-foreground">
                            {task.status === "done" ? "Done" : "To do"}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <HelperText>No tasks linked yet.</HelperText>
              )}
            </section>
          </div>
        </SurfaceCard>
      ) : selectedId ? (
        <SurfaceCard className="space-y-2 p-4">
          <HelperText role="status">This goal is unavailable.</HelperText>
          <Button variant="none" onClick={showAllGoals}>
            All goals
          </Button>
        </SurfaceCard>
      ) : goals.length ? (
        <ul className="space-y-2">
          {goals.map((goal) => (
            <li key={goal.id}>
              <button
                type="button"
                onClick={() => setSelectedId(goal.id)}
                className="w-full rounded-xl text-left outline-offset-2 focus-visible:outline-2"
              >
                <SurfaceCard className="space-y-1 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span className="min-w-0 break-words font-medium">{goal.title}</span>
                    <span className="text-sm text-muted-foreground">{statusLabel(goal)}</span>
                  </div>
                  <p className="line-clamp-2 text-sm text-muted-foreground">{goal.outcome}</p>
                  {goal.targetDate ? (
                    <time className="text-sm text-muted-foreground" dateTime={goal.targetDate}>
                      {targetDateLabel(goal.targetDate)}
                    </time>
                  ) : null}
                </SurfaceCard>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <SurfaceCard className="space-y-1 p-4 sm:p-5">
          <h2 className="font-medium">No goals yet</h2>
          <HelperText>
            Describe an outcome you want to reach, then link the tasks that help you get there.
          </HelperText>
        </SurfaceCard>
      )}
    </GoalsShell>
  );
}

function OwnerGoalsWorkspace({ credentials, requestedId }: { credentials: TodoWriteParams; requestedId: string | null }) {
  useInterfaceRevision();
  const router = useRouter();
  const frame = useRef<HTMLDivElement>(null);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [selectedId, setSelectedId] = useState(requestedId);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const readVersion = useRef(0);
  const domainRevision = usePkmDomainChangeRevision(credentials.userId, TODO_LIST_PKM_DOMAIN);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const reload = useCallback(async () => {
    const version = ++readVersion.current;
    const epoch = snapshotVaultSessionEpoch();
    const current = () => alive.current && version === readVersion.current && isVaultSessionEpochCurrent(epoch);
    setLoadError(false);
    try {
      const result = await GoalsPkmService.loadWorkspace(credentials);
      if (current()) setWorkspace(result);
    } catch {
      if (current()) setLoadError(true);
    }
  }, [credentials]);

  useEffect(() => {
    void reload();
    return () => { readVersion.current += 1; };
  }, [reload, domainRevision]);

  const goals = useMemo(() => (workspace?.goals ?? [])
    .filter(goal => goal.status !== "deleted")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [workspace]);
  const selected = goals.find(goal => goal.id === selectedId);
  const goalRuns = useGoalScheduledRuns(credentials.userId,
    resolveDiagnosticEnvironment() === "development" ? selected?.id ?? null : null);
  const tasks = useMemo(() => (workspace?.tasks ?? []).filter(task => task.status !== "deleted"), [workspace]);
  const tasksById = new Map(tasks.map(task => [task.id, task]));

  function cancelDraft() {
    if (inFlight.current) return;
    setDraft(null);
    setError(null);
  }

  function showAllGoals() {
    setSelectedId(null);
    if (requestedId) router.replace(ROUTES.ONE_GOALS, { scroll: false });
  }

  useBackLayer(ROUTES.ONE_GOALS, draft || selectedId ? 2 : 0, () => {
    if (inFlight.current) return true;
    if (draft) cancelDraft();
    else showAllGoals();
    return true;
  });

  const matchAvailable = areGoalsAvailable() && tasks.length > 0;
  const newLabel = matchAvailable ? "New goal with suggestions" : "New goal";
  const editLabel = matchAvailable ? "Edit with task suggestions" : "Edit goal";

  function openEditor(goal: Goal | null) {
    setError(null);
    setDraft({ id: crypto.randomUUID(), goal, initial: goal ?? EMPTY_PLAN,
      matchReview: matchAvailable ? beginGoalTaskReview(credentials.userId) : null });
  }

  async function write(operation: () => Promise<boolean>, onSaved: () => void) {
    if (inFlight.current) return;
    inFlight.current = true;
    const epoch = snapshotVaultSessionEpoch();
    const current = () => alive.current && isVaultSessionEpochCurrent(epoch);
    setSaving(true);
    setError(null);
    try {
      if (await operation()) {
        if (current()) {
          onSaved();
          await reload();
        }
      } else if (current()) {
        setError("Couldn’t save this goal. Refresh if it changed elsewhere, then try again.");
      }
    } catch {
      if (current()) setError("Couldn’t save this goal. Check the details and try again.");
    } finally {
      inFlight.current = false;
      if (alive.current) {
        setSaving(false);
        if (!current()) setError("Your session changed during the save. Check your goal before trying again.");
      }
    }
  }

  function savePlan(plan: GoalPlanInput) {
    if (!draft) return;
    const confirmed = { ...credentials, confirmedByUser: true } as const;
    const normalized = { ...plan, category: plan.category?.trim() || null };
    let savedId = draft.goal?.id ?? null;
    void write(async () => {
      if (draft.goal) {
        const result = await GoalsPkmService.savePlan({ ...confirmed,
          goalId: draft.goal.id, expectedRevision: draft.goal.revision, plan: normalized });
        return result.success;
      }
      const { goalId, result } = await GoalsPkmService.create(normalized, { ...confirmed, draftId: draft.id });
      savedId = goalId;
      return result.success;
    }, () => { setDraft(null); setSelectedId(savedId); });
  }

  function setStatus(goal: Goal, status: GoalStatus) {
    void write(async () => {
      const result = await GoalsPkmService.setStatus({ ...credentials, confirmedByUser: true,
        goalId: goal.id, expectedRevision: goal.revision, status });
      return result.success;
    }, () => undefined);
  }

  const tasksHref = goalTasksHref(selected?.id);
  const selectGoal = (goal: Goal) => { setError(null); setSelectedId(goal.id); };
  const statusLabel = (goal: Goal) => goal.status === "deleted" ? "Unavailable" : STATUS_LABEL[goal.status];
  const completedSteps = (goal: Goal) => goal.taskIds.filter(id => tasksById.get(id)?.status === "done").length;
  const changeStatusLabel = selected?.status === "active" ? "Mark goal complete" : "Reopen goal";
  const title = draft ? (draft.goal ? "Edit goal" : "New goal") : selected ? selected.title : "Goals";
  const content = (
    <GoalsShell frame={frame} title={title}
      dataState={loadError ? "unavailable-valid" : !workspace ? "loading" : goals.length ? "loaded" : "empty-valid"}
      actions={!draft && !selectedId ? (
        <>
          <Link href={tasksHref} data-one-type-role="action" className="inline-flex min-h-11 items-center px-3 text-one-action font-medium text-primary hover:underline">Tasks</Link>
          <Button disabled={!workspace || loadError} onClick={() => openEditor(null)}>{newLabel}</Button>
        </>
      ) : null}>
      {matchAvailable && !draft && !selectedId ? <HelperText as="p">{GOAL_MATCH_DESCRIPTION}</HelperText> : null}
      {loadError ? (
        <SurfaceCard className="flex flex-wrap items-center justify-between gap-3 p-4">
          <HelperText as="p" role="alert">Your goals couldn’t refresh.</HelperText>
          <Button variant="none" onClick={() => void reload()}>Retry</Button>
        </SurfaceCard>
      ) : null}
      {!workspace && !loadError ? <HelperText role="status">Loading your goals…</HelperText> : null}
      {draft ? (
        <SurfaceCard>
          <GoalEditor key={draft.id} initial={draft.initial} matchReview={draft.matchReview} tasks={tasks} owner={credentials} editing={Boolean(draft.goal)}
            saving={saving} error={error} onSave={savePlan} onCancel={cancelDraft} />
        </SurfaceCard>
      ) : selected ? (
        <SurfaceCard>
          <div className="grid min-w-0 gap-5 p-4 sm:gap-6 sm:p-6">
            <div className="grid gap-3">
              <p data-one-type-role="body" className="whitespace-pre-wrap break-words leading-relaxed">{selected.outcome}</p>
              <div data-one-type-role="caption" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-one-caption text-muted-foreground">
                <span data-one-type-role="caption" className="rounded-full bg-muted px-2.5 py-1 font-medium text-foreground">{statusLabel(selected)}</span>
                {selected.category ? <span className="min-w-0 break-words">{selected.category}</span> : null}
                {selected.targetDate ? <time className="whitespace-nowrap" dateTime={selected.targetDate}>{targetDateLabel(selected.targetDate)}</time> : null}
              </div>
            </div>
            <section aria-label="Linked tasks" className="border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <h2 data-one-type-role="heading" className="font-semibold">Linked tasks</h2>
                  {selected.taskIds.length ? <HelperText>{completedSteps(selected)} of {selected.taskIds.length} done</HelperText> : null}
                </div>
                <Link href={tasksHref} data-one-type-role="action" className="inline-flex min-h-11 items-center rounded-md px-1 text-one-action font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2">
                  Open Tasks
                </Link>
              </div>
              {selected.taskIds.length ? (
                <ul className="divide-y divide-border">
                  {selected.taskIds.map(id => {
                    const task = tasksById.get(id);
                    return (
                      <li key={id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 py-3 text-sm leading-relaxed">
                        <span data-one-type-role="label" className="min-w-0 break-words">{task?.title ?? "Unavailable task"}</span>
                        {task ? <span data-one-type-role="caption" className="whitespace-nowrap text-muted-foreground">{task.status === "done" ? "Done" : "To do"}</span> : null}
                      </li>
                    );
                  })}
                </ul>
              ) : <HelperText>No tasks linked yet.</HelperText>}
            </section>
            <GoalScheduledRuns {...goalRuns} />
            {error ? <HelperText as="p" role="alert">{error}</HelperText> : null}
            <div className="grid gap-2 border-t border-border pt-4">
              {matchAvailable ? <HelperText>{GOAL_MATCH_DESCRIPTION}</HelperText> : null}
              <div className="flex flex-wrap gap-2">
                <Button variant="none" disabled={saving || loadError} onClick={() => openEditor(selected)}>{editLabel}</Button>
                <Button variant="none" disabled={saving || loadError}
                  onClick={() => setStatus(selected, selected.status === "active" ? "completed" : "active")}>
                  {changeStatusLabel}
                </Button>
              </div>
            </div>
          </div>
        </SurfaceCard>
      ) : selectedId && (workspace || loadError) ? (
        <SurfaceCard className="space-y-2 p-4">
          <HelperText role="status">{loadError ? "Refresh to check your goal." : "This goal is unavailable."}</HelperText>
          <Button variant="none" onClick={showAllGoals}>All goals</Button>
        </SurfaceCard>
      ) : goals.length ? (
        <ul className="space-y-2">{goals.map(goal => (
          <li key={goal.id}>
            <button type="button" onClick={() => selectGoal(goal)}
              className="w-full rounded-xl text-left outline-offset-2 focus-visible:outline-2">
              <SurfaceCard className="space-y-1 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <span data-one-type-role="label" className="min-w-0 break-words font-medium">{goal.title}</span>
                  <span data-one-type-role="caption" className="text-one-caption text-muted-foreground">{statusLabel(goal)}</span>
                </div>
                <p data-one-type-role="caption" className="line-clamp-2 text-one-caption text-muted-foreground">{goal.outcome}</p>
                {goal.targetDate ? <time data-one-type-role="caption" className="text-one-caption text-muted-foreground"
                  dateTime={goal.targetDate}>{targetDateLabel(goal.targetDate)}</time> : null}
              </SurfaceCard>
            </button>
          </li>
        ))}</ul>
      ) : workspace && !loadError ? (
        <SurfaceCard className="space-y-1 p-4 sm:p-5">
          <h2 data-one-type-role="heading" className="font-medium">No goals yet</h2>
          <HelperText>Describe an outcome you want to reach, then link the tasks that help you get there.</HelperText>
        </SurfaceCard>
      ) : null}
    </GoalsShell>
  );
  if (!customNativePresentationEnabled()) return content;

  // The shared bridge admits at most 200 rows. Preserve the complete React
  // list or detail when the current view would exceed that limit.
  const rich = Boolean(draft || !workspace || loadError || (selected
    ? selected.taskIds.length + goalRuns.tasks.length + 5 > 200
    : goals.length + 2 > 200));
  const sections: NativeWorkspaceSurfaceSection[] = [];
  if (!rich && selected) {
    sections.push({ key: "outcome", rows: [{ key: "outcome", label: selected.outcome,
      detail: [statusLabel(selected), selected.category, selected.targetDate && targetDateLabel(selected.targetDate)]
        .filter(Boolean).join(" · ") }] });
    sections.push({ key: "linked", title: selected.taskIds.length
      ? `Linked tasks · ${completedSteps(selected)} of ${selected.taskIds.length} done` : "Linked tasks", rows: selected.taskIds.length
      ? selected.taskIds.map(id => ({ key: `task:${id}`, label: tasksById.get(id)?.title ?? "Unavailable task",
          trailing: tasksById.has(id) ? tasksById.get(id)?.status === "done" ? "Done" : "To do" : undefined }))
      : [{ key: "none-linked", label: "No tasks linked yet." }] });
    if (goalRuns.tasks.length) sections.push({
      key: "scheduled", title: "Scheduled runs", rows: goalRuns.tasks.map(task => ({
        key: task.id, label: task.title, trailing: scheduledStateLabel(task),
        detail: task.state === "scheduled" ? new Date(task.next_run_at * 1000).toLocaleString() : scheduledRunSummary(task),
        run: () => router.push(scheduledTaskHref(task.id, task.state === "scheduled" ? undefined : task.last_run?.id)),
      })),
    });
    if (error) sections.push({ key: "error", rows: [{ key: "save-error", label: error }] });
    sections.push({ key: "actions", rows: [
      { key: "tasks", label: "Open Tasks", run: () => router.push(tasksHref) },
      { key: "edit", label: editLabel, detail: matchAvailable ? GOAL_MATCH_DESCRIPTION : undefined, enabled: !saving, web: true, run: () => openEditor(selected) },
      { key: "status", label: changeStatusLabel, enabled: !saving,
        run: () => setStatus(selected, selected.status === "active" ? "completed" : "active") },
    ] });
  } else if (!rich && selectedId) {
    sections.push({ key: "unavailable", rows: [{ key: "notice", label: "This goal is unavailable." },
      { key: "return", label: "All goals", run: showAllGoals }] });
  } else if (!rich) {
    sections.push({ key: "actions", rows: [
      { key: "tasks", label: "Tasks", run: () => router.push(tasksHref) },
      { key: "new", label: newLabel, detail: matchAvailable ? GOAL_MATCH_DESCRIPTION : undefined, web: true, run: () => openEditor(null) },
    ] }, { key: "goals", rows: goals.length ? goals.map(goal => ({
      key: `goal:${goal.id}`, label: goal.title, detail: goal.outcome,
      trailing: [statusLabel(goal), goal.targetDate && targetDateLabel(goal.targetDate)].filter(Boolean).join(" · "),
      run: () => selectGoal(goal),
    })) : [{ key: "empty", label: "No goals yet", detail: "Describe an outcome you want to reach, then link the tasks that help you get there." }] });
  }
  return <NativeWorkspaceRoute owner={credentials.userId} workspace="goals" path={ROUTES.ONE_GOALS} active
    frame={frame} title={title} sections={sections} contentKey={selectedId ?? "collection"} depth={selectedId ? 1 : 0}
    contentPresentation={rich ? "rich" : "native"} webChild={Boolean(draft)}>{content}</NativeWorkspaceRoute>;
}
