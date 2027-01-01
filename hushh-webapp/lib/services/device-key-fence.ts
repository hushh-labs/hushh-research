/**
 * Keeps the removal of an erased account's device keys away from the keys of the
 * vault that replaces it. Both use the same storage places, and a slow Keychain
 * call can outlive the caller that started it.
 *
 * A removal captures a fence when it starts and checks it right before each
 * delete. Creating new keys closes every earlier fence, then waits for deletes
 * that were already sent, so they can only have landed before the new keys.
 */
export type DeviceKeyScope = "vault" | "location";

export type DeviceKeyRemoval = {
  /** False once new keys were claimed. Nothing may be deleted after that. */
  isOpen: (scope: DeviceKeyScope) => boolean;
  /** Sends one delete, unless the fence closed. */
  remove: (scope: DeviceKeyScope, send: () => Promise<unknown>) => Promise<void>;
};

const CLAIM_DEADLINE_MS = 6_000;
const claims = new Map<string, number>();
const sent = new Map<string, Set<Promise<unknown>>>();
const keyOf = (userId: string, scope: DeviceKeyScope) => `${scope}:${userId}`;
const claimCount = (key: string) => claims.get(key) ?? 0;

export function beginDeviceKeyRemoval(userId: string): DeviceKeyRemoval {
  const start = {
    vault: claimCount(keyOf(userId, "vault")),
    location: claimCount(keyOf(userId, "location")),
  };
  const isOpen = (scope: DeviceKeyScope) => claimCount(keyOf(userId, scope)) === start[scope];
  return {
    isOpen,
    async remove(scope, send) {
      if (!isOpen(scope)) return;
      const key = keyOf(userId, scope);
      const pending = send();
      const active = sent.get(key) ?? new Set();
      sent.set(key, active.add(pending));
      try {
        await pending;
      } finally {
        active.delete(pending);
        if (active.size === 0 && sent.get(key) === active) sent.delete(key);
      }
    },
  };
}

/** Call when a new vault is being created: no earlier removal may delete anything more. */
export function closeDeviceKeyRemovals(userId: string): void {
  for (const scope of ["vault", "location"] as const) {
    const key = keyOf(userId, scope);
    claims.set(key, claimCount(key) + 1);
  }
}

/** Call before storing new keys. Rejects when an earlier delete has not finished. */
export async function claimDeviceKeys(userId: string, scope: DeviceKeyScope): Promise<void> {
  const key = keyOf(userId, scope);
  claims.set(key, claimCount(key) + 1);
  const active = sent.get(key);
  if (!active?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("Old unlock keys are still being removed. Try again.")),
      CLAIM_DEADLINE_MS,
    );
  });
  try {
    await Promise.race([Promise.allSettled([...active]), late]);
  } finally {
    clearTimeout(timer);
  }
}
