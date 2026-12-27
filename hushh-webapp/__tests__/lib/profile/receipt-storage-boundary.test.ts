import { settledReceipt } from "@/__tests__/fixtures/receipt-proof";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBObjectStore as FakeObjectStore } from "fake-indexeddb";
import { webcrypto } from "node:crypto";
import { SecureDurableResourceService as Durable } from "@/lib/services/secure-durable-resource-service";
import { openSecureResourceDb, DURABLE_RESOURCE_STORE } from "@/lib/services/secure-resource-cache-service";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { loadReceiptSnapshot, receiptStoreVersion, runReceiptFunction, writeReceiptSnapshot } from "@/lib/mail/receipt-store";
import { captureReceiptSnapshot, receiptSnapshotRows, validateReceiptSnapshot, RECEIPT_SNAPSHOT_PREFIX, RECEIPT_SNAPSHOT_V2_PREFIX, LEGACY_RECEIPT_SNAPSHOT_PREFIX } from "@/lib/mail/receipt-snapshot";
import { applyReceiptPreferencesToSnapshot, buildOwnerScanHints, emptyReceiptPreferences, loadReceiptPreferences, loadReceiptPreferencesWithRevision, mergeReceiptPreferences, normalizeMerchantOverrideKey, saveReceiptPreferences, saveReceiptPreferencesWithRevision, upsertReceiptCategoryOverride, validateReceiptPreferences, type ReceiptPreferencesV1 } from "@/lib/mail/receipt-preferences";
import { PrivateMailStateService } from "@/lib/services/private-mail-state-service";
import { ApiService, webFetchTimeoutMsForPath } from "@/lib/services/api-service";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { analyzeReceipts } from "@/lib/mail/receipt-analysis";
import { buildRecentReceiptRows } from "@/lib/profile/gmail-receipt-presentation";
import { MailReceiptResourceService as Resource } from "@/lib/services/mail-receipt-resource-service";
import { GmailReceiptsService, type GmailLiveReceiptScanResponse } from "@/lib/services/gmail-receipts-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { mergeReceiptSnapshot } from "@/lib/mail/receipt-continuity";
import { clearCachedGmailReceipts } from "@/lib/profile/gmail-receipts-cache";
import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";

const key = "12".repeat(32);
const request = { from_date: "2026-09-01", to_date: "2026-11-01", timezone: "Asia/Kolkata", group_by: "merchant", limit: 25 };
const coverage = { partial: false, truncated: false, source_count: 3, window_from: null, window_to: null, source: "gmail_live" as const };
const receipt = (id: number, extra: Partial<ReceiptListItem> = {}): ReceiptListItem => ({
  id, source_id: `gmail_live_RAW_MESSAGE_${id}`, receipt_key: `gmail_live_RAW_MESSAGE_${id}`, source_kind: "gmail_live",
  gmail_message_id: `RAW_MESSAGE_${id}`, gmail_thread_id: "RAW_THREAD", subject: "RAW_SUBJECT", from_name: "RAW_SENDER", from_email: "raw@example.com", preview: "RAW_BODY", snippet: "RAW_SNIPPET", cleaned_preview: "RAW_PASSAGE", short_detail: "RAW_DETAIL",
  ...settledReceipt(`RAW_EVIDENCE ${extra.currency ?? "USD"} ${extra.amount ?? 0.1}`, extra.status), merchant_name: "Amazon", merchant_domain: "amazon.com", sender_domain: "amazon.com",
  category: "Shopping", category_confidence: 0.99, status: "paid", event_type: "purchase", document_kind: "receipt",
  amount: 0.1, amount_decimal: "0.10", currency: "USD", transaction_date: "2026-10-01T12:00:00Z", identifiers: [{ kind: "order", value: `ORDER-${id}` }], ...extra,
});
afterEach(() => { Resource.clear("owner"); vi.useRealTimers(); });
beforeEach(() => { Resource.clear("owner"); vi.restoreAllMocks(); publishValidatedAuthSessionOwner("owner"); Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true }); Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true }); });

