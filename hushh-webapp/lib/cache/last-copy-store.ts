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
import { snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { getLocalItem, removeLocalItem, setLocalItem } from "@/lib/utils/session-storage";
import { CacheService, displayCopyPrefix, isScreenCopy, unlockedCopyPrefix } from "@/lib/services/cache-service";
import { reviveWalletPresentations } from "@/lib/services/wallet-presentation-resource";
import { deleteEncryptedOwnerUiRecords, readEncryptedOwnerUiRecord, settlePendingOwnerUiPurge, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import { markVisit } from "@/lib/progress/refresh-activity";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

const NAMESPACE = "last-copy.v1/";
const MAIL = "mail/";
const MARKET = "market/";
const DISPLAY = "display/";
const INDEX = "last-copy-index.v1";
/** Enough for every main screen and its recent detail pages. */
const MAX_COPIES = 96;
const MAX_MAIL_COPIES = 12;
const MAIL_PURGE_PENDING = "hushh.sealed-mail-purge-pending";
const CLEANUP_RETRY_MS = 15_000;
const CLEANUP_NOTICE = "last-copy-cleanup";

type Session = {
  ownerId: string; vaultKey: string; generation: number;
  /** Which random record name holds which cache key. */
  names: Map<string, string>;
  /** What was removed while the saved copies were still being read. Null once they are back. */
  removed: ((key: string) => boolean)[] | null;
  stop: () => void;
};
let session: Session | null = null;
const sessionListeners = new Set<() => void>();

export function subscribeCopySession(listener: () => void) {
  sessionListeners.add(listener);
  return () => { sessionListeners.delete(listener); };
}

export function activeCopyGeneration(ownerId: string) {
  return session?.ownerId === ownerId && isVaultUnlockGenerationCurrent(session.generation)
    && snapshotValidatedAuthSessionOwner()?.userId === ownerId ? session.generation : null;
}

let unwatch: (() => void) | undefined;
const pendingMail = new Map<string | undefined, Promise<boolean>>();

export function purgeSealedMail(ownerId?: string): Promise<boolean> {
  // Only an opaque mark survives a crash. In that case retry both Mail prefixes across owners.
  if (!pendingMail.size && getLocalItem(MAIL_PURGE_PENDING)) ownerId = undefined;
  setLocalItem(MAIL_PURGE_PENDING, "1");
  const result = Promise.all([NAMESPACE + MAIL, "mail.brief.v1/"].map((prefix) =>
    deleteEncryptedOwnerUiRecords(ownerId, prefix).catch(() => false)
  )).then((deleted) => {
    if (!deleted.every(Boolean)) return false;
    if (pendingMail.get(ownerId) === result) pendingMail.delete(ownerId);
    if (!pendingMail.size) removeLocalItem(MAIL_PURGE_PENDING);
    return true;
  });
  pendingMail.set(ownerId, result);
  return result;
}

export async function settleLastCopyPurge(): Promise<boolean> {
  if (!await settlePendingOwnerUiPurge()) return false;
  if (!pendingMail.size && getLocalItem(MAIL_PURGE_PENDING)) return purgeSealedMail();
  for (const [owner, result] of pendingMail) {
    if (!await result && pendingMail.get(owner) === result && !await purgeSealedMail(owner)) return false;
  }
  return !pendingMail.size;
}

// Effect cleanup can precede withdrawal. Keep one watch without retaining the vault key.
function watchOwner(ownerId: string, generation: number): void {
  unwatch?.();
  const expire = () => {
    unwatch?.();
    session?.stop();
    const cache = CacheService.getInstance();
    cache.invalidatePattern(displayCopyPrefix(ownerId));
    cache.invalidatePattern(unlockedCopyPrefix(ownerId));
    void deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE + DISPLAY).catch(() => false);
    cache.invalidatePattern(`kai_market_home_${ownerId}_`);
    cache.invalidatePattern(`kai_market_news_${ownerId}_`);
    void deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE + MARKET).catch(() => false);
    void purgeSealedMail(ownerId);
  };
  const offOwner = subscribeAuthSessionGeneration(() => {
    if (snapshotValidatedAuthSessionOwner()?.userId !== ownerId) expire();
  });
  const offLock = subscribeVaultSessionEpoch(() => {
    if (!isVaultUnlockGenerationCurrent(generation)) expire();
  });
  unwatch = () => {
    offOwner();
    offLock();
    unwatch = undefined;
  };
}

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

/** Screens load from the server and nothing is saved until the old records are gone. */
async function finishCleanup(live: () => boolean, done: () => void): Promise<void> {
  const { nativeFeedbackToast: toast } = await import("@/lib/capacitor/native-feedback");
  toast.message("Finishing device cleanup", { id: CLEANUP_NOTICE, duration: Infinity });
  try {
    while (live()) {
      await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_MS));
      if (live() && await settleLastCopyPurge()) return done();
    }
  } finally {
    toast.dismiss(CLEANUP_NOTICE);
  }
}

