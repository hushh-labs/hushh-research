"use client";

/**
 * Mobile-safe AbortSignal composition helpers.
 *
 * `AbortSignal.any()` and `AbortSignal.timeout()` are missing on older iOS
 * WKWebView (<17.4) and Android WebView (<116) builds, which previously threw
 * synchronous TypeErrors before a chat turn could even open.
 */

export interface CombinedAbortSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

export function combineAbortSignals(
  signals: ReadonlyArray<AbortSignal | null | undefined>,
): CombinedAbortSignal {
  const active = signals.filter((sig): sig is AbortSignal => Boolean(sig));
  if (active.length === 0) {
    return { signal: new AbortController().signal, cleanup: () => undefined };
  }
  if (active.length === 1) {
    return { signal: active[0]!, cleanup: () => undefined };
  }

  const anyFn = (
    AbortSignal as unknown as { any?: (input: AbortSignal[]) => AbortSignal }
  ).any;
  if (typeof anyFn === "function") {
    return { signal: anyFn(active), cleanup: () => undefined };
  }

  const controller = new AbortController();
  const alreadyAborted = active.find((sig) => sig.aborted);
  if (alreadyAborted) {
    controller.abort(alreadyAborted.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }

  const listeners: Array<{ sig: AbortSignal; handler: () => void }> = [];
  const cleanup = () => {
    for (const { sig, handler } of listeners) {
      sig.removeEventListener("abort", handler);
    }
    listeners.length = 0;
  };

  for (const sig of active) {
    const handler = () => {
      cleanup();
      controller.abort(sig.reason);
    };
    listeners.push({ sig, handler });
    sig.addEventListener("abort", handler, { once: true });
  }

  return { signal: controller.signal, cleanup };
}

export function createTimeoutSignal(timeoutMs: number): CombinedAbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, Math.max(0, timeoutMs));
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}