describe("canonical receipt storage boundary", () => {
  it("saves the live extraction's verbatim printed dates and restores the same canonical rows", async () => {
    const items = [receipt(1, { merchant_name: "Plaid", merchant_domain: "plaid.com", transaction_date: "October 9, 2026",
      attention_state: "coming_up", attention_reason: "renewal_due", attention_date: "October 18" })];
    const original = buildRecentReceiptRows(items, "account");
    const snapshot = await captureReceiptSnapshot(items, "account", coverage);
    const session = { userId: "owner", vaultKey: key, vaultOwnerToken: "owner-token" };
    await writeReceiptSnapshot(session, snapshot, await receiptStoreVersion("owner", "account"));
    const loaded = await loadReceiptSnapshot(session, "account");
    expect(loaded?.revision).toBe(1);
    const restored = receiptSnapshotRows(loaded!.value);
    expect(restored.map(r => [r.id, r.merchantName, r.amount, r.status, r.receiptDate, r.attentionDate, r.secondaryText]))
      .toEqual(original.map(r => [r.id, r.merchantName, r.amount, r.status, r.receiptDate, r.attentionDate, r.secondaryText]));
    for (const date of ["https://example.com", "user@example.com", "October 18\nRAW_BODY"])
      expect(() => validateReceiptSnapshot({ ...snapshot, rows: [{ ...snapshot.rows[0], attention_date: date }] })).toThrow();
  });
  it("keeps a category saved while the shop's name still ended in a comma", () => {
    const choice = { category: "Shopping", icon_hint: null, updated_at: "2026-12-01T00:00:00.000Z" };
    const saved = { ...emptyReceiptPreferences(), merchant_overrides: { "oak lane direct,": choice } };
    expect(Object.keys(validateReceiptPreferences(saved).merchant_overrides)).toEqual([normalizeMerchantOverrideKey("Oak Lane Direct")]);
  });

  it("keeps the previous verified snapshot on encryption, quota or transaction failure", async () => {
    const session = { userId: "owner", vaultKey: key, vaultOwnerToken: "owner-token" };
    const previous = await captureReceiptSnapshot([receipt(1)], "account", coverage);
    await writeReceiptSnapshot(session, previous, { generation: 0, revision: 0 });
    const replacement = await captureReceiptSnapshot([receipt(2, { amount: 99, amount_decimal: "99.00" })], "account", coverage);
    const originalPut = FakeObjectStore.prototype.put;
    const attempts = [
      () => vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(new DOMException("synthetic", "OperationError")),
      () => vi.spyOn(FakeObjectStore.prototype, "put").mockImplementationOnce(() => { throw new DOMException("synthetic", "QuotaExceededError"); }),
      () => vi.spyOn(FakeObjectStore.prototype, "put").mockImplementationOnce(function (this: IDBObjectStore, ...args) {
        const request = originalPut.apply(this, args); this.transaction.abort(); return request;
      }),
    ];
    const codes = ["encryption_failed", "quota_exceeded", "transaction_failed"];
    for (let i = 0; i < attempts.length; i++) {
      const fault = attempts[i]();
      await expect(writeReceiptSnapshot(session, replacement, { generation: 0, revision: 1 })).rejects.toMatchObject({ code: codes[i] });
      fault.mockRestore();
      const loaded = await loadReceiptSnapshot(session, "account");
      expect(loaded).toMatchObject({ revision: 1, value: previous });
      expect(await Durable.list("owner", RECEIPT_SNAPSHOT_PREFIX)).toHaveLength(1);
    }
  });
  it("failed encrypted read-back never replaces the previous valid snapshot", async () => {
    const session = { userId: "owner", vaultKey: key, vaultOwnerToken: "owner-token" };
    const previous = await captureReceiptSnapshot([receipt(1)], "account", coverage);
    await writeReceiptSnapshot(session, previous, { generation: 0, revision: 0 });
    const replacement = await captureReceiptSnapshot([receipt(2, { amount: 99, amount_decimal: "99.00" })], "account", coverage);
    const fault = vi.spyOn(crypto.subtle, "decrypt").mockRejectedValueOnce(new DOMException("synthetic", "OperationError"));
    const failure = await writeReceiptSnapshot(session, replacement, { generation: 0, revision: 1 }).catch(error => error);
    fault.mockRestore();
    const recovered = await loadReceiptSnapshot(session, "account");
    expect(recovered).toMatchObject({ revision: 1, value: previous });
    expect(failure).toMatchObject({ code: "readback_failed", stage: "readback" });
  });
  it("fences Reset while the candidate is being decrypted, without recreating old receipts", async () => {
    const session = { userId: "owner", vaultKey: key, vaultOwnerToken: "owner-token" };
    const snapshot = await captureReceiptSnapshot([receipt(1)], "account", coverage);
    await writeReceiptSnapshot(session, snapshot, { generation: 0, revision: 0 });
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
      const value = await originalDecrypt(...args);
      await Durable.purgeUser("owner");
      return value;
    });
    await expect(writeReceiptSnapshot(session, snapshot, { generation: 0, revision: 1 })).rejects.toMatchObject({ code: "stale_version" });
    expect(await loadReceiptSnapshot(session, "account")).toBeNull();
    expect(await Durable.list("owner", RECEIPT_SNAPSHOT_PREFIX)).toEqual([]);
  });
  it("retains the shortest sealed locator and rejects truncated locator payloads", async () => {
    const locator = "grs1_" + "a".repeat(39);
    const snapshot = await captureReceiptSnapshot([receipt(1, { durable_source_ref: locator })], "account", coverage);
    expect(validateReceiptSnapshot(snapshot).rows[0].events[0].locator).toBe(locator);
    const truncated = structuredClone(snapshot);
    truncated.rows[0].events[0].locator = locator.slice(0, -1);
    expect(() => validateReceiptSnapshot(truncated)).toThrow("Invalid receipt event.");
  });
  it("roundtrips every reviewed merchant using only stable brand keys without URLs", async () => {
    const brands = [
      ["Myntra", "myntra.com", "myntra"], ["Amazon", "amazon.in", "amazon"],
      ["Apple", "apple.com", "apple"], ["PayPal", "paypal.com", "paypal"],
      ["Plaid", "plaid.com", "plaid"], ["Supabase", "supabase.com", "supabase"],
      ["Kyari", "kyari.co", "kyari"], ["Anthropic", "anthropic.com", "anthropic"],
      ["Google Play", "google.com", "google-play"], ["IndiGo", "goindigo.in", "indigo"],
      ["Internshala Trainings", "internshala.com", "internshala-trainings"], ["Udemy", "email.udemy.com", "udemy"],
    ] as const;
    const items = brands.map(([merchant_name, merchant_domain], index) => receipt(index + 1, { merchant_name, merchant_domain }));
    const snapshot = await captureReceiptSnapshot(items, "account", coverage);
    expect(snapshot.rows.map(row => row.brand)).toEqual(brands.map(([, , key]) => key));
    const restored = receiptSnapshotRows(snapshot);
    expect(restored.map(row => row.brandKey)).toEqual(brands.map(([, , key]) => key));
    expect(restored.map(row => row.logoDomain)).toEqual(buildRecentReceiptRows(items, "account").map(row => row.logoDomain));
    const serialized = JSON.stringify(snapshot);
    for (const raw of ["https:", "homepageUrl", "logoDomain", "logoUrl", "plaid.com", "supabase.com", "kyari.co", "anthropic.com", "play.google.com", "goindigo.in"]) expect(serialized).not.toContain(raw);
    expect(() => validateReceiptSnapshot({ ...snapshot, rows: [{ ...snapshot.rows[0], brand: "unreviewed" }] })).toThrow();
    expect(() => validateReceiptSnapshot({ ...snapshot, rows: [{ ...snapshot.rows[0], homepageUrl: "https://plaid.com" }] })).toThrow();
  });
  it("reconciles legacy platform keys to the reviewed seller while keeping null and unknown brands closed", async () => {
    const snapshot = await captureReceiptSnapshot([
      receipt(1, { merchant_name: "Kyari.co", merchant_domain: "kyari.co" }),
      receipt(2, { merchant_name: "Plaid", merchant_domain: "plaid.com" }),
      receipt(3, { merchant_name: "Local Shop", merchant_domain: "amazon.com" }),
    ], "account", coverage);
    snapshot.rows[0].brand = "amazon"; // Existing sender-only branding selected the carrier.
    snapshot.rows[1].brand = null; // No retained domain evidence can distinguish an old gap from a rejection.
    snapshot.rows[2].brand = "amazon";
    const before = JSON.stringify(snapshot);
    const restored = receiptSnapshotRows(snapshot);
    expect(restored.map(row => [row.merchantName, row.brandKey, row.logoDomain])).toEqual([
      ["Kyari.co", "kyari", "kyari.co"], ["Plaid", null, null], ["Local Shop", null, null],
    ]);
    expect(restored.map(row => row.id)).toEqual(snapshot.rows.map(row => row.display_id));
    expect(restored.map(row => row.primaryReceiptKey)).toEqual(snapshot.rows.map(row => row.primary_event_ref));
    expect(JSON.stringify(snapshot)).toBe(before);
  });
  it("roundtrips grouped UI projections without any raw email fields or provider identities", async () => {
    const items = [receipt(1), receipt(2, { identifiers: [{ kind: "order", value: "ORDER-1" }], event_type: "fulfillment", status: "delivered", document_kind: "fulfillment" }), receipt(3)];
    const snapshot = await captureReceiptSnapshot(items, "raw@example.com", coverage);
    const original = buildRecentReceiptRows(items, "raw@example.com");
    const version = await Durable.version("owner", "mail:test");
    await Durable.write({ userId: "owner", resourceKey: "mail:test", vaultKey: key, value: snapshot, expected: version, isCurrent: () => true });
    // A fresh read uses only IndexedDB and the owner's newly supplied key.
    const stored = await Durable.read<typeof snapshot>("owner", "mail:test", key);
    const restored = receiptSnapshotRows(stored!.value);
    expect(restored.map(r => [r.merchantName, r.amount, r.currency, r.status, r.category, r.secondaryText, r.sourceReceiptKeys.length])).toEqual(original.map(r => [r.merchantName, r.amount, r.currency, r.status, r.category, r.secondaryText, r.sourceReceiptKeys.length]));
    const json = JSON.stringify(stored);
    for (const raw of ["RAW_", "raw@example.com", "gmail_live_", "source_evidence", "short_detail", "subject", "gmail_message_id"]) expect(json).not.toContain(raw);
    expect(() => validateReceiptSnapshot({ ...snapshot, body: "negative control" })).toThrow();
    expect(() => validateReceiptSnapshot({ ...snapshot, rows: [{ ...snapshot.rows[0], subject: "negative control" }] })).toThrow();
    await expect(Durable.read("other", "mail:test", key)).resolves.toBeNull();
    await expect(Durable.read("owner", "mail:test", "34".repeat(32))).rejects.toThrow();
  });
  it("atomically rejects concurrent/stale writes and Reset removes ciphertext and fences old work", async () => {
    const v = await Durable.version("owner", "mail:test");
    await Durable.write({ userId: "owner", resourceKey: "mail:test", vaultKey: key, value: { safe: 1 }, expected: v, isCurrent: () => true });
    await expect(Durable.write({ userId: "owner", resourceKey: "mail:test", vaultKey: key, value: {}, expected: v, isCurrent: () => true })).rejects.toThrow(/changed/);
    const preReset = await Durable.version("owner", "mail:test");
    await Durable.purgeUser("owner");
    expect(await Durable.read("owner", "mail:test", key)).toBeNull();
    await expect(Durable.write({ userId: "owner", resourceKey: "mail:test", vaultKey: key, value: {}, expected: preReset, isCurrent: () => true })).rejects.toThrow(/reset/);
  });
  it("authenticates encrypted snapshot revision metadata as AAD", async () => {
    await Durable.write({ userId: "owner", resourceKey: "mail:test", vaultKey: key, value: { safe: 1 }, expected: { generation: 0, revision: 0 }, isCurrent: () => true });
    const db = (await openSecureResourceDb())!;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(DURABLE_RESOURCE_STORE, "readwrite"), store = tx.objectStore(DURABLE_RESOURCE_STORE);
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      const request = store.get(JSON.stringify(["owner", "mail:test"]));
      request.onsuccess = () => store.put({ ...request.result, revision: 2 });
    }); db.close();
    await expect(Durable.read("owner", "mail:test", key)).rejects.toThrow();
  });
  it("checks owner authority again after final asynchronous snapshot reads", async () => {
    const snapshot = await captureReceiptSnapshot([receipt(1)], "account", coverage);
    const session = { userId: "owner", vaultKey: key, vaultOwnerToken: "owner-token" };
    await writeReceiptSnapshot(session, snapshot, { generation: 0, revision: 0 });
    const original = Durable.version.bind(Durable); let calls = 0;
    vi.spyOn(Durable, "version").mockImplementation(async (...args) => { const version = await original(...args); if (++calls === 2) publishValidatedAuthSessionOwner("other"); return version; });
    await expect(runReceiptFunction(session, "receipt_spending", request, "account")).rejects.toThrow(/authority changed/);
    vi.restoreAllMocks(); publishValidatedAuthSessionOwner("owner");
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => { const value = await originalDecrypt(...args); publishValidatedAuthSessionOwner("other"); return value; });
    await expect(writeReceiptSnapshot(session, snapshot, { generation: 0, revision: 1 })).rejects.toThrow(/authority changed/);
  });
  it("uses canonical dedupe and decimal totals with distinct currencies and honest refunds", async () => {
    const snapshot = await captureReceiptSnapshot([receipt(1), receipt(2, { amount: 0.2, amount_decimal: "0.20" }),
      receipt(3, { identifiers: [{ kind: "order", value: "ORDER-1" }] }),
      receipt(4, { amount: 10, amount_decimal: "10.00", currency: "INR" }),
      receipt(5, { status: "refunded", event_type: "refund", amount: 100, amount_decimal: "100.00" }),
      receipt(6, { status: "cancelled", event_type: "cancellation" }), receipt(7, { status: "trial" }),
      receipt(8, { status: "payment_failed" }), receipt(9, { status: "delivered", event_type: "fulfillment" }), receipt(10, { currency: "$" }),
    ], "account", coverage);
    const result = analyzeReceipts("receipt_spending", request, snapshot, 1);
    expect(result.canonical_transaction_count).toBe(9);
    expect(result.included_count).toBe(3);
    expect(result.results).toEqual([
      expect.objectContaining({ currency: "INR", paid_amount: "10.00", paid_transaction_count: 1, net_amount: null }),
      expect.objectContaining({ currency: "USD", paid_amount: "0.30", paid_transaction_count: 2, net_amount: null }),
    ]);
    expect(result.refund_handling).toMatchObject({ record_count: 1, amount: null, net: null });
    expect(result.currency_totals).toEqual([
      { currency: "INR", paid_amount: "10.00", paid_transaction_count: 1, refund_amount: null, net_amount: null },
      { currency: "USD", paid_amount: "0.30", paid_transaction_count: 2, refund_amount: null, net_amount: null },
    ]);
    const product = analyzeReceipts("receipt_spending", { ...request, group_by: "product" }, snapshot, 1);
    expect(product).toMatchObject({ status: "unsupported", unsupported: "product_data_unavailable", results: [] });
    expect(analyzeReceipts("most_frequently_purchased_products", { from_date: request.from_date, to_date: request.to_date, timezone: request.timezone }, snapshot, 1)).toMatchObject({ unsupported: "product_data_unavailable" });
  });
  it("returns exact currency totals over all included groups when the ranking is bounded", async () => {
    const snapshot = await captureReceiptSnapshot([receipt(1), receipt(2, { merchant_name: "Apple", merchant_domain: "apple.com", sender_domain: "apple.com", amount: 0.2, amount_decimal: "0.20" })], "account", coverage);
    const result = analyzeReceipts("receipt_spending", { ...request, limit: 1 }, snapshot, 1);
    expect(result).toMatchObject({ truncated: true, included_count: 2, currency_totals: [{ currency: "USD", paid_amount: "0.30", paid_transaction_count: 2, net_amount: "0.30" }] });
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({ label: "Apple", paid_amount: "0.20" });
  });
  it("keeps a calendar transaction date in the owner's timezone and rejects malformed decimal evidence", async () => {
    const snapshot = await captureReceiptSnapshot([receipt(1, { transaction_date: "2026-10-01" })], "account", coverage);
    expect(analyzeReceipts("list_recent_receipts", { from_date: "2026-10-01", to_date: "2026-10-02", timezone: "America/Los_Angeles" }, snapshot, 1).matched_count).toBe(1);
    expect(() => validateReceiptSnapshot({ ...snapshot, rows: [{ ...snapshot.rows[0], amount: 1 }] })).toThrow();
    expect(() => validateReceiptSnapshot({ ...snapshot, rows: [{ ...snapshot.rows[0], confidence: Number.NaN }] })).toThrow();
  });
  it("dates printed receipts by their ISO email day in the owner's zone and counts unreadable dates as undated", async () => {
    // Emailed 01:30 on October 10 in Kolkata. Printed text is never parsed, so a year-less or unparseable date can't throw.
    const snapshot = await captureReceiptSnapshot([receipt(1, { transaction_date: "October 9, 2026", gmail_internal_date: "2026-10-09T20:00:00Z" }),
      receipt(2, { transaction_date: "9 Oct 2026 10:23 IST" }), receipt(3, { transaction_date: "Oct 9" })], "account", coverage);
    const result = analyzeReceipts("list_recent_receipts", { from_date: "2026-10-01", to_date: "2026-11-01", timezone: "Asia/Kolkata" }, snapshot, 1);
    expect(result).toMatchObject({ matched_count: 1, coverage: { undated_count: 2 }, results: [{ transaction_date: "2026-10-10" }] });
    // Negative control: the hub admits only ISO dates, and every stored printed value (once emitted verbatim) fails it.
    const hubDate = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/;
    expect(snapshot.rows.filter(row => hubDate.test(row.transaction_date ?? ""))).toEqual([]);
  });
  it("states coverage gaps and staleness, and lists only the attention state One asked for", async () => {
    const snapshot = await captureReceiptSnapshot([receipt(1, { status: "overdue", attention_state: "needs_attention", attention_reason: "overdue" }),
      receipt(2, { status: "renewal_due", attention_state: "coming_up", attention_reason: "renewal_due" }), receipt(3)],
    "account", { ...coverage, partial: true, window_from: "2026-09-15T00:00:00+00:00" }, new Date("2026-10-10T00:00:00Z"));
    const list = (extra: object) => analyzeReceipts("list_recent_receipts", { from_date: "2026-09-01", to_date: "2026-11-01", timezone: "UTC", ...extra }, snapshot, 1, Date.parse("2026-10-20T00:00:00Z"));
    expect(list({ attention: "needs_attention" }).results).toEqual([expect.objectContaining({ status: "overdue" })]);
    expect(list({ attention: "coming_up" }).results).toEqual([expect.objectContaining({ status: "renewal_due" })]);
    expect(list({}).limitations.slice(4)).toEqual(["Receipts only go back to 2026-09-15; earlier purchases are not included.",
      "Receipt sync is incomplete, so some receipts may be missing.", "Receipts were last updated on 2026-10-10."]);
    expect(list({ from_date: "2026-09-15" }).limitations).toHaveLength(6);
    for (const extra of [{ attention: "overdue" }, { attention: null }]) expect(() => list(extra)).toThrow();
    expect(() => analyzeReceipts("receipt_spending", { ...request, attention: "coming_up" }, snapshot, 1)).toThrow();
  });
});

