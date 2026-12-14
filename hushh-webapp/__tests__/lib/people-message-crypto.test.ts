// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/capacitor/platform", () => ({ isNative: () => false }));
vi.mock("@/lib/capacitor", () => ({ HushhKeychain: { get: async () => ({ value: null }), set: async () => undefined, delete: async () => undefined } }));

import { createPeopleRecipientBackup, PeopleMessageKeyring, type PeopleKeyOwner, type PeopleRecipientBackup } from "@/lib/direct-messages/people-message-keys";
import { openPeopleAttachment, openPeopleMessage, sealPeopleEdit, sealPeopleMessage, type OpenablePeopleMessage, type SealedPeopleMessage } from "@/lib/direct-messages/people-message-crypto";

const vault = "ab".repeat(32);
const otherVault = "cd".repeat(32);
const change = (value: string) => (value[0] === "A" ? "B" : "A") + value.slice(1);
function received(message: SealedPeopleMessage, ref: string): OpenablePeopleMessage {
  return { ...message, recipientPersonRef: ref, envelope: message.recipients.find(recipient => recipient.personRef === ref)!.envelope };
}
async function conversation() {
  const aliceRef = crypto.randomUUID(), bobRef = crypto.randomUUID();
  const aliceOwner = { ownerId: "synthetic-alice", personRef: aliceRef, vaultKey: vault, assertCurrent: () => undefined };
  const bobOwner = { ownerId: "synthetic-bob", personRef: bobRef, vaultKey: otherVault, assertCurrent: () => undefined };
  const alice = await createPeopleRecipientBackup(aliceOwner), bob = await createPeopleRecipientBackup(bobOwner);
  return { alice, bob, aliceRef, bobRef, aliceOwner, bobOwner, aliceReader: reader(aliceOwner, alice), bobReader: reader(bobOwner, bob),
    input: { conversationId: crypto.randomUUID(), clientMessageId: crypto.randomUUID(),
    senderPersonRef: aliceRef, revision: 0, rosterVersion: "a".repeat(64), text: "Private meeting details",
    members: [{ personRef: aliceRef, ...alice }, { personRef: bobRef, ...bob }] } };
}
function reader(owner: PeopleKeyOwner, backup: PeopleRecipientBackup) {
  const keyring = new PeopleMessageKeyring(owner, async ids => ids.includes(backup.keyId) ? [backup] : []);
  return { personRef: owner.personRef, resolvePrivateKey: keyring.resolvePrivateKey, assertCurrent: keyring.assertCurrent, keyring };
}
beforeEach(() => vi.stubGlobal("indexedDB", { open: () => { throw new Error("Private message keys must not use the legacy raw-key store"); } }));
afterEach(() => vi.unstubAllGlobals());

