/**
 * Infinity Display Scroll-Edge Alpha Mask Engine.
 *
 * Gives every qualifying scrollable surface (full-screen Agent Chat, plain and
 * tabbed AppTopShell route scroll roots, side drawers, sheets, dialogs, and
 * inner scrollable containers) seamless awareness of its own main container
 * edges (`--infinity-top-edge` and `--infinity-bottom-edge` in `[0, 1]`), with:
 *   - zero foreground grey/canvas wash divs,
 *   - 100% crisp unmasked first blocks when resting at `scrollTop === 0`,
 *   - 100% crisp unmasked last blocks when scrolled to the bottom,
 *   - 0 DOM writes during mid-scroll steady state (`scrollTop >= 28` and
 *     `scrollBottom >= 28`) for 120Hz frame pacing across Web, iOS WKWebView,
 *     and Android WebView.
 */

import { afterMotion, isMotionActive } from "../physics/motion-activity";

export const INFINITY_SCROLL_STAGE_ATTR = "data-infinity-scroll-stage";
export const INFINITY_SCROLL_ACTIVE_ATTR = "data-infinity-scroll-active";
export const INFINITY_SCROLL_SELF_ATTR = "data-infinity-scroll-self";
export const INFINITY_SCROLL_IGNORE_ATTR = "data-infinity-scroll-ignore";

const EDGE_RAMP_PX = 16;
const MIN_CONTAINER_HEIGHT_PX = 88;
const MIN_OVERFLOW_PX = 4;

type CachedEdgeState = {
  top: string;
  bottom: string;
  active: boolean;
  selfStage: boolean;
};

const cachedStates = new WeakMap<HTMLElement, CachedEdgeState>();
let activeScanRaf: number | null = null;
let cancelDeferredScan: (() => void) | null = null;
const pendingScanRoots = new Set<ParentNode | "activePane">();
const pendingScrollers = new Set<HTMLElement>();
const pendingResizes = new Set<HTMLElement>();
let observedContainers = new WeakSet<HTMLElement>();
let sharedResizeObserver: ResizeObserver | null = null;

function formatEdgeProgress(value: number): string {
  if (value <= 0.005) return "0";
  if (value >= 0.995) return "1";
  return value.toFixed(2);
}

function isIgnoredScrollTarget(element: HTMLElement): boolean {
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") {
    return true;
  }
  if (
    element.isContentEditable ||
    element.hasAttribute(INFINITY_SCROLL_IGNORE_ATTR) ||
    element.closest(`[${INFINITY_SCROLL_IGNORE_ATTR}]`) !== null
  ) {
    return true;
  }
  return false;
}

function isScrollableElement(element: HTMLElement): boolean {
  if (isIgnoredScrollTarget(element)) return false;
  if (
    element.hasAttribute("data-app-scroll-root") ||
    element.hasAttribute("data-profile-pane-scroll-root") ||
    element.hasAttribute("data-network-scroll-owner") ||
    element.hasAttribute("data-history-connectors-scroll") ||
    element.hasAttribute("data-infinity-scroll")
  ) {
    return true;
  }
  if (
    element.getAttribute("role") === "region" &&
    element.closest('[data-one-transcript-viewport="true"]') !== null
  ) {
    return true;
  }
  const className = typeof element.className === "string" ? element.className : "";
  if (
    className.includes("overflow-y-auto") ||
    className.includes("overflow-y-scroll") ||
    element.dataset.slot === "table-container"
  ) {
    return true;
  }
  if (typeof window !== "undefined") {
    const overflowY = window.getComputedStyle(element).overflowY;
    return overflowY === "auto" || overflowY === "scroll";
  }
  return false;
}

