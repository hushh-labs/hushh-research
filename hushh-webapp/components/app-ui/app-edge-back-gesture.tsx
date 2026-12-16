"use client";

import { useEffect, useMemo, useRef } from "react";
import { ArrowLeft } from "@/components/icons";
import { Capacitor } from "@capacitor/core";
import { useBackLayerAvailable } from "@/lib/navigation/back-layers";
import { usePathname, useSearchParams } from "next/navigation";

import {
  navigateTopShellBack,
  resolveTopShellBackAction,
} from "@/lib/navigation/top-shell-back";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

const EDGE_WIDTH_PX = 28;
const AXIS_LOCK_PX = 8;
const COMMIT_DISTANCE_PX = 72;
const COMMIT_VELOCITY_PX_PER_MS = 0.48;
const INDICATOR_REVEAL_DISTANCE_PX = 44;
const INDICATOR_MAX_OFFSET_PX = 34;

type GestureInput = "pointer" | "touch";
type GestureAxis = "undecided" | "horizontal" | "vertical";

type EdgeBackGesture = {
  input: GestureInput;
  identifier: number;
  startX: number;
  startY: number;
  startedAt: number;
  axis: GestureAxis;
};

function isNativeIOS(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
}

function setIndicator(
  indicator: HTMLElement | null,
  params: {
    active: boolean;
    offset?: number;
    y?: number;
  },
) {
  if (!indicator) return;
  indicator.dataset.appEdgeBackActive = params.active ? "true" : "false";
  indicator.style.setProperty(
    "--app-edge-back-offset",
    `${Math.max(0, params.offset ?? 0)}px`,
  );
  indicator.style.setProperty("--app-edge-back-y", `${params.y ?? -64}px`);
  indicator.style.setProperty("--app-edge-back-opacity", params.active ? "1" : "0");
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

/**
 * App-owned iOS edge back. WKWebView does not have a native navigation stack
 * for Next routes, so UIKit's interactive-pop gesture cannot know the
 * route-specific parent. This gesture intentionally invokes the same authored
 * back contract as the visible top-bar button. Android keeps its platform
 * system-back behavior unchanged.
 */
export function AppEdgeBackGesture() {
  const indicatorRef = useRef<HTMLDivElement | null>(null);
  const pathname = usePathname() || "/";
  const searchParams = useSearchParams();
  const layerAvailable = useBackLayerAvailable(pathname, searchParams);
  const enabled = useMemo(
    () =>
      isNativeIOS() &&
      (layerAvailable || Boolean(
        resolveTopShellBackAction({
          pathname,
          searchParams,
        }),
      )),
    [pathname, searchParams, layerAvailable],
  );

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const indicator = indicatorRef.current;
    let gesture: EdgeBackGesture | null = null;

    const reset = () => {
      gesture = null;
      setIndicator(indicator, { active: false });
    };

    const begin = (params: Omit<EdgeBackGesture, "axis">) => {
      gesture = { ...params, axis: "undecided" };
      setIndicator(indicator, {
        active: true,
        y: Math.max(16, Math.min(window.innerHeight - 64, params.startY - 24)),
      });
    };

    const move = (x: number, y: number, event: Event) => {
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
      // document as a synchronous touch region, so every scroll in the app
      // waited for this handler before the compositor could move, even
      // though the handler only cared about touches that began in the 28px
      // edge lane. The horizontal pan this gesture owns is already refused
      // by `touch-pan-y` on the scroll root; the cost is that vertical drift
      // during an axis-locked edge drag now scrolls instead of being
      // cancelled. If that reads wrong on a phone, the fix is a native
      // UIScreenEdgePanGestureRecognizer bridge, never a non-passive listener.
      const progress = Math.min(1, deltaX / INDICATOR_REVEAL_DISTANCE_PX);
      setIndicator(indicator, {
        active: true,
        offset: progress * INDICATOR_MAX_OFFSET_PX,
        y: Math.max(16, Math.min(window.innerHeight - 64, y - 24)),
      });
    };

    const finish = (x: number, y: number, timestamp: number, event: Event) => {
      if (!gesture) return;
      consume(event);
      const current = gesture;
      const deltaX = x - current.startX;
      const deltaY = y - current.startY;
      const horizontal = Math.abs(deltaX);
      const vertical = Math.abs(deltaY);
      const elapsed = Math.max(1, timestamp - current.startedAt);
      const velocity = horizontal / elapsed;
      const shouldNavigate =
        current.axis === "horizontal" &&
        deltaX > 0 &&
        horizontal > vertical * 1.12 &&
        (horizontal >= COMMIT_DISTANCE_PX ||
          velocity >= COMMIT_VELOCITY_PX_PER_MS);

      reset();
      if (!shouldNavigate) return;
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
      )
        return;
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
      )
        return;
      move(event.clientX, event.clientY, event);
    };
    const pointerEnd = (event: PointerEvent) => {
      if (
        gesture?.input !== "pointer" ||
        gesture.identifier !== event.pointerId
      )
        return;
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
      )
        return;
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
      move(touch.clientX, touch.clientY, event);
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
      indicator?.removeAttribute("data-app-edge-back-active");
      indicator?.style.removeProperty("--app-edge-back-offset");
      indicator?.style.removeProperty("--app-edge-back-y");
      indicator?.style.removeProperty("--app-edge-back-opacity");
    };
  }, [enabled, pathname, searchParams]);

  return (
    <div
      ref={indicatorRef}
      aria-hidden
      data-testid="app-edge-back-indicator"
      className="pointer-events-none fixed left-0 top-0 z-[130] flex h-12 w-12 items-center justify-center rounded-r-2xl border border-border/60 bg-background/86 text-foreground shadow-lg backdrop-blur-xl transition-[opacity,transform] duration-150 ease-out"
      style={{
        opacity: "var(--app-edge-back-opacity, 0)",
        transform:
          "translate3d(calc(-3rem + var(--app-edge-back-offset, 0px)), var(--app-edge-back-y, -64px), 0)",
      }}
    >
      <ArrowLeft className="h-5 w-5" />
    </div>
  );
}
