"use client";

import { useSyncExternalStore } from "react";

import {
  isVaultUnlockGenerationCurrent,
  snapshotVaultUnlockGeneration,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export type MemoryCardOrigin = Readonly<{
  id: string;
  ownerId: string;
  conversationId: string;
  turnId: string;
  timestampMs: number;
  unlockGeneration: number;
}>;

export type MemoryCardRow = Readonly<{
  /** Supply null while locked or when the source turn is redacted. */
  ownerId: string | null;
  conversationId: string;
  turnId: string;
  timestampMs: number;
}>;

const serverSnapshot = () => null;

/**
 * Mount inside the existing transcript row. Match the original turn, never the
 * arrival time of an asynchronous response. This UI check grants no write access.
 */
export function useMemoryCardCurrent(origin: MemoryCardOrigin, row: MemoryCardRow) {
  const generation = useSyncExternalStore(
    subscribeVaultSessionEpoch,
    snapshotVaultUnlockGeneration,
    serverSnapshot,
  );
  return () => Boolean(
    origin &&
    [origin.id, origin.ownerId, origin.conversationId, origin.turnId].every(
      (value) => typeof value === "string" && value.trim(),
    ) &&
    origin.ownerId === row.ownerId &&
    origin.conversationId === row.conversationId &&
    origin.turnId === row.turnId &&
    Number.isSafeInteger(origin.timestampMs) &&
    origin.timestampMs > 0 && origin.timestampMs <= 8_640_000_000_000_000 &&
    origin.timestampMs === row.timestampMs &&
    generation !== null && generation === origin.unlockGeneration &&
    isVaultUnlockGenerationCurrent(generation),
  );
}
