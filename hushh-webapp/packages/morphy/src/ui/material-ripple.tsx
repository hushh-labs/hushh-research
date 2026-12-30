"use client";

/**
 * Lightweight 0ms GPU-composited Ripple for Morphy-UX
 *
 * Replaces @material/web Lit <md-ripple> (150ms touch delay + 7 capture
 * listeners + per-button documentElement MutationObserver) with a zero-observer,
 * 0ms pointerdown GPU-composited radial wave inside <md-ripple>.
 *
 * Features:
 * - 0ms synchronous pointerdown wave on transform + opacity only
 * - Cancels cleanly when pointer drifts > 8px (scroll gesture) or on cancel
 * - Zero documentElement MutationObservers (dark mode uses CSS cascade)
 * - Reduced motion: opacity-only flat press layer with zero scale/growth
 */

import React, { useCallback } from "react";
import { cn } from "@/lib/utils";
import { isMotionActive, springLinearEasing, SPRING_PRESETS } from "../physics/closed-form-spring";
import { type ColorVariant, type ComponentEffect } from "./types";

interface MdRipple extends HTMLElement {
  disabled: boolean;
  attachedTo?: HTMLElement | null;
  attach?: (control: HTMLElement) => void;
  detach?: () => void;
  suspend?: () => void;
  resume?: () => void;
}

const INTERACTIVE_CONTROL_SELECTOR = [
  "button",
  "a[href]",
  "input[type='button']",
  "input[type='submit']",
  "input[type='reset']",
  "[role='button']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='option']",
  "[role='radio']",
  "[role='switch']",
  "[role='checkbox']",
].join(", ");

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const FLAT_PRESS_FADE_MS = 100;
const SCROLL_CANCEL_DISTANCE_PX = 8;
const CENTER_PRESS = springLinearEasing(SPRING_PRESETS.press);
const RIPPLE_EXPAND_MS = 220;
const RIPPLE_FADE_OUT_MS = 140;
const RIPPLE_CANCEL_FADE_MS = 90;

const RIPPLE_SHADOW_CSS = `
:host {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  overflow: hidden;
  border-radius: inherit;
  pointer-events: none;
  contain: strict;
}
.surface {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  pointer-events: none;
}
.surface::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  pointer-events: none;
  background-color: var(--morphy-ripple-hover-ink, var(--md-ripple-hover-color, currentColor));
  opacity: 0;
  transition: opacity 100ms linear;
}
.surface.hovered::before {
  opacity: var(--md-ripple-hover-opacity, 0.04);
}
.wave {
  position: absolute;
  left: 0;
  top: 0;
  width: var(--ripple-size, 100%);
  height: var(--ripple-size, 100%);
  border-radius: 9999px;
  pointer-events: none;
  background: radial-gradient(
    closest-side,
    var(--morphy-ripple-pressed-ink, var(--md-ripple-pressed-color, currentColor)) max(calc(100% - 24px), 65%),
    transparent 100%
  );
  opacity: 0;
  transform: translate3d(var(--ripple-x, 0px), var(--ripple-y, 0px), 0) scale3d(0.2, 0.2, 1);
}
`;

