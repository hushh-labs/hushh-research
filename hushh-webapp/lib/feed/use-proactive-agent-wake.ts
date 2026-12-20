"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  isAgentNotAnswering,
  shouldWakePod,
} from "@/lib/feed/agent-presence-policy";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { ApiService } from "@/lib/services/api-service";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import {
  snapshotValidatedAuthSessionOwner,
  isValidatedAuthSessionOwnerCurrent,
  subscribeAuthSessionGeneration,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import { BOOT_TIMING } from "@/lib/boot/boot-sequence";

/**
 * Proactively wake the person's own pod so it is warm the moment they need it.
 *
 * WHY THIS EXISTS
 * ---------------
 * The default tier is economy: the pod scales to zero. Cold-start latency is
 * measured separately from the wake route's estimate; neither is a fixed promise.
 * The wake primitive (`ApiService.wakePod` -> POST /api/one/pod/wake) has always
 * existed and its own doc long PROMISED it fired "on composer focus so the cold start
 * runs while the person is typing" -- but nothing ever called it except the
 * post-failure "Reconnect" button. So a returning person's first turn ate the whole
 * cold start inline, shown as ordinary "Thinking", and a not-yet-serving pod read as
 * an amber "unreachable" fault. This hook makes the promise real.
 *
 * WHY THE DE-DUP IS MODULE-LEVEL
 * ------------------------------
 * More than one mounted surface consumes this (the chat workspace and the home
 * presence chip), and app-foreground + surface-mount + composer-focus can all fire in
 * one burst. A per-instance cooldown would let each surface wake independently and
 * hammer a shared, costed dev pod. The cooldown and the single in-flight promise live
 * at MODULE scope, so every trigger anywhere collapses into at most one wake per
 * window; the per-instance state is only the "Waking your agent..." affordance for the
 * surface the person is actually looking at.
 *
 * The cooldown limits cost. It does not prove a pod is still available.
 */

export type WakeState = "awake" | "waking" | "gone";
type WakeObservation = WakeState | "unknown";

/** Coalesce foreground triggers. This cooldown is not a keepalive interval or a
 *  promise that a cold start will finish within the window. */
const WAKE_COOLDOWN_MS = 45_000;
const RECONNECT_BURST_GUARD_MS = 1_500;

// Module-scoped so every surface and every trigger share ONE cooldown and ONE
// in-flight wake. Not React state: these coordinate network side effects across
// unrelated component trees, not any single component's render.
let wakeOwner: AuthSessionOwnerSnapshot | null = null;
let lastWakeAtMs = 0;
type WakeResult = {
  state: WakeState;
  etaMs: number;
  needsFreshSetup?: boolean;
};
type WakeTrigger = "mount" | "foreground" | "interaction" | "reconnect";
let wakeInFlight: Promise<WakeResult> | null = null;
/** When the pod last answered a wake with "awake" for the current owner. */
let lastAwakeVerdictAtMs = 0;
/** A pod that just answered stays up for minutes of idle (Azure Container Apps waits 300 s). */
const AWAKE_VERDICT_WINDOW_MS = 300_000;

/**
 * Whether the owner's pod itself said it was awake a moment ago. That is proof
 * no start is under way, so a slow reply is shown as ordinary thinking.
 */
export function hasRecentAwakeVerdict(now = Date.now()): boolean {
  if (!lastAwakeVerdictAtMs || !wakeOwner || !isValidatedAuthSessionOwnerCurrent(wakeOwner)) return false;
  return now - lastAwakeVerdictAtMs <= AWAKE_VERDICT_WINDOW_MS;
}

/**
 * Issue at most one wake per cooldown, coalescing concurrent callers onto the same
 * request. Returns `null` when the cooldown suppressed the wake (nothing was sent),
 * or the wake result when one was issued (or is already in flight).
 */
function issueWakeDeduped(
  userId: string,
  trigger: WakeTrigger,
  options?: { bypassCooldown?: boolean },
): Promise<WakeResult> | null {
  if (shouldSkipReviewerBackgroundWritesForAutomation()) return null;
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner || owner.userId !== userId) return null;
  if (!wakeOwner || !isValidatedAuthSessionOwnerCurrent(wakeOwner)) {
    wakeOwner = owner;
    lastWakeAtMs = 0;
    lastAwakeVerdictAtMs = 0;
    wakeInFlight = null;
  }
  if (wakeInFlight) return wakeInFlight;
  const minGapMs =
    options?.bypassCooldown || trigger === "reconnect"
      ? RECONNECT_BURST_GUARD_MS
      : WAKE_COOLDOWN_MS;
  if (Date.now() - lastWakeAtMs < minGapMs) return null;
  lastWakeAtMs = Date.now();
  const start = globalThis.performance?.now?.();
  const pending = ApiService.wakePod({
    isEffectCurrent: () => isValidatedAuthSessionOwnerCurrent(owner),
  }).then(result => {
    if (isValidatedAuthSessionOwnerCurrent(owner)) {
      lastAwakeVerdictAtMs = result.state === "awake" ? Date.now() : 0;
    }
    // One browser-local measure per physical probe. A verdict is not chat readiness.
    if (start !== undefined && isValidatedAuthSessionOwnerCurrent(owner)) {
      try {
        performance.measure(`hushh:wake:${trigger}:verdict`, { start });
      } catch {
        // The performance timeline is diagnostic only.
      }
    }
    return result;
  }).finally(() => {
    if (wakeInFlight === pending) wakeInFlight = null;
  });
  wakeInFlight = pending;
  return pending;
}

