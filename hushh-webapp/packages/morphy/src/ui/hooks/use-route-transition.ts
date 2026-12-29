"use client";

import { beginMotion } from "../../physics/motion-activity";
import { useEffect, useLayoutEffect, useRef } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  prefetchInternalRoute,
  requestInternalAppNavigation,
} from "@/lib/utils/browser-navigation";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import { siblingRouteIndex } from "@/lib/navigation/sibling-route-order";
import {
  appInteractionCoordinator,
  type InteractionIntentSource,
  type NavigationTransitionMode,
} from "@/lib/interaction/interaction-intent-coordinator";

/**
 * App-wide route transition driver (Unified 4-Class Native Architecture).
 *
 * Owns full-route motion and instant contextual selections across Web, iOS
 * WKWebView, and Android WebView:
 *
 *   Class 1 — `tab-swap`: Peer bottom tabs (`One` <-> `Dashboard` <-> `Connect`
 *     <-> `Feed`) and side-by-side apps (`Mail` <-> `Calendar`) swap on Frame 0 with an ultra-crisp 140ms directional
 *     compositor glide (`10px -> 0`, `opacity: 0.94 -> 1`) on
 *     `--morphy-spring-route-pop`. Link clicks targeting a retained primary tab
 *     route through `requestInternalAppNavigation` so `<Link>` and `Navbar`
 *     share the exact same Frame-0 fast path.
 *   Class 2 — `stack-push` / `stack-pop`: Drill-in routes slide right-to-left
 *     on `--morphy-spring-route-push`; ALL back triggers (TopAppBar Back arrow,
 *     Breadcrumbs, iOS edge-back, Android hardware back, `popstate`) play the
 *     exact inverse `pop` on `--morphy-spring-route-pop`.
 *   Class 3 — `contextual-glide`: Query and sub-tab updates commit in place at
 *     0ms with zero outer route transition.
 *   Class 4 — `modal-present` / `modal-dismiss`: Fullscreen setup, auth, and
 *     immersive map routes rise/settle vertically on
 *     `--morphy-spring-route-modal`.
 *
 * Every navigation commits synchronously on Frame 0 (`0ms`, zero
 * `setTimeout(..., 0)` macrotask lag, zero `opacity: 0` pending blanking, and
 * zero OLD->OLD synchronous `startViewTransition` ghost captures). The spring
 * enter begins synchronously inside `useLayoutEffect([pathname])` on the exact
 * frame React commits the incoming screen.
 */

/**
 * The enter animation each direction plays in app/globals.css and the token
 * that times it. The animation's own end clears `entering`; the token only
 * sizes the fallback, so retuning a spring never needs a second edit here.
 */
export const ROUTE_ENTER_MOTION = {
  "tab-forward": { animation: "app-route-tab-forward-in", duration: "--motion-route-tab-duration" },
  "tab-back": { animation: "app-route-tab-back-in", duration: "--motion-route-tab-duration" },
  push: { animation: "app-route-push-in", duration: "--motion-route-push-duration" },
  pop: { animation: "app-route-pop-in", duration: "--motion-route-pop-duration" },
  "modal-present": { animation: "app-route-modal-present-in", duration: "--motion-route-modal-duration" },
  "modal-dismiss": { animation: "app-route-modal-dismiss-in", duration: "--motion-route-pop-duration" },
  crossfade: { animation: "app-route-enter", duration: "--motion-route-enter-duration" },
} as const satisfies Record<
  RouteTransitionDirection,
  { animation: string; duration: string }
>;

/** Used only when the token cannot be read, longer than any route spring. */
const UNREADABLE_ENTER_MS = 400;
/** Lets a late frame finish before the fallback would cut the animation. */
const ENTER_FALLBACK_SLACK_MS = 60;
const enterDurations = new Map<string, number>();

const MAX_PENDING_MS = 9_000;
const CONTEXTUAL_SETTLE_TIMEOUT_MS = 2_500;
const prefetchedInternalHrefs = new Set<string>();

type RouteTransitionState = "idle" | "pending" | "entering";

export type RouteTransitionClass =
  | "tab-swap"
  | "stack-push"
  | "stack-pop"
  | "contextual-glide"
  | "modal-present"
  | "modal-dismiss";

export type RouteTransitionDirection =
  | "tab-forward"
  | "tab-back"
  | "push"
  | "pop"
  | "modal-present"
  | "modal-dismiss"
  | "crossfade";

