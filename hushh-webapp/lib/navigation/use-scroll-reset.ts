"use client";

import { useEffect, useRef } from "react";

const APP_SCROLL_ROOT_SELECTOR = "[data-app-scroll-root='true']";

export function getAppScrollRoot(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(APP_SCROLL_ROOT_SELECTOR);
}

/**
 * Puts the page back at a place it was, once the content is tall enough to reach it. A panel that has
 * just been shown takes its full height a frame or two later.
 */
export function restoreAppScroll(top: number): () => void {
  const root = getAppScrollRoot();
  if (!root) return () => undefined;
  let tries = 12;
  let frame = 0;
  const go = () => {
    root.scrollTop = top;
    if (Math.abs(root.scrollTop - top) > 1 && tries-- > 0) frame = requestAnimationFrame(go);
  };
  go();
  return () => cancelAnimationFrame(frame);
}

export function scrollAppToTop(behavior: ScrollBehavior = "auto"): void {
  const root = getAppScrollRoot();
  if (root) {
    if (typeof root.scrollTo === "function") {
      root.scrollTo({ top: 0, behavior });
    } else {
      root.scrollTop = 0;
    }
    return;
  }
  if (typeof window !== "undefined") {
    const isJsdom =
      typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
    if (isJsdom) {
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
      return;
    }
    try {
      if (typeof window.scrollTo === "function") {
        window.scrollTo({ top: 0, behavior });
      } else {
        document.documentElement.scrollTop = 0;
        document.body.scrollTop = 0;
      }
    } catch {
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    }
  }
}

export function useScrollReset(
  key: unknown,
  options: { enabled?: boolean; behavior?: ScrollBehavior; afterLayout?: boolean } = {}
): void {
  const enabled = options.enabled ?? true;
  const afterLayout = options.afterLayout ?? false;
  const behavior = options.behavior ?? "auto";

  const retained = useRef<{ root: HTMLElement; key: unknown } | null>(null);

  useEffect(() => {
    if (!enabled) {
      retained.current = null;
      return;
    }
    // React Activity reconnects effects on reveal. A retained scroller that
    // still shows the same view belongs to the deck's scroll restoration.
    const root = getAppScrollRoot();
    if (root?.closest("[data-retained-tab-pane]")) {
      if (retained.current?.root === root && Object.is(retained.current.key, key)) return;
      retained.current = { root, key };
    } else {
      retained.current = null;
    }
    let cancelled = false;
    let rafA = 0;

    const run = () => {
      if (cancelled) return;
      scrollAppToTop(behavior);
    };

    // The shell mounts a fresh root when leaving a retained pane. A scrollTo
    // even at zero would synchronously lay out the destination. The first
    // resize callback runs after layout and before paint. A replaced root or
    // a later navigation must never inherit this reset.
    if (afterLayout && root && typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        if (!cancelled && root === getAppScrollRoot() && root.scrollTop !== 0) run();
      });
      observer.observe(root);
      return () => {
        cancelled = true;
        observer.disconnect();
      };
    }

    // Immediate reset, then one follow-up after the incoming route's first
    // layout. Each scrollTo forces a layout when the document is dirty, and
    // the previous four writes per navigation (immediate, frame, double
    // frame, 120 ms) landed exactly while the new page was laying out. The
    // follow-up writes only when something moved the scroll in between.
    run();
    rafA = window.requestAnimationFrame(() => {
      if (cancelled) return;
      const root = getAppScrollRoot();
      const offset = root ? root.scrollTop : window.scrollY;
      if (offset !== 0) run();
    });

    return () => {
      cancelled = true;
      if (rafA) window.cancelAnimationFrame(rafA);
    };
  }, [enabled, behavior, key, afterLayout]);
}
