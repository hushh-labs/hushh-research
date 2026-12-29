"use client";

import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import {
  runCompositorSpring,
  SPRING_PRESETS,
  type CompositorSpringTrack,
} from "../../physics/closed-form-spring";

type PresenceOptions = {
  /** Stable owner/session identity. Null invalidates the entire presentation. */
  scope: string | number | null;
  preset?: "sheet" | "dialog" | "fade";
  disabled?: boolean;
  onExitComplete?: () => void;
};

/**
 * Pass a state-backed target, or null to close. Render the returned target,
 * attaching rootRef to the fading layer and panelRef to its moving child.
 * While closing, make the root inert and release pointer, focus and Back
 * ownership. The caller owns focus restoration after a normal exit.
 */
export function useExitPresence<T>(
  live: T | null,
  { scope, preset = "dialog", disabled = false, onExitComplete }: PresenceOptions,
) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [held, setHeld] = useState<{ scope: string | number; target: T } | null>(null);
  // Adjust during render so an expired owner never paints for one extra frame.
  if (scope !== null && live !== null) {
    if (held?.scope !== scope || !Object.is(held.target, live)) setHeld({ scope, target: live });
  } else if (held && held.scope !== scope) {
    setHeld(null);
  }
  const target = scope !== null && held?.scope === scope ? held.target : null;
  const present = target !== null;
  const closing = present && live === null;
  const progress = useRef(0);
  const disconnected = useRef(false);
  const complete = useEffectEvent(() => {
    setHeld(null);
    onExitComplete?.();
  });

  // Activity disconnects layout effects but preserves state. Never replay an
  // interrupted dismissal or restore focus into a different visible pane.
  useLayoutEffect(() => () => {
    disconnected.current = true;
  }, []);

  useLayoutEffect(() => {
    if (!present) {
      progress.current = 0;
      return;
    }
    if (closing && disconnected.current) {
      setHeld(null);
      return;
    }
    disconnected.current = false;
    const root = rootRef.current;
    const panel = panelRef.current;
    const to = closing ? 0 : 1;
    if (!root || disabled || !root.animate ||
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      progress.current = to;
      if (root) root.style.opacity = String(to);
      if (panel) panel.style.transform = "";
      if (closing) complete();
      return;
    }

    const tracks: CompositorSpringTrack[] = [
      { element: root, property: "opacity", format: String },
    ];
    if (panel && preset !== "fade") {
      tracks.push({
        element: panel,
        property: "transform",
        format: preset === "sheet"
          ? value => `translate3d(0, ${100 * (1 - value)}%, 0)`
          : value => `scale(${0.95 + 0.05 * value})`,
      });
    }
    let current = true;
    const driver = runCompositorSpring({
      tracks,
      from: progress.current,
      to,
      options: {
        ...(closing ? SPRING_PRESETS.routePop : SPRING_PRESETS.routeModal),
        restDelta: 0.001,
        restSpeed: 0.01,
      },
      onComplete: () => {
        if (!current) return;
        progress.current = to;
        if (closing) complete();
      },
    });
    return () => {
      current = false;
      driver.cancel();
      progress.current = driver.getState().value;
    };
  }, [present, closing, scope, disabled, preset]);

  return { target, closing, rootRef, panelRef };
}
