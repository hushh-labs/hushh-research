"use client";

import * as Phosphor from "@phosphor-icons/react";
import { forwardRef, useRef } from "react";
import type { CanonicalIconProps } from "./legacy-ui-icons";
import { mergeSvgRefs, useNavIconMotion } from "./nav-icon-motion";

/**
 * Dedicated Agent Bar Voice icon (`AudioLines` / Phosphor `Waveform`) with
 * zero-rerender 720ms single-compositor-layer hover/tap pulse. Scoped strictly
 * to the persistent Agent Bar and Chat Bar so shared `AudioLines` icons stay
 * static with zero listener overhead.
 */
export const AgentVoiceIcon = forwardRef<SVGSVGElement, CanonicalIconProps>(
  function AgentVoiceIcon(
    {
      weight = "regular",
      strokeWidth: _strokeWidth,
      absoluteStrokeWidth: _absoluteStrokeWidth,
      ...props
    },
    ref,
  ) {
    const svgRef = useRef<SVGSVGElement | null>(null);
    useNavIconMotion(svgRef);
    return (
      <Phosphor.Waveform
        ref={mergeSvgRefs(svgRef, ref)}
        weight={weight}
        {...props}
        data-canonical-icon="true"
        data-nav-motion="voice"
      />
    );
  },
);

/**
 * Dedicated Agent Bar Plus icon (Phosphor `Plus`) with zero-rerender 720ms
 * 90-degree spring bloom on the root `<svg>` (single GPU compositor layer;
 * composes cleanly with Tailwind v4's `rotate: 45deg` open-menu state).
 * Scoped strictly to the Agent Bar / Chat Bar so shared `Plus` / `PlusIcon`
 * instances remain static.
 */
export const AgentPlusIcon = forwardRef<SVGSVGElement, CanonicalIconProps>(
  function AgentPlusIcon(
    {
      weight = "regular",
      strokeWidth: _strokeWidth,
      absoluteStrokeWidth: _absoluteStrokeWidth,
      ...props
    },
    ref,
  ) {
    const svgRef = useRef<SVGSVGElement | null>(null);
    useNavIconMotion(svgRef);
    return (
      <Phosphor.Plus
        ref={mergeSvgRefs(svgRef, ref)}
        weight={weight}
        {...props}
        data-canonical-icon="true"
        data-nav-motion="plus"
      />
    );
  },
);
