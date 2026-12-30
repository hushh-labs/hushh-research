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
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: fixture.user, userId: fixture.user.uid, isAuthenticated: true, loading: false }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "12".repeat(32), vaultOwnerToken: "synthetic-owner-token", isVaultUnlocked: true, ownerTokenStatus: "valid" }) }));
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
import * as sessions from "@/lib/mail/private-mail-session";
import GmailReceiptsPage from "@/components/gmail/gmail-receipts-page";
import { ReceiptDeviceSyncBridge } from "@/lib/mail/receipt-device-sync-bridge";

beforeEach(() => {
  fixture.scan.mockReset();
  Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
  window.sessionStorage.clear();
});
afterEach(async () => { cleanup(); await vi.dynamicImportSettled(); });

// Reading receipts with AI was most of what Mail spent. The Receipts list adds them up by rules instead.
it.each(["overview", "inbox", "followups", "receipts"] as const)("reads no receipts when the vault opens and Mail opens on %s", async (workspace) => {
  render(<><ReceiptDeviceSyncBridge /><GmailReceiptsPage forceWorkspace={workspace} /></>);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  fireEvent(document, new Event("visibilitychange"));
  fireEvent(window, new Event("online"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(fixture.scan).not.toHaveBeenCalled();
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

it("never paints a private display copy while mailbox and dismissal decisions are unresolved", () => {
  const session = vi.spyOn(sessions, "usePrivateMailSession").mockReturnValue({
    owner: fixture.user.uid, resolving: true, private: false, decisionsReady: false,
    accounts: [], displayAccounts: [], lanes: [], selected: null,
    displayBrief: { attention: [], updates: [{ id: "removed", title: "Dismissed update" }] },
  } as unknown as ReturnType<typeof sessions.usePrivateMailSession>);
  try {
    render(<GmailReceiptsPage forceWorkspace="overview" />);
    expect(screen.queryByText("Dismissed update")).toBeNull();
  } finally {
    session.mockRestore();
  }
});

it.each([["overview", "Reply today"], ["followups", "Waiting for a reply"]] as const)(
  "keeps live cards and a choices retry on %s after Tasks fails",
  async (workspace, title) => {
    const selected = { accountId: "acct", credentialId: "cred", email: "synthetic@example.test", capabilities: { read: true } };
    const retryChoices = vi.fn();
    const card = (id: string, kind: string, title: string) => ({
      id, kind, title, reason: "Open request", person: "Sender", obligations: [], evidence: [],
      action: { sourceId: id, kind: "open" },
    });
    const state = {
      owner: fixture.user.uid, private: true, selected, accounts: [selected], shown: ["acct"],
      unavailable: [], lanes: [], readableLanes: [], mailItems: [], attentionCounts: {},
      decisionsReady: false, decisionsFailed: true, retryChoices, briefUpdating: false,
      savedTasks: Promise.resolve({ tasks: [] }),
      brief: {
        account: "acct", generatedAt: "2026-12-29T09:00:00.000Z", coverage: { messages: 2, windowDays: 7 },
        attention: [card("one", "reply", "Reply today"), card("two", "follow_up", "Waiting for a reply")],
        updates: [], reminders: [],
      },
    } as unknown as NonNullable<ReturnType<typeof sessions.usePrivateMailSession>>;
    const session = vi.spyOn(sessions, "usePrivateMailSession").mockReturnValue(state);
    try {
      const page = () => <GmailReceiptsPage forceWorkspace={workspace} />;
      const view = render(page());
      const card = screen.getByText(title);
      expect(card).toBeVisible();
      const warning = screen.getByText(/could not read your saved choices/i);
      expect.soft(warning).toHaveTextContent(/may (show|appear) again/i);
      expect.soft(card.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect.soft(retryChoices).toHaveBeenCalledOnce();
      session.mockReturnValue({ ...state, decisionsRetrying: true });
      await act(async () => view.rerender(page()));
      expect.soft(screen.queryByRole("button", { name: /trying again/i })).toBeTruthy();
      if (workspace === "followups") {
        session.mockReturnValue({ ...state, brief: { ...state.brief!, attention: [] } });
        await act(async () => view.rerender(page()));
        expect(screen.queryByText(/Nothing is waiting on someone else/)).toBeNull();
      }
    } finally {
      session.mockRestore();
    }
  },
);

it("offers Connect when the default reports disconnected while the empty mailbox list loads", async () => {
  const { primeConnectorStatus, clearConnectorStatus } = await vi.importActual<typeof import("@/lib/profile/gmail-connector-store")>("@/lib/profile/gmail-connector-store");
  const placement = vi.spyOn(await import("@/lib/services/private-agent-specialist-chat"), "ownerContentIsPrivate").mockResolvedValue(true);
  let finish!: () => void;
  const accounts = vi.spyOn(await import("@/lib/services/private-google-connections"), "privateMailAccounts")
    .mockImplementation(() => new Promise(resolve => { finish = () => resolve([]); }));
  try {
    await act(async () => {
      render(<sessions.PrivateMailSessionProvider><GmailReceiptsPage forceWorkspace="overview" /></sessions.PrivateMailSessionProvider>);
    });
    expect(accounts).toHaveBeenCalledOnce();
    await act(async () => {
      primeConnectorStatus({ userId: fixture.user.uid, source: "status", status: {
        configured: true, connected: false, status: "disconnected", scope_csv: "",
        auto_sync_enabled: false, revoked: false, last_sync_status: "idle",
      } });
      finish();
    });
    expect(screen.getByText(/Connect a Google account/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add account" })).toBeEnabled();
  } finally {
    clearConnectorStatus(fixture.user.uid);
    accounts.mockRestore();
    placement.mockRestore();
  }
});
