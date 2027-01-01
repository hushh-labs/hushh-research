/**
 * Marketplace recipient-key crypto — the user-to-user delivery blueprint from
 * One Location (`lib/one-location/encryption.ts`), mirrored for the Information
 * Marketplace so a buyer can receive an encrypted data slice.
 *
 * A buyer publishes an ECDH P-256 public "lock"; the private half stays in
 * IndexedDB and leaves the device only sealed with the vault key, so the buyer's
 * other devices can open the same slices. The seller encrypts a slice against that public key
 * with an ephemeral keypair (ECDH -> AES-256-GCM), so the server only ever
 * relays ciphertext. Kept in a marketplace-scoped IndexedDB store, separate from
 * One Location, so the two systems' keys never collide.
 */

import { decryptData, encryptData, type EncryptedPayload } from "@/lib/vault/encrypt";

const DB_NAME = "hushh-one-marketplace-keys";
const STORE_NAME = "recipientKeys";
const DB_VERSION = 1;
const ALGORITHM = "ECDH-P256-AES256-GCM" as const;

export type MarketplaceEncryptedEnvelope = {
  algorithm: typeof ALGORITHM;
  recipientKeyId: string;
  ciphertext: string;
  iv: string;
  senderEphemeralPublicKeyJwk: JsonWebKey;
  metadata?: Record<string, unknown>;
};

type StoredRecipientKey = {
  userId: string;
  keyId: string;
  publicKeyJwk: JsonWebKey;
  privateKey: CryptoKey;
  createdAt: string;
  /** Keys this device used before it took over the shared one. They still open what was sent to them. */
  previous?: { keyId: string; privateKey: CryptoKey }[];
};

export type EncryptedRecipientPrivateKey = Omit<EncryptedPayload, "encoding">;

/** The account's shared key as the server keeps it. */
export type MarketplaceKeyBackup = {
  keyId: string;
  publicKeyJwk: JsonWebKey;
  active: boolean;
  encryptedPrivateKey: EncryptedRecipientPrivateKey;
};

function requireCrypto(): Crypto {
  if (typeof globalThis.crypto === "undefined" || !globalThis.crypto.subtle) {
    throw new Error("Marketplace encryption requires Web Crypto.");
  }
  return globalThis.crypto;
}

function openKeyDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    throw new Error("Marketplace key storage is unavailable on this device.");
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let retired = false;
    const fail = (error: Error | DOMException) => {
      retired = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("Key storage did not respond. Close other app tabs and retry.")), 5_000);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "userId" });
      }
    };
    request.onerror = () => fail(request.error || new Error("Unable to open key storage."));
    request.onblocked = () => fail(new Error("Key storage is blocked. Close other app tabs and retry."));
    request.onsuccess = () => {
      clearTimeout(timer);
      if (retired) request.result.close();
      else resolve(request.result);
    };
  });
}

async function readStoredKey(userId: string): Promise<StoredRecipientKey | null> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const timer = setTimeout(() => {
      reject(new Error("Key storage read timed out. Retry on this device."));
      tx.abort();
    }, 5_000);
    const request = tx.objectStore(STORE_NAME).get(userId);
    request.onerror = () => reject(request.error || new Error("Unable to read key."));
    request.onsuccess = () => resolve((request.result as StoredRecipientKey | undefined) || null);
    tx.oncomplete = () => { clearTimeout(timer); db.close(); };
    tx.onabort = () => { clearTimeout(timer); db.close(); reject(tx.error || new Error("Unable to read key.")); };
  });
}

