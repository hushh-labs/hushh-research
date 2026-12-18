import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { webcrypto } from "node:crypto";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { clearCachedGmailReceipts } from "@/lib/profile/gmail-receipts-cache";
import { loadReceiptSnapshot } from "@/lib/mail/receipt-store";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { MailReceiptResourceService } from "@/lib/services/mail-receipt-resource-service";
import { SecureDurableResourceService as Durable } from "@/lib/services/secure-durable-resource-service";
import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";
import { GmailReceiptRequestError } from "@/lib/services/gmail-receipts-service";

const fixture = vi.hoisted(() => ({
  user: { uid: "synthetic-owner", getIdToken: vi.fn().mockResolvedValue("synthetic-id-token") },
  capture: vi.fn(), started: vi.fn(), settled: vi.fn(),
  scan: vi.fn(), success: vi.fn(), clearMemory: vi.fn(), completion: 0,
  gmail: { status: { connected: true, configured: true, google_sub: "synthetic-account", receipt_sync_available: true, connection_state: "connected", last_sync_status: "completed" },
    loadingStatus: false, statusError: null, syncRun: null, sync: vi.fn(), refreshStatus: vi.fn(),
    presentation: { isConnected: true, state: "connected", badgeLabel: "Connected" } },
}));
vi.mock("@/lib/observability/product-activity-client", () => ({ captureProductAttempt: fixture.capture }));
vi.mock("next/navigation", () => ({ usePathname: () => "/one/gmail", useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: fixture.user, userId: fixture.user.uid, loading: false }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "12".repeat(32), vaultOwnerToken: "synthetic-owner-token", isVaultUnlocked: true }) }));
vi.mock("@/lib/profile/gmail-connector-store", () => ({ useGmailConnectorStatus: () => fixture.gmail }));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({ usePublishVoiceSurfaceMetadata: () => undefined, useVoiceSurfaceControlTracking: () => ({ activeControlId: null, lastInteractedControlId: null }) }));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({ useLocalOnboardingActionHandler: () => undefined }));
vi.mock("@/lib/capacitor", () => ({ HushhAuth: {} }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ clearMarkdownMemory: fixture.clearMemory }));
vi.mock("sonner", () => ({ toast: { success: fixture.success, error: vi.fn() } }));
vi.mock("@/components/gmail/gmail-receipt-memory-save", () => ({ GmailReceiptMemorySave: (props: { syncCompletion: number }) => { fixture.completion = props.syncCompletion; return null; } }));
vi.mock("@/components/gmail/gmail-information-requests-section", () => ({ default: () => null }));
vi.mock("@/components/gmail/gmail-verification-onboarding", () => ({ GmailVerificationOnboarding: () => null }));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({ VaultUnlockDialog: () => null }));
vi.mock("@/lib/services/gmail-receipts-service", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/services/gmail-receipts-service")>();
  return { ...original, GmailReceiptsService: { ...original.GmailReceiptsService, scanReceipts: fixture.scan } };
});
import GmailReceiptsPage from "@/components/gmail/gmail-receipts-page";
const session = { userId: "synthetic-owner", vaultKey: "12".repeat(32), vaultOwnerToken: "synthetic-owner-token" };
const account = "synthetic-account";
const receipt: ReceiptListItem = { id: 1, source_id: "synthetic-source", receipt_key: "synthetic-source", source_kind: "gmail_live", gmail_message_id: "synthetic-message", merchant_name: "Plaid", merchant_domain: "plaid.com", category: "Software & Subscriptions", category_confidence: 1,
  transaction_date: "October 9, 2026", attention_date: "October 18", attention_state: "coming_up", attention_reason: "renewal_due", amount: 10, amount_decimal: "10.00", currency: "USD", status: "paid", document_kind: "receipt", event_type: "purchase" };
