"use client";

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { AppBackgroundTaskService } from "@/lib/services/app-background-task-service";
import { ROUTES } from "@/lib/navigation/routes";
import {
  GmailReceiptsService,
  type GmailConnectionStatus,
  type GmailSyncQueueResponse,
  type GmailSyncRun,
} from "@/lib/services/gmail-receipts-service";
import { getSessionItem, setSessionItem } from "@/lib/utils/session-storage";
import { trackEvent } from "@/lib/observability/client";
import {
  resolveGmailConnectionPresentation,
  sanitizeGmailUserMessage,
} from "@/lib/profile/mail-flow";
import { purgeOwnerMailCopies, snapshotMailRevision } from "@/lib/mail/mail-cache-lifecycle";
import { clearCachedGmailReceipts } from "@/lib/profile/gmail-receipts-cache";
import { OwnerPodError } from "@/lib/services/owner-pod-crypto";
import { knownConnectorCustody } from "@/lib/one/connector-custody";

const STORAGE_KEY = "kai_gmail_connector_cache_v1";
const STATUS_TTL_MS = 5 * 60 * 1000;
const ACTIVE_STATUS_TTL_MS = 30 * 1000;
const STATUS_FAILURE_RETRY_COOLDOWN_MS = 30 * 1000;
const RUN_POLL_BASE_MS = 2_000;
const RUN_POLL_MAX_MS = 15_000;
const RUN_POLL_MAX_ATTEMPTS = 18;
const RUN_POLL_MAX_ELAPSED_MS = 2 * 60 * 1000;

type GmailConnectorTaskKind =
  | "gmail_bootstrap"
  | "gmail_manual_sync"
  | "gmail_backfill";

interface PersistedGmailConnectorState {
  version: 1;
  entries: Record<string, GmailConnectorEntry>;
}

interface GmailConnectorEntry {
  status: GmailConnectionStatus | null;
  statusFetchedAt: number | null;
  statusError: string | null;
  /** Memory-only backoff after an automatic status request fails. */
  statusRetryNotBefore: number | null;
  syncRun: GmailSyncRun | null;
  syncRunFetchedAt: number | null;
  activeRunId: string | null;
  activeTaskId: string | null;
  activeTaskKind: GmailConnectorTaskKind | null;
  activeTaskRouteHref: string | null;
  suppressedRunId: string | null;
  isRefreshing: boolean;
  /** Memory-only marker for an in-flight direct OAuth callback. */
  isOAuthCompletionPending: boolean;
  isPolling: boolean;
  pollAttempts: number;
}

export interface GmailConnectorView {
  status: GmailConnectionStatus | null;
  syncRun: GmailSyncRun | null;
  statusError: string | null;
  loadingStatus: boolean;
  oauthCompletionPending: boolean;
  refreshingStatus: boolean;
  syncingRun: boolean;
  isStale: boolean;
  activeRunId: string | null;
  activeTaskId: string | null;
  activeTaskKind: GmailConnectorTaskKind | null;
  activeTaskRouteHref: string | null;
  presentation: ReturnType<typeof resolveGmailConnectionPresentation>;
}

export interface UseGmailConnectorStatusOptions {
  userId: string | null | undefined;
  idTokenProvider?: (() => Promise<string>) | null;
  enabled?: boolean;
  routeHref?: string | null;
  refreshKey?: string;
  onSyncComplete?: (status: GmailConnectionStatus) => void;
}

export interface UseGmailConnectorStatusResult {
  status: GmailConnectionStatus | null;
  syncRun: GmailSyncRun | null;
  presentation: ReturnType<typeof resolveGmailConnectionPresentation>;
  loadingStatus: boolean;
  oauthCompletionPending: boolean;
  refreshingStatus: boolean;
  syncingRun: boolean;
  isStale: boolean;
  statusError: string | null;
  refreshStatus: (options?: {
    force?: boolean;
    /** Reconcile with Gmail instead of reading the persisted connector state. */
    reconcile?: boolean;
  }) => Promise<GmailConnectionStatus | null>;
  disconnectGmail: () => Promise<GmailConnectionStatus | null>;
  syncNow: () => Promise<GmailSyncQueueResponse | null>;
  seedStatus: (status: GmailConnectionStatus) => void;
}

type Listener = () => void;

const listeners = new Set<Listener>();
const entries = new Map<string, GmailConnectorEntry>();
const connectorStatusEpochs = new Map<string, number>();
const connectorViewCache = new Map<
  string,
  {
    entry: GmailConnectorEntry | null;
    view: GmailConnectorView;
  }
>();
const inflightStatusRequests = new Map<
  string,
  Promise<GmailConnectionStatus | null>
>();
const queuedStatusRequests = new Map<string, Parameters<typeof fetchStatusFromNetwork>[0]>();
const trailingStatusOwners = new Set<string>();
const inflightRunPollers = new Map<string, AbortController>();
let activeConnectorOwnerId: string | null = null;

function trackGmailSyncOutcomeForOwner(
  userId: string,
  fields: { action: "complete" | "poll"; result: "success" | "expected_error" | "error" },
): void {
  if (activeConnectorOwnerId !== userId) return;
  trackEvent("gmail_sync_result", fields);
}
const inflightBootstrapStatusPollers = new Map<string, AbortController>();

const EMPTY_CONNECTOR_VIEW: GmailConnectorView = {
  status: null,
  syncRun: null,
  statusError: null,
  loadingStatus: false,
  oauthCompletionPending: false,
  refreshingStatus: false,
  syncingRun: false,
  isStale: true,
  activeRunId: null,
  activeTaskId: null,
  activeTaskKind: null,
  activeTaskRouteHref: null,
  presentation: resolveGmailConnectionPresentation({
    status: null,
    loading: false,
    errorText: null,
  }),
};

function nowMs(): number {
  return Date.now();
}

function nowIso(): string {
  return new Date().toISOString();
}

function isTerminalRunStatus(value: unknown): boolean {
  const status = String(value || "").trim();
  return status === "completed" || status === "failed" || status === "canceled";
}

function hasActiveRun(run: GmailSyncRun | null | undefined): boolean {
  if (!run) return false;
  return run.status === "queued" || run.status === "running";
}

function syncRunStatusRank(run: GmailSyncRun): number {
  switch (run.status) {
    case "queued":
      return 1;
    case "running":
      return 2;
    case "completed":
    case "failed":
    case "canceled":
      return 3;
  }
}