export type RouteTransitionPlan = {
  routeClass: RouteTransitionClass;
  direction: RouteTransitionDirection;
};

/**
 * Canonical peer bottom-tab order (`One`, `Dashboard`, `Connect`, `Feed`).
 * Both `/one/connect` (canonical `ROUTES.CONNECT`) and legacy `/connect` map to
 * slot index 2 so Connect is always classified as a peer tab.
 */
export const PEER_TAB_ORDER = [
  "/",
  "/one",
  "/one/connect",
  "/one/feed",
] as const;

const PEER_TAB_INDICES: Readonly<Record<string, number>> = {
  "/": 0,
  "/one": 1,
  "/one/connect": 2,
  "/connect": 2,
  "/one/feed": 3,
};

// Module-scoped timers so the transition envelope is shared by BOTH the click
// interceptor and programmatic navigations (router.push from buttons, the
// bottom nav, internal-navigation events).
let clearTimer: number | null = null;
let stopEnterListener: (() => void) | null = null;
let maxPendingTimer: number | null = null;
let contextualSettleTimer: number | null = null;
let activeRouteIntentId: string | null = null;
let retainedSwapIntentId: string | null = null;
let lastCommittedRouteKey: string | null = null;

// True while an explicitly coordinated navigation is committing. The History
// observer recognises the router's resulting write and passes it through
// without starting a second visual envelope.
let transitionInFlight = false;

function peerTabIndex(pathname: string): number {
  const clean = routePathname(pathname);
  return PEER_TAB_INDICES[clean] ?? -1;
}

export function isPeerTabPathname(pathname: string): boolean {
  return peerTabIndex(pathname) !== -1;
}

export function isModalRoutePathname(pathname: string): boolean {
  const clean = routePathname(pathname);
  return (
    clean === "/login" ||
    clean === "/register-phone" ||
    clean === "/one/setup" ||
    clean.startsWith("/one/setup/") ||
    clean === "/one/location/map"
  );
}

function pathDepth(pathname: string): number {
  const clean = routePathname(pathname);
  if (clean === "/") return 0;
  return clean.split("/").filter(Boolean).length;
}

function isExplicitBackSource(
  source: InteractionIntentSource | "popstate",
): boolean {
  return source === "back" || source === "native_back" || source === "popstate";
}

/**
 * Resolve the 4-class native transition grammar between two app pathnames:
 * - Class 1 (`tab-swap`): Peer bottom tabs (`One` <-> `Dashboard` <-> `Connect`
 *   <-> `Feed`) glide laterally (`tab-forward` / `tab-back`).
 * - Class 2 (`stack-push` / `stack-pop`): Drill-downs push right-to-left; ALL
 *   back sources (`back`, `native_back`, `popstate`) or returns to a shallower
 *   screen play the exact inverse `pop`, even on equal-depth or deeper-origin
 *   returns.
 *   Side-by-side apps at the same depth glide in app switcher order.
 * - Class 3 (`contextual-glide`): Same-pathname query/sub-tab updates commit in
 *   place at 0ms. Same-depth pages inside one app only soften in.
 * - Class 4 (`modal-present` / `modal-dismiss`): Fullscreen setup/auth/map
 *   routes rise vertically on entry and dismiss cleanly on exit.
 */
