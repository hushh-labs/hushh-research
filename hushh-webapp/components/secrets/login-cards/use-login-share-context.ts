"use client";

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

import { useAuth } from "@/hooks/use-auth";
import { useCoarseClock } from "@/lib/perf/use-periodic-task";
import type { LoginShareContext } from "@/lib/services/login-share-service";
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";

/** The signed-in, unlocked owner, or null. A context goes stale on lock or account change. */
export function useLoginShareContext(): { context: LoginShareContext | null; user: ReturnType<typeof useAuth>["user"] } {
  const { user, userId } = useAuth();
  const { vaultKey, vaultOwnerToken, getVaultKey, getVaultOwnerToken } = useVault();
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const isCurrent = useCallback(
    () => !!vaultKey && getVaultKey() === vaultKey && !!getVaultOwnerToken() && snapshotVaultSessionEpoch() === epoch,
    [vaultKey, getVaultKey, getVaultOwnerToken, epoch],
  );
  const context = user && userId && vaultKey && vaultOwnerToken
    ? { userId, vaultKey, vaultOwnerToken, getIdToken: () => user.getIdToken(), isCurrent }
    : null;
  return { context, user };
}

/** The latest value, for event handlers and timers, without writing a ref during render. */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

/** Re-render every `ms` so "9 min left" stays honest, on the app's shared clock. */
export function useNow(ms = 15_000): number {
  return useCoarseClock(ms);
}

/** Per-device memory of what a chat card already did, so a reload doesn't show a blank form again. Never values. */
export function cardMemory<T extends Record<string, unknown>>(userId: string | null | undefined, offerId: string) {
  const key = userId ? `hussh:vault-login-card:${userId}:${offerId}` : null;
  return {
    read(): T | null {
      if (!key || typeof window === "undefined") return null;
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        return null;
      }
    },
    write(value: T | null) {
      if (!key || typeof window === "undefined") return;
      try {
        if (value) window.localStorage.setItem(key, JSON.stringify(value));
        else window.localStorage.removeItem(key);
      } catch {
        /* storage full or blocked: the card simply forgets */
      }
    },
  };
}
