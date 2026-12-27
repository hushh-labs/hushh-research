// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Keeps the sandbox's sealed copy of memory.md current
 * (`PUT /api/one/pod/memory/document`), so scheduled tasks and voice can use
 * what the owner sees while the vault is locked. The encrypted document in the
 * vault stays authoritative. An unlocked app may request separately reviewed
 * additions for an owner-checked merge. It never replaces its text with a mirror.
 */

import { isFirebaseSessionOwnerCurrent } from "@/lib/auth/firebase-session-owner";
import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { trackApiRequestCompleted } from "@/lib/observability/client";
import { isObservabilityDebugEnabled } from "@/lib/observability/env";
import type { MemoryProvenance } from "@/lib/pkm/memory-v3";
import { ApiService } from "@/lib/services/api-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

const TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [200, 600, 1_400] as const;
const DEFERRED_RETRY_MS = 15_000;
const POD_MEMORY_DOCUMENT_TELEMETRY_PATH = "/api/one/pod/memory/document";

export type PodMemoryDocumentSyncOutcome =
  | "stored"
  | "unconfirmed"
  | "superseded"
  | "secret_cleared"
  | "deferred_retry"
  | "client_refused"
  | "aborted";

export type PodMemoryDocumentSyncTelemetry = {
  puts: number;
  succeeded: number;
  unconfirmed: number;
  retries: number;
  deferredRetries: number;
  superseded: number;
  provenanceDowngrades: number;
  secretClears: number;
  clientRefusals: number;
  networkFailures: number;
  lastStatus: number | null;
  lastOutcome: PodMemoryDocumentSyncOutcome | null;
};

function createTelemetryCounters(): PodMemoryDocumentSyncTelemetry {
  return {
    puts: 0,
    succeeded: 0,
    unconfirmed: 0,
    retries: 0,
    deferredRetries: 0,
    superseded: 0,
    provenanceDowngrades: 0,
    secretClears: 0,
    clientRefusals: 0,
    networkFailures: 0,
    lastStatus: null,
    lastOutcome: null,
  };
}

let telemetry: PodMemoryDocumentSyncTelemetry = createTelemetryCounters();

/** Read-only content-free sync counters (status codes, retry counts, outcomes only). */
export function getPodMemoryDocumentSyncTelemetry(): Readonly<PodMemoryDocumentSyncTelemetry> {
  return { ...telemetry };
}

export function resetPodMemoryDocumentSyncTelemetryForTests(): void {
  telemetry = createTelemetryCounters();
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function recordPodMemorySyncOutcome(params: {
  outcome: PodMemoryDocumentSyncOutcome;
  statusCode: number | null;
  durationMs: number;
  retryCount: number;
  emitApiMetric: boolean;
}): void {
  telemetry.lastStatus = params.statusCode;
  telemetry.lastOutcome = params.outcome;
  if (params.emitApiMetric) {
    try {
      trackApiRequestCompleted({
        path: POD_MEMORY_DOCUMENT_TELEMETRY_PATH,
        httpMethod: "PUT",
        statusCode: params.statusCode,
        durationMs: Math.max(0, params.durationMs),
        retryCount: Math.max(0, params.retryCount),
      });
    } catch {
      // Observability failures must never affect Pod memory synchronization.
    }
  }
  if (isObservabilityDebugEnabled()) {
    console.info(
      "[pod-memory-document-sync]",
      JSON.stringify({
        outcome: params.outcome,
        status: params.statusCode,
        retries: Math.max(0, params.retryCount),
      }),
    );
  }
}

/** `provenance` is left out when unknown; the sandbox then keeps what it has. */
type PendingExchange = false | ((facts: readonly string[]) => Promise<void>);
type Copy = { markdown: string; updatedAt: string; provenance?: MemoryProvenance; exchange?: PendingExchange };
type Body = { markdown: string | null; updatedAt: string; provenance?: MemoryProvenance };
type Sync = {
  current: () => boolean;
  running: Promise<void> | null;
  wanted: Copy | null;
  /** The last copy the sandbox said it stored. */
  stored: Copy | null;
  /** The sandbox confirmed that the last text sent is what it now holds. */
  confirmed: boolean;
  /** Its last answer said it takes `provenance`. An older sandbox refuses the whole save over it. */
  takesProvenance: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  wakeSleep: (() => void) | null;
};
// Only one signed-in owner can save in this browser context.
let sync: (Sync & { userId: string }) | null = null;

/** Join the existing mirror write. A later copy must not acknowledge a superseded receipt. */
export async function confirmedMemoryCopy(userId: string, markdown: string, updatedAt: string): Promise<boolean> {
  const state = sync;
  if (!state || state.userId !== userId || !state.current()) return false;
  await state.running;
  return state === sync && state.current() && !state.wanted && state.confirmed &&
    state.stored?.markdown === markdown && state.stored.updatedAt === updatedAt;
}

function isRetryableFailure(response: Response | null): boolean {
  if (!response) return true;
  return response.status === 408 || response.status === 429 || response.status >= 500;
}

function clearDeferredRetry(state: Sync): void {
  if (state.retryTimer !== null) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
}

function interruptibleSleep(state: Sync, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (state.wakeSleep === finish) state.wakeSleep = null;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    state.wakeSleep = finish;
  });
}

