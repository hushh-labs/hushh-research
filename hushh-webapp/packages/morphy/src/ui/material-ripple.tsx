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

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import { type ColorVariant, type ComponentEffect } from "./types";

interface MdRipple extends HTMLElement {
  disabled: boolean;
  attachedTo?: HTMLElement | null;
  attach?: (control: HTMLElement) => void;
  detach?: () => void;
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
      if (next) {
        this.surfaceEl.classList.remove("hovered");
        this.cancelPress();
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

    detach(): void {
      this.removeActivePointerListeners();
      if (this.fadeTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(this.fadeTimer);
        this.fadeTimer = null;
      }
      this.expandAnim?.cancel();
      this.fadeAnim?.cancel();
      this.expandAnim = null;
      this.fadeAnim = null;
      this.surfaceEl.classList.remove("pressed", "hovered");
      this.removeAttribute("data-pressed");
      if (this.attachedTo) {
        this.attachedTo.removeEventListener("pointerdown", this.onPointerDown);
        this.attachedTo.removeEventListener("pointerenter", this.onPointerEnter);
        this.attachedTo.removeEventListener("pointerleave", this.onPointerLeave);
        this.attachedTo.removeEventListener("touchcancel", this.onTouchCancel);
        this.attachedTo = null;
      }
    }

    private onPointerEnter = (event: PointerEvent): void => {
      if (this.isDisabled) return;
      if (event.pointerType === "mouse" || event.pointerType === "pen") {
        this.surfaceEl.classList.add("hovered");
      }
    };

    private onPointerLeave = (event: PointerEvent): void => {
      if (event.pointerType === "mouse" || event.pointerType === "pen") {
        this.surfaceEl.classList.remove("hovered");
      }
    };

    private onPointerDown = (event: PointerEvent): void => {
      if (this.isDisabled) return;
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
      const tx = Math.round(originX - diameter * 0.5);
      const ty = Math.round(originY - diameter * 0.5);

      this.waveEl.style.setProperty("--ripple-size", `${diameter}px`);
      this.waveEl.style.setProperty("--ripple-x", `${tx}px`);
      this.waveEl.style.setProperty("--ripple-y", `${ty}px`);
      this.waveEl.style.transition = "none";
      this.waveEl.style.opacity = "var(--md-ripple-pressed-opacity, 0.1)";
      this.waveEl.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale3d(1, 1, 1)`;

      this.surfaceEl.classList.add("pressed");
      this.setAttribute("data-pressed", "true");

      if (typeof this.waveEl.animate === "function") {
        try {
          this.expandAnim = this.waveEl.animate(
            [
              { transform: `translate3d(${tx}px, ${ty}px, 0) scale3d(0.22, 0.22, 1)` },
              { transform: `translate3d(${tx}px, ${ty}px, 0) scale3d(1, 1, 1)` },
            ],
            {
              duration: RIPPLE_EXPAND_MS,
              easing: "cubic-bezier(0.2, 0, 0, 1)",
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
      this.cancelPress();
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
            [{ opacity: getComputedStyle(this.waveEl).opacity || "0.1" }, { opacity: "0" }],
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

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function reducedMotionQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  return window.matchMedia(REDUCED_MOTION_QUERY) ?? null;
}

function usePrefersReducedMotion(): boolean {
  const query = useMemo(() => reducedMotionQuery(), []);
  const subscribe = useCallback((notify: () => void) => {
    query?.addEventListener?.("change", notify);
    return () => query?.removeEventListener?.("change", notify);
  }, [query]);

  // Keep the server button intact during hydration. Client-only mounts
  // and later preference changes read the current media query directly.
  return useSyncExternalStore(subscribe, () => Boolean(query?.matches), () => false);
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

export const MaterialRipple = ({
  variant = "gradient",
  effect = "fill",
  disabled = false,
  className = "",
  disableHover = false,
}: MaterialRippleProps) => {
  const rippleRef = useRef<MdRipple | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [flatPressed, setFlatPressed] = useState(false);

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    if (reducedMotion || !container || typeof window === "undefined") {
      return;
    }

    ensureLightweightRippleElement();
    const rippleElement = document.createElement("md-ripple") as MdRipple;
    rippleElement.className = "morphy-md-ripple";
    rippleElement.disabled = disabled;
    container.appendChild(rippleElement);
    rippleElement.attach?.(resolveRippleControl(container));
    rippleRef.current = rippleElement;

    return () => {
      rippleElement.detach?.();
      if (rippleRef.current === rippleElement) {
        rippleRef.current = null;
      }
      rippleElement.remove();
    };
  }, [reducedMotion]);

  useEffect(() => {
    if (rippleRef.current) {
      rippleRef.current.disabled = disabled;
    }
  }, [disabled]);

  // Reduced motion: a flat state layer that fades in on pointerdown and out on
  // release. No transform, no growth, no origin point.
  useEffect(() => {
    const container = containerRef.current;
    if (!reducedMotion || disabled || !container) {
      setFlatPressed(false);
      return;
    }
    const control = resolveRippleControl(container);
    const press = (event: PointerEvent) => {
      if (event.isPrimary === false) return;
      if (event.pointerType === "mouse" && event.button > 0) return;
      setFlatPressed(true);
    };
    const release = () => setFlatPressed(false);
    const releaseEvents = [
      "pointerup",
      "pointercancel",
      "pointerleave",
      "touchcancel",
      "dragstart",
    ] as const;

    control.addEventListener("pointerdown", press, { passive: true });
    for (const type of releaseEvents) {
      control.addEventListener(type, release, { passive: true });
    }
    window.addEventListener("blur", release);

    return () => {
      control.removeEventListener("pointerdown", press);
      for (const type of releaseEvents) {
        control.removeEventListener(type, release);
      }
      window.removeEventListener("blur", release);
    };
  }, [disabled, reducedMotion]);

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const isDarkMode = document.documentElement.classList.contains("dark");
    const colors = getMaterialRippleColors(variant, effect, isDarkMode);
    container.style.setProperty("--md-ripple-hover-color", colors.hoverColor);
    container.style.setProperty("--md-ripple-pressed-color", colors.pressedColor);
    container.style.setProperty(
      "--md-ripple-hover-opacity",
      String(disableHover ? 0 : colors.hoverOpacity),
    );
    container.style.setProperty(
      "--md-ripple-pressed-opacity",
      String(colors.pressedOpacity),
    );
  }, [disableHover, effect, variant]);

  return (
    <div
      ref={containerRef}
      data-ripple-mode={reducedMotion ? "flat" : "material"}
      data-ripple-effect={effect}
      className={cn(
        "morphy-ripple-host pointer-events-none absolute inset-0 isolate overflow-hidden",
        className,
      )}
      style={{
        borderRadius: "inherit",
        contain: "paint",
        pointerEvents: "none",
      }}
    >
      {reducedMotion ? (
        <span
          aria-hidden="true"
          data-ripple-flat=""
          data-pressed={flatPressed ? "true" : undefined}
          style={{
            position: "absolute",
            inset: 0,
            borderRadius: "inherit",
            pointerEvents: "none",
            backgroundColor:
              "var(--morphy-ripple-pressed-ink, var(--md-ripple-pressed-color, currentColor))",
            opacity: flatPressed
              ? "var(--md-ripple-pressed-opacity, 0.12)"
              : 0,
            transition: `opacity ${FLAT_PRESS_FADE_MS}ms linear`,
          }}
        />
      ) : null}
    </div>
  );
};

export default MaterialRipple;
