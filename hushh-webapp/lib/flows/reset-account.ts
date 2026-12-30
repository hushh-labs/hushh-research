"use client";

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { UserLocalStateService } from "@/lib/services/user-local-state-service";

/**
 * After a confirmed reset, this device must hold nothing of the old account but
 * its sign-in. The old vault is gone, so its device unlock secrets go too: left
 * behind, they would offer to open a vault that no longer exists.
 */
export async function clearDeviceAfterAccountReset(userId: string): Promise<void> {
  CacheSyncService.onAccountDeleted(userId);
  await UserLocalStateService.clearDeviceSecretsForDeletedAccount(userId);
  await UserLocalStateService.clearForUser(userId, { deleteDurableReceipts: true });
}
