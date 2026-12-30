"use client";

import { useEffect, useMemo } from "react";
import { useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import { useCalendarUpcomingEvents, type RedactedCalendarEvent } from "@/lib/calendar/use-calendar-upcoming-events";
import { useFeedActionables, type FeedActionable } from "@/lib/feed/use-feed-actionables";
import { useFeedBriefing, type FeedKycBriefing } from "@/lib/feed/use-feed-briefing";
import { agentTodoInput, buildTodo, calendarTodoInput, calendarTodoSourceId, isLiveAgentTodo, openTodoItems, type TodoItem } from "@/lib/services/todo-list-pkm-service";
import { ROUTES } from "@/lib/navigation/routes";
import { openTaskRows } from "@/lib/goals/planning-display";
import { taskSort } from "@/lib/todos/todo-list-model";
import { useTodoCapabilitySources } from "./use-todo-capability-sources";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { taskCapabilitySchema, type TaskCapability, type TaskCoverage, type TaskEvidence } from "./task-suggestion-model";

const sourceCapabilities: Partial<Record<NonNullable<TodoItem["sourceAgent"]>, TaskCapability>> = {
  calendar: "calendar", gmail: "gmail", kai: "finance", location: "location",
  consent: "consent", connections: "consent", drive: "consent", kyc: "gmail",
  messages: "messages", wallet: "wallet", ria: "ria", pkm: "pkm",
};

function calendarStart(event: RedactedCalendarEvent): Date | null {
  const value =
    event.start?.dateTime ??
    (event.start?.date ? `${event.start.date}T00:00:00` : null);
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function calendarTask(
  event: RedactedCalendarEvent,
  index: number,
): TodoItem | null {
  const start = calendarStart(event);
  if (!start || event.status?.toLowerCase() === "cancelled") return null;
  const sourceId = event.id ?? `${event.title}-${start.toISOString()}-${index}`;
  const input = calendarTodoInput({
    id: sourceId,
    title: event.title,
    start: event.start,
    conferenceUrl: event.conferenceUrl,
  });
  return input ? buildTodo(input, start.toISOString()) : null;
}

/** Merge fresh Calendar projection with encrypted owner completion/dismissal state. */
function mergeAutomaticTasks(
  events: RedactedCalendarEvent[],
  saved: TodoItem[],
): TodoItem[] {
  // Cancellation tombstones can omit their start/title. Reconcile by provider
  // identity before calendarTask drops them as non-displayable events.
  const cancelledIds = new Set(
    events.filter(event => event.status?.toLowerCase() === "cancelled" && event.id)
      .map(event => calendarTodoSourceId(event.id)),
  );
  const savedAutomatic = new Map(
    saved
      .filter((task) => task.type === "automatic" && !isLiveAgentTodo(task))
      .filter((task) => !(task.sourceAgent === "calendar" && task.sourceId && cancelledIds.has(task.sourceId)))
      .map((task) => [task.sourceId ?? task.id, task]),
  );
  const seen = new Set<string>();
  const projected = events.flatMap((event, index) => {
    const fromCalendar = calendarTask(event, index);
    if (!fromCalendar || cancelledIds.has(fromCalendar.sourceId)) return [];
    const key = fromCalendar.sourceId ?? fromCalendar.id;
    seen.add(key);
    const stored = savedAutomatic.get(key);
    if (stored?.status === "done" || stored?.status === "deleted") return [];
    return [
      {
        ...fromCalendar,
        ...(stored
          ? {
              status: stored.status,
              completedAt: stored.completedAt,
              deletedAt: stored.deletedAt,
              createdAt: stored.createdAt,
              updatedAt: stored.updatedAt,
            }
          : {}),
      },
    ];
  });

  // The Calendar read may lag briefly after a successful booking. Keep the
  // encrypted automatic snapshot visible unless the provider explicitly cancelled it.
  for (const task of savedAutomatic.values()) {
    const key = task.sourceId ?? task.id;
    if (task.status === "pending" && !seen.has(key)) projected.push(task);
  }
  return projected.sort(taskSort);
}

function projectTodoTasks(
  tasks: TodoItem[],
  events: RedactedCalendarEvent[],
  actionables: Pick<FeedActionable, "id" | "todo">[],
  pendingKyc: Pick<FeedKycBriefing, "count" | "workflowId"> | null,
  extra: TaskEvidence[],
): TodoItem[] {
    const saved = new Map(tasks.map((task) => [task.id, task]));
    const reviewedSources = new Set(tasks.filter(task => task.type === "manual" && task.sourceId).map(task => task.sourceId));
    const live = new Map<string, TodoItem>();
    for (const item of actionables) {
      if (!item.todo) continue;
      const input = agentTodoInput(item.id, item.todo);
      if (!input) continue;
      const task = buildTodo(input);
      const status = saved.get(task.id)?.status;
      if (status !== "done" && status !== "deleted") live.set(task.id, task);
    }
    for (const item of extra) {
      if (!item.pendingTitle || reviewedSources.has(item.key)) continue;
      const input = agentTodoInput(item.key, { source: item.capability === "finance" ? "kai" : item.capability, title: item.pendingTitle, href: item.href });
      if (!input) continue;
      const task = buildTodo(input);
      const status = saved.get(task.id)?.status;
      if (status !== "done" && status !== "deleted") live.set(task.id, task);
    }
    if (pendingKyc) {
      const input = agentTodoInput(`kyc:${pendingKyc.workflowId}`, {
        source: "kyc",
        title:
          pendingKyc.count > 1
            ? `Review ${pendingKyc.count} information requests`
            : "Review information request",
        href: ROUTES.ONE_KYC,
      });
      if (input) {
        const task = buildTodo(input);
        const status = saved.get(task.id)?.status;
        if (status !== "done" && status !== "deleted") live.set(task.id, task);
      }
    }
    return [
      ...mergeAutomaticTasks(events, tasks),
      ...live.values(),
      ...openTodoItems(tasks).filter((task) => task.type === "manual"),
    ].sort(taskSort);
}

/** Live task projection shared by the page and One profile tab.
 * Only explicit source todos are included; projecting tasks never writes PKM
 * or executes a task's source action. The existing feed hook retains its own
 * refresh and previously requested clear lifecycle. Completion stays in PKM. */
export function useTodoLiveTasks({ userId, vaultOwnerToken, idTokenProvider, enabled, tasks, selectedCapabilities = taskCapabilitySchema.options }: {
  userId: string | null;
  vaultOwnerToken: string | null;
  idTokenProvider: (() => Promise<string>) | null;
  enabled: boolean;
  tasks: TodoItem[];
  selectedCapabilities?: readonly TaskCapability[];
}) {
  const includes = (source: TaskCapability) => enabled && selectedCapabilities.includes(source);
  const calendarEnabled = includes("calendar"), mailEnabled = includes("gmail");
  const agentFeed = useFeedActionables({ enabled: enabled && ["finance", "location", "consent"].some(source => selectedCapabilities.includes(source as TaskCapability)), allPending: true, taskSources: selectedCapabilities });
  const { pendingKyc, kycLoading, kycError, retryKyc } = useFeedBriefing({ enabled: mailEnabled, includeCalendar: false, includeNudges: false });
  const calendar = useCalendarConnectionStatus({ userId: calendarEnabled ? userId : null, idTokenProvider: calendarEnabled ? idTokenProvider : null });
  const upcoming = useCalendarUpcomingEvents({ userId: calendarEnabled ? userId : null, vaultOwnerToken: calendarEnabled ? vaultOwnerToken : null, isConnected: calendarEnabled && calendar.connected, windowHours: 168 });
  const gmail = useGmailConnectorStatus({ userId: mailEnabled ? userId : null, idTokenProvider: mailEnabled ? idTokenProvider : null });
  const mailStatusKnown = Boolean(gmail.status) && !gmail.statusError;
  const extra = useTodoCapabilitySources({ enabled, userId, vaultOwnerToken, idTokenProvider, mailConnected: gmail.status?.connected === true && gmail.status.needs_reauth !== true, calendarConnected: calendar.connected, mailStatusKnown, calendarStatusKnown: calendar.loaded && !calendar.error, selectedCapabilities });
  const evidence = useMemo(() => extra.reads.flatMap(read => read.evidence), [extra.reads]);
  const agentLoadError = agentFeed.error || agentFeed.progressError || kycError;
  const agentLoading = agentFeed.loading || agentFeed.progressLoading || kycLoading;
  const calendarReadLoading = calendarEnabled && (!calendar.loaded || calendar.loading || (calendar.connected && (!upcoming.loaded || upcoming.loading)));
  const calendarReadError = calendarEnabled && Boolean(calendar.error || upcoming.error);
  const emailReadLoading = mailEnabled && ((!mailStatusKnown && !gmail.statusError) || gmail.loadingStatus || extra.loading);
  const emailReadError = mailEnabled && !emailReadLoading && Boolean(gmail.statusError || extra.error ||
    extra.reads.some(read => read.coverage.capability === "gmail" && read.coverage.status === "unavailable"));
  const pending = useMemo(
    () => projectTodoTasks(tasks, upcoming.events, agentFeed.actionables, pendingKyc, evidence),
    [tasks, upcoming.events, agentFeed.actionables, pendingKyc, evidence],
  );
  const coverage: TaskCoverage[] = ["finance", "location", "consent"].map(capability => ({ capability: capability as TaskCapability, count: pending.filter(task => task.sourceAgent && sourceCapabilities[task.sourceAgent] === capability).length, status: agentLoadError ? "unavailable" : capability === "consent" && agentFeed.inventoryIncomplete ? "incomplete" : "ready" }));
  const allCoverage = [...coverage, ...extra.reads.map(read => read.coverage.capability === "calendar" ? { ...read.coverage, count: pending.filter(task => task.sourceAgent === "calendar").length, status: calendarReadError ? "unavailable" as const : read.coverage.status } : read.coverage)];
  const suggestionEvidence: TaskEvidence[] = evidence.map(item => ({ ...item }));
  for (const task of pending) {
    const capability = task.sourceAgent && sourceCapabilities[task.sourceAgent];
    const suggested = task.id.startsWith("suggested_") && Boolean(task.sourceId);
    const key = suggested ? task.sourceId! : task.sourceId?.startsWith("feed:") ? task.sourceId.slice(5) : task.id;
    const existing = suggestionEvidence.find(item => item.key === key);
    if (existing && suggested) existing.pendingTitle = task.title;
    if (capability && !existing) suggestionEvidence.push({
      capability, key, summary: task.title, pendingTitle: task.title,
      href: task.link || "/one/tasks",
    });
  }
  const selectedCoverage = allCoverage.filter(item => selectedCapabilities.includes(item.capability));
  const wanted = (task: TodoItem) => task.type === "manual" || (task.sourceAgent === "agent" && selectedCapabilities.length > 0) || Boolean(task.sourceAgent && selectedCapabilities.includes(sourceCapabilities[task.sourceAgent]!));
  const live = enabled ? pending.filter(wanted) : [];
  // Rows of a source that is still being checked, or could not be, stay as they were. A saved item always wins.
  const unsettled = (task: TodoItem) => task.sourceAgent === "calendar" ? calendarReadLoading || calendarReadError
    : task.sourceAgent === "gmail" || task.sourceAgent === "kyc" ? emailReadLoading || emailReadError || kycLoading || kycError
      : agentLoading || agentLoadError || extra.loading || extra.error;
  const savedRows = userId ? openTaskRows(userId).peek() : null;
  const known = new Set([...live, ...tasks].map(task => task.id));
  const kept = enabled ? (savedRows ?? []).filter(task => task.type !== "manual" && !known.has(task.id) && wanted(task) && unsettled(task)) : [];
  const shown = kept.length ? [...live, ...kept].sort(taskSort) : live;
  const checking = extra.loading || agentLoading || calendarReadLoading;
  const signature = enabled && (shown.length > 0 || !checking) ? JSON.stringify(shown) : null;
  useEffect(() => {
    if (signature !== null && userId) openTaskRows(userId).publish(JSON.parse(signature) as TodoItem[]);
  }, [signature, userId]);
  return {
    pending: shown,
    /** Rows from this unlock, painted until the first live answer. Null when there are none yet. */
    savedRows, agentFeed, retryKyc, calendar, upcoming,
    agentLoadError, agentLoading: enabled && agentLoading, calendarReadLoading, calendarReadError, emailReadError, emailReadLoading,
    evidence: suggestionEvidence.filter(item => selectedCapabilities.includes(item.capability)), coverage: selectedCoverage, sourceLoading: extra.loading || agentLoading || calendarReadLoading,
    sourceError: enabled && (extra.error || selectedCoverage.some(source => source.status === "unavailable" && !(source.capability === "gmail" && emailReadLoading) && !(source.capability === "calendar" && calendarReadLoading))), refreshSources: extra.refresh,
  };
}
