"use client";
import { appHaptic } from "@/lib/capacitor/app-haptics";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { acquireNativeNavigationBlock } from "@/lib/capacitor/native-navigation";
import { isSessionChromeSuppressed } from "@/lib/auth/use-session-chrome-suppression";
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
  surfaceSpringRunning,
} from "@hushh/morphy/physics/gesture-frame";
import { landSidePaneClosed, renderedDrawerOffset } from "./drawer-motion";

type PullMode = "drawer" | "subscreen";
type Pull = {
  id: number;
  x: number;
  y: number;
  time: number;
  width: number;
  /** Offset that pushes the panel's leading edge fully off screen. */
  closedOffset: number;
  offset: number;
  /** Last offset written to the panel (the drawn position). */
  offsetDrawn: number;
  /** Signed finger travel spent recognising the pull; tracking starts after it. */
  slop: number;
  engaged: boolean;
  mode: PullMode;
  activeScreen: HTMLElement | null;
  parentScreen: HTMLElement | null;
};

const SUBSCREEN_LEFT_EDGE_PX = 40;
const AXIS_LOCK_PX = 10;

/** Rightward pull from open: resist left of the open position, clamp past closed. */
function trackedOffset(raw: number, width: number): number {
  if (raw >= 0) return Math.min(width, raw);
  // Leftward past open is a short UIScrollView-style resistance.
  const overshoot = -raw;
  return -(1 - 1 / ((overshoot * 0.55) / 24 + 1)) * 24;
}

/** A presentation-only rightward pull. The existing Sheet keeps modal, focus,
 * route and native-overlay ownership; only its owner may commit dismissal.
 * When `canGoBack` is true inside a nested Profile sub-screen, a left-edge pull
 * pops one sub-screen back 1:1 while a mid-body or scrim pull closes the drawer. */
