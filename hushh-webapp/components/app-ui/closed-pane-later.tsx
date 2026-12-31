"use client";

import { useDeferredValue, type ReactNode } from "react";

/**
 * For a pane that stays mounted while closed. Its owner may redraw many times
 * in one moment, as Chat does on Send. The closed pane keeps its last element,
 * which React skips, and catches up once in the background.
 *
 * `children` carries the pane's own `open`, so opening and closing always draw
 * the live element. So does a new `scope`: another account or vault session
 * never waits.
 */
export function ClosedPaneLater({ open, scope, children }: { open: boolean; scope: string; children: ReactNode }) {
  const now = `${open}:${scope}`;
  const drawn = useDeferredValue(now);
  const later = useDeferredValue(children);
  return open || drawn !== now ? children : later;
}
