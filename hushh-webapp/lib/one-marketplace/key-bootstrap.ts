"use client";

import { isDesktopRuntime } from "@/lib/desktop/runtime";
import {
  adoptMarketplaceRecipientKey,
  ensureMarketplaceRecipientKey,
  hasMarketplaceRecipientKey,
  sealMarketplaceRecipientKey,
} from "@/lib/one-marketplace/encryption";
import { OneMarketplaceService } from "@/lib/one-marketplace/service";
import type { MarketplaceRecipient } from "@/lib/one-marketplace/service";

/** Whether this device can open what was sealed for `keyId`, taking over the shared key if that helps. */
export async function canReceiveWithMarketplaceKey(params: {
  userId: string;
  vaultOwnerToken: string;
  vaultKey: string | null;
  keyId: string;
}): Promise<boolean> {
  const { userId, vaultOwnerToken, vaultKey, keyId } = params;
  if (await hasMarketplaceRecipientKey(userId, keyId)) return true;
  if (!vaultKey) return false;
  const { backup } = await OneMarketplaceService.getRecipientKeyBackup(vaultOwnerToken);
  return backup?.keyId === keyId && adoptMarketplaceRecipientKey({ userId, vaultKey, backup });
}

/**
 * Ensure the current user has a marketplace recipient key on this device and its
 * public half is published, so any seller can deliver a slice to them. All of the
 * user's devices share one key: the first seals it with the vault key, the others
 * take it over. Mirrors One Location's `bootstrapCurrentUserLocationRecipientKey`.
 * Idempotent.
 */
export async function bootstrapCurrentUserMarketplaceRecipientKey(params: {
  userId: string;
  vaultOwnerToken: string;
  vaultKey: string | null;
  isCurrent?: () => boolean;
}): Promise<MarketplaceRecipient> {
  const userId = String(params.userId || "").trim();
  const vaultOwnerToken = String(params.vaultOwnerToken || "").trim();
  if (!userId) throw new Error("Current user is required for marketplace setup.");
  if (!vaultOwnerToken) throw new Error("Vault owner token required for marketplace setup.");

  let retired = false;
  const assertCurrent = () => {
    if (retired || params.isCurrent && !params.isCurrent()) throw new Error("Session changed. Reopen this request.");
  };
  assertCurrent();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      retired = true;
      reject(new Error("Secure receiving setup timed out. Check this device's storage and connection, then retry."));
    }, 15_000);
  });
  const setup = async () => {
    const { vaultKey } = params;
    const { supported, backup } = vaultKey
      ? await OneMarketplaceService.getRecipientKeyBackup(vaultOwnerToken)
      : { supported: false, backup: null };
    assertCurrent();
    // Without the shared key a new computer would become the only one to receive.
    if (!supported && isDesktopRuntime()) {
      throw new Error("Receiving shared files isn't available on this computer yet. Use your phone or browser.");
    }
    if (vaultKey && backup && await adoptMarketplaceRecipientKey({ userId, vaultKey, backup })) {
      assertCurrent();
      if (backup.active) return backup;
    }
    const key = await ensureMarketplaceRecipientKey(userId);
    const encryptedPrivateKey = vaultKey && supported
      ? await sealMarketplaceRecipientKey(userId, vaultKey)
      : undefined;
    assertCurrent();
    const registered = await OneMarketplaceService.registerRecipientKey({
      vaultOwnerToken,
      keyId: key.keyId,
      publicKeyJwk: key.publicKeyJwk,
      algorithm: key.algorithm,
      encryptedPrivateKey,
    });
    assertCurrent();
    if (registered?.userId !== userId || registered.keyId !== key.keyId ||
        registered.algorithm !== key.algorithm ||
        registered.publicKeyJwk?.kty !== key.publicKeyJwk.kty ||
        registered.publicKeyJwk?.crv !== key.publicKeyJwk.crv ||
        registered.publicKeyJwk?.x !== key.publicKeyJwk.x ||
        registered.publicKeyJwk?.y !== key.publicKeyJwk.y) {
      throw new Error("Secure receiving could not be verified. Retry setup.");
    }
    return registered;
  };
  try {
    return await Promise.race([setup(), timeout]);
  } finally {
    retired = true;
    clearTimeout(timer);
  }
}
