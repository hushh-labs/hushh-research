"use client";

/**
 * The page a person leaves follows their finger, or slides away on its own,
 * while the real previous tab sits under it. The four main tabs stay mounted,
 * so what shows underneath is the page itself and not a picture of it.
 *
 * The route changes only after the page is off screen. React, the router and
 * the revealed tab's effects never share a frame with the motion. A drag that
 * is let go early changes nothing.
 *
 * A parent that is not a main tab has already unmounted. Its last DOM is kept
 * (components/app-ui/previous-page-keeper.tsx) and shown, inert, until the real
 * page has taken its place.
 */

import { clearKeptTopBars, liveTopBar, showKeptTopBar } from "@/lib/navigation/top-bar-travel";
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
/** How long a kept page may cover the real one while that one still loads. */
const SETTLE_WAIT_MS = 600;
/** A person rarely climbs further than this without passing a main tab. */
const KEPT_PAGES = 3;
const LOADING = '[aria-busy="true"], [data-slot="skeleton"], .animate-pulse';
const STAGE = "[data-app-route-stage]";
const SCROLLER = '[data-app-scroll-root="true"]';
const SPACER = '[data-app-shell-top-spacer="true"]';

/** What shows underneath: the layer that moves, and how it goes back to sleep. */
type Under = { layer: HTMLElement; settle(): void };
type Kept = { path: string; search: string; scrollTop: number; root: HTMLElement };
const kept: Kept[] = [];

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

let current: (PageSlide & { regrab(): boolean; arrived(path: string): void; dispose(): void }) | null = null;

