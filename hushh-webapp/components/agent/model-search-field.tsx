// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

"use client";

import { Search, X } from "@/components/icons";
import { cn } from "@/lib/utils";

/** From this many choices on, a model list offers a search. */
export const MODEL_SEARCH_MIN = 5;

export function matchesModel(query: string, ...names: (string | null | undefined)[]): boolean {
  const wanted = query.trim().toLowerCase();
  return !wanted || names.some((name) => name?.toLowerCase().includes(wanted));
}

/**
 * On opening a menu that has a search: a mouse can type at once, while a finger
 * taps the search first, so the keyboard never rises uninvited. Returns false
 * when the menu has no search and keeps its own first focus.
 */
export function focusModelSearch(event: Event, menu: HTMLElement | null, onTouch?: () => void): boolean {
  const search = menu?.querySelector<HTMLInputElement>("[data-model-search] input");
  if (!search) return false;
  event.preventDefault();
  if (!window.matchMedia("(pointer: coarse)").matches) search.focus({ preventScroll: true });
  else if (onTouch) onTouch();
  else menu?.focus({ preventScroll: true });
  return true;
}

export function ModelSearchField({ value, onChange, onEnterList, onPickFirst, className }: {
  value: string;
  onChange: (value: string) => void;
  /** Arrow down leaves the search for the first match. */
  onEnterList: () => void;
  /** Return uses the first match, once something was typed. */
  onPickFirst: () => void;
  className?: string;
}) {
  return (
    <div data-model-search className={cn("mb-1 flex h-11 items-center gap-2 bg-foreground/[0.05] pl-3 focus-within:ring-2 focus-within:ring-inset focus-within:ring-primary", className)}>
      <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <input type="text" role="searchbox" aria-label="Search models" placeholder="Search models" autoComplete="off" autoCapitalize="none" spellCheck={false}
        value={value} onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && !(event.key === "Enter" && value.trim())) return;
          event.preventDefault();
          if (event.key === "Enter") onPickFirst();
          else onEnterList();
        }}
        className="h-full min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm" />
      {value ? (
        <button type="button" aria-label="Clear search" onClick={() => onChange("")}
          className="flex size-11 shrink-0 items-center justify-center rounded-[inherit] text-muted-foreground hover:text-foreground">
          <X aria-hidden className="size-4" />
        </button>
      ) : null}
    </div>
  );
}

export const noModelMatch = <p role="status" className="px-3 py-3 text-sm text-muted-foreground">No matches found</p>;
