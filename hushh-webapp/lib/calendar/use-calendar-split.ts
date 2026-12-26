"use client";

import { useSyncExternalStore } from "react";

/** Width from which a picked meeting opens beside the timeline instead of in a bottom sheet. */
export const CALENDAR_SPLIT_MIN_WIDTH = 768;
const QUERY = `(min-width: ${CALENDAR_SPLIT_MIN_WIDTH}px)`;

function subscribe(onChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const list = window.matchMedia(QUERY);
  list.addEventListener("change", onChange);
  return () => list.removeEventListener("change", onChange);
}

function snapshot() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(QUERY).matches;
}

/**
 * True on a tablet or laptop, where the timeline and the inspector share the 880px shell.
 * Server and first paint answer false, the compact layout, so a phone never flashes a split.
 */
export function useCalendarSplit(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
