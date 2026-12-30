"use client";

import { useEffect, useMemo } from "react";
import { Capacitor } from "@capacitor/core";
import { useBackLayerAvailable } from "@/lib/navigation/back-layers";
import { usePathname, useSearchParams } from "next/navigation";
import { createPointerVelocityTracker } from "@hushh/morphy/physics/closed-form-spring";
import { createFrameWriter } from "@hushh/morphy/physics/gesture-frame";
import { beginBackDrag, hasBlockingOverlay, type BackDrag } from "@/lib/navigation/back-stage";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import {
  navigateTopShellBack,
  resolveTopShellBackAction,
} from "@/lib/navigation/top-shell-back";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

const EDGE_WIDTH_PX = 28;
const AXIS_LOCK_PX = 8;
const COMMIT_DISTANCE_PX = 72;
const MIN_VELOCITY_COMMIT_PX = 40;
const COMMIT_VELOCITY_PX_PER_MS = 0.48;
/** With the previous page in view, the page has to be on its way out. */
const LIVE_COMMIT_RATIO = 0.42;
const RELEASE_PROJECTION_S = 0.18;

type GestureInput = "pointer" | "touch";
type GestureAxis = "undecided" | "horizontal" | "vertical";

type EdgeBackGesture = {
  input: GestureInput;
  identifier: number;
  startX: number;
  startY: number;
  startedAt: number;
  axis: GestureAxis;
  /** Null when no live page can be shown underneath. */
  drag: BackDrag | null;
};

function isNativeIOS(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
}

function consume(event: Event) {
  event.stopPropagation();
}

/**
 * App-owned iOS edge back. WKWebView has no navigation stack for Next routes,
 * so UIKit's interactive pop cannot know the authored parent. The page follows
 * the finger over the live tab it returns to (lib/navigation/page-slide.ts),
 * and the release runs the same back as the visible top bar button.
 */
