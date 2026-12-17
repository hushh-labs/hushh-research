/**
 * Puppy setup time: from the pairing card first showing to the first
 * nonempty local reply. The start lives in sessionStorage so a reload during
 * pairing (the common case: pair in Hermes, come back, refresh) keeps it.
 * Each scope is independent, and only a minute bucket leaves the device.
 */

import { toMinuteDurationBucket, trackEvent } from "@/lib/observability/client";

const KEY_PREFIX = "puppy.setup.started:";

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function markPuppySetupStarted(scopeKey = "default"): void {
  const store = storage();
  if (!store) return;
  try {
    if (store.getItem(KEY_PREFIX + scopeKey) === null) {
      store.setItem(KEY_PREFIX + scopeKey, String(Date.now()));
    }
  } catch {
    /* storage full or blocked: setup still works, just unmeasured */
  }
}

export function markPuppyFirstLocalText(scopeKey = "default"): void {
  const store = storage();
  if (!store) return;
  let startedAt: number;
  try {
    const raw = store.getItem(KEY_PREFIX + scopeKey);
    if (raw === null) return;
    store.removeItem(KEY_PREFIX + scopeKey);
    startedAt = Number(raw);
  } catch {
    return;
  }
  trackEvent("puppy_setup_completed", {
    result: "success",
    duration_bucket: toMinuteDurationBucket(Date.now() - startedAt),
  });
}

export function clearPuppySetupTiming(scopeKey?: string): void {
  const store = storage();
  if (!store) return;
  try {
    if (scopeKey !== undefined) {
      store.removeItem(KEY_PREFIX + scopeKey);
      return;
    }
    for (let i = store.length - 1; i >= 0; i -= 1) {
      const key = store.key(i);
      if (key?.startsWith(KEY_PREFIX)) store.removeItem(key);
    }
  } catch {
    /* nothing stored to clear */
  }
}
