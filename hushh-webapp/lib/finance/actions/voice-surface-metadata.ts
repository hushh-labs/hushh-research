"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { useVoiceSurfaceActive } from "@/lib/finance/actions/voice-surface-activity";
import type {
  VoiceSurfaceActionDefinition,
  VoiceSurfaceConceptDefinition,
  VoiceSurfaceControlDefinition,
  VoiceSurfaceDefinition,
  VoiceSurfaceSectionDefinition,
} from "@/lib/finance/actions/voice-types";

export type {
  VoiceSurfaceActionDefinition,
  VoiceSurfaceConceptDefinition,
  VoiceSurfaceControlDefinition,
  VoiceSurfaceDefinition,
  VoiceSurfaceSectionDefinition,
} from "@/lib/finance/actions/voice-types";

/**
 * A screen reporting that it currently cannot do the thing it exists to do,
 * together with the action that fixes it.
 *
 * The emergency-contacts screen is the case this was built for: it says "no
 * connections" and stops there, when what the person needs to know is that
 * connections are made in Connect. A screen in that state is not broken and
 * not blocked by a guard -- it is simply waiting on something that lives
 * somewhere else -- so nothing in the action gateway could express it.
 *
 * `reason` is spoken aloud, so it must be safe to say and must describe the
 * situation rather than name any person. `remedyActionId` is a generated
 * gateway id: the trust boundary drops the whole dead end if the id is not one
 * this route is allowed to run, so a screen cannot invent a destination.
 */
export type VoiceSurfaceDeadEnd = {
  reason: string;
  remedyActionId: string;
};

export type VoiceSurfaceMetadata = {
  /** Route publisher lease that owns this composed inventory. */
  publisherRouteKey?: string | null;
  surfaceDefinition?: VoiceSurfaceDefinition | null;
  screenId?: string | null;
  title?: string | null;
  purpose?: string | null;
  primaryEntity?: string | null;
  /**
   * What the person is looking at, in words safe to say out loud.
   *
   * Deliberately separate from `primaryEntity`, which several surfaces set to
   * an investor's display name or email address. That one stays redacted at
   * the trust boundary; this one is opt-in, so a surface only names its
   * subject when naming it is harmless -- a ticker, a document title.
   */
  spokenSubject?: string | null;
  /** Set only while the screen is genuinely stuck; see the type's own note. */
  deadEnd?: VoiceSurfaceDeadEnd | null;
  sections?: VoiceSurfaceSectionDefinition[];
  actions?: VoiceSurfaceActionDefinition[];
  controls?: VoiceSurfaceControlDefinition[];
  concepts?: Array<VoiceSurfaceConceptDefinition | string>;
  activeSection?: string | null;
  activeTab?: string | null;
  visibleModules?: string[];
  selectedEntity?: string | null;
  focusedWidget?: string | null;
  modalState?: string | null;
  activeFilters?: string[];
  searchQuery?: string | null;
  selectedObjects?: string[];
  availableActions?: string[];
  busyOperations?: string[];
  /**
   * Browser-local. Anything a surface wants to keep about itself, including
   * internal plumbing -- one surface publishes a raw cache key containing a
   * user id here, and a test asserts that value never reaches the voice
   * snapshot. This field does not cross the trust boundary and must not start.
   */
  screenMetadata?: Record<string, unknown>;
  /**
   * State the surface is deliberately offering to the agent.
   *
   * Separate from screenMetadata because that map is a mixed bag: it carries
   * plumbing alongside real state, and no automatic rule reliably tells
   * `circle_count` (a fact a person asks about) from `raw_cache_key` (an
   * internal handle that happens to contain a user id). Making the safe half
   * explicit is the only version of this that cannot leak by accident -- a
   * surface has to name what it is offering.
   *
   * Scalars only. Values reach the model's prompt, so publish counts, states
   * and flags -- never names, addresses, tokens or identifiers.
   */
  screenState?: Record<string, string | number | boolean | null>;
  /**
   * The circle this screen is about, when it is about exactly one. The one
   * identifier a Location surface may publish: it travels as its own typed
   * `app_context` field (never inside `screenState`) and lets One read "this
   * circle" through the authorized service. Null everywhere else.
   */
  activeCircleId?: string | null;
  activeControlId?: string | null;
  lastInteractedControlId?: string | null;
  /** Authored description of the currently mounted interaction layer. */
  interactionLayer?: VoiceInteractionLayerV1 | null;
};

