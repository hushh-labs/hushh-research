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
import { isMemoryV2CorePage, isMemoryV2Markdown, parseMemoryV2 } from "@/lib/pkm/memory-v2";
import { HARD_PRIVATE_MEMORY_FOLDERS, hasSensitiveMemoryWording, memoryPageId, reconcileMemorySensitivity, type MemoryPageSensitivity, type MemoryProvenance } from "@/lib/pkm/memory-v3";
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

/** `provenance` and `pageSensitivity` are left out when unknown; the sandbox then keeps what it has. */
type PendingExchange = false | ((facts: readonly string[]) => Promise<void>);
type Copy = {
  markdown: string; updatedAt: string; provenance?: MemoryProvenance;
  pageSensitivity?: Record<string, MemoryPageSensitivity>; exchange?: PendingExchange;
};
type Body = {
  markdown: string | null; updatedAt: string; provenance?: MemoryProvenance;
  pageSensitivity?: Record<string, MemoryPageSensitivity>;
};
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
  /** Its last answer said it takes `pageSensitivity`. Negotiated independently for 26.12.5 safety. */
  takesSensitivity: boolean;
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

const TERMINAL_LOCAL_ROUTE_REFUSALS = new Set([
  "POD_APP_ROUTE_REFUSED",
  "POD_MEMORY_DOCUMENT_REQUEST_REFUSED",
]);

function isLocalClientRefusal(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return TERMINAL_LOCAL_ROUTE_REFUSALS.has(msg);
}

