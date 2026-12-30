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
  requestAccountReset,
  retryDeviceCleanupAfterReset,
} from "@/lib/flows/reset-account";
import { resetErrorMessage, resetFollowUpMessage } from "@/lib/profile/profile-action-outcomes";
import { accountResetGeneration } from "@/lib/services/account-reset-fence";
import { ApiError } from "@/lib/services/api-client";

const request = {
  userId: "owner",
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
  mocks.readVaultPlaidTokens.mockResolvedValue(["bank"]);
  mocks.resetAccount.mockResolvedValue(done);
  mocks.clearSecrets.mockResolvedValue(true);
  mocks.clearForUser.mockResolvedValue(undefined);
});

describe("requestAccountReset", () => {
  it("hands bank tokens to the confirmed reset instead of disconnecting first", async () => {
    await expect(requestAccountReset(request)).resolves.toEqual(done);
    expect(mocks.resetAccount).toHaveBeenCalledWith("owner-token", {
      operationId: "op",
      bankAccessTokens: ["bank"],
    });
  });

  it("stops at a refused check, before reading or erasing anything", async () => {
    const refusal = new ApiError("busy", 409, { detail: { code: "ACCOUNT_RESET_BUSY" } });
    mocks.prepareReset.mockRejectedValue(refusal);
    await expect(requestAccountReset(request)).rejects.toBe(refusal);
    expect(mocks.readVaultPlaidTokens).not.toHaveBeenCalled();
    expect(mocks.resetAccount).not.toHaveBeenCalled();
    expect(resetErrorMessage(refusal)).toContain("Nothing was erased");
  });

  it("settles a lost response from the receipt, never with a second reset", async () => {
    mocks.resetAccount.mockRejectedValue(new TypeError("network"));
    mocks.readReset.mockResolvedValue(done);
    await expect(requestAccountReset(request)).resolves.toEqual(done);
    expect(mocks.readReset).toHaveBeenCalledWith("op");
    expect(mocks.resetAccount).toHaveBeenCalledTimes(1);
  });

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
    endVaultAfterAccountReset("owner", () => calls.push("lock"));
    expect(calls).toEqual(["lock", "vault-cache", "caches"]);
    expect(accountResetGeneration("owner")).toBe(before + 1);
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
