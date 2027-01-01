import { NATIVE_REJOIN_DELAYS_MS, NATIVE_REJOIN_IDLE_MS, waitToRejoin } from "./stream-rejoin-timing";
import type { PuppyConversation, PuppyOwner } from "./puppy-history";
import { Capacitor } from "@capacitor/core";
import { parseSSEBlocks } from "@/lib/streaming/sse-parser";
import { getOrCreateRequestId } from "@/lib/observability/request-id";

/** Bound preparation separately so cold admission cannot consume inference time. */
export const PUPPY_TURN_DEADLINE_MS = 205_000;
/** Above the pod's 155-second turn ceiling, including streamed-body settlement. */
export const PUPPY_INFERENCE_DEADLINE_MS = 170_000;

export type PuppyPodStreamResult = {
  model: string;
  modelReported: boolean;
  provider: string;
  grounded: boolean;
  runtimeMode: string;
  degraded?: string;
  conversation?: PuppyConversation;
};

export type PuppyPodTurnInput = {
  hushhId: string;
  vaultOwnerToken?: string;
  message: string;
  conversationId: string;
  puppyDeviceId: string;
  puppyModel?: string;
  puppyCatalogVersion?: string;
  saved?: { owner: PuppyOwner; revision: number };
  history: Array<{ role: "user" | "assistant"; content: string }>;
  signal?: AbortSignal;
  onDispatch?: () => void;
  onToken: (text: string) => void;
  /** Display-only reasoning from the local model, when the device forwards it. */
  onThinking?: (text: string) => void;
};

/** The pod sends something at least every 10 seconds, so a longer silence is a dead connection. */
const PUPPY_SILENT_MS = 15_000;

/** Closing a view detaches its reader. Only Stop or the deadline cancels the turn. */
export const PUPPY_VIEW_CLOSED = Symbol("Puppy view closed");

/** One request identity ties the admitted stream to its explicit stop. */
export function streamDirectPuppyTurn(input: PuppyPodTurnInput, transport: {
  open: (body: string, signal: AbortSignal, requestId: string, dispatched: () => void) => Promise<Response | null>;
  rejoin?: (requestId: string, after: number, signal: AbortSignal) => Promise<Response>;
  stop: (requestId: string) => Promise<boolean>;
}): Promise<PuppyPodStreamResult> {
  const requestId = getOrCreateRequestId(null);
  let dispatched = false;
  return consumePuppyPodStream({
    signal: input.signal,
    onToken: input.onToken,
    onThinking: input.onThinking,
    rejoin: transport.rejoin && ((after, signal) => transport.rejoin!(requestId, after, signal)),
    cancel: () => dispatched ? transport.stop(requestId) : Promise.resolve(true),
    open: (signal, startInference) => transport.open(JSON.stringify({
      message: input.message, conversationId: input.conversationId,
      runtimeProvider: "puppy", puppyDeviceId: input.puppyDeviceId,
      puppyModel: input.puppyModel, puppyCatalogVersion: input.puppyCatalogVersion,
      ...(input.saved ? { puppyThreadRevision: input.saved.revision } : { history: input.history }),
    }), signal, requestId, () => {
      signal.throwIfAborted();
      if (dispatched) return;
      dispatched = true;
      startInference();
      input.onDispatch?.();
    }),
  });
}

/** The web request must keep the caller's abort signal after response headers. */
export async function fetchDirectPuppyStream(url: string, init: RequestInit): Promise<Response> {
  return Capacitor.isNativePlatform()
    ? (await import("./native-sse-fetch")).nativeStreamFetch(url, init)
    : fetch(url, init);
}

