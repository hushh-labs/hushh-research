/**
 * Detached sender proof for the disabled People message codec.
 *
 * This primitive is not connected to message transport. Verifying a signature
 * does not establish device identity: the caller must separately authenticate
 * and pin the sender's signing key before passing it to the verifier.
 */
import { canonicalJson } from "@/lib/services/owner-pod-crypto";
import type { SealedPeopleMessage } from "./people-message-crypto";

const DOMAIN = "hussh-people-message-sender-signature-v1";
// Bounds the existing 5 MiB inline codec and its base64 expansion. This is not
// the signing contract for Phase 2 object pointers or larger attachments.
const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ID = /^[^\u0000-\u001f\u007f]{1,256}$/u;

export type PeopleMessageSenderProof = {
  algorithm: "ECDSA-P256-SHA256-v1";
  senderDeviceId: string;
  signingKeyId: string;
  signature: string;
};

const PINNED_SIGNER = Symbol("independently pinned People signer");
const pinnedSigners = new WeakSet<object>();

export type PeopleSignerPin = {
  version: 1;
  ownerPersonRef: string;
  conversationId: string;
  senderPersonRef: string;
  senderDeviceId: string;
  signingKeyId: string;
  publicKeySha256: string;
};

type TrustedPeopleSigner = {
  readonly [PINNED_SIGNER]: true;
  ownerPersonRef: string;
  conversationId: string;
  senderPersonRef: string;
  senderDeviceId: string;
  signingKeyId: string;
  publicKey: CryptoKey;
  assertCurrent?: () => void;
};

function signingKey(key: CryptoKey, type: "private" | "public", usage: KeyUsage): void {
  if (!key || key.type !== type || (type === "private" && key.extractable) || key.algorithm.name !== "ECDSA"
      || (key.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" || !key.usages.includes(usage)) {
    throw new Error("The message signing key is unavailable.");
  }
}

/**
 * Match a candidate against an independently authenticated owner-held pin.
 * This function does not create, persist, or authenticate the pin itself.
 * A directory response must never be used as the pin or as proof of consent.
 */
export async function resolvePinnedPeopleSigner(input: {
  pin: PeopleSignerPin | null;
  ownerPersonRef: string; conversationId: string; senderPersonRef: string;
  senderDeviceId: string; signingKeyId: string; publicKey: CryptoKey;
  assertCurrent?: () => void;
}): Promise<TrustedPeopleSigner> {
  const { assertCurrent, publicKey, ownerPersonRef, conversationId, senderPersonRef, senderDeviceId, signingKeyId, pin: suppliedPin } = input;
  assertCurrent?.();
  if (!suppliedPin) throw new Error("Verify this person before opening signed messages.");
  wireValue(suppliedPin);
  const pin = Object.freeze({ ...suppliedPin });
  if (Object.keys(pin).sort().join() !== "conversationId,ownerPersonRef,publicKeySha256,senderDeviceId,senderPersonRef,signingKeyId,version"
      || pin.version !== 1 || !UUID.test(pin.ownerPersonRef) || !UUID.test(pin.conversationId)
      || !UUID.test(pin.senderPersonRef) || pin.ownerPersonRef === pin.senderPersonRef
      || typeof pin.senderDeviceId !== "string" || !ID.test(pin.senderDeviceId)
      || typeof pin.signingKeyId !== "string" || !ID.test(pin.signingKeyId)
      || typeof pin.publicKeySha256 !== "string" || !/^[0-9a-f]{64}$/u.test(pin.publicKeySha256)
      || pin.ownerPersonRef !== ownerPersonRef || pin.conversationId !== conversationId
      || pin.senderPersonRef !== senderPersonRef || pin.senderDeviceId !== senderDeviceId
      || pin.signingKeyId !== signingKeyId) {
    throw new Error("The verified message sender changed.");
  }
  signingKey(publicKey, "public", "verify");
  let spki: ArrayBuffer;
  try { spki = await crypto.subtle.exportKey("spki", publicKey); }
  catch { throw new Error("The message signing key cannot be verified."); }
  assertCurrent?.();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", spki));
  assertCurrent?.();
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== pin.publicKeySha256) throw new Error("The verified message sender changed.");
  const signer = Object.freeze({ [PINNED_SIGNER]: true as const, ownerPersonRef: pin.ownerPersonRef,
    conversationId: pin.conversationId, senderPersonRef: pin.senderPersonRef, senderDeviceId: pin.senderDeviceId,
    signingKeyId: pin.signingKeyId, publicKey, assertCurrent });
  pinnedSigners.add(signer);
  return signer;
}

