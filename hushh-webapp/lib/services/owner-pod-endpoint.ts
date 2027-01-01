"use client";

/**
 * Owner-direct admission: verify signed, versioned hub metadata before contacting
 * a pod, then prove possession of this app's non-extractable P-256 key.
 * Pins reject rollback and unversioned key changes. Keys and session pins live
 * in IndexedDB (memory fallback in tests); revocations remain pending until delivered.
 */

import { forgetDirectAdmission, observedConnection, recordDirectAdmission } from "./owner-pod-connection";
import type { OwnerPodConnection, PinnedEndpoint, PodSessionRecord } from "./owner-pod-connection";
export type { OwnerPodConnection, PinnedEndpoint, PodSessionRecord } from "./owner-pod-connection";

import {
  getAuthSessionGeneration,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import {
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { serializeOwnerPodOperation, withOwnerPodSessionLock } from "./owner-pod-session-lock";
import { isPrivatePodBinding } from "@/lib/one/owner-cloud";
import { base64ToBytes, bytesToBase64 } from "@/lib/vault/base64";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";

import { MAX_BINDING_CLOCK_SKEW_MS, POD_SESSION_PREFIX, OwnerPodEnrollmentError, OwnerPodError, canonicalJson, p1363ToDer, readJson, subtle, verifyHubSignature } from "./owner-pod-crypto";
export { POD_SESSION_PREFIX, OwnerPodError, canonicalJson, p1363ToDer } from "./owner-pod-crypto";

export { OWNER_POD_DB_NAME } from "./owner-pod-storage";
import { KEY_STORE, PIN_STORE, readRecord, writeRecord, deleteOwnerPodRecords } from "./owner-pod-storage";

/** Renew this long before expiry so a turn never starts on a dying session. */
const SESSION_RENEW_MARGIN_MS = 60 * 60 * 1000;
const SESSION_USABLE_MARGIN_MS = 60 * 1000;

export type PendingRevocation = {
  intentId: string;
  subjectId: string;
  atVersion: number;
  queuedAt: number;
  /** The hub accepted the courier request; the pod applies it on its next beat. */
  couriered: boolean;
};

type AppKeyRecord = {
  userId: string;
  key: CryptoKeyPair;
  publicKeyB64: string;
  subjectId: string | null;
  communication?: { keyId: string; pair: CryptoKeyPair; publicKey: string };
};

type PinRecord = {
  userId: string;
  endpoint: PinnedEndpoint | null;
  session: PodSessionRecord | null;
  pendingRevocations: PendingRevocation[];
};

/**
 * The two transports the module needs, injected so tests drive it without a
 * browser: `hub` reaches the hub with the owner's Firebase bearer already applied
 * (`ApiService.apiFetch` plus the token), `direct` reaches an absolute pod URL.
 */
export type OwnerPodTransport = {
  hub: (path: string, init: RequestInit) => Promise<Response>;
  direct: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
};

// -- storage ------------------------------------------------------------------------

async function readPin(userId: string): Promise<PinRecord> {
  const stored = await readRecord<PinRecord>(PIN_STORE, userId);
  if (stored?.endpoint && stored.endpoint.verificationVersion !== 1) {
    return { ...stored, endpoint: null, session: null };
  }
  if (stored?.session && !Number.isInteger(stored.session.grantExpiresAt)) {
    return { ...stored, session: null };
  }
  return stored ?? {
      userId,
      endpoint: null,
      session: null,
      pendingRevocations: [],
    };
}

const bindingInFlight = new Map<string, Promise<{ binding: Record<string, unknown>; signature: string }>>();

/** Test and sign-out hook: forget everything held for one account. */
async function forgetOwnerPodStateUnlocked(userId: string): Promise<void> {
  forgetDirectAdmission(userId);
  bindingInFlight.clear();
  await deleteOwnerPodRecords(userId);
}

/** Clear cached pod endpoint and session when switching hosting modes while keeping device keys. */
async function clearPinnedPodEndpointUnlocked(userId: string): Promise<void> {
  forgetDirectAdmission(userId);
  bindingInFlight.clear();
  const pin = await readPin(userId);
  await writeRecord(PIN_STORE, {
    ...pin,
    endpoint: null,
    session: null,
  });
}

// -- the app key ----------------------------------------------------------------------

async function ensureAppKey(userId: string): Promise<AppKeyRecord> {
  const existing = await readRecord<AppKeyRecord>(KEY_STORE, userId);
  if (existing) return existing;
  const key = await subtle().generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false, // non-extractable: the handle is stored, the material never leaves
    ["sign", "verify"],
  );
  const spki = new Uint8Array(await subtle().exportKey("spki", key.publicKey));
  const record: AppKeyRecord = {
    userId,
    key,
    publicKeyB64: bytesToBase64(spki),
    subjectId: null,
  };
  await writeRecord(KEY_STORE, record);
  return record;
}

async function signWithAppKey(record: AppKeyRecord, payload: string): Promise<string> {
  const raw = new Uint8Array(
    await subtle().sign(
      { name: "ECDSA", hash: "SHA-256" },
      record.key.privateKey,
      new TextEncoder().encode(payload),
    ),
  );
  return bytesToBase64(p1363ToDer(raw));
}

function detailCode(body: Record<string, unknown>): string {
  const detail = body.detail;
  if (detail && typeof detail === "object" && "code" in detail) {
    return String((detail as { code?: unknown }).code ?? "");
  }
  if (typeof detail === "string" && detail) {
    return detail;
  }
  return typeof body.code === "string" ? body.code : "";
}

// -- enrolment and discovery ---------------------------------------------------------

/** Derive a concise, human-readable browser + OS label for self-enrolled web sessions. */
export function detectBrowserDeviceLabel(userAgent?: string | null): string {
  const ua =
    typeof userAgent === "string"
      ? userAgent
      : typeof navigator !== "undefined"
        ? navigator.userAgent || ""
        : "";
  if (!ua.trim()) return "Web browser";

  let browser = "Web browser";
  if (/Edg\//i.test(ua) || /EdgiOS\//i.test(ua) || /EdgA\//i.test(ua)) {
    browser = "Edge";
  } else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) {
    browser = "Opera";
  } else if (/Firefox\//i.test(ua) || /FxiOS\//i.test(ua)) {
    browser = "Firefox";
  } else if (/CriOS\//i.test(ua) || (/Chrome\//i.test(ua) && !/Chromium\//i.test(ua))) {
    browser = "Chrome";
  } else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua) && !/Chromium\//i.test(ua)) {
    browser = "Safari";
  }

  let os = "";
  if (/iPhone/i.test(ua)) {
    os = "iPhone";
  } else if (/iPad/i.test(ua)) {
    os = "iPad";
  } else if (/Android/i.test(ua)) {
    os = "Android";
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    os = "macOS";
  } else if (/Windows/i.test(ua)) {
    os = "Windows";
  } else if (/CrOS/i.test(ua)) {
    os = "ChromeOS";
  } else if (/Linux/i.test(ua)) {
    os = "Linux";
  }

  return os ? `${browser} on ${os}` : browser;
}

