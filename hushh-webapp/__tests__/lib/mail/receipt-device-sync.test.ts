import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { webcrypto } from "node:crypto";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { lastMailSlot, registerReceiptSyncAuth, startBackgroundReceiptSync, syncReceiptsOnDevice, warmHydrateReceiptsOnUnlock } from "@/lib/mail/receipt-device-sync";
import { loadReceiptSnapshot } from "@/lib/mail/receipt-store";
import { SecureDurableResourceService as Durable } from "@/lib/services/secure-durable-resource-service";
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

describe("receipt sync on by default", () => {
  it("syncs a device with no saved receipts once per owner vault session, and skips a fresh one", async () => {
    const release = registerReceiptSyncAuth("owner", async () => "id-token");
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValue(emptyPage());
    await expect(startBackgroundReceiptSync(session)).resolves.toBe("synced");
    // Negative control: a remount or second trigger in the same vault session must not scan again.
    await expect(startBackgroundReceiptSync(session)).resolves.toBe("skipped");
    advanceVaultSessionEpoch();
    await expect(startBackgroundReceiptSync(session)).resolves.toBe("skipped");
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
    const pending = startBackgroundReceiptSync(session);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    connector.status = change === "switch"
      ? { ...connector.status, google_sub: "other-account" }
      : { ...connector.status, revoked: true };
    finish(emptyPage());
    await expect(pending).resolves.toBe("failed");
    expect(await loadReceiptSnapshot(session, "account")).toBeNull();
    expect(await loadReceiptSnapshot(session, "other-account")).toBeNull();
  });

  it("leaves the vault session free when a credential renewal ends a run before it finished", async () => {
    registerReceiptSyncAuth("owner", async () => "id-token");
    let active = true;
    let finish!: (page: GmailLiveReceiptScanResponse) => void;
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts")
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(emptyPage());
    const first = startBackgroundReceiptSync({ ...session, isCurrent: () => active });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    active = false; // The bridge re-ran for a renewed owner token.
    finish(emptyPage());
    await first;
    await expect(startBackgroundReceiptSync(session)).resolves.toBe("synced");
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("discards a sync the vault locked under and never reports it as synced", async () => {
    registerReceiptSyncAuth("owner", async () => "id-token");
    let finish!: (page: GmailLiveReceiptScanResponse) => void;
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = startBackgroundReceiptSync(session);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    advanceVaultSessionEpoch();
    finish(emptyPage());
    await expect(pending).resolves.toBe("failed");
    await expect(loadReceiptSnapshot(session, "account")).resolves.toBeNull();
  });

  it("resumes an interrupted sync from its saved page in the next vault session instead of treating it as fresh", async () => {
    registerReceiptSyncAuth("owner", async () => "id-token");
    let active = true;
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts")
      .mockResolvedValueOnce({ ...emptyPage(), has_more: true, next_cursor: "page-2-cursor" }).mockImplementationOnce(() => new Promise(() => undefined));
    const first = startBackgroundReceiptSync({ ...session, isCurrent: () => active });
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
    active = false; Resource.retireObsolete("owner"); advanceVaultSessionEpoch();
    await expect(first).resolves.toBe("failed");
    scan.mockResolvedValueOnce(emptyPage());
    // Negative control: the first test shows a finished snapshot under a day old still skips.
    await expect(startBackgroundReceiptSync(session)).resolves.toBe("synced");
    expect(scan.mock.calls[2]![0]).toMatchObject({ cursor: "page-2-cursor", page: 2 });
  });

  it("stops a running receipt sync before Mail disconnects, so its late page never saves", async () => {
    registerReceiptSyncAuth("owner", async () => "id-token");
    let finish!: (page: GmailLiveReceiptScanResponse) => void;
    vi.spyOn(GmailReceiptsService, "scanReceipts").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const connected = { configured: true, connected: true, status: "connected", revoked: false, scope_csv: "", auto_sync_enabled: false } as GmailConnectionStatus;
    vi.spyOn(GmailReceiptsService, "getStatus").mockResolvedValue(connected);
    const pending = startBackgroundReceiptSync(session);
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

  it("warms local encrypted IndexedDB for lastSlot(owner) immediately on unlock so opening Receipts hits memory", async () => {
    const slot = "a".repeat(32);
    const privateMailbox = { accountId: slot, credentialId: "cred-warm-1" };
    localStorage.setItem(`one.mail.slot.v1:${encodeURIComponent("owner")}`, slot);
    expect(lastMailSlot("owner")).toBe(slot);

    // Seed an encrypted v3 snapshot on device, then clear in-memory cache to simulate fresh unlock.
    const scan = vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(emptyPage());
    await Resource.refresh(session, slot, async () => "id-token", { privateMailbox });
    scan.mockClear();
    Resource.clear("owner");
    expect(Resource.peek("owner", slot).hydrated).toBe(false);

    // Warm hydration runs immediately on unlock without any network call.
    const warmed = await warmHydrateReceiptsOnUnlock(session);
    expect(warmed).not.toBeNull();
    expect(Resource.peek("owner", slot).hydrated).toBe(true);
    expect(scan).not.toHaveBeenCalled();

    // Navigating to /one/gmail hits memory directly with zero IndexedDB round trips.
    const idbRead = vi.spyOn(window.indexedDB, "open");
    const cached = await Resource.hydrate(session, slot);
    expect(cached).toEqual(warmed);
    expect(idbRead).not.toHaveBeenCalled();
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

  it("never poisons MailReceiptResourceService.hydrate when warmHydrateReceiptsOnUnlock aborts on slot transition", async () => {
    const slot = "c".repeat(32);
    const privateMailbox = { accountId: slot, credentialId: "cred-race-1" };
    localStorage.setItem(`one.mail.slot.v1:${encodeURIComponent("owner")}`, slot);

    vi.spyOn(GmailReceiptsService, "scanReceipts").mockResolvedValueOnce(emptyPage());
    const seeded = await Resource.refresh(session, slot, async () => "id-token", { privateMailbox });
    Resource.clear("owner");

    // Case A: warm hydration starts, page hydrate joins, then warm hydration's effect cleans up (active1=false).
    const origRead = Durable.read.bind(Durable);
    let releaseRead!: () => void;
    const readSpy = vi.spyOn(Durable, "read").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { releaseRead = resolve; });
      return origRead(...args);
    });
    let warmActive = true;
    const pageActive = true;
    const warmPromise = warmHydrateReceiptsOnUnlock({ ...session, isCurrent: () => warmActive }, null);
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf("function"));
    const pagePromise = Resource.hydrate({ ...session, isCurrent: () => pageActive }, slot);
    warmActive = false; // Bridge effect cleaned up mid-flight
    releaseRead();
    await warmPromise;
    await expect(pagePromise).resolves.toEqual(seeded.snapshot);
    expect(Resource.peek("owner", slot).hydrated).toBe(true);
    expect(Resource.peek("owner", slot).error).toBeNull();

    // Case B: warm hydration starts and goes obsolete BEFORE page hydrate is called -> page hydrate replaces it cleanly.
    Resource.clear("owner");
    let releaseDoomed!: () => void;
    readSpy.mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { releaseDoomed = resolve; });
      return origRead(...args);
    });
    let doomedActive = true;
    const doomedWarm = warmHydrateReceiptsOnUnlock({ ...session, isCurrent: () => doomedActive }, slot);
    await vi.waitFor(() => expect(releaseDoomed).toBeTypeOf("function"));
    doomedActive = false;
    const freshPage = Resource.hydrate({ ...session, isCurrent: () => true }, slot);
    releaseDoomed();
    await doomedWarm;
    await expect(freshPage).resolves.toEqual(seeded.snapshot);
    expect(Resource.peek("owner", slot).error).toBeNull();
  });
});