const response = (items: ReceiptListItem[]) => ({ items: items.map(item => ({ ...item, event_id: Math.abs([...String(item.source_id)].reduce((n, char) => Math.imul(n, 31) + char.charCodeAt(0) | 0, 1)).toString(16).padStart(8, "0").repeat(8) })), page: 1, has_more: false, next_cursor: null, coverage: { max_pages: 50, reached_limit: false, listed_count: items.length } });
const open = () => render(<GmailReceiptsPage initialWorkspace="receipts" forceWorkspace="receipts" />);
let syncEntries = 0;
const sync = async () => {
  if (syncEntries++ === 0) { await waitFor(() => expect(fixture.scan).toHaveBeenCalled()); return; }
  const before = fixture.scan.mock.calls.length;
  const retry = screen.queryByRole("button", { name: "Try again" });
  if (retry) fireEvent.click(retry);
  else {
    const next = Date.now() + 6 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(next);
    fireEvent(document, new Event("visibilitychange"));
  }
  await waitFor(() => expect(fixture.scan.mock.calls.length).toBeGreaterThan(before));
};
// Real encrypted IndexedDB writes need a bounded wait on shared CI runners.
beforeEach(() => {
  syncEntries = 0; vi.useRealTimers();
  configure({ asyncUtilTimeout: 10000 });
  vi.restoreAllMocks(); fixture.scan.mockReset(); fixture.success.mockClear(); fixture.clearMemory.mockClear(); fixture.completion = 0;
  fixture.capture.mockReset().mockReturnValue({ started: fixture.started, settled: fixture.settled });
  fixture.started.mockClear(); fixture.settled.mockClear();
  publishValidatedAuthSessionOwner(session.userId); clearCachedGmailReceipts(session.userId);
  Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
  window.sessionStorage.clear();
});
afterEach(async () => {
  cleanup(); clearCachedGmailReceipts(session.userId);
  // Reset lazily clears markdown memory; let that real import finish before
  // Vitest tears down this file's environment and restores its dependencies.
  await vi.dynamicImportSettled();
  vi.restoreAllMocks(); vi.useRealTimers();
  configure({ asyncUtilTimeout: 1000 });
});

describe("syncing when Mail opens", () => {
  it("reads new mail in the background even when the Receipts tab is never opened", async () => {
    fixture.scan.mockResolvedValue(response([receipt]));
    render(<GmailReceiptsPage initialWorkspace="overview" forceWorkspace="overview" />);
    await waitFor(() => expect(fixture.scan).toHaveBeenCalled());
    expect(screen.queryByRole("tab", { name: "All receipts" })).toBeNull();
  }, 30000);
});

describe("manual saved receipt restore activity", () => {
  const unavailable = () => new DurableResourceError("storage_unavailable", "version", "Synthetic local storage failure");

  async function retryRestore() {
    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveTextContent("Saved receipts couldn’t be opened"));
    expect(fixture.capture).not.toHaveBeenCalled();
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry).toHaveAttribute("data-voice-action-id", "profile.gmail.restore_saved_receipts");
    fireEvent.click(retry);
  }

  it("reports one manual restore only after the current encrypted snapshot opens", async () => {
    fixture.scan.mockResolvedValue(response([receipt]));
    const view = open(); await sync(); await waitFor(() => expect(fixture.completion).toBe(1));
    view.unmount(); clearCachedGmailReceipts(session.userId);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const hydrate = MailReceiptResourceService.hydrate.bind(MailReceiptResourceService);
    vi.spyOn(MailReceiptResourceService, "hydrate").mockRejectedValueOnce(unavailable())
      .mockImplementationOnce(async (...args) => { await gate; return hydrate(...args); });
    open(); await retryRestore();
    expect(fixture.capture.mock.calls).toEqual([["profile.gmail.restore_saved_receipts", session.userId]]);
    expect(fixture.started).toHaveBeenCalledOnce();
    expect(fixture.settled).not.toHaveBeenCalled();
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible());
    expect(fixture.settled.mock.calls).toEqual([["returned"]]);
    expect(fixture.capture).toHaveBeenCalledOnce();
  }, 30000);

  it.each([
    ["known storage failure", unavailable, "failed"],
    ["paused restore", () => new DOMException("Synthetic deadline", "AbortError"), null],
  ] as const)("handles %s without starting another scan", async (_description, makeError, outcome) => {
    let rejectRestore!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => { rejectRestore = reject; });
    vi.spyOn(MailReceiptResourceService, "hydrate").mockRejectedValueOnce(unavailable()).mockReturnValueOnce(pending);
    open(); await retryRestore();
    expect(fixture.started).toHaveBeenCalledOnce();
    expect(fixture.settled).not.toHaveBeenCalled();
    await act(async () => { rejectRestore(makeError()); });
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(fixture.settled.mock.calls).toEqual(outcome ? [[outcome]] : []);
    expect(fixture.scan).not.toHaveBeenCalled();
  });

  it("does not report a restore when no saved snapshot is available", async () => {
    fixture.scan.mockResolvedValue(response([]));
    vi.spyOn(MailReceiptResourceService, "hydrate").mockRejectedValueOnce(unavailable()).mockResolvedValueOnce(null);
    open(); await retryRestore();
    await waitFor(() => expect(fixture.scan).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"));
    expect(fixture.started).toHaveBeenCalledOnce();
    expect(fixture.settled).not.toHaveBeenCalled();
    expect(fixture.capture).toHaveBeenCalledOnce();
  });

  it("does not settle an earlier vault epoch after credentials rotate", async () => {
    let rejectRestore!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => { rejectRestore = reject; });
    vi.spyOn(MailReceiptResourceService, "hydrate").mockRejectedValueOnce(unavailable()).mockReturnValueOnce(pending);
    open(); await retryRestore();
    expect(fixture.started).toHaveBeenCalledOnce();
    await act(async () => { advanceVaultSessionEpoch(); rejectRestore(unavailable()); });
    expect(fixture.settled).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("leaves a late rejection after unmount without a terminal outcome", async () => {
    let rejectRestore!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => { rejectRestore = reject; });
    vi.spyOn(MailReceiptResourceService, "hydrate").mockRejectedValueOnce(unavailable()).mockReturnValueOnce(pending);
    const view = open(); await retryRestore();
    expect(fixture.started).toHaveBeenCalledOnce();
    view.unmount();
    await act(async () => { rejectRestore(unavailable()); });
    expect(fixture.settled).not.toHaveBeenCalled();
    expect(fixture.scan).not.toHaveBeenCalled();
  });
});