/** Read the current browser installation's enrolled trusted-device subject ID without side effects. */
export async function readCurrentBrowserSubjectId(userId: string): Promise<string | null> {
  if (!userId || typeof indexedDB === "undefined") return null;
  try {
    const existing = await readRecord<AppKeyRecord>(KEY_STORE, userId);
    return existing?.subjectId ?? null;
  } catch {
    return null;
  }
}

// The hub refuses some sign-ins outright, and asking again cannot change that.
// Every background read enrols first, so one refused phone asked up to once a
// second. The answer is kept for a minute, or until the sign-in or vault changes.
const ENROLLMENT_REFUSAL_MS = 60_000;
const enrollmentRefusals = new Map<string, { refusal: string; until: number }>();

/** Enrol THIS installation as an app subject of the owner's pod. Idempotent. */
async function ensureAppEnrollmentUnlocked(
  userId: string,
  transport: OwnerPodTransport,
  deviceName = detectBrowserDeviceLabel(),
): Promise<string> {
  const existing = await readRecord<AppKeyRecord>(KEY_STORE, userId);
  if (existing?.subjectId) return existing.subjectId;
  if (shouldSkipReviewerBackgroundWritesForAutomation()) {
    throw new OwnerPodError("POD_ENROLLMENT_REQUIRES_OWNER_SESSION");
  }
  ensureBackoffSessionListeners();
  const refused = enrollmentRefusals.get(userId);
  if (refused && (transport.now ?? Date.now)() < refused.until) {
    throw new OwnerPodEnrollmentError(refused.refusal);
  }
  const record = await ensureAppKey(userId);
  if (record.subjectId) return record.subjectId;
  const resetToken = currentBackoffResetVersion(userId);
  const response = await transport.hub("/api/account/trusted-devices/self-enroll", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      devicePublicKey: record.publicKeyB64,
      deviceName,
      platform: "web",
    }),
  });
  if (!response.ok) {
    if (response.status === 403) {
      const { detail } = await readJson(response);
      const error = new OwnerPodEnrollmentError(
        detail && typeof detail === "object" && "code" in detail ? detail.code : null,
      );
      if (error.refusal && currentBackoffResetVersion(userId) === resetToken) {
        enrollmentRefusals.set(userId, {
          refusal: error.refusal,
          until: (transport.now ?? Date.now)() + ENROLLMENT_REFUSAL_MS,
        });
      }
      throw error;
    }
    throw new OwnerPodError(`SELF_ENROLL_FAILED:${response.status}`);
  }
  const body = await readJson(response);
  const subjectId = String(body.device_id ?? "");
  if (!subjectId) throw new OwnerPodError("SELF_ENROLL_FAILED:no_device_id");
  await writeRecord(KEY_STORE, { ...record, subjectId });
  return subjectId;
}

/**
 * Read the hub's signed endpoint record. A new endpoint is committed only after
 * the pod accepts this app's owner-bound session on that exact address.
 */
