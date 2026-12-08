import { encryptData, decryptData, type EncryptedPayload } from "@/lib/vault/encrypt";

export type PeopleRecipientBackup = {
  keyId: string;
  publicKeyJwk: JsonWebKey;
  encryptedPrivateKey: EncryptedPayload;
};
export type PeopleKeyOwner = {
  ownerId: string;
  personRef: string;
  vaultKey: string;
  assertCurrent: () => void;
};
const purpose = "hussh-people-message-key-v1";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
function publicPart(value: JsonWebKey): JsonWebKey {
  if (value.kty !== "EC" || value.crv !== "P-256" || typeof value.x !== "string" || typeof value.y !== "string"
      || !/^[A-Za-z0-9_-]{43}$/u.test(value.x) || !/^[A-Za-z0-9_-]{43}$/u.test(value.y)) throw new Error("Invalid private message key.");
  return { kty: "EC", crv: "P-256", x: value.x, y: value.y };
}

function validateBackup(backup: PeopleRecipientBackup): void {
  const invalid = () => new Error("The private message key backup is invalid.");
  if (!backup || !uuid.test(backup.keyId) || !backup.publicKeyJwk || !backup.encryptedPrivateKey
      || Object.keys(backup.publicKeyJwk).sort().join() !== "crv,kty,x,y") throw invalid();
  publicPart(backup.publicKeyJwk);
  const encrypted = backup.encryptedPrivateKey;
  if (encrypted.algorithm !== "aes-256-gcm" || encrypted.encoding !== "base64"
      || Object.keys(encrypted).sort().join() !== "algorithm,ciphertext,encoding,iv,tag") throw invalid();
  for (const [value, minimum, maximum] of [[encrypted.ciphertext, 1, 9000], [encrypted.iv, 12, 12], [encrypted.tag, 16, 16]] as const) {
    if (typeof value !== "string" || value.length > 12000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) throw invalid();
    const binary = atob(value);
    if (binary.length < minimum || binary.length > maximum || btoa(binary) !== value) throw invalid();
  }
}

function sameBackup(left: PeopleRecipientBackup, right: PeopleRecipientBackup): boolean {
  validateBackup(left);
  return left.keyId === right.keyId
    && (["kty", "crv", "x", "y"] as const).every(field => left.publicKeyJwk[field] === right.publicKeyJwk[field])
    && (["algorithm", "encoding", "ciphertext", "iv", "tag"] as const).every(field => left.encryptedPrivateKey[field] === right.encryptedPrivateKey[field]);
}

/** Purpose-specific key custody. Only the vault-encrypted backup may persist. */
export async function createPeopleRecipientBackup(owner: PeopleKeyOwner): Promise<PeopleRecipientBackup> {
  owner.assertCurrent();
  if (!owner.ownerId || !uuid.test(owner.personRef)) throw new Error("The message account is unavailable.");
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  owner.assertCurrent();
  const privateKey = await crypto.subtle.exportKey("jwk", pair.privateKey);
  try {
    owner.assertCurrent();
    const publicKeyJwk = publicPart(privateKey);
    const keyId = crypto.randomUUID();
    const encryptedPrivateKey = await encryptData(JSON.stringify({ purpose, ownerId: owner.ownerId,
      personRef: owner.personRef, keyId, privateKey }), owner.vaultKey);
    owner.assertCurrent();
    return { keyId, publicKeyJwk, encryptedPrivateKey };
  } finally { privateKey.d = undefined; }
}