describe("receipt sync durable completion", () => {
  it.each([false, true])("shows each restored-refresh page immediately, dedupes saved groups and keeps the durable snapshot on failure (new saved event=%s)", async newSavedEvent => {
    const purchase = { ...receipt, order_id: "SHARED-ORDER" };
    const fulfillment = { ...purchase, id: 2, source_id: "saved-shipping", receipt_key: "saved-shipping",
      gmail_message_id: "saved-shipping", event_type: "fulfillment" as const, document_kind: "fulfillment" as const };
    const old = { ...receipt, id: 3, source_id: "old-udemy", receipt_key: "old-udemy", merchant_name: "Udemy", merchant_domain: "udemy.com" };
    fixture.scan.mockResolvedValueOnce(response([purchase, fulfillment, old]));
    let view = open(); await sync(); await waitFor(() => expect(fixture.completion).toBe(1));
    const baseline = await loadReceiptSnapshot(session, account);
    view.unmount(); clearCachedGmailReceipts(session.userId); view = open();
    await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible());
    const completion = fixture.completion;
    let rejectPage!: (reason: unknown) => void;
    const second = new Promise((_, reject) => { rejectPage = reject; });
    const fresh = { ...receipt, id: 4, source_id: "new-amazon", receipt_key: "new-amazon", merchant_name: "Amazon", merchant_domain: "amazon.com" };
    fixture.scan.mockReset();
    const savedEvent = newSavedEvent ? { ...fulfillment, id: 5, source_id: "new-shipping", receipt_key: "new-shipping", gmail_message_id: "new-shipping" } : purchase;
    const refund = { ...purchase, id: 6, source_id: "new-refund", receipt_key: "new-refund", gmail_message_id: "new-refund", event_type: "refund" as const, status: "refunded" as const };
    fixture.scan.mockResolvedValueOnce({ ...response([savedEvent, fresh, ...(newSavedEvent ? [refund] : [])]), has_more: true, next_cursor: "synthetic-next-page" })
      .mockReturnValueOnce(second);
    await sync();
    await waitFor(() => expect(screen.getByText("Amazon")).toBeVisible());
    expect(screen.getAllByText("Plaid")).toHaveLength(newSavedEvent ? 2 : 1);
    expect(screen.getByText("Udemy")).toBeVisible();
    expect(screen.getAllByTestId("receipt-row")).toHaveLength(newSavedEvent ? 4 : 3);
    expect(screen.queryByLabelText("Loading receipts")).toBeNull();
    expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "true");
    expect(fixture.completion).toBe(completion);
    expect(screen.getByTestId("receipt-sync-toolbar")).toHaveTextContent(newSavedEvent ? "3 mail messages checked · 3 receipts found" : "2 mail messages checked · 2 receipts found");
    await waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(2));
    const progress = await loadReceiptSnapshot(session, account);
    expect(progress!.revision).toBeGreaterThan(baseline!.revision);
    expect(progress!.value.sync).toMatchObject({ checkpoint: baseline!.value.sync!.checkpoint, pending: { page: 1, cursor: "synthetic-next-page" } });
    await act(async () => { rejectPage(new GmailReceiptRequestError("unavailable", 503, "GMAIL_RECEIPT_EXTRACTION_INVALID", false)); });
    await waitFor(() => expect(screen.getByText("Mail couldn’t update. Saved receipts were kept.")).toBeVisible());
    expect(fixture.scan).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Amazon")).toBeVisible();
    expect(screen.getAllByText("Plaid")).toHaveLength(newSavedEvent ? 2 : 1);
    expect(await loadReceiptSnapshot(session, account)).toEqual(progress);
    view.unmount(); clearCachedGmailReceipts(session.userId); open();
    await waitFor(() => expect(screen.getAllByText("Plaid")[0]).toBeVisible());
    expect(screen.getByText("Udemy")).toBeVisible();
    expect(screen.getByText("Amazon")).toBeVisible();
  }, 30000);

  it("reproduces printed-date UAT failure and waits for real encrypted read-back before completing, then restores on remount", async () => {
    fixture.scan.mockResolvedValue(response([receipt]));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = crypto.subtle.decrypt.bind(crypto.subtle);
    const decrypt = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => { await gate; return original(...args); });
    const view = open(); await sync();
    await waitFor(() => expect(decrypt).toHaveBeenCalled());
    expect(fixture.completion).toBe(0); expect(fixture.success).not.toHaveBeenCalled();
    expect(screen.queryByText("Plaid")).toBeNull();
    expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "true");
    await act(async () => { release(); });
    await waitFor(() => expect(fixture.completion).toBe(1));
    expect(screen.queryByText(/couldn't be saved/)).not.toBeInTheDocument();
    expect(await loadReceiptSnapshot(session, account)).toMatchObject({ revision: 1, value: { rows: [{ merchant: "Plaid", transaction_date: "October 9, 2026", attention_date: "October 18" }] } });
    view.unmount(); clearCachedGmailReceipts(session.userId); open();
    await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible());
    expect(fixture.scan).toHaveBeenCalledOnce();
  }, 30000);
  it.each(["GMAIL_RECEIPT_CONTRACT_MISMATCH", "GMAIL_RECEIPT_EXTRACTION_INVALID",
    "GMAIL_RECEIPT_EXTRACTION_UNVERIFIED"])("permanent %s refresh makes one attempt and keeps saved rows", async code => {
    fixture.scan.mockResolvedValueOnce(response([receipt]));
    const view = open(); await sync(); await waitFor(() => expect(fixture.completion).toBe(1));
    const baseline = await loadReceiptSnapshot(session, account);
    fixture.scan.mockClear();
    fixture.scan.mockRejectedValue(new GmailReceiptRequestError("invalid", 500, code, false));
    await sync();
    await waitFor(() => expect(screen.getByText("Mail couldn’t update. Saved receipts were kept.")).toBeVisible());
    expect(fixture.scan).toHaveBeenCalledOnce();
    expect(screen.getByText("Plaid")).toBeVisible();
    expect(screen.queryByLabelText("Loading receipts")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(await loadReceiptSnapshot(session, account)).toEqual(baseline);
    view.unmount(); clearCachedGmailReceipts(session.userId); open();
    await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible());
    expect(fixture.scan).toHaveBeenCalledOnce();
  }, 30000);

  it.each([false, true])("failed refresh preserves rows and the previous snapshot (restored=%s)", async restored => {
    fixture.scan.mockResolvedValue(response([receipt]));
    let view = open(); await sync(); await waitFor(() => expect(fixture.completion).toBe(1));
    const baseline = await loadReceiptSnapshot(session, account);
    if (restored) { view.unmount(); clearCachedGmailReceipts(session.userId); view = open(); await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible()); }
    const completion = fixture.completion; fixture.success.mockClear();
    fixture.scan.mockResolvedValue(response([{ ...receipt, source_id: "new-source", receipt_key: "new-source", merchant_name: "Udemy", amount: 99 }]));
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(originalDecrypt).mockRejectedValueOnce(new DOMException("synthetic", "OperationError"));
    await sync();
    await waitFor(() => expect(screen.getByText("Mail couldn’t update. Saved receipts were kept.")).toBeVisible());
    expect(fixture.completion).toBe(completion); expect(fixture.success).not.toHaveBeenCalled();
    if (restored) expect(screen.getByText("Plaid")).toBeVisible();
    expect(await loadReceiptSnapshot(session, account)).toEqual(baseline);
    view.unmount(); clearCachedGmailReceipts(session.userId); open();
    await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible());
  }, 30000);
  it.each([false, true])("an empty successful scan keeps good rows and their verified snapshot (restored=%s)", async restored => {
    fixture.scan.mockResolvedValue(response([receipt]));
    let view = open(); await sync(); await waitFor(() => expect(fixture.completion).toBe(1));
    const baseline = await loadReceiptSnapshot(session, account);
    if (restored) { view.unmount(); clearCachedGmailReceipts(session.userId); view = open(); await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible()); }
    const completion = fixture.completion; fixture.success.mockClear();
    fixture.scan.mockResolvedValue({ ...response([]), sync_mode: "incremental", checkpoint: "grc1_" + "b".repeat(40) });
    await sync();
    await waitFor(() => expect(fixture.completion).toBe(completion + 1));
    expect(screen.getByText("Plaid")).toBeVisible();
    expect(fixture.completion).toBe(completion + 1); expect(fixture.success).not.toHaveBeenCalled();
    const updated = await loadReceiptSnapshot(session, account);
    expect(updated!.revision).toBeGreaterThan(baseline!.revision);
    expect(updated!.value.sync!.checkpoint).toBe("grc1_" + "b".repeat(40));
    view.unmount(); clearCachedGmailReceipts(session.userId); open();
    await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible());
    expect(fixture.scan).toHaveBeenCalledTimes(2);
  }, 30000);
  it("a provider failure after a partial refresh keeps the previous verified snapshot", async () => {
    fixture.scan.mockResolvedValueOnce(response([receipt]));
    open(); await sync(); await waitFor(() => expect(fixture.completion).toBe(1));
    const baseline = await loadReceiptSnapshot(session, account);
    fixture.scan.mockResolvedValueOnce({ ...response([{ ...receipt, source_id: "partial-source", receipt_key: "partial-source" }]), has_more: true, next_cursor: "synthetic-cursor" });
    fixture.scan.mockRejectedValueOnce(new Error("synthetic provider unavailable"));
    await sync();
    await waitFor(() => expect(screen.getByText("Mail couldn’t update. Saved receipts were kept.")).toBeVisible());
    expect(fixture.completion).toBe(1);
    const progress = await loadReceiptSnapshot(session, account);
    expect(progress!.revision).toBeGreaterThan(baseline!.revision);
    expect(progress!.value.sync).toMatchObject({ checkpoint: baseline!.value.sync!.checkpoint, pending: { page: 1, cursor: "synthetic-cursor" } });
  }, 30000);
  it("a stale pre-Reset read-back failure cannot mark the next scan as failed", async () => {
    fixture.scan.mockResolvedValueOnce(response([receipt]));
    let releaseOld!: () => void;
    const gate = new Promise<void>(resolve => { releaseOld = resolve; });
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const decrypt = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => { await gate; return originalDecrypt(...args); });
    open(); await sync(); await waitFor(() => expect(decrypt).toHaveBeenCalled());
    await act(async () => { await Durable.purgeUser(session.userId); });
    await waitFor(() => expect(fixture.clearMemory).toHaveBeenCalledExactlyOnceWith(session.userId));
    await act(async () => { releaseOld(); });
    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"));
    expect(screen.queryByText(/couldn't be saved/)).not.toBeInTheDocument();
    let finishNew!: (value: ReturnType<typeof response>) => void;
    fixture.scan.mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    await sync(); await waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(2));
    await act(async () => { finishNew(response([receipt])); });
    await waitFor(() => expect(fixture.completion).toBe(1));
    expect(fixture.success).not.toHaveBeenCalled();
    expect(screen.queryByText(/couldn't be saved/)).not.toBeInTheDocument();
    expect(await loadReceiptSnapshot(session, account)).toMatchObject({ generation: 1, revision: 1 });
  }, 30000);
  it("Reset fences a scan already waiting on the provider", async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    fixture.scan.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    open(); await sync(); await waitFor(() => expect(fixture.scan).toHaveBeenCalled());
    await act(async () => { await Durable.purgeUser(session.userId); finish(response([receipt])); });
    await waitFor(() => expect(fixture.clearMemory).toHaveBeenCalledExactlyOnceWith(session.userId));
    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"));
    expect(screen.queryByText("Plaid")).not.toBeInTheDocument(); expect(fixture.completion).toBe(0);
    expect(await loadReceiptSnapshot(session, account)).toBeNull();
  }, 30000);
});


