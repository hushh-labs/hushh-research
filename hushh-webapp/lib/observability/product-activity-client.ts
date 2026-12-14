/** Private best-effort observations. Bounded memory only; no payloads or send authority. */
import contract from "@/contracts/plg/observability-actions.v1.json";
import {
  inferObservationSurfaceFromPathname,
  normalizeObservationSurface,
  snapshotProductActivityScope,
  isProductActivityScopeCurrent,
  type ObservationSurface,
  type ProductActivityScope,
} from "./product-activity-scope";
import { ApiService } from "@/lib/services/api-service";
import { chatKeyRefusalCode } from "@/lib/vault/one-chat-key";
import { touchSubagentFromAction } from "./subagent-email-touch-client";

type Phase = "started" | "returned" | "failed" | "cancelled" | "blocked";
type EventResult = "success" | "error" | "expected_error";
export type { ObservationSurface };
type Admission = { enabled: boolean; generation?: string; resultVersion?: number; surfaceVersion?: number };
type Observation = { scope: ProductActivityScope | null; admitted: Promise<Admission> };
type DispatchObservation = { actionId: string; id: string; captured: Observation; surface?: ObservationSurface };
// Associate only the original admission with a still-running result. Weak keys
// neither retain product results nor add observation fields to their payloads.
const dispatches = new WeakMap<object, DispatchObservation>();
let admission: { scope: ProductActivityScope; capturedAt: number; value: Promise<Admission> } | null = null;
let pending = 0;
type QueuedObservation = { actionId: string; phase: Phase; operationId: string; captured: Observation; queuedAt: number; result?: EventResult; surface?: ObservationSurface };
let queued: QueuedObservation[] = [];

function inferSurface(actionId: string, explicit?: ObservationSurface): ObservationSurface {
  const admittedExplicit = normalizeObservationSurface(explicit);
  if (admittedExplicit) return admittedExplicit;
  if (actionId.startsWith("chat:")) return "chat";
  if (typeof window !== "undefined") {
    return inferObservationSurfaceFromPathname(window.location?.pathname);
  }
  return "direct_ui";
}
const current = (item: QueuedObservation) => item.captured.scope !== null &&
  isProductActivityScopeCurrent(item.captured.scope) && Date.now() - item.queuedAt < 60_000;

function drain() {
  while (pending < 4 && queued.length) {
    const item = queued.shift()!;
    if (!current(item)) continue;
    pending++;
    void send(item.actionId, item.phase, item.operationId, item.captured, item.result, item.surface).finally(() => {
      pending--;
      drain();
    });
  }
}

function enqueue(actionId: string, phase: Phase, operationId: string, captured: Observation, result?: EventResult, surface?: ObservationSurface) {
  // In-flight reports retain their original admission. Never rebind old events
  // to a new owner/reset/epoch, and never let an old owner's queue block a new one.
  queued = queued.filter(current);
  const item = { actionId, phase, operationId, captured, queuedAt: Date.now(), result, surface };
  if (!current(item) || queued.length >= 64) return;
  queued.push(item);
  drain();
}

function observation(scope: ProductActivityScope | null): Observation {
  if (!scope || !isProductActivityScopeCurrent(scope))
    return { scope, admitted: Promise.resolve({ enabled: false }) };
  if (!admission || !isProductActivityScopeCurrent(admission.scope) || Date.now() - admission.capturedAt >= 60_000) {
    admission = { scope, capturedAt: Date.now(), value: (async () => {
      const token = await ApiService.getFirebaseIdTokenForOwner(scope.owner.userId);
      if (!token || !isProductActivityScopeCurrent(scope)) return { enabled: false };
      const response = await ApiService.apiFetch("/api/one/plg/activity", {
        headers: { Authorization: `Bearer ${token}` },
        isEffectCurrent: () => isProductActivityScopeCurrent(scope),
      });
      return response.ok ? await response.json() as Admission : { enabled: false };
    })().catch(() => ({ enabled: false })) };
  }
  // A new operation may refresh admission; terminal reports retain this exact
  // promise/epoch even after another device resets the account.
  return { scope, admitted: admission.value };
}

