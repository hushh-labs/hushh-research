"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";

import type { TopShellTabSet } from "@/lib/navigation/top-shell-tabs";
import { scrollAppToTop } from "@/lib/navigation/use-scroll-reset";
import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";
import { setTopShellTabSwipeState } from "@/lib/navigation/top-shell-tab-swipe-progress";

const AXIS_LOCK_THRESHOLD_PX = 6;
const DIRECTION_RATIO = 1.12;
const VERTICAL_LIMIT_PX = 64;
const COMMIT_DISTANCE_RATIO = 0.12;
const COMMIT_DISTANCE_MIN_PX = 44;
const COMMIT_DISTANCE_MAX_PX = 90;
const COMMIT_VELOCITY_PX_PER_MS = 0.5;

function hasHorizontalScrollParent(target: HTMLElement | null): boolean {
  if (!target || typeof window === "undefined") return false;
  let node: HTMLElement | null = target;
  while (node && node !== document.body) {
    const style = window.getComputedStyle(node);
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll") &&
      node.scrollWidth > node.clientWidth + 4
    ) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

function shouldIgnoreSwipeTarget(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement ? target : null;
  if (!element) return false;
  if (
    element.closest(
      'input, textarea, select, [contenteditable="true"], [data-no-route-swipe], [data-swipe-views-horizontal-scroll], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="alert-dialog-content"], [data-slot="command"], [cmdk-root], [data-slot="carousel"], [data-slot="carousel-content"], [data-slot="carousel-item"]',
    )
  ) {
    return true;
  }
  return hasHorizontalScrollParent(element);
}

/**
 * Route-hop gestures for finite, route-backed shell tabs. Query-backed
 * workspaces (Finance, Location, Consent, public Explore) render their own
 * in-page SwipeViews pager instead, which owns its own drag gesture. RIA keeps
 * durable route URLs, but its shared `/ria` layout owns the identity shell, so
 * this gesture keeps that shell static while replacing the route content.
 */
export function TopShellRouteSwipe({
  children,
  tabSet,
}: {
  children: ReactNode;
  tabSet: TopShellTabSet | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const swipeContentRef = useRef<HTMLDivElement | null>(null);
  const enabled = Boolean(
    tabSet && tabSet.queryParam === null && tabSet.tabs.length > 1,
  );
  const keepsRiaShellStatic = tabSet?.id === "ria";
  const transitionMode = keepsRiaShellStatic ? "contextual" : "full";

  useEffect(() => {
    if (!enabled || !tabSet || typeof document === "undefined") return;
    const swipeSurface =
      document.querySelector<HTMLElement>("[data-app-scroll-root='true']") ??
      document;
    const activeIndex = Math.max(
      0,
      tabSet.tabs.findIndex((tab) => tab.value === tabSet.activeValue),
    );
    let startX: number | null = null;
    let startY: number | null = null;
    let startTimestamp = 0;
    let tracking = false;
    let ignored = false;
    let axis: "undecided" | "horizontal" | "vertical" = "undecided";
    const resetVisual = (animate: boolean) => {
      const surface = swipeContentRef.current;
      if (surface && !keepsRiaShellStatic) {
        surface.style.transition = animate
          ? "transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1)"
          : "none";
        surface.style.transform = "translate3d(0, 0, 0)";
        if (animate) {
          window.setTimeout(() => {
            if (surface.style.transform === "translate3d(0, 0, 0)") {
              surface.style.willChange = "";
              surface.style.transition = "";
            }
          }, 180);
        }
      }
      setTopShellTabSwipeState(tabSet.id, activeIndex, false);
    };

    const beginTracking = (
      target: EventTarget | null,
      clientX: number,
      clientY: number,
      timestamp: number,
    ) => {
      if (shouldIgnoreSwipeTarget(target)) return reset();
      startX = clientX;
      startY = clientY;
      startTimestamp = timestamp || performance.now();
      tracking = true;
      const surface = swipeContentRef.current;
      if (surface && !keepsRiaShellStatic) {
        surface.style.transition = "none";
        surface.style.willChange = "transform";
      }
    };

    const reset = () => {
      startX = null;
      startY = null;
      startTimestamp = 0;
      tracking = false;
      ignored = false;
      axis = "undecided";
    };

    const updateTracking = (clientX: number, clientY: number) => {
      if (
        !tracking ||
        ignored ||
        startX === null ||
        startY === null
      )
        return;
      const horizontal = Math.abs(clientX - startX);
      const vertical = Math.abs(clientY - startY);
      if (axis === "undecided") {
        if (
          horizontal < AXIS_LOCK_THRESHOLD_PX &&
          vertical < AXIS_LOCK_THRESHOLD_PX
        ) {
          return;
        }
        axis =
          horizontal > vertical * DIRECTION_RATIO ? "horizontal" : "vertical";
        if (axis === "vertical") {
          tracking = false;
          resetVisual(true);
        }
      }
      if (axis !== "horizontal" || startX === null) return;
      const deltaX = clientX - startX;
      const position = Math.max(
        0,
        Math.min(
          tabSet.tabs.length - 1,
          activeIndex - deltaX / Math.max(1, window.innerWidth),
        ),
      );
      setTopShellTabSwipeState(tabSet.id, position, true);
      const surface = swipeContentRef.current;
      if (surface && !keepsRiaShellStatic) {
        const resistedDelta = Math.max(-28, Math.min(28, deltaX * 0.18));
        surface.style.transform = `translate3d(${resistedDelta}px, 0, 0)`;
      }
    };

    const finishTracking = (
      clientX: number,
      clientY: number,
      timestamp: number,
    ) => {
      if (
        !tracking ||
        ignored ||
        startX === null ||
        startY === null
      )
        return reset();
      const deltaX = clientX - startX;
      const deltaY = clientY - startY;
      const horizontal = Math.abs(deltaX);
      const vertical = Math.abs(deltaY);
      const durationMs = Math.max(
        1,
        (timestamp || performance.now()) - startTimestamp,
      );
      const velocity = horizontal / durationMs;
      const finalAxis = axis;
      const destination = tabSet.tabs[activeIndex + (deltaX < 0 ? 1 : -1)];
      const threshold = Math.max(
        COMMIT_DISTANCE_MIN_PX,
        Math.min(
          COMMIT_DISTANCE_MAX_PX,
          window.innerWidth * COMMIT_DISTANCE_RATIO,
        ),
      );
      const shouldCommit =
        finalAxis === "horizontal" &&
        vertical <= VERTICAL_LIMIT_PX &&
        horizontal >= vertical * DIRECTION_RATIO &&
        (horizontal >= threshold || velocity >= COMMIT_VELOCITY_PX_PER_MS) &&
        Boolean(destination && destination.href !== pathname);
      reset();

      // A cancelled gesture returns to the selected route smoothly. A committed
      // gesture deliberately keeps its compositor offset through the shared
      // route exit, so it does not snap back before the new workspace tab
      // arrives. `navigate` resets it while the outgoing route is invisible.
      if (!shouldCommit || !destination) {
        resetVisual(true);
        return;
      }
      setTopShellTabSwipeState(
        tabSet.id,
        Math.max(
          0,
          tabSet.tabs.findIndex((tab) => tab.value === destination.value),
        ),
        false,
      );
      beginRouteTransition(
        destination.href,
        () => {
          // RIA has already committed the destination index above. Its
          // persistent shell must not briefly restore the outgoing index while
          // the child route is being replaced.
          if (!keepsRiaShellStatic) resetVisual(false);
          // For full-envelope tabs, reset after the shared exit has completed.
          // Resetting at gesture release visibly jumps a long page before it
          // starts fading.
          scrollAppToTop("auto");
          router.push(destination.href, { scroll: false });
        },
        "tap",
        transitionMode,
        "selection",
      );
    };

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return reset();
      const touch = event.touches[0];
      if (!touch) return reset();
      beginTracking(event.target, touch.clientX, touch.clientY, event.timeStamp);
    };

    const onMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (touch) updateTracking(touch.clientX, touch.clientY);
    };

    const onEnd = (event: TouchEvent) => {
      if (event.changedTouches.length !== 1) return reset();
      const touch = event.changedTouches[0];
      if (!touch) return reset();
      finishTracking(touch.clientX, touch.clientY, event.timeStamp);
    };

    const startListener: EventListener = (event) =>
      onStart(event as TouchEvent);
    const moveListener: EventListener = (event) => onMove(event as TouchEvent);
    const endListener: EventListener = (event) => onEnd(event as TouchEvent);
    const cancelListener: EventListener = () => {
      reset();
      resetVisual(true);
    };
    // Embla-powered workspaces already receive Pointer Events. Consent uses
    // route-backed tabs so it previously listened only for Touch Events,
    // leaving desktop trackpads and pointer-capable WebViews with no gesture
    // path at all. Touch continues through the native path below to avoid a
    // duplicated navigation on browsers that emit both event families.
    const pointerStartListener: EventListener = (event) => {
      const pointer = event as PointerEvent;
      if (!pointer.isPrimary || pointer.pointerType === "touch") return;
      beginTracking(
        pointer.target,
        pointer.clientX,
        pointer.clientY,
        pointer.timeStamp,
      );
    };
    const pointerMoveListener: EventListener = (event) => {
      const pointer = event as PointerEvent;
      if (!pointer.isPrimary || pointer.pointerType === "touch") return;
      updateTracking(pointer.clientX, pointer.clientY);
    };
    const pointerEndListener: EventListener = (event) => {
      const pointer = event as PointerEvent;
      if (!pointer.isPrimary || pointer.pointerType === "touch") return;
      finishTracking(pointer.clientX, pointer.clientY, pointer.timeStamp);
    };
    swipeSurface.addEventListener("touchstart", startListener, {
      passive: true,
    });
    swipeSurface.addEventListener("touchmove", moveListener, { passive: true });
    swipeSurface.addEventListener("touchend", endListener, { passive: true });
    swipeSurface.addEventListener("touchcancel", cancelListener, {
      passive: true,
    });
    swipeSurface.addEventListener("pointerdown", pointerStartListener, {
      passive: true,
    });
    swipeSurface.addEventListener("pointermove", pointerMoveListener, {
      passive: true,
    });
    swipeSurface.addEventListener("pointerup", pointerEndListener, {
      passive: true,
    });
    swipeSurface.addEventListener("pointercancel", cancelListener, {
      passive: true,
    });
    return () => {
      swipeSurface.removeEventListener("touchstart", startListener);
      swipeSurface.removeEventListener("touchmove", moveListener);
      swipeSurface.removeEventListener("touchend", endListener);
      swipeSurface.removeEventListener("touchcancel", cancelListener);
      swipeSurface.removeEventListener("pointerdown", pointerStartListener);
      swipeSurface.removeEventListener("pointermove", pointerMoveListener);
      swipeSurface.removeEventListener("pointerup", pointerEndListener);
      swipeSurface.removeEventListener("pointercancel", cancelListener);
      if (!keepsRiaShellStatic) resetVisual(false);
    };
  }, [enabled, keepsRiaShellStatic, pathname, router, tabSet, transitionMode]);

  if (!enabled) return <>{children}</>;

  return (
    <div
      ref={swipeContentRef}
      data-top-shell-route-swipe-content="true"
      className="min-h-0 w-full touch-pan-y transform-gpu"
    >
      {children}
    </div>
  );
}
