"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { User } from "firebase/auth";
import { ClipboardList, Plus } from "@/components/icons";
import { TodoListPkmService, createTodo, type TodoItem } from "@/lib/services/todo-list-pkm-service";
import { TodoAddItemSheet, type EditableTodoFields } from "@/components/todos/todo-add-item-sheet";
import { groupByDate } from "@/components/todos/todo-list-presentation";
import { planningDisplay } from "@/lib/goals/planning-display";
import { CacheService } from "@/lib/services/cache-service";
import { openTodoItems } from "@/lib/services/todo-list-pkm-service";
import { useTodoLiveTasks } from "@/lib/todos/use-todo-live-tasks";
import { taskCapabilitySchema, type TaskCapability } from "@/lib/todos/task-suggestion-model";
import { TodoTaskSources } from "@/components/todos/todo-task-sources";
import { TodoTaskDetail } from "@/components/todos/todo-task-detail";
import { snapshotVaultSessionEpoch, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import styles from "./one-agent-profile-sheet.module.css";
import workspace from "@/components/todos/todo-workspace.module.css";
import { TodoCompactRow } from "@/components/todos/todo-compact-row";

const subscribeCache = (notify: () => void) => CacheService.getInstance().subscribe(notify);

export function OneTodoPreview({
  user,
  ownerId,
  vaultKey,
  vaultOwnerToken,
  isVaultUnlocked,
  active = true,
  onDetailBackChange,
  onDetailModeChange,
}: {
  user: User;
  /** Validated application owner (useAuth().userId); `user` supplies only the Firebase ID token. */
  ownerId: string;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  isVaultUnlocked: boolean;
  /** False behind another tab: the last list stays drawn and nothing is read. */
  active?: boolean;
  onDetailBackChange?: (handler: (() => boolean) | null) => void;
  onDetailModeChange?: (open: boolean) => void;
}) {
  const ready = Boolean(ownerId && isVaultUnlocked && vaultKey && vaultOwnerToken);
  const epoch = snapshotVaultSessionEpoch();
  const identity = useMemo(() => Symbol(`todo-${Boolean(ownerId)}-${Boolean(vaultKey)}-${Boolean(vaultOwnerToken)}-${ready}-${epoch}`), [ownerId, vaultKey, vaultOwnerToken, ready, epoch]);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const requestRef = useRef(0);
  const [selected, setSelected] = useState<readonly TaskCapability[]>([]);
  const [choicesOwner, setChoicesOwner] = useState<symbol | null>(null);
  const [detail, setDetail] = useState<{ identity: symbol; task: TodoItem } | null>(null);
  const [snapshot, setSnapshot] = useState({ identity, tasks: [] as TodoItem[], loading: true, error: false, mutationError: false, savingTaskId: null as string | null });
  // A token renewal must not erase a draft. A different owner, authentication
  // session or vault unlock must discard the pane, even during its exit.
  const authGeneration = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const unlockGeneration = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  const editorIdentity = useMemo(
    () => ready && ownerId && vaultKey ? Symbol(`todo-editor-${authGeneration}-${unlockGeneration}`) : null,
    [ready, ownerId, vaultKey, authGeneration, unlockGeneration],
  );
  const [editor, setEditor] = useState<{ identity: symbol; open: boolean } | null>(null);
  const editorCurrent = ready && editor?.identity === editorIdentity;
  const editorOpen = editorCurrent && editor.open;
  const setEditorOpen = useCallback((open: boolean) => {
    if (editorIdentity) setEditor({ identity: editorIdentity, open });
  }, [editorIdentity]);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const current = ready && snapshot.identity === identity;
  const tasks = useMemo(() => current ? snapshot.tasks : [], [current, snapshot.tasks]);
  const loading = ready && (!current || snapshot.loading);
  const loaded = current && choicesOwner === identity;
  // The last list, also when it comes back from the sealed store after this opened. It is only shown, never edited.
  const display = useMemo(() => planningDisplay(ownerId, "tasks"), [ownerId]);
  const saved = useSyncExternalStore(subscribeCache, () => ready ? display.peek() : null, () => null);
  const error = current && snapshot.error;
  const mutationError = current && snapshot.mutationError;
  const savingTaskId = current ? snapshot.savingTaskId : null;

  const loadTasks = useCallback(async () => {
    if (!ready || !vaultKey || !vaultOwnerToken || identityRef.current !== identity || snapshotVaultSessionEpoch() !== epoch) return;
    const request = ++requestRef.current;
    const isCurrent = () => identityRef.current === identity && requestRef.current === request && snapshotVaultSessionEpoch() === epoch;
    setSnapshot(previous => ({ identity, tasks: previous.identity === identity ? previous.tasks : [], loading: true, error: false, mutationError: false, savingTaskId: null }));
    try {
      const state = await TodoListPkmService.load({ userId: ownerId, vaultKey, vaultOwnerToken });
      if (isCurrent()) {
        setSelected(state.selectedCapabilities ?? taskCapabilitySchema.options);
        setChoicesOwner(identity);
        setSnapshot({ identity, tasks: state.tasks, loading: false, error: false, mutationError: false, savingTaskId: null });
      }
    } catch {
      if (isCurrent()) setSnapshot(previous => ({ ...previous, loading: false, error: true }));
    }
  }, [ready, ownerId, vaultKey, vaultOwnerToken, identity, epoch]);

  useEffect(() => {
    if (!active) return;
    void loadTasks();
    return () => { requestRef.current += 1; };
  }, [active, loadTasks]);

  const idTokenProvider = useCallback(
    () => user.getIdToken(),
    [user],
  );
  const live = useTodoLiveTasks({ userId: ownerId, vaultOwnerToken, idTokenProvider, enabled: active && ready && loaded, tasks, selectedCapabilities: selected });
  const savedRows = ready ? live.savedRows ?? (saved ? openTodoItems(saved.tasks).filter(task => task.type === "manual") : null) : null;
  const currentTasks = useMemo(() => loaded ? live.pending : savedRows ?? [], [loaded, live.pending, savedRows]);
  // The live sources stop with the tab, so what they last gave stays until they run again.
  const lastShown = useRef<{ identity: symbol; tasks: TodoItem[] } | null>(null);
  useEffect(() => {
    if (active && loaded) lastShown.current = { identity, tasks: currentTasks };
  }, [active, currentTasks, identity, loaded]);
  const openTasks = !active && loaded && lastShown.current?.identity === identity ? lastShown.current.tasks : currentTasks;
  const completedTasks = (loaded ? tasks : saved?.tasks ?? []).filter(task => task.status === "done");
  useEffect(() => {
    if (loaded && !snapshot.loading && !snapshot.error && !snapshot.savingTaskId) {
      display.publish({ goals: display.peek()?.goals ?? [], tasks: snapshot.tasks });
    }
  }, [display, loaded, snapshot]);
  const sourceLoading = live.agentLoading || live.calendarReadLoading || live.sourceLoading;
  const sourceError = Boolean(live.agentLoadError || live.calendarReadError || live.emailReadError || live.sourceError);
  const retry = () => {
    void loadTasks();
    live.calendar.refresh();
    live.upcoming.refresh();
    void live.refreshSources();
    void Promise.all([live.agentFeed.retry(), live.retryKyc()]).catch(() => undefined);
  };
  const groups = useMemo(() => groupByDate(openTasks), [openTasks]);
  const anytimeGroup = useMemo(
    () => groups.find((g) => g.id === "anytime"),
    [groups],
  );
  const datedGroups = useMemo(
    () => groups.filter((g) => g.id !== "anytime"),
    [groups],
  );

  const persistTask = async (task: TodoItem, status: "done" | "pending" | "deleted") => {
    if (!ready || !vaultKey || !vaultOwnerToken || loading || savingTaskId || identityRef.current !== identity || snapshotVaultSessionEpoch() !== epoch) return false;
    const request = ++requestRef.current;
    const isCurrent = () => identityRef.current === identity && requestRef.current === request && snapshotVaultSessionEpoch() === epoch;
    // Keep automatic-task tombstones so a live source cannot resurrect an item.
    const updated = { ...task, status };
    setSnapshot(previous => ({ ...previous, mutationError: false, savingTaskId: task.id, tasks: status === "deleted" ? previous.tasks : [...previous.tasks.filter(item => item.id !== task.id), updated] }));
    try {
      const params = { userId: ownerId, vaultKey, vaultOwnerToken, task };
      const result = status === "deleted"
        ? await TodoListPkmService.remove(params)
        : await TodoListPkmService.setStatus({ ...params, status });
      if (!result.success) throw new Error("Task could not be saved");
      if (!isCurrent()) return false;
      setSnapshot(previous => ({ ...previous, mutationError: false, savingTaskId: null, tasks: status === "deleted" ? [...previous.tasks.filter(item => item.id !== task.id), updated] : previous.tasks }));
      return true;
    } catch {
      if (isCurrent()) {
        setSnapshot(previous => ({ ...previous, tasks, savingTaskId: null, mutationError: true }));
      }
      return false;
    }
  };
  const toggleTask = (task: TodoItem, complete: boolean) => persistTask(task, complete ? "done" : "pending");
  const saveManualTask = async (input: EditableTodoFields) => {
    if (!ready || !vaultKey || !vaultOwnerToken || loading || savingTaskId || identityRef.current !== identity || snapshotVaultSessionEpoch() !== epoch) return;
    const request = ++requestRef.current;
    const isCurrent = () => identityRef.current === identity && requestRef.current === request && snapshotVaultSessionEpoch() === epoch;
    setSaveError(false);
    setSnapshot(previous => ({ ...previous, savingTaskId: "new-item", error: false }));
    try {
      const { task, result } = await createTodo(
        { ...input, type: "manual" },
        { userId: ownerId, vaultKey, vaultOwnerToken },
      );
      if (!result.success) throw new Error("Task could not be saved");
      if (isCurrent()) {
        setSnapshot(previous => ({ ...previous, tasks: [task, ...previous.tasks], savingTaskId: null }));
        setEditorOpen(false);
      }
    } catch {
      if (isCurrent()) {
        setSnapshot(previous => ({ ...previous, savingTaskId: null }));
        setSaveError(true);
      }
    }
  };

  const currentDetail = detail?.identity === identity && (tasks.find(item => item.id === detail.task.id) ?? live.pending.find(item => item.id === detail.task.id) ?? detail.task);
  const detailVisible = Boolean(currentDetail && current && ready && currentDetail.status !== "deleted");
  useLayoutEffect(() => { onDetailModeChange?.(detailVisible); return () => onDetailModeChange?.(false); }, [detailVisible, onDetailModeChange]);
  if (currentDetail && current && ready && currentDetail.status !== "deleted") return <TodoTaskDetail
    task={currentDetail} busy={loading || Boolean(savingTaskId)} error={mutationError ? "Couldn’t save. Try again." : null} onBack={() => setDetail(null)} onToggle={(task, complete) => {
      void toggleTask(task, complete).then(saved => {
        if (saved && complete) setDetail(null);
      });
    }}
    onDetailBackChange={onDetailBackChange}
    onRemove={task => { void persistTask(task, "deleted").then(saved => { if (saved) setDetail(null); }); }} />;

  return (
    <div className={workspace.workspace} data-profile-type-scale="todo" aria-busy={loading || Boolean(savingTaskId)}>
      <header className={workspace.toolbar} inert={editorOpen || undefined}>
        <h3>Your tasks</h3>
        <div className={workspace.tools}>
          {ready && current && choicesOwner === identity && vaultKey && vaultOwnerToken ? <TodoTaskSources presentation="pane" onOpenChange={setSourcesOpen} onBackChange={onDetailBackChange} persistence={{ userId: ownerId, vaultKey, vaultOwnerToken }} selected={selected} coverage={live.coverage} loading={live.sourceLoading} disabled={loading || Boolean(savingTaskId) || error}
            isCurrent={() => identityRef.current === identity && snapshotVaultSessionEpoch() === epoch} onChange={setSelected} /> : null}
          <button ref={addTrigger} type="button" className={workspace.add} data-todo-add-item="true" aria-label="Add item" disabled={!ready || loading || Boolean(savingTaskId) || sourcesOpen} onClick={() => { setSaveError(false); setEditorOpen(true); }}><Plus aria-hidden /></button>
        </div>
      </header>
      <div className={workspace.list} inert={sourcesOpen || editorOpen || undefined}>

      {mutationError ? <p role="alert" className={styles.notice}>Couldn’t save. Try again.</p> : null}

      {ready && (error || sourceError) ? (
        <div className={styles.notice} role="alert">
          <p>{error ? "Your saved tasks could not refresh." : "Some connected sources could not refresh. Saved tasks are still available."}</p>
          <button type="button" onClick={retry} disabled={loading || Boolean(savingTaskId)}>Try again</button>
        </div>
      ) : null}
      {!ready ? (
        <p role="status" className={styles.notice}>
          Unlock your vault to view your to-do list.
        </p>
      ) : !openTasks.length && !live.savedRows && (loading || sourceLoading) ? (
        <p role="status" className={styles.notice}>
          Loading your to-do list
        </p>
      ) : !openTasks.length ? error || sourceError ? null : (
        <div className={styles.empty}>
          <ClipboardList className="size-7" aria-hidden />
          <p>All clear.</p>
          <span>Tasks will appear here.</span>
        </div>
      ) : (
        <div>
          {[...datedGroups, ...(anytimeGroup ? [anytimeGroup] : [])].map(group => <section key={group.id}>
            <h4 className={workspace.groupLabel}>{group.label}</h4>
            {group.tasks.map(task => <TodoCompactRow key={task.id} task={task} saving={loading || Boolean(savingTaskId)} onToggle={toggleTask} onOpen={task => setDetail({ identity, task })} />)}
          </section>)}
        </div>
      )}
      {completedTasks.length ? <details className={workspace.completed}>
        <summary>Completed ({completedTasks.length})</summary>
        {completedTasks.map(task => <TodoCompactRow key={task.id} task={task} saving={loading || Boolean(savingTaskId)} onToggle={toggleTask} onOpen={task => setDetail({ identity, task })} />)}
      </details> : null}
      </div>
      {editorCurrent ? <TodoAddItemSheet
        presentation="pane"
        onBackChange={onDetailBackChange}
        onCloseAutoFocus={() => addTrigger.current?.focus()}
        open={editorOpen}
        saving={Boolean(savingTaskId)}
        error={saveError ? "Couldn’t save. Try again." : null}
        onOpenChange={setEditorOpen}
        onSave={saveManualTask}
      /> : null}
    </div>
  );
}
