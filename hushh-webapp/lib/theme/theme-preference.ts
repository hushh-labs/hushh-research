import { flushSync } from "react-dom";
import { flushAmbientChromeSampleSync } from "@hushh/morphy/ui/ambient-chrome";

export type ThemePreference = "light" | "dark" | "system";
export type EffectiveColorScheme = "light" | "dark";

const THEME_PREFERENCE_ORDER: readonly ThemePreference[] = ["system", "light", "dark"];

let activeTransitionToken = 0;
let inFlightTargetScheme: EffectiveColorScheme | null = null;
let inFlightPaletteKey: string | null = null;
let cleanupRaf1: number | null = null;
let cleanupRaf2: number | null = null;
let safetyCleanupTimer: number | null = null;

export function resolveThemePreference(
  theme: string | null | undefined,
): ThemePreference | null {
  const normalized = (theme ?? "").trim().toLowerCase();
  if (normalized === "light" || normalized === "dark" || normalized === "system") {
    return normalized;
  }
  return null;
}

/**
 * Theme controls have three intentional states. An unhydrated/unknown value
 * behaves as System, preserving the default before next-themes is ready.
 */
export function nextThemePreference(theme: string | null | undefined): ThemePreference {
  const current = resolveThemePreference(theme) ?? "system";
  const currentIndex = THEME_PREFERENCE_ORDER.indexOf(current);
  return THEME_PREFERENCE_ORDER[(currentIndex + 1) % THEME_PREFERENCE_ORDER.length]!;
}

export function resolveEffectiveColorScheme(
  preference: ThemePreference,
): EffectiveColorScheme {
  if (preference === "dark" || preference === "light") {
    return preference;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function currentDocumentColorScheme(): EffectiveColorScheme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function applyDocumentColorSchemeSync(scheme: EffectiveColorScheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const isDark = scheme === "dark";
  if (root.classList.contains("dark") !== isDark || !root.classList.contains(scheme)) {
    root.classList.toggle("dark", isDark);
    root.classList.toggle("light", !isDark);
  }
  if (root.style.colorScheme !== scheme) {
    root.style.colorScheme = scheme;
  }
}

function cancelScheduledThemeCleanup(): void {
  if (typeof window === "undefined") return;
  if (cleanupRaf1 !== null) {
    window.cancelAnimationFrame(cleanupRaf1);
    cleanupRaf1 = null;
  }
  if (cleanupRaf2 !== null) {
    window.cancelAnimationFrame(cleanupRaf2);
    cleanupRaf2 = null;
  }
  if (safetyCleanupTimer !== null) {
    window.clearTimeout(safetyCleanupTimer);
    safetyCleanupTimer = null;
  }
}

function clearThemeTransitionMarkers(): void {
  cancelScheduledThemeCleanup();
  inFlightTargetScheme = null;
  inFlightPaletteKey = null;
  if (typeof document === "undefined") return;
  delete document.documentElement.dataset.themeTransitioning;
}

/**
 * Zero-snapshot, 0ms single-frame atomic palette commit + live 180ms GPU
 * sliding thumb:
 *
 * Avoids `document.startViewTransition` on theme/accent switches because
 * full-viewport snapshot crossfades introduce a ~90-110ms pre-paint capture
 * stall, crossfade two stationary ghost pill thumbs simultaneously instead of
 * sliding one thumb, and trigger a second `backdrop-filter` repaint flash when
 * the View Transition pseudo-tree tears down at 180ms.
 *
 * Instead:
 * 1. Deduplicates pointerdown/click echoes for the same target palette.
 * 2. Freezes per-element CSS color/background/border/shadow transitions via
 *    `html[data-theme-transitioning="true"]` while exempting sliding segmented
 *    thumb `transform` (`180ms cubic-bezier(0.22, 1, 0.36, 1)`).
 * 3. Synchronously flushes React state, `<html>` theme class, `colorScheme`,
 *    and `AmbientChromeMask` in a single paint frame (`0.0ms` multi-bucket skew),
 *    holding the color-transition freeze across 2 animation frames so post-commit
 *    theme provider effects settle silently with zero second render.
 */
export function commitPaletteTransition(
  apply: () => void,
  options?: { targetScheme?: EffectiveColorScheme; paletteKey?: string },
): void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    apply();
    return;
  }

  const dedupKey = options?.paletteKey ?? options?.targetScheme ?? null;
  const root = document.documentElement;
  if (
    dedupKey &&
    inFlightPaletteKey === dedupKey &&
    root.dataset.themeTransitioning === "true"
  ) {
    apply();
    return;
  }

  const token = ++activeTransitionToken;
  cancelScheduledThemeCleanup();

  inFlightTargetScheme = options?.targetScheme ?? null;
  inFlightPaletteKey = dedupKey;
  root.dataset.themeTransitioning = "true";

  const focusedBefore =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  try {
    flushSync(() => {
      apply();
    });
  } catch {
    apply();
  }

  if (options?.targetScheme) {
    applyDocumentColorSchemeSync(options.targetScheme);
  }
  flushAmbientChromeSampleSync();

  if (
    focusedBefore &&
    focusedBefore.isConnected &&
    document.activeElement !== focusedBefore &&
    document.activeElement === document.body
  ) {
    focusedBefore.focus({ preventScroll: true });
  }

  // Force style resolution while per-element color transitions are frozen at 0s
  // so every surface paints the new palette in one atomic frame while the
  // exempted segmented-control thumb glides smoothly on GPU transform.
  void root.offsetHeight;

  const finishIfCurrent = () => {
    if (token !== activeTransitionToken) return;
    clearThemeTransitionMarkers();
  };

  safetyCleanupTimer = window.setTimeout(finishIfCurrent, 220);

  if (typeof window.requestAnimationFrame === "function") {
    cleanupRaf1 = window.requestAnimationFrame(() => {
      cleanupRaf1 = null;
      if (token !== activeTransitionToken) return;
      if (options?.targetScheme) {
        applyDocumentColorSchemeSync(options.targetScheme);
      }
      cleanupRaf2 = window.requestAnimationFrame(() => {
        cleanupRaf2 = null;
        finishIfCurrent();
      });
    });
  } else {
    finishIfCurrent();
  }
}

export function commitThemeTransition(
  nextTheme: ThemePreference,
  apply: () => void,
): void {
  if (typeof document === "undefined") {
    apply();
    return;
  }
  const root = document.documentElement;
  const effectiveNow =
    root.dataset.themeTransitioning === "true" && inFlightTargetScheme
      ? inFlightTargetScheme
      : currentDocumentColorScheme();
  const afterScheme = resolveEffectiveColorScheme(nextTheme);
  if (effectiveNow === afterScheme) {
    apply();
    return;
  }
  commitPaletteTransition(apply, {
    targetScheme: afterScheme,
    paletteKey: `scheme:${afterScheme}`,
  });
}
