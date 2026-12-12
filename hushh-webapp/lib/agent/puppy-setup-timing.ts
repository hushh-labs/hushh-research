/**
 * Lightweight performance marks measuring visible local Puppy setup to first
 * nonempty streamed local text. Each scope records its own monotonic start time
 * so overlapping or hidden conversations never skew or clear another session's
 * measurement, and no user or prompt identifiers appear in performance marks.
 */

const START_MARK = "puppy.setup.started";
const FIRST_TEXT_MARK = "puppy.setup.first-text";
const SETUP_MEASURE = "puppy.setup.to-first-text";

const activeScopes = new Map<string, number>();

export function markPuppySetupStarted(scopeKey = "default"): void {
  if (typeof window === "undefined") return;
  if (activeScopes.has(scopeKey)) return;
  try {
    activeScopes.set(scopeKey, window.performance.now());
    window.performance.mark(START_MARK);
  } catch {
    /* ignore unavailable performance timeline */
  }
}

export function markPuppyFirstLocalText(scopeKey = "default"): void {
  if (typeof window === "undefined") return;
  const startTime = activeScopes.get(scopeKey);
  if (startTime === undefined) return;
  activeScopes.delete(scopeKey);
  try {
    const endTime = window.performance.now();
    window.performance.mark(FIRST_TEXT_MARK);
    window.performance.measure(SETUP_MEASURE, {
      start: startTime,
      end: endTime,
    });
  } catch {
    /* ignore unavailable performance timeline */
  }
}

export function clearPuppySetupTiming(scopeKey?: string): void {
  if (scopeKey === undefined) {
    activeScopes.clear();
  } else {
    if (!activeScopes.delete(scopeKey)) return;
    if (activeScopes.size > 0) return;
  }
  if (typeof window === "undefined") return;
  try {
    window.performance.clearMarks?.(START_MARK);
  } catch {
    /* ignore unavailable performance timeline */
  }
}
