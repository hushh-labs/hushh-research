"use client";

import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { useLayoutEffect, type RefObject } from "react";

/**
 * Publishes the centered One header's identity pill layout box onto the header
 * so the shared top dim (`app/globals.css`, `.agent-chat-header::before`) ends
 * just below the pill once scroll compaction lifts it into the bar row.
 *
 * Reads offset geometry, which ignores the compaction transform, so the values
 * only change when the header's layout does (font load, width, artwork size),
 * never per scroll frame. When the portrait is hidden (split pane) or absent
 * (native compact header) the variables are cleared and the dim falls back to
 * the bar row.
 *
 * Self-contained (no module-scope references) so layout tests can run the same
 * function inside a browser page.
 */
export function publishOneHeaderPillGeometry(header: HTMLElement): void {
  const write = (name: string, value: string | null) => {
    if (value === null) {
      if (header.style.getPropertyValue(name)) header.style.removeProperty(name);
      return;
    }
    if (header.style.getPropertyValue(name) !== value) header.style.setProperty(name, value);
  };
  const identity = header.querySelector<HTMLElement>(
    ':scope > [data-agent-chat-header-region="identity"]',
  );
  const pill = identity?.querySelector<HTMLElement>(
    ":scope > [data-agent-chat-identity-pill]",
  );
  const measurable =
    header.dataset.oneCenteredHeader === "true" &&
    identity !== null &&
    identity !== undefined &&
    pill !== null &&
    pill !== undefined &&
    identity.offsetParent === header &&
    pill.offsetParent === identity &&
    pill.offsetHeight > 0;
  if (!measurable) {
    write("--one-header-pill-top", null);
    write("--one-header-pill-height", null);
    return;
  }
  write("--one-header-pill-top", `${identity.offsetTop + pill.offsetTop}px`);
  write("--one-header-pill-height", `${pill.offsetHeight}px`);
}

/** Keeps the header pill geometry current for the split section's header. */
export function useOneHeaderPillGeometry(sectionRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const header = sectionRef.current?.querySelector<HTMLElement>(
      ":scope > .agent-chat-header",
    );
    if (!header) return;
    let cancel: (() => void) | undefined;
    const publish = () => {
      cancel?.();
      if (isMotionActive()) cancel = afterMotion(publish);
      else publishOneHeaderPillGeometry(header);
    };
    if (typeof ResizeObserver === "undefined") {
      publish();
      return () => cancel?.();
    }
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    const pill = header.querySelector<HTMLElement>("[data-agent-chat-identity-pill]");
    if (pill) observer.observe(pill);
    return () => {
      observer.disconnect();
      cancel?.();
    };
  }, [sectionRef]);
}

/**
 * Ignores a tap on chat content that is hidden behind the One header or the
 * message bar. Their solid backdrops let touches through so the chat still
 * scrolls from there, which also let a tap press a card button nobody could see.
 */
export function ignoreTapBehindChatBars(
  event: {
    currentTarget: HTMLElement;
    target: EventTarget;
    clientY: number;
    detail: number;
    preventDefault: () => void;
    stopPropagation: () => void;
  },
  messageBar: Pick<Element, "getBoundingClientRect"> | null,
): void {
  // Keyboard presses report no click count. Dialogs opened from the chat sit above it.
  if (event.detail === 0 || !event.currentTarget.contains(event.target as Node)) return;
  const pill = event.currentTarget
    .closest('[data-one-chat-split-section="true"]')
    ?.querySelector(".agent-chat-header[data-one-centered-header] [data-agent-chat-identity-pill]");
  const bar = messageBar?.getBoundingClientRect();
  const behindHeader = pill && event.clientY < pill.getBoundingClientRect().bottom;
  // A bar that is not on screen has no height.
  const behindMessageBar = bar && bar.height > 0 && event.clientY >= bar.top;
  if (!behindHeader && !behindMessageBar) return;
  event.preventDefault();
  event.stopPropagation();
}
