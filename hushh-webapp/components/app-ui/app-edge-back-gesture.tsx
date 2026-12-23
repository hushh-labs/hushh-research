"use client";

import { useEffect, useMemo } from "react";
import { Capacitor } from "@capacitor/core";
import { useBackLayerAvailable } from "@/lib/navigation/back-layers";
import { usePathname, useSearchParams } from "next/navigation";
import {
  createPointerVelocityTracker,
  runCompositorTransformSpring,
  SPRING_PRESETS,
  type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring";
import { createFrameWriter } from "@hushh/morphy/physics/gesture-frame";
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
const MAX_PREVIEW_RATIO = 0.65;

type GestureInput = "pointer" | "touch";
type GestureAxis = "undecided" | "horizontal" | "vertical";

type EdgeBackGesture = {
  input: GestureInput;
  identifier: number;
  startX: number;
  startY: number;
  startedAt: number;
  axis: GestureAxis;
  slop: number | null;
  drawnDx: number;
  surface: HTMLElement | null;
};

function isNativeIOS(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
}

function consume(event: Event) {
  event.stopPropagation();
}

function hasBlockingOverlay(): boolean {
  return Boolean(
    document.querySelector(
      '[data-slot="dialog-content"][data-state="open"], [data-slot="sheet-content"][data-state="open"], [data-slot="alert-dialog-content"][data-state="open"], [data-slot="command"]',
    ),
  );
}

function activeShellContentSurface(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-app-shell-content="true"]');
}

function clearSurfaceTracking(surface: HTMLElement | null) {
  if (!surface) return;
  delete surface.dataset.edgeBackTracking;
  surface.style.removeProperty("transform");
  surface.style.removeProperty("will-change");
}

/**
 * App-owned iOS edge back with 1:1 GPU surface tracking and velocity-seeded
 * closed-form spring snap-back/commit. WKWebView does not have a native
 * navigation stack for Next routes, so UIKit's interactive-pop gesture cannot
 * know the route-specific parent. This gesture invokes the same authored back
 * contract as the visible top-bar button while translating the live
 * `[data-app-shell-content="true"]` surface directly under the finger.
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
    let activeSpring: SpringDriverHandle | null = null;
    let springSurface: HTMLElement | null = null;
    const velocityTracker = createPointerVelocityTracker();

    const stopSpring = () => {
      if (activeSpring) {
        activeSpring.cancel();
        activeSpring = null;
      }
      if (springSurface) {
        clearSurfaceTracking(springSurface);
        springSurface = null;
      }
    };

    const drawSurfaceOffset = (surface: HTMLElement | null, dx: number) => {
      if (!surface) return;
      const maxOffset = Math.max(120, window.innerWidth * MAX_PREVIEW_RATIO);
      const clamped = Math.max(0, Math.min(maxOffset, dx));
      surface.dataset.edgeBackTracking = "true";
      surface.style.willChange = "transform";
      surface.style.transform = `translate3d(${clamped}px, 0, 0)`;
      if (gesture && gesture.surface === surface) {
        gesture.drawnDx = clamped;
      }
    };

    const writer = createFrameWriter((dx: number) => {
      if (!gesture || gesture.axis !== "horizontal") return;
      drawSurfaceOffset(gesture.surface, dx);
    });

    const reset = () => {
      writer.cancel();
      const current = gesture;
      gesture = null;
      if (current?.surface) {
        clearSurfaceTracking(current.surface);
      }
    };

    const springBack = (surface: HTMLElement | null, fromDx: number, velocityPxPerSec: number) => {
      if (!surface || fromDx <= 0.5) {
        clearSurfaceTracking(surface);
        return;
      }
      stopSpring();
      springSurface = surface;
      surface.dataset.edgeBackTracking = "true";
      surface.style.willChange = "transform";
      // Reduce Motion finishes inside the call, before a const would be assigned.
      let handle: SpringDriverHandle | null = null;
      handle = runCompositorTransformSpring({
        element: surface,
        from: fromDx,
        to: 0,
        options: {
          ...SPRING_PRESETS.routePop,
          initialVelocity: velocityPxPerSec,
        },
        formatTransform: (value) => `translate3d(${Math.max(0, value)}px, 0, 0)`,
        onComplete: () => {
          if (activeSpring === handle) activeSpring = null;
          if (springSurface === surface) springSurface = null;
          clearSurfaceTracking(surface);
        },
      });
      if (handle.getState().running) {
        activeSpring = handle;
      } else {
        springSurface = null;
        clearSurfaceTracking(surface);
      }
    };

    const begin = (params: Omit<EdgeBackGesture, "axis" | "slop" | "drawnDx" | "surface">) => {
      stopSpring();
      writer.cancel();
      velocityTracker.reset(params.startX, params.startedAt);
      gesture = {
        ...params,
        axis: "undecided",
        slop: null,
        drawnDx: 0,
        surface: activeShellContentSurface(),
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
      if (gesture.slop === null) {
        gesture.slop = AXIS_LOCK_PX;
        if (!gesture.surface) {
          gesture.surface = activeShellContentSurface();
        }
      }
      const trackedDx = Math.max(0, deltaX - gesture.slop);
      // Write immediately when entering horizontal lock so the first frame
      // reflects tracking synchronously, and coalesce subsequent frames via rAF.
      if (gesture.drawnDx === 0 && trackedDx > 0) {
        drawSurfaceOffset(gesture.surface, trackedDx);
      } else {
        writer.schedule(trackedDx);
      }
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
        (horizontal >= COMMIT_DISTANCE_PX ||
          (horizontal >= MIN_VELOCITY_COMMIT_PX &&
            avgVelocity >= COMMIT_VELOCITY_PX_PER_MS));

      if (!shouldNavigate) {
        springBack(current.surface, current.drawnDx, releaseVelocityPxPerSec);
        return;
      }

      const surface = current.surface;
      const fromDx = current.drawnDx;
      appHaptic("selection");
      // Release tracking cleanly before/as the back route or layer commits so
      // an in-place unwind never leaves the active surface displaced.
      if (surface && fromDx > 0.5) {
        stopSpring();
        springSurface = surface;
        const commitTarget = Math.min(
          window.innerWidth * 0.42,
          fromDx + 48,
        );
        // Reduce Motion finishes inside the call, before a const would be assigned.
        let handle: SpringDriverHandle | null = null;
        handle = runCompositorTransformSpring({
          element: surface,
          from: fromDx,
          to: commitTarget,
          options: {
            ...SPRING_PRESETS.routePop,
            visualDuration: 0.12,
            initialVelocity: Math.max(0, releaseVelocityPxPerSec),
          },
          formatTransform: (value) => `translate3d(${Math.max(0, value)}px, 0, 0)`,
          onComplete: () => {
            if (activeSpring === handle) activeSpring = null;
            if (springSurface === surface) springSurface = null;
            clearSurfaceTracking(surface);
          },
        });
        if (handle.getState().running) {
          activeSpring = handle;
        } else {
          springSurface = null;
          clearSurfaceTracking(surface);
        }
      } else {
        clearSurfaceTracking(surface);
      }

      navigateTopShellBack({
        pathname,
        searchParams,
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
      stopSpring();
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

  // Real 1:1 surface translation owns visual feedback; no detached floating
  // edge arrow pill is rendered.
  return null;
}
