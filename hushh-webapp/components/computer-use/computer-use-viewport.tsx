"use client";

import { useEffect, useRef, type RefObject } from "react";
import { fitComputerUseViewport } from "@/lib/computer-use/preview-canvas";
import type { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { morphyToast } from "@hushh/morphy/ui/morphy";

export type BrowserDevicePreset = "auto" | "desktop" | "tablet" | "phone";

export const BROWSER_VIEWPORT_PRESETS = {
  desktop: { label: "Desktop", meta: "1280 x 720", width: 1280, height: 720 },
  tablet: { label: "Tablet", meta: "820 x 1000", width: 820, height: 1000 },
  phone: { label: "Phone", meta: "390 x 700", width: 390, height: 700 },
} as const;

const AUTO_FIT_DEBOUNCE_MS = 280;
const AUTO_FIT_RETRY_MS = 350;
const AUTO_FIT_MAX_RETRIES = 3;
const AUTO_FIT_MIN_DELTA_PX = 48;
const AUTO_FIT_GRID_PX = 16;

/** Snap a measured container size to 16px multiples inside the worker viewport envelope. */
export function snapAutoFitViewport(
  rawWidth: number,
  rawHeight: number,
): { width: number; height: number } {
  const fitted = fitComputerUseViewport(rawWidth, rawHeight);
  const snap = (value: number, min: number, max: number) =>
    Math.max(min, Math.min(max, Math.round(value / AUTO_FIT_GRID_PX) * AUTO_FIT_GRID_PX));
  return {
    width: snap(fitted.width, 320, 1920),
    height: snap(fitted.height, 240, 1080),
  };
}

/**
 * Reflow the remote Chromium viewport without noisy loading/success toasts.
 * Only surfaces an error toast when an explicit owner preset request fails.
 */
export function resizeBrowserViewport(
  controller: ComputerUseTaskController,
  size: { width: number; height: number },
  disabled: boolean,
  surfaceErrorToast: boolean,
): void {
  const current = controller.getSnapshot().snapshot?.viewport;
  if (disabled || !current || (current.width === size.width && current.height === size.height)) {
    return;
  }
  void controller.input({ operation: "resize", ...size }).catch(() => {
    if (surfaceErrorToast) {
      morphyToast.error("Couldn't update the browser size. Try again in a moment.");
    }
  });
}

/**
 * Automatically matches the remote Chromium viewport to the live canvas pane
 * whenever container pixel geometry changes (initial open, window resize,
 * overlay/split switch, or fullscreen toggle) while the owner holds control.
 *
 * Defers safely when a pointer drag, typing burst, or control request is in
 * flight so clicks and keystrokes are never dropped by an epoch bump.
 */
export function useAutoFitBrowserViewport({
  controller,
  surface,
  enabled,
  mode,
  interactingRef,
}: {
  controller: ComputerUseTaskController;
  surface: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  mode: BrowserDevicePreset;
  interactingRef?: RefObject<boolean>;
}): void {
  const timerRef = useRef<number | null>(null);
  const lastObservedBoxRef = useRef<{ width: number; height: number } | null>(null);
  const lastRequestedRef = useRef<{ width: number; height: number } | null>(null);

  useEffect(() => {
    lastObservedBoxRef.current = null;
    lastRequestedRef.current = null;
    if (!enabled || mode !== "auto") {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      return;
    }
    const node = surface.current;
    if (!node) return;

    let cancelled = false;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const attemptFit = (boxW: number, boxH: number, retryCount: number) => {
      if (cancelled) return;
      const current = controller.getSnapshot();
      const snapshot = current.snapshot;
      const viewport = snapshot?.viewport;
      if (
        !viewport ||
        snapshot?.controlOwner !== "owner" ||
        Boolean(snapshot?.review) ||
        Boolean(snapshot?.credentialEntryActive)
      ) {
        return;
      }
      if (current.pending || current.controlling || interactingRef?.current) {
        if (retryCount < AUTO_FIT_MAX_RETRIES) {
          clearTimer();
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            attemptFit(boxW, boxH, retryCount + 1);
          }, AUTO_FIT_RETRY_MS);
        }
        return;
      }
      let target: { width: number; height: number };
      try {
        target = snapAutoFitViewport(boxW, boxH);
      } catch {
        return;
      }
      const deltaW = Math.abs(target.width - viewport.width);
      const deltaH = Math.abs(target.height - viewport.height);
      if (deltaW < AUTO_FIT_MIN_DELTA_PX && deltaH < AUTO_FIT_MIN_DELTA_PX) {
        lastRequestedRef.current = target;
        return;
      }
      const prevReq = lastRequestedRef.current;
      if (prevReq && prevReq.width === target.width && prevReq.height === target.height) {
        return;
      }
      lastRequestedRef.current = target;
      resizeBrowserViewport(controller, target, false, false);
    };

    const scheduleFit = (rawWidth: number, rawHeight: number) => {
      if (rawWidth < 200 || rawHeight < 180) return;
      const boxW = Math.floor(rawWidth);
      const boxH = Math.floor(rawHeight);
      const prevBox = lastObservedBoxRef.current;
      if (
        prevBox &&
        Math.abs(prevBox.width - boxW) < AUTO_FIT_MIN_DELTA_PX &&
        Math.abs(prevBox.height - boxH) < AUTO_FIT_MIN_DELTA_PX
      ) {
        return;
      }
      lastObservedBoxRef.current = { width: boxW, height: boxH };
      lastRequestedRef.current = null;

      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        attemptFit(boxW, boxH, 0);
      }, AUTO_FIT_DEBOUNCE_MS);
    };

    const initialRect = node.getBoundingClientRect();
    if (initialRect.width >= 200 && initialRect.height >= 180) {
      scheduleFit(initialRect.width, initialRect.height);
    }

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const entry = entries[entries.length - 1];
            if (!entry) return;
            scheduleFit(entry.contentRect.width, entry.contentRect.height);
          })
        : null;
    observer?.observe(node);

    return () => {
      cancelled = true;
      observer?.disconnect();
      clearTimer();
    };
  }, [controller, enabled, interactingRef, mode, surface]);
}
