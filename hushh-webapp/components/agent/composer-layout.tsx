"use client";

import { useLayoutEffect, type RefObject } from "react";

// Native field-sizing tracks wrapping, placeholder text and font changes. Older
// WebKit needs a measurement when the retained dock opens or its width changes.
// CSS owns both limits, so a long draft can scroll without growing the page.
function measure(field: HTMLTextAreaElement) {
  if (!field.clientWidth) return;
  field.style.height = "0px";
  field.style.height = `${field.scrollHeight}px`;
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
