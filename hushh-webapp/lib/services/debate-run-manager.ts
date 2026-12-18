"use client";

import { buildDecisionHistoryRawCard } from "@/lib/finance/decision-history-record";

import { ApiService } from "@/lib/services/api-service";
import { consumeCanonicalKaiStream } from "@/lib/streaming/finance-stream-client";
import type { KaiStreamEnvelope } from "@/lib/streaming/finance-stream-types";
import {
  KaiHistoryService,
  type AnalysisHistoryEntry,
} from "@/lib/services/finance-history-service";
import { enforceMinimumRetryDelayMs } from "@/lib/runtime/retry-delay";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { subscribeDurableOwnerReset } from "@/lib/services/secure-durable-resource-service";
import {
  getLocalItem,
  getSessionItem,
  removeLocalItem,
  setLocalItem,
  setSessionItem,
} from "@/lib/utils/session-storage";

const RUN_MANAGER_STORAGE_KEY = "kai_debate_run_manager_v1";
const RUN_MANAGER_SESSION_KEY = "kai_debate_session_id_v1";
/**
 * Where the running debate can be found again after the page's session
 * storage is gone: a native WebView reload (native session keys are purged on
 * every boot), a relaunched app, or a reopened tab. Opaque identifiers only;
 * the debate itself is never stored, it is replayed by the backend. Kept only
 * while a run is live and bounded by a TTL; the backend stays the authority.
 */
const RUN_REATTACH_POINTER_KEY = "kai_debate_reattach_v1";
const RUN_REATTACH_POINTER_TTL_MS = 30 * 60 * 1000;
const RETRY_DELAYS_MS = [750, 2000, 4500].map(enforceMinimumRetryDelayMs);
const STREAM_RECONNECT_MESSAGE =
  "Live updates paused. Reopen Analysis to reconnect.";

export type DebateRunStatus = "running" | "completed" | "failed" | "canceled";
export type DebateTaskPersistenceState =
  "none" | "pending" | "saved" | "failed";
export type DebateRunStreamState = "connected" | "reconnecting" | "paused";

export interface DebateRunTask {
  runId: string;
  userId: string;
  debateSessionId: string;
  ticker: string;
  pickSource?: string;
  pickSourceLabel?: string;
  pickSourceKind?: string;
  status: DebateRunStatus;
  startedAt: string;
  completedAt: string | null;
  updatedAt: string;
  latestCursor: number;
  streamState: DebateRunStreamState;
  streamMessage: string | null;
  persistenceState: DebateTaskPersistenceState;
  persistenceError: string | null;
  dismissedAt: string | null;
  finalDecision: {
    decision: string;
    confidence: number;
    finalStatement: string;
  } | null;
}

export interface DebateRunManagerState {
  debateSessionId: string;
  tasks: DebateRunTask[];
  activeRunId: string | null;
}

interface PersistedDebateRunManagerState {
  version: 1;
  debateSessionId: string;
  tasks: DebateRunTask[];
}

interface RunReattachPointer {
  version: 1;
  debateSessionId: string;
  runId: string;
  expiresAt: number;
}

function readReattachPointer(): RunReattachPointer | null {
  const raw = getLocalItem(RUN_REATTACH_POINTER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RunReattachPointer>;
    if (
      parsed.version !== 1 ||
      typeof parsed.debateSessionId !== "string" ||
      !parsed.debateSessionId.trim() ||
      typeof parsed.runId !== "string" ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt <= Date.now()
    ) {
      removeLocalItem(RUN_REATTACH_POINTER_KEY);
      return null;
    }
    return parsed as RunReattachPointer;
  } catch {
    removeLocalItem(RUN_REATTACH_POINTER_KEY);
    return null;
  }
}

interface RunSecrets {
  vaultKey?: string;
  vaultEpoch: number;
}

type StateListener = (state: DebateRunManagerState) => void;
type RunEnvelopeListener = (envelope: KaiStreamEnvelope) => void;
type HistoryListener = (
  entry: AnalysisHistoryEntry,
  task: DebateRunTask,
) => void;

export type EnsureRunResult =
  | { kind: "started"; task: DebateRunTask }
  | { kind: "attached"; task: DebateRunTask }
  | { kind: "blocked"; task: DebateRunTask };

export interface EnsureDebateRunParams {
  userId: string;
  ticker: string;
  riskProfile: string;
  userContext?: Record<string, unknown> | null;
  pickSource?: string;
  vaultOwnerToken: string;
  vaultKey?: string;
}

type InFlightEnsureRun = {
  signature: string;
  promise: Promise<EnsureRunResult>;
};

const AGENTS = ["fundamental", "sentiment", "valuation"] as const;

