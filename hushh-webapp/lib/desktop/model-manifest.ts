// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createPublicKey, verify } from "node:crypto";

export interface ModelHarnessCertification {
  certified: boolean;
  suiteVersion: string;
  toolCalling: boolean;
  jsonSchema: boolean;
  streaming: boolean;
  semanticScorePct: number;
}

export interface ModelFileV1 {
  bytes: number;
  sha256: string;
  primaryUrl: string;
  mirrorUrls: string[];
}

export interface ModelManifestEntryV1 {
  id: string;
  displayName: string;
  /** One short plain line for the model picker. */
  summary?: string;
  license: string;
  engine: "llama_server" | "mlx_swift";
  chatTemplate: string;
  quantization: string;
  bytes: number;
  sha256: string;
  minRamBytes: number;
  minVramBytes?: number;
  primaryUrl: string;
  mirrorUrls: string[];
  /** The other parts of a model that comes in several files. */
  extraFiles?: ModelFileV1[];
  /** Lets the model see pictures. Downloaded only when someone wants that. */
  visionFile?: ModelFileV1;
  /** What is read for every token, for models that use only a part of themselves at a time. */
  activeBytes?: number;
  /** How hard the model thinks, if its own default doesn't suit a chat. */
  reasoningEffort?: string;
  harness: ModelHarnessCertification;
}

export interface SignedModelManifestPayloadV1 {
  schemaVersion: 1;
  manifestVersion: number;
  issuedAtMs: number;
  expiresAtMs: number;
  rollbackFloorVersion: number;
  models: ModelManifestEntryV1[];
}

export interface SignedModelManifestEnvelopeV1 {
  payload: SignedModelManifestPayloadV1;
  signatureB64: string;
  keyId: string;
}

export interface VerifyModelManifestOptions {
  pinnedPublicKeyPem: string;
  nowMs: number;
  minAcceptedVersion: number;
  allowedHosts?: readonly string[];
}

export class ModelManifestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ModelManifestError";
    this.code = code;
  }
}

export const DEFAULT_ALLOWED_MODEL_HOSTS: readonly string[] = [
  "models.hussh.si",
  "huggingface.co",
  "cdn-lfs.hf.co",
  "cdn-lfs-us-1.hf.co",
];

