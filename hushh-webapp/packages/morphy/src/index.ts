/**
 * Morphy-UX
 * 
 * A self-contained, portable physics-based UI library for React + Tailwind.
 * Built for the Hussh agent platform.
 * 
 * @example
 * import { cn, useRipple, hushhColors, morphyGradients } from "@hushh/morphy";
 */

// Core utilities
export { cn } from "./ui/cn";

// Ripple physics
export { useRipple, Ripple, rippleKeyframes } from "./ui/ripple";

// Design tokens
export * from "./tokens";

// Variant styles and utilities
export {
  gradientPresets,
  getVariantStyles,
  getVariantStylesNoHover,
  getIconColor,
  getRippleColor,
  createGradient,
  getVariantGradient,
  getRippleGradient,
  glassEffect,
  opacityTransitions,
  opacityStates,
  createOpacityTransition,
} from "./ui/utils";

// Types
export type {
  ColorVariant,
  ComponentEffect,
  GradientDirection,
  IconPosition,
  IconConfig,
  ButtonVariant,
  CardVariant,
  EffectPreset,
  RippleState,
  RippleProps,
  RippleHookReturn,
} from "./ui/types";

// GSAP animations
export * from "./ui/gsap";
export * from "./ui/gsap-init";

// Motion presets (GSAP-based)
export * from "./tokens/motion";

// Surface primitives
export * from "./ui/surfaces";

// Icon utilities
export { useIconWeight } from "./ui/icon-theme-context";
export * from "./ui/icon-utils";

// Streaming components (ChatGPT/Perplexity-style)
export { useStreamingText } from "./ui/hooks/use-streaming-text";
export type {
  UseStreamingTextOptions,
  UseStreamingTextReturn,
} from "./ui/hooks/use-streaming-text";
export { StreamingCursor } from "./ui/streaming-cursor";
export type { StreamingCursorProps } from "./ui/streaming-cursor";
export { StreamingTextDisplay } from "./ui/streaming-text";
export type { StreamingTextDisplayProps } from "./ui/streaming-text";
export {
  ThinkingIndicator,
  StreamingStageIndicator,
} from "./ui/thinking-indicator";
export type {
  ThinkingIndicatorProps,
  StreamingStageIndicatorProps,
} from "./ui/thinking-indicator";