const session = { userId: "owner", vaultKey: key, vaultOwnerToken: "owner-token" };
const checkpoint = (letter: string) => "grc1_" + letter.repeat(64);
const legacyItem = (item: ReceiptListItem): ReceiptListItem => ({ ...item, owner_settlement: null, amount_provenance: null });
const stableReceipt = (id: number, extra: Partial<ReceiptListItem> = {}) => receipt(id, { event_id: id.toString(16).repeat(64), ...extra });
function scanPage(items: ReceiptListItem[], extra: Partial<GmailLiveReceiptScanResponse> = {}): GmailLiveReceiptScanResponse {
  return { items: items as GmailLiveReceiptScanResponse["items"], page: 1, per_page: 6, returned_count: items.length,
    sync_mode: "bootstrap", checkpoint: checkpoint("a"), has_more: false,
    coverage: { source: "gmail_live", listed_count: items.length, candidate_count: items.length, matched_count: items.length,
      pages_scanned: 1, max_messages: 6, max_pages: 50, reached_limit: false, query_scope: "receipt_signals_all_mail_except_spam_trash",
      rejection_counts: { missing_receipt_signal: 0, extractor_not_receipt: 0 },
      evidence_counts: { gmail_category: 0, subject_signal: 0, body_signal: 0, verified_merchant: 0, order_candidate: 0, total_candidate: 0 } }, ...extra };
}
describe("Mail saved-first return and incremental continuity", () => {
  it("restores the 22nd without a provider read, catches up on the 24th and preserves archived source deletion", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-22T12:00:00Z"));
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([stableReceipt(1), stableReceipt(2)]));
    await Resource.refresh(session, "account", async () => "synthetic");
    Resource.clear("owner");
    await Resource.hydrate(session, "account");
    expect(scan).toHaveBeenCalledTimes(1);
    expect(Resource.peek("owner", "account").snapshot?.rows).toHaveLength(2);
    vi.setSystemTime(new Date("2026-10-24T12:00:00Z"));
    expect(Resource.isStale("owner", "account")).toBe(true);
    scan.mockResolvedValueOnce(scanPage([stableReceipt(2, { status: "delivered" }), stableReceipt(3)],
      { sync_mode: "delta", checkpoint: checkpoint("b"), unavailable_events: ["1".repeat(64)] }));
    const result = await Resource.refresh(session, "account", async () => "synthetic");
    expect(scan.mock.calls[1]?.[0].checkpoint).toBe(checkpoint("a"));
    expect(result.snapshot.rows).toHaveLength(3);
    expect(result.snapshot.sync?.checkpoint).toBe(checkpoint("b"));
    expect(receiptSnapshotRows(result.snapshot).find(row => row.sourceReceiptKeys.includes("1".repeat(64)))?.sourceUnavailable).toBe(true);
    scan.mockResolvedValueOnce(scanPage([stableReceipt(2), stableReceipt(3)], { sync_mode: "delta", checkpoint: checkpoint("c") }));
    await Resource.refresh(session, "account", async () => "synthetic");
    expect(Resource.peek("owner", "account").snapshot?.rows).toHaveLength(3);
    Resource.clear("owner");
    expect((await Resource.hydrate(session, "account"))?.rows).toHaveLength(3);
  });
  it("shares consumers and coalesces a force burst into one trailing request", async () => {
    let finish!: (value: GmailLiveReceiptScanResponse) => void;
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(scanPage([], { sync_mode: "delta", checkpoint: checkpoint("b") }));
    const first = Resource.refresh(session, "account", async () => "synthetic");
    const joined = Array.from({ length: 10 }, () => Resource.refresh(session, "account", async () => "synthetic", { force: true }));
    expect(joined.every(promise => promise === first)).toBe(true);
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    finish(scanPage([stableReceipt(1)]));
    await Promise.all([first, ...joined]);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(Resource.peek("owner", "account").refreshing).toBe(false);
  });
  it("preserves rows and checkpoint on truncated passes and rejected device commits", async () => {
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([stableReceipt(1), stableReceipt(2)]));
    await Resource.refresh(session, "account", async () => "synthetic");
    const limited = scanPage([stableReceipt(3)], { checkpoint: null }); limited.coverage.reached_limit = true;
    scan.mockResolvedValueOnce(limited);
    const partial = await Resource.refresh(session, "account", async () => "synthetic");
    expect(partial.snapshot.rows).toHaveLength(3);
    expect(partial.snapshot.sync?.checkpoint).toBe(checkpoint("a"));
    scan.mockResolvedValueOnce(scanPage([stableReceipt(4)], { sync_mode: "delta", checkpoint: checkpoint("d") }));
    vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(new Error("synthetic quota"));
    await expect(Resource.refresh(session, "account", async () => "synthetic")).rejects.toThrow();
    expect((await loadReceiptSnapshot(session, "account"))?.value).toEqual(partial.snapshot);
  });
  it("times out a hung token or scan and fences its late completion", async () => {
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([stableReceipt(1)]));
    const initial = await Resource.refresh(session, "account", async () => "synthetic");
    let release!: (token: string) => void;
    const token = new Promise<string>(resolve => { release = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = Resource.refresh(session, "account", () => token);
    const assertion = expect(pending).rejects.toThrow("paused");
    await vi.advanceTimersByTimeAsync(120_001);
    await assertion;
    expect(Resource.peek("owner", "account").refreshing).toBe(false);
    release("late-synthetic"); await Promise.resolve(); vi.useRealTimers();
    expect((await loadReceiptSnapshot(session, "account"))?.value).toEqual(initial.snapshot);
    clearCachedGmailReceipts("owner");
    expect(Resource.peek("owner", "account").snapshot).toBeNull();
    expect((await loadReceiptSnapshot(session, "account"))?.value).toEqual(initial.snapshot);
  });
  it("retains a verified empty snapshot and rejects private fields in continuity", async () => {
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([]));
    const result = await Resource.refresh(session, "account", async () => "synthetic");
    Resource.clear("owner");
    expect((await Resource.hydrate(session, "account"))?.rows).toEqual([]);
    expect(Resource.peek("owner", "account").hydrated).toBe(true);
    expect(() => validateReceiptSnapshot({ ...result.snapshot, sync: { ...result.snapshot.sync, raw_email: "private" } })).toThrow();
  });
});


describe("incremental event grouping and durable continuation", () => {
  it("groups a new delivery with its saved purchase and retains combined facts on a primary-only update", async () => {
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([stableReceipt(1)]));
    const initial = await Resource.refresh(session, "account", async () => "synthetic");
    scan.mockResolvedValueOnce(scanPage([stableReceipt(2, { identifiers: [{ kind: "order", value: "ORDER-1" }], document_kind: "fulfillment",
      event_type: "fulfillment", status: "delivered", transaction_date: "2026-10-02T12:00:00Z" })], { sync_mode: "delta", checkpoint: checkpoint("b") }));
    const updated = await Resource.refresh(session, "account", async () => "synthetic");
    expect(updated.snapshot.rows).toHaveLength(1);
    expect(updated.snapshot.rows[0]).toMatchObject({ display_id: initial.snapshot.rows[0]!.display_id, status: "delivered" });
    expect(updated.snapshot.rows[0]?.events).toHaveLength(2);
    scan.mockResolvedValueOnce(scanPage([stableReceipt(1)], { sync_mode: "delta", checkpoint: checkpoint("c") }));
    expect((await Resource.refresh(session, "account", async () => "synthetic")).snapshot.rows[0]?.status).toBe("delivered");
  });
  it("does not overwrite a newer receipt snapshot when an older reader rejects its evidence fields", async () => {
    const snapshot = await mergeReceiptSnapshot(null, [stableReceipt(1)], "account", scanPage([]), [], true);
    const resourceKey = RECEIPT_SNAPSHOT_PREFIX + snapshot.account_binding;
    const newer = { ...snapshot, sync: { ...snapshot.sync!, settlement_version: 2 } };
    const expected = await receiptStoreVersion("owner", "account");
    await Durable.write({ ...session, resourceKey, value: newer, expected, isCurrent: () => true });
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts");
    await expect(Resource.refresh(session, "account", async () => "synthetic")).rejects.toBeInstanceOf(DurableResourceError);
    expect(scan).not.toHaveBeenCalled();
    await expect(writeReceiptSnapshot(session, snapshot, expected)).rejects.toBeInstanceOf(DurableResourceError);
    expect((await Durable.read("owner", resourceKey, key))?.value).toEqual(newer);
  });

  it("rechecks old payments once and resumes the new bootstrap across a reload", async () => {
    const old = await mergeReceiptSnapshot(null, [legacyItem(stableReceipt(1)), legacyItem(stableReceipt(2))],
      "account", scanPage([]), [], true);
    delete old.sync!.settlement_version;
    old.sync!.pending = { cursor: "old-delta", page: 4, started_at: Date.now(), prior_partial: false };
    await writeReceiptSnapshot(session, old, { generation: 0, revision: 0 });
    expect(receiptSnapshotRows(old).every(row => !row.paymentConfirmed)).toBe(true);
    const first = scanPage([stableReceipt(1)], { has_more: true, next_cursor: "bootstrap-next", checkpoint: null });
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("second page unavailable"));
    await expect(Resource.refresh(session, "account", async () => "synthetic")).rejects.toThrow();
    expect(scan.mock.calls[0]![0]).toMatchObject({ page: 1, checkpoint: null, cursor: null });
    const partial = (await loadReceiptSnapshot(session, "account"))!.value;
    expect(partial.sync).toMatchObject({ settlement_version: 1, checkpoint: null, pending: { cursor: "bootstrap-next" } });
    expect(receiptSnapshotRows(partial).filter(row => row.paymentConfirmed)).toHaveLength(1);
    Resource.clear("owner");
    scan.mockResolvedValueOnce(scanPage([], { page: 2, checkpoint: checkpoint("b") }));
    const { snapshot } = await Resource.refresh(session, "account", async () => "synthetic");
    expect(scan.mock.calls.at(-1)?.[0]).toMatchObject({ page: 2, cursor: "bootstrap-next" });
    expect(snapshot.rows).toHaveLength(2);
    expect(receiptSnapshotRows(snapshot).filter(row => row.paymentConfirmed)).toHaveLength(1);
    expect(snapshot.sync).toMatchObject({ checkpoint: checkpoint("b"), pending: null });
    Resource.clear("owner");
    scan.mockResolvedValueOnce(scanPage([], { sync_mode: "delta", checkpoint: checkpoint("c") }));
    await Resource.refresh(session, "account", async () => "synthetic");
    expect(scan.mock.calls.at(-1)?.[0]).toMatchObject({ page: 1, checkpoint: checkpoint("b") });
  });

  it("restores a verified partial page and resumes its cursor after a failed second page", async () => {
    const first = scanPage([stableReceipt(1)], { has_more: true, next_cursor: "synthetic-signed-cursor", checkpoint: null });
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("synthetic dependency"));
    await expect(Resource.refresh(session, "account", async () => "synthetic")).rejects.toThrow();
    const partial = await loadReceiptSnapshot(session, "account");
    expect(partial?.value.rows).toHaveLength(1);
    expect(partial?.value.sync).toMatchObject({ checkpoint: null, pending: { page: 1, cursor: "synthetic-signed-cursor" } });
    Resource.clear("owner");
    const second = scanPage([stableReceipt(2)], { page: 2, checkpoint: checkpoint("b") });
    scan.mockResolvedValueOnce(second);
    const result = await Resource.refresh(session, "account", async () => "synthetic");
    expect(scan.mock.calls.at(-1)?.[0]).toMatchObject({ page: 2, cursor: "synthetic-signed-cursor", accountKey: "account" });
    expect(result.snapshot.rows).toHaveLength(2);
    expect(result.snapshot.sync).toMatchObject({ checkpoint: checkpoint("b"), pending: null });
    expect(result.snapshot.coverage.partial).toBe(false);
  });
});


