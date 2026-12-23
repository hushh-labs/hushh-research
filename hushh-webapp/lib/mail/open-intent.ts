import type { PointerEvent } from "react";

/** The owner reaches for an email: the pointer arrives, the key focus lands, a finger goes down. */
export function openIntent(hint: (() => void) | undefined) {
  if (!hint) return {};
  return {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => { if (event.pointerType === "mouse") hint(); },
    onPointerDown: hint,
    onFocus: hint,
  };
}