/**
 * The status endpoint and focused run poll can arrive out of order. Keep a
 * same-run presentation monotonic so a lagging status response cannot make
 * verified counters (or a terminal state) jump backwards in the UI.
 */
function mergeSameRunProgress(
  current: GmailSyncRun | null | undefined,
  incoming: GmailSyncRun | null,
): GmailSyncRun | null {
  if (!incoming || !current || current.run_id !== incoming.run_id) {
    return incoming;
  }

  const currentRank = syncRunStatusRank(current);
  const incomingRank = syncRunStatusRank(incoming);
  const terminalSource =
    currentRank === 3 && incomingRank < 3 ? current : incoming;

  return {
    ...current,
    ...incoming,
    status: incomingRank >= currentRank ? incoming.status : current.status,
    listed_count: Math.max(current.listed_count || 0, incoming.listed_count || 0),
    filtered_count: Math.max(
      current.filtered_count || 0,
      incoming.filtered_count || 0,
    ),
    synced_count: Math.max(current.synced_count || 0, incoming.synced_count || 0),
    extracted_count: Math.max(
      current.extracted_count || 0,
      incoming.extracted_count || 0,
    ),
    duplicates_dropped: Math.max(
      current.duplicates_dropped || 0,
      incoming.duplicates_dropped || 0,
    ),
    extraction_success_rate: Math.max(
      current.extraction_success_rate || 0,
      incoming.extraction_success_rate || 0,
    ),
    started_at: current.started_at || incoming.started_at || null,
    completed_at:
      terminalSource.completed_at || current.completed_at || incoming.completed_at || null,
    error_message:
      terminalSource.error_message || incoming.error_message || current.error_message || null,
  };
}

function isPassiveBackfillRun(run: GmailSyncRun | null | undefined): boolean {
  return hasActiveRun(run) && deriveConnectorTaskKind(run) === "gmail_backfill";
}

function hasBlockingRun(run: GmailSyncRun | null | undefined): boolean {
  return hasActiveRun(run) && !isPassiveBackfillRun(run);
}

function deriveConnectorTaskKind(
  run: GmailSyncRun | null | undefined,
): GmailConnectorTaskKind {
  const syncMode = String(run?.sync_mode || "")
    .trim()
    .toLowerCase();
  if (syncMode === "bootstrap" || syncMode === "recovery")
    return "gmail_bootstrap";
  if (syncMode === "backfill") return "gmail_backfill";
  const triggerSource = String(run?.trigger_source || "")
    .trim()
    .toLowerCase();
  if (triggerSource === "connect") return "gmail_bootstrap";
  if (triggerSource === "user_manual") return "gmail_manual_sync";
  if (
    triggerSource === "auto_daily" ||
    triggerSource === "backfill" ||
    triggerSource === "scheduled" ||
    triggerSource === "background" ||
    triggerSource === "system" ||
    syncMode === "recent" ||
    syncMode === "incremental"
  ) {
    return "gmail_backfill";
  }
  return "gmail_manual_sync";
}

function deriveSyncStateFromRun(
  run: GmailSyncRun | null | undefined,
): GmailConnectionStatus["sync_state"] {
  if (!run || !hasActiveRun(run)) return "idle";
  const kind = deriveConnectorTaskKind(run);
  if (kind === "gmail_backfill") return "backfill_running";
  if (kind === "gmail_bootstrap") return "bootstrap_running";
  return "syncing";
}

function normalizeConnectorSyncState(
  status: GmailConnectionStatus,
  latestRun: GmailSyncRun | null,
): GmailConnectionStatus["sync_state"] {
  const runState = deriveSyncStateFromRun(latestRun);
  if (runState !== "idle") return runState;

  const explicitState = status.sync_state || null;
  if (
    explicitState === "backfill_running" ||
    explicitState === "bootstrap_running" ||
    explicitState === "syncing" ||
    explicitState === "incremental_running"
  ) {
    // OAuth completion intentionally returns before the queued bootstrap run
    // may be visible. Do not downgrade that persisted state to idle.
    return latestRun ? "idle" : explicitState;
  }

  return explicitState || "idle";
}

function deriveTaskTitle(kind: GmailConnectorTaskKind): string {
  if (kind === "gmail_bootstrap") return "Scanning Mail in the background";
  if (kind === "gmail_backfill") return "Fetching older mail";
  return "Updating Mail";
}

function deriveTaskDescription(
  kind: GmailConnectorTaskKind,
  run: GmailSyncRun | null,
): string {
  if (run?.status === "queued") {
    return "One is getting the Mail sync ready. You can keep using the app.";
  }
  if (run?.status === "failed") {
    return sanitizeGmailUserMessage(run.error_message, {
      fallback:
        "We couldn't update your mail. Please try again in a moment.",
      authFallback: "Reconnect Gmail to keep using it.",
    });
  }
  if (kind === "gmail_bootstrap") {
    return "One is checking your recent mail in the background.";
  }
  if (kind === "gmail_backfill") {
    return "One is getting older mail in the background.";
  }
  return "One is updating Mail in the background.";
}

function readPersistedState(): Record<string, GmailConnectorEntry> {
  const raw = getSessionItem(STORAGE_KEY);
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as Partial<PersistedGmailConnectorState>;
    if (
      parsed.version !== 1 ||
      !parsed.entries ||
      typeof parsed.entries !== "object"
    ) {
      return {};
    }

    const nextEntries: Record<string, GmailConnectorEntry> = {};
    for (const [userId, value] of Object.entries(parsed.entries)) {
      if (!userId.trim() || !value || typeof value !== "object") continue;
      nextEntries[userId] = {
        status: value.status || null,
        statusFetchedAt:
          typeof value.statusFetchedAt === "number"
            ? value.statusFetchedAt
            : null,
        statusError:
          typeof value.statusError === "string" ? value.statusError : null,
        statusRetryNotBefore: null,
        syncRun: value.syncRun || null,
        syncRunFetchedAt:
          typeof value.syncRunFetchedAt === "number"
            ? value.syncRunFetchedAt
            : null,
        activeRunId:
          typeof value.activeRunId === "string" ? value.activeRunId : null,
        activeTaskId:
          typeof value.activeTaskId === "string" ? value.activeTaskId : null,
        activeTaskKind:
          value.activeTaskKind === "gmail_bootstrap" ||
          value.activeTaskKind === "gmail_manual_sync" ||
          value.activeTaskKind === "gmail_backfill"
            ? value.activeTaskKind
            : null,
        activeTaskRouteHref:
          typeof value.activeTaskRouteHref === "string"
            ? value.activeTaskRouteHref
            : null,
        suppressedRunId:
          typeof value.suppressedRunId === "string"
            ? value.suppressedRunId
            : null,
        isRefreshing: false,
        isOAuthCompletionPending: false,
        isPolling: false,
        pollAttempts: 0,
      };
    }
    return nextEntries;
  } catch {
    return {};
  }
}