type TranscriptAgentState = {
  stage: "idle" | "active" | "complete" | "error";
  text: string;
  thoughts: string[];
  error?: string;
  recommendation?: string;
  confidence?: number;
  metrics?: Record<string, unknown>;
  sources?: string[];
  keyMetrics?: Record<string, unknown>;
  quantMetrics?: Record<string, unknown>;
  businessMoat?: string;
  financialResilience?: string;
  growthEfficiency?: string;
  bullCase?: string;
  bearCase?: string;
  sentimentScore?: number;
  keyCatalysts?: string[];
  valuationMetrics?: Record<string, unknown>;
  peerComparison?: Record<string, unknown>;
  priceTargets?: Record<string, unknown>;
};

function nowIso(): string {
  return new Date().toISOString();
}

function createSessionId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `debate_session_${crypto.randomUUID()}`;
  }
  return `debate_session_${Math.random().toString(36).slice(2)}_${Date.now()}`;
}

function toUpperTicker(value: string): string {
  return String(value || "")
    .trim()
    .toUpperCase();
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function buildEmptyTranscriptRound(): Record<string, TranscriptAgentState> {
  const round: Record<string, TranscriptAgentState> = {};
  for (const agent of AGENTS) {
    round[agent] = {
      stage: "idle",
      text: "",
      thoughts: [],
    };
  }
  return round;
}

function resolveRound(payload: Record<string, unknown>): 1 | 2 {
  const roundValue = payload.round;
  if (roundValue === 2 || roundValue === "2") return 2;
  if (roundValue === 1 || roundValue === "1") return 1;
  const phase =
    typeof payload.phase === "string" ? payload.phase.toLowerCase() : "";
  if (phase === "debate" || phase === "round2" || phase === "decision")
    return 2;
  return 1;
}

function cloneRound(
  round: Record<string, TranscriptAgentState>,
): Record<string, TranscriptAgentState> {
  const next: Record<string, TranscriptAgentState> = {};
  for (const [agent, state] of Object.entries(round)) {
    next[agent] = { ...state };
  }
  return next;
}

function buildTranscriptFromEnvelopes(envelopes: KaiStreamEnvelope[]): {
  round1: Record<string, TranscriptAgentState>;
  round2: Record<string, TranscriptAgentState>;
} {
  const round1 = buildEmptyTranscriptRound();
  const round2 = buildEmptyTranscriptRound();

  for (const envelope of envelopes) {
    const payload =
      envelope.payload && typeof envelope.payload === "object"
        ? (envelope.payload as Record<string, unknown>)
        : {};
    const round = resolveRound(payload);
    const bucket = round === 1 ? round1 : round2;
    const agent = String(payload.agent || payload.agent_name || "")
      .trim()
      .toLowerCase();
    if (!agent || !bucket[agent]) continue;

    if (envelope.event === "agent_start") {
      bucket[agent] = { ...bucket[agent], stage: "active" };
      continue;
    }
    if (envelope.event === "agent_token") {
      const token = String(payload.text || payload.token || "");
      if (!token) continue;
      bucket[agent] = {
        ...bucket[agent],
        stage: bucket[agent].stage === "idle" ? "active" : bucket[agent].stage,
        text: `${bucket[agent].text || ""}${token}`,
      };
      continue;
    }
    if (envelope.event === "agent_complete") {
      bucket[agent] = {
        ...bucket[agent],
        stage: "complete",
        text: String(payload.summary || payload.text || ""),
        recommendation:
          typeof payload.recommendation === "string"
            ? payload.recommendation
            : undefined,
        confidence: toFiniteNumber(payload.confidence, 0),
        sources: Array.isArray(payload.sources)
          ? payload.sources.map((value) => String(value))
          : undefined,
        keyMetrics:
          payload.key_metrics && typeof payload.key_metrics === "object"
            ? (payload.key_metrics as Record<string, unknown>)
            : undefined,
        quantMetrics:
          payload.quant_metrics && typeof payload.quant_metrics === "object"
            ? (payload.quant_metrics as Record<string, unknown>)
            : undefined,
        businessMoat:
          typeof payload.business_moat === "string"
            ? payload.business_moat
            : undefined,
        financialResilience:
          typeof payload.financial_resilience === "string"
            ? payload.financial_resilience
            : undefined,
        growthEfficiency:
          typeof payload.growth_efficiency === "string"
            ? payload.growth_efficiency
            : undefined,
        bullCase:
          typeof payload.bull_case === "string" ? payload.bull_case : undefined,
        bearCase:
          typeof payload.bear_case === "string" ? payload.bear_case : undefined,
        sentimentScore:
          typeof payload.sentiment_score === "number"
            ? payload.sentiment_score
            : undefined,
        keyCatalysts: Array.isArray(payload.key_catalysts)
          ? payload.key_catalysts.map((value) => String(value))
          : undefined,
        valuationMetrics:
          payload.valuation_metrics &&
          typeof payload.valuation_metrics === "object"
            ? (payload.valuation_metrics as Record<string, unknown>)
            : undefined,
        peerComparison:
          payload.peer_comparison && typeof payload.peer_comparison === "object"
            ? (payload.peer_comparison as Record<string, unknown>)
            : undefined,
        priceTargets:
          payload.price_targets && typeof payload.price_targets === "object"
            ? (payload.price_targets as Record<string, unknown>)
            : undefined,
      };
      continue;
    }
    if (envelope.event === "agent_error") {
      bucket[agent] = {
        ...bucket[agent],
        stage: "error",
        error: String(
          payload.error || payload.message || "Agent analysis failed",
        ),
      };
    }
  }

  return {
    round1: cloneRound(round1),
    round2: cloneRound(round2),
  };
}

class DebateRunManager {
  private tasks = new Map<string, DebateRunTask>();
  private listeners = new Set<StateListener>();
  private runEventListeners = new Map<string, Set<RunEnvelopeListener>>();
  private historyListeners = new Set<HistoryListener>();
  private runBuffers = new Map<string, KaiStreamEnvelope[]>();
  private runSeenSeq = new Map<string, Set<number>>();
  private runSecrets = new Map<string, RunSecrets>();
  private streamControllers = new Map<string, AbortController>();
  private ensureRunInFlight = new Map<string, InFlightEnsureRun>();
  private cachedSessionId?: string;
  private reattachPointerSnapshot: string | null = null;

  constructor() {
    this.hydrate();
  }

  // Consent and memory cards import this module without starting a debate.
  private get debateSessionId(): string {
    return this.cachedSessionId ??= this.loadOrCreateSessionId();
  }

  private loadOrCreateSessionId(): string {
    const cached = getSessionItem(RUN_MANAGER_SESSION_KEY);
    if (cached && cached.trim().length > 0) {
      return cached.trim();
    }
    // Session storage is gone but a debate may still be running: rejoin its
    // session so the backend's active-run lookup and start lock find it.
    const pointer = readReattachPointer();
    const next = pointer?.debateSessionId.trim() || createSessionId();
    setSessionItem(RUN_MANAGER_SESSION_KEY, next);
    return next;
  }

  private hydrate(): void {
    const raw = getSessionItem(RUN_MANAGER_STORAGE_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedDebateRunManagerState>;
      if (parsed.version !== 1) return;
      if (Array.isArray(parsed.tasks)) {
        for (const task of parsed.tasks) {
          if (!task || typeof task !== "object") continue;
          if (!task.runId || !task.userId || !task.ticker) continue;
          this.tasks.set(task.runId, {
            ...task,
            streamState: task.streamState || "paused",
            streamMessage: task.streamMessage || null,
            persistenceState: task.persistenceState || "none",
            persistenceError: task.persistenceError || null,
            dismissedAt: task.dismissedAt || null,
            finalDecision: task.finalDecision || null,
          });
        }
      }
      if (parsed.debateSessionId && parsed.debateSessionId.trim()) {
        this.cachedSessionId = parsed.debateSessionId.trim();
        setSessionItem(RUN_MANAGER_SESSION_KEY, this.debateSessionId);
      }
    } catch {
      // Ignore corrupted snapshot.
    }
  }

  private persist(): void {
    const payload: PersistedDebateRunManagerState = {
      version: 1,
      debateSessionId: this.debateSessionId,
      tasks: Array.from(this.tasks.values(), (task) => ({ ...task, finalDecision: null })),
    };
    setSessionItem(RUN_MANAGER_STORAGE_KEY, JSON.stringify(payload));
    this.syncReattachPointer();
  }

  private syncReattachPointer(): void {
    const activeRunId = this.getActiveRunId();
    const activeTask = activeRunId ? this.tasks.get(activeRunId) : undefined;
    let next: string | null = null;
    if (activeTask) {
      const startedAt = Date.parse(activeTask.startedAt);
      const pointer: RunReattachPointer = {
        version: 1,
        debateSessionId: this.debateSessionId,
        runId: activeTask.runId,
        expiresAt:
          (Number.isFinite(startedAt) ? startedAt : Date.now()) +
          RUN_REATTACH_POINTER_TTL_MS,
      };
      next = JSON.stringify(pointer);
    }
    // persist() runs on every streamed event; write only when the pointer
    // actually changes.
    if (next === this.reattachPointerSnapshot) return;
    this.reattachPointerSnapshot = next;
    if (next) {
      setLocalItem(RUN_REATTACH_POINTER_KEY, next);
    } else {
      removeLocalItem(RUN_REATTACH_POINTER_KEY);
    }
  }

  /**
   * Highest event sequence this page has received for the run. It is the
   * resume point, never the persisted or server `latest_cursor`: after a
   * reload the page holds no events, and resuming past them lost the whole
   * debate so far.
   */
  private deliveredCursor(runId: string): number {
    let delivered = 0;
    for (const seq of this.runSeenSeq.get(runId) ?? []) {
      if (seq > delivered) delivered = seq;
    }
    return delivered;
  }

  private getActiveRunId(): string | null {
    const running = Array.from(this.tasks.values())
      .filter((task) => task.status === "running" && !task.dismissedAt)
      .sort((a, b) => {
        const aTs = Date.parse(a.startedAt);
        const bTs = Date.parse(b.startedAt);
        return bTs - aTs;
      });
    return running.at(0)?.runId || null;
  }

  private emitState(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  private emitRunEnvelope(runId: string, envelope: KaiStreamEnvelope): void {
    const listeners = this.runEventListeners.get(runId);
    if (!listeners) return;
    for (const listener of listeners) {
      listener(envelope);
    }
  }

  private upsertTask(task: DebateRunTask): DebateRunTask {
    const existing = this.tasks.get(task.runId);
    const merged: DebateRunTask = {
      ...existing,
      ...task,
      streamState: task.streamState || existing?.streamState || "connected",
      streamMessage:
        task.streamMessage !== undefined
          ? task.streamMessage
          : (existing?.streamMessage ?? null),
      persistenceState:
        task.persistenceState || existing?.persistenceState || "none",
      persistenceError:
        task.persistenceError !== undefined
          ? task.persistenceError
          : (existing?.persistenceError ?? null),
      dismissedAt:
        task.dismissedAt !== undefined
          ? task.dismissedAt
          : (existing?.dismissedAt ?? null),
      finalDecision:
        task.finalDecision !== undefined
          ? task.finalDecision
          : (existing?.finalDecision ?? null),
    };
    this.tasks.set(merged.runId, merged);
    this.persist();
    this.emitState();
    return merged;
  }

  private makeTaskFromServer(run: Record<string, unknown>): DebateRunTask {
    const statusRaw = String(run.status || "running").toLowerCase();
    const status: DebateRunStatus =
      statusRaw === "completed" ||
      statusRaw === "failed" ||
      statusRaw === "canceled"
        ? (statusRaw as DebateRunStatus)
        : "running";
    return {
      runId: String(run.run_id || ""),
      userId: String(run.user_id || ""),
      debateSessionId: String(run.debate_session_id || this.debateSessionId),
      ticker: toUpperTicker(String(run.ticker || "")),
      status,
      startedAt: String(run.started_at || nowIso()),
      completedAt:
        typeof run.completed_at === "string" && run.completed_at.length > 0
          ? String(run.completed_at)
          : null,
      updatedAt: String(run.updated_at || nowIso()),
      latestCursor: toFiniteNumber(run.latest_cursor, 0),
      streamState: status === "running" ? "paused" : "connected",
      streamMessage: status === "running" ? STREAM_RECONNECT_MESSAGE : null,
      pickSource:
        typeof run.pick_source === "string" && run.pick_source.trim().length > 0
          ? run.pick_source.trim()
          : undefined,
      pickSourceLabel:
        typeof run.pick_source_label === "string" &&
        run.pick_source_label.trim().length > 0
          ? run.pick_source_label.trim()
          : undefined,
      pickSourceKind:
        typeof run.pick_source_kind === "string" &&
        run.pick_source_kind.trim().length > 0
          ? run.pick_source_kind.trim()
          : undefined,
      persistenceState: "none",
      persistenceError: null,
      dismissedAt: null,
      finalDecision: null,
    };
  }

  private getOrCreateBuffer(runId: string): KaiStreamEnvelope[] {
    if (!this.runBuffers.has(runId)) {
      this.runBuffers.set(runId, []);
    }
    if (!this.runSeenSeq.has(runId)) {
      this.runSeenSeq.set(runId, new Set<number>());
    }
    return this.runBuffers.get(runId)!;
  }

  private resetRunBuffer(runId: string): void {
    this.runBuffers.set(runId, []);
    this.runSeenSeq.set(runId, new Set<number>());
  }

  getDebateSessionId(): string {
    return this.debateSessionId;
  }

  getState(): DebateRunManagerState {
    const tasks = Array.from(this.tasks.values()).sort((a, b) => {
      const aTs = Date.parse(a.startedAt);
      const bTs = Date.parse(b.startedAt);
      return bTs - aTs;
    });
    return {
      debateSessionId: this.debateSessionId,
      tasks,
      activeRunId: this.getActiveRunId(),
    };
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeHistory(listener: HistoryListener): () => void {
    this.historyListeners.add(listener);
    return () => {
      this.historyListeners.delete(listener);
    };
  }

  subscribeRunEvents(
    runId: string,
    listener: RunEnvelopeListener,
    options?: { replay?: boolean },
  ): () => void {
    const replay = options?.replay ?? true;
    const listeners =
      this.runEventListeners.get(runId) || new Set<RunEnvelopeListener>();
    listeners.add(listener);
    this.runEventListeners.set(runId, listeners);
    if (replay) {
      const buffer = this.runBuffers.get(runId) || [];
      for (const envelope of buffer) {
        listener(envelope);
      }
    }
    return () => {
      const current = this.runEventListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.runEventListeners.delete(runId);
      }
    };
  }

  getTask(runId: string): DebateRunTask | null {
    return this.tasks.get(runId) || null;
  }

  getActiveTaskForUser(userId: string): DebateRunTask | null {
    const normalized = String(userId || "").trim();
    if (!normalized) return null;
    const active = Array.from(this.tasks.values())
      .filter(
        (task) =>
          task.userId === normalized &&
          task.status === "running" &&
          !task.dismissedAt,
      )
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    return active[0] || null;
  }

  private markMissingActiveRun(userId: string): void {
    const staleRunning = Array.from(this.tasks.values()).filter(
      (task) =>
        task.userId === userId &&
        task.status === "running" &&
        !task.dismissedAt,
    );
    for (const stale of staleRunning) {
      this.upsertTask({
        ...stale,
        status: "failed",
        completedAt: stale.completedAt || nowIso(),
        updatedAt: nowIso(),
        persistenceError:
          stale.persistenceError || "Active debate run is no longer available.",
      });
    }
  }

  private async verifyActiveRunWithBackend(params: {
    userId: string;
    vaultOwnerToken: string;
    vaultKey?: string;
    expectedTicker?: string;
    onRunFound?: (task: DebateRunTask) => void;
    signal?: AbortSignal;
  }): Promise<DebateRunTask | null> {
    const { userId, vaultOwnerToken, vaultKey } = params;
    const vaultEpoch = snapshotVaultSessionEpoch();
    const response = await ApiService.getActiveKaiDebateRun({
      userId,
      debateSessionId: this.debateSessionId,
      vaultOwnerToken,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (params.signal?.aborted) return null;
    if (!response.ok) {
      if (response.status === 404) {
        this.markMissingActiveRun(userId);
        return null;
      }
      throw new Error(`Failed to verify active run: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      run?: Record<string, unknown>;
    };
    if (params.signal?.aborted) return null;
    if (!payload.run) {
      this.markMissingActiveRun(userId);
      return null;
    }

    if (!isVaultSessionEpochCurrent(vaultEpoch)) return null;
    const discovered = this.makeTaskFromServer(payload.run);
    if (!discovered.runId || discovered.userId !== userId ||
        discovered.debateSessionId !== this.debateSessionId ||
        (params.expectedTicker && discovered.ticker !== toUpperTicker(params.expectedTicker))) {
      return null;
    }
    const known = this.getTask(discovered.runId);
    const task = known?.status === "running" && discovered.status === "running"
      ? known
      : this.upsertTask(discovered);
    if (task.status !== "running") {
      return null;
    }
    this.runSecrets.set(task.runId, { vaultKey, vaultEpoch });
    params.onRunFound?.(task);
    await this.connectRunStream(task.runId, {
      userId,
      vaultOwnerToken,
      vaultKey,
      vaultEpoch,
      resetBuffer: this.getOrCreateBuffer(task.runId).length === 0,
    });
    return this.getTask(task.runId);
  }

  async resumeActiveRun(params: {
    userId: string;
    vaultOwnerToken: string;
    vaultKey?: string;
    expectedTicker?: string;
    onRunFound?: (task: DebateRunTask) => void;
    signal?: AbortSignal;
  }): Promise<DebateRunTask | null> {
    return this.verifyActiveRunWithBackend(params);
  }

  async reconnectRun(params: { userId: string; runId: string; vaultOwnerToken: string; vaultKey?: string }): Promise<void> {
    const task = this.getTask(params.runId);
    if (task?.userId !== params.userId || task.status !== "running") return;
    await this.connectRunStream(params.runId, {
      ...params,
      vaultEpoch: snapshotVaultSessionEpoch(),
      resetBuffer: false,
    });
  }

  private ensureRunStartKey(userId: string): string {
    return `${userId}:${this.debateSessionId}`;
  }

  private ensureRunSignature(params: EnsureDebateRunParams): string {
    return [
      toUpperTicker(params.ticker),
      params.riskProfile,
      params.pickSource || "",
    ].join("|");
  }

  async ensureRun(params: EnsureDebateRunParams): Promise<EnsureRunResult> {
    const startKey = this.ensureRunStartKey(params.userId);
    const signature = this.ensureRunSignature(params);
    const inFlight = this.ensureRunInFlight.get(startKey);
    if (inFlight) {
      if (inFlight.signature === signature) {
        return inFlight.promise;
      }
      const result = await inFlight.promise;
      if (result.task.status === "running" && !result.task.dismissedAt) {
        return { kind: "blocked", task: result.task };
      }
    }

    const promise = this.ensureRunUntracked(params);
    this.ensureRunInFlight.set(startKey, { signature, promise });
    try {
      return await promise;
    } finally {
      const current = this.ensureRunInFlight.get(startKey);
      if (current?.promise === promise) {
        this.ensureRunInFlight.delete(startKey);
      }
    }
  }

  private async ensureRunUntracked(
    params: EnsureDebateRunParams,
  ): Promise<EnsureRunResult> {
    const {
      userId,
      ticker,
      riskProfile,
      userContext,
      pickSource,
      vaultOwnerToken,
      vaultKey,
    } = params;
    const vaultEpoch = snapshotVaultSessionEpoch();
    const activeTask = this.getActiveTaskForUser(userId);
    if (activeTask) {
      const verifiedActiveTask = await this.verifyActiveRunWithBackend({
        userId,
        vaultOwnerToken,
        vaultKey,
      });
      if (!verifiedActiveTask) {
        return this.ensureRunUntracked(params);
      }
      // Active-run provenance belongs to the server-created run. A later
      // browser selection cannot relabel a run that already has an authorized
      // source snapshot.
      const refreshedActiveTask = this.upsertTask(verifiedActiveTask);
      if (refreshedActiveTask.status === "running") {
        await this.connectRunStream(refreshedActiveTask.runId, {
          userId,
          vaultOwnerToken,
          vaultKey,
          vaultEpoch,
          resetBuffer:
            this.getOrCreateBuffer(refreshedActiveTask.runId).length === 0,
        });
      }
      return { kind: "blocked", task: refreshedActiveTask };
    }

    const controller = new AbortController();
    const response = await ApiService.startKaiDebateRunStream({
      userId,
      debateSessionId: this.debateSessionId,
      ticker,
      riskProfile,
      userContext: userContext || undefined,
      pickSource,
      vaultOwnerToken,
      signal: controller.signal,
    });

    if (response.status === 409) {
      const conflict = (await response.json()) as {
        detail?: { active_run?: Record<string, unknown> };
      };
      const run = conflict.detail?.active_run;
      if (!run) {
        throw new Error(
          "Active run lock returned without active_run metadata.",
        );
      }
      const task = this.upsertTask(this.makeTaskFromServer(run));
      await this.connectRunStream(task.runId, {
        userId,
        vaultOwnerToken,
        vaultKey,
        vaultEpoch,
        resetBuffer: true,
      });
      return { kind: "blocked", task };
    }

    if (!response.ok) {
      let detail = "";
      try {
        const body = await response.json();
        detail =
          typeof body?.detail === "string"
            ? body.detail
            : typeof body?.detail?.message === "string"
              ? body.detail.message
              : typeof body?.message === "string"
                ? body.message
                : "";
      } catch {
        // Non-JSON response body
      }
      if (response.status === 422 || response.status === 404) {
        throw new Error(
          detail ||
            `"${ticker}" is not a recognized stock symbol. Check the ticker and try again.`,
        );
      }
      throw new Error(
        detail || `Unable to start stock analysis right now (status ${response.status}). Please try again.`,
      );
    }

    return this.attachStartedRunStream(response, controller, {
      userId,
      ticker,
      pickSource,
      vaultOwnerToken,
      vaultKey,
      vaultEpoch,
    });
  }

  /**
   * Consume the stream that started the run. The run id arrives on the first
   * envelope (the backend stamps it into every payload), which is when the task
   * exists and `ensureRun` resolves; the stream keeps flowing afterwards. If the
   * transport drops mid-run, fall back to the resumable attach path.
   */
  private attachStartedRunStream(
    response: Response,
    controller: AbortController,
    params: {
      userId: string;
      ticker: string;
      pickSource?: string;
      vaultOwnerToken: string;
      vaultKey?: string;
      vaultEpoch: number;
    },
  ): Promise<EnsureRunResult> {
    return new Promise<EnsureRunResult>((resolve, reject) => {
      let runId: string | null = null;

      const onEnvelope = (envelope: KaiStreamEnvelope) => {
        if (!runId) {
          const payload =
            envelope.payload && typeof envelope.payload === "object"
              ? (envelope.payload as Record<string, unknown>)
              : {};
          const announced =
            typeof payload.run_id === "string" ? payload.run_id.trim() : "";
          if (!announced) return;
          runId = announced;
          const task = this.upsertTask({
            ...this.makeTaskFromServer({
              run_id: announced,
              user_id: params.userId,
              debate_session_id: this.debateSessionId,
              ticker: params.ticker,
              status: "running",
              latest_cursor: 0,
              pick_source: params.pickSource,
            }),
            streamState: "connected",
            streamMessage: null,
          });
          this.resetRunBuffer(announced);
          this.runSecrets.set(announced, {
            vaultKey: params.vaultKey,
            vaultEpoch: params.vaultEpoch,
          });
          this.streamControllers.set(announced, controller);
          resolve({ kind: "started", task });
        }
        this.handleEnvelope(runId, envelope);
      };

      consumeCanonicalKaiStream(response, onEnvelope, {
        signal: controller.signal,
        idleTimeoutMs: 360000,
        requireTerminal: true,
      })
        .then(() => {
          if (!runId) {
            reject(new Error("Analyze run stream ended before announcing its run."));
          }
        })
        .catch((error: unknown) => {
          if (!runId) {
            reject(error);
            return;
          }
          if ((error as Error)?.name === "AbortError") return;
          const current = this.tasks.get(runId);
          if (!current || current.status !== "running") return;
          if (this.streamControllers.get(runId) === controller) {
            this.streamControllers.delete(runId);
          }
          void this.connectRunStream(runId, {
            userId: params.userId,
            vaultOwnerToken: params.vaultOwnerToken,
            vaultKey: params.vaultKey,
            vaultEpoch: params.vaultEpoch,
            resetBuffer: false,
          });
        })
        .finally(() => {
          if (runId && this.streamControllers.get(runId) === controller) {
            this.streamControllers.delete(runId);
          }
        });
    });
  }

  private async connectRunStream(
    runId: string,
    params: {
      userId: string;
      vaultOwnerToken: string;
      vaultKey?: string;
      vaultEpoch: number;
      resetBuffer: boolean;
    },
  ): Promise<void> {
    if (this.streamControllers.has(runId)) return;
    const task = this.tasks.get(runId);
    if (!task || task.status !== "running") return;

    if (params.resetBuffer) {
      this.resetRunBuffer(runId);
    }
    this.runSecrets.set(runId, {
      vaultKey: params.vaultKey,
      vaultEpoch: params.vaultEpoch,
    });

    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      const currentTask = this.tasks.get(runId);
      if (!currentTask || currentTask.status !== "running") return;

      const controller = new AbortController();
      this.streamControllers.set(runId, controller);

      try {
        this.upsertTask({
          ...currentTask,
          streamState: "connected",
          streamMessage: null,
        });
        const response = await ApiService.streamKaiDebateRun({
          userId: params.userId,
          runId,
          // Resume only after the latest canonical event this page holds.
          resumeCursor: this.deliveredCursor(runId),
          vaultOwnerToken: params.vaultOwnerToken,
          signal: controller.signal,
        });

        if (!response.ok) {
          // Never rerun a debate with browser-held context. The run owns a
          // server-authorized source snapshot, and a new inline request could
          // observe revoked access or accept spoofed source provenance.
          throw new Error(`Run stream request failed: HTTP ${response.status}`);
        }

        await consumeCanonicalKaiStream(
          response,
          (envelope) => {
            this.handleEnvelope(runId, envelope);
          },
          {
            signal: controller.signal,
            idleTimeoutMs: 360000,
            requireTerminal: true,
          },
        );
        return;
      } catch (error) {
        if ((error as Error)?.name === "AbortError") {
          return;
        }

        const latestTask = this.tasks.get(runId);
        if (!latestTask || latestTask.status !== "running") return;
        if (attempt >= RETRY_DELAYS_MS.length) {
          this.upsertTask({
            ...latestTask,
            streamState: "paused",
            streamMessage: STREAM_RECONNECT_MESSAGE,
            updatedAt: nowIso(),
          });
          return;
        }

        this.upsertTask({
          ...latestTask,
          streamState: "reconnecting",
          streamMessage: "Reconnecting live updates…",
          updatedAt: nowIso(),
        });
        await new Promise((resolve) =>
          setTimeout(resolve, RETRY_DELAYS_MS[attempt]),
        );
      } finally {
        if (this.streamControllers.get(runId) === controller) {
          this.streamControllers.delete(runId);
        }
      }
    }
  }

  private handleEnvelope(runId: string, envelope: KaiStreamEnvelope): void {
    const task = this.tasks.get(runId);
    if (!task) return;

    const buffer = this.getOrCreateBuffer(runId);
    const seen = this.runSeenSeq.get(runId)!;
    if (seen.has(envelope.seq)) {
      return;
    }
    seen.add(envelope.seq);
    buffer.push(envelope);

    const nextTask: DebateRunTask = {
      ...task,
      updatedAt: nowIso(),
      latestCursor: Math.max(task.latestCursor, envelope.seq),
      streamState: "connected",
      streamMessage: null,
    };

    if (envelope.terminal) {
      if (envelope.event === "decision") {
        const payload =
          envelope.payload && typeof envelope.payload === "object"
            ? (envelope.payload as Record<string, unknown>)
            : {};
        nextTask.status = "completed";
        nextTask.completedAt = nowIso();
        nextTask.finalDecision = {
          decision: String(payload.decision || "hold"),
          confidence: toFiniteNumber(payload.confidence, 0),
          finalStatement: String(payload.final_statement || ""),
        };
      } else if (envelope.event === "aborted") {
        nextTask.status = "canceled";
        nextTask.completedAt = nowIso();
      } else {
        nextTask.status = "failed";
        nextTask.completedAt = nowIso();
      }
    }

    const persistedTask = this.upsertTask(nextTask);
    this.emitRunEnvelope(runId, envelope);

    if (envelope.terminal && envelope.event === "decision") {
      void this.persistDecisionHistory(runId, persistedTask);
    }
  }

  getResultForRun(runId: string, userId: string): AnalysisHistoryEntry | null {
    const task = this.getTask(runId);
    if (!task || task.userId !== userId || task.status !== "completed" || !task.finalDecision) return null;
    return this.buildResultEntry(runId, task);
  }

  private buildResultEntry(runId: string, task: DebateRunTask): AnalysisHistoryEntry {
    const buffer = this.runBuffers.get(runId) || [];
    const decisionEnvelope = [...buffer]
      .reverse()
      .find((event) => event.event === "decision");
    const payload =
      decisionEnvelope?.payload && typeof decisionEnvelope.payload === "object"
        ? (decisionEnvelope.payload as Record<string, unknown>)
        : {};
    const transcript = buildTranscriptFromEnvelopes(buffer);
    const rawCard = buildDecisionHistoryRawCard(payload, runId);

    return {
      ticker: toUpperTicker(String(payload.ticker || task.ticker)),
      timestamp:
        typeof payload.analysis_updated_at === "string" &&
        payload.analysis_updated_at.trim().length > 0
          ? payload.analysis_updated_at
          : task.completedAt || nowIso(),
      decision: String(
        payload.decision || task.finalDecision?.decision || "hold",
      ),
      confidence: toFiniteNumber(
        payload.confidence,
        task.finalDecision?.confidence || 0,
      ),
      consensus_reached: Boolean(payload.consensus_reached),
      agent_votes:
        payload.agent_votes && typeof payload.agent_votes === "object"
          ? (payload.agent_votes as Record<string, string>)
          : {},
      final_statement: String(
        payload.final_statement || task.finalDecision?.finalStatement || "",
      ),
      raw_card: rawCard as Record<string, any>,
      debate_transcript:
        transcript as AnalysisHistoryEntry["debate_transcript"],
    };
  }

  private async persistDecisionHistory(
    runId: string,
    task: DebateRunTask,
  ): Promise<void> {
    const secrets = this.runSecrets.get(runId);
    if (!secrets?.vaultKey || !isVaultSessionEpochCurrent(secrets.vaultEpoch)) {
      this.upsertTask({
        ...task,
        persistenceState: "failed",
        persistenceError: "Missing vault credentials for history persistence.",
      });
      return;
    }

    const entry = this.buildResultEntry(runId, task);

    const pendingTask = this.upsertTask({
      ...task,
      persistenceState: "pending",
      persistenceError: null,
    });
    for (const listener of this.historyListeners) {
      listener(entry, pendingTask);
    }

    let success = false;
    const unsubscribeReset = subscribeDurableOwnerReset((owner) => {
      if (owner === task.userId) this.runSecrets.delete(runId);
    });
    const isCurrent = () => this.runSecrets.get(runId) === secrets && isVaultSessionEpochCurrent(secrets.vaultEpoch);
    try {
      for (let attempt = 0; isCurrent() && attempt <= RETRY_DELAYS_MS.length; attempt++) {
        const saved = await KaiHistoryService.saveAnalysis({
          userId: task.userId,
          vaultKey: secrets.vaultKey,
          entry,
          isCurrent,
        });
        if (saved) {
          success = true;
          break;
        }
        if (isCurrent() && attempt < RETRY_DELAYS_MS.length) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
        }
      }
    } finally {
      unsubscribeReset();
    }

    if (success && isCurrent()) {
      this.runSecrets.delete(runId);
      for (const previous of this.tasks.values()) {
        if (previous.userId === task.userId && previous.ticker === task.ticker &&
            previous.status === "completed" && !previous.dismissedAt &&
            Date.parse(previous.completedAt ?? previous.updatedAt) < Date.parse(task.completedAt ?? task.updatedAt)) {
          this.dismissTask(previous.runId);
        }
      }
      const savedTask = this.upsertTask({
        ...pendingTask,
        persistenceState: "saved",
        persistenceError: null,
      });
      for (const listener of this.historyListeners) {
        listener(entry, savedTask);
      }
      return;
    }

    this.upsertTask({
      ...pendingTask,
      persistenceState: "failed",
      persistenceError: "Analysis is ready, but could not be saved to history.",
    });
  }

  async retryTaskPersistence(runId: string, credentials?: { userId: string; vaultKey: string }): Promise<void> {
    const task = this.tasks.get(runId);
    if (task?.status !== "completed" || task.persistenceState !== "failed") return;
    if (credentials) {
      if (task.userId !== credentials.userId) return;
      this.runSecrets.set(runId, {
        vaultKey: credentials.vaultKey,
        vaultEpoch: snapshotVaultSessionEpoch(),
      });
    }
    await this.persistDecisionHistory(runId, task);
  }

  async cancelRun(params: {
    runId: string;
    userId: string;
    vaultOwnerToken: string;
  }): Promise<void> {
    const { runId, userId, vaultOwnerToken } = params;
    // The person asked to stop: detach and settle the task before the network
    // round trip. Previously a failed cancel request (the run held by another
    // backend process) threw first and left the task "running" and attached.
    this.streamControllers.get(runId)?.abort();
    const task = this.tasks.get(runId);
    if (task && task.status === "running") {
      this.upsertTask({
        ...task,
        status: "canceled",
        completedAt: task.completedAt || nowIso(),
        updatedAt: nowIso(),
      });
    }
    const response = await ApiService.cancelKaiDebateRun({
      runId,
      userId,
      vaultOwnerToken,
    });
    if (!response.ok) {
      throw new Error(`Failed to cancel run: HTTP ${response.status}`);
    }
  }

  dismissTask(runId: string): void {
    const task = this.tasks.get(runId);
    if (!task) return;
    this.upsertTask({
      ...task,
      dismissedAt: nowIso(),
    });
  }
}

export const DebateRunManagerService = new DebateRunManager();
