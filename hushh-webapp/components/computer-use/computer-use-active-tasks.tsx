"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { morphyToast } from "@/lib/morphy-ux/morphy";
import {
  ComputerUseClient,
  type DiscoveredBrowserTask,
} from "@/lib/services/computer-use-client";
import { ComputerUseTaskCard } from "./computer-use-task-card";
import { sameComputerUseBinding, type ComputerUseSnapshot } from "@/lib/computer-use/contracts";

/** Rediscover existing tasks on reconnect; supports owner-initiated interactive launch. */
type ActiveTasksProps = {
  ownerId: string;
  refreshKey: number;
  route: string;
  launchSignal?: number;
  getVaultOwnerToken?: () => string | null;
  openReviewSignal?: number;
  onReviewCountChange?: (count: number) => void;
  onActivityReceipt?: (snapshot: ComputerUseSnapshot) => void;
  timeline?: {
    conversationKey: string;
    taskMessageAnchors: Readonly<Record<string, string>>;
    visibleMessageIds: readonly string[];
    onUiTaskStarted?: (taskId: string) => void;
  };
  children?: ReactNode;
};

type BrowserTimelineSlotsValue = Readonly<{
  byMessageId: ReadonlyMap<string, ReactNode>;
  unanchored: ReactNode;
}>;

const BrowserTimelineSlotsContext = createContext<BrowserTimelineSlotsValue | null>(null);
const EMPTY_ANCHOR_MAP: Readonly<Record<string, string>> = {};

export function BrowserTasksTimelineProvider(
  props: Omit<ActiveTasksProps, "timeline" | "children"> & {
    enabled: boolean;
    conversationKey: string;
    taskMessageAnchors: Readonly<Record<string, string>>;
    visibleMessageIds: readonly string[];
    onUiTaskStarted?: (taskId: string) => void;
    children: ReactNode;
  },
) {
  const {
    enabled,
    conversationKey,
    taskMessageAnchors,
    visibleMessageIds,
    onUiTaskStarted,
    children,
    ...rest
  } = props;
  if (!enabled) {
    return <>{children}</>;
  }
  const generation = snapshotValidatedAuthSessionOwner()?.generation;
  return (
    <OwnerBrowserTasks
      key={`${rest.ownerId}:${generation}`}
      {...rest}
      timeline={{
        conversationKey,
        taskMessageAnchors,
        visibleMessageIds,
        onUiTaskStarted,
      }}
    >
      {children}
    </OwnerBrowserTasks>
  );
}

export function BrowserTasksMessageSlot({ messageId }: { messageId: string }) {
  const slots = useContext(BrowserTimelineSlotsContext);
  const node = slots?.byMessageId.get(messageId);
  if (!node) return null;
  return (
    <div className="w-full min-w-0 space-y-3 pt-2" aria-label="Browser tasks">
      {node}
    </div>
  );
}

export function BrowserTasksFallbackSlot() {
  const slots = useContext(BrowserTimelineSlotsContext);
  if (!slots?.unanchored) return null;
  return (
    <div className="w-full min-w-0 space-y-3" aria-label="Browser tasks">
      {slots.unanchored}
    </div>
  );
}

export function ComputerUseActiveTasks(props: Omit<ActiveTasksProps, "timeline" | "children">) {
  const generation = snapshotValidatedAuthSessionOwner()?.generation;
  return <OwnerBrowserTasks key={`${props.ownerId}:${generation}`} {...props} />;
}

