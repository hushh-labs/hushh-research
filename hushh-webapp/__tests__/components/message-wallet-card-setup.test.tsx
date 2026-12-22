import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageWalletCardSetup } from "@/components/direct-messages/message-wallet-card-setup";
import { DirectMessageWalletShareDialog } from "@/components/direct-messages/direct-message-share-request-dialogs";
import { WalletService, type WalletCardSummary } from "@/lib/services/wallet-service";
import { WalletCardAccessService } from "@/lib/services/wallet-card-access-service";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { unwindBackLayer } from "@/lib/navigation/back-layers";

const m = vi.hoisted(() => ({ userId: "owner", token: "vault-token", key: "vault-key", unlocked: true, formProps: null as Record<string, unknown> | null }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: m.userId, user: { getIdToken: async () => "test-id-token" } }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: m.key, vaultOwnerToken: m.token, isVaultUnlocked: m.unlocked }) }));
// The shared secure form has its own production validation/lifetime suite.
// Here only its existing submit/cancel contract is replaced with synthetic input.
vi.mock("@/components/wallet/secure-card-add-form", async () => {
  const React = await import("react");
  return { SecureCardAddForm: (props: { onSubmit: (card: unknown) => Promise<void>; onCancel: () => void }) => {
    m.formProps = props;
    const [error, setError] = React.useState<string | null>(null);
    return <div><button onClick={() => { void props.onSubmit({ pan: "4242424242424242", brand: "visa", cardholderName: "Synthetic Owner", expiryMonth: 12, expiryYear: 2030,
      draftId: "11111111-1111-4111-8111-111111111111" }).catch(() => setError("Save failed")); }}>Save test card</button>
      <button onClick={props.onCancel}>Cancel add</button>{error ? <p role="alert">{error}</p> : null}</div>;
  } };
});

const privateCard = { cardId: "card-1", nickname: "Personal Visa", brand: "visa", last4: "4242", expiryMonth: 12, expiryYear: 2030,
  governance: { shareable: false, retention: "forever", updatedAt: "2026-12-01T00:00:00Z" } } as WalletCardSummary;
const allowedCard = { ...privateCard, governance: { ...privateCard.governance!, shareable: true } };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(accept => { resolve = accept; }); return { promise, resolve }; }
function setup(mode: "add" | "configure" = "configure") {
  const props = { peerPersonRef: "peer-1", initialMode: mode, onCancel: vi.fn(), onRetire: vi.fn(), onConfigured: vi.fn() };
  return { props, ...render(<MessageWalletCardSetup {...props} />) };
}
beforeEach(() => {
  m.userId = "owner"; m.token = "vault-token"; m.key = "vault-key"; m.unlocked = true; m.formProps = null;
  publishValidatedAuthSessionOwner("owner");
  vi.spyOn(WalletService, "listCardSummaries").mockResolvedValue([privateCard]);
  vi.spyOn(WalletService, "addCard").mockResolvedValue({ cardId: privateCard.cardId, summary: privateCard, cardholderName: "Synthetic Owner" });
  vi.spyOn(WalletService, "updateCardGovernance").mockResolvedValue(allowedCard.governance);
  vi.spyOn(WalletCardAccessService, "share").mockRejectedValue(new Error("Unexpected send"));
});
afterEach(() => { vi.restoreAllMocks(); publishValidatedAuthSessionOwner(null); });

it("saves a private card, requires explicit opt-in and returns only the confirmed saved ID", async () => {
  const { props } = setup("add");
  expect(m.formProps?.collectSecurityCode).not.toBe(true);
  expect(m.formProps?.backRoute).toBe("/one/messages");
  fireEvent.click(screen.getByRole("button", { name: "Save test card" }));
  await screen.findByRole("button", { name: /Personal Visa/ });
  expect(WalletService.addCard).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner", surface: "chat", source: "messages_wallet_add" }));
  expect(WalletService.updateCardGovernance).not.toHaveBeenCalled();
  expect(props.onConfigured).not.toHaveBeenCalled();
  expect(screen.queryByText("4242424242424242")).not.toBeInTheDocument();
  vi.mocked(WalletService.listCardSummaries).mockResolvedValue([allowedCard]);
  fireEvent.click(screen.getByRole("button", { name: "Allow sharing" }));
  await waitFor(() => expect(props.onConfigured).toHaveBeenCalledExactlyOnceWith("card-1"));
  expect(WalletService.updateCardGovernance).toHaveBeenCalledWith(expect.objectContaining({ cardId: "card-1", governance: { shareable: true }, surface: "chat", source: "messages_wallet_allow_sharing" }));
  expect(WalletCardAccessService.share).not.toHaveBeenCalled();
});

