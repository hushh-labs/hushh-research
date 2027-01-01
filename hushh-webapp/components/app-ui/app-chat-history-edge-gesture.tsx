"use client";
import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { acquireNativeNavigationBlock, nativeShellOverlayBlocked } from "@/lib/capacitor/native-navigation";
import {
  createPointerVelocityTracker,
  runCompositorSpring,
  SPRING_PRESETS,
  type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring";
import {
  afterNextPaint,
  claimSurfaceSpring,
  createFrameWriter,
  interruptSurfaceSpring,
  releaseSurfaceSpring,
  softCeiling,
  trackedDistance,
} from "@hushh/morphy/physics/gesture-frame";
import { landSidePaneClosed, renderedDrawerOffset } from "./drawer-motion";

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
const TRACKPAD_IDLE_MS = 90;
type GestureInput = "pointer" | "touch" | "wheel";
type Gesture = {
  input: GestureInput;
  identifier: number | null; x: number; y: number; time: number;
  axis: "undecided" | "horizontal";
  initialOpen: boolean; surface: HTMLElement;
  /** Signed finger travel spent recognising the pull; tracking starts after it, without a jump. */
  slop: number;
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

function domBlocked(semantic: HTMLElement) {
  if (document.querySelector(
    'html.kb-open, [data-slot="dialog-content"][data-state="open"], [data-slot="alert-dialog-content"][data-state="open"], [data-slot="popover-content"][data-state="open"], [data-slot="dropdown-menu-content"][data-state="open"], [data-slot="command"], [data-profile-preview]:not([hidden]), [data-testid="profile-pane"]:not([aria-hidden="true"])',
  )) return true;
  return Array.from(
    document.querySelectorAll('[data-slot="sheet-content"][data-state="open"]'),
  ).some((node) => node !== semantic);
}

/** Presentation-only pull. The drawer owner supplies geometry and its authored
 * open action. No global listener, inferred button or route dispatch. A move
 * event only records the finger; one animation frame writes one compositor
 * transform. Release and re-grab run the shared drawer spring seeded with the
 * finger's velocity. React never commits for a gesture. */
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
  const reconcile = useRef<((open: boolean) => void) | null>(null);
  const wasOpen = useRef(open);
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
    let wheelTimer = 0;
    let wheelTravel = 0;
    const velocityTracker = createPointerVelocityTracker();
    let generation = 0;
    let suppressClickUntil = 0;
    let lastScrollAt = -Infinity;
    let spring: SpringDriverHandle | null = null;
    let drawn: Gesture | null = null;
    let drawnDistance = 0;
    let cancelBlockSchedule: (() => void) | null = null;
    let releaseBlock: (() => void) | null = null;
    const onSurfaceScroll = () => {
      lastScrollAt = performance.now();
    };
    // Read the drawer's authored pixel clearance even if access freshness
    // re-enables this listener while it is open. Measuring an open frame
    // would lose that clearance and leave an inset-wide sliver during close.
    const shadowClearance = Math.max(0, Number.parseFloat(
      getComputedStyle(panel).getPropertyValue("--agent-history-shadow-clearance"),
    ) || 0);

    // Native shell isolation is bookkeeping, not motion: claim it after the
    // first moved frame is on screen, release it once the spring rests.
    const isolateNativeShell = () => {
      if (releaseBlock || cancelBlockSchedule) return;
      cancelBlockSchedule = afterNextPaint(() => {
        cancelBlockSchedule = null;
        releaseBlock = acquireNativeNavigationBlock("history-drag");
      });
    };
    const releaseNativeShell = () => {
      cancelBlockSchedule?.(); cancelBlockSchedule = null;
      releaseBlock?.(); releaseBlock = null;
    };
    const stopSpring = (): number | null => {
      const current = spring;
      spring = null;
      if (current) releaseSurfaceSpring(panel, current);
      if (!current?.getState().running) return null;
      current.cancel();
      return current.getState().value;
    };
    const panelTransform = (current: Gesture, distance: number) =>
      `translate3d(${softCeiling(distance, current.width) - current.width}px, 0, 0)`;
    const coverage = (current: Gesture, distance: number) =>
      String(Math.min(1, Math.max(0, distance / current.width)));
    // The only per-frame writes: one transform and the scrim (and semantic
    // frame) opacity derived from the same distance.
    const draw = (current: Gesture, distance: number) => {
      drawn = current;
      drawnDistance = distance;
      current.panel.style.transform = panelTransform(current, distance);
      current.scrim.style.opacity = coverage(current, distance);
      if (current.semantic !== current.panel) current.semantic.style.opacity = coverage(current, distance);
    };
    const writer = createFrameWriter((distance) => { if (gesture) draw(gesture, distance); });
    // Once per gesture: hand the surfaces from CSS state to the finger.
    const present = (current: Gesture) => {
      current.panel.dataset.agentHistoryPreview = "true";
      current.scrim.dataset.agentHistoryPreview = "true";
      delete current.panel.dataset.agentHistorySettle;
      delete current.scrim.dataset.agentHistorySettle;
      current.panel.style.transition = "none";
      current.scrim.style.transition = "none";
      current.panel.style.translate = "none";
      current.panel.style.visibility = "visible";
      current.scrim.style.visibility = "visible";
      current.panel.style.willChange = "transform";
      current.scrim.style.willChange = "opacity";
      if (current.semantic !== current.panel) {
        current.semantic.style.transition = "none";
        current.semantic.style.visibility = "visible";
      }
      isolateNativeShell();
    };
    const clear = (current: Gesture) => {
      if (current.panel.dataset.agentHistoryPreview && current.panel.dataset.state !== "open") {
        landSidePaneClosed(current.panel, current.scrim);
      }
      delete current.panel.dataset.agentHistoryPreview;
      delete current.panel.dataset.agentHistorySettle;
      delete current.scrim.dataset.agentHistoryPreview;
      delete current.scrim.dataset.agentHistorySettle;
      for (const property of ["transition", "transition-duration", "transition-timing-function", "transform", "translate", "visibility", "will-change"]) current.panel.style.removeProperty(property);
      for (const property of ["transition", "transition-duration", "transition-timing-function", "opacity", "visibility", "will-change"]) current.scrim.style.removeProperty(property);
      if (current.semantic !== current.panel) {
        for (const property of ["transition", "opacity", "visibility"]) current.semantic.style.removeProperty(property);
      }
      if (drawn === current) drawn = null;
    };
    const settle = (current: Gesture, open: boolean, notify = false, releaseVelocityPxPerSec = 0) => {
      writer.flush();
      const interrupted = stopSpring();
      const from = interrupted ?? (drawn === current ? drawnDistance : current.distance);
      const currentGeneration = ++generation;
      gesture = null;
      settling = current;
      settlingOpen = open;
      present(current);
      if (notify && open !== current.initialOpen) {
        appHaptic("selection");
        // Existing state, focus, loading and isolation owner, once per release.
        if (open) action.current.onOpen(); else action.current.onClose();
      }
      const tracks = [
        { element: current.panel, property: "transform" as const, format: (value: number) => panelTransform(current, value) },
        { element: current.scrim, property: "opacity" as const, format: (value: number) => coverage(current, value) },
        ...(current.semantic !== current.panel
          ? [{ element: current.semantic, property: "opacity" as const, format: (value: number) => coverage(current, value) }]
          : []),
      ];
      drawn = current;
      drawnDistance = open ? current.width : 0;
      // The same spring as a tap: continuous with the finger's velocity,
      // critically damped, interruptible at any frame.
      let handle: SpringDriverHandle | null = null;
      handle = runCompositorSpring({
        tracks,
        from,
        to: open ? current.width : 0,
        options: { ...SPRING_PRESETS.drawer, initialVelocity: releaseVelocityPxPerSec },
        onComplete: () => {
          if (currentGeneration !== generation) return;
          spring = null;
          if (handle) releaseSurfaceSpring(panel, handle);
          clear(current); settling = null; releaseNativeShell();
        },
      });
      if (handle.getState().running) {
        spring = handle;
        claimSurfaceSpring(panel, handle);
      }
    };
    const cancel = () => {
      window.clearTimeout(wheelTimer);
      if (gesture?.axis === "horizontal") settle(gesture, wasOpen.current);
      else { writer.cancel(); gesture = null; }
    };
    reconcile.current = (nextOpen) => {
      if (settling && settlingOpen !== nextOpen) settle(settling, nextOpen);
      else if (gesture?.axis === "horizontal") settle(gesture, nextOpen);
      else gesture = null;
    };
    const begin = (
      event: TouchEvent | PointerEvent | WheelEvent,
      input: GestureInput,
      identifier: number | null,
      x: number,
      y: number,
    ) => {
      const initialOpen = wasOpen.current;
      const origin = event.currentTarget as HTMLElement;
      if (!initialOpen && performance.now() - lastScrollAt < SCROLL_MOMENTUM_LOCKOUT_MS) return;
      if ((initialOpen ? origin === surface : origin !== surface) ||
          semantic.getAttribute("aria-hidden") !== String(!initialOpen) || x <= EDGE_BACK_LANE ||
          (!initialOpen && nativeShellOverlayBlocked(settling ? "history-drag" : undefined)) ||
          domBlocked(semantic) || excludedTarget(event.target, origin)) return;
      // Include the authored closed shadow clearance, not just panel width.
      const width = initialOpen ? panel.offsetWidth + shadowClearance + panel.offsetLeft : Math.max(panel.offsetWidth, panel.offsetLeft - panel.getBoundingClientRect().left);
      if (width <= 0) return;
      // A running spring stops where it is drawn and the finger continues it.
      const caught = stopSpring() ?? interruptSurfaceSpring(panel);
      // A tab/button-driven entry is also re-grabbable. Do not jump to its
      // endpoint just because the active CSS transition was not our own pull.
      const offset = caught === null ? renderedDrawerOffset(panel) : 0;
      const distance = caught !== null ? Math.max(0, Math.min(width, caught))
        : Math.max(0, Math.min(width, initialOpen || offset < 0 ? width + offset : 0));
      const interrupted = caught !== null || settling !== null ||
        (initialOpen ? offset < -1 : offset < 0 && offset > -width + 1);
      generation += 1;
      settling = null;
      writer.cancel();
      const startedAt = event.timeStamp || performance.now();
      velocityTracker.reset(x, startedAt);
      gesture = { input, identifier, x, y, slop: 0,
        time: startedAt, axis: interrupted ? "horizontal" : "undecided", initialOpen, surface: origin, width, distance, moved: false, panel, semantic, scrim };
      if (interrupted) { present(gesture); draw(gesture, distance); }
    };
    const trackMove = (event: TouchEvent | PointerEvent, x: number, y: number) => {
      if (!gesture) return;
      // Cheap ownership checks only: no document query or layout read per move.
      if (semantic.getAttribute("aria-hidden") !== String(!gesture.initialOpen) ||
          gesture.surface.closest("[inert], [hidden]")) { cancel(); return; }
      const dx = x - gesture.x;
      const dy = y - gesture.y;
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
        if (directed <= 0 || Math.abs(dx) < Math.abs(dy) * ratio || (!gesture.initialOpen && nativeShellOverlayBlocked()) ||
            domBlocked(semantic)) { gesture = null; return; }
        gesture.axis = "horizontal";
        gesture.slop = Math.sign(dx) * axisLock;
        present(gesture);
      }
      // Once horizontal drag locks, block native vertical scroll & overscroll from fighting the drawer.
      if (event.cancelable) event.preventDefault();
      velocityTracker.push(x, event.timeStamp || performance.now());
      suppressClickUntil = performance.now() + 500;
      event.stopPropagation(); // Keep owned moves local; Profile already yields to the open drawer.
      writer.schedule(trackedDistance(gesture.distance + dx - gesture.slop, gesture.width));
    };
    const finishDrag = (event: TouchEvent | PointerEvent, x: number, y: number) => {
      if (!gesture) return;
      if (gesture.axis !== "horizontal") { gesture = null; return; }
      if (!gesture.moved) { settle(gesture, wasOpen.current); return; }
      const timestamp = event.timeStamp || performance.now();
      velocityTracker.push(x, timestamp);
      const dx = x - gesture.x;
      const dy = y - gesture.y;
      event.stopPropagation();
      suppressClickUntil = performance.now() + 500;
      const directed = gesture.initialOpen ? -dx : dx;
      const instantVx = velocityTracker.velocityPxPerSec(timestamp);
      const directedVx = gesture.initialOpen ? -instantVx : instantVx;
      const avgVelocity = directed / Math.max(1, timestamp - gesture.time);
      const directedVelocity = Math.max(avgVelocity, directedVx / 1000);
      const projectedTravel = directed + ((Math.max(0, directedVx) / 1000) * 0.992) / (1 - 0.992);
      const ratio = gesture.initialOpen ? DIRECTION_RATIO_CLOSE : DIRECTION_RATIO_OPEN;
      const minVelocityDist = gesture.initialOpen ? AXIS_LOCK_CLOSE * 2 : MIN_VELOCITY_COMMIT_OPEN;
      const committed = !domBlocked(semantic) && semantic.getAttribute("aria-hidden") === String(!gesture.initialOpen) &&
        directed >= Math.abs(dy) * ratio &&
        (directed >= COMMIT_DISTANCE || projectedTravel >= gesture.width * 0.45 || (directed >= minVelocityDist && directedVelocity >= COMMIT_VELOCITY));
      settle(gesture, committed ? !gesture.initialOpen : gesture.initialOpen, true, instantVx);
    };
    const pointerStart = (event: PointerEvent) => {
      // Only claim primary touch pointers so mouse text selection stays untouched.
      if (event.pointerType !== "touch" || event.isPrimary === false) return;
      suppressClickUntil = 0;
      if (gesture?.input === "touch") return;
      if (gesture) cancel();
      begin(event, "pointer", event.pointerId, event.clientX, event.clientY);
    };
    const pointerMove = (event: PointerEvent) => {
      if (gesture?.input !== "pointer" || gesture.identifier !== event.pointerId) return;
      trackMove(event, event.clientX, event.clientY);
    };
    const pointerEnd = (event: PointerEvent) => {
      if (gesture?.input !== "pointer" || gesture.identifier !== event.pointerId) return;
      finishDrag(event, event.clientX, event.clientY);
    };
    const pointerCancel = (event: PointerEvent) => {
      if (gesture?.input !== "pointer" || gesture.identifier !== event.pointerId) return;
      cancel();
    };
    const start = (event: TouchEvent) => {
      // A fresh touch ends the prior drag's synthetic-click sequence even if
      // settlement or an excluded control prevents this touch becoming a pan.
      suppressClickUntil = 0;
      if (event.touches.length !== 1) { cancel(); return; }
      if (gesture?.input === "pointer") return;
      const touch = event.touches[0];
      if (!touch) return;
      if (gesture) cancel();
      begin(event, "touch", touch.identifier, touch.clientX, touch.clientY);
    };
    // A trackpad sends pixel deltas without touchstart/touchend. Only claim a
    // directed horizontal pan. Nested scrollers, pinch zoom and Back keep priority.
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaMode !== 0 || !event.cancelable ||
          event.defaultPrevented || (gesture && gesture.input !== "wheel")) return;
      if (!gesture) {
        const ratio = wasOpen.current ? DIRECTION_RATIO_CLOSE : DIRECTION_RATIO_OPEN;
        if (
          (!wasOpen.current &&
            (Math.abs(event.deltaX) < WHEEL_MIN_OPEN_DELTA_X ||
              performance.now() - lastScrollAt < SCROLL_MOMENTUM_LOCKOUT_MS)) ||
          Math.abs(event.deltaX) <= Math.max(1, Math.abs(event.deltaY) * ratio) ||
          (wasOpen.current ? event.deltaX < 0 : event.deltaX > 0)
        ) return;
        begin(event, "wheel", null, event.clientX, event.clientY);
        wheelTravel = 0;
      }
      const current: Gesture | null = gesture;
      if (!current || current.input !== "wheel") return;
      if (domBlocked(semantic) || current.surface.closest("[inert], [hidden]")) { cancel(); return; }
      event.preventDefault();
      event.stopPropagation();
      wheelTravel -= event.deltaX;
      if (current.axis !== "horizontal") { current.axis = "horizontal"; present(current); }
      writer.schedule(trackedDistance(current.distance + wheelTravel, current.width));
      window.clearTimeout(wheelTimer);
      wheelTimer = window.setTimeout(() => {
        if (gesture !== current) return;
        const travel = current.initialOpen ? -wheelTravel : wheelTravel;
        const commit = travel >= COMMIT_DISTANCE && !domBlocked(semantic);
        settle(current, commit ? !current.initialOpen : current.initialOpen, commit);
      }, TRACKPAD_IDLE_MS);
    };
    const move = (event: TouchEvent) => {
      if (!gesture) return;
      if (event.touches.length !== 1) { cancel(); return; }
      if (gesture.input === "pointer") {
        // Pointermove cannot cancel native touch scroll/overscroll; prevent default here once horizontal axis locks.
        if (gesture.axis === "horizontal") {
          if (event.cancelable) event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (gesture.input !== "touch") return;
      const touch = Array.from(event.touches).find(point => point.identifier === gesture?.identifier);
      if (!touch) { cancel(); return; }
      trackMove(event, touch.clientX, touch.clientY);
    };
    const end = (event: TouchEvent) => {
      if (!gesture || gesture.input !== "touch") return;
      const touch = Array.from(event.changedTouches).find(point => point.identifier === gesture?.identifier);
      if (!touch) { cancel(); return; }
      finishDrag(event, touch.clientX, touch.clientY);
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
      window.clearTimeout(wheelTimer);
      generation += 1;
      writer.cancel();
      stopSpring();
      if (gesture) clear(gesture);
      if (settling) clear(settling);
      gesture = null; settling = null; releaseNativeShell();
    };
    const passiveOptions = { passive: true } as const;
    const nonPassiveOptions = { passive: false } as const;
    surface.addEventListener("scroll", onSurfaceScroll, { capture: true, passive: true });
    const surfaces = [surface, semantic, scrim];
    for (const node of surfaces) {
      node.addEventListener("wheel", wheel, nonPassiveOptions);
      node.addEventListener("pointerdown", pointerStart, passiveOptions);
      node.addEventListener("touchstart", start, passiveOptions);
      node.addEventListener("touchmove", move, nonPassiveOptions);
      node.addEventListener("touchend", end, passiveOptions);
      node.addEventListener("touchcancel", cancel, passiveOptions);
      node.addEventListener("click", click, true);
    }
    window.addEventListener("pointermove", pointerMove, { capture: true, passive: true });
    window.addEventListener("pointerup", pointerEnd, { capture: true, passive: true });
    window.addEventListener("pointercancel", pointerCancel, { capture: true });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("resize", resized);
    window.addEventListener("blur", cancel);
    return () => {
      window.clearTimeout(wheelTimer);
      generation += 1;
      writer.cancel();
      stopSpring();
      if (gesture) clear(gesture);
      if (settling) clear(settling);
      reconcile.current = null;
      releaseNativeShell();
      surface.removeEventListener("scroll", onSurfaceScroll, true);
      for (const node of surfaces) {
        node.removeEventListener("wheel", wheel);
        node.removeEventListener("pointerdown", pointerStart);
        node.removeEventListener("touchstart", start);
        node.removeEventListener("touchmove", move);
        node.removeEventListener("touchend", end);
        node.removeEventListener("touchcancel", cancel);
        node.removeEventListener("click", click, true);
      }
      window.removeEventListener("pointermove", pointerMove, true);
      window.removeEventListener("pointerup", pointerEnd, true);
      window.removeEventListener("pointercancel", pointerCancel, true);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("resize", resized);
      window.removeEventListener("blur", cancel);
    };
  }, [enabled, presentationKey, surfaceRef, drawerRef, motionRef, scrimRef, interfaceRevision]);
  return null;
}
