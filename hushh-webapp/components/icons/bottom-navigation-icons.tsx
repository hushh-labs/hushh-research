"use client";

import * as Phosphor from "@phosphor-icons/react";
import { useRef, type ComponentType } from "react";
import definitions from "./bottom-navigation-icons.json";
import type { CanonicalIconProps } from "./legacy-ui-icons";
import { useNavIconMotion } from "./nav-icon-motion";

export { AgentPlusIcon, AgentVoiceIcon } from "./agent-bar-icons";

// Presentation only. Routes, order and actions remain in app-bottom-nav.ts.
// Native iOS asset generation reads bottom-navigation-icons.json directly via
// native-navigation-artwork.mjs; web glyphs render the exact same Phosphor SVG
// geometry while animating the root <svg> on a single GPU compositor layer.
export type BottomNavigationIconKey = keyof typeof definitions;
const glyphs: Record<string, Phosphor.Icon> = {
  ChatCircle: Phosphor.ChatCircle,
  SquaresFour: Phosphor.SquaresFour,
  Compass: Phosphor.Compass,
  Newspaper: Phosphor.Newspaper,
  MagnifyingGlass: Phosphor.MagnifyingGlass,
};

const MOTION_KEYS: Partial<Record<BottomNavigationIconKey, string>> = {
  chat: "one",
  dashboard: "dashboard",
  connect: "connect",
  feed: "feed",
};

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
    ...props
  }: CanonicalIconProps) {
    const svgRef = useRef<SVGSVGElement | null>(null);
    useNavIconMotion(svgRef, Boolean(motionKey));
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
    // A fresh component type would replace the SVG on every press, even
    // when selection changes only its inherited color.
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
