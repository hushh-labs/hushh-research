// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh
"use client";

/**
 * Owner-scoped AES-256-GCM IndexedDB replica for instant passive UI reads.
 *
 * Passive read surfaces (Chats sidebar, Rolling Main Chat, Files directory, and
 * Personal Wiki) hydrate immediately on reload or return-from-idle without
 * blocking behind a waking Kubernetes sandbox. Plaintext never touches disk:
 * every record is sealed in browser RAM under an HKDF-SHA256 subkey derived
 * from the unlocked vault key and bound via AEAD additionalData to both
 * `ownerId` and `namespace`.
 */

import { getLocalItem, removeLocalItem, setLocalItem } from "@/lib/utils/session-storage";
import { base64ToBytes, bytesToBase64 } from "@/lib/vault/base64";
import { hexToBytes } from "@/lib/vault/passphrase-key";

export const ENCRYPTED_OWNER_UI_DB_NAME = "hushh-owner-ui-cache";
const DB_VERSION = 1;
const RECORD_STORE = "encrypted_records";
const OWNER_INDEX = "by_owner";
const UI_CACHE_LABEL = "hussh-ui-read-cache-v1";
const VAULT_KEY_HEX = /^[0-9a-fA-F]{64}$/;
const IV_BYTES = 12;
const MAX_PLAINTEXT_BYTES = 2 * 1024 * 1024;
const MAX_DERIVED_KEY_CACHE_ENTRIES = 8;

type StoredEncryptedUiRecord = {
  recordKey: string;
  ownerId: string;
  namespace: string;
  updatedAt: number;
  ivB64: string;
  ciphertextB64: string;
};

const memoryRecords = new Map<string, StoredEncryptedUiRecord>();
const plaintextDigestByKey = new Map<string, string>();
const writeSeqByKey = new Map<string, number>();
const pendingWrites = new Set<Promise<unknown>>();
const derivedAesKeyCache = new Map<string, Promise<CryptoKey>>();

let sharedDbPromise: Promise<IDBDatabase | null> | null = null;
let sharedDbInstance: IDBDatabase | null = null;
let sharedDbFactory: IDBFactory | null = null;

function indexedDbAvailable(): boolean {
  return typeof indexedDB !== "undefined" && indexedDB !== null;
}

function webCryptoAvailable(): boolean {
  return typeof crypto !== "undefined" && Boolean(crypto.subtle);
}

export function canSealOwnerUiCache(vaultKey: string | null | undefined): boolean {
  return VAULT_KEY_HEX.test(String(vaultKey ?? "").trim()) && webCryptoAvailable();
}

function makeRecordKey(ownerId: string, namespace: string): string {
  return `${ownerId}::${namespace}`;
}

function makeAadBytes(ownerId: string, namespace: string): Uint8Array<ArrayBuffer> {
  const raw = new TextEncoder().encode(`${UI_CACHE_LABEL}|${ownerId}|${namespace}`);
  const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
  out.set(raw);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) {
    out += bytes[index]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

async function computeDerivedKeyCacheId(
  ownerId: string,
  vaultKeyHex: string,
): Promise<string> {
  const raw = new TextEncoder().encode(
    `${UI_CACHE_LABEL}|key-cache|${ownerId}|${vaultKeyHex.trim().toLowerCase()}`,
  );
  const buf = new Uint8Array(new ArrayBuffer(raw.byteLength));
  buf.set(raw);
  raw.fill(0);
  try {
    return await sha256Hex(buf);
  } finally {
    buf.fill(0);
  }
}

async function deriveOwnerUiAesKeyUncached(
  ownerId: string,
  vaultKeyHex: string,
): Promise<CryptoKey> {
  const ikm = new Uint8Array(new ArrayBuffer(32));
  ikm.set(hexToBytes(vaultKeyHex.trim()));
  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      ikm,
      "HKDF",
      false,
      ["deriveKey"],
    );
    const saltRaw = new TextEncoder().encode(ownerId);
    const salt = new Uint8Array(new ArrayBuffer(saltRaw.byteLength));
    salt.set(saltRaw);
    const infoRaw = new TextEncoder().encode(UI_CACHE_LABEL);
    const info = new Uint8Array(new ArrayBuffer(infoRaw.byteLength));
    info.set(infoRaw);
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info,
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    ikm.fill(0);
  }
}

