import { PodNotReachedError, PodSendUnconfirmedError, isAgentStillWaking, notReachedBeforeSend } from "@/lib/agent/owner-pod-wake";
import { legacyReceiptResult } from "@/lib/mail/receipt-availability";
import {
  admittedPodActionIds,
  clientWikiRecallVersion,
  hasPodReceiptTools,
  plaidConnectorToolVersion,
  projectPodActionTools,
  projectPodReceiptTools,
  receiptToolVersion,
} from "./pod-chat-receipt-capabilities";

/**
 * When each agent address last gave a real answer. An agent that answered this
 * recently is awake, so its next turn goes straight out. Scale-to-zero waits
 * minutes of idle time (Azure Container Apps defaults to 300 s), well past this.
 */
const agentAnswered = new Map<string, number>();
const fencedProbeAttempts = new Map<string, number>();
const AGENT_AWAKE_MS = 60_000;
const RECENT_ANSWER_WINDOW_MS = 300_000;
const MAX_FENCED_PROBE_RETRIES = 2;

export function markAgentAnswered(url: string): void {
  agentAnswered.set(url, Date.now());
}

export function hasRecentAgentAnswer(now = Date.now()): boolean {
  for (const answeredAt of agentAnswered.values()) {
    if (now - answeredAt <= RECENT_ANSWER_WINDOW_MS) return true;
  }
  return false;
}

/** Forget which agents answered recently. Tests start from a cold agent. */
export function forgetAgentAnswers(): void {
  agentAnswered.clear();
  fencedProbeAttempts.clear();
}

function isCancellation(error: unknown, signal?: AbortSignal | null): boolean {
  return (
    Boolean(signal?.aborted) ||
    (error instanceof DOMException && error.name === "AbortError")
  );
}

/**
 * A version 1 pod may run the older validator that refuses the newer receipt
 * setup codes, so its continuation carries them in the generic form. The device
 * still shows its setup card from the specific code, and a hub turn never passes
 * through here.
 */
function legacyReceiptResults(request: RequestInit, version: 1 | 2): RequestInit {
  const turn = JSON.parse(String(request.body)) as { forwardedProps?: { receiptToolResults?: unknown } } | null;
  const results = turn?.forwardedProps?.receiptToolResults;
  if (!turn?.forwardedProps || !Array.isArray(results)) return request;
  turn.forwardedProps.receiptToolResults = results.map((item: { result?: unknown } | null) => {
    const result = legacyReceiptResult(item?.result, version);
    return result === item?.result ? item : { ...item, result };
  });
  return { ...request, body: JSON.stringify(turn) };
}

/**
 * Send a chat turn so that a failure is classified honestly. A sleeping agent
 * whose ingress resets the first connection would otherwise fail the turn's own
 * POST, where nothing proves whether it arrived. So an agent not heard from
 * recently is asked a cheap, side-effect-free question first (capabilities): if
 * that gets no answer, or only a gateway page, the turn provably was never sent
 * and can wait for the wake. A failure of the POST itself stays ambiguous.
 */
const receiptCapabilities = new WeakMap<
  object,
  {
    version: 0 | 1 | 2 | 3;
    plaidVersion: 0 | 1;
    clientWikiVersion: 0 | 1;
    admittedActions: ReadonlySet<string> | null;
    checkedAt: number;
  }
>();

