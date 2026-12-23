import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { webcrypto } from "node:crypto";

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
import { ReceiptDeviceSyncBridge } from "@/lib/mail/receipt-device-sync-bridge";

beforeEach(() => {
  fixture.scan.mockReset();
  Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
  window.sessionStorage.clear();
});
afterEach(async () => { cleanup(); await vi.dynamicImportSettled(); });

// Receipts are shelved: reading them was most of what Mail spent on AI.
it.each(["overview", "inbox", "followups", "receipts"] as const)("reads no receipts when the vault opens and Mail opens on %s", async (workspace) => {
  render(<><ReceiptDeviceSyncBridge /><GmailReceiptsPage forceWorkspace={workspace} /></>);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  fireEvent(document, new Event("visibilitychange"));
  fireEvent(window, new Event("online"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(fixture.scan).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: /receipts/i })).toBeNull();
});

it("finishes Mail setup without reading receipts", async () => {
  const finish = vi.fn();
  render(<GmailReceiptsPage journeyVariant="onboarding" onFinishSetup={finish} onSkipSetup={vi.fn()} />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  fireEvent.click(screen.getByRole("button", { name: "Finish Mail setup" }));
  expect(finish).toHaveBeenCalledOnce();
  expect(fixture.scan).not.toHaveBeenCalled();
  expect(screen.queryByText(/receipts/i)).toBeNull();
});
