"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Input } from "@/components/ui/input";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import { trackRouteReadinessCompleted } from "@/lib/observability/client";
import { goalHref, readGoalLinkId } from "@/lib/goals/goal-navigation";
import type { Goal } from "@/lib/goals/goal-model";
import { todoDueDateError } from "@/lib/todos/todo-due-date";
import { ScheduledTasksPanelBody, useScheduledTasksModel } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { areScheduledTasksAvailable } from "@/lib/services/pod-scheduled-tasks";
import { isScheduledTaskId, isScheduleOccurrenceId } from "@/lib/navigation/scheduled-run-link";

import {
  ChevronDown,
  Plus,
  RefreshCw,
} from "@/components/icons";
import { GoalUnlockAction } from "@/components/goals/goal-unlock-action";
import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { ProfilePaneTaskAddIcon } from "@/components/profile/profile-pane-icons";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import {
  CaptionText,
  HelperText,
  MediumRowLabel,
} from "@/components/app-ui/typography";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@hushh/morphy/ui/button";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  TodoListPkmService,
  completedTodoItems,
  createTodo,
  openTodoItems,
  type TodoItem,
} from "@/lib/services/todo-list-pkm-service";
import { readGoalsPlanFromPodCustody } from "@/lib/services/pod-goals-plan-sync";
import { useTodoLiveTasks } from "@/lib/todos/use-todo-live-tasks";
import { taskCapabilitySchema, type TaskCapability } from "@/lib/todos/task-suggestion-model";
import { TodoTaskSources } from "./todo-task-sources";
import { TodoAddItemSheet, emptyTaskDraft, type EditableTodoFields } from "./todo-add-item-sheet";
import { NativeTodoWorkspace } from "./native-todo-workspace";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { validWorkspaceTaskDraft, type NativeWorkspaceTaskDraft } from "@/lib/capacitor/native-workspace";
import { ROUTES } from "@/lib/navigation/routes";
import { TodoScheduledRunDetail, TodoTaskDetail } from "./todo-task-detail";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";
import { accessEnded, onSavedCopy, planningDisplay } from "@/lib/goals/planning-display";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";

import {
  TodoRows,
  localDateKey,
  taskSort,
} from "./todo-list-presentation";
// Compatibility exports preserve existing callers while previews use the leaf.
export {
  TodoRow,
  TodoRows,
  groupByDate,
  taskSort,
} from "./todo-list-presentation";

function AddItemButton({
  disabled,
  onClick,
  buttonRef,
}: {
  disabled: boolean;
  onClick: () => void;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      ref={buttonRef}
      data-todo-add-item="true"
      size="compact"
      onClick={onClick}
      disabled={disabled}
    >
      <Plus className="mr-1.5 size-4" aria-hidden="true" />
      Add item
    </Button>
  );
}

export function TodoListPage({ embedded = false }: { embedded?: boolean } = {}) {
  const scopeKey = useSearchParams()?.get("goal") ?? null;
  const { userId } = useAuth();
  const { isVaultUnlocked } = useVault();
  const epoch = snapshotVaultSessionEpoch();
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
  return (
    <OwnerTodoListPage
      key={`${userId ?? "anonymous"}:${epoch}:${isVaultUnlocked}:${scopeKey === null ? "all" : "goal:" + scopeKey}`}
      epoch={epoch}
      explicitlyLocked={explicitlyLocked}
      embedded={embedded}
    />
  );
}

