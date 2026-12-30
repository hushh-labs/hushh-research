import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const mocks = vi.hoisted(() => ({
  prepareReset: vi.fn(),
  resetAccount: vi.fn(),
  readReset: vi.fn(),
  readVaultPlaidTokens: vi.fn(),
  clearSecrets: vi.fn(),
  clearForUser: vi.fn(),
  checkVault: vi.fn(),
}));

vi.mock("@/lib/services/account-service", () => ({
  AccountService: {
    prepareReset: mocks.prepareReset,
    resetAccount: mocks.resetAccount,
    readReset: mocks.readReset,
  },
}));
vi.mock("@/lib/finance/plaid-vault/vault-sync", () => ({
  readVaultPlaidTokens: mocks.readVaultPlaidTokens,
}));
vi.mock("@/lib/services/user-local-state-service", () => ({
  UserLocalStateService: {
    clearDeviceSecretsForDeletedAccount: mocks.clearSecrets,
    clearForUser: mocks.clearForUser,
  },
}));
vi.mock("@/lib/services/vault-service", () => ({
  VaultService: {
    checkVault: mocks.checkVault,
    invalidateVaultStateCache: () => calls.push("vault-cache"),
  },
}));
vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: { onAccountDeleted: () => calls.push("caches") },
}));

import {
  clearDeviceAfterAccountReset,
  endVaultAfterAccountReset,
  prepareAccountReset,
  requestAccountReset,
  retryDeviceCleanupAfterReset,
  settleResetOnStart,
} from "@/lib/flows/reset-account";
import { resetErrorMessage, resetFollowUpMessage } from "@/lib/profile/profile-action-outcomes";
import { accountResetGeneration } from "@/lib/services/account-reset-fence";
import { ApiError } from "@/lib/services/api-client";

const request = {
  userId: "owner",
  operationId: "op",
  hasVault: true,
  vaultKey: "key",
  vaultOwnerToken: "owner-token",
  isCurrent: () => true,
};
const done = { success: true, account_reset: true };

beforeEach(() => {
  vi.resetAllMocks();
  calls.length = 0;
  window.localStorage.clear();
  mocks.prepareReset.mockResolvedValue({ operation_id: "op" });
  mocks.readVaultPlaidTokens.mockResolvedValue({ tokens: ["bank"], listed: true });
  mocks.resetAccount.mockResolvedValue(done);
  mocks.clearSecrets.mockResolvedValue(true);
  mocks.clearForUser.mockResolvedValue(undefined);
});

describe("prepareAccountReset", () => {
  it("takes the operation when the confirmation opens", async () => {
    await expect(prepareAccountReset(request)).resolves.toEqual({ kind: "ready", operationId: "op" });
  });

  it("asks for the lost answer first, and never starts a second reset over it", async () => {
    mocks.resetAccount.mockRejectedValue(new TypeError("network"));
    mocks.readReset.mockRejectedValue(new TypeError("network"));
    await expect(requestAccountReset(request)).rejects.toMatchObject({ outcome: "unknown" });

    await expect(prepareAccountReset(request)).rejects.toMatchObject({ outcome: "unknown" });
    expect(mocks.prepareReset).not.toHaveBeenCalled();

    mocks.readReset.mockResolvedValue(done);
    await expect(prepareAccountReset(request)).resolves.toEqual({ kind: "already_reset", result: done });
    expect(mocks.readReset).toHaveBeenLastCalledWith("op");
    await prepareAccountReset(request);
    expect(mocks.prepareReset).toHaveBeenCalledTimes(1);
  });
});