async function deriveOwnerUiAesKey(
  ownerId: string,
  vaultKeyHex: string,
): Promise<CryptoKey> {
  const cacheId = await computeDerivedKeyCacheId(ownerId, vaultKeyHex);
  const cached = derivedAesKeyCache.get(cacheId);
  if (cached) {
    return cached;
  }
  if (derivedAesKeyCache.size >= MAX_DERIVED_KEY_CACHE_ENTRIES) {
    const oldestKey = derivedAesKeyCache.keys().next().value;
    if (oldestKey !== undefined) {
      derivedAesKeyCache.delete(oldestKey);
    }
  }
  const derivationPromise = deriveOwnerUiAesKeyUncached(ownerId, vaultKeyHex).catch(
    (error) => {
      derivedAesKeyCache.delete(cacheId);
      throw error;
    },
  );
  derivedAesKeyCache.set(cacheId, derivationPromise);
  return derivationPromise;
}

function isInvalidStateDbError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === "InvalidStateError") return true;
  const message = typeof candidate.message === "string" ? candidate.message : "";
  return /InvalidStateError|database connection is closing|connection is closed/i.test(
    message,
  );
}

function dropSharedDbConnection(target?: IDBDatabase | null): void {
  if (!target || sharedDbInstance === target) {
    sharedDbInstance = null;
    sharedDbPromise = null;
  }
}

async function openDb(): Promise<IDBDatabase | null> {
  if (!indexedDbAvailable()) return null;
  if (sharedDbPromise && sharedDbFactory === indexedDB) {
    return sharedDbPromise;
  }
  sharedDbFactory = indexedDB;
  const factory = indexedDB;
  const opening = new Promise<IDBDatabase | null>((resolve, reject) => {
    const request = factory.open(ENCRYPTED_OWNER_UI_DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RECORD_STORE)) {
        const store = db.createObjectStore(RECORD_STORE, { keyPath: "recordKey" });
        store.createIndex(OWNER_INDEX, "ownerId", { unique: false });
      }
    };
    request.onblocked = () => {
      if (sharedDbPromise === opening) {
        sharedDbPromise = null;
      }
      resolve(null);
    };
    request.onsuccess = () => {
      const db = request.result;
      sharedDbInstance = db;
      db.onversionchange = () => {
        dropSharedDbConnection(db);
        try {
          db.close();
        } catch {
          // Ignore close errors during schema upgrade.
        }
      };
      db.onclose = () => {
        dropSharedDbConnection(db);
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("UI_CACHE_DB_OPEN_FAILED"));
  }).catch(() => {
    if (sharedDbPromise === opening) {
      sharedDbPromise = null;
    }
    return null;
  });

  sharedDbPromise = opening;
  return opening;
}

async function withOpenDb<R>(
  operation: (db: IDBDatabase) => Promise<R>,
): Promise<{ ok: true; value: R } | { ok: false }> {
  let db = await openDb();
  if (!db) return { ok: false };
  try {
    return { ok: true, value: await operation(db) };
  } catch (error) {
    if (isInvalidStateDbError(error)) {
      dropSharedDbConnection(db);
      db = await openDb();
      if (!db) return { ok: false };
      try {
        return { ok: true, value: await operation(db) };
      } catch {
        return { ok: false };
      }
    }
    return { ok: false };
  }
}

async function getStoredRecord(recordKey: string, consume = false): Promise<StoredEncryptedUiRecord | null> {
  const cached = memoryRecords.get(recordKey) ?? null;
  if (consume) {
    memoryRecords.delete(recordKey);
    plaintextDigestByKey.delete(recordKey);
  }
  const result = await withOpenDb(
    (db) =>
      new Promise<StoredEncryptedUiRecord | null>((resolve, reject) => {
        const tx = db.transaction(RECORD_STORE, consume ? "readwrite" : "readonly");
        const store = tx.objectStore(RECORD_STORE);
        const req = store.get(recordKey);
        if (consume) {
          req.onsuccess = () => {
            if (req.result) store.delete(recordKey);
          };
          tx.oncomplete = () =>
            resolve((req.result as StoredEncryptedUiRecord | undefined) ?? null);
          tx.onabort = () => reject(tx.error ?? new Error("UI_CACHE_CONSUME_FAILED"));
        } else {
          req.onsuccess = () =>
            resolve((req.result as StoredEncryptedUiRecord | undefined) ?? null);
        }
        req.onerror = () => reject(req.error ?? new Error("UI_CACHE_READ_FAILED"));
      }),
  );
  if (!result.ok) {
    return indexedDbAvailable() ? null : cached;
  }
  return result.value;
}

