"use client";

/**
 * Two short moments that frame a turn, kept apart from the transcript:
 * the app opening (once per page load) and a reply that has just finished.
 * They only choose which pose and label the header shows. They observe state
 * the workspace already has; they never read message text.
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

/** Test seam: forget that the app has opened. */
export function resetAppOpeningForTests() {
  appOpenStartedAt = null;
}
