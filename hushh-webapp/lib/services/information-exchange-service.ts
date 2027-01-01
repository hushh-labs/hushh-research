/**
 * Unified Zero-Knowledge Information Exchange & Single-Item Secrets client service.
 *
 * Client-side sealing keeps every plaintext answer, document byte, secret value,
 * and ephemeral #k= fragment key strictly inside the browser/native device.
 * The Hub stores ciphertext envelopes, recipient-wrapped keys (for named
 * connections), and tamper-evident audit metadata only.
 */

import { oneWebOrigin } from "@/lib/desktop/account";
import { ApiService } from "@/lib/services/api-service";
import { base64ToBytes, bytesToBase64 } from "@/lib/vault/base64";
import {
  wrapExportKeyForConnector,
  unwrapExportKeyForConnector,
  type WrappedExportKeyBundle,
} from "@/lib/vault/export-encrypt";
import { documentHash } from "@/lib/consent/document-hosting-crypto";
import type { LoginShareUpload } from "@/lib/secrets/login-share";

export type ExchangeKind =
  | "personal_details"
  | "connected_answer"
  | "document_copy"
  | "secret_item";

export type CoverageStatus = "matched" | "partial" | "no_match";
export type EscrowStatus =
  | "pending"
  | "escrowed"
  | "released"
  | "cancelled"
  | "revoked"
  | "expired";

export type ExchangeEvidenceRef = {
  file_id: string;
  title: string;
  mime_type?: string;
  modified_time?: string | null;
  snippet?: string;
};

export type ExchangePreparationResponse = {
  request_id: string;
  status: "session_locked" | "ready" | "partial_page";
  execution_mode: "pod_direct";
  hosting_mode: string;
  assessment: {
    coverage_status: CoverageStatus;
    requested_periods: string[];
    covered_periods: string[];
    missing_periods: string[];
    matched_files: Array<{
      file_id: string;
      name: string;
      covered_periods: string[];
      relevance_reason: string;
      source_sha256: string | null;
    }>;
    summary: string;
  } | null;
  next_page_token: string | null;
  scanned_count: number;
  message: string;
};

export type SealedExchangeArtifact = Omit<SealedExchangePayload, "wrapped_key_b64"> & {
  artifact_id: string;
  name: string;
  mime_type: string;
  source_sha256: string;
  plaintext_bytes: number;
};

export type ExchangeEnvelopeRecord = {
  envelope_id: string;
  request_id: string;
  owner_user_id: string;
  recipient_user_id: string;
  exchange_kind: ExchangeKind;
  scope?: string;
  status: EscrowStatus;
  amount_cents: number;
  currency: string;
  commitment_digest?: string;
  funding_id?: string | null;
  purchase_id?: string | null;
  recipient_key_id: string;
  recipient_key_fingerprint: string;
  view_only: boolean;
  coverage?: CoverageStatus;
  summary_hint?: string | null;
  artifact_count?: number;
  created_at?: string | null;
  released_at?: string | null;
  expires_at?: string | null;
  revoked_at?: string | null;
  payment_event_id?: string | null;
  artifacts?: SealedExchangeArtifact[];
  wrapped_key_b64?: string;
};

type OpenedEnvelope = ExchangeEnvelopeRecord & {
  status: "released";
  wrapped_key_b64: string;
  artifacts: SealedExchangeArtifact[];
};

export type SecretShareMode = "named_connection" | "fragment_link";

export type SecretShareRecord = {
  share_id: string;
  owner_user_id: string;
  secret_id: string;
  scope: string;
  share_mode: SecretShareMode;
  status: "active" | "revoked" | "wiped" | "expired";
  recipient_user_id?: string | null;
  recipient_key_id?: string | null;
  ciphertext_sha256: string;
  label_hint: string;
  view_count: number;
  max_views: number;
  /** Metadata lists only: opens still allowed. */
  views_left?: number;
  created_at?: string | null;
  expires_at?: string | null;
  revoked_at?: string | null;
  wiped_at?: string | null;
  audit_head?: string;
  ciphertext_b64?: string;
  iv_b64?: string;
  aad_b64?: string;
  wrapped_key_b64?: string;
};

