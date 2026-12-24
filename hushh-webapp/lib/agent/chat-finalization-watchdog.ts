/**
 * Bounded finalization watchdog for settled One chat replies.
 *
 * When a model turn finishes streaming its visible text (`textSettled === true`)
 * and the backend stream stalls or hangs in post-turn persistence without
 * emitting a terminal `done` / `RUN_FINISHED` frame (even while SSE `: ping`
 * keep-alives keep byte-level liveness alive), this watchdog guarantees the
 * reply transitions cleanly to `"done"` and unlocks the composer after a short
 * bounded window while preserving all rendered text and A2UI surfaces.
 *
 * Active tool calls pause the timer, and meaningful progress/surface/follow-up
 * frames reset the countdown so long multi-step turns never settle prematurely.
 */

export const AGENT_TURN_FINALIZE_WATCHDOG_MS = 12_000;

/**
 * Abort reason passed when closing a hanging tail stream after a settled answer
 * so the client transport closes the local reader without sending a `/stop`
 * cancellation request to the server.
 */
export const AGENT_TURN_FINALIZE_WATCHDOG_REASON = "agent-turn-finalize-watchdog";

export interface ChatFinalizationWatchdogOptions {
  timeoutMs?: number;
  onTimeout: () => void;
}

export interface ChatFinalizationWatchdog {
  /**
   * Mark text as settled (`textSettled === true`). Arms or resets the bounded
   * countdown when `hasRenderedAnswer` is true and no visible tools are active.
   */
  markTextSettled: (hasRenderedAnswer: boolean) => void;
  /**
   * Mark the server runner as explicitly settling (post-runner persistence).
   * Clears any lingering active tool tracking and arms the countdown when an
   * answer has rendered.
   */
  markSettling: (hasRenderedAnswer: boolean) => void;
  /**
   * Mark text as actively streaming again (`partialText` / `onToken`). Disarms
   * the countdown until text settles again.
   */
  markTextStreaming: () => void;
  /**
   * Mark a visible tool call in flight and clear any prior pre-tool settled
   * state so multi-step turns wait for post-tool text or explicit settling
   * before arming the finalization countdown.
   */
  noteToolStart: (callId: string) => void;
  /**
   * Mark a visible tool call complete. Only re-arms the countdown if text
   * settled after the tool started (or explicit settling arrived) and no other
   * visible tools remain active.
   */
  noteToolEnd: (callId: string) => void;
  /**
   * Note any non-keepalive progress frame (surfaces, batch progress, sources,
   * follow-ups, thinking summary, directives). Resets the countdown if armed.
   */
  noteProgress: () => void;
  /** Permanently cancel any pending timer (on `done`, `error`, stop, unmount). */
  dispose: () => void;
  readonly fired: boolean;
  readonly isArmed: boolean;
}

export function createChatFinalizationWatchdog(
  options: ChatFinalizationWatchdogOptions,
): ChatFinalizationWatchdog {
  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : AGENT_TURN_FINALIZE_WATCHDOG_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  let disposed = false;
  let fired = false;
  const activeTools = new Set<string>();

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = () => {
    clearTimer();
    if (disposed || fired || !settled || activeTools.size > 0) return;
    timer = setTimeout(() => {
      timer = null;
      if (disposed || fired || !settled || activeTools.size > 0) return;
      fired = true;
      disposed = true;
      activeTools.clear();
      options.onTimeout();
    }, timeoutMs);
  };

  return {
    markTextSettled(hasRenderedAnswer: boolean) {
      if (disposed || fired) return;
      settled = Boolean(hasRenderedAnswer);
      if (settled) {
        arm();
      } else {
        clearTimer();
      }
    },
    markSettling(hasRenderedAnswer: boolean) {
      if (disposed || fired) return;
      activeTools.clear();
      settled = Boolean(hasRenderedAnswer);
      if (settled) {
        arm();
      } else {
        clearTimer();
      }
    },
    markTextStreaming() {
      if (disposed || fired) return;
      settled = false;
      clearTimer();
    },
    noteToolStart(callId: string) {
      if (disposed || fired) return;
      if (callId) activeTools.add(callId);
      settled = false;
      clearTimer();
    },
    noteToolEnd(callId: string) {
      if (disposed || fired) return;
      if (callId) activeTools.delete(callId);
      if (settled && activeTools.size === 0) {
        arm();
      }
    },
    noteProgress() {
      if (disposed || fired) return;
      if (settled && activeTools.size === 0) {
        arm();
      }
    },
    dispose() {
      disposed = true;
      settled = false;
      activeTools.clear();
      clearTimer();
    },
    get fired() {
      return fired;
    },
    get isArmed() {
      return timer !== null;
    },
  };
}