export type VoiceSurfacePublisherRole =
  "route" | "chrome" | "interaction_layer";

export type VoiceInteractionLayerModality = "nonmodal" | "modal" | "blocking";
export type VoiceInteractionLayerLifecycle = "opening" | "open" | "closing";
export type VoiceInteractionLayerAgentContinuity =
  "interactive" | "ambient" | "suppressed";

export type VoiceInteractionLayerOption = {
  id: string;
  label: string;
  actionId?: string | null;
  description?: string | null;
};

/**
 * Redacted, authored facts about a dialog, popover, sheet, or menu.
 *
 * This is context for One and deterministic policy. It is not an action
 * registry: every executable id must still resolve through the generated
 * action gateway and a mounted handler.
 */
export type VoiceInteractionLayerV1 = {
  schemaVersion: "voice_interaction_layer.v1";
  id: string;
  kind: string;
  modality: VoiceInteractionLayerModality;
  lifecycle: VoiceInteractionLayerLifecycle;
  dismissible: boolean;
  dismissActionId?: string | null;
  visibleActionIds: string[];
  visibleControlIds: string[];
  options: VoiceInteractionLayerOption[];
  returnFocusControlId?: string | null;
  blocksUnderlyingActions: boolean;
  agentContinuity: VoiceInteractionLayerAgentContinuity;
};

export type VoiceSurfacePublisherOptions = {
  role?: VoiceSurfacePublisherRole;
  /** Route family at mount time; used only to evict stale interaction layers. */
  routeKey?: string | null;
};

type VoiceSurfaceDefinitionInput = Omit<
  Partial<VoiceSurfaceDefinition>,
  "concepts"
> & {
  concepts?: Array<VoiceSurfaceConceptDefinition | string>;
};

const listeners = new Set<() => void>();
let currentSurfaceMetadata: VoiceSurfaceMetadata | null = null;
type VoiceSurfacePublisherEntry = {
  id: string;
  role: VoiceSurfacePublisherRole;
  routeKey: string | null;
  sequence: number;
  metadata: VoiceSurfaceMetadata | null;
};
const publisherEntries = new Map<string, VoiceSurfacePublisherEntry>();
let publisherSequence = 0;
let activeRouteKey: string | null = null;

function emitChange() {
  listeners.forEach((listener) => listener());
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const next = value.trim();
  return next || null;
}

function uniqueStrings(values: unknown[] | null | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const next = new Set<string>();
  values.forEach((value) => {
    const clean = cleanString(value);
    if (clean) {
      next.add(clean);
    }
  });
  return Array.from(next);
}

function normalizeInteractionLayerOption(
  value: unknown,
): VoiceInteractionLayerOption | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = cleanString(record.id);
  const label = cleanString(record.label);
  if (!id || !label) return null;
  return {
    id,
    label,
    actionId: cleanString(record.actionId),
    description: cleanString(record.description),
  };
}