function OwnerTodoListPage({
  epoch,
  explicitlyLocked,
  embedded = false,
}: {
  epoch: number;
  explicitlyLocked: boolean;
  embedded?: boolean;
}) {
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const isCurrent = () => active.current && isVaultSessionEpochCurrent(epoch);
  const { user, userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const requestedGoalRaw = useSearchParams()?.get("goal") ?? null;
  const requestedGoal = readGoalLinkId(requestedGoalRaw);
  const goalScoped = requestedGoalRaw !== null;
  const display = useMemo(() => userId ? planningDisplay(userId, "tasks") : null, [userId]);
  const [previous, setPrevious] = useState(() => isVaultUnlocked && vaultKey && vaultOwnerToken
    ? display?.peek() ?? null : null);
  const [scopeGoal, setScopeGoal] = useState<Goal | null>(() =>
    previous?.goals.find(goal => goal.id === requestedGoal) ?? null);
  const [loadedGoals, setLoadedGoals] = useState<Goal[]>(() => previous?.goals ?? []);
  const [query, setQuery] = useState("");
  const [quickTitle, setQuickTitle] = useState("");
  const [editorId, setEditorId] = useState<string | null>(null);
  const editorIdRef = useRef<string | null>(null);
  const editorOpen = editorId !== null;
  const setEditorOpen = (open: boolean) => {
    const id = open ? crypto.randomUUID() : null;
    editorIdRef.current = id; setEditorId(id);
  };
  const [taskDraft, setTaskDraft] = useState(emptyTaskDraft);
  const taskDraftRef = useRef(taskDraft), taskDraftRevision = useRef(0);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [tasks, setTasks] = useState<TodoItem[]>(() => previous?.tasks ?? []);
  const [selected, setSelected] = useState<readonly TaskCapability[]>([]);
  const [choicesLoaded, setChoicesLoaded] = useState(false);
  const [detail, setDetail] = useState<TodoItem | null>(null);
  const [scheduleDetailId, setScheduleDetailId] = useState<string | null>(null);
  const [linkedOccurrenceId, setLinkedOccurrenceId] = useState<string | null>(null);
  const [itemsLoading, setItemsLoading] = useState(false);
  // Which owner, unlock and goal the live lists on screen belong to.
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [itemsLoadError, setItemsLoadError] = useState(false);
  const itemsLoadRevision = useRef(0);
  const [savingTaskIds, setSavingTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const taskWrites = useRef(new Map<string, symbol>());
  const [creatingTask, setCreatingTask] = useState(false);
  const createPending = useRef(false);
  const isSaving = creatingTask || savingTaskIds.size > 0;
  const [completedOpen, setCompletedOpen] = useState(false);
  const [deleteRequest, setDeleteRequest] = useState<TodoItem | null>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const addItemRef = useRef<HTMLButtonElement | null>(null);

  const changeTaskDraft = (draft: NativeWorkspaceTaskDraft, expected = taskDraftRevision.current) => {
    if (!isCurrent() || !editorIdRef.current || createPending.current || expected !== taskDraftRevision.current || !validWorkspaceTaskDraft(draft)) return false;
    taskDraftRef.current = draft; taskDraftRevision.current++; setTaskDraft(draft); return true;
  };
  const resetTaskDraft = () => { taskDraftRef.current = emptyTaskDraft(); taskDraftRevision.current++; setTaskDraft(taskDraftRef.current); };
  const closeTaskEditor = () => {
    if (createPending.current || !editorIdRef.current) return;
    setEditorOpen(false); resetTaskDraft();
  };

  const writeReady = Boolean(
    userId && isVaultUnlocked && vaultKey && vaultOwnerToken,
  );
  // A background reload keeps the live lists, so changes stay possible while it runs.
  const itemsScope = `${userId ?? ""}:${epoch}:${requestedGoal ?? ""}`;
  const itemsLoaded = loadedScope === itemsScope;
  const confirmed = writeReady && itemsLoaded && !itemsLoadError;
  const painted = useRef(previous !== null);
  painted.current = previous !== null;
  const missingCopy = writeReady && !previous && !itemsLoaded;
  useEffect(() => missingCopy && display ? onSavedCopy(display, (saved) => {
    setPrevious(saved);
    setTasks(saved.tasks);
    setLoadedGoals(saved.goals);
    setScopeGoal(saved.goals.find(goal => goal.id === requestedGoal) ?? null);
  }) : undefined, [display, missingCopy, requestedGoal]);
  const waitingForFirstCopy = writeReady && (!itemsLoaded || itemsLoading) && !previous && !choicesLoaded;
  const coldPrivateAllowed = Boolean(userId && !writeReady && !explicitlyLocked);
  const [coldPodState, setColdPodState] = useState<{
    isPrivatePod: boolean;
    available: boolean;
    tasks: TodoItem[];
    goals: Goal[];
  }>({ isPrivatePod: false, available: false, tasks: [], goals: [] });
  useEffect(() => {
    if (!coldPrivateAllowed || !userId) {
      setColdPodState({ isPrivatePod: false, available: false, tasks: [], goals: [] });
      return;
    }
    const controller = new AbortController();
    void readGoalsPlanFromPodCustody({ userId, signal: controller.signal })
      .then((projected) => {
        if (
          !controller.signal.aborted &&
          active.current &&
          isVaultSessionEpochCurrent(epoch) &&
          (projected.isPrivatePod || projected.available)
        ) {
          setColdPodState({
            isPrivatePod: projected.isPrivatePod,
            available: projected.available,
            tasks: projected.tasks,
            goals: projected.goals,
          });
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [coldPrivateAllowed, userId, epoch]);
  const coldProjectedActive = coldPrivateAllowed && coldPodState.available;
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedSchedule = searchParams?.get("scheduled");
  const requestedOccurrence = searchParams?.get("occurrence");
  const selectedSchedule = isScheduledTaskId(requestedSchedule) ? requestedSchedule : null;
  const schedulesEnabled =
    !goalScoped && Boolean(userId) &&
    (writeReady || (coldPrivateAllowed && coldPodState.isPrivatePod)) &&
    areScheduledTasksAvailable();
  const inlineSchedules = schedulesEnabled && !customNativePresentationEnabled();
  // Chat and Goals link to the schedule. Notifications also pin a specific run.
  // A malformed occurrence must never fall back to the latest result.
  const occurrenceLink = requestedOccurrence == null
    ? selectedSchedule
    : selectedSchedule && isScheduleOccurrenceId(requestedOccurrence)
      ? `${selectedSchedule}:${requestedOccurrence}`
      : null;
  const schedules = useScheduledTasksModel(
    schedulesEnabled ? userId ?? "" : "", ROUTES.ONE_TASKS, inlineSchedules && !detail, occurrenceLink,
  );
  const scheduleDetailOpen = inlineSchedules && scheduleDetailId !== null;
  const currentSchedule = schedules.status?.tasks.find(task => task.id === scheduleDetailId);
  const closeScheduleDetail = useCallback(() => {
    setLinkedOccurrenceId(null);
    setScheduleDetailId(null);
    if (occurrenceLink) {
      const remaining = new URLSearchParams(searchParams?.toString());
      remaining.delete("scheduled");
      remaining.delete("occurrence");
      const query = remaining.toString();
      router.replace(query ? `${ROUTES.ONE_TASKS}?${query}` : ROUTES.ONE_TASKS, { scroll: false });
    }
  }, [occurrenceLink, router, searchParams]);
  const openScheduleDetail = useCallback((id: string) => {
    setLinkedOccurrenceId(null);
    setScheduleDetailId(id);
  }, []);
  const hasScheduledRuns = Boolean(schedules.status?.tasks.length);
  const seenScheduleLink = useRef<string | null>(null);
  const seenOccurrenceLink = useRef<string | null>(null);
  useEffect(() => {
    if (!inlineSchedules || !occurrenceLink) {
      seenOccurrenceLink.current = null;
      return;
    }
    if (seenOccurrenceLink.current === occurrenceLink) return;
    seenOccurrenceLink.current = occurrenceLink;
    setDetail(null);
    setLinkedOccurrenceId(requestedOccurrence ?? null);
    setScheduleDetailId(selectedSchedule);
  }, [inlineSchedules, occurrenceLink, requestedOccurrence, selectedSchedule]);
  useEffect(() => {
    if (!requestedSchedule) seenScheduleLink.current = null;
    if (schedulesEnabled && !inlineSchedules && requestedSchedule && (requestedSchedule === "1" || selectedSchedule) &&
        seenScheduleLink.current !== requestedSchedule) {
      seenScheduleLink.current = requestedSchedule;
      schedules.changeOpen(true);
    }
  }, [requestedSchedule, schedules, schedulesEnabled, selectedSchedule, inlineSchedules]);
  useEffect(() => {
    if (writeReady) return;
    setEditorOpen(false);
    if (!schedulesEnabled) {
      setScheduleDetailId(null);
      setLinkedOccurrenceId(null);
    }
    setDeleteRequest(null);
    deleteTriggerRef.current = null;
  }, [writeReady, schedulesEnabled]);
  const idTokenProvider = useCallback(
    () => user?.getIdToken() ?? Promise.resolve(""),
    [user],
  );
  const liveTasks = useTodoLiveTasks({
    userId, vaultOwnerToken, idTokenProvider: user ? idTokenProvider : null, enabled: writeReady && choicesLoaded && !goalScoped, tasks, selectedCapabilities: selected,
  });
  const { pending, savedRows, agentFeed, retryKyc, calendar, upcoming, agentLoadError, agentLoading, calendarReadLoading, calendarReadError, emailReadError, emailReadLoading } = liveTasks;
  const loadItems = useCallback(async () => {
    const revision = ++itemsLoadRevision.current;
    if (!userId || !isVaultUnlocked || !vaultKey || !vaultOwnerToken) {
      setTasks([]);
      setItemsLoading(false);
      setLoadedScope(null);
      setItemsLoadError(false);
      return;
    }
    const startedAt = performance.now();
    setItemsLoading(true);
    setItemsLoadError(false);
    try {
      const credentials = { userId, vaultKey, vaultOwnerToken };
      const [state, goalWorkspace] = await Promise.all([
        TodoListPkmService.load(credentials),
        requestedGoal
          ? GoalsPkmService.loadWorkspace(credentials)
          : GoalsPkmService.loadWorkspace(credentials).catch(() => null),
      ]);
      if (revision !== itemsLoadRevision.current || !isVaultSessionEpochCurrent(epoch)) return;
      setTasks(state.tasks);
      const goals = goalWorkspace?.goals.filter(goal => goal.status !== "deleted") ?? [];
      setLoadedGoals(goals);
      setScopeGoal(goalWorkspace?.goals.find(goal => goal.id === requestedGoal && goal.status !== "deleted") ?? null);
      setSelected(state.selectedCapabilities ?? taskCapabilitySchema.options);
      setChoicesLoaded(true);
      trackRouteReadinessCompleted({
        routeId: "one_todos",
        result: "success",
        renderPath: painted.current ? "background_refresh" : "cold_loader",
        cacheTier: "secure_device",
        resourceClass: "pkm_projection",
        durationMs: Math.max(0, performance.now() - startedAt),
        blockingLoaderShown: !painted.current,
        staleRendered: !!painted.current,
      });
    } catch (cause) {
      if (revision !== itemsLoadRevision.current || !isVaultSessionEpochCurrent(epoch)) return;
      if (accessEnded(cause)) {
        display?.forget();
        setTasks([]);
        setLoadedGoals([]);
        setScopeGoal(null);
        setSelected([]);
        setChoicesLoaded(false);
      }
      setItemsLoadError(true);
      trackRouteReadinessCompleted({
        routeId: "one_todos",
        result: "error",
        renderPath: painted.current ? "background_refresh" : "cold_loader",
        cacheTier: "secure_device",
        resourceClass: "pkm_projection",
        durationMs: Math.max(0, performance.now() - startedAt),
        blockingLoaderShown: !painted.current,
        staleRendered: !!painted.current,
      });
      morphyToast.error("Your list couldn’t load. Try refreshing the page.");
    } finally {
      if (revision === itemsLoadRevision.current) {
        setLoadedScope(itemsScope);
        setItemsLoading(false);
      }
    }
  }, [isVaultUnlocked, userId, vaultKey, vaultOwnerToken, requestedGoal, display, epoch, itemsScope]);

  useEffect(() => {
    void loadItems();
    return () => { itemsLoadRevision.current += 1; };
  }, [loadItems]);

  useEffect(() => {
    if (confirmed && !isSaving && isVaultSessionEpochCurrent(epoch)) {
      display?.publish({ goals: loadedGoals, tasks });
    }
  }, [confirmed, display, epoch, isSaving, loadedGoals, tasks]);

  const activeGoal = writeReady ? (scopeGoal?.id === requestedGoal ? scopeGoal : null) : coldPodState.goals.find(goal => goal.id === requestedGoal && goal.status !== "deleted") ?? null;
  const goalByTaskId = useMemo(() => {
    const map = new Map<string, { id: string; title: string }>();
    const sourceGoals = writeReady ? loadedGoals : coldPodState.goals;
    for (const goal of sourceGoals) {
      if (goal.status === "deleted") continue;
      for (const taskId of goal.taskIds) {
        if (!map.has(taskId)) map.set(taskId, { id: goal.id, title: goal.title });
      }
    }
    return map;
  }, [writeReady, loadedGoals, coldPodState.goals]);
  const scopedIds = useMemo(() => new Set(activeGoal?.taskIds ?? []), [activeGoal]);
  const scopeMatches = useCallback((task: TodoItem) => !goalScoped || scopedIds.has(task.id), [goalScoped, scopedIds]);
  const searchMatches = useCallback((task: TodoItem) => task.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()), [query]);
  const effectiveTasks = useMemo(() => (writeReady ? tasks : coldProjectedActive ? coldPodState.tasks : []).filter(scopeMatches),
    [writeReady, tasks, coldProjectedActive, coldPodState.tasks, scopeMatches]);
  const displayPending = useMemo(() => {
    // The live projection stays off until the owner’s source choices are known.
    // Only saved manual rows can be shown unscoped without rechecking providers.
    const rows = !writeReady
      ? coldProjectedActive ? openTodoItems(coldPodState.tasks).sort(taskSort) : []
      : goalScoped ? openTodoItems(tasks).sort(taskSort)
        : choicesLoaded ? pending
          : savedRows ?? openTodoItems(tasks).filter(task => task.type === "manual").sort(taskSort);
    return rows.filter(scopeMatches).filter(searchMatches);
  }, [writeReady, choicesLoaded, pending, savedRows, tasks, goalScoped, coldProjectedActive, coldPodState.tasks, scopeMatches, searchMatches]);
  const completed = useMemo(() => completedTodoItems(effectiveTasks).filter(searchMatches), [effectiveTasks, searchMatches]);
  const today = localDateKey(new Date());
  const doneToday = completed.filter((task) => task.date === today).length;
  const totalToday =
    doneToday + displayPending.filter((task) => task.date === today).length;

  const requireSaved = <T extends { success: boolean; message?: string }>(
    result: T,
  ): T => {
    if (!result.success) throw new Error(result.message || "Saving failed");
    return result;
  };

  // Claim synchronously so retained callbacks cannot dispatch twice before
  // React commits the disabled controls. Other tasks keep their own tokens.
  const beginTaskWrite = (id: string) => {
    if (!isCurrent() || taskWrites.current.has(id)) return null;
    const token = Symbol(id);
    taskWrites.current.set(id, token);
    setSavingTaskIds(new Set(taskWrites.current.keys()));
    return token;
  };
  const currentTaskWrite = (id: string, token: symbol) =>
    isCurrent() && taskWrites.current.get(id) === token;
  const finishTaskWrite = (id: string, token: symbol) => {
    if (taskWrites.current.get(id) !== token) return;
    taskWrites.current.delete(id);
    if (isCurrent()) setSavingTaskIds(new Set(taskWrites.current.keys()));
  };

  const saveTask = async (input: EditableTodoFields) => {
    if (!isCurrent() || !confirmed || !userId || !vaultKey || !vaultOwnerToken || createPending.current) return false;
    const invalid = todoDueDateError(input.date, input.time);
    if (invalid) { morphyToast.error(invalid); return false; }
    createPending.current = true;
    setCreatingTask(true);

    const operation = createTodo(
      { ...input, type: "manual" },
      { userId, vaultKey, vaultOwnerToken },
    ).then(({ task, result }) => ({ task, result: requireSaved(result) }));
    void morphyToast.promise(operation, {
      loading: "Saving item…",
      success: "Item saved.",
      error: "Item couldn’t be saved. Try again.",
    });
    try {
      const { task } = await operation;
      if (!isCurrent()) return false;
      setTasks((currentTasks) => [task, ...currentTasks]);
      setEditorOpen(false); resetTaskDraft();
      return true;
    } catch {
      // The shared promise toast owns the failure state.
      return false;
    } finally {
      createPending.current = false;
      if (isCurrent()) setCreatingTask(false);
    }
  };

  const saveGoalStep = async (title: string) => {
    const trimmed = title.trim();
    if (!trimmed || !activeGoal || !isCurrent() || !confirmed || !userId || !vaultKey || !vaultOwnerToken || createPending.current) return false;
    createPending.current = true;
    setCreatingTask(true);
    const operation = GoalsPkmService.savePlan({
      userId,
      vaultKey,
      vaultOwnerToken,
      confirmedByUser: true,
      isCurrent,
      goalId: activeGoal.id,
      expectedRevision: activeGoal.revision,
      plan: { ...activeGoal, taskIds: activeGoal.taskIds, steps: [trimmed] },
    }).then(requireSaved);
    void morphyToast.promise(operation, {
      loading: "Adding step…",
      success: "Step added.",
      error: "Step couldn’t be added. Try again.",
    });
    try {
      await operation;
      if (!isCurrent()) return false;
      await loadItems();
      return true;
    } catch {
      return false;
    } finally {
      createPending.current = false;
      if (isCurrent()) setCreatingTask(false);
    }
  };

  const submitQuickAdd = async () => {
    const trimmed = quickTitle.trim();
    if (!trimmed || creatingTask) return;
    const saved = goalScoped
      ? await saveGoalStep(trimmed)
      : await saveTask({ title: trimmed, date: null, time: null, notes: null });
    if (saved && isCurrent()) setQuickTitle("");
  };

  const toggleTask = async (task: TodoItem, complete: boolean) => {
    if (!isCurrent() || !confirmed || !userId || !vaultKey || !vaultOwnerToken) return;
    const token = beginTaskWrite(task.id);
    if (!token) return;
    const nextStatus: "pending" | "done" = complete ? "done" : "pending";
    const optimistic: TodoItem = {
      ...task,
      revision: (task.revision ?? 0) + 1,
      status: nextStatus,
      completedAt: complete ? new Date().toISOString() : null,
      deletedAt: null,
      updatedAt: new Date().toISOString(),
    };
    setTasks((current) =>
      current.some((item) => item.id === task.id)
        ? current.map((item) => (item.id === task.id ? optimistic : item))
        : [optimistic, ...current],
    );
    const operation = TodoListPkmService.setStatus({
      userId,
      vaultKey,
      vaultOwnerToken,
      task,
      status: nextStatus,
    }).then(requireSaved);
    void morphyToast.promise(operation, {
      loading: complete ? "Completing item…" : "Restoring item…",
      success: complete ? "Item completed." : "Item restored.",
      error: "Item couldn’t be updated. Try again.",
    });
    try {
      await operation;
    } catch {
      if (!currentTaskWrite(task.id, token)) return;
      setTasks((current) =>
        current.map((item) => (item === optimistic ? task : item)),
      );
    } finally {
      finishTaskWrite(task.id, token);
    }
  };

  const renameTask = async (task: TodoItem, title: string) => {
    if (!isCurrent() || !confirmed || !userId || !vaultKey || !vaultOwnerToken || !title.trim()) return false;
    const token = beginTaskWrite(task.id);
    if (!token) return false;
    const operation = TodoListPkmService.update({ userId, vaultKey, vaultOwnerToken, taskId: task.id, update: { title: title.trim() }, expectedRevision: task.revision,
      isCurrent }).then(requireSaved);
    void morphyToast.promise(operation, { loading: "Renaming task...", success: "Task renamed.", error: "Task could not be renamed. Try again." });
    try {
      await operation;
      if (!currentTaskWrite(task.id, token)) return false;
      setTasks(current => current.map(value => value.id === task.id ? { ...value, title: title.trim(), revision: (task.revision ?? 0) + 1 } : value));
      return true;
    } catch { return false; }
    finally { finishTaskWrite(task.id, token); }
  };

  const deleteTask = async (task: TodoItem) => {
    if (!isCurrent() || !confirmed || !userId || !vaultKey || !vaultOwnerToken) return;
    const token = beginTaskWrite(task.id);
    if (!token) return;
    const tombstone: TodoItem = {
      ...task,
      status: "deleted",
      deletedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    setTasks((current) =>
      current.some((item) => item.id === task.id)
        ? current.map((item) => (item.id === task.id ? tombstone : item))
        : [tombstone, ...current],
    );
    const operation = TodoListPkmService.remove({
      userId,
      vaultKey,
      vaultOwnerToken,
      task,
    }).then(requireSaved);
    void morphyToast.promise(operation, {
      loading: "Deleting item…",
      success: "Item deleted.",
      error: "Item couldn’t be deleted. Try again.",
      variant: "destructive",
    });
    try {
      await operation;
    } catch {
      if (!currentTaskWrite(task.id, token)) return;
      setTasks((current) =>
        current.map((item) => (item === tombstone ? task : item)),
      );
    } finally {
      finishTaskWrite(task.id, token);
    }
  };

  const openCreate = () => {
    if (!isCurrent() || createPending.current || editorIdRef.current) return;
    resetTaskDraft(); setEditorOpen(true);
  };

  const requestDelete = (task: TodoItem, trigger?: HTMLButtonElement) => {
    deleteTriggerRef.current =
      trigger ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    setDeleteRequest(task);
  };

  const currentDetail = detail && (!goalScoped || scopedIds.has(detail.id))
    ? (effectiveTasks.find(task => task.id === detail.id) ?? (!goalScoped ? pending.find(task => task.id === detail.id) ?? detail : null)) : null;


  const headerInner = (
    <>
      <PageHeader
        eyebrow={new Intl.DateTimeFormat(undefined, {
          weekday: "long",
          month: "long",
          day: "numeric",
        }).format(new Date())}
        title={goalScoped ? activeGoal?.title ?? "Goal tasks" : "Your tasks"}
        titleRole="agent"
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {schedulesEnabled && !inlineSchedules ? <ScheduledTasksPanelBody model={schedules} selectedId={selectedSchedule} inTasks /> : null}
            {!goalScoped && writeReady && userId && vaultKey && vaultOwnerToken ? <TodoTaskSources open={sourcesOpen} onOpenChange={setSourcesOpen} persistence={{ userId, vaultKey, vaultOwnerToken }} selected={selected} coverage={liveTasks.coverage} loading={liveTasks.sourceLoading} disabled={!itemsLoaded || itemsLoadError || isSaving}
              isCurrent={isCurrent} onChange={setSelected} /> : null}
            {!goalScoped && writeReady && agentLoadError ? (
              <Button
                variant="none"
                effect="fade"
                size="compact"
                aria-label="Retry agent tasks"
                disabled={agentLoading}
                onClick={() =>
                  void Promise.all([agentFeed.retry(), retryKyc()]).catch(
                    () => {
                      morphyToast.error(
                        "Agent tasks couldn’t refresh. Try again.",
                      );
                    },
                  )
                }
              >
                Retry
              </Button>
            ) : null}
            {goalScoped ? <Button asChild variant="none" disabled={!activeGoal || !confirmed}>
              <Link href={activeGoal ? goalHref(activeGoal.id) : ROUTES.ONE_GOALS}>Open goal</Link>
            </Button> : <AddItemButton
              buttonRef={addItemRef}
              disabled={!confirmed}
              onClick={openCreate}
            />}
          </div>
        }
      />
      {!goalScoped && writeReady && agentLoadError ? (
        <HelperText as="p" role="alert">
          Some agent tasks couldn’t refresh. Your other items are still here.
        </HelperText>
      ) : null}
      {writeReady && itemsLoadError ? (
        <div className="flex items-center gap-2" role="alert">
          <HelperText as="p">Your saved items couldn’t load.</HelperText>
          <Button variant="none" effect="fade" size="compact" onClick={() => void loadItems()}>Retry</Button>
        </div>
      ) : null}
      {!goalScoped && writeReady && calendarReadError ? (
        <div className="flex items-center gap-2" role="alert">
          <HelperText as="p">Some Calendar tasks couldn’t load.</HelperText>
          <Button variant="none" effect="fade" size="compact" onClick={() => { calendar.refresh(); upcoming.refresh(); }}>Retry</Button>
        </div>
      ) : null}
      {!goalScoped && writeReady && (emailReadError || (liveTasks.sourceError && !agentLoadError && !calendarReadError)) ? (
        <div className="flex items-center gap-2" role="alert">
          <HelperText as="p">{emailReadError ? "Email tasks couldn’t load." : "Some tasks couldn’t load."}</HelperText>
          <Button variant="none" effect="fade" size="compact" onClick={() => { void liveTasks.refreshSources(); }}>Retry</Button>
        </div>
      ) : null}
      {!goalScoped && writeReady && upcoming.incomplete ? (
        <HelperText as="p" role="status">Some Calendar events aren’t shown. <Link href="/one/calendar">Open Calendar</Link></HelperText>
      ) : null}
      {coldProjectedActive ? (
        <div className="mt-3" role="status">
          <GoalUnlockAction
            message="Synced from your private agent. Unlock your vault to add or edit items."
            description="Unlock to add or edit your tasks."
          />
        </div>
      ) : null}
      {writeReady && !waitingForFirstCopy && totalToday > 0 ? (
        <CaptionText as="p" aria-live="polite" data-profile-role="description" className="mt-3 tabular-nums !text-[color:var(--app-secondary-label)]">
          {doneToday} of {totalToday} done today
        </CaptionText>
      ) : null}
    </>
  );

  const fallback = embedded ? (
    <div
      data-todo-list-page="true"
      data-todo-embedded="true"
      className="space-y-4 bg-transparent"
    >
      <div className="space-y-3">{headerInner}</div>
      <div className="space-y-6 pb-6">
        {confirmed && (!goalScoped || activeGoal?.status === "active") ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submitQuickAdd();
            }}
          >
            <Input
              aria-label={goalScoped ? "Add a step" : "Add a task"}
              placeholder={goalScoped ? "Add a step" : "Add a task"}
              maxLength={240}
              value={quickTitle}
              disabled={creatingTask}
              onChange={(event) => setQuickTitle(event.target.value)}
            />
            <Button
              type="submit"
              size="compact"
              disabled={creatingTask || !quickTitle.trim()}
              loading={creatingTask}
            >
              Add
            </Button>
          </form>
        ) : null}
        {(writeReady || coldProjectedActive) ? <Input aria-label="Search tasks" placeholder="Search tasks" value={query} onChange={event => setQuery(event.target.value)} /> : null}
        {goalScoped && (writeReady || coldProjectedActive) && (writeReady ? itemsLoaded : coldProjectedActive) && !itemsLoading && !itemsLoadError && !activeGoal ? <SurfaceCard className="space-y-2 p-4">
          <HelperText>This goal is no longer available.</HelperText>
          <Button asChild variant="none"><Link href={ROUTES.ONE_GOALS}>All goals</Link></Button>
        </SurfaceCard> : null}
        {inlineSchedules ? <ScheduledTasksPanelBody model={schedules} selectedId={selectedSchedule} inTasks inline onOpen={openScheduleDetail} /> : null}
        {!writeReady && !coldProjectedActive ? (
          <SurfaceCard className="p-4">
            <GoalUnlockAction
              message="Unlock your vault to see your list."
              description="Unlock to see and edit your tasks."
            />
          </SurfaceCard>
        ) : waitingForFirstCopy ? (
          <div role="status" className="flex items-center gap-2 px-1">
            <RefreshCw
              className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none"
              aria-hidden="true"
            />
            <HelperText data-profile-role="description">Loading your list…</HelperText>
          </div>
        ) : displayPending.length > 0 ? (
          <TodoRows
            workspaceGroups
            tasks={displayPending}
            goalByTaskId={goalScoped ? undefined : goalByTaskId}
            savingTaskIds={savingTaskIds}
            readOnly={!confirmed}
            onToggle={toggleTask}
            onDelete={requestDelete}
            onOpen={confirmed ? setDetail : undefined}
          />
        ) : itemsLoadError || (!goalScoped && (agentLoadError || calendarReadError || emailReadError || emailReadLoading || liveTasks.sourceError)) || (goalScoped && !activeGoal) || (inlineSchedules && hasScheduledRuns) ? null : (
          <div data-todo-empty-state="true" className="flex max-w-sm items-start gap-3 px-1 py-4 text-left">
            <ProfilePaneTaskAddIcon size={26} className="mt-0.5 shrink-0" />
            <div className="min-w-0">
              <MediumRowLabel as="h2" data-profile-role="name">
                {query.trim() ? "No tasks match your search" : goalScoped ? "No steps to show" : effectiveTasks.every(task => task.status === "deleted") ? "No tasks yet" : "No pending tasks"}
              </MediumRowLabel>
              <p data-one-type-role="body" className="mt-1 text-one-body text-muted-foreground">
                {query.trim()
                  ? "Try a different keyword or adjust your search."
                  : writeReady && liveTasks.sourceLoading
                  ? "Checking your tasks…"
                  : effectiveTasks.every(task => task.status === "deleted")
                  ? writeReady
                    ? "Add an item to get started."
                    : "Unlock your vault to add an item."
                  : "New tasks will appear here."}
              </p>
            </div>
          </div>
        )}
        {!goalScoped && writeReady &&
        agentFeed.actionables.some((item) => item.id === "consent:overflow") ? (
          <Button asChild variant="none" effect="fade" size="compact">
            <Link
              href={
                agentFeed.actionables.find(
                  (item) => item.id === "consent:overflow",
                )!.href || "/one/feed"
              }
            >
              View all pending requests
            </Link>
          </Button>
        ) : null}

        {(writeReady || coldProjectedActive) && !waitingForFirstCopy && completed.length > 0 ? (
          <section aria-labelledby="completed-heading">
            <button
              type="button"
              onClick={() => setCompletedOpen((open) => !open)}
              aria-expanded={completedOpen}
              aria-controls="todo-completed-items"
              className="flex min-h-11 w-full items-center justify-between px-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
            >
              <span>
                <span
                  id="completed-heading"
                  data-profile-role="group-label"
                  className="text-muted-foreground"
                >
                  Done
                </span>
                <span data-profile-role="group-label" className="ml-2 text-muted-foreground">
                  {completed.length}
                </span>
              </span>
              <ChevronDown
                className={cn(
                  "size-4 text-muted-foreground transition-transform motion-reduce:transition-none",
                  completedOpen && "rotate-180",
                )}
                aria-hidden="true"
              />
            </button>
            <div
              id="todo-completed-items"
              className="mt-2"
              hidden={!completedOpen}
            >
              {completedOpen ? (
                <TodoRows
                  workspaceGroups
                  hideGroupHeaders
                  tasks={completed}
                  goalByTaskId={goalScoped ? undefined : goalByTaskId}
                  savingTaskIds={savingTaskIds}
                  readOnly={!confirmed}
                  onToggle={toggleTask}
                  onDelete={requestDelete}
                  onOpen={confirmed ? setDetail : undefined}
                />
              ) : null}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  ) : null;

  const standaloneFallback = !embedded ? (
    <AppPageShell
      as="main"
      data-one-type-scale="16-14-12"
      data-profile-type-scale="page"
      data-todo-list-page="true"
      width="agent"
      headerContentSpacing="compact"
      fitContent
      className="bg-transparent"
      nativeTest={{
        routeId: ROUTES.ONE_TASKS,
        marker: "native-route-one-tasks",
        authState: user ? "authenticated" : "anonymous",
        dataState: waitingForFirstCopy
          ? "loading"
          : writeReady || coldProjectedActive || (schedulesEnabled && hasScheduledRuns)
            ? displayPending.length > 0 ||
              completed.length > 0 ||
              hasScheduledRuns
              ? "loaded"
              : "empty-valid"
            : "unavailable-valid",
      }}
    >
      <AppPageHeaderRegion>{headerInner}</AppPageHeaderRegion>
      <AppPageContentRegion className="space-y-6 pb-6">
        {confirmed && (!goalScoped || activeGoal?.status === "active") ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submitQuickAdd();
            }}
          >
            <Input
              aria-label={goalScoped ? "Add a step" : "Add a task"}
              placeholder={goalScoped ? "Add a step" : "Add a task"}
              maxLength={240}
              value={quickTitle}
              disabled={creatingTask}
              onChange={(event) => setQuickTitle(event.target.value)}
            />
            <Button
              type="submit"
              size="compact"
              disabled={creatingTask || !quickTitle.trim()}
              loading={creatingTask}
            >
              Add
            </Button>
          </form>
        ) : null}
        {(writeReady || coldProjectedActive) ? <Input aria-label="Search tasks" placeholder="Search tasks" value={query} onChange={event => setQuery(event.target.value)} /> : null}
        {goalScoped && (writeReady || coldProjectedActive) && (writeReady ? itemsLoaded : coldProjectedActive) && !itemsLoading && !itemsLoadError && !activeGoal ? <SurfaceCard className="space-y-2 p-4">
          <HelperText>This goal is no longer available.</HelperText>
          <Button asChild variant="none"><Link href={ROUTES.ONE_GOALS}>All goals</Link></Button>
        </SurfaceCard> : null}
        {inlineSchedules ? <ScheduledTasksPanelBody model={schedules} selectedId={selectedSchedule} inTasks inline onOpen={openScheduleDetail} /> : null}
        {!writeReady && !coldProjectedActive ? (
          <SurfaceCard className="p-4">
            <GoalUnlockAction
              message="Unlock your vault to see your list."
              description="Unlock to see and edit your tasks."
            />
          </SurfaceCard>
        ) : waitingForFirstCopy ? (
          <div role="status" className="flex items-center gap-2 px-1">
            <RefreshCw
              className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none"
              aria-hidden="true"
            />
            <HelperText data-profile-role="description">Loading your list…</HelperText>
          </div>
        ) : displayPending.length > 0 ? (
          <TodoRows
            workspaceGroups
            tasks={displayPending}
            savingTaskIds={savingTaskIds}
            readOnly={!confirmed}
            onToggle={toggleTask}
            onDelete={requestDelete}
            onOpen={confirmed ? setDetail : undefined}
          />
        ) : itemsLoadError || (!goalScoped && (agentLoadError || calendarReadError || emailReadError || emailReadLoading || liveTasks.sourceError)) || (goalScoped && !activeGoal) || (inlineSchedules && hasScheduledRuns) ? null : (
          <div data-todo-empty-state="true" className="flex max-w-sm items-start gap-3 px-1 py-4 text-left">
            <ProfilePaneTaskAddIcon size={26} className="mt-0.5 shrink-0" />
            <div className="min-w-0">
              <MediumRowLabel as="h2" data-profile-role="name">
                {query.trim() ? "No tasks match your search" : goalScoped ? "No steps to show" : effectiveTasks.every(task => task.status === "deleted") ? "No tasks yet" : "No pending tasks"}
              </MediumRowLabel>
              <p data-one-type-role="body" className="mt-1 text-one-body text-muted-foreground">
                {query.trim()
                  ? "Try a different keyword or adjust your search."
                  : writeReady && liveTasks.sourceLoading
                  ? "Checking your tasks…"
                  : effectiveTasks.every(task => task.status === "deleted")
                  ? writeReady
                    ? "Add an item to get started."
                    : "Unlock your vault to add an item."
                  : "New tasks will appear here."}
              </p>
            </div>
          </div>
        )}
        {!goalScoped && writeReady &&
        agentFeed.actionables.some((item) => item.id === "consent:overflow") ? (
          <Button asChild variant="none" effect="fade" size="compact">
            <Link
              href={
                agentFeed.actionables.find(
                  (item) => item.id === "consent:overflow",
                )!.href || "/one/feed"
              }
            >
              View all pending requests
            </Link>
          </Button>
        ) : null}

        {(writeReady || coldProjectedActive) && !waitingForFirstCopy && completed.length > 0 ? (
          <section aria-labelledby="completed-heading">
            <button
              type="button"
              onClick={() => setCompletedOpen((open) => !open)}
              aria-expanded={completedOpen}
              aria-controls="todo-completed-items"
              className="group/done flex min-h-11 w-full items-center gap-2 rounded-lg px-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <MediumRowLabel id="completed-heading" data-profile-role="name" className="text-muted-foreground">
                Done
              </MediumRowLabel>
              <CaptionText className="tabular-nums text-muted-foreground">
                {completed.length}
              </CaptionText>
              <ChevronDown
                className={cn(
                  "ml-auto size-4 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                  completedOpen ? "rotate-180" : "",
                )}
                aria-hidden="true"
              />
            </button>
            <div
              id="todo-completed-items"
              hidden={!completedOpen}
              className="mt-2"
            >
              {completedOpen ? (
                <TodoRows
                  workspaceGroups
                  hideGroupHeaders
                  tasks={completed}
                  savingTaskIds={savingTaskIds}
                  readOnly={!confirmed}
                  onToggle={toggleTask}
                  onDelete={requestDelete}
                  onOpen={confirmed ? setDetail : undefined}
                />
              ) : null}
            </div>
          </section>
        ) : null}
      </AppPageContentRegion>
    </AppPageShell>
  ) : null;

  const overlays = (
    <>
      {writeReady ? (
        <TodoAddItemSheet
          open={editorOpen}
          saving={creatingTask}
          draft={taskDraft}
          onDraftChange={changeTaskDraft}
          onOpenChange={(open) => { if (open) openCreate(); else closeTaskEditor(); }}
          onSave={saveTask}
        />
      ) : null}
      {writeReady ? (
        <AlertDialog
          open={deleteRequest !== null}
          onOpenChange={(open) => {
            if (!open) setDeleteRequest(null);
          }}
        >
          <AlertDialogContent
            data-one-type-scale="16-14-12"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const trigger = deleteTriggerRef.current;
              if (trigger?.isConnected && !trigger.hasAttribute("disabled")) {
                trigger.focus();
              } else {
                addItemRef.current?.focus();
              }
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>Delete item?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes “{deleteRequest?.title}” from your to-do list.
                Calendar events and emails stay in place.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  if (deleteRequest) void deleteTask(deleteRequest);
                }}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  );

  const webChild = scheduleDetailOpen ? (
    <TodoScheduledRunDetail key={`${scheduleDetailId}:${linkedOccurrenceId ?? ""}`} task={currentSchedule} occurrenceId={linkedOccurrenceId} model={schedules} vaultOwnerToken={vaultOwnerToken} onBack={closeScheduleDetail} />
  ) : writeReady && currentDetail && currentDetail.status !== "deleted" ? (
    <TodoTaskDetail task={currentDetail} busy={isSaving} onRename={renameTask} onBack={() => setDetail(null)} onToggle={(task, complete) => {
      void toggleTask(task, complete);
      if (complete) setDetail(null);
    }} onRemove={task => { void deleteTask(task).then(() => setDetail(null)); }} />
  ) : null;
  const content = webChild ? (
    embedded ? (
      <div className="space-y-4">{webChild}</div>
    ) : (
      <AppPageShell as="main" data-one-type-scale="16-14-12" width="agent" fitContent><AppPageContentRegion>{webChild}</AppPageContentRegion></AppPageShell>
    )
  ) : (
    <>
      {embedded ? fallback : standaloneFallback}
      {overlays}
    </>
  );
  return <NativeTodoWorkspace model={{
    owner: userId, current: isCurrent, ready: (writeReady || coldProjectedActive) && (!goalScoped || !!activeGoal), canAdd: !goalScoped && confirmed,
    editorId, editorCurrent: id => isCurrent() && editorIdRef.current === id,
    draft: taskDraft, readDraft: () => taskDraftRef.current, inputRevision: () => taskDraftRevision.current, changeDraft: changeTaskDraft,
    openEditor: openCreate, closeEditor: closeTaskEditor, openDetail: setDetail,
    loading: writeReady ? (waitingForFirstCopy || (!previous && (agentLoading || calendarReadLoading || emailReadLoading || liveTasks.sourceLoading) && displayPending.length === 0)) : false,
    title: goalScoped ? activeGoal?.title ?? "Goal tasks" : "Your tasks",
    search: { query, change: setQuery },
    pending: displayPending, completed, busy: creatingTask || (writeReady && !confirmed), savingTaskIds, doneToday, totalToday,
    webChildOpen: !!webChild || sourcesOpen || (schedulesEnabled && schedules.open),
    openSchedules: schedulesEnabled ? () => schedules.changeOpen(true) : undefined,
    calendarIncomplete: !goalScoped && upcoming.incomplete,
    openGoal: goalScoped && activeGoal ? () => router.push(goalHref(activeGoal.id)) : undefined,
    openSources: goalScoped ? undefined : () => setSourcesOpen(true), sourcesEnabled: !goalScoped && itemsLoaded && !itemsLoadError && !isSaving,
    errors: [
      ...(itemsLoadError ? [{ label: "Your saved items couldn’t load.", retry: () => { void loadItems(); } }] : []),
      ...(!goalScoped && agentLoadError ? [{ label: "Some agent tasks couldn’t refresh. Your other items are still here.", retry: () => { void Promise.all([agentFeed.retry(), retryKyc()]).catch(() => morphyToast.error("Agent tasks couldn’t refresh. Try again.")); } }] : []),
      ...(!goalScoped && calendarReadError ? [{ label: "Some Calendar tasks couldn’t load.", retry: () => { calendar.refresh(); upcoming.refresh(); } }] : []),
      ...(!goalScoped && (emailReadError || liveTasks.sourceError) ? [{ label: emailReadError ? "Email tasks couldn’t load." : "Some tasks couldn’t load.", retry: () => { void liveTasks.refreshSources(); } }] : []),
    ],
    overflowHref: !goalScoped && agentFeed.actionables.some(item => item.id === "consent:overflow") ? agentFeed.actionables.find(item => item.id === "consent:overflow")?.href || "/one/feed" : null,
    save: saveTask, toggle: toggleTask, remove: deleteTask,
  }} fallback={content} />;
}
