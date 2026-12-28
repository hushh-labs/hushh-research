"use client";

import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";

/**
 * The top bar shows one route extension at a time, so Feed's section tabs own
 * it and offer this spot beneath them. `undefined` means no tabs are mounted;
 * `null` means the tabs are mounted but the current section has no spot.
 */
export const FeedTopBarSlotContext = createContext<HTMLElement | null | undefined>(undefined);

/** Top-bar content for a Feed section: under the tabs when present, else its own extension. */
export function FeedTopBarContent({ children }: { children: ReactNode }) {
  const slot = useContext(FeedTopBarSlotContext);
  if (slot === undefined) return <TopBarRouteExtension width="agent">{children}</TopBarRouteExtension>;
  return slot ? createPortal(children, slot) : null;
}