export function resolveInfinityMaskTarget(
  scroller: HTMLElement,
): { target: HTMLElement; selfStage: boolean } | null {
  if (isIgnoredScrollTarget(scroller)) return null;
  if (scroller.hidden || scroller.closest("[hidden]") !== null) return null;

  if (scroller.hasAttribute("data-app-scroll-root")) {
    const mode = scroller.getAttribute("data-app-scroll-mode");
    if (mode && mode !== "standard") {
      return null;
    }
    const routeStage = scroller.closest<HTMLElement>(
      `[${INFINITY_SCROLL_STAGE_ATTR}="route"]`,
    );
    if (routeStage) {
      return { target: routeStage, selfStage: false };
    }
    return { target: scroller, selfStage: true };
  }

  const chatViewport = scroller.closest<HTMLElement>(
    '[data-one-transcript-viewport="true"]',
  );
  if (chatViewport && scroller.getAttribute("role") === "region") {
    return { target: chatViewport, selfStage: false };
  }

  const explicitParentStage =
    scroller.parentElement?.hasAttribute(INFINITY_SCROLL_STAGE_ATTR) === true
      ? scroller.parentElement
      : null;
  if (explicitParentStage) {
    return { target: explicitParentStage, selfStage: false };
  }

  // Prevent double-masking and background hole-punching on nested inner
  // overflow-y-auto blocks (e.g. code blocks, A2UI cards, or small sub-widgets)
  // that already live inside a masked route stage or chat transcript viewport,
  // unless the inner container explicitly opts in as an independent scroll root.
  const isExplicitInnerRoot =
    scroller.hasAttribute("data-profile-pane-scroll-root") ||
    scroller.hasAttribute("data-network-scroll-owner") ||
    scroller.hasAttribute("data-history-connectors-scroll") ||
    scroller.hasAttribute("data-infinity-scroll") ||
    scroller.dataset.testid === "puppy-transcript" ||
    scroller.closest(
      '[data-slot="sheet-content"], [data-slot="drawer-content"], [data-slot="dialog-content"], [data-agent-history-drawer]',
    ) !== null;

  if (
    !isExplicitInnerRoot &&
    scroller.closest(
      `[${INFINITY_SCROLL_STAGE_ATTR}="route"], [data-one-transcript-viewport="true"]`,
    ) !== null
  ) {
    return null;
  }

  return { target: scroller, selfStage: true };
}

function registerForResize(scroller: HTMLElement): void {
  if (!sharedResizeObserver) return;
  if (!observedContainers.has(scroller)) {
    observedContainers.add(scroller);
    sharedResizeObserver.observe(scroller);
  }
  // Loaded content can replace the placeholder the scroller opened with.
  const firstChild = scroller.firstElementChild;
  if (firstChild instanceof HTMLElement && !observedContainers.has(firstChild)) {
    observedContainers.add(firstChild);
    sharedResizeObserver.observe(firstChild);
    // A route's top spacer stays fixed when Suspense reveals taller content.
    // Observe both siblings once so either can change the scroll range.
    if (firstChild.hasAttribute("data-app-shell-top-spacer")) {
      const content = firstChild.nextElementSibling;
      if (content?.hasAttribute("data-app-shell-content")) {
        sharedResizeObserver.observe(content);
      }
    }
  }
}

// The canonical composer lives in the persistent dock outside the split.
// Embedded composers inherit progress directly from their own transcript.
let dockMask: HTMLElement | null = null;

function syncDock(bottom: string): void {
  if (!dockMask?.isConnected) {
    dockMask = document.querySelector<HTMLElement>("[data-app-bottom-shell] .ambient-chrome-mask--bottom");
  }
  if (dockMask && dockMask.style.getPropertyValue("--infinity-shell-bottom-edge") !== bottom) {
    dockMask.style.setProperty("--infinity-shell-bottom-edge", bottom);
  }
}

function releaseDock(): void {
  dockMask?.style.removeProperty("--infinity-shell-bottom-edge");
  dockMask = null;
}

export function syncInfinityScrollElement(scroller: HTMLElement): void {
  if (isMotionActive()) {
    pendingScrollers.add(scroller);
    scheduleInfinityScan();
    return;
  }
  measureEdge(scroller)?.();
}

// Read all scroll ranges before a mask write can invalidate the next layout.
function measureEdge(scroller: HTMLElement): (() => void) | undefined {
  if (!scroller.isConnected || !isScrollableElement(scroller)) return;
  const resolved = resolveInfinityMaskTarget(scroller);
  if (!resolved) {
    // A pinned bottom-only route can reuse the previous tab's dock. The
    // fullscreen Chat root delegates to the transcript and must not clear it.
    if (dockMask && scroller.dataset.appScrollRoot === "true" &&
        !scroller.closest("[hidden], [data-app-chat-active]")) {
      return releaseDock;
    }
    return;
  }

  const { target, selfStage } = resolved;
  const scrollTop = Math.max(0, scroller.scrollTop);
  const scrollHeight = scroller.scrollHeight;
  const clientHeight = scroller.clientHeight;

  registerForResize(scroller);

  const hasOverflow =
    clientHeight >= MIN_CONTAINER_HEIGHT_PX &&
    scrollHeight - clientHeight > MIN_OVERFLOW_PX;
  const maxScroll = hasOverflow ? Math.max(0, scrollHeight - clientHeight) : 0;

  const topProgress =
    !hasOverflow || scrollTop <= 1
      ? 0
      : Math.min(1, scrollTop / EDGE_RAMP_PX);
  const remainingBottom = maxScroll - scrollTop;
  const bottomProgress =
    !hasOverflow || remainingBottom <= 1
      ? 0
      : Math.min(1, remainingBottom / EDGE_RAMP_PX);

  const top = formatEdgeProgress(topProgress);
  const bottom = formatEdgeProgress(bottomProgress);
  const active = top !== "0" || bottom !== "0";

  return () => applyEdge(scroller, target, clientHeight, { top, bottom, active, selfStage });
}

