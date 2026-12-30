import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";

const MIN_SCROLL_Y_FOR_SHOW = 10;
const JITTER_DELTA_PX = 0.2;
// Cumulative displacement (px) the gesture must travel in a single direction
// before the bottom chrome starts hiding/revealing. Per-frame deltas above the
// jitter floor but below this threshold (slow "micro-scroll" gestures on iOS)
// previously nudged progress 1:1 every frame, so the bar drifted down / collapsed
// prematurely while barely scrolling. We accumulate directional distance and only
// begin moving once it clears this commit threshold; direction reversals reset it.
const MIN_SCROLL_THRESHOLD_PX = 15;
const PROGRESS_EPSILON = 0.0005;
const SCROLL_TRAVEL_PX = 84;

const APP_SCROLL_ROOT_SELECTOR = '[data-app-scroll-root="true"]';

type Listener = () => void;

interface VisibilityState {
  progress: number;
  targetProgress: number;
  lastY: number;
  initialized: boolean;
  rafId: number | null;
  lastFrameTs: number | null;
  direction: -1 | 0 | 1;
  directionalDistance: number;
}

const listeners = new Set<Listener>();
let listenerRefCount = 0;
let scrollListenerAttached = false;
let activeScrollTarget: Window | HTMLElement | null = null;
let scrollRootObserver: MutationObserver | null = null;
let scrollRootRefreshFrame: number | null = null;
// A person's scroll moves the chrome; the app's own scrolling does not. Chat
// scrolls itself to the latest message after it paints, and that alone hid
// the tab bar and slid the composer down on every entry (Galaxy S24 Ultra,
// 2026-09-22). Momentum keeps a flick scrolling after the finger lifts, so an
// input counts for a while.
const USER_SCROLL_INPUT_WINDOW_MS = 2500;
// Scroll gestures only. A tap is not a scroll: counting touchstart and
// pointerdown let the tap on the Chat tab itself pass as "a person scrolled"
// for the page's own scroll-to-latest right after it.
const USER_SCROLL_INPUT_EVENTS = ["touchmove", "wheel", "keydown", "pointermove"] as const;
let lastUserScrollInputAt = Number.NEGATIVE_INFINITY;
let userInputListenersAttached = false;
let pointerPressLocked = false;
let activeTouchCount = 0;
const touchEndListeners = new Set<() => void>();

export function setKaiBottomChromePointerLock(locked: boolean): void {
  pointerPressLocked = locked;
}

/** True while one or more fingers are actively touching the glass (prevents mid-drag snap jitter on iOS). */
export function isBottomChromeTouchActive(): boolean {
  return activeTouchCount > 0;
}

export function getKaiBottomChromeProgress(): number {
  return state.progress;
}

export function subscribeBottomChromeTouchEnd(listener: () => void): () => void {
  touchEndListeners.add(listener);
  return () => {
    touchEndListeners.delete(listener);
  };
}

const handleGlobalTouchStart = (event: Event) => {
  const touchEvent = event as TouchEvent;
  activeTouchCount = Math.max(1, touchEvent.touches?.length ?? activeTouchCount + 1);
};

const handleGlobalTouchEnd = (event: Event) => {
  const touchEvent = event as TouchEvent;
  const remaining = touchEvent.touches?.length ?? 0;
  activeTouchCount = Math.max(0, remaining);
  if (activeTouchCount === 0) {
    touchEndListeners.forEach((listener) => listener());
  }
};

const SCROLL_NAVIGATION_KEYS = new Set([
  "PageDown",
  "PageUp",
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
  " ",
]);

function isEditableKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest('textarea, input, select, [contenteditable="true"], [contenteditable=""]'),
  );
}

