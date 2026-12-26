"use client";

import { useCallback, useSyncExternalStore } from "react";
import { useAuth } from "@/hooks/use-auth";

import {
  getPuppyLinkSnapshot,
  subscribePuppyLink,
  type PuppyLink,
} from "@/lib/services/puppy-one-service";

/**
 * The link to Hussh One, as One's backend sees it, shared by every surface
 * on the page.
 *
 * Backed by one store and one poll (`subscribePuppyLink`), so the chat panel
 * and the machine strip change together and can never disagree about one
 * machine. Null until the first read lands; "unavailable" after a failed one.
 */
// A closing menu still reads the authenticated snapshot without keeping
// the device poll alive. Access and build gates take precedence over both.
export function usePuppyLink(enabled = true, observe = true): PuppyLink | null {
  const { userId } = useAuth();
  // Re-subscribe after account changes so the new owner never waits for the old poll.
  const subscribe = useCallback((listener: () => void) => enabled && observe && userId ? subscribePuppyLink(listener) : () => {}, [enabled, observe, userId]);
  return useSyncExternalStore(
    subscribe,
    enabled && userId ? getPuppyLinkSnapshot : () => null,
    () => null,
  );
}