export function resolveRouteTransitionPlan(
  fromPathname: string,
  toPathname: string,
  source: InteractionIntentSource | "popstate" = "programmatic",
  transitionMode: NavigationTransitionMode = "full",
): RouteTransitionPlan {
  const from = routePathname(fromPathname);
  const to = routePathname(toPathname);
  if (from === to) {
    return { routeClass: "contextual-glide", direction: "crossfade" };
  }

  const explicitBack = isExplicitBackSource(source);
  const fromTab = peerTabIndex(from);
  const toTab = peerTabIndex(to);
  const fromModal = isModalRoutePathname(from);
  const toModal = isModalRoutePathname(to);

  if (fromTab !== -1 && toTab !== -1) {
    if (explicitBack) {
      return { routeClass: "stack-pop", direction: "pop" };
    }
    return {
      routeClass: "tab-swap",
      direction: toTab > fromTab ? "tab-forward" : "tab-back",
    };
  }

  if (!fromModal && toModal) {
    return explicitBack
      ? { routeClass: "stack-pop", direction: "pop" }
      : { routeClass: "modal-present", direction: "modal-present" };
  }
  if (fromModal && !toModal) {
    return { routeClass: "modal-dismiss", direction: "modal-dismiss" };
  }

  if (transitionMode === "contextual") {
    return { routeClass: "contextual-glide", direction: "crossfade" };
  }

  if (explicitBack) {
    return { routeClass: "stack-pop", direction: "pop" };
  }

  if (toTab !== -1 && fromTab === -1) {
    return { routeClass: "stack-pop", direction: "pop" };
  }

  if (fromTab !== -1 && toTab === -1) {
    return { routeClass: "stack-push", direction: "push" };
  }

  const fromDepth = pathDepth(from);
  const toDepth = pathDepth(to);
  if (toDepth > fromDepth) {
    return { routeClass: "stack-push", direction: "push" };
  }
  if (toDepth < fromDepth) {
    return { routeClass: "stack-pop", direction: "pop" };
  }
  // Same depth is a move sideways, never a drill-in: a different app glides in
  // from its side of the app switcher, anything else changes in place.
  const fromApp = siblingRouteIndex(from);
  const toApp = siblingRouteIndex(to);
  if (fromApp !== -1 && toApp !== -1 && fromApp !== toApp) {
    return {
      routeClass: "tab-swap",
      direction: toApp > fromApp ? "tab-forward" : "tab-back",
    };
  }
  return { routeClass: "contextual-glide", direction: "crossfade" };
}

export function resolveRouteTransitionDirection(
  fromPathname: string,
  toPathname: string,
  source: InteractionIntentSource | "popstate" = "programmatic",
): RouteTransitionDirection {
  return resolveRouteTransitionPlan(fromPathname, toPathname, source, "full")
    .direction;
}

function resolveTargetPathname(href: string): string {
  if (typeof window === "undefined") return routePathname(href);
  try {
    return routePathname(new URL(href, window.location.href).pathname);
  } catch {
    return routePathname(href);
  }
}

function setRouteMotion(plan: RouteTransitionPlan) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.routeDirection = plan.direction;
  root.dataset.routeClass = plan.routeClass;
}

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function resolveTargetRouteKey(href: string): string {
  if (typeof window === "undefined") {
    const [rawPath = "/", rawSearch = ""] = href.split("?");
    const normalizedPath = routePathname(rawPath);
    return rawSearch ? `${normalizedPath}?${rawSearch}` : normalizedPath;
  }
  try {
    const url = new URL(href, window.location.href);
    const normalizedPath = routePathname(url.pathname);
    const normalizedSearch = url.searchParams.toString();
    return normalizedSearch ? `${normalizedPath}?${normalizedSearch}` : normalizedPath;
  } catch {
    return routePathname(href);
  }
}

function clearRouteTimers() {
  if (clearTimer) window.clearTimeout(clearTimer);
  if (maxPendingTimer) window.clearTimeout(maxPendingTimer);
  if (contextualSettleTimer) window.clearTimeout(contextualSettleTimer);
  clearTimer = null;
  maxPendingTimer = null;
  contextualSettleTimer = null;
  stopEnterListener?.();
}

/** The authored duration in ms, read once per token. */
function enterDurationMs(token: string): number {
  const known = enterDurations.get(token);
  if (known !== undefined) return known;
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(token)
    .trim();
  const ms = Number.parseFloat(value) * (value.endsWith("ms") ? 1 : 1000);
  if (!Number.isFinite(ms) || ms <= 0) return UNREADABLE_ENTER_MS;
  enterDurations.set(token, ms);
  return ms;
}

function playEnter(direction?: RouteTransitionDirection) {
  if (maxPendingTimer) window.clearTimeout(maxPendingTimer);
  if (clearTimer) window.clearTimeout(clearTimer);
  maxPendingTimer = null;
  stopEnterListener?.();
  const resolvedDirection =
    direction ??
    (document.documentElement.dataset.routeDirection as
      | RouteTransitionDirection
      | undefined) ??
    "crossfade";
  const motion = ROUTE_ENTER_MOTION[resolvedDirection];
  const finish = () => {
    if (clearTimer) window.clearTimeout(clearTimer);
    clearTimer = null;
    stopEnterListener?.();
    setRouteState("idle");
  };
  const onAnimationEnd = (event: AnimationEvent) => {
    // A retained tab glides with the same keyframes on its own clock.
    if (
      event.animationName === motion.animation &&
      event.target instanceof Element &&
      event.target.matches(
        '[data-app-shell-content="true"]:not([data-retained-tab-glide])',
      )
    ) {
      finish();
    }
  };
  document.addEventListener("animationend", onAnimationEnd, true);
  stopEnterListener = () => {
    document.removeEventListener("animationend", onAnimationEnd, true);
    stopEnterListener = null;
  };
  const fallbackMs = enterDurationMs(motion.duration) + ENTER_FALLBACK_SLACK_MS;
  setRouteState("entering");
  clearTimer = window.setTimeout(finish, fallbackMs);
}

