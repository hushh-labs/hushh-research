// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  evaluateKeyringBackend,
  type KeyringRefusalCode,
} from "../../../../lib/desktop/keyring-policy";
import { x25519PublicKeyFromRawB64 } from "../../../../lib/desktop/puppy-envelope";
import type { RelayPairInput, RelayPairingSummary } from "../../../../lib/desktop/relay";

const PAIRING_FILE = "relay-pairing.enc";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_TOKEN_LEN = 4_096;
const MAX_ID_LEN = 256;

export class RelayKeyringError extends Error {
  constructor(
    readonly code: KeyringRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "RelayKeyringError";
  }
}

export interface SecureVault {
  encryptString(plaintext: string): Buffer;
  decryptString(ciphertext: Buffer): string;
}

export interface StoredRelayPairing extends RelayPairInput {
  deviceKeySeedB64: string;
  pairedAtMs: number;
}

export function validateRelayPodUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid private agent URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Private agent URL must not contain credentials, query, or hash.");
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "wss:") {
    return `wss://${parsed.host}`;
  }
  if (parsed.protocol === "https:") {
    return `wss://${parsed.host}`;
  }
  if ((parsed.protocol === "ws:" || parsed.protocol === "http:") && LOOPBACK_HOSTS.has(host)) {
    return `ws://${parsed.host}`;
  }
  throw new Error("Private agent relay URL must use TLS (wss:// or https://).");
}

function requireText(value: unknown, label: string, maxLen = MAX_ID_LEN): string {
  if (typeof value !== "string") throw new Error(`${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) throw new Error(`${label} is invalid.`);
  return trimmed;
}

function generateDeviceKeySeedB64(): string {
  const { privateKey } = generateKeyPairSync("x25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return pkcs8.subarray(pkcs8.length - 32).toString("base64");
}

/**
 * Stores device identity and pod pairing credentials strictly inside the OS
 * encrypted keyring. Refuses pairing on Linux without linux_libsecret (never
 * falls back to plaintext files).
 */
export class RelayPairingStore {
  private readonly filePath: string;
  private cached: StoredRelayPairing | null | undefined = undefined;

  constructor(
    userDataDir: string,
    private readonly getKeyringBackend: () => string | null | undefined,
    private readonly vault: SecureVault,
  ) {
    this.filePath = path.join(userDataDir, PAIRING_FILE);
  }

  assertSecureKeyring(): void {
    const verdict = evaluateKeyringBackend(this.getKeyringBackend());
    if (!verdict.allowed) {
      throw new RelayKeyringError(
        verdict.code === "KEYRING_SECURE" ? "KEYRING_UNAVAILABLE" : verdict.code,
        verdict.reason,
      );
    }
  }

  load(): StoredRelayPairing | null {
    if (this.cached !== undefined) return this.cached;
    const verdict = evaluateKeyringBackend(this.getKeyringBackend());
    if (!verdict.allowed || !existsSync(this.filePath)) {
      this.cached = null;
      return null;
    }
    try {
      const cipher = readFileSync(this.filePath);
      const parsed = JSON.parse(this.vault.decryptString(cipher)) as StoredRelayPairing;
      if (
        !parsed ||
        typeof parsed.deviceId !== "string" ||
        typeof parsed.sessionToken !== "string" ||
        typeof parsed.podPublicKey !== "string" ||
        typeof parsed.deviceKeySeedB64 !== "string"
      ) {
        this.cached = null;
        return null;
      }
      this.cached = parsed;
      return parsed;
    } catch {
      this.cached = null;
      return null;
    }
  }

  summary(): RelayPairingSummary | null {
    const pairing = this.load();
    if (!pairing) return null;
    return {
      deviceId: pairing.deviceId,
      podUrl: pairing.podUrl,
      podKeyId: pairing.podKeyId,
      pairedAtMs: pairing.pairedAtMs,
    };
  }

  save(input: RelayPairInput): RelayPairingSummary {
    this.assertSecureKeyring();
    const podUrl = validateRelayPodUrl(input.podUrl);
    const podPublicKey = requireText(input.podPublicKey, "podPublicKey", 128);
    x25519PublicKeyFromRawB64(podPublicKey, "podPublicKey");
    const epoch = input.epoch;
    if (!Number.isSafeInteger(epoch) || epoch < 1) {
      throw new Error("epoch must be a positive integer.");
    }
    const existing = this.load();
    const stored: StoredRelayPairing = {
      podUrl,
      podPublicKey,
      podKeyId: requireText(input.podKeyId, "podKeyId"),
      hushhId: requireText(input.hushhId, "hushhId"),
      deviceId: requireText(input.deviceId, "deviceId"),
      sessionId: requireText(input.sessionId, "sessionId"),
      sessionToken: requireText(input.sessionToken, "sessionToken", MAX_TOKEN_LEN),
      epoch,
      deviceKeySeedB64: existing?.deviceKeySeedB64 || generateDeviceKeySeedB64(),
      sessionExpiresAtMs:
        typeof input.sessionExpiresAtMs === "number" && Number.isFinite(input.sessionExpiresAtMs)
          ? input.sessionExpiresAtMs
          : existing?.sessionExpiresAtMs,
      bindingExpiresAtMs:
        typeof input.bindingExpiresAtMs === "number" && Number.isFinite(input.bindingExpiresAtMs)
          ? input.bindingExpiresAtMs
          : existing?.bindingExpiresAtMs,
      bindingVersion:
        typeof input.bindingVersion === "number" && Number.isSafeInteger(input.bindingVersion)
          ? input.bindingVersion
          : existing?.bindingVersion,
      devicePrivateKeyPkcs8B64:
        typeof input.devicePrivateKeyPkcs8B64 === "string" && input.devicePrivateKeyPkcs8B64.trim()
          ? input.devicePrivateKeyPkcs8B64.trim()
          : existing?.devicePrivateKeyPkcs8B64,
      devicePublicKeySpkiB64:
        typeof input.devicePublicKeySpkiB64 === "string" && input.devicePublicKeySpkiB64.trim()
          ? input.devicePublicKeySpkiB64.trim()
          : existing?.devicePublicKeySpkiB64,
      signIn: input.signIn ?? (existing?.deviceId === input.deviceId ? existing.signIn : undefined),
      pairedAtMs: existing?.deviceId === input.deviceId ? existing.pairedAtMs : Date.now(),
    };
    const encrypted = this.vault.encryptString(JSON.stringify(stored));
    mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.filePath}.new`, encrypted, { mode: 0o600 });
    renameSync(`${this.filePath}.new`, this.filePath);
    this.cached = stored;
    return {
      deviceId: stored.deviceId,
      podUrl: stored.podUrl,
      podKeyId: stored.podKeyId,
      pairedAtMs: stored.pairedAtMs,
    };
  }

  clear(): void {
    this.cached = null;
    rmSync(this.filePath, { force: true });
    rmSync(`${this.filePath}.new`, { force: true });
  }
}