async function putStoredRecord(
  record: StoredEncryptedUiRecord,
  plaintextDigest: string,
): Promise<boolean> {
  memoryRecords.set(record.recordKey, record);
  const { ok } = await withOpenDb(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RECORD_STORE, "readwrite");
        tx.objectStore(RECORD_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("UI_CACHE_WRITE_FAILED"));
        tx.onabort = () => reject(tx.error ?? new Error("UI_CACHE_WRITE_ABORTED"));
      }),
  );
  const kept = ok || !indexedDbAvailable();
  // Only a write that landed may let the next identical one be skipped.
  if (kept && memoryRecords.get(record.recordKey) === record) plaintextDigestByKey.set(record.recordKey, plaintextDigest);
  return kept;
}

/** Resolves when the page is idle, or at once when it is being hidden or closed. */
function whenIdle(): Promise<void> {
  if (typeof window === "undefined" || document.visibilityState === "hidden") return Promise.resolve();
  return new Promise((resolve) => {
    // Aborting removes the listeners without touching the page, which can
    // already be gone when the wait ends.
    const waiting = new AbortController();
    const done = () => {
      waiting.abort();
      resolve();
    };
    window.addEventListener("pagehide", done, { signal: waiting.signal });
    document.addEventListener("visibilitychange", done, { signal: waiting.signal });
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(done, { timeout: 1_000 });
    } else {
      window.setTimeout(done, 100);
    }
  });
}

/**
 * `buildValue` instead of `value` waits for an idle page before it builds,
 * serializes and copies the record, so a large save never delays what the
 * person is opening. A newer write, a delete, or a null value cancels it.
 */
export async function writeEncryptedOwnerUiRecord<T>(input: {
  ownerId: string;
  vaultKey: string | null | undefined;
  namespace: string;
  updatedAt?: number;
} & ({ value: T; buildValue?: undefined } | { buildValue: () => T | null; value?: undefined })): Promise<boolean> {
  const ownerId = String(input.ownerId || "").trim();
  const namespace = String(input.namespace || "").trim();
  const vaultKey = String(input.vaultKey || "").trim();
  if (!ownerId || !namespace || !canSealOwnerUiCache(vaultKey)) return false;

  const recordKey = makeRecordKey(ownerId, namespace);
  const seq = (writeSeqByKey.get(recordKey) ?? 0) + 1;
  writeSeqByKey.set(recordKey, seq);

  const { buildValue } = input;
  const encode = (value: T | null): Uint8Array<ArrayBuffer> | null => {
    if (buildValue && value === null) return null;
    try {
      const raw = new TextEncoder().encode(JSON.stringify(value));
      if (raw.byteLength > MAX_PLAINTEXT_BYTES) return null;
      const encoded = new Uint8Array(new ArrayBuffer(raw.byteLength));
      encoded.set(raw);
      return encoded;
    } catch {
      return null;
    }
  };
  // A plain value is captured now, so a caller may change its object afterwards.
  const captured = buildValue ? null : encode(input.value as T);
  if (!buildValue && !captured) return false;

  const work = (async () => {
    if (buildValue) await whenIdle();
    if (writeSeqByKey.get(recordKey) !== seq) return false;
    const encodedPlaintext = captured ?? encode(buildValue!());
    if (!encodedPlaintext) return false;
    try {
      const plaintextDigest = await sha256Hex(encodedPlaintext);
      if (writeSeqByKey.get(recordKey) !== seq) return false;
      if (
        memoryRecords.has(recordKey) &&
        plaintextDigestByKey.get(recordKey) === plaintextDigest
      ) {
        return true;
      }
      const aesKey = await deriveOwnerUiAesKey(ownerId, vaultKey);
      if (writeSeqByKey.get(recordKey) !== seq) return false;
      const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
      crypto.getRandomValues(iv);
      const aad = makeAadBytes(ownerId, namespace);
      const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad },
        aesKey,
        encodedPlaintext,
      );
      if (writeSeqByKey.get(recordKey) !== seq) return false;
      const ciphertext = new Uint8Array(sealed);
      const native = (ciphertext as { toBase64?: () => string }).toBase64;
      if (typeof native !== "function" && ciphertext.byteLength >= 32 * 1024) {
        encodedPlaintext.fill(0);
        await whenIdle();
        if (writeSeqByKey.get(recordKey) !== seq) return false;
      }
      return await putStoredRecord(
        {
          recordKey,
          ownerId,
          namespace,
          updatedAt: input.updatedAt ?? Date.now(),
          ivB64: bytesToBase64(iv),
          ciphertextB64: typeof native === "function" ? native.call(ciphertext) : bytesToBase64(ciphertext),
        },
        plaintextDigest,
      );
    } catch {
      // Ignore transient WebCrypto/IndexedDB failures.
      return false;
    } finally {
      encodedPlaintext.fill(0);
    }
  })();

  pendingWrites.add(work);
  try {
    return await work;
  } finally {
    pendingWrites.delete(work);
  }
}