function applyEdge(
  scroller: HTMLElement,
  target: HTMLElement,
  clientHeight: number,
  state: CachedEdgeState,
): void {
  const { top, bottom, active, selfStage } = state;
  const syncShellEdgeChrome = () => {
    if (clientHeight <= 0) return;
    const chatSplit = target.closest<HTMLElement>('[data-one-chat-split-section="true"]');
    if (chatSplit) {
      // Both transcripts stay mounted. Their scroll positions are independent,
      // and scrolling a nested card must never change the header or dock veil.
      if (target.dataset.oneTranscriptViewport === "true") {
        if (chatSplit.style.getPropertyValue("--infinity-shell-top-edge") !== top) {
          chatSplit.style.setProperty("--infinity-shell-top-edge", top);
        }
        if (chatSplit.style.getPropertyValue("--infinity-shell-bottom-edge") !== bottom) {
          chatSplit.style.setProperty("--infinity-shell-bottom-edge", bottom);
        }
        if (chatSplit.dataset.agentSurfaceMode !== "puppy" && chatSplit.closest("[data-app-chat-active]")) {
          syncDock(bottom);
        }
      } else if (target.dataset.puppyChatViewport === "true") {
        if (chatSplit.style.getPropertyValue("--infinity-puppy-top-edge") !== top) {
          chatSplit.style.setProperty("--infinity-puppy-top-edge", top);
        }
        if (chatSplit.style.getPropertyValue("--infinity-puppy-bottom-edge") !== bottom) {
          chatSplit.style.setProperty("--infinity-puppy-bottom-edge", bottom);
        }
        if (chatSplit.dataset.agentSurfaceMode === "puppy" && chatSplit.closest("[data-app-chat-active]")) {
          syncDock(bottom);
        }
      }
    } else if (!selfStage) {
      if (scroller.hasAttribute("data-app-scroll-root")) syncDock(bottom);
      const topShellNodes = document.querySelectorAll<HTMLElement>(
        "[data-app-top-bar], .ambient-chrome-mask--top",
      );
      for (let i = 0; i < topShellNodes.length; i += 1) {
        const node = topShellNodes[i]!;
        if (node.style.getPropertyValue("--infinity-shell-top-edge") !== top) {
          node.style.setProperty("--infinity-shell-top-edge", top);
        }
      }
    }
  };

  const previous = cachedStates.get(target);
  if (
    previous &&
    previous.top === top &&
    previous.bottom === bottom &&
    previous.active === active &&
    previous.selfStage === selfStage
  ) {
    syncShellEdgeChrome();
    return;
  }

  cachedStates.set(target, state);
  target.style.setProperty("--infinity-top-edge", top);
  target.style.setProperty("--infinity-bottom-edge", bottom);
  syncShellEdgeChrome();

  if (selfStage) {
    if (target.getAttribute(INFINITY_SCROLL_SELF_ATTR) !== "true") {
      target.setAttribute(INFINITY_SCROLL_SELF_ATTR, "true");
    }
  } else if (target.hasAttribute(INFINITY_SCROLL_SELF_ATTR)) {
    target.removeAttribute(INFINITY_SCROLL_SELF_ATTR);
  }

  if (active) {
    if (target.getAttribute(INFINITY_SCROLL_ACTIVE_ATTR) !== "true") {
      target.setAttribute(INFINITY_SCROLL_ACTIVE_ATTR, "true");
    }
  } else if (target.hasAttribute(INFINITY_SCROLL_ACTIVE_ATTR)) {
    target.removeAttribute(INFINITY_SCROLL_ACTIVE_ATTR);
  }
}

const CANDIDATE_SCROLL_SELECTOR = [
  '[data-app-scroll-root="true"]',
  '[data-one-transcript-viewport="true"] > [role="region"]',
  '[data-testid="puppy-transcript"]',
  '[data-profile-pane-scroll-root="true"]',
  "[data-network-scroll-owner]",
  "[data-history-connectors-scroll]",
  "[data-infinity-scroll]",
  '[data-slot="table-container"]',
  ".overflow-y-auto",
  ".overflow-y-scroll",
].join(", ");

