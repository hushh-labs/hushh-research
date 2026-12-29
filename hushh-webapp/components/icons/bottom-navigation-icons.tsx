"use client";

import { ChatCircle, Compass, MagnifyingGlass, Newspaper, SquaresFour, type Icon as PhosphorIcon } from "@phosphor-icons/react";
import { SPRING_PRESETS, springLinearEasing } from "@hushh/morphy/physics";
import { useLayoutEffect, useRef, type ComponentType } from "react";
import definitions from "./bottom-navigation-icons.json";
import type { CanonicalIconProps } from "./legacy-ui-icons";
import { useNavIconMotion } from "./nav-icon-motion";

export { AgentPlusIcon, AgentVoiceIcon } from "./agent-bar-icons";

// Standalone glyphs and native artwork share the Phosphor definitions.
// The segmented bar supplies its selection state to the multipart artwork.
export type BottomNavigationIconKey = keyof typeof definitions;
const glyphs: Record<string, PhosphorIcon> = {
  ChatCircle,
  SquaresFour,
  Compass,
  Newspaper,
  MagnifyingGlass,
};

const MOTION_KEYS: Partial<Record<BottomNavigationIconKey, string>> = {
  chat: "one",
  dashboard: "dashboard",
  connect: "connect",
  feed: "feed",
};

const artwork = {
  chat: (
    <g data-part="bubble" style={{ transformOrigin: "12px 13px" }}>
      <path d="M12 3.5a8.5 8.5 0 0 0-7.4 12.7l-1.1 3.6 3.7-1A8.5 8.5 0 1 0 12 3.5Z" fillOpacity=".16" />
      <g stroke="none">
        <circle data-part="dot" cx="8.5" cy="12" r="1.2" style={{ transformOrigin: "8.5px 12px" }} />
        <circle data-part="dot" cx="12" cy="12" r="1.2" style={{ transformOrigin: "12px 12px" }} />
        <circle data-part="dot" cx="15.5" cy="12" r="1.2" style={{ transformOrigin: "15.5px 12px" }} />
      </g>
    </g>
  ),
  dashboard: (
    <>
      <rect data-part="tl" x="4" y="4" width="6.5" height="6.5" rx="1.8" fillOpacity=".14" style={{ transformOrigin: "7.5px 7.5px" }} />
      <rect data-part="tr" x="13.5" y="4" width="6.5" height="6.5" rx="1.8" fillOpacity=".32" style={{ transformOrigin: "16.5px 7.5px" }} />
      <rect data-part="bl" x="4" y="13.5" width="6.5" height="6.5" rx="1.8" fillOpacity=".14" style={{ transformOrigin: "7.5px 16.5px" }} />
      <rect data-part="br" x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8" fillOpacity=".14" style={{ transformOrigin: "16.5px 16.5px" }} />
    </>
  ),
  connect: (
    <>
      <circle data-part="ring" cx="12" cy="12" r="8.5" fillOpacity=".12" style={{ transformOrigin: "12px 12px" }} />
      <polygon data-part="needle" points="15.8,8.2 13.4,13.4 8.2,15.8 10.6,10.6" style={{ transformOrigin: "12px 12px" }} />
    </>
  ),
  feed: (
    <>
      <rect data-part="page" x="4" y="4.5" width="16" height="15" rx="2.4" fillOpacity=".14" style={{ transformOrigin: "12px 13px" }} />
      <g data-part="lines">
        <line x1="7.5" y1="9" x2="16.5" y2="9" />
        <line x1="7.5" y1="12.5" x2="16.5" y2="12.5" />
        <line x1="7.5" y1="16" x2="12.5" y2="16" />
      </g>
    </>
  ),
  search: null,
};

const cycleMs = 720;
const { easing } = springLinearEasing(SPRING_PRESETS.press);

function pose(offset: number, transform: string, opacity = 1) {
  return { offset, transform, opacity, easing };
}

const poses = {
  bubble: [pose(.28, "translateY(-1.8px) scale(1.06)"), pose(.62, "translateY(.5px) scale(.98)")],
  dot: [pose(.35, "translateY(-1.6px) scale(1.32)"), pose(.70, "translateY(.4px) scale(.92)", .9)],
  tl: [pose(.38, "translate(-1.1px,-1.1px) scale(1.04)"), pose(.72, "translate(.2px,.2px) scale(.98)")],
  tr: [pose(.38, "translate(1.4px,-1.4px) scale(1.12) rotate(7deg)"), pose(.72, "translate(-.2px,.2px) scale(.98) rotate(-2deg)")],
  bl: [pose(.38, "translate(-1.1px,1.1px) scale(1.04)"), pose(.72, "translate(.2px,-.2px) scale(.98)")],
  br: [pose(.38, "translate(1.1px,1.1px) scale(1.04)"), pose(.72, "translate(-.2px,-.2px) scale(.98)")],
  ring: [pose(.35, "scale(1.05)"), pose(.70, "scale(.99)")],
  needle: [pose(.28, "rotate(34deg) scale(1.1)"), pose(.60, "rotate(-14deg) scale(1.02)"), pose(.82, "rotate(5deg)")],
  page: [pose(.34, "translateY(-1.5px) rotate(-3.5deg)"), pose(.68, "translateY(.3px) rotate(1deg)")],
  lines: [pose(.32, "translateY(-1.2px)", .78), pose(.65, "translateY(.6px)")],
} as const;