export async function readEncryptedOwnerUiRecord<T>(input: {
  ownerId: string;
  vaultKey: string | null | undefined;
  namespace: string;
  /** Remove a single-use handoff atomically with its read, including across tabs. */
  consume?: boolean;
}): Promise<{ value: T; updatedAt: number } | null> {
  const ownerId = String(input.ownerId || "").trim();
  const namespace = String(input.namespace || "").trim();
  const vaultKey = String(input.vaultKey || "").trim();
  if (!ownerId || !namespace || !canSealOwnerUiCache(vaultKey)) return null;

  const recordKey = makeRecordKey(ownerId, namespace);
  const stored = await getStoredRecord(recordKey, input.consume);
  if (
    !stored ||
    stored.ownerId !== ownerId ||
    stored.namespace !== namespace ||
    typeof stored.ivB64 !== "string" ||
    typeof stored.ciphertextB64 !== "string"
  ) {
    return null;
  }

  try {
    const aesKey = await deriveOwnerUiAesKey(ownerId, vaultKey);
    const ivDecoded = base64ToBytes(stored.ivB64);
    if (ivDecoded.byteLength !== IV_BYTES) return null;
    const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
    iv.set(ivDecoded);
    const cipherDecoded = base64ToBytes(stored.ciphertextB64);
    const cipher = new Uint8Array(new ArrayBuffer(cipherDecoded.byteLength));
    cipher.set(cipherDecoded);
    const aad = makeAadBytes(ownerId, namespace);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      aesKey,
      cipher,
    );
    const plainBytes = new Uint8Array(plainBuf);
    try {
      const parsed = JSON.parse(new TextDecoder().decode(plainBytes)) as T;
      return {
        value: parsed,
        updatedAt: typeof stored.updatedAt === "number" ? stored.updatedAt : 0,
      };
    } finally {
      plainBytes.fill(0);
    }
  } catch {
    return null;
  }
}

export async function deleteEncryptedOwnerUiRecords(
  ownerId?: string,
  namespacePrefix?: string,
  retainNamespaces?: ReadonlySet<string>,
): Promise<boolean> {
  derivedAesKeyCache.clear();
  const cleanOwner = typeof ownerId === "string" ? ownerId.trim() : "";
  const cleanPrefix = typeof namespacePrefix === "string" ? namespacePrefix : "";

  const matchesNamespace = (namespace: unknown) =>
    typeof namespace === "string" &&
    namespace.startsWith(cleanPrefix) &&
    !retainNamespaces?.has(namespace);
  // Allowlist reconciliation always belongs to one owner and one resource type.
  if (retainNamespaces && (!cleanOwner || !cleanPrefix)) return false;

  if (!cleanOwner && !cleanPrefix) {
    for (const key of writeSeqByKey.keys()) {
      writeSeqByKey.set(key, (writeSeqByKey.get(key) ?? 0) + 1);
    }
    memoryRecords.clear();
    plaintextDigestByKey.clear();
  } else {
    for (const [key, entry] of memoryRecords.entries()) {
      const ownerMatches = !cleanOwner || entry.ownerId === cleanOwner;
      const prefixMatches = !cleanPrefix || matchesNamespace(entry.namespace);
      if (ownerMatches && prefixMatches) {
        writeSeqByKey.set(key, (writeSeqByKey.get(key) ?? 0) + 1);
        memoryRecords.delete(key);
        plaintextDigestByKey.delete(key);
      }
    }
    for (const key of writeSeqByKey.keys()) {
      const [recOwner = "", recNs = ""] = key.split("::");
      const ownerMatches = !cleanOwner || recOwner === cleanOwner;
      const prefixMatches = !cleanPrefix || matchesNamespace(recNs);
      if (ownerMatches && prefixMatches) {
        writeSeqByKey.set(key, (writeSeqByKey.get(key) ?? 0) + 1);
        plaintextDigestByKey.delete(key);
      }
    }
  }

  const { ok } = await withOpenDb(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RECORD_STORE, "readwrite");
        const store = tx.objectStore(RECORD_STORE);
        if (!cleanOwner && !cleanPrefix) {
          store.clear();
        } else if (cleanOwner) {
          const idx = store.index(OWNER_INDEX);
          const cursorReq = idx.openCursor(IDBKeyRange.only(cleanOwner));
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const val = cursor.value as StoredEncryptedUiRecord | null | undefined;
            if (!cleanPrefix || matchesNamespace(val?.namespace)) {
              cursor.delete();
            }
            cursor.continue();
          };
        } else {
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const val = cursor.value as StoredEncryptedUiRecord | null | undefined;
            if (matchesNamespace(val?.namespace)) {
              cursor.delete();
            }
            cursor.continue();
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("UI_CACHE_DELETE_FAILED"));
        tx.onabort = () => reject(tx.error ?? new Error("UI_CACHE_DELETE_ABORTED"));
      }),
  );
  return ok || !indexedDbAvailable();
}