it("does not trust a policy response for a removed or still-private saved card", async () => {
  const { props } = setup();
  await screen.findByRole("button", { name: /Personal Visa/ });
  vi.mocked(WalletService.listCardSummaries).mockResolvedValue([]);
  fireEvent.click(screen.getByRole("button", { name: "Allow sharing" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("no longer available");
  expect(props.onConfigured).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Allow sharing" })).toBeDisabled();
  expect(WalletCardAccessService.share).not.toHaveBeenCalled();
});

it("coalesces configuration taps and permits a failed save retry without auto-sending", async () => {
  const { props } = setup("add");
  vi.mocked(WalletService.addCard).mockRejectedValueOnce(new Error("Temporary write failure"));
  fireEvent.click(screen.getByRole("button", { name: "Save test card" }));
  await screen.findByText("Save failed");
  fireEvent.click(screen.getByRole("button", { name: "Save test card" }));
  await screen.findByRole("button", { name: /Personal Visa/ });
  const write = deferred<typeof allowedCard.governance>();
  vi.mocked(WalletService.updateCardGovernance).mockReturnValueOnce(write.promise);
  vi.mocked(WalletService.listCardSummaries).mockResolvedValue([allowedCard]);
  const allow = screen.getByRole("button", { name: "Allow sharing" });
  fireEvent.click(allow); fireEvent.click(allow);
  expect(WalletService.updateCardGovernance).toHaveBeenCalledTimes(1);
  await act(async () => write.resolve(allowedCard.governance));
  await waitFor(() => expect(props.onConfigured).toHaveBeenCalledTimes(1));
  expect(WalletCardAccessService.share).not.toHaveBeenCalled();
});

it.each(["owner", "vault", "peer", "unmount"])("retires pending Wallet setup across %s changes", async boundary => {
  const { props, rerender, unmount } = setup();
  await screen.findByRole("button", { name: /Personal Visa/ });
  const write = deferred<typeof allowedCard.governance>();
  vi.mocked(WalletService.updateCardGovernance).mockReturnValueOnce(write.promise);
  fireEvent.click(screen.getByRole("button", { name: "Allow sharing" }));
  if (boundary === "owner") act(() => publishValidatedAuthSessionOwner("other-owner"));
  else if (boundary === "vault") act(() => advanceVaultSessionEpoch());
  else if (boundary === "peer") rerender(<MessageWalletCardSetup {...props} peerPersonRef="another-peer" />);
  else unmount();
  await act(async () => write.resolve(allowedCard.governance));
  expect(props.onConfigured).not.toHaveBeenCalled();
  expect(WalletCardAccessService.share).not.toHaveBeenCalled();
  if (boundary !== "unmount") {
    expect(props.onRetire).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Personal Visa/ })).not.toBeInTheDocument();
  }
});

it("uses the existing Back layer to leave configuration without a write", async () => {
  const { props } = setup();
  await screen.findByRole("button", { name: /Personal Visa/ });
  act(() => { expect(unwindBackLayer("/one/messages")).toBe(true); });
  expect(props.onCancel).toHaveBeenCalledTimes(1);
  expect(WalletService.updateCardGovernance).not.toHaveBeenCalled();
});