/** Admission may outlive an HTTP abort; its losing continuation must not dispatch. */
async function openWhileActive(open: (signal: AbortSignal) => Promise<Response | null>, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([open(signal), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Apply one SSE event; returns the terminal result, or null to keep reading. */
function readStreamEvent(
  event: { event?: string; data: string },
  totals: { text: number; thinking: number },
  handlers: { onToken: (text: string) => void; onThinking?: (text: string) => void },
): PuppyPodStreamResult | null {
  if (event.event === "token" || event.event === "thinking") {
    const delta = JSON.parse(event.data) as { text?: unknown };
    if (typeof delta.text !== "string") throw new Error("PUPPY_STREAM_INVALID");
    if (event.event === "token") {
      totals.text += delta.text.length;
      if (totals.text > 262_144) throw new Error("PUPPY_STREAM_TOO_LARGE");
      handlers.onToken(delta.text);
      return null;
    }
    // The pod bounds the trail at 64k; past this it is a broken peer.
    totals.thinking += delta.text.length;
    if (totals.thinking > 131_072) throw new Error("PUPPY_STREAM_TOO_LARGE");
    handlers.onThinking?.(delta.text);
    return null;
  }
  if (event.event === "error") {
    const failure = JSON.parse(event.data) as { code?: unknown };
    throw new Error(typeof failure.code === "string" ? failure.code : "PUPPY_STREAM_FAILED");
  }
  if (event.event !== "done") return null;
  const result = JSON.parse(event.data) as Record<string, unknown>;
  if (typeof result.model !== "string" || typeof result.modelReported !== "boolean")
    throw new Error("PUPPY_STREAM_INVALID");
  return {
    ...(result.conversation && typeof result.conversation === "object" ? { conversation: result.conversation as PuppyConversation } : {}),
    model: result.model,
    modelReported: result.modelReported,
    provider: String(result.provider ?? "puppy"),
    grounded: result.grounded === true,
    runtimeMode: String(result.runtimeMode ?? "puppy_relay"),
    ...(typeof result.degraded === "string" ? { degraded: result.degraded } : {}),
  };
}

/** Own the abort listener until the stream reaches a terminal event or fails. */
export async function consumePuppyPodStream(input: {
  signal?: AbortSignal;
  open: (signal: AbortSignal, startInference: () => void) => Promise<Response | null>;
  onToken: (text: string) => void;
  onThinking?: (text: string) => void;
  rejoin?: (after: number, signal: AbortSignal) => Promise<Response>;
  cancel?: () => Promise<boolean>;
}): Promise<PuppyPodStreamResult> {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) abortFromCaller();
  else input.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const abortAtDeadline = () => controller.abort(
    new DOMException("Puppy stream timed out", "TimeoutError"),
  );
  let deadline = setTimeout(abortAtDeadline, PUPPY_TURN_DEADLINE_MS);
  let inferenceStarted = false;
  const startInference = () => {
    controller.signal.throwIfAborted();
    if (inferenceStarted) return;
    inferenceStarted = true;
    clearTimeout(deadline);
    deadline = setTimeout(abortAtDeadline, PUPPY_INFERENCE_DEADLINE_MS);
  };
  try {
    const { signal } = controller;
    const totals = { text: 0, thinking: 0 };
    let after = 0;
    let attempt = 0;
    const reconnect = async () => {
      const rejoin = input.rejoin;
      if (!rejoin || !inferenceStarted) throw new Error("PUPPY_STREAM_INTERRUPTED");
      for (const delay of NATIVE_REJOIN_DELAYS_MS.slice(attempt)) {
        attempt += 1;
        await waitToRejoin(delay, signal);
        signal.throwIfAborted();
        try {
          const next = await openWhileActive((signal) => rejoin(after, signal), signal);
          if (next?.ok && next.body) return next;
          void next?.body?.cancel().catch(() => undefined);
          if (!next || next.status < 500) break;
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
      throw new Error("PUPPY_STREAM_INTERRUPTED");
    };
    let response = await openWhileActive(
      (signal) => input.open(signal, startInference), signal,
    ).catch((error) => {
      if (!signal.aborted && input.rejoin && inferenceStarted && error instanceof TypeError)
        return reconnect();
      throw error;
    });
    for (;;) {
      if (!response?.body || !response.ok) throw new Error("PUPPY_DIRECT_BYOC_REQUIRED");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let remainder = "";
      const cancelReader = () => { void reader.cancel().catch(() => undefined); };
      // A suspended WebView may retain a socket that will never read again.
      const documentView = input.rejoin && typeof document !== "undefined" ? document : null;
      let heardAt = Date.now();
      const resume = () => {
        // A live one stays: a private agent from before rejoining ends the reply when its reader leaves.
        if (documentView?.visibilityState === "visible" && Date.now() - heardAt > PUPPY_SILENT_MS) cancelReader();
      };
      documentView?.addEventListener("visibilitychange", resume);
      signal.addEventListener("abort", cancelReader, { once: true });
      try {
        signal.throwIfAborted();
        while (true) {
          // Several missed heartbeats can mean a suspended phone has a stale socket.
          const idle = input.rejoin && after > 0 ? setTimeout(cancelReader, NATIVE_REJOIN_IDLE_MS) : undefined;
          const chunk = await reader.read().catch(() => null).finally(() => clearTimeout(idle));
          signal.throwIfAborted();
          if (!chunk || chunk.done) break;
          heardAt = Date.now();
          const parsed = parseSSEBlocks(decoder.decode(chunk.value, { stream: true }), remainder);
          remainder = parsed.remainder;
          if (remainder.length > 131_072) throw new Error("PUPPY_STREAM_INVALID");
          for (const event of parsed.events) {
            const result = readStreamEvent(event, totals, input);
            if (result) return result;
            if (event.event === "token" || event.event === "thinking") {
              after++;
              attempt = 0; // The connection works again, so the next drop gets every try.
            }
          }
        }
      } finally {
        documentView?.removeEventListener("visibilitychange", resume);
        signal.removeEventListener("abort", cancelReader);
        cancelReader();
        reader.releaseLock();
      }
      response = await reconnect();
    }
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason !== PUPPY_VIEW_CLOSED && input.cancel) {
      // HTTP edges may retain the upstream request after browser abort.
      // A local reader stop alone cannot advertise authoritative cancellation.
      let stopTimer: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([
        input.cancel().catch(() => false),
        new Promise<boolean>((resolve) => { stopTimer = setTimeout(() => resolve(false), 12_000); }),
      ]).finally(() => clearTimeout(stopTimer));
      if (!stopped) throw new Error("PUPPY_CANCEL_UNCONFIRMED");
    }
    throw error;
  } finally {
    clearTimeout(deadline);
    input.signal?.removeEventListener("abort", abortFromCaller);
  }
}
