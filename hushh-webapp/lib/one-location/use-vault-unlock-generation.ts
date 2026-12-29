"use client";

import { useSyncExternalStore } from "react";

import {
  snapshotVaultUnlockGeneration,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

const SERVER_UNLOCK_GENERATION = 0;

/**
 * Subscribe to the vault unlock generation counter.
 *
 * Advances on vault lock, unlock, and key rotation, while staying stable
 * across routine silent `vaultOwnerToken` renewals so in-memory Location UI
 * state (open circles, saved places, map preferences) does not flash or reset.
 */
export function useVaultUnlockGeneration(): number {
  return useSyncExternalStore(
    subscribeVaultSessionEpoch,
    snapshotVaultUnlockGeneration,
    () => SERVER_UNLOCK_GENERATION,
  );
}
