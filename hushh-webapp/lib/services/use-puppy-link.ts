"use client";

import { useCallback, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/use-auth";

import {
  getPuppyLinkSnapshot,
  subscribePuppyLink,
  type PuppyLink,
} from "@/lib/services/puppy-one-service";

/**
 * Shared trusted-device link state for every Puppy surface on the page.
 *
 * Backed by one store and one poll (`subscribePuppyLink`), so the chat panel
 * and machine sheet stay in sync. Null until the first read lands;
 * "unavailable" after a failed one.
 */
export function usePuppyLink(enabled = true, observe = true): PuppyLink | null {
  const { userId } = useAuth();
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled && observe && userId ? subscribePuppyLink(listener) : () => {},
    [enabled, observe, userId],
  );
  return useSyncExternalStore(
    subscribe,
    enabled && userId ? getPuppyLinkSnapshot : () => null,
    () => null,
  );
}