function toPersistedEntry(entry: GmailConnectorEntry): GmailConnectorEntry {
  return {
    ...entry,
    statusRetryNotBefore: null,
    isRefreshing: false,
    isOAuthCompletionPending: false,
    isPolling: false,
    pollAttempts: 0,
  };
}

function persistState(): void {
  const payload: PersistedGmailConnectorState = {
    version: 1,
    entries: Object.fromEntries(
      Array.from(entries.entries()).map(([userId, entry]) => [
        userId,
        toPersistedEntry(entry),
      ]),
    ),
  };
  setSessionItem(STORAGE_KEY, JSON.stringify(payload));
}

function getOrCreateEntry(userId: string): GmailConnectorEntry {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) {
    throw new Error("Missing Mail user id.");
  }

  const existing = entries.get(normalizedUserId);
  if (existing) return existing;

  const hydrated = readPersistedState()[normalizedUserId];
  const created: GmailConnectorEntry = hydrated || {
    status: null,
    statusFetchedAt: null,
    statusError: null,
    statusRetryNotBefore: null,
    syncRun: null,
    syncRunFetchedAt: null,
    activeRunId: null,
    activeTaskId: null,
    activeTaskKind: null,
    activeTaskRouteHref: null,
    suppressedRunId: null,
    isRefreshing: false,
    isOAuthCompletionPending: false,
    isPolling: false,
    pollAttempts: 0,
  };
  entries.set(normalizedUserId, created);
  return created;
}

function emit(): void {
  persistState();
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn("[gmail-connector-store] listener error:", error);
    }
  }
}

function updateEntry(
  userId: string,
  next: Partial<GmailConnectorEntry>,
): GmailConnectorEntry {
  const entry = getOrCreateEntry(userId);
  const merged: GmailConnectorEntry = {
    ...entry,
    ...next,
  };
  entries.set(userId, merged);
  emit();
  return merged;
}

function isStatusFresh(entry: GmailConnectorEntry, force = false): boolean {
  if (force) return false;
  if (!entry.status || !entry.statusFetchedAt) return false;
  const ageMs = nowMs() - entry.statusFetchedAt;
  const queuedBootstrapWithoutRun =
    !entry.syncRun &&
    (entry.status?.bootstrap_state === "queued" ||
      entry.status?.bootstrap_state === "running" ||
      entry.status?.sync_state === "bootstrap_running");
  const ttlMs = hasActiveRun(entry.syncRun) || queuedBootstrapWithoutRun
    ? ACTIVE_STATUS_TTL_MS
    : STATUS_TTL_MS;
  return ageMs <= ttlMs;
}

function isStatusRetryCoolingDown(
  entry: GmailConnectorEntry,
  force = false,
): boolean {
  return (
    !force &&
    typeof entry.statusRetryNotBefore === "number" &&
    entry.statusRetryNotBefore > nowMs()
  );
}

function statusErrorMessage(error: unknown, fallback: string): string {
  return sanitizeGmailUserMessage(error, { fallback });
}

function taskIdForRun(runId: string, kind: GmailConnectorTaskKind): string {
  return `gmail_${kind}_${runId}`;
}

function syncTaskRouteHref(routeHref?: string | null): string {
  if (routeHref && routeHref.trim()) return routeHref.trim();
  return ROUTES.GMAIL;
}

function seedTaskFromRun(
  userId: string,
  run: GmailSyncRun,
  options?: {
    routeHref?: string | null;
    taskKind?: GmailConnectorTaskKind | null;
  },
): string | null {
  const normalizedRunId = String(run.run_id || "").trim();
  if (!normalizedRunId) return null;

  const kind = options?.taskKind || deriveConnectorTaskKind(run);
  const taskId = taskIdForRun(normalizedRunId, kind);
  const routeHref = syncTaskRouteHref(options?.routeHref);
  const description = deriveTaskDescription(kind, run);
  const metadata = {
    runId: normalizedRunId,
    triggerSource: run.trigger_source,
    syncMode: run.sync_mode || null,
    listedCount: run.listed_count || 0,
    filteredCount: run.filtered_count || 0,
    syncedCount: run.synced_count || 0,
    extractedCount: run.extracted_count || 0,
  };

  const existing = AppBackgroundTaskService.getTask(taskId);
  if (!existing) {
    AppBackgroundTaskService.startTask({
      userId,
      kind,
      taskId,
      title: deriveTaskTitle(kind),
      description,
      routeHref,
      metadata,
      visibility: kind === "gmail_backfill" ? "passive" : "primary",
      groupLabel: "Mail",
      autoClearAfterMs: kind === "gmail_backfill" ? 15_000 : 10_000,
    });
  } else {
    AppBackgroundTaskService.updateTask(taskId, {
      title: deriveTaskTitle(kind),
      description,
      routeHref,
      metadata,
      visibility: kind === "gmail_backfill" ? "passive" : "primary",
      groupLabel: "Mail",
    });
  }

  return taskId;
}

function finishTaskFromRun(
  taskId: string | null,
  run: GmailSyncRun,
  options?: { taskKind?: GmailConnectorTaskKind | null },
): void {
  if (!taskId) return;
  const kind = options?.taskKind || deriveConnectorTaskKind(run);
  const message = deriveTaskDescription(kind, run);
  if (run.status === "failed") {
    const safeMessage = sanitizeGmailUserMessage(run.error_message, {
      fallback:
        "We couldn't update your mail. Please try again in a moment.",
      authFallback: "Reconnect Gmail to keep using it.",
    });
    AppBackgroundTaskService.failTask(taskId, safeMessage, safeMessage);
    return;
  }
  if (run.status === "canceled") {
    AppBackgroundTaskService.cancelTask(taskId, message);
    return;
  }
  AppBackgroundTaskService.completeTask(taskId, message, {
    runId: run.run_id,
    syncMode: run.sync_mode || null,
    syncedCount: run.synced_count || 0,
    extractedCount: run.extracted_count || 0,
  });
}