async function signedHubEndpoint(
  transport: OwnerPodTransport,
): Promise<PinnedEndpoint> {
  const response = await transport.hub("/api/one/personal-agent/endpoint", {
    method: "GET",
    cache: "no-store",
  });
  if (!response.ok) {
    const code = detailCode(await readJson(response));
    throw new OwnerPodError(code ? `ENDPOINT_UNAVAILABLE:${code}` : `ENDPOINT_UNAVAILABLE:${response.status}`);
  }
  const body = await readJson(response);
  const { signature: endpointSignature, ...signedEndpoint } = body;
  if (body.kind !== "pod_endpoint_v1") throw new OwnerPodError("ENDPOINT_MALFORMED");
  await verifyHubSignature(signedEndpoint, String(endpointSignature ?? ""), transport);
  const candidate: PinnedEndpoint = {
    hushhId: String(body.hushhId ?? ""),
    url: String(body.url ?? "").replace(/\/+$/, ""),
    podKeyId: String(body.podKeyId ?? ""),
    environment: String(body.environment ?? ""),
    endpointVersion: Number(body.endpointVersion ?? 0),
    signature: String(body.signature ?? ""),
    pinnedAt: (transport.now ?? Date.now)(),
    verificationVersion: 1,
  };
  let endpointUrl: URL | null = null;
  try {
    endpointUrl = new URL(candidate.url);
  } catch {
    // The malformed-record branch below supplies the stable refusal code.
  }
  const expectedSandboxPath = `/u/${encodeURIComponent(candidate.hushhId)}`;
  if (
    endpointUrl?.protocol !== "https:" ||
    endpointUrl.username ||
    endpointUrl.password ||
    (endpointUrl.pathname !== "/" && endpointUrl.pathname !== expectedSandboxPath) ||
    endpointUrl.search ||
    endpointUrl.hash ||
    candidate.hushhId === "" ||
    !candidate.environment ||
    !candidate.podKeyId ||
    !candidate.hushhId ||
    !Number.isInteger(candidate.endpointVersion) ||
    candidate.endpointVersion < 1 ||
    !candidate.signature.startsWith("ed25519.")
  ) {
    throw new OwnerPodError("ENDPOINT_MALFORMED");
  }
  return candidate;
}

// Rehearsal reads must never call admission, renewal or pin replacement. Verify
// the current owner Hub record, then compare it to the already admitted pair.
export async function reviewerReadConnection(
  userId: string,
  transport: OwnerPodTransport,
): Promise<OwnerPodConnection> {
  const current = await signedHubEndpoint(transport);
  const { endpoint, session } = await readPin(userId);
  const now = (transport.now ?? Date.now)();
  if (!endpoint || endpoint.url !== current.url || endpoint.hushhId !== current.hushhId ||
      endpoint.environment !== current.environment || endpoint.podKeyId !== current.podKeyId ||
      endpoint.endpointVersion !== current.endpointVersion || new URL(current.url).port ||
      !session?.session?.startsWith(POD_SESSION_PREFIX) || session.role !== "app" ||
      !Array.isArray(session.scopes) || !session.scopes.includes("pkm.read") ||
      !Number.isSafeInteger(session.expiresAt) || !session.grantExpiresAt ||
      session.expiresAt > session.grantExpiresAt || session.expiresAt - now <= SESSION_USABLE_MARGIN_MS)
    throw new OwnerPodError("POD_REVIEWER_READ_UNAVAILABLE");
  return { endpoint, session };
}

async function refreshEndpointFromHubUnlocked(
  userId: string,
  transport: OwnerPodTransport,
): Promise<PinnedEndpoint> {
  const candidate = await signedHubEndpoint(transport);
  const pin = await readPin(userId);
  const current = pin.endpoint;
  if (current) {
    if (candidate.hushhId !== current.hushhId || candidate.environment !== current.environment) {
      throw new OwnerPodError("ENDPOINT_OWNER_OR_ENVIRONMENT_CHANGED");
    }
    if (candidate.endpointVersion < current.endpointVersion) {
      throw new OwnerPodError("ENDPOINT_VERSION_REGRESSION");
    }
    if (
      candidate.endpointVersion === current.endpointVersion &&
      (candidate.podKeyId !== current.podKeyId || candidate.url !== current.url)
    ) {
      throw new OwnerPodError("ENDPOINT_CHANGED_WITHOUT_VERSION_BUMP");
    }
    if (candidate.endpointVersion === current.endpointVersion) {
      return current;
    }
  }
  await admitEndpoint(userId, transport, candidate);
  return candidate;
}

export async function loadPinnedEndpoint(userId: string): Promise<PinnedEndpoint | null> {
  return (await readPin(userId)).endpoint;
}

// -- sessions ---------------------------------------------------------------------------

async function fetchBinding(
  subjectId: string,
  transport: OwnerPodTransport,
  endpoint: PinnedEndpoint,
  refreshGrant = false,
): Promise<{ binding: Record<string, unknown>; signature: string }> {
  if (refreshGrant) {
    return fetchBindingUncached(subjectId, transport, endpoint, true);
  }
  const key = `${subjectId}:${endpoint.hushhId}:${endpoint.endpointVersion}:${endpoint.url}`;
  const existingFlight = bindingInFlight.get(key);
  if (existingFlight) return existingFlight;

  const work = fetchBindingUncached(subjectId, transport, endpoint, false);
  bindingInFlight.set(key, work);
  try {
    return await work;
  } finally {
    if (bindingInFlight.get(key) === work) {
      bindingInFlight.delete(key);
    }
  }
}

const REQUIRED_BROWSER_SCOPES = [
  "browser.invoke",
  "browser.observe",
  "browser.control",
] as const;

