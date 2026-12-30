"use client";

import type { MouseEvent, PointerEvent } from "react";
import { cn } from "@/lib/utils";

/**
 * Shared Left/Right Side Pane contract consumed by BOTH the Chat History
 * Drawer (`side="left"`) and the Profile Pane (`side="right"`).
 *
 * Keeps scrim material, GPU compositor motion tokens, mirrored left/right
 * geometry, and zero-delay `pointerdown` activation identical across both
 * drawers so toggling from either edge feels like one realtime native surface.
 */

export type SidePaneSide = "left" | "right";

export const SIDE_PANE_CLOSE_EVENT = "hushh:side-pane-close";

export type SidePaneCloseDetail = {
  openingSide: SidePaneSide;
};

/**
 * Notify the opposite edge drawer to close immediately so Left (Chat History)
 * and Right (Profile) panes never stack simultaneously on the shared z-712 tier.
 */
export function requestOtherSidePanesClose(openingSide: SidePaneSide): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SidePaneCloseDetail>(SIDE_PANE_CLOSE_EVENT, {
      detail: { openingSide },
    }),
  );
}

const POINTER_ACTIVATION_DEDUP_MS = 450;
const SCRIM_SAME_GESTURE_GUARD_MS = 220;

const lastSidePanePointerToggleAt: Record<SidePaneSide, number> = {
  left: 0,
  right: 0,
};

/**
 * Record a pointer-driven open or close transition for a side edge so a
 * trailing synthetic `click` falling through onto an overlapping opener/close
 * button underneath cannot immediately bounce the drawer back.
 */
export function recordSidePanePointerToggle(side: SidePaneSide): number {
  const ts = nowSidePaneTimestamp();
  lastSidePanePointerToggleAt[side] = ts;
  return ts;
}

/**
 * True when a pointer `click` (`detail > 0`) arrives right after the opposite
 * control on the same side edge toggled on `pointerdown`. Keyboard and
 * synthetic unit-test clicks (`detail === 0`) always pass through.
 */
export function isCrossControlSidePaneGhostClick(
  event: Pick<MouseEvent<HTMLElement>, "detail">,
  side: SidePaneSide,
): boolean {
  return event.detail > 0 && recentSidePanePointerToggle(side);
}

export function recentSidePanePointerToggle(side: SidePaneSide): boolean {
  const lastToggleAt = lastSidePanePointerToggleAt[side];
  return (
    lastToggleAt > 0 &&
    nowSidePaneTimestamp() - lastToggleAt < POINTER_ACTIVATION_DEDUP_MS
  );
}

/** Shared backdrop scrim classes matching SheetOverlay and AgentConnectionsDrawer. */
export const SIDE_PANE_SCRIM_MOTION_CLASSNAME =
  "duration-(--motion-sheet-enter-duration) ease-(--motion-sheet-enter-ease)";

export const SIDE_PANE_SCRIM_EXIT_MOTION_CLASSNAME =
  "duration-(--motion-sheet-exit-duration) ease-(--motion-sheet-exit-ease)";

/** Shared Radix Sheet overlay class for mirrored side panes (Profile / detail panes). */
export const SIDE_PANE_SHEET_OVERLAY_CLASSNAME =
  "profile-pane-scrim data-[state=open]:duration-(--motion-sheet-enter-duration) data-[state=closed]:duration-(--motion-sheet-exit-duration) data-[state=open]:ease-(--motion-sheet-enter-ease) data-[state=closed]:ease-(--motion-sheet-exit-ease)";

/** Shared Radix Sheet surface class for mirrored side panes. */
export const SIDE_PANE_SHEET_SURFACE_CLASSNAME =
  "profile-pane-sheet w-full max-w-none transform-gpu gap-0 overflow-hidden p-0 data-[state=open]:will-change-transform data-[state=closed]:will-change-transform sm:w-[min(92vw,var(--app-side-pane-max-width))] sm:max-w-[var(--app-side-pane-max-width)]";

/** Shared GPU-composited retained panel class for left/right edge drawers. */
export function sidePaneRetainedClassName(
  side: SidePaneSide,
  open: boolean,
): string {
  return cn(
    "pointer-events-none fixed z-(--z-sheet) touch-pan-y transform-gpu [backface-visibility:hidden] [contain:layout_style_paint] motion-reduce:transition-none",
    open
      ? "visible translate-x-0"
      : side === "left"
        ? "invisible -translate-x-full"
        : "invisible translate-x-full",
  );
}

/** True when a pointerdown event should trigger immediate 0ms side-pane activation. */
export function isPrimarySidePanePointerDown(
  event: Pick<PointerEvent<HTMLElement>, "button" | "pointerType" | "isPrimary">,
): boolean {
  if (event.button !== 0) return false;
  if (event.pointerType && !event.isPrimary) return false;
  return true;
}

export function nowSidePaneTimestamp(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * True when a click event is the synthetic trailing click of a recent
 * `pointerdown` activation and should be ignored to avoid double firing.
 * Keyboard (`detail === 0`) and synthetic unit-test clicks always pass through.
 */
export function isDuplicateSidePaneClick(
  event: Pick<MouseEvent<HTMLElement>, "detail">,
  lastPointerActivationAt: number,
): boolean {
  return (
    event.detail > 0 &&
    lastPointerActivationAt > 0 &&
    nowSidePaneTimestamp() - lastPointerActivationAt < POINTER_ACTIVATION_DEDUP_MS
  );
}

/**
 * True when a scrim pointerdown happens inside the same gesture frame that
 * opened the pane (e.g. a mobile touch trigger flipping the fullscreen scrim
 * visible synchronously on `pointerdown`).
 */
export function isOpeningScrimSameGesture(openedAt: number): boolean {
  return openedAt > 0 && nowSidePaneTimestamp() - openedAt < SCRIM_SAME_GESTURE_GUARD_MS;
}

/**
 * True when a touch tap opened the pane on `pointerdown`, painting the scrim
 * under the user's finger before `touchend`, so the trailing synthetic `click`
 * lands on the scrim without a preceding scrim `pointerdown`. Ignoring that
 * ghost click stops mobile taps from immediately closing the pane they opened.
 * Keyboard and synthetic unit-test clicks (`detail === 0`) always pass through.
 */
export function isOpeningScrimGhostClick(
  event: Pick<MouseEvent<HTMLElement>, "detail">,
  openedAt: number,
  scrimPointerDownAt: number,
): boolean {
  return (
    event.detail > 0 &&
    openedAt > 0 &&
    scrimPointerDownAt <= openedAt &&
    nowSidePaneTimestamp() - openedAt < POINTER_ACTIVATION_DEDUP_MS
  );
}