export function AppEdgeBackGesture() {
  const pathname = usePathname() || "/";
  const searchParams = useSearchParams();
  const layerAvailable = useBackLayerAvailable(pathname, searchParams);
  const enabled = useMemo(
    () =>
      isNativeIOS() &&
      (layerAvailable ||
        Boolean(
          resolveTopShellBackAction({
            pathname,
            searchParams,
          }),
        )),
    [pathname, searchParams, layerAvailable],
  );

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let gesture: EdgeBackGesture | null = null;
    const velocityTracker = createPointerVelocityTracker();

    const writer = createFrameWriter((dx: number) => { gesture?.drag?.move(dx); });

    const reset = () => {
      writer.cancel();
      const held = gesture?.drag;
      gesture = null;
      held?.cancel();
    };

    const begin = (params: Omit<EdgeBackGesture, "axis" | "drag">) => {
      writer.cancel();
      velocityTracker.reset(params.startX, params.startedAt);
      gesture = {
        ...params,
        axis: "undecided",
        drag: null,
      };
    };

    const move = (x: number, y: number, timestamp: number, event: Event) => {
      if (!gesture) return;
      consume(event);
      const deltaX = x - gesture.startX;
      const deltaY = y - gesture.startY;
      const horizontal = Math.abs(deltaX);
      const vertical = Math.abs(deltaY);

      if (
        gesture.axis === "undecided" &&
        (horizontal >= AXIS_LOCK_PX || vertical >= AXIS_LOCK_PX)
      ) {
        gesture.axis = horizontal > vertical * 1.12 ? "horizontal" : "vertical";
        if (gesture.axis === "horizontal" && deltaX > 0) {
          gesture.drag = beginBackDrag();
          // Draw the first move now. Later moves share one write per frame.
          gesture.drag?.move(horizontal - AXIS_LOCK_PX);
          velocityTracker.push(x, timestamp);
          return;
        }
      }
      if (gesture.axis === "vertical" || deltaX <= 0) {
        reset();
        return;
      }
      if (gesture.axis !== "horizontal") return;

      // No preventDefault here, on purpose. Every listener below is passive:
      // a non-passive touchmove on `window` makes WebKit treat the whole
      // document as a synchronous touch region.
      velocityTracker.push(x, timestamp);
      writer.schedule(Math.max(0, deltaX - AXIS_LOCK_PX));
    };

    const finish = (x: number, y: number, timestamp: number, event: Event) => {
      if (!gesture) return;
      consume(event);
      writer.flush();
      const current = gesture;
      gesture = null;
      velocityTracker.push(x, timestamp);
      const deltaX = x - current.startX;
      const deltaY = y - current.startY;
      const horizontal = Math.abs(deltaX);
      const vertical = Math.abs(deltaY);
      const elapsed = Math.max(1, timestamp - current.startedAt);
      const avgVelocity = horizontal / elapsed;
      const releaseVelocityPxPerSec = velocityTracker.velocityPxPerSec(timestamp);
      const shouldNavigate =
        current.axis === "horizontal" &&
        deltaX > 0 &&
        horizontal > vertical * 1.12 &&
        (current.drag
          // Where the page would come to rest decides, so pulling it back cancels.
          ? horizontal + releaseVelocityPxPerSec * RELEASE_PROJECTION_S > window.innerWidth * LIVE_COMMIT_RATIO
          : horizontal >= COMMIT_DISTANCE_PX ||
            (horizontal >= MIN_VELOCITY_COMMIT_PX &&
              avgVelocity >= COMMIT_VELOCITY_PX_PER_MS));

      if (!shouldNavigate) {
        current.drag?.cancel(releaseVelocityPxPerSec);
        return;
      }

      appHaptic("selection");
      const goBack = () => navigateTopShellBack({
        pathname,
        searchParams,
        motion: current.drag ? "done" : "slide",
        navigate: (action) => {
          requestInternalAppNavigation({
            href: action.href,
            replace: action.mode === "replace",
            scroll: false,
            source: "native_back",
            transitionMode: action.transitionMode,
          });
        },
      });
      if (current.drag) current.drag.commit(releaseVelocityPxPerSec, goBack);
      else goBack();
    };

    const pointerStart = (event: PointerEvent) => {
      if (
        event.pointerType !== "touch" ||
        event.clientX > EDGE_WIDTH_PX ||
        hasBlockingOverlay()
      ) {
        return;
      }
      begin({
        input: "pointer",
        identifier: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startedAt: event.timeStamp || performance.now(),
      });
      consume(event);
    };
    const pointerMove = (event: PointerEvent) => {
      if (
        gesture?.input !== "pointer" ||
        gesture.identifier !== event.pointerId
      ) {
        return;
      }
      move(event.clientX, event.clientY, event.timeStamp || performance.now(), event);
    };
    const pointerEnd = (event: PointerEvent) => {
      if (
        gesture?.input !== "pointer" ||
        gesture.identifier !== event.pointerId
      ) {
        return;
      }
      finish(
        event.clientX,
        event.clientY,
        event.timeStamp || performance.now(),
        event,
      );
    };

    const touchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (gesture?.input === "pointer") {
        consume(event);
        return;
      }
      if (
        !touch ||
        event.touches.length !== 1 ||
        touch.clientX > EDGE_WIDTH_PX ||
        hasBlockingOverlay()
      ) {
        return;
      }
      begin({
        input: "touch",
        identifier: touch.identifier,
        startX: touch.clientX,
        startY: touch.clientY,
        startedAt: event.timeStamp || performance.now(),
      });
      consume(event);
    };
    const touchForGesture = (touches: TouchList) => {
      if (!gesture) return null;
      return (
        Array.from(touches).find(
          (touch) => touch.identifier === gesture?.identifier,
        ) ?? null
      );
    };
    const touchMove = (event: TouchEvent) => {
      if (gesture?.input !== "touch") return;
      const touch = touchForGesture(event.touches);
      if (!touch) return reset();
      move(touch.clientX, touch.clientY, event.timeStamp || performance.now(), event);
    };
    const touchEnd = (event: TouchEvent) => {
      if (gesture?.input !== "touch") return;
      const touch = touchForGesture(event.changedTouches);
      if (!touch) return reset();
      finish(
        touch.clientX,
        touch.clientY,
        event.timeStamp || performance.now(),
        event,
      );
    };

    window.addEventListener("pointerdown", pointerStart, {
      capture: true,
      passive: true,
    });
    window.addEventListener("pointermove", pointerMove, {
      capture: true,
      passive: true,
    });
    window.addEventListener("pointerup", pointerEnd, {
      capture: true,
      passive: true,
    });
    window.addEventListener("pointercancel", reset, { capture: true });
    window.addEventListener("touchstart", touchStart, {
      capture: true,
      passive: true,
    });
    window.addEventListener("touchmove", touchMove, {
      capture: true,
      passive: true,
    });
    window.addEventListener("touchend", touchEnd, {
      capture: true,
      passive: true,
    });
    window.addEventListener("touchcancel", reset, { capture: true });

    return () => {
      reset();
      window.removeEventListener("pointerdown", pointerStart, true);
      window.removeEventListener("pointermove", pointerMove, true);
      window.removeEventListener("pointerup", pointerEnd, true);
      window.removeEventListener("pointercancel", reset, true);
      window.removeEventListener("touchstart", touchStart, true);
      window.removeEventListener("touchmove", touchMove, true);
      window.removeEventListener("touchend", touchEnd, true);
      window.removeEventListener("touchcancel", reset, true);
    };
  }, [enabled, pathname, searchParams]);

  return null;
}