const markUserScrollInput = (event: Event) => {
  // A pointer counts only while dragging (a desktop scrollbar, a trackpad).
  if (event.type === "pointermove" && (event as PointerEvent).buttons === 0) return;
  // Typing or pressing Enter inside the Chat composer is not a page scroll gesture;
  // counting it caused programmatic scroll-to-latest to hide the bottom nav bar.
  if (event.type === "keydown") {
    const keyEvent = event as KeyboardEvent;
    if (isEditableKeyTarget(event.target) || !SCROLL_NAVIGATION_KEYS.has(keyEvent.key)) return;
  }
  // An immediate drag can beat the queued navigation rebind.
  if (scrollRootRefreshFrame !== null) attachScrollListener();
  // A restored pane can still change its offset after the listener moves.
  // Read the baseline once, just before the first real drag can move it.
  if (!state.initialized && activeScrollTarget) onScroll(readActiveScrollY());
  lastUserScrollInputAt = performance.now();
};

/**
 * The scroll entry point for every consumer, the app scroll root's listener
 * and any surface with its own scroller (Chat's transcript). The chrome moves
 * only for a person's scroll; the app's own scrolling follows along silently.
 * Passing `maxScrollY` clamps iOS WKWebView elastic bottom rubber-band bounce.
 */
export function onContentScroll(y: number, maxScrollY?: number): void {
  const clampedY = clampScrollToBounds(y, maxScrollY);
  const fromPerson =
    performance.now() - lastUserScrollInputAt <= USER_SCROLL_INPUT_WINDOW_MS;
  // Reaching the top always brings the chrome back, whoever scrolled.
  if (!fromPerson && clampedY > MIN_SCROLL_Y_FOR_SHOW) {
    // Follow the position so the next real gesture measures from here.
    if (state.initialized) state.lastY = clampedY;
    return;
  }
  onScroll(clampedY, maxScrollY);
}

/** Rows above changed height: the next gesture measures from here, and nothing moves now. */
export function followKaiBottomChromeLayoutShift(y: number, maxScrollY?: number): void {
  if (state.initialized) state.lastY = clampScrollToBounds(y, maxScrollY);
}

const handleScroll = () => {
  const metrics = readActiveScrollMetrics();
  onContentScroll(metrics.y, metrics.maxScrollY);
};

function attachUserInputListeners() {
  if (userInputListenersAttached || typeof window === "undefined") return;
  for (const type of USER_SCROLL_INPUT_EVENTS) {
    window.addEventListener(type, markUserScrollInput, { capture: true, passive: true });
  }
  window.addEventListener("touchstart", handleGlobalTouchStart, { capture: true, passive: true });
  window.addEventListener("touchend", handleGlobalTouchEnd, { capture: true, passive: true });
  window.addEventListener("touchcancel", handleGlobalTouchEnd, { capture: true, passive: true });
  userInputListenersAttached = true;
}

function detachUserInputListeners() {
  if (!userInputListenersAttached || typeof window === "undefined") return;
  for (const type of USER_SCROLL_INPUT_EVENTS) {
    window.removeEventListener(type, markUserScrollInput, { capture: true });
  }
  window.removeEventListener("touchstart", handleGlobalTouchStart, { capture: true });
  window.removeEventListener("touchend", handleGlobalTouchEnd, { capture: true });
  window.removeEventListener("touchcancel", handleGlobalTouchEnd, { capture: true });
  activeTouchCount = 0;
  userInputListenersAttached = false;
}

