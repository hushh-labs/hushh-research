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
  type ValueFirstConnectorId,
  type ValueFirstOnboardingStep,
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

/** Text the catalog accepts as a default; a longer note is kept by the host. */
const TEXT_DEFAULT_MAX = 1000;

const STEPS: readonly { id: ValueFirstOnboardingStep; label: string }[] = [
  { id: "name", label: "Name" },
  { id: "connectors", label: "Connect" },
  { id: "style", label: "Style" },
];

function stepTracker(current: ValueFirstOnboardingStep): A2uiComponent {
  const currentIndex = STEPS.findIndex((step) => step.id === current);
  return {
    id: "tracker",
    component: "StepTracker",
    steps: STEPS.map((step, index) => ({
      label: step.label,
      status:
        index < currentIndex
          ? "completed"
          : index === currentIndex
            ? "active"
            : "pending",
    })),
  };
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
    stepTracker("name"),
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

export type OnboardingConnectorState = "connected" | "checking" | "available";

export interface OnboardingConnectorRow {
  id: ValueFirstConnectorId;
  title: string;
  value: string;
  state: OnboardingConnectorState;
}

export const CONNECT_INTENT_PREFIX = "onboarding.connect:";

/** What One can do with each app, next to its real connection state. */
export function buildOnboardingConnectorsSurface(params: {
  connectors: readonly OnboardingConnectorRow[];
}): A2uiSurface {
  const rows = params.connectors.flatMap((connector, index): A2uiComponent[] => {
    const id = `connector_${connector.id}`;
    return [
      ...(index > 0
        ? [{ id: `${id}_line`, component: "SeparatorLine" } as const]
        : []),
      {
        id,
        component: "SectionStack",
        direction: "horizontal",
        gap: "default",
        children: [`${id}_text`, `${id}_state`],
      },
      {
        id: `${id}_text`,
        component: "SectionStack",
        gap: "tight",
        children: [`${id}_title`, `${id}_value`],
      },
      {
        id: `${id}_title`,
        component: "TextBlock",
        emphasis: "title",
        text: connector.title,
      },
      {
        id: `${id}_value`,
        component: "TextBlock",
        emphasis: "muted",
        text: connector.value,
      },
      connector.state === "connected"
        ? {
            id: `${id}_state`,
            component: "StatusBadge",
            label: "Connected",
            semanticRole: "success",
          }
        : {
            id: `${id}_state`,
            component: "ActionRow",
            actions: [
              {
                id: `${id}_connect`,
                label: connector.state === "checking" ? "Checking" : "Connect",
                intent: `${CONNECT_INTENT_PREFIX}${connector.id}`,
                variant: "outline",
                disabled: connector.state === "checking",
              },
            ],
          },
    ];
  });
  const rowIds = params.connectors.flatMap((connector, index) => [
    ...(index > 0 ? [`connector_${connector.id}_line`] : []),
    `connector_${connector.id}`,
  ]);

  return createValidatedSurface("onboarding-step-connectors", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "What I can help with",
      subtitle: "Connect what helps today. You can add the rest anytime.",
      capabilityAccent: "neutral",
      surfaceTone: "default",
      children: ["tracker", ...rowIds, "footer_actions"],
    },
    stepTracker("connectors"),
    ...rows,
    {
      id: "footer_actions",
      component: "ActionRow",
      align: "end",
      actions: [
        {
          id: "back_connectors",
          label: "Back",
          intent: "onboarding.connectors_back",
          variant: "secondary",
        },
        {
          id: "continue_connectors",
          label: "Continue",
          intent: "onboarding.connectors_continue",
          variant: "primary",
        },
      ],
    },
  ]);
}

/** Something the person has to do before setup can finish. */
export interface OnboardingBlocker {
  id: "phone" | "ai_key" | "workspace";
  title: string;
  description: string;
  actionLabel: string;
  intent: string;
}

export function buildOnboardingStyleSurface(params: {
  agentName: string;
  initialPreset: ValueFirstStylePreset;
  initialCustomNote: string;
  blockers: readonly OnboardingBlocker[];
  disclosure: { summary: string; detail: string };
  finish: { ready: boolean; preparing: boolean };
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
      children: [
        "tracker",
        "style_preset",
        "custom_style_note",
        ...params.blockers.flatMap((blocker) => [
          `blocker_${blocker.id}`,
          `blocker_${blocker.id}_action`,
        ]),
        "privacy",
        "footer_actions",
      ],
    },
    stepTracker("style"),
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
      defaultValue: params.initialCustomNote.slice(0, TEXT_DEFAULT_MAX),
    },
    ...params.blockers.flatMap((blocker): A2uiComponent[] => [
      {
        id: `blocker_${blocker.id}`,
        component: "AlertBanner",
        title: blocker.title,
        description: blocker.description,
        semanticRole: "warning",
      },
      {
        id: `blocker_${blocker.id}_action`,
        component: "ActionRow",
        actions: [
          {
            id: `blocker_${blocker.id}_open`,
            label: blocker.actionLabel,
            intent: blocker.intent,
            variant: "outline",
          },
        ],
      },
    ]),
    {
      // The summary stays readable while the section is closed, so nobody
      // finishes setup without the notice in view.
      id: "privacy",
      component: "DisclosureSection",
      title: "Public information about you",
      summary: params.disclosure.summary,
      children: ["privacy_detail"],
    },
    {
      id: "privacy_detail",
      component: "TextBlock",
      emphasis: "muted",
      text: params.disclosure.detail,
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
          id: "finish_setup",
          label: params.finish.preparing ? "Getting ready" : "Finish setup",
          intent: "onboarding.finish",
          variant: "primary",
          disabled: !params.finish.ready || params.finish.preparing,
        },
      ],
    },
  ]);
}