async function send(actionId: string, phase: Phase, operationId: string, captured: Observation, result?: EventResult, surface?: ObservationSurface) {
  const { scope } = captured;
  if (!scope || !isProductActivityScopeCurrent(scope)) return;
  try {
    const allowed = await captured.admitted;
    if (!allowed.enabled || !allowed.generation || !isProductActivityScopeCurrent(scope)) return;
    const token = await ApiService.getFirebaseIdTokenForOwner(scope.owner.userId);
    if (!token || !isProductActivityScopeCurrent(scope)) return;
    const options = { headers: { Authorization: `Bearer ${token}` },
      isEffectCurrent: () => isProductActivityScopeCurrent(scope) };
    const validSurface = normalizeObservationSurface(surface);
    await ApiService.apiFetch("/api/one/plg/activity", { ...options, method: "POST",
      body: JSON.stringify({ generation: allowed.generation, actionId, phase, operationId,
        ...(allowed.resultVersion === 1 && result ? { result } : {}),
        ...(allowed.surfaceVersion === 1 && validSurface ? { surface: validSurface } : {}) }) });
  } catch {
    // Collection failure never affects execution. This volatile buffer smooths
    // bursts; network errors, expiry, overflow and page exit can still lose reports.
  }
}

export function observeProductAction(actionId: string, phase: Phase, operationId?: string, surface?: ObservationSurface): void {
  if (typeof window === "undefined") return;
  const scope = snapshotProductActivityScope();
  touchSubagentFromAction(actionId, undefined, scope);
  const id = operationId ?? globalThis.crypto?.randomUUID?.();
  if (id) enqueue(actionId, phase, id, observation(scope), undefined, inferSurface(actionId, surface));
}

export type ProductAttempt = { started(): void; settled(phase: Exclude<Phase, "started">): void };

/** A streamed attempt retains its admission across confirmation/resume boundaries. */
export function captureProductAttempt(actionId: string, ownerId: string, operationId?: string, surface?: ObservationSurface): ProductAttempt {
  const scope = snapshotProductActivityScope();
  const inactive: ProductAttempt = { started() {}, settled() {} };
  if (typeof window === "undefined" || !scope || scope.owner.userId !== ownerId) return inactive;
  // Only an opaque UUID may cross the observation boundary; never a message/body.
  const id = operationId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(operationId)
    ? operationId : globalThis.crypto?.randomUUID?.();
  if (!id) return inactive;
  const captured = observation(scope);
  const resolvedSurface = inferSurface(actionId, surface);
  let started = false;
  let settled = false;
  return {
    started() {
      if (started || settled) return;
      started = true;
      touchSubagentFromAction(actionId, ownerId, scope);
      enqueue(actionId, "started", id, captured, undefined, resolvedSurface);
    },
    settled(phase) {
      if (!started || settled) return;
      settled = true;
      touchSubagentFromAction(actionId, ownerId, scope);
      enqueue(actionId, phase, id, captured, undefined, resolvedSurface);
    },
  };
}

/** Capture a bounded attempt for the currently validated session owner. */
export function captureScopedProductAttempt(actionId: string, operationId?: string, surface?: ObservationSurface): ProductAttempt {
  const scope = snapshotProductActivityScope();
  if (typeof window === "undefined" || !scope) return { started() {}, settled() {} };
  return captureProductAttempt(actionId, scope.owner.userId, operationId, surface);
}

function isUncertainTransportError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    ((error instanceof Error || error instanceof DOMException) &&
      ["AbortError", "TimeoutError"].includes(error.name))
  );
}