/**
 * Commit a route navigation synchronously on Frame 0 (`0ms`) and arm the
 * commit-synced compositor spring enter for `useLayoutEffect([pathname])`.
 *
 * Outgoing pixels are never blanked to `opacity: 0`, and no synchronous
 * `startViewTransition` OLD->OLD ghost capture is ever invoked.
 */
export function beginRouteTransition(
  targetHref: string,
  navigate: (markRetainedSwap: () => () => void) => void,
  source: InteractionIntentSource = "programmatic",
  transitionMode: NavigationTransitionMode = "full",
  feedback?: "selection" | "light",
): void {
  if (typeof window === "undefined") {
    navigate(() => () => {});
    return;
  }
  appInteractionCoordinator.requestNavigation({
    target: targetHref,
    source,
    transitionMode,
    start: (intent) => {
      // Only the provider knows whether it actually admitted a deferred
      // History write. Keep ownership until the route key commits, or until
      // the provider cancels that frame (popstate, deck disabled, unmount).
      const markRetainedSwap = () => {
        if (transitionMode === "contextual") retainedSwapIntentId = intent.id;
        return () => {
          if (appInteractionCoordinator.isCurrentNavigation(intent.id)) {
            appInteractionCoordinator.cancelNavigation(intent.id, "retained_history_cancelled");
          }
        };
      };
      const commit = () => {
        if (
          feedback &&
          (source === "tap" ||
            source === "back" ||
            source === "native_back" ||
            source === "search") &&
          new URL(targetHref, window.location.href).href !== window.location.href
        ) {
          appHaptic(feedback, intent.id);
        }
        navigate(markRetainedSwap);
      };
      activeRouteIntentId = intent.id;
      clearRouteTimers();
      setRouteState("idle");

      // A contextual selection, reduced-motion session, or same-pathname target
      // commits instantaneously in place with zero outer route transition.
      if (
        transitionMode === "contextual" ||
        reducedMotion() ||
        isCurrentPathname(targetHref)
      ) {
        if (isCurrentPathname(targetHref)) {
          setRouteMotion({
            routeClass: "contextual-glide",
            direction: "crossfade",
          });
        }
        appInteractionCoordinator.markNavigationCommitting(intent.id);
        transitionInFlight = true;
        try {
          commit();
        } finally {
          Promise.resolve().then(() => {
            transitionInFlight = false;
          });
        }
        if (appInteractionCoordinator.isCurrentNavigation(intent.id)) {
          const targetRouteKey = resolveTargetRouteKey(targetHref);
          if (
            lastCommittedRouteKey !== null &&
            targetRouteKey === lastCommittedRouteKey
          ) {
            appInteractionCoordinator.settleNavigation(
              intent.id,
              "contextual_already_committed",
            );
            activeRouteIntentId = null;
          } else if (retainedSwapIntentId !== intent.id) {
            contextualSettleTimer = window.setTimeout(() => {
              if (appInteractionCoordinator.isCurrentNavigation(intent.id)) {
                appInteractionCoordinator.settleNavigation(
                  intent.id,
                  "contextual_settle_timeout",
                );
                if (activeRouteIntentId === intent.id) {
                  activeRouteIntentId = null;
                }
              }
            }, CONTEXTUAL_SETTLE_TIMEOUT_MS);
          }
        }
        return () => {
          if (activeRouteIntentId !== intent.id) return;
          clearRouteTimers();
          activeRouteIntentId = null;
        };
      }

      const plan = resolveRouteTransitionPlan(
        window.location.pathname,
        resolveTargetPathname(targetHref),
        source,
        transitionMode,
      );
      setRouteMotion(plan);
      setRouteState("pending");
      // Safety net only: if the new route never resolves, restore idle state
      // without ever blanking the visible shell.
      maxPendingTimer = window.setTimeout(() => {
        if (appInteractionCoordinator.isCurrentNavigation(intent.id)) {
          setRouteState("idle");
          appInteractionCoordinator.cancelNavigation(
            intent.id,
            "route_settlement_timeout",
          );
        }
      }, MAX_PENDING_MS);

      // Commit synchronously on Frame 0 (0ms, zero macrotask lag).
      appInteractionCoordinator.markNavigationCommitting(intent.id);
      transitionInFlight = true;
      try {
        commit();
      } finally {
        Promise.resolve().then(() => {
          transitionInFlight = false;
        });
      }

      return (reason) => {
        if (activeRouteIntentId !== intent.id) return;
        clearRouteTimers();
        activeRouteIntentId = null;
        if (reason !== "superseded_by_newer_navigation") {
          setRouteState("idle");
        }
      };
    },
  });
}

