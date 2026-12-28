"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { NativeWorkspaceRoute, type NativeWorkspaceSurfaceSection } from "@/lib/capacitor/native-workspace-surface";
import { AppPageContentRegion, AppPageHeaderRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { Calendar, Check, ChevronRight, ClipboardList, Pencil, Trash2 } from "@/components/icons";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText } from "@/components/app-ui/typography";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import type { Goal, GoalEntryKind, GoalStatus, GoalZoneId } from "@/lib/goals/goal-model";
import { GOAL_ZONES } from "@/lib/goals/goal-playbooks";
import { propagateGoalTitleEdit } from "@/lib/goals/goal-edit-sync";
import { GoalDetailExtensions } from "./goal-detail-extensions";
import { goalTasksHref, readGoalLinkId } from "@/lib/goals/goal-navigation";
import { Button } from "@hushh/morphy/ui/button";
import { CARD_SURFACE } from "@hushh/morphy/tokens/surfaces";
import { Button as ActionButton } from "@/components/ui/button";
import { Dialog, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { TaskAlertDialogContent, TaskDialogContent, TaskSurfaceBody } from "@hushh/morphy/ui/task-surfaces";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { usePkmDomainChangeRevision } from "@/lib/pkm/use-pkm-domain-change-revision";
import { GoalsPkmService, type GoalPlanInput } from "@/lib/services/goals-pkm-service";
import { trackEvent, trackRouteReadinessCompleted } from "@/lib/observability/client";
import { readGoalsPlanFromPodCustody } from "@/lib/services/pod-goals-plan-sync";
import { TODO_LIST_PKM_DOMAIN, type TodoItem, type TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { GoalTaskReview } from "@/lib/goals/goal-task-review";
import { ManualGoalEditor } from "./manual-goal-editor";
import { GoalSteps, goalProgress } from "./goal-steps";
import { useEndedFocusSteps } from "./use-ended-focus-steps";
import { GoalUnlockAction } from "./goal-unlock-action";
import { Input } from "@/components/ui/input";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { GoalScheduledRuns, useGoalScheduledRuns } from "./goal-scheduled-runs";

type Workspace = Awaited<ReturnType<typeof GoalsPkmService.loadWorkspace>>;
type Draft = { id: string; goal: Goal | null; initial: GoalPlanInput; matchReview: GoalTaskReview | null };
const EMPTY_PLAN: GoalPlanInput = { title: "", outcome: "", category: null, taskIds: [] };
const STATUS_LABEL = { active: "Active", completed: "Completed", archived: "Archived" } as const;
const TARGET_DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });

