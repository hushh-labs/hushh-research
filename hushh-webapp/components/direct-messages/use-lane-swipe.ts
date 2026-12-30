"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { runCompositorSpring, SPRING_PRESETS, type SpringDriverHandle } from "@hushh/morphy/physics/closed-form-spring";
import { createFrameWriter } from "@hushh/morphy/physics/gesture-frame";
import { createGestureRecognizer } from "@hushh/morphy/physics/gesture-recognizer";

type Lane = "people" | "circles";
/** The left edge belongs to the swipe that goes back. */
const BACK_EDGE_PX = 28;
const PANEL_GAP_PX = 32;
/** Where the page shows one column. */
const PHONE = "(max-width: 767px), (max-width: 1023px) and (max-height: 499px)";
const KEEP_OUT = 'input, textarea, select, [role="tablist"], [role="dialog"], [role="menu"], [data-swipe-views-horizontal-scroll]';

/** What is below the tabs of a list. The heading, the search and the tabs stay where they are. */
function listBody(list: HTMLElement): HTMLElement[] {
  const children = Array.from(list.children) as HTMLElement[];
  const tabs = children.findIndex((child) => child.hasAttribute("data-lane-tabs"));
  return tabs < 0 ? [] : children.slice(tabs + 1);
}

function scrollsSideways(target: Element, stop: Element): boolean {
  for (let node: Element | null = target; node && node !== stop; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

/**
 * On a phone the People and Circles lists follow the finger, like the tabs of
 * every other screen. Both lists are already in the page, so nothing is built
 * or loaded for the swipe, and the page is not rendered until it ends.
 */
export function useLaneSwipe(page: RefObject<HTMLElement | null>, { lane, enabled, onChange }: {
  lane: Lane; enabled: boolean; onChange: (lane: Lane) => void;
}) {
  const latest = useRef({ lane, enabled, onChange });
  useLayoutEffect(() => { latest.current = { lane, enabled, onChange }; }, [lane, enabled, onChange]);

  useEffect(() => {
    const root = page.current;
    if (!root) return;
    const recognizer = createGestureRecognizer({ axis: "x" });
    let spring: SpringDriverHandle | null = null;
    let parts: { leaving: HTMLElement[]; coming: HTMLElement[] } | null = null;
    let width = 0, side: 1 | -1 = 1, offset = 0, lastScroll: number | null = null, touch: number | null = null, swallowClick = false;

    const place = (value: number) => {
      for (const part of parts?.leaving ?? []) part.style.transform = `translate3d(${value}px, 0, 0)`;
      for (const part of parts?.coming ?? []) part.style.transform = `translate3d(${value + side * (width + PANEL_GAP_PX)}px, 0, 0)`;
    };
    const writer = createFrameWriter(place);
    const clear = () => {
      writer.cancel();
      for (const part of [...(parts?.leaving ?? []), ...(parts?.coming ?? [])]) part.style.transform = "";
      root.removeAttribute("data-lane-swiping");
      parts = null; offset = 0; spring = null;
    };
    const open = () => {
      const people = root.querySelector<HTMLElement>(':scope > [data-lane-list="people"]');
      const circles = root.querySelector<HTMLElement>('[data-lane-list="circles"]');
      if (!people || !circles) return false;
      const fromPeople = latest.current.lane === "people";
      side = fromPeople ? 1 : -1;
      width = root.clientWidth;
      root.setAttribute("data-lane-swiping", latest.current.lane);
      parts = { leaving: listBody(fromPeople ? people : circles), coming: listBody(fromPeople ? circles : people) };
      place(0);
      return true;
    };
    /** Only toward the other list. The outer side gives way a little and comes back. */
    const limit = (raw: number) => side * raw < 0 ? Math.max(-width - PANEL_GAP_PX, Math.min(width + PANEL_GAP_PX, raw)) : raw * 0.2;
    const settle = (toOther: boolean, velocity: number) => {
      if (!parts) return;
      writer.flush();
      const next: Lane = latest.current.lane === "people" ? "circles" : "people";
      const travel = -side * (width + PANEL_GAP_PX);
      const shift = side * (width + PANEL_GAP_PX);
      // With reduced motion the spring is over before it returns, and must not count as running.
      let finished = false;
      const handle = runCompositorSpring({
        tracks: [
          ...parts.leaving.map((element) => ({ element, property: "transform" as const, format: (value: number) => `translate3d(${value}px, 0, 0)` })),
          ...parts.coming.map((element) => ({ element, property: "transform" as const, format: (value: number) => `translate3d(${value + shift}px, 0, 0)` })),
        ],
        from: offset, to: toOther ? travel : 0, options: { ...SPRING_PRESETS.default, initialVelocity: velocity, restDelta: 0.5, restSpeed: 10 },
        onComplete: () => {
          finished = true;
          // The list changes and the shift goes away in the same frame, so neither is ever seen alone.
          if (toOther && latest.current.enabled) flushSync(() => latest.current.onChange(next));
          clear();
        },
      });
      if (!finished) spring = handle;
    };

    const onStart = (event: TouchEvent) => {
      swallowClick = false;
      if (spring || !latest.current.enabled || event.touches.length !== 1 || !window.matchMedia(PHONE).matches) {
        if (touch !== null && parts && !spring) settle(false, 0);
        touch = null; recognizer.cancel();
        return;
      }
      const point = event.touches[0]!;
      const target = event.target instanceof Element ? event.target : null;
      const list = target?.closest("[data-lane-list]");
      if (!target || !list || point.clientX <= BACK_EDGE_PX || target.closest(KEEP_OUT) || scrollsSideways(target, list)) return;
      touch = point.identifier;
      recognizer.begin({ x: point.clientX, y: point.clientY, timeMs: event.timeStamp }, { lastScrollAtMs: lastScroll });
    };
    const onMove = (event: TouchEvent) => {
      if (touch === null || spring) return;
      const point = Array.from(event.touches).find((item) => item.identifier === touch);
      if (!point) return;
      const frame = recognizer.move({ x: point.clientX, y: point.clientY, timeMs: event.timeStamp });
      if (frame.phase === "failed") { touch = null; return; }
      if (frame.phase !== "tracking" || (!parts && !open())) return;
      // The browser must not scroll the list as well once the swipe is recognized.
      if (event.cancelable) event.preventDefault();
      swallowClick = true;
      offset = limit(frame.rawOffset);
      writer.schedule(offset);
    };
    const onEnd = (event: TouchEvent) => {
      if (touch === null) return;
      touch = null;
      const release = recognizer.end(event.timeStamp);
      if (!parts) return;
      const far = -side * offset > width / 2;
      settle(release.flick ? release.flick === -side : far, release.velocity);
    };
    const onCancel = () => {
      touch = null; recognizer.cancel();
      if (parts && !spring) settle(false, 0);
    };
    const onScroll = (event: Event) => { lastScroll = event.timeStamp; };
    const onClick = (event: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      event.preventDefault(); event.stopPropagation();
    };

    root.addEventListener("touchstart", onStart, { passive: true });
    root.addEventListener("touchmove", onMove, { passive: false });
    root.addEventListener("touchend", onEnd, { passive: true });
    root.addEventListener("touchcancel", onCancel, { passive: true });
    root.addEventListener("scroll", onScroll, { passive: true, capture: true });
    root.addEventListener("click", onClick, true);
    return () => {
      spring?.cancel(); clear();
      root.removeEventListener("touchstart", onStart);
      root.removeEventListener("touchmove", onMove);
      root.removeEventListener("touchend", onEnd);
      root.removeEventListener("touchcancel", onCancel);
      root.removeEventListener("scroll", onScroll, true);
      root.removeEventListener("click", onClick, true);
    };
  }, [page]);
}
