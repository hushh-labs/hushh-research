"use client";

import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * Opens memory editing in the main Chat from another screen. Held in memory
 * only, used once, and valid only for the owner and vault session that asked.
 */
export type MemoryEditHandoff = {
  id: string;
  ownerId: string;
  vaultEpoch: number;
  /** Where Done takes the person back to. */
  returnTo: string;
};

const TTL_MS = 2 * 60 * 1000;
let pending: (MemoryEditHandoff & { queuedAt: number }) | null = null;
const openListeners = new Set<() => void>();
const savedListeners = new Set<(ownerId: string) => void>();

export function isMemoryEditHandoffCurrent(handoff: Pick<MemoryEditHandoff, "ownerId" | "vaultEpoch">): boolean {
  return isVaultSessionEpochCurrent(handoff.vaultEpoch) &&
    snapshotValidatedAuthSessionOwner()?.userId === handoff.ownerId;
}

/** Returns false when the person is not signed in as this owner. */
export function requestMemoryEdit(input: { ownerId: string; returnTo: string }): boolean {
  if (snapshotValidatedAuthSessionOwner()?.userId !== input.ownerId) return false;
  // Only a path inside the app, never another site.
  const returnTo = /^\/(?![/\\])/.test(input.returnTo) ? input.returnTo : "/";
  pending = {
    id: crypto.randomUUID(),
    ownerId: input.ownerId,
    vaultEpoch: snapshotVaultSessionEpoch(),
    returnTo,
    queuedAt: Date.now(),
  };
  for (const listener of openListeners) listener();
  return true;
}

export function consumeMemoryEdit(): MemoryEditHandoff | null {
  const current = pending;
  pending = null;
  if (!current || Date.now() - current.queuedAt > TTL_MS || !isMemoryEditHandoffCurrent(current)) return null;
  const { queuedAt: _queuedAt, ...handoff } = current;
  return handoff;
}

export function subscribeMemoryEditRequest(listener: () => void): () => void {
  openListeners.add(listener);
  return () => { openListeners.delete(listener); };
}

/** Tells an open memory screen to read again after a save made in Chat. */
export function announceMemoryEditSaved(ownerId: string): void {
  for (const listener of savedListeners) listener(ownerId);
}

export function subscribeMemoryEditSaved(listener: (ownerId: string) => void): () => void {
  savedListeners.add(listener);
  return () => { savedListeners.delete(listener); };
}
