"use client";

import { useLayoutEffect, type RefObject } from "react";

const PILL_TOP_VAR = "--one-header-pill-top";
const PILL_HEIGHT_VAR = "--one-header-pill-height";

function writeVar(style: CSSStyleDeclaration, name: string, value: string | null) {
  if (value === null) {
    if (style.getPropertyValue(name)) style.removeProperty(name);
    return;
  }
  if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
}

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
 */
export function publishOneHeaderPillGeometry(header: HTMLElement): void {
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
    writeVar(header.style, PILL_TOP_VAR, null);
    writeVar(header.style, PILL_HEIGHT_VAR, null);
    return;
  }
  writeVar(header.style, PILL_TOP_VAR, `${identity.offsetTop + pill.offsetTop}px`);
  writeVar(header.style, PILL_HEIGHT_VAR, `${pill.offsetHeight}px`);
}

/** Keeps the header pill geometry current for the split section's header. */
export function useOneHeaderPillGeometry(sectionRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const header = sectionRef.current?.querySelector<HTMLElement>(
      ":scope > .agent-chat-header",
    );
    if (!header) return;
    const publish = () => publishOneHeaderPillGeometry(header);
    publish();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    const pill = header.querySelector<HTMLElement>("[data-agent-chat-identity-pill]");
    if (pill) observer.observe(pill);
    return () => observer.disconnect();
  }, [sectionRef]);
}
