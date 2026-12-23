import type { PointerEvent } from "react";

import type { DraftRequest } from "./mail-brief";

/**
 * Hint handlers for a draft button: the owner is about to press it. A mouse hovering, the keyboard
 * focusing it and a finger going down all say so before the click lands.
 */
export function draftIntent(hint: ((request: DraftRequest) => void) | undefined, request: DraftRequest) {
  if (!hint) return {};
  return {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse") hint(request);
    },
    onPointerDown: () => hint(request),
    onFocus: () => hint(request),
  };
}