export async function sendChatTurn(
  url: string,
  request: RequestInit,
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  directVerifiedAt?: number,
  session?: object,
  assertCurrent?: () => void,
): Promise<Response> {
  const now = Date.now();
  const receipts = hasPodReceiptTools(request);
  const cached = session ? receiptCapabilities.get(session) : undefined;
  const freshCache = cached && now - cached.checkedAt <= AGENT_AWAKE_MS ? cached : undefined;
  let version = freshCache?.version;
  let plaidVersion: 0 | 1 = freshCache?.plaidVersion ?? 0;
  let clientWikiVersion: 0 | 1 = freshCache?.clientWikiVersion ?? 0;
  let admittedActions = freshCache?.admittedActions ?? null;
  const recentlyAdmitted =
    typeof directVerifiedAt === "number" &&
    Number.isFinite(directVerifiedAt) &&
    directVerifiedAt <= now &&
    now - directVerifiedAt <= AGENT_AWAKE_MS;
  const answeredAt = agentAnswered.get(url);
  if (
    (receipts && version === undefined) ||
    (!recentlyAdmitted && (answeredAt === undefined || now - answeredAt > AGENT_AWAKE_MS))
  ) {
    let probe: Response;
    try {
      probe = await fetch(`${url}/api/one/pod/agent-chat/capabilities`, {
        method: "GET",
        headers: request.headers,
        credentials: "omit",
        cache: "no-store",
        signal: request.signal,
      });
    } catch (error) {
      if (isCancellation(error, request.signal)) throw error;
      throw notReachedBeforeSend();
    }
    if (isAgentStillWaking(probe)) {
      void probe.body?.cancel().catch(() => undefined);
      throw new PodNotReachedError();
    }
    const probeContentType = (probe.headers.get("content-type") ?? "").toLowerCase();
    if (probe.status === 503 && probeContentType.includes("application/json")) {
      const errPayload = (await probe.json().catch(() => null)) as {
        detail?: { code?: unknown };
      } | null;
      if (errPayload?.detail?.code === "fenced") {
        const attempts = (fencedProbeAttempts.get(url) ?? 0) + 1;
        if (attempts <= MAX_FENCED_PROBE_RETRIES) {
          fencedProbeAttempts.set(url, attempts);
          throw new PodNotReachedError();
        }
        fencedProbeAttempts.delete(url);
        if (receipts) throw new Error("POD_CHAT_CAPABILITIES_UNAVAILABLE");
        return new Response(JSON.stringify(errPayload), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      fencedProbeAttempts.delete(url);
      if (receipts) throw new Error("POD_CHAT_CAPABILITIES_UNAVAILABLE");
    } else {
      fencedProbeAttempts.delete(url);
    }
    if (probe.status === 401) {
      return probe;
    }
    if (receipts) {
      if (!probe.ok) {
        void probe.body?.cancel().catch(() => undefined);
        throw new Error("POD_CHAT_CAPABILITIES_UNAVAILABLE");
      }
      const payload = await probe.json().catch(() => null);
      version = receiptToolVersion(payload);
      plaidVersion = plaidConnectorToolVersion(payload);
      clientWikiVersion = clientWikiRecallVersion(payload);
      admittedActions = admittedPodActionIds(payload);
      if (session) {
        receiptCapabilities.set(session, {
          version,
          plaidVersion,
          clientWikiVersion,
          admittedActions,
          checkedAt: Date.now(),
        });
      }
    } else {
      void probe.body?.cancel().catch(() => undefined);
    }
    if (probe.ok) {
      agentAnswered.set(url, Date.now());
    }
  }
  assertCurrent?.();
  if (receipts) {
    if (version === undefined) throw new Error("POD_CHAT_CAPABILITIES_INVALID");
    request = projectPodReceiptTools(request, version);
    if (version === 1 || version === 2) request = legacyReceiptResults(request, version);
  }
  request = projectPodActionTools(request, admittedActions, {
    plaidVersion,
    clientWikiVersion,
  });
  try {
    const response = await fetch(`${url}/api/one/pod/agent-chat`, request);
    // A gateway can time out after the pod accepted the turn. Only the earlier
    // read-only probe proves non-delivery; never let this POST enter wake retries.
    if (isAgentStillWaking(response)) {
      agentAnswered.delete(url);
      if (session) receiptCapabilities.delete(session);
      void response.body?.cancel().catch(() => undefined);
      throw new PodSendUnconfirmedError();
    }
    if (response.ok) {
      markAgentAnswered(url);
    }
    return response;
  } catch (error) {
    if (isCancellation(error, request.signal)) throw error;
    agentAnswered.delete(url);
    if (session) receiptCapabilities.delete(session);
    throw new PodSendUnconfirmedError();
  }
}
