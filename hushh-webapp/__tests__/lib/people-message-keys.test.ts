// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { bootstrapPeopleRecipientKey, PeopleKeyChangedError, createPeopleRecipientBackup, recoverPeopleRecipientKey, PeopleMessageKeyring, type PeopleKeyOwner, type PeopleRecipientBackup } from "@/lib/direct-messages/people-message-keys";

function owner(): PeopleKeyOwner {
  return { ownerId: `acct_${"a".repeat(32)}`, personRef: crypto.randomUUID(), vaultKey: "ab".repeat(32), assertCurrent: () => undefined };
}
const change = (value: string) => (value[0] === "A" ? "B" : "A") + value.slice(1);

describe("People message private-key custody", () => {
  it("exports only a vault-encrypted backup and restores a nonextractable private handle", async () => {
    const account = owner();
    const backup = await createPeopleRecipientBackup(account);
    expect(Object.keys(backup).sort()).toEqual(["encryptedPrivateKey", "keyId", "publicKeyJwk"]);
    expect(backup.publicKeyJwk).not.toHaveProperty("d");
    expect(JSON.stringify(backup)).not.toContain(account.ownerId);
    expect(JSON.stringify(backup)).not.toContain(account.personRef);
    const key = await recoverPeopleRecipientKey(account, backup);
    expect(key.type).toBe("private"); expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("jwk", key)).rejects.toThrow();
  });

  it("rejects swapping backups across accounts, purposes, key versions or vaults", async () => {
    const account = owner();
    const backup = await createPeopleRecipientBackup(account);
    const another = await createPeopleRecipientBackup(account);
    await expect(recoverPeopleRecipientKey({ ...account, ownerId: "another-account" }, backup)).rejects.toThrow();
    await expect(recoverPeopleRecipientKey({ ...account, personRef: crypto.randomUUID() }, backup)).rejects.toThrow();
    await expect(recoverPeopleRecipientKey({ ...account, vaultKey: "cd".repeat(32) }, backup)).rejects.toThrow();
    await expect(recoverPeopleRecipientKey(account, { ...backup, keyId: another.keyId })).rejects.toThrow();
    await expect(recoverPeopleRecipientKey(account, { ...backup, publicKeyJwk: another.publicKeyJwk })).rejects.toThrow();
    await expect(recoverPeopleRecipientKey(account, { ...backup, encryptedPrivateKey: {
      ...backup.encryptedPrivateKey, ciphertext: change(backup.encryptedPrivateKey.ciphertext),
    } })).rejects.toThrow();
    for (const encryptedPrivateKey of [
      { ...backup.encryptedPrivateKey, iv: "a".repeat(12) },
      { ...backup.encryptedPrivateKey, tag: "b".repeat(22) },
      { ...backup.encryptedPrivateKey, ciphertext: "a".repeat(12004) },
    ]) await expect(recoverPeopleRecipientKey(account, { ...backup, encryptedPrivateKey })).rejects.toThrow();
  });

  it("coalesces current and historical backup reads for a page without per-message requests", async () => {
    const account = owner();
    const first = await createPeopleRecipientBackup(account), rotated = await createPeopleRecipientBackup(account);
    const fetch = vi.fn(async (_ids: string[]) => [first, rotated]);
    const ring = new PeopleMessageKeyring(account, fetch);
    const [a, b, same] = await Promise.all([ring.resolvePrivateKey(first.keyId), ring.resolvePrivateKey(rotated.keyId), ring.resolvePrivateKey(first.keyId)]);
    expect(a).toBe(same); expect(a).not.toBe(b);
    expect(fetch).toHaveBeenCalledOnce(); expect(fetch.mock.calls[0]![0].sort()).toEqual([first.keyId, rotated.keyId].sort());
    await ring.resolvePrivateKey(first.keyId);
    expect(fetch).toHaveBeenCalledOnce();
    ring.dispose();
    await expect(ring.resolvePrivateKey(first.keyId)).rejects.toThrow();
  });

  it("retires queued and in-flight recovery on vault lock or account departure", async () => {
    const account = owner();
    const backup = await createPeopleRecipientBackup(account);
    const queuedFetch = vi.fn(async () => [backup]);
    const queued = new PeopleMessageKeyring(account, queuedFetch);
    const beforeDispatch = queued.resolvePrivateKey(backup.keyId);
    queued.dispose();
    await expect(beforeDispatch).rejects.toThrow();
    expect(queuedFetch).not.toHaveBeenCalled();
    let complete!: (records: PeopleRecipientBackup[]) => void;
    const pending = new PeopleMessageKeyring(account, () => new Promise(resolve => { complete = resolve; }));
    const duringRecovery = pending.resolvePrivateKey(backup.keyId);
    await Promise.resolve();
    pending.dispose();
    await expect(duringRecovery).rejects.toThrow();
    complete([backup]);
    let admitted = true;
    const warm = new PeopleMessageKeyring({ ...account, assertCurrent: () => { if (!admitted) throw new Error("Account changed"); } }, async () => [backup]);
    await warm.resolvePrivateKey(backup.keyId);
    admitted = false;
    await expect(warm.resolvePrivateKey(backup.keyId)).rejects.toThrow("Account changed");
  });

  it("does not cache an unavailable backup or silently rotate a failed recovery", async () => {
    const account = owner();
    const backup = await createPeopleRecipientBackup(account);
    let attempts = 0;
    const fetch = vi.fn(async () => ++attempts === 1 ? [] : [backup]);
    const ring = new PeopleMessageKeyring(account, fetch);
    await expect(ring.resolvePrivateKey(backup.keyId)).rejects.toThrow();
    expect((await ring.resolvePrivateKey(backup.keyId)).extractable).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    const invalid = new PeopleMessageKeyring(account, async () => [{ ...backup, keyId: "not-requested" }]);
    await expect(invalid.resolvePrivateKey(backup.keyId)).rejects.toThrow("response is invalid");
  });

  it("bounds an unresponsive recovery read, aborts its transport and permits a fresh retry", async () => {
    const account = owner();
    const backup = await createPeopleRecipientBackup(account);
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<(_ids: string[], signal: AbortSignal) => Promise<PeopleRecipientBackup[]>>()
        .mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce([backup]);
      const ring = new PeopleMessageKeyring(account, fetch);
      const refused = expect(ring.resolvePrivateKey(backup.keyId)).rejects.toThrow("took too long");
      await vi.advanceTimersByTimeAsync(30_000);
      await refused;
      expect(fetch.mock.calls[0]?.[1].aborted).toBe(true);
      expect((await ring.resolvePrivateKey(backup.keyId)).extractable).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(2);
      ring.dispose();
    } finally { vi.useRealTimers(); }
  });

  it("adopts the first committed key across two installations without replacing its recovery record", async () => {
    const account = owner();
    const winner = await createPeopleRecipientBackup(account);
    const read = vi.fn().mockResolvedValueOnce({ enabled: true, personRef: account.personRef, key: null })
      .mockResolvedValueOnce({ enabled: true, personRef: account.personRef, key: winner });
    const register = vi.fn(async (_record: PeopleRecipientBackup, _expected: null) => { throw new PeopleKeyChangedError(); });
    const session = await bootstrapPeopleRecipientKey(account, { read, register });
    expect(session?.backup).toEqual(winner); expect(session?.privateKey.extractable).toBe(false);
    expect(register).toHaveBeenCalledOnce(); expect(register.mock.calls[0]?.length).toBe(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("recovers a newly enrolled backup despite database JSON object ordering", async () => {
    const account = owner();
    const session = await bootstrapPeopleRecipientKey(account, {
      read: async () => ({ enabled: true, personRef: account.personRef, key: null }),
      register: async (key, expected) => {
        expect(expected).toBeNull();
        const { publicKeyJwk: pub, encryptedPrivateKey: encrypted } = key;
        return { personRef: account.personRef, key: { keyId: key.keyId,
          publicKeyJwk: { y: pub.y, x: pub.x, crv: pub.crv, kty: pub.kty },
          encryptedPrivateKey: { iv: encrypted.iv, tag: encrypted.tag, ciphertext: encrypted.ciphertext,
            encoding: encrypted.encoding, algorithm: encrypted.algorithm } } };
      },
    });
    expect(session?.privateKey.extractable).toBe(false);
  });

  it("recovers an existing key and never enrolls through a wrong vault, changed account or disabled feature", async () => {
    const account = owner();
    const key = await createPeopleRecipientBackup(account);
    const register = vi.fn();
    const read = vi.fn(async () => ({ enabled: true as const, personRef: account.personRef, key }));
    expect((await bootstrapPeopleRecipientKey(account, { read, register }))?.backup).toEqual(key);
    await expect(bootstrapPeopleRecipientKey({ ...account, vaultKey: "cd".repeat(32) }, { read, register })).rejects.toThrow();
    let current = true;
    const expired = { ...account, assertCurrent: () => { if (!current) throw new Error("Account changed"); } };
    await expect(bootstrapPeopleRecipientKey(expired, { read: async () => { current = false; return read(); }, register })).rejects.toThrow("Account changed");
    expect(await bootstrapPeopleRecipientKey(account, { read: async () => ({ enabled: false }), register })).toBeNull();
    expect(register).not.toHaveBeenCalled();
  });
});
