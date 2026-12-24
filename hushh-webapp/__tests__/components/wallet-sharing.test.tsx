import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WalletSharing } from "@/components/wallet/wallet-sharing";
import { loadWalletSharing } from "@/lib/services/wallet-sharing-service";
const mocks = vi.hoisted(() => ({ push: vi.fn(), approve: vi.fn(), deny: vi.fn(), revoke: vi.fn(), getProfile: vi.fn().mockResolvedValue({ card: null, shareUrl: null }), vaultKey: "test-key" as string | null, user: { uid: "owner", getIdToken: vi.fn().mockResolvedValue("test") } }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: mocks.vaultKey, getVaultOwnerToken: () => "test-owner-token" }) }));
vi.mock("@/lib/services/wallet-card-service", () => ({ WalletCardService: { getCard: mocks.getProfile } }));
vi.mock("@/lib/consent/use-consent-actions", () => ({ useConsentActions: () => ({ handleApprove: mocks.approve, handleDeny: mocks.deny, handleRevoke: mocks.revoke }) }));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { promise: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: mocks.user, userId: mocks.user.uid }) }));
vi.mock("@/lib/services/wallet-sharing-service", async (original) => ({ ...await original<object>(), loadWalletSharing: vi.fn() }));
describe("Wallet Sharing", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("opens a recipient profile without managing their access @feature_connected_profiles", async () => {
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [{ id: "grant", scope: "attr.wallet.summary.*", kind: "active_grant", status: "active", action: "grant", counterpart_type: "person", counterpart_id: "alex", counterpart_label: "Alex" }] });
    const preview = vi.fn(); window.addEventListener("hussh:person-profile-preview", preview);
    try {
      render(<WalletSharing />);
      fireEvent.click(await screen.findByRole("button", { name: "View Alex's profile" }));
      expect(preview.mock.calls[0][0].detail.userId).toBe("alex");
      expect(screen.queryByRole("button", { name: "Revoke access" })).toBeNull();
      expect(mocks.revoke).not.toHaveBeenCalled();
    } finally { window.removeEventListener("hussh:person-profile-preview", preview); }
  });

  it("retains confirmed recipients during background refresh and tab changes", async () => {
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [{ id: "grant", scope: "attr.wallet.summary.*", kind: "active_grant", status: "active", action: "grant", counterpart_type: "person", counterpart_label: "Alex" }] });
    const getHistoryContext = () => null;
    const view = render(<WalletSharing active getHistoryContext={getHistoryContext} />);
    await screen.findByText("Alex");
    expect(screen.getByRole("button", { name: "Manage" })).toBeVisible();
    view.rerender(<WalletSharing active={false} getHistoryContext={getHistoryContext} />);
    view.rerender(<WalletSharing active getHistoryContext={getHistoryContext} />);
    expect(loadWalletSharing).toHaveBeenCalledTimes(1);
    vi.mocked(loadWalletSharing).mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(screen.getByText("Alex")).toBeVisible();
    expect(screen.queryByText("Loading shared access…")).toBeNull();
  });
  it("shows recipients without a second preview or management actions in card details", async () => {
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [{ id: "grant", request_id: "grant", scope: "attr.wallet.summary.*", kind: "active_grant", status: "active", action: "grant", counterpart_type: "person", counterpart_label: "Alex" }] });
    render(<WalletSharing cardDetails />);
    expect(await screen.findByText("Alex")).toBeVisible();
    expect(screen.getByText("These recipients have Wallet-wide access, including this card.")).toBeVisible();
    expect(screen.getByText("Card summary")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
    expect(screen.queryByRole("img", { name: "Agent One Profile" })).toBeNull();
  });
  beforeEach(() => { vi.clearAllMocks(); mocks.vaultKey = "test-key"; mocks.approve.mockResolvedValue(undefined); mocks.deny.mockResolvedValue(undefined); mocks.revoke.mockResolvedValue(undefined); });
  it("does not expose projected identity or load another protected profile in Sharing", async () => {
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [] });
    const profile = { displayName: "Current projected owner", shareUrl: "https://example.com/profile" };
    const view = render(<WalletSharing profile={profile} />);
    await screen.findByText("Not shared with anyone yet.");
    expect(screen.getByText("Not shared with anyone yet.")).toBeVisible();
    expect(screen.queryByText("Current projected owner")).toBeNull();
    expect(screen.queryByRole("img", { name: "Wallet Profile QR code" })).toBeNull();
    mocks.vaultKey = null;
    view.rerender(<WalletSharing profile={profile} />);
    expect(screen.queryByText("Current projected owner")).toBeNull();
    expect(screen.queryByRole("img", { name: "Wallet Profile QR code" })).toBeNull();
    expect(mocks.getProfile).not.toHaveBeenCalled();
  });
  it("shows only recipients and shared information", async () => {
    vi.mocked(loadWalletSharing).mockResolvedValue({
      requests: [{ id: "pending", scope: "attr.wallet.summary.*", kind: "incoming_request", status: "pending", action: "request", counterpart_type: "person", counterpart_label: "Pending person" }],
      grants: [{ id: "grant", request_id: "grant", scope: "attr.wallet.summary.*", kind: "active_grant", status: "active", action: "grant", counterpart_type: "person", counterpart_label: "Alex" }]
    });
    render(<WalletSharing />);
    expect(await screen.findByText("Alex")).toBeVisible();
    expect(screen.getByText("Card summary")).toBeVisible();
    expect(screen.getByRole("button", { name: "Manage" })).toBeVisible();
    expect(screen.queryByText("Pending person")).toBeNull();
    expect(screen.queryByText("WALLET SHARING")).toBeNull();
    expect(screen.queryByRole("region", { name: "Sharing guide" })).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "All access" })).toBeNull();
  });
  it("does not claim nobody has access when the read fails", async () => {
    vi.mocked(loadWalletSharing).mockRejectedValue(new Error("offline"));
    render(<WalletSharing />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(screen.queryByText("Not shared with anyone yet.")).toBeNull();
  });
  it("confirms revocation and targets only the selected grant", async () => {
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [{ id: "grant", request_id: "request-grant", scope: "attr.wallet.summary.*", kind: "active_grant", status: "active", action: "grant", counterpart_type: "person", counterpart_label: "Test recipient" }] });
    render(<WalletSharing />);
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(mocks.revoke).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("attr.wallet.summary.*", "request-grant", { quiet: true }));
  });
  it("blocks changes while locked", async () => {
    mocks.vaultKey = null;
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [{ id: "grant", request_id: "grant", scope: "attr.wallet.secrets.*", kind: "active_grant", status: "active", action: "grant", counterpart_type: "person" }] });
    render(<WalletSharing />);
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    expect(screen.getByRole("button", { name: "Revoke access" })).toBeDisabled();
    expect(mocks.revoke).not.toHaveBeenCalled();
    expect(mocks.getProfile).not.toHaveBeenCalled();
  });

  it("does not carry a revoke confirmation across refresh to another grant", async () => {
    const grant = (id: string) => ({ id, request_id: id, scope: "attr.wallet.summary.*", kind: "active_grant" as const, status: "active", action: "grant", counterpart_type: "person" as const, counterpart_label: id });
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [grant("First"), grant("Second")] });
    render(<WalletSharing />);
    await screen.findByText("First");
    fireEvent.click(screen.getAllByRole("button", { name: "Manage" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(screen.getByRole("alertdialog")).toBeVisible();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    fireEvent.click(screen.getAllByRole("button", { name: "Manage" })[1]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocks.revoke).not.toHaveBeenCalled();
  });
  it("never offers a scope-wide revoke when the request ID is missing", async () => {
    vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [{ id: "grant", scope: "attr.wallet.summary.*", kind: "active_grant", status: "active", action: "grant", counterpart_type: "person" }] });
    render(<WalletSharing />);
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    expect(screen.getByRole("button", { name: "Revoke access" })).toBeDisabled();
  });

  it("shows loading and allows retry after timeout", async () => {
    vi.useFakeTimers();
    try {
      let finishOldRead!: (value: Awaited<ReturnType<typeof loadWalletSharing>>) => void;
      vi.mocked(loadWalletSharing).mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }));
      render(<WalletSharing />);
      expect(screen.getByRole("status")).toHaveTextContent("Loading shared access");
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(screen.getByRole("alert")).toBeVisible();
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
      expect(screen.queryByText("Not shared with anyone yet.")).toBeNull();
      vi.mocked(loadWalletSharing).mockResolvedValue({ requests: [], grants: [] });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
      expect(screen.getByText("Not shared with anyone yet.")).toBeVisible();
      await act(async () => { finishOldRead({ requests: [{ id: "late", scope: "attr.wallet.summary.*", kind: "incoming_request", status: "pending", action: "request", counterpart_type: "person", counterpart_label: "Old response" }], grants: [] }); });
      expect(screen.queryByText("Old response")).toBeNull();
    } finally { vi.useRealTimers(); }
  });
});