function ensureLightweightRippleElement(): void {
  if (typeof window === "undefined" || typeof HTMLElement === "undefined") {
    return;
  }
  if (customElements.get("md-ripple")) {
    return;
  }

  class MorphyGpuRippleElement extends HTMLElement implements MdRipple {
    attachedTo: HTMLElement | null = null;
    private isDisabled = false;
    private suspended = true;
    private surfaceEl: HTMLDivElement;
    private waveEl: HTMLSpanElement;
    private activePointerId: number | null = null;
    private startX = 0;
    private startY = 0;
    private expandAnim: Animation | null = null;
    private fadeAnim: Animation | null = null;
    private fadeTimer: number | null = null;

    constructor() {
      super();
      const root = this.attachShadow({ mode: "open" });
      const styleEl = document.createElement("style");
      styleEl.textContent = RIPPLE_SHADOW_CSS;
      const surface = document.createElement("div");
      surface.className = "surface";
      const wave = document.createElement("span");
      wave.className = "wave";
      wave.setAttribute("data-ripple-wave", "");
      surface.appendChild(wave);
      root.append(styleEl, surface);
      this.surfaceEl = surface;
      this.waveEl = wave;
    }

    get disabled(): boolean {
      return this.isDisabled;
    }

    set disabled(value: boolean) {
      const next = Boolean(value);
      if (this.isDisabled === next) return;
      this.isDisabled = next;
      if (next) this.resetFeedback();
    }

    connectedCallback(): void {
      if (!this.suspended && this.parentElement instanceof HTMLDivElement) {
        this.attach(resolveRippleControl(this.parentElement));
      }
    }

    disconnectedCallback(): void {
      this.detach();
    }

    attach(control: HTMLElement): void {
      if (this.attachedTo === control) return;
      this.detach();
      this.attachedTo = control;
      control.addEventListener("pointerdown", this.onPointerDown, { passive: true });
      control.addEventListener("pointerenter", this.onPointerEnter, { passive: true });
      control.addEventListener("pointerleave", this.onPointerLeave, { passive: true });
      control.addEventListener("touchcancel", this.onTouchCancel, { passive: true });
    }

    // Activity disconnects refs without removing the DOM. Keep the local
    // listeners and shadow tree, but never a gesture or global listener.
    suspend(): void {
      this.suspended = true;
      this.resetFeedback();
    }

    resume(): void {
      this.suspended = false;
    }

    private resetFeedback(): void {
      if (this.surfaceEl.classList.contains("hovered")) this.surfaceEl.classList.remove("hovered");
      if (this.activePointerId === null && !this.expandAnim && !this.fadeAnim && this.fadeTimer === null && !this.waveEl.style.opacity) return;
      this.activePointerId = null;
      this.removeActivePointerListeners();
      if (this.fadeTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(this.fadeTimer);
        this.fadeTimer = null;
      }
      this.expandAnim?.cancel();
      this.fadeAnim?.cancel();
      this.expandAnim = null;
      this.fadeAnim = null;
      this.surfaceEl.classList.remove("pressed");
      this.removeAttribute("data-pressed");
      this.waveEl.style.transition = "none";
      this.waveEl.style.removeProperty("opacity");
    }

    detach(): void {
      this.resetFeedback();
      if (this.attachedTo) {
        this.attachedTo.removeEventListener("pointerdown", this.onPointerDown);
        this.attachedTo.removeEventListener("pointerenter", this.onPointerEnter);
        this.attachedTo.removeEventListener("pointerleave", this.onPointerLeave);
        this.attachedTo.removeEventListener("touchcancel", this.onTouchCancel);
        this.attachedTo = null;
      }
    }

    private onPointerEnter = (event: PointerEvent): void => {
      if (this.suspended || this.isDisabled) return;
      if (event.pointerType === "mouse" || event.pointerType === "pen") {
        this.surfaceEl.classList.add("hovered");
      }
    };

    private onPointerLeave = (event: PointerEvent): void => {
      if (this.suspended) return;
      if (event.pointerType === "mouse" || event.pointerType === "pen") {
        this.surfaceEl.classList.remove("hovered");
      }
    };

    private onPointerDown = (event: PointerEvent): void => {
      if (this.suspended || this.isDisabled) return;
      if (event.isPrimary === false) return;
      if (event.pointerType === "mouse" && event.button > 0) return;

      this.removeActivePointerListeners();
      if (this.fadeTimer !== null) {
        window.clearTimeout(this.fadeTimer);
        this.fadeTimer = null;
      }
      this.expandAnim?.cancel();
      this.fadeAnim?.cancel();

      this.activePointerId =
        typeof event.pointerId === "number" ? event.pointerId : -1;
      const clientX = Number.isFinite(event.clientX) ? event.clientX : 0;
      const clientY = Number.isFinite(event.clientY) ? event.clientY : 0;
      this.startX = clientX;
      this.startY = clientY;

      const centered = this.attachedTo?.dataset.rippleCentered === "true" || isMotionActive();
      // A wave twice the host size stays centered at -25% of its own size.
      let size = "200%";
      let tx = "-25%";
      let ty = "-25%";
      if (!centered) {
        const rect = this.getBoundingClientRect();
        const width = rect.width > 0 ? rect.width : 64;
        const height = rect.height > 0 ? rect.height : 36;
        const originX =
          rect.width > 0 && Number.isFinite(event.clientX)
            ? Math.max(0, Math.min(width, clientX - rect.left))
            : width * 0.5;
        const originY =
          rect.height > 0 && Number.isFinite(event.clientY)
            ? Math.max(0, Math.min(height, clientY - rect.top))
            : height * 0.5;
        const maxCorner = Math.hypot(
          Math.max(originX, width - originX),
          Math.max(originY, height - originY),
        );
        const diameter = Math.max(24, Math.ceil(maxCorner * 2.15));
        size = `${diameter}px`;
        tx = `${Math.round(originX - diameter * 0.5)}px`;
        ty = `${Math.round(originY - diameter * 0.5)}px`;
      }

      this.waveEl.style.setProperty("--ripple-size", size);
      this.waveEl.style.setProperty("--ripple-x", tx);
      this.waveEl.style.setProperty("--ripple-y", ty);
      this.waveEl.style.transition = "none";
      this.waveEl.style.opacity = "var(--md-ripple-pressed-opacity, 0.1)";
      this.waveEl.style.transform = `translate3d(${tx}, ${ty}, 0) scale3d(1, 1, 1)`;

      this.surfaceEl.classList.add("pressed");
      this.setAttribute("data-pressed", "true");

      if (typeof this.waveEl.animate === "function") {
        try {
          this.expandAnim = this.waveEl.animate(
            [
              { transform: `translate3d(${tx}, ${ty}, 0) scale3d(0.22, 0.22, 1)` },
              { transform: `translate3d(${tx}, ${ty}, 0) scale3d(1, 1, 1)` },
            ],
            {
              duration: centered ? CENTER_PRESS.durationMs : RIPPLE_EXPAND_MS,
              easing: centered ? CENTER_PRESS.easing : "cubic-bezier(0.2, 0, 0, 1)",
              fill: "forwards",
            },
          );
        } catch {
          this.expandAnim = null;
        }
      }

      window.addEventListener("pointermove", this.onWindowPointerMove, { passive: true });
      window.addEventListener("pointerup", this.onWindowPointerUp, { passive: true });
      window.addEventListener("pointercancel", this.onWindowPointerCancel, { passive: true });
      window.addEventListener("blur", this.onWindowBlur);
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    };

    private isMatchingPointer(event: PointerEvent): boolean {
      if (this.activePointerId === null) return false;
      if (this.activePointerId === -1 || typeof event.pointerId !== "number") {
        return true;
      }
      return event.pointerId === this.activePointerId;
    }

    private onWindowPointerMove = (event: PointerEvent): void => {
      if (!this.isMatchingPointer(event)) {
        return;
      }
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) {
        return;
      }
      const dx = event.clientX - this.startX;
      const dy = event.clientY - this.startY;
      if (Math.hypot(dx, dy) > SCROLL_CANCEL_DISTANCE_PX) {
        this.cancelPress();
      }
    };

    private onWindowPointerUp = (event: PointerEvent): void => {
      if (!this.isMatchingPointer(event)) {
        return;
      }
      this.releasePress(RIPPLE_FADE_OUT_MS);
    };

    private onWindowPointerCancel = (event: PointerEvent): void => {
      if (!this.isMatchingPointer(event)) {
        return;
      }
      this.cancelPress();
    };

    private onTouchCancel = (): void => {
      if (this.activePointerId !== null) this.cancelPress();
    };

    private onWindowBlur = (): void => {
      this.cancelPress();
    };

    private onVisibilityChange = (): void => {
      if (document.visibilityState !== "visible") {
        this.cancelPress();
      }
    };

    private cancelPress(): void {
      this.releasePress(RIPPLE_CANCEL_FADE_MS);
    }

    private releasePress(fadeDurationMs: number): void {
      this.activePointerId = null;
      this.removeActivePointerListeners();
      this.surfaceEl.classList.remove("pressed");
      this.removeAttribute("data-pressed");

      if (typeof this.waveEl.animate === "function") {
        try {
          this.fadeAnim?.cancel();
          this.fadeAnim = this.waveEl.animate(
            [{ opacity: "0", offset: 1 }],
            { duration: fadeDurationMs, easing: "linear", fill: "forwards" },
          );
          this.fadeTimer = window.setTimeout(() => {
            this.fadeTimer = null;
            this.waveEl.style.opacity = "0";
          }, fadeDurationMs);
          return;
        } catch {
          // Fall through to CSS opacity transition.
        }
      }
      this.waveEl.style.transition = `opacity ${fadeDurationMs}ms linear`;
      this.waveEl.style.opacity = "0";
    }

    private removeActivePointerListeners(): void {
      if (typeof window === "undefined") return;
      window.removeEventListener("pointermove", this.onWindowPointerMove);
      window.removeEventListener("pointerup", this.onWindowPointerUp);
      window.removeEventListener("pointercancel", this.onWindowPointerCancel);
      window.removeEventListener("blur", this.onWindowBlur);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
      }
    }
  }

  customElements.define("md-ripple", MorphyGpuRippleElement);
}