export type SealedExchangePayload = {
  wrapped_key_b64: string;
  ciphertext_b64: string;
  iv_b64: string;
  aad_b64: string;
  ciphertext_sha256: string;
};

export type FragmentSecretSharePayload = {
  /** Upload body sent to the Hub — NEVER contains the decryption key. */
  upload: {
    secret_id: string;
    share_mode: "fragment_link";
    ciphertext_b64: string;
    iv_b64: string;
    aad_b64: string;
    ciphertext_sha256: string;
    label_hint: string;
    max_views: number;
    expires_in_hours: number;
  };
  /** Client-held ephemeral key placed exclusively in URL #k=<fragmentKey>. */
  fragmentKey: string;
};

export type SecretShareAuditEntry = {
  seq: number;
  share_id: string;
  secret_id: string;
  action: "created" | "revealed" | "copied" | "revoked" | "wiped";
  actor_user_id: string;
  reason: string;
  entry_hash: string;
  created_at: string | null;
};

export type SecretShareAuditHistory = {
  share_id: string;
  secret_id: string;
  valid: boolean;
  count: number;
  head_hash?: string | null;
  broken_at_seq?: number | null;
  events: SecretShareAuditEntry[];
};

export function buildSecretShareUrl(
  shareId: string,
  fragmentKey: string,
  origin?: string,
): string {
  const base =
    origin ?? (typeof window !== "undefined" ? oneWebOrigin() : "");
  return `${base}/one/documents/open?secret=${encodeURIComponent(shareId)}#k=${encodeURIComponent(fragmentKey)}`;
}

export function buildEnvelopeShareUrl(
  envelopeId: string,
  origin?: string,
): string {
  const base =
    origin ?? (typeof window !== "undefined" ? oneWebOrigin() : "");
  return `${base}/one/documents/open?exchange=${encodeURIComponent(envelopeId)}`;
}

export function extractFragmentKeyFromHash(hash: string): string | null {
  const trimmed = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!trimmed) return null;
  const params = new URLSearchParams(trimmed);
  const value = params.get("k")?.trim() ?? "";
  return value.length >= 16 ? value : null;
}

export class InformationExchangeError extends Error {
  status: number;
  code: string;
  constructor(code: string, status: number) {
    super(code);
    this.name = "InformationExchangeError";
    this.code = code;
    this.status = status;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return base64ToBytes(normalized + pad);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Seal any plaintext payload (personal details, synthesized answer, document copy,
 * or named-connection secret) to a recipient's X25519 public key using AES-256-GCM.
 */
export async function sealExchangeEnvelopePayload(input: {
  plaintext: Uint8Array | string;
  requestId: string;
  exchangeKind: ExchangeKind;
  recipientKeyId: string;
  recipientPublicKey: string;
}): Promise<SealedExchangePayload> {
  const plainBytes =
    typeof input.plaintext === "string"
      ? new TextEncoder().encode(input.plaintext)
      : input.plaintext;
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aadText = JSON.stringify({
    v: 1,
    kind: input.exchangeKind,
    request_id: input.requestId,
    recipient_key_id: input.recipientKeyId,
  });
  const aadBytes = new TextEncoder().encode(aadText);
  try {
    const aesKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(rawKey),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aadBytes) },
      aesKey,
      toArrayBuffer(plainBytes),
    );
    const cipherBytes = new Uint8Array(cipherBuf);
    const wrappedBundle = await wrapExportKeyForConnector({
      exportKeyHex: hex(rawKey),
      connectorPublicKey: input.recipientPublicKey,
      connectorKeyId: input.recipientKeyId,
      additionalData: aadText,
    });
    const wrappedJson = new TextEncoder().encode(JSON.stringify(wrappedBundle));
    return {
      wrapped_key_b64: bytesToBase64(wrappedJson),
      ciphertext_b64: bytesToBase64(cipherBytes),
      iv_b64: bytesToBase64(iv),
      aad_b64: bytesToBase64(aadBytes),
      ciphertext_sha256: await documentHash(cipherBytes),
    };
  } finally {
    rawKey.fill(0);
  }
}

