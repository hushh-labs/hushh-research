"use client";

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { AccountResetNotConfirmedError, isResetRefusal } from "@/lib/profile/profile-action-outcomes";
import { markAccountReset } from "@/lib/services/account-reset-fence";
import { AccountService, type AccountResetResult } from "@/lib/services/account-service";
import { ApiError } from "@/lib/services/api-client";
import { beginDeviceKeyRemoval, type DeviceKeyRemoval } from "@/lib/services/device-key-fence";
import { UserLocalStateService } from "@/lib/services/user-local-state-service";
import { VaultService } from "@/lib/services/vault-service";
import { withDeadline } from "@/lib/utils/with-deadline";

const BANK_READ_DEADLINE_MS = 8_000;
const DEVICE_CLEANUP_DEADLINE_MS = 6_000;
const DEVICE_CLEANUP_ATTEMPTS = 2;

type ResetOwner = {
  userId: string;
  vaultOwnerToken: string;
  isCurrent: () => boolean;
};

type ResetRequest = ResetOwner & {
  /** The operation the person confirmed. It belongs to the vault they were shown. */
  operationId: string;
  hasVault: boolean;
  vaultKey: string | null | undefined;
};

export type PreparedReset =
  | { kind: "ready"; operationId: string }
  /** An earlier reset did finish, although its answer was lost. */
  | { kind: "already_reset"; result: AccountResetResult };

const unsettledKey = (userId: string) => `one_account_reset_operation:${userId}`;

function readUnsettledOperation(userId: string): string | null {
  try {
    return window.localStorage.getItem(unsettledKey(userId));
  } catch {
    return null;
  }
}

function setUnsettledOperation(userId: string, operationId: string | null): void {
  try {
    if (operationId) window.localStorage.setItem(unsettledKey(userId), operationId);
    else window.localStorage.removeItem(unsettledKey(userId));
  } catch {
    // Without storage the outcome can still be read, but only until the app closes.
  }
}

const isMissingReceipt = (error: unknown) => error instanceof ApiError && error.status === 404;

/**
 * Runs when the confirmation opens. The server ties the operation to the vault
 * that exists right now, so a vault created before the tap is never erased.
 */
export async function prepareAccountReset(owner: ResetOwner): Promise<PreparedReset> {
  const unsettled = readUnsettledOperation(owner.userId);
  if (unsettled) {
    try {
      const result = await AccountService.readReset(unsettled);
      setUnsettledOperation(owner.userId, null);
      return { kind: "already_reset", result };
    } catch (error) {
      // Still no answer, so a second reset must not start on top of the first.
      if (!isMissingReceipt(error)) throw new AccountResetNotConfirmedError("unknown");
    }
  }
  if (!owner.isCurrent()) throw new Error("Account changed before reset.");
  // A new operation cancels the earlier one, so a late request can no longer run.
  const { operation_id: operationId } = await AccountService.prepareReset(owner.vaultOwnerToken);
  setUnsettledOperation(owner.userId, null);
  return { kind: "ready", operationId };
}

/**
 * Only the vault holds the bank tokens, and the reset erases it. They are read
 * first and handed over with the request, so the server disconnects the banks
 * after it commits and a refused reset leaves every bank connected.
 */
async function readBankTokens({ userId, hasVault, vaultKey, vaultOwnerToken }: ResetRequest) {
  if (!hasVault) return { tokens: [], listed: true };
  if (!vaultKey) return { tokens: [], listed: false };
  try {
    const { readVaultPlaidTokens } = await import("@/lib/finance/plaid-vault/vault-sync");
    return await withDeadline(
      readVaultPlaidTokens({ userId, vaultKey, vaultOwnerToken }),
      Date.now() + BANK_READ_DEADLINE_MS,
    );
  } catch {
    // A bank read never blocks a reset, exactly as for a deletion. It is reported.
    console.warn("[account-reset] Proceeding without the full list of banks");
    return { tokens: [], listed: false };
  }
}

