const CARD_MEMORY_STORE_PREFIX = "hussh:vault-login-cards:";
const LEGACY_CARD_MEMORY_PREFIX = "hussh:vault-login-card:";

/** Maximum per-user login card outcomes kept in local storage (oldest evicted first). */
export const MAX_VAULT_LOGIN_CARDS_PER_USER = 50;

type StoredCardMap = Record<string, Record<string, unknown>>;

function readStore(storeKey: string): StoredCardMap {
  try {
    const raw = window.localStorage.getItem(storeKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StoredCardMap;
  } catch {
    return {};
  }
}

function writeStore(storeKey: string, entries: StoredCardMap): void {
  try {
    const keys = Object.keys(entries);
    if (keys.length === 0) {
      window.localStorage.removeItem(storeKey);
      return;
    }
    window.localStorage.setItem(storeKey, JSON.stringify(entries));
  } catch {
    /* storage full or blocked: the card simply forgets */
  }
}

/**
 * Per-device memory of what a chat card already did, so a reload doesn't show a
 * blank form again. Only outcomes and opaque record ids: never values, names or usernames.
 * Stored in one bounded per-user key (50 most recent offers) and cleared on
 * sign-out, account switch, Reset and account deletion.
 */
export function cardMemory<T extends Record<string, unknown>>(userId: string | null | undefined, offerId: string) {
  const storeKey = userId ? `${CARD_MEMORY_STORE_PREFIX}${userId}` : null;
  const legacyKey = userId ? `${LEGACY_CARD_MEMORY_PREFIX}${userId}:${offerId}` : null;
  return {
    read(): T | null {
      if (!storeKey || typeof window === "undefined") return null;
      const store = readStore(storeKey);
      if (Object.prototype.hasOwnProperty.call(store, offerId)) {
        return (store[offerId] as T) ?? null;
      }
      if (!legacyKey) return null;
      try {
        const raw = window.localStorage.getItem(legacyKey);
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        return null;
      }
    },
    write(value: T | null) {
      if (!storeKey || typeof window === "undefined") return;
      const store = readStore(storeKey);
      delete store[offerId];
      if (value) {
        store[offerId] = value;
        const keys = Object.keys(store);
        const overflow = keys.length - MAX_VAULT_LOGIN_CARDS_PER_USER;
        if (overflow > 0) {
          for (let index = 0; index < overflow; index += 1) {
            delete store[keys[index]!];
          }
        }
      }
      writeStore(storeKey, store);
      if (legacyKey) {
        try {
          window.localStorage.removeItem(legacyKey);
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/** Remove every login card outcome this device keeps for one account. */
export function forgetVaultLoginCards(userId: string): void {
  if (!userId || typeof window === "undefined") return;
  const storeKey = `${CARD_MEMORY_STORE_PREFIX}${userId}`;
  const legacyPrefix = `${LEGACY_CARD_MEMORY_PREFIX}${userId}:`;
  try {
    window.localStorage.removeItem(storeKey);
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(legacyPrefix)) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    /* storage blocked: nothing was kept */
  }
}
