"use client";

import * as React from "react";
import { CheckIcon, ChevronDownIcon, Search, X } from "@/components/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface MorphyComboboxOption {
  value: string;
  label: string;
  keywords?: string;
  disabled?: boolean;
  icon?: React.ReactNode;
}

export interface MorphyComboboxProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    "value" | "defaultValue" | "onChange"
  > {
  value: string;
  onValueChange: (value: string) => void;
  options: ReadonlyArray<MorphyComboboxOption>;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  /**
   * `"auto"` (default) shows the inline concentric search bar whenever there are
   * 5 or more options, and renders a compact concentric list for 2 to 4 options.
   */
  searchable?: boolean | "auto";
  variant?: "default" | "pill" | "ghost";
  size?: "sm" | "default";
  align?: "start" | "center" | "end";
  side?: "top" | "right" | "bottom" | "left";
  sideOffset?: number;
  collisionPadding?: number;
  contentClassName?: string;
  leadingIcon?: React.ReactNode;
  onOpenTrigger?: () => void;
}

const INITIAL_WINDOW_LIMIT = 120;
const WINDOW_STEP = 120;

function isCoarseTouchDevice(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

export function MorphyCombobox({
  value,
  onValueChange,
  options,
  placeholder = "Select...",
  searchPlaceholder = "Search...",
  emptyMessage = "No matches found",
  searchable = "auto",
  variant = "default",
  size = "default",
  align = "start",
  side,
  sideOffset = 6,
  collisionPadding = 8,
  className,
  contentClassName,
  leadingIcon,
  onOpenTrigger,
  disabled = false,
  id,
  name,
  onFocus,
  onPointerDown,
  ...restButtonProps
}: MorphyComboboxProps) {
  const listboxId = React.useId();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [highlightedIndex, setHighlightedIndex] = React.useState(0);
  const [renderLimit, setRenderLimit] = React.useState(INITIAL_WINDOW_LIMIT);

  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const latestOnValueChange = React.useRef(onValueChange);
  const latestValue = React.useRef(value);

  React.useLayoutEffect(() => {
    latestOnValueChange.current = onValueChange;
    latestValue.current = value;
  }, [onValueChange, value]);

  // Preserve compatibility with DOM change-event dispatches in automated tests
  // while keeping zero native <select> elements in the rendered UI.
  React.useLayoutEffect(() => {
    const node = triggerRef.current;
    if (!node) return;
    const handleProgrammaticChange = (event: Event) => {
      const target = event.currentTarget as HTMLButtonElement | null;
      if (!target || disabled) return;
      const next = target.value;
      if (typeof next === "string" && next !== latestValue.current) {
        latestOnValueChange.current(next);
      }
    };
    node.addEventListener("change", handleProgrammaticChange);
    return () => node.removeEventListener("change", handleProgrammaticChange);
  }, [disabled]);

  const showSearch =
    searchable === true || (searchable !== false && options.length >= 5);

  const selectedOption = React.useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  const normalizedQuery = query.trim().toLowerCase();

  const filteredOptions = React.useMemo(() => {
    if (!normalizedQuery) return options;
    return options.filter((opt) => {
      const haystack = `${opt.label} ${opt.value} ${opt.keywords ?? ""}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [options, normalizedQuery]);

  const visibleOptions = React.useMemo(() => {
    if (filteredOptions.length <= renderLimit) return filteredOptions;
    const sliced = filteredOptions.slice(0, renderLimit);
    if (
      !normalizedQuery &&
      selectedOption &&
      !sliced.some((opt) => opt.value === selectedOption.value)
    ) {
      return [selectedOption, ...sliced.slice(0, renderLimit - 1)];
    }
    return sliced;
  }, [filteredOptions, renderLimit, normalizedQuery, selectedOption]);

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (disabled && nextOpen) return;
      if (nextOpen) {
        onOpenTrigger?.();
        setQuery("");
        setRenderLimit(INITIAL_WINDOW_LIMIT);
        const idx = options.findIndex((opt) => opt.value === value && !opt.disabled);
        setHighlightedIndex(idx >= 0 ? Math.min(idx, INITIAL_WINDOW_LIMIT - 1) : 0);
      }
      setOpen(nextOpen);
    },
    [disabled, onOpenTrigger, options, value],
  );

  const commitChoice = React.useCallback(
    (nextValue: string) => {
      if (nextValue !== value) {
        onValueChange(nextValue);
      }
      setOpen(false);
    },
    [onValueChange, value],
  );

  const moveHighlight = React.useCallback(
    (delta: number) => {
      if (visibleOptions.length === 0) return;
      setHighlightedIndex((prev) => {
        let idx = prev;
        for (let step = 0; step < visibleOptions.length; step += 1) {
          idx = (idx + delta + visibleOptions.length) % visibleOptions.length;
          if (!visibleOptions[idx]?.disabled) return idx;
        }
        return prev;
      });
    },
    [visibleOptions],
  );

  const handleKeyNavigation = React.useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveHighlight(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        moveHighlight(-1);
      } else if (event.key === "Enter") {
        const candidate = visibleOptions[highlightedIndex];
        if (candidate && !candidate.disabled) {
          event.preventDefault();
          commitChoice(candidate.value);
        }
      } else if (event.key === "Escape") {
        setOpen(false);
      }
    },
    [commitChoice, highlightedIndex, moveHighlight, visibleOptions],
  );

  return (
    <>
      {name ? <input type="hidden" name={name} value={value} /> : null}
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            {...restButtonProps}
            ref={triggerRef}
            id={id}
            type="button"
            role="combobox"
            aria-controls={listboxId}
            aria-expanded={open}
            aria-haspopup="listbox"
            disabled={disabled}
            value={value}
            data-slot="morphy-combobox-trigger"
            data-size={size}
            onFocus={(event) => {
              onOpenTrigger?.();
              onFocus?.(event);
            }}
            onPointerDown={(event) => {
              onOpenTrigger?.();
              onPointerDown?.(event);
            }}
            className={cn(
              "border-input text-foreground dark:bg-input/30 dark:hover:bg-input/50 focus-visible:border-ring focus-visible:ring-ring/50 inline-flex w-full items-center justify-between gap-2 border bg-background px-3 text-left text-[16px] sm:text-sm shadow-xs transition-[color,box-shadow,background-color,border-color] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none select-none focus-visible:ring-[3px] disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
              variant === "pill"
                ? "w-auto rounded-full px-3.5 py-1.5 text-xs sm:text-xs"
                : variant === "ghost"
                  ? "w-auto rounded-[10px] border-transparent bg-transparent px-2.5 shadow-none hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                  : "rounded-[var(--app-input-radius)]",
              size === "sm" ? "h-8 min-h-8 py-1" : "h-9 min-h-9 py-1.5",
              !selectedOption && "text-muted-foreground",
              className,
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
              {leadingIcon ? (
                <span className="text-muted-foreground flex shrink-0 items-center">
                  {leadingIcon}
                </span>
              ) : null}
              {selectedOption?.icon ? (
                <span className="flex shrink-0 items-center">{selectedOption.icon}</span>
              ) : null}
              <span className="truncate">
                {selectedOption ? selectedOption.label : placeholder}
              </span>
            </span>
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                "text-muted-foreground pointer-events-none size-4 shrink-0 opacity-65 transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                open && "rotate-180",
              )}
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align={align}
          side={side}
          sideOffset={sideOffset}
          collisionPadding={collisionPadding}
          swipeToDismiss={false}
          data-slot="morphy-combobox-content"
          onOpenAutoFocus={(event) => {
            if (isCoarseTouchDevice()) {
              event.preventDefault();
              listRef.current?.focus({ preventScroll: true });
              return;
            }
            if (showSearch) {
              event.preventDefault();
              searchInputRef.current?.focus({ preventScroll: true });
            }
          }}
          onKeyDown={(event) => {
            if (event.target !== searchInputRef.current) {
              handleKeyNavigation(event);
            }
          }}
          className={cn(
            "w-[var(--radix-popover-trigger-width)] min-w-[11rem] max-w-[min(24rem,calc(100vw-24px))] overflow-hidden rounded-[14px] border border-[color:var(--app-separator)] bg-popover p-1.5 text-popover-foreground shadow-md",
            contentClassName,
          )}
        >
          {showSearch ? (
            <div
              data-slot="morphy-combobox-search"
              className="mb-1 flex h-9 items-center gap-2 rounded-[8px] border border-[color:var(--app-separator)] bg-black/[0.035] px-2.5 dark:bg-white/[0.055]"
            >
              <Search
                className="text-muted-foreground pointer-events-none size-3.5 shrink-0"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                role="searchbox"
                aria-label={searchPlaceholder}
                value={query}
                placeholder={searchPlaceholder}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setRenderLimit(INITIAL_WINDOW_LIMIT);
                  setHighlightedIndex(0);
                }}
                onKeyDown={handleKeyNavigation}
                className="text-foreground placeholder:text-muted-foreground h-full w-full min-w-0 bg-transparent text-[16px] outline-none sm:text-[13px]"
              />
              {query.length > 0 ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    setHighlightedIndex(0);
                    if (!isCoarseTouchDevice()) {
                      searchInputRef.current?.focus({ preventScroll: true });
                    }
                  }}
                  className="text-muted-foreground hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded-[5px] transition-colors"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}

          <div
            id={listboxId}
            ref={listRef}
            role="listbox"
            tabIndex={-1}
            onWheel={(event) => event.stopPropagation()}
            onTouchMove={(event) => event.stopPropagation()}
            onScroll={(event) => {
              if (filteredOptions.length <= visibleOptions.length) return;
              const el = event.currentTarget;
              if (el.scrollTop + el.clientHeight >= el.scrollHeight - 48) {
                setRenderLimit((prev) => prev + WINDOW_STEP);
              }
            }}
            className="flex max-h-64 flex-col gap-0.5 overflow-y-auto overscroll-contain"
          >
            {visibleOptions.length === 0 ? (
              <div
                data-slot="morphy-combobox-empty"
                className="text-muted-foreground px-2.5 py-3 text-center text-xs select-none"
              >
                {emptyMessage}
              </div>
            ) : (
              visibleOptions.map((option, idx) => {
                const isSelected = option.value === value;
                const isHighlighted = idx === highlightedIndex;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={option.disabled}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onClick={() => {
                      if (!option.disabled) {
                        commitChoice(option.value);
                      }
                    }}
                    className={cn(
                      "relative flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-[8px] py-1.5 pr-8 pl-2.5 text-left text-sm transition-colors duration-[120ms] ease-[cubic-bezier(0.22,1,0.36,1)] outline-none select-none disabled:pointer-events-none disabled:opacity-50",
                      isHighlighted
                        ? "bg-[color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-foreground"
                        : "text-popover-foreground hover:bg-[color-mix(in_srgb,var(--app-accent)_10%,transparent)]",
                      isSelected && "font-semibold",
                    )}
                  >
                    {option.icon ? (
                      <span className="flex shrink-0 items-center">{option.icon}</span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {isSelected ? (
                      <span className="pointer-events-none absolute right-2.5 flex size-4 items-center justify-center">
                        <CheckIcon className="size-4 text-current" aria-hidden="true" />
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}

export { MorphyCombobox as MorphySelect };
export type {
  MorphyComboboxOption as MorphySelectOption,
  MorphyComboboxProps as MorphySelectProps,
};
