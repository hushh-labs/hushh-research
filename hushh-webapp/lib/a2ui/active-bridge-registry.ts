"use client";

import { useSyncExternalStore } from "react";

import type { MorphyAxA2uiSummaryV1 } from "@/lib/morphy-ax/types";
import type {
  A2uiBridgeActResult,
  A2uiBridgeSnapshot,
  A2uiBridgeStep,
  createA2uiAgentBridge,
} from "./agent-bridge";

export type RegisteredA2uiBridge = ReturnType<typeof createA2uiAgentBridge>;

const activeBridges = new Map<string, RegisteredA2uiBridge>();
const listeners = new Set<() => void>();

let cachedSummary: MorphyAxA2uiSummaryV1 | undefined = undefined;
let cachedSummaryJson = "";
let lastNonEmptySummary: MorphyAxA2uiSummaryV1 | undefined = undefined;
let lastNonEmptySummaryJson = "";

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function recomputeSummary(): void {
  if (activeBridges.size === 0) {
    if (cachedSummary !== undefined) {
      cachedSummary = undefined;
      cachedSummaryJson = "";
      emitChange();
    }
    return;
  }

  const surfaceIds: string[] = [];
  const visibleControlIds: string[] = [];
  const availableActionIds: string[] = [];
  let redactedSecretFieldCount = 0;

  for (const bridge of activeBridges.values()) {
    const snap = bridge.snapshot();
    for (const surface of snap.surfaces) {
      surfaceIds.push(surface.surfaceId);
      for (const field of surface.fields) {
        if (field.secret) {
          redactedSecretFieldCount += 1;
        } else {
          visibleControlIds.push(field.ref);
        }
      }
      for (const action of surface.actions) {
        if (!action.disabled) {
          availableActionIds.push(action.ref);
        }
      }
    }
  }

  const candidateSummary: MorphyAxA2uiSummaryV1 | undefined =
    surfaceIds.length > 0
      ? {
          surface_ids: surfaceIds.slice(0, 16),
          visible_control_ids: visibleControlIds.slice(0, 48),
          available_action_ids: availableActionIds.slice(0, 32),
          redacted_secret_field_count: redactedSecretFieldCount,
        }
      : undefined;

  const nextJson = candidateSummary ? JSON.stringify(candidateSummary) : "";
  const nextSummary =
    candidateSummary && nextJson === lastNonEmptySummaryJson && lastNonEmptySummary
      ? lastNonEmptySummary
      : candidateSummary;

  if (candidateSummary && nextSummary) {
    lastNonEmptySummary = nextSummary;
    lastNonEmptySummaryJson = nextJson;
  }

  if (nextJson !== cachedSummaryJson) {
    cachedSummary = nextSummary;
    cachedSummaryJson = nextJson;
    emitChange();
  }
}

export function registerActiveA2uiBridge(
  surfaceId: string,
  bridge: RegisteredA2uiBridge,
): () => void {
  activeBridges.set(surfaceId, bridge);
  recomputeSummary();
  return () => {
    if (activeBridges.get(surfaceId) === bridge) {
      activeBridges.delete(surfaceId);
      recomputeSummary();
    }
  };
}

export function notifyActiveA2uiBridgeChanged(): void {
  recomputeSummary();
}

export function getActiveA2uiMorphySummary(): MorphyAxA2uiSummaryV1 | undefined {
  return cachedSummary;
}

function subscribeActiveA2uiBridges(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getServerSummary(): MorphyAxA2uiSummaryV1 | undefined {
  return undefined;
}

export function useActiveA2uiMorphySummary(): MorphyAxA2uiSummaryV1 | undefined {
  return useSyncExternalStore(
    subscribeActiveA2uiBridges,
    getActiveA2uiMorphySummary,
    getServerSummary,
  );
}

export function snapshotActiveA2uiBridges(): A2uiBridgeSnapshot {
  const surfaces = [];
  for (const bridge of activeBridges.values()) {
    surfaces.push(...bridge.snapshot().surfaces);
  }
  return {
    schemaVersion: "morphy_a2ui_bridge.v1",
    redacted: true,
    surfaces,
  };
}

export async function actOnActiveA2uiBridges(
  steps: readonly A2uiBridgeStep[],
): Promise<A2uiBridgeActResult[]> {
  const results: A2uiBridgeActResult[] = [];
  for (const bridge of activeBridges.values()) {
    results.push(await bridge.act({ steps }));
  }
  recomputeSummary();
  return results;
}
