"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { NativeWorkspaceRoute, type NativeWorkspaceSurfaceSection } from "@/lib/capacitor/native-workspace-surface";
import { AppPageContentRegion, AppPageHeaderRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { GoalsTasksTab } from "./goals-tasks-tab";
import { TodoListPage } from "@/components/todos/todo-list-page";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import {
  Calendar,
  Check,
  ChevronRight,
  ClipboardList,
  Pause,
  Play,
  Trash2,
} from "@/components/icons";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { HelperText } from "@/components/app-ui/typography";
import { cn } from "@/lib/utils";
import { planningDisplay, accessEnded, onSavedCopy } from "@/lib/goals/planning-display";
import { useAuth } from "@/hooks/use-auth";
import { localTodayIso, type Goal, type GoalEntryKind, type GoalStatus, type GoalZoneId } from "@/lib/goals/goal-model";
import { GOAL_ZONES } from "@/lib/goals/goal-playbooks";
import { propagateGoalTitleEdit } from "@/lib/goals/goal-edit-sync";
import {
  GOAL_STARTER_TEMPLATES,
  GOAL_VISUAL_TYPE_META,
  addDaysIso,
  formatShortGoalDate,
  formatTargetDate,
  resolveGoalMetrics,
  resolveGoalVisualType,
  type GoalStarterTemplate,
} from "@/lib/goals/goal-presentation";
import { GoalDetailExtensions } from "./goal-detail-extensions";
import { GoalFormSheet, useClosingValue } from "./goal-form-sheet";
import { GoalTypeIconBadge } from "./goal-type-icon";
import { GoalUpdateProgressDialog } from "./goal-update-progress-dialog";
import { goalTasksHref, readGoalLinkId } from "@/lib/goals/goal-navigation";
import { Button } from "@hushh/morphy/ui/button";
import { Button as ActionButton } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { TaskAlertDialogContent, TaskSurfaceFooter } from "@hushh/morphy/ui/task-surfaces";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { usePkmDomainChangeRevision } from "@/lib/pkm/use-pkm-domain-change-revision";
import { GoalsPkmService, type GoalPlanInput } from "@/lib/services/goals-pkm-service";
import { trackEvent, trackRouteReadinessCompleted } from "@/lib/observability/client";
import { readGoalsPlanFromPodCustody } from "@/lib/services/pod-goals-plan-sync";
import { TODO_LIST_PKM_DOMAIN, TodoListPkmService, type TodoItem, type TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import { useVault } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { GoalTaskReview } from "@/lib/goals/goal-task-review";
import { ManualGoalEditor, type ManualGoalLinkedTaskEdit } from "./manual-goal-editor";
import { GoalSteps, goalProgress } from "./goal-steps";
import { useEndedFocusSteps } from "./use-ended-focus-steps";
import { GoalUnlockAction } from "./goal-unlock-action";
import { Input } from "@/components/ui/input";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { GoalScheduledRuns, useGoalScheduledRuns } from "./goal-scheduled-runs";

type Workspace = Awaited<ReturnType<typeof GoalsPkmService.loadWorkspace>>;
type Draft = {
  id: string;
  goal: Goal | null;
  initial: GoalPlanInput & { currentProgress?: number | null };
  matchReview: GoalTaskReview | null;
};

const EMPTY_PLAN: GoalPlanInput = { title: "", outcome: "", category: null, taskIds: [] };
const STATUS_LABEL = { active: "Active", completed: "Completed", archived: "Paused" } as const;
const GOALS_TABS = [
  { value: "tasks", label: "Tasks" },
  { value: "goals", label: "Goals" },
] as const satisfies readonly { value: "tasks" | "goals"; label: string }[];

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

function GoalsTopTabBar({
  activeTab,
  onTabChange,
}: {
  activeTab: "goals" | "tasks";
  onTabChange: (next: "goals" | "tasks") => void;
}) {
  return (
    <TopBarRouteExtension width="agent" className="pb-0">
      <div data-top-chrome-collapse-consumer="">
        <TopShellTabs
          tabSet={{
            id: "goals",
            label: "Tasks and goals",
            queryParam: "tab",
            activeValue: activeTab,
            tabs: GOALS_TABS.map((tab) => ({ ...tab, href: ROUTES.ONE_GOALS })),
          }}
          onValueChange={(next) => onTabChange(next === "tasks" ? "tasks" : "goals")}
        />
      </div>
    </TopBarRouteExtension>
  );
}

function GoalsSwipeFrame({
  activeTab,
  onTabChange,
  tasksPanel,
  goalsPanel,
}: {
  activeTab: "goals" | "tasks";
  onTabChange: (next: "goals" | "tasks") => void;
  tasksPanel: React.ReactNode;
  goalsPanel: React.ReactNode;
}) {
  return (
    <SwipeViews
      tabSetId="goals"
      options={GOALS_TABS}
      activeValue={activeTab}
      onSelectionChange={(value) => onTabChange(value === "tasks" ? "tasks" : "goals")}
      panelInset="page"
      viewportMinHeight="fill"
      heightMode="active"
      holdHeightDuringTransition={false}
    >
      <div data-testid="goals-panel-tasks" className="space-y-3">
        {tasksPanel}
      </div>
      <div data-testid="goals-panel-goals" className="space-y-3">
        {goalsPanel}
      </div>
    </SwipeViews>
  );
}

function GoalsShell({
  title = "Goals",
  showTitleHeader = false,
  headerContent,
  actions,
  dataState,
  children,
  frame,
}: {
  frame?: React.RefObject<HTMLDivElement | null>;
  title?: string;
  showTitleHeader?: boolean;
  headerContent?: React.ReactNode;
  actions?: React.ReactNode;
  dataState: "loading" | "loaded" | "empty-valid" | "unavailable-valid";
  children: React.ReactNode;
}) {
  return (
    <AppPageShell
      ref={frame}
      width="agent"
      headerContentSpacing="compact"
      fitContent
      data-one-type-scale="16-14-12"
      nativeTest={{
        routeId: ROUTES.ONE_GOALS,
        marker: "native-route-one-goals",
        authState: "authenticated",
        dataState,
      }}
    >
      {showTitleHeader ? (
        <AppPageHeaderRegion>
          <div className="min-w-0 [&_h1]:min-w-0 [&_h1]:break-words [&_h1]:[overflow-wrap:anywhere]">
            <PageHeader title={title} titleRole="agent" actionsInlineMobile actions={actions} />
          </div>
        </AppPageHeaderRegion>
      ) : (
        <>
          <h1 className="sr-only">{title}</h1>
          {headerContent}
        </>
      )}
      <AppPageContentRegion
        data-top-extension-tight={!showTitleHeader ? "true" : undefined}
        className="space-y-3 pb-36"
      >
        {children}
      </AppPageContentRegion>
    </AppPageShell>
  );
}

export function GoalsWorkspace() {
  const { userId } = useAuth();
  const searchParams = useSearchParams();
  const requestedId = readGoalLinkId(searchParams?.get("goal"));
  const initialTab = searchParams?.get("tab") === "tasks" ? "tasks" : "goals";
  const [activeTab, setActiveTab] = useState<"goals" | "tasks">(initialTab);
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
  const [lockedTasksVisited, setLockedTasksVisited] = useState(initialTab === "tasks");
  if (activeTab === "tasks" && !lockedTasksVisited) {
    setLockedTasksVisited(true);
  }
  const credentials = useMemo(
    () =>
      userId && isVaultUnlocked && vaultKey && vaultOwnerToken
        ? { userId, vaultKey, vaultOwnerToken }
        : null,
    [userId, isVaultUnlocked, vaultKey, vaultOwnerToken],
  );

  if (!credentials) {
    if (userId && !explicitlyLocked) {
      return (
        <ColdPodGoalsWorkspace
          key={`cold:${userId}:${requestedId ?? ""}`}
          userId={userId}
          requestedId={requestedId}
          activeTab={activeTab}
          onTabChange={setActiveTab}
        />
      );
    }
    return (
      <GoalsShell
        dataState="unavailable-valid"
        headerContent={<GoalsTopTabBar activeTab={activeTab} onTabChange={setActiveTab} />}
      >
        <GoalsSwipeFrame
          activeTab={activeTab}
          onTabChange={setActiveTab}
          tasksPanel={lockedTasksVisited ? <TodoListPage embedded /> : <div className="min-h-[12rem]" aria-hidden="true" />}
          goalsPanel={
            <SurfaceCard className="p-5">
              <GoalUnlockAction />
            </SurfaceCard>
          }
        />
      </GoalsShell>
    );
  }
  return (
    <OwnerGoalsWorkspace
      key={`${credentials.userId}:${requestedId ?? ""}`}
      credentials={credentials}
      requestedId={requestedId}
      activeTab={activeTab}
      onTabChange={setActiveTab}
    />
  );
}

function ColdPodGoalsWorkspace({
  userId,
  requestedId,
  activeTab,
  onTabChange,
}: {
  userId: string;
  requestedId: string | null;
  activeTab: "goals" | "tasks";
  onTabChange: (next: "goals" | "tasks") => void;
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

  const [tasksVisited, setTasksVisited] = useState(activeTab === "tasks");
  if (activeTab === "tasks" && !tasksVisited) {
    setTasksVisited(true);
  }
  const coldGoalsPage = useLongList(goals.length, `cold-goals:${userId}`);
  const showDetail = Boolean(projected?.available && selectedId);
  const tasksHref = goalTasksHref(selected?.id);
  const statusLabel = (goal: Goal) =>
    goal.status === "deleted" ? "Unavailable" : STATUS_LABEL[goal.status];

  const coldGoalsPanel = (
    <>
      <SurfaceCard className="p-5">
        <GoalUnlockAction key="unlock" />
      </SurfaceCard>
      {projected?.available && goals.length ? (
        <div className="space-y-2">
          <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
            {goals.slice(0, coldGoalsPage.count).map((goal) => {
              const visualType = resolveGoalVisualType(goal);
              const metrics = resolveGoalMetrics(goal, tasksById);
              return (
                <button
                  key={goal.id}
                  type="button"
                  onClick={() => setSelectedId(goal.id)}
                  className="flex w-full items-start gap-3 p-4 text-left transition-colors first:rounded-t-[inherit] last:rounded-b-[inherit] hover:bg-[color:var(--app-neutral-fill)]/35 focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
                >
                  <GoalTypeIconBadge type={visualType} size="sm" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                      <span className="min-w-0 flex-[1_1_8rem] break-words text-sm font-semibold text-foreground">
                        {goal.title}
                      </span>
                      <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-[color:var(--app-secondary-label)]">
                        {statusLabel(goal)}
                      </span>
                    </div>
                    <p className="text-xs text-[color:var(--app-secondary-label)]">
                      {metrics.metricLabel}
                    </p>
                    {goal.targetDate ? (
                      <time
                        className="block text-xs text-[color:var(--app-secondary-label)]"
                        dateTime={goal.targetDate}
                      >
                        {formatShortGoalDate(goal.targetDate)}
                      </time>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </SurfaceCard>
          <LongListEnd
            shown={coldGoalsPage.count}
            hasMore={coldGoalsPage.hasMore}
            onMore={coldGoalsPage.showMore}
          />
        </div>
      ) : null}
    </>
  );

  return (
    <GoalsShell
      title={showDetail && selected ? selected.title : "Tasks & Goals"}
      showTitleHeader={Boolean(showDetail && selected)}
      dataState={!projected?.available ? "unavailable-valid" : goals.length ? "loaded" : "empty-valid"}
      headerContent={!showDetail ? <GoalsTopTabBar activeTab={activeTab} onTabChange={onTabChange} /> : undefined}
    >
      {showDetail ? (
        <>
          <SurfaceCard className="p-5">
            <GoalUnlockAction key="unlock" />
          </SurfaceCard>
          {selected ? (
            <SurfaceCard>
              <div className="grid min-w-0 gap-5 p-4 sm:gap-6 sm:p-6">
                <div className="grid gap-3">
                  {selected.outcome !== selected.title ? (
                    <p className="whitespace-pre-wrap break-words text-one-body leading-relaxed text-foreground/85">
                      {selected.outcome}
                    </p>
                  ) : null}
                  <div
                    data-one-type-role="caption"
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 text-one-caption text-[color:var(--app-secondary-label)]"
                  >
                    <span className="rounded-full bg-muted px-2.5 py-1 font-medium text-foreground">
                      {statusLabel(selected)}
                    </span>
                    {selected.targetDate ? (
                      <time className="whitespace-nowrap" dateTime={selected.targetDate}>
                        {formatTargetDate(selected.targetDate)}
                      </time>
                    ) : null}
                  </div>
                </div>
                <section aria-label="Steps" className="border-t border-border pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-x-3">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <h2 className="font-semibold">Steps</h2>
                      {selected.taskIds.length ? (
                        <HelperText>{goalProgress(selected, tasksById)}</HelperText>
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
                              <span
                                data-one-type-role="caption"
                                className="whitespace-nowrap text-one-caption text-[color:var(--app-secondary-label)]"
                              >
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
          ) : (
            <SurfaceCard className="space-y-2 p-4">
              <HelperText role="status">This goal is unavailable.</HelperText>
              <Button variant="none" onClick={showAllGoals}>
                All goals
              </Button>
            </SurfaceCard>
          )}
        </>
      ) : (
        <GoalsSwipeFrame
          activeTab={activeTab}
          onTabChange={onTabChange}
          tasksPanel={tasksVisited ? <TodoListPage embedded /> : <div className="min-h-[12rem]" aria-hidden="true" />}
          goalsPanel={coldGoalsPanel}
        />
      )}
    </GoalsShell>
  );
}

function OwnerGoalsWorkspace({
  credentials,
  requestedId,
  activeTab,
  onTabChange,
}: {
  credentials: TodoWriteParams;
  requestedId: string | null;
  activeTab: "goals" | "tasks";
  onTabChange: (next: "goals" | "tasks") => void;
}) {
  useInterfaceRevision();
  const router = useRouter();
  const frame = useRef<HTMLDivElement>(null);
  const display = useMemo(() => planningDisplay(credentials.userId, "goals"), [credentials.userId]);
  const [workspace, setWorkspace] = useState<Workspace | null>(() => display.peek());
  const [confirmed, setConfirmed] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [selectedId, setSelectedId] = useState(requestedId);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [updateGoalId, setUpdateGoalId] = useState<string | null>(null);
  const [activeZoneFilter, setActiveZoneFilter] = useState<GoalZoneId | "all">("all");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<"complete" | "delete" | null>(null);
  const [deleteLinkedTasks, setDeleteLinkedTasks] = useState(false);
  const [readbackPending, setReadbackPending] = useState(false);
  const pendingReadback = useRef<{ epoch: number; finish: (workspace: Workspace) => boolean | void } | null>(null);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const readVersion = useRef(0);
  const domainRevision = usePkmDomainChangeRevision(credentials.userId, TODO_LIST_PKM_DOMAIN);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    if (pendingReadback.current) return null;
    const version = ++readVersion.current;
    const epoch = snapshotVaultSessionEpoch();
    const current = () =>
      alive.current && version === readVersion.current && isVaultSessionEpochCurrent(epoch);
    const startedAt = performance.now();
    setLoadError(false);
    const painted = display.peek() !== null;
    try {
      const result = await GoalsPkmService.loadWorkspace(credentials);
      if (current()) {
        display.publish(result);
        setWorkspace(result);
        setConfirmed(true);
        trackRouteReadinessCompleted({
          routeId: "one_goals",
          result: "success",
          renderPath: painted ? "background_refresh" : "cold_loader",
          cacheTier: "secure_device",
          resourceClass: "pkm_projection",
          durationMs: Math.max(0, performance.now() - startedAt),
          blockingLoaderShown: !painted,
          staleRendered: painted,
        });
        return result;
      }
    } catch (cause) {
      if (current()) {
        if (accessEnded(cause)) {
          display.forget();
          setWorkspace(null);
        }
        setLoadError(true);
        trackRouteReadinessCompleted({
          routeId: "one_goals",
          result: "error",
          renderPath: painted ? "background_refresh" : "cold_loader",
          cacheTier: "secure_device",
          resourceClass: "pkm_projection",
          durationMs: Math.max(0, performance.now() - startedAt),
          blockingLoaderShown: !painted,
          staleRendered: painted,
        });
      }
    }
    return null;
  }, [credentials, display]);
  useEffect(() => workspace || loadError ? undefined : onSavedCopy(display, (saved) => setWorkspace((now) => now ?? saved)),
    [display, loadError, workspace]);

  useEffect(() => {
    void reload();
    return () => {
      readVersion.current += 1;
    };
  }, [reload, domainRevision]);

  const goals = useMemo(
    () =>
      (workspace?.goals ?? [])
        .filter((goal) => goal.status !== "deleted")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [workspace],
  );
  useEffect(() => {
    if (activeZoneFilter !== "all" && !goals.some((goal) => goal.zoneId === activeZoneFilter)) {
      setActiveZoneFilter("all");
    }
  }, [activeZoneFilter, goals]);

  const selected = goals.find((goal) => goal.id === selectedId);
  const updateGoal = goals.find((goal) => goal.id === updateGoalId) ?? null;
  const draftSheet = useClosingValue(draft);
  const progressSheet = useClosingValue(updateGoal);
  const goalRuns = useGoalScheduledRuns(credentials.userId, selected?.id ?? null);
  const tasks = useMemo(
    () => (workspace?.tasks ?? []).filter((task) => task.status !== "deleted"),
    [workspace],
  );
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  function forceCloseDraft() {
    setDraft(null);
    setEditorDirty(false);
    setDiscardConfirmOpen(false);
    setError(null);
  }

  function requestCloseDraft() {
    if (inFlight.current || pendingReadback.current) return;
    if (editorDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    forceCloseDraft();
  }

  function showAllGoals() {
    setSelectedId(null);
    if (requestedId) router.replace(ROUTES.ONE_GOALS, { scroll: false });
  }

  useBackLayer(ROUTES.ONE_GOALS, discardConfirmOpen ? 4 : draft || selectedId ? 2 : 0, () => {
    if (inFlight.current) return true;
    if (discardConfirmOpen) {
      setDiscardConfirmOpen(false);
      return true;
    }
    if (pendingReadback.current) {
      closeReadback();
      return true;
    }
    if (draft) requestCloseDraft();
    else showAllGoals();
    return true;
  });

  function openEditor(goal: Goal | null, starter?: GoalStarterTemplate) {
    if (!confirmed || loadError) return;
    setError(null);
    setEditorDirty(false);
    setDiscardConfirmOpen(false);
    if (goal) {
      const metrics = resolveGoalMetrics(goal, tasksById);
      setDraft({
        id: crypto.randomUUID(),
        goal,
        initial: {
          ...goal,
          currentProgress: metrics.isNumeric ? metrics.current : null,
        },
        matchReview: null,
      });
      return;
    }
    if (starter) {
      const meta = GOAL_VISUAL_TYPE_META[starter.visualType];
      setDraft({
        id: crypto.randomUUID(),
        goal: null,
        initial: {
          title: starter.title,
          outcome: starter.title,
          category: meta.label,
          zoneId: meta.zoneId,
          goalKind: meta.goalKind,
          targetDate: addDaysIso(starter.days),
          targetValue: starter.targetValue,
          measureUnit: starter.measureUnit,
          baselineValue: 0,
          taskIds: [],
          steps: starter.steps,
        },
        matchReview: null,
      });
      return;
    }
    setDraft({ id: crypto.randomUUID(), goal: null, initial: EMPTY_PLAN, matchReview: null });
  }

  async function finishReadback(current: () => boolean) {
    const pending = pendingReadback.current;
    if (!pending || !current()) return false;
    const refreshed = await GoalsPkmService.loadWorkspace(credentials, { fresh: true });
    if (!current() || pendingReadback.current !== pending) return false;
    readVersion.current += 1;
    display.publish(refreshed);
    setConfirmed(true);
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
    forceCloseDraft();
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
    try {
      await finishReadback(current);
    } catch {
      if (current()) setError("Your change was saved, but could not refresh. Retry the refresh.");
    } finally {
      inFlight.current = false;
      if (alive.current) setSaving(false);
    }
  }

  async function write(
    operation: (isCurrent: () => boolean) => Promise<boolean>,
    onSaved: (workspace: Workspace) => boolean | void,
  ) {
    if (!confirmed || loadError || inFlight.current || pendingReadback.current) return false;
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
          display.forget();
          pendingReadback.current = { epoch, finish: onSaved };
          readVersion.current += 1;
          setReadbackPending(true);
          return await finishReadback(current);
        }
      } else if (current()) {
        setError("Couldn’t save this goal. Refresh if it changed elsewhere, then try again.");
      }
    } catch {
      if (current()) {
        setError(
          committed
            ? "Saved, but your goals could not refresh. Refresh before making another change."
            : "Your change could not be saved. Check the details and try again.",
        );
      }
    } finally {
      inFlight.current = false;
      if (alive.current) {
        setSaving(false);
        if (!current()) setError("Your session changed during the save. Check your goal before trying again.");
      }
    }
    return false;
  }

  function savePlan(plan: GoalPlanInput, linkedTaskEdit?: ManualGoalLinkedTaskEdit) {
    if (!draft) return;
    const confirmed = { ...credentials, confirmedByUser: true } as const;
    const previousGoal = draft.goal;
    const propagatedOutcome =
      previousGoal && plan.outcome === previousGoal.outcome
        ? propagateGoalTitleEdit(previousGoal.title, plan.title, plan.outcome)
        : plan.outcome;
    const normalized: GoalPlanInput = {
      ...plan,
      outcome: propagatedOutcome,
      category: plan.category?.trim() || null,
      ...(linkedTaskEdit
        ? {
            taskIds: linkedTaskEdit.taskIds,
            ...(linkedTaskEdit.addedSteps.length ? { steps: linkedTaskEdit.addedSteps } : {}),
          }
        : {}),
    };
    let savedId = previousGoal?.id ?? null;
    void write(
      async (isCurrent) => {
        if (previousGoal) {
          const result = await GoalsPkmService.savePlan({
            ...confirmed,
            isCurrent,
            goalId: previousGoal.id,
            expectedRevision: previousGoal.revision,
            plan: normalized,
          });
          if (!result.success) return false;
          const activeTaskIds = new Set(linkedTaskEdit ? linkedTaskEdit.taskIds : previousGoal.taskIds);
          for (const taskId of activeTaskIds) {
            const task = tasksById.get(taskId);
            if (!task) continue;
            const explicitRename = linkedTaskEdit?.renamed[taskId]?.trim();
            if (explicitRename && explicitRename !== task.title) {
              await TodoListPkmService.update({
                ...credentials,
                taskId: task.id,
                update: { title: explicitRename },
                expectedRevision: task.revision,
                isCurrent,
              });
              continue;
            }
            if (previousGoal.title !== normalized.title && task.status !== "done") {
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
        const { goalId, result } = await GoalsPkmService.create(normalized, {
          ...confirmed,
          isCurrent,
          draftId: draft.id,
        });
        savedId = goalId;
        return result.success;
      },
      (refreshed) => {
        if (!refreshed.goals.some((goal) => goal.id === savedId && goal.status !== "deleted")) {
          setError("Your save was received, but the goal could not be read back. Refresh before trying again.");
          return false;
        }
        forceCloseDraft();
        setSelectedId(savedId);
        morphyToast.success("Goal saved.");
        return true;
      },
    );
  }

  function setStatus(goal: Goal, status: GoalStatus, shouldDeleteLinkedTasks = false) {
    void write(
      async (isCurrent) => {
        const result = await GoalsPkmService.setStatus({
          ...credentials,
          confirmedByUser: true,
          isCurrent,
          goalId: goal.id,
          expectedRevision: goal.revision,
          status,
          ...(status === "deleted" && shouldDeleteLinkedTasks ? { deleteLinkedTasks: true } : {}),
        });
        return result.success;
      },
      (refreshed) => {
        const updatedGoal = refreshed.goals.find((saved) => saved.id === goal.id);
        if (updatedGoal?.status !== status) {
          setError("Your change could not be confirmed. Refresh before trying again.");
          return false;
        }
        setConfirm(null);
        setDeleteLinkedTasks(false);
        if (status === "deleted") {
          showAllGoals();
          morphyToast.success("Goal deleted.");
        } else if (status === "completed") {
          morphyToast.success("Goal completed.");
        } else if (status === "archived") {
          morphyToast.success("Goal paused", {
            action: {
              label: "Undo",
              onClick: () => setStatus(updatedGoal, "active"),
            },
          });
        } else {
          morphyToast.success(goal.status === "archived" ? "Goal resumed." : "Goal reopened.");
        }
        return true;
      },
    );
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
        morphyToast.success("Progress saved.");
        return true;
      },
    );
  }

  function saveSteps(goal: Goal, taskIds: string[], steps?: string[]) {
    return write(
      async (isCurrent) =>
        (
          await GoalsPkmService.savePlan({
            ...credentials,
            confirmedByUser: true,
            isCurrent,
            goalId: goal.id,
            expectedRevision: goal.revision,
            plan: { ...goal, taskIds, steps },
          })
        ).success,
      () => undefined,
    );
  }

  function changeStep(task: TodoItem, title?: string) {
    const nextStatus = task.status === "done" ? "pending" : "done";
    const expectedTitle = title?.trim();
    return write(
      async (isCurrent) => {
        const result =
          title === undefined
            ? await TodoListPkmService.setStatus({
                ...credentials,
                task,
                status: nextStatus,
                expectedRevision: task.revision,
                isCurrent,
              })
            : await TodoListPkmService.update({
                ...credentials,
                taskId: task.id,
                update: { title },
                expectedRevision: task.revision,
                isCurrent,
              });
        return result.success;
      },
      (refreshed) => {
        const updated = refreshed.tasks.find((saved) => saved.id === task.id);
        const verified =
          title === undefined
            ? updated?.status === nextStatus
            : updated?.title === expectedTitle;
        if (!verified) {
          setError("Your step change could not be confirmed yet. Refresh before trying again.");
          return false;
        }
        return true;
      },
    );
  }

  const selectedSteps = useMemo(
    () => (selected?.status === "active" ? selected.taskIds.flatMap((id) => tasksById.get(id) ?? []) : []),
    [selected, tasksById],
  );
  const endedFocus = useEndedFocusSteps(selectedSteps, confirmed && !loadError);
  const prompted = useRef(new Set<string>());
  useEffect(() => {
    for (const id of endedFocus) {
      if (prompted.current.has(id)) continue;
      prompted.current.add(id);
      trackEvent("one_calendar_action", {
        route_id: "one_goals",
        action: "focus_step_prompted",
        result: "success",
      });
    }
  }, [endedFocus]);

  async function confirmEndedStep(task: TodoItem) {
    const saved = await changeStep(task);
    trackEvent("one_calendar_action", {
      route_id: "one_goals",
      action: "focus_step_completed",
      result: saved ? "success" : "error",
    });
    return saved;
  }

  const tasksHref = goalTasksHref(selected?.id);
  const selectGoal = (goal: Goal) => {
    setError(null);
    setSelectedId(goal.id);
  };

  const activeGoals = goals.filter(
    (goal) => goal.status === "active" && matchesGoalFilter(goal, query, activeZoneFilter),
  );
  const pausedGoals = goals.filter(
    (goal) => goal.status === "archived" && matchesGoalFilter(goal, query, activeZoneFilter),
  );
  const completedGoals = goals.filter(
    (goal) => goal.status === "completed" && matchesGoalFilter(goal, query, activeZoneFilter),
  );
  const listResetKey = `${credentials.userId}:${query.trim().toLocaleLowerCase()}:${activeZoneFilter}`;
  const activeGoalsPage = useLongList(activeGoals.length, `active:${listResetKey}`);
  const pausedGoalsPage = useLongList(pausedGoals.length, `paused:${listResetKey}`);
  const completedGoalsPage = useLongList(completedGoals.length, `completed:${listResetKey}`);
  const hasAnyMatches = activeGoals.length > 0 || pausedGoals.length > 0 || completedGoals.length > 0;
  const totalActiveCount = goals.filter((goal) => goal.status === "active").length;

  const selectedMetrics = selected ? resolveGoalMetrics(selected, tasksById) : null;
  const selectedVisualType = selected ? resolveGoalVisualType(selected) : null;
  const selectedTypeMeta = selectedVisualType ? GOAL_VISUAL_TYPE_META[selectedVisualType] : null;
  const selectedRemainingSteps = selectedMetrics
    ? Math.max(0, selectedMetrics.totalCount - selectedMetrics.doneCount)
    : 0;
  const linkedTasksForSelected = useMemo(
    () => (selected ? selected.taskIds.flatMap((id) => tasksById.get(id) ?? []) : []),
    [selected, tasksById],
  );

  const shellTitle = selected ? selected.title : "Tasks & Goals";

  const errorBanner =
    (loadError || (readbackPending && error)) && !confirm && !draft && !updateGoal ? (
      <SurfaceCard className="flex flex-wrap items-center justify-between gap-3 p-4">
        <HelperText as="p" role="alert">
          {readbackPending ? error : "Your goals could not refresh."}
        </HelperText>
        <Button
          variant="none"
          disabled={saving}
          onClick={() => {
            if (pendingReadback.current) void retryReadback();
            else void reload();
          }}
        >
          Retry
        </Button>
        {readbackPending ? (
          <Button variant="none" disabled={saving} onClick={closeReadback}>
            Close
          </Button>
        ) : null}
      </SurfaceCard>
    ) : null;

  const loadingBanner =
    !workspace && !loadError ? <HelperText role="status">Loading your goals</HelperText> : null;

  const goalsListPanel = (
    <>
      {errorBanner}
      {loadingBanner}
      <div className="space-y-5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-foreground">
              Active goals
            </h2>
            {totalActiveCount > 0 ? (
              <span className="text-sm font-medium tabular-nums text-[color:var(--app-secondary-label)]">
                {totalActiveCount}
              </span>
            ) : null}
          </div>
          <ActionButton
            type="button"
            size="compact"
            disabled={!workspace || !confirmed || loadError}
            onClick={() => openEditor(null)}
          >
            New goal
          </ActionButton>
        </div>

        {goals.length > 0 ? (
          <Input
            aria-label="Search goals"
            placeholder="Search goals"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-10 rounded-full bg-[color:var(--app-card-surface-default-solid)]"
          />
        ) : null}

        {goals.some((goal) => Boolean(goal.zoneId)) ? (
          <div role="group" aria-label="Filter by zone" className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="compact"
              variant={activeZoneFilter === "all" ? undefined : "plain"}
              className={
                activeZoneFilter === "all"
                  ? "rounded-full"
                  : "rounded-full border border-border/80 bg-background text-foreground hover:bg-muted"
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
                    ? "rounded-full"
                    : "rounded-full border border-border/80 bg-background text-foreground hover:bg-muted"
                }
                onClick={() => setActiveZoneFilter(zone.id)}
              >
                {zone.label}
              </Button>
            ))}
          </div>
        ) : null}

        {goals.length > 0 ? (
          <>
            {activeGoals.length > 0 ? (
              <section aria-label="Active" className="space-y-2">
                <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
                  {activeGoals.slice(0, activeGoalsPage.count).map((goal) => {
                    const visualType = resolveGoalVisualType(goal);
                    const typeMeta = GOAL_VISUAL_TYPE_META[visualType];
                    const metrics = resolveGoalMetrics(goal, tasksById);
                    const nextStep = metrics.nextStep;
                    return (
                      <article key={goal.id} className="p-4 sm:px-5">
                        <button
                          type="button"
                          onClick={() => selectGoal(goal)}
                          className="block w-full text-left outline-offset-4 focus-visible:outline-2"
                        >
                          <div className="flex items-start gap-3">
                            <GoalTypeIconBadge type={visualType} size="sm" className="mt-0.5" />
                            <div className="min-w-0 flex-1 space-y-2">
                              <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                                <div className="min-w-0 flex-[1_1_8rem] break-words">
                                  <span className="block break-words text-[15px] font-semibold leading-snug text-foreground">
                                    {goal.title}
                                  </span>
                                  <span className="mt-0.5 block text-xs text-[color:var(--app-secondary-label)]">
                                    {metrics.metricLabel}
                                  </span>
                                </div>
                                <div className="ml-auto shrink-0 whitespace-nowrap text-right">
                                  <span
                                    className={cn(
                                      "block text-sm font-semibold tabular-nums",
                                      typeMeta.textClass,
                                    )}
                                  >
                                    {metrics.pct}%
                                  </span>
                                  {goal.targetDate ? (
                                    <time
                                      className="mt-0.5 block text-xs text-[color:var(--app-secondary-label)]"
                                      dateTime={goal.targetDate}
                                    >
                                      {formatShortGoalDate(goal.targetDate)}
                                    </time>
                                  ) : goal.createdAt && Number.isFinite(Date.parse(goal.createdAt)) ? (
                                    <time
                                      className="mt-0.5 block text-xs text-[color:var(--app-secondary-label)]"
                                      dateTime={goal.createdAt}
                                    >
                                      Added {formatShortGoalDate(localTodayIso(new Date(goal.createdAt)))}
                                    </time>
                                  ) : null}
                                </div>
                              </div>
                              <Progress
                                value={metrics.pct}
                                aria-label={`${goal.title} progress`}
                                className="h-1.5 bg-[color:var(--app-neutral-fill)]"
                                indicatorClassName={typeMeta.barClass}
                              />
                            </div>
                          </div>
                        </button>

                        <div className="mt-2.5 flex items-center justify-between gap-3 pl-11">
                          {nextStep ? (
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <ShellActionSurface
                                role="checkbox"
                                aria-label={`Complete ${nextStep.title}`}
                                aria-checked={false}
                                disabled={saving || !confirmed || loadError}
                                onClick={() => void changeStep(nextStep)}
                                className="group/step-check size-7 shrink-0 !border-transparent !bg-transparent !shadow-none hover:!bg-transparent"
                              >
                                <span
                                  aria-hidden="true"
                                  className="inline-flex size-[18px] items-center justify-center rounded-full border-[1.75px] border-foreground/25 transition-colors group-hover/step-check:border-[color:var(--app-accent)] dark:border-white/30"
                                />
                              </ShellActionSurface>
                              <span className="min-w-0 flex-1 break-words text-xs text-foreground">
                                {nextStep.title}
                              </span>
                            </div>
                          ) : (
                            <span />
                          )}
                          <button
                            type="button"
                            disabled={saving || !confirmed || loadError}
                            onClick={() => {
                              setError(null);
                              setUpdateGoalId(goal.id);
                            }}
                            className="shrink-0 text-xs font-semibold text-[color:var(--app-accent-deep)] transition-opacity hover:opacity-80 disabled:opacity-50 dark:text-[color:var(--app-accent)]"
                          >
                            Update
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </SurfaceCard>
                <LongListEnd
                  shown={activeGoalsPage.count}
                  hasMore={activeGoalsPage.hasMore}
                  onMore={activeGoalsPage.showMore}
                />
              </section>
            ) : null}

            {pausedGoals.length > 0 ? (
              <section aria-label="Paused" className="space-y-2">
                <h2 className="px-1 text-[15px] font-semibold tracking-[-0.01em] text-foreground">
                  Paused
                </h2>
                <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
                  {pausedGoals.slice(0, pausedGoalsPage.count).map((goal) => {
                    const visualType = resolveGoalVisualType(goal);
                    const typeMeta = GOAL_VISUAL_TYPE_META[visualType];
                    const metrics = resolveGoalMetrics(goal, tasksById);
                    const firstOpen = goal.taskIds
                      .map((id) => tasksById.get(id))
                      .find((t) => t && t.status !== "done");
                    return (
                      <button
                        key={goal.id}
                        type="button"
                        onClick={() => selectGoal(goal)}
                        className="block w-full p-4 text-left transition-colors first:rounded-t-[inherit] last:rounded-b-[inherit] hover:bg-[color:var(--app-neutral-fill)]/35 sm:px-5"
                      >
                        <div className="flex items-start gap-3">
                          <GoalTypeIconBadge type={visualType} size="sm" className="mt-0.5 opacity-80" />
                          <div className="min-w-0 flex-1 space-y-2">
                            <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                              <div className="min-w-0 flex-[1_1_8rem] break-words">
                                <span className="block break-words text-[15px] font-semibold leading-snug text-foreground">
                                  {goal.title}
                                </span>
                                <span className="mt-0.5 block text-xs text-[color:var(--app-secondary-label)]">
                                  {metrics.metricLabel}
                                </span>
                              </div>
                              <div className="ml-auto shrink-0 whitespace-nowrap text-right">
                                <div className="flex items-center justify-end gap-1.5">
                                  <span className="rounded-full bg-[color:var(--app-neutral-fill)] px-2 py-0.5 text-[11px] font-semibold text-[color:var(--app-secondary-label)]">
                                    Paused
                                  </span>
                                  <span className={cn("text-sm font-semibold tabular-nums", typeMeta.textClass)}>
                                    {metrics.pct}%
                                  </span>
                                </div>
                                {goal.targetDate ? (
                                  <time
                                    className="mt-0.5 block text-xs text-[color:var(--app-secondary-label)]"
                                    dateTime={goal.targetDate}
                                  >
                                    {formatShortGoalDate(goal.targetDate)}
                                  </time>
                                ) : null}
                              </div>
                            </div>
                            <Progress
                              value={metrics.pct}
                              aria-label={`${goal.title} progress`}
                              className="h-1.5 bg-[color:var(--app-neutral-fill)]"
                              indicatorClassName={cn(typeMeta.barClass, "opacity-60")}
                            />
                            {firstOpen ? (
                              <p className="break-words text-xs text-[color:var(--app-secondary-label)]">
                                Next: {firstOpen.title}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </SurfaceCard>
                <LongListEnd
                  shown={pausedGoalsPage.count}
                  hasMore={pausedGoalsPage.hasMore}
                  onMore={pausedGoalsPage.showMore}
                />
              </section>
            ) : null}

            {completedGoals.length > 0 ? (
              <section aria-label="Completed" className="space-y-2">
                <h2 className="px-1 text-[15px] font-semibold tracking-[-0.01em] text-foreground">
                  Completed
                </h2>
                <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
                  {completedGoals.slice(0, completedGoalsPage.count).map((goal) => {
                    const visualType = resolveGoalVisualType(goal);
                    const metrics = resolveGoalMetrics(goal, tasksById);
                    return (
                      <button
                        key={goal.id}
                        type="button"
                        onClick={() => selectGoal(goal)}
                        className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 p-4 text-left transition-colors first:rounded-t-[inherit] last:rounded-b-[inherit] hover:bg-[color:var(--app-neutral-fill)]/35 sm:px-5"
                      >
                        <GoalTypeIconBadge type={visualType} size="sm" />
                        <div className="min-w-0 flex-[1_1_8rem] break-words">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="min-w-0 break-words [overflow-wrap:anywhere] text-[15px] font-semibold text-foreground/85">
                              {goal.title}
                            </span>
                            <span className="inline-flex items-center rounded-full bg-[color:var(--app-success-tint)] px-2 py-0.5 text-[11px] font-semibold text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]">
                              Completed
                            </span>
                          </div>
                          <span className="block text-xs text-[color:var(--app-secondary-label)]">
                            {metrics.metricLabel}
                          </span>
                        </div>
                        <span className="ml-auto shrink-0 text-sm font-semibold tabular-nums text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]">
                          ✓ 100%
                        </span>
                      </button>
                    );
                  })}
                </SurfaceCard>
                <LongListEnd
                  shown={completedGoalsPage.count}
                  hasMore={completedGoalsPage.hasMore}
                  onMore={completedGoalsPage.showMore}
                />
              </section>
            ) : null}

            {!hasAnyMatches ? <HelperText>No goals match your search.</HelperText> : null}
          </>
        ) : workspace && !loadError ? (
          <SurfaceCard className="space-y-4 p-5 text-center sm:p-6">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">Set your first goal</h2>
              <HelperText>Pick a starting point or create your own.</HelperText>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {GOAL_STARTER_TEMPLATES.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  disabled={!confirmed || loadError}
                  onClick={() => openEditor(null, template)}
                  className="inline-flex min-h-9 items-center rounded-full border border-border/80 bg-[color:var(--app-neutral-fill)]/55 px-4 text-sm font-medium text-foreground transition-colors hover:bg-[color:var(--app-neutral-fill)]"
                >
                  {template.title}
                </button>
              ))}
            </div>
          </SurfaceCard>
        ) : null}
      </div>
    </>
  );

  const content = (
    <GoalsShell
      frame={frame}
      title={shellTitle}
      showTitleHeader={Boolean(selected && !draft)}
      dataState={
        loadError ? "unavailable-valid" : !workspace ? "loading" : goals.length ? "loaded" : "empty-valid"
      }
      headerContent={!selectedId ? <GoalsTopTabBar activeTab={activeTab} onTabChange={onTabChange} /> : undefined}
    >
      {selectedId ? (
        <>
      {errorBanner}
      {loadingBanner}

      {selected && selectedMetrics && selectedVisualType && selectedTypeMeta ? (
        <div className="space-y-5" data-goal-detail-ios="true">
          <SurfaceCard className="!overflow-hidden p-5 sm:p-6">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <GoalTypeIconBadge type={selectedVisualType} size="md" />
                  <div className="min-w-0">
                    <p
                      role="status"
                      className="text-base font-semibold leading-snug text-foreground"
                    >
                      {selectedMetrics.metricLabel}
                    </p>
                    {selected.status === "archived" ? (
                      <span
                        data-goal-status-pill="archived"
                        className="mt-1 inline-flex items-center rounded-full bg-[color:var(--app-neutral-fill)] px-2.5 py-0.5 text-xs font-semibold text-[color:var(--app-secondary-label)]"
                      >
                        Paused
                      </span>
                    ) : selected.status === "completed" ? (
                      <span
                        data-goal-status-pill="completed"
                        className="mt-1 inline-flex items-center rounded-full bg-[color:var(--app-success-tint)] px-2.5 py-0.5 text-xs font-semibold text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]"
                      >
                        Completed
                      </span>
                    ) : (
                      <span className="mt-1 inline-flex items-center rounded-full bg-[color:var(--app-neutral-fill)] px-2.5 py-0.5 text-[11px] font-medium text-[color:var(--app-secondary-label)]">
                        {selectedMetrics.isNumeric ? "Progress by target" : "Progress by steps"}
                      </span>
                    )}
                  </div>
                </div>
                <span
                  className={cn(
                    "shrink-0 text-2xl font-bold tabular-nums tracking-[-0.02em]",
                    selected.status === "completed"
                      ? "text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]"
                      : selected.status === "archived"
                        ? "text-[color:var(--app-secondary-label)]"
                        : selectedTypeMeta.textClass,
                  )}
                >
                  {selectedMetrics.pct}%
                </span>
              </div>

              <Progress
                value={selectedMetrics.pct}
                aria-label="Goal progress"
                className="h-2 bg-[color:var(--app-neutral-fill)]"
                indicatorClassName={
                  selected.status === "completed"
                    ? "bg-[color:var(--app-success-deep)] dark:bg-[color:var(--app-success-bright)]"
                    : selected.status === "archived"
                      ? "bg-muted-foreground/60"
                      : selectedTypeMeta.barClass
                }
              />

              <div className="space-y-1">
                {selected.targetDate || selectedMetrics.paceLabel ? (
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-[color:var(--app-secondary-label)]">
                    {selected.targetDate ? (
                      <time className="inline-flex items-center gap-1.5 whitespace-nowrap" dateTime={selected.targetDate}>
                        <Calendar className="size-3.5 shrink-0" aria-hidden="true" />
                        {formatTargetDate(selected.targetDate)}
                      </time>
                    ) : <span />}
                    {selectedMetrics.paceLabel ? (
                      <span className={cn("font-medium tabular-nums", selectedTypeMeta.textClass)}>
                        {selectedMetrics.paceLabel}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {selected.outcome && selected.outcome !== selected.title ? (
                  <p className="whitespace-pre-wrap break-words pt-1 text-sm leading-relaxed text-[color:var(--app-secondary-label)]">
                    {selected.outcome}
                  </p>
                ) : null}
              </div>

              <div className="flex items-center gap-2.5 pt-1">
                {selected.status === "active" ? (
                  <ActionButton
                    type="button"
                    size="prominent"
                    disabled={saving || !confirmed || loadError || readbackPending}
                    onClick={() => {
                      setError(null);
                      setUpdateGoalId(selected.id);
                    }}
                    className="flex-1 justify-center"
                  >
                    {selectedMetrics.isNumeric ? "Update progress" : "Log update"}
                  </ActionButton>
                ) : (
                  <ActionButton
                    type="button"
                    size="prominent"
                    disabled={saving || !confirmed || loadError || readbackPending}
                    onClick={() => setStatus(selected, "active")}
                    className="flex-1 justify-center"
                  >
                    {selected.status === "archived" ? "Resume goal" : "Reopen goal"}
                  </ActionButton>
                )}
                <ActionButton
                  type="button"
                  variant="outline"
                  size="prominent"
                  disabled={saving || !confirmed || loadError || readbackPending}
                  onClick={() => openEditor(selected)}
                  className="shrink-0 rounded-full border-border bg-background px-5 text-foreground hover:bg-muted/60"
                >
                  Edit goal
                </ActionButton>
              </div>
            </div>
          </SurfaceCard>

          <GoalSteps
            key={`${selected.id}:${selected.revision}`}
            goal={selected}
            tasks={tasksById}
            showSummary={false}
            saving={saving || !confirmed || loadError || readbackPending}
            endedFocus={endedFocus}
            onConfirmEnded={confirmEndedStep}
            onEditPlan={() => openEditor(selected)}
            onToggle={(task) => changeStep(task)}
            onRename={(task, title) => changeStep(task, title)}
            onAdd={(title) => saveSteps(selected, selected.taskIds, [title])}
            onRemoveUnavailable={(id) =>
              saveSteps(
                selected,
                selected.taskIds.filter((value) => value !== id),
              )
            }
          />

          <GoalDetailExtensions
            key={selected.id}
            goal={selected}
            tasksById={tasksById}
            saving={saving || !confirmed || loadError || readbackPending}
            onLogEntry={(entry) => logGoalEntry(selected, entry)}
          />

          <SurfaceCard className="!overflow-hidden p-0">
            <Link
              href={tasksHref}
              aria-label="Open Tasks"
              data-one-type-role="action"
              className="flex min-h-[60px] items-center gap-3.5 rounded-[inherit] px-4 py-3 transition-colors hover:bg-[color:var(--app-neutral-fill)]/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)] sm:px-5"
            >
              <span
                aria-hidden="true"
                className="inline-flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
              >
                <ClipboardList className="size-5" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold leading-5 text-foreground">
                  Open Tasks
                </span>
                <span className="mt-0.5 block text-xs leading-4 text-[color:var(--app-secondary-label)]">
                  {selectedRemainingSteps === 0
                    ? "Manage this goal’s steps in Tasks"
                    : selectedRemainingSteps === 1
                      ? "1 remaining step in Tasks"
                      : `${selectedRemainingSteps} remaining steps in Tasks`}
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

          {error && !readbackPending && !updateGoal ? (
            <SurfaceCard className="p-4">
              <HelperText as="p" role="alert" className="text-destructive">
                {error}
              </HelperText>
            </SurfaceCard>
          ) : null}

          <SurfaceCard className="divide-y divide-border/70 !overflow-hidden p-0">
            <button
              type="button"
              disabled={saving || !confirmed || loadError || readbackPending}
              onClick={() => setStatus(selected, selected.status === "archived" ? "active" : "archived")}
              className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-foreground transition-colors first:rounded-t-[inherit] last:rounded-b-[inherit] hover:bg-[color:var(--app-neutral-fill)]/45 disabled:opacity-50 sm:px-5"
            >
              {selected.status === "archived" ? (
                <Play className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
              ) : (
                <Pause className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
              )}
              <span className="flex-1">
                {selected.status === "archived" ? "Resume goal" : "Pause goal"}
              </span>
              <ChevronRight className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
            </button>

            {selected.status !== "archived" ? (
              <button
                type="button"
                disabled={saving || !confirmed || loadError || readbackPending}
                onClick={() =>
                  selected.status === "active"
                    ? setConfirm("complete")
                    : setStatus(selected, "active")
                }
                className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-foreground transition-colors first:rounded-t-[inherit] last:rounded-b-[inherit] hover:bg-[color:var(--app-neutral-fill)]/45 disabled:opacity-50 sm:px-5"
              >
                <Check className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
                <span className="flex-1">
                  {selected.status === "active" ? "Mark complete" : "Reopen goal"}
                </span>
                <ChevronRight className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
              </button>
            ) : null}

            <button
              type="button"
              disabled={saving || !confirmed || loadError || readbackPending}
              onClick={() => {
                setDeleteLinkedTasks(false);
                setConfirm("delete");
              }}
              className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-destructive transition-colors first:rounded-t-[inherit] last:rounded-b-[inherit] hover:bg-destructive/5 disabled:opacity-50 sm:px-5"
            >
              <Trash2 className="size-4 shrink-0" aria-hidden="true" />
              <span className="flex-1">Delete goal</span>
              <ChevronRight className="size-4 shrink-0 opacity-70" aria-hidden="true" />
            </button>
          </SurfaceCard>
        </div>
      ) : selectedId && (workspace || loadError) ? (
        <SurfaceCard className="space-y-2 p-4">
          <HelperText role="status">
            {loadError ? "Refresh to check your goal." : "This goal is unavailable."}
          </HelperText>
          <Button variant="none" onClick={showAllGoals}>
            All goals
          </Button>
        </SurfaceCard>
      ) : null}
        </>
      ) : (
        <GoalsSwipeFrame
          activeTab={activeTab}
          onTabChange={onTabChange}
          tasksPanel={
            <GoalsTasksTab
              credentials={credentials}
              goals={goals}
              tasks={tasks}
              readOnly={!confirmed || loadError}
              onReload={reload}
            />
          }
          goalsPanel={goalsListPanel}
        />
      )}

      {draftSheet.shown ? (
        <GoalFormSheet
          open={draftSheet.open}
          title={draftSheet.shown.goal ? "Edit goal" : "Create goal"}
          description="Set the goal name, type, target date, and optional progress target."
          busy={saving || readbackPending}
          onRequestClose={requestCloseDraft}
        >
          <ManualGoalEditor
            key={draftSheet.shown.id}
            initial={draftSheet.shown.initial}
            isEditing={Boolean(draftSheet.shown.goal)}
            goalStatus={draftSheet.shown.goal?.status ?? "active"}
            linkedTasks={draftSheet.shown.goal ? linkedTasksForSelected : undefined}
            saving={saving || readbackPending}
            error={readbackPending ? null : error}
            onDirtyChange={setEditorDirty}
            onSave={savePlan}
            onCancel={requestCloseDraft}
          />
          {readbackPending && error ? (
            <TaskSurfaceFooter>
              <HelperText role="alert" className="w-full">{error}</HelperText>
              <div className="ml-auto flex gap-2">
                <ActionButton size="standard" variant="secondary" disabled={saving} onClick={closeReadback}>
                  Close
                </ActionButton>
                <ActionButton size="standard" disabled={saving} onClick={() => void retryReadback()}>
                  Retry
                </ActionButton>
              </div>
            </TaskSurfaceFooter>
          ) : null}
        </GoalFormSheet>
      ) : null}

      <AlertDialog open={discardConfirmOpen} onOpenChange={setDiscardConfirmOpen}>
        <TaskAlertDialogContent taskSize="confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Discard changes?</AlertDialogTitle>
            <AlertDialogDescription>Unsaved changes will be lost.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="standard" onClick={() => setDiscardConfirmOpen(false)}>
              Keep editing
            </AlertDialogCancel>
            <AlertDialogAction
              size="standard"
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                forceCloseDraft();
              }}
            >
              Discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>

      {progressSheet.shown ? (
        <GoalUpdateProgressDialog
          key={progressSheet.visit}
          open={progressSheet.open}
          goal={progressSheet.shown}
          tasksById={tasksById}
          saving={saving || readbackPending}
          error={error}
          onSave={(entry) => logGoalEntry(progressSheet.shown!, { kind: "progress", ...entry })}
          onClose={() => {
            if (!saving) {
              setUpdateGoalId(null);
              setError(null);
            }
          }}
        />
      ) : null}

      <AlertDialog
        open={confirm !== null && Boolean(selected)}
        onOpenChange={(open) => {
          if (!open && !saving) {
            if (pendingReadback.current) closeReadback();
            else {
              setConfirm(null);
              setDeleteLinkedTasks(false);
            }
          }
        }}
      >
        <TaskAlertDialogContent taskSize="confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm === "delete" ? "Delete goal?" : "Mark this goal complete?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "delete"
                ? selected && selected.taskIds.length > 0
                  ? `${selected.taskIds.length} linked ${selected.taskIds.length === 1 ? "task" : "tasks"}.`
                  : "This goal will be removed."
                : "Unfinished steps will stay in Tasks. You can reopen this goal later."}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {confirm === "delete" && selected && selected.taskIds.length > 0 ? (
            <div role="radiogroup" aria-label="Linked tasks" className="space-y-2 py-1 text-left">
              <label className="flex cursor-pointer items-center gap-2.5 rounded-[12px] px-2 py-1.5 text-sm text-foreground hover:bg-[color:var(--app-neutral-fill)]/45">
                <input
                  type="radio"
                  name="delete-linked-tasks"
                  checked={!deleteLinkedTasks}
                  onChange={() => setDeleteLinkedTasks(false)}
                  className="size-4 accent-[color:var(--app-accent)]"
                />
                <span>Keep linked tasks</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-[12px] px-2 py-1.5 text-sm text-foreground hover:bg-[color:var(--app-neutral-fill)]/45">
                <input
                  type="radio"
                  name="delete-linked-tasks"
                  checked={deleteLinkedTasks}
                  onChange={() => setDeleteLinkedTasks(true)}
                  className="size-4 accent-destructive"
                />
                <span>Delete linked tasks</span>
              </label>
            </div>
          ) : null}

          {error ? (
            <div className="space-y-2 text-center">
              <HelperText role="alert">{error}</HelperText>
              {readbackPending ? (
                <Button variant="none" disabled={saving} onClick={() => void retryReadback()}>
                  Retry refresh
                </Button>
              ) : null}
            </div>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel
              size="standard"
              disabled={saving}
              onClick={() => {
                if (pendingReadback.current) closeReadback();
              }}
            >
              {readbackPending ? "Close" : "Cancel"}
            </AlertDialogCancel>
            <AlertDialogAction
              size="standard"
              variant={confirm === "delete" ? "destructive" : "default"}
              disabled={saving || readbackPending}
              onClick={(event) => {
                event.preventDefault();
                if (selected) {
                  setStatus(
                    selected,
                    confirm === "delete" ? "deleted" : "completed",
                    confirm === "delete" ? deleteLinkedTasks : false,
                  );
                }
              }}
            >
              {confirm === "delete" ? "Delete goal" : "Mark complete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
    </GoalsShell>
  );

  if (!customNativePresentationEnabled()) return content;

  const rich = Boolean(draft || selectedId || updateGoal || !workspace || loadError || goals.length > 190);
  const sections: NativeWorkspaceSurfaceSection[] = [
    {
      key: "actions",
      rows: [
        { key: "tasks", label: "Tasks", run: () => router.push(tasksHref) },
        { key: "new", label: "New goal", web: true, enabled: confirmed && !loadError && !saving, run: () => openEditor(null) },
      ],
    },
  ];
  for (const status of ["active", "completed", "archived"] as const) {
    const matches = goals.filter(
      (goal) => goal.status === status && matchesGoalFilter(goal, query, activeZoneFilter),
    );
    if (matches.length) {
      sections.push({
        key: status,
        title: STATUS_LABEL[status],
        rows: matches.map((goal) => ({
          key: `goal:${goal.id}`,
          label: goal.title,
          detail: goalProgress(goal, tasksById),
          trailing: goal.targetDate ? formatTargetDate(goal.targetDate) : undefined,
          web: true,
          run: () => selectGoal(goal),
        })),
      });
    }
  }
  return (
    <NativeWorkspaceRoute
      owner={credentials.userId}
      workspace="goals"
      path={ROUTES.ONE_GOALS}
      active
      frame={frame}
      title={shellTitle}
      sections={sections}
      contentKey={selectedId ?? "collection"}
      depth={selectedId ? 1 : 0}
      search={!selectedId && !draft ? { query, label: "Search goals", change: setQuery } : undefined}
      contentPresentation={rich ? "rich" : "native"}
      webChild={Boolean(draft || selectedId || updateGoal)}
    >
      {content}
    </NativeWorkspaceRoute>
  );
}