function variant(
  key: BottomNavigationIconKey,
  glyph: string,
  weight: string,
): ComponentType<CanonicalIconProps> {
  const Glyph = glyphs[glyph];
  if (!Glyph || (weight !== "duotone" && weight !== "regular" && weight !== "fill")) {
    throw new Error("Invalid bottom navigation icon definition");
  }
  const AdmittedGlyph = Glyph;
  const admittedWeight: CanonicalIconProps["weight"] = weight;
  const motionKey = MOTION_KEYS[key];
  function NavigationIcon({
    strokeWidth: _strokeWidth,
    absoluteStrokeWidth: _absoluteStrokeWidth,
    "data-segment-icon-variant": state,
    ...props
  }: CanonicalIconProps & { "data-segment-icon-variant"?: string }) {
    const svgRef = useRef<SVGSVGElement | null>(null);
    const segmented = state !== undefined && artwork[key] !== null;
    useNavIconMotion(svgRef, !segmented && Boolean(motionKey));
    const playing = useRef<{ animation: Animation; peakMs: number }[]>([]);
    const previous = useRef(state);
    useLayoutEffect(() => {
      if (!segmented || !window.matchMedia) return;
      const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
      const stop = () => {
        playing.current.forEach(({ animation }) => animation.cancel());
        playing.current = [];
      };
      motion.addEventListener?.("change", stop);
      return () => {
        motion.removeEventListener?.("change", stop);
        stop();
      };
    }, [segmented]);

    useLayoutEffect(() => {
      if (previous.current === state) return;
      previous.current = state;
      const svg = svgRef.current;
      if (
        !segmented || !svg?.animate || !window.CSS?.supports?.("animation-timing-function", easing) ||
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      ) return;
      const active = state === "active";
      if (playing.current.some(({ animation }) => animation.playState === "running")) {
        // Once the recoil starts, keep settling instead of replaying the peak backwards.
        for (const { animation, peakMs } of playing.current) {
          if (animation.playState !== "running") continue;
          if (!active && Number(animation.currentTime) > peakMs) continue;
          if ((animation.playbackRate > 0) !== active) animation.reverse();
        }
      } else if (active) {
        let delay = 0;
        playing.current = Array.from(svg.querySelectorAll("[data-part]"), (part) => {
          const name = part.getAttribute("data-part") as keyof typeof poses;
          const frames = poses[name];
          const peakMs = delay + cycleMs * frames[0].offset;
          const animation = part.animate([pose(0, "none"), ...frames, pose(1, "none")], {
            duration: cycleMs,
            delay,
          });
          if (name === "dot") delay += 65;
          return { animation, peakMs };
        });
      }
    }, [segmented, state]);

    if (segmented) {
      const { size = "1em", weight: _weight, mirrored: _mirrored, alt, ...svgProps } = props;
      return (
        <svg
          ref={svgRef}
          width={size}
          height={size}
          viewBox="0 0 24 24"
          overflow="visible"
          fill="currentColor"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          data-canonical-icon="true"
          data-nav-motion={motionKey}
          data-segment-icon-variant={state}
          {...svgProps}
        >
          {alt && <title>{alt}</title>}
          {artwork[key]}
        </svg>
      );
    }
    return (
      <AdmittedGlyph
        ref={svgRef}
        {...props}
        weight={admittedWeight}
        data-canonical-icon="true"
        data-nav-motion={motionKey}
      />
    );
  }
  return NavigationIcon;
}

export const BOTTOM_NAVIGATION_ICONS = Object.fromEntries(
  Object.entries(definitions).map(([key, definition]) => {
    // Keep the same SVG and timelines when the selected tab changes.
    const typedKey = key as BottomNavigationIconKey;
    const icon = variant(typedKey, definition.glyph, definition.weight);
    const activeIcon = definition.selectedWeight === definition.weight
      ? icon
      : variant(typedKey, definition.glyph, definition.selectedWeight);
    return [key, { icon, activeIcon }];
  }),
) as Record<BottomNavigationIconKey, {
  icon: ComponentType<CanonicalIconProps>;
  activeIcon?: ComponentType<CanonicalIconProps>;
}>;
