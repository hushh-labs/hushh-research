"use client";

import { useEffect, useSyncExternalStore } from "react";
import { activeCopyGeneration, subscribeCopySession } from "@/lib/cache/last-copy-store";
import { CacheService, displayCopyPrefix, unlockedCopyPrefix } from "@/lib/services/cache-service";

const empty = () => null;
const subscribe = (notify: () => void) => CacheService.getInstance().subscribe(notify);

/** A display projection only. Access checks, actions and navigation must use the live response. */
export function useSealedDisplay<T>(ownerId: string | null | undefined, key: string | null, live: T | null | undefined): T | null {
  return useDisplay(displayCopyPrefix, ownerId, key, live);
}

/** The same, for what must never be written to the device, such as Circles and places. It ends with the unlock. */
export function useUnlockedDisplay<T>(ownerId: string | null | undefined, key: string | null, live: T | null | undefined): T | null {
  return useDisplay(unlockedCopyPrefix, ownerId, key, live);
}

/** Access to this content ended, so the old copy must not paint again. */
export function forgetUnlockedDisplay(ownerId: string | null | undefined, key: string): void {
  if (ownerId) CacheService.getInstance().invalidate(unlockedCopyPrefix(ownerId) + key);
}

function useDisplay<T>(
  prefix: (ownerId: string) => string,
  ownerId: string | null | undefined,
  key: string | null,
  live: T | null | undefined,
): T | null {
  const cache = CacheService.getInstance();
  const generation = useSyncExternalStore(
    subscribeCopySession, () => ownerId ? activeCopyGeneration(ownerId) : null, empty,
  );
  const name = ownerId && key && generation !== null ? prefix(ownerId) + key : null;
  const saved = useSyncExternalStore(
    subscribe,
    () => name && live == null ? cache.peek<T>(name)?.data ?? null : null,
    empty,
  );
  useEffect(() => {
    if (name && ownerId && live != null && generation === activeCopyGeneration(ownerId)) {
      cache.setIfChanged(name, live);
    }
  }, [cache, generation, live, name, ownerId]);
  // An old empty copy never claims there is nothing: only the live answer may.
  return live ?? (Array.isArray(saved) && saved.length === 0 ? null : saved);
}
