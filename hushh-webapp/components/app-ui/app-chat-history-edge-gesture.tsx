"use client";
import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { nativeShellOverlayBlocked, useNativeNavigationBlocked } from "@/lib/capacitor/native-navigation";
import { createPointerVelocityTracker } from "@/lib/motion/closed-form-spring";
import { renderedDrawerOffset } from "./drawer-motion";

const EDGE_BACK_LANE = 28;
const AXIS_LOCK_OPEN = 16;
const AXIS_LOCK_CLOSE = 10;
const VERTICAL_ABORT_OPEN = 7;
const DIRECTION_RATIO_OPEN = 2.2;
const DIRECTION_RATIO_CLOSE = 1.5;
const COMMIT_DISTANCE = 72;
const MIN_VELOCITY_COMMIT_OPEN = 40;
const COMMIT_VELOCITY = 0.52;
const SCROLL_MOMENTUM_LOCKOUT_MS = 180;
const WHEEL_MIN_OPEN_DELTA_X = 14;
const SETTLE_MS = 200;
const TRACKPAD_IDLE_MS = 90;
type Gesture = {
  identifier: number | null; x: number; y: number; time: number;
  axis: "undecided" | "horizontal";
  initialOpen: boolean; surface: HTMLElement;
  width: number; distance: number; moved: boolean; panel: HTMLElement; semantic: HTMLElement; scrim: HTMLElement;
};

function excludedTarget(target: EventTarget | null, surface: HTMLElement) {
  const element = target instanceof Element ? target : null;
  if (!element || !surface.contains(element) || element.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [inert], [hidden], [data-no-route-swipe], [data-no-profile-swipe], [data-stationary-panel-chrome], [data-swipe-views-horizontal-scroll], [data-slot="carousel"], [data-slot="carousel-content"], [data-slot="carousel-item"], [data-slot="slider"], [role="slider"]',
  )) return true;
  // Tables, code blocks and charts retain their own horizontal pan.
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (["auto", "scroll"].includes(style.overflowX) && node.scrollWidth > node.clientWidth + 4) return true;
    if (node === surface) break;
  }
  return Boolean(window.getSelection()?.toString());
}

function domBlocked() {
  return Boolean(document.querySelector(
    'html.kb-open, [data-slot="dialog-content"][data-state="open"], [data-slot="sheet-content"][data-state="open"], [data-slot="alert-dialog-content"][data-state="open"], [data-slot="popover-content"][data-state="open"], [data-slot="dropdown-menu-content"][data-state="open"], [data-slot="command"], [data-profile-preview]:not([hidden]), [data-testid="profile-pane"]:not([aria-hidden="true"])',
  ));
}

/** Presentation-only pull. The drawer owner supplies geometry and its authored
 * open action. No global listener, inferred button or route dispatch. React
 * changes only at gesture boundaries, never for a movement frame. */