function targetDateLabel(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "Target";
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T12:00:00Z`)
    : new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return `Target ${trimmed}`;
  }
  return "Target " + TARGET_DATE_FORMAT.format(parsed);
}

function matchesGoalFilter(goal: Goal, query: string, activeZoneFilter: GoalZoneId | "all"): boolean {
  if (activeZoneFilter !== "all" && goal.zoneId !== activeZoneFilter) {
    return false;
  }
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return (
    goal.title.toLocaleLowerCase().includes(needle) ||
    goal.outcome.toLocaleLowerCase().includes(needle) ||
    (goal.category?.toLocaleLowerCase().includes(needle) ?? false)
  );
}

function GoalsShell({ title = "Goals", headerContent, actions, dataState, children, frame }: {
  frame?: React.RefObject<HTMLDivElement | null>;
  title?: string;
  headerContent?: React.ReactNode;
  actions?: React.ReactNode;
  dataState: "loading" | "loaded" | "empty-valid" | "unavailable-valid";
  children: React.ReactNode;
}) {
  return (
    <AppPageShell ref={frame} width="agent" fitContent data-one-type-scale="16-14-12" nativeTest={{
      routeId: ROUTES.ONE_GOALS, marker: "native-route-one-goals", authState: "authenticated", dataState,
    }}>
      {headerContent ? (
        <AppPageHeaderRegion>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="sr-only">{title}</h1>
            {headerContent}
            {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
          </div>
        </AppPageHeaderRegion>
      ) : actions ? (
        <AppPageHeaderRegion>
          <PageHeader title={title} titleRole="agent" actionsInlineMobile actions={actions} />
        </AppPageHeaderRegion>
      ) : (
        <h1 className="sr-only">{title}</h1>
      )}
      <AppPageContentRegion className="space-y-4 pb-36">{children}</AppPageContentRegion>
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
        <SurfaceCard className="p-4"><GoalUnlockAction /></SurfaceCard>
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
        <SurfaceCard className="p-5">
          <GoalUnlockAction key="unlock" />
        </SurfaceCard>
      </GoalsShell>
    );
  }

  const tasksHref = goalTasksHref(selected?.id);
  const statusLabel = (goal: Goal) =>
    goal.status === "deleted" ? "Unavailable" : STATUS_LABEL[goal.status];

  return (
    <GoalsShell
      title={selected ? selected.title : "Goals"}
      dataState={goals.length ? "loaded" : "empty-valid"}
      headerContent={
        !selectedId ? (
          <nav aria-label="Goals and Tasks" className="inline-flex items-center rounded-full bg-[color:var(--app-neutral-fill)] p-1">
            <span
              aria-current="page"
              data-one-type-role="action"
              className="inline-flex min-h-9 items-center rounded-full bg-[color:var(--app-card-surface-default-solid)] px-4 text-one-action font-semibold text-foreground shadow-xs"
            >
              Goals
            </span>
            <Link
              href={tasksHref}
              data-one-type-role="action"
              className="inline-flex min-h-9 items-center rounded-full px-4 text-one-action font-medium text-[color:var(--app-secondary-label)] transition-colors hover:text-foreground"
            >
              Tasks
            </Link>
          </nav>
        ) : undefined
      }
    >
      <SurfaceCard className="p-5">
        <GoalUnlockAction key="unlock" />
      </SurfaceCard>
      {selected ? (
        <SurfaceCard>
          <div className="grid min-w-0 gap-5 p-4 sm:gap-6 sm:p-6">
            <div className="grid gap-3">
              {selected.outcome !== selected.title ? <p className="whitespace-pre-wrap break-words text-one-body leading-relaxed text-foreground/85">{selected.outcome}</p> : null}
              <div data-one-type-role="caption" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-one-caption text-[color:var(--app-secondary-label)]">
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
            <section aria-label="Steps" className="border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <h2 className="font-semibold">Steps</h2>
                  {selected.taskIds.length ? (
                    <HelperText>
                      {goalProgress(selected, tasksById)}
                    </HelperText>
                  ) : null}
                </div>
                <Link
                  href={tasksHref}
                  data-one-type-role="action"
                  className="inline-flex min-h-11 items-center rounded-[8px] px-1 text-one-action font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2"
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
                        className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 py-3 text-one-body leading-relaxed"
                      >
                        <span className="min-w-0 break-words">
                          {task?.title ?? "This step is no longer available."}
                        </span>
                        {task ? (
                          <span data-one-type-role="caption" className="whitespace-nowrap text-one-caption text-[color:var(--app-secondary-label)]">
                            {task.status === "done" ? "Done" : "To do"}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <HelperText>No steps yet.</HelperText>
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
                className="w-full rounded-[var(--app-card-radius-standard)] text-left outline-offset-2 focus-visible:outline-2"
              >
                <SurfaceCard className="space-y-1 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span data-one-type-role="label" className="min-w-0 break-words text-one-label font-medium text-foreground">{goal.title}</span>
                    <span data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]">{statusLabel(goal)}</span>
                  </div>
                  <p className="line-clamp-2 text-one-body text-[color:var(--app-secondary-label)]">{goal.outcome}</p>
                  {goal.targetDate ? (
                    <time data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]" dateTime={goal.targetDate}>
                      {targetDateLabel(goal.targetDate)}
                    </time>
                  ) : null}
                </SurfaceCard>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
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
  const [activeZoneFilter, setActiveZoneFilter] = useState<GoalZoneId | "all">("all");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<"complete" | "delete" | null>(null);
  const [readbackPending, setReadbackPending] = useState(false);
  const pendingReadback = useRef<{ epoch: number; finish: (workspace: Workspace) => boolean | void } | null>(null);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const readVersion = useRef(0);
  const domainRevision = usePkmDomainChangeRevision(credentials.userId, TODO_LIST_PKM_DOMAIN);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const reload = useCallback(async () => {
    if (pendingReadback.current) return null;
    const version = ++readVersion.current;
    const epoch = snapshotVaultSessionEpoch();
    const current = () => alive.current && version === readVersion.current && isVaultSessionEpochCurrent(epoch);
    const startedAt = performance.now();
    setLoadError(false);
    try {
      const result = await GoalsPkmService.loadWorkspace(credentials);
      if (current()) {
        setWorkspace(result);
        trackRouteReadinessCompleted({
          routeId: "one_goals",
          result: "success",
          renderPath: "cold_loader",
          cacheTier: "secure_device",
          resourceClass: "pkm_projection",
          durationMs: Math.max(0, performance.now() - startedAt),
          blockingLoaderShown: false,
          staleRendered: false,
        });
        return result;
      }
    } catch {
      if (current()) {
        setLoadError(true);
        trackRouteReadinessCompleted({
          routeId: "one_goals",
          result: "error",
          renderPath: "cold_loader",
          cacheTier: "secure_device",
          resourceClass: "pkm_projection",
          durationMs: Math.max(0, performance.now() - startedAt),
          blockingLoaderShown: false,
          staleRendered: false,
        });
      }
    }
    return null;
  }, [credentials]);

  useEffect(() => {
    void reload();
    return () => { readVersion.current += 1; };
  }, [reload, domainRevision]);

  const goals = useMemo(() => (workspace?.goals ?? [])
    .filter(goal => goal.status !== "deleted")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [workspace]);
  useEffect(() => {
    if (activeZoneFilter !== "all" && !goals.some((goal) => goal.zoneId === activeZoneFilter)) {
      setActiveZoneFilter("all");
    }
  }, [activeZoneFilter, goals]);
  const selected = goals.find(goal => goal.id === selectedId);
  const goalRuns = useGoalScheduledRuns(credentials.userId,
    selected?.id ?? null);
  const tasks = useMemo(() => (workspace?.tasks ?? []).filter(task => task.status !== "deleted"), [workspace]);
  const tasksById = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks]);

  function cancelDraft() {
    if (inFlight.current || pendingReadback.current) return;
    setDraft(null);
    setError(null);
  }

  function showAllGoals() {
    setSelectedId(null);
    if (requestedId) router.replace(ROUTES.ONE_GOALS, { scroll: false });
  }

  useBackLayer(ROUTES.ONE_GOALS, draft || selectedId ? 2 : 0, () => {
    if (inFlight.current) return true;
    if (pendingReadback.current) { closeReadback(); return true; }
    if (draft) cancelDraft();
    else showAllGoals();
    return true;
  });

  const newLabel = "New goal";
  const editLabel = "Edit goal";

  function openEditor(goal: Goal | null) {
    setError(null);
    setDraft({ id: crypto.randomUUID(), goal, initial: goal ?? EMPTY_PLAN,
      matchReview: null });
  }

  async function finishReadback(current: () => boolean) {
    const pending = pendingReadback.current;
    if (!pending || !current()) return false;
    const refreshed = await GoalsPkmService.loadWorkspace(credentials, { fresh: true });
    if (!current() || pendingReadback.current !== pending) return false;
    readVersion.current += 1;
    setWorkspace(refreshed);
    setLoadError(false);
    if (pending.finish(refreshed) === false) return false;
    pendingReadback.current = null;
    setReadbackPending(false);
    setError(null);
    return true;
  }

  function closeReadback() {
    if (inFlight.current) return;
    pendingReadback.current = null;
    setReadbackPending(false);
    setDraft(null);
    setConfirm(null);
    showAllGoals();
    setLoadError(true);
    setError(null);
  }

  async function retryReadback() {
    const pending = pendingReadback.current;
    if (!pending || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    const current = () => alive.current && isVaultSessionEpochCurrent(pending.epoch);
    try { await finishReadback(current); }
    catch { if (current()) setError("Your change was saved, but could not refresh. Retry the refresh."); }
    finally { inFlight.current = false; if (alive.current) setSaving(false); }
  }

  async function write(operation: (isCurrent: () => boolean) => Promise<boolean>, onSaved: (workspace: Workspace) => boolean | void) {
    if (inFlight.current || pendingReadback.current) return false;
    inFlight.current = true;
    const epoch = snapshotVaultSessionEpoch();
    const current = () => alive.current && isVaultSessionEpochCurrent(epoch);
    setSaving(true);
    setError(null);
    let committed = false;
    try {
      committed = await operation(current);
      if (committed) {
        if (current()) {
          pendingReadback.current = { epoch, finish: onSaved };
          readVersion.current += 1;
          setReadbackPending(true);
          return await finishReadback(current);
        }
      } else if (current()) {
        setError("Couldn’t save this goal. Refresh if it changed elsewhere, then try again.");
      }
    } catch {
      if (current()) setError(committed ? "Saved, but your goals could not refresh. Refresh before making another change." : "Your change could not be saved. Check the details and try again.");
    } finally {
      inFlight.current = false;
      if (alive.current) {
        setSaving(false);
        if (!current()) setError("Your session changed during the save. Check your goal before trying again.");
      }
    }
    return false;
  }

  function savePlan(plan: GoalPlanInput) {
    if (!draft) return;
    const confirmed = { ...credentials, confirmedByUser: true } as const;
    const previousGoal = draft.goal;
    const propagatedOutcome = previousGoal && plan.outcome === previousGoal.outcome
      ? propagateGoalTitleEdit(previousGoal.title, plan.title, plan.outcome)
      : plan.outcome;
    const normalized = { ...plan, outcome: propagatedOutcome, category: plan.category?.trim() || null };
    let savedId = previousGoal?.id ?? null;
    void write(async isCurrent => {
      if (previousGoal) {
        const result = await GoalsPkmService.savePlan({ ...confirmed, isCurrent,
          goalId: previousGoal.id, expectedRevision: previousGoal.revision, plan: normalized });
        if (!result.success) return false;
        if (previousGoal.title !== normalized.title) {
          for (const taskId of previousGoal.taskIds) {
            const task = tasksById.get(taskId);
            if (!task || task.status === "done") continue;
            const nextTaskTitle = propagateGoalTitleEdit(previousGoal.title, normalized.title, task.title);
            if (nextTaskTitle !== task.title) {
              await TodoListPkmService.update({
                ...credentials,
                taskId: task.id,
                update: { title: nextTaskTitle },
                expectedRevision: task.revision,
                isCurrent,
              });
            }
          }
        }
        return true;
      }
      const { goalId, result } = await GoalsPkmService.create(normalized, { ...confirmed, isCurrent, draftId: draft.id });
      savedId = goalId;
      return result.success;
    }, refreshed => {
      if (!refreshed.goals.some(goal => goal.id === savedId && goal.status !== "deleted")) {
        setError("Your save was received, but the goal could not be read back. Refresh before trying again.");
        return false;
      }
      setDraft(null); setSelectedId(savedId); morphyToast.success("Goal saved.");
      return true;
    });
  }

  function setStatus(goal: Goal, status: GoalStatus) {
    void write(async isCurrent => {
      const result = await GoalsPkmService.setStatus({ ...credentials, confirmedByUser: true, isCurrent,
        goalId: goal.id, expectedRevision: goal.revision, status });
      return result.success;
    }, refreshed => {
      if (refreshed.goals.find(saved => saved.id === goal.id)?.status !== status) {
        setError("Your change could not be confirmed. Refresh before trying again.");
        return false;
      }
      setConfirm(null);
      if (status === "deleted") showAllGoals();
      morphyToast.success(
        status === "deleted"
          ? "Goal deleted."
          : status === "completed"
            ? "Goal completed."
            : status === "archived"
              ? "Goal archived."
              : "Goal reopened.",
      );
      return true;
    });
  }

  function logGoalEntry(
    goal: Goal,
    entry: { kind: GoalEntryKind; note: string; value?: number; unit?: string },
  ) {
    const previousRevision = goal.revision;
    const previousCount = goal.entries?.length ?? 0;
    const expectedNote = entry.note.trim();
    return write(
      async (isCurrent) =>
        (
          await GoalsPkmService.appendEntry({
            ...credentials,
            confirmedByUser: true,
            isCurrent,
            goalId: goal.id,
            expectedRevision: goal.revision,
            entry,
          })
        ).success,
      (refreshed) => {
        const updated = refreshed.goals.find((saved) => saved.id === goal.id);
        const latestEntry = updated?.entries?.at(-1);
        const verified =
          Boolean(updated) &&
          (updated?.revision ?? 0) > previousRevision &&
          (updated?.entries?.length ?? 0) === Math.min(100, previousCount + 1) &&
          latestEntry?.kind === entry.kind &&
          latestEntry?.note === expectedNote;
        if (!verified) {
          setError("Your entry was saved, but could not be confirmed yet. Refresh before trying again.");
          return false;
        }
        morphyToast.success("Entry logged.");
        return true;
      },
    );
  }

  function saveSteps(goal: Goal, taskIds: string[], steps?: string[]) {
    return write(async isCurrent => (await GoalsPkmService.savePlan({ ...credentials, confirmedByUser: true, isCurrent,
      goalId: goal.id, expectedRevision: goal.revision, plan: { ...goal, taskIds, steps } })).success, () => undefined);
  }

  function changeStep(task: TodoItem, title?: string) {
    const nextStatus = task.status === "done" ? "pending" : "done";
    const expectedTitle = title?.trim();
    return write(async isCurrent => {
      const result = title === undefined
        ? await TodoListPkmService.setStatus({ ...credentials, task, status: nextStatus,
            expectedRevision: task.revision, isCurrent })
        : await TodoListPkmService.update({ ...credentials, taskId: task.id, update: { title }, expectedRevision: task.revision, isCurrent });
      return result.success;
    }, refreshed => {
      const updated = refreshed.tasks.find(saved => saved.id === task.id);
      const verified = title === undefined
        ? updated?.status === nextStatus
        : updated?.title === expectedTitle;
      if (!verified) {
        setError("Your step change could not be confirmed yet. Refresh before trying again.");
        return false;
      }
      return true;
    });
  }

  const selectedSteps = useMemo(() => selected?.status === "active"
    ? selected.taskIds.flatMap(id => tasksById.get(id) ?? []) : [], [selected, tasksById]);
  const endedFocus = useEndedFocusSteps(selectedSteps, !loadError);
  const prompted = useRef(new Set<string>());
  useEffect(() => {
    for (const id of endedFocus) {
      if (prompted.current.has(id)) continue;
      prompted.current.add(id);
      trackEvent("one_calendar_action", { route_id: "one_goals", action: "focus_step_prompted", result: "success" });
    }
  }, [endedFocus]);

  async function confirmEndedStep(task: TodoItem) {
    const saved = await changeStep(task);
    trackEvent("one_calendar_action", { route_id: "one_goals", action: "focus_step_completed", result: saved ? "success" : "error" });
    return saved;
  }

  const tasksHref = goalTasksHref(selected?.id);
  const selectGoal = (goal: Goal) => { setError(null); setSelectedId(goal.id); };
  const changeStatusLabel = selected?.status === "active" ? "Mark complete" : "Reopen goal";
  const selectedDoneCount = selected ? selected.taskIds.filter(id => tasksById.get(id)?.status === "done").length : 0;
  const selectedTotalCount = selected ? selected.taskIds.length : 0;
  const selectedRemainingCount = Math.max(0, selectedTotalCount - selectedDoneCount);
  const selectedProgressRatio = selected?.status === "completed"
    ? 1
    : selectedTotalCount > 0
      ? selectedDoneCount / selectedTotalCount
      : 0;
  const selectedProgressPct = Math.round(selectedProgressRatio * 100);
  const selectedNextStep = selected && selected.status === "active"
    ? selected.taskIds.map(id => tasksById.get(id)).find(task => task && task.status !== "done") ?? null
    : null;
  const title = "Goals";
  const content = (
    <GoalsShell frame={frame} title={title}
      dataState={loadError ? "unavailable-valid" : !workspace ? "loading" : goals.length ? "loaded" : "empty-valid"}
      headerContent={!draft && !selectedId ? (
        <nav aria-label="Goals and Tasks" className="inline-flex items-center rounded-full bg-[color:var(--app-neutral-fill)] p-1">
          <span
            aria-current="page"
            data-one-type-role="action"
            className="inline-flex min-h-9 items-center rounded-full bg-[color:var(--app-card-surface-default-solid)] px-4 text-one-action font-semibold text-foreground shadow-xs"
          >
            Goals
          </span>
          <Link
            href={tasksHref}
            data-one-type-role="action"
            className="inline-flex min-h-9 items-center rounded-full px-4 text-one-action font-medium text-[color:var(--app-secondary-label)] transition-colors hover:text-foreground"
          >
            Tasks
          </Link>
        </nav>
      ) : undefined}
      actions={!draft && !selectedId ? (
        <ActionButton size="flow" disabled={!workspace || loadError} onClick={() => openEditor(null)}>{newLabel}</ActionButton>
      ) : null}>
      {!draft && !selectedId && goals.length ? <Input aria-label="Search goals" placeholder="Search goals" value={query} onChange={event => setQuery(event.target.value)} /> : null}
      {(loadError || (readbackPending && error)) && !confirm && !draft ? (
        <SurfaceCard className="flex flex-wrap items-center justify-between gap-3 p-4">
          <HelperText as="p" role="alert">{readbackPending ? error : "Your goals could not refresh."}</HelperText>
          <Button variant="none" disabled={saving} onClick={() => { if (pendingReadback.current) void retryReadback(); else void reload(); }}>Retry</Button>
          {readbackPending ? <Button variant="none" disabled={saving} onClick={closeReadback}>Close</Button> : null}
        </SurfaceCard>
      ) : null}
      {!workspace && !loadError ? <HelperText role="status">Loading your goals…</HelperText> : null}
      {draft ? (
        <Dialog open onOpenChange={open => { if (!open && !saving && !readbackPending) cancelDraft(); }}>
          <TaskDialogContent size="form" srDescription="Set the goal name and optional target date." showCloseButton={!saving && !readbackPending}>
            <DialogHeader><DialogTitle>{draft.goal ? "Edit goal" : "New goal"}</DialogTitle></DialogHeader>
            <TaskSurfaceBody>
              <ManualGoalEditor key={draft.id} initial={draft.initial}
                saving={saving || readbackPending} error={readbackPending ? null : error} onSave={savePlan} onCancel={cancelDraft} />
              {readbackPending && error ? (
                <div className="space-y-2">
                  <HelperText role="alert">{error}</HelperText>
                  <div className="flex justify-end gap-2">
                    <ActionButton size="action" variant="secondary" disabled={saving} onClick={closeReadback}>Close</ActionButton>
                    <ActionButton size="flow" disabled={saving} onClick={() => void retryReadback()}>Retry</ActionButton>
                  </div>
                </div>
              ) : null}
            </TaskSurfaceBody>
          </TaskDialogContent>
        </Dialog>
      ) : selected ? (
        <div className="space-y-5" data-goal-detail-ios="true">
          <SurfaceCard className="overflow-hidden p-0">
            <div className="space-y-4 p-5 sm:p-6">
              <div className="flex items-start justify-between gap-3">
                <h2 data-one-type-role="title" className="min-w-0 break-words text-one-title font-semibold tracking-[-0.02em] text-foreground">
                  {selected.title}
                </h2>
                <span
                  data-goal-status-pill={selected.status}
                  data-one-type-role="caption"
                  className={cn(
                    "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-one-caption font-semibold",
                    selected.status === "completed"
                      ? "bg-[color:var(--app-success-tint)] text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]"
                      : selected.status === "active"
                        ? "bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
                        : "bg-[color:var(--app-neutral-fill)] text-[color:var(--app-secondary-label)]",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-1.5 rounded-full",
                      selected.status === "completed"
                        ? "bg-[color:var(--app-success-deep)] dark:bg-[color:var(--app-success-bright)]"
                        : selected.status === "active"
                          ? "bg-[color:var(--app-accent)]"
                          : "bg-muted-foreground",
                    )}
                  />
                  {selected.status === "deleted" ? "Unavailable" : STATUS_LABEL[selected.status]}
                </span>
              </div>
              {selected.outcome !== selected.title ? (
                <p data-one-type-role="body" className="whitespace-pre-wrap break-words text-one-body leading-relaxed text-foreground/85">
                  {selected.outcome}
                </p>
              ) : null}
              {selected.category || selected.targetDate ? (
                <div data-one-type-role="caption" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-one-caption text-[color:var(--app-secondary-label)]">
                  {selected.targetDate ? (
                    <time className="inline-flex items-center gap-1.5 whitespace-nowrap" dateTime={selected.targetDate}>
                      <Calendar className="size-3.5 shrink-0" aria-hidden="true" />
                      {targetDateLabel(selected.targetDate)}
                    </time>
                  ) : null}
                  {selected.category ? <span className="min-w-0 break-words">{selected.category}</span> : null}
                </div>
              ) : null}
              <div className="space-y-2 pt-0.5">
                <div data-one-type-role="caption" className="flex items-center justify-between gap-2 text-one-caption">
                  <p role="status" className="font-medium text-[color:var(--app-secondary-label)]">
                    {goalProgress(selected, tasksById)}
                  </p>
                  <span className="font-semibold tabular-nums text-foreground">
                    {selectedProgressPct}%
                  </span>
                </div>
                <Progress
                  value={selectedProgressPct}
                  aria-label="Goal progress"
                  className="h-1.5 bg-[color:var(--app-neutral-fill)]"
                  indicatorClassName={
                    selected.status === "completed"
                      ? "bg-[color:var(--app-success-deep)] dark:bg-[color:var(--app-success-bright)]"
                      : "bg-[color:var(--app-accent)]"
                  }
                />
                {selected.status === "active" ? (
                  <p data-one-type-role="caption" className="text-one-caption text-[color:var(--app-secondary-label)]">
                    Progress tracks completed steps. Use Entries below to log progress notes and milestones.
                  </p>
                ) : null}
              </div>
            </div>
            {selectedNextStep ? (
              <div className="border-t border-border/70 bg-[color:var(--app-accent-tint)]/45 px-5 py-3 sm:px-6">
                <p data-one-type-role="caption" className="text-one-caption font-semibold uppercase tracking-[0.04em] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]">
                  Next step
                </p>
                <p data-one-type-role="body" className="mt-0.5 break-words text-one-body font-medium text-foreground">
                  {selectedNextStep.title}
                </p>
              </div>
            ) : null}
          </SurfaceCard>
          <GoalSteps key={`${selected.id}:${selected.revision}`} goal={selected} tasks={tasksById} showSummary={false} saving={saving || loadError || readbackPending}
            endedFocus={endedFocus} onConfirmEnded={confirmEndedStep}
            onToggle={task => changeStep(task)} onRename={(task, title) => changeStep(task, title)}
            onAdd={title => saveSteps(selected, selected.taskIds, [title])}
            onRemoveUnavailable={id => saveSteps(selected, selected.taskIds.filter(value => value !== id))} />
          <GoalDetailExtensions
            key={selected.id}
            goal={selected}
            tasksById={tasksById}
            saving={saving || loadError || readbackPending}
            onLogEntry={(entry) => logGoalEntry(selected, entry)}
          />
          <SurfaceCard className="overflow-hidden p-0">
            <Link
              href={tasksHref}
              aria-label="Open Tasks"
              data-one-type-role="action"
              className="flex min-h-[60px] items-center gap-3.5 px-4 py-3 transition-colors hover:bg-[color:var(--app-neutral-fill)]/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)] sm:px-5"
            >
              <span
                aria-hidden="true"
                className="inline-flex size-10 shrink-0 items-center justify-center rounded-[8px] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
              >
                <ClipboardList className="size-5" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span data-one-type-role="label" className="block text-one-label font-semibold leading-5 text-foreground">
                  Open Tasks
                </span>
                <span data-one-type-role="caption" className="mt-0.5 block text-one-caption leading-4 text-[color:var(--app-secondary-label)]">
                  {selectedRemainingCount === 0
                    ? "Manage this goal’s steps in Tasks"
                    : selectedRemainingCount === 1
                      ? "1 remaining step in Tasks"
                      : `${selectedRemainingCount} remaining steps in Tasks`}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
            </Link>
          </SurfaceCard>
          {goalRuns.tasks.length ? (
            <SurfaceCard className="p-4 sm:p-5">
              <GoalScheduledRuns {...goalRuns} />
            </SurfaceCard>
          ) : null}
          {error && !readbackPending ? (
            <SurfaceCard className="p-4">
              <HelperText as="p" role="alert" className="text-destructive">{error}</HelperText>
            </SurfaceCard>
          ) : null}
          <div className="space-y-3 pt-1">
            <div className="grid grid-cols-2 gap-3">
              <ActionButton
                variant="secondary"
                size="flow"
                className="w-full justify-center bg-[color:var(--app-card-surface-default-solid)]"
                disabled={saving || loadError || readbackPending}
                onClick={() => openEditor(selected)}
              >
                <Pencil className="size-4 shrink-0" aria-hidden="true" />
                {editLabel}
              </ActionButton>
              <ActionButton
                variant={selected.status === "active" ? "default" : "secondary"}
                size="flow"
                className="w-full justify-center"
                disabled={saving || loadError || readbackPending}
                onClick={() => selected.status === "active" ? setConfirm("complete") : setStatus(selected, "active")}
              >
                <Check className="size-4 shrink-0" aria-hidden="true" />
                {changeStatusLabel}
              </ActionButton>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <ActionButton
                type="button"
                variant="secondary"
                size="flow"
                className="w-full justify-center bg-[color:var(--app-card-surface-default-solid)]"
                disabled={saving || loadError || readbackPending}
                onClick={() => setStatus(selected, selected.status === "archived" ? "active" : "archived")}
              >
                {selected.status === "archived" ? "Unarchive" : "Archive"}
              </ActionButton>
              <ActionButton
                type="button"
                variant="ghost"
                size="flow"
                disabled={saving || loadError || readbackPending}
                onClick={() => setConfirm("delete")}
                className={cn(
                  CARD_SURFACE,
                  "ui-text-button-label h-11 min-h-11 w-full justify-center rounded-full text-destructive hover:bg-destructive/10 hover:text-destructive",
                )}
              >
                <Trash2 className="size-4 shrink-0" aria-hidden="true" />
                Delete
              </ActionButton>
            </div>
          </div>
        </div>
      ) : selectedId && (workspace || loadError) ? (
        <SurfaceCard className="space-y-2 p-4">
          <HelperText role="status">{loadError ? "Refresh to check your goal." : "This goal is unavailable."}</HelperText>
          <Button variant="none" onClick={showAllGoals}>All goals</Button>
        </SurfaceCard>
      ) : goals.length ? (
        <div className="space-y-5">
          {goals.some((goal) => Boolean(goal.zoneId)) ? (
            <div role="group" aria-label="Filter by zone" className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="compact"
                variant={activeZoneFilter === "all" ? undefined : "plain"}
                className={
                  activeZoneFilter === "all"
                    ? "min-h-9 [@media(pointer:coarse)]:min-h-11 rounded-full px-3.5"
                    : "min-h-9 [@media(pointer:coarse)]:min-h-11 rounded-full border border-border/80 bg-background px-3.5 text-foreground hover:bg-muted"
                }
                onClick={() => setActiveZoneFilter("all")}
              >
                All
              </Button>
              {GOAL_ZONES.filter((zone) => goals.some((goal) => goal.zoneId === zone.id)).map((zone) => (
                <Button
                  key={zone.id}
                  type="button"
                  size="compact"
                  variant={activeZoneFilter === zone.id ? undefined : "plain"}
                  className={
                    activeZoneFilter === zone.id
                      ? "min-h-9 [@media(pointer:coarse)]:min-h-11 rounded-full px-3.5"
                      : "min-h-9 [@media(pointer:coarse)]:min-h-11 rounded-full border border-border/80 bg-background px-3.5 text-foreground hover:bg-muted"
                  }
                  onClick={() => setActiveZoneFilter(zone.id)}
                >
                  {zone.label}
                </Button>
              ))}
            </div>
          ) : null}
          {(["active", "completed", "archived"] as const).map(status => {
            const matches = goals.filter(
              goal => goal.status === status && matchesGoalFilter(goal, query, activeZoneFilter),
            );
            return matches.length ? <section key={status} aria-label={STATUS_LABEL[status]} className="space-y-2">
              <h2 data-one-type-role="label" className="text-one-label font-medium text-[color:var(--app-secondary-label)]">{STATUS_LABEL[status]}</h2>
              <ul className="space-y-2.5">{matches.map(goal => {
                const doneCount = goal.taskIds.filter(id => tasksById.get(id)?.status === "done").length;
                const totalCount = goal.taskIds.length;
                const pct = goal.status === "completed" ? 100 : totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
                const nextTask = goal.status === "active"
                  ? goal.taskIds.map(id => tasksById.get(id)).find(task => task && task.status !== "done") ?? null
                  : null;
                return (
                  <li key={goal.id}>
                    <button type="button" onClick={() => selectGoal(goal)} className="w-full rounded-[var(--app-card-radius-standard)] text-left outline-offset-2 focus-visible:outline-2">
                      <SurfaceCard className="space-y-2.5 p-4">
                        <div className="flex items-start justify-between gap-2">
                          <span data-one-type-role="label" className="block min-w-0 flex-1 break-words text-one-label font-semibold text-foreground">{goal.title}</span>
                          {totalCount > 0 || goal.status === "completed" ? (
                            <span data-one-type-role="caption" className="shrink-0 text-one-caption font-semibold tabular-nums text-[color:var(--app-secondary-label)]">{pct}%</span>
                          ) : null}
                        </div>
                        {goal.targetDate ? <time data-one-type-role="caption" className="block text-one-caption text-[color:var(--app-secondary-label)]" dateTime={goal.targetDate}>{targetDateLabel(goal.targetDate)}</time> : null}
                        {totalCount > 0 || goal.status === "completed" ? (
                          <Progress
                            value={pct}
                            aria-label={`${goal.title} progress`}
                            className="h-1.5 bg-[color:var(--app-neutral-fill)]"
                            indicatorClassName={
                              goal.status === "completed"
                                ? "bg-[color:var(--app-success-deep)] dark:bg-[color:var(--app-success-bright)]"
                                : "bg-[color:var(--app-accent)]"
                            }
                          />
                        ) : null}
                        <HelperText>{goalProgress(goal, tasksById)}</HelperText>
                        {nextTask ? (
                          <p data-one-type-role="caption" className="truncate text-one-caption text-[color:var(--app-secondary-label)]">
                            <span className="font-medium text-foreground">Next: </span>
                            {nextTask.title}
                          </p>
                        ) : null}
                      </SurfaceCard>
                    </button>
                  </li>
                );
              })}</ul>
            </section> : null;
          })}
          {!goals.some(goal => matchesGoalFilter(goal, query, activeZoneFilter)) ? <HelperText>No goals match your search.</HelperText> : null}
        </div>
      ) : workspace && !loadError ? (
        <SurfaceCard className="space-y-1 p-4 sm:p-5">
          <h2 data-one-type-role="heading" className="font-medium">No goals yet</h2>
          <HelperText>Create a goal, then add its steps.</HelperText>
        </SurfaceCard>
      ) : null}
      <AlertDialog open={confirm !== null && !!selected} onOpenChange={open => { if (!open && !saving) { if (pendingReadback.current) closeReadback(); else setConfirm(null); } }}>
        <TaskAlertDialogContent taskSize="confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === "delete" ? "Delete this goal?" : "Mark this goal complete?"}</AlertDialogTitle>
            <AlertDialogDescription>{confirm === "delete" ? "The goal will be removed. Its tasks stay in Tasks." : "Unfinished steps will stay in Tasks. You can reopen this goal later."}</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <div className="space-y-2 text-center">
            <HelperText role="alert">{error}</HelperText>
            {readbackPending ? <Button variant="none" disabled={saving} onClick={() => void retryReadback()}>Retry refresh</Button> : null}
          </div> : null}
          <AlertDialogFooter>
            <AlertDialogCancel size="standard" disabled={saving} onClick={() => { if (pendingReadback.current) closeReadback(); }}>{readbackPending ? "Close" : "Cancel"}</AlertDialogCancel>
            <AlertDialogAction size="standard" variant={confirm === "delete" ? "destructive" : "default"} disabled={saving || readbackPending} onClick={event => {
              event.preventDefault();
              if (selected) setStatus(selected, confirm === "delete" ? "deleted" : "completed");
            }}>{confirm === "delete" ? "Delete" : "Mark complete"}</AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
    </GoalsShell>
  );
  if (!customNativePresentationEnabled()) return content;

  const rich = Boolean(draft || selectedId || !workspace || loadError || goals.length > 190);
  const sections: NativeWorkspaceSurfaceSection[] = [{ key: "actions", rows: [
    { key: "tasks", label: "Tasks", run: () => router.push(tasksHref) },
    { key: "new", label: "New goal", web: true, enabled: !saving, run: () => openEditor(null) },
  ] }];
  for (const status of ["active", "completed", "archived"] as const) {
    const matches = goals.filter(goal => goal.status === status && matchesGoalFilter(goal, query, activeZoneFilter));
    if (matches.length) sections.push({ key: status, title: STATUS_LABEL[status], rows: matches.map(goal => ({
      key: `goal:${goal.id}`, label: goal.title, detail: goalProgress(goal, tasksById),
      trailing: goal.targetDate ? targetDateLabel(goal.targetDate) : undefined,
      web: true, run: () => selectGoal(goal),
    })) });
  }
  return <NativeWorkspaceRoute owner={credentials.userId} workspace="goals" path={ROUTES.ONE_GOALS} active
    frame={frame} title={title} sections={sections} contentKey={selectedId ?? "collection"} depth={selectedId ? 1 : 0}
    search={!selectedId && !draft ? { query, label: "Search goals", change: setQuery } : undefined}
    contentPresentation={rich ? "rich" : "native"} webChild={Boolean(draft || selectedId)}>{content}</NativeWorkspaceRoute>;
}