/** Set while a sign-out or reset still has records to delete. It says nothing about whose. */
const PURGE_PENDING_KEY = "hushh.sealed-ui-purge-pending";

/** Delete everything for an owner who left. The mark stays if this fails or the app closes first. */
export async function purgeEncryptedOwnerUiRecords(ownerId?: string): Promise<boolean> {
  const earlierPurgeOpen = Boolean(getLocalItem(PURGE_PENDING_KEY));
  setLocalItem(PURGE_PENDING_KEY, "1");
  const purged = await deleteEncryptedOwnerUiRecords(ownerId).catch(() => false);
  // One owner's finished purge says nothing about another one that failed before it.
  if (purged && (!ownerId || !earlierPurgeOpen)) removeLocalItem(PURGE_PENDING_KEY);
  return purged;
}

/**
 * Finish an earlier unfinished purge. False while it still cannot be done. The
 * mark does not name an owner, so this deletes every sealed record. They are
 * only copies: the server has the data.
 */
export async function settlePendingOwnerUiPurge(): Promise<boolean> {
  return getLocalItem(PURGE_PENDING_KEY) ? purgeEncryptedOwnerUiRecords() : true;
}

/** Purge all encrypted UI cache records belonging to any owner other than `activeOwnerId`. */
export async function deleteEncryptedOwnerUiRecordsExceptOwner(
  activeOwnerId: string,
): Promise<void> {
  derivedAesKeyCache.clear();
  const cleanActive = String(activeOwnerId || "").trim();
  if (!cleanActive) return;

  for (const [key, entry] of memoryRecords.entries()) {
    if (entry.ownerId !== cleanActive) {
      writeSeqByKey.set(key, (writeSeqByKey.get(key) ?? 0) + 1);
      memoryRecords.delete(key);
      plaintextDigestByKey.delete(key);
    }
  }
  for (const key of writeSeqByKey.keys()) {
    const [recOwner = ""] = key.split("::");
    if (recOwner !== cleanActive) {
      writeSeqByKey.set(key, (writeSeqByKey.get(key) ?? 0) + 1);
      plaintextDigestByKey.delete(key);
    }
  }

  await withOpenDb(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RECORD_STORE, "readwrite");
        const store = tx.objectStore(RECORD_STORE);
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const val = cursor.value as StoredEncryptedUiRecord;
          if (val.ownerId !== cleanActive) {
            cursor.delete();
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("UI_CACHE_DELETE_FAILED"));
        tx.onabort = () => reject(tx.error ?? new Error("UI_CACHE_DELETE_ABORTED"));
      }),
  );
}

/** Test-only helper to inspect raw stored records and reset in-memory fallback. */
export function inspectRawMemoryUiCacheForTests(): ReadonlyMap<string, StoredEncryptedUiRecord> {
  return memoryRecords;
}

/** Test-only helper awaiting all fire-and-forget encrypted UI cache writes. */
export async function flushEncryptedOwnerUiWritesForTests(): Promise<void> {
  while (pendingWrites.size > 0) {
    await Promise.allSettled([...pendingWrites]);
  }
}

/** Test-only helper to close singleton IndexedDB connection and reset module caches. */
export function resetEncryptedOwnerUiCacheForTests(): void {
  const existingDb = sharedDbInstance;
  sharedDbInstance = null;
  sharedDbPromise = null;
  sharedDbFactory = null;
  try {
    existingDb?.close();
  } catch {
    // Ignore close errors in tests.
  }
  derivedAesKeyCache.clear();
  memoryRecords.clear();
  plaintextDigestByKey.clear();
  writeSeqByKey.clear();
}
