"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";

import {
  DesktopIcon as Monitor,
  MoonIcon as Moon,
  SunIcon as Sun,
} from "@/components/icons";
import { useAccent, writeAccent, type AppAccent } from "@/lib/theme/accent";
import {
  commitThemeTransition,
  resolveThemePreference,
  type ThemePreference,
} from "@/lib/theme/theme-preference";
import { cn } from "@/lib/utils";

const THEME_STORAGE_KEY = "theme";

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemePreference;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "system", label: "System", Icon: Monitor },
  { value: "dark", label: "Dark", Icon: Moon },
];

const ACCENT_OPTIONS: ReadonlyArray<{
  value: AppAccent;
  label: string;
  ariaLabel: string;
  swatchClassName: string;
  activeRingClassName: string;
}> = [
  {
    value: "blue",
    label: "Blue",
    ariaLabel: "Blue accent color",
    swatchClassName: "bg-[color:var(--accent-preview-blue)]",
    activeRingClassName:
      "ring-2 ring-[color:var(--accent-preview-blue)] ring-offset-2 ring-offset-[var(--background)]",
  },
  {
    value: "gold",
    label: "Gold",
    ariaLabel: "Gold accent color",
    swatchClassName: "bg-[color:var(--accent-preview-gold)]",
    activeRingClassName:
      "ring-2 ring-[color:var(--accent-preview-gold)] ring-offset-2 ring-offset-[var(--background)]",
  },
];