async function put(state: Sync, body: Body, exchange?: PendingExchange): Promise<Response> {
  const path = exchange === undefined ? "memory/document" : `memory/document?pending_facts=${exchange ? "1" : "0"}`;
  return ApiService.ownerPodRequest(path, {
    method: "PUT",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, false, undefined, undefined, state.current);
}

async function putWithRetry(
  state: Sync,
  body: Body,
  options: { stopOnSupersede?: boolean; exchange?: PendingExchange } = {},
): Promise<{ response: Response | null; superseded: boolean; attempts: number; elapsedMs: number }> {
  const startedAt = nowMs();
  let response: Response | null = null;
  let attempts = 0;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (!state.current()) return { response: null, superseded: false, attempts, elapsedMs: nowMs() - startedAt };
    if (options.stopOnSupersede && state.wanted !== null) {
      return { response: null, superseded: true, attempts, elapsedMs: nowMs() - startedAt };
    }
    attempts += 1;
    telemetry.puts += 1;
    if (attempt > 0) telemetry.retries += 1;
    response = await put(state, body, options.exchange).catch(() => null);
    if (!response) telemetry.networkFailures += 1;
    if (response?.ok || !isRetryableFailure(response)) {
      return { response, superseded: false, attempts, elapsedMs: nowMs() - startedAt };
    }
    if (attempt < RETRY_DELAYS_MS.length && state.current()) {
      if (options.stopOnSupersede && state.wanted !== null) {
        return { response: null, superseded: true, attempts, elapsedMs: nowMs() - startedAt };
      }
      await interruptibleSleep(state, RETRY_DELAYS_MS[attempt]!);
      if (options.stopOnSupersede && state.wanted !== null) {
        return { response: null, superseded: true, attempts, elapsedMs: nowMs() - startedAt };
      }
    }
  }
  return { response, superseded: false, attempts, elapsedMs: nowMs() - startedAt };
}

function scheduleDeferredRetry(state: Sync, copy: Copy): void {
  clearDeferredRetry(state);
  if (!state.current()) return;
  if (!state.wanted) state.wanted = copy;
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (!state.current() || !state.wanted) return;
    state.running ??= drain(state).finally(() => { state.running = null; });
  }, DEFERRED_RETRY_MS);
}

/** Only the sandbox's own word counts: an unreadable answer or a kept newer copy is not a save. */
async function saysStored(state: Sync, response: Response, exchange?: PendingExchange): Promise<boolean> {
  const answer = await response.json().catch(() => null) as { stored?: unknown; provenanceVersion?: unknown; pendingFacts?: unknown } | null;
  state.takesProvenance = answer?.provenanceVersion === 1;
  if (answer?.stored !== true) return false;
  const facts = answer.pendingFacts;
  if (exchange && state.current() && !state.wanted && Array.isArray(facts) && facts.length > 0 &&
      facts.length <= 128 && facts.every(fact => typeof fact === "string" && fact.length <= 1024)) {
    // Never block the outbound queue on an inbound Vault commit: a successful
    // merge itself sends a new mirror. The Pod keeps the facts until then.
    void exchange(facts).catch(() => undefined);
  }
  return true;
}

const sameProvenance = (a: Copy, b: Copy) =>
  !a.provenance || JSON.stringify(a.provenance) === JSON.stringify(b.provenance ?? null);

