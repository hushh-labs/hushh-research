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
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  ComputerUseClient,
  type DiscoveredBrowserTask,
} from "@/lib/services/computer-use-client";
import { ComputerUseTaskCard } from "./computer-use-task-card";
import { useBrowserFindingsContinuation } from "./use-browser-findings-continuation";
import { extractVerifiedDomain } from "./workspace-split-pane";
import { sameComputerUseBinding, type ComputerUseSnapshot } from "@/lib/computer-use/contracts";
import { recordAgentActionRun, type AgentActionSubstepInput } from "@/lib/agent/agent-action-log-store";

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
  onStagedDownloads?: (snapshot: ComputerUseSnapshot) => void;
  timeline?: {
    conversationKey: string;
    taskMessageAnchors: Readonly<Record<string, string>>;
    visibleMessageIds: readonly string[];
    onUiTaskStarted?: (taskId: string) => void;
  };
  children?: ReactNode;
};

type BrowserTimelineSlotsValue = Readonly<{
  renderedTaskIds: ReadonlySet<string>;
  byMessageId: ReadonlyMap<string, ReactNode>;
  unanchored: ReactNode;
}>;

const BrowserTimelineSlotsContext = createContext<BrowserTimelineSlotsValue | null>(null);
const EMPTY_ANCHOR_MAP: Readonly<Record<string, string>> = {};
// Module-scoped cache of interactive manual browser tasks launched by the user
// so tab switches / remounts keep "Browser · Ready" instead of falling back to
// "Browser · Paused" with a bogus "Resume agent" button.
const PERSISTED_INTERACTIVE_TASK_IDS = new Set<string>();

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

/** A persisted tool observation cannot operate a live browser. Retire the
 * receipt only when this conversation actually renders the matching task. */
