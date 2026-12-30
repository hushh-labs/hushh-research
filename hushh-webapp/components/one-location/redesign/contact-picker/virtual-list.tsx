"use client";

import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { measureElement, useVirtualizer } from "@tanstack/react-virtual";

import {
  CONTACT_ROW_HEIGHT_PX,
  ContactGroup,
} from "@/components/one-location/redesign/contact-picker/atoms";
import { shouldVirtualizeList } from "@/lib/one-location/contact-picker-controls";
import { cn } from "@/lib/utils";

/**
 * One list component for every roster in the picker.
 *
 * Windowing engages on exactly the same threshold that reveals the search
 * controls, and for two reasons that happen to agree:
 *
 *   * A virtualizer measuring three rows costs more than it saves.
 *   * jsdom reports every element as 0px tall, so a virtualized list renders
 *     almost nothing under test. Below the threshold the rows are plain DOM,
 *     which keeps small fixtures directly assertable — and the windowing that
 *     matters at 100 contacts still engages exactly where it is needed.
 *
 * Above the threshold the scroll container is capped so the page keeps ONE
 * scrolling surface per tab rather than nesting a tall inner scroller inside
 * an equally tall outer one.
 */
export function VirtualContactList<T>({
  items,
  getKey,
  renderItem,
  maxHeightClassName = "max-h-[52vh]",
  testId,
  ariaLabel,
  presentation = "grouped",
  scrollClassName,
  itemClassName,
  shellClassName,
  insetSeparators = false,
  getItemRole,
  scrollMode = "internal",
}: {
  items: readonly T[];
  getKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  maxHeightClassName?: string;
  testId?: string;
  ariaLabel?: string;
  /**
   * How the rows are dressed.
   *
   * `"grouped"` is the picker's own look and stays the default, so the two
   * surfaces already using this component are untouched: one card shell,
   * hairlines between rows.
   *
   * `"cards"` is for a list whose rows are ALREADY cards. The Ask flow renders
   * `TrustedPersonCard`, and wrapping those in the group shell would put a
   * card inside a card and draw a divider between two things that already have
   * their own edges. Windowing is the part worth sharing; the dressing is not.
   */
  presentation?: "grouped" | "cards";
  /** Replaces the scroll container's classes in `cards` presentation, so a
   *  caller keeps the scrollbar and spacing its screen already had. */
  scrollClassName?: string;
  /** Per-row wrapper classes in `cards` presentation. */
  itemClassName?: string;
  /** Optional class override on the grouped card shell (`ContactGroup`). */
  shellClassName?: string;
  /** Align row separators to the 68px standard person-row text start. */
  insetSeparators?: boolean;
  /**
   * Overrides one row's ARIA role.
   *
   * A list that carries section headers has rows that are NOT list items. The
   * default wraps every entry as `listitem` under the list's own role, which
   * would announce "Recent" as one of the people. Returning `"presentation"`
   * for a header takes it back out of the list without taking it off screen,
   * so a screen reader hears the heading and then the people under it.
   *
   * Omitted by every caller that has no headers, which keeps their markup
   * byte-identical.
   */
  getItemRole?: (item: T) => string | undefined;
  /** Page flows share the app scroll root instead of nesting a second scroller. */
  scrollMode?: "internal" | "page";
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualize = shouldVirtualizeList(items.length);
  const [pageScroll, setPageScroll] = useState<{ root: HTMLElement; margin: number } | null>(null);
  const measurePageScroll = useCallback(() => {
    const list = scrollRef.current;
    const root = scrollMode === "page"
      ? list?.closest<HTMLElement>('[data-app-scroll-root="true"]')
      : null;
    if (!list || !root) {
      setPageScroll((current) => current === null ? current : null);
      return;
    }
    const margin = list.getBoundingClientRect().top - root.getBoundingClientRect().top
      + root.scrollTop - root.clientTop;
    setPageScroll((current) => current?.root === root && current.margin === margin
      ? current : { root, margin });
  }, [scrollMode]);

  // Selection/search can move the list without resizing it. Measure after
  // each commit, and observe ancestors for font, viewport and sibling changes.
  useLayoutEffect(measurePageScroll);
  useLayoutEffect(() => {
    if (scrollMode !== "page" || !virtualize || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measurePageScroll);
    for (let node: HTMLElement | null = scrollRef.current; node; node = node.parentElement) {
      observer.observe(node);
      if (node.matches('[data-app-scroll-root="true"]')) break;
    }
    return () => observer.disconnect();
  }, [measurePageScroll, scrollMode, virtualize]);
  const scrollMargin = pageScroll?.margin ?? 0;
  const asCards = presentation === "cards";
  const estimatedRowHeight = CONTACT_ROW_HEIGHT_PX + (asCards ? 0 : 1);

  const virtualizer = useVirtualizer({
    count: virtualize ? items.length : 0,
    enabled: scrollMode === "internal" || pageScroll !== null,
    getScrollElement: () => scrollMode === "page" ? pageScroll?.root ?? null : scrollRef.current,
    initialOffset: () => scrollMode === "page" ? pageScroll?.root.scrollTop ?? 0 : 0,
    scrollMargin,
    estimateSize: () => estimatedRowHeight,
    // Five rows of runway on each side: enough that a fast flick never shows
    // blank space, small enough that a 100-person list still mounts ~15 rows.
    overscan: 5,
    getItemKey: (index) => getKey(items[index] as T),
    measureElement: (element, entry, instance) => {
      const height = measureElement(element, entry, instance);
      if (height > 0) return height;

      // A transient zero box is not a zero-height contact. Caching it would
      // give adjacent absolute rows the same offset and collapse the roster.
      // Keep the last layout until WebKit reports a real size again, while
      // continuing to accept positive growth and shrinkage for expanded rows.
      const index = instance.indexFromElement(element);
      const previous = instance.measurementsCache[index];
      return previous?.key === instance.options.getItemKey(index) &&
        previous.size > 0
        ? previous.size
        : estimatedRowHeight;
    },
  });

  const wrapShell = (content: ReactNode) =>
    asCards ? content : <ContactGroup className={shellClassName}>{content}</ContactGroup>;

  const insetSeparatorClassName =
    "relative after:pointer-events-none after:absolute after:bottom-0 after:left-[62px] after:right-3.5 after:h-px after:bg-[color:var(--app-separator)] after:content-[''] last:after:hidden";

  if (!virtualize) {
    return wrapShell(
      <div
        ref={scrollRef}
        data-testid={testId}
        data-no-auto-fade="true"
        aria-label={ariaLabel}
        role={ariaLabel ? "list" : undefined}
        className={asCards ? scrollClassName : undefined}
      >
        {items.map((item) => (
          <div
            key={getKey(item)}
            role={getItemRole?.(item) ?? (ariaLabel ? "listitem" : undefined)}
            className={
              asCards
                ? itemClassName
                : insetSeparators
                  ? insetSeparatorClassName
                  : undefined
            }
          >
            {renderItem(item)}
          </div>
        ))}
      </div>,
    );
  }

  return wrapShell(
    <div
      ref={scrollRef}
      data-testid={testId}
      data-virtualized="true"
      // Windowed rows mount during scrolling. Page-enter's mutation observer
      // must not tween/clear their transforms: those are the row offsets.
      // The surrounding group can still enter as one stable surface.
      data-no-auto-fade="true"
      aria-label={ariaLabel}
      role={ariaLabel ? "list" : undefined}
      className={cn(
        scrollMode === "page" ? "overflow-visible" : "overflow-y-auto overscroll-contain",
        // Momentum scrolling in the Capacitor webview; without it a long
        // roster scrolls with a dead, non-native feel on iOS.
        "[-webkit-overflow-scrolling:touch]",
        scrollMode === "internal" && (asCards ? scrollClassName : maxHeightClassName),
      )}
    >
      <div
        style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const item = items[virtualItem.index] as T;
          return (
            <div
              key={virtualItem.key}
              // Measured rather than assumed: a name that wraps to two lines
              // is taller than the estimate, and an unmeasured window drifts
              // out of register with its own scrollbar over 100 rows.
              ref={virtualizer.measureElement}
              data-index={virtualItem.index}
              role={
                getItemRole?.(item) ?? (ariaLabel ? "listitem" : undefined)
              }
              className={cn(
                "absolute left-0 top-0 w-full",
                asCards
                  ? itemClassName
                  : insetSeparators
                    ? insetSeparatorClassName
                    : "border-b border-[color:var(--app-separator)] last:border-b-0",
              )}
              style={{ transform: `translateY(${virtualItem.start - scrollMargin}px)` }}
            >
              {renderItem(item)}
            </div>
          );
        })}
      </div>
    </div>,
  );
}
