"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Capacitor,
  SystemBars,
  SystemBarsStyle,
  SystemBarType,
} from "@capacitor/core";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { useTheme } from "next-themes";
import {
  getNativeChromeCapabilities,
  getNativeSystemAppearance,
  subscribeNativeSystemAppearance,
  syncNativeCanvasAppearance,
} from "@/lib/capacitor/native-chrome";
import { getNativeDockCapabilities } from "@/lib/capacitor/native-dock";
import { useNativeControlAppearance } from "@/lib/capacitor/native-control-appearance";
import {
  AMBIENT_CHROME_TOP_SURFACE_ATTR,
  fixedTopSurface,
  subscribeFixedTopSurface,
  type AmbientChromeSurfaceTone,
} from "@hushh/morphy/ui/ambient-chrome";
import { useAgentVoiceState } from "@/lib/agent/agent-voice-state";
import { commitPaletteTransition } from "@/lib/theme/theme-preference";

/**
 * SystemBarsStyle describes the content foreground, not the bar background.
 * A dark sampled surface therefore requires `Dark` (light icons and text).
 */
export function resolveNativeSystemBarStyle(
  topSurfaceTone: AmbientChromeSurfaceTone | null,
  fallbackTheme: string | undefined,
  themePreference?: string,
): SystemBarsStyle {
  if (topSurfaceTone === "dark") return SystemBarsStyle.Dark;
  if (topSurfaceTone === "light") return SystemBarsStyle.Light;
  if (themePreference === "system" && !fallbackTheme) {
    return SystemBarsStyle.Default;
  }
  return fallbackTheme === "dark"
    ? SystemBarsStyle.Dark
    : SystemBarsStyle.Light;
}

const TOP_PROBE = "--app-safe-area-top-probe";

/**
 * Observe env() itself. ResizeObserver supplies the laid-out height on initial
 * delivery, late WKWebView commits and inset changes (including rotation).
 * No insert/read/remove cycle or startup polling is needed.
 */
function observeSafeAreaInsetTop() {
  if (typeof ResizeObserver === "undefined") return;
  const style = document.documentElement.style;
  const android = Capacitor.getPlatform() === "android";
  // A native inset already supplied by the Android shell takes precedence.
  if (android && style.getPropertyValue(TOP_PROBE)) return;

  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;top:0;left:0;width:1px;height:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none;";
  let published = "";
  let cancelPending: (() => void) | undefined;
  const observer = new ResizeObserver(([entry]) => {
    if (!entry || !probe.isConnected) return;
    if (isMotionActive()) {
      // Drop this delivery. Observing again requests one fresh size at rest.
      observer.disconnect();
      observeWhenIdle();
      return;
    }
    const current = style.getPropertyValue(TOP_PROBE);
    if (android && current && current !== published) {
      observer.disconnect();
      probe.remove();
      return;
    }
    const px = Math.round(entry.contentRect.height);
    // Keep the last good value across transient WebKit zeroes.
    if (!px) return;
    const next = `${px}px`;
    if (next === current) return;
    published = next;
    style.setProperty(TOP_PROBE, next);
  });

  function observeWhenIdle() {
    // afterMotion also wakes on its starvation timeout during a long drag.
    if (isMotionActive()) {
      cancelPending = afterMotion(observeWhenIdle);
      return;
    }
    cancelPending = undefined;
    if (!probe.isConnected) document.body.appendChild(probe);
    observer.observe(probe);
  }

  observeWhenIdle();
  return () => {
    cancelPending?.();
    observer.disconnect();
    probe.remove();
    if (android && published && style.getPropertyValue(TOP_PROBE) === published) {
      style.removeProperty(TOP_PROBE);
    }
  };
}

/**
 * StatusBarManager - Native-only runtime bridge that synchronizes
 * Capacitor v8 SystemBars style with the app theme.
 *
 * Also measures and sets --app-safe-area-top-probe at runtime so top-shell
 * layout tokens resolve correctly on every platform.
 *
 * Migration note:
 * - This component name is retained for import stability.
 * - Runtime control now uses SystemBars for both StatusBar and NavigationBar.
 */
