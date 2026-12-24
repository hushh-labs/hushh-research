import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { webcrypto } from "node:crypto";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { registerReceiptSyncAuth, syncReceiptsOnDevice } from "@/lib/mail/receipt-device-sync";
import { loadReceiptSnapshot } from "@/lib/mail/receipt-store";
import { ApiService } from "@/lib/services/api-service";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { GmailReceiptsService, type GmailConnectionStatus, type GmailLiveReceiptScanResponse } from "@/lib/services/gmail-receipts-service";
import { MailReceiptResourceService as Resource } from "@/lib/services/mail-receipt-resource-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const connector = vi.hoisted(() => ({ status: null as null | Record<string, unknown> }));
vi.mock("@/lib/profile/gmail-connector-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/profile/gmail-connector-store")>(), getConnectorView: () => ({ status: connector.status }) }));

const session = { userId: "owner", vaultKey: "12".repeat(32), vaultOwnerToken: "owner-token" };
const emptyPage = (): GmailLiveReceiptScanResponse => ({ items: [], page: 1, per_page: 6, returned_count: 0, sync_mode: "bootstrap",
  checkpoint: "grc1_" + "a".repeat(64), has_more: false,
  coverage: { source: "gmail_live", listed_count: 0, candidate_count: 0, matched_count: 0, pages_scanned: 1, max_messages: 6, max_pages: 50,
    reached_limit: false, query_scope: "receipt_signals_all_mail_except_spam_trash", rejection_counts: { missing_receipt_signal: 0, extractor_not_receipt: 0 },
    evidence_counts: { gmail_category: 0, subject_signal: 0, body_signal: 0, verified_merchant: 0, order_candidate: 0, total_candidate: 0 } } });
beforeEach(() => {
  Resource.clear("owner"); vi.restoreAllMocks(); localStorage.clear(); publishValidatedAuthSessionOwner("owner"); advanceVaultSessionEpoch();
  connector.status = { configured: true, connected: true, revoked: false, google_sub: "account", receipt_sync_available: true };
  Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
});

