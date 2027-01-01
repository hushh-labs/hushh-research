// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  type KeyObject,
} from "node:crypto";

export const ENVELOPE_VERSION = 1 as const;
export const SEALED_FRAME_TYPE = "sealed" as const;
export const DIR_POD_TO_DEVICE = "p2d" as const;
export const DIR_DEVICE_TO_POD = "d2p" as const;

export type EnvelopeDirection = typeof DIR_POD_TO_DEVICE | typeof DIR_DEVICE_TO_POD;

const DIR_BYTE: Record<EnvelopeDirection, number> = {
  [DIR_POD_TO_DEVICE]: 0x00,
  [DIR_DEVICE_TO_POD]: 0x01,
};

const KEY_INFO = Buffer.from("hussh/puppy-envelope/aes256gcm/v1", "utf8");
const KEY_LEN = 32;
const AUTH_TAG_LEN = 16;
const MAX_INNER_BYTES = 1_048_576;
const MAX_SEQ_EXCLUSIVE = 1n << 63n;
export const MAX_JSON_SAFE_SEQ = BigInt(Number.MAX_SAFE_INTEGER);

// ASN.1 DER prefixes for raw 32-byte X25519 keys (RFC 8410).
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export class PuppyEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PuppyEnvelopeError";
  }
}

export interface PuppyEnvelopeAad {
  v: number;
  hushhId: string;
  deviceId: string;
  sessionId: string;
  epoch: number;
  seq: number | bigint;
  dir: EnvelopeDirection;
  innerType: string;
}

export interface SealedPuppyFrame {
  type: typeof SEALED_FRAME_TYPE;
  v: typeof ENVELOPE_VERSION;
  dir: EnvelopeDirection;
  seq: number | bigint;
  innerType: string;
  ciphertext: string;
}

function decodeStrictBase64(value: string, label: string): Buffer {
  if (typeof value !== "string" || !value || value.length % 4 !== 0 || !BASE64_STRICT_RE.test(value)) {
    throw new PuppyEnvelopeError(`${label} is not valid base64`);
  }
  return Buffer.from(value, "base64");
}

function toSeqBigInt(seq: number | bigint): bigint {
  if (typeof seq === "bigint") {
    if (seq < 1n || seq >= MAX_SEQ_EXCLUSIVE) {
      throw new PuppyEnvelopeError("envelope sequence out of range");
    }
    return seq;
  }
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    throw new PuppyEnvelopeError("envelope sequence out of range");
  }
  return BigInt(seq);
}

export function x25519PrivateKeyFromRaw(raw32: Uint8Array): KeyObject {
  const bytes = Buffer.from(raw32);
  if (bytes.length !== 32) {
    throw new PuppyEnvelopeError("X25519 private key must be 32 raw bytes");
  }
  return createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, bytes]),
    format: "der",
    type: "pkcs8",
  });
}

export function x25519PublicKeyFromRawB64(rawPublicB64: string, label: string): KeyObject {
  const raw = decodeStrictBase64(rawPublicB64, label);
  if (raw.length !== 32) {
    throw new PuppyEnvelopeError(`${label} is not 32 raw X25519 bytes`);
  }
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function deriveFromKeys(localPrivate: KeyObject, remotePublic: KeyObject): Buffer {
  const shared = diffieHellman({ privateKey: localPrivate, publicKey: remotePublic });
  return Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), KEY_INFO, KEY_LEN));
}

export function deriveFrameKeyPodSide(
  podPrivateKey: KeyObject,
  deviceEphemeralPublicB64: string,
): Buffer {
  const remote = x25519PublicKeyFromRawB64(deviceEphemeralPublicB64, "the device ephemeral key");
  return deriveFromKeys(podPrivateKey, remote);
}

export function deriveFrameKeyDeviceSide(
  deviceEphemeralPrivateKey: KeyObject,
  podPublicB64: string,
): Buffer {
  const remote = x25519PublicKeyFromRawB64(podPublicB64, "the pod public key");
  return deriveFromKeys(deviceEphemeralPrivateKey, remote);
}

export function frameNonce(direction: EnvelopeDirection, seq: number | bigint): Buffer {
  if (!(direction in DIR_BYTE)) {
    throw new PuppyEnvelopeError("unknown envelope direction");
  }
  const seqBig = toSeqBigInt(seq);
  const nonce = Buffer.alloc(12);
  nonce[0] = DIR_BYTE[direction];
  nonce.writeBigUInt64BE(seqBig, 4);
  return nonce;
}

export function canonicalAadBytes(aad: Record<string, unknown>): Buffer {
  const keys = Object.keys(aad);
  const expected = ["deviceId", "dir", "epoch", "hushhId", "innerType", "seq", "sessionId", "v"];
  if (keys.length !== expected.length || !expected.every((k) => Object.prototype.hasOwnProperty.call(aad, k))) {
    throw new PuppyEnvelopeError("envelope AAD must carry exactly the eight binding fields");
  }
  if (aad.v !== ENVELOPE_VERSION || (aad.dir !== DIR_POD_TO_DEVICE && aad.dir !== DIR_DEVICE_TO_POD)) {
    throw new PuppyEnvelopeError("envelope AAD version or direction is not recognised");
  }
  if (typeof aad.epoch !== "number" || !Number.isSafeInteger(aad.epoch) || aad.epoch < 1) {
    throw new PuppyEnvelopeError("envelope AAD epoch is a positive integer");
  }
  const seqBig = toSeqBigInt(aad.seq as number | bigint);
  for (const field of ["hushhId", "deviceId", "sessionId", "innerType"] as const) {
    if (typeof aad[field] !== "string" || !aad[field]) {
      throw new PuppyEnvelopeError(`envelope AAD ${field} is a non-empty string`);
    }
  }
  // Emit exact sorted-key compact UTF-8 JSON matching Python json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False).
  const json =
    `{"deviceId":${JSON.stringify(aad.deviceId)}` +
    `,"dir":${JSON.stringify(aad.dir)}` +
    `,"epoch":${String(aad.epoch)}` +
    `,"hushhId":${JSON.stringify(aad.hushhId)}` +
    `,"innerType":${JSON.stringify(aad.innerType)}` +
    `,"seq":${seqBig.toString()}` +
    `,"sessionId":${JSON.stringify(aad.sessionId)}` +
    `,"v":${String(aad.v)}}`;
  return Buffer.from(json, "utf8");
}

