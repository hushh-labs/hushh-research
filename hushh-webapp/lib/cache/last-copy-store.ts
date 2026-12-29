"use client";

/**
 * The last loaded copy of each screen, sealed on this device.
 *
 * A screen may show loading shapes only the first time a person ever opens it.
 * While the app runs, CacheService already keeps the copy. This keeps the same
 * entries across a restart: sealed with the unlocked vault key, restored right
 * after unlock, and always restored as OLD, so `CacheService.get()` and every
 * freshness check still wait for the server. A restored copy paints a screen.
 * It never answers a question about permission, identity or money movement.
 *
 * Cache keys can name people, places or searches, and the device stores record
 * names unsealed. So each copy gets a random name, and only the sealed index
 * knows which key it belongs to.
 *
 * To cover a new screen, keep its data in CacheService as plain JSON under a
 * key that starts with one of SCREEN_PREFIXES (cache-service.ts) and holds the owner id.
 */
import { CacheService, isScreenCopy } from "@/lib/services/cache-service";
import { reviveWalletPresentations } from "@/lib/services/wallet-presentation-resource";
import { deleteEncryptedOwnerUiRecords, readEncryptedOwnerUiRecord, settlePendingOwnerUiPurge, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import { markVisit } from "@/lib/progress/refresh-activity";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

const NAMESPACE = "last-copy.v1/";
const INDEX = "last-copy-index.v1";
/** Enough for every main screen and its recent detail pages. */
const MAX_COPIES = 96;

type Session = {
  ownerId: string; vaultKey: string; generation: number;
  /** Which random record name holds which cache key. */
  names: Map<string, string>;
  /** What was removed while the saved copies were still being read. Null once they are back. */
  removed: ((key: string) => boolean)[] | null;
  stop: () => void;
};
let session: Session | null = null;

/** Only data JSON gives back unchanged. A Date or Map would return as something else. */
function isPlainJson(value: unknown, depth = 0): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object") return typeof value !== "function" && typeof value !== "symbol" && typeof value !== "bigint";
  if (depth > 24) return false;
  if (Array.isArray(value)) return value.every((item) => isPlainJson(item, depth + 1));
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) &&
    Object.values(value).every((item) => isPlainJson(item, depth + 1));
}

/** Restore this owner's copies, then keep them up to date until the vault locks. */
export function startLastCopies(ownerId: string, vaultKey: string): Promise<void> {
  if (session?.ownerId === ownerId && session.vaultKey === vaultKey &&
    isVaultUnlockGenerationCurrent(session.generation)) return Promise.resolve();
  session?.stop();
  const cache = CacheService.getInstance();
  const own: Session = { ownerId, vaultKey, generation: snapshotVaultUnlockGeneration(), names: new Map(), removed: [], stop: () => undefined };
  const live = () => session === own && isVaultUnlockGenerationCurrent(own.generation);
  const restored = new Set<string>();

  const forget = (name: string) => void deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE + name);
  const saveIndex = () => {
    // The saved index is still being read. Writing now would lose the copies it names.
    if (own.removed) return;
    void writeEncryptedOwnerUiRecord({ ownerId, vaultKey, namespace: INDEX, buildValue: () => (live() ? [...own.names] : null) });
  };
  const trim = () => {
    while (own.names.size > MAX_COPIES) {
      const [oldest, name] = own.names.entries().next().value!;
      own.names.delete(oldest);
      forget(name);
    }
  };
  const stopSets = cache.subscribe((event) => {
    if (event.type !== "set" || !live()) return;
    if (!isScreenCopy(event.key, ownerId) || restored.delete(event.key)) return;
    const known = own.names.get(event.key);
    const name = known ?? crypto.randomUUID();
    own.names.delete(event.key);
    own.names.set(event.key, name);
    trim();
    void writeEncryptedOwnerUiRecord({
      ownerId, vaultKey, namespace: NAMESPACE + name,
      buildValue: () => {
        const copy = live() ? cache.peek<unknown>(event.key) : null;
        return copy && isPlainJson(copy.data) ? { at: copy.timestamp, data: copy.data } : null;
      },
    });
    if (!known) saveIndex();
  });
  // The data changed or access ended. The old copy must not come back, even when memory does not hold it.
  // A lock clears memory the same way. Only a live session may touch the device.
  const stopRemovals = cache.subscribeRemoval((matches) => {
    if (!live()) return;
    own.removed?.push(matches);
    const gone = [...own.names].filter(([key]) => matches(key));
    for (const [key, name] of gone) {
      own.names.delete(key);
      forget(name);
    }
    if (gone.length) saveIndex();
  });
  own.stop = () => {
    stopSets();
    stopRemovals();
    if (session === own) session = null;
  };
  session = own;
  markVisit();

  return (async () => {
    // A sign-out that could not finish deleting is finished first. Until then nothing old comes back.
    const clean = await settlePendingOwnerUiPurge("last-copy");
    const index = clean ? await readEncryptedOwnerUiRecord<[string, string][]>({ ownerId, vaultKey, namespace: INDEX }) : null;
    if (!live()) return;
    const saved = (Array.isArray(index?.value) ? index.value : [])
      .filter((row) => Array.isArray(row) && isScreenCopy(String(row[0]), ownerId)).slice(-MAX_COPIES);
    const wasRemoved = (key: string) => own.removed!.some((matches) => matches(key));
    const back = new Map<string, string>();
    await Promise.all(saved.map(async ([key, name]) => {
      const copy = await readEncryptedOwnerUiRecord<{ at: number; data: unknown }>({ ownerId, vaultKey, namespace: NAMESPACE + name });
      // Something newer may have loaded, or been removed, while this one was being opened.
      if (!copy || !live() || own.names.has(key) || wasRemoved(key)) return;
      back.set(key, name);
      if (cache.peek(key)) return;
      const data = key.startsWith("wallet_presentations_") ? reviveWalletPresentations(ownerId, copy.value.data) : copy.value.data;
      if (data === null) return;
      restored.add(key);
      cache.restore(key, data, copy.value.at);
    }));
    if (!live()) return;
    // The saved ones are the oldest. What this session loaded meanwhile comes after them.
    const rows = [...back].filter(([key]) => !own.names.has(key) && !wasRemoved(key));
    own.names = new Map([...rows, ...own.names]);
    own.removed = null;
    trim();
    saveIndex();
    // Records that no name points to are left over from a crash or a failed delete.
    const named = { has: (namespace: string) => [...own.names.values()].some((name) => NAMESPACE + name === namespace) };
    await deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE, named as ReadonlySet<string>);
  })().catch(() => undefined);
}

export function stopLastCopies(): void {
  session?.stop();
}