async function writeStoredKey(record: StoredRecipientKey, replace = false): Promise<StoredRecipientKey> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const timer = setTimeout(() => {
      reject(new Error("Key storage write timed out. Retry on this device."));
      tx.abort();
    }, 5_000);
    const store = tx.objectStore(STORE_NAME);
    const read = store.get(record.userId);
    let chosen = record;
    read.onsuccess = () => {
      // Read and insert in the same write transaction. Another tab may have
      // committed its first key while this tab was generating a pair.
      const current = read.result as StoredRecipientKey | undefined;
      if (!current) store.add(record);
      else if (!replace || current.keyId === record.keyId) chosen = current;
      else {
        const { keyId, privateKey, previous = [] } = current;
        chosen = { ...record, previous: [{ keyId, privateKey }, ...previous] };
        store.put(chosen);
      }
    };
    tx.onabort = () => { clearTimeout(timer); db.close(); reject(tx.error || new Error("Unable to store key.")); };
    tx.oncomplete = () => {
      clearTimeout(timer);
      db.close();
      resolve(chosen);
    };
  });
}

function toBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function exactArrayBuffer(view: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(view.byteLength);
  new Uint8Array(copy).set(view);
  return copy;
}

function fromBase64Url(value: string): ArrayBuffer {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(
    Math.ceil(value.length / 4) * 4,
    "=",
  );
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

async function keyFingerprint(publicKeyJwk: JsonWebKey): Promise<string> {
  const crypto = requireCrypto();
  const payload = JSON.stringify(publicKeyJwk, Object.keys(publicKeyJwk).sort());
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return toBase64Url(digest);
}

async function importPublicKey(publicKeyJwk: JsonWebKey): Promise<CryptoKey> {
  return requireCrypto().subtle.importKey(
    "jwk",
    publicKeyJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
}

async function deriveAesKey(privateKey: CryptoKey, publicKey: CryptoKey, usage: KeyUsage) {
  return requireCrypto().subtle.deriveKey(
    { name: "ECDH", public: publicKey },
    privateKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/**
 * Return this device's marketplace recipient key, generating and persisting a
 * fresh ECDH P-256 keypair on first use. Idempotent per user.
 */
type PublicRecipientKey = {
  keyId: string;
  publicKeyJwk: JsonWebKey;
  algorithm: typeof ALGORITHM;
};

const recipientKeyCreations = new Map<string, Promise<PublicRecipientKey>>();

async function findPrivateKey(userId: string, keyId: string): Promise<CryptoKey | null> {
  const stored = await readStoredKey(userId);
  if (stored?.keyId === keyId) return stored.privateKey;
  return stored?.previous?.find(key => key.keyId === keyId)?.privateKey ?? null;
}

/** Inspect custody without creating or replacing a key for an existing answer. */
export async function hasMarketplaceRecipientKey(userId: string, keyId: string): Promise<boolean> {
  return Boolean(await findPrivateKey(userId, keyId));
}

/** Take over the account's shared key. False when this vault key does not open it. */
export async function adoptMarketplaceRecipientKey(params: {
  userId: string;
  vaultKey: string;
  backup: MarketplaceKeyBackup;
}): Promise<boolean> {
  const { userId, vaultKey, backup } = params;
  let privateKey: CryptoKey;
  try {
    const jwk = JSON.parse(
      await decryptData({ ...backup.encryptedPrivateKey, encoding: "base64" }, vaultKey),
    ) as JsonWebKey;
    if (jwk.x !== backup.publicKeyJwk.x || jwk.y !== backup.publicKeyJwk.y) return false;
    privateKey = await requireCrypto().subtle.importKey(
      "jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"],
    );
  } catch {
    return false;
  }
  await writeStoredKey({
    userId, keyId: backup.keyId, publicKeyJwk: backup.publicKeyJwk, privateKey,
    createdAt: new Date().toISOString(),
  }, true);
  return true;
}

/** Seal this device's private key with the vault key, for the account's other devices. */
export async function sealMarketplaceRecipientKey(
  userId: string,
  vaultKey: string,
): Promise<EncryptedRecipientPrivateKey> {
  const stored = await readStoredKey(userId);
  if (!stored) throw new Error("Recipient key unavailable on this device.");
  const jwk = await requireCrypto().subtle.exportKey("jwk", stored.privateKey);
  const { ciphertext, iv, tag, algorithm } = await encryptData(JSON.stringify(jwk), vaultKey);
  return { ciphertext, iv, tag, algorithm };
}

export function ensureMarketplaceRecipientKey(userId: string): Promise<PublicRecipientKey> {
  if (!userId.trim()) return Promise.reject(new Error("Current user is required for secure receiving."));
  const pending = recipientKeyCreations.get(userId);
  if (pending) return pending;
  const operation = createMarketplaceRecipientKey(userId).finally(() => {
    if (recipientKeyCreations.get(userId) === operation) recipientKeyCreations.delete(userId);
  });
  recipientKeyCreations.set(userId, operation);
  return operation;
}

async function createMarketplaceRecipientKey(userId: string): Promise<PublicRecipientKey> {
  // A storage outage is not an absent key. Replacing it would strand answers
  // encrypted to the original private key.
  const existing = await readStoredKey(userId);
  if (existing) {
    return {
      keyId: existing.keyId,
      publicKeyJwk: existing.publicKeyJwk,
      algorithm: ALGORITHM,
    };
  }

  const crypto = requireCrypto();
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey"],
  );
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const keyId = await keyFingerprint(publicKeyJwk);
  const stored = await writeStoredKey({
    userId,
    keyId,
    publicKeyJwk,
    privateKey: pair.privateKey,
    createdAt: new Date().toISOString(),
  });
  return { keyId: stored.keyId, publicKeyJwk: stored.publicKeyJwk, algorithm: ALGORITHM };
}

/**
 * Encrypt a slice payload (any JSON-serializable value) against a buyer's
 * published public key. Pure crypto — no device state — so the seller can call
 * it with only the recipient's public JWK.
 */
export async function encryptSliceForRecipient(params: {
  payload: unknown;
  recipientPublicKeyJwk: JsonWebKey;
  recipientKeyId: string;
  metadata?: Record<string, unknown>;
}): Promise<MarketplaceEncryptedEnvelope> {
  const crypto = requireCrypto();
  const recipientPublicKey = await importPublicKey(params.recipientPublicKeyJwk);
  const ephemeralPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey"],
  );
  const aesKey = await deriveAesKey(ephemeralPair.privateKey, recipientPublicKey, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(params.payload));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plaintext);
  const senderEphemeralPublicKeyJwk = await crypto.subtle.exportKey("jwk", ephemeralPair.publicKey);

  return {
    algorithm: ALGORITHM,
    recipientKeyId: params.recipientKeyId,
    ciphertext: toBase64Url(ciphertext),
    iv: toBase64Url(exactArrayBuffer(iv)),
    senderEphemeralPublicKeyJwk,
    metadata: { plaintext: false, ...(params.metadata ?? {}) },
  };
}

/**
 * Decrypt an envelope given the recipient's private key. Split out from the
 * IndexedDB-backed path so the crypto round-trip is testable without device
 * storage.
 */
export async function decryptEnvelopeWithPrivateKey(
  privateKey: CryptoKey,
  envelope: MarketplaceEncryptedEnvelope,
): Promise<unknown> {
  const senderPublicKey = await importPublicKey(envelope.senderEphemeralPublicKeyJwk);
  const aesKey = await deriveAesKey(privateKey, senderPublicKey, "decrypt");
  const plaintext = await requireCrypto().subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(envelope.iv) },
    aesKey,
    fromBase64Url(envelope.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

/**
 * Decrypt a delivered envelope using the buyer's on-device private key. Throws
 * if the envelope was sealed for a key this device does not hold.
 */
export async function decryptMarketplaceEnvelope(params: {
  userId: string;
  envelope: MarketplaceEncryptedEnvelope;
}): Promise<unknown> {
  const privateKey = await findPrivateKey(params.userId, params.envelope.recipientKeyId);
  if (!privateKey) throw new Error("Recipient key unavailable for this delivered slice.");
  return decryptEnvelopeWithPrivateKey(privateKey, params.envelope);
}
