"use client";
import { appHaptic } from "@/lib/capacitor/app-haptics";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useNativeNavigationBlocked } from "@/lib/capacitor/native-navigation";
import { isSessionChromeSuppressed } from "@/lib/auth/use-session-chrome-suppression";
import { createPointerVelocityTracker } from "@/lib/motion/closed-form-spring";
import { renderedDrawerOffset } from "./drawer-motion";

type Pull = { id: number; x: number; y: number; time: number; width: number; offset: number; engaged: boolean };

/** A presentation-only rightward pull. The existing Sheet keeps modal, focus,
 * route and native-overlay ownership; only its owner may commit dismissal. */
export function ProfilePaneDrag({ open, presentationKey, panelRef, semanticRef = panelRef, scrimRef, onClose }: {
  open: boolean;
  presentationKey?: string;
  panelRef: RefObject<HTMLDivElement | null>;
  semanticRef?: RefObject<HTMLDivElement | null>;
  scrimRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  useNativeNavigationBlocked(dragging, "profile-drag");
  const owner = useRef({ open, onClose });
  const reconcile = useRef<((open: boolean) => void) | null>(null);
  useLayoutEffect(() => {
    const previousOpen = owner.current.open;
    owner.current = { open, onClose };
    if (previousOpen !== open) reconcile.current?.(open);
  }, [open, onClose]);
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
      const engaged = pull?.engaged || settling;
      const width = pull?.width ?? Math.max(1, panel.offsetWidth);
      pull = null;
      if (!engaged) return;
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
      if (blocked() || !target || !panel.contains(target) || target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [inert], [hidden], .profile-pane-close, [aria-label="Close Profile"], [aria-label="Back"], [data-no-profile-swipe], [data-no-route-swipe], [data-swipe-views-horizontal-scroll], [data-slot="carousel"], [data-slot="slider"], [role="slider"]',
      ) || window.getSelection()?.toString()) return;
      for (let node: Element | null = target; node; node = node.parentElement) {
        if (["auto", "scroll"].includes(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 4) return;
        if (node === panel) break;
      }
      const touch = event.touches[0];
      if (!touch || panel.offsetWidth <= 0 || touch.clientX <= 28) return;
      const offset = Math.min(panel.offsetWidth, Math.max(0, renderedDrawerOffset(panel)));
      cancelSettlement();
      settling = false;
      velocityTracker.reset(touch.clientX, event.timeStamp);
      pull = { id: touch.identifier, x: touch.clientX, y: touch.clientY, time: event.timeStamp, width: panel.offsetWidth, offset, engaged: offset > 0 };
      if (pull.engaged) {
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
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        if (dx <= 0 || dx <= Math.abs(dy) * 1.12) { pull = null; return; }
        pull.engaged = true;
        setDragging(true);
        panel.dataset.profilePull = "drag";
        scrim.dataset.profilePull = "drag";
        panel.style.transition = "none";
        scrim.style.transition = "none";
        panel.style.willChange = "transform";
        scrim.style.willChange = "opacity";
      }
      velocityTracker.push(touch.clientX, event.timeStamp);
      const distance = Math.min(pull.width, Math.max(0, pull.offset + dx));
      panel.style.setProperty("--profile-pull-x", `${distance}px`);
      panel.style.transform = `translate3d(${distance}px, 0, 0)`;
      scrim.style.opacity = String(1 - distance / pull.width);
      scrim.style.setProperty("--profile-pull-opacity", scrim.style.opacity);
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
      const commit = !blocked() && dx > Math.abs(dy) * 1.12 &&
        (dx >= 72 || projectedOffset >= pull.width * 0.48 || (dx >= 16 && effectiveVelocity >= 0.42));
      event.stopPropagation();
      suppressClickUntil = performance.now() + 500;
      if (!commit) { restore(instantVx); return; }
      const exitWidth = pull.width;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const exitDurationMs = reduced ? 0 : 210;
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
    panel.addEventListener("touchstart", start, options);
    panel.addEventListener("touchmove", move, options);
    panel.addEventListener("touchend", end, options);
    panel.addEventListener("touchcancel", onCancel, options);
    panel.addEventListener("click", click, true);
    window.addEventListener("blur", onCancel);
    document.addEventListener("visibilitychange", onCancel);
    const resized = () => { if (pull && panel.offsetWidth !== pull.width) restore(0); };
    window.addEventListener("resize", resized);
    return () => {
      cancelSettlement();
      reconcile.current = null;
      // A location-only change is not a new outer presentation. Removing the
      // settled marker here replays entry motion on the still-open pane.
      clear(owner.current.open && panel.isConnected);
      panel.removeEventListener("touchstart", start);
      panel.removeEventListener("touchmove", move);
      panel.removeEventListener("touchend", end);
      panel.removeEventListener("touchcancel", onCancel);
      panel.removeEventListener("click", click, true);
      window.removeEventListener("blur", onCancel);
      document.removeEventListener("visibilitychange", onCancel);
      window.removeEventListener("resize", resized);
    };
  }, [presentationKey, panelRef, semanticRef, scrimRef]);
  return null;
}