export function StatusBarManager() {
  const { resolvedTheme, theme } = useTheme();
  const nativeAppearance = useNativeControlAppearance();
  const voiceActive = useAgentVoiceState((state) => state.active);
  const voiceStatus = useAgentVoiceState((state) => state.status);
  const [mounted, setMounted] = useState(false);
  const isUpdating = useRef(false);
  const pendingStyleRef = useRef<{ style: SystemBarsStyle; force: boolean } | null>(null);
  const appliedStyleRef = useRef<SystemBarsStyle | null>(null);

  // Wait for theme to be mounted to avoid hydration mismatch
  useEffect(() => {
    void getNativeChromeCapabilities().catch(() => undefined);
    void getNativeDockCapabilities();
    setMounted(true);
  }, []);

  // Real-time native System theme synchronization: on iOS 26+ and Android,
  // clearing native trait overrides (.unspecified) and syncing live OS
  // interface-style events guarantees Dark -> System reflects OS mode immediately.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !mounted) return;
    if (theme !== "system") return;
    let active = true;
    const applyOsAppearance = (appearance: "light" | "dark") => {
      if (!active || typeof document === "undefined") return;
      const root = document.documentElement;
      const wantsDark = appearance === "dark";
      if (root.classList.contains("dark") !== wantsDark) {
        commitPaletteTransition(
          () => {
            root.classList.toggle("dark", wantsDark);
            root.classList.toggle("light", !wantsDark);
            root.style.colorScheme = appearance;
          },
          { targetScheme: appearance },
        );
      }
      if (Capacitor.getPlatform() === "ios") {
        void syncNativeCanvasAppearance("system").catch(() => undefined);
      }
    };
    const reconcile = async () => {
      if (Capacitor.getPlatform() === "ios") {
        await syncNativeCanvasAppearance("system").catch(() => undefined);
      }
      const nativeOs = await getNativeSystemAppearance();
      if (nativeOs) {
        applyOsAppearance(nativeOs);
      } else if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        applyOsAppearance(
          window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
        );
      }
    };
    void reconcile();
    const unsubscribe = subscribeNativeSystemAppearance(applyOsAppearance);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [theme, mounted]);

  // Icon contrast and the native backing canvas are different contracts.
  // Follow committed app CSS on every route, passing "system" through so
  // native iOS clears overrideUserInterfaceStyle back to .unspecified.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "ios") return;
    if (!nativeAppearance && theme !== "system") return;
    void syncNativeCanvasAppearance(theme).catch(() => {
      console.warn("NATIVE_CANVAS_APPEARANCE_UNAVAILABLE");
    });
  }, [nativeAppearance, theme]);

  useEffect(observeSafeAreaInsetTop, []);

  useLayoutEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const root = document.documentElement;
    let disposed = false;

    async function updateSystemBars(force = false) {
      if (disposed) return;
      const sampled = root.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR);
      const tone = fixedTopSurface() ?? (sampled === "dark" || sampled === "light" ? sampled : null);
      const domTheme = root.classList.contains("dark")
        ? "dark"
        : root.classList.contains("light")
          ? "light"
          : undefined;
      const effectiveTheme = theme === "system" || !theme
        ? root.classList.contains("dark") ? "dark" : "light"
        : domTheme ?? resolvedTheme ?? theme;
      const style = resolveNativeSystemBarStyle(tone, effectiveTheme, theme);
      const previousPending = pendingStyleRef.current;
      pendingStyleRef.current = {
        style,
        force: force || Boolean(previousPending?.force),
      };
      if (isUpdating.current) return;
      isUpdating.current = true;
      try {
        while (pendingStyleRef.current) {
          const { style: next, force: forceApply } = pendingStyleRef.current;
          pendingStyleRef.current = null;
          if (!forceApply && next === appliedStyleRef.current) continue;
          try {
            await Promise.all([
              SystemBars.setStyle({ bar: SystemBarType.StatusBar, style: next }),
              SystemBars.setStyle({ bar: SystemBarType.NavigationBar, style: next }),
              SystemBars.show({}),
            ]);
            appliedStyleRef.current = next;
          } catch (err) {
            appliedStyleRef.current = null;
            console.error("[StatusBarManager] Failed to update system bars:", err);
          }
        }
      } finally {
        isUpdating.current = false;
      }
    }

    // Sibling layout effects can release and reclaim the surface in the same commit.
    const schedule = () => queueMicrotask(() => void updateSystemBars(false));
    const forceResync = () => queueMicrotask(() => void updateSystemBars(true));
    const onVisibilityChange = () => {
      if (!document.hidden) forceResync();
    };
    const unsubscribe = subscribeFixedTopSurface(schedule);
    const observer = new MutationObserver(schedule);
    observer.observe(root, {
      attributes: true,
      attributeFilter: [AMBIENT_CHROME_TOP_SURFACE_ATTR, "class"],
    });
    window.addEventListener("focus", forceResync);
    document.addEventListener("visibilitychange", onVisibilityChange);

    let removeAppStateListener: (() => void) | null = null;
    if (Capacitor.getPlatform() === "android") {
      void import("@capacitor/app")
        .then(async ({ App }) => {
          if (disposed) return;
          const handle = await App.addListener("appStateChange", ({ isActive }) => {
            if (isActive) forceResync();
          });
          if (disposed) {
            void handle.remove();
            return;
          }
          removeAppStateListener = () => {
            void handle.remove();
          };
        })
        .catch(() => undefined);
    }

    if (voiceActive) {
      forceResync();
    } else {
      schedule();
    }
    return () => {
      disposed = true;
      unsubscribe();
      observer.disconnect();
      window.removeEventListener("focus", forceResync);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      removeAppStateListener?.();
    };
  }, [resolvedTheme, theme, voiceActive, voiceStatus]);

  return null;
}
