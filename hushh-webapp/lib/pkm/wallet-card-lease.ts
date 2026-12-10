"use client";

import { canonicalJson } from "@/lib/services/owner-pod-crypto";
import { base64AnyDecode, base64UrlEncode } from "@/lib/one/ai-selection-seal";
import { WalletService } from "@/lib/services/wallet-service";
import { normalizePan } from "@/lib/wallet/card-validation";
import { normalizeVaultGovernance } from "./vault-governance";
import type { BrowserLoginLeaseKey } from "./website-credential-lease";

export type WalletCardCheckoutAad = {
  purpose: "wallet_card_checkout_use";
  ownerId: string;
  cardId: string;
  podId: string;
  leaseKeyId: string;
  taskId: string;
  incarnation: string;
  controlEpoch: number;
  origin: string;
  operationId: string;
  expiresAt: number;
  nonce: string;
};

export type WalletCardCheckoutLease = {
  envelope: {
    v: 1;
    alg: "X25519-HKDF-SHA256-AES256GCM";
    epk: string;
    iv: string;
    ct: string;
    aad: WalletCardCheckoutAad;
  };
};

export class WalletCheckoutLeaseError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "WalletCheckoutLeaseError";
  }
}

const buffer = (value: Uint8Array): Uint8Array<ArrayBuffer> =>
  value as Uint8Array<ArrayBuffer>;

/**
 * Seals one owner-approved payment card strictly for the active Browser worker's
 * ephemeral X25519 key (origin-pinned, <=60s expiry, field-fill only, never submits Pay).
 * Refuses cards marked Vault-only (`agentAccess === "never"`).
 */
export async function sealTransientWalletCardUse(
  context: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    beforeEffect: () => Promise<void>;
  },
  cardId: string,
  request: {
    operationId: string;
    taskId: string;
    taskExpiresAt: number;
    incarnation: string;
    controlEpoch: number;
    origin: string;
    podId: string;
    leaseKey: BrowserLoginLeaseKey;
    cvv?: string;
  },
): Promise<WalletCardCheckoutLease> {
  await context.beforeEffect();
  const now = Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(request.taskExpiresAt) ||
    !Number.isSafeInteger(request.leaseKey.expiresAt) ||
    request.taskExpiresAt <= now ||
    request.leaseKey.expiresAt <= now
  ) {
    throw new WalletCheckoutLeaseError("WALLET_LEASE_EXPIRED");
  }
  const expiresAt = Math.min(now + 60, request.taskExpiresAt, request.leaseKey.expiresAt);
  const card = await WalletService.getCard({
    userId: context.userId,
    vaultKey: context.vaultKey,
    vaultOwnerToken: context.vaultOwnerToken,
    cardId,
  });
  await context.beforeEffect();
  if (!card) throw new WalletCheckoutLeaseError("WALLET_CARD_UNAVAILABLE");
  const gov = normalizeVaultGovernance(card.summary.governance, "card");
  if (gov.agentAccess !== "blind_broker_only") {
    throw new WalletCheckoutLeaseError("WALLET_CARD_VAULT_ONLY");
  }
  const pan = normalizePan(card.secrets.pan);
  const cardholderName = card.secrets.cardholderName.trim();
  const expiryMonth = String(card.summary.expiryMonth).padStart(2, "0");
  const expiryYear = String(card.summary.expiryYear);
  const cvv = request.cvv?.trim();
  if (
    !/^[0-9]{12,19}$/.test(pan) ||
    !cardholderName ||
    !/^(?:0[1-9]|1[0-2])$/.test(expiryMonth) ||
    !/^(?:[0-9]{2}|20[0-9]{2})$/.test(expiryYear) ||
    (cvv !== undefined && cvv !== "" && !/^[0-9]{3,4}$/.test(cvv))
  ) {
    throw new WalletCheckoutLeaseError("WALLET_CARD_INVALID");
  }
  if (
    !/^lease_[a-f0-9]{32}$/.test(request.leaseKey.id) ||
    !/^browser_[a-f0-9]{32}$/.test(request.taskId) ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(request.operationId) ||
    !request.podId ||
    !request.incarnation ||
    !Number.isSafeInteger(request.controlEpoch) ||
    request.controlEpoch < 1
  ) {
    throw new WalletCheckoutLeaseError("WALLET_LEASE_REFUSED");
  }

  const recipient = base64AnyDecode(request.leaseKey.publicKey);
  if (recipient.length !== 32) {
    throw new WalletCheckoutLeaseError("WALLET_LEASE_KEY_INVALID");
  }
  const algorithm = { name: "X25519" } as AlgorithmIdentifier;
  const pair = (await crypto.subtle.generateKey(algorithm, false, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const epk = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const publicKey = await crypto.subtle.importKey(
    "raw",
    buffer(recipient),
    algorithm,
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "X25519", public: publicKey } as AlgorithmIdentifier,
      pair.privateKey,
      256,
    ),
  );
  let wrapping: Uint8Array | undefined;
  let plain: Uint8Array | undefined;
  try {
    const salt = new Uint8Array(64);
    salt.set(epk);
    salt.set(recipient, 32);
    const material = await crypto.subtle.importKey(
      "raw",
      buffer(shared),
      "HKDF",
      false,
      ["deriveBits"],
    );
    shared.fill(0);
    wrapping = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: buffer(salt),
          info: buffer(new TextEncoder().encode("hussh/wallet-card-checkout-use/v1")),
        },
        material,
        256,
      ),
    );
    const aad: WalletCardCheckoutAad = {
      purpose: "wallet_card_checkout_use",
      ownerId: context.userId,
      cardId,
      podId: request.podId,
      leaseKeyId: request.leaseKey.id,
      taskId: request.taskId,
      incarnation: request.incarnation,
      controlEpoch: request.controlEpoch,
      origin: request.origin,
      operationId: request.operationId,
      expiresAt,
      nonce: crypto.randomUUID(),
    };
    plain = new TextEncoder().encode(
      canonicalJson({
        cardholderName,
        pan,
        expiryMonth,
        expiryYear,
        ...(cvv ? { cvv } : {}),
      }),
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey("raw", buffer(wrapping), "AES-GCM", false, [
      "encrypt",
    ]);
    const ct = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: buffer(iv),
        additionalData: buffer(new TextEncoder().encode(canonicalJson(aad))),
      },
      key,
      buffer(plain),
    );
    await context.beforeEffect();
    return {
      envelope: {
        v: 1,
        alg: "X25519-HKDF-SHA256-AES256GCM",
        epk: base64UrlEncode(epk),
        iv: base64UrlEncode(iv),
        ct: base64UrlEncode(new Uint8Array(ct)),
        aad,
      },
    };
  } finally {
    shared.fill(0);
    wrapping?.fill(0);
    plain?.fill(0);
  }
}