/** Restore this owner's copies, then keep them up to date until the vault locks. */
export function startLastCopies(ownerId: string, vaultKey: string): Promise<void> {
  if (session?.ownerId === ownerId && session.vaultKey === vaultKey &&
    isVaultUnlockGenerationCurrent(session.generation)) return Promise.resolve();
  session?.stop();
  const cache = CacheService.getInstance();
  const own: Session = { ownerId, vaultKey, generation: snapshotVaultUnlockGeneration(), names: new Map(), removed: [], stop: () => undefined };
  const validated = snapshotValidatedAuthSessionOwner();
  const live = () => session === own && isVaultUnlockGenerationCurrent(own.generation) &&
    (!validated || snapshotValidatedAuthSessionOwner()?.userId === ownerId);
  const restored = new Set<string>();

  /** False until an earlier sign-out has finished deleting. Until then nothing is saved. */
  let clean = false;
  let indexRead = false;

  const forget = (name: string) => void deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE + name);
  const saveIndex = () => {
    // The saved index is still being read. Writing now would lose the copies it names.
    if (own.removed) return;
    void writeEncryptedOwnerUiRecord({ ownerId, vaultKey, namespace: INDEX, buildValue: () => (live() ? [...own.names] : null) });
  };
  const trim = (names: Map<string, string>) => {
    const mail = [...names.keys()].filter((key) => key.startsWith("mail_"));
    while (mail.length > MAX_MAIL_COPIES || names.size > MAX_COPIES) {
      const oldest = mail.shift() ?? names.keys().next().value!;
      forget(names.get(oldest)!);
      names.delete(oldest);
    }
  };
  const market = (key: string) =>
    key.startsWith(`kai_market_home_${ownerId}_`) || key.startsWith(`kai_market_news_${ownerId}_`);
  const save = (key: string, name: string) => {
    if (!clean) return;
    void writeEncryptedOwnerUiRecord({
      ownerId, vaultKey, namespace: NAMESPACE + name,
      buildValue: () => {
        const copy = live() ? cache.peek<unknown>(key) : null;
        return copy && isPlainJson(copy.data) ? { at: copy.timestamp, data: copy.data } : null;
      },
    });
  };
  /** The vault may lock before the read ends. Without its index the old snapshot cannot return. */
  const dropOldIndex = () => void deleteEncryptedOwnerUiRecords(ownerId, INDEX);
  const stopSets = cache.subscribe((event) => {
    if (event.type !== "set" || !live()) return;
    if (!isScreenCopy(event.key, ownerId) || restored.delete(event.key)) return;
    const known = own.names.get(event.key);
    const group = event.key.startsWith("display:") ? DISPLAY
      : event.key.startsWith("mail_") ? MAIL : market(event.key) ? MARKET : "";
    const name = known ?? group + crypto.randomUUID();
    own.names.delete(event.key);
    own.names.set(event.key, name);
    if ((!known && event.key.startsWith("mail_")) || own.names.size > MAX_COPIES) trim(own.names);
    if (!own.names.has(event.key)) return;
    save(event.key, name);
    if (!known) saveIndex();
  });
  // The data changed or access ended. The old copy must not come back, even when memory does not hold it.
  // A lock clears memory the same way. Only a live session may touch the device.
  const stopRemovals = cache.subscribeRemoval((matches) => {
    if (!live()) return;
    if (own.removed) {
      own.removed.push(matches);
      if (indexRead) dropOldIndex();
    }
    const gone = [...own.names].filter(([key]) => matches(key));
    for (const [key, name] of gone) {
      own.names.delete(key);
      forget(name);
    }
    if (gone.length) saveIndex();
  });
  watchOwner(ownerId, own.generation);
  own.stop = () => {
    stopSets();
    stopRemovals();
    if (session === own) {
      session = null;
      for (const notify of sessionListeners) notify();
    }
  };
  session = own;
  for (const notify of sessionListeners) notify();
  markVisit();

  return (async () => {
    // A sign-out that could not finish deleting is finished first. Until then nothing old comes back.
    clean = await settleLastCopyPurge();
    if (!clean) await finishCleanup(live, () => { clean = true; });
    if (!live()) {
      if (own.removed?.length) dropOldIndex();
      return;
    }
    for (const [key, name] of own.names) save(key, name);
    const index = await readEncryptedOwnerUiRecord<[string, string][]>({ ownerId, vaultKey, namespace: INDEX });
    indexRead = true;
    if (own.removed?.length) dropOldIndex();
    if (!live()) return;
    const saved = new Map<string, string>((Array.isArray(index?.value) ? index.value : [])
      .filter((row) => Array.isArray(row) && isScreenCopy(String(row[0]), ownerId)).slice(-MAX_COPIES));
    trim(saved);
    const wasRemoved = (key: string) => own.removed!.some((matches) => matches(key));
    const back = new Map<string, string>();
    await Promise.all([...saved].map(async ([key, name]) => {
      if (typeof name !== "string" || (market(key) && !name.startsWith(MARKET))) return;
      if (key.startsWith("display:") !== name.startsWith(DISPLAY)) return;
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
    trim(own.names);
    saveIndex();
    // Records that no name points to are left over from a crash or a failed delete.
    const named = { has: (namespace: string) => [...own.names.values()].some((name) => NAMESPACE + name === namespace) };
    await deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE, named as ReadonlySet<string>);
  })().catch(() => undefined);
}

export function stopLastCopies(): void {
  session?.stop();
}