export function BrowserTaskReceipt({ taskId, phase }: {
  taskId: string;
  phase: "running" | "needs_owner" | "halted" | "completed";
}) {
  const slots = useContext(BrowserTimelineSlotsContext);
  if (slots?.renderedTaskIds.has(taskId)) return null;
  const label = {
    running: "Running",
    needs_owner: "Waiting for you",
    halted: "Paused",
    completed: "Completed",
  }[phase];
  return (
    <p className="ui-text-row-description text-muted-foreground">
      Private Browser · Last update · {label}
    </p>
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

const NO_TASKS: readonly DiscoveredBrowserTask[] = [];

function isDiscoveryUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === "BROWSER_TASK_DISCOVERY_UNAVAILABLE";
}

function failureCopy(discoveryBroken: boolean): string {
  return discoveryBroken
    ? "Couldn’t load your browser tasks. Your task hasn’t been restarted."
    : "Couldn’t reconnect to Browser. Your task hasn’t been restarted.";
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
  onStagedDownloads,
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
  // Browser is available but its task list could not be read (for example a
  // 503). Show that instead of an empty list that looks like "no tasks".
  const [discoveryBroken, setDiscoveryBroken] = useState(false);
  const [retry, setRetry] = useState(0);
  const refreshTasks = useCallback(() => setRetry((value) => value + 1), []);
  useBrowserFindingsContinuation(
    tasks.owner === ownerId ? tasks.rows : NO_TASKS,
    timeline?.conversationKey,
    refreshTasks,
  );
  const [launching, setLaunching] = useState(false);
  const [autoOpenState, setAutoOpenState] = useState<{
    taskId: string;
    conversationKey: string;
    nonce: number;
  } | null>(null);
  const discoveryInitializedRef = useRef(false);
  const seenTaskPhasesRef = useRef<Map<string, string>>(new Map());
  const lastLaunchSignalRef = useRef(launchSignal);
  const [dismissedInterruptedIds, setDismissedInterruptedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [dismissedTerminalIds, setDismissedTerminalIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [ownerInteractiveIds, setOwnerInteractiveIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [launchedInteractiveIds, setLaunchedInteractiveIds] = useState<ReadonlySet<string>>(
    () => new Set(PERSISTED_INTERACTIVE_TASK_IDS),
  );
  const browserLogHistoryRef = useRef<Map<string, AgentActionSubstepInput[]>>(new Map());
  const announcedDownloadIdsRef = useRef<Set<string>>(new Set());
  const onUiTaskStartedRef = useRef(timeline?.onUiTaskStarted);
  const timelineConversationKeyRef = useRef(timeline?.conversationKey ?? "");
  const taskConversationMapRef = useRef<Map<string, string>>(new Map());
  useLayoutEffect(() => {
    onUiTaskStartedRef.current = timeline?.onUiTaskStarted;
    const prevKey = timelineConversationKeyRef.current;
    const nextKey = timeline?.conversationKey ?? "";
    if (prevKey === "draft" && nextKey && nextKey !== "draft") {
      for (const [tid, ownerKey] of taskConversationMapRef.current.entries()) {
        if (ownerKey === "draft") {
          taskConversationMapRef.current.set(tid, nextKey);
        }
      }
    }
    timelineConversationKeyRef.current = nextKey;
  }, [timeline?.conversationKey, timeline?.onUiTaskStarted]);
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
    const activeConvKey = timelineConversationKeyRef.current;
    const matchesActiveConversation = (task: DiscoveredBrowserTask) => {
      if (!activeConvKey) return true;
      if (task.conversationId && task.conversationId !== activeConvKey) return false;
      const recorded = taskConversationMapRef.current.get(task.binding.taskId);
      if (recorded && recorded !== activeConvKey) return false;
      return task.conversationId === activeConvKey || recorded === activeConvKey;
    };
    const existingActive = tasksRef.current.rows.find(
      (task) =>
        task.current &&
        ["running", "needs_owner"].includes(task.phase) &&
        matchesActiveConversation(task),
    );
    if (existingActive) {
      if (activeConvKey) {
        taskConversationMapRef.current.set(existingActive.binding.taskId, activeConvKey);
      }
      setAutoOpenState((prev) => ({
        taskId: existingActive.binding.taskId,
        conversationKey: activeConvKey,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
      return;
    }
    setLaunching(true);
    const controller = new AbortController();
    const requestId = `ui_${crypto.randomUUID().replaceAll("-", "")}`;
    const operation = (async () => {
      // Discover any server-active task belonging to THIS conversation first
      // without ever stealing an unrelated conversation's active browser session.
      const discovered = await client.tasks(controller.signal).catch((error: unknown) => {
        if (isDiscoveryUnavailable(error)) {
          setFailed(true);
          setDiscoveryBroken(true);
          throw error;
        }
        return [];
      });
      if (!isValidatedAuthSessionOwnerCurrent(currentOwner)) return null;
      for (const item of discovered) {
        if (item.conversationId) {
          taskConversationMapRef.current.set(item.binding.taskId, item.conversationId);
        }
      }
      const remoteActive = discovered.find(
        (task) =>
          task.current &&
          ["running", "needs_owner"].includes(task.phase) &&
          matchesActiveConversation(task),
      );
      if (remoteActive) {
        if (activeConvKey) {
          taskConversationMapRef.current.set(remoteActive.binding.taskId, activeConvKey);
          onUiTaskStartedRef.current?.(remoteActive.binding.taskId);
        }
        setTasks({ owner: ownerId, rows: discovered });
        setAutoOpenState((prev) => ({
          taskId: remoteActive.binding.taskId,
          conversationKey: activeConvKey,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        return null;
      }
      const cap = await client.capability(controller.signal);
      if (!cap.available) throw new Error(cap.code);
      const created = await client.start(
        {
          requestId,
          goal: "Interactive owner browser session",
          allowedOrigins: [],
          startPaused: true,
          ...(activeConvKey ? { conversationId: activeConvKey } : {}),
        },
        controller.signal,
      );
      if (!isValidatedAuthSessionOwnerCurrent(currentOwner)) return created;
      if (activeConvKey) {
        taskConversationMapRef.current.set(created.binding.taskId, activeConvKey);
      }
      onUiTaskStartedRef.current?.(created.binding.taskId);
      seenTaskPhasesRef.current.set(created.binding.taskId, created.phase);
      PERSISTED_INTERACTIVE_TASK_IDS.add(created.binding.taskId);
      setLaunchedInteractiveIds((prev) => new Set([...prev, created.binding.taskId]));
      setAutoOpenState((prev) => ({
        taskId: created.binding.taskId,
        conversationKey: activeConvKey,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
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
    void operation.catch(() => {
      morphyToast.error("Couldn't launch Browser right now. Try again in a moment.");
    });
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
    seenTaskPhasesRef.current.set(snapshot.binding.taskId, snapshot.phase);
    const domain = extractVerifiedDomain(snapshot);
    const taskId = snapshot.binding.taskId;
    const isAgentStandby =
      snapshot.phase === "needs_owner" &&
      snapshot.controlOwner === "agent" &&
      snapshot.code === "BROWSER_AGENT_STANDBY" &&
      !snapshot.review &&
      !snapshot.credentialRequest &&
      !snapshot.downloads?.length;
    const status =
      snapshot.phase === "running"
        ? "running"
        : isAgentStandby
          ? "done"
          : snapshot.phase === "needs_owner"
            ? "waiting"
            : snapshot.phase === "unavailable" || snapshot.phase === "outcome_uncertain"
              ? "blocked"
              : "done";
    const stepSummary =
      snapshot.phase === "cancelled"
        ? "Browser session closed"
        : snapshot.phase === "completed"
          ? domain
            ? `Finished on ${domain}`
            : "Browser session completed"
          : isAgentStandby
            ? domain
              ? `Ready for One on ${domain}`
              : "Browser ready for One"
            : snapshot.phase === "unavailable"
              ? "Browser session stopped"
              : snapshot.review
                ? domain
                  ? `Review requested on ${domain}`
                  : "Review requested"
                : snapshot.controlOwner === "owner"
                  ? domain
                    ? `Browsing ${domain}`
                    : "Owner in control"
                  : domain
                    ? `One browsing ${domain}`
                    : "Browser session active";
    const nowMs = Date.now();
    const stepKey = `${snapshot.phase}:${snapshot.controlOwner}:${domain ?? ""}:${snapshot.review?.id ?? ""}`;
    const existingSteps = browserLogHistoryRef.current.get(taskId) ?? [];
    const lastStep = existingSteps.at(-1);
    const settledPrior =
      lastStep?.id === stepKey
        ? existingSteps
        : existingSteps.slice(-15).map((step) =>
            step.status === "running" || step.status === "waiting"
              ? {
                  ...step,
                  status: "done" as const,
                  durationMs:
                    step.durationMs ??
                    (typeof step.atMs === "number" && nowMs >= step.atMs ? nowMs - step.atMs : undefined),
                }
              : step,
          );
    const nextSteps =
      lastStep?.id === stepKey
        ? existingSteps
        : [
            ...settledPrior,
            {
              id: stepKey,
              label: domain ?? "Browser",
              summary: stepSummary,
              toolBadge: "start_browser_task",
              icon: "web" as const,
              status: status as "running" | "waiting" | "done" | "blocked" | "error",
              atMs: nowMs,
            },
          ];
    browserLogHistoryRef.current.set(taskId, nextSteps);
    recordAgentActionRun({
      id: `browser:${taskId}`,
      category: "browser",
      title: domain ? `Browser · ${domain}` : "Private browser session",
      subtitle: stepSummary,
      icon: "web",
      status,
      substeps: nextSteps,
    });
    const isInteractiveOwnerOnly =
      isAgentStandby ||
      (snapshot.phase === "needs_owner" &&
        snapshot.controlOwner === "owner" &&
        snapshot.code === "BROWSER_AGENT_HALTED" &&
        !snapshot.review &&
        !snapshot.credentialRequest &&
        !snapshot.downloads?.length);
    setOwnerInteractiveIds((prev) => {
      const has = prev.has(snapshot.binding.taskId);
      if (isInteractiveOwnerOnly === has) return prev;
      const next = new Set(prev);
      if (isInteractiveOwnerOnly) next.add(snapshot.binding.taskId);
      else next.delete(snapshot.binding.taskId);
      return next;
    });
    if (snapshot.downloads?.length) {
      let hasNewlyAnnounced = false;
      let hasStagedFile = false;
      for (const offer of snapshot.downloads) {
        const announceKey = `${offer.id}:${offer.stagedFileId ?? "mem"}`;
        if (!announcedDownloadIdsRef.current.has(announceKey)) {
          announcedDownloadIdsRef.current.add(announceKey);
          hasNewlyAnnounced = true;
          if (offer.stagedFileId) {
            hasStagedFile = true;
          }
        }
      }
      if (hasNewlyAnnounced && typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("hussh:pod-files-updated", {
            detail: { source: "browser_staged", taskId: snapshot.binding.taskId },
          }),
        );
      }
      if (hasStagedFile) {
        onStagedDownloads?.(snapshot);
      }
    }
    if (snapshot.activityReceipt && tasksRef.current.rows.some(task => task.current && sameComputerUseBinding(task.binding, snapshot.binding))) onActivityReceipt?.(snapshot);
    setTasks(current => {
      if (!isValidatedAuthSessionOwnerCurrent(owner) || current.owner !== ownerId) return current;
      const index = current.rows.findIndex(task => task.current && sameComputerUseBinding(task.binding, snapshot.binding));
      if (index < 0 || current.rows[index]?.phase === snapshot.phase) return current;
      return { ...current, rows: current.rows.map((task, position) => position === index ? { ...task, phase: snapshot.phase } : task) };
    });
  }, [owner, ownerId, onActivityReceipt, onStagedDownloads]);
  useEffect(() => {
    const owner = snapshotValidatedAuthSessionOwner();
    if (owner?.userId !== ownerId) return;
    const request = new AbortController();
    const current = () => !request.signal.aborted && isValidatedAuthSessionOwnerCurrent(owner);
    setFailed(false);
    void client
      .tasks(request.signal)
      .then((rows) => {
        if (!current()) return;
        setDiscoveryBroken(false);
        // Background-first by default: chat-initiated browser tasks run quietly behind
        // an inline status chip until the owner explicitly clicks Open browser or Launch browser.
        discoveryInitializedRef.current = true;
        seenTaskPhasesRef.current = new Map(
          rows.map((row) => [row.binding.taskId, row.phase]),
        );
        for (const item of rows) {
          if (item.conversationId) {
            taskConversationMapRef.current.set(item.binding.taskId, item.conversationId);
          }
        }
        setTasks({ owner: ownerId, rows });
      })
      .catch((error: unknown) => {
        if (!current()) return;
        setFailed(true);
        setDiscoveryBroken(isDiscoveryUnavailable(error));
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
    ? timelineLiveTasks.filter(
        (task) => task.phase === "needs_owner" && !ownerInteractiveIds.has(task.binding.taskId),
      ).length
      + timelineAnchoredTerminals.filter((task) => task.phase === "outcome_uncertain").length
    : active.filter(
        (task) =>
          (task.phase === "needs_owner" && !ownerInteractiveIds.has(task.binding.taskId)) ||
          task.phase === "outcome_uncertain" ||
          !task.current,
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
          interactiveSession={launchedInteractiveIds.has(task.binding.taskId)}
          autoOpen={
            task.binding.taskId === autoOpenState?.taskId &&
            (!timelineKey || !autoOpenState?.conversationKey || autoOpenState.conversationKey === timelineKey)
          }
          autoOpenSignal={
            task.binding.taskId === autoOpenState?.taskId &&
            (!timelineKey || !autoOpenState?.conversationKey || autoOpenState.conversationKey === timelineKey)
              ? autoOpenState.nonce
              : 0
          }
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
          className="flex flex-wrap items-start justify-between gap-2.5 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-foreground/[0.018] px-3 py-2.5"
          aria-label="Interrupted browser task"
        >
          <div className="space-y-0.5">
            <p className="text-[13px] font-semibold leading-[1.35] text-foreground">Browser needs review</p>
            <p className="text-xs leading-snug text-muted-foreground">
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
    [
      autoOpenState,
      launchBrowser,
      launchedInteractiveIds,
      openReviewSignal,
      route,
      timelineKey,
      transport,
      updateTaskSnapshot,
    ],
  );

  useEffect(() => {
    if (!timelineKey || !timelineLatestMessageId) return;
    // This runs on every chat render. Asking for an update that changes nothing
    // still costs a render, and a burst of typing can exhaust React's limit.
    const prev = latchedAnchorsState;
    const baseMap = prev.key === timelineKey ? prev.map : {};
    let nextMap: Record<string, string> | null = prev.key === timelineKey ? null : {};
    for (const task of timelineLiveTasks) {
      const taskId = task.binding.taskId;
      if (timelineExplicitAnchors?.[taskId] || baseMap[taskId]) continue;
      const serverConvKey = task.conversationId ?? undefined;
      const recordedConvKey = taskConversationMapRef.current.get(taskId);
      if (serverConvKey && serverConvKey !== timelineKey) continue;
      if (recordedConvKey && recordedConvKey !== timelineKey) continue;
      // Only auto-latch when the task is proven to belong to this conversation
      // (matching server conversationId or recorded conversationKey).
      if (serverConvKey !== timelineKey && recordedConvKey !== timelineKey) continue;
      nextMap ??= { ...baseMap };
      nextMap[taskId] = timelineLatestMessageId;
    }
    if (nextMap) setLatchedAnchorsState({ key: timelineKey, map: nextMap });
  }, [latchedAnchorsState, timelineExplicitAnchors, timelineKey, timelineLatestMessageId, timelineLiveTasks]);

  if (timeline) {
    const visibleIdSet = new Set(timeline.visibleMessageIds);
    const latestVisibleId = timeline.visibleMessageIds.at(-1);
    const timelineTasks: DiscoveredBrowserTask[] = [
      ...timelineAnchoredTerminals.filter(
        (term) => !timelineLiveTasks.some((act) => act.binding.taskId === term.binding.taskId),
      ),
      ...timelineLiveTasks,
    ];
    const renderedTaskIds = new Set<string>();
    const byMessageLists = new Map<string, ReactNode[]>();
    const unanchoredNodes: ReactNode[] = [];
    if (ownerMatches) {
      const showTimelineFailure =
        failed && (discoveryBroken || refreshKey > 0 || timelineTasks.length > 0);
      if (showTimelineFailure) {
        unanchoredNodes.push(
          <div key="browser-reconnect-error" className="flex flex-wrap items-center gap-2 text-sm">
            <p role="status">{failureCopy(discoveryBroken)}</p>
            <Button variant="ghost" onClick={() => setRetry((value) => value + 1)}>
              Try again
            </Button>
          </div>,
        );
      }
      const primaryTaskId =
        timelineLiveTasks[0]?.binding.taskId ?? timelineAnchoredTerminals[0]?.binding.taskId;
      for (const task of timelineTasks) {
        const taskId = task.binding.taskId;
        const explicitAnchor = timeline.taskMessageAnchors[taskId];
        const existingLatch = currentLatchedMap[taskId];
        const originalAnchorId: string | undefined =
          explicitAnchor && visibleIdSet.has(explicitAnchor)
            ? explicitAnchor
            : existingLatch && visibleIdSet.has(existingLatch)
              ? existingLatch
              : undefined;
        if (originalAnchorId) {
          taskConversationMapRef.current.set(taskId, timeline.conversationKey);
        }
        const recordedConvKey =
          task.conversationId || taskConversationMapRef.current.get(taskId);
        if (task.conversationId) {
          taskConversationMapRef.current.set(taskId, task.conversationId);
        }
        // Never leak a browser task launched in one chat onto New Chat ("draft")
        // or onto an unrelated conversation thread.
        if (!originalAnchorId) {
          if (recordedConvKey && recordedConvKey !== timeline.conversationKey) {
            continue;
          }
          if (!recordedConvKey) {
            continue;
          }
        }
        const shouldRollToLatest =
          task.phase === "needs_owner" &&
          !ownerInteractiveIds.has(taskId) &&
          Boolean(latestVisibleId) &&
          Boolean(originalAnchorId && originalAnchorId !== latestVisibleId);
        let targetMessageId: string | undefined = shouldRollToLatest
          ? latestVisibleId
          : originalAnchorId;
        if (!targetMessageId && ["running", "needs_owner"].includes(task.phase) && latestVisibleId) {
          targetMessageId = latestVisibleId;
        }
        if (shouldRollToLatest && originalAnchorId) {
          const receipts = byMessageLists.get(originalAnchorId) ?? [];
          receipts.push(
            <div
              key={`${taskId}-rolled-receipt`}
              role="note"
              data-testid="browser-rolled-receipt"
              className="flex min-h-[42px] items-center justify-between gap-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)]/45 bg-foreground/[0.02] px-3.5 py-2 text-xs text-muted-foreground"
            >
              <span className="break-words font-medium text-foreground/85">
                Private Browser checkpoint
              </span>
              <span className="shrink-0 text-[11px]">Continued below</span>
            </div>,
          );
          byMessageLists.set(originalAnchorId, receipts);
        }
        const node = renderTaskRow(task, taskId === primaryTaskId);
        renderedTaskIds.add(taskId);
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
      renderedTaskIds,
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
  const showFailure = failed && (discoveryBroken || refreshKey > 0 || visible.length > 0);
  if (!visible.length && !showFailure) return null;
  return (
    <div className="w-full min-w-0 space-y-3" aria-label="Browser tasks">
      {showFailure && <div className="flex flex-wrap items-center gap-2 text-sm">
        <p role="status">{failureCopy(discoveryBroken)}</p>
        <Button variant="ghost" onClick={() => setRetry(value => value + 1)}>Try again</Button>
      </div>}
      {visible.map((task, index) => renderTaskRow(task, index === 0))}
    </div>
  );
}
