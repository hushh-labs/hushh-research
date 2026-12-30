const CARD_MEMORY_PREFIX = "hussh:vault-login-card:";

/**
 * Per-device memory of what a chat card already did, so a reload doesn't show a
 * blank form again. Only outcomes and record ids: never values, names or usernames.
 * Cleared on sign-out, account switch, Reset and account deletion.
 */
export function cardMemory<T extends Record<string, unknown>>(userId: string | null | undefined, offerId: string) {
  const key = userId ? `${CARD_MEMORY_PREFIX}${userId}:${offerId}` : null;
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

/** Remove every login card outcome this device keeps for one account. */
export function forgetVaultLoginCards(userId: string): void {
  if (!userId || typeof window === "undefined") return;
  const prefix = `${CARD_MEMORY_PREFIX}${userId}:`;
  try {
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    /* storage blocked: nothing was kept */
  }
}