export interface PuppyEnvelopeContext {
  hushhId: string;
  deviceId: string;
  sessionId: string;
  epoch: number;
}

export class PuppyEnvelope {
  private readonly key: Buffer;
  private readonly hushhId: string;
  private readonly deviceId: string;
  private readonly sessionId: string;
  private readonly epoch: number;

  constructor(key: Uint8Array, context: PuppyEnvelopeContext) {
    const keyBuf = Buffer.from(key);
    if (keyBuf.length !== KEY_LEN) {
      throw new PuppyEnvelopeError("the frame key must be exactly 32 bytes");
    }
    this.key = keyBuf;
    this.hushhId = String(context.hushhId ?? "");
    this.deviceId = String(context.deviceId ?? "");
    this.sessionId = String(context.sessionId ?? "");
    this.epoch = context.epoch;
  }

  aad(direction: EnvelopeDirection, seq: number | bigint, innerType: string): PuppyEnvelopeAad {
    return {
      v: ENVELOPE_VERSION,
      hushhId: this.hushhId,
      deviceId: this.deviceId,
      sessionId: this.sessionId,
      epoch: this.epoch,
      seq,
      dir: direction,
      innerType,
    };
  }

  seal(
    frame: Record<string, unknown>,
    direction: EnvelopeDirection,
    seq: number | bigint,
  ): SealedPuppyFrame {
    const seqBig = toSeqBigInt(seq);
    if (seqBig > MAX_JSON_SAFE_SEQ) {
      throw new PuppyEnvelopeError(
        "envelope sequence exceeds safe JSON integer range; reconnect for a fresh epoch",
      );
    }
    const innerType = typeof frame.type === "string" ? frame.type : "";
    if (!innerType) {
      throw new PuppyEnvelopeError("an inner frame carries a type");
    }
    const plaintext = Buffer.from(JSON.stringify(frame), "utf8");
    if (plaintext.length > MAX_INNER_BYTES) {
      throw new PuppyEnvelopeError("inner frame too large");
    }
    const aad = canonicalAadBytes(
      this.aad(direction, seqBig, innerType) as unknown as Record<string, unknown>,
    );
    const nonce = frameNonce(direction, seqBig);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const combined = Buffer.concat([encrypted, tag]);
    return {
      type: SEALED_FRAME_TYPE,
      v: ENVELOPE_VERSION,
      dir: direction,
      seq: Number(seqBig),
      innerType,
      ciphertext: combined.toString("base64"),
    };
  }

  open(
    sealed: Record<string, unknown>,
    expectedDirection: EnvelopeDirection,
    expectedSeq: number | bigint,
  ): Record<string, unknown> {
    if (sealed.type !== SEALED_FRAME_TYPE) {
      throw new PuppyEnvelopeError("not a sealed frame");
    }
    if ("aad" in sealed || "ciphertext_b64" in sealed) {
      throw new PuppyEnvelopeError("unexpected relay profile");
    }
    if (sealed.v !== ENVELOPE_VERSION) {
      throw new PuppyEnvelopeError("unsupported envelope version");
    }
    if (sealed.dir !== expectedDirection) {
      throw new PuppyEnvelopeError("envelope direction mismatch");
    }
    const expectedBig = toSeqBigInt(expectedSeq);
    let actualBig: bigint;
    try {
      actualBig = toSeqBigInt(sealed.seq as number | bigint);
    } catch {
      throw new PuppyEnvelopeError("envelope sequence mismatch");
    }
    if (actualBig !== expectedBig) {
      throw new PuppyEnvelopeError("envelope sequence mismatch");
    }
    const innerType = typeof sealed.innerType === "string" ? sealed.innerType : "";
    const combined = decodeStrictBase64(String(sealed.ciphertext ?? ""), "envelope ciphertext");
    if (combined.length < AUTH_TAG_LEN || combined.length > MAX_INNER_BYTES + 64) {
      throw new PuppyEnvelopeError("envelope too large");
    }
    const aad = canonicalAadBytes(
      this.aad(expectedDirection, actualBig, innerType) as unknown as Record<string, unknown>,
    );
    const nonce = frameNonce(expectedDirection, actualBig);
    const ciphertext = combined.subarray(0, combined.length - AUTH_TAG_LEN);
    const authTag = combined.subarray(combined.length - AUTH_TAG_LEN);
    let inner: unknown;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      inner = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new PuppyEnvelopeError("the frame did not authenticate");
    }
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) {
      throw new PuppyEnvelopeError("the inner frame does not match its declared type");
    }
    const record = inner as Record<string, unknown>;
    if (String(record.type ?? "") !== innerType) {
      throw new PuppyEnvelopeError("the inner frame does not match its declared type");
    }
    return record;
  }
}
