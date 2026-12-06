"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { NativeChatChrome } from "@/components/app-ui/native-chat-chrome";
import { MoonIcon as Moon, DesktopIcon as Monitor, SunIcon as Sun } from "@/components/icons";
import { useTheme } from "next-themes";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";
import { Icon } from "@/lib/morphy-ux/ui";
import { SegmentedControl } from "@/lib/morphy-ux/ui/segmented-control";
import {
  resolveThemePreference,
  type ThemePreference,
} from "@/lib/theme/theme-preference";
import { cn } from "@/lib/utils";

type ThemeOption = ThemePreference;
const THEME_STORAGE_KEY = "theme";

const THEME_OPTIONS: Array<{
  value: ThemeOption;
  label: string;
  icon: typeof Sun;
}> = [
  { value: "light", label: "Light", icon: Sun },
  { value: "system", label: "System", icon: Monitor },
  { value: "dark", label: "Dark", icon: Moon },
];

function readPersistedThemeOption(): ThemeOption | null {
  if (typeof window === "undefined") return null;
  try {
    return resolveThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * `next-themes` applies its no-FOUC script before React effects, while its
 * context may initially be unavailable during hydration. Use the provider as
 * the session authority once available, falling back to storage only until then.
 * `resolvedTheme` remains visual-only.
 */
export function useStableThemeSelection() {
  const { theme, setTheme, resolvedTheme } = useTheme();
  const [activeTheme, setActiveTheme] = useState<ThemeOption | null>(null);

  useLayoutEffect(() => {
    const contextTheme = resolveThemePreference(theme);
    setActiveTheme(contextTheme ?? readPersistedThemeOption());
  }, [theme]);

  const selectTheme = useCallback(
    (nextTheme: ThemeOption) => {
      setActiveTheme(nextTheme);
      setTheme(nextTheme);
    },
    [setTheme],
  );

  return {
    activeTheme,
    isDark: resolvedTheme === "dark",
    selectTheme,
  };
}

/**
 * Main Segmented Control Toggle
 */
export function ThemeToggle({ className }: { className?: string }) {
  const { activeTheme, isDark, selectTheme } = useStableThemeSelection();

  // Efficient: Returns null or a placeholder to prevent hydration mismatch
  if (!activeTheme) return <div className={cn("h-12 w-full sm:w-[216px]", className)} />;

  return (
    <div
      data-theme-control
      role="radiogroup"
      aria-label="Theme selector"
      className={cn(
        "relative grid w-full min-w-0 grid-cols-3 items-center rounded-full p-1 backdrop-blur-xl sm:w-[216px]",
        isDark
          ? "border border-white/6 bg-black"
          : "border border-slate-200 bg-white",
        className
      )}
    >
      {THEME_OPTIONS.map((option) => {
        const isActive = option.value === activeTheme;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={isActive}
            onClick={() => {
              if (option.value === activeTheme) return;
              selectTheme(option.value);
            }}
            className={cn(
              "relative flex min-h-10 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-full border px-2 py-2 text-center transition-[background-color,border-color,color,box-shadow,transform] duration-150",
              isDark
                ? isActive
                  ? "border-white/8 bg-neutral-900 text-white"
                  : "border-transparent bg-transparent text-zinc-400 hover:bg-white/[0.03] hover:text-zinc-100"
                : isActive
                  ? "border-slate-200/90 bg-white text-slate-950"
                  : "border-transparent bg-transparent text-slate-500 hover:bg-white/72 hover:text-slate-900"
            )}
          >
            <span className="relative z-10 inline-flex items-center gap-1.5">
              <Icon icon={option.icon} size="sm" aria-hidden="true" className="text-current" />
              <span className="text-[11px] font-medium leading-none sm:text-xs">
                {option.label}
              </span>
            </span>
            <MaterialRipple variant="none" effect="fade" className="z-0" />
          </button>
        );
      })}
    </div>
  );
}

/**
 * Size intents for {@link ThemeToggleLean}. Surfaces pick a named intent
 * instead of hand-coding widths so the control stays visually identical
 * wherever it appears.
 *
 * - `expanded`: full labeled pill (Light / System / Dark) used on the landing
 *   page and onboarding so a new user sees one consistent, legible control.
 * - `compact`: icon-only narrow pill for tight in-app top bars sitting next to
 *   other icon actions.
 */
export type ThemeToggleLeanSize = "expanded" | "compact";

const THEME_TOGGLE_LEAN_SIZE: Record<
  ThemeToggleLeanSize,
  { width: string; showLabels: boolean }
> = {
  expanded: { width: "w-[162px] sm:w-[240px]", showLabels: true },
  compact: { width: "w-[108px]", showLabels: false },
};

/**
 * Lean segmented theme toggle — icon-forward, mobile-perfect.
 *
 * Used on the landing page, at the top of onboarding, and in Profile ›
 * Preferences. Three equal segments (Light / System / Dark, with System centered)
 * with icons always visible and labels that appear only when there's room (sm+). The active
 * segment slides via a single animated thumb rather than per-button borders.
 *
 * Prefer the `size` intent over a custom width so every surface renders the
 * same control. `showLabels` and `className` remain available for fine-tuning
 * but default to the chosen `size`.
 */
export function ThemeToggleLean({
  className,
  size = "expanded",
  showLabels,
  nativeContext,
}: {
  className?: string;
  size?: ThemeToggleLeanSize;
  showLabels?: boolean;
  nativeContext?: { owner: string | null; context: string; eligible: boolean };
}) {
  const { activeTheme, selectTheme } = useStableThemeSelection();
  const selectedRef = useRef<HTMLButtonElement>(null);

  const sizeIntent = THEME_TOGGLE_LEAN_SIZE[size];
  const resolvedShowLabels = showLabels ?? sizeIntent.showLabels;

  // Do not render a selected segment until the persisted preference is known.
  if (!activeTheme) {
    return (
      <div
        className={cn("h-11 min-w-[138px]", sizeIntent.width, className)}
        aria-hidden="true"
      />
    );
  }

  const control = (
    <div data-theme-control className={cn("h-11 min-w-[138px]", sizeIntent.width, className)}>
      <SegmentedControl ariaLabel="Theme" variant="sliding" value={activeTheme}
        onValueChange={value => selectTheme(value as ThemeOption)}
        selectedButtonRef={selectedRef}
        options={THEME_OPTIONS.map(option => ({ ...option, accessibleLabel: option.label }))}
        labelClassName={resolvedShowLabels ? cn("text-xs font-medium leading-none", showLabels === true ? "inline" : "hidden sm:inline") : "sr-only"}
        className="w-full" />
    </div>
  );
  if (!nativeContext) return control;
  return <NativeChatChrome kind="appearance" value={activeTheme} onValueChange={selectTheme}
    {...nativeContext} focusRef={selectedRef}
    className={cn("flex h-11 min-w-[138px] max-w-[320px] items-center justify-center", sizeIntent.width, className)}>
    {control}
  </NativeChatChrome>;
}

/**
 * Compact icon-only theme switcher for tight surfaces
 */
export function ThemeToggleCompact({ className }: { className?: string }) {
  const { activeTheme, isDark, selectTheme } = useStableThemeSelection();

  if (!activeTheme) return <div className={cn("h-10 w-10", className)} />;

  const activeOption = THEME_OPTIONS.find((o) => o.value === activeTheme) ?? THEME_OPTIONS[0]!;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Theme: ${activeOption.label}`}
          className={cn(
          "inline-flex h-10 w-10 items-center justify-center rounded-full border backdrop-blur-xl transition-[background-color,border-color,color,box-shadow,transform] duration-150",
            isDark
              ? "border-white/8 bg-black/85 text-zinc-100 hover:bg-neutral-900"
              : "border-slate-200 bg-white/85 text-slate-700 hover:bg-white",
            className
          )}
        >
          <Icon icon={activeOption.icon} size="sm" aria-hidden="true" className="text-current" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="min-w-[140px]">
        {THEME_OPTIONS.map((option) => {
          const isActive = option.value === activeTheme;
          return (
            <DropdownMenuItem
              key={option.value}
              onSelect={() => !isActive && selectTheme(option.value)}
              className={cn("group flex items-center gap-2", isActive && "font-medium")}
            >
              <Icon icon={option.icon} size="sm" aria-hidden="true" className="text-current" />
              <span className="flex-1">{option.label}</span>
              {isActive && <span className="text-xs">✓</span>}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
