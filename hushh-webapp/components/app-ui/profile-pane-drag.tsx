"use client";
import { appHaptic } from "@/lib/capacitor/app-haptics";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useNativeNavigationBlocked } from "@/lib/capacitor/native-navigation";
import { isSessionChromeSuppressed } from "@/lib/auth/use-session-chrome-suppression";
import { createPointerVelocityTracker } from "@/lib/motion/closed-form-spring";
import { renderedDrawerOffset } from "./drawer-motion";

type PullMode = "drawer" | "subscreen";
type Pull = {
  id: number;
  x: number;
  y: number;
  time: number;
  width: number;
  offset: number;
  engaged: boolean;
  mode: PullMode;
  activeScreen: HTMLElement | null;
  parentScreen: HTMLElement | null;
};

const SUBSCREEN_LEFT_EDGE_PX = 40;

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
  const [dragging, setDragging] = useState(false);
  useNativeNavigationBlocked(dragging, "profile-drag");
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
    const cancelSettlement = () => {
      generation += 1;
      window.clearTimeout(timer);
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
        panel.removeAttribute("data-profile-pull"); scrim.removeAttribute("data-profile-pull");
      }
      for (const property of ["transform", "transition", "transition-duration", "transition-timing-function", "will-change", "--profile-pull-x"]) panel.style.removeProperty(property);
      for (const property of ["opacity", "transition", "transition-duration", "transition-timing-function", "will-change", "--profile-pull-opacity"]) scrim.style.removeProperty(property);
      settling = false;
      setDragging(false);
    };
    const restore = (releaseVelocityPxPerSec = 0) => {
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
            setDragging(false);
          }
        }, durationMs + 15);
        return;
      }
      const startOffset = Math.max(0, Math.min(width, renderedDrawerOffset(panel)));
      cancelSettlement();
      const currentGeneration = generation;
      settling = true;
      panel.dataset.profilePull = "drag";
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const durationMs = 180;
      const normSlope = startOffset > 2
        ? Math.min(1.04, Math.max(0.55, 0.18 * ((Math.abs(releaseVelocityPxPerSec) * (durationMs / 1000)) / startOffset)))
        : 1;
      const curve = `cubic-bezier(0.18, ${normSlope.toFixed(3)}, 0.3, 1)`;
      panel.dataset.profilePull = "settle";
      scrim.dataset.profilePull = "settle";
      panel.style.setProperty("transition-duration", reduced ? "0ms" : `${durationMs}ms`, "important");
      panel.style.setProperty("transition-timing-function", curve, "important");
      scrim.style.setProperty("transition-duration", reduced ? "0ms" : `${durationMs}ms`, "important");
      scrim.style.setProperty("transition-timing-function", curve, "important");
      panel.style.setProperty("--profile-pull-x", "0px");
      panel.style.transform = "translate3d(0px, 0, 0)";
      scrim.style.opacity = "1";
      scrim.style.setProperty("--profile-pull-opacity", "1");
      if (reduced) {
        clear();
        return;
      }
      timer = window.setTimeout(() => {
        if (generation === currentGeneration) clear();
      }, durationMs + 10);
    };
    reconcile.current = (nextOpen) => {
      if (nextOpen) {
        if (pull?.engaged || settling) restore();
        else { cancelSettlement(); clear(); }
        return;
      }
      cancelSettlement();
      if (panel.dataset.profilePull === "exit") return;
      if (!pull?.engaged && !settling) return;
      if (pull?.mode === "subscreen") {
        clearSubscreenStyles(pull.activeScreen, pull.parentScreen);
        pull = null;
        setDragging(false);
        return;
      }
      // Close may interrupt spring-back, after the pointer was cleared. Exit
      // from the rendered position rather than suppressing the exit animation.
      const offset = Math.max(0, Math.min(panel.offsetWidth, renderedDrawerOffset(panel)));
      panel.style.setProperty("--profile-pull-x", `${offset}px`);
      scrim.style.setProperty("--profile-pull-opacity", String(1 - offset / Math.max(1, panel.offsetWidth)));
      panel.style.removeProperty("transition");
      scrim.style.removeProperty("transition");
      pull = null;
      settling = true;
      panel.dataset.profilePull = "exit";
      scrim.dataset.profilePull = "exit";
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
      const mode: PullMode = wantsSubscreenPop && stackPair.activeScreen ? "subscreen" : "drawer";
      const offset = mode === "drawer" ? Math.min(panel.offsetWidth, Math.max(0, renderedDrawerOffset(panel))) : 0;
      cancelSettlement();
      settling = false;
      velocityTracker.reset(touch.clientX, event.timeStamp);
      pull = {
        id: touch.identifier,
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
        width: panel.offsetWidth,
        offset,
        engaged: offset > 0,
        mode,
        activeScreen: stackPair.activeScreen,
        parentScreen: stackPair.parentScreen,
      };
      if (pull.engaged && mode === "drawer") {
        panel.style.transition = "none"; scrim.style.transition = "none";
        panel.style.transform = `translate3d(${offset}px, 0, 0)`;
        panel.dataset.profilePull = "drag";
        panel.style.setProperty("--profile-pull-x", `${offset}px`);
        scrim.style.opacity = String(1 - offset / pull.width);
        scrim.style.setProperty("--profile-pull-opacity", scrim.style.opacity);
        setDragging(true);
      }
    };
    const move = (event: TouchEvent) => {
      if (!pull) return;
      const touch = Array.from(event.touches).find(point => point.identifier === pull?.id);
      if (!touch || event.touches.length !== 1 || blocked()) { restore(0); return; }
      const dx = touch.clientX - pull.x;
      const dy = touch.clientY - pull.y;
      if (!pull.engaged) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
        if (dx <= 0 || dx <= Math.abs(dy) * 1.45) { pull = null; return; }
        pull.engaged = true;
        setDragging(true);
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
      const distance = Math.min(pull.width, Math.max(0, pull.offset + dx));
      if (pull.mode === "subscreen") {
        const progress = distance / Math.max(1, pull.width);
        if (pull.activeScreen) {
          pull.activeScreen.style.transform = `translate3d(${distance}px, 0, 0)`;
        }
        if (pull.parentScreen) {
          const parallaxPx = -0.28 * (pull.width - distance);
          pull.parentScreen.style.transform = `translate3d(${parallaxPx}px, 0, 0)`;
          pull.parentScreen.style.opacity = String(0.55 + 0.45 * progress);
        }
      } else {
        panel.style.setProperty("--profile-pull-x", `${distance}px`);
        panel.style.transform = `translate3d(${distance}px, 0, 0)`;
        scrim.style.opacity = String(1 - distance / pull.width);
        scrim.style.setProperty("--profile-pull-opacity", scrim.style.opacity);
      }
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
          setDragging(false);
        }, popDurationMs + 25);
        return;
      }
      const exitWidth = pull.width;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const exitDurationMs = reduced ? 0 : 200;
      pull = null;
      settling = true;
      panel.dataset.profilePull = "exit";
      scrim.dataset.profilePull = "exit";
      panel.style.setProperty("transition-duration", `${exitDurationMs}ms`, "important");
      panel.style.setProperty("transition-timing-function", "cubic-bezier(0.22, 1, 0.36, 1)", "important");
      scrim.style.setProperty("transition-duration", `${exitDurationMs}ms`, "important");
      scrim.style.setProperty("transition-timing-function", "cubic-bezier(0.22, 1, 0.36, 1)", "important");
      panel.style.transform = `translate3d(${exitWidth}px, 0, 0)`;
      scrim.style.opacity = "0";
      appHaptic("selection");
      owner.current.onClose(); // Once, through the existing controlled Sheet.
      timer = window.setTimeout(() => {
        clear(false);
      }, exitDurationMs + 20);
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