// Reject values that JSON would omit or silently change before canonicalizing.
function wireValue(value: unknown, depth = 0, budget = { remaining: 512 }): void {
  if (depth > 12 || --budget.remaining < 0) throw new Error("Invalid signed message.");
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (value.length > MAX_WIRE_BYTES) throw new Error("Invalid signed message.");
    return;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("Invalid signed message.");
    return;
  }
  if (Array.isArray(value)) {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (value.length > 16 || Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length
        || Object.keys(descriptors).length !== value.length + 1) throw new Error("Invalid signed message.");
    for (let index = 0; index < value.length; index++) {
      const descriptor = descriptors[index];
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) throw new Error("Invalid signed message.");
      wireValue(descriptor.value, depth + 1, budget);
    }
    return;
  }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("Invalid signed message.");
  }
  const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
  if (entries.length > 32 || Object.getOwnPropertySymbols(value).length
      || entries.some(([key, descriptor]) => ["__proto__", "prototype", "constructor"].includes(key)
        || !descriptor.enumerable || !("value" in descriptor))) {
    throw new Error("Invalid signed message.");
  }
  for (const [, descriptor] of entries) wireValue(descriptor.value, depth + 1, budget);
}

function signedBytes(message: SealedPeopleMessage, senderDeviceId: string, signingKeyId: string): Uint8Array<ArrayBuffer> {
  if (!message) throw new Error("Invalid signed message.");
  wireValue(message);
  if (typeof message.senderPersonRef !== "string" || !UUID.test(message.senderPersonRef)
      || typeof senderDeviceId !== "string" || !ID.test(senderDeviceId)
      || typeof signingKeyId !== "string" || !ID.test(signingKeyId)
      || message.algorithm !== "people-aes256gcm-recipient-v1" || message.revision !== 0) {
    throw new Error("Invalid signed message.");
  }
  // Include the complete wire object, including recipient envelopes and file
  // ciphertext, so additions and mutations cannot silently escape the proof.
  const bytes = new TextEncoder().encode(canonicalJson([DOMAIN, senderDeviceId, signingKeyId, message]));
  if (bytes.length > MAX_WIRE_BYTES) throw new Error("Invalid signed message.");
  return bytes;
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decode(signature: string): Uint8Array<ArrayBuffer> {
  if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/u.test(signature)) throw new Error("Invalid message signature.");
  const raw = Uint8Array.from(atob(signature.replaceAll("-", "+").replaceAll("_", "/") + "=="), char => char.charCodeAt(0));
  if (raw.length !== 64 || encode(raw) !== signature) throw new Error("Invalid message signature.");
  return raw;
}

/** Sign only the initial complete sealed wire message. Edit proofs require a separate contract. */
export async function signPeopleMessage(input: {
  message: SealedPeopleMessage; senderDeviceId: string; signingKeyId: string;
  privateKey: CryptoKey; assertCurrent?: () => void;
}): Promise<PeopleMessageSenderProof> {
  const { message, senderDeviceId, signingKeyId, privateKey, assertCurrent } = input;
  assertCurrent?.();
  signingKey(privateKey, "private", "sign");
  const bytes = signedBytes(message, senderDeviceId, signingKeyId);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, bytes));
  assertCurrent?.();
  if (signature.length !== 64) throw new Error("Invalid message signature.");
  return { algorithm: "ECDSA-P256-SHA256-v1", senderDeviceId, signingKeyId, signature: encode(signature) };
}

function freezeWire(value: unknown): void {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeWire(child);
    Object.freeze(value);
  }
}

/** Use the returned immutable snapshot, never the mutable input, after verification. */
export async function verifyPeopleMessageSignature(
  message: SealedPeopleMessage, proof: PeopleMessageSenderProof, trusted: TrustedPeopleSigner,
): Promise<SealedPeopleMessage> {
  if (!trusted || trusted[PINNED_SIGNER] !== true || !pinnedSigners.has(trusted)) {
    throw new Error("Verify this person before opening signed messages.");
  }
  trusted.assertCurrent?.();
  if (!proof) throw new Error("The message sender could not be verified.");
  wireValue(proof);
  if (Object.keys(proof).sort().join() !== "algorithm,senderDeviceId,signature,signingKeyId") {
    throw new Error("The message sender could not be verified.");
  }
  // Validate and bound the original before copying it. All later operations use
  // the immutable copy, closing an async verify/decrypt mutation gap.
  signedBytes(message, proof.senderDeviceId, proof.signingKeyId);
  const snapshot = JSON.parse(canonicalJson(message)) as SealedPeopleMessage;
  freezeWire(snapshot);
  const bytes = signedBytes(snapshot, proof.senderDeviceId, proof.signingKeyId);
  if (proof.algorithm !== "ECDSA-P256-SHA256-v1" || snapshot.senderPersonRef !== trusted.senderPersonRef
      || snapshot.conversationId !== trusted.conversationId
      || !Array.isArray(snapshot.recipients) || !snapshot.recipients.some(item => item.personRef === trusted.ownerPersonRef)
      || proof.senderDeviceId !== trusted.senderDeviceId || proof.signingKeyId !== trusted.signingKeyId) {
    throw new Error("The message sender could not be verified.");
  }
  signingKey(trusted.publicKey, "public", "verify");
  const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, trusted.publicKey, decode(proof.signature), bytes);
  trusted.assertCurrent?.();
  if (!valid) throw new Error("The message sender could not be verified.");
  return snapshot;
}