function normalizeInteractionLayer(
  value: unknown,
): VoiceInteractionLayerV1 | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = cleanString(record.id);
  const kind = cleanString(record.kind);
  const modality = cleanString(record.modality);
  const lifecycle = cleanString(record.lifecycle);
  const agentContinuity = cleanString(record.agentContinuity);
  if (
    record.schemaVersion !== "voice_interaction_layer.v1" ||
    !id ||
    !kind ||
    !["nonmodal", "modal", "blocking"].includes(modality || "") ||
    !["opening", "open", "closing"].includes(lifecycle || "") ||
    !["interactive", "ambient", "suppressed"].includes(agentContinuity || "")
  ) {
    return null;
  }
  const requestedDismissible = record.dismissible === true;
  const dismissActionId = requestedDismissible
    ? cleanString(record.dismissActionId)
    : null;
  const dismissible = Boolean(requestedDismissible && dismissActionId);
  return {
    schemaVersion: "voice_interaction_layer.v1",
    id,
    kind,
    modality: modality as VoiceInteractionLayerModality,
    lifecycle: lifecycle as VoiceInteractionLayerLifecycle,
    dismissible,
    dismissActionId,
    visibleActionIds: uniqueStrings(record.visibleActionIds as unknown[]),
    visibleControlIds: uniqueStrings(record.visibleControlIds as unknown[]),
    options: uniqueById(
      Array.isArray(record.options)
        ? record.options
            .map(normalizeInteractionLayerOption)
            .filter((option): option is VoiceInteractionLayerOption =>
              Boolean(option),
            )
        : [],
    ).slice(0, 10),
    returnFocusControlId: cleanString(record.returnFocusControlId),
    blocksUnderlyingActions:
      record.blocksUnderlyingActions === true ||
      modality === "modal" ||
      modality === "blocking",
    agentContinuity: agentContinuity as VoiceInteractionLayerAgentContinuity,
  };
}

function normalizeSectionDefinition(
  value: unknown,
): VoiceSurfaceSectionDefinition | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = cleanString(record.id);
  const title = cleanString(record.title);
  if (!id || !title) return null;
  return {
    id,
    title,
    purpose: cleanString(record.purpose),
    summary: cleanString(record.summary),
  };
}

function normalizeActionDefinition(
  value: unknown,
): VoiceSurfaceActionDefinition | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = cleanString(record.id);
  const label = cleanString(record.label);
  if (!id || !label) return null;
  return {
    id,
    label,
    actionId: cleanString(record.actionId),
    purpose: cleanString(record.purpose),
    description: cleanString(record.description),
    voiceAliases: uniqueStrings(record.voiceAliases as unknown[]),
  };
}

function normalizeControlDefinition(
  value: unknown,
): VoiceSurfaceControlDefinition | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = cleanString(record.id);
  const label = cleanString(record.label);
  if (!id || !label) return null;
  return {
    id,
    label,
    type: cleanString(record.type),
    state: cleanString(record.state),
    purpose: cleanString(record.purpose),
    description: cleanString(record.description),
    actionId: cleanString(record.actionId),
    role: cleanString(record.role),
    voiceAliases: uniqueStrings(record.voiceAliases as unknown[]),
  };
}

