"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { OneLocationMapPreferencesResource } from "@/lib/one-location/one-location-map-preferences-resource";
import {
  dispatchOneLocationStateChanged,
  subscribeToOneLocationStateChanges,
} from "@/lib/one-location/one-location-state-events";
import { OneLocationService } from "@/lib/one-location/service";
import type { OneLocationMapPreferences } from "@/lib/one-location/types";
import { useVaultUnlockGeneration } from "@/lib/one-location/use-vault-unlock-generation";

export type OneLocationMapPreferencesView = {
  preferences: OneLocationMapPreferences | null;
  loading: boolean;
  error: string | null;
  refresh: (options?: { invalidate?: boolean }) => Promise<void>;
  commit: (value: OneLocationMapPreferences) => void;
};

type ScopedMapPreferencesEntry = {
  userId: string;
  unlockGeneration: number;
  value: OneLocationMapPreferences;
};

export function publishOneLocationMapPreferences(
  userId: string,
  value: OneLocationMapPreferences,
): void {
  OneLocationMapPreferencesResource.commit(userId, value);
  dispatchOneLocationStateChanged(userId, ["map_preferences"], {
    notificationType: "location_settings_changed",
    eventId: `local:map-preferences:${Date.now()}:${Math.random().toString(36).slice(2)}`,
  });
}

export function useOneLocationMapPreferences(params: {
  userId: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  isVaultUnlocked?: boolean;
}): OneLocationMapPreferencesView {
  const userId = params.userId ?? null;
  const vaultOwnerToken = params.vaultOwnerToken ?? null;
  const isVaultUnlocked = params.isVaultUnlocked;
  const vaultUnlockGeneration = useVaultUnlockGeneration();
  const [preferencesEntry, setPreferencesEntry] =
    useState<ScopedMapPreferencesEntry | null>(() => {
      if (!userId || isVaultUnlocked === false) return null;
      if (!vaultOwnerToken && isVaultUnlocked !== true) return null;
      const cached = OneLocationMapPreferencesResource.readPresentation(userId);
      return cached
        ? { userId, unlockGeneration: vaultUnlockGeneration, value: cached }
        : null;
    });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const refreshRevisionRef = useRef(0);
  const foregroundTaskRef = useRef<Promise<void> | null>(null);
  const foregroundQueuedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(
    async (options?: { invalidate?: boolean }) => {
      if (!userId || !vaultOwnerToken || isVaultUnlocked === false) return;
      const revision = ++refreshRevisionRef.current;
      const generation = vaultUnlockGeneration;
      if (options?.invalidate) {
        OneLocationMapPreferencesResource.invalidate(userId);
      }
      // Keep revisit/background reconciliation calm when memory already holds
      // this session's confirmed preferences.
      const hasPresentation = Boolean(
        OneLocationMapPreferencesResource.readPresentation(userId),
      );
      if (!hasPresentation) {
        setLoading(true);
      }
      try {
        const next = await OneLocationMapPreferencesResource.load(userId, () =>
          OneLocationService.getMapPreferences(vaultOwnerToken),
        );
        if (!mountedRef.current || refreshRevisionRef.current !== revision) return;
        setPreferencesEntry({
          userId,
          unlockGeneration: generation,
          value: next,
        });
        setError(null);
      } catch (caught) {
        if (!mountedRef.current || refreshRevisionRef.current !== revision) return;
        setError(
          caught instanceof Error && caught.message
            ? caught.message
            : "Map preferences could not be loaded.",
        );
      } finally {
        if (mountedRef.current && refreshRevisionRef.current === revision) {
          setLoading(false);
        }
      }
    },
    [isVaultUnlocked, userId, vaultOwnerToken, vaultUnlockGeneration],
  );

  const commit = useCallback(
    (value: OneLocationMapPreferences) => {
      if (!userId) return;
      refreshRevisionRef.current += 1;
      publishOneLocationMapPreferences(userId, value);
      setPreferencesEntry({
        userId,
        unlockGeneration: vaultUnlockGeneration,
        value,
      });
      setError(null);
    },
    [userId, vaultUnlockGeneration],
  );

  useEffect(() => {
    refreshRevisionRef.current += 1;
    if (!userId || isVaultUnlocked === false) {
      setPreferencesEntry(null);
      setLoading(false);
      setError(null);
      return;
    }
    const presentation = OneLocationMapPreferencesResource.readPresentation(userId);
    if (!vaultOwnerToken) {
      // Preserve in-session memory preferences across silent token renewal
      // (same owner + same unlock generation + resource not discarded), while
      // clearing immediately when vault lock/sign-out discards the resource or
      // advances the unlock generation.
      setPreferencesEntry((current) => {
        if (!presentation) return null;
        if (
          current &&
          current.userId === userId &&
          current.unlockGeneration === vaultUnlockGeneration
        ) {
          return {
            userId,
            unlockGeneration: vaultUnlockGeneration,
            value: presentation,
          };
        }
        return isVaultUnlocked === true
          ? {
              userId,
              unlockGeneration: vaultUnlockGeneration,
              value: presentation,
            }
          : null;
      });
      setLoading(false);
      setError(null);
      return;
    }
    setPreferencesEntry(
      presentation
        ? {
            userId,
            unlockGeneration: vaultUnlockGeneration,
            value: presentation,
          }
        : null,
    );
    void refresh();
  }, [isVaultUnlocked, refresh, userId, vaultOwnerToken, vaultUnlockGeneration]);

  useEffect(() => {
    if (!userId || !vaultOwnerToken || isVaultUnlocked === false) return;
    return subscribeToOneLocationStateChanges((detail) => {
      if (
        detail.userId !== userId ||
        !detail.domains.includes("map_preferences")
      ) {
        return;
      }
      OneLocationMapPreferencesResource.invalidateFromEvent(
        userId,
        detail.eventId || String(detail.changedAt),
      );
      void refresh();
    });
  }, [isVaultUnlocked, refresh, userId, vaultOwnerToken]);

  useEffect(() => {
    if (!userId || !vaultOwnerToken || isVaultUnlocked === false) return;
    const reconcile = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      if (foregroundTaskRef.current) {
        foregroundQueuedRef.current = true;
        return;
      }
      const run = async () => {
        do {
          foregroundQueuedRef.current = false;
          await refresh();
        } while (foregroundQueuedRef.current);
      };
      const task = run().finally(() => {
        if (foregroundTaskRef.current === task) foregroundTaskRef.current = null;
      });
      foregroundTaskRef.current = task;
    };
    window.addEventListener("focus", reconcile);
    window.addEventListener("online", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    const removeLifecycle = appInteractionCoordinator.subscribeLifecycle(() => {
      if (appInteractionCoordinator.getLifecycleSnapshot().state === "active") {
        reconcile();
      }
    });
    return () => {
      window.removeEventListener("focus", reconcile);
      window.removeEventListener("online", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
      removeLifecycle();
    };
  }, [isVaultUnlocked, refresh, userId, vaultOwnerToken]);

  const preferences =
    userId &&
    isVaultUnlocked !== false &&
    preferencesEntry &&
    preferencesEntry.userId === userId &&
    preferencesEntry.unlockGeneration === vaultUnlockGeneration
      ? preferencesEntry.value
      : null;

  return { preferences, loading, error, refresh, commit };
}
