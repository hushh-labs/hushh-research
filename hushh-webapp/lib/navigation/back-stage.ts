"use client";

import { hasBackLayer } from "@/lib/navigation/back-layers";
import { openPageSlide, type PageSlide } from "@/lib/navigation/page-slide";
import { resolveTopShellBackAction } from "@/lib/navigation/top-shell-back";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";

export type BackDrag = {
  move(dx: number): void;
  cancel(velocityPxPerSec?: number): void;
  /** Finishes off screen, then runs the authored back once. */
  commit(velocityPxPerSec: number, navigate: () => boolean | void): void;
};

const OPEN_OVERLAY =
  '[data-slot="dialog-content"][data-state="open"], [data-slot="sheet-content"][data-state="open"], [data-slot="alert-dialog-content"][data-state="open"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [data-slot="command"]';

export function hasBlockingOverlay(): boolean {
  return document.querySelector(OPEN_OVERLAY) !== null;
}

/**
 * A back gesture from the edge of the screen. Null when a sheet or a screen
 * owns Back, or when no live page can be shown underneath. The caller then
 * keeps its ordinary back.
 */
export function beginBackDrag(): BackDrag | null {
  if (typeof window === "undefined" || hasBlockingOverlay()) return null;
  const pathname = normalizeStaticExportPathname(window.location.pathname);
  const searchParams = new URLSearchParams(window.location.search);
  if (hasBackLayer(pathname, searchParams)) return null;
  const action = resolveTopShellBackAction({ pathname, searchParams });
  if (!action || action.transitionMode !== "full") return null;
  const slide: PageSlide | null = openPageSlide(action.href);
  return slide && {
    move: slide.move,
    cancel: slide.cancel,
    commit: (velocity, navigate) => slide.finish(velocity, navigate),
  };
}