async function probeCapabilities(state: Sync): Promise<{ response: Response | null; localRefused: boolean }> {
  try {
    const response = await ApiService.ownerPodRequest("memory/document/capabilities", {
      method: "GET",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }, false, undefined, undefined, state.current);
    return { response, localRefused: false };
  } catch (error) {
    return { response: null, localRefused: isLocalClientRefusal(error) };
  }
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
  const answer = await response.json().catch(() => null) as { stored?: unknown; provenanceVersion?: unknown; sensitivityVersion?: unknown; pendingFacts?: unknown } | null;
  state.takesProvenance = answer?.provenanceVersion === 1;
  state.takesSensitivity = answer?.sensitivityVersion === 1;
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

function foldPageSensitivityMap(
  raw: Record<string, unknown>,
): Record<string, MemoryPageSensitivity> {
  const folded: Record<string, MemoryPageSensitivity> = {};
  for (const [key, val] of Object.entries(raw)) {
    const cleanKey = key.trim().toLowerCase();
    if (!cleanKey) continue;
    const norm = typeof val === "string" ? val.trim().toLowerCase() : "";
    const effective: MemoryPageSensitivity = norm === "standard" ? "standard" : "private";
    folded[cleanKey] = folded[cleanKey] === "private" || effective === "private" ? "private" : "standard";
  }
  return folded;
}

function isPrivateMemoryPage(
  page: { slug: string; folder: string | null; body?: string },
  pageSensitivity: Record<string, MemoryPageSensitivity>,
  pageId?: string,
): boolean {
  if (isMemoryV2CorePage(page.slug)) return false;
  if (page.folder && HARD_PRIVATE_MEMORY_FOLDERS.has(page.folder)) return true;
  if (page.body && hasSensitiveMemoryWording(page.body)) return true;
  const folded = foldPageSensitivityMap(pageSensitivity as Record<string, unknown>);
  const bySlug = folded[page.slug.trim().toLowerCase()];
  const byId = pageId ? folded[pageId.trim().toLowerCase()] : undefined;
  const labels = [bySlug, byId].filter((label): label is MemoryPageSensitivity => label !== undefined);
  // Strict allowlist & private-wins across folded slug/wpg_ aliases.
  return !labels.length || labels.some((label) => label !== "standard");
}

function effectivePageSensitivity(
  markdown: string,
  supplied?: Record<string, MemoryPageSensitivity>,
): Record<string, MemoryPageSensitivity> | undefined {
  if (supplied) return foldPageSensitivityMap(supplied as Record<string, unknown>);
  if (!isMemoryV2Markdown(markdown)) return undefined;
  return reconcileMemorySensitivity({ previous: null, markdown }).pages;
}

const MALFORMED_PAGE_MARKER_RE = /^[ \t]*<!--[ \t]*page[ \t]*:/im;

function hasPrivateMemoryPagesSync(
  markdown: string,
  pageSensitivity?: Record<string, MemoryPageSensitivity>,
): boolean {
  if (!isMemoryV2Markdown(markdown)) {
    // All-lowercase or indented page-like markers fail closed: force capability probe before any PUT.
    return MALFORMED_PAGE_MARKER_RE.test(markdown);
  }
  const parsed = parseMemoryV2(markdown, { strictValues: true });
  // Fail closed on malformed/duplicate-marker/invalid-value documents: require capability probe before any PUT.
  if (!parsed.ok) return true;
  // Reject any indented or lowercase embedded page marker inside a page body (e.g. hidden private page).
  if (parsed.pages.some((page) => MALFORMED_PAGE_MARKER_RE.test(page.body))) return true;
  if (!pageSensitivity) return true;
  return parsed.pages.some((page) => {
    if (!page.body.trim()) return false;
    if (isMemoryV2CorePage(page.slug)) {
      return (page.slug === "memory" || page.slug === "identity") && hasSensitiveMemoryWording(page.body);
    }
    return isPrivateMemoryPage(page, pageSensitivity);
  });
}

async function hasPrivateMemoryPagesWithIds(
  markdown: string,
  pageSensitivity: Record<string, MemoryPageSensitivity>,
): Promise<boolean> {
  if (!isMemoryV2Markdown(markdown)) {
    return MALFORMED_PAGE_MARKER_RE.test(markdown);
  }
  const parsed = parseMemoryV2(markdown, { strictValues: true });
  // Fail closed on malformed/duplicate-marker/invalid-value documents: require capability probe before any PUT.
  if (!parsed.ok) return true;
  if (parsed.pages.some((page) => MALFORMED_PAGE_MARKER_RE.test(page.body))) return true;
  if (
    parsed.pages.some(
      (page) =>
        (page.slug === "memory" || page.slug === "identity") &&
        page.body.trim().length > 0 &&
        hasSensitiveMemoryWording(page.body),
    )
  ) {
    return true;
  }
  const nonEmpty = parsed.pages.filter((page) => !isMemoryV2CorePage(page.slug) && page.body.trim().length > 0);
  if (!nonEmpty.length) return false;
  const ids = await Promise.all(nonEmpty.map((page) => memoryPageId(page.slug)));
  return nonEmpty.some((page, idx) => isPrivateMemoryPage(page, pageSensitivity, ids[idx]));
}

const sameProvenance = (a: Copy, b: Copy) =>
  (!a.provenance || JSON.stringify(a.provenance) === JSON.stringify(b.provenance ?? null)) &&
  (!a.pageSensitivity || JSON.stringify(a.pageSensitivity) === JSON.stringify(b.pageSensitivity ?? null));

async function drain(state: Sync): Promise<void> {
  clearDeferredRetry(state);
  while (state.wanted && state.current()) {
    const rawCopy = state.wanted;
    state.wanted = null;
    // Enforce page sensitivity policy at the shared sync boundary even when a caller omits it.
    const resolvedSensitivity = effectivePageSensitivity(rawCopy.markdown, rawCopy.pageSensitivity);
    const copy: Copy = resolvedSensitivity
      ? { ...rawCopy, pageSensitivity: resolvedSensitivity }
      : rawCopy;
    // Same rule as the sandbox. A later save of an old text is sent again: another
    // device may have stored something else in between.
    if (copy.exchange === undefined && state.stored && copy.markdown === state.stored.markdown && sameProvenance(copy, state.stored) && Date.parse(copy.updatedAt) <= Date.parse(state.stored.updatedAt)) {
      state.confirmed = true;
      continue;
    }
    state.confirmed = false;
    state.stored = null;
    const hasWpgKeys = Boolean(
      copy.pageSensitivity && Object.keys(copy.pageSensitivity).some((k) => k.trim().toLowerCase().startsWith("wpg_")),
    );
    const hasPrivate = hasWpgKeys
      ? await hasPrivateMemoryPagesWithIds(copy.markdown, copy.pageSensitivity!)
      : hasPrivateMemoryPagesSync(copy.markdown, copy.pageSensitivity);
    const text: Body = { markdown: copy.markdown, updatedAt: copy.updatedAt };
    const describedBody = (prov: boolean, sens: boolean): Body | null => {
      const extra: Partial<Body> = {
        ...(prov && copy.provenance ? { provenance: copy.provenance } : {}),
        ...(sens && copy.pageSensitivity ? { pageSensitivity: copy.pageSensitivity } : {}),
      };
      return Object.keys(extra).length ? { ...text, ...extra } : null;
    };

    // Read-only capability check BEFORE any write carrying private pages.
    // Never probe with a shortened PUT (which mutates the store and trips deletion fences),
    // and never publish private pages without confirmed sensitivityVersion: 1 support.
    if (hasPrivate && !state.takesSensitivity) {
      const probeStart = nowMs();
      const { response: capRes, localRefused } = await probeCapabilities(state);
      const probeMs = nowMs() - probeStart;
      if (!state.current()) {
        recordPodMemorySyncOutcome({
          outcome: "aborted",
          statusCode: capRes?.status ?? null,
          durationMs: probeMs,
          retryCount: 0,
          emitApiMetric: false,
        });
        continue;
      }
      if (state.wanted !== null) {
        telemetry.superseded += 1;
        recordPodMemorySyncOutcome({
          outcome: "superseded",
          statusCode: capRes?.status ?? null,
          durationMs: probeMs,
          retryCount: 0,
          emitApiMetric: false,
        });
        continue;
      }
      if (localRefused) {
        // Local client/route refusal is terminal — never treat as a network failure or retry every 15s.
        telemetry.clientRefusals += 1;
        recordPodMemorySyncOutcome({
          outcome: "client_refused",
          statusCode: null,
          durationMs: probeMs,
          retryCount: 0,
          emitApiMetric: false,
        });
        continue;
      }
      if (capRes?.ok) {
        const caps = await capRes.json().catch(() => null) as { provenanceVersion?: unknown; sensitivityVersion?: unknown } | null;
        state.takesProvenance = caps?.provenanceVersion === 1;
        state.takesSensitivity = caps?.sensitivityVersion === 1;
      } else if (isRetryableFailure(capRes)) {
        if (!capRes) telemetry.networkFailures += 1;
        telemetry.deferredRetries += 1;
        recordPodMemorySyncOutcome({
          outcome: "deferred_retry",
          statusCode: capRes?.status ?? null,
          durationMs: probeMs,
          retryCount: 0,
          emitApiMetric: false,
        });
        if (!state.wanted) {
          scheduleDeferredRetry(state, copy);
          return;
        }
        continue;
      }
      if (!state.takesSensitivity) {
        // Legacy or unverified sandbox: preserve its existing copy untouched (no shortened PUT,
        // no unlabelled private-page upload).
        telemetry.clientRefusals += 1;
        recordPodMemorySyncOutcome({
          outcome: "client_refused",
          statusCode: capRes?.status ?? null,
          durationMs: probeMs,
          retryCount: 0,
          emitApiMetric: false,
        });
        continue;
      }
    }

    const full = describedBody(state.takesProvenance, state.takesSensitivity);
    let sentBody: Body = full ?? text;
    let { response, superseded, attempts, elapsedMs } = await putWithRetry(state, sentBody, { stopOnSupersede: true, exchange: copy.exchange });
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
      telemetry.provenanceDowngrades += 1;
      state.takesProvenance = false;
      state.takesSensitivity = false;
      if (hasPrivate) {
        // Downgraded sandbox rejected sensitivity policy: preserve existing copy untouched
        // instead of writing a shortened copy or leaking private pages unlabelled.
        telemetry.clientRefusals += 1;
        recordPodMemorySyncOutcome({
          outcome: "client_refused",
          statusCode: 422,
          durationMs: elapsedMs,
          retryCount: Math.max(0, attempts - 1),
          emitApiMetric: true,
        });
        continue;
      }
      sentBody = text;
      ({ response, superseded, attempts, elapsedMs } = await putWithRetry(state, sentBody, { stopOnSupersede: true, exchange: copy.exchange }));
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
      const storedOk = await saysStored(state, response, copy.exchange);
      // For documents containing only standard/core pages, follow up once if the sandbox
      // just announced provenance/sensitivity support, and require confirmation before
      // reporting sensitivity as stored.
      if (copy.pageSensitivity && !sentBody.pageSensitivity && storedOk && state.takesSensitivity && !state.wanted && state.current()) {
        const atomicBody = describedBody(state.takesProvenance, true)!;
        const atomic = await putWithRetry(state, atomicBody, { stopOnSupersede: true });
        if (atomic.superseded) {
          telemetry.superseded += 1;
          recordPodMemorySyncOutcome({
            outcome: "superseded",
            statusCode: atomic.response?.status ?? null,
            durationMs: atomic.elapsedMs,
            retryCount: Math.max(0, atomic.attempts - 1),
            emitApiMetric: false,
          });
          continue;
        }
        if (atomic.response?.ok && await saysStored(state, atomic.response)) {
          state.confirmed = true;
          state.stored = {
            markdown: copy.markdown,
            updatedAt: copy.updatedAt,
            ...(atomicBody.provenance ? { provenance: atomicBody.provenance } : {}),
            pageSensitivity: copy.pageSensitivity,
          };
          telemetry.succeeded += 1;
          recordPodMemorySyncOutcome({
            outcome: "stored",
            statusCode: atomic.response.status,
            durationMs: atomic.elapsedMs,
            retryCount: Math.max(0, atomic.attempts - 1),
            emitApiMetric: true,
          });
        } else {
          if (atomic.response?.status === 422) {
            state.takesSensitivity = false;
            state.takesProvenance = false;
          }
          state.confirmed = false;
          state.stored = null;
          telemetry.unconfirmed += 1;
          recordPodMemorySyncOutcome({
            outcome: "unconfirmed",
            statusCode: atomic.response?.status ?? null,
            durationMs: atomic.elapsedMs,
            retryCount: Math.max(0, atomic.attempts - 1),
            emitApiMetric: true,
          });
        }
        continue;
      }
      state.confirmed = storedOk;
      if (state.confirmed) {
        state.stored = {
          markdown: copy.markdown,
          updatedAt: copy.updatedAt,
          ...(sentBody.provenance ? { provenance: sentBody.provenance } : {}),
          ...(sentBody.pageSensitivity ? { pageSensitivity: sentBody.pageSensitivity } : {}),
        };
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
      // First save since unlocking (provenance-only): follow up with provenance now that it announced support.
      const followUp = describedBody(state.takesProvenance, state.takesSensitivity);
      if (state.confirmed && followUp && !full && !state.wanted && state.current()) {
        const res = await put(state, followUp).catch(() => null);
        if (res?.status === 422) {
          state.takesProvenance = false;
          state.takesSensitivity = false;
        } else if (res?.ok && await saysStored(state, res)) {
          state.stored = {
            markdown: copy.markdown,
            updatedAt: copy.updatedAt,
            ...(followUp.provenance ? { provenance: followUp.provenance } : {}),
            ...(followUp.pageSensitivity ? { pageSensitivity: followUp.pageSensitivity } : {}),
          };
        }
      }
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
  provenance?: MemoryProvenance; pageSensitivity?: Record<string, MemoryPageSensitivity>; exchange?: PendingExchange }): Promise<boolean> {
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.ownerId !== input.userId) return Promise.resolve(false);
  if (sync?.userId !== input.userId || !sync.current()) {
    if (sync) {
      clearDeferredRetry(sync);
      sync.wakeSleep?.();
    }
    const epoch = snapshotVaultSessionEpoch();
    sync = {
      userId: input.userId, running: null, wanted: null, stored: null, confirmed: false, takesProvenance: false, takesSensitivity: false, retryTimer: null, wakeSleep: null,
      current: () => isFirebaseSessionOwnerCurrent(principal) && isVaultSessionEpochCurrent(epoch),
    };
  }
  const state = sync;
  if (!state.current()) return Promise.resolve(false);
  clearDeferredRetry(state);
  // A memory never saved yet has no date: any later save must win over it.
  state.wanted = { exchange: input.exchange, markdown: input.markdown, updatedAt: input.updatedAt ?? new Date(0).toISOString(),
    ...(input.provenance ? { provenance: input.provenance } : {}),
    ...(input.pageSensitivity ? { pageSensitivity: input.pageSensitivity } : {}) };
  // Wake any in-flight retry backoff immediately so the newer save/delete takes over.
  state.wakeSleep?.();
  state.running ??= drain(state).finally(() => { state.running = null; });
  return state.running.then(() => state.confirmed && state.current());
}
