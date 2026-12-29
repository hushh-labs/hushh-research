"use client";

import { useEffect, type ForwardedRef, type MutableRefObject } from "react";

export const NAV_ICON_PLAYING_ATTR = "data-nav-icon-playing";
export const NAV_ICON_CYCLE_CLEAR_MS = 760;

const NAV_ICON_KEYFRAME_PREFIX = "nav-icon-";
const INTERACTIVE_HOST_SELECTOR = 'button, [role="button"], [role="radio"]';

const activeNavIconFinishes = new Set<() => void>();
let navIconGlobalGuardsInstalled = false;

function drainActiveNavIcons() {
  for (const stop of [...activeNavIconFinishes]) stop();
}

function ensureNavIconGlobalGuards() {
  if (navIconGlobalGuardsInstalled || typeof window === "undefined") return;
  navIconGlobalGuardsInstalled = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) drainActiveNavIcons();
  });
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    mq?.addEventListener?.("change", () => {
      if (mq.matches) drainActiveNavIcons();
    });
  }
}

function isReducedMotionActive(): boolean {
  return Boolean(
    typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)")?.matches,
  );
}

function matchesFocusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return false;
  }
}

export function mergeSvgRefs(
  internalRef: MutableRefObject<SVGSVGElement | null>,
  forwardedRef?: ForwardedRef<SVGSVGElement>,
) {
  return (node: SVGSVGElement | null) => {
    internalRef.current = node;
    if (typeof forwardedRef === "function") {
      forwardedRef(node);
    } else if (forwardedRef) {
      forwardedRef.current = node;
    }
  };
}

/**
 * Zero-rerender imperative DOM attribute latch for bottom-chrome icons.
 * Mirrors Profile's 720ms single-cycle SettingsRow motion engine: triggers on
 * desktop hover (`pointerenter` for non-touch) and finger down (`pointerdown`),
 * auto-clears cleanly on `animationend` or the 760ms safety timer, and never
 * triggers React state updates or layout reads.
 */
export function useNavIconMotion(
  svgRef: MutableRefObject<SVGSVGElement | null>,
  enabled = true,
) {
  useEffect(() => {
    if (!enabled) return;
    const svg = svgRef.current;
    if (!svg || typeof window === "undefined") return;

    const host = svg.closest<HTMLElement>(INTERACTIVE_HOST_SELECTOR) ?? svg;
    let playing = false;
    let runningAnimations = 0;
    let timerId = 0;

    const finish = () => {
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
      playing = false;
      runningAnimations = 0;
      activeNavIconFinishes.delete(finish);
      host.removeAttribute(NAV_ICON_PLAYING_ATTR);
    };

    const start = () => {
      if (playing) return;
      if (typeof document === "undefined" || document.hidden || isReducedMotionActive()) {
        return;
      }
      ensureNavIconGlobalGuards();
      playing = true;
      runningAnimations = 0;
      activeNavIconFinishes.add(finish);
      host.setAttribute(NAV_ICON_PLAYING_ATTR, "true");
      timerId = window.setTimeout(finish, NAV_ICON_CYCLE_CLEAR_MS);
    };

    const onPointerEnter = (event: Event) => {
      const pointerEvent = event as PointerEvent;
      if (pointerEvent.pointerType !== "touch") start();
    };

    const onPointerDown = (event: Event) => {
      const pointerEvent = event as PointerEvent;
      if (pointerEvent.pointerType === "mouse" && pointerEvent.button > 0) return;
      start();
    };

    const onFocus = () => {
      if (matchesFocusVisible(host)) start();
    };

    const onAnimationStart = (event: Event) => {
      if (!playing) return;
      const animationEvent = event as AnimationEvent;
      if (animationEvent.animationName?.startsWith(NAV_ICON_KEYFRAME_PREFIX)) {
        runningAnimations += 1;
      }
    };

    const onAnimationComplete = (event: Event) => {
      if (!playing) return;
      const animationEvent = event as AnimationEvent;
      if (
        animationEvent.animationName &&
        !animationEvent.animationName.startsWith(NAV_ICON_KEYFRAME_PREFIX)
      ) {
        return;
      }
      runningAnimations = Math.max(0, runningAnimations - 1);
      if (runningAnimations === 0) finish();
    };

    host.addEventListener("pointerenter", onPointerEnter, { passive: true });
    host.addEventListener("pointerdown", onPointerDown, { passive: true });
    host.addEventListener("focus", onFocus, { passive: true });
    svg.addEventListener("animationstart", onAnimationStart);
    svg.addEventListener("animationend", onAnimationComplete);
    svg.addEventListener("animationcancel", onAnimationComplete);

    return () => {
      host.removeEventListener("pointerenter", onPointerEnter);
      host.removeEventListener("pointerdown", onPointerDown);
      host.removeEventListener("focus", onFocus);
      svg.removeEventListener("animationstart", onAnimationStart);
      svg.removeEventListener("animationend", onAnimationComplete);
      svg.removeEventListener("animationcancel", onAnimationComplete);
      finish();
    };
  }, [enabled, svgRef]);
}