/**
 * Open a released X25519 + AES-256-GCM envelope on the recipient device.
 */
export async function openSealedExchangeEnvelope(input: {
  envelope: SealedExchangePayload;
  recipientKeyId: string;
  recipientPrivateKey: string;
}): Promise<Uint8Array> {
  if (!input.envelope.ciphertext_b64 || !input.envelope.iv_b64 || !input.envelope.aad_b64 || !input.envelope.wrapped_key_b64) {
    throw new InformationExchangeError("envelope_ciphertext_incomplete", 422);
  }
  const cipherBytes = base64ToBytes(input.envelope.ciphertext_b64);
  if ((await documentHash(cipherBytes)) !== input.envelope.ciphertext_sha256) {
    throw new InformationExchangeError("envelope_integrity_failed", 422);
  }
  const aadBytes = base64ToBytes(input.envelope.aad_b64);
  const aadText = new TextDecoder().decode(aadBytes);
  const bundle = JSON.parse(
    new TextDecoder().decode(base64ToBytes(input.envelope.wrapped_key_b64)),
  ) as WrappedExportKeyBundle;
  const rawKey = await unwrapExportKeyForConnector({
    bundle,
    connectorKeyId: input.recipientKeyId,
    connectorPrivateKey: input.recipientPrivateKey,
    additionalData: aadText,
  });
  try {
    const aesKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(rawKey),
      "AES-GCM",
      false,
      ["decrypt"],
    );
    const plainBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(base64ToBytes(input.envelope.iv_b64)),
        additionalData: toArrayBuffer(aadBytes),
      },
      aesKey,
      toArrayBuffer(cipherBytes),
    );
    return new Uint8Array(plainBuf);
  } finally {
    rawKey.fill(0);
  }
}

/**
 * Encrypt a single secret item with an ephemeral 256-bit AES-GCM key held
 * strictly in the client URL fragment (#k=). The Hub never sees fragmentKey.
 */
export async function createFragmentSecretSharePayload(input: {
  secretId: string;
  plaintext: string;
  labelHint?: string;
  maxViews?: number;
  expiresInHours?: number;
}): Promise<FragmentSecretSharePayload> {
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aadBytes = new TextEncoder().encode(
    JSON.stringify({ v: 1, mode: "fragment_link", secret_id: input.secretId }),
  );
  try {
    const aesKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(rawKey),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aadBytes) },
      aesKey,
      toArrayBuffer(new TextEncoder().encode(input.plaintext)),
    );
    const cipherBytes = new Uint8Array(cipherBuf);
    const fragmentKey = bytesToBase64Url(rawKey);
    return {
      upload: {
        secret_id: input.secretId,
        share_mode: "fragment_link",
        ciphertext_b64: bytesToBase64(cipherBytes),
        iv_b64: bytesToBase64(iv),
        aad_b64: bytesToBase64(aadBytes),
        ciphertext_sha256: await documentHash(cipherBytes),
        label_hint: input.labelHint?.trim() || "Shared secret",
        max_views: input.maxViews ?? 1,
        expires_in_hours: input.expiresInHours ?? 24,
      },
      fragmentKey,
    };
  } finally {
    rawKey.fill(0);
  }
}

/**
 * Decrypt a fragment-link secret envelope locally using the URL #k= fragment key.
 */