// Includes every shard. The largest bundled model is just under 30 GiB.
export const MAX_MODEL_BYTES = 64 * 1024 ** 3;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = canonicalizeValue(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalManifestBytes(payload: SignedModelManifestPayloadV1): Buffer {
  return Buffer.from(JSON.stringify(canonicalizeValue(payload)), "utf8");
}

function assertAllowedDownloadUrl(rawUrl: string, allowedHosts: Set<string>): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ModelManifestError("INVALID_DOWNLOAD_URL", `Invalid model download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new ModelManifestError("INSECURE_DOWNLOAD_URL", "Model downloads require HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new ModelManifestError("CREDENTIALS_IN_URL", "Model URLs must not contain credentials.");
  }
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new ModelManifestError(
      "UNTRUSTED_DOWNLOAD_HOST",
      `Model download host is not allowlisted: ${parsed.hostname}`,
    );
  }
}

function validateModelFile(id: string, file: ModelFileV1, allowedHosts: Set<string>): void {
  if (!Number.isSafeInteger(file.bytes) || file.bytes <= 0) {
    throw new ModelManifestError("INVALID_BYTE_LENGTH", `Invalid byte length for ${id}.`);
  }
  if (!SHA256_RE.test(file.sha256)) {
    throw new ModelManifestError("INVALID_DIGEST", `Invalid SHA-256 digest for ${id}.`);
  }
  assertAllowedDownloadUrl(file.primaryUrl, allowedHosts);
  for (const mirror of file.mirrorUrls) {
    assertAllowedDownloadUrl(mirror, allowedHosts);
  }
}

function validateModelEntry(entry: ModelManifestEntryV1, allowedHosts: Set<string>): void {
  if (!MODEL_ID_RE.test(entry.id)) {
    throw new ModelManifestError("INVALID_MODEL_ID", `Invalid model id: ${entry.id}`);
  }
  if (!entry.license.trim() || !entry.chatTemplate.trim() || !entry.quantization.trim()) {
    throw new ModelManifestError(
      "INCOMPLETE_MODEL_METADATA",
      `Model ${entry.id} is missing license, chatTemplate, or quantization metadata.`,
    );
  }
  if (entry.engine !== "llama_server" && entry.engine !== "mlx_swift") {
    throw new ModelManifestError("UNSUPPORTED_ENGINE", `Unsupported engine for ${entry.id}.`);
  }
  if (!Number.isSafeInteger(entry.minRamBytes) || entry.minRamBytes <= 0) {
    throw new ModelManifestError("INVALID_HARDWARE_FLOOR", `Invalid minRamBytes for ${entry.id}.`);
  }
  let total = 0;
  for (const file of [entry, ...(entry.extraFiles ?? []), ...(entry.visionFile ? [entry.visionFile] : [])]) {
    validateModelFile(entry.id, file, allowedHosts);
    total += file.bytes;
    if (total > MAX_MODEL_BYTES || file.mirrorUrls.length > 4) {
      throw new ModelManifestError("DOWNLOAD_LIMIT", "Model exceeds download limits.");
    }
  }
}

export function isHarnessEligibleForRecommendation(entry: ModelManifestEntryV1): boolean {
  return (
    entry.harness.certified === true &&
    entry.harness.toolCalling === true &&
    entry.harness.jsonSchema === true &&
    entry.harness.streaming === true &&
    Number.isFinite(entry.harness.semanticScorePct) &&
    entry.harness.semanticScorePct >= 90
  );
}

export function verifySignedModelManifest(
  envelope: SignedModelManifestEnvelopeV1,
  options: VerifyModelManifestOptions,
): SignedModelManifestPayloadV1 {
  const payload = verifyModelManifestForInstalledFiles(envelope, options);
  if (options.nowMs >= payload.expiresAtMs) {
    throw new ModelManifestError("MANIFEST_EXPIRED", "Model manifest has expired.");
  }
  return payload;
}

/** For matching previously downloaded files only. Check expiry before any new transfer. */
export function verifyModelManifestForInstalledFiles(
  envelope: SignedModelManifestEnvelopeV1,
  options: VerifyModelManifestOptions,
): SignedModelManifestPayloadV1 {
  if (!options || typeof options !== "object") {
    throw new ModelManifestError("INVALID_VERIFIER_OPTIONS", "Manifest verifier options are required.");
  }
  if (!Number.isSafeInteger(options.nowMs) || options.nowMs <= 0) {
    throw new ModelManifestError(
      "INVALID_VERIFIER_CLOCK",
      "Verifier nowMs must be a positive finite safe integer.",
    );
  }
  if (!Number.isSafeInteger(options.minAcceptedVersion) || options.minAcceptedVersion < 1) {
    throw new ModelManifestError(
      "INVALID_ROLLBACK_FLOOR",
      "Verifier minAcceptedVersion must be a positive finite safe integer.",
    );
  }
  if (typeof options.pinnedPublicKeyPem !== "string" || !options.pinnedPublicKeyPem.trim()) {
    throw new ModelManifestError("INVALID_TRUST_ROOT", "Pinned Ed25519 public key PEM is required.");
  }

  let publicKey;
  try {
    publicKey = createPublicKey(options.pinnedPublicKeyPem);
  } catch {
    throw new ModelManifestError("INVALID_TRUST_ROOT", "Pinned trust root PEM could not be parsed.");
  }
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw new ModelManifestError(
      "INVALID_TRUST_ROOT",
      "Pinned model manifest trust root must be an Ed25519 public key.",
    );
  }

  const { payload, signatureB64 } = envelope;
  if (!payload || payload.schemaVersion !== 1) {
    throw new ModelManifestError("UNSUPPORTED_SCHEMA", "Model manifest schemaVersion must be 1.");
  }
  if (!Number.isSafeInteger(payload.manifestVersion) || payload.manifestVersion < 1) {
    throw new ModelManifestError("INVALID_VERSION", "Manifest version must be a positive integer.");
  }
  if (
    !Number.isSafeInteger(payload.rollbackFloorVersion) ||
    payload.rollbackFloorVersion < 1 ||
    payload.manifestVersion < payload.rollbackFloorVersion ||
    payload.manifestVersion < options.minAcceptedVersion
  ) {
    throw new ModelManifestError(
      "MANIFEST_ROLLBACK_REFUSED",
      "Manifest version is below the pinned rollback floor.",
    );
  }
  if (
    !Number.isSafeInteger(payload.issuedAtMs) ||
    !Number.isSafeInteger(payload.expiresAtMs) ||
    payload.expiresAtMs <= payload.issuedAtMs
  ) {
    throw new ModelManifestError("INVALID_TIMESTAMPS", "Manifest timestamps are malformed.");
  }
  if (options.nowMs < payload.issuedAtMs) {
    throw new ModelManifestError("MANIFEST_NOT_YET_VALID", "Model manifest is not yet valid.");
  }
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureB64, "base64");
  } catch {
    throw new ModelManifestError("MALFORMED_SIGNATURE", "Manifest signature is not valid base64.");
  }
  if (signature.length !== 64) {
    throw new ModelManifestError("MALFORMED_SIGNATURE", "Ed25519 signature must be 64 bytes.");
  }

  const canonical = canonicalManifestBytes(payload);
  const valid = verify(null, canonical, publicKey, signature);
  if (!valid) {
    throw new ModelManifestError("INVALID_SIGNATURE", "Manifest Ed25519 signature failed.");
  }

  const allowedHosts = new Set(
    (options.allowedHosts ?? DEFAULT_ALLOWED_MODEL_HOSTS).map((host) => host.toLowerCase()),
  );
  if (!Array.isArray(payload.models) || payload.models.length === 0) {
    throw new ModelManifestError("EMPTY_CATALOG", "Manifest must contain at least one model.");
  }
  for (const model of payload.models) {
    validateModelEntry(model, allowedHosts);
  }
  return payload;
}
