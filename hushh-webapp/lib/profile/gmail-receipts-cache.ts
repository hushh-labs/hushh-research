"use client";

import { MailReceiptResourceService } from "@/lib/services/mail-receipt-resource-service";

import type {
  GmailLiveReceiptScanCoverage,
  ReceiptListItem,
  ReceiptListResponse,
} from "@/lib/services/gmail-receipts-service";

const RETIRED_RECEIPTS_STORAGE_KEY = "kai_gmail_receipts_cache_v1";

interface CachedReceiptEntry extends ReceiptListResponse {
  next_cursor?: string | null;
  fetched_at: number;
  receipt_scan_reached_limit: boolean;
  /** When this scan pass requested page one (its continuation window). */
  scan_started_at?: number;
  /**
   * Rows from the previous completed pass that this unfinished pass has not
   * re-read yet. They stay visible until the pass completes.
   */
  previous_items?: ReceiptListItem[];
}

// Live Gmail receipt DTOs are owner-scoped, vault-gated information. Keep the
// warm cache in process memory only. In particular, do not hydrate the retired
// sessionStorage receipt cache: it contains legacy rows whose identities cannot
// be resolved by the authoritative live detail endpoint.
const receiptCache = new Map<string, CachedReceiptEntry>();
// A scan may finish after disconnect. Its captured revision must no longer be
// allowed to publish rows for an account whose connection was removed.
const receiptCacheRevisions = new Map<string, number>();

function normalizeUserId(userId: string | null | undefined): string {
  return String(userId || "").trim();
}

function normalizeAccountKey(accountKey: string | null | undefined): string {
  return (
    String(accountKey || "legacy")
      .trim()
      .toLowerCase() || "legacy"
  );
}

function ownerAccountKey(
  userId: string | null | undefined,
  accountKey?: string | null,
): string {
  const owner = normalizeUserId(userId);
  return owner ? `${owner}\u0000${normalizeAccountKey(accountKey)}` : "";
}

function isAuthoritativeLiveReceipt(item: ReceiptListItem): boolean {
  return (
    item.source_kind === "gmail_live" &&
    Boolean(String(item.source_id || "").trim())
  );
}

export function getCachedGmailReceipts(
  userId: string | null | undefined,
  accountKey?: string | null,
): CachedReceiptEntry | null {
  const cacheKey = ownerAccountKey(userId, accountKey);
  if (!cacheKey) return null;
  return receiptCache.get(cacheKey) || null;
}

export function getGmailReceiptCacheRevision(
  userId: string | null | undefined,
): number {
  return receiptCacheRevisions.get(normalizeUserId(userId)) || 0;
}

export function primeCachedGmailReceipts(params: {
  userId: string;
  accountKey?: string | null;
  response: ReceiptListResponse & {
    coverage?: GmailLiveReceiptScanCoverage;
    next_cursor?: string | null;
  };
  fetchedAt?: number;
  scanStartedAt?: number;
  previousItems?: readonly ReceiptListItem[] | null;
}): void {
  const cacheKey = ownerAccountKey(params.userId, params.accountKey);
  if (!cacheKey) return;

  const items = params.response.items.filter(isAuthoritativeLiveReceipt);
  const previousItems = params.previousItems?.filter(isAuthoritativeLiveReceipt);

  receiptCache.set(cacheKey, {
    ...params.response,
    items,
    total: items.length,
    has_more:
      items.length === params.response.items.length && params.response.has_more,
    receipt_scan_reached_limit:
      params.response.coverage?.reached_limit === true,
    fetched_at:
      typeof params.fetchedAt === "number" && Number.isFinite(params.fetchedAt)
        ? params.fetchedAt
        : Date.now(),
    ...(typeof params.scanStartedAt === "number" &&
    Number.isFinite(params.scanStartedAt)
      ? { scan_started_at: params.scanStartedAt }
      : {}),
    ...(previousItems?.length ? { previous_items: previousItems } : {}),
  });
}

export function clearCachedGmailReceipts(
  userId: string | null | undefined,
): void {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) return;
  MailReceiptResourceService.clear(normalizedUserId);
  receiptCacheRevisions.set(
    normalizedUserId,
    getGmailReceiptCacheRevision(normalizedUserId) + 1,
  );
  for (const key of receiptCache.keys()) {
    if (
      key === normalizedUserId ||
      key.startsWith(`${normalizedUserId}\u0000`)
    ) {
      receiptCache.delete(key);
    }
  }
  // Old app versions wrote receipt rows to sessionStorage. Never hydrate
  // them; remove that retired copy when any owner disconnects.
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem(RETIRED_RECEIPTS_STORAGE_KEY);
    } catch {
      // Storage may be disabled. The live cache has already been cleared.
    }
  }
}