export async function openFragmentSecretSharePayload(input: {
  ciphertext_b64: string;
  iv_b64: string;
  aad_b64: string;
  ciphertext_sha256: string;
  fragmentKey: string;
}): Promise<string> {
  const cipherBytes = base64ToBytes(input.ciphertext_b64);
  if ((await documentHash(cipherBytes)) !== input.ciphertext_sha256) {
    throw new InformationExchangeError("secret_share_integrity_failed", 422);
  }
  const rawKey = base64UrlToBytes(input.fragmentKey);
  try {
    const aesKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(rawKey),
      "AES-GCM",
      false,
      ["decrypt"],
    );
    const plainBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(base64ToBytes(input.iv_b64)),
        additionalData: toArrayBuffer(base64ToBytes(input.aad_b64)),
      },
      aesKey,
      toArrayBuffer(cipherBytes),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(plainBuf));
  } finally {
    rawKey.fill(0);
  }
}

async function parseJson<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const detailObj =
      body.detail && typeof body.detail === "object"
        ? (body.detail as Record<string, unknown>)
        : null;
    const code =
      typeof detailObj?.code === "string"
        ? detailObj.code
        : typeof body.detail === "string"
          ? body.detail
          : `http_${response.status}`;
    throw new InformationExchangeError(code, response.status);
  }
  return body as T;
}

function authHeaders(vaultOwnerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (vaultOwnerToken) {
    headers.Authorization = `Bearer ${vaultOwnerToken}`;
  }
  return headers;
}