function reducedMotion(): boolean {
  return typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function pathOf(href: string): string {
  return normalizeStaticExportPathname(new URL(href, window.location.href).pathname);
}

/** Show a kept tab without waking it. React still owns its effects and state. */
function revealTab(deck: HTMLElement, tab: string): Under | null {
  const pane = deck.querySelector<HTMLElement>(`[data-retained-tab-pane="${tab}"]`);
  const scroller = pane?.firstElementChild as HTMLElement | null | undefined;
  const host = scroller?.querySelector<HTMLElement>("[data-retained-tab-content]");
  const asleep = host
    ? Array.from(host.children).filter((node): node is HTMLElement =>
      node instanceof HTMLElement && node.style.display === "none")
    : [];
  // An empty pane was never opened, so there is no page to show.
  if (!pane || !scroller || asleep.length === 0) return null;
  // A background Activity commit can hide the same sheet again during the drag.
  const show = () => {
    for (const node of asleep) {
      if (node.style.display === "none") node.style.removeProperty("display");
    }
  };
  const observer = new MutationObserver(() => {
    if (deck.hidden && pane.hidden && pane.isConnected) show();
  });
  show();
  for (const node of asleep) observer.observe(node, { attributes: true, attributeFilter: ["style"] });
  pane.dataset.pageSlideUnder = tab;
  const restoreDeck = force(deck, { display: "block", "content-visibility": "visible" });
  const restorePane = force(pane, { display: "flex", visibility: "visible", "content-visibility": "visible" });
  const top = Number(scroller.dataset.retainedScrollTop);
  if (top > 0) scroller.scrollTop = top;
  return {
    layer: deck,
    settle() {
      observer.disconnect();
      delete pane.dataset.pageSlideUnder;
      restoreDeck();
      restorePane();
      // Still hidden to React: put back exactly what Activity had written.
      if (pane.hidden) for (const node of asleep) node.style.setProperty("display", "none", "important");
    },
  };
}

/** Put the last DOM of an unmounted parent back under the page, inert. */
function revealKept(page: HTMLElement, href: string): Under | null {
  const url = new URL(href, window.location.href);
  const entry = kept.find((item) => item.path === pathOf(href) &&
    [...url.searchParams].every(([key, value]) => new URLSearchParams(item.search).get(key) === value));
  const scroller = page.querySelector<HTMLElement>(SCROLLER);
  if (!entry || !scroller) return null;
  const layer = document.createElement("div");
  layer.className = "flex flex-col";
  layer.dataset.pageSlideKept = "";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  const view = scroller.cloneNode(false) as HTMLElement;
  view.removeAttribute("data-app-scroll-root");
  const spacer = scroller.querySelector(`:scope > ${SPACER}`)?.cloneNode(false);
  if (spacer) view.append(spacer);
  view.append(entry.root);
  layer.append(view);
  // Page-wide `:has()` rules now see both pages. Hold the leaving one still.
  const own = scroller.querySelector<HTMLElement>(`:scope > ${SPACER}`);
  const release = own ? force(own, { height: `${own.offsetHeight}px` }) : null;
  page.before(layer);
  view.scrollTop = entry.scrollTop;
  return {
    layer,
    settle() {
      layer.remove();
      release?.();
    },
  };
}

/** The page a person left, taken from what React removed in that commit. */
export function keepPage(pathname: string, search: string, removed: MutationRecord[], scrollTop: number): void {
  if (current) return;
  let best: { record: MutationRecord; size: number } | null = null;
  for (const record of removed) {
    let size = 0;
    for (const node of record.removedNodes) if (node instanceof HTMLElement) size += 1 + node.getElementsByTagName("*").length;
    if (size > (best?.size ?? 0)) best = { record, size };
  }
  if (!best) return;
  const { target } = best.record;
  const content = target instanceof HTMLElement ? target.closest<HTMLElement>('[data-app-shell-content="true"]') : null;
  if (!content) return;
  let root: HTMLElement | null = null;
  // The same wrappers around it, so its layout and inherited styles are the same.
  for (let node = target as HTMLElement; ; node = node.parentElement!) {
    const shell = node.cloneNode(false) as HTMLElement;
    if (root) shell.append(root);
    else shell.append(...removed.filter((record) => record.target === target)
      .flatMap((record) => Array.from(record.removedNodes)).filter((child) => !child.isConnected));
    root = shell;
    if (node === content) break;
  }
  root.removeAttribute("data-app-shell-content");
  const path = normalizeStaticExportPathname(pathname);
  // A frame reloads when it moves, and an unfinished page is not worth showing.
  const usable = !root.querySelector(`iframe, ${LOADING}`);
  const old = kept.findIndex((item) => item.path === path);
  if (old >= 0) kept.splice(old, 1);
  if (usable) kept.unshift({ path, search, scrollTop, root });
  kept.length = Math.min(kept.length, KEPT_PAGES);
}

/** The vault locked, or the person signed out or changed: nothing may remain. */
export function clearKeptPages(): void {
  kept.length = 0;
  current?.dispose();
  clearKeptTopBars();
}

export function pageArrived(pathname: string): void {
  current?.arrived(normalizeStaticExportPathname(pathname));
}

/** Null when no live page can be shown under this one. */
export function openPageSlide(href: string): PageSlide | null {
  if (typeof document === "undefined" || document.visibilityState === "hidden" || reducedMotion()) return null;
  if (current) return current.regrab() ? current : null;
  const page = document.querySelector<HTMLElement>(STAGE);
  const deck = document.querySelector<HTMLElement>("[data-retained-tab-deck]");
  const frame = page?.parentElement;
  if (!page || !deck || !frame || deck.parentElement !== frame || !deck.hidden) return null;
  const target = pathOf(href);
  const tab = TAB_BY_PATH[target];
  const canvas = getComputedStyle(document.body).backgroundColor;
  // Read before the page below is shown, or the browser lays both out for the answer.
  const width = Math.max(1, frame.clientWidth);
  const under = tab ? revealTab(deck, tab) : revealKept(page, href);
  if (!under) return null;

  const shade = document.createElement("div");
  shade.setAttribute("data-page-slide-shade", "");
  shade.setAttribute("aria-hidden", "true");
  frame.dataset.pageSlide = "";
  // The canvas belongs to the body, so the moving page needs its own copy.
  page.style.backgroundColor = canvas;
  frame.insertBefore(shade, page);

  // Each page keeps its own title: one leaves with the page, one waits under it.
  const bar = liveTopBar();
  const underBar = showKeptTopBar(target, under.layer);
  const tracks: CompositorSpringTrack[] = [
    ...(bar ? [{ element: bar, property: "transform", format: (x) => `translate3d(${Math.max(0, x)}px, 0, 0)` } satisfies CompositorSpringTrack] : []),
    { element: page, property: "transform", format: (x) => `translate3d(${Math.max(0, x)}px, 0, 0)` },
    { element: under.layer, property: "transform", format: (x) => `translate3d(${-PARALLAX * Math.max(0, width - x)}px, 0, 0)` },
    { element: shade, property: "opacity", format: (x) => String(DIM * Math.max(0, Math.min(1, 1 - x / width))) },
  ];
  const endMotion = beginMotion();
  let phase: "held" | "returning" | "leaving" | "left" | "closed" = "held";
  let x = 0;
  let base = 0;
  let spring: SpringDriverHandle | null = null;
  let timer = 0;
  let settling = 0;

  const draw = (value: number) => {
    x = Math.max(0, Math.min(width, value));
    for (const track of tracks) track.element.style.setProperty(track.property, track.format(x, 0));
  };
  const close = () => {
    if (phase === "closed") return;
    phase = "closed";
    window.clearTimeout(timer);
    window.cancelAnimationFrame(settling);
    observer.disconnect();
    document.removeEventListener("visibilitychange", onHidden);
    spring?.cancel();
    spring = null;
    under.settle();
    for (const track of tracks) track.element.style.removeProperty(track.property);
    page.style.removeProperty("background-color");
    shade.remove();
    underBar?.remove();
    delete frame.dataset.pageSlide;
    if (current === slide) current = null;
    endMotion();
  };
  // React removed the page or the tabs: the route arrived, or the vault locked.
  // Observers run before the next paint, so the hand over has no extra frame.
  const observer = new MutationObserver(() => {
    if (!page.isConnected || !deck.isConnected || !under.layer.isConnected || !deck.hidden) close();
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
        // Focus leaves with the page. Lost while React takes the page apart, it
        // makes the browser restyle the half finished swap.
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && (page.contains(focused) || bar?.contains(focused))) focused.blur();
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
    /** The real parent is in place, off screen. Swap once it has its content. */
    arrived(path: string) {
      if (tab || phase !== "left" || path !== target) return;
      window.clearTimeout(timer);
      const scrollTop = under.layer.firstElementChild?.scrollTop ?? 0;
      const giveUp = performance.now() + SETTLE_WAIT_MS;
      const settle = () => {
        const scroller = page.querySelector<HTMLElement>(SCROLLER);
        const ready = scroller && !scroller.querySelector(LOADING) &&
          scroller.scrollHeight - scroller.clientHeight >= scrollTop;
        if (!ready && performance.now() < giveUp) { settling = window.requestAnimationFrame(settle); return; }
        if (scroller) scroller.scrollTop = scrollTop;
        close();
      };
      settling = window.requestAnimationFrame(settle);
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

export function resetPageSlideForTest(): void { clearKeptPages(); }