/**
 * Detect a full real app grant/session minted before browser capability scopes
 * were added (real Hub app grants always include both `pkm.read` and `agent.chat`,
 * whereas minimal unit-test synthetic fixtures mint `["pkm.read"]` alone).
 */
function isPreBrowserUpgradeAppScopes(scopes: unknown): boolean {
  if (!Array.isArray(scopes)) return false;
  if (!scopes.includes("pkm.read") || !scopes.includes("agent.chat")) return false;
  return !REQUIRED_BROWSER_SCOPES.every((required) => scopes.includes(required));
}

async function fetchBindingUncached(
  subjectId: string,
  transport: OwnerPodTransport,
  endpoint: PinnedEndpoint,
  refreshGrant = false,
): Promise<{ binding: Record<string, unknown>; signature: string }> {
  const path = `/api/account/trusted-devices/${encodeURIComponent(subjectId)}/pod-binding`;
  let response = await transport.hub(path, { method: "GET", cache: "no-store" });
  let body = response.ok ? await readJson(response) : {};
  const existing = body.binding;
  const stale = existing && typeof existing === "object" && (
    (existing as Record<string, unknown>).pod_key_id !== endpoint.podKeyId ||
    (existing as Record<string, unknown>).url !== endpoint.url ||
    isPreBrowserUpgradeAppScopes((existing as Record<string, unknown>).scopes)
  );
  if (response.status === 404 || stale || refreshGrant) {
    response = await transport.hub(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ puppyInference: false }),
    });
    body = response.ok ? await readJson(response) : {};
  }
  if (!response.ok) {
    const code = detailCode(await readJson(response));
    throw new OwnerPodError(code ? `BINDING_UNAVAILABLE:${code}` : `BINDING_UNAVAILABLE:${response.status}`);
  }
  const binding = body.binding;
  const signature = String(body.signature ?? "");
  if (!binding || typeof binding !== "object" || !signature) {
    throw new OwnerPodError("BINDING_MALFORMED");
  }
  await verifyHubSignature(binding as Record<string, unknown>, signature, transport);
  return { binding: binding as Record<string, unknown>, signature };
}

function sessionFromResponse(body: Record<string, unknown>, subjectId: string): PodSessionRecord {
  const session = String(body.session ?? "");
  if (
    !session.startsWith(POD_SESSION_PREFIX) || body.role !== "app" ||
    typeof body.sid !== "string" || !body.sid.startsWith("pss_") ||
    !Number.isInteger(body.epoch) || Number(body.epoch) < 1 ||
    !Number.isInteger(body.version) || Number(body.version) < 1 ||
    !Number.isInteger(body.expiresAt) || !Array.isArray(body.scopes) ||
    body.scopes.some((scope) => typeof scope !== "string") ||
    new Set(body.scopes).size !== body.scopes.length
  ) {
    throw new OwnerPodError("SESSION_MALFORMED");
  }
  return {
    session,
    sid: String(body.sid ?? ""),
    role: "app",
    scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : [],
    epoch: Number(body.epoch ?? 0),
    expiresAt: Number(body.expiresAt ?? 0),
    version: Number(body.version ?? 0),
    subjectId,
  };
}

function isStaleTrustedDeviceBindingError(error: unknown): boolean {
  if (!(error instanceof OwnerPodError)) return false;
  return (
    error.message === "BINDING_UNAVAILABLE:TRUSTED_DEVICE_NOT_ACTIVE" ||
    error.message === "BINDING_UNAVAILABLE:TRUSTED_DEVICE_NOT_FOUND" ||
    error.message === "POD_CHALLENGE_REFUSED:unknown_subject" ||
    error.message === "POD_CHALLENGE_REFUSED:subject_revoked"
  );
}

async function resetStaleBrowserEnrollmentUnlocked(
  userId: string,
  record: AppKeyRecord,
): Promise<void> {
  forgetDirectAdmission(userId);
  bindingInFlight.clear();
  await writeRecord(KEY_STORE, { ...record, subjectId: null });
  const pin = await readPin(userId);
  await writeRecord(PIN_STORE, { ...pin, session: null });
}

/**
 * Open a pod session: binding from the hub, challenge and proof at the pod.
 * The role is whatever the signed binding says; the app never asks for one.
 */