describe("People client message envelope", () => {
  it("encrypts exact text, filenames and file bytes for both actual participants", async () => {
    const { input, aliceReader, bobReader } = await conversation();
    const png = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,0]);
    const sealed = await sealPeopleMessage({ ...input, text: "  café\n\u0000秘密 👩🏽‍💻  ", file: new File([png], "private-family.png", { type: "image/png" }) });
    const wire = JSON.stringify(sealed);
    expect(wire).not.toContain("秘密"); expect(wire).not.toContain("private-family.png");
    expect(wire).not.toContain("image/png"); expect(wire).not.toContain("synthetic-alice");
    for (const owner of [aliceReader, bobReader]) {
      const message = received(sealed, owner.personRef);
      const opened = await openPeopleMessage(owner, message);
      expect(opened.text).toBe("  café\n\u0000秘密 👩🏽‍💻  ");
      expect(opened.attachment).toMatchObject({ name: "private-family.png", mimeType: "image/png", size: png.length, kind: "photo" });
      const file = await openPeopleAttachment(owner, message, sealed.attachment!);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);
    }
  });

  it("binds the wrapped key to recipient, context, revision, reply and payload purposes", async () => {
    const { aliceRef, bobRef, input, bobReader } = await conversation();
    const sealed = await sealPeopleMessage({ ...input, replyToMessageId: crypto.randomUUID() });
    const message = received(sealed, bobRef);
    for (const mutation of [ { conversationId: crypto.randomUUID() }, { clientMessageId: crypto.randomUUID() },
      { senderPersonRef: crypto.randomUUID() }, { revision: 1 }, { replyToMessageId: crypto.randomUUID() },
      { recipientPersonRef: aliceRef }, { ciphertext: change(message.ciphertext) }, { iv: change(message.iv) },
      { envelope: { ...message.envelope, recipientKeyId: "other-key" } },
      { envelope: { ...message.envelope, ciphertext: change(message.envelope.ciphertext) } },
      { deletedForEveryoneAt: new Date().toISOString() } ]) {
      await expect(openPeopleMessage(bobReader, { ...message, ...mutation })).rejects.toThrow();
    }
    await expect(openPeopleMessage({ ...bobReader, personRef: crypto.randomUUID() }, message)).rejects.toThrow();
    await expect(openPeopleMessage(bobReader, { ...message, ciphertext: message.envelope.ciphertext, iv: message.envelope.iv })).rejects.toThrow();
  });

  it("recovers historical keys after complete device loss and subsequent key rotation", async () => {
    const { bob, bobRef, input, bobOwner, bobReader } = await conversation();
    const sealed = await sealPeopleMessage(input);
    const message = received(sealed, bobRef);
    bobReader.keyring.dispose();
    const restored = reader(bobOwner, bob);
    expect((await openPeopleMessage(restored, message)).text).toBe(input.text);
    await expect(openPeopleMessage(reader({ ...bobOwner, vaultKey: vault }, bob), message)).rejects.toThrow();
    const rotated = await createPeopleRecipientBackup(bobOwner);
    const currentOnly = reader(bobOwner, rotated);
    await expect(openPeopleMessage(currentOnly, message)).rejects.toThrow();
    // Recovery of the historical encrypted backup stays independent of the current key.
    expect((await openPeopleMessage(reader(bobOwner, bob), message)).text).toBe(input.text);
  });

  it("edits only the sender's body with a fresh revision while preserving the original file", async () => {
    const { aliceRef, bobRef, input, aliceReader, bobReader } = await conversation();
    const sealed = await sealPeopleMessage({ ...input, file: new File(["private document"], "private.txt", { type: "text/plain" }) });
    const original = received(sealed, aliceRef);
    const edit = await sealPeopleEdit(aliceReader, original, "Changed caption");
    expect(edit.expectedRevision).toBe(0); expect(edit.iv).not.toBe(original.iv);
    const latest = { ...received(sealed, bobRef), ...edit, revision: 1 };
    expect((await openPeopleMessage(bobReader, latest)).text).toBe("Changed caption");
    expect(await (await openPeopleAttachment(bobReader, latest, sealed.attachment!)).text()).toBe("private document");
    await expect(sealPeopleEdit(bobReader, received(sealed, bobRef), "Forgery")).rejects.toThrow();
    await expect(openPeopleMessage(bobReader, { ...latest, revision: 0 })).rejects.toThrow();
    await expect(openPeopleAttachment(bobReader, latest,
      { ...sealed.attachment!, ciphertext: change(sealed.attachment!.ciphertext) })).rejects.toThrow();
  });

  it("rejects changed rosters, missing keys and lost owner episodes without producing a request", async () => {
    const { input, aliceReader } = await conversation();
    await expect(sealPeopleMessage({ ...input, members: [input.members[0]!] })).rejects.toThrow();
    await expect(sealPeopleMessage({ ...input, members: [...input.members, input.members[0]!] })).rejects.toThrow();
    await expect(sealPeopleMessage({ ...input, members: [input.members[0]!, { ...input.members[1]!, publicKeyJwk: {} }] })).rejects.toThrow();
    let checks = 0;
    await expect(sealPeopleMessage({ ...input, assertCurrent: () => { if (++checks > 1) throw new Error("Owner changed"); } })).rejects.toThrow("Owner changed");
    await expect(sealPeopleMessage({ ...input, text: "\ud800" })).rejects.toThrow("invalid Unicode");
    const text = "🫶".repeat(4000);
    const sealed = await sealPeopleMessage({ ...input, text });
    expect((await openPeopleMessage(aliceReader, received(sealed, input.senderPersonRef))).text).toBe(text);
  });
});