function normalizeConceptDefinition(
  value: unknown,
): VoiceSurfaceConceptDefinition | null {
  if (typeof value === "string") {
    const label = cleanString(value);
    if (!label) return null;
    return {
      id: null,
      label,
      description: null,
      explanation: null,
      aliases: [],
    };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = cleanString(record.id);
  const label = cleanString(record.label);
  const explanation = cleanString(record.explanation);
  const description = cleanString(record.description);
  if (!label) return null;
  return {
    id,
    label,
    description,
    explanation,
    aliases: uniqueStrings(record.aliases as unknown[]),
  };
}

function uniqueById<T extends { id: string }>(values: T[]): T[] {
  const next = new Map<string, T>();
  values.forEach((value) => {
    next.set(value.id, value);
  });
  return Array.from(next.values());
}

function uniqueConcepts(
  values: VoiceSurfaceConceptDefinition[],
): VoiceSurfaceConceptDefinition[] {
  const next = new Map<string, VoiceSurfaceConceptDefinition>();
  values.forEach((value) => {
    const key = value.id || value.label.toLowerCase();
    next.set(key, value);
  });
  return Array.from(next.values());
}

function normalizeSurfaceDefinition(
  definition: VoiceSurfaceDefinitionInput | null | undefined,
): VoiceSurfaceDefinition | null {
  if (
    !definition ||
    typeof definition !== "object" ||
    Array.isArray(definition)
  )
    return null;
  const normalized: VoiceSurfaceDefinition = {
    screenId: cleanString(definition.screenId),
    title: cleanString(definition.title),
    purpose: cleanString(definition.purpose),
    primaryEntity: cleanString(definition.primaryEntity),
    sections: uniqueById(
      Array.isArray(definition.sections)
        ? definition.sections
            .map((section) => normalizeSectionDefinition(section))
            .filter((section): section is VoiceSurfaceSectionDefinition =>
              Boolean(section),
            )
        : [],
    ),
    actions: uniqueById(
      Array.isArray(definition.actions)
        ? definition.actions
            .map((action) => normalizeActionDefinition(action))
            .filter((action): action is VoiceSurfaceActionDefinition =>
              Boolean(action),
            )
        : [],
    ),
    controls: uniqueById(
      Array.isArray(definition.controls)
        ? definition.controls
            .map((control) => normalizeControlDefinition(control))
            .filter((control): control is VoiceSurfaceControlDefinition =>
              Boolean(control),
            )
        : [],
    ),
    concepts: uniqueConcepts(
      Array.isArray(definition.concepts)
        ? definition.concepts
            .map((concept) => normalizeConceptDefinition(concept))
            .filter((concept): concept is VoiceSurfaceConceptDefinition =>
              Boolean(concept),
            )
        : [],
    ),
    activeControlId: cleanString(definition.activeControlId),
    lastInteractedControlId: cleanString(definition.lastInteractedControlId),
  };

  const hasMeaningfulContent = Boolean(
    normalized.screenId ||
    normalized.title ||
    normalized.purpose ||
    normalized.primaryEntity ||
    normalized.sections.length ||
    normalized.actions.length ||
    normalized.controls.length ||
    normalized.concepts.length ||
    normalized.activeControlId ||
    normalized.lastInteractedControlId,
  );

  return hasMeaningfulContent ? normalized : null;
}

function mergeSurfaceDefinitions(
  legacySurfaceDefinition: VoiceSurfaceDefinition | null,
  directSurfaceDefinition: VoiceSurfaceDefinition | null,
): VoiceSurfaceDefinition | null {
  if (!legacySurfaceDefinition && !directSurfaceDefinition) return null;
  if (!legacySurfaceDefinition) return directSurfaceDefinition;
  if (!directSurfaceDefinition) return legacySurfaceDefinition;

  return {
    screenId:
      directSurfaceDefinition.screenId ||
      legacySurfaceDefinition.screenId ||
      null,
    title:
      directSurfaceDefinition.title || legacySurfaceDefinition.title || null,
    purpose:
      directSurfaceDefinition.purpose ||
      legacySurfaceDefinition.purpose ||
      null,
    primaryEntity:
      directSurfaceDefinition.primaryEntity ||
      legacySurfaceDefinition.primaryEntity ||
      null,
    sections: uniqueById([
      ...legacySurfaceDefinition.sections,
      ...directSurfaceDefinition.sections,
    ]),
    actions: uniqueById([
      ...legacySurfaceDefinition.actions,
      ...directSurfaceDefinition.actions,
    ]),
    controls: uniqueById([
      ...legacySurfaceDefinition.controls,
      ...directSurfaceDefinition.controls,
    ]),
    concepts: uniqueConcepts([
      ...legacySurfaceDefinition.concepts,
      ...directSurfaceDefinition.concepts,
    ]),
    activeControlId:
      directSurfaceDefinition.activeControlId ||
      legacySurfaceDefinition.activeControlId ||
      null,
    lastInteractedControlId:
      directSurfaceDefinition.lastInteractedControlId ||
      legacySurfaceDefinition.lastInteractedControlId ||
      null,
  };
}

function normalizeSurfaceMetadata(
  metadata: VoiceSurfaceMetadata | null | undefined,
): VoiceSurfaceMetadata | null {
  if (!metadata) return null;
  const directSurfaceDefinition = normalizeSurfaceDefinition({
    screenId: metadata.screenId,
    title: metadata.title,
    purpose: metadata.purpose,
    primaryEntity: metadata.primaryEntity,
    sections: metadata.sections,
    actions: metadata.actions,
    controls: metadata.controls,
    concepts: metadata.concepts,
    activeControlId: metadata.activeControlId,
    lastInteractedControlId: metadata.lastInteractedControlId,
  });
  const surfaceDefinition = mergeSurfaceDefinitions(
    normalizeSurfaceDefinition(metadata.surfaceDefinition),
    directSurfaceDefinition,
  );

  return {
    publisherRouteKey: cleanString(metadata.publisherRouteKey),
    surfaceDefinition,
    screenId: surfaceDefinition?.screenId || null,
    title: surfaceDefinition?.title || null,
    purpose: surfaceDefinition?.purpose || null,
    primaryEntity: surfaceDefinition?.primaryEntity || null,
    sections: surfaceDefinition?.sections || [],
    actions: surfaceDefinition?.actions || [],
    controls: surfaceDefinition?.controls || [],
    concepts: surfaceDefinition?.concepts || [],
    spokenSubject: cleanString(metadata.spokenSubject),
    // Both halves or neither: a reason with no remedy names a problem and
    // leaves One to guess the way out, which is the guessing this removes.
    deadEnd:
      cleanString(metadata.deadEnd?.reason) &&
      cleanString(metadata.deadEnd?.remedyActionId)
        ? {
            reason: cleanString(metadata.deadEnd?.reason) as string,
            remedyActionId: cleanString(
              metadata.deadEnd?.remedyActionId,
            ) as string,
          }
        : null,
    activeSection: cleanString(metadata.activeSection),
    activeTab: cleanString(metadata.activeTab),
    visibleModules: uniqueStrings(metadata.visibleModules),
    selectedEntity: cleanString(metadata.selectedEntity),
    focusedWidget: cleanString(metadata.focusedWidget),
    modalState: cleanString(metadata.modalState),
    activeFilters: uniqueStrings(metadata.activeFilters),
    searchQuery: cleanString(metadata.searchQuery),
    selectedObjects: uniqueStrings(metadata.selectedObjects),
    availableActions: uniqueStrings(metadata.availableActions),
    busyOperations: uniqueStrings(metadata.busyOperations),
    activeControlId:
      surfaceDefinition?.activeControlId ||
      cleanString(metadata.activeControlId),
    lastInteractedControlId:
      surfaceDefinition?.lastInteractedControlId ||
      cleanString(metadata.lastInteractedControlId),
    interactionLayer: normalizeInteractionLayer(metadata.interactionLayer),
    screenMetadata:
      metadata.screenMetadata &&
      typeof metadata.screenMetadata === "object" &&
      !Array.isArray(metadata.screenMetadata)
        ? metadata.screenMetadata
        : {},
    screenState:
      metadata.screenState &&
      typeof metadata.screenState === "object" &&
      !Array.isArray(metadata.screenState)
        ? metadata.screenState
        : {},
    activeCircleId:
      typeof metadata.activeCircleId === "string" && metadata.activeCircleId.trim()
        ? metadata.activeCircleId.trim()
        : null,
  };
}

function mergeMetadataArrays<T extends { id: string }>(
  base: T[] | undefined,
  overlay: T[] | undefined,
  overlayFirst = false,
): T[] {
  if (!overlayFirst) return uniqueById([...(base || []), ...(overlay || [])]);
  const next = new Map<string, T>();
  [...(overlay || []), ...(base || [])].forEach((value) => {
    if (!next.has(value.id)) next.set(value.id, value);
  });
  return Array.from(next.values());
}

function mergeVoiceSurfaceMetadata(
  base: VoiceSurfaceMetadata | null,
  overlay: VoiceSurfaceMetadata | null,
  options: { overlayFirst?: boolean; preserveBaseIdentity?: boolean } = {},
): VoiceSurfaceMetadata | null {
  if (!base) return overlay;
  if (!overlay) return base;
  const overlayFirst = options.overlayFirst === true;
  // A route publisher owns screen identity. Chrome can enrich the active
  // surface but cannot relabel it to the feature body's normal product screen;
  // otherwise a static setup adapter can accidentally publish an off-route
  // action inventory after a child rerender.
  const effectiveOverlay = options.preserveBaseIdentity
    ? {
        ...overlay,
        screenId: base.screenId,
        title: base.title || overlay.title,
        purpose: base.purpose || overlay.purpose,
        primaryEntity: base.primaryEntity || overlay.primaryEntity,
      }
    : overlay;
  const surfaceDefinition = normalizeSurfaceDefinition({
    screenId: effectiveOverlay.screenId || base.screenId,
    title: effectiveOverlay.title || base.title,
    purpose: effectiveOverlay.purpose || base.purpose,
    primaryEntity: effectiveOverlay.primaryEntity || base.primaryEntity,
    sections: mergeMetadataArrays(
      base.sections,
      effectiveOverlay.sections,
      overlayFirst,
    ),
    actions: mergeMetadataArrays(base.actions, effectiveOverlay.actions, overlayFirst),
    controls: mergeMetadataArrays(
      base.controls,
      effectiveOverlay.controls,
      overlayFirst,
    ),
    concepts: uniqueConcepts(
      (overlayFirst
        ? [...(effectiveOverlay.concepts || []), ...(base.concepts || [])]
        : [...(base.concepts || []), ...(effectiveOverlay.concepts || [])]
      )
        .map(normalizeConceptDefinition)
        .filter((concept): concept is VoiceSurfaceConceptDefinition =>
          Boolean(concept),
        ),
    ),
    activeControlId: effectiveOverlay.activeControlId || base.activeControlId,
    lastInteractedControlId:
      effectiveOverlay.lastInteractedControlId || base.lastInteractedControlId,
  });
  return normalizeSurfaceMetadata({
    ...base,
    ...effectiveOverlay,
    spokenSubject: effectiveOverlay.spokenSubject || base.spokenSubject,
    // An overlay that is itself stuck speaks for the screen; otherwise the
    // route's own dead end survives being covered by a panel that has none.
    deadEnd: effectiveOverlay.deadEnd || base.deadEnd,
    surfaceDefinition,
    visibleModules: uniqueStrings(
      overlayFirst
        ? [...(effectiveOverlay.visibleModules || []), ...(base.visibleModules || [])]
        : [...(base.visibleModules || []), ...(effectiveOverlay.visibleModules || [])],
    ),
    activeFilters: uniqueStrings([
      ...(base.activeFilters || []),
      ...(effectiveOverlay.activeFilters || []),
    ]),
    selectedObjects: uniqueStrings([
      ...(base.selectedObjects || []),
      ...(effectiveOverlay.selectedObjects || []),
    ]),
    availableActions: uniqueStrings(
      overlayFirst
        ? [
            ...(effectiveOverlay.availableActions || []),
            ...(base.availableActions || []),
          ]
        : [
            ...(base.availableActions || []),
            ...(effectiveOverlay.availableActions || []),
          ],
    ),
    busyOperations: uniqueStrings([
      ...(base.busyOperations || []),
      ...(effectiveOverlay.busyOperations || []),
    ]),
    screenMetadata: {
      ...(base.screenMetadata || {}),
      ...(effectiveOverlay.screenMetadata || {}),
    },
    screenState: {
      ...(base.screenState || {}),
      ...(effectiveOverlay.screenState || {}),
    },
    activeCircleId: effectiveOverlay.activeCircleId ?? base.activeCircleId ?? null,
    interactionLayer: effectiveOverlay.interactionLayer || base.interactionLayer || null,
  });
}

function actionIdForDefinition(action: VoiceSurfaceActionDefinition): string {
  return action.actionId || action.id;
}

function restrictMetadataToInteractionLayer(
  base: VoiceSurfaceMetadata | null,
  layerMetadata: VoiceSurfaceMetadata,
  layer: VoiceInteractionLayerV1,
): VoiceSurfaceMetadata {
  const allowedActionIds = new Set(layer.visibleActionIds);
  if (layer.dismissActionId) allowedActionIds.add(layer.dismissActionId);
  layer.options.forEach((option) => {
    if (option.actionId) allowedActionIds.add(option.actionId);
  });
  const allowedControlIds = new Set(layer.visibleControlIds);
  const actions = (layerMetadata.actions || []).filter((action) =>
    allowedActionIds.has(actionIdForDefinition(action)),
  );
  const controls = (layerMetadata.controls || []).filter(
    (control) =>
      allowedControlIds.has(control.id) &&
      (!control.actionId || allowedActionIds.has(control.actionId)),
  );
  return normalizeSurfaceMetadata({
    ...layerMetadata,
    // Route identity stays stable while the interaction layer changes.
    screenId: base?.screenId || layerMetadata.screenId,
    title: layerMetadata.title || base?.title,
    purpose: layerMetadata.purpose || base?.purpose,
    sections: layerMetadata.sections || [],
    actions,
    controls,
    concepts: layerMetadata.concepts || [],
    visibleModules: layerMetadata.visibleModules || [],
    availableActions: (layerMetadata.availableActions || []).filter((label) =>
      actions.some((action) => action.label === label),
    ),
    modalState: layer.id,
    activeControlId: layerMetadata.activeControlId || controls[0]?.id || null,
    selectedEntity: null,
    activeFilters: [],
    searchQuery: null,
    selectedObjects: [],
    interactionLayer: layer,
    screenMetadata: {
      ...(base?.screenMetadata || {}),
      ...(layerMetadata.screenMetadata || {}),
      active_interaction_layer_id: layer.id,
      active_interaction_layer_kind: layer.kind,
    },
  }) as VoiceSurfaceMetadata;
}

function composePublishedMetadata(): VoiceSurfaceMetadata | null {
  const entries = Array.from(publisherEntries.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
  const routeEntry = [...entries]
    .reverse()
    .find((entry) => entry.role === "route" && entry.metadata);
  let composed = routeEntry?.metadata || null;
  entries
    .filter((entry) => entry.role === "chrome" && entry.metadata)
    .forEach((entry) => {
      composed = mergeVoiceSurfaceMetadata(composed, entry.metadata, {
        preserveBaseIdentity: true,
      });
    });
  const layerEntry = [...entries]
    .reverse()
    .find(
      (entry) =>
        entry.role === "interaction_layer" && entry.metadata?.interactionLayer,
    );
  const layer = layerEntry?.metadata?.interactionLayer;
  if (!layerEntry?.metadata || !layer) {
    return composed
      ? { ...composed, publisherRouteKey: routeEntry?.routeKey || null }
      : null;
  }
  if (layer.blocksUnderlyingActions) {
    return {
      ...restrictMetadataToInteractionLayer(
        composed,
        layerEntry.metadata,
        layer,
      ),
      publisherRouteKey: routeEntry?.routeKey || null,
    };
  }
  const merged = mergeVoiceSurfaceMetadata(composed, layerEntry.metadata, {
    overlayFirst: true,
  });
  return normalizeSurfaceMetadata({
    ...(merged || {}),
    screenId: composed?.screenId || merged?.screenId || null,
    modalState: layer.id,
    interactionLayer: layer,
    publisherRouteKey: routeEntry?.routeKey || null,
    screenMetadata: {
      ...(merged?.screenMetadata || {}),
      active_interaction_layer_id: layer.id,
      active_interaction_layer_kind: layer.kind,
    },
  });
}

function refreshComposedMetadata() {
  const next = composePublishedMetadata();
  if (JSON.stringify(next) === JSON.stringify(currentSurfaceMetadata)) return;
  currentSurfaceMetadata = next;
  emitChange();
}

/** The part of a screen that drew last speaks for it, even with the same words. */
function reassertVoiceSurface(publisherId: string) {
  const entry = publisherEntries.get(publisherId);
  if (!entry) return;
  const overtaken = [...publisherEntries.values()].some(
    (other) => other.role === entry.role && other.sequence > entry.sequence,
  );
  if (!overtaken) return;
  publisherSequence += 1;
  entry.sequence = publisherSequence;
  refreshComposedMetadata();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return currentSurfaceMetadata;
}

export function publishVoiceSurfaceMetadata(
  publisherId: string,
  metadata: VoiceSurfaceMetadata | null | undefined,
  options: VoiceSurfacePublisherOptions = {},
) {
  const role = options.role || "route";
  const routeKey = cleanString(options.routeKey);
  if (
    role === "route" &&
    routeKey &&
    activeRouteKey &&
    activeRouteKey !== routeKey
  ) {
    publisherEntries.forEach((entry, id) => {
      if (entry.role === "interaction_layer" && entry.routeKey !== routeKey) {
        publisherEntries.delete(id);
      }
    });
  }
  if (role === "route" && routeKey) activeRouteKey = routeKey;
  publisherSequence += 1;
  publisherEntries.set(publisherId, {
    id: publisherId,
    role,
    routeKey,
    sequence: publisherSequence,
    metadata: normalizeSurfaceMetadata(metadata),
  });
  refreshComposedMetadata();
}

export function clearVoiceSurfaceMetadata(publisherId: string) {
  if (!publisherEntries.delete(publisherId)) return;
  if (publisherEntries.size === 0) {
    activeRouteKey = null;
  } else {
    activeRouteKey =
      [...publisherEntries.values()]
        .sort((left, right) => right.sequence - left.sequence)
        .find((entry) => entry.role === "route" && entry.routeKey)?.routeKey ||
      null;
  }
  refreshComposedMetadata();
}

export function getVoiceSurfaceMetadata(): VoiceSurfaceMetadata | null {
  return currentSurfaceMetadata;
}

export function useVoiceSurfaceMetadata(): VoiceSurfaceMetadata | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePublishVoiceSurfaceMetadata(
  metadata: VoiceSurfaceMetadata | null | undefined,
  options: VoiceSurfacePublisherOptions = {},
) {
  const pathname = usePathname();
  const surfaceActive = useVoiceSurfaceActive();
  const publisherIdRef = useRef(
    `voice_surface_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  );
  // Most screens build this object while rendering. Compare what it says, not
  // its identity: a repeat used to wake every reader of the agent state.
  const content = JSON.stringify(metadata ?? null);

  useEffect(() => {
    const publisherId = publisherIdRef.current;
    // A mounted-but-backgrounded panel has nothing to say about the current
    // screen. Withdrawing its entry -- rather than publishing empty metadata --
    // keeps it out of the route-publisher race entirely.
    if (!surfaceActive) {
      clearVoiceSurfaceMetadata(publisherId);
      return;
    }
    const routeKey =
      options.routeKey ??
      pathname ??
      (typeof window !== "undefined" ? window.location.pathname : null);
    publishVoiceSurfaceMetadata(publisherId, JSON.parse(content) as VoiceSurfaceMetadata | null, {
      role: options.role,
      routeKey,
    });
    return () => {
      clearVoiceSurfaceMetadata(publisherId);
    };
  }, [content, options.role, options.routeKey, pathname, surfaceActive]);

  useEffect(() => {
    if (surfaceActive) reassertVoiceSurface(publisherIdRef.current);
  }, [metadata, surfaceActive]);
}

export function useVoiceSurfaceControlTracking() {
  const [activeControlId, setActiveControlId] = useState<string | null>(null);
  const [lastInteractedControlId, setLastInteractedControlId] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }

    const resolveControlId = (target: EventTarget | null): string | null => {
      if (!(target instanceof Element)) {
        return null;
      }
      const control = target.closest<HTMLElement>("[data-voice-control-id]");
      const controlId = control?.dataset.voiceControlId?.trim();
      return controlId || null;
    };

    const handleFocusIn = (event: FocusEvent) => {
      setActiveControlId(resolveControlId(event.target));
    };

    const handlePointerDown = (event: PointerEvent) => {
      const controlId = resolveControlId(event.target);
      if (!controlId) {
        return;
      }
      setActiveControlId(controlId);
      setLastInteractedControlId(controlId);
    };

    const handleClick = (event: MouseEvent) => {
      const controlId = resolveControlId(event.target);
      if (!controlId) {
        return;
      }
      setActiveControlId(controlId);
      setLastInteractedControlId(controlId);
    };

    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("click", handleClick, true);
    return () => {
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("click", handleClick, true);
    };
  }, []);

  return {
    activeControlId,
    lastInteractedControlId,
    setActiveControlId,
    setLastInteractedControlId,
  };
}