function readPersistedTheme(): ThemePreference | null {
  if (typeof window === "undefined") return null;
  try {
    return resolveThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * Lean, minimal, non-invasive personalization bar at the top of Step 1.
 *
 * Uses concentric radii:
 * - Outer capsule: rounded-[14px] with 8px padding
 * - Segmented track: rounded-[10px] with 2px inset (`32px` mobile / `36px` desktop)
 * - Sliding thumb: rounded-[8px] (`R_inner = max(6px, 10 - 2) = 8px`)
 */
export function SetupExperienceStrip() {
  const { theme, setTheme } = useTheme();
  const accent = useAccent();
  const [activeTheme, setActiveTheme] = useState<ThemePreference>(() =>
    typeof window !== "undefined"
      ? (resolveThemePreference(theme) ?? readPersistedTheme() ?? "system")
      : "system",
  );
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);

  useLayoutEffect(() => {
    const resolved = resolveThemePreference(theme);
    setActiveTheme(resolved ?? readPersistedTheme() ?? "system");
  }, [theme]);

  const selectTheme = useCallback(
    (nextTheme: ThemePreference) => {
      commitThemeTransition(nextTheme, () => {
        setActiveTheme(nextTheme);
        setTheme(nextTheme);
      });
    },
    [setTheme],
  );

  const selectAccent = useCallback((nextAccent: AppAccent) => {
    writeAccent(nextAccent);
  }, []);

  const activeIndex = Math.max(
    0,
    THEME_OPTIONS.findIndex((option) => option.value === activeTheme),
  );

  return (
    <section
      aria-label="Select your experience"
      data-testid="setup-experience-strip"
      className="flex flex-col gap-2 rounded-[14px] border border-black/[0.07] bg-black/[0.02] p-2 sm:flex-row sm:items-center sm:justify-between sm:px-3 sm:py-1.5 dark:border-white/[0.09] dark:bg-white/[0.03]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="pl-1 text-xs font-medium text-[var(--app-text-secondary)] sm:pl-0">
          Select your experience
        </span>

        {/* Mobile inline swatches keep the strip to two ultra-lean rows on narrow viewports */}
        <div
          role="radiogroup"
          aria-label="Accent color"
          className="flex items-center gap-1.5 sm:hidden"
        >
          {ACCENT_OPTIONS.map((item) => {
            const isSelected = accent === item.value;
            return (
              <button
                key={item.value}
                type="button"
                role="radio"
                aria-checked={isSelected}
                aria-label={item.ariaLabel}
                data-testid={`setup-accent-${item.value}-mobile`}
                onPointerDown={(event) => {
                  if (event.pointerType === "mouse" && event.button !== 0) return;
                  if (event.button > 0) return;
                  event.currentTarget.dataset.pointerActivatedAt = String(Date.now());
                  selectAccent(item.value);
                }}
                onClick={(event) => {
                  const last = Number(
                    event.currentTarget.dataset.pointerActivatedAt ?? "0",
                  );
                  if (event.detail > 0 && last > 0 && Date.now() - last < 450) {
                    return;
                  }
                  selectAccent(item.value);
                }}
                className="inline-flex h-8 w-8 items-center justify-center rounded-[8px] transition-transform active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "block h-4 w-4 rounded-full border border-black/10 dark:border-white/20",
                    item.swatchClassName,
                    isSelected && item.activeRingClassName,
                  )}
                />
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex items-center gap-2.5">
        <div
          role="radiogroup"
          aria-label="Appearance theme"
          data-testid="setup-theme-segmented"
          className="relative grid h-8 w-full grid-cols-3 items-center rounded-[10px] bg-[color:var(--app-segmented-track-surface,rgba(120,120,128,0.12))] p-[2px] sm:h-9 sm:w-[216px] dark:bg-[color:var(--app-segmented-track-surface,rgba(255,255,255,0.09))]"
        >
          <span
            aria-hidden="true"
            data-slot="segmented-selection"
            className="pointer-events-none absolute inset-y-[2px] left-[2px] rounded-[8px] bg-white shadow-[0_1px_2.5px_rgba(0,0,0,0.10),0_0_0_0.5px_rgba(0,0,0,0.04)] will-change-transform transition-transform duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none dark:bg-white/[0.17] dark:shadow-[0_1px_2.5px_rgba(0,0,0,0.38),inset_0_0.5px_0_rgba(255,255,255,0.12)]"
            style={{
              width: "calc((100% - 4px) / 3)",
              transform: `translate3d(${activeIndex * 100}%, 0, 0)`,
            }}
          />
          {THEME_OPTIONS.map((option, index) => {
            const isSelected = activeTheme === option.value;
            const OptionIcon = option.Icon;
            return (
              <button
                key={option.value}
                ref={(node) => {
                  buttonsRef.current[index] = node;
                }}
                type="button"
                role="radio"
                aria-checked={isSelected}
                aria-label={option.label}
                tabIndex={index === activeIndex ? 0 : -1}
                data-testid={`setup-theme-${option.value}`}
                onKeyDown={(event) => {
                  if (
                    event.metaKey ||
                    event.ctrlKey ||
                    event.altKey ||
                    event.shiftKey
                  ) {
                    return;
                  }
                  const last = THEME_OPTIONS.length - 1;
                  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                    event.preventDefault();
                    const nextIdx = index === last ? 0 : index + 1;
                    selectTheme(THEME_OPTIONS[nextIdx]!.value);
                    buttonsRef.current[nextIdx]?.focus();
                  } else if (
                    event.key === "ArrowLeft" ||
                    event.key === "ArrowUp"
                  ) {
                    event.preventDefault();
                    const prevIdx = index === 0 ? last : index - 1;
                    selectTheme(THEME_OPTIONS[prevIdx]!.value);
                    buttonsRef.current[prevIdx]?.focus();
                  }
                }}
                onPointerDown={(event) => {
                  if (event.pointerType === "mouse" && event.button !== 0) return;
                  if (event.button > 0) return;
                  event.currentTarget.dataset.pointerActivatedAt = String(
                    Date.now(),
                  );
                  selectTheme(option.value);
                }}
                onClick={(event) => {
                  const last = Number(
                    event.currentTarget.dataset.pointerActivatedAt ?? "0",
                  );
                  if (event.detail > 0 && last > 0 && Date.now() - last < 450) {
                    return;
                  }
                  selectTheme(option.value);
                }}
                className={cn(
                  "relative z-10 flex h-full items-center justify-center gap-1 rounded-[8px] px-2 text-xs select-none transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]",
                  isSelected
                    ? "font-semibold text-[color:var(--app-accent-deep,var(--foreground))] dark:text-[color:var(--app-accent-bright,#ffffff)]"
                    : "font-medium text-[var(--app-text-secondary)] hover:text-foreground",
                )}
              >
                <OptionIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>

        <span
          aria-hidden="true"
          className="hidden h-4 w-px bg-black/[0.08] sm:block dark:bg-white/[0.12]"
        />

        <div
          role="radiogroup"
          aria-label="Accent color"
          data-testid="setup-accent-group"
          className="hidden items-center gap-1 sm:flex"
        >
          {ACCENT_OPTIONS.map((item) => {
            const isSelected = accent === item.value;
            return (
              <button
                key={item.value}
                type="button"
                role="radio"
                aria-checked={isSelected}
                aria-label={item.ariaLabel}
                data-testid={`setup-accent-${item.value}`}
                onPointerDown={(event) => {
                  if (event.pointerType === "mouse" && event.button !== 0) return;
                  if (event.button > 0) return;
                  event.currentTarget.dataset.pointerActivatedAt = String(Date.now());
                  selectAccent(item.value);
                }}
                onClick={(event) => {
                  const last = Number(
                    event.currentTarget.dataset.pointerActivatedAt ?? "0",
                  );
                  if (event.detail > 0 && last > 0 && Date.now() - last < 450) {
                    return;
                  }
                  selectAccent(item.value);
                }}
                className="inline-flex h-8 w-8 items-center justify-center rounded-[8px] transition-transform active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "block h-4 w-4 rounded-full border border-black/10 dark:border-white/20",
                    item.swatchClassName,
                    isSelected && item.activeRingClassName,
                  )}
                />
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