// A single live media query serves all visible controls. No React store
// subscriptions or update effects need to reconnect for a retained transcript.
let motionQuery: MediaQueryList | null = null;
const motionListeners = new Set<(flat: boolean) => void>();
function notifyMotionChange() {
  for (const update of motionListeners) update(Boolean(motionQuery?.matches));
}

function subscribeMotion(update: (flat: boolean) => void) {
  if (motionListeners.size === 0) {
    motionQuery = window.matchMedia?.(REDUCED_MOTION_QUERY) ?? null;
    motionQuery?.addEventListener?.("change", notifyMotionChange);
  }
  motionListeners.add(update);
  update(Boolean(motionQuery?.matches));
  return () => {
    motionListeners.delete(update);
    if (motionListeners.size === 0) {
      motionQuery?.removeEventListener?.("change", notifyMotionChange);
      motionQuery = null;
    }
  };
}

function resolveRippleControl(container: HTMLDivElement): HTMLElement {
  return (
    container.closest<HTMLElement>(INTERACTIVE_CONTROL_SELECTOR) ??
    container.parentElement ??
    container
  );
}

// ============================================================================
// COLOR MAPPING - Morphy Variants to Material 3 Tokens
// ============================================================================

export const getMaterialRippleColors = (
  variant: ColorVariant,
  effect: ComponentEffect = "fill",
  isDarkMode: boolean = false,
): {
  hoverColor: string;
  pressedColor: string;
  hoverOpacity: number;
  pressedOpacity: number;
} => {
  const baseOpacity =
    effect === "glass" || effect === "fade"
      ? { hover: 0.04, pressed: 0.075 }
      : { hover: 0.06, pressed: 0.11 };

  if (effect === "fill") {
    return {
      hoverColor: "currentColor",
      pressedColor: "currentColor",
      hoverOpacity: baseOpacity.hover,
      pressedOpacity: baseOpacity.pressed,
    };
  }

  if (isDarkMode) {
    return {
      hoverColor: "#c0c0c0",
      pressedColor: "#e8e8e8",
      hoverOpacity: baseOpacity.hover,
      pressedOpacity: baseOpacity.pressed,
    };
  }

  switch (variant) {
    case "gradient":
    case "blue":
    case "blue-gradient":
    case "multi":
      return {
        hoverColor: "var(--app-accent)",
        pressedColor: "var(--app-accent)",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
    case "yellow":
    case "yellow-gradient":
      return {
        hoverColor: "#fbbf24",
        pressedColor: "#f59e0b",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
    case "purple":
    case "purple-gradient":
      return {
        hoverColor: isDarkMode ? "#c0c0c0" : "#7c3aed",
        pressedColor: isDarkMode ? "#e8e8e8" : "#6d28d9",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
    case "green":
    case "green-gradient":
      return {
        hoverColor: isDarkMode ? "#c0c0c0" : "#10b981",
        pressedColor: isDarkMode ? "#e8e8e8" : "#059669",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
    case "orange":
    case "orange-gradient":
      return {
        hoverColor: isDarkMode ? "#c0c0c0" : "#f59e0b",
        pressedColor: isDarkMode ? "#e8e8e8" : "#d97706",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
    case "metallic":
      return {
        hoverColor: isDarkMode ? "#c0c0c0" : "#9ca3af",
        pressedColor: isDarkMode ? "#e8e8e8" : "#6b7280",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
    case "black":
      return {
        hoverColor: isDarkMode ? "#c0c0c0" : "#000000",
        pressedColor: isDarkMode ? "#e8e8e8" : "#1f2937",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
    case "none":
    case "link":
    default:
      return {
        hoverColor: isDarkMode ? "#c0c0c0" : "currentColor",
        pressedColor: isDarkMode ? "#e8e8e8" : "currentColor",
        hoverOpacity: baseOpacity.hover,
        pressedOpacity: baseOpacity.pressed,
      };
  }
};

// ============================================================================
// MATERIAL RIPPLE COMPONENT
// ============================================================================

interface MaterialRippleProps {
  variant?: ColorVariant;
  effect?: ComponentEffect;
  disabled?: boolean;
  className?: string;
  /** Keep the press ripple but suppress a second hover layer owned by the parent. */
  disableHover?: boolean;
}

function bindFlatPress(container: HTMLDivElement, disabled: boolean) {
  const layer = document.createElement("span");
  layer.setAttribute("aria-hidden", "true");
  layer.dataset.rippleFlat = "";
  Object.assign(layer.style, {
    position: "absolute", inset: "0", borderRadius: "inherit", pointerEvents: "none",
    backgroundColor: "var(--morphy-ripple-pressed-ink, var(--md-ripple-pressed-color, currentColor))",
    opacity: "0", transition: `opacity ${FLAT_PRESS_FADE_MS}ms linear`,
  });
  container.appendChild(layer);
  if (disabled) return () => layer.remove();

  const control = resolveRippleControl(container);
  const release = () => {
    layer.removeAttribute("data-pressed");
    layer.style.opacity = "0";
    window.removeEventListener("blur", release);
  };
  const press = (event: PointerEvent) => {
    if (event.isPrimary === false || (event.pointerType === "mouse" && event.button > 0)) return;
    layer.dataset.pressed = "true";
    layer.style.opacity = "var(--md-ripple-pressed-opacity, 0.12)";
    window.addEventListener("blur", release);
  };
  const releases = ["pointerup", "pointercancel", "pointerleave", "touchcancel", "dragstart"] as const;
  control.addEventListener("pointerdown", press, { passive: true });
  for (const type of releases) control.addEventListener(type, release, { passive: true });
  return () => {
    control.removeEventListener("pointerdown", press);
    for (const type of releases) control.removeEventListener(type, release);
    release();
    layer.remove();
  };
}

export const MaterialRipple = ({
  variant = "gradient",
  effect = "fill",
  disabled = false,
  className = "",
  disableHover = false,
}: MaterialRippleProps) => {
  const bind = useCallback((container: HTMLDivElement | null) => {
    if (!container) return;
    let material = container.firstElementChild as MdRipple | null;
    let clearFlat: (() => void) | undefined;
    const unsubscribe = subscribeMotion(flat => {
      const mode = flat ? "flat" : "material";
      if (container.dataset.rippleMode !== mode) container.dataset.rippleMode = mode;
      if (flat) {
        if (!material?.suspend) material?.detach?.();
        material?.remove();
        material = null;
        clearFlat ??= bindFlatPress(container, disabled);
        return;
      }
      clearFlat?.();
      clearFlat = undefined;
      if (!material) {
        ensureLightweightRippleElement();
        material = document.createElement("md-ripple") as MdRipple;
        material.className = "morphy-md-ripple";
        container.appendChild(material);
      }
      material.disabled = disabled;
      // Moving a host between controls disconnects the element and clears
      // attachedTo. An Activity show leaves both nodes exactly where they were.
      if (!material.attachedTo) material.attach?.(resolveRippleControl(container));
      material.resume?.();
    });
    return () => {
      unsubscribe();
      clearFlat?.();
      if (material?.suspend) material.suspend();
      else material?.detach?.();
    };
  }, [disabled]);

  // Dark glass and fade ink are inherited from the shared .dark rules.
  const colors = getMaterialRippleColors(variant, effect);
  return (
    <div
      ref={bind}
      data-ripple-mode="material"
      data-ripple-effect={effect}
      className={cn(
        "morphy-ripple-host pointer-events-none absolute inset-0 isolate overflow-hidden",
        className,
      )}
      style={{
        borderRadius: "inherit",
        contain: "paint",
        pointerEvents: "none",
        "--md-ripple-hover-color": colors.hoverColor,
        "--md-ripple-pressed-color": colors.pressedColor,
        "--md-ripple-hover-opacity": String(disableHover ? 0 : colors.hoverOpacity),
        "--md-ripple-pressed-opacity": String(colors.pressedOpacity),
      } as React.CSSProperties}
    />
  );
};

export default MaterialRipple;
