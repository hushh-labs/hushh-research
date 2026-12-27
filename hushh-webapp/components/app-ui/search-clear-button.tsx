"use client";

import { X } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";

import { cn } from "@/lib/utils";

/** Shared, touch-friendly clear affordance for controlled search fields. */
export function SearchClearButton({
  visible,
  label = "Clear search",
  onClear,
  className,
}: {
  visible: boolean;
  label?: string;
  onClear: () => void;
  className?: string;
}) {
  if (!visible) return null;

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onClear}
      className={cn(
        "absolute right-1 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 touch-manipulation items-center justify-center overflow-hidden rounded-full text-muted-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]",
        className,
      )}
    >
      <X className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
      <MaterialRipple variant="none" effect="glass" />
    </button>
  );
}
