// @vitest-environment node
import { describe, expect, it } from "vitest";
import { canonicalJson } from "@/lib/services/owner-pod-crypto";
import type { SealedPeopleMessage } from "@/lib/direct-messages/people-message-crypto";
import { resolvePinnedPeopleSigner, signPeopleMessage, verifyPeopleMessageSignature } from "@/lib/direct-messages/people-message-signatures";

const alice = "11111111-1111-4111-8111-111111111111";
const bob = "22222222-2222-4222-8222-222222222222";
function message(): SealedPeopleMessage {
  const recipient = (personRef: string) => ({ personRef, envelope: {
    algorithm: "ECDH-P256-AES256-GCM" as const, recipientKeyId: `key-${personRef}`,
    ciphertext: "wrapped-key", iv: "recipient-iv",
    senderEphemeralPublicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y", ext: true, key_ops: [] },
  } });
  return { algorithm: "people-aes256gcm-recipient-v1", conversationId: "33333333-3333-4333-8333-333333333333",
    clientMessageId: "44444444-4444-4444-8444-444444444444", senderPersonRef: alice, revision: 0,
    replyToMessageId: null, rosterVersion: "a".repeat(64), ciphertext: "sealed-message", iv: "body-iv",
    recipients: [recipient(alice), recipient(bob)],
    attachment: { ciphertext: "sealed-file", iv: "file-iv", ciphertextSha256: "b".repeat(64) } };
}
async function signer() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { pair, senderDeviceId: "alice-device", signingKeyId: "alice-signing-key" };
}
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
async function pinFor(publicKey: CryptoKey, payload: SealedPeopleMessage, senderDeviceId: string, signingKeyId: string) {
  const spki = await crypto.subtle.exportKey("spki", publicKey);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", spki));
  return { version: 1 as const, ownerPersonRef: bob, conversationId: payload.conversationId, senderPersonRef: alice,
    senderDeviceId, signingKeyId, publicKeySha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") };
}
async function trustedFor(publicKey: CryptoKey, payload: SealedPeopleMessage, senderDeviceId: string, signingKeyId: string) {
  const pin = await pinFor(publicKey, payload, senderDeviceId, signingKeyId);
  return resolvePinnedPeopleSigner({ pin, ownerPersonRef: bob, conversationId: payload.conversationId,
    senderPersonRef: alice, senderDeviceId, signingKeyId, publicKey });
}

describe("People message sender signature prerequisite", () => {
  it("verifies only with the independently supplied expected identity and key", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    const proof = await signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey });
    const trusted = await trustedFor(pair.publicKey, payload, senderDeviceId, signingKeyId);
    const verified = await verifyPeopleMessageSignature(payload, proof, trusted);
    expect(verified).toEqual(payload);
    expect(Object.isFrozen(verified)).toBe(true);
    expect(Object.isFrozen(verified.recipients[0]!.envelope)).toBe(true);
    await expect(verifyPeopleMessageSignature(payload, proof, { ...trusted, senderPersonRef: bob })).rejects.toThrow();
    await expect(verifyPeopleMessageSignature(payload, proof, { ...trusted, senderDeviceId: "other-device" })).rejects.toThrow();
    await expect(verifyPeopleMessageSignature(payload, proof, { ...trusted, signingKeyId: "other-key" })).rejects.toThrow();
    const attacker = await signer();
    await expect(verifyPeopleMessageSignature(payload, proof, { ...trusted, publicKey: attacker.pair.publicKey })).rejects.toThrow();
    const forgery = await signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: attacker.pair.privateKey });
    await expect(verifyPeopleMessageSignature(payload, forgery, trusted)).rejects.toThrow();
  });

  it("refuses unpinned or substituted devices and cross-account pins", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    const pin = await pinFor(pair.publicKey, payload, senderDeviceId, signingKeyId);
    const input = { pin, ownerPersonRef: bob, conversationId: payload.conversationId, senderPersonRef: alice,
      senderDeviceId, signingKeyId, publicKey: pair.publicKey };
    await expect(resolvePinnedPeopleSigner({ ...input, pin: null })).rejects.toThrow();
    await expect(resolvePinnedPeopleSigner({ ...input, ownerPersonRef: crypto.randomUUID() })).rejects.toThrow();
    await expect(resolvePinnedPeopleSigner({ ...input, conversationId: crypto.randomUUID() })).rejects.toThrow();
    await expect(resolvePinnedPeopleSigner({ ...input, senderDeviceId: "replacement-device" })).rejects.toThrow();
    await expect(resolvePinnedPeopleSigner({ ...input, signingKeyId: "replacement-key" })).rejects.toThrow();
    const attacker = await signer();
    await expect(resolvePinnedPeopleSigner({ ...input, publicKey: attacker.pair.publicKey })).rejects.toThrow();
    let checks = 0;
    await expect(resolvePinnedPeopleSigner({ ...input, assertCurrent: () => { if (++checks > 1) throw new Error("Owner changed"); } })).rejects.toThrow("Owner changed");
    const trusted = await resolvePinnedPeopleSigner(input);
    const proof = await signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey });
    await expect(verifyPeopleMessageSignature(payload, proof, { ...trusted })).rejects.toThrow("Verify this person");
  });

  it("uses the accepted pin snapshot even if the caller mutates the pin during an async check", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    const pin = await pinFor(pair.publicKey, payload, senderDeviceId, signingKeyId);
    const pending = resolvePinnedPeopleSigner({ pin, ownerPersonRef: bob, conversationId: payload.conversationId,
      senderPersonRef: alice, senderDeviceId, signingKeyId, publicKey: pair.publicKey });
    pin.publicKeySha256 = "0".repeat(64);
    const trusted = await pending;
    const proof = await signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey });
    await expect(verifyPeopleMessageSignature(payload, proof, trusted)).resolves.toEqual(payload);
  });

  it("returns a verified immutable snapshot when the input changes during verification", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    const trusted = await trustedFor(pair.publicKey, payload, senderDeviceId, signingKeyId);
    const proof = await signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey });
    const pending = verifyPeopleMessageSignature(payload, proof, trusted);
    payload.ciphertext = "changed after verify began";
    const verified = await pending;
    expect(verified.ciphertext).toBe("sealed-message");
    expect(Object.isFrozen(verified)).toBe(true);
  });

  it("rejects changes to identities, context, ciphertext, recipients and attachments", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    const proof = await signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey });
    const trusted = await trustedFor(pair.publicKey, payload, senderDeviceId, signingKeyId);
    const changed: SealedPeopleMessage[] = [
      { ...payload, senderPersonRef: bob }, { ...payload, conversationId: crypto.randomUUID() },
      { ...payload, clientMessageId: crypto.randomUUID() }, { ...payload, replyToMessageId: crypto.randomUUID() },
      { ...payload, revision: 1 }, { ...payload, rosterVersion: "c".repeat(64) },
      { ...payload, ciphertext: "changed" }, { ...payload, iv: "changed" },
      { ...payload, recipients: [...payload.recipients].reverse() },
      { ...payload, recipients: [{ ...payload.recipients[0]!, envelope: { ...payload.recipients[0]!.envelope, ciphertext: "changed" } }, payload.recipients[1]!] },
      { ...payload, attachment: { ...payload.attachment!, ciphertext: "changed" } },
      { ...payload, attachment: { ...payload.attachment!, ciphertextSha256: "c".repeat(64) } },
      { ...payload, attachment: null },
    ];
    for (const variant of changed) await expect(verifyPeopleMessageSignature(variant, proof, trusted)).rejects.toThrow();
    await expect(verifyPeopleMessageSignature(payload, { ...proof, signature: `${proof.signature.slice(0, -1)}!` }, trusted)).rejects.toThrow();
  });

  it("rejects a valid signature from a different protocol domain", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    const wrongDomain = new TextEncoder().encode(canonicalJson(["hussh-call-signal-v1", senderDeviceId, signingKeyId, payload]));
    const wrongSignature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, wrongDomain));
    await expect(verifyPeopleMessageSignature(payload, { algorithm: "ECDSA-P256-SHA256-v1", senderDeviceId,
      signingKeyId, signature: base64url(wrongSignature) }, await trustedFor(pair.publicKey, payload, senderDeviceId, signingKeyId))).rejects.toThrow();
  });

  it("accepts the current 5 MiB inline payload and rejects an oversized wire object", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    payload.attachment!.ciphertext = "a".repeat(Math.ceil((5 * 1024 * 1024 + 16) * 4 / 3));
    const proof = await signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey });
    await expect(verifyPeopleMessageSignature(payload, proof,
      await trustedFor(pair.publicKey, payload, senderDeviceId, signingKeyId))).resolves.toEqual(payload);
    payload.attachment!.ciphertext = "a".repeat(8 * 1024 * 1024);
    await expect(signPeopleMessage({ message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey })).rejects.toThrow();
  });

  it("refuses non-wire values, unsupported keys, edits and ended owner sessions", async () => {
    const { pair, senderDeviceId, signingKeyId } = await signer();
    const payload = message();
    const input = { message: payload, senderDeviceId, signingKeyId, privateKey: pair.privateKey };
    await expect(signPeopleMessage({ ...input, message: { ...payload, revision: 1 } })).rejects.toThrow();
    await expect(signPeopleMessage({ ...input, message: { ...payload, unexpected: undefined } as SealedPeopleMessage })).rejects.toThrow();
    let getterRead = false;
    const getterMessage = { ...payload } as SealedPeopleMessage;
    Object.defineProperty(getterMessage, "unexpected", { enumerable: true, get: () => { getterRead = true; return "hidden"; } });
    await expect(signPeopleMessage({ ...input, message: getterMessage })).rejects.toThrow();
    expect(getterRead).toBe(false);
    const symbolMessage = { ...payload, [Symbol("hidden")]: true } as SealedPeopleMessage;
    await expect(signPeopleMessage({ ...input, message: symbolMessage })).rejects.toThrow();
    const sparseRecipients = [...payload.recipients];
    delete sparseRecipients[0];
    await expect(signPeopleMessage({ ...input, message: { ...payload, recipients: sparseRecipients } })).rejects.toThrow();
    const wrongCurve = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, false, ["sign", "verify"]);
    await expect(signPeopleMessage({ ...input, privateKey: wrongCurve.privateKey })).rejects.toThrow();
    let checks = 0;
    await expect(signPeopleMessage({ ...input, assertCurrent: () => { if (++checks > 1) throw new Error("Owner changed"); } })).rejects.toThrow("Owner changed");
  });
});
