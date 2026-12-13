"use client";

/**
 * Short moments that frame a turn, kept apart from the transcript: the app
 * opening (once per page load), a reply that has just finished, and, rarely,
 * something meaningful that has just been finished or built. They only choose
 * which pose and label the header shows. They observe state or typed events the
 * workspace already has; they never read message text.
 */
import { useEffect, useRef, useState } from "react";

/** Length of `connecting.mp4`: the label and the clip end together. */
export const ONE_APP_OPENING_MS = 3000;
/** How long the Answering pose stays after a reply finishes. */
export const ONE_DONE_HOLD_MS = 2200;

let appOpenStartedAt: number | null = null;

/** True for the first few seconds after the app opens, once per page load. */
export function useAppOpening(durationMs: number = ONE_APP_OPENING_MS): boolean {
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    // The start time outlives a remount (and a development double mount), so
    // the opening never replays and never gets stuck on.
    appOpenStartedAt ??= Date.now();
    const remaining = appOpenStartedAt + durationMs - Date.now();
    if (remaining <= 0) return;
    setOpening(true);
    const timer = window.setTimeout(() => setOpening(false), remaining);
    return () => window.clearTimeout(timer);
  }, [durationMs]);
  return opening;
}

/**
 * True for `holdMs` after a reply that produced output stops streaming. A stop
 * or an error clears the output first, so neither reads as Done.
 */
export function useCompletionHold(
  streaming: boolean,
  hasOutput: boolean,
  holdMs: number = ONE_DONE_HOLD_MS,
): boolean {
  const [done, setDone] = useState(false);
  const wasStreaming = useRef(streaming);
  useEffect(() => {
    const finished = wasStreaming.current && !streaming && hasOutput;
    wasStreaming.current = streaming;
    if (streaming) {
      setDone(false);
      return;
    }
    if (!finished) return;
    setDone(true);
    const timer = window.setTimeout(() => setDone(false), holdMs);
    return () => window.clearTimeout(timer);
  }, [streaming, hasOutput, holdMs]);
  return done;
}

/**
 * `milestone.mp4` is 2 seconds and plays once, untrimmed and at its own speed.
 * The moment lasts the clip plus a cold start, so a slow first load is not cut.
 */
export const ONE_MILESTONE_HOLD_MS = 2600;
/** A milestone means something because it is rare: no second one inside this. */
export const ONE_MILESTONE_COOLDOWN_MS = 10_000;

export type OneMilestoneKind = "created" | "task_completed";

/**
 * Which finished outcomes count as a milestone. Only outcomes the person has
 * just confirmed or a run has just finished: something was built for them (a
 * saved goal) or a file or schedule run completed. Everything else, including
 * every ordinary answer, is not one.
 */
export function oneMilestoneKindForOutcome(outcome: { kind: string; state?: string }): OneMilestoneKind | null {
  if (outcome.kind === "goal" && outcome.state === "saved") return "created";
  if ((outcome.kind === "files" || outcome.kind === "schedule") && outcome.state === "completed") return "task_completed";
  return null;
}

type MilestoneListener = () => void;
const milestoneListeners = new Set<MilestoneListener>();
const milestoneSeen = new Set<string>();
let milestoneStartedAt = Number.NEGATIVE_INFINITY;

/**
 * Reports a real completion. Returns whether a milestone started. Ignored while
 * one is playing or has just played, and the same event never plays twice, so
 * two completions at once play once and milestones never stack or repeat.
 */
export function emitOneMilestone(eventKey: string, now: number = Date.now()): boolean {
  if (milestoneListeners.size === 0) return false;
  if (milestoneSeen.has(eventKey)) return false;
  if (now - milestoneStartedAt < ONE_MILESTONE_COOLDOWN_MS) return false;
  milestoneSeen.add(eventKey);
  milestoneStartedAt = now;
  milestoneListeners.forEach(listener => listener());
  return true;
}

/** True while a milestone is playing. It starts only from `emitOneMilestone`. */
export function useMilestoneMoment(holdMs: number = ONE_MILESTONE_HOLD_MS): boolean {
  const [active, setActive] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const start = () => {
      window.clearTimeout(timer.current);
      setActive(true);
      timer.current = window.setTimeout(() => setActive(false), holdMs);
    };
    milestoneListeners.add(start);
    return () => {
      milestoneListeners.delete(start);
      window.clearTimeout(timer.current);
    };
  }, [holdMs]);
  return active;
}

/** Test seam: forget that the app has opened and every milestone. */
export function resetAppOpeningForTests() {
  appOpenStartedAt = null;
  milestoneSeen.clear();
  milestoneStartedAt = Number.NEGATIVE_INFINITY;
}