function isBlockedSpecialistTurnError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "ChatKeyUnavailableError" || error.name === "ChatKeyRefusalError") {
    return true;
  }
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number" && (status === 401 || status === 403 || status === 423)) {
    return true;
  }
  const payload = (error as { payload?: unknown }).payload;
  return chatKeyRefusalCode(payload) !== null || chatKeyRefusalCode(error.message) !== null;
}

/** Wrap a direct shared-custody specialist chat turn with paired started/terminal observations. */
export async function observeSpecialistChatTurn<T>(
  actionId:
    | "chat:agent_email"
    | "chat:agent_location"
    | "chat:agent_personal_information"
    | "chat:agent_kai",
  turn: () => Promise<T>,
): Promise<T> {
  const attempt = captureScopedProductAttempt(actionId, undefined, "chat");
  attempt.started();
  try {
    const result = await turn();
    attempt.settled("returned");
    return result;
  } catch (error: unknown) {
    // Losing the transport or deadline is not an authoritative action outcome.
    if (!isUncertainTransportError(error)) {
      attempt.settled(isBlockedSpecialistTurnError(error) ? "blocked" : "failed");
    }
    throw error;
  }
}

export function observeProductEvent(event: string, action: unknown, result: unknown, scope = snapshotProductActivityScope(), surface?: ObservationSurface): void {
  if (!Object.hasOwn(contract.events, event)) return;
  const values = (contract.events as Record<string, string[]>)[event];
  if (!values) return;
  if (values.length && (typeof action !== "string" || !values.includes(action))) return;
  const key = `observation:${event}${values.length ? `:${action}` : ""}`;
  if (typeof window !== "undefined") touchSubagentFromAction(key, scope?.owner.userId, scope);
  // Generic phases record observations, not paired/verified business outcomes.
  const phase = result === "expected_error" ? "blocked" : result === "error" ? "failed"
    : event.endsWith("_started") ? "started" : "returned";
  const id = globalThis.crypto?.randomUUID?.();
  if (id && typeof window !== "undefined") enqueue(key, phase, id, observation(scope),
    result === "success" || result === "error" || result === "expected_error" ? result : undefined,
    inferSurface(key, surface));
}

function dispatchResult<T extends { status: string }>(result: T, attempt: DispatchObservation): T {
  const { actionId, id, captured, surface } = attempt;
  const phase = result.status === "succeeded" || result.status === "completed" ? "returned"
    : result.status === "started" || result.status === "settling" ? "started"
    : result.status === "failed" ? "failed" : "blocked";
  if (phase === "started") dispatches.set(result, attempt);
  else if (typeof window !== "undefined") enqueue(actionId, phase, id, captured, undefined, surface);
  return result;
}

/** A confirmed destination settles the same attempt; timeouts remain unknown. */
export function settleProductDispatch<T extends { status: string }>(previous: object, result: T): T {
  const attempt = dispatches.get(previous);
  if (!attempt) return result;
  dispatches.delete(previous);
  return dispatchResult(result, attempt);
}

/** Wrap a dispatch without delaying a trusted browser activation. */
export function observeDispatch<T extends { status: string }>(
  actionId: string, operation: Promise<T>, surface?: ObservationSurface,
): Promise<T> {
  if (typeof window !== "undefined") touchSubagentFromAction(actionId);
  const id = globalThis.crypto?.randomUUID?.();
  if (!id) return operation;
  const captured = observation(snapshotProductActivityScope());
  const resolvedSurface = inferSurface(actionId, surface);
  if (typeof window !== "undefined") enqueue(actionId, "started", id, captured, undefined, resolvedSurface);
  return operation.then((result) => dispatchResult(result, { actionId, id, captured, surface: resolvedSurface }), (error: unknown) => {
    // Losing the transport or deadline is not an authoritative action outcome.
    const uncertain = (error instanceof Error || error instanceof DOMException) &&
      ["AbortError", "TimeoutError"].includes(error.name);
    if (!uncertain && typeof window !== "undefined") enqueue(actionId, "failed", id, captured, undefined, resolvedSurface);
    throw error;
  });
}
