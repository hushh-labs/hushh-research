import { parseSSEBlocks } from "@/lib/streaming/sse-parser";
import { combineAbortSignals } from "@/lib/utils/abort-signal";
import { ApiService } from "./api-service";

/**
 * The agent keeps a turn running when the connection to it drops, and replays
 * it from its first frame to a reader that comes back. Rejoining never sends
 * the message again.
 */

/** Three missed 15 s pings. Rejoining a turn that was only slow is harmless. */
export const NATIVE_REJOIN_IDLE_MS = 45_000;
/** Waits before each try to rejoin: at once, then backing off for about 25 s. */
export const NATIVE_REJOIN_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 8_000] as const;
const REJOIN_HEADERS_MS = 10_000;
const FIRST_FRAMES_MAX = 16;

export type RejoinOutcome =
  /** The running turn, from its first frame. */
  | { kind: "joined"; response: Response }
  /** That turn is no longer readable here: finished, or another turn is running. */
  | { kind: "gone" }
  /** Not reached this time. */
  | { kind: "unreached" };

/** Whether a stream failed underneath a turn, rather than the turn failing. */
export function connectionDropped(error: unknown): boolean {
  return error instanceof TypeError ||
    (error instanceof Error && error.message === "AGENT_STREAM_INCOMPLETE");
}

/** Wait before the next try; a returning network ends the wait early. */
export function waitToRejoin(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const online = typeof window === "undefined" ? null : window;
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      online?.removeEventListener("online", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    online?.addEventListener("online", finish, { once: true });
  });
}

/** The stream's first real frame names the turn. Keep-alive comments may precede it. */
async function namesTurn(body: ReadableStream<Uint8Array>, turnId: string): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let remainder = "";
  try {
    for (let read = 0; read < FIRST_FRAMES_MAX; read += 1) {
      const { value, done } = await reader.read();
      if (done) return false;
      const parsed = parseSSEBlocks(decoder.decode(value, { stream: true }), remainder, "message");
      remainder = parsed.remainder;
      const first = parsed.events[0];
      if (!first) continue;
      if (first.event !== "start") return false;
      const start = JSON.parse(first.data) as { turnId?: unknown } | null;
      return start?.turnId === turnId;
    }
    return false;
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** One GET for a turn this device already started. Never a second send. */
export async function rejoinNativeTurn(input: {
  conversationId: string;
  turnId: string;
  headers: HeadersInit | undefined;
  admittedPod: string | undefined;
  signal: AbortSignal;
  isCurrent: () => boolean;
  /** Opens the connection the caller watches for silence. */
  open: (send: () => Promise<Response>) => Promise<Response>;
}): Promise<RejoinOutcome> {
  const slow = new AbortController();
  const timer = setTimeout(() => slow.abort(), REJOIN_HEADERS_MS);
  const bounded = combineAbortSignals([input.signal, slow.signal]);
  const headers = new Headers(input.headers);
  headers.delete("Content-Type");
  headers.set("Accept", "text/event-stream");
  try {
    const response = await input.open(() => ApiService.ownerPodRequest(
      `agent-chat/runs/${encodeURIComponent(input.conversationId)}/stream`,
      { method: "GET", headers, signal: bounded.signal, cache: "no-store" },
      true, undefined, input.admittedPod, input.isCurrent,
    ));
    if (response.status === 204 || (response.status >= 400 && response.status < 500)) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "gone" };
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "unreached" };
    }
    const [first, rest] = response.body.tee();
    if (!(await namesTurn(first, input.turnId))) {
      void rest.cancel().catch(() => undefined);
      return bounded.signal.aborted ? { kind: "unreached" } : { kind: "gone" };
    }
    return { kind: "joined", response: new Response(rest, { status: response.status, headers: response.headers }) };
  } catch {
    return { kind: "unreached" };
  } finally {
    clearTimeout(timer);
  }
}
