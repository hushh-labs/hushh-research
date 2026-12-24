"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { NativeChatChrome } from "@/components/app-ui/native-chat-chrome";
import { Check, MoonIcon as Moon, DesktopIcon as Monitor, SunIcon as Sun } from "@/components/icons";
import { useTheme } from "next-themes";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@hushh/morphy/ui";
import { SegmentedControl } from "@hushh/morphy/ui/segmented-control";
import {
  commitThemeTransition,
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
  const [activeTheme, setActiveTheme] = useState<ThemeOption | null>(() =>
    typeof window !== "undefined"
      ? (resolveThemePreference(theme) ?? readPersistedThemeOption() ?? "system")
      : null,
  );

  useLayoutEffect(() => {
    const contextTheme = resolveThemePreference(theme);
    setActiveTheme(contextTheme ?? readPersistedThemeOption() ?? "system");
  }, [theme]);

  const selectTheme = useCallback(
    (nextTheme: ThemeOption) => {
      commitThemeTransition(nextTheme, () => {
        setActiveTheme(nextTheme);
        setTheme(nextTheme);
      });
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
 * Main Segmented Control Toggle — delegates directly to the canonical
 * 0ms GPU spring ThemeToggleLean so zero duplicate non-sliding pills exist.
 */
export function ThemeToggle({ className }: { className?: string }) {
  return (
    <ThemeToggleLean
      size="expanded"
      showLabels
      className={cn("w-full sm:w-[228px]", className)}
    />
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
  { width: string; height: string; showLabels: boolean }
> = {
  expanded: { width: "w-[162px] sm:w-[240px]", height: "h-10", showLabels: true },
  // The 36px track every compact shell control draws, including Accent beside it.
  compact: { width: "w-[108px]", height: "h-9", showLabels: false },
};

/** Touch reaches 7px past the drawn segment, so a 30px segment is a 44px target. */
const TOUCH_TARGET_CLASSNAME =
  "[@media(pointer:coarse)]:[&_[role=radio]]:after:absolute [@media(pointer:coarse)]:[&_[role=radio]]:after:inset-x-0 [@media(pointer:coarse)]:[&_[role=radio]]:after:-inset-y-[7px] [@media(pointer:coarse)]:[&_[role=radio]]:after:content-['']";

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
        className={cn("min-w-[138px]", sizeIntent.height, sizeIntent.width, className)}
        aria-hidden="true"
      />
    );
  }

  const control = (
    <div data-theme-control className={cn("min-w-[138px]", TOUCH_TARGET_CLASSNAME, sizeIntent.height, sizeIntent.width, className)}>
      <SegmentedControl ariaLabel="Theme" variant="sliding" value={activeTheme}
        onValueChange={value => selectTheme(value as ThemeOption)}
        selectedButtonRef={selectedRef}
        options={THEME_OPTIONS.map(option => ({ ...option, accessibleLabel: option.label }))}
        labelClassName={resolvedShowLabels ? cn("text-xs font-medium leading-none", showLabels === true ? "inline" : "hidden sm:inline") : "sr-only"}
        className="h-full w-full" />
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
              {isActive && <Icon icon={Check} size="xs" aria-hidden="true" className="text-current" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