async function drain(state: Sync): Promise<void> {
  clearDeferredRetry(state);
  while (state.wanted && state.current()) {
    const copy = state.wanted;
    state.wanted = null;
    // Same rule as the sandbox. A later save of an old text is sent again: another
    // device may have stored something else in between.
    if (copy.exchange === undefined && state.stored && copy.markdown === state.stored.markdown && sameProvenance(copy, state.stored) && Date.parse(copy.updatedAt) <= Date.parse(state.stored.updatedAt)) {
      state.confirmed = true;
      continue;
    }
    state.confirmed = false;
    state.stored = null;
    const text: Body = { markdown: copy.markdown, updatedAt: copy.updatedAt };
    const described = copy.provenance ? { ...text, provenance: copy.provenance } : null;
    const full = state.takesProvenance ? described : null;
    let { response, superseded, attempts, elapsedMs } = await putWithRetry(state, full ?? text, { stopOnSupersede: true, exchange: copy.exchange });
    if (superseded) {
      telemetry.superseded += 1;
      recordPodMemorySyncOutcome({
        outcome: "superseded",
        statusCode: response?.status ?? null,
        durationMs: elapsedMs,
        retryCount: Math.max(0, attempts - 1),
        emitApiMetric: false,
      });
      continue;
    }
    if (full && response?.status === 422 && state.current()) {
      // The provenance may be what it refused, so the text gets its own chance before being cleared.
      telemetry.provenanceDowngrades += 1;
      state.takesProvenance = false;
      ({ response, superseded, attempts, elapsedMs } = await putWithRetry(state, text, { stopOnSupersede: true, exchange: copy.exchange }));
      if (superseded) {
        telemetry.superseded += 1;
        recordPodMemorySyncOutcome({
          outcome: "superseded",
          statusCode: response?.status ?? null,
          durationMs: elapsedMs,
          retryCount: Math.max(0, attempts - 1),
          emitApiMetric: false,
        });
        continue;
      }
    }
    if (response?.ok) {
      state.confirmed = await saysStored(state, response, copy.exchange);
      if (state.confirmed) {
        state.stored = { ...copy, exchange: undefined };
        telemetry.succeeded += 1;
      } else {
        telemetry.unconfirmed += 1;
      }
      recordPodMemorySyncOutcome({
        outcome: state.confirmed ? "stored" : "unconfirmed",
        statusCode: response.status,
        durationMs: elapsedMs,
        retryCount: Math.max(0, attempts - 1),
        emitApiMetric: true,
      });
      // First save since unlocking: it has just said it takes the rest. The text is already safe there.
      if (state.confirmed && described && !full && state.takesProvenance && !state.wanted && state.current())
        state.takesProvenance = (await put(state, described).catch(() => null))?.status !== 422;
    } else if (response?.status === 422 && state.current()) {
      // The sandbox refused this text (it looks like it holds a secret). An older
      // copy could still name something the owner has removed, so clear it with retries.
      telemetry.secretClears += 1;
      recordPodMemorySyncOutcome({
        outcome: "secret_cleared",
        statusCode: 422,
        durationMs: elapsedMs,
        retryCount: Math.max(0, attempts - 1),
        emitApiMetric: true,
      });
      const cleared = await putWithRetry(state, { markdown: null, updatedAt: copy.updatedAt });
      state.confirmed = cleared.response?.ok === true && await saysStored(state, cleared.response);
      if (state.confirmed) telemetry.succeeded += 1;
      else telemetry.unconfirmed += 1;
      recordPodMemorySyncOutcome({
        outcome: state.confirmed ? "secret_cleared" : "unconfirmed",
        statusCode: cleared.response?.status ?? null,
        durationMs: cleared.elapsedMs,
        retryCount: Math.max(0, cleared.attempts - 1),
        emitApiMetric: true,
      });
    } else if (isRetryableFailure(response) && state.current()) {
      // Pod stayed unavailable across bounded retries (e.g. cold restart): re-enqueue
      // so the latest save or delete durably converges once the pod comes back.
      telemetry.deferredRetries += 1;
      recordPodMemorySyncOutcome({
        outcome: "deferred_retry",
        statusCode: response?.status ?? null,
        durationMs: elapsedMs,
        retryCount: Math.max(0, attempts - 1),
        emitApiMetric: true,
      });
      if (!state.wanted) {
        scheduleDeferredRetry(state, copy);
        return;
      }
    } else if (response && state.current()) {
      // Non-retryable client refusal (e.g. 404 on older agent): leave stored unset so
      // a future save/chat can try again without spinning.
      telemetry.clientRefusals += 1;
      recordPodMemorySyncOutcome({
        outcome: "client_refused",
        statusCode: response.status,
        durationMs: elapsedMs,
        retryCount: Math.max(0, attempts - 1),
        emitApiMetric: true,
      });
    } else if (!state.current()) {
      recordPodMemorySyncOutcome({
        outcome: "aborted",
        statusCode: response?.status ?? null,
        durationMs: elapsedMs,
        retryCount: Math.max(0, attempts - 1),
        emitApiMetric: false,
      });
    }
  }
}

/** Resolves true only when the sandbox confirmed it holds this text or a later one from this app. */
export function syncMemoryDocumentToPod(input: { userId: string; markdown: string; updatedAt: string | null;
  provenance?: MemoryProvenance; exchange?: PendingExchange }): Promise<boolean> {
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.ownerId !== input.userId) return Promise.resolve(false);
  if (sync?.userId !== input.userId || !sync.current()) {
    if (sync) {
      clearDeferredRetry(sync);
      sync.wakeSleep?.();
    }
    const epoch = snapshotVaultSessionEpoch();
    sync = {
      userId: input.userId, running: null, wanted: null, stored: null, confirmed: false, takesProvenance: false, retryTimer: null, wakeSleep: null,
      current: () => isFirebaseSessionOwnerCurrent(principal) && isVaultSessionEpochCurrent(epoch),
    };
  }
  const state = sync;
  if (!state.current()) return Promise.resolve(false);
  clearDeferredRetry(state);
  // A memory never saved yet has no date: any later save must win over it.
  state.wanted = { exchange: input.exchange, markdown: input.markdown, updatedAt: input.updatedAt ?? new Date(0).toISOString(),
    ...(input.provenance ? { provenance: input.provenance } : {}) };
  // Wake any in-flight retry backoff immediately so the newer save/delete takes over.
  state.wakeSleep?.();
  state.running ??= drain(state).finally(() => { state.running = null; });
  return state.running.then(() => state.confirmed && state.current());
}
