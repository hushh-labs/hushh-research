// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import * as React from "react";

export type SwipeDismissDirection = "down" | "up" | "left" | "right";

export interface UseSwipeToDismissOptions {
  /** Whether real-time 1:1 GPU swipe-to-dismiss is enabled. Defaults to true. */
  enabled?: boolean;
  /** Explicit dismiss direction. If omitted, inferred from `data-side` on the element. */
  direction?: SwipeDismissDirection;
  /** Minimum directional travel (px) before capturing the gesture. */
  slopPx?: number;
  /** Minimum dismiss distance (px) when released slowly. */
  distanceThresholdPx?: number;
  /** Minimum fraction of element axis size (0..1) that counts as a dismiss. */
  distanceFraction?: number;
  /** Minimum release velocity (px/ms) for a quick flick dismiss. */
  velocityThresholdPxPerMs?: number;
  /** Called once the dismiss animation completes (or immediately under reduced motion). */
  onDismiss: () => void;
}

const RESIST_FACTOR = 0.18;
const SNAP_BACK_MS = 200;
const EXIT_MS = 130;
const INTERACTIVE_TAG_RE = /^(INPUT|TEXTAREA|SELECT|OPTION)$/i;

function inferDirectionFromSide(el: HTMLElement): SwipeDismissDirection {
  const side = el.getAttribute("data-side");
  if (side === "top") return "down";
  if (side === "bottom") return "up";
  if (side === "left") return "right";
  if (side === "right") return "left";
  return "down";
}

