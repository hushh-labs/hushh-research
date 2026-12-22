"use client";

/**
 * Catalog-validated `hussh.ai:morphy-one/v1` A2UI surface builders for the
 * value-first post-sign-in onboarding journey.
 *
 * Every surface obeys the Six Quiet Precision A2UI Laws:
 * - Top-to-bottom reading order: Header -> Tracker -> Inputs -> Single Commitment Footer
 * - Symmetric 50/50 paired ActionRow (secondary left, primary right, labels <= 15 chars)
 * - Zero raw `<select>`, zero internal jargon, zero em/en dashes
 */
import {
  applyA2uiMessage,
  ONE_A2UI_CATALOG,
  type A2uiComponent,
  type A2uiSurface,
} from "@/lib/a2ui/surface-store";
import { DEFAULT_ONE_NAME } from "@/lib/agent/one-name-preference";
import {
  VALUE_FIRST_STYLE_DESCRIPTIONS,
  VALUE_FIRST_STYLE_LABELS,
  type ValueFirstStylePreset,
} from "@/lib/onboarding/value-first-onboarding-state";

function createValidatedSurface(
  surfaceId: string,
  components: A2uiComponent[],
): A2uiSurface {
  const surfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      surfaceId,
      catalogId: ONE_A2UI_CATALOG,
      components,
    },
  });
  const surface = surfaces.get(surfaceId);
  if (!surface || surface.components.size !== components.length) {
    throw new Error(`Invalid A2UI onboarding surface: ${surfaceId}`);
  }
  return surface;
}

export function buildOnboardingNameSurface(params: {
  initialPreset: "One" | "Jack" | "Max" | "custom";
  initialCustomName: string;
}): A2uiSurface {
  const customDefault =
    params.initialPreset === "custom" ? params.initialCustomName : "";

  return createValidatedSurface("onboarding-step-name", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "Name your agent",
      subtitle: "Keep One or choose any name you prefer.",
      capabilityAccent: "neutral",
      surfaceTone: "default",
      children: ["tracker", "name_presets", "custom_name", "footer_actions"],
    },
    {
      id: "tracker",
      component: "StepTracker",
      steps: [
        { label: "Name", status: "active" },
        { label: "Style", status: "pending" },
        { label: "Connect", status: "pending" },
      ],
    },
    {
      id: "name_presets",
      component: "SegmentedFilter",
      fieldName: "namePreset",
      label: "Quick picks",
      defaultValue: params.initialPreset,
      options: [
        { value: DEFAULT_ONE_NAME, label: DEFAULT_ONE_NAME },
        { value: "Jack", label: "Jack" },
        { value: "Max", label: "Max" },
        { value: "custom", label: "Custom" },
      ],
    },
    {
      id: "custom_name",
      component: "TextField",
      fieldName: "customName",
      label: "Custom name",
      placeholder: "e.g. Jarvis",
      description:
        "Optional. Up to 16 characters. Leave blank to keep your quick pick.",
      defaultValue: customDefault,
    },
    {
      id: "footer_actions",
      component: "ActionRow",
      align: "end",
      actions: [
        {
          id: "skip_name",
          label: "Keep One",
          intent: "onboarding.name_keep_default",
          variant: "secondary",
        },
        {
          id: "continue_name",
          label: "Continue",
          intent: "onboarding.name_continue",
          variant: "primary",
        },
      ],
    },
  ]);
}

export function buildOnboardingStyleSurface(params: {
  agentName: string;
  initialPreset: ValueFirstStylePreset;
  initialCustomNote: string;
}): A2uiSurface {
  const safeName = params.agentName.trim() || DEFAULT_ONE_NAME;
  return createValidatedSurface("onboarding-step-style", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "Conversation style",
      subtitle: `Pick how ${safeName} writes to you. Change this anytime.`,
      capabilityAccent: "neutral",
      surfaceTone: "default",
      children: ["tracker", "style_preset", "custom_style_note", "footer_actions"],
    },
    {
      id: "tracker",
      component: "StepTracker",
      steps: [
        { label: "Name", status: "completed" },
        { label: "Style", status: "active" },
        { label: "Connect", status: "pending" },
      ],
    },
    {
      id: "style_preset",
      component: "RadioChoice",
      fieldName: "stylePreset",
      label: "Reply style",
      defaultValue: params.initialPreset,
      options: [
        {
          value: "warm_balanced",
          label: VALUE_FIRST_STYLE_LABELS.warm_balanced,
          description: VALUE_FIRST_STYLE_DESCRIPTIONS.warm_balanced,
        },
        {
          value: "direct_concise",
          label: VALUE_FIRST_STYLE_LABELS.direct_concise,
          description: VALUE_FIRST_STYLE_DESCRIPTIONS.direct_concise,
        },
        {
          value: "deep_thorough",
          label: VALUE_FIRST_STYLE_LABELS.deep_thorough,
          description: VALUE_FIRST_STYLE_DESCRIPTIONS.deep_thorough,
        },
        {
          value: "custom",
          label: VALUE_FIRST_STYLE_LABELS.custom,
          description: VALUE_FIRST_STYLE_DESCRIPTIONS.custom,
        },
      ],
    },
    {
      id: "custom_style_note",
      component: "TextField",
      fieldName: "customStyleNote",
      label: "Custom style note",
      placeholder:
        "Example: Lead with a one-line answer, then 3 crisp action bullets.",
      description:
        "Optional. Used when you choose Custom style or want extra guidance.",
      multiline: true,
      defaultValue: params.initialCustomNote,
    },
    {
      id: "footer_actions",
      component: "ActionRow",
      align: "end",
      actions: [
        {
          id: "back_style",
          label: "Back",
          intent: "onboarding.style_back",
          variant: "secondary",
        },
        {
          id: "continue_style",
          label: "Continue",
          intent: "onboarding.style_continue",
          variant: "primary",
        },
      ],
    },
  ]);
}
