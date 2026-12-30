"use client";

import { useSyncExternalStore } from "react";

import {
  getAuthSessionGeneration,
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import { purgeSealedMail } from "@/lib/cache/last-copy-store";
import { CacheService } from "@/lib/services/cache-service";
import { PRIVATE_MAIL_GRANTS_CHANGED } from "@/lib/services/private-google-connections";
import { deleteEncryptedOwnerUiRecords } from "@/lib/storage/encrypted-owner-ui-cache";
import {
  snapshotVaultUnlockGeneration,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export const MAIL_OVERVIEW_CACHE_PREFIX = "mail_overview_";
export const MAIL_BRIEF_CACHE_PREFIX = "mail_brief_";
export const MAIL_ATTENTION_COUNT_CACHE_PREFIX = "mail_attention_count_";

/** Fixed unfiltered mailbox sections allowed in cache keys (never labels, filters, or search text). */
export const CACHEABLE_MAIL_SECTIONS = new Set([
  "inbox",
  "sent",
  "starred",
  "spam",
  "trash",
  "all",
  "receipts",
] as const);

export type CacheableMailSection = typeof CACHEABLE_MAIL_SECTIONS extends Set<infer T> ? T : never;

export function isCacheableMailSection(value: string): value is CacheableMailSection {
  return (CACHEABLE_MAIL_SECTIONS as ReadonlySet<string>).has(value);
}

let generation = 0;
const listeners = new Set<() => void>();
export const snapshotMailRevision = () => generation;
export function subscribeMailRevision(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function purgeOwnerMailCopies(ownerId?: string | null, retained?: ReadonlySet<string>): void {
  generation++;
  if (ownerId && !retained) void purgeSealedMail(ownerId);
  else if (ownerId) void deleteEncryptedOwnerUiRecords(ownerId, "mail.brief.v1/", retained).catch(() => {});
  const cache = CacheService.getInstance();
  if (ownerId) {
    cache.invalidatePattern(`${MAIL_OVERVIEW_CACHE_PREFIX}${ownerId}_`);
    cache.invalidatePattern(`${MAIL_BRIEF_CACHE_PREFIX}${ownerId}_`);
    cache.invalidate(`${MAIL_ATTENTION_COUNT_CACHE_PREFIX}${ownerId}`);
    cache.invalidatePattern(`${MAIL_ATTENTION_COUNT_CACHE_PREFIX}${ownerId}_`);
  } else {
    cache.invalidatePattern(MAIL_OVERVIEW_CACHE_PREFIX);
    cache.invalidatePattern(MAIL_BRIEF_CACHE_PREFIX);
    cache.invalidatePattern(MAIL_ATTENTION_COUNT_CACHE_PREFIX);
  }
  for (const listener of listeners) listener();
}

let lifecycleBound = false;
export function ensureMailCacheLifecycle(): void {
  if (lifecycleBound || typeof window === "undefined") return;
  lifecycleBound = true;
  let lastUnlockGeneration = snapshotVaultUnlockGeneration();
  let lastAuthGeneration = getAuthSessionGeneration();
  subscribeVaultSessionEpoch(() => {
    // Silent token renewal (`{ renewal: true }`) advances sessionEpoch without
    // advancing vaultUnlockGeneration, so painted Mail display copies stay intact.
    const nextUnlock = snapshotVaultUnlockGeneration();
    if (nextUnlock === lastUnlockGeneration) return;
    lastUnlockGeneration = nextUnlock;
    purgeOwnerMailCopies();
  });

  subscribeAuthSessionGeneration(() => {
    const nextAuth = getAuthSessionGeneration();
    if (nextAuth === lastAuthGeneration) return;
    lastAuthGeneration = nextAuth;
    purgeOwnerMailCopies();
  });

  // All successful Gmail grant mutations emit this event, including Google connector changes.
  window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, (event) => {
    if (event instanceof CustomEvent && event.detail === "recheck") return;
    purgeOwnerMailCopies(snapshotValidatedAuthSessionOwner()?.userId);
  });
}

ensureMailCacheLifecycle();

/** Reactive unlock-generation counter for display retention (ignores silent token renewals). */
export function useVaultUnlockGeneration(): number {
  ensureMailCacheLifecycle();
  return useSyncExternalStore(
    subscribeVaultSessionEpoch,
    snapshotVaultUnlockGeneration,
    () => 0,
  );
}