function canScrollInSwipeDirection(
  target: EventTarget | null,
  boundary: HTMLElement,
  direction: SwipeDismissDirection,
): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    const style = window.getComputedStyle(node);
    if (direction === "down" || direction === "up") {
      const overflowY = style.overflowY;
      if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight + 1) {
        if (direction === "down" && node.scrollTop > 1) return true;
        if (direction === "up" && node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
      }
    } else {
      const overflowX = style.overflowX;
      if ((overflowX === "auto" || overflowX === "scroll") && node.scrollWidth > node.clientWidth + 1) {
        if (direction === "right" && node.scrollLeft > 1) return true;
        if (direction === "left" && node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function isInteractiveStartTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (INTERACTIVE_TAG_RE.test(target.tagName) || target.isContentEditable) return true;
  if (target.closest("[role='slider'], [data-no-swipe-dismiss='true']")) return true;
  return false;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Real-time 1:1 finger-tracking 120fps GPU swipe-to-dismiss hook for floating
 * popovers, menus, and transient overlays.
 *
 * Writes strictly to compositor-only `transform` (`translate3d`) and `opacity`
 * during `pointermove` with zero React state updates per frame.
 */
export function useSwipeToDismiss<T extends HTMLElement>({
  enabled = true,
  direction,
  slopPx = 8,
  distanceThresholdPx = 56,
  distanceFraction = 0.34,
  velocityThresholdPxPerMs = 0.45,
  onDismiss,
}: UseSwipeToDismissOptions) {
  const onDismissRef = React.useRef(onDismiss);
  React.useLayoutEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const dragRef = React.useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastSigned: number;
    lastTime: number;
    velocity: number;
    direction: SwipeDismissDirection;
    locked: boolean;
    aborted: boolean;
    axisSize: number;
    rafId: number;
    pendingDelta: number;
    exiting: boolean;
  } | null>(null);

  const exitTimerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      const active = dragRef.current;
      if (active?.rafId) {
        window.cancelAnimationFrame(active.rafId);
      }
      dragRef.current = null;
    };
  }, []);

  const applyFrame = React.useCallback((el: HTMLElement, dir: SwipeDismissDirection, signed: number, axisSize: number) => {
    const offset = signed >= 0 ? signed : signed * RESIST_FACTOR;
    const tx = dir === "right" ? offset : dir === "left" ? -offset : 0;
    const ty = dir === "down" ? offset : dir === "up" ? -offset : 0;
    const progress = signed > 0 ? Math.min(1, signed / Math.max(axisSize, 120)) : 0;
    el.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0)`;
    el.style.opacity = `${Math.max(0.25, 1 - progress * 0.72).toFixed(3)}`;
  }, []);

  const resetStyles = React.useCallback((el: HTMLElement) => {
    el.style.transition = "";
    el.style.transform = "";
    el.style.opacity = "";
    el.style.willChange = "";
    el.removeAttribute("data-swipe-dragging");
  }, []);

  const onPointerDown = React.useCallback(
    (event: React.PointerEvent<T>) => {
      if (!enabled) return;
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
      if (event.button !== 0 && event.pointerType === "mouse") return;
      if (isInteractiveStartTarget(event.target)) return;
      const el = event.currentTarget;
      const resolvedDir = direction ?? inferDirectionFromSide(el);
      if (canScrollInSwipeDirection(event.target, el, resolvedDir)) return;
      const rect = el.getBoundingClientRect();
      const axisSize = resolvedDir === "left" || resolvedDir === "right" ? rect.width : rect.height;
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastSigned: 0,
        lastTime: performance.now(),
        velocity: 0,
        direction: resolvedDir,
        locked: false,
        aborted: false,
        axisSize: Math.max(axisSize, 80),
        rafId: 0,
        pendingDelta: 0,
        exiting: false,
      };
    },
    [enabled, direction],
  );

  const onPointerMove = React.useCallback(
    (event: React.PointerEvent<T>) => {
      const state = dragRef.current;
      if (!state || state.aborted || state.exiting || state.pointerId !== event.pointerId) return;
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
      const dx = event.clientX - state.startX;
      const dy = event.clientY - state.startY;
      const isHorizontal = state.direction === "left" || state.direction === "right";
      const primary = isHorizontal ? dx : dy;
      const cross = isHorizontal ? dy : dx;
      const signed =
        state.direction === "down"
          ? dy
          : state.direction === "up"
            ? -dy
            : state.direction === "right"
              ? dx
              : -dx;

      if (!state.locked) {
        if (Math.abs(cross) > slopPx && Math.abs(cross) > Math.abs(primary) * 1.15) {
          state.aborted = true;
          return;
        }
        if (signed < slopPx) return;
        state.locked = true;
        const el = event.currentTarget;
        el.style.transition = "none";
        el.style.willChange = "transform, opacity";
        el.setAttribute("data-swipe-dragging", "true");
        try {
          el.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointers in unit tests may not support capture.
        }
      }

      const now = performance.now();
      const dt = Math.max(1, now - state.lastTime);
      const instantVelocity = (signed - state.lastSigned) / dt;
      state.velocity = state.velocity * 0.45 + instantVelocity * 0.55;
      state.lastSigned = signed;
      state.lastTime = now;
      state.pendingDelta = signed;

      const el = event.currentTarget;
      // Frame-1 synchronous write on first locked move; coalesce sub-frame bursts via rAF.
      if (!state.rafId) {
        applyFrame(el, state.direction, signed, state.axisSize);
        state.rafId = window.requestAnimationFrame(() => {
          const active = dragRef.current;
          if (!active || active.exiting) return;
          active.rafId = 0;
          applyFrame(el, active.direction, active.pendingDelta, active.axisSize);
        });
      }
    },
    [applyFrame, slopPx],
  );

  const finishDrag = React.useCallback(
    (event: React.PointerEvent<T>, cancelled: boolean) => {
      const state = dragRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      if (state.rafId) {
        window.cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
      const el = event.currentTarget;
      if (!state.locked) {
        dragRef.current = null;
        return;
      }
      try {
        if (el.hasPointerCapture(event.pointerId)) {
          el.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore when capture was already released.
      }

      const threshold = Math.min(distanceThresholdPx, state.axisSize * distanceFraction);
      const shouldDismiss =
        !cancelled &&
        state.lastSigned > 12 &&
        (state.lastSigned >= threshold || state.velocity >= velocityThresholdPxPerMs);

      if (shouldDismiss) {
        state.exiting = true;
        if (prefersReducedMotion()) {
          resetStyles(el);
          dragRef.current = null;
          onDismissRef.current();
          return;
        }
        const exitDist = Math.max(state.axisSize * 0.55, 72);
        const tx = state.direction === "right" ? exitDist : state.direction === "left" ? -exitDist : 0;
        const ty = state.direction === "down" ? exitDist : state.direction === "up" ? -exitDist : 0;
        el.style.transition = `transform ${EXIT_MS}ms var(--motion-curve-exit, cubic-bezier(0.32, 0.72, 0, 1)), opacity ${EXIT_MS}ms var(--motion-curve-exit, cubic-bezier(0.32, 0.72, 0, 1))`;
        el.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0)`;
        el.style.opacity = "0";
        exitTimerRef.current = window.setTimeout(() => {
          exitTimerRef.current = null;
          dragRef.current = null;
          resetStyles(el);
          onDismissRef.current();
        }, EXIT_MS);
        return;
      }

      dragRef.current = null;
      if (prefersReducedMotion()) {
        resetStyles(el);
        return;
      }
      el.style.transition = `transform ${SNAP_BACK_MS}ms var(--motion-curve-enter, cubic-bezier(0.19, 1, 0.22, 1)), opacity ${SNAP_BACK_MS}ms var(--motion-curve-enter, cubic-bezier(0.19, 1, 0.22, 1))`;
      el.style.transform = "translate3d(0px, 0px, 0)";
      el.style.opacity = "1";
      exitTimerRef.current = window.setTimeout(() => {
        exitTimerRef.current = null;
        resetStyles(el);
      }, SNAP_BACK_MS);
    },
    [distanceFraction, distanceThresholdPx, resetStyles, velocityThresholdPxPerMs],
  );

  const onPointerUp = React.useCallback(
    (event: React.PointerEvent<T>) => finishDrag(event, false),
    [finishDrag],
  );
  const onPointerCancel = React.useCallback(
    (event: React.PointerEvent<T>) => finishDrag(event, true),
    [finishDrag],
  );

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  };
}