async function admitEndpoint(
  userId: string,
  transport: OwnerPodTransport,
  endpoint: PinnedEndpoint,
  refreshGrant = false,
  allowDeviceReEnroll = true,
): Promise<PodSessionRecord> {
  const record = await ensureAppKey(userId);
  const hadCachedSubject = Boolean(record.subjectId);
  const subjectId = record.subjectId ?? (await ensureAppEnrollmentUnlocked(userId, transport));
  let bindingResult: { binding: Record<string, unknown>; signature: string };
  try {
    bindingResult = await fetchBinding(subjectId, transport, endpoint, refreshGrant);
  } catch (error) {
    if (
      hadCachedSubject &&
      allowDeviceReEnroll &&
      !shouldSkipReviewerBackgroundWritesForAutomation() &&
      isStaleTrustedDeviceBindingError(error)
    ) {
      await resetStaleBrowserEnrollmentUnlocked(userId, record);
      await ensureAppEnrollmentUnlocked(userId, transport);
      return admitEndpoint(userId, transport, endpoint, refreshGrant, false);
    }
    throw error;
  }
  const { binding, signature } = bindingResult;
  if (String(binding.pod_key_id ?? "") !== endpoint.podKeyId) {
    throw new OwnerPodError("BINDING_POD_KEY_MISMATCH");
  }
  const now = (transport.now ?? Date.now)();
  if (
    binding.kind !== "pod_binding_v1" ||
    binding.hushh_id !== endpoint.hushhId ||
    binding.user_id !== userId ||
    binding.environment !== endpoint.environment ||
    binding.url !== endpoint.url ||
    binding.subject_id !== subjectId ||
    binding.subject_kind !== "app" ||
    binding.role !== "app" ||
    binding.platform !== "web" ||
    binding.subject_public_key !== record.publicKeyB64 ||
    !isPrivatePodBinding(binding) ||
    !Array.isArray(binding.scopes) ||
    !binding.scopes.includes("pkm.read") ||
    !Number.isInteger(binding.version) ||
    Number(binding.version) < 1 ||
    !Number.isInteger(binding.issued_at_ms) ||
    !Number.isInteger(binding.expires_at_ms) ||
    Number(binding.issued_at_ms) > now + MAX_BINDING_CLOCK_SKEW_MS ||
    Number(binding.expires_at_ms) <= now
  ) {
    throw new OwnerPodError("BINDING_OWNER_OR_ENDPOINT_MISMATCH");
  }
  const challengeResponse = await transport.direct(`${endpoint.url}/api/one/pod/session/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subjectId }),
  });
  if (!challengeResponse.ok) {
    const code = detailCode(await readJson(challengeResponse));
    const challengeErr = new OwnerPodError(
      code ? `POD_CHALLENGE_REFUSED:${code}` : `POD_CHALLENGE_REFUSED:${challengeResponse.status}`,
    );
    if (
      hadCachedSubject &&
      allowDeviceReEnroll &&
      !shouldSkipReviewerBackgroundWritesForAutomation() &&
      isStaleTrustedDeviceBindingError(challengeErr)
    ) {
      await resetStaleBrowserEnrollmentUnlocked(userId, record);
      await ensureAppEnrollmentUnlocked(userId, transport);
      return admitEndpoint(userId, transport, endpoint, refreshGrant, false);
    }
    throw challengeErr;
  }
  const challenge = await readJson(challengeResponse);
  const signingPayload = String(challenge.signingPayload ?? "");
  const expectedPayload = canonicalJson({
    challenge_id: challenge.challengeId,
    epoch: challenge.epoch,
    hushh_id: endpoint.hushhId,
    nonce: challenge.nonce,
    pod_key_id: endpoint.podKeyId,
    purpose: "pod-session-admission",
    subject_id: subjectId,
  });
  if (
    !String(challenge.challengeId ?? "").startsWith("psc_") ||
    !String(challenge.nonce ?? "") ||
    challenge.podKeyId !== endpoint.podKeyId ||
    !Number.isInteger(challenge.epoch) ||
    !Number.isInteger(challenge.expiresAt) ||
    Number(challenge.expiresAt) <= now ||
    signingPayload !== expectedPayload
  ) {
    throw new OwnerPodError("POD_CHALLENGE_MALFORMED");
  }
  const proof = await signWithAppKey(record, signingPayload);
  const admitResponse = await transport.direct(`${endpoint.url}/api/one/pod/session/admit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      binding,
      signature,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      proof,
      epoch: challenge.epoch,
    }),
  });
  if (!admitResponse.ok) {
    const code = detailCode(await readJson(admitResponse));
    // A consumed grant or a changed worker incarnation needs a fresh handshake.
    // Reissue once through owner-authenticated hub policy and sign a new challenge;
    // never replay the old proof or retry an ambiguous result or other refusal.
    if ((code === "stale_version" || code === "foreign_incarnation") && !refreshGrant) {
      return admitEndpoint(userId, transport, endpoint, true);
    }
    throw new OwnerPodError(code ? `POD_ADMISSION_REFUSED:${code}` : `POD_ADMISSION_REFUSED:${admitResponse.status}`);
  }
  const session = sessionFromResponse(await readJson(admitResponse), subjectId);
  if (
    session.version !== binding.version ||
    session.epoch !== challenge.epoch ||
    session.expiresAt <= now ||
    session.expiresAt > Number(binding.expires_at_ms) ||
    session.scopes.some((scope) => !(binding.scopes as string[]).includes(scope)) ||
    !session.scopes.includes("pkm.read")
  ) {
    throw new OwnerPodError("SESSION_BINDING_MISMATCH");
  }
  session.grantExpiresAt = Number(binding.expires_at_ms);
  const verifiedAt = Date.now();
  const pin = await readPin(userId);
  await writeRecord(PIN_STORE, { ...pin, endpoint, session });
  recordDirectAdmission(userId, endpoint, session, verifiedAt);
  return session;
}

async function openPodSessionUnlocked(
  userId: string,
  transport: OwnerPodTransport,
  refreshGrant = false,
): Promise<PodSessionRecord> {
  const pin = await readPin(userId);
  if (!pin.endpoint) throw new OwnerPodError("ENDPOINT_NOT_PINNED");
  return admitEndpoint(userId, transport, pin.endpoint, refreshGrant);
}

