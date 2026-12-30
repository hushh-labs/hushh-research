"use client";

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { AccountResetNotConfirmedError } from "@/lib/profile/profile-action-outcomes";
import { markAccountReset } from "@/lib/services/account-reset-fence";
import { AccountService, type AccountResetResult } from "@/lib/services/account-service";
import { ApiError } from "@/lib/services/api-client";
import { UserLocalStateService } from "@/lib/services/user-local-state-service";
import { VaultService } from "@/lib/services/vault-service";
import { withDeadline } from "@/lib/utils/with-deadline";

const BANK_READ_DEADLINE_MS = 8_000;
const DEVICE_CLEANUP_DEADLINE_MS = 6_000;
const DEVICE_CLEANUP_ATTEMPTS = 2;

type ResetRequest = {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string;
  isCurrent: () => boolean;
};

/**
 * Only the vault holds the bank tokens, and the reset erases it. They are read
 * first and handed over with the request, so the server disconnects the banks
 * after it commits and a refused reset leaves every bank connected.
 */
async function readBankTokens({ userId, vaultKey, vaultOwnerToken }: ResetRequest) {
  if (!vaultKey) return [];
  try {
    const { readVaultPlaidTokens } = await import("@/lib/finance/plaid-vault/vault-sync");
    return await withDeadline(
      readVaultPlaidTokens({ userId, vaultKey, vaultOwnerToken }),
      Date.now() + BANK_READ_DEADLINE_MS,
    );
  } catch {
    // A bank read never blocks a reset, exactly as for a deletion.
    console.warn("[account-reset] Proceeding without disconnecting banks");
    return [];
  }
}

/** Check, confirm and run one reset. The caller has already asked the person. */
export async function requestAccountReset(request: ResetRequest): Promise<AccountResetResult> {
  const { operation_id: operationId } = await AccountService.prepareReset(request.vaultOwnerToken);
  const bankAccessTokens = await readBankTokens(request);
  if (!request.isCurrent()) throw new Error("Account changed before reset.");
  try {
    return await AccountService.resetAccount(request.vaultOwnerToken, {
      operationId,
      bankAccessTokens,
    });
  } catch (error) {
    // A refusal erased nothing. After anything else the reset may have committed,
    // and it is the receipt, never a second reset, that says so.
    const status = error instanceof ApiError ? error.status : null;
    if (status === 409) throw error;
    try {
      return await AccountService.readReset(operationId);
    } catch (lookupError) {
      const missing = lookupError instanceof ApiError && lookupError.status === 404;
      // The server answered that it failed and holds no receipt. With no answer at
      // all, the request could still be on its way.
      throw new AccountResetNotConfirmedError(missing && status === 500 ? "not_reset" : "unknown");
    }
  }
}

/**
 * Runs in the same tick as the confirmation, before anything that can fail: the
 * open vault no longer exists, and nothing read before now may be shown again.
 */
export function endVaultAfterAccountReset(userId: string, lockVault: () => void): void {
  lockVault();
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
export async function clearDeviceAfterAccountReset(userId: string): Promise<boolean> {
  setCleanupPending(userId, true);
  for (let attempt = 0; attempt < DEVICE_CLEANUP_ATTEMPTS; attempt += 1) {
    const [secrets, local] = await Promise.allSettled([
      withDeadline(
        UserLocalStateService.clearDeviceSecretsForDeletedAccount(userId),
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

/** Finish a cleanup that failed earlier, unless a new vault already replaced it. */
export async function retryDeviceCleanupAfterReset(userId: string): Promise<void> {
  try {
    if (!window.localStorage.getItem(pendingCleanupKey(userId))) return;
  } catch {
    return;
  }
  // A new vault stores its unlock keys in the same places. They must not be removed.
  if (await VaultService.checkVault(userId)) setCleanupPending(userId, false);
  else await clearDeviceAfterAccountReset(userId);
}