export function AppChatHistoryEdgeGesture({ enabled, open = false, presentationKey, surfaceRef, drawerRef, motionRef = drawerRef, scrimRef, onOpen, onClose }: {
  enabled: boolean;
  open?: boolean;
  presentationKey?: string;
  surfaceRef: RefObject<HTMLElement | null>;
  drawerRef: RefObject<HTMLElement | null>;
  motionRef?: RefObject<HTMLElement | null>;
  scrimRef: RefObject<HTMLElement | null>;
  onOpen: () => void;
  onClose: () => void;
}) {
  const interfaceRevision = useInterfaceRevision();
  const action = useRef({ onOpen, onClose });
  useLayoutEffect(() => { action.current = { onOpen, onClose }; }, [onOpen, onClose]);
  const [dragging, setDragging] = useState(false);
  const reconcile = useRef<((open: boolean) => void) | null>(null);
  const wasOpen = useRef(open);
  useNativeNavigationBlocked(dragging, "history-drag");
  useLayoutEffect(() => {
    if (wasOpen.current !== open) reconcile.current?.(open);
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    const surface = surfaceRef.current;
    const semantic = drawerRef.current;
    const panel = motionRef.current;
    const scrim = scrimRef.current;
    if (!enabled || customNativePresentationEnabled() || !surface || !semantic || !panel || !scrim) return;
    let gesture: Gesture | null = null;
    let settling: Gesture | null = null;
    let settlingOpen = false;
    let timer = 0;
    let wheelTimer = 0;
    let wheelTravel = 0;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const velocityTracker = createPointerVelocityTracker();
    let lastDistance = 0;
    let generation = 0;
    let suppressClickUntil = 0;
    let lastScrollAt = -Infinity;
    const onSurfaceScroll = () => {
      lastScrollAt = performance.now();
    };
    // Read the drawer's authored pixel clearance even if access freshness
    // re-enables this listener while it is open. Measuring an open frame
    // would lose that clearance and leave an inset-wide sliver during close.
    const shadowClearance = Math.max(0, Number.parseFloat(
      getComputedStyle(panel).getPropertyValue("--agent-history-shadow-clearance"),
    ) || 0);

    const clear = (current: Gesture) => {
      delete current.panel.dataset.agentHistoryPreview;
      delete current.panel.dataset.agentHistorySettle;
      delete current.scrim.dataset.agentHistoryPreview;
      delete current.scrim.dataset.agentHistorySettle;
      for (const property of ["transition", "transition-duration", "transition-timing-function", "transform", "translate", "visibility", "will-change"]) current.panel.style.removeProperty(property);
      for (const property of ["transition", "transition-duration", "transition-timing-function", "opacity", "visibility", "will-change"]) current.scrim.style.removeProperty(property);
      if (current.semantic !== current.panel) {
        for (const property of ["transition", "opacity", "visibility"]) current.semantic.style.removeProperty(property);
      }
    };
    const place = (
      current: Gesture,
      distance: number,
      phase: "drag" | "open" | "close" = "drag",
      releaseVelocityPxPerSec = 0,
    ) => {
      const clamped = Math.min(current.width, Math.max(0, distance));
      const delta = Math.abs(clamped - lastDistance);
      lastDistance = clamped;
      const offset = clamped - current.width;
      const reduced = reducedMotion.matches;
      const durationMs = SETTLE_MS;
      const normSlope = delta > 2
        ? Math.min(1.04, Math.max(0.55, 0.18 * ((Math.abs(releaseVelocityPxPerSec) * (durationMs / 1000)) / delta)))
        : 1;
      const curve = phase === "open"
        ? `cubic-bezier(0.18, ${normSlope.toFixed(3)}, 0.3, 1)`
        : `cubic-bezier(0.22, ${Math.min(1, normSlope).toFixed(3)}, 0.36, 1)`;
      if (phase === "drag" || reduced) {
        current.panel.dataset.agentHistoryPreview = "true";
        current.scrim.dataset.agentHistoryPreview = "true";
        delete current.panel.dataset.agentHistorySettle;
        delete current.scrim.dataset.agentHistorySettle;
        current.panel.style.transition = "none";
        current.scrim.style.transition = "none";
      } else {
        delete current.panel.dataset.agentHistoryPreview;
        delete current.scrim.dataset.agentHistoryPreview;
        current.panel.dataset.agentHistorySettle = "true";
        current.scrim.dataset.agentHistorySettle = "true";
        current.panel.style.transition = `transform ${durationMs}ms ${curve}`;
        current.scrim.style.transition = `opacity ${durationMs}ms ${curve}`;
        current.panel.style.setProperty("transition-duration", `${durationMs}ms`, "important");
        current.panel.style.setProperty("transition-timing-function", curve, "important");
        current.scrim.style.setProperty("transition-duration", `${durationMs}ms`, "important");
        current.scrim.style.setProperty("transition-timing-function", curve, "important");
      }
      current.panel.style.translate = "none";
      current.panel.style.visibility = "visible";
      current.panel.style.transform = `translate3d(${offset}px, 0, 0)`;
      current.scrim.style.opacity = String(1 - Math.abs(offset) / current.width);
      current.scrim.style.visibility = "visible";
      if (current.semantic !== current.panel) {
        current.semantic.style.transition = phase === "drag" || reduced ? "none"
          : `opacity ${durationMs}ms ${curve}`;
        current.semantic.style.visibility = "visible";
        current.semantic.style.opacity = String(1 - Math.abs(offset) / current.width);
      }
    };
    const settle = (current: Gesture, open: boolean, notify = false, releaseVelocityPxPerSec = 0) => {
      window.clearTimeout(timer);
      const currentGeneration = ++generation;
      gesture = null;
      settling = current;
      settlingOpen = open;
      const targetDistance = open ? current.width : 0;
      place(current, targetDistance, open ? "open" : "close", releaseVelocityPxPerSec);
      if (notify && open !== current.initialOpen) {
        appHaptic("selection");
        // Existing state, focus, loading and isolation owner, once per release.
        if (open) action.current.onOpen(); else action.current.onClose();
      }
      timer = window.setTimeout(() => {
        if (currentGeneration !== generation) return;
        clear(current); settling = null; setDragging(false);
      }, reducedMotion.matches ? 0 : SETTLE_MS + 20);
    };
    const cancel = () => {
      window.clearTimeout(wheelTimer);
      if (gesture?.axis === "horizontal") settle(gesture, wasOpen.current);
      else gesture = null;
    };
    reconcile.current = (nextOpen) => {
      if (settling && settlingOpen !== nextOpen) settle(settling, nextOpen);
      else if (gesture?.axis === "horizontal") settle(gesture, nextOpen);
      else gesture = null;
    };
    const begin = (event: TouchEvent | WheelEvent, identifier: number | null, x: number, y: number) => {
      const initialOpen = wasOpen.current;
      const origin = event.currentTarget as HTMLElement;
      if (!initialOpen && performance.now() - lastScrollAt < SCROLL_MOMENTUM_LOCKOUT_MS) return;
      if ((initialOpen ? origin === surface : origin !== surface) ||
          semantic.getAttribute("aria-hidden") !== String(!initialOpen) || x <= EDGE_BACK_LANE ||
          (!initialOpen && nativeShellOverlayBlocked(settling ? "history-drag" : undefined)) || domBlocked() || excludedTarget(event.target, origin)) return;
      // Include the authored closed shadow clearance, not just panel width.
      const width = initialOpen ? panel.offsetWidth + shadowClearance + panel.offsetLeft : Math.max(panel.offsetWidth, panel.offsetLeft - panel.getBoundingClientRect().left);
      if (width <= 0) return;
      const offset = renderedDrawerOffset(panel);
      // A tab/button-driven entry is also re-grabbable. Do not jump to its
      // endpoint just because the active CSS transition was not our own pull.
      const distance = Math.max(0, Math.min(width, initialOpen || offset < 0 ? width + offset : 0));
      const interrupted = settling !== null || (initialOpen ? offset < -1 : offset < 0 && offset > -width + 1);
      window.clearTimeout(timer);
      generation += 1;
      settling = null;
      lastDistance = distance;
      velocityTracker.reset(x, event.timeStamp);
      gesture = { identifier, x, y,
        time: event.timeStamp, axis: interrupted ? "horizontal" : "undecided", initialOpen, surface: origin, width, distance, moved: false, panel, semantic, scrim };
      if (interrupted) { setDragging(true); place(gesture, distance); }
    };
    const start = (event: TouchEvent) => {
      // A fresh touch ends the prior drag's synthetic-click sequence even if
      // settlement or an excluded control prevents this touch becoming a pan.
      suppressClickUntil = 0;
      if (event.touches.length !== 1) { cancel(); return; }
      const touch = event.touches[0];
      if (!touch) return;
      if (gesture) cancel();
      begin(event, touch.identifier, touch.clientX, touch.clientY);
    };
    // A trackpad sends pixel deltas without touchstart/touchend. Only claim a
    // directed horizontal pan. Nested scrollers, pinch zoom and Back keep priority.
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaMode !== 0 || !event.cancelable ||
          event.defaultPrevented || (gesture && gesture.identifier !== null)) return;
      if (!gesture) {
        const ratio = wasOpen.current ? DIRECTION_RATIO_CLOSE : DIRECTION_RATIO_OPEN;
        if (
          (!wasOpen.current &&
            (Math.abs(event.deltaX) < WHEEL_MIN_OPEN_DELTA_X ||
              performance.now() - lastScrollAt < SCROLL_MOMENTUM_LOCKOUT_MS)) ||
          Math.abs(event.deltaX) <= Math.max(1, Math.abs(event.deltaY) * ratio) ||
          (wasOpen.current ? event.deltaX < 0 : event.deltaX > 0)
        ) return;
        begin(event, null, event.clientX, event.clientY);
        wheelTravel = 0;
      }
      const current: Gesture | null = gesture;
      if (!current || current.identifier !== null) return;
      if (domBlocked() || current.surface.closest("[inert], [hidden]")) { cancel(); return; }
      event.preventDefault();
      event.stopPropagation();
      wheelTravel -= event.deltaX;
      current.axis = "horizontal";
      setDragging(true);
      place(current, current.distance + wheelTravel);
      window.clearTimeout(wheelTimer);
      wheelTimer = window.setTimeout(() => {
        if (gesture !== current) return;
        const travel = current.initialOpen ? -wheelTravel : wheelTravel;
        const commit = travel >= COMMIT_DISTANCE && !domBlocked();
        settle(current, commit ? !current.initialOpen : current.initialOpen, commit);
      }, TRACKPAD_IDLE_MS);
    };
    const move = (event: TouchEvent) => {
      if (!gesture) return;
      if (event.touches.length !== 1) { cancel(); return; }
      const touch = Array.from(event.touches).find(point => point.identifier === gesture?.identifier);
      if (!touch || semantic.getAttribute("aria-hidden") !== String(!gesture.initialOpen) || gesture.surface.closest("[inert], [hidden]") ||
          domBlocked()) { cancel(); return; }
      const dx = touch.clientX - gesture.x;
      const dy = touch.clientY - gesture.y;
      const axisLock = gesture.initialOpen ? AXIS_LOCK_CLOSE : AXIS_LOCK_OPEN;
      const ratio = gesture.initialOpen ? DIRECTION_RATIO_CLOSE : DIRECTION_RATIO_OPEN;
      if (Math.abs(dx) >= axisLock) gesture.moved = true;
      if (gesture.axis === "undecided") {
        if (!gesture.initialOpen && performance.now() - lastScrollAt < SCROLL_MOMENTUM_LOCKOUT_MS) {
          gesture = null;
          return;
        }
        if (!gesture.initialOpen && Math.abs(dy) >= VERTICAL_ABORT_OPEN && Math.abs(dx) < axisLock) {
          gesture = null;
          return;
        }
        if (Math.max(Math.abs(dx), Math.abs(dy)) < axisLock) return;
        const directed = gesture.initialOpen ? -dx : dx;
        if (directed <= 0 || Math.abs(dx) < Math.abs(dy) * ratio || (!gesture.initialOpen && nativeShellOverlayBlocked())) { gesture = null; return; }
        gesture.axis = "horizontal";
        panel.style.willChange = "transform";
        scrim.style.willChange = "opacity";
        setDragging(true);
      }
      velocityTracker.push(touch.clientX, event.timeStamp);
      suppressClickUntil = performance.now() + 500;
      event.stopPropagation(); // Keep owned moves local; Profile already yields to the open drawer.
      place(gesture, gesture.distance + dx);
    };
    const end = (event: TouchEvent) => {
      if (!gesture) return;
      const touch = Array.from(event.changedTouches).find(point => point.identifier === gesture?.identifier);
      if (!touch) { cancel(); return; }
      if (gesture.axis !== "horizontal") { gesture = null; return; }
      if (!gesture.moved) { settle(gesture, wasOpen.current); return; }
      velocityTracker.push(touch.clientX, event.timeStamp);
      const dx = touch.clientX - gesture.x;
      const dy = touch.clientY - gesture.y;
      event.stopPropagation();
      suppressClickUntil = performance.now() + 500;
      const directed = gesture.initialOpen ? -dx : dx;
      const instantVx = velocityTracker.velocityPxPerSec(event.timeStamp);
      const directedVx = gesture.initialOpen ? -instantVx : instantVx;
      const avgVelocity = directed / Math.max(1, event.timeStamp - gesture.time);
      const directedVelocity = Math.max(avgVelocity, directedVx / 1000);
      const projectedTravel = directed + ((Math.max(0, directedVx) / 1000) * 0.992) / (1 - 0.992);
      const ratio = gesture.initialOpen ? DIRECTION_RATIO_CLOSE : DIRECTION_RATIO_OPEN;
      const minVelocityDist = gesture.initialOpen ? AXIS_LOCK_CLOSE * 2 : MIN_VELOCITY_COMMIT_OPEN;
      const committed = !domBlocked() && semantic.getAttribute("aria-hidden") === String(!gesture.initialOpen) &&
        directed >= Math.abs(dy) * ratio &&
        (directed >= COMMIT_DISTANCE || projectedTravel >= gesture.width * 0.45 || (directed >= minVelocityDist && directedVelocity >= COMMIT_VELOCITY));
      settle(gesture, committed ? !gesture.initialOpen : gesture.initialOpen, true, instantVx);
    };
    const click = (event: MouseEvent) => {
      // A horizontal drag over a chat row/scrim must not select/delete/close it.
      if (event.detail === 0 || performance.now() >= suppressClickUntil) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const visibility = () => { if (document.visibilityState === "hidden") cancel(); };
    let panelWidth = panel.offsetWidth;
    const resized = () => {
      if (panel.offsetWidth === panelWidth) return;
      panelWidth = panel.offsetWidth;
      // Old horizontal geometry cannot commit a navigation after rotation.
      window.clearTimeout(timer);
      window.clearTimeout(wheelTimer);
      generation += 1;
      if (gesture) clear(gesture);
      if (settling) clear(settling);
      gesture = null; settling = null; setDragging(false);
    };
    const options = { passive: true } as const;
    surface.addEventListener("scroll", onSurfaceScroll, { capture: true, passive: true });
    const surfaces = [surface, semantic, scrim];
    for (const node of surfaces) {
      node.addEventListener("wheel", wheel, { passive: false });
      node.addEventListener("touchstart", start, options);
      node.addEventListener("touchmove", move, options);
      node.addEventListener("touchend", end, options);
      node.addEventListener("touchcancel", cancel, options);
      node.addEventListener("click", click, true);
    }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("resize", resized);
    window.addEventListener("blur", cancel);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(wheelTimer);
      generation += 1;
      if (gesture) clear(gesture);
      if (settling) clear(settling);
      reconcile.current = null;
      setDragging(false);
      surface.removeEventListener("scroll", onSurfaceScroll, true);
      for (const node of surfaces) {
        node.removeEventListener("wheel", wheel);
        node.removeEventListener("touchstart", start);
        node.removeEventListener("touchmove", move);
        node.removeEventListener("touchend", end);
        node.removeEventListener("touchcancel", cancel);
        node.removeEventListener("click", click, true);
      }
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("resize", resized);
      window.removeEventListener("blur", cancel);
    };
  }, [enabled, presentationKey, surfaceRef, drawerRef, motionRef, scrimRef, interfaceRevision]);
  return null;
}