it.each([0, 1])("opens real Messages setup from an empty share picker (%s private cards)", async count => {
  vi.mocked(WalletService.listCardSummaries).mockResolvedValue(count ? [privateCard] : []);
  const onShared = vi.fn();
  render(<DirectMessageWalletShareDialog open onOpenChange={vi.fn()} peerPersonRef="peer-1" peerDisplayName="Bob" onShared={onShared} />);
  await screen.findByTestId("dm-wallet-share-empty");
  expect(screen.getByRole("button", { name: "Share card" })).toBeDisabled();
  expect(screen.queryByText("Personal Visa")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: count ? "Choose a card" : "Add a card" }));
  expect(await screen.findByRole("dialog", { name: "Set up card sharing" })).toBeVisible();
  if (count) fireEvent.click(await screen.findByRole("button", { name: "Back to cards" }));
  else fireEvent.click(screen.getByRole("button", { name: "Cancel add" }));
  expect(await screen.findByRole("dialog", { name: "Share a Wallet card with Bob" })).toBeVisible();
  expect(onShared).not.toHaveBeenCalled();
  expect(WalletCardAccessService.share).not.toHaveBeenCalled();
});

it("routes host Escape from idle setup back to the same picker and restores focus", async () => {
  const onOpenChange = vi.fn();
  render(<DirectMessageWalletShareDialog open onOpenChange={onOpenChange} peerPersonRef="peer-1" peerDisplayName="Bob" onShared={vi.fn()} />);
  const choose = await screen.findByRole("button", { name: "Choose a card" });
  fireEvent.click(choose);
  const dialog = await screen.findByRole("dialog", { name: "Set up card sharing" });
  await screen.findByRole("button", { name: /Personal Visa/ });
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(await screen.findByRole("dialog", { name: "Share a Wallet card with Bob" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Choose a card" })).toHaveFocus();
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(WalletService.updateCardGovernance).not.toHaveBeenCalled();
});

it.each(["add", "configure"])("consumes host dismissal while the %s write is pending", async mode => {
  const onOpenChange = vi.fn();
  const onShared = vi.fn();
  vi.mocked(WalletService.listCardSummaries).mockResolvedValue(mode === "add" ? [] : [privateCard]);
  const save = deferred<{ cardId: string; summary: WalletCardSummary; cardholderName: string }>();
  const policy = deferred<typeof allowedCard.governance>();
  if (mode === "add") vi.mocked(WalletService.addCard).mockReturnValueOnce(save.promise);
  else vi.mocked(WalletService.updateCardGovernance).mockReturnValueOnce(policy.promise);
  render(<DirectMessageWalletShareDialog open onOpenChange={onOpenChange} peerPersonRef="peer-1" peerDisplayName="Bob" onShared={onShared} />);
  fireEvent.click(await screen.findByRole("button", { name: mode === "add" ? "Add a card" : "Choose a card" }));
  const dialog = await screen.findByRole("dialog", { name: "Set up card sharing" });
  if (mode === "add") fireEvent.click(screen.getByRole("button", { name: "Save test card" }));
  else fireEvent.click(await screen.findByRole("button", { name: "Allow sharing" }));
  fireEvent.keyDown(dialog, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
  expect(screen.getByRole("dialog", { name: "Set up card sharing" })).toBeVisible();
  expect(onOpenChange).not.toHaveBeenCalled();
  if (mode === "add") {
    vi.mocked(WalletService.listCardSummaries).mockResolvedValue([privateCard]);
    await act(async () => save.resolve({ cardId: privateCard.cardId, summary: privateCard, cardholderName: "Synthetic Owner" }));
    expect(await screen.findByRole("button", { name: "Allow sharing" })).toBeEnabled();
    expect(WalletService.updateCardGovernance).not.toHaveBeenCalled();
  } else {
    vi.mocked(WalletService.listCardSummaries).mockResolvedValue([allowedCard]);
    await act(async () => policy.resolve(allowedCard.governance));
    expect(await screen.findByRole("dialog", { name: "Share a Wallet card with Bob" })).toBeVisible();
    expect(await screen.findByTestId("dm-wallet-share-card-card-1")).toBeVisible();
  }
  expect(onShared).not.toHaveBeenCalled();
  expect(WalletCardAccessService.share).not.toHaveBeenCalled();
});