export function ProfilePaneDrag({
  open,
  canGoBack = false,
  onBack,
  presentationKey,
  panelRef,
  semanticRef = panelRef,
  scrimRef,
  onClose,
}: {
  open: boolean;
  canGoBack?: boolean;
  onBack?: () => void;
  presentationKey?: string;
  panelRef: RefObject<HTMLDivElement | null>;
  semanticRef?: RefObject<HTMLDivElement | null>;
  scrimRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const owner = useRef({ open, canGoBack, onBack, onClose });
  const reconcile = useRef<((open: boolean) => void) | null>(null);
  useLayoutEffect(() => {
    const previousOpen = owner.current.open;
    owner.current = { open, canGoBack, onBack, onClose };
    if (previousOpen !== open) reconcile.current?.(open);
  }, [open, canGoBack, onBack, onClose]);
  useEffect(() => {
    const panel = panelRef.current;
    const semantic = semanticRef.current;
    const scrim = scrimRef.current;
    if (!panel || !semantic || !scrim) return;
    let pull: Pull | null = null;
    let settling = false;
    let timer = 0;
    const velocityTracker = createPointerVelocityTracker();
    let generation = 0;
    let spring: SpringDriverHandle | null = null;
    let exiting = false;
    let cancelBlockSchedule: (() => void) | null = null;
    let releaseBlock: (() => void) | null = null;
    // Native shell isolation is bookkeeping, not motion: claim it after the
    // first moved frame is on screen, release it once the pane rests.
    const isolateNativeShell = () => {
      if (releaseBlock || cancelBlockSchedule) return;
      cancelBlockSchedule = afterNextPaint(() => {
        cancelBlockSchedule = null;
        releaseBlock = acquireNativeNavigationBlock("profile-drag");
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
    const cancelSettlement = () => {
      generation += 1;
      window.clearTimeout(timer);
    };
    const coverage = (offset: number, width: number) =>
      String(Math.min(1, Math.max(0, 1 - offset / Math.max(1, width))));
    // The only per-frame writes during a pull.
    const drawPull = (current: Pull, offset: number) => {
      if (current.mode === "subscreen") {
        const distance = Math.max(0, offset);
        const progress = distance / Math.max(1, current.width);
        if (current.activeScreen) current.activeScreen.style.transform = `translate3d(${distance}px, 0, 0)`;
        if (current.parentScreen) {
          current.parentScreen.style.transform = `translate3d(${-0.28 * (current.width - distance)}px, 0, 0)`;
          current.parentScreen.style.opacity = String(0.55 + 0.45 * progress);
        }
        return;
      }
      current.offsetDrawn = offset;
      panel.style.transform = `translate3d(${offset}px, 0, 0)`;
      scrim.style.opacity = coverage(offset, current.width);
    };
    const writer = createFrameWriter((offset) => { if (pull) drawPull(pull, offset); });
    /** One spring for spring-back, dismissal and re-grab, seeded with the finger. */
    const springPanel = (from: number, to: number, width: number, velocity: number, done: () => void) => {
      stopSpring();
      panel.dataset.profilePull = "spring";
      scrim.dataset.profilePull = "spring";
      panel.style.transition = "none";
      scrim.style.transition = "none";
      panel.style.willChange = "transform";
      scrim.style.willChange = "opacity";
      // Reduce Motion finishes inside the call, before a const would be assigned.
      let handle: SpringDriverHandle | null = null;
      handle = runCompositorSpring({
        tracks: [
          { element: panel, property: "transform", format: (value) => `translate3d(${value}px, 0, 0)` },
          { element: scrim, property: "opacity", format: (value) => coverage(value, width) },
        ],
        from,
        to,
        options: { ...SPRING_PRESETS.drawer, initialVelocity: velocity },
        onComplete: () => {
          if (spring !== handle && spring !== null) return;
          spring = null;
          if (handle) releaseSurfaceSpring(panel, handle);
          done();
        },
      });
      if (handle.getState().running) {
        spring = handle;
        claimSurfaceSpring(panel, handle);
      }
    };
    let suppressClickUntil = 0;
    const clearSubscreenStyles = (activeNode: HTMLElement | null, parentNode: HTMLElement | null) => {
      for (const node of [activeNode, parentNode]) {
        if (!node) continue;
        for (const prop of ["transform", "opacity", "transition", "will-change"]) {
          node.style.removeProperty(prop);
        }
      }
    };
    const resolveStackPair = (): { activeScreen: HTMLElement | null; parentScreen: HTMLElement | null } => {
      const screens = Array.from(panel.querySelectorAll<HTMLElement>("[data-profile-stack-screen]"));
      const activeIdx = screens.findIndex((node) => node.getAttribute("data-profile-stack-active") === "true");
      if (activeIdx <= 0) return { activeScreen: null, parentScreen: null };
      return {
        activeScreen: screens[activeIdx] ?? null,
        parentScreen: screens[activeIdx - 1] ?? null,
      };
    };
    const blocked = () => !owner.current.open || isSessionChromeSuppressed() ||
      document.visibilityState === "hidden" || Boolean(document.querySelector("html.kb-open")) ||
      Array.from(document.querySelectorAll(
        '[data-slot="dialog-content"][data-state="open"], [data-slot="sheet-content"][data-state="open"], [data-slot="alert-dialog-content"][data-state="open"], [data-slot="popover-content"][data-state="open"], [data-slot="dropdown-menu-content"][data-state="open"], [data-slot="command"]',
      )).some(node => node !== semantic);
    const clear = (retainOpen = true) => {
      // Removing the suppression marker while still open restarts the CSS
      // entry animation. A cancelled pull must stay at its settled endpoint.
      if (retainOpen && owner.current.open) {
        panel.dataset.profilePull = "settled"; scrim.dataset.profilePull = "settled";
      } else {
        // Only a pull or its spring moved the pane; a CSS exit must finish itself.
        if (["drag", "spring"].includes(panel.dataset.profilePull ?? "")) landSidePaneClosed(panel, scrim);
        panel.removeAttribute("data-profile-pull"); scrim.removeAttribute("data-profile-pull");
      }
      for (const property of ["transform", "transition", "transition-duration", "transition-timing-function", "will-change", "--profile-pull-x"]) panel.style.removeProperty(property);
      for (const property of ["opacity", "transition", "transition-duration", "transition-timing-function", "will-change", "--profile-pull-opacity"]) scrim.style.removeProperty(property);
      settling = false;
      exiting = false;
      releaseNativeShell();
    };
    const restore = (releaseVelocityPxPerSec = 0) => {
      writer.flush();
      const currentPull = pull;
      const engaged = currentPull?.engaged || settling;
      const width = currentPull?.width ?? Math.max(1, panel.offsetWidth);
      pull = null;
      if (!engaged) return;
      if (currentPull?.mode === "subscreen") {
        cancelSettlement();
        const currentGeneration = generation;
        const { activeScreen, parentScreen } = currentPull;
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const durationMs = reduced ? 0 : 170;
        if (activeScreen) {
          activeScreen.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
          activeScreen.style.transform = "translateX(0%)";
        }
        if (parentScreen) {
          parentScreen.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
          parentScreen.style.transform = "translateX(-100%)";
          parentScreen.style.opacity = "0";
        }
        timer = window.setTimeout(() => {
          if (generation === currentGeneration) {
            clearSubscreenStyles(activeScreen, parentScreen);
            releaseNativeShell();
          }
        }, durationMs + 15);
        return;
      }
      const running = stopSpring();
      const startOffset = running ?? Math.max(-width, Math.min(width, currentPull?.offsetDrawn ?? renderedDrawerOffset(panel)));
      cancelSettlement();
      settling = true;
      exiting = false;
      springPanel(startOffset, 0, width, releaseVelocityPxPerSec, () => clear());
    };
    reconcile.current = (nextOpen) => {
      if (nextOpen) {
        if (pull?.engaged || settling) restore();
        // An opening pull's spring (Profile preview) still owns the panel and settles it.
        else if (!surfaceSpringRunning(panel)) { cancelSettlement(); clear(); }
        return;
      }
      cancelSettlement();
      if (exiting) return;
      if (!pull?.engaged && !settling) return;
      if (pull?.mode === "subscreen") {
        clearSubscreenStyles(pull.activeScreen, pull.parentScreen);
        pull = null;
        releaseNativeShell();
        return;
      }
      // Close may interrupt spring-back, after the pointer was cleared. Exit
      // from the rendered position rather than suppressing the exit animation.
      writer.flush();
      const width = Math.max(1, pull?.width ?? panel.offsetWidth);
      const closedOffset = pull?.closedOffset ?? width;
      const running = stopSpring();
      const offset = running ?? Math.max(0, Math.min(width, pull?.offsetDrawn ?? renderedDrawerOffset(panel)));
      pull = null;
      settling = true;
      exiting = true;
      springPanel(offset, closedOffset, width, 0, () => clear(false));
    };
    const start = (event: TouchEvent) => {
      suppressClickUntil = 0;
      if (event.touches.length !== 1) { restore(); return; }
      const target = event.target instanceof Element ? event.target : null;
      const onScrim = target === scrim || Boolean(target && scrim.contains(target));
      const onPanel = Boolean(target && panel.contains(target));
      if (blocked() || !target || (!onPanel && !onScrim) || (onPanel && target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [inert], [hidden], .profile-pane-close, [aria-label="Close Profile"], [aria-label="Back"], [aria-label="Back in Profile"], [data-no-profile-swipe], [data-no-route-swipe], [data-swipe-views-horizontal-scroll], [data-slot="carousel"], [data-slot="slider"], [role="slider"]',
      )) || window.getSelection()?.toString()) return;
      if (onPanel) {
        for (let node: Element | null = target; node; node = node.parentElement) {
          if (["auto", "scroll"].includes(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 4) return;
          if (node === panel) break;
        }
      }
      const touch = event.touches[0];
      if (!touch || panel.offsetWidth <= 0) return;
      // A running spring (ours, or the opening pull's) stops where it is drawn.
      const caught = stopSpring() ?? interruptSurfaceSpring(panel);
      if (caught !== null) exiting = false;
      const panelRect = panel.getBoundingClientRect();
      const localPanelX = touch.clientX - panelRect.left;
      const wantsSubscreenPop =
        onPanel &&
        owner.current.canGoBack &&
        Boolean(owner.current.onBack) &&
        localPanelX >= 0 &&
        localPanelX <= SUBSCREEN_LEFT_EDGE_PX;
      if (!wantsSubscreenPop && touch.clientX <= 28) return;
      const stackPair = wantsSubscreenPop ? resolveStackPair() : { activeScreen: null, parentScreen: null };
      const mode: PullMode = caught === null && wantsSubscreenPop && stackPair.activeScreen ? "subscreen" : "drawer";
      const offset = mode === "drawer"
        ? Math.min(panel.offsetWidth, Math.max(0, caught ?? renderedDrawerOffset(panel)))
        : 0;
      cancelSettlement();
      settling = false;
      writer.cancel();
      velocityTracker.reset(touch.clientX, event.timeStamp);
      const width = panel.offsetWidth;
      pull = {
        id: touch.identifier,
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
        width,
        // Push the leading edge past the screen edge, not merely one width.
        closedOffset: Math.max(width, window.innerWidth - (panelRect.left - offset)),
        offset,
        offsetDrawn: offset,
        slop: 0,
        engaged: offset > 0,
        mode,
        activeScreen: stackPair.activeScreen,
        parentScreen: stackPair.parentScreen,
      };
      if (pull.engaged && mode === "drawer") {
        panel.style.transition = "none"; scrim.style.transition = "none";
        panel.dataset.profilePull = "drag";
        scrim.dataset.profilePull = "drag";
        drawPull(pull, offset);
        isolateNativeShell();
      }
    };
    const move = (event: TouchEvent) => {
      if (!pull) return;
      const touch = Array.from(event.touches).find(point => point.identifier === pull?.id);
      // Cheap ownership checks only: no document query or layout read per move.
      if (!touch || event.touches.length !== 1 || !owner.current.open) { restore(0); return; }
      const dx = touch.clientX - pull.x;
      const dy = touch.clientY - pull.y;
      if (!pull.engaged) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < AXIS_LOCK_PX) return;
        if (dx <= 0 || dx <= Math.abs(dy) * 1.45 || blocked()) { pull = null; return; }
        pull.engaged = true;
        // Track from the recognised point: the slop is not replayed as a jump.
        pull.slop = AXIS_LOCK_PX;
        isolateNativeShell();
        if (pull.mode === "subscreen") {
          if (pull.activeScreen) {
            pull.activeScreen.style.transition = "none";
            pull.activeScreen.style.willChange = "transform";
          }
          if (pull.parentScreen) {
            pull.parentScreen.style.transition = "none";
            pull.parentScreen.style.willChange = "transform, opacity";
            pull.parentScreen.style.opacity = "1";
          }
        } else {
          panel.dataset.profilePull = "drag";
          scrim.dataset.profilePull = "drag";
          panel.style.transition = "none";
          scrim.style.transition = "none";
          panel.style.willChange = "transform";
          scrim.style.willChange = "opacity";
        }
      }
      velocityTracker.push(touch.clientX, event.timeStamp);
      writer.schedule(trackedOffset(pull.offset + dx - pull.slop, pull.width));
      suppressClickUntil = performance.now() + 500;
      event.stopPropagation();
    };
    const end = (event: TouchEvent) => {
      if (!pull) return;
      const touch = Array.from(event.changedTouches).find(point => point.identifier === pull?.id);
      if (!pull.engaged || !touch) { restore(0); return; }
      velocityTracker.push(touch.clientX, event.timeStamp);
      const dx = touch.clientX - pull.x;
      const dy = touch.clientY - pull.y;
      const instantVx = velocityTracker.velocityPxPerSec(event.timeStamp);
      const avgVelocity = dx / Math.max(1, event.timeStamp - pull.time);
      const effectiveVelocity = Math.max(avgVelocity, instantVx / 1000);
      // Apple exponential momentum projection (decelerationRate = 0.992 for drawers)
      const projectedOffset = pull.offset + dx + ((Math.max(0, instantVx) / 1000) * 0.992) / (1 - 0.992);
      const commit = !blocked() && dx > Math.abs(dy) * 1.35 &&
        (dx >= 72 || projectedOffset >= pull.width * 0.46 || (dx >= 24 && effectiveVelocity >= 0.45));
      event.stopPropagation();
      suppressClickUntil = performance.now() + 500;
      writer.flush();
      if (!commit) { restore(instantVx); return; }
      if (pull.mode === "subscreen") {
        const currentPull = pull;
        pull = null;
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const popDurationMs = reduced ? 0 : 180;
        if (currentPull.activeScreen) {
          currentPull.activeScreen.style.transition = `transform ${popDurationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
          currentPull.activeScreen.style.transform = `translate3d(${currentPull.width}px, 0, 0)`;
        }
        if (currentPull.parentScreen) {
          currentPull.parentScreen.style.transition = `transform ${popDurationMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${popDurationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
          currentPull.parentScreen.style.transform = "translate3d(0px, 0, 0)";
          currentPull.parentScreen.style.opacity = "1";
        }
        appHaptic("selection");
        owner.current.onBack?.();
        timer = window.setTimeout(() => {
          clearSubscreenStyles(currentPull.activeScreen, currentPull.parentScreen);
          releaseNativeShell();
        }, popDurationMs + 25);
        return;
      }
      const released = pull;
      pull = null;
      settling = true;
      exiting = true;
      // Dismissal continues the finger: same spring, seeded with its velocity.
      springPanel(released.offsetDrawn, released.closedOffset, released.width, instantVx, () => clear(false));
      appHaptic("selection");
      owner.current.onClose(); // Once, through the existing controlled Sheet.
    };
    const click = (event: MouseEvent) => {
      if (event.detail !== 0 && performance.now() < suppressClickUntil) {
        event.preventDefault(); event.stopPropagation();
      }
    };
    const onCancel = () => restore(0);
    const options = { passive: true } as const;
    const surfaces = [panel, scrim];
    for (const surface of surfaces) {
      surface.addEventListener("touchstart", start, options);
      surface.addEventListener("touchmove", move, options);
      surface.addEventListener("touchend", end, options);
      surface.addEventListener("touchcancel", onCancel, options);
      surface.addEventListener("click", click, true);
    }
    window.addEventListener("blur", onCancel);
    document.addEventListener("visibilitychange", onCancel);
    const resized = () => { if (pull && panel.offsetWidth !== pull.width) restore(0); };
    window.addEventListener("resize", resized);
    return () => {
      cancelSettlement();
      writer.cancel();
      stopSpring();
      reconcile.current = null;
      if (pull?.mode === "subscreen") {
        clearSubscreenStyles(pull.activeScreen, pull.parentScreen);
      }
      // A location-only change is not a new outer presentation. Removing the
      // settled marker here replays entry motion on the still-open pane.
      clear(owner.current.open && panel.isConnected);
      for (const surface of surfaces) {
        surface.removeEventListener("touchstart", start);
        surface.removeEventListener("touchmove", move);
        surface.removeEventListener("touchend", end);
        surface.removeEventListener("touchcancel", onCancel);
        surface.removeEventListener("click", click, true);
      }
      window.removeEventListener("blur", onCancel);
      document.removeEventListener("visibilitychange", onCancel);
      window.removeEventListener("resize", resized);
    };
  }, [presentationKey, panelRef, semanticRef, scrimRef]);
  return null;
}
