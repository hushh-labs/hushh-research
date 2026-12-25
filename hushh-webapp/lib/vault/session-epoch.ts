/** Browser-runtime credential generation; never contains key/token material or
 * authority. Token renewal also advances it, so it is not an unlock-lifetime
 * identity. Keep old-credential response fencing distinct from UI continuity. */
let vaultSessionEpoch = 0;
/** Counts unlocks, locks and key rotations only. A silent token renewal leaves it alone,
 * so a card the owner is reading survives one. It grants nothing: every write still
 * checks its own credential. */
let vaultUnlockGeneration = 0;
const vaultSessionEpochListeners = new Set<() => void>();

export function snapshotVaultSessionEpoch(): number {
  return typeof window === "undefined" ? 0 : vaultSessionEpoch;
}

/** `renewal` marks a fresh token for the same owner, key and unlocked session. */
export function advanceVaultSessionEpoch(options?: { renewal?: boolean }): void {
  if (typeof window === "undefined") return;
  vaultSessionEpoch += 1;
  if (!options?.renewal) vaultUnlockGeneration += 1;
  for (const listener of vaultSessionEpochListeners) listener();
}

export function isVaultSessionEpochCurrent(epoch: number): boolean {
  return snapshotVaultSessionEpoch() === epoch;
}

export function snapshotVaultUnlockGeneration(): number {
  return typeof window === "undefined" ? 0 : vaultUnlockGeneration;
}

export function isVaultUnlockGenerationCurrent(generation: number): boolean {
  return snapshotVaultUnlockGeneration() === generation;
}

/** Subscribe to lock/unlock/key rotation and credential renewal without key material. */
export function subscribeVaultSessionEpoch(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  vaultSessionEpochListeners.add(listener);
  return () => vaultSessionEpochListeners.delete(listener);
}
