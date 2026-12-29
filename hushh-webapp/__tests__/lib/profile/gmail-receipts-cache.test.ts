import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";

const STORAGE_KEY = "kai_gmail_receipts_cache_v1";

function receipt(
  messageId: string,
  sourceKind?: ReceiptListItem["source_kind"],
): ReceiptListItem {
  return {
    id: messageId.length,
    source_id:
      sourceKind === "gmail_live" ? `gmail_live_${messageId}.signature` : undefined,
    receipt_key: `key:${messageId}`,
    source_kind: sourceKind,
    gmail_message_id: messageId,
    subject: `Receipt ${messageId}`,
  };
}

describe("gmail receipts cache ownership", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    vi.resetModules();
  });

  it("ignores the retired persisted receipt cache without deleting it", async () => {
    const retiredPayload = JSON.stringify({
      version: 2,
      entries: {
        "owner-1\u0000mail@example.com": {
          items: [receipt("legacy-1", "legacy_read_only")],
          page: 1,
          per_page: 20,
          total: 1,
          has_more: false,
          fetched_at: Date.now(),
        },
      },
    });
    window.sessionStorage.setItem(STORAGE_KEY, retiredPayload);

    const { getCachedGmailReceipts } = await import(
      "@/lib/profile/gmail-receipts-cache"
    );

    expect(getCachedGmailReceipts("owner-1", "mail@example.com")).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(retiredPayload);
  });

  it("keeps account caches isolated in memory", async () => {
    const { getCachedGmailReceipts, primeCachedGmailReceipts } = await import(
      "@/lib/profile/gmail-receipts-cache"
    );
    primeCachedGmailReceipts({
      userId: "owner-1",
      accountKey: "first@example.com",
      response: {
        items: [receipt("first", "gmail_live")],
        page: 1,
        per_page: 20,
        total: 1,
        has_more: false,
      },
    });

    expect(
      getCachedGmailReceipts("owner-1", "first@example.com")?.items[0]
        ?.gmail_message_id,
    ).toBe("first");
    expect(
      getCachedGmailReceipts("owner-1", "second@example.com"),
    ).toBeNull();
  });

  it("clears only the disconnected owner's live rows and rejects an older scan revision", async () => {
    const {
      clearCachedGmailReceipts,
      getCachedGmailReceipts,
      getGmailReceiptCacheRevision,
      primeCachedGmailReceipts,
    } = await import("@/lib/profile/gmail-receipts-cache");
    const response = (messageId: string) => ({
      items: [receipt(messageId, "gmail_live")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
    });
    primeCachedGmailReceipts({ userId: "owner-1", accountKey: "first@example.com", response: response("first") });
    primeCachedGmailReceipts({ userId: "owner-1", accountKey: "second@example.com", response: response("second") });
    primeCachedGmailReceipts({ userId: "owner-2", accountKey: "first@example.com", response: response("other") });
    window.sessionStorage.setItem(STORAGE_KEY, "old receipt rows");
    const previousRevision = getGmailReceiptCacheRevision("owner-1");

    clearCachedGmailReceipts("owner-1");

    expect(getCachedGmailReceipts("owner-1", "first@example.com")).toBeNull();
    expect(getCachedGmailReceipts("owner-1", "second@example.com")).toBeNull();
    expect(getCachedGmailReceipts("owner-2", "first@example.com")?.items).toHaveLength(1);
    expect(getGmailReceiptCacheRevision("owner-1")).toBeGreaterThan(previousRevision);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("keeps live receipt rows in memory without writing browser storage", async () => {
    const { primeCachedGmailReceipts } = await import(
      "@/lib/profile/gmail-receipts-cache"
    );
    primeCachedGmailReceipts({
      userId: "owner-1",
      accountKey: "mail@example.com",
      response: {
        items: [receipt("live-1", "gmail_live")],
        page: 1,
        per_page: 20,
        total: 50,
        has_more: true,
      },
    });

    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