// ---------------------------------------------------------------------------
// History API observer — a compatibility visual chokepoint for programmatic
// navigation that has not yet migrated to the coordinator. It must never delay
// or replay Next.js's synchronous history mutation.
// ---------------------------------------------------------------------------

type HistoryMethod = "pushState" | "replaceState";

let historyPatched = false;
let originalPushState: History["pushState"] | null = null;
let originalReplaceState: History["replaceState"] | null = null;

/**
 * A route pathname with the trailing slash dropped. The native export is
 * built with `trailingSlash: true`, so on the phone the page's pathname is
 * `/one/connect/` while every href in the app is `/one/connect`.
 */
function routePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

/** True when `href` resolves to the pathname already on screen. */
export function isCurrentPathname(href: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      routePathname(new URL(href, window.location.href).pathname) ===
      routePathname(window.location.pathname)
    );
  } catch {
    return false;
  }
}

function transitionTargetForHistory(
  url: string | URL | null | undefined,
): string | null {
  if (typeof window === "undefined") return null;
  if (url === null || url === undefined) return null;

  let resolved: URL;
  try {
    resolved = new URL(String(url), window.location.href);
  } catch {
    return null;
  }
  if (resolved.origin !== window.location.origin) return null;

  if (
    routePathname(resolved.pathname) === routePathname(window.location.pathname)
  ) {
    return null;
  }

  return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

function patchHistory(): () => void {
  if (typeof window === "undefined") return () => {};
  if (historyPatched) return () => {};

  historyPatched = true;
  originalPushState = window.history.pushState.bind(window.history);
  originalReplaceState = window.history.replaceState.bind(window.history);

  const wrap = (method: HistoryMethod, original: History[HistoryMethod]) => {
    return function patched(
      this: History,
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ) {
      const target = transitionInFlight
        ? null
        : reducedMotion()
          ? null
          : transitionTargetForHistory(url);

      if (!target) {
        return original(data, unused, url ?? "");
      }

      // Next writes history during React's commit, which can follow the
      // router.push microtask. The current intent owns that delayed write
      // until the route settles; a different destination keeps its own motion.
      const intent = appInteractionCoordinator
        .getSnapshot()
        .find((entry) => entry.id === activeRouteIntentId);
      if (
        intent?.status === "committing" &&
        intent.target &&
        appInteractionCoordinator.isCurrentNavigation(intent.id) &&
        routePathname(resolveTargetPathname(intent.target)) ===
          routePathname(resolveTargetPathname(target))
      ) {
        return original(data, unused, url ?? "");
      }

      // Compatibility callers did not open a coordinator intent before Next
      // reached the History API. Classify through the exact same 4-class
      // resolver without blanking the shell, and preserve Next's synchronous
      // history write contract.
      const plan = resolveRouteTransitionPlan(
        window.location.pathname,
        resolveTargetPathname(target),
        "programmatic",
        "full",
      );
      setRouteMotion(plan);
      clearRouteTimers();
      setRouteState("pending");
      maxPendingTimer = window.setTimeout(
        () => setRouteState("idle"),
        MAX_PENDING_MS,
      );
      return original(data, unused, url ?? "");
    } as History[HistoryMethod];
  };

  window.history.pushState = wrap("pushState", originalPushState);
  window.history.replaceState = wrap("replaceState", originalReplaceState);

  return () => {
    if (originalPushState) window.history.pushState = originalPushState;
    if (originalReplaceState) window.history.replaceState = originalReplaceState;
    historyPatched = false;
    originalPushState = null;
    originalReplaceState = null;
  };
}

function internalHref(anchor: HTMLAnchorElement): string | null {
  const href = anchor.getAttribute("href");
  if (!href || href.startsWith("#")) return null;
  if (anchor.target && anchor.target !== "_self") return null;
  if (anchor.hasAttribute("download")) return null;
  if (anchor.dataset.noRouteTransition === "true") return null;

  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin) return null;

  const lastSegment = url.pathname.split("/").pop() ?? "";
  if (/\.[a-z0-9]+$/i.test(lastSegment)) return null;

  if (routePathname(url.pathname) === routePathname(window.location.pathname)) {
    return null;
  }

  return `${url.pathname}${url.search}${url.hash}`;
}