export function scanInfinityScrollContainers(root?: ParentNode | null): void {
  if (typeof document === "undefined") return;
  if (isMotionActive()) {
    requestInfinityScrollScan(root);
    return;
  }
  syncBatch(new Set((root ?? document).querySelectorAll<HTMLElement>(CANDIDATE_SCROLL_SELECTOR)));
}

function syncBatch(scrollers: Set<HTMLElement>): void {
  const writes: Array<() => void> = [];
  for (const scroller of scrollers) {
    const write = measureEdge(scroller);
    if (write) writes.push(write);
  }
  for (const write of writes) write();
}

function collectResizes(resizes: Set<HTMLElement>, scrollers: Set<HTMLElement>): void {
  for (const el of resizes) {
    if (!el.isConnected) {
      sharedResizeObserver?.unobserve(el);
      observedContainers.delete(el);
      pendingScanRoots.add(document);
    } else if (isScrollableElement(el)) {
      scrollers.add(el);
    } else if (el.parentElement) {
      scrollers.add(el.parentElement);
    }
  }
}

export function requestInfinityScrollScan(root?: ParentNode | null): void {
  if (typeof document === "undefined") return;
  scheduleInfinityScan(root ?? document);
}

function scheduleInfinityScan(root?: ParentNode | "activePane"): void {
  if (typeof window === "undefined") return;
  if (root) pendingScanRoots.add(root);
  if (activeScanRaf !== null || cancelDeferredScan) return;
  activeScanRaf = window.requestAnimationFrame(flushInfinityScan);
}

function flushInfinityScan(): void {
  activeScanRaf = null;
  // afterMotion can time out mid-gesture, or a new spring can start before
  // this frame. Always recheck before discovery, style or geometry reads.
  if (isMotionActive()) {
    cancelDeferredScan = afterMotion(() => {
      cancelDeferredScan = null;
      scheduleInfinityScan();
    });
    return;
  }

  collectResizes(pendingResizes, pendingScrollers);
  pendingResizes.clear();
  // pointerup precedes click. Resolve the destination after the tab commit.
  if (pendingScanRoots.delete("activePane") && !pendingScanRoots.has(document)) {
    pendingScanRoots.add(document.querySelector("[data-retained-tab-pane]:not([hidden])") ?? document);
  }
  const roots = pendingScanRoots.has(document) ? [document] : pendingScanRoots;
  for (const scope of roots) {
    if (scope === "activePane") continue;
    for (const node of scope.querySelectorAll<HTMLElement>(CANDIDATE_SCROLL_SELECTOR)) {
      pendingScrollers.add(node);
    }
  }
  pendingScanRoots.clear();
  syncBatch(pendingScrollers);
  pendingScrollers.clear();
}

export function createInfinityScrollEdgeEngine(enabled = true): () => void {
  if (!enabled || typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  observedContainers = new WeakSet<HTMLElement>();
  if (typeof ResizeObserver !== "undefined") {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const { target } of entries) {
        if (target instanceof HTMLElement) pendingResizes.add(target);
      }
      if (isMotionActive()) {
        scheduleInfinityScan();
        return;
      }
      const scrollers = new Set<HTMLElement>();
      collectResizes(pendingResizes, scrollers);
      pendingResizes.clear();
      if (pendingScanRoots.size) scheduleInfinityScan();
      syncBatch(scrollers);
    });
  }

  const onScrollCapture = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLElement) {
      syncInfinityScrollElement(target);
    }
  };

  const onResize = () => {
    requestInfinityScrollScan();
  };

  const onInteractionSettle = (event: Event) => {
    if (event.target instanceof Element &&
        event.target.closest("[data-app-bottom-shell], [data-retained-tab-pane]")) {
      scheduleInfinityScan("activePane");
      return;
    }
    requestInfinityScrollScan();
  };

  document.addEventListener("scroll", onScrollCapture, {
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", onResize, { passive: true });
  window.addEventListener("orientationchange", onResize, { passive: true });
  document.addEventListener("focusin", onInteractionSettle, { passive: true });
  document.addEventListener("pointerup", onInteractionSettle, { passive: true });

  requestInfinityScrollScan();

  return () => {
    document.removeEventListener("scroll", onScrollCapture, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("orientationchange", onResize);
    document.removeEventListener("focusin", onInteractionSettle);
    document.removeEventListener("pointerup", onInteractionSettle);
    if (activeScanRaf !== null) {
      window.cancelAnimationFrame(activeScanRaf);
      activeScanRaf = null;
    }
    cancelDeferredScan?.();
    cancelDeferredScan = null;
    pendingScanRoots.clear();
    pendingScrollers.clear();
    pendingResizes.clear();
    releaseDock();
    sharedResizeObserver?.disconnect();
    sharedResizeObserver = null;
  };
}
