import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: { loading: false, phoneNumber: "+919876543210", user: { uid: "owner-a", displayName: "Ankit Kumar Singh", email: "ankit@example.com", phoneNumber: null, photoURL: null } as { uid: string; displayName: string; email: string; phoneNumber: null; photoURL: null } | null },
  vault: { isVaultUnlocked: true, vaultOwnerToken: "owner-token" },
  ensure: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ ...mocks.auth, userId: mocks.auth.user?.uid ?? null }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => mocks.vault }));
vi.mock("@/lib/services/wallet-card-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/wallet-card-service")>(),
  WalletCardService: { ensureCard: mocks.ensure },
}));

import { WalletProfileBootstrap } from "@/components/wallet-card/wallet-profile-bootstrap";
import {
  beginForegroundChatPriority,
  resetForegroundChatPriorityForTests,
} from "@/lib/agent/foreground-chat-priority";

describe("Wallet Profile automatic provisioning", () => {
  const originalWalletFlag = process.env.NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED = "true";
    resetForegroundChatPriorityForTests();
    mocks.auth.loading = false;
    mocks.auth.user = { uid: "owner-a", displayName: "Ankit Kumar Singh", email: "ankit@example.com", phoneNumber: null, photoURL: null };
    mocks.vault.isVaultUnlocked = true;
    mocks.ensure.mockReset().mockResolvedValue({});
  });
  afterEach(() => {
    if (originalWalletFlag === undefined) delete process.env.NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED;
    else process.env.NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED = originalWalletFlag;
    cleanup();
    resetForegroundChatPriorityForTests();
    vi.useRealTimers();
    delete window.__HUSHH_NATIVE_TEST__;
  });

  it("skips wallet-card ensure requests when NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED is off", async () => {
    delete process.env.NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED;
    render(<WalletProfileBootstrap />);
    await act(async () => {});
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it("defers optional provisioning until the foreground chat settles", async () => {
    const release = beginForegroundChatPriority();
    render(<WalletProfileBootstrap />);
    expect(mocks.ensure).not.toHaveBeenCalled();

    act(() => release());
    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledTimes(1));
  });

  it.each(["read_only", "preparation_only", "bounded_mutation"] as const)(
    "does not provision in a %s reviewer session, including recovery events",
    async (reviewerMutationPolicy) => {
      vi.useFakeTimers();
      window.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy };
      render(<WalletProfileBootstrap />);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(mocks.ensure).not.toHaveBeenCalled();
    },
  );

  it("retains provisioning for a mutation-authorized reviewer session", async () => {
    window.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "mutation_authorized" };
    render(<WalletProfileBootstrap />);
    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledTimes(1));
  });

  it("creates from current account basics without opening Wallet", async () => {
    const view = render(<WalletProfileBootstrap />);
    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledTimes(1));
    expect(mocks.ensure).toHaveBeenCalledWith(expect.objectContaining({
      userId: "owner-a", vaultOwnerToken: "owner-token",
      payload: expect.objectContaining({ full_name: "Ankit Kumar Singh", email: "ankit@example.com", phone: "+919876543210" }),
    }));
    await act(async () => {});
    view.rerender(<WalletProfileBootstrap />);
    window.dispatchEvent(new Event("focus"));
    expect(mocks.ensure).toHaveBeenCalledTimes(1);
  });

  it("waits for owner authority and provisions returning users after unlock", async () => {
    mocks.vault.isVaultUnlocked = false;
    const view = render(<WalletProfileBootstrap />);
    expect(mocks.ensure).not.toHaveBeenCalled();
    mocks.vault.isVaultUnlocked = true;
    view.rerender(<WalletProfileBootstrap />);
    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledTimes(1));
  });

  it("cancels the previous owner's scheduled retry on account switch", async () => {
    vi.useFakeTimers();
    mocks.ensure.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    const view = render(<WalletProfileBootstrap />);
    await act(async () => {});
    mocks.auth.user = { ...mocks.auth.user!, uid: "owner-b" };
    view.rerender(<WalletProfileBootstrap />);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(mocks.ensure.mock.calls.map(([args]) => args.userId)).toEqual(["owner-a", "owner-b"]);
  });
});
