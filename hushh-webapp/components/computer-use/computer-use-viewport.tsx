"use client";

import { useEffect, useRef, type RefObject } from "react";
import { fitComputerUseViewport } from "@/lib/computer-use/preview-canvas";
import type { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { morphyToast } from "@/lib/morphy-ux/morphy";

export type BrowserDevicePreset = "auto" | "desktop" | "tablet" | "phone";

export const BROWSER_VIEWPORT_PRESETS = {
  desktop: { label: "Desktop", meta: "1280 x 720", width: 1280, height: 720 },
  tablet: { label: "Tablet", meta: "820 x 1000", width: 820, height: 1000 },
  phone: { label: "Phone", meta: "390 x 700", width: 390, height: 700 },
} as const;

const AUTO_FIT_DEBOUNCE_MS = 650;
const AUTO_FIT_MIN_DELTA_PX = 64;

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
 * Automatically matches the remote browser viewport ONLY when the container's
 * actual pixel geometry changes (mount, window resize, fullscreen toggle).
 * Intentionally does NOT re-attach on `pending` flips so clicks/scrolls never
 * trigger spurious `resize` calls or unwanted control-epoch bumps.
 */
export function useAutoFitBrowserViewport({
  controller,
  surface,
  enabled,
  mode,
}: {
  controller: ComputerUseTaskController;
  surface: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  mode: BrowserDevicePreset;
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
    if (!node || typeof ResizeObserver === "undefined") return;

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

      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const current = controller.getSnapshot();
        const viewport = current.snapshot?.viewport;
        if (
          !viewport ||
          current.pending ||
          current.controlling ||
          // Never auto-resize during active owner takeover: resizing bumps
          // control_epoch mid-session, clears the painted frame, and rejects
          // in-flight user pointer/keyboard inputs. Users can still resize via
          // explicit viewport presets.
          current.snapshot?.controlOwner === "owner" ||
          Boolean(current.snapshot?.review)
        ) {
          return;
        }
        let target: { width: number; height: number };
        try {
          target = fitComputerUseViewport(boxW, boxH);
        } catch {
          return;
        }
        const deltaW = Math.abs(target.width - viewport.width);
        const deltaH = Math.abs(target.height - viewport.height);
        if (deltaW < AUTO_FIT_MIN_DELTA_PX && deltaH < AUTO_FIT_MIN_DELTA_PX) {
          return;
        }
        const prevReq = lastRequestedRef.current;
        if (prevReq && prevReq.width === target.width && prevReq.height === target.height) {
          return;
        }
        lastRequestedRef.current = target;
        resizeBrowserViewport(controller, target, false, false);
      }, AUTO_FIT_DEBOUNCE_MS);
    };

    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      scheduleFit(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(node);

    return () => {
      observer.disconnect();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [controller, enabled, mode, surface]);
}