describe("receipt continuity failure boundaries", () => {
  it("isolates an upgraded ledger from a successful legacy-tab write and fences both formats on Reset", async () => {
    const legacy = await captureReceiptSnapshot([stableReceipt(1)], "account", coverage);
    const legacyKey = LEGACY_RECEIPT_SNAPSHOT_PREFIX + legacy.account_binding;
    const oldWrite = (value: typeof legacy, expected: { generation: number; revision: number }) => Durable.write({ ...session,
      resourceKey: legacyKey, value, expected, isCurrent: () => true });
    await oldWrite(legacy, { generation: 0, revision: 0 });
    await oldWrite(legacy, { generation: 0, revision: 1 });
    expect((await runReceiptFunction(session, "receipt_spending", request, "account")).snapshot_revision).toBe(2);
    expect(await loadReceiptSnapshot(session, "account")).toMatchObject({ value: legacy, revision: 0 });
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([stableReceipt(1), stableReceipt(2)]));
    const upgraded = await Resource.refresh(session, "account", async () => "synthetic");
    expect(upgraded.snapshot.rows).toHaveLength(2);
    expect((await Durable.read<typeof legacy>("owner", legacyKey, key))?.value).toEqual(legacy);
    // The old bundle accepts V1 only, and its bootstrap can successfully save
    // after a newer bundle has accumulated additional receipts.
    const oldRevision = await Durable.version("owner", legacyKey);
    await oldWrite({ ...legacy, freshness: "2026-10-25T12:00:00Z" }, oldRevision);
    Resource.clear("owner");
    expect(await Resource.hydrate(session, "account")).toEqual(upgraded.snapshot);
    expect((await loadReceiptSnapshot(session, null))?.value).toEqual(upgraded.snapshot);
    expect(scan).toHaveBeenCalledOnce();
    const nextLegacy = await Durable.version("owner", legacyKey);
    await Durable.purgeUser("owner");
    expect(await Durable.list("owner", "mail_receipts.")).toEqual([]);
    await expect(oldWrite(legacy, nextLegacy)).rejects.toMatchObject({ code: "stale_version" });
    await expect(writeReceiptSnapshot(session, upgraded.snapshot, upgraded)).rejects.toMatchObject({ code: "stale_version" });
    expect(await loadReceiptSnapshot(session, "account")).toBeNull();
  });
  it("rejects a legacy migration raced by a newer ledger commit", async () => {
    const legacy = await captureReceiptSnapshot([stableReceipt(1)], "account", coverage);
    const legacyKey = LEGACY_RECEIPT_SNAPSHOT_PREFIX + legacy.account_binding;
    await Durable.write({ ...session, resourceKey: legacyKey, value: legacy, expected: { generation: 0, revision: 0 }, isCurrent: () => true });
    const upgraded = await mergeReceiptSnapshot(legacy, [stableReceipt(2)], "account", scanPage([]), [], true);
    const read = Durable.read.bind(Durable);
    let raced = false;
    vi.spyOn(Durable, "read").mockImplementation(async (...args) => {
      if (args[1].startsWith(LEGACY_RECEIPT_SNAPSHOT_PREFIX) && !raced) {
        raced = true;
        await writeReceiptSnapshot(session, upgraded, { generation: 0, revision: 0 });
      }
      return read(...args);
    });
    const stale = await loadReceiptSnapshot(session, "account");
    expect(stale).toMatchObject({ value: legacy, revision: 0 });
    await expect(writeReceiptSnapshot(session, legacy, stale!)).rejects.toMatchObject({ code: "stale_version" });
    expect((await loadReceiptSnapshot(session, "account"))?.value).toEqual(upgraded);
  });

  it("cannot overwrite a ledger committed while both fallback reads were absent", async () => {
    await Resource.hydrate(session, "account");
    const upgraded = await mergeReceiptSnapshot(null, [stableReceipt(2)], "account", scanPage([]), [], true);
    const read = Durable.read.bind(Durable); let raced = false;
    vi.spyOn(Durable, "read").mockImplementation(async (...args) => {
      if (args[1].startsWith(LEGACY_RECEIPT_SNAPSHOT_PREFIX) && !raced) {
        raced = true; await writeReceiptSnapshot(session, upgraded, { generation: 0, revision: 0 });
      }
      return read(...args);
    });
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([stableReceipt(1)]));
    await expect(Resource.refresh(session, "account", async () => "synthetic")).rejects.toMatchObject({ code: "stale_version" });
    expect((await loadReceiptSnapshot(session, "account"))?.value).toEqual(upgraded);
  });
  it("aborts a promotion transaction when its operation is cancelled", async () => {
    const initial = await captureReceiptSnapshot([receipt(1)], "account", coverage);
    await writeReceiptSnapshot(session, initial, { generation: 0, revision: 0 });
    const next = await captureReceiptSnapshot([receipt(2)], "account", coverage);
    const controller = new AbortController();
    const originalPut = FakeObjectStore.prototype.put;
    const fault = vi.spyOn(FakeObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = originalPut.apply(this, args);
      if (this.name === DURABLE_RESOURCE_STORE && !String((args[0] as { key: string }).key).includes('"pending"')) controller.abort();
      return request;
    });
    await expect(writeReceiptSnapshot({ ...session, signal: controller.signal }, next, { generation: 0, revision: 1 })).rejects.toThrow();
    fault.mockRestore();
    expect(await loadReceiptSnapshot(session, "account")).toMatchObject({ revision: 1, value: initial });
  });
  it("starts renewed authority without joining an obsolete pending scan", async () => {
    let finish!: (value: GmailLiveReceiptScanResponse) => void;
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(scanPage([stableReceipt(2)]));
    const old = Resource.refresh(session, "account", async () => "old-token");
    const rejected = expect(old).rejects.toThrow();
    await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
    advanceVaultSessionEpoch();
    const next = await Resource.refresh(session, "account", async () => "new-token");
    finish(scanPage([stableReceipt(1)])); await rejected;
    expect(scan.mock.calls[1]?.[0].idToken).toBe("new-token");
    expect(Resource.peek("owner", "account").snapshot).toEqual(next.snapshot);
    expect(next.snapshot.rows).toHaveLength(1);
  });
  it("resumes after a bounded fifty-page batch without advancing the completed checkpoint", async () => {
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementation(async ({ page = 1 }) => {
      const result = scanPage([], { page, has_more: true, next_cursor: `synthetic-page-${page % 50 + 1}`, checkpoint: null });
      result.coverage.reached_limit = page === 50; return result;
    });
    const partial = await Resource.refresh(session, "account", async () => "synthetic");
    expect(scan).toHaveBeenCalledTimes(50);
    expect(partial.complete).toBe(false);
    expect(partial.snapshot.sync).toMatchObject({ checkpoint: null, pending: { page: 50, cursor: "synthetic-page-1" } });
    Resource.clear("owner"); scan.mockResolvedValueOnce(scanPage([stableReceipt(2)], { checkpoint: checkpoint("b") }));
    const complete = await Resource.refresh(session, "account", async () => "synthetic");
    expect(scan.mock.calls.at(-1)?.[0]).toMatchObject({ page: 1, cursor: "synthetic-page-1" });
    expect(complete.complete).toBe(true); expect(complete.snapshot.sync?.pending).toBeNull();
  });
  it("counts partially converted legacy groups once and rejects conflicting ledger identities", async () => {
    const a = receipt(1), b = receipt(2, { identifiers: a.identifiers, event_type: "fulfillment", status: "delivered", document_kind: "fulfillment" });
    const legacy = await captureReceiptSnapshot([a, b], "account", { ...coverage, source_count: 2 });
    const updated = await mergeReceiptSnapshot(legacy, [{ ...a, event_id: "a".repeat(64) }], "account", scanPage([]), [], true);
    expect(updated.coverage.source_count).toBe(2);
    expect(updated.sync?.archive_refs).toHaveLength(1);
    expect(() => validateReceiptSnapshot({ ...updated, sync: { ...updated.sync, records: [...updated.sync!.records, updated.sync!.records[0]] } })).toThrow();
    expect(() => validateReceiptSnapshot({ ...updated, sync: { ...updated.sync, archive_refs: ["f".repeat(64)] } })).toThrow();
    expect(() => validateReceiptSnapshot({ ...updated, sync: { ...updated.sync, records: [] } })).toThrow();
  });

  it("computes exact ISO-4217 BigInt sums for JPY/KWD/AED and preserves v2 rollback safety while writing v3", async () => {
    // Seed an existing v2 snapshot (Phase 1 format) directly under mail_receipts.v2:
    const v2Seed = await mergeReceiptSnapshot(null, [legacyItem(stableReceipt(1))], "account", scanPage([]), [], true);
    const legacyV2 = {
      ...v2Seed,
      schema: "mail_receipt_snapshot.v2" as const,
      rows: v2Seed.rows.map(({ line_items: _li, extraction_tier: _et, amount_provenance: _ap, icon_hint: _ih, ...rest }) => rest),
      sync: {
        ...v2Seed.sync!, settlement_version: undefined,
        records: v2Seed.sync!.records.map((rec) => {
          const { line_items: _li, extraction_tier: _et, amount_provenance: _ap, icon_hint: _ih, ...rest } = rec.row;
          return { ...rec, row: rest };
        }),
      },
    };
    const v2Key = RECEIPT_SNAPSHOT_V2_PREFIX + legacyV2.account_binding;
    await Durable.write({ ...session, resourceKey: v2Key, value: legacyV2, expected: { generation: 0, revision: 0 }, isCurrent: () => true });
    // Read compatibility: v2 loads seamlessly before any v3 commit exists.
    expect((await loadReceiptSnapshot(session, "account"))?.value.schema).toBe("mail_receipt_snapshot.v2");

    // Write v3 with 0-decimal JPY, 3-decimal KWD, 2-decimal AED, line_items, and Tier-0 provenance.
    const multiItems = [
      receipt(10, { merchant_name: "Tokyo Rail", amount: 12800, amount_decimal: "12800", currency: "JPY", transaction_date: "2026-10-02T10:00:00Z" }),
      receipt(11, { merchant_name: "Tokyo Rail", amount: 2200, amount_decimal: "2200", currency: "JPY", transaction_date: "2026-10-03T10:00:00Z" }),
      receipt(12, {
        merchant_name: "Kuwait Roasters",
        amount: 12.5,
        amount_decimal: "12.500",
        currency: "KWD",
        transaction_date: "2026-10-04T10:00:00Z",
        extraction_tier: "tier0_structured",
        amount_provenance: "structured_jsonld",
        line_items: [{ description: "Whole Bean Blend", quantity: 1, amount_decimal: "12.500" }],
      }),
      receipt(13, { merchant_name: "Kuwait Roasters", amount: 0.75, amount_decimal: "0.750", currency: "KWD", transaction_date: "2026-10-05T10:00:00Z" }),
      receipt(14, { merchant_name: "Emirates", amount: 1450, amount_decimal: "1450.00", currency: "AED", transaction_date: "2026-10-06T10:00:00Z" }),
    ];
    const v3Snapshot = await captureReceiptSnapshot(multiItems, "account", { ...coverage, source_count: 5 });
    expect(v3Snapshot.schema).toBe("mail_receipt_snapshot.v3");
    await writeReceiptSnapshot(session, v3Snapshot, { generation: 0, revision: 0 });

    // v3 is authoritative for reads while v2 stays untouched for instant rollback.
    const loaded = await loadReceiptSnapshot(session, "account");
    expect(loaded?.value.schema).toBe("mail_receipt_snapshot.v3");
    expect((await Durable.read("owner", v2Key, key))?.value).toEqual(legacyV2);
    const restored = receiptSnapshotRows(loaded!.value);
    const roasters = restored.find((r) => r.merchantName === "Kuwait Roasters" && r.amountDecimal === "12.500");
    expect(roasters?.extractionTier).toBe("tier0_structured");
    expect(roasters?.lineItems).toEqual([{ description: "Whole Bean Blend", quantity: 1, amount_decimal: "12.500" }]);

    // Exact BigInt sums across 0-, 2-, and 3-decimal ISO-4217 currencies.
    const spending = analyzeReceipts("receipt_spending", request, loaded!.value, loaded!.revision);
    expect(spending.currency_totals).toEqual([
      { currency: "AED", paid_amount: "1450.00", paid_transaction_count: 1, refund_amount: null, net_amount: "1450.00" },
      { currency: "JPY", paid_amount: "15000", paid_transaction_count: 2, refund_amount: null, net_amount: "15000" },
      { currency: "KWD", paid_amount: "13.250", paid_transaction_count: 2, refund_amount: null, net_amount: "13.250" },
    ]);

    // Negative controls: bogus currency "XYZ" and URL inside line_items fail validation.
    const badCurrency = structuredClone(v3Snapshot);
    badCurrency.rows[0]!.currency = "XYZ";
    expect(() => validateReceiptSnapshot(badCurrency)).toThrow();
    const badLineItem = structuredClone(v3Snapshot);
    badLineItem.rows[0]!.line_items = [{ description: "https://evil.test", quantity: 1, amount_decimal: null }];
    expect(() => validateReceiptSnapshot(badLineItem)).toThrow();
  });

  it("persists dynamic categories, icon_hint, and encrypted mail_receipt_prefs.v1 overrides into One Chat queries while keeping Phase-2 v3 readable", async () => {
    const dynamicItems = [
      receipt(20, {
        merchant_name: "Cursor",
        merchant_domain: "cursor.com",
        category: "AI Tools",
        icon_hint: "software",
        amount: 20,
        amount_decimal: "20.00",
        currency: "USD",
        transaction_date: "2026-10-05T10:00:00Z",
      }),
      receipt(21, {
        merchant_name: "Apollo Clinic",
        merchant_domain: "apolloclinic.in",
        category: "Healthcare",
        icon_hint: "health",
        amount: 1200,
        amount_decimal: "1200.00",
        currency: "INR",
        transaction_date: "2026-10-06T10:00:00Z",
      }),
    ];
    const snap = await captureReceiptSnapshot(dynamicItems, "account", { ...coverage, source_count: 2 });
    expect(snap.rows.map((r) => r.icon_hint)).toEqual(expect.arrayContaining(["software", "health"]));

    // Phase-2 v3 snapshots without icon_hint remain valid and readable.
    const phase2V3 = {
      ...snap,
      rows: snap.rows.map(({ icon_hint: _ih, ...rest }) => rest),
    };
    expect(() => validateReceiptSnapshot(phase2V3)).not.toThrow();

    // Negative controls: bogus icon_hint and URL in category fail validation.
    const badIcon = structuredClone(snap);
    (badIcon.rows[0] as Record<string, unknown>).icon_hint = "not_an_icon";
    expect(() => validateReceiptSnapshot(badIcon)).toThrow();
    const badCategory = structuredClone(snap);
    badCategory.rows[0]!.category = "https://evil.test";
    expect(() => validateReceiptSnapshot(badCategory)).toThrow();

    await writeReceiptSnapshot(session, snap, { generation: 0, revision: 0 });
    const updatedPrefs = upsertReceiptCategoryOverride(null, {
      scope: "merchant",
      merchantName: "Cursor",
      category: "Dev Infrastructure",
      iconHint: "cloud",
    });
    await saveReceiptPreferences(session, "account", updatedPrefs);
    const loadedPrefs = await loadReceiptPreferences(session, "account");
    expect(loadedPrefs?.merchant_overrides.cursor).toMatchObject({
      category: "Dev Infrastructure",
      icon_hint: "cloud",
    });

    // One Chat receipt_spending grouped by category reflects the owner's encrypted override immediately.
    const chatAnalysis = await runReceiptFunction(
      session,
      "receipt_spending",
      { ...request, group_by: "category" },
      "account",
    );
    expect(chatAnalysis.status).toBe("ok");
    const labels = (chatAnalysis.results as Array<{ label: string }>).map((r) => r.label);
    expect(labels).toContain("Dev Infrastructure");
    expect(labels).not.toContain("AI Tools");

    // Transient scan hints derive bounded owner vocabulary + overrides without raw email PII.
    const hints = buildOwnerScanHints(snap, loadedPrefs);
    expect(hints.owner_category_vocabulary).toContain("Dev Infrastructure");
    expect(hints.owner_category_vocabulary).toContain("Healthcare");
    expect(hints.owner_merchant_overrides).toEqual([
      { merchant: "Cursor", category: "Dev Infrastructure", icon_hint: "cloud" },
    ]);

    // Cross-device encrypted sync routes receipt_prefs through PrivateMailStateService with conflict merge + local read-through cache.
    const mailbox = { accountId: "a".repeat(32), credentialId: "cred-1", email: "owner@example.com" };
    let remoteRev = 0;
    let remoteValue: unknown = null;
    const readSpy = vi.spyOn(PrivateMailStateService, "read").mockImplementation(async (_s, _m, kind) => {
      expect(kind).toBe("receipt_prefs");
      return remoteValue ? { revision: remoteRev, value: remoteValue } : null;
    });
    const writeSpy = vi.spyOn(PrivateMailStateService, "write").mockImplementation(async (_s, _m, kind, val, expectedRev) => {
      expect(kind).toBe("receipt_prefs");
      if (expectedRev !== remoteRev) {
        throw new DurableResourceError("stale_version", "commit", "conflict");
      }
      remoteRev += 1;
      remoteValue = val;
      return remoteRev;
    });
    // Legacy local prefs migrate once into PrivateMailStateService on first private-mailbox load.
    const migrated = await loadReceiptPreferencesWithRevision(session, "account", { privateMailbox: mailbox });
    expect(migrated.revision).toBe(1);
    expect(migrated.prefs?.merchant_overrides.cursor?.category).toBe("Dev Infrastructure");
    expect(writeSpy).toHaveBeenCalledTimes(1);

    // Concurrent edit on another device causes stale_version -> reconciles remote + incoming overrides cleanly.
    const secondDevice = upsertReceiptCategoryOverride(migrated.prefs, {
      scope: "merchant",
      merchantName: "Apollo Clinic",
      category: "Wellness",
      iconHint: "health",
    });
    const saved = await saveReceiptPreferencesWithRevision(session, "account", secondDevice, {
      privateMailbox: mailbox,
      expectedRevision: 0, // intentionally stale to exercise conflict reconciliation
    });
    expect(saved.revision).toBe(2);
    expect(saved.prefs.merchant_overrides.cursor?.category).toBe("Dev Infrastructure");
    expect(saved.prefs.merchant_overrides["apollo clinic"]?.category).toBe("Wellness");
    expect(readSpy).toHaveBeenCalled();
  });

  it("persists Phase-4 resolvable_signals and enrichment_state while keeping Phase-2/Phase-3 v3 valid and fencing deep resolution writes", async () => {
    const unresolved = receipt(30, {
      event_id: "d".repeat(64),
      merchant_name: "Apollo Clinic",
      category: "Healthcare",
      icon_hint: "health",
      amount: null,
      amount_decimal: null,
      currency: null,
      attention_state: "needs_review",
      attention_reason: "low_confidence",
      durable_source_ref: "grs1_" + "b".repeat(40),
      resolvable_signals: ["attachment_ocr", "thread_context"],
    });
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(scanPage([unresolved]));
    const initial = await Resource.refresh(session, "account", async () => "synthetic");
    expect(scan).toHaveBeenCalledOnce();
    expect(initial.snapshot.schema).toBe("mail_receipt_snapshot.v3");
    expect(initial.snapshot.rows[0]?.resolvable_signals).toEqual(["attachment_ocr", "thread_context"]);
    expect(initial.snapshot.rows[0]?.enrichment_state).toBeUndefined();

    // Backward compatibility: Phase-2/Phase-3 v3 rows without resolvable_signals/enrichment_state remain valid.
    const phase3V3 = {
      ...initial.snapshot,
      rows: initial.snapshot.rows.map(({ resolvable_signals: _rs, enrichment_state: _es, ...rest }) => rest),
      sync: {
        ...initial.snapshot.sync!,
        records: initial.snapshot.sync!.records.map((rec) => {
          const { resolvable_signals: _rs, enrichment_state: _es, ...rest } = rec.row;
          return { ...rec, row: rest };
        }),
      },
    };
    expect(() => validateReceiptSnapshot(phase3V3)).not.toThrow();

    // Negative controls: invalid resolvable_signals and invalid enrichment_state are rejected.
    const badSignal = structuredClone(initial.snapshot);
    (badSignal.rows[0] as Record<string, unknown>).resolvable_signals = ["not_a_signal"];
    expect(() => validateReceiptSnapshot(badSignal)).toThrow();
    const dupSignals = structuredClone(initial.snapshot);
    (dupSignals.rows[0] as Record<string, unknown>).resolvable_signals = ["thread_context", "thread_context"];
    expect(() => validateReceiptSnapshot(dupSignals)).toThrow();
    const badEnrichment = structuredClone(initial.snapshot);
    (badEnrichment.rows[0] as Record<string, unknown>).enrichment_state = "pending";
    expect(() => validateReceiptSnapshot(badEnrichment)).toThrow();
    const nullEnrichment = structuredClone(initial.snapshot);
    (nullEnrichment.rows[0] as Record<string, unknown>).enrichment_state = null;
    expect(() => validateReceiptSnapshot(nullEnrichment)).toThrow();

    // Deduplicated revision-fenced deep resolution persists resolved fields and clears resolvable_signals.
    const targetRef = initial.snapshot.rows[0]!.primary_event_ref;
    let finishResolve!: (value: Awaited<ReturnType<typeof GmailReceiptsService.resolveReceipt>>) => void;
    const resolveSpy = vi.spyOn(GmailReceiptsService, "resolveReceipt").mockImplementationOnce(
      () => new Promise((resolve) => { finishResolve = resolve; }),
    );
    const first = Resource.resolveReceipt(session, "account", targetRef, async () => "synthetic");
    const second = Resource.resolveReceipt(session, "account", targetRef, async () => "synthetic");
    expect(second).toBe(first);
    expect(Resource.peek("owner", "account").resolvingRefs).toEqual([targetRef]);
    await vi.waitFor(() => expect(finishResolve).toBeTypeOf("function"));
    expect(resolveSpy).toHaveBeenCalledOnce();
    expect(resolveSpy.mock.calls[0]?.[0].sourceId).toBe("grs1_" + "b".repeat(40));

    finishResolve({
      status: "resolved",
      item: {
        ...unresolved,
        source_id: "grs1_" + "b".repeat(40),
        receipt_key: "grs1_" + "b".repeat(40),
        source_kind: "gmail_live",
        amount: 1450,
        amount_decimal: "1450.00",
        currency: "INR",
        attention_state: "none",
        attention_reason: null,
        extraction_tier: "tier2_adk_deep",
        amount_provenance: "attachment_ocr",
        classification_confidence: 0.96,
        classification_source: "agent",
      } as NonNullable<Awaited<ReturnType<typeof GmailReceiptsService.resolveReceipt>>["item"]>,
      tools_used: ["attachment_ocr"],
    });
    const resolvedResult = await first;
    expect(Resource.peek("owner", "account").resolvingRefs).toEqual([]);
    expect(resolvedResult.status).toBe("resolved");
    const restored = receiptSnapshotRows((await loadReceiptSnapshot(session, "account"))!.value);
    expect(restored[0]).toMatchObject({
      amount: 1450,
      amountDecimal: "1450.00",
      currency: "INR",
      amountProvenance: "attachment_ocr",
      extractionTier: "tier2_adk_deep",
      enrichmentState: "resolved",
      resolvableSignals: [],
    });

    // Unavailable verdict persists enrichment_state="unavailable" so failed items never loop;
    // aborting before completion never writes stale state.
    const item2 = receipt(31, {
      event_id: "e".repeat(64),
      merchant_name: "Corner Cafe",
      amount: null,
      amount_decimal: null,
      currency: null,
      attention_state: "needs_review",
      durable_source_ref: "grs1_" + "c".repeat(40),
      resolvable_signals: ["thread_context"],
    });
    scan.mockResolvedValueOnce(scanPage([item2], { sync_mode: "delta", checkpoint: checkpoint("d") }));
    const withSecond = await Resource.refresh(session, "account", async () => "synthetic");
    const secondRef = withSecond.snapshot.rows.find((r) => r.merchant === "Corner Cafe")!.primary_event_ref;

    const controller = new AbortController();
    let finishAborted!: (value: Awaited<ReturnType<typeof GmailReceiptsService.resolveReceipt>>) => void;
    resolveSpy.mockImplementationOnce(() => new Promise((resolve) => { finishAborted = resolve; }));
    const cancelled = Resource.resolveReceipt(session, "account", secondRef, async () => "synthetic", { signal: controller.signal });
    await vi.waitFor(() => expect(finishAborted).toBeTypeOf("function"));
    controller.abort();
    finishAborted({ status: "unavailable", item: null });
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect((await loadReceiptSnapshot(session, "account"))?.value.rows.find((r) => r.primary_event_ref === secondRef)?.enrichment_state).toBeUndefined();

    resolveSpy.mockResolvedValueOnce({ status: "unavailable", item: null, reason_code: "NO_EVIDENCE" });
    await Resource.resolveReceipt(session, "account", secondRef, async () => "synthetic");
    const afterUnavailable = receiptSnapshotRows((await loadReceiptSnapshot(session, "account"))!.value);
    expect(afterUnavailable.find((r) => r.primaryReceiptKey === secondRef)?.enrichmentState).toBe("unavailable");
  });

  it("halts pipelined multi-page commits on Page 2 failure so Page 3 never commits onto Page 1 or advances checkpoint", async () => {
    const page1 = scanPage([stableReceipt(1)], { page: 1, has_more: true, next_cursor: "cursor-page-2", checkpoint: null });
    const page2 = scanPage([stableReceipt(2)], { page: 2, has_more: true, next_cursor: "cursor-page-3", checkpoint: null });
    const page3 = scanPage([stableReceipt(3)], { page: 3, has_more: false, next_cursor: null, checkpoint: checkpoint("f") });

    let releasePage3!: (value: GmailLiveReceiptScanResponse) => void;
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts")
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2)
      .mockImplementationOnce(() => new Promise((resolve) => { releasePage3 = resolve; }));

    // Let Page 1 encrypt succeed, fail Page 2 encrypt while Page 3 is in flight.
    const originalEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let encryptCalls = 0;
    let page2Failed!: () => void;
    const page2FailedPromise = new Promise<void>((resolve) => { page2Failed = resolve; });
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      encryptCalls += 1;
      if (encryptCalls === 2) {
        page2Failed();
        throw new DOMException("synthetic page 2 failure", "OperationError");
      }
      return originalEncrypt(...args);
    });

    const pending = Resource.refresh(session, "account", async () => "synthetic");
    await vi.waitFor(() => expect(releasePage3).toBeTypeOf("function"));
    await page2FailedPromise;
    releasePage3(page3);

    await expect(pending).rejects.toThrow();
    expect(scan).toHaveBeenCalledTimes(3);

    const saved = await loadReceiptSnapshot(session, "account");
    expect(saved?.value.rows).toHaveLength(1);
    expect(saved?.value.rows[0]?.primary_event_ref).toBe("1".repeat(64));
    expect(saved?.value.sync?.checkpoint).toBeNull();
    expect(saved?.value.sync?.pending).toMatchObject({ page: 1, cursor: "cursor-page-2" });
  });

  it("applies merchant and single-receipt dynamic category overrides cleanly to V1 and V2 snapshots in One Chat without schema_invalid crashes", async () => {
    const r1 = receipt(41, { event_id: "41".repeat(32), merchant_name: "Amazon", amount: 50, amount_decimal: "50.00", currency: "USD", transaction_date: "2026-10-02T10:00:00Z" });
    const r2 = receipt(42, { event_id: "42".repeat(32), merchant_name: "Amazon", amount: 75, amount_decimal: "75.00", currency: "USD", transaction_date: "2026-10-03T10:00:00Z" });
    const r3 = receipt(43, { event_id: "43".repeat(32), merchant_name: "Apple", amount: 25, amount_decimal: "25.00", currency: "USD", transaction_date: "2026-10-04T10:00:00Z" });

    // Seed V1 snapshot (legacy schema) directly under mail_receipts.v1:
    const v1Snap = await captureReceiptSnapshot([r1, r2, r3].map(legacyItem), "v1-acct", { ...coverage, source_count: 3 });
    expect(v1Snap.schema).toBe("mail_receipt_snapshot.v1");
    await Durable.write({ ...session, resourceKey: LEGACY_RECEIPT_SNAPSHOT_PREFIX + v1Snap.account_binding, value: v1Snap, expected: { generation: 0, revision: 0 }, isCurrent: () => true });

    const r2Row = v1Snap.rows.find((row) => row.amount === "75.00")!;
    let prefs = upsertReceiptCategoryOverride(null, {
      scope: "merchant",
      merchantName: "Amazon",
      category: "AI Tools",
      iconHint: "cloud",
    });
    prefs = upsertReceiptCategoryOverride(prefs, {
      scope: "receipt",
      receiptKey: r2Row.primary_event_ref,
      category: "Dev Infra",
      iconHint: "software",
    });
    await saveReceiptPreferences(session, "v1-acct", prefs);

    // Direct applyReceiptPreferencesToSnapshot -> analyzeReceipts on V1 must not throw schema_invalid.
    const projectedV1 = applyReceiptPreferencesToSnapshot(v1Snap, prefs);
    const directV1 = analyzeReceipts("receipt_spending", { ...request, group_by: "category" }, projectedV1, 1);
    expect(directV1.status).toBe("ok");
    expect(directV1).toMatchObject({ matched_count: 3, included_count: 0, results: [] });

    // runReceiptFunction on V1 snapshot supports receipt_spending, highest_receipt_spend, and list_recent_receipts.
    const v1Spend = await runReceiptFunction(session, "receipt_spending", { ...request, group_by: "category" }, "v1-acct");
    expect(v1Spend).toMatchObject({ matched_count: 3, included_count: 0, results: [] });
    const v1Highest = await runReceiptFunction(session, "highest_receipt_spend", { ...request, group_by: "category" }, "v1-acct");
    expect(v1Highest.results).toEqual([]);
    const v1List = await runReceiptFunction(session, "list_recent_receipts", { from_date: request.from_date, to_date: request.to_date, timezone: request.timezone }, "v1-acct");
    expect((v1List.results as Array<{ category: string }>).map((r) => r.category)).toEqual(
      expect.arrayContaining(["AI Tools", "Dev Infra", "Shopping"]),
    );

    // Also verify V2 snapshot + privateMailbox prefs loading in runReceiptFunction.
    const v3Seed = await mergeReceiptSnapshot(null, [r1, r2].map(legacyItem), "v2-acct", scanPage([]), [], true);
    const v2Snap = {
      ...v3Seed,
      schema: "mail_receipt_snapshot.v2" as const,
      rows: v3Seed.rows.map(({ line_items: _li, extraction_tier: _et, amount_provenance: _ap, icon_hint: _ih, ...rest }) => rest),
      sync: {
        ...v3Seed.sync!, settlement_version: undefined,
        records: v3Seed.sync!.records.map((rec) => {
          const { line_items: _li, extraction_tier: _et, amount_provenance: _ap, icon_hint: _ih, ...rest } = rec.row;
          return { ...rec, row: rest };
        }),
      },
    };
    await Durable.write({ ...session, resourceKey: RECEIPT_SNAPSHOT_V2_PREFIX + v2Snap.account_binding, value: v2Snap, expected: { generation: 0, revision: 0 }, isCurrent: () => true });
    const privateMailbox = { accountId: "f".repeat(32), credentialId: "cred-v2-chat" };
    const remoteRead = vi.spyOn(PrivateMailStateService, "read").mockResolvedValueOnce({ revision: 3, value: prefs });
    const v2Spend = await runReceiptFunction(
      { ...session, privateMailbox },
      "receipt_spending",
      { ...request, group_by: "category" },
      "v2-acct",
    );
    expect(remoteRead).toHaveBeenCalledOnce();
    expect(v2Spend).toMatchObject({ matched_count: 2, included_count: 0, results: [] });

    // The same overrides remain effective once Gmail has confirmed payment.
    const verified = await captureReceiptSnapshot([r1, r2, r3], "v1-acct", { ...coverage, source_count: 3 });
    const updated = applyReceiptPreferencesToSnapshot(verified, prefs);
    const spend = analyzeReceipts("receipt_spending", { ...request, group_by: "category" }, updated, 2);
    expect(spend.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "AI Tools", paid_amount: "50.00" }),
      expect.objectContaining({ label: "Dev Infra", paid_amount: "75.00" }),
      expect.objectContaining({ label: "Shopping", paid_amount: "25.00" }),
    ]));
    expect(analyzeReceipts("highest_receipt_spend", { ...request, group_by: "category" }, updated, 2).results[0]).toMatchObject({ label: "Dev Infra" });
  });

  it("filters 1-char merchants from scan hints, merges conflicts by updated_at without resurrecting promoted receipt overrides, keeps newest past cap 60, and evicts oldest past 32 KiB", async () => {
    let prefs = upsertReceiptCategoryOverride(null, {
      scope: "merchant",
      merchantName: "X",
      category: "Social",
      iconHint: "services",
    });
    prefs = upsertReceiptCategoryOverride(prefs, {
      scope: "merchant",
      merchantName: "OpenAI",
      category: "AI Tools",
      iconHint: "software",
    });
    const hints = buildOwnerScanHints(null, prefs);
    expect(hints.owner_merchant_overrides.map((o) => o.merchant)).toEqual(["openai"]);

    // Newer remote override must beat stale incoming override; newer incoming override must beat stale remote.
    const remote: ReceiptPreferencesV1 = {
      schema: "mail_receipt_prefs.v1",
      updated_at: "2026-10-20T12:00:00.000Z",
      merchant_overrides: {
        cursor: { category: "Remote Newer", icon_hint: "cloud", updated_at: "2026-10-20T12:00:00.000Z" },
        stripe: { category: "Remote Older", icon_hint: "finance", updated_at: "2026-10-18T12:00:00.000Z" },
      },
      receipt_overrides: {
        "receipt-promoted-1": { category: "Old Receipt", icon_hint: "food", updated_at: "2026-10-18T10:00:00.000Z" },
      },
      custom_categories: [{ label: "Remote Newer", icon_hint: "cloud" }],
    };
    const staleLocalBase: ReceiptPreferencesV1 = {
      schema: "mail_receipt_prefs.v1",
      updated_at: "2026-10-19T12:00:00.000Z",
      merchant_overrides: {
        cursor: { category: "Local Stale", icon_hint: "software", updated_at: "2026-10-19T12:00:00.000Z" },
        stripe: { category: "Local Newer", icon_hint: "bills", updated_at: "2026-10-21T12:00:00.000Z" },
      },
      receipt_overrides: {
        "receipt-promoted-1": { category: "Old Receipt", icon_hint: "food", updated_at: "2026-10-18T10:00:00.000Z" },
      },
      custom_categories: [],
    };
    // Promoting receipt-promoted-1 to merchant scope deletes receipt_overrides["receipt-promoted-1"].
    const promoted = upsertReceiptCategoryOverride(staleLocalBase, {
      scope: "merchant",
      merchantName: "Starbucks",
      receiptKey: "receipt-promoted-1",
      category: "Coffee",
      iconHint: "food",
    });
    const mailbox = { accountId: "e".repeat(32), credentialId: "cred-merge" };
    let rev = 1;
    let storedRemote: ReceiptPreferencesV1 = remote;
    vi.spyOn(PrivateMailStateService, "read").mockImplementation(async () => ({ revision: rev, value: storedRemote }));
    vi.spyOn(PrivateMailStateService, "write").mockImplementation(async (_s, _m, _k, val, expected) => {
      if (expected !== rev) throw new DurableResourceError("stale_version", "commit", "conflict");
      rev += 1;
      storedRemote = val as ReceiptPreferencesV1;
      return rev;
    });
    const reconciled = await saveReceiptPreferencesWithRevision(session, "merge-acct", promoted, {
      privateMailbox: mailbox,
      expectedRevision: 0,
    });
    expect(reconciled.prefs.merchant_overrides.cursor?.category).toBe("Remote Newer");
    expect(reconciled.prefs.merchant_overrides.stripe?.category).toBe("Local Newer");
    expect(reconciled.prefs.merchant_overrides.starbucks?.category).toBe("Coffee");
    expect(reconciled.prefs.receipt_overrides["receipt-promoted-1"]).toBeUndefined();

    // 60-entry merchant cap keeps the 60 newest overrides by updated_at (never dropping brand-new edits!).
    const remoteFifty = emptyReceiptPreferences("2026-10-10T00:00:00.000Z");
    for (let i = 0; i < 50; i += 1) {
      remoteFifty.merchant_overrides[`old-merchant-${String(i).padStart(2, "0")}`] = {
        category: "Shopping",
        icon_hint: "shopping",
        updated_at: `2026-10-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      };
    }
    const incomingTwenty = emptyReceiptPreferences("2026-10-25T00:00:00.000Z");
    for (let i = 0; i < 20; i += 1) {
      incomingTwenty.merchant_overrides[`new-merchant-${String(i).padStart(2, "0")}`] = {
        category: "AI Tools",
        icon_hint: "cloud",
        updated_at: `2026-10-25T00:${String(i).padStart(2, "0")}:00.000Z`,
      };
    }
    const capped = mergeReceiptPreferences(remoteFifty, incomingTwenty);
    expect(Object.keys(capped.merchant_overrides)).toHaveLength(60);
    for (let i = 0; i < 20; i += 1) {
      expect(capped.merchant_overrides[`new-merchant-${String(i).padStart(2, "0")}`]).toBeDefined();
    }
    expect(capped.merchant_overrides["old-merchant-00"]).toBeUndefined();

    // >32 KiB payload automatically evicts oldest entries by updated_at so saves never wedge.
    const huge = emptyReceiptPreferences("2026-10-28T00:00:00.000Z");
    for (let i = 0; i < 120; i += 1) {
      huge.receipt_overrides[`${"r".repeat(310)}-${String(i).padStart(3, "0")}`] = {
        category: "Software & Subscriptions",
        icon_hint: "software",
        updated_at: `2026-10-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
      };
    }
    expect(new TextEncoder().encode(JSON.stringify(huge)).length).toBeGreaterThan(32 * 1024);
    const evicted = upsertReceiptCategoryOverride(huge, {
      scope: "receipt",
      receiptKey: "brand-new-receipt-key",
      category: "AI Tools",
      iconHint: "cloud",
    });
    expect(new TextEncoder().encode(JSON.stringify(evicted)).length).toBeLessThanOrEqual(32 * 1024);
    expect(evicted.receipt_overrides["brand-new-receipt-key"]?.category).toBe("AI Tools");
  });

  it("preserves deep-resolved Tier-2 fields across Tier-1 delta/full rescans, clears sync.unavailable, and survives concurrent refresh vs resolveReceipt races", async () => {
    const unresolved = receipt(50, {
      event_id: "5".repeat(64),
      merchant_name: "Apollo Clinic",
      amount: null,
      amount_decimal: null,
      currency: null,
      status: null,
      attention_state: "needs_review",
      attention_reason: "low_confidence",
      durable_source_ref: "grs1_" + "5".repeat(40),
      resolvable_signals: ["attachment_ocr"],
    });
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts")
      .mockResolvedValueOnce(scanPage([unresolved], { checkpoint: checkpoint("a") }))
      // Mark source unavailable in delta scan before deep resolution.
      .mockResolvedValueOnce(scanPage([], { sync_mode: "delta", checkpoint: checkpoint("b"), unavailable_events: ["5".repeat(64)] }));
    await Resource.refresh(session, "account", async () => "synthetic");
    const withUnavailable = await Resource.refresh(session, "account", async () => "synthetic");
    expect(withUnavailable.snapshot.sync?.unavailable).toContain("5".repeat(64));

    const resolvedItem = {
      ...unresolved,
      source_id: "grs1_" + "5".repeat(40),
      receipt_key: "grs1_" + "5".repeat(40),
      source_kind: "gmail_live" as const,
      amount: 1450,
      amount_decimal: "1450.00",
      currency: "INR",
      status: "paid" as const,
      attention_state: "none" as const,
      attention_reason: null,
      extraction_tier: "tier2_adk_deep" as const,
      amount_provenance: "attachment_ocr" as const,
      line_items: [{ description: "Consultation Fee", quantity: 1, amount_decimal: "1450.00" }],
      classification_confidence: 0.96,
      classification_source: "agent" as const,
    };
    const resolveSpy = vi.spyOn(GmailReceiptsService, "resolveReceipt").mockResolvedValueOnce({
      status: "resolved",
      item: resolvedItem,
      tools_used: ["attachment_ocr"],
    });
    const resolved = await Resource.resolveReceipt(session, "account", "5".repeat(64), async () => "synthetic");
    expect(resolved.snapshot?.sync?.unavailable).not.toContain("5".repeat(64));

    // Subsequent Tier-1 fast delta scan re-emits the same email with null amount -> deep-resolved fields MUST survive!
    scan.mockResolvedValueOnce(
      scanPage([{ ...unresolved, extraction_tier: "tier1_adk_fast" }], { sync_mode: "delta", checkpoint: checkpoint("c") }),
    );
    const afterDelta = await Resource.refresh(session, "account", async () => "synthetic");
    expect(afterDelta.snapshot.rows[0]).toMatchObject({
      amount: "1450.00",
      currency: "INR",
      extraction_tier: "tier2_adk_deep",
      amount_provenance: "attachment_ocr",
      enrichment_state: "resolved",
      attention_state: "none",
      line_items: [{ description: "Consultation Fee", quantity: 1, amount_decimal: "1450.00" }],
    });
    expect(afterDelta.snapshot.rows[0]?.resolvable_signals).toBeUndefined();

    // Concurrent refresh() vs resolveReceipt() revision-fence race: resolve completes mid-scan -> refresh rebases cleanly!
    const secondUnresolved = receipt(51, {
      event_id: "6".repeat(64),
      merchant_name: "City Dental",
      amount: null,
      amount_decimal: null,
      currency: null,
      status: null,
      attention_state: "needs_review",
      durable_source_ref: "grs1_" + "6".repeat(40),
      resolvable_signals: ["thread_context"],
    });
    scan.mockResolvedValueOnce(scanPage([secondUnresolved], { sync_mode: "delta", checkpoint: checkpoint("d") }));
    await Resource.refresh(session, "account", async () => "synthetic");

    let finishRefreshPage!: (value: GmailLiveReceiptScanResponse) => void;
    scan.mockImplementationOnce(() => new Promise((resolve) => { finishRefreshPage = resolve; }));
    const concurrentRefresh = Resource.refresh(session, "account", async () => "synthetic", { force: true });
    await vi.waitFor(() => expect(finishRefreshPage).toBeTypeOf("function"));

    // Resolve completes mid-scan, bumping durable revision while refresh is waiting on network.
    resolveSpy.mockResolvedValueOnce({
      status: "resolved",
      item: {
        ...secondUnresolved,
        source_id: "grs1_" + "6".repeat(40),
        receipt_key: "grs1_" + "6".repeat(40),
        source_kind: "gmail_live",
        amount: 2100,
        amount_decimal: "2100.00",
        currency: "INR",
        status: "paid",
        attention_state: "none",
        extraction_tier: "tier2_adk_deep",
        amount_provenance: "thread",
        classification_confidence: 0.94,
        classification_source: "agent",
      },
    });
    await Resource.resolveReceipt(session, "account", "6".repeat(64), async () => "synthetic");

    finishRefreshPage(scanPage([receipt(52, { event_id: "52".repeat(32), merchant_name: "Bookstore", amount: 300, amount_decimal: "300.00", currency: "INR" })], { sync_mode: "delta", checkpoint: checkpoint("e") }));
    const mergedAfterRace = await concurrentRefresh;
    expect(mergedAfterRace.snapshot.rows).toHaveLength(3);
    expect(mergedAfterRace.snapshot.rows.find((r) => r.primary_event_ref === "6".repeat(64))).toMatchObject({
      amount: "2100.00",
      enrichment_state: "resolved",
    });

    // Manual resolve joining an auto-enrich flight survives auto-enrich abort without killing shared flight.
    const thirdUnresolved = receipt(53, {
      event_id: "7".repeat(64),
      merchant_name: "Lab Test",
      amount: null,
      amount_decimal: null,
      currency: null,
      attention_state: "needs_review",
      durable_source_ref: "grs1_" + "7".repeat(40),
      resolvable_signals: ["attachment_ocr"],
    });
    scan.mockResolvedValueOnce(scanPage([thirdUnresolved], { sync_mode: "delta", checkpoint: checkpoint("f") }));
    await Resource.refresh(session, "account", async () => "synthetic");

    let finishShared!: (value: Awaited<ReturnType<typeof GmailReceiptsService.resolveReceipt>>) => void;
    resolveSpy.mockImplementationOnce(() => new Promise((resolve) => { finishShared = resolve; }));
    const autoCtrl = new AbortController();
    const manualCtrl = new AbortController();
    const autoPromise = Resource.resolveReceipt(session, "account", "7".repeat(64), async () => "synthetic", {
      signal: autoCtrl.signal,
      timeoutMs: 20_000,
    });
    const manualPromise = Resource.resolveReceipt(session, "account", "7".repeat(64), async () => "synthetic", {
      signal: manualCtrl.signal,
    });
    await vi.waitFor(() => expect(finishShared).toBeTypeOf("function"));
    autoCtrl.abort();
    await expect(autoPromise).rejects.toMatchObject({ name: "AbortError" });
    finishShared({
      status: "resolved",
      item: {
        ...thirdUnresolved,
        source_id: "grs1_" + "7".repeat(40),
        receipt_key: "grs1_" + "7".repeat(40),
        source_kind: "gmail_live",
        amount: 550,
        amount_decimal: "550.00",
        currency: "INR",
        status: "paid",
        attention_state: "none",
        extraction_tier: "tier2_adk_deep",
        amount_provenance: "attachment_ocr",
        classification_confidence: 0.95,
        classification_source: "agent",
      },
    });
    await expect(manualPromise).resolves.toMatchObject({ status: "resolved" });
  });

  it("sanitizes tricky merchant/date/BiDi/float inputs safely and scales cleanly to 500 receipts", async () => {
    const trickyItems = [
      receipt(60, {
        merchant_name: "Joe @ Coffee",
        transaction_date: "Oct 9, 2026 @ 10:30 AM",
        amount: 19.990000000000002,
        amount_decimal: null,
        currency: "USD",
      }),
      receipt(61, {
        merchant_name: "www.GoDaddy.com",
        amount: 12.345000000000001,
        amount_decimal: null,
        currency: "KWD",
      }),
      receipt(62, {
        merchant_name: "A".repeat(110),
        amount: 42,
        amount_decimal: "42.00",
        currency: "USD",
      }),
      receipt(63, {
        merchant_name: "Safe\u202EMerchant",
        identifiers: [{ kind: "order", value: "ORD\u202E-99" }],
        amount: 15,
        amount_decimal: "15.00",
        currency: "USD",
      }),
    ];
    const snap = await captureReceiptSnapshot(trickyItems, "sanitized-acct", { ...coverage, source_count: 4 });
    expect(snap.rows.map((r) => r.merchant)).toEqual(
      expect.arrayContaining(["Joe @ Coffee", "GoDaddy.com", "A".repeat(100), "SafeMerchant"]),
    );
    expect(snap.rows.find((r) => r.merchant === "Joe @ Coffee")).toMatchObject({
      transaction_date: "Oct 9, 2026 @ 10:30 AM",
      amount: "19.99",
    });
    expect(snap.rows.find((r) => r.merchant === "GoDaddy.com")?.amount).toBe("12.345");
    expect(snap.rows.find((r) => r.merchant === "SafeMerchant")?.identifiers[0]?.value).toBe("ORD-99");

    // Negative controls: raw BiDi control char or email address injected directly still fails validateReceiptSnapshot.
    const rawBidi = structuredClone(snap);
    rawBidi.rows[0]!.merchant = "Spoof\u202EMerchant";
    expect(() => validateReceiptSnapshot(rawBidi)).toThrow();
    const rawEmailDate = structuredClone(snap);
    rawEmailDate.rows[0]!.transaction_date = "billing@example.com";
    expect(() => validateReceiptSnapshot(rawEmailDate)).toThrow();

    // 500-receipt snapshot build + memoized receiptSnapshotRows re-renders stay fast & accurate.
    const fiveHundred = Array.from({ length: 500 }, (_, i) =>
      receipt(1000 + i, {
        merchant_name: `Vendor ${i % 50}`,
        amount: 10 + (i % 100),
        amount_decimal: `${10 + (i % 100)}.00`,
        currency: "INR",
        transaction_date: `2026-10-${String((i % 28) + 1).padStart(2, "0")}`,
        identifiers: [{ kind: "order", value: `ORD-500-${i}` }],
      }),
    );
    const largeSnap = await captureReceiptSnapshot(fiveHundred, "scale-acct", { ...coverage, source_count: 500 });
    expect(largeSnap.rows).toHaveLength(500);
    const started = performance.now();
    for (let i = 0; i < 5; i += 1) {
      const projected = receiptSnapshotRows(largeSnap);
      expect(projected).toHaveLength(500);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 20_000);

  it("aligns /receipts/resolve web fetch timeouts (hub + pod), retries PrivateMailStateService.write on cold pod 503, and isolates manual resolve from background auto-enrich abort", async () => {
    // 1. Timeout alignment: /receipts/resolve on both hub and private pod gets 80s (> 65s RESOLVE_OPERATION_MS).
    expect(webFetchTimeoutMsForPath("/api/kai/gmail/receipts/resolve")).toBe(80_000);
    expect(
      webFetchTimeoutMsForPath("/api/one/pod/connectors/gmail/accounts/acct_1/receipts/resolve"),
    ).toBe(80_000);
    expect(
      webFetchTimeoutMsForPath(
        "https://pod.example.test/u/h1/api/one/pod/connectors/gmail/accounts/acct_1/receipts/resolve?x=1",
      ),
    ).toBe(80_000);

    // 2. PrivateMailStateService.write retries through sendWhileAgentWakes when the pod returns 503 while waking.
    const ownerPodSpy = vi
      .spyOn(ApiService, "ownerPodRequest")
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "waking" }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ revision: 1 }), { status: 200 }));
    const rev = await PrivateMailStateService.write(
      session,
      { accountId: "acct-wake", credentialId: "cred-wake" },
      "receipt_prefs",
      { schema: "mail_receipt_prefs.v1" },
      0,
    );
    expect(rev).toBe(1);
    expect(ownerPodSpy).toHaveBeenCalledTimes(2);
    ownerPodSpy.mockRestore();

    // 3. Manual resolve joining a shorter 20s background auto-enrich flight survives when auto-enrich aborts.
    const unresolved = receipt(77, {
      event_id: "7".repeat(64),
      merchant_name: "Slow Invoice Vendor",
      amount: null,
      amount_decimal: null,
      currency: null,
      status: null,
      attention_state: "needs_review",
      durable_source_ref: "grs1_" + "7".repeat(40),
      resolvable_signals: ["attachment_ocr"],
    });
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(
      scanPage([unresolved], { checkpoint: checkpoint("iso") }),
    );
    await Resource.refresh(session, "iso-acct", async () => "synthetic");

    let capturedSignal: AbortSignal | undefined;
    let finishResolve!: (value: { status: "resolved"; item: typeof unresolved; tools_used: string[] }) => void;
    const resolveSpy = vi.spyOn(GmailReceiptsService, "resolveReceipt").mockImplementationOnce(
      (params) =>
        new Promise((resolve) => {
          capturedSignal = params.signal;
          finishResolve = resolve;
        }),
    );

    const autoAbort = new AbortController();
    const manualAbort = new AbortController();
    const autoFlight = Resource.resolveReceipt(session, "iso-acct", "7".repeat(64), async () => "synthetic", {
      signal: autoAbort.signal,
      timeoutMs: 20_000,
    });
    const manualFlight = Resource.resolveReceipt(session, "iso-acct", "7".repeat(64), async () => "synthetic", {
      signal: manualAbort.signal,
    });
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());

    // Background auto-enrich aborts (e.g. at 20s) -> underlying flight MUST stay alive for manual caller!
    autoAbort.abort(new DOMException("Auto-enrich timed out.", "TimeoutError"));
    await expect(autoFlight).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(false);

    finishResolve({
      status: "resolved",
      item: { ...unresolved, amount: 99, amount_decimal: "99.00", currency: "USD", status: "paid" },
      tools_used: ["attachment_ocr"],
    });
    const manualOutcome = await manualFlight;
    expect(manualOutcome.status).toBe("resolved");
    expect(manualOutcome.item?.amount_decimal).toBe("99.00");
    resolveSpy.mockRestore();
  });
});