async function fetchStatusFromNetwork(params: {
  userId: string;
  idToken?: string;
  trailing?: boolean;
  force?: boolean;
  reconcile?: boolean;
  routeHref?: string | null;
  idTokenProvider?: (() => Promise<string>) | null;
  onSyncComplete?: (status: GmailConnectionStatus) => void;
  pollActiveRun?: boolean;
  isCurrent?: () => boolean;
}): Promise<GmailConnectionStatus | null> {
  const normalizedUserId = String(params.userId || "").trim();
  if (!normalizedUserId) return null;

  const existingRequest = inflightStatusRequests.get(normalizedUserId);
  if (existingRequest) {
    if (params.force && !trailingStatusOwners.has(normalizedUserId)) {
      const queued = queuedStatusRequests.get(normalizedUserId);
      queuedStatusRequests.set(normalizedUserId, { ...params, reconcile: Boolean(queued?.reconcile || (params.reconcile ?? Boolean(params.force))), trailing: true });
    }
    return existingRequest;
  }

  const entry = getOrCreateEntry(normalizedUserId);
  // updateEntry replaces entry objects during normal refresh. A generation
  // fence changes only when clearConnectorStatus invalidates an old request.
  const requestEpoch = connectorStatusEpochs.get(normalizedUserId) || 0;
  const requestIsCurrent = () =>
    (connectorStatusEpochs.get(normalizedUserId) || 0) === requestEpoch &&
    (!params.isCurrent || params.isCurrent());
  if (isStatusFresh(entry, Boolean(params.force))) {
    const activeRun = entry.syncRun || entry.status?.latest_run || null;
    if (
      params.pollActiveRun !== false &&
      params.idTokenProvider &&
      activeRun &&
      hasActiveRun(activeRun)
    ) {
      void pollSyncRun({
        userId: normalizedUserId,
        idTokenProvider: params.idTokenProvider,
        runId: activeRun.run_id,
        routeHref: params.routeHref,
        taskKind: deriveConnectorTaskKind(activeRun),
        onComplete: params.onSyncComplete,
      });
    }
    return entry.status;
  }

  // An explicit auth recovery can briefly remount this hook. Do not turn one
  // failed backend request into a retry loop; an explicit Refresh still
  // bypasses this memory-only cooldown.
  if (isStatusRetryCoolingDown(entry, Boolean(params.force))) {
    return entry.status;
  }

  updateEntry(normalizedUserId, {
    isRefreshing: true,
    statusError: null,
  });

  const shouldReconcile = params.reconcile ?? Boolean(params.force);
  let request: Promise<GmailConnectionStatus | null>;
  let resolvedToken = params.idToken ?? "";
  const acquireToken = async () => {
    let timer: ReturnType<typeof setTimeout>;
    try { return await Promise.race([Promise.resolve().then(() => params.idTokenProvider?.() ?? ""),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Gmail connection check timed out.")), 10_000); })]); }
    finally { clearTimeout(timer!); }
  };
  if (params.trailing) trailingStatusOwners.add(normalizedUserId);
  request = Promise.resolve().then(async () => {
    resolvedToken ||= await acquireToken();
    if (!requestIsCurrent()) return null;
    const statusParams = { idToken: resolvedToken, userId: normalizedUserId };
    return shouldReconcile ? GmailReceiptsService.reconcile(statusParams)
      : GmailReceiptsService.getStatus({ ...statusParams, force: params.force });
  })
    .then((status) => {
      if (!requestIsCurrent() || !status) return null;
      primeConnectorStatus({
        userId: normalizedUserId,
        status,
        routeHref: params.routeHref,
        source: "status",
        idTokenProvider:
          params.pollActiveRun === false
            ? null
            : params.idTokenProvider || null,
        onSyncComplete: params.onSyncComplete,
      });
      return status;
    })
    .catch(async (error) => {
      if (!requestIsCurrent()) return null;
      if (shouldReconcile && resolvedToken) {
        try {
          const fallbackStatus = await GmailReceiptsService.getStatus({
            idToken: resolvedToken,
            userId: normalizedUserId,
            force: params.force,
          });
          if (!requestIsCurrent()) return null;
          primeConnectorStatus({
            userId: normalizedUserId,
            status: fallbackStatus,
            routeHref: params.routeHref,
            source: "status",
            idTokenProvider:
              params.pollActiveRun === false
                ? null
                : params.idTokenProvider || null,
            onSyncComplete: params.onSyncComplete,
          });
          return fallbackStatus;
        } catch (fallbackError) {
          error = fallbackError;
        }
      }

      if (!requestIsCurrent()) return null;

      if (error instanceof OwnerPodError && error.code === "POD_ENROLLMENT_REQUIRES_OWNER_SESSION") {
        console.warn("[gmail-connector-store] Mail status requires an owner session.");
      } else {
        console.error("[gmail-connector-store] Failed to refresh Gmail status:", error);
      }
      const nextError = statusErrorMessage(
        error,
        "We couldn't check your Gmail connection right now. Please try again in a moment.",
      );
      updateEntry(normalizedUserId, {
        statusError: nextError,
        statusRetryNotBefore: nowMs() + STATUS_FAILURE_RETRY_COOLDOWN_MS,
      });
      return entry.status;
    })
    .then(async status => {
      const queued = queuedStatusRequests.get(normalizedUserId);
      if (queued && requestIsCurrent() && !params.trailing) {
        queuedStatusRequests.delete(normalizedUserId);
        if (inflightStatusRequests.get(normalizedUserId) === request) inflightStatusRequests.delete(normalizedUserId);
        return fetchStatusFromNetwork(queued);
      }
      return status;
    })
    .finally(() => {
      if (params.trailing) trailingStatusOwners.delete(normalizedUserId);
      if (inflightStatusRequests.get(normalizedUserId) === request) {
        inflightStatusRequests.delete(normalizedUserId);
        if (requestIsCurrent()) {
          updateEntry(normalizedUserId, { isRefreshing: false });
        }
      }
    });

  inflightStatusRequests.set(normalizedUserId, request);
  return request;
}

function shouldPollQueuedBootstrap(status: GmailConnectionStatus): boolean {
  if (!status.connected || status.latest_run) return false;
  return (
    status.bootstrap_state === "queued" ||
    status.bootstrap_state === "running" ||
    status.sync_state === "bootstrap_running"
  );
}

/**
 * OAuth can commit its connection before a different database read observes
 * the bootstrap run. Poll the persisted status briefly; this never invokes
 * reconciliation or Gmail provider work and stops as soon as a run appears.
 */
async function pollQueuedBootstrapStatus(params: {
  userId: string;
  idTokenProvider: () => Promise<string>;
  routeHref?: string | null;
  onSyncComplete?: (status: GmailConnectionStatus) => void;
}): Promise<void> {
  const userId = String(params.userId || "").trim();
  if (!userId || inflightBootstrapStatusPollers.has(userId)) return;

  const controller = new AbortController();
  inflightBootstrapStatusPollers.set(userId, controller);
  try {
    for (
      let attempt = 0;
      attempt < 8 && !controller.signal.aborted;
      attempt += 1
    ) {
      await new Promise<void>((resolve) => {
        const timeoutId = window.setTimeout(() => {
          window.clearTimeout(timeoutId);
          resolve();
        }, RUN_POLL_BASE_MS);
      });
      if (controller.signal.aborted) return;

      const status = await GmailReceiptsService.getStatus({
        idToken: await params.idTokenProvider(),
        userId,
      });
      if (controller.signal.aborted) return;
      primeConnectorStatus({
        userId,
        status,
        routeHref: params.routeHref,
        source: "status",
        idTokenProvider: params.idTokenProvider,
        onSyncComplete: params.onSyncComplete,
      });
      if (!shouldPollQueuedBootstrap(status)) return;
    }
  } catch (error) {
    // OAuth succeeded; do not overwrite its usable state with a transient
    // handoff read failure. A future explicit refresh will retry it.
    console.warn("[gmail-connector-store] queued bootstrap status poll failed:", error);
  } finally {
    inflightBootstrapStatusPollers.delete(userId);
  }
}

async function pollSyncRun(params: {
  userId: string;
  idTokenProvider: () => Promise<string>;
  runId: string;
  routeHref?: string | null;
  taskKind?: GmailConnectorTaskKind | null;
  onComplete?: (status: GmailConnectionStatus) => void;
}): Promise<void> {
  const normalizedUserId = String(params.userId || "").trim();
  const normalizedRunId = String(params.runId || "").trim();
  if (!normalizedUserId || !normalizedRunId) return;

  const existingController = inflightRunPollers.get(normalizedUserId);
  if (existingController && !existingController.signal.aborted) {
    return;
  }

  const controller = new AbortController();
  inflightRunPollers.set(normalizedUserId, controller);
  updateEntry(normalizedUserId, {
    activeRunId: normalizedRunId,
    activeTaskKind: params.taskKind || null,
    isPolling: true,
    pollAttempts: 0,
  });

  let attempt = 0;
  const startedAtMs = nowMs();
  let handoffRunId: string | null = null;
  let handoffTaskKind: GmailConnectorTaskKind | null = null;
  let shouldStopPolling = false;
  try {
    while (!controller.signal.aborted && !shouldStopPolling) {
      attempt += 1;
      const elapsedMs = nowMs() - startedAtMs;
      if (
        attempt > RUN_POLL_MAX_ATTEMPTS ||
        elapsedMs >= RUN_POLL_MAX_ELAPSED_MS
      ) {
        let refreshed: GmailConnectionStatus | null = null;
        try {
          const idToken = await params.idTokenProvider();
          if (controller.signal.aborted) return;
          refreshed = await fetchStatusFromNetwork({
            userId: normalizedUserId,
            idToken,
            force: true,
            routeHref: params.routeHref,
          idTokenProvider: null,
          pollActiveRun: false,
          isCurrent: () =>
            inflightRunPollers.get(normalizedUserId) === controller &&
            !controller.signal.aborted,
        });
        } catch (refreshError) {
          if (controller.signal.aborted) return;
          console.warn(
            "[gmail-connector-store] Failed to refresh Gmail status after poll timeout:",
            refreshError,
          );
        }
        if (controller.signal.aborted) {
          return;
        }
        const finalRun = refreshed?.latest_run;
        if (
          refreshed &&
          finalRun?.run_id === normalizedRunId &&
          isTerminalRunStatus(finalRun.status)
        ) {
          trackGmailSyncOutcomeForOwner(normalizedUserId, {
            action: "complete",
            result:
              finalRun.status === "completed"
                ? "success"
                : finalRun.status === "canceled"
                  ? "expected_error"
                  : "error",
          });
          params.onComplete?.(refreshed);
          updateEntry(normalizedUserId, { isPolling: false });
        } else {
          // The provider run may still be active, but this client can no longer
          // observe a terminal result within the bounded polling window. Record
          // the polling failure once; never mislabel the underlying sync itself.
          trackGmailSyncOutcomeForOwner(normalizedUserId, {
            action: "poll",
            result: "error",
          });
          updateEntry(normalizedUserId, {
            activeRunId: null,
            activeTaskId: null,
            activeTaskKind: null,
            suppressedRunId: normalizedRunId,
            isPolling: false,
          });
        }
        shouldStopPolling = true;
        continue;
      }

      updateEntry(normalizedUserId, { pollAttempts: attempt });
      const idToken = await params.idTokenProvider();
      const payload = await GmailReceiptsService.getSyncRun({
        idToken,
        userId: normalizedUserId,
        runId: normalizedRunId,
      });
      if (controller.signal.aborted) return;

      const run = mergeSameRunProgress(
        getOrCreateEntry(normalizedUserId).syncRun,
        payload.run,
      );
      if (!run) return;
      const taskKind = params.taskKind || deriveConnectorTaskKind(run);
      const taskId = seedTaskFromRun(normalizedUserId, run, {
        routeHref: params.routeHref,
        taskKind,
      });

      updateEntry(normalizedUserId, {
        syncRun: run,
        syncRunFetchedAt: nowMs(),
        activeRunId: hasActiveRun(run) ? normalizedRunId : null,
        activeTaskId: taskId,
        activeTaskKind: taskKind,
        suppressedRunId:
          run.run_id === normalizedRunId && hasActiveRun(run)
            ? null
            : undefined,
      });

      if (isTerminalRunStatus(run.status)) {
        trackGmailSyncOutcomeForOwner(normalizedUserId, {
          action: "complete",
          result:
            run.status === "completed"
              ? "success"
              : run.status === "canceled"
                ? "expected_error"
                : "error",
        });
        finishTaskFromRun(taskId, run, { taskKind });
        updateEntry(normalizedUserId, {
          isPolling: false,
        });
        try {
          const refreshed = await fetchStatusFromNetwork({
            userId: normalizedUserId,
            idToken,
            force: true,
            routeHref: params.routeHref,
            idTokenProvider: params.idTokenProvider,
            pollActiveRun: false,
          });
          if (refreshed) params.onComplete?.(refreshed);
          const nextRun = refreshed?.latest_run;
          if (
            nextRun &&
            hasActiveRun(nextRun) &&
            nextRun.run_id &&
            nextRun.run_id !== normalizedRunId
          ) {
            handoffRunId = nextRun.run_id;
            handoffTaskKind = deriveConnectorTaskKind(nextRun);
          }
        } catch {
          // Status will refresh on the next navigation or explicit retry.
        }
        shouldStopPolling = true;
        continue;
      }

      const delayMs = Math.min(
        RUN_POLL_MAX_MS,
        RUN_POLL_BASE_MS * Math.max(1, attempt),
      );
      await new Promise<void>((resolve) => {
        const timeoutId = window.setTimeout(() => {
          window.clearTimeout(timeoutId);
          resolve();
        }, delayMs);
      });
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    trackGmailSyncOutcomeForOwner(normalizedUserId, {
      action: "poll",
      result: "error",
    });
    console.error(
      "[gmail-connector-store] Failed to poll Gmail sync run:",
      error,
    );
    const nextError = statusErrorMessage(
      error,
      "Something went wrong while syncing your mail messages. Please try again in a moment.",
    );
    updateEntry(normalizedUserId, {
      statusError: nextError,
    });
  } finally {
    // Cleanup is generation-scoped. A cleared poll may finish after a new
    // connection has installed its replacement controller and state.
    if (inflightRunPollers.get(normalizedUserId) === controller) {
      inflightRunPollers.delete(normalizedUserId);
      // clearConnectorStatus intentionally removes the entry. Do not recreate
      // it from cleanup after its poll controller has been aborted.
      if (!controller.signal.aborted) {
        updateEntry(normalizedUserId, { isPolling: false });
      }
    }
  }

  if (
    handoffRunId &&
    !controller.signal.aborted &&
    inflightRunPollers.get(normalizedUserId) == null
  ) {
    void pollSyncRun({
      userId: normalizedUserId,
      idTokenProvider: params.idTokenProvider,
      runId: handoffRunId,
      routeHref: params.routeHref,
      taskKind: handoffTaskKind,
      onComplete: params.onComplete,
    });
  }
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getConnectorView(
  userId: string | null | undefined,
): GmailConnectorView {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) {
    return EMPTY_CONNECTOR_VIEW;
  }

  const entry = getOrCreateEntry(normalizedUserId);
  const cached = connectorViewCache.get(normalizedUserId);
  if (cached?.entry === entry) {
    return cached.view;
  }

  const rawStatus = entry?.status || null;
  const rawSyncRun = entry?.syncRun || rawStatus?.latest_run || null;
  const syncRun = rawSyncRun;
  const activeTaskKind =
    entry?.activeTaskKind ||
    (syncRun && hasActiveRun(syncRun)
      ? deriveConnectorTaskKind(syncRun)
      : null);
  const isFresh = entry ? isStatusFresh(entry) : false;
  const isBackgroundRunStale =
    Boolean(entry?.suppressedRunId) &&
    rawSyncRun?.run_id === entry?.suppressedRunId &&
    hasActiveRun(rawSyncRun);
  const queuedBootstrapWithoutRun =
    !rawSyncRun &&
    (rawStatus?.bootstrap_state === "queued" ||
      rawStatus?.bootstrap_state === "running" ||
      rawStatus?.sync_state === "bootstrap_running");
  const view: GmailConnectorView = {
    status: rawStatus,
    syncRun,
    statusError: entry?.statusError || null,
    loadingStatus:
      Boolean(entry?.isOAuthCompletionPending) ||
      (Boolean(entry?.isRefreshing) && !rawStatus),
    oauthCompletionPending: Boolean(entry?.isOAuthCompletionPending),
    refreshingStatus: Boolean(entry?.isRefreshing) && Boolean(rawStatus),
    syncingRun: Boolean(
      (entry?.isPolling && activeTaskKind !== "gmail_backfill") ||
      hasBlockingRun(syncRun) ||
      queuedBootstrapWithoutRun,
    ),
    isStale: !isFresh || isBackgroundRunStale,
    activeRunId: entry?.activeRunId || syncRun?.run_id || null,
    activeTaskId: entry?.activeTaskId || null,
    activeTaskKind: activeTaskKind || null,
    activeTaskRouteHref: entry?.activeTaskRouteHref || null,
    presentation: resolveGmailConnectionPresentation({
      status: rawStatus,
      loading:
        Boolean(entry?.isOAuthCompletionPending) ||
        (Boolean(entry?.isRefreshing) && !rawStatus),
      errorText: entry?.statusError || null,
    }),
  };

  connectorViewCache.set(normalizedUserId, {
    entry,
    view,
  });
  return view;
}

export function primeConnectorStatus(params: {
  userId: string;
  status: GmailConnectionStatus;
  routeHref?: string | null;
  source?: "status" | "oauth_return" | "sync" | "disconnect";
  idTokenProvider?: (() => Promise<string>) | null;
  onSyncComplete?: (status: GmailConnectionStatus) => void;
}): void {
  const normalizedUserId = String(params.userId || "").trim();
  if (!normalizedUserId) return;

  const disconnected = !params.status.connected && params.status.status === "disconnected";
  if (disconnected || params.status.revoked || params.status.needs_reauth || params.status.connection_state === "needs_reauth") {
    clearCachedGmailReceipts(normalizedUserId);
  }

  const currentEntry = getOrCreateEntry(normalizedUserId);
  const latestRun = mergeSameRunProgress(
    currentEntry.syncRun,
    params.status.latest_run || null,
  );
  const shouldKeepSuppressedRun =
    Boolean(currentEntry.suppressedRunId) &&
    latestRun?.run_id === currentEntry.suppressedRunId &&
    hasActiveRun(latestRun);
  const nextTaskKind =
    latestRun && hasActiveRun(latestRun)
      ? deriveConnectorTaskKind(latestRun)
      : null;
  const nextTaskId =
    latestRun && hasActiveRun(latestRun)
      ? taskIdForRun(
          latestRun.run_id,
          nextTaskKind || deriveConnectorTaskKind(latestRun),
        )
      : null;
  if (latestRun && isTerminalRunStatus(latestRun.status)) {
    finishTaskFromRun(
      taskIdForRun(latestRun.run_id, deriveConnectorTaskKind(latestRun)),
      latestRun,
    );
  }

  updateEntry(normalizedUserId, {
    status: {
      ...params.status,
      latest_run: latestRun,
      status_refreshed_at: nowIso(),
      connection_state:
        params.status.connection_state ||
        (params.status.connected
          ? "connected"
          : params.status.revoked
            ? "needs_reauth"
            : "not_connected"),
      sync_state: normalizeConnectorSyncState(params.status, latestRun),
      bootstrap_state:
        params.source === "oauth_return" && latestRun && hasActiveRun(latestRun)
          ? "running"
          : latestRun && isTerminalRunStatus(latestRun.status)
            ? "completed"
            : params.status.bootstrap_state || null,
      watch_status: params.status.watch_status || "unknown",
      needs_reauth:
        params.status.needs_reauth ?? (params.status.revoked || false),
    },
    statusFetchedAt: nowMs(),
    statusError: null,
    statusRetryNotBefore: null,
    syncRun: latestRun,
    syncRunFetchedAt: latestRun ? nowMs() : null,
    activeRunId:
      latestRun && hasActiveRun(latestRun) && !shouldKeepSuppressedRun
        ? latestRun.run_id
        : null,
    activeTaskId: shouldKeepSuppressedRun ? null : nextTaskId,
    activeTaskKind: shouldKeepSuppressedRun ? null : nextTaskKind,
    activeTaskRouteHref: params.routeHref || null,
    suppressedRunId: shouldKeepSuppressedRun
      ? currentEntry.suppressedRunId
      : null,
    isRefreshing: false,
    isOAuthCompletionPending:
      params.source === "oauth_return"
        ? false
        : currentEntry.isOAuthCompletionPending,
  });

  if (latestRun && hasActiveRun(latestRun) && !shouldKeepSuppressedRun) {
    const taskKind = nextTaskKind || deriveConnectorTaskKind(latestRun);
    const taskId = seedTaskFromRun(normalizedUserId, latestRun, {
      routeHref: params.routeHref,
      taskKind,
    });
    updateEntry(normalizedUserId, {
      activeTaskId: taskId,
      activeTaskKind: taskKind,
      activeTaskRouteHref: params.routeHref || null,
    });
    if (params.idTokenProvider) {
      void pollSyncRun({
        userId: normalizedUserId,
        idTokenProvider: params.idTokenProvider,
        runId: latestRun.run_id,
        routeHref: params.routeHref,
        taskKind,
        onComplete: params.onSyncComplete,
      });
    }
  } else if (params.idTokenProvider && shouldPollQueuedBootstrap(params.status)) {
    void pollQueuedBootstrapStatus({
      userId: normalizedUserId,
      idTokenProvider: params.idTokenProvider,
      routeHref: params.routeHref,
      onSyncComplete: params.onSyncComplete,
    });
  }
}

/**
 * Keep a direct OAuth return out of its transitional screen while the
 * verified exchange completes. The callback code/state remain solely in the
 * in-flight component closure and this marker is never persisted.
 */
export function beginGmailOAuthCompletion(userId: string): void {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) return;
  updateEntry(normalizedUserId, {
    isOAuthCompletionPending: true,
    isRefreshing: false,
    statusError: null,
  });
}

/** Mark a direct OAuth callback as failed without exposing provider detail. */
export function failGmailOAuthCompletion(userId: string, message: string): void {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) return;
  updateEntry(normalizedUserId, {
    isOAuthCompletionPending: false,
    isRefreshing: false,
    statusError: sanitizeGmailUserMessage(message, {
      fallback: "Gmail connection could not be completed. Try again from Mail.",
    }),
  });
}

export function clearConnectorStatus(userId: string): void {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) return;
  connectorStatusEpochs.set(
    normalizedUserId,
    (connectorStatusEpochs.get(normalizedUserId) || 0) + 1,
  );
  entries.delete(normalizedUserId);
  connectorViewCache.delete(normalizedUserId);
  inflightStatusRequests.delete(normalizedUserId);
  queuedStatusRequests.delete(normalizedUserId);
  trailingStatusOwners.delete(normalizedUserId);
  const controller = inflightRunPollers.get(normalizedUserId);
  controller?.abort();
  inflightRunPollers.delete(normalizedUserId);
  const bootstrapController = inflightBootstrapStatusPollers.get(normalizedUserId);
  bootstrapController?.abort();
  inflightBootstrapStatusPollers.delete(normalizedUserId);
  emit();
}

export function useGmailConnectorStatus(
  options: UseGmailConnectorStatusOptions,
): UseGmailConnectorStatusResult {
  const normalizedUserId = String(options.userId || "").trim() || null;
  useEffect(() => {
    activeConnectorOwnerId = normalizedUserId;
    return () => {
      if (activeConnectorOwnerId === normalizedUserId) {
        activeConnectorOwnerId = null;
      }
    };
  }, [normalizedUserId]);
  const snapshot = useSyncExternalStore(
    subscribe,
    () => getConnectorView(normalizedUserId),
    () => getConnectorView(normalizedUserId),
  );
  const idTokenProviderRef = useRef(options.idTokenProvider || null);
  const onSyncCompleteRef = useRef(options.onSyncComplete);
  useEffect(() => {
    idTokenProviderRef.current = options.idTokenProvider || null;
  }, [options.idTokenProvider]);
  useEffect(() => {
    onSyncCompleteRef.current = options.onSyncComplete;
  }, [options.onSyncComplete]);

  const routeHref = options.routeHref || ROUTES.GMAIL;
  const enabled = options.enabled !== false && Boolean(normalizedUserId);
  const refreshKey = options.refreshKey || "";

  const refreshStatus = useCallback(
    async (refreshOptions?: { force?: boolean; reconcile?: boolean }) => {
      const provider = idTokenProviderRef.current;
      if (!enabled || !normalizedUserId || !provider) {
        return getConnectorView(normalizedUserId).status;
      }
      return fetchStatusFromNetwork({
        userId: normalizedUserId,
        force: refreshOptions?.force,
        reconcile: refreshOptions?.reconcile,
        routeHref,
        idTokenProvider: provider,
        onSyncComplete: onSyncCompleteRef.current,
      });
    },
    [enabled, normalizedUserId, routeHref],
  );

  const disconnectGmail = useCallback(async () => {
    const provider = idTokenProviderRef.current;
    if (!enabled || !normalizedUserId || !provider) return null;
    // Stop every receipt sync (Mail page, chat, background) first, so none reads Mail or saves receipts after this.
    clearCachedGmailReceipts(normalizedUserId);
    const idToken = await provider();
    const before = snapshotMailRevision();
    const next = await GmailReceiptsService.disconnect({ idToken, userId: normalizedUserId });
    // Private Gmail already announces the grant change. Shared disconnects do not.
    if (before === snapshotMailRevision()) purgeOwnerMailCopies(normalizedUserId);
    clearConnectorStatus(normalizedUserId);
    primeConnectorStatus({ userId: normalizedUserId, status: next, routeHref, source: "disconnect" });
    return next;
  }, [enabled, normalizedUserId, routeHref]);

  const syncNow = useCallback(async () => {
    const provider = idTokenProviderRef.current;
    if (!enabled || !normalizedUserId || !provider) return null;
    const idToken = await provider();
    const response = await GmailReceiptsService.syncNow({
      idToken,
      userId: normalizedUserId,
    });

    const existingStatus = getConnectorView(normalizedUserId).status;
    const nextRun = response.run || existingStatus?.latest_run || null;
    if (nextRun) {
      primeConnectorStatus({
        userId: normalizedUserId,
        status: {
          ...(existingStatus || {
            configured: true,
            connected: true,
            status: "connected",
            scope_csv: "",
            auto_sync_enabled: true,
            revoked: false,
          }),
          latest_run: nextRun,
          last_sync_status: nextRun.status,
          connection_state: "connected",
          sync_state: deriveSyncStateFromRun(nextRun),
          bootstrap_state:
            deriveConnectorTaskKind(nextRun) === "gmail_bootstrap"
              ? "running"
              : "completed",
          needs_reauth: false,
          status_refreshed_at: nowIso(),
        },
        routeHref,
        source: "sync",
        idTokenProvider: provider,
        onSyncComplete: onSyncCompleteRef.current,
      });
    } else {
      void refreshStatus({ force: true });
    }

    return response;
  }, [enabled, normalizedUserId, refreshStatus, routeHref]);

  useEffect(() => {
    const provider = idTokenProviderRef.current;
    if (!enabled || !normalizedUserId || !provider) return;
    void refreshStatus({ force: false });
  }, [enabled, normalizedUserId, refreshKey, refreshStatus]);

  useEffect(() => {
    if (!enabled || !normalizedUserId || typeof window === "undefined") return;
    const onPrivateGrantsChanged = (event: Event) => {
      if (knownConnectorCustody(normalizedUserId) === true) return;
      const detail = (event as CustomEvent<{ connector?: string }>).detail;
      if (detail?.connector && detail.connector !== "gmail") return;
      void refreshStatus({ force: true });
    };
    window.addEventListener("one:private-mail-grants-changed", onPrivateGrantsChanged);
    window.addEventListener("one:private-google-connector-changed", onPrivateGrantsChanged);
    return () => {
      window.removeEventListener("one:private-mail-grants-changed", onPrivateGrantsChanged);
      window.removeEventListener("one:private-google-connector-changed", onPrivateGrantsChanged);
    };
  }, [enabled, normalizedUserId, refreshStatus]);

  const presentation = useMemo(
    () =>
      resolveGmailConnectionPresentation({
        status: snapshot.status,
        loading: snapshot.loadingStatus,
        errorText:
          snapshot.statusError && !snapshot.status?.connected
            ? snapshot.statusError
            : null,
      }),
    [snapshot.loadingStatus, snapshot.status, snapshot.statusError],
  );

  return {
    status: snapshot.status,
    syncRun: snapshot.syncRun,
    presentation,
    loadingStatus: snapshot.loadingStatus,
    oauthCompletionPending: snapshot.oauthCompletionPending,
    refreshingStatus: snapshot.refreshingStatus,
    syncingRun: snapshot.syncingRun,
    isStale: snapshot.isStale,
    statusError: snapshot.statusError,
    refreshStatus,
    disconnectGmail,
    syncNow,
    seedStatus: useCallback(
      (status: GmailConnectionStatus) => {
        if (!normalizedUserId) return;
        primeConnectorStatus({
          userId: normalizedUserId,
          status,
          routeHref,
          source: "oauth_return",
          idTokenProvider: idTokenProviderRef.current,
          onSyncComplete: onSyncCompleteRef.current,
        });
      },
      [normalizedUserId, routeHref],
    ),
  };
}

// Hydrate the module cache once on load so transitions between profile screens stay instant.
if (typeof window !== "undefined") {
  const hydrated = readPersistedState();
  for (const [userId, entry] of Object.entries(hydrated)) {
    entries.set(userId, entry);
  }
  const invalidatePrivateGmailCache = (event: Event) => {
    const detail = (event as CustomEvent<{ connector?: string }>).detail;
    if (detail?.connector && detail.connector !== "gmail") return;
    let mutated = false;
    for (const [uid, entry] of entries.entries()) {
      entries.set(uid, {
        ...entry,
        statusFetchedAt: null,
        statusRetryNotBefore: null,
      });
      connectorViewCache.delete(uid);
      mutated = true;
    }
    if (mutated) {
      try {
        setSessionItem(
          STORAGE_KEY,
          JSON.stringify({
            version: 1,
            entries: Object.fromEntries(entries.entries()),
          } satisfies PersistedGmailConnectorState),
        );
      } catch {
        // Ignore session storage errors.
      }
      emit();
    }
  };
  window.addEventListener("one:private-mail-grants-changed", invalidatePrivateGmailCache);
  window.addEventListener("one:private-google-connector-changed", invalidatePrivateGmailCache);
}