/** Test-only: reset the module cooldown/in-flight between cases. */
export function __resetProactiveWakeForTests(): void {
  wakeOwner = null;
  lastWakeAtMs = 0;
  lastAwakeVerdictAtMs = 0;
  wakeInFlight = null;
}

/**
 * Wire proactive wake into a surface. Pass the pod's live `state` + `health` from
 * `useAgentDeploymentFollow` (this hook adds NO polling of its own) and it returns:
 *   - `wakeNow(reason)` -- fire on composer focus / any high-signal moment.
 *   - `isChecking` -- a slow pending probe, before the server gives any verdict.
 *   - `isWaking` / `etaMs` -- a determinate "Waking your agent..." affordance for
 *     THIS surface, sourced from the server's own estimate, never invented.
 *
 * On mount, on transition into eligibility, and on app resume-to-foreground it wakes
 * on its own -- the cases the founder asked about ("app opened on the device, do we
 * send a wakeup immediately"). A `gone` verdict is NOT looped on here: it is the
 * recovery classifier's job (probe -> adopt -> reinit/rebuild), reached through the
 * failed-turn path.
 */
export function useProactiveAgentWake(input: {
  userId: string;
  state: string | null;
  health: string | null;
  enabled?: boolean;
}): {
  wakeNow: (reason: string) => void;
  isChecking: boolean;
  isWaking: boolean;
  etaMs: number;
  /** What the POD last told us, as opposed to what the status poll last cached.
   *
   * `useAgentDeploymentFollow` stops polling the moment the row is terminal, so its
   * `health` freezes at whatever it read first -- which is why a pod that had been
   * woken kept reporting "Asleep" for the rest of the session. The wake route answers
   * with the pod's live state on every touch, so this is the fresher of the two and
   * the chip prefers it. `null` means nothing has answered yet. */
  livePresence: WakeObservation | null;
} {
  const enabled = input.enabled ?? true;
  const generation = useRef(0);
  const [isChecking, setIsChecking] = useState(false);
  const [etaMs, setEtaMs] = useState(0);
  const [livePresence, setLivePresence] = useState<WakeObservation | null>(null);
  const livePresenceRef = useRef<WakeObservation | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const observing = useRef(false);
  const invalidate = useCallback(() => {
    generation.current += 1;
    observing.current = false;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const reset = useCallback((preserveUnknown = false) => {
    invalidate();
    setIsChecking(false);
    setEtaMs(0);
    // A visibility change or a pending retry cannot verify an inconclusive probe.
    // Owner and eligibility changes still clear the observation completely.
    const nextPresence = preserveUnknown && livePresenceRef.current === "unknown" ? "unknown" : null;
    livePresenceRef.current = nextPresence;
    setLivePresence(previous => preserveUnknown && previous === "unknown" ? previous : null);
  }, [invalidate]);

  // Health changes update eligibility but must never start a keepalive.
  const { state, health, userId } = input;
  const gateRef = useRef({ state, health, userId, enabled });
  useEffect(() => {
    gateRef.current = { state, health, userId, enabled };
    if (isAgentNotAnswering(health)) reset();
  }, [state, health, userId, enabled, reset]);

  useEffect(() => {
    livePresenceRef.current = livePresence;
  }, [livePresence]);

  const observe = useCallback((trigger: WakeTrigger) => {
    const { state, health, enabled: on, userId } = gateRef.current;
    if (!on || observing.current || state !== "active" || isAgentNotAnswering(health)) return;
    const needsRecovery =
      trigger === "reconnect" ||
      livePresenceRef.current === "unknown" ||
      livePresenceRef.current === "waking";
    if (trigger === "interaction" && !needsRecovery && !shouldWakePod(state, health)) return;
    if (typeof document === "undefined" || document.visibilityState !== "visible" ||
        appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;

    const pending = issueWakeDeduped(userId, trigger, { bypassCooldown: needsRecovery });
    if (!pending) return;
    reset(true);
    const request = generation.current;
    observing.current = true;
    timer.current = setTimeout(() => {
      if (generation.current === request) setIsChecking(true);
    }, BOOT_TIMING.showAfterMs);

    void pending.then(result => {
      if (generation.current !== request) return;
      invalidate();
      setIsChecking(false);
      livePresenceRef.current = result.state;
      setLivePresence(result.state);
      if (result.state === "gone") return;
      const waking = result.state === "waking";
      if (waking) setEtaMs(result.etaMs || 0);
      timer.current = setTimeout(() => {
        livePresenceRef.current = "unknown";
        setLivePresence("unknown");
        setEtaMs(0);
      }, waking ? Math.max(result.etaMs || 0, 1_000) : AWAKE_VERDICT_WINDOW_MS);
    }, () => {
      if (generation.current !== request) return;
      reset();
      livePresenceRef.current = "unknown";
      setLivePresence("unknown");
    });
  }, [invalidate, reset]);

  const wakeNow = useCallback((reason: string) => {
    const isReconnectReason = /reconnect|timeout|retry|recover|resume/i.test(reason);
    observe(isReconnectReason ? "reconnect" : "interaction");
  }, [observe]);
  useEffect(() => {
    reset();
    if (!enabled || input.state !== "active") return;
    let visibleEntry = false;
    const onForegroundChange = (event?: Event) => {
      if (event) visibleEntry = document.visibilityState === "visible";
      if (document.visibilityState !== "visible" ||
          appInteractionCoordinator.getLifecycleSnapshot().state !== "active") {
        reset(true);
        return;
      }
      const needsRecovery =
        livePresenceRef.current === "unknown" || livePresenceRef.current === "waking";
      if (!visibleEntry && !wakeInFlight && !needsRecovery && gateRef.current.health === "healthy") return;
      visibleEntry = false;
      observe(needsRecovery ? "reconnect" : "foreground");
    };
    const onOnline = () => {
      if (document.visibilityState !== "visible") return;
      observe("reconnect");
    };
    const unsubscribeOwner = subscribeAuthSessionGeneration(reset);
    const unsubscribeLifecycle = appInteractionCoordinator.subscribeLifecycle(onForegroundChange);
    document.addEventListener("visibilitychange", onForegroundChange);
    window.addEventListener("online", onOnline);
    observe("mount");
    return () => {
      invalidate();
      unsubscribeOwner();
      unsubscribeLifecycle();
      document.removeEventListener("visibilitychange", onForegroundChange);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, input.userId, input.state, invalidate, observe, reset]);

  return { wakeNow, isChecking, isWaking: livePresence === "waking", etaMs, livePresence };
}