async function renewPodSessionUnlocked(
  userId: string,
  transport: OwnerPodTransport,
): Promise<PodSessionRecord> {
  const pin = await readPin(userId);
  if (!pin.endpoint || !pin.session?.grantExpiresAt) return openPodSessionUnlocked(userId, transport);
  if (isPreBrowserUpgradeAppScopes(pin.session.scopes)) return openPodSessionUnlocked(userId, transport, true);
  const now = (transport.now ?? Date.now)();
  if (pin.session.grantExpiresAt <= now) return openPodSessionUnlocked(userId, transport);
  const response = await transport.direct(`${pin.endpoint.url}/api/one/pod/session/renew`, {
    method: "POST",
    headers: { Authorization: `Bearer ${pin.session.session}` },
  });
  if (!response.ok) {
    const code = detailCode(await readJson(response));
    if (code === "revoked") {
      await writeRecord(PIN_STORE, { ...pin, session: null });
      throw new OwnerPodError("POD_SESSION_REVOKED");
    }
    return openPodSessionUnlocked(userId, transport);
  }
  const session = sessionFromResponse(await readJson(response), pin.session.subjectId);
  if (
    session.version !== pin.session.version || session.epoch < pin.session.epoch ||
    session.expiresAt <= now || session.expiresAt > pin.session.grantExpiresAt ||
    !session.scopes.includes("pkm.read") ||
    session.scopes.some((scope) => !pin.session!.scopes.includes(scope))
  ) throw new OwnerPodError("SESSION_BINDING_MISMATCH");
  session.grantExpiresAt = pin.session.grantExpiresAt;
  const verifiedAt = Date.now();
  await writeRecord(PIN_STORE, { ...pin, session });
  recordDirectAdmission(userId, pin.endpoint, session, verifiedAt);
  return session;
}

/** A session good for at least one more turn, renewing or reopening as needed. */
async function currentPodSessionUnlocked(
  userId: string,
  transport: OwnerPodTransport,
): Promise<PodSessionRecord> {
  const pin = await readPin(userId);
  const now = (transport.now ?? Date.now)();
  const session = pin.session;
  if (session && isPreBrowserUpgradeAppScopes(session.scopes)) {
    return openPodSessionUnlocked(userId, transport, true);
  }
  if (session && session.expiresAt - now > SESSION_RENEW_MARGIN_MS) return session;
  if (session && session.expiresAt - now > SESSION_USABLE_MARGIN_MS) {
    try {
      return await renewPodSessionUnlocked(userId, transport);
    } catch (error) {
      // A transport outage may keep using a still-valid admission. An explicit
      // authority/verification refusal must not be hidden by the cached bearer.
      if (!(error instanceof TypeError)) throw error;
      return session;
    }
  }
  return openPodSessionUnlocked(userId, transport);
}

/** Read the matching endpoint and bearer together after any async renewal. */
async function currentPodConnectionUnlocked(userId: string, transport: OwnerPodTransport): Promise<OwnerPodConnection> {
  const session = await currentPodSessionUnlocked(userId, transport);
  const pin = await readPin(userId);
  if (!pin.endpoint || pin.session?.session !== session.session) {
    throw new OwnerPodError("POD_CONNECTION_CHANGED");
  }
  return observedConnection(userId, pin.endpoint, session);
}

// -- revocation --------------------------------------------------------------------------

export const TOMBSTONE_INTENT_KIND = "pod_tombstone_intent_v1";