/** Run the reset the person confirmed. It never asks the server for another operation. */
export async function requestAccountReset(request: ResetRequest): Promise<AccountResetResult> {
  const { userId, operationId } = request;
  const banks = await readBankTokens(request);
  if (!request.isCurrent()) throw new Error("Account changed before reset.");
  // Kept until the outcome is known, also when the app closes in between.
  setUnsettledOperation(userId, operationId);
  try {
    const result = await AccountService.resetAccount(request.vaultOwnerToken, {
      operationId,
      bankAccessTokens: banks.tokens,
      banksListed: banks.listed,
    });
    setUnsettledOperation(userId, null);
    return result;
  } catch (error) {
    // A refusal erased nothing. After anything else the reset may have committed,
    // and it is the receipt, never a second reset, that says so.
    if (isResetRefusal(error)) {
      setUnsettledOperation(userId, null);
      throw error;
    }
    try {
      const result = await AccountService.readReset(operationId);
      setUnsettledOperation(userId, null);
      return result;
    } catch (lookupError) {
      // The server answered that it failed and holds no receipt. With no answer at
      // all, the request could still be on its way.
      const failed = error instanceof ApiError && error.status === 500;
      if (!isMissingReceipt(lookupError) || !failed) {
        throw new AccountResetNotConfirmedError("unknown");
      }
      setUnsettledOperation(userId, null);
      throw new AccountResetNotConfirmedError("not_reset");
    }
  }
}

/**
 * Runs in the same tick as the confirmation, before anything that can fail: the
 * open vault no longer exists, and nothing read before now may be shown again.
 * The lock acts on whoever is signed in, so it only runs for the same person.
 */
export function endVaultAfterAccountReset(
  userId: string,
  { lockVault, isCurrent }: { lockVault: () => void; isCurrent: () => boolean },
): void {
  if (isCurrent()) lockVault();
  markAccountReset(userId);
  VaultService.invalidateVaultStateCache(userId);
  CacheSyncService.onAccountDeleted(userId);
}

const pendingCleanupKey = (userId: string) => `one_account_reset_cleanup:${userId}`;

function setCleanupPending(userId: string, pending: boolean): void {
  try {
    if (pending) window.localStorage.setItem(pendingCleanupKey(userId), "1");
    else window.localStorage.removeItem(pendingCleanupKey(userId));
  } catch {
    // Without storage there is no later retry; the caller still learns it failed.
  }
}

/**
 * After a confirmed reset, this device must hold nothing of the old account but
 * its sign-in, including the device unlock keys. Returns false when something is
 * still here; the next start of the app then tries again.
 */
export async function clearDeviceAfterAccountReset(
  userId: string,
  removal: DeviceKeyRemoval = beginDeviceKeyRemoval(userId),
): Promise<boolean> {
  setCleanupPending(userId, true);
  for (let attempt = 0; attempt < DEVICE_CLEANUP_ATTEMPTS; attempt += 1) {
    const [secrets, local] = await Promise.allSettled([
      withDeadline(
        UserLocalStateService.clearDeviceSecretsForDeletedAccount(userId, removal),
        Date.now() + DEVICE_CLEANUP_DEADLINE_MS,
      ),
      withDeadline(
        UserLocalStateService.clearForUser(userId, { deleteDurableReceipts: true }),
        Date.now() + DEVICE_CLEANUP_DEADLINE_MS,
      ),
    ]);
    if (secrets.status === "fulfilled" && secrets.value && local.status === "fulfilled") {
      setCleanupPending(userId, false);
      return true;
    }
  }
  console.warn("[account-reset] This device still holds data from before the reset");
  return false;
}

/** Learn how a reset ended whose answer was lost, then finish this device's cleanup. */
export async function settleResetOnStart(userId: string): Promise<void> {
  const unsettled = readUnsettledOperation(userId);
  if (unsettled) {
    try {
      await AccountService.readReset(unsettled);
      setCleanupPending(userId, true);
      setUnsettledOperation(userId, null);
    } catch {
      // Not known yet. The next reset or the next start asks again.
    }
  }
  await retryDeviceCleanupAfterReset(userId);
}

/** Finish a cleanup that failed earlier, unless a new vault already replaced it. */
export async function retryDeviceCleanupAfterReset(userId: string): Promise<void> {
  const removal = beginDeviceKeyRemoval(userId);
  try {
    if (!window.localStorage.getItem(pendingCleanupKey(userId))) return;
  } catch {
    return;
  }
  // A new vault stores its unlock keys in the same places. They must not be removed.
  if (await VaultService.checkVault(userId)) setCleanupPending(userId, false);
  else await clearDeviceAfterAccountReset(userId, removal);
}
