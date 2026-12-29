"use client";

/**
 * The page a person leaves follows their finger, or slides away on its own,
 * while the real previous tab sits under it. The four main tabs stay mounted,
 * so what shows underneath is the page itself and not a picture of it.
 *
 * The route changes only after the page is off screen. React, the router and
 * the revealed tab's effects never share a frame with the motion. A drag that
 * is let go early changes nothing.
 */

import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import {
  runCompositorSpring,
  SPRING_PRESETS,
  type CompositorSpringTrack,
  type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";

export type PageSlide = {
  /** Pixels the page has moved from rest. */
  move(dx: number): void;
  /** Back to rest. Nothing was left. */
  cancel(velocityPxPerSec?: number): void;
  /** Off screen, then `leave` once. It returns false when nothing was left. */
  finish(velocityPxPerSec: number, leave: () => boolean | void): void;
};

const TAB_BY_PATH: Readonly<Record<string, string>> = {
  [ROUTES.HOME]: "chat",
  [ROUTES.ONE_HOME]: "dashboard",
  [ROUTES.CONNECT]: "connect",
  [ROUTES.ONE_FEED]: "feed",
};
/** The page underneath starts this share of the width to the left. */
const PARALLAX = 0.28;
const DIM = 0.12;
/** The new route is normally ready. If it never arrives, the page returns. */
const ROUTE_WAIT_MS = 1500;

type Rest = { settle(): void };

/**
 * Inline and important on purpose: the reset hides `[hidden]` from inside a
 * cascade layer, and an important layered rule beats any important rule here.
 */
function force(element: HTMLElement, styles: Record<string, string>): () => void {
  const before = Object.keys(styles).map((name) => [name, element.style.getPropertyValue(name), element.style.getPropertyPriority(name)] as const);
  for (const [name, value] of Object.entries(styles)) element.style.setProperty(name, value, "important");
  return () => {
    for (const [name, value, priority] of before) {
      // React wrote a newer value while the page moved. That one is right.
      if (element.style.getPropertyPriority(name) !== "important") continue;
      if (value) element.style.setProperty(name, value, priority);
      else element.style.removeProperty(name);
    }
  };
}

let current: (PageSlide & { regrab(): boolean; dispose(): void }) | null = null;

function reducedMotion(): boolean {
  return typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function tabFor(href: string): string | null {
  try {
    const path = new URL(href, window.location.href).pathname;
    return TAB_BY_PATH[normalizeStaticExportPathname(path)] ?? null;
  } catch {
    return null;
  }
}

/** Show a kept tab without waking it. React still owns its effects and state. */
function reveal(pane: HTMLElement): Rest | null {
  const scroller = pane.firstElementChild as HTMLElement | null;
  const host = scroller?.querySelector<HTMLElement>("[data-retained-tab-content]");
  const asleep = host
    ? Array.from(host.children).filter((node): node is HTMLElement =>
      node instanceof HTMLElement && node.style.display === "none")
    : [];
  // An empty pane was never opened, so there is no page to show.
  if (!scroller || !host || asleep.length === 0) return null;
  for (const node of asleep) node.style.removeProperty("display");
  pane.dataset.pageSlideUnder = pane.dataset.retainedTabPane ?? "";
  const restore = force(pane, { display: "flex", visibility: "visible", "content-visibility": "visible" });
  const top = Number(scroller.dataset.retainedScrollTop);
  if (top > 0) scroller.scrollTop = top;
  return {
    settle() {
      delete pane.dataset.pageSlideUnder;
      restore();
      // Still hidden to React: put back exactly what Activity had written.
      if (pane.hidden) for (const node of asleep) node.style.setProperty("display", "none", "important");
    },
  };
}

/** Null when no live page can be shown under this one. */
export function openPageSlide(href: string): PageSlide | null {
  if (typeof document === "undefined" || document.visibilityState === "hidden" || reducedMotion()) return null;
  if (current) return current.regrab() ? current : null;
  const tab = tabFor(href);
  const page = document.querySelector<HTMLElement>("[data-app-route-stage]");
  const deck = document.querySelector<HTMLElement>("[data-retained-tab-deck]");
  const pane = tab ? deck?.querySelector<HTMLElement>(`[data-retained-tab-pane="${tab}"]`) : null;
  const frame = page?.parentElement;
  if (!page || !deck || !pane || !frame || deck.parentElement !== frame || !deck.hidden) return null;
  const under = reveal(pane);
  if (!under) return null;

  const width = Math.max(1, frame.clientWidth);
  const shade = document.createElement("div");
  shade.setAttribute("data-page-slide-shade", "");
  shade.setAttribute("aria-hidden", "true");
  frame.dataset.pageSlide = "";
  // The canvas belongs to the body, so the moving page needs its own copy.
  page.style.backgroundColor = getComputedStyle(document.body).backgroundColor;
  frame.insertBefore(shade, page);
  const restoreDeck = force(deck, { display: "block" });

  const tracks: CompositorSpringTrack[] = [
    { element: page, property: "transform", format: (x) => `translate3d(${Math.max(0, x)}px, 0, 0)` },
    { element: deck, property: "transform", format: (x) => `translate3d(${-PARALLAX * Math.max(0, width - x)}px, 0, 0)` },
    { element: shade, property: "opacity", format: (x) => String(DIM * Math.max(0, Math.min(1, 1 - x / width))) },
  ];
  const endMotion = beginMotion();
  let phase: "held" | "returning" | "leaving" | "left" | "closed" = "held";
  let x = 0;
  let base = 0;
  let spring: SpringDriverHandle | null = null;
  let timer = 0;

  const draw = (value: number) => {
    x = Math.max(0, Math.min(width, value));
    for (const track of tracks) track.element.style.setProperty(track.property, track.format(x, 0));
  };
  const close = () => {
    if (phase === "closed") return;
    phase = "closed";
    window.clearTimeout(timer);
    observer.disconnect();
    document.removeEventListener("visibilitychange", onHidden);
    spring?.cancel();
    spring = null;
    under.settle();
    restoreDeck();
    for (const track of tracks) track.element.style.removeProperty(track.property);
    page.style.removeProperty("background-color");
    shade.remove();
    delete frame.dataset.pageSlide;
    if (current === slide) current = null;
    endMotion();
  };
  // React removed the page or the tabs: the route arrived, or the vault locked.
  // Observers run before the next paint, so the hand over has no extra frame.
  const observer = new MutationObserver(() => {
    if (!page.isConnected || !deck.isConnected || !pane.isConnected || !deck.hidden) close();
  });
  observer.observe(frame, { childList: true, attributes: true, attributeFilter: ["hidden"], subtree: true });
  const onHidden = () => { if (document.visibilityState === "hidden" && phase !== "left") close(); };
  document.addEventListener("visibilitychange", onHidden);

  const run = (to: number, velocity: number, done: () => void) => {
    // Reduced Motion finishes inside the call, before a const would be assigned.
    let handle: SpringDriverHandle | null = null;
    handle = runCompositorSpring({
      tracks, from: x, to,
      // The last two pixels of travel cannot be seen, and the route waits for rest.
      options: { ...SPRING_PRESETS.routePush, restDelta: 2, restSpeed: 60, initialVelocity: velocity },
      onComplete: () => { spring = null; x = to; done(); },
    });
    spring = handle.getState().running ? handle : null;
  };

  const slide = {
    move(dx: number) { if (phase === "held") draw(base + dx); },
    cancel(velocity = 0) {
      if (phase !== "held") return;
      phase = "returning";
      if (x <= 0.5) return close();
      run(0, Math.min(0, velocity), close);
    },
    finish(velocity: number, leave: () => boolean | void) {
      if (phase !== "held") return;
      phase = "leaving";
      run(width, Math.max(0, velocity), () => {
        if (phase !== "leaving") return;
        phase = "left";
        timer = window.setTimeout(() => { if (phase === "left") { phase = "returning"; run(0, 0, close); } }, ROUTE_WAIT_MS);
        if (leave() === false) { window.clearTimeout(timer); phase = "returning"; run(0, 0, close); }
      });
    },
    regrab() {
      if (phase !== "returning" || !spring) return false;
      const at = spring.getState().value;
      spring.cancel();
      spring = null;
      phase = "held";
      base = at;
      draw(at);
      return true;
    },
    dispose: close,
  };
  draw(0);
  current = slide;
  return slide;
}

/** One tap on Back: the page slides away by itself, then `leave` runs once. */
export function slidePageAway(href: string, leave: () => boolean | void): boolean {
  // A second tap while the page is already leaving is the same request.
  if (current) return true;
  const slide = openPageSlide(href);
  slide?.finish(0, leave);
  return Boolean(slide);
}

export function resetPageSlideForTest(): void { current?.dispose(); }