it("quietly catches up from the 22nd on a 24th return, preserving receipts, focus and completed authority", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-22T12:00:00Z"));
  const checkpoint = "grc1_" + "a".repeat(40);
  fixture.scan.mockResolvedValueOnce({ ...response([receipt]), checkpoint });
  let view = open(); await sync(); await waitFor(() => expect(fixture.completion).toBe(1));
  expect(screen.queryByRole("button", { name: /Start sync|Refresh/ })).toBeNull();
  view.unmount(); clearCachedGmailReceipts(session.userId); fixture.success.mockClear();
  vi.setSystemTime(new Date("2026-10-24T12:00:00Z"));
  let finish!: (value: ReturnType<typeof response> & { checkpoint: string; sync_mode: string }) => void;
  fixture.scan.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  view = open();
  await waitFor(() => expect(screen.getByText("Plaid")).toBeVisible());
  await waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId("receipt-sync-hero")).toBeNull();
  expect(screen.queryByLabelText("Loading receipts")).toBeNull();
  expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "true");
  expect(fixture.scan.mock.calls[1][0]).toMatchObject({ checkpoint, accountKey: account, incremental: true });
  const oldRow = screen.getByText("Plaid").closest("li");
  const search = screen.getByRole("searchbox"); search.focus();
  await act(async () => { finish({ ...response([{ ...receipt, id: 2, source_id: "new-amazon", receipt_key: "new-amazon", merchant_name: "Amazon", merchant_domain: "amazon.com" }]), sync_mode: "delta", checkpoint: "grc1_" + "b".repeat(40) }); });
  await waitFor(() => expect(screen.getByText("Amazon")).toBeVisible());
  await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"));
  expect(screen.getByText("Plaid").closest("li")).toBe(oldRow);
  expect(search).toHaveFocus(); expect(fixture.success).not.toHaveBeenCalled();
  expect((await loadReceiptSnapshot(session, account))?.value.rows).toHaveLength(2);
  view.unmount(); clearCachedGmailReceipts(session.userId); open();
  await waitFor(() => expect(screen.getByText("Amazon")).toBeVisible());
  expect(screen.getByText("Plaid")).toBeVisible();
}, 30000);