function newIntentId(): string {
  const bytes = new Uint8Array(18);
  globalThis.crypto.getRandomValues(bytes);
  return `pti_${bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * Revoke a subject at the pod. Pod first; when the pod cannot be reached the
 * revocation is signed by the app key and couriered through the hub, and the
 * caller is told it is PENDING DELIVERY rather than done.
 */
async function revokeAtPodUnlocked(
  userId: string,
  subjectId: string,
  transport: OwnerPodTransport,
  options: { atVersion?: number; reason?: string; hushhId?: string } = {},
): Promise<
  { delivered: true; pending: null } | { delivered: false; pending: PendingRevocation }
> {
  const pin = await readPin(userId);
  if (pin.endpoint && pin.session) {
    try {
      const response = await transport.direct(`${pin.endpoint.url}/api/one/pod/session/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pin.session.session}`,
        },
        body: JSON.stringify({
          subjectId,
          atVersion: options.atVersion,
          reason: options.reason ?? "owner_revoked",
        }),
      });
      if (response.ok) return { delivered: true, pending: null };
      const code = detailCode(await readJson(response));
      if (code && code !== "fenced" && code !== "uncertain") {
        throw new OwnerPodError(`POD_REVOKE_REFUSED:${code}`);
      }
    } catch (error) {
      if (error instanceof OwnerPodError) throw error;
      // Network failure: fall through to the courier.
    }
  }
  const record = await ensureAppKey(userId);
  const signer = record.subjectId ?? (await ensureAppEnrollmentUnlocked(userId, transport));
  const intent = {
    kind: TOMBSTONE_INTENT_KIND,
    intentId: newIntentId(),
    hushhId: pin.endpoint?.hushhId ?? options.hushhId ?? "",
    subjectId,
    atVersion: options.atVersion ?? 1,
    issuedAtMs: (transport.now ?? Date.now)(),
    signerSubjectId: signer,
  };
  const signature = await signWithAppKey(record, canonicalJson(intent));
  const pending: PendingRevocation = {
    intentId: intent.intentId,
    subjectId,
    atVersion: intent.atVersion,
    queuedAt: intent.issuedAtMs,
    couriered: false,
  };
  const couriered = await transport.hub(
    `/api/account/trusted-devices/${encodeURIComponent(subjectId)}/pod-tombstone`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intent, signature }),
    },
  );
  pending.couriered = couriered.ok;
  await writeRecord(PIN_STORE, {
    ...pin,
    pendingRevocations: [...pin.pendingRevocations.filter((p) => p.subjectId !== subjectId), pending],
  });
  return { delivered: false, pending };
}

export async function pendingRevocations(userId: string): Promise<PendingRevocation[]> {
  return (await readPin(userId)).pendingRevocations;
}

async function clearPendingRevocationUnlocked(userId: string, intentId: string): Promise<void> {
  const pin = await readPin(userId);
  await writeRecord(PIN_STORE, {
    ...pin,
    pendingRevocations: pin.pendingRevocations.filter((p) => p.intentId !== intentId),
  });
}

// -- helpers for callers ----------------------------------------------------------------

/** Decode a pod session's claims (unverified; the pod verifies). For display only. */
export function decodePodSessionClaims(session: string): Record<string, unknown> | null {
  if (!session.startsWith(POD_SESSION_PREFIX)) return null;
  const encoded = session.slice(POD_SESSION_PREFIX.length).split(".")[0] ?? "";
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
    const text = new TextDecoder().decode(base64ToBytes(padded));
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Authority mutations share the owner lock; internal composition never re-enters it.
// Cold callers can all see the same missing pin before joining the owner lock.
// Share pending discovery and apply bounded exponential backoff for non-ready
// hub endpoint refusals (POD_DIRECT_NOT_READY / 404) on background "if-missing"
// checks so multi-provider reads do not hammer /api/one/personal-agent/endpoint.
const ENDPOINT_UNREADY_BACKOFF_MS = [10_000, 20_000, 40_000, 60_000] as const;
const BACKOFF_ENDPOINT_CODES = new Set<string>([
  "ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY",
  "ENDPOINT_UNAVAILABLE:PERSONAL_AGENT_DISABLED",
  "ENDPOINT_UNAVAILABLE:404",
]);

type EndpointUnavailableBackoff = {
  generation: number | null;
  epoch: number;
  code: string;
  attempts: number;
  retryAfterMs: number;
};

const discoveries = new Map<string, {
  generation: number | null;
  epoch: number;
  work: Promise<PinnedEndpoint>;
}>();
const unavailableBackoffs = new Map<string, EndpointUnavailableBackoff>();
const backoffResetVersions = new Map<string, number>();
let globalBackoffResetVersion = 0;
let backoffListenersBound = false;

function currentBackoffResetVersion(userId: string): string {
  return `${globalBackoffResetVersion}:${backoffResetVersions.get(userId) ?? 0}`;
}

function resetEndpointBackoffForUser(userId: string): void {
  unavailableBackoffs.delete(userId);
  backoffResetVersions.set(userId, (backoffResetVersions.get(userId) ?? 0) + 1);
}

function resetAllEndpointBackoffs(): void {
  unavailableBackoffs.clear();
  enrollmentRefusals.clear();
  globalBackoffResetVersion += 1;
}

function ensureBackoffSessionListeners(): void {
  if (backoffListenersBound) return;
  backoffListenersBound = true;
  subscribeAuthSessionGeneration(resetAllEndpointBackoffs);
  subscribeVaultSessionEpoch(resetAllEndpointBackoffs);
}

export function refreshEndpointFromHub(
  userId: string,
  transport: OwnerPodTransport,
  mode: "refresh" | "if-missing" = "refresh",
): Promise<PinnedEndpoint> {
  ensureBackoffSessionListeners();
  if (mode === "refresh") {
    discoveries.delete(userId);
    resetEndpointBackoffForUser(userId);
    return withOwnerPodSessionLock(userId, async () => {
      const endpoint = await refreshEndpointFromHubUnlocked(userId, transport);
      unavailableBackoffs.delete(userId);
      return endpoint;
    });
  }
  const generation = getAuthSessionGeneration();
  const epoch = snapshotVaultSessionEpoch();
  const pending = discoveries.get(userId);
  if (pending && pending.generation === generation && pending.epoch === epoch) return pending.work;

  const now = (transport.now ?? Date.now)();
  const cachedFailure = unavailableBackoffs.get(userId);
  if (cachedFailure) {
    if (cachedFailure.generation !== generation || cachedFailure.epoch !== epoch) {
      unavailableBackoffs.delete(userId);
    } else if (now < cachedFailure.retryAfterMs) {
      return Promise.reject(new OwnerPodError(cachedFailure.code));
    }
  }

  const resetToken = currentBackoffResetVersion(userId);
  const work = withOwnerPodSessionLock(userId, async () => {
    // Another caller or tab may have admitted the endpoint while we waited.
    const existing = await loadPinnedEndpoint(userId);
    if (existing) {
      unavailableBackoffs.delete(userId);
      return existing;
    }
    const latestFailure = unavailableBackoffs.get(userId);
    const lockNow = (transport.now ?? Date.now)();
    if (
      latestFailure &&
      latestFailure.generation === generation &&
      latestFailure.epoch === epoch &&
      lockNow < latestFailure.retryAfterMs
    ) {
      throw new OwnerPodError(latestFailure.code);
    }
    try {
      const endpoint = await refreshEndpointFromHubUnlocked(userId, transport);
      unavailableBackoffs.delete(userId);
      return endpoint;
    } catch (error) {
      if (
        error instanceof OwnerPodError &&
        BACKOFF_ENDPOINT_CODES.has(error.code) &&
        currentBackoffResetVersion(userId) === resetToken &&
        getAuthSessionGeneration() === generation &&
        snapshotVaultSessionEpoch() === epoch
      ) {
        const prior = unavailableBackoffs.get(userId);
        const attempts =
          prior && prior.generation === generation && prior.epoch === epoch
            ? prior.attempts + 1
            : 1;
        const delayMs =
          ENDPOINT_UNREADY_BACKOFF_MS[
            Math.min(attempts - 1, ENDPOINT_UNREADY_BACKOFF_MS.length - 1)
          ]!;
        const settledAt = (transport.now ?? Date.now)();
        unavailableBackoffs.set(userId, {
          generation,
          epoch,
          code: error.code,
          attempts,
          retryAfterMs: settledAt + delayMs,
        });
      }
      throw error;
    }
  }).finally(() => {
    if (discoveries.get(userId)?.work === work) discoveries.delete(userId);
  });
  discoveries.set(userId, { generation, epoch, work });
  return work;
}

export const ensureAppEnrollment = serializeOwnerPodOperation(ensureAppEnrollmentUnlocked);

/** Purpose-separated encryption handle below the existing installation identity.
 * No extractable private key, second device registry or plaintext key backup.
 */
export const communicationIdentity = serializeOwnerPodOperation(async (
  userId: string, transport: OwnerPodTransport, assertCurrent: () => void = () => undefined,
): Promise<{ deviceId: string; keyId: string; pair: CryptoKeyPair; publicKey: string; signingKey: string }> => {
  assertCurrent();
  const deviceId = await ensureAppEnrollmentUnlocked(userId, transport);
  assertCurrent();
  const record = await ensureAppKey(userId);
  assertCurrent();
  let communication = record.communication;
  if (!communication) {
    const pair = await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    communication = { pair, keyId: crypto.randomUUID(), publicKey: bytesToBase64(
      new Uint8Array(await subtle().exportKey("spki", pair.publicKey))) };
    assertCurrent();
    await writeRecord(KEY_STORE, { ...record, communication });
  }
  assertCurrent();
  return { deviceId, ...communication, signingKey: record.publicKeyB64 };
});

/** Sign only the versioned communications domain using canonical device custody. */
export const signCommunicationCommand = serializeOwnerPodOperation(async (
  userId: string, operation: string, payload: Record<string, unknown>,
  assertCurrent: () => void = () => undefined,
): Promise<{ deviceId: string; nonce: string; expiresAt: number; signature: string }> => {
  assertCurrent();
  const record = await ensureAppKey(userId);
  assertCurrent();
  if (!record.subjectId) throw new OwnerPodError("COMMUNICATION_DEVICE_NOT_ENROLLED");
  const proof = { deviceId: record.subjectId, nonce: crypto.randomUUID(), expiresAt: Math.floor(Date.now() / 1000) + 90 };
  const hash = new Uint8Array(await subtle().digest("SHA-256", new TextEncoder().encode(canonicalJson(payload))));
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  assertCurrent();
  const signature = await signWithAppKey(record, canonicalJson([
    "hussh-communications-command-v1", userId, operation, proof.deviceId, proof.nonce, proof.expiresAt, digest,
  ]));
  assertCurrent();
  return { ...proof, signature };
});
export const openPodSession = serializeOwnerPodOperation(openPodSessionUnlocked);
export const renewPodSession = serializeOwnerPodOperation(renewPodSessionUnlocked);
export const currentPodSession = serializeOwnerPodOperation(currentPodSessionUnlocked);
export const currentPodConnection = serializeOwnerPodOperation(currentPodConnectionUnlocked);
export const revokeAtPod = serializeOwnerPodOperation(revokeAtPodUnlocked);
export const clearPendingRevocation = serializeOwnerPodOperation(clearPendingRevocationUnlocked);
// Stop sharing before queuing the reset, so a later discovery waits behind it.
export function clearPinnedPodEndpoint(userId: string): Promise<void> {
  discoveries.delete(userId);
  resetEndpointBackoffForUser(userId);
  return withOwnerPodSessionLock(userId, () => clearPinnedPodEndpointUnlocked(userId));
}

export function forgetOwnerPodState(userId: string): Promise<void> {
  discoveries.delete(userId);
  enrollmentRefusals.delete(userId);
  resetEndpointBackoffForUser(userId);
  return withOwnerPodSessionLock(userId, () => forgetOwnerPodStateUnlocked(userId));
}