const state: VisibilityState = {
  progress: 0,
  targetProgress: 0,
  lastY: 0,
  initialized: false,
  rafId: null,
  lastFrameTs: null,
  direction: 0,
  directionalDistance: 0,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function emit() {
  listeners.forEach((listener) => listener());
}

function cancelAnimation() {
  if (typeof window === "undefined" || state.rafId === null) return;
  cancelAnimationFrame(state.rafId);
  state.rafId = null;
  state.lastFrameTs = null;
}

function setTargetProgress(nextTarget: number) {
  const clampedTarget = clamp01(nextTarget);
  if (
    Math.abs(clampedTarget - state.targetProgress) <= PROGRESS_EPSILON &&
    Math.abs(clampedTarget - state.progress) <= PROGRESS_EPSILON
  ) {
    return;
  }
  cancelAnimation();
  state.targetProgress = clampedTarget;
  state.progress = clampedTarget;
  emit();
}

const MIN_SCROLLABLE_RANGE_PX = 48;

function clampScrollToBounds(y: number, maxScrollY?: number): number {
  const nonNegative = Math.max(0, Number.isFinite(y) ? y : 0);
  if (typeof maxScrollY === "number" && Number.isFinite(maxScrollY) && maxScrollY >= 0) {
    return Math.min(nonNegative, maxScrollY);
  }
  return nonNegative;
}

function readWindowMetrics(): { y: number; maxScrollY?: number } {
  if (typeof window === "undefined") return { y: 0 };
  const docEl = document.documentElement;
  const hasBounds = docEl && docEl.scrollHeight > 0 && window.innerHeight > 0;
  const maxScrollY = hasBounds ? Math.max(0, docEl.scrollHeight - window.innerHeight) : undefined;
  return {
    y: clampScrollToBounds(window.scrollY || window.pageYOffset || 0, maxScrollY),
    maxScrollY,
  };
}

function readElementMetrics(target: HTMLElement): { y: number; maxScrollY?: number } {
  const hasBounds = target.scrollHeight > 0 && target.clientHeight > 0;
  const maxScrollY = hasBounds ? Math.max(0, target.scrollHeight - target.clientHeight) : undefined;
  return {
    y: clampScrollToBounds(target.scrollTop || 0, maxScrollY),
    maxScrollY,
  };
}

function readActiveScrollMetrics(): { y: number; maxScrollY?: number } {
  if (!activeScrollTarget || isWindowTarget(activeScrollTarget)) {
    return readWindowMetrics();
  }
  return readElementMetrics(activeScrollTarget);
}

function readActiveScrollY(): number {
  return readActiveScrollMetrics().y;
}

function isWindowTarget(target: Window | HTMLElement | null): target is Window {
  return (
    typeof window !== "undefined" &&
    target !== null &&
    "scrollY" in target &&
    "pageYOffset" in target
  );
}

function resolveScrollTarget(): Window | HTMLElement | null {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  const appScrollRoot = document.querySelector<HTMLElement>(
    APP_SCROLL_ROOT_SELECTOR,
  );
  if (appScrollRoot) {
    return appScrollRoot;
  }
  return window;
}

export function onScroll(y: number, maxScrollY?: number): void {
  // Short non-scrollable views bounce elastically on iOS WKWebView; keep chrome pinned.
  if (
    typeof maxScrollY === "number" &&
    Number.isFinite(maxScrollY) &&
    maxScrollY >= 0 &&
    maxScrollY < MIN_SCROLLABLE_RANGE_PX
  ) {
    state.initialized = true;
    state.lastY = 0;
    state.direction = 0;
    state.directionalDistance = 0;
    setTargetProgress(0);
    return;
  }

  const nextY = clampScrollToBounds(y, maxScrollY);

  if (!state.initialized) {
    state.initialized = true;
    state.lastY = nextY;
    state.progress = 0;
    state.targetProgress = 0;
    return;
  }

  if (pointerPressLocked) {
    state.lastY = nextY;
    state.directionalDistance = 0;
    return;
  }

  const delta = nextY - state.lastY;

  // Preserve sub-pixel 120Hz deltas instead of discarding them by advancing lastY early.
  if (Math.abs(delta) < JITTER_DELTA_PX) {
    return;
  }
  state.lastY = nextY;

  if (nextY <= MIN_SCROLL_Y_FOR_SHOW) {
    state.direction = -1;
    state.directionalDistance = 0;
    setTargetProgress(0);
    return;
  }

  const direction = delta > 0 ? 1 : -1;
  // A direction reversal restarts the commit budget so the bar responds
  // promptly when the user changes scroll direction, but a fresh slow drag in
  // one direction must still travel MIN_SCROLL_THRESHOLD_PX before anything moves.
  if (direction !== state.direction) {
    state.direction = direction;
    state.directionalDistance = 0;
  }
  state.directionalDistance += Math.abs(delta);

  // Velocity/displacement gate: hold the bar pinned until the gesture has
  // committed enough distance in this direction. Without this, slow
  // micro-scrolls (each frame just over the jitter floor) nudged progress 1:1
  // every frame and the bar drifted/collapsed prematurely.
  if (state.directionalDistance < MIN_SCROLL_THRESHOLD_PX) {
    return;
  }

  // Once committed, follow the thumb directly. This avoids an iOS-only lag
  // window where the gesture has ended but the fixed controls are still
  // animating under a tap.
  setTargetProgress(state.progress + delta / SCROLL_TRAVEL_PX);
}

function attachScrollListener() {
  const target = resolveScrollTarget();
  if (!target) return;

  // The app's Suspense fallback and resolved shell each own a scroll root. A
  // route settlement can replace that node without remounting this singleton;
  // keep the listener attached to the live root instead of a detached
  // fallback element.
  if (scrollListenerAttached && activeScrollTarget === target) return;

  if (scrollListenerAttached && activeScrollTarget) {
    activeScrollTarget.removeEventListener("scroll", handleScroll);
  }

  activeScrollTarget = target;
  target.addEventListener("scroll", handleScroll, { passive: true });
  scrollListenerAttached = true;
  attachUserInputListeners();
  // Follow the live root's parent so the next replacement is still seen.
  if (scrollRootObserver) observeScrollRoot();

  resetKaiBottomChromeVisibility();
}

function scheduleScrollTargetRefresh() {
  if (
    typeof window === "undefined" ||
    scrollRootRefreshFrame !== null ||
    listenerRefCount === 0
  ) {
    return;
  }

  scrollRootRefreshFrame = window.requestAnimationFrame(() => {
    scrollRootRefreshFrame = null;
    attachScrollListener();
  });
}

let observedScrollParent: Node | null = null;

/**
 * Watches for the scroll root being replaced. That only ever happens under
 * the scroll root's own parent (the route Suspense swaps its fallback and
 * resolved trees there), so the observer watches that parent, children
 * only. A body-wide subtree observer used to wake on every DOM mutation in
 * the app (each streamed chat token, each map marker move) to run a
 * querySelector; it widens to the body only while no scroll root exists.
 */
function observeScrollRoot() {
  if (
    typeof MutationObserver === "undefined" ||
    typeof document === "undefined" ||
    !document.body
  ) {
    return;
  }
  const target = resolveScrollTarget();
  const rootElement = target instanceof HTMLElement ? target : null;
  const parent: Node = rootElement?.parentElement ?? document.body;
  if (scrollRootObserver && observedScrollParent === parent) return;
  scrollRootObserver?.disconnect();
  scrollRootObserver = new MutationObserver(scheduleScrollTargetRefresh);
  scrollRootObserver.observe(parent, {
    childList: true,
    subtree: !rootElement,
  });
  observedScrollParent = parent;
}

function stopObservingScrollRoot() {
  scrollRootObserver?.disconnect();
  scrollRootObserver = null;
  observedScrollParent = null;
  if (scrollRootRefreshFrame !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(scrollRootRefreshFrame);
  }
  scrollRootRefreshFrame = null;
}

function detachScrollListener() {
  if (!scrollListenerAttached || !activeScrollTarget) return;

  activeScrollTarget.removeEventListener("scroll", handleScroll);
  scrollListenerAttached = false;
  activeScrollTarget = null;
  stopObservingScrollRoot();
  detachUserInputListeners();
}

function resetScrollTracking(): void {
  pointerPressLocked = false;
  // onScroll seeds lastY on the first sample from the destination.
  state.initialized = false;
  state.lastY = 0;
  state.direction = 0;
  state.directionalDistance = 0;
  // A new scroll root is a new page: the tap that opened it is not a scroll
  // on it, so the page's own first scroll cannot hide the chrome.
  lastUserScrollInputAt = Number.NEGATIVE_INFINITY;
}

export function resetKaiBottomChromeVisibility(): void {
  cancelAnimation();
  resetScrollTracking();
  state.progress = 0;
  state.targetProgress = 0;
  emit();
}

/**
 * A tab change, or Profile closing back onto a tab, starts a new screen: the
 * tab bar is shown, whatever the previous screen's scroll left it at.
 *
 * The retained tab deck moves the scroll-root marker between panes that all
 * stay mounted, so no node is replaced and the root observer never fires. The
 * listener stayed on the pane the person left; the next tab's scroll then
 * drove nothing and the chrome held its old hidden state. Reveal a hidden
 * bar immediately, but defer root discovery when the bar is already shown.
 */
export function revealKaiBottomChromeForNavigation(): void {
  if (state.progress === 0 && state.targetProgress === 0) {
    resetScrollTracking();
    scheduleScrollTargetRefresh();
    return;
  }
  if (scrollListenerAttached && resolveScrollTarget() !== activeScrollTarget) {
    // Rebinding reveals the bar. The next input seeds the new root.
    attachScrollListener();
    return;
  }
  resetKaiBottomChromeVisibility();
}

/**
 * Reveals the tab bar before the browser paints the destination of a
 * navigation (`navigationKey`) and when an overlay over the current tab closes.
 * A layout effect, so the first frame a person sees already has the bar.
 */
export function useRevealBottomChromeOnNavigation(
  navigationKey: string,
  overlayOpen: boolean,
): void {
  useLayoutEffect(() => {
    if (overlayOpen) return;
    revealKaiBottomChromeForNavigation();
  }, [navigationKey, overlayOpen]);
}

/** Reveal the shell after a control activates or a voice action requires it. */
export function snapKaiBottomChromeVisible(): void {
  cancelAnimation();
  state.progress = 0;
  state.targetProgress = 0;
  state.lastY = readActiveScrollY();
  state.direction = 0;
  state.directionalDistance = 0;
  emit();
}

/**
 * Re-seed the singleton from the ACTUAL current scroll position of the active
 * target and snap to the matching visible state.
 *
 * The singleton is module-level and shared across consumers. When a transient
 * consumer (e.g. the AgentBar, which unmounts while the agent window is open)
 * remounts, it reads the frozen `state.progress` snapshot via
 * useSyncExternalStore. If progress was left at 1 (hidden) from an earlier
 * scroll-down and no scroll event fired on the active target in the meantime
 * (because scrolling happened inside the agent window's own containers), the
 * bar would render stuck off its mean position until the user scrolled the real
 * root up again. Re-syncing on enable makes the chrome reflect reality at mount
 * time instead of a stale value.
 */
export function syncKaiBottomChromeVisibilityToScroll(): void {
  const nextY = readActiveScrollY();
  state.lastY = nextY;
  state.initialized = true;
  // At/near the top the chrome is always shown (mean position). Otherwise leave
  // the existing target untouched so a genuinely hidden state is preserved when
  // the user really is scrolled down.
  if (nextY <= MIN_SCROLL_Y_FOR_SHOW) {
    setTargetProgress(0);
  }
}

function subscribe(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): number {
  return state.progress;
}

/** Presentation subscribers reuse the same gesture owner without introducing
 * per-frame React renders or attaching another scroll listener. */
export function subscribeKaiBottomChromeProgress(listener: (progress: number) => void): () => void {
  listener(state.progress);
  return subscribe(() => listener(state.progress));
}

export function bottomChromeScrollTravel(navigationHeight: number): number {
  return Number.isFinite(navigationHeight) && navigationHeight >= 0 ? Math.ceil(navigationHeight) + 6 : 0;
}

export function useKaiBottomChromeVisibility(enabled: boolean): {
  hidden: boolean;
  progress: number;
  onScroll: (y: number) => void;
} {
  const progress = useSyncExternalStore(subscribe, getSnapshot, () => 0);
  const hidden = progress >= 0.98;

  useEffect(() => {
    if (!enabled) {
      resetKaiBottomChromeVisibility();
      return;
    }

    listenerRefCount += 1;
    attachScrollListener();
    observeScrollRoot();
    syncKaiBottomChromeVisibilityToScroll();

    return () => {
      listenerRefCount = Math.max(0, listenerRefCount - 1);
      if (listenerRefCount === 0) {
        resetKaiBottomChromeVisibility();
        detachScrollListener();
      }
    };
  }, [enabled]);

  return {
    hidden: enabled ? hidden : false,
    progress: enabled ? progress : 0,
    onScroll,
  };
}

const BOTTOM_CHROME_PROGRESS_VAR = "--bottom-chrome-progress";

/**
 * Drives the bottom-chrome hide animation by writing the continuous scroll
 * progress to a CSS variable on the document root, WITHOUT returning the value
 * into React render output.
 *
 * The earlier `useKaiBottomChromeVisibility` hook returns `progress` (a value
 * that changes on every scroll frame) via useSyncExternalStore. When that hook
 * is consumed in the root app shell, every scroll frame re-renders the entire
 * provider subtree, which made pages like /consents appear to "reload" on
 * scroll. This hook isolates the per-frame update to a CSS variable mutation so
 * the React tree is never re-rendered by scrolling; consumers read
 * `var(--bottom-chrome-progress)` from the cascade instead.
 */
export function useKaiBottomChromeProgressCssVar(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") {
      resetKaiBottomChromeVisibility();
      if (typeof document !== "undefined") {
        document.documentElement.style.setProperty(
          BOTTOM_CHROME_PROGRESS_VAR,
          "0",
        );
      }
      return;
    }

    // Per-frame writes go to the elements that read the progress (the bottom
    // shell, its mask, the chat composer form), never to <html>: a root
    // custom-property write recomputes style for the whole document on every
    // scroll frame. <html> receives the settled value once the scroll has
    // been quiet for a beat, for anything unregistered.
    const root = document.documentElement;
    const ROOT_SETTLE_MS = 160;
    // The chat composer mounts after this shell (behind the vault gate and a
    // Suspense boundary), so a set collected once at mount never held it: it
    // read only the settled root value, 160 ms after each scroll went quiet,
    // and rode a beat behind the navigation (measured as the full travel of
    // divergence on the phone). While no composer is held, look for one at
    // most every COMPOSER_LOOKUP_MS on a write; a hit recollects the set.
    const COMPOSER_SELECTOR = '[data-agent-chat-composer-form="root"]';
    const COMPOSER_LOOKUP_MS = 250;
    // Wait until fingers leave the glass and momentum pauses before snapping so
    // slow iOS touch scrolling never fights a mid-drag CSS settle transition.
    const SETTLE_IDLE_MS = 220;
    const SETTLE_TRANSITION_MS = 220;
    let consumers: HTMLElement[] = [];
    let composer: HTMLElement | null = null;
    let composerLookedUpAt = Number.NEGATIVE_INFINITY;
    let rootWriteTimer = 0;
    let settleTimer = 0;
    let settleClearTimer = 0;
    let pendingWriteRaf = 0;
    let lastWritten = "";
    let lastHiddenAttr: boolean | null = null;
    const collectConsumers = () => {
      consumers = Array.from(
        document.querySelectorAll<HTMLElement>(
          `[data-bottom-chrome-progress-consumer], .ambient-chrome-mask--bottom, ${COMPOSER_SELECTOR}`,
        ),
      );
      composer = consumers.find((element) => element.matches(COMPOSER_SELECTOR)) ?? null;
    };
    const composerJoined = () => {
      if (composer?.isConnected) return false;
      const now = performance.now();
      if (now - composerLookedUpAt < COMPOSER_LOOKUP_MS) return false;
      composerLookedUpAt = now;
      return document.querySelector(COMPOSER_SELECTOR) !== null;
    };
    const setSettlingAttr = (settling: boolean) => {
      for (const element of consumers) {
        if (!element.isConnected) continue;
        if (settling) {
          if (element.getAttribute("data-bottom-chrome-settling") !== "true") {
            element.setAttribute("data-bottom-chrome-settling", "true");
          }
        } else if (element.hasAttribute("data-bottom-chrome-settling")) {
          element.removeAttribute("data-bottom-chrome-settling");
        }
      }
    };
    const flushVar = (settling = false) => {
      pendingWriteRaf = 0;
      const raw = getSnapshot();
      const next = raw <= 0.0005 ? "0" : raw >= 0.9995 ? "1" : raw.toFixed(4);
      const isHidden = raw >= 0.98;
      const consumersStale =
        consumers.length === 0 ||
        consumers.some((element) => !element.isConnected) ||
        composerJoined();
      if (next === lastWritten && isHidden === lastHiddenAttr && !consumersStale && !settling) return;
      lastWritten = next;
      lastHiddenAttr = isHidden;
      if (consumersStale) {
        collectConsumers();
      }
      setSettlingAttr(settling);
      for (const element of consumers) {
        element.style.setProperty(BOTTOM_CHROME_PROGRESS_VAR, next);
        if (isHidden) {
          if (element.getAttribute("data-bottom-chrome-hidden") !== "true") {
            element.setAttribute("data-bottom-chrome-hidden", "true");
          }
        } else if (element.hasAttribute("data-bottom-chrome-hidden")) {
          element.removeAttribute("data-bottom-chrome-hidden");
        }
      }
      window.clearTimeout(settleClearTimer);
      if (settling) {
        settleClearTimer = window.setTimeout(() => {
          settleClearTimer = 0;
          setSettlingAttr(false);
        }, SETTLE_TRANSITION_MS);
      }
      window.clearTimeout(settleTimer);
      if (!settling && !pointerPressLocked && activeTouchCount === 0 && raw > 0.02 && raw < 0.98) {
        settleTimer = window.setTimeout(() => {
          settleTimer = 0;
          if (pointerPressLocked || activeTouchCount > 0) return;
          const current = getSnapshot();
          if (current <= 0.02 || current >= 0.98) return;
          const snapTo = state.direction > 0 ? (current >= 0.25 ? 1 : 0) : (current <= 0.75 ? 0 : 1);
          state.targetProgress = snapTo;
          state.progress = snapTo;
          flushVar(true);
        }, SETTLE_IDLE_MS);
      }
      window.clearTimeout(rootWriteTimer);
      if (!consumers.some((element) => element.isConnected)) {
        rootWriteTimer = window.setTimeout(() => {
          rootWriteTimer = 0;
          if (!consumers.some((element) => element.isConnected)) {
            root.style.setProperty(BOTTOM_CHROME_PROGRESS_VAR, lastWritten);
          }
        }, ROOT_SETTLE_MS);
      }
    };
    let dirtyDuringFrame = false;
    const writeVar = () => {
      if (pendingWriteRaf !== 0) {
        dirtyDuringFrame = true;
        return;
      }
      flushVar(false);
      dirtyDuringFrame = false;
      pendingWriteRaf = window.requestAnimationFrame(() => {
        pendingWriteRaf = 0;
        if (dirtyDuringFrame) {
          dirtyDuringFrame = false;
          flushVar(false);
        }
      });
    };

    listenerRefCount += 1;
    attachScrollListener();
    observeScrollRoot();
    syncKaiBottomChromeVisibilityToScroll();
    flushVar(false);
    const unsubscribe = subscribe(writeVar);
    const unsubscribeTouchEnd = subscribeBottomChromeTouchEnd(() => {
      const current = getSnapshot();
      if (pointerPressLocked || current <= 0.02 || current >= 0.98) return;
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = 0;
        if (pointerPressLocked || activeTouchCount > 0) return;
        const latest = getSnapshot();
        if (latest <= 0.02 || latest >= 0.98) return;
        const snapTo = state.direction > 0 ? (latest >= 0.25 ? 1 : 0) : (latest <= 0.75 ? 0 : 1);
        state.targetProgress = snapTo;
        state.progress = snapTo;
        flushVar(true);
      }, SETTLE_IDLE_MS);
    });

    return () => {
      unsubscribe();
      unsubscribeTouchEnd();
      if (pendingWriteRaf !== 0) {
        window.cancelAnimationFrame(pendingWriteRaf);
        pendingWriteRaf = 0;
      }
      window.clearTimeout(rootWriteTimer);
      window.clearTimeout(settleTimer);
      window.clearTimeout(settleClearTimer);
      listenerRefCount = Math.max(0, listenerRefCount - 1);
      if (listenerRefCount === 0) {
        resetKaiBottomChromeVisibility();
        detachScrollListener();
      }
      for (const element of consumers) {
        if (element.isConnected) {
          element.style.setProperty(BOTTOM_CHROME_PROGRESS_VAR, "0");
          element.removeAttribute("data-bottom-chrome-hidden");
          element.removeAttribute("data-bottom-chrome-settling");
        }
      }
      root.style.setProperty(BOTTOM_CHROME_PROGRESS_VAR, "0");
    };
  }, [enabled]);
}
