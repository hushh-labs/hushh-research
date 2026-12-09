"use client";

import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export type PortfolioReviewResponse = {
  score: number | null;
  takeaway: string;
  reason: string;
  next_step: string | null;
  advisor_reason: string | null;
};

export type SavedPortfolioReview = { digest: string; review: PortfolioReviewResponse };
const RESOURCE_KEY = "finance-portfolio-review-v1";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const pendingWrites = new Map<string, Promise<unknown>>();
const memoryCache = new Map<string, { epoch: number; value: SavedPortfolioReview }>();
let cacheListenersAttached = false;

function ensureCacheListeners() {
  if (cacheListenersAttached || typeof window === "undefined") return;
  cacheListenersAttached = true;
  subscribeVaultSessionEpoch(() => {
    memoryCache.clear();
  });
  subscribeToPkmDomainChanges(({ userId, domain }) => {
    if (domain === "financial") {
      memoryCache.delete(userId);
    }
  });
}

export function clearPortfolioReviewMemoryCache(userId?: string) {
  if (userId) {
    memoryCache.delete(userId);
    return;
  }
  memoryCache.clear();
}

/** An encrypted result for this device only. It carries no approval for another model call. */
export async function readSavedPortfolioReview(context: FinanceShareContext) {
  ensureCacheListeners();
  const { userId, vaultKey } = context;
  await pendingWrites.get(userId);
  if (!context.isCurrent()) return null;
  const cached = memoryCache.get(userId);
  if (cached) {
    if (isVaultSessionEpochCurrent(cached.epoch)) {
      return cached.value;
    }
    memoryCache.delete(userId);
  }
  const epoch = snapshotVaultSessionEpoch();
  const saved = await SecureResourceCacheService.read<SavedPortfolioReview>({
    userId, vaultKey, resourceKey: RESOURCE_KEY,
  });
  if (saved && context.isCurrent() && isVaultSessionEpochCurrent(epoch)) {
    memoryCache.set(userId, { epoch, value: saved });
  }
  return saved;
}

export async function portfolioReviewCacheGeneration(userId: string) {
  return (await SecureDurableResourceService.version(userId, RESOURCE_KEY).catch(() => null))?.generation;
}

export function savePortfolioReviewOnDevice(
  context: FinanceShareContext,
  value: SavedPortfolioReview,
  ownerGeneration: number,
) {
  ensureCacheListeners();
  if (!context.isCurrent()) return;
  const { userId, vaultKey } = context;
  memoryCache.set(userId, { epoch: snapshotVaultSessionEpoch(), value });
  const write = SecureResourceCacheService.writeRequired({
    userId, vaultKey, resourceKey: RESOURCE_KEY, value, ttlMs: TTL_MS, ownerGeneration,
  }).catch(() => undefined).finally(() => {
    if (pendingWrites.get(userId) === write) pendingWrites.delete(userId);
  });
  pendingWrites.set(userId, write);
  return write;
}
