"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";

// Native field-sizing tracks wrapping, placeholder text and font changes. Older
// WebKit needs a measurement when the retained dock opens or its width changes.
// CSS owns both limits, so a long draft can scroll without growing the page.
function measure(field: HTMLTextAreaElement) {
  if (!field.clientWidth) return;
  field.style.height = "0px";
  field.style.height = `${field.scrollHeight}px`;
}

/** The tallest one-line text, or null while the actions sit on their own row. */
function oneLineLimit(field: HTMLTextAreaElement): number | null {
  const surface = field.closest<HTMLElement>("[data-one-editor]");
  if (!surface || !field.clientWidth || getComputedStyle(surface).flexWrap !== "nowrap") return null;
  const style = getComputedStyle(field);
  const line = parseFloat(style.lineHeight);
  return line > 0 ? line * 1.5 + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) : null;
}

/** Spaces alone are an empty draft. A line break is not: it needs the second row. */
const isBlank = (text: string) => !text.trim() && !text.includes("\n");

/**
 * The one-line composer opens into two rows when its text wraps or holds a line
 * break, or when `held` says the draft carries something besides text: a file, a
 * pasted document, a reply or a Drive selection. It stays open while any text
 * remains, so deleting words never moves the field under the caret. Only an empty
 * draft closes it. A native composer sizes itself, and opening this one would
 * restart its editor, so it is not measured.
 *
 * Styles are read when the field changes size, not on each key. A key costs one
 * height read and no style write.
 */
export function useComposerExpansion(
  ref: RefObject<HTMLTextAreaElement | null>,
  host: HTMLElement | null,
  visible: boolean,
  text: string,
  expanded: boolean,
  setExpanded: (expanded: boolean) => void,
  nativeOwned = false,
  held = false,
) {
  const limit = useRef<number | null>(null);
  const measured = visible && !expanded && !nativeOwned;

  useLayoutEffect(() => {
    const field = ref.current;
    if (!measured || !field) return;
    limit.current = oneLineLimit(field);
    if (typeof ResizeObserver === "undefined") return;
    // Rotation and new actions narrow the line without changing the text.
    const observer = new ResizeObserver(() => {
      limit.current = oneLineLimit(field);
      if (!isBlank(field.value) && limit.current !== null && field.scrollHeight >= limit.current) setExpanded(true);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [ref, host, measured, setExpanded]);

  useLayoutEffect(() => {
    if (!visible) return;
    if (held && !nativeOwned) {
      if (!expanded) setExpanded(true);
      return;
    }
    if (isBlank(text)) {
      if (expanded) setExpanded(false);
      return;
    }
    const field = ref.current;
    if (!measured || !field || limit.current === null) return;
    if (text.includes("\n") || field.scrollHeight >= limit.current) setExpanded(true);
  }, [ref, host, visible, measured, text, expanded, setExpanded, nativeOwned, held]);
}

export function useComposerFieldSize(
  ref: RefObject<HTMLTextAreaElement | null>,
  host: HTMLElement | null,
  visible: boolean,
  text: string,
  placeholder: string,
) {
  useLayoutEffect(() => {
    const field = ref.current;
    if (!visible || !field || window.CSS?.supports?.("field-sizing", "content")) return;
    measure(field);
  }, [ref, host, visible, text, placeholder]);

  useLayoutEffect(() => {
    const field = ref.current;
    if (!visible || !field || window.CSS?.supports?.("field-sizing", "content") ||
        typeof ResizeObserver === "undefined") return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === field.clientWidth) return;
      width = field.clientWidth;
      measure(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [ref, host, visible]);
}