function canUseRetainedPeerTabFastPath(href: string): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return false;
  }
  if (!document.querySelector("[data-retained-tab-pane]")) {
    return false;
  }
  try {
    const targetUrl = new URL(href, window.location.href);
    const targetPath = routePathname(targetUrl.pathname);
    if (!isPeerTabPathname(targetPath)) return false;
    if (targetUrl.searchParams.has("redirect")) return false;
    if (targetUrl.searchParams.get("invite") === "one") return false;
    return true;
  } catch {
    return false;
  }
}

let releaseEntry: (() => void) | undefined;

function setRouteState(state: RouteTransitionState) {
  // Navigation can be pending for seconds. Only the visual enter owns motion.
  if (state === "entering") {
    releaseEntry ??= beginMotion();
  } else {
    releaseEntry?.();
    releaseEntry = undefined;
  }
  const root = document.documentElement;
  root.dataset.routeTransition = state;
  if (state === "pending") {
    root.setAttribute("aria-busy", "true");
  } else {
    root.removeAttribute("aria-busy");
  }
}

export function useRouteTransition() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const mounted = useRef(false);
  const previousLayoutPathname = useRef(pathname);
  const routeKey = searchParams.size
    ? `${pathname}?${searchParams.toString()}`
    : pathname;
  const normalizedRouteKey = searchParams.size
    ? `${routePathname(pathname)}?${searchParams.toString()}`
    : routePathname(pathname);

  useLayoutEffect(() => {
    lastCommittedRouteKey = normalizedRouteKey;
  }, [normalizedRouteKey]);

  useEffect(() => {
    function warmInternalAnchor(target: EventTarget | null) {
      if (!(target instanceof Element)) return;
      if (typeof router.prefetch !== "function") return;
      const anchor = target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = internalHref(anchor);
      if (!href || prefetchedInternalHrefs.has(href)) return;
      prefetchedInternalHrefs.add(href);
      prefetchInternalRoute(router, href);
    }

    function onPointerIntent(event: Event) {
      warmInternalAnchor(event.target);
    }

    function onClick(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }

      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;

      const href = internalHref(anchor);
      if (!href) return;

      event.preventDefault();
      // Route `<Link>` clicks targeting a retained primary tab through the
      // shared internal navigation bus so `<Link>` and `Navbar` share the exact
      // same Frame-0 retained-tab fast path.
      if (canUseRetainedPeerTabFastPath(href)) {
        requestInternalAppNavigation({
          href,
          scroll: false,
          source: "tap",
          transitionMode: "contextual",
        });
        return;
      }
      beginRouteTransition(href, () => router.push(href), "tap");
    }

    function onPageShow() {
      clearRouteTimers();
      setRouteState("idle");
    }

    function onPopState() {
      const plan = resolveRouteTransitionPlan(
        previousLayoutPathname.current,
        window.location.pathname,
        "popstate",
        "full",
      );
      setRouteMotion(plan);
    }

    setRouteState("idle");
    const restoreHistory = patchHistory();
    document.addEventListener("pointerdown", onPointerIntent, {
      capture: true,
      passive: true,
    });
    document.addEventListener("pointerover", onPointerIntent, {
      passive: true,
    });
    document.addEventListener("click", onClick, true);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("popstate", onPopState);

    return () => {
      if (activeRouteIntentId) {
        appInteractionCoordinator.cancelNavigation(
          activeRouteIntentId,
          "route_transition_unmounted",
        );
        activeRouteIntentId = null;
      } else {
        clearRouteTimers();
      }
      document.removeEventListener("pointerdown", onPointerIntent, true);
      document.removeEventListener("pointerover", onPointerIntent);
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("popstate", onPopState);
      restoreHistory();
      releaseEntry?.();
      releaseEntry = undefined;
      delete document.documentElement.dataset.routeTransition;
      delete document.documentElement.dataset.routeDirection;
      delete document.documentElement.dataset.routeClass;
      document.documentElement.removeAttribute("aria-busy");
      retainedSwapIntentId = null;
      lastCommittedRouteKey = null;
    };
  }, [router]);

  // Retained peers share one mounted link inventory. Check admission at
  // idle, not on the tap frame. Non-retained routes still warm independently.
  const warmedRetainedFamily = useRef(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof router.prefetch !== "function") {
      return;
    }
    // A provider-confirmed swap has no new route family to warm, even
    // when a rapid tap cancelled the initial idle callback.
    if (activeRouteIntentId && activeRouteIntentId === retainedSwapIntentId) return;
    if (!isPeerTabPathname(pathname)) warmedRetainedFamily.current = false;
    const warmVisibleLinks = () => {
      const retained = isPeerTabPathname(pathname) &&
        document.querySelector("[data-retained-tab-pane]:not([hidden])") !== null;
      if (retained && warmedRetainedFamily.current) return;
      warmedRetainedFamily.current = retained;
      const anchors = document.querySelectorAll<HTMLAnchorElement>("a[href]");
      let warmed = 0;
      for (const anchor of anchors) {
        if (warmed >= 16) break;
        const href = internalHref(anchor);
        if (!href || prefetchedInternalHrefs.has(href)) continue;
        prefetchedInternalHrefs.add(href);
        prefetchInternalRoute(router, href);
        warmed += 1;
      }
    };
    const win = window as Window & {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(warmVisibleLinks, { timeout: 1500 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warmVisibleLinks, 1200);
    return () => window.clearTimeout(timer);
  }, [pathname, router]);

  // Commit-Synced Compositor Spring: start the spring enter synchronously in
  // useLayoutEffect([pathname]) BEFORE browser paint so Frame 1 of the new
  // screen enters smoothly with zero 1-frame un-animated flash.
  useLayoutEffect(() => {
    const previousPath = previousLayoutPathname.current;
    const pathnameChanged = previousPath !== pathname;
    previousLayoutPathname.current = pathname;
    if (!pathnameChanged) return;

    const activeIntent = appInteractionCoordinator
      .getSnapshot()
      .find((intent) => intent.id === activeRouteIntentId);
    if (activeIntent?.transitionMode === "contextual") {
      if (document.documentElement.dataset.routeTransition === "pending") {
        clearRouteTimers();
        setRouteState("idle");
      }
      return;
    }

    if (reducedMotion()) {
      clearRouteTimers();
      setRouteState("idle");
      return;
    }

    const existingDirection = document.documentElement.dataset
      .routeDirection as RouteTransitionDirection | undefined;
    if (!existingDirection) {
      const fallbackPlan = resolveRouteTransitionPlan(
        previousPath,
        pathname,
        "programmatic",
        "full",
      );
      setRouteMotion(fallbackPlan);
      playEnter(fallbackPlan.direction);
      return;
    }

    playEnter(existingDirection);
  }, [pathname]);

  // Authoritative intent settlement whenever React commits a new route key.
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    const activeIntent = appInteractionCoordinator
      .getSnapshot()
      .find((intent) => intent.id === activeRouteIntentId);
    const isContextualIntent = activeIntent?.transitionMode === "contextual";

    const settleCommittedIntent = (reason: string) => {
      if (!activeRouteIntentId) return;
      if (activeIntent?.status !== "committing") return;
      if (contextualSettleTimer) {
        window.clearTimeout(contextualSettleTimer);
        contextualSettleTimer = null;
      }
      appInteractionCoordinator.settleNavigation(activeRouteIntentId, reason);
      activeRouteIntentId = null;
    };

    if (isContextualIntent) {
      settleCommittedIntent("contextual_route_key_settled");
      if (document.documentElement.dataset.routeTransition === "pending") {
        clearRouteTimers();
        setRouteState("idle");
      }
      return;
    }

    if (reducedMotion()) {
      settleCommittedIntent("route_key_settled");
      setRouteState("idle");
      return;
    }

    settleCommittedIntent("route_key_settled");
  }, [pathname, routeKey]);
}