describe("the receipt sync a chat question starts", () => {
  it("syncs when chat asks, and only while the owner's token and Mail are there", async () => {
    const release = registerReceiptSyncAuth("owner", async () => "id-token");
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValue(emptyPage());
    await expect(syncReceiptsOnDevice(session)).resolves.toBe("synced");
    expect(scan).toHaveBeenCalledOnce();
    expect(scan.mock.calls[0][0]).toMatchObject({ idToken: "id-token", userId: "owner", accountKey: "account" });
    release();
    await expect(syncReceiptsOnDevice(session)).resolves.toBe("unavailable");
    registerReceiptSyncAuth("owner", async () => "id-token");
    connector.status = { ...connector.status, receipt_sync_available: false };
    await expect(syncReceiptsOnDevice(session)).resolves.toBe("unavailable");
    expect(scan).toHaveBeenCalledOnce();
  });

  it.each(["switch", "revoke"])("discards the delayed mailbox scan after %s", async (change) => {
    registerReceiptSyncAuth("owner", async () => "id-token");
    let finish!: (page: GmailLiveReceiptScanResponse) => void;
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementationOnce(
      () => new Promise(resolve => { finish = resolve; }),
    );
    const pending = syncReceiptsOnDevice(session);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    connector.status = change === "switch"
      ? { ...connector.status, google_sub: "other-account" }
      : { ...connector.status, revoked: true };
    finish(emptyPage());
    await expect(pending).resolves.toBe("failed");
    expect(await loadReceiptSnapshot(session, "account")).toBeNull();
    expect(await loadReceiptSnapshot(session, "other-account")).toBeNull();
  });

  it("discards a sync the vault locked under and never reports it as synced", async () => {
    registerReceiptSyncAuth("owner", async () => "id-token");
    let finish!: (page: GmailLiveReceiptScanResponse) => void;
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = syncReceiptsOnDevice(session);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    advanceVaultSessionEpoch();
    finish(emptyPage());
    await expect(pending).resolves.toBe("failed");
    await expect(loadReceiptSnapshot(session, "account")).resolves.toBeNull();
  });

  it("stops a running receipt sync before Mail disconnects, so its late page never saves", async () => {
    registerReceiptSyncAuth("owner", async () => "id-token");
    let finish!: (page: GmailLiveReceiptScanResponse) => void;
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const connected = { configured: true, connected: true, status: "connected", revoked: false, scope_csv: "", auto_sync_enabled: false } as GmailConnectionStatus;
    vi.spyOn(GmailReceiptsService, "getStatus").mockResolvedValue(connected);
    const pending = syncReceiptsOnDevice(session);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    let outcome: unknown;
    vi.spyOn(GmailReceiptsService, "disconnect").mockImplementation(async () => {
      finish(emptyPage()); // The provider answers while the disconnect request is in flight.
      outcome = await pending;
      return { ...connected, connected: false, status: "disconnected" };
    });
    const { result } = renderHook(() => useGmailConnectorStatus({ userId: "owner", idTokenProvider: async () => "id-token" }));
    await act(async () => { await result.current.disconnectGmail(); });
    expect(outcome).toBe("failed");
    await expect(loadReceiptSnapshot(session, "account")).resolves.toBeNull();
  });

  it("short-circuits private mailbox refresh only when sync-hint is authoritative and matches scanned history_id, handles chaos states, and preserves concurrent deep resolves", async () => {
    const slot = "b".repeat(32);
    const privateMailbox = { accountId: slot, credentialId: "cred-hint-1" };
    publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 });
    const getIdToken = vi.fn(async () => "id-token");

    // Initial bootstrap establishes a verified local snapshot with a non-null sync.checkpoint.
    const unresolvedItem = {
      id: 1,
      event_id: "a".repeat(64),
      source_id: "grs1_" + "a".repeat(40),
      receipt_key: "grs1_" + "a".repeat(40),
      durable_source_ref: "grs1_" + "a".repeat(40),
      source_kind: "gmail_live" as const,
      gmail_message_id: "msg-hint-1",
      gmail_thread_id: null,
      merchant_name: "Apollo Clinic",
      merchant_domain: null,
      sender_domain: null,
      from_name: null,
      from_email: null,
      order_id: null,
      amount: null,
      amount_decimal: null,
      currency: null,
      receipt_date: null,
      transaction_date: "2026-10-12",
      gmail_internal_date: "2026-10-12T10:00:00Z",
      subject: null,
      preview: null,
      snippet: null,
      status: null,
      attention_state: "needs_review" as const,
      attention_reason: "low_confidence" as const,
      resolvable_signals: ["attachment_ocr" as const],
      classification_confidence: 0.9,
      classification_source: "agent" as const,
      event_type: "purchase" as const,
    };
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce({
      ...emptyPage(),
      items: [unresolvedItem],
      returned_count: 1,
      coverage: { ...emptyPage().coverage, listed_count: 1, candidate_count: 1, matched_count: 1 },
    });
    const initial = await Resource.refresh(session, slot, getIdToken, { privateMailbox });
    expect(scan).toHaveBeenCalledTimes(1);
    expect(getIdToken).not.toHaveBeenCalled();
    expect(initial.snapshot.sync?.checkpoint).toBe("grc1_" + "a".repeat(64));

    const healthyHint = (historyId: string | null, overrides: Record<string, unknown> = {}) => ({
      pending_count: 0,
      latest_history_id: historyId,
      watch_active: true,
      watch_expires_ms: Date.now() + 60_000,
      recovery_required: false,
      watch_scope: "all_mail" as const,
      ...overrides,
    });

    // 1. First refresh after bootstrap has no recorded history_id baseline yet -> runs delta scan and records "12345".
    const hintSpy = vi.spyOn(GmailReceiptsService, "getReceiptSyncHint").mockResolvedValueOnce(healthyHint("12345"));
    scan.mockResolvedValueOnce({ ...emptyPage(), sync_mode: "delta", checkpoint: "grc1_" + "b".repeat(64) });
    await Resource.refresh(session, slot, getIdToken, { privateMailbox });
    expect(hintSpy).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(getIdToken).not.toHaveBeenCalled();

    // 2. Subsequent refresh sees exact same history_id "12345" with active all_mail watch & 0 pending -> short-circuits!
    hintSpy.mockResolvedValueOnce(healthyHint("12345"));
    const noOp = await Resource.refresh(session, slot, getIdToken, { privateMailbox });
    expect(hintSpy).toHaveBeenCalledTimes(2);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(noOp.complete).toBe(true);
    expect(Date.parse(noOp.snapshot.freshness)).toBeGreaterThanOrEqual(Date.parse(initial.snapshot.freshness));

    // 3. Chaos matrix: watch_active=false, watch_scope="inbox", latest_history_id=null NEVER short-circuit.
    for (const badHint of [
      healthyHint("12345", { watch_active: false }),
      healthyHint("12345", { watch_scope: "inbox" }),
      healthyHint(null),
    ]) {
      const beforeCalls = scan.mock.calls.length;
      hintSpy.mockResolvedValueOnce(badHint);
      scan.mockResolvedValueOnce({ ...emptyPage(), sync_mode: "delta", checkpoint: "grc1_" + "b".repeat(64) });
      await Resource.refresh(session, slot, getIdToken, { privateMailbox });
      expect(scan).toHaveBeenCalledTimes(beforeCalls + 1);
    }

    // Re-establish baseline "12345", then Mail Brief drains pending_count to 0 with advanced history_id "12346".
    hintSpy.mockResolvedValueOnce(healthyHint("12345"));
    scan.mockResolvedValueOnce({ ...emptyPage(), sync_mode: "delta", checkpoint: "grc1_" + "c".repeat(64) });
    await Resource.refresh(session, slot, getIdToken, { privateMailbox });
    const countAfterBaseline = scan.mock.calls.length;

    hintSpy.mockResolvedValueOnce(healthyHint("12346"));
    scan.mockResolvedValueOnce({ ...emptyPage(), sync_mode: "delta", checkpoint: "grc1_" + "d".repeat(64) });
    await Resource.refresh(session, slot, getIdToken, { privateMailbox });
    expect(scan).toHaveBeenCalledTimes(countAfterBaseline + 1);

    // 4. Concurrent resolveReceipt bumping rev while getReceiptSyncHint is in flight -> short-circuit re-reads latest
    // durable snapshot cleanly without stale_version error and preserves the deep-resolved amount!
    let finishHint!: (value: ReturnType<typeof healthyHint>) => void;
    hintSpy.mockImplementationOnce(() => new Promise((resolve) => { finishHint = resolve; }));
    const shortCircuitPending = Resource.refresh(session, slot, getIdToken, { privateMailbox });
    await vi.waitFor(() => expect(finishHint).toBeTypeOf("function"));

    vi.spyOn(GmailReceiptsService, "resolveReceipt").mockResolvedValueOnce({
      status: "resolved",
      item: {
        ...unresolvedItem,
        amount: 1850,
        amount_decimal: "1850.00",
        currency: "INR",
        status: "paid",
        attention_state: "none",
        attention_reason: null,
        extraction_tier: "tier2_adk_deep",
        amount_provenance: "attachment_ocr",
        resolvable_signals: [],
        enrichment_state: "resolved",
      },
      tools_used: ["attachment_ocr"],
    });
    await Resource.resolveReceipt(session, slot, "a".repeat(64), getIdToken, { privateMailbox });
    finishHint(healthyHint("12346"));
    const afterRace = await shortCircuitPending;
    expect(scan).toHaveBeenCalledTimes(countAfterBaseline + 1);
    expect(afterRace.snapshot.rows[0]?.amount).toBe("1850.00");
    expect(afterRace.snapshot.rows[0]?.enrichment_state).toBe("resolved");
    expect((await loadReceiptSnapshot(session, slot))?.value.rows[0]?.amount).toBe("1850.00");

    // 5. Manual Refresh (force: true) bypasses sync-hint short-circuit and runs live delta scan.
    const hintCallsBeforeForce = hintSpy.mock.calls.length;
    const scanCallsBeforeForce = scan.mock.calls.length;
    scan.mockResolvedValueOnce({ ...emptyPage(), sync_mode: "delta", checkpoint: "grc1_" + "e".repeat(64) });
    await Resource.refresh(session, slot, getIdToken, { privateMailbox, force: true });
    expect(hintSpy).toHaveBeenCalledTimes(hintCallsBeforeForce);
    expect(scan).toHaveBeenCalledTimes(scanCallsBeforeForce + 1);

    // 6. Older pod returning 404 on sync-hint falls back gracefully to null and runs normal scan.
    hintSpy.mockRestore();
    const podSpy = vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 }),
    );
    scan.mockResolvedValueOnce({ ...emptyPage(), sync_mode: "delta", checkpoint: "grc1_" + "f".repeat(64) });
    await Resource.refresh(session, slot, getIdToken, { privateMailbox });
    expect(podSpy).toHaveBeenCalledWith(
      `connectors/gmail/accounts/${slot}/receipts/sync-hint?credential_id=cred-hint-1`,
      expect.objectContaining({ method: "GET", cache: "no-store" }),
      false,
      undefined,
      undefined,
      expect.any(Function),
    );
    expect(scan).toHaveBeenCalledTimes(scanCallsBeforeForce + 2);
    expect(getIdToken).not.toHaveBeenCalled();
  });

});
