import { documentHash } from "@/lib/consent/document-hosting-crypto";
import {
  openRecipientPayload,
  RecipientPayloadKeyUnavailableError,
  sealRecipientPayload,
  type RecipientPayloadEnvelope,
} from "@/lib/one-location/encryption";
import type { OneLocationMyRecipientKey } from "@/lib/one-location/types";
import { base64ToBytes, bytesToBase64 } from "@/lib/vault/base64";

/**
 * Sending a saved website login to one Hussh connection, sealed on this device
 * for that person's device key. The Hub keeps only ciphertext it cannot open,
 * enforces the timer and the single view, and wipes it on revoke. The chat
 * message that tells the person about it carries a pointer, never the login.
 */

export const LOGIN_SHARE_TIMERS = [
  { minutes: 5, label: "5 min" },
  { minutes: 10, label: "10 min" },
  { minutes: 30, label: "30 min" },
  { minutes: 60, label: "1 hour" },
  { minutes: 1440, label: "24 hours" },
] as const;
export const DEFAULT_LOGIN_SHARE_MINUTES = 10;
/** How long the login stays on the recipient's screen once opened. */
export const LOGIN_SHARE_VISIBLE_SECONDS = 60;

export type SharedLoginFields = {
  label: string;
  username: string;
  password: string;
  website?: string;
};

export type LoginShareMember = { userId: string; keyId: string; publicKeyJwk: JsonWebKey };

/**
 * The only fields a shared login carries: name, username, password and site.
 * Notes, the authenticator key and settings stay with the owner; notes often
 * hold recovery answers or PINs.
 */
export function sharedLoginFields(
  label: string,
  login: { username: string; password: string; boundOrigins: readonly string[] },
): SharedLoginFields {
  return {
    label,
    username: login.username,
    password: login.password,
    ...(login.boundOrigins[0] ? { website: login.boundOrigins[0] } : {}),
  };
}

export type LoginShareUpload = {
  share_id: string;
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
  label_hint: string;
  max_views: number;
  expires_in_minutes: number;
};

export type SealedLoginShareRecord = {
  share_id: string;
  owner_user_id: string;
  secret_id: string;
  recipient_user_id?: string | null;
  ciphertext_b64?: string;
  iv_b64?: string;
  aad_b64?: string;
  wrapped_key_b64?: string | null;
  ciphertext_sha256: string;
};

export class LoginShareError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "LoginShareError";
  }
}

const SHARE_ID = /^secsh_[a-f0-9]{24}$/;
const SECRET_ID = /^sec_[a-f0-9]{16}$/;

export function timerLabel(minutes: number): string {
  return LOGIN_SHARE_TIMERS.find((timer) => timer.minutes === minutes)?.label ?? `${minutes} min`;
}

