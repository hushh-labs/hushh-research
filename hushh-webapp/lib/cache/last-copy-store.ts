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
 * To cover a new screen, keep its data in CacheService as plain JSON under a
 * key that starts with one of the prefixes below, followed by the owner id.
 */
import { CacheService } from "@/lib/services/cache-service";
import { reviveWalletPresentations } from "@/lib/services/wallet-presentation-resource";
import { deleteEncryptedOwnerUiRecords, readEncryptedOwnerUiRecord, writeEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import { markVisit } from "@/lib/progress/refresh-activity";
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

/** What a screen shows. Sessions, tokens, vault and admission facts are not here. */
const SCREEN_PREFIXES = [
  "calendar_followups_", "calendar_insights_", "calendar_invitations_", "calendar_schedule_",
  "connect_directory_first_page_", "connections_first_page_", "connections_incoming_",
  "consent_audit_log_", "consent_center_",
  "direct_message_inbox_", "direct_message_threads_",
  "feed_list_", "feed_presentation_", "feed_unread_count_",
  "goals_action_count_", "goals_view_", "todos_view_",
  "kai_financial_resource_", "kai_market_home_", "kai_market_news_", "kai_stock_history_",
  "mail_attention_count_", "mail_brief_", "mail_overview_",
  "one_location_state_", "person_view_", "referral_dashboard_", "trusted_devices_", "wallet_presentations_",
] as const;
const NAMESPACE = "last-copy.v1/";
const INDEX = "last-copy-index.v1";
/** Enough for every main screen and its recent detail pages. */
const MAX_COPIES = 96;

type Session = { ownerId: string; vaultKey: string; generation: number; keys: Set<string>; stop: () => void };
let session: Session | null = null;

function isScreenCopy(key: string, ownerId: string): boolean {
  return SCREEN_PREFIXES.some((prefix) => key.startsWith(prefix)) && key.includes(ownerId);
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

/** Restore this owner's copies, then keep them up to date until the vault locks. */
export function startLastCopies(ownerId: string, vaultKey: string): Promise<void> {
  if (session?.ownerId === ownerId && session.vaultKey === vaultKey &&
    isVaultUnlockGenerationCurrent(session.generation)) return Promise.resolve();
  session?.stop();
  const cache = CacheService.getInstance();
  const own: Session = { ownerId, vaultKey, generation: snapshotVaultUnlockGeneration(), keys: new Set(), stop: () => undefined };
  const live = () => session === own && isVaultUnlockGenerationCurrent(own.generation);
  const restored = new Set<string>();

  const saveIndex = () => {
    void writeEncryptedOwnerUiRecord({ ownerId, vaultKey, namespace: INDEX, buildValue: () => (live() ? [...own.keys] : null) });
  };
  const unsubscribe = cache.subscribe((event) => {
    // A lock clears memory with the same events. Only a live session may touch the device.
    if (!live()) return;
    if (event.type === "set") {
      if (!isScreenCopy(event.key, ownerId) || restored.delete(event.key)) return;
      const known = own.keys.delete(event.key);
      own.keys.add(event.key);
      if (own.keys.size > MAX_COPIES) {
        const [oldest] = own.keys;
        own.keys.delete(oldest!);
        void deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE + oldest);
      }
      void writeEncryptedOwnerUiRecord({
        ownerId, vaultKey, namespace: NAMESPACE + event.key,
        buildValue: () => {
          const copy = live() ? cache.peek<unknown>(event.key) : null;
          return copy && isPlainJson(copy.data) ? { at: copy.timestamp, data: copy.data } : null;
        },
      });
      if (!known) saveIndex();
      return;
    }
    if (event.type !== "invalidate") return;
    // The data changed or access ended. The old copy must not come back.
    const gone = event.keys.filter((key) => own.keys.delete(key));
    for (const key of gone) void deleteEncryptedOwnerUiRecords(ownerId, NAMESPACE + key);
    if (gone.length) saveIndex();
  });
  own.stop = () => {
    unsubscribe();
    if (session === own) session = null;
  };
  session = own;
  markVisit();

  return (async () => {
    const index = await readEncryptedOwnerUiRecord<string[]>({ ownerId, vaultKey, namespace: INDEX });
    if (!live() || !Array.isArray(index?.value)) return;
    const keys = index.value.filter((key) => typeof key === "string" && isScreenCopy(key, ownerId)).slice(-MAX_COPIES);
    await Promise.all(keys.map(async (key) => {
      const copy = await readEncryptedOwnerUiRecord<{ at: number; data: unknown }>({ ownerId, vaultKey, namespace: NAMESPACE + key });
      if (!copy || !live()) return;
      own.keys.add(key);
      // Something newer may have loaded while this one was being opened.
      if (cache.peek(key)) return;
      const data = key.startsWith("wallet_presentations_") ? reviveWalletPresentations(ownerId, copy.value.data) : copy.value.data;
      if (data === null) return;
      restored.add(key);
      cache.restore(key, data, copy.value.at);
    }));
  })().catch(() => undefined);
}

export function stopLastCopies(): void {
  session?.stop();
}