export async function recoverPeopleRecipientKey(owner: PeopleKeyOwner, backup: PeopleRecipientBackup): Promise<CryptoKey> {
  owner.assertCurrent();
  validateBackup(backup);
  const expectedPublic = publicPart(backup.publicKeyJwk);
  const payload: unknown = JSON.parse(await decryptData(backup.encryptedPrivateKey, owner.vaultKey));
  owner.assertCurrent();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("The private message key backup is invalid.");
  const stored = payload as { purpose?: unknown; ownerId?: unknown; personRef?: unknown; keyId?: unknown; privateKey?: JsonWebKey };
  const privateKey = stored.privateKey;
  try {
    if (stored.purpose !== purpose || stored.ownerId !== owner.ownerId || stored.personRef !== owner.personRef
        || stored.keyId !== backup.keyId || !privateKey || typeof privateKey.d !== "string"
        || !/^[A-Za-z0-9_-]{43}$/u.test(privateKey.d)
        || JSON.stringify(publicPart(privateKey)) !== JSON.stringify(expectedPublic)) throw new Error("The private message key backup does not match this account.");
    const key = await crypto.subtle.importKey("jwk", privateKey, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveKey"]);
    owner.assertCurrent();
    return key;
  } finally { if (privateKey) privateKey.d = undefined; }
}

export type PeopleKeyState = { enabled: false } | { enabled: true; personRef: string; key: PeopleRecipientBackup | null };
export class PeopleKeyChangedError extends Error {}

/** Recover before writing. A second installation adopts the committed winner. */
export async function bootstrapPeopleRecipientKey(owner: Omit<PeopleKeyOwner, "personRef">, directory: {
  read: () => Promise<PeopleKeyState>;
  register: (record: PeopleRecipientBackup, expectedActiveKeyId: null) => Promise<{ personRef: string; key: PeopleRecipientBackup }>;
}): Promise<{ owner: PeopleKeyOwner; backup: PeopleRecipientBackup; privateKey: CryptoKey } | null> {
  owner.assertCurrent();
  let state = await directory.read();
  owner.assertCurrent();
  if (state.enabled === false) return null;
  if (state.enabled !== true || !uuid.test(state.personRef)) throw new Error("The message account is unavailable.");
  const personRef = state.personRef;
  const currentOwner = { ...owner, personRef };
  if (!state.key) {
    const candidate = await createPeopleRecipientBackup(currentOwner);
    try {
      owner.assertCurrent();
      const registered = await directory.register(candidate, null);
      owner.assertCurrent();
      // Enrollment must return the exact backup it accepted, not an unverified
      // replacement. A concurrent winner is recovered through the read path.
      if (registered.personRef !== personRef || !sameBackup(registered.key, candidate)) throw new Error("The message key registration changed.");
      state = { enabled: true, ...registered };
    } catch (error) {
      owner.assertCurrent();
      if (!(error instanceof PeopleKeyChangedError)) throw error;
      state = await directory.read();
      owner.assertCurrent();
      if (!state.enabled || state.personRef !== personRef || !state.key) throw new Error("The message key changed. Try again.");
    }
  }
  if (!state.enabled || !state.key) throw new Error("The private message key is unavailable.");
  const privateKey = await recoverPeopleRecipientKey(currentOwner, state.key);
  owner.assertCurrent();
  return { owner: currentOwner, backup: state.key, privateKey };
}

/** One unlocked owner episode; cached private handles never outlive that episode. */
export class PeopleMessageKeyring {
  private readonly keys = new Map<string, Promise<CryptoKey>>();
  private readonly settled = new Set<string>();
  private readonly queued = new Map<string, { resolve: (key: CryptoKey) => void; reject: (error: unknown) => void }>();
  private readonly inFlight = new Set<{ resolve: (key: CryptoKey) => void; reject: (error: unknown) => void }>();
  private readonly abort = new AbortController();
  private scheduled = false;
  private disposed = false;
  private owner: PeopleKeyOwner | null;
  private fetchBackups: ((keyIds: string[], signal: AbortSignal) => Promise<PeopleRecipientBackup[]>) | null;
  constructor(owner: PeopleKeyOwner,
    fetchBackups: (keyIds: string[], signal: AbortSignal) => Promise<PeopleRecipientBackup[]>) {
    this.owner = owner; this.fetchBackups = fetchBackups;
  }

  assertCurrent = (): void => {
    if (this.disposed || !this.owner) throw new Error("Unlock your account again to open this message.");
    this.owner.assertCurrent();
  };
  resolvePrivateKey = async (keyId: string): Promise<CryptoKey> => {
    this.assertCurrent();
    if (!keyId || keyId.length > 160) throw new Error("The private message key is unavailable.");
    let pending = this.keys.get(keyId);
    if (!pending) {
      if (this.keys.size - this.settled.size >= 128) throw new Error("Too many message keys are loading. Try again.");
      pending = new Promise<CryptoKey>((resolve, reject) => {
        this.queued.set(keyId, { resolve, reject });
        if (!this.scheduled) {
          this.scheduled = true;
          queueMicrotask(() => { void this.flush(); });
        }
      });
      this.keys.set(keyId, pending);
      const request = pending;
      void pending.then(() => {
        if (this.keys.get(keyId) !== request) return;
        this.settled.add(keyId);
        while (this.settled.size > 64) {
          const oldest = [...this.keys.keys()].find(id => this.settled.has(id))!;
          this.keys.delete(oldest); this.settled.delete(oldest);
        }
      }, () => { if (this.keys.get(keyId) === request) this.keys.delete(keyId); });
    } else {
      this.keys.delete(keyId); this.keys.set(keyId, pending);
    }
    const key = await pending;
    this.assertCurrent();
    return key;
  };
  private async readBackups(ids: string[]): Promise<PeopleRecipientBackup[]> {
    this.assertCurrent();
    const loadBackups = this.fetchBackups!;
    const controller = new AbortController();
    let reject!: (error: Error) => void;
    const cancelled = new Promise<never>((_, refuse) => { reject = refuse; });
    const abort = () => { controller.abort(); reject(new Error("The vault session ended.")); };
    this.abort.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      controller.abort(); reject(new Error("The private message keys took too long to load. Try again."));
    }, 30_000);
    try { return await Promise.race([loadBackups(ids, controller.signal), cancelled]); }
    finally { clearTimeout(timer); this.abort.signal.removeEventListener("abort", abort); }
  }
  private async flush(): Promise<void> {
    const batch = [...this.queued];
    this.queued.clear(); this.scheduled = false;
    if (!batch.length) return;
    for (const [, deferred] of batch) this.inFlight.add(deferred);
    try {
      this.assertCurrent();
      const ids = batch.map(([id]) => id);
      const records = await this.readBackups(ids);
      this.assertCurrent();
      if (!Array.isArray(records) || records.length > ids.length
          || new Set(records.map(record => record.keyId)).size !== records.length
          || records.some(record => !ids.includes(record.keyId))) throw new Error("The private message key response is invalid.");
      const backups = new Map(records.map(record => [record.keyId, record]));
      await Promise.all(batch.map(async ([id, deferred]) => {
        try {
          const backup = backups.get(id);
          if (!backup) throw new Error("The private message key is unavailable.");
          deferred.resolve(await recoverPeopleRecipientKey({ ...this.owner!, assertCurrent: this.assertCurrent }, backup));
        } catch (error) { deferred.reject(error); }
      }));
    } catch (error) { for (const [, deferred] of batch) deferred.reject(error); }
    finally { for (const [, deferred] of batch) this.inFlight.delete(deferred); }
  }
  dispose(): void {
    this.disposed = true; this.abort.abort(); this.keys.clear(); this.settled.clear();
    this.owner = null; this.fetchBackups = null;
    for (const deferred of this.queued.values()) deferred.reject(new Error("The vault session ended."));
    this.queued.clear();
    for (const deferred of this.inFlight) deferred.reject(new Error("The vault session ended."));
    this.inFlight.clear();
  }
}