it("pipelines Page 3 fetch concurrently with Page 2 commit while preserving strict revision order", async () => {
  const p1Item = { ...receipt, id: 1, source_id: "pipe-1", receipt_key: "pipe-1", merchant_name: "Plaid", merchant_domain: "plaid.com" };
  const p2Item = { ...receipt, id: 2, source_id: "pipe-2", receipt_key: "pipe-2", merchant_name: "Amazon", merchant_domain: "amazon.com" };
  const p3Item = { ...receipt, id: 3, source_id: "pipe-3", receipt_key: "pipe-3", merchant_name: "Udemy", merchant_domain: "udemy.com" };
  const finalCheckpoint = "grc1_" + "c".repeat(40);

  let releasePage2Encrypt!: () => void;
  const page2EncryptGate = new Promise<void>(resolve => { releasePage2Encrypt = resolve; });
  const originalEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  let encryptCalls = 0;
  vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
    encryptCalls += 1;
    if (encryptCalls === 2) await page2EncryptGate;
    return originalEncrypt(...args);
  });

  fixture.scan
    .mockResolvedValueOnce({ ...response([p1Item]), page: 1, has_more: true, next_cursor: "cursor-p2" })
    .mockResolvedValueOnce({ ...response([p2Item]), page: 2, has_more: true, next_cursor: "cursor-p3" })
    .mockResolvedValueOnce({ ...response([p3Item]), page: 3, has_more: false, next_cursor: null, checkpoint: finalCheckpoint });

  open();
  await sync();
  // Page 3 fetch begins while Page 2's AES-GCM write is still gated in-flight.
  await waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(3));
  expect(fixture.completion).toBe(0);

  await act(async () => { releasePage2Encrypt(); });
  await waitFor(() => expect(fixture.completion).toBe(1));
  const saved = await loadReceiptSnapshot(session, account);
  expect(saved?.revision).toBe(3);
  expect(saved?.value.sync?.checkpoint).toBe(finalCheckpoint);
  expect(saved?.value.rows.map(row => row.merchant).sort()).toEqual(["Amazon", "Plaid", "Udemy"]);
}, 30000);
