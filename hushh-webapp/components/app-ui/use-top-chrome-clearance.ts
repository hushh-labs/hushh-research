"use client";

import { useEffect, useLayoutEffect, useState } from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const TOP_SHELL_SELECTOR = '[data-testid="app-top-shell-layout"]';
const TOP_SHELL_FRAME_SELECTOR = ".app-top-shell-frame";
const TOP_SHELL_EXTENSION_SELECTOR = '[data-testid="top-bar-route-extension"]';

/**
 * Safe CSS fallback for portaled top-center banners before layout measurement
 * runs (SSR / isolated test renders). Includes `--top-shell-extension-h` which
 * `TopBarRouteExtensionHost` publishes on `document.documentElement`.
 */
export const TOP_CHROME_FALLBACK_TOP_CLASS =
  "top-[calc(var(--top-inset,env(safe-area-inset-top,0px))+var(--top-systembar-row-gap,4px)+var(--top-bar-h,56px)+var(--top-shell-extension-h,0px)+8px)]";

/**
 * Measures the live bottom edge of the fixed top app shell (header bar + tabs +
 * any active TopBarRouteExtension such as Feed's `For you / Notifications`
 * strip) so portaled top-center overlays float cleanly below it without
 * overlapping top chrome on any route or viewport.
 */
export function useTopChromeClearancePx(
  active: boolean,
  options?: { gapPx?: number; refreshKey?: string | null },
): number | null {
  const gapPx = options?.gapPx ?? 8;
  const refreshKey = options?.refreshKey ?? null;
  const [clearancePx, setClearancePx] = useState<number | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (!active || typeof document === "undefined") {
      setClearancePx(null);
      return;
    }

    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;

    const measure = () => {
      const layout = document.querySelector<HTMLElement>(TOP_SHELL_SELECTOR);
      if (!layout) {
        setClearancePx(null);
        return false;
      }
      const layoutBottom = layout.getBoundingClientRect().bottom;
      const frame = layout.querySelector<HTMLElement>(TOP_SHELL_FRAME_SELECTOR);
      const frameBottom = frame ? frame.getBoundingClientRect().bottom : 0;
      const extension = layout.querySelector<HTMLElement>(TOP_SHELL_EXTENSION_SELECTOR);
      const extensionBottom = extension ? extension.getBoundingClientRect().bottom : 0;
      const bottom = Math.max(layoutBottom, frameBottom, extensionBottom);
      if (!Number.isFinite(bottom) || bottom <= 0) {
        setClearancePx(null);
        return true;
      }
      const next = Math.ceil(bottom) + gapPx;
      setClearancePx((prev) => (prev === next ? prev : next));
      return true;
    };

    const attachResizeObserver = () => {
      const layout = document.querySelector<HTMLElement>(TOP_SHELL_SELECTOR);
      if (!layout) return false;
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver?.disconnect();
        resizeObserver = new ResizeObserver(() => {
          measure();
        });
        resizeObserver.observe(layout);
        const frame = layout.querySelector<HTMLElement>(TOP_SHELL_FRAME_SELECTOR);
        if (frame) resizeObserver.observe(frame);
        const extension = layout.querySelector<HTMLElement>(TOP_SHELL_EXTENSION_SELECTOR);
        if (extension) resizeObserver.observe(extension);
      }
      measure();
      return true;
    };

    if (!attachResizeObserver() && typeof MutationObserver !== "undefined" && document.body) {
      mutationObserver = new MutationObserver(() => {
        if (attachResizeObserver()) {
          mutationObserver?.disconnect();
          mutationObserver = null;
        }
      });
      mutationObserver.observe(document.body, { childList: true, subtree: true });
    }

    window.addEventListener("resize", measure);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, gapPx, refreshKey]);

  return clearancePx;
}