export const InformationExchangeService = {
  async prepare(input: {
    request_id: string;
    query: string;
    requested_periods?: string[];
    connector?: "google_drive";
    page_token?: string | null;
    max_candidates?: number;
  }): Promise<ExchangePreparationResponse> {
    const res = await ApiService.ownerPodRequest("information-exchange/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return parseJson<ExchangePreparationResponse>(res);
  },

  async allowEnvelope(
    input: {
      request_id: string;
      recipient_user_id: string;
      exchange_kind: ExchangeKind;
      amount_cents: number;
      currency?: "usd";
      funding_id?: string | null;
      recipient_key_id: string;
      recipient_key_fingerprint: string;
      wrapped_key_b64: string;
      scope: string;
      artifacts: [SealedExchangeArtifact];
      purchase_id?: string | null;
      view_only?: boolean;
      expires_in_hours?: number;
    },
    vaultOwnerToken: string,
  ): Promise<ExchangeEnvelopeRecord> {
    // Each call to sealExchangeEnvelopePayload generates one fresh content key.
    if (input.artifacts.length !== 1) {
      throw new InformationExchangeError("single_sealed_artifact_required", 422);
    }
    const artifact = { ...input.artifacts[0], name: "Sealed attachment" };
    const res = await ApiService.apiFetch("/api/one/information-exchange/envelopes/allow", {
      method: "POST",
      headers: authHeaders(vaultOwnerToken),
      body: JSON.stringify({ ...input, artifacts: [artifact] }),
    });
    return parseJson<ExchangeEnvelopeRecord>(res);
  },

  async listEnvelopes(
    authToken: string,
    role: "all" | "owner" | "recipient" = "all",
  ): Promise<{ envelopes: ExchangeEnvelopeRecord[]; count: number }> {
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/envelopes?role=${encodeURIComponent(role)}`,
      { method: "GET", headers: authHeaders(authToken) },
    );
    return parseJson(res);
  },

  async getEnvelopeStatus(
    envelopeId: string,
    authToken: string,
  ): Promise<ExchangeEnvelopeRecord> {
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/envelopes/${encodeURIComponent(envelopeId)}`,
      { method: "GET", headers: authHeaders(authToken) },
    );
    return parseJson<ExchangeEnvelopeRecord>(res);
  },

  async openEnvelope(
    envelopeId: string,
    authToken: string,
  ): Promise<OpenedEnvelope> {
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/envelopes/${encodeURIComponent(envelopeId)}/open`,
      { method: "GET", headers: authHeaders(authToken) },
    );
    return parseJson<OpenedEnvelope>(res);
  },

  async cancelOrRevokeEnvelope(
    envelopeId: string,
    vaultOwnerToken: string,
  ): Promise<ExchangeEnvelopeRecord> {
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/envelopes/${encodeURIComponent(envelopeId)}/cancel`,
      { method: "POST", headers: authHeaders(vaultOwnerToken) },
    );
    return parseJson<ExchangeEnvelopeRecord>(res);
  },

  async listSecretShares(
    vaultOwnerToken: string,
    secretId?: string,
  ): Promise<{ shares: SecretShareRecord[]; count: number }> {
    const query = secretId ? `?secret_id=${encodeURIComponent(secretId)}` : "";
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/secrets/shares${query}`,
      { method: "GET", headers: authHeaders(vaultOwnerToken) },
    );
    return parseJson(res);
  },

  /** Named shares sent to me (metadata only; never ciphertext). */
  async listReceivedSecretShares(
    vaultOwnerToken: string,
  ): Promise<{ shares: SecretShareRecord[]; count: number }> {
    const res = await ApiService.apiFetch(
      "/api/one/information-exchange/secrets/shares/received",
      { method: "GET", headers: authHeaders(vaultOwnerToken) },
    );
    return parseJson(res);
  },

  async createSecretShare(
    input: FragmentSecretSharePayload["upload"] | LoginShareUpload | {
      secret_id: string;
      share_mode: "named_connection";
      recipient_user_id: string;
      recipient_key_id: string;
      recipient_key_fingerprint: string;
      wrapped_key_b64: string;
      ciphertext_b64: string;
      iv_b64: string;
      aad_b64: string;
      ciphertext_sha256: string;
      label_hint?: string;
      max_views?: number;
      expires_in_hours?: number;
    },
    vaultOwnerToken: string,
  ): Promise<SecretShareRecord> {
    const res = await ApiService.apiFetch("/api/one/information-exchange/secrets/shares", {
      method: "POST",
      headers: authHeaders(vaultOwnerToken),
      body: JSON.stringify(input),
    });
    return parseJson<SecretShareRecord>(res);
  },

  async accessSecretShare(
    shareId: string,
    action: "revealed" | "copied",
    authToken?: string | null,
    reason?: string,
  ): Promise<SecretShareRecord> {
    const body = reason ? { action, reason } : { action };
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/secrets/shares/${encodeURIComponent(shareId)}/access`,
      {
        method: "POST",
        headers: authHeaders(authToken),
        body: JSON.stringify(body),
      },
    );
    return parseJson<SecretShareRecord>(res);
  },

  async getSecretShareAudit(
    shareId: string,
    vaultOwnerToken: string,
  ): Promise<SecretShareAuditHistory> {
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/secrets/shares/${encodeURIComponent(shareId)}/audit`,
      { method: "GET", headers: authHeaders(vaultOwnerToken) },
    );
    return parseJson<SecretShareAuditHistory>(res);
  },

  async revokeSecretShare(
    shareId: string,
    vaultOwnerToken: string,
  ): Promise<SecretShareRecord> {
    const res = await ApiService.apiFetch(
      `/api/one/information-exchange/secrets/shares/${encodeURIComponent(shareId)}/revoke`,
      { method: "POST", headers: authHeaders(vaultOwnerToken) },
    );
    return parseJson<SecretShareRecord>(res);
  },

  async cascadeWipeSecrets(
    input: {
      secret_id?: string | null;
      reason: "secrets_vault_remove" | "vault_rotation" | "account_reset";
    },
    vaultOwnerToken: string,
  ): Promise<{ wiped_count: number; share_ids: string[]; reason: string }> {
    const res = await ApiService.apiFetch(
      "/api/one/information-exchange/secrets/shares/cascade-wipe",
      {
        method: "POST",
        headers: authHeaders(vaultOwnerToken),
        body: JSON.stringify(input),
      },
    );
    return parseJson(res);
  },
};