function OwnerBrowserTasks({
  ownerId,
  refreshKey,
  route,
  launchSignal = 0,
  getVaultOwnerToken,
  openReviewSignal = 0,
  onReviewCountChange,
  onActivityReceipt,
  timeline,
  children,
}: ActiveTasksProps) {
  const [owner] = useState(snapshotValidatedAuthSessionOwner);
  const client = useMemo(() => new ComputerUseClient(ownerId, getVaultOwnerToken), [ownerId, getVaultOwnerToken]);
  const transport = useMemo(() => client.transport(), [client]);
  const [tasks, setTasks] = useState<{
    owner: string;
    rows: DiscoveredBrowserTask[];
  }>({ owner: ownerId, rows: [] });
  const tasksRef = useRef(tasks);
  useLayoutEffect(() => { tasksRef.current = tasks; }, [tasks]);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [launching, setLaunching] = useState(false);
  const [autoOpenTaskId, setAutoOpenTaskId] = useState<string | null>(null);
  const lastLaunchSignalRef = useRef(launchSignal);
  const [dismissedInterruptedIds, setDismissedInterruptedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [dismissedTerminalIds, setDismissedTerminalIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onUiTaskStartedRef = useRef(timeline?.onUiTaskStarted);
  useLayoutEffect(() => {
    onUiTaskStartedRef.current = timeline?.onUiTaskStarted;
  }, [timeline?.onUiTaskStarted]);
  const [latchedAnchorsState, setLatchedAnchorsState] = useState<{
    key: string;
    map: Readonly<Record<string, string>>;
  }>(() => ({ key: timeline?.conversationKey ?? "", map: {} }));

  const launchBrowser = useCallback(() => {
    if (launching) return;
    const currentOwner = snapshotValidatedAuthSessionOwner();
    if (currentOwner?.userId !== ownerId || !isValidatedAuthSessionOwnerCurrent(currentOwner)) {
      return;
    }
    const existingActive = tasksRef.current.rows.find(
      (task) => task.current && ["running", "needs_owner"].includes(task.phase),
    );
    if (existingActive) {
      setAutoOpenTaskId(existingActive.binding.taskId);
      return;
    }
    setLaunching(true);
    const controller = new AbortController();
    const requestId = `ui_${crypto.randomUUID().replaceAll("-", "")}`;
    const operation = (async () => {
      const cap = await client.capability(controller.signal);
      if (!cap.available) throw new Error(cap.code);
      const created = await client.start(
        {
          requestId,
          goal: "Interactive owner browser session",
          allowedOrigins: [],
          startPaused: true,
        },
        controller.signal,
      );
      if (!isValidatedAuthSessionOwnerCurrent(currentOwner)) return created;
      onUiTaskStartedRef.current?.(created.binding.taskId);
      setAutoOpenTaskId(created.binding.taskId);
      setTasks((prev) => ({
        owner: ownerId,
        rows: [
          ...prev.rows.filter((row) => row.binding.taskId !== created.binding.taskId),
          { binding: created.binding, phase: created.phase, current: true },
        ],
      }));
      return created;
    })().finally(() => {
      setLaunching(false);
    });
    morphyToast.promise(operation, {
      loading: "Launching browser workspace…",
      success: "Browser workspace ready.",
      error: "Couldn't launch Browser right now. Try again in a moment.",
    });
    void operation.catch(() => undefined);
  }, [client, launching, ownerId]);

  useEffect(() => {
    if (launchSignal === lastLaunchSignalRef.current) return;
    lastLaunchSignalRef.current = launchSignal;
    if (launchSignal > 0) {
      launchBrowser();
    }
  }, [launchBrowser, launchSignal]);
  const updateTaskSnapshot = useCallback((snapshot: ComputerUseSnapshot) => {
    if (owner?.userId !== ownerId || !isValidatedAuthSessionOwnerCurrent(owner)) return;
    if (snapshot.activityReceipt && tasksRef.current.rows.some(task => task.current && sameComputerUseBinding(task.binding, snapshot.binding))) onActivityReceipt?.(snapshot);
    setTasks(current => {
      if (!isValidatedAuthSessionOwnerCurrent(owner) || current.owner !== ownerId) return current;
      const index = current.rows.findIndex(task => task.current && sameComputerUseBinding(task.binding, snapshot.binding));
      if (index < 0 || current.rows[index]?.phase === snapshot.phase) return current;
      return { ...current, rows: current.rows.map((task, position) => position === index ? { ...task, phase: snapshot.phase } : task) };
    });
  }, [owner, ownerId, onActivityReceipt]);
  useEffect(() => {
    const owner = snapshotValidatedAuthSessionOwner();
    if (owner?.userId !== ownerId) return;
    const request = new AbortController();
    const current = () => !request.signal.aborted && isValidatedAuthSessionOwnerCurrent(owner);
    setFailed(false);
    void client
      .tasks(request.signal)
      .then((rows) => {
        if (current()) setTasks({ owner: ownerId, rows });
      })
      .catch(() => {
        if (current()) setFailed(true);
      });
    return () => request.abort();
  }, [client, ownerId, refreshKey, retry]);
  const ownerMatches = tasks.owner === ownerId;
  const hasCurrentTask = ownerMatches && tasks.rows.some((task) => task.current);
  const active = useMemo(
    () =>
      ownerMatches
        ? tasks.rows.filter(
            (task) =>
              ["running", "needs_owner", "outcome_uncertain"].includes(task.phase) &&
              (task.current || (!hasCurrentTask && !dismissedInterruptedIds.has(task.binding.taskId))),
          )
        : [],
    [dismissedInterruptedIds, hasCurrentTask, ownerMatches, tasks.rows],
  );
  const terminal = ownerMatches
    ? tasks.rows.findLast(
        (task) =>
          task.current &&
          ["completed", "unavailable"].includes(task.phase) &&
          !dismissedTerminalIds.has(task.binding.taskId),
      )
    : undefined;
  const visible = active.length ? active : terminal ? [terminal] : [];
  const timelineLiveTasks = useMemo(
    () => active.filter((task) => task.current && ["running", "needs_owner"].includes(task.phase)),
    [active],
  );
  const timelineKey = timeline?.conversationKey ?? "";
  const timelineLatestMessageId = timeline?.visibleMessageIds.at(-1);
  const timelineExplicitAnchors = timeline?.taskMessageAnchors;
  const currentLatchedMap =
    timeline && latchedAnchorsState.key === timeline.conversationKey
      ? latchedAnchorsState.map
      : EMPTY_ANCHOR_MAP;
  const timelineAnchoredTerminals = useMemo(() => {
    if (!timeline || !ownerMatches) return [];
    const visibleIdSet = new Set(timeline.visibleMessageIds);
    return tasks.rows.filter((task) => {
      if (!task.current) return false;
      if (!["completed", "unavailable", "outcome_uncertain"].includes(task.phase)) return false;
      if (dismissedTerminalIds.has(task.binding.taskId)) return false;
      const explicitAnchor = timeline.taskMessageAnchors[task.binding.taskId];
      if (explicitAnchor && visibleIdSet.has(explicitAnchor)) return true;
      const latchedAnchor = currentLatchedMap[task.binding.taskId];
      return Boolean(latchedAnchor && visibleIdSet.has(latchedAnchor));
    });
  }, [currentLatchedMap, dismissedTerminalIds, ownerMatches, tasks.rows, timeline]);
  const reviewCount = timeline
    ? timelineLiveTasks.filter((task) => task.phase === "needs_owner").length
      + timelineAnchoredTerminals.filter((task) => task.phase === "outcome_uncertain").length
    : active.filter(
        (task) => task.phase === "needs_owner" || task.phase === "outcome_uncertain" || !task.current,
      ).length;
  useEffect(() => {
    onReviewCountChange?.(reviewCount);
  }, [onReviewCountChange, reviewCount]);
  useEffect(() => () => {
    onReviewCountChange?.(0);
  }, [onReviewCountChange]);

  const renderTaskRow = useCallback(
    (task: DiscoveredBrowserTask, isPrimaryReviewTarget: boolean) =>
      task.current ? (
        <ComputerUseTaskCard
          key={task.binding.taskId}
          binding={task.binding}
          transport={transport}
          route={route}
          autoOpen={task.binding.taskId === autoOpenTaskId}
          openReviewSignal={isPrimaryReviewTarget ? openReviewSignal : 0}
          onSnapshotChange={updateTaskSnapshot}
          onLaunchBrowser={launchBrowser}
          onDismiss={() =>
            setDismissedTerminalIds((prev) => new Set([...prev, task.binding.taskId]))
          }
        />
      ) : (
        <section
          key={task.binding.taskId}
          className="flex flex-wrap items-start justify-between gap-3 p-4"
          aria-label="Interrupted browser task"
        >
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">Browser needs review</h3>
            <p className="text-sm text-muted-foreground">
              Agent One restarted. Check the website before starting
              again; the last action won’t be repeated.
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              setDismissedInterruptedIds((prev) => new Set([...prev, task.binding.taskId]))
            }
          >
            Dismiss
          </Button>
        </section>
      ),
    [autoOpenTaskId, launchBrowser, openReviewSignal, route, transport, updateTaskSnapshot],
  );

  useEffect(() => {
    if (!timelineKey || !timelineLatestMessageId) return;
    setLatchedAnchorsState((prev) => {
      const baseMap = prev.key === timelineKey ? prev.map : {};
      let nextMap: Record<string, string> | null = prev.key === timelineKey ? null : {};
      for (const task of timelineLiveTasks) {
        const taskId = task.binding.taskId;
        if (timelineExplicitAnchors?.[taskId] || baseMap[taskId]) continue;
        nextMap ??= { ...baseMap };
        nextMap[taskId] = timelineLatestMessageId;
      }
      return nextMap ? { key: timelineKey, map: nextMap } : prev;
    });
  }, [timelineExplicitAnchors, timelineKey, timelineLatestMessageId, timelineLiveTasks]);

  if (timeline) {
    const visibleIdSet = new Set(timeline.visibleMessageIds);
    const latestVisibleId = timeline.visibleMessageIds.at(-1);
    const timelineTasks: DiscoveredBrowserTask[] = [
      ...timelineAnchoredTerminals.filter(
        (term) => !timelineLiveTasks.some((act) => act.binding.taskId === term.binding.taskId),
      ),
      ...timelineLiveTasks,
    ];
    const byMessageLists = new Map<string, ReactNode[]>();
    const unanchoredNodes: ReactNode[] = [];
    if (ownerMatches) {
      const showTimelineFailure = failed && (refreshKey > 0 || timelineTasks.length > 0);
      if (showTimelineFailure) {
        unanchoredNodes.push(
          <div key="browser-reconnect-error" className="flex flex-wrap items-center gap-2 text-sm">
            <p role="status">Couldn’t reconnect to Browser. Your task hasn’t been restarted.</p>
            <Button variant="ghost" onClick={() => setRetry((value) => value + 1)}>
              Try again
            </Button>
          </div>,
        );
      }
      const primaryTaskId =
        timelineLiveTasks[0]?.binding.taskId ?? timelineAnchoredTerminals[0]?.binding.taskId;
      for (const task of timelineTasks) {
        const explicitAnchor = timeline.taskMessageAnchors[task.binding.taskId];
        const existingLatch = currentLatchedMap[task.binding.taskId];
        let targetMessageId: string | undefined =
          explicitAnchor && visibleIdSet.has(explicitAnchor)
            ? explicitAnchor
            : existingLatch && visibleIdSet.has(existingLatch)
              ? existingLatch
              : undefined;
        if (!targetMessageId && ["running", "needs_owner"].includes(task.phase) && latestVisibleId) {
          targetMessageId = latestVisibleId;
        }
        const node = renderTaskRow(task, task.binding.taskId === primaryTaskId);
        if (targetMessageId) {
          const existing = byMessageLists.get(targetMessageId) ?? [];
          existing.push(node);
          byMessageLists.set(targetMessageId, existing);
        } else {
          unanchoredNodes.push(node);
        }
      }
    }
    const byMessageId = new Map<string, ReactNode>();
    for (const [msgId, nodes] of byMessageLists.entries()) {
      byMessageId.set(msgId, <>{nodes}</>);
    }
    const contextValue: BrowserTimelineSlotsValue = {
      byMessageId,
      unanchored: unanchoredNodes.length > 0 ? <>{unanchoredNodes}</> : null,
    };
    return (
      <BrowserTimelineSlotsContext.Provider value={contextValue}>
        {children}
      </BrowserTimelineSlotsContext.Provider>
    );
  }

  if (!ownerMatches) return null;
  // An unavailable pilot stays quiet on ordinary chat entry. Once a task was
  // requested or observed, failed discovery must be recoverable, not disappear.
  const showFailure = failed && (refreshKey > 0 || visible.length > 0);
  if (!visible.length && !showFailure) return null;
  return (
    <div className="w-full min-w-0 space-y-3" aria-label="Browser tasks">
      {showFailure && <div className="flex flex-wrap items-center gap-2 text-sm">
        <p role="status">Couldn’t reconnect to Browser. Your task hasn’t been restarted.</p>
        <Button variant="ghost" onClick={() => setRetry(value => value + 1)}>Try again</Button>
      </div>}
      {visible.map((task, index) => renderTaskRow(task, index === 0))}
    </div>
  );
}