describe("requestAccountReset", () => {
  it("submits exactly the confirmed operation and never asks for another", async () => {
    await expect(requestAccountReset(request)).resolves.toEqual(done);
    expect(mocks.prepareReset).not.toHaveBeenCalled();
    expect(mocks.resetAccount).toHaveBeenCalledWith("owner-token", {
      operationId: "op",
      bankAccessTokens: ["bank"],
      banksListed: true,
    });
  });

  it("says when the bank list could not be read, instead of calling it empty", async () => {
    mocks.readVaultPlaidTokens.mockRejectedValue(new Error("offline"));
    await requestAccountReset(request);
    await requestAccountReset({ ...request, vaultKey: null });
    await requestAccountReset({ ...request, vaultKey: null, hasVault: false });
    const listed = mocks.resetAccount.mock.calls.map(([, body]) => body.banksListed);
    expect(listed).toEqual([false, false, true]);
    expect(resetFollowUpMessage({ cleanup: { banks: "unconfirmed" } }, true)).toContain("bank");
  });

  it("passes on a refusal, which erased nothing", async () => {
    const refusal = new ApiError("changed", 409, { detail: { code: "ACCOUNT_RESET_VAULT_CHANGED" } });
    mocks.resetAccount.mockRejectedValue(refusal);
    await expect(requestAccountReset(request)).rejects.toBe(refusal);
    expect(mocks.readReset).not.toHaveBeenCalled();
    expect(resetErrorMessage(refusal)).toContain("Nothing was erased");
  });

  it.each([new TypeError("network"), new ApiError("other", 409, { detail: { code: "OTHER" } })])(
    "settles %s from the receipt, never with a second reset",
    async (failure) => {
      mocks.resetAccount.mockRejectedValue(failure);
      mocks.readReset.mockResolvedValue(done);
      await expect(requestAccountReset(request)).resolves.toEqual(done);
      expect(mocks.readReset).toHaveBeenCalledWith("op");
      expect(mocks.resetAccount).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [new ApiError("failed", 500), "not_reset"],
    [new TypeError("network"), "unknown"],
  ])("without a receipt, %s is reported as %s", async (failure, outcome) => {
    mocks.resetAccount.mockRejectedValue(failure);
    mocks.readReset.mockRejectedValue(new ApiError("none", 404));
    await expect(requestAccountReset(request)).rejects.toMatchObject({ outcome });
  });
});

describe("after a confirmed reset", () => {
  it("locks before anything else and retires earlier reads", () => {
    const before = accountResetGeneration("owner");
    const lockVault = () => calls.push("lock");
    endVaultAfterAccountReset("owner", { lockVault, isCurrent: () => true });
    expect(calls).toEqual(["lock", "vault-cache", "caches"]);
    expect(accountResetGeneration("owner")).toBe(before + 1);
  });

  it("never locks the vault of someone who signed in since", () => {
    const lockVault = () => calls.push("lock");
    endVaultAfterAccountReset("owner", { lockVault, isCurrent: () => false });
    expect(calls).toEqual(["vault-cache", "caches"]);
  });

  it("finishes the cleanup on the next start when the answer was lost", async () => {
    mocks.resetAccount.mockRejectedValue(new TypeError("network"));
    mocks.readReset.mockRejectedValue(new TypeError("network"));
    await requestAccountReset(request).catch(() => undefined);
    mocks.readReset.mockResolvedValue(done);
    mocks.checkVault.mockResolvedValue(false);
    await settleResetOnStart("owner");
    expect(mocks.clearSecrets).toHaveBeenCalledTimes(1);
  });

  it("reports unlock keys it could not remove and finishes on the next start", async () => {
    mocks.clearSecrets.mockResolvedValue(false);
    await expect(clearDeviceAfterAccountReset("owner")).resolves.toBe(false);
    expect(resetFollowUpMessage({}, false)).toContain("old unlock keys");

    mocks.clearSecrets.mockClear().mockResolvedValue(true);
    mocks.checkVault.mockResolvedValue(false);
    await retryDeviceCleanupAfterReset("owner");
    await retryDeviceCleanupAfterReset("owner");
    expect(mocks.clearSecrets).toHaveBeenCalledTimes(1);
  });

  it("never removes the unlock keys of a vault created since", async () => {
    mocks.clearSecrets.mockResolvedValue(false);
    await clearDeviceAfterAccountReset("owner");
    mocks.clearSecrets.mockClear();
    mocks.checkVault.mockResolvedValue(true);
    await retryDeviceCleanupAfterReset("owner");
    expect(mocks.clearSecrets).not.toHaveBeenCalled();
  });
});