export function newLoginShareId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `secsh_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Everything the seal is bound to; changing any of it makes decryption fail. */
export function loginShareAad(binding: {
  shareId: string;
  secretId: string;
  ownerUserId: string;
  recipientUserId: string;
  recipientKeyId: string;
}): string {
  return JSON.stringify({
    v: 1,
    mode: "named_connection",
    kind: "website_login",
    share_id: binding.shareId,
    secret_id: binding.secretId,
    owner_user_id: binding.ownerUserId,
    recipient_user_id: binding.recipientUserId,
    recipient_key_id: binding.recipientKeyId,
  });
}

/** Lowercase SHA-256 hex of the recipient's public key, for the Hub's record. */
export async function recipientKeyFingerprint(jwk: JsonWebKey): Promise<string> {
  const record = jwk as Record<string, unknown>;
  const canonical = JSON.stringify(record, Object.keys(record).sort());
  return documentHash(new TextEncoder().encode(canonical));
}

function exact(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function sealLoginShare(params: {
  shareId: string;
  secretId: string;
  ownerUserId: string;
  recipient: LoginShareMember;
  fields: SharedLoginFields;
  labelHint: string;
  minutes: number;
}): Promise<LoginShareUpload> {
  if (!SHARE_ID.test(params.shareId) || !SECRET_ID.test(params.secretId)) {
    throw new LoginShareError("LOGIN_SHARE_INVALID", "This login can't be shared.");
  }
  if (params.recipient.userId === params.ownerUserId) {
    throw new LoginShareError("LOGIN_SHARE_SELF", "Choose someone other than yourself.");
  }
  const aad = loginShareAad({
    shareId: params.shareId,
    secretId: params.secretId,
    ownerUserId: params.ownerUserId,
    recipientUserId: params.recipient.userId,
    recipientKeyId: params.recipient.keyId,
  });
  const aadBytes = new TextEncoder().encode(aad);
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  try {
    const key = await crypto.subtle.importKey("raw", exact(rawKey), "AES-GCM", false, ["encrypt"]);
    const plaintext = new TextEncoder().encode(JSON.stringify(params.fields));
    const cipherBytes = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: exact(iv), additionalData: exact(aadBytes) }, key, exact(plaintext)),
    );
    plaintext.fill(0);
    const wrapped = await sealRecipientPayload({
      bytes: new Uint8Array(exact(rawKey)),
      context: aad,
      recipientKeyId: params.recipient.keyId,
      recipientPublicKeyJwk: params.recipient.publicKeyJwk,
    });
    return {
      share_id: params.shareId,
      secret_id: params.secretId,
      share_mode: "named_connection",
      recipient_user_id: params.recipient.userId,
      recipient_key_id: params.recipient.keyId,
      recipient_key_fingerprint: await recipientKeyFingerprint(params.recipient.publicKeyJwk),
      wrapped_key_b64: bytesToBase64(new TextEncoder().encode(JSON.stringify(wrapped))),
      ciphertext_b64: bytesToBase64(cipherBytes),
      iv_b64: bytesToBase64(iv),
      aad_b64: bytesToBase64(aadBytes),
      ciphertext_sha256: await documentHash(cipherBytes),
      label_hint: params.labelHint.trim().slice(0, 120) || "Shared login",
      max_views: 1,
      expires_in_minutes: params.minutes,
    };
  } finally {
    rawKey.fill(0);
  }
}

function parseWrappedKey(value: string): RecipientPayloadEnvelope {
  let parsed: RecipientPayloadEnvelope;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64ToBytes(value)));
  } catch {
    throw new LoginShareError("LOGIN_SHARE_UNREADABLE", "This login can't be opened.");
  }
  if (!parsed || parsed.algorithm !== "ECDH-P256-AES256-GCM" || typeof parsed.recipientKeyId !== "string") {
    throw new LoginShareError("LOGIN_SHARE_UNREADABLE", "This login can't be opened.");
  }
  return parsed;
}

function parseFields(text: string): SharedLoginFields {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text);
  } catch {
    throw new LoginShareError("LOGIN_SHARE_UNREADABLE", "This login can't be opened.");
  }
  const str = (key: string) => (typeof value?.[key] === "string" ? (value[key] as string) : "");
  if (!str("password") && !str("username")) {
    throw new LoginShareError("LOGIN_SHARE_UNREADABLE", "This login can't be opened.");
  }
  return {
    label: str("label") || "Shared login",
    username: str("username"),
    password: str("password"),
    ...(str("website") ? { website: str("website") } : {}),
  };
}

/** Open a share addressed to `userId`, with a vault-backed key recovery if this device lacks the key. */
export async function openLoginShare(params: {
  userId: string;
  record: SealedLoginShareRecord;
  recovery?: () => Promise<{ vaultKey: string; remoteBackup: OneLocationMyRecipientKey } | null>;
}): Promise<SharedLoginFields> {
  const { record } = params;
  if (record.recipient_user_id !== params.userId || !record.ciphertext_b64 || !record.iv_b64 || !record.aad_b64 || !record.wrapped_key_b64) {
    throw new LoginShareError("LOGIN_SHARE_UNREADABLE", "This login can't be opened.");
  }
  const cipherBytes = base64ToBytes(record.ciphertext_b64);
  if ((await documentHash(cipherBytes)) !== record.ciphertext_sha256) {
    throw new LoginShareError("LOGIN_SHARE_TAMPERED", "This login was changed after it was sent.");
  }
  const aadBytes = base64ToBytes(record.aad_b64);
  const aad = new TextDecoder("utf-8", { fatal: true }).decode(aadBytes);
  let bound: Record<string, unknown>;
  try {
    bound = JSON.parse(aad);
  } catch {
    throw new LoginShareError("LOGIN_SHARE_UNREADABLE", "This login can't be opened.");
  }
  if (bound.share_id !== record.share_id || bound.secret_id !== record.secret_id ||
      bound.owner_user_id !== record.owner_user_id || bound.recipient_user_id !== params.userId) {
    throw new LoginShareError("LOGIN_SHARE_TAMPERED", "This login was changed after it was sent.");
  }
  const envelope = parseWrappedKey(record.wrapped_key_b64);
  let rawKey: ArrayBuffer;
  try {
    rawKey = await openRecipientPayload({ userId: params.userId, context: aad, envelope });
  } catch (error) {
    if (!(error instanceof RecipientPayloadKeyUnavailableError) || !params.recovery) throw error;
    const recovery = await params.recovery();
    if (!recovery) throw error;
    rawKey = await openRecipientPayload({ userId: params.userId, context: aad, envelope, recovery });
  }
  const keyBytes = new Uint8Array(rawKey);
  try {
    const key = await crypto.subtle.importKey("raw", exact(keyBytes), "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: exact(base64ToBytes(record.iv_b64)), additionalData: exact(aadBytes) },
      key,
      exact(cipherBytes),
    );
    return parseFields(new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(plain)));
  } finally {
    keyBytes.fill(0);
  }
}

/* ---------- the chat notice: a pointer, never the login ---------- */

const NOTICE_PREFIX = "hushh-login-share:v1:";

export type LoginShareNotice = { shareId: string; label: string; expiresAt: string };

export function isLoginShareNotice(content: string): boolean {
  return typeof content === "string" && content.startsWith(NOTICE_PREFIX);
}

export function loginShareNotice(notice: LoginShareNotice): string {
  return `${NOTICE_PREFIX}${JSON.stringify({
    shareId: notice.shareId,
    label: notice.label.trim().slice(0, 120),
    expiresAt: notice.expiresAt,
  })}`;
}

export function parseLoginShareNotice(content: string): LoginShareNotice | null {
  if (!isLoginShareNotice(content) || content.length > 600) return null;
  try {
    const value = JSON.parse(content.slice(NOTICE_PREFIX.length));
    if (!SHARE_ID.test(value?.shareId) || typeof value.label !== "string" || !value.label.trim() ||
        typeof value.expiresAt !== "string" || Number.isNaN(Date.parse(value.expiresAt))) return null;
    return { shareId: value.shareId, label: value.label.slice(0, 120), expiresAt: value.expiresAt };
  } catch {
    return null;
  }
}

export function loginSharePreview(content: string): string | null {
  return isLoginShareNotice(content) ? "Shared login" : null;
}

/** "9 min left", "1 hr left", "Expired". */
export function timeLeftLabel(expiresAt: string, now = Date.now()): string {
  const ms = Date.parse(expiresAt) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "Expired";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.round(minutes / 60);
  return `${hours} hr left`;
}

/** First https origin from what the person typed: "netflix.com" → "https://netflix.com". */
export function websiteOriginFrom(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" || !url.hostname.includes(".") || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * A website as the save card should first show it: "instagram" becomes
 * "instagram.com", so the field holds a real address. The owner still sees and
 * can change it before saving; a full address is kept as given.
 */
export function suggestedWebsite(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || websiteOriginFrom(trimmed)) return trimmed;
  return /^[a-z\d][a-z\d-]{0,62}$/i.test(trimmed) ? `${trimmed.toLowerCase()}.com` : trimmed;
}

/** Why a login can't be saved yet, and what to do, in a few words; null when it can. */
export function loginSaveBlocker(input: { website: string; username: string; password: string }): string | null {
  const website = input.website.trim();
  if (!website) return "Add the website, like netflix.com.";
  if (!websiteOriginFrom(website)) {
    if (/^http:\/\//i.test(website)) return "Use the secure https:// address.";
    const example = suggestedWebsite(website);
    return `Use the full website, like ${websiteOriginFrom(example) ? example : "netflix.com"}.`;
  }
  if (!input.password) return "Add the password.";
  if (input.password.length > 8192) return "This password is too long.";
  if (input.username.length > 1024) return "This username is too long.";
  return null;
}

/** "https://www.netflix.com" → "netflix.com". */
export function websiteName(origin: string): string {
  try {
    return new URL(origin).hostname.replace(/^www\./, "");
  } catch {
    return origin;
  }
}
