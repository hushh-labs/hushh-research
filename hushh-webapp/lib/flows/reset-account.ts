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
import { isVaultUnlockGenerationCurrent, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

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
  | { kind: "already_reset"; confirmed: ConfirmedReset };

const unsettledKey = (userId: string) => `one_account_reset_operation:${userId}`;

function readUnsettledOperation(userId: string): string | null {
  try {
    return window.localStorage.getItem(unsettledKey(userId));
  } catch {
    return null;
  }
}

function keepUnsettledOperation(userId: string, operationId: string): void {
  try {
    window.localStorage.setItem(unsettledKey(userId), operationId);
  } catch {
    // Without storage the outcome can still be read, but only until the app closes.
  }
}

/** A late answer about one operation never forgets a newer one. */
function settleOperation(userId: string, operationId: string): void {
  try {
    if (readUnsettledOperation(userId) === operationId) {
      window.localStorage.removeItem(unsettledKey(userId));
    }
  } catch {
    // Nothing was kept without storage.
  }
}

/**
 * What this device held when it asked for a reset. The answer can arrive much later,
 * when the person already created a new vault, and that vault must be left alone.
 */
type DeviceAtReset = {
  operationId: string;
  /** Only removes keys that were here before the reset was asked for. */
  removal: DeviceKeyRemoval;
  /** The vault session that asked, or null when the app restarted since. */
  unlockGeneration: number | null;
  /** Someone already acted on this reset's outcome. Any later answer is ignored. */
  settled: boolean;
};

/**
 * A reset the server confirmed, with the handle taken before it was asked. The handle
 * travels with the answer and is never made again: a new one would cover newer keys.
 */
export type ConfirmedReset = {
  readonly result: AccountResetResult;
  readonly device: DeviceAtReset;
};

/** Lets two lookups of one operation share its handle. */
const devicesAtReset = new Map<string, DeviceAtReset>();

function deviceAtReset(userId: string, operationId: string): DeviceAtReset {
  const known = devicesAtReset.get(userId);
  if (known?.operationId === operationId) return known;
  return startDeviceAtReset(userId, operationId, null);
}

function startDeviceAtReset(
  userId: string,
  operationId: string,
  unlockGeneration: number | null,
): DeviceAtReset {
  const removal = beginDeviceKeyRemoval(userId);
  const device = { operationId, removal, unlockGeneration, settled: false };
  devicesAtReset.set(userId, device);
  return device;
}

/** True once this device can hold the keys or the open session of a newer vault. */
function belongsToNewVault(device: DeviceAtReset, result: AccountResetResult): boolean {
  if (!device.removal.isOpen("vault")) return true;
  const sameSession =
    device.unlockGeneration !== null && isVaultUnlockGenerationCurrent(device.unlockGeneration);
  // Still in the session that asked: whatever is open here is the erased vault.
  return result.vault_replaced === true && !sameSession;
}

const isMissingReceipt = (error: unknown) => error instanceof ApiError && error.status === 404;

/**
 * Runs when the confirmation opens. The server ties the operation to the vault
 * that exists right now, so a vault created before the tap is never erased.
 */
export async function prepareAccountReset(owner: ResetOwner): Promise<PreparedReset> {
  const unsettled = readUnsettledOperation(owner.userId);
  if (unsettled) {
    const device = deviceAtReset(owner.userId, unsettled);
    try {
      const result = await AccountService.readReset(unsettled);
      settleOperation(owner.userId, unsettled);
      if (!device.settled && !belongsToNewVault(device, result)) {
        return { kind: "already_reset", confirmed: { result, device } };
      }
      // That reset is over and a new vault replaced it. This confirmation is for the new one.
      leaveNewVaultAlone(owner.userId, device);
    } catch (error) {
      // Still no answer, so a second reset must not start on top of the first.
      if (!isMissingReceipt(error)) throw new AccountResetNotConfirmedError("unknown");
    }
  }
  if (!owner.isCurrent()) throw new Error("Account changed before reset.");
  // A new operation cancels the earlier one, so a late request can no longer run.
  const { operation_id: operationId } = await AccountService.prepareReset(owner.vaultOwnerToken);
  if (unsettled) settleOperation(owner.userId, unsettled);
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
export async function requestAccountReset(request: ResetRequest): Promise<ConfirmedReset> {
  const { userId, operationId } = request;
  const device = startDeviceAtReset(userId, operationId, snapshotVaultUnlockGeneration());
  const banks = await readBankTokens(request);
  if (!request.isCurrent()) throw new Error("Account changed before reset.");
  // Kept until the outcome is known, also when the app closes in between.
  keepUnsettledOperation(userId, operationId);
  try {
    const result = await AccountService.resetAccount(request.vaultOwnerToken, {
      operationId,
      bankAccessTokens: banks.tokens,
      banksListed: banks.listed,
    });
    settleOperation(userId, operationId);
    return { result, device };
  } catch (error) {
    // A refusal erased nothing. After anything else the reset may have committed,
    // and it is the receipt, never a second reset, that says so.
    if (isResetRefusal(error)) {
      settleOperation(userId, operationId);
      throw error;
    }
    try {
      const result = await AccountService.readReset(operationId);
      settleOperation(userId, operationId);
      return { result, device };
    } catch (lookupError) {
      // The server answered that it failed and holds no receipt. With no answer at
      // all, the request could still be on its way.
      const failed = error instanceof ApiError && error.status === 500;
      if (!isMissingReceipt(lookupError) || !failed) {
        throw new AccountResetNotConfirmedError("unknown");
      }
      settleOperation(userId, operationId);
      throw new AccountResetNotConfirmedError("not_reset");
    }
  }
}

type ResetSession = { lockVault: () => void; isCurrent: () => boolean };

/**
 * Runs in the same tick as the confirmation, before anything that can fail: the
 * open vault no longer exists, and nothing read before now may be shown again.
 * The lock acts on whoever is signed in, so it only runs for the same person.
 */
function endErasedVault(userId: string, { lockVault, isCurrent }: ResetSession): void {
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
async function clearErasedDevice(userId: string, removal: DeviceKeyRemoval): Promise<boolean> {
  setCleanupPending(userId, true);
  for (let attempt = 0; attempt < DEVICE_CLEANUP_ATTEMPTS; attempt += 1) {
    if (!removal.isOpen("vault")) break; // What is stored now belongs to a new vault.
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

function markSettled(userId: string, device: DeviceAtReset): void {
  device.settled = true;
  if (devicesAtReset.get(userId) === device) devicesAtReset.delete(userId);
}

function leaveNewVaultAlone(userId: string, device: DeviceAtReset): void {
  if (device.settled) return;
  markSettled(userId, device);
  setCleanupPending(userId, false);
}

/**
 * What this device does once the server confirmed a reset, however late it learns so.
 * "untouched" means a new vault is here already, or this outcome was already dealt with.
 */
export async function finishAccountResetOnDevice(
  userId: string,
  { result, device }: ConfirmedReset,
  session: ResetSession,
): Promise<"cleared" | "leftovers" | "untouched"> {
  if (device.settled || belongsToNewVault(device, result)) {
    leaveNewVaultAlone(userId, device);
    return "untouched";
  }
  markSettled(userId, device);
  endErasedVault(userId, session);
  return (await clearErasedDevice(userId, device.removal)) ? "cleared" : "leftovers";
}

/** Learn how a reset ended whose answer was lost, then finish this device's cleanup. */
export async function settleResetOnStart(userId: string, session: ResetSession): Promise<void> {
  const unsettled = readUnsettledOperation(userId);
  if (!unsettled) return retryDeviceCleanupAfterReset(userId);
  const device = deviceAtReset(userId, unsettled);
  let result: AccountResetResult;
  try {
    result = await AccountService.readReset(unsettled);
  } catch {
    // Not known yet. The next reset or the next start asks again.
    return retryDeviceCleanupAfterReset(userId);
  }
  settleOperation(userId, unsettled);
  await finishAccountResetOnDevice(userId, { result, device }, session);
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
  // One that is being created right now closed the removal, whatever the check says.
  const hasVault = await VaultService.checkVault(userId);
  if (hasVault || !removal.isOpen("vault")) setCleanupPending(userId, false);
  else await clearErasedDevice(userId, removal);
}
