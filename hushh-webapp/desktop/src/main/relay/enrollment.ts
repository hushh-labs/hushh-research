// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createPrivateKey, createSign, generateKeyPairSync } from "node:crypto";

import type { DeviceSignIn, RelayPairInput } from "../../../../lib/desktop/relay";
import { validateRelayPodUrl, type StoredRelayPairing } from "./pairing";

const DEFAULT_TIMEOUT_MS = 30_000;
const STATUS_POLL_TIMEOUT_MS = 25_000;
const CHALLENGE_PURPOSE = "pod-session-admission";
const SCOPE_PUPPY_INFERENCE = "puppy.inference";

export class RelayEnrollmentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "RelayEnrollmentError";
  }
}

export class DeviceRevokedError extends RelayEnrollmentError {
  constructor(message = "Device pairing was revoked.") {
    super("DEVICE_REVOKED", message, 403);
    this.name = "DeviceRevokedError";
  }
}

export interface EnrollmentDeps {
  hubOrigin: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export interface DeviceP256KeyPair {
  publicKeySpkiB64: string;
  privateKeyPkcs8B64: string;
}

export interface PodBindingEnvelope {
  binding: Record<string, unknown>;
  signature: string;
  version: number;
  role: string;
  scopes: string[];
}

export interface AdmittedPodSession {
  sessionToken: string;
  sessionId: string;
  epoch: number;
  expiresAtMs: number;
  bindingVersion: number;
}

export interface TrustedDeviceActivationHint {
  id: string;
  expiresAt: number;
}

export interface TrustedDeviceStatusResult {
  deviceId: string;
  status: string;
  puppyActivation: TrustedDeviceActivationHint | null;
  puppyModelSelection: Record<string, unknown> | null;
  serverTimeMs: number | null;
}

export function generateDeviceP256KeyPair(): DeviceP256KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    publicKeySpkiB64: spki.toString("base64"),
    privateKeyPkcs8B64: pkcs8.toString("base64"),
  };
}

export function signPodChallenge(privateKeyPkcs8B64: string, signingPayload: string): string {
  const privateKey = createPrivateKey({
    key: Buffer.from(privateKeyPkcs8B64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const signer = createSign("SHA256");
  signer.update(signingPayload, "utf8");
  signer.end();
  return signer.sign({ key: privateKey, dsaEncoding: "der" }).toString("base64");
}

export function canonicalJson(value: Record<string, unknown>): string {
  const keys = Object.keys(value).sort();
  const pairs = keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify(value[key])}`);
  return `{${pairs.join(",")}}`;
}

function httpOriginFromUrl(rawUrl: string): string {
  const normalized = validateRelayPodUrl(rawUrl);
  const parsed = new URL(normalized);
  if (parsed.protocol === "wss:") return `https://${parsed.host}`;
  if (parsed.protocol === "ws:") return `http://${parsed.host}`;
  return `${parsed.protocol}//${parsed.host}`;
}

function cleanHubOrigin(rawOrigin: string): string {
  return rawOrigin.replace(/\/+$/, "");
}

function extractErrorDetail(body: unknown): { code: string; message: string } {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const detail = record.detail;
    if (detail && typeof detail === "object") {
      const d = detail as Record<string, unknown>;
      return {
        code: typeof d.code === "string" ? d.code : "",
        message: typeof d.message === "string" ? d.message : "",
      };
    }
    if (typeof detail === "string") {
      return { code: "", message: detail };
    }
  }
  return { code: "", message: "" };
}

async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function fetchJson(
  deps: EnrollmentDeps,
  url: string,
  init: RequestInit,
  timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
): Promise<{ response: Response; body: unknown }> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const response = await fetchFn(url, {
    ...init,
    cache: "no-store",
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  });
  const body = await readJsonSafe(response);
  return { response, body };
}

export async function enablePuppyAccess(
  deps: EnrollmentDeps,
  input: { deviceId: string; vaultOwnerToken: string },
): Promise<void> {
  const url = `${cleanHubOrigin(deps.hubOrigin)}/api/account/trusted-devices/${encodeURIComponent(input.deviceId)}/puppy-access`;
  const { response, body } = await fetchJson(deps, url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${input.vaultOwnerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ enabled: true }),
  });
  if (!response.ok) {
    const { code, message } = extractErrorDetail(body);
    throw new RelayEnrollmentError(
      code || `PUPPY_ACCESS_${response.status}`,
      message || "Could not enable phone answering for this computer.",
      response.status,
    );
  }
}

function parseBindingEnvelope(body: unknown): PodBindingEnvelope | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (!record.binding || typeof record.binding !== "object" || typeof record.signature !== "string") {
    return null;
  }
  const scopes = Array.isArray(record.scopes)
    ? record.scopes.filter((s): s is string => typeof s === "string")
    : [];
  return {
    binding: record.binding as Record<string, unknown>,
    signature: record.signature,
    version: typeof record.version === "number" ? record.version : Number(record.binding && (record.binding as Record<string, unknown>).version),
    role: typeof record.role === "string" ? record.role : String((record.binding as Record<string, unknown>).role ?? ""),
    scopes,
  };
}

export async function fetchOrIssuePodBinding(
  deps: EnrollmentDeps,
  input: { deviceId: string; idToken: string; refresh?: boolean },
): Promise<PodBindingEnvelope> {
  const baseUrl = `${cleanHubOrigin(deps.hubOrigin)}/api/account/trusted-devices/${encodeURIComponent(input.deviceId)}/pod-binding`;
  const headers = {
    Authorization: `Bearer ${input.idToken}`,
    "Content-Type": "application/json",
  };

  if (!input.refresh) {
    const current = await fetchJson(deps, baseUrl, { method: "GET", headers });
    if (current.response.ok) {
      const parsed = parseBindingEnvelope(current.body);
      if (parsed && parsed.role === "device" && parsed.scopes.includes(SCOPE_PUPPY_INFERENCE)) {
        return parsed;
      }
    } else if (current.response.status !== 404) {
      const { code, message } = extractErrorDetail(current.body);
      if (current.response.status === 403) {
        throw new RelayEnrollmentError(
          code || "POD_BINDING_FORBIDDEN",
          message || "This computer is not authorized for your private agent.",
          403,
        );
      }
    }
  }

  const issued = await fetchJson(deps, baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ puppyInference: true }),
  });
  if (!issued.response.ok) {
    const { code, message } = extractErrorDetail(issued.body);
    throw new RelayEnrollmentError(
      code || `POD_BINDING_${issued.response.status}`,
      message || "Could not issue a binding for your private agent.",
      issued.response.status,
    );
  }
  const parsed = parseBindingEnvelope(issued.body);
  if (!parsed || parsed.role !== "device" || !parsed.scopes.includes(SCOPE_PUPPY_INFERENCE)) {
    throw new RelayEnrollmentError(
      "POD_BINDING_INVALID",
      "The private agent binding did not grant device inference access.",
    );
  }
  return parsed;
}

export async function admitDevicePodSession(
  deps: EnrollmentDeps,
  input: {
    envelope: PodBindingEnvelope;
    deviceId: string;
    privateKeyPkcs8B64: string;
  },
): Promise<AdmittedPodSession> {
  const { binding, signature } = input.envelope;
  const podUrl = validateRelayPodUrl(String(binding.url ?? ""));
  const httpOrigin = httpOriginFromUrl(podUrl);
  const hushhId = String(binding.hushh_id ?? "");
  const podKeyId = String(binding.pod_key_id ?? "");
  const now = (deps.now ?? Date.now)();

  const challengeRes = await fetchJson(deps, `${httpOrigin}/api/one/pod/session/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subjectId: input.deviceId }),
  });
  if (!challengeRes.response.ok) {
    const { code, message } = extractErrorDetail(challengeRes.body);
    if (code === "revoked" || code === "subject_revoked") {
      throw new DeviceRevokedError(message || "Device pairing was revoked.");
    }
    throw new RelayEnrollmentError(
      code || `POD_CHALLENGE_${challengeRes.response.status}`,
      message || "Private agent refused the pairing challenge.",
      challengeRes.response.status,
    );
  }

  const ch = (challengeRes.body ?? {}) as Record<string, unknown>;
  const challengeId = String(ch.challengeId ?? "");
  const nonce = String(ch.nonce ?? "");
  const epoch = ch.epoch;
  const expiresAt = ch.expiresAt;
  const signingPayload = String(ch.signingPayload ?? "");
  const expectedPayload = canonicalJson({
    challenge_id: challengeId,
    epoch,
    hushh_id: hushhId,
    nonce,
    pod_key_id: podKeyId,
    purpose: CHALLENGE_PURPOSE,
    subject_id: input.deviceId,
  });
  if (
    !challengeId ||
    !nonce ||
    ch.podKeyId !== podKeyId ||
    typeof epoch !== "number" ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1 ||
    typeof expiresAt !== "number" ||
    expiresAt <= now ||
    signingPayload !== expectedPayload
  ) {
    throw new RelayEnrollmentError("POD_CHALLENGE_MALFORMED", "Private agent returned an invalid challenge.");
  }

  const proof = signPodChallenge(input.privateKeyPkcs8B64, signingPayload);
  const admitRes = await fetchJson(deps, `${httpOrigin}/api/one/pod/session/admit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      binding,
      signature,
      challengeId,
      nonce,
      proof,
      epoch,
    }),
  });
  if (!admitRes.response.ok) {
    const { code, message } = extractErrorDetail(admitRes.body);
    if (code === "revoked" || code === "subject_revoked") {
      throw new DeviceRevokedError(message || "Device pairing was revoked.");
    }
    throw new RelayEnrollmentError(
      code || `POD_ADMIT_${admitRes.response.status}`,
      message || "Private agent refused the device session.",
      admitRes.response.status,
    );
  }

  const session = (admitRes.body ?? {}) as Record<string, unknown>;
  const scopes = Array.isArray(session.scopes)
    ? session.scopes.filter((s): s is string => typeof s === "string")
    : [];
  if (
    session.role !== "device" ||
    !scopes.includes(SCOPE_PUPPY_INFERENCE) ||
    typeof session.session !== "string" ||
    !session.session ||
    typeof session.sid !== "string" ||
    !session.sid ||
    typeof session.epoch !== "number" ||
    typeof session.expiresAt !== "number"
  ) {
    throw new RelayEnrollmentError(
      "POD_SESSION_INVALID",
      "Private agent returned an invalid device session.",
    );
  }

  return {
    sessionToken: session.session,
    sessionId: session.sid,
    epoch: session.epoch,
    expiresAtMs: session.expiresAt,
    bindingVersion: typeof session.version === "number" ? session.version : input.envelope.version,
  };
}

export async function renewDevicePodSession(
  deps: EnrollmentDeps,
  pairing: Pick<StoredRelayPairing, "podUrl" | "sessionToken">,
): Promise<AdmittedPodSession> {
  const httpOrigin = httpOriginFromUrl(pairing.podUrl);
  const { response, body } = await fetchJson(deps, `${httpOrigin}/api/one/pod/session/renew`, {
    method: "POST",
    headers: { Authorization: `Bearer ${pairing.sessionToken}` },
  });
  if (!response.ok) {
    const { code, message } = extractErrorDetail(body);
    if (code === "revoked" || code === "subject_revoked") {
      throw new DeviceRevokedError(message || "Device pairing was revoked.");
    }
    throw new RelayEnrollmentError(
      code || `POD_RENEW_${response.status}`,
      message || "Could not renew the private agent session.",
      response.status,
    );
  }
  const session = (body ?? {}) as Record<string, unknown>;
  const scopes = Array.isArray(session.scopes)
    ? session.scopes.filter((s): s is string => typeof s === "string")
    : [];
  if (
    session.role !== "device" ||
    !scopes.includes(SCOPE_PUPPY_INFERENCE) ||
    typeof session.session !== "string" ||
    !session.session ||
    typeof session.sid !== "string" ||
    !session.sid ||
    typeof session.epoch !== "number" ||
    typeof session.expiresAt !== "number"
  ) {
    throw new RelayEnrollmentError(
      "POD_SESSION_INVALID",
      "Private agent returned an invalid renewed session.",
    );
  }
  return {
    sessionToken: session.session,
    sessionId: session.sid,
    epoch: session.epoch,
    expiresAtMs: session.expiresAt,
    bindingVersion: typeof session.version === "number" ? session.version : 1,
  };
}

export async function fetchTrustedDeviceStatus(
  deps: EnrollmentDeps,
  input: {
    deviceId: string;
    idToken: string;
    afterActivationId?: string | null;
    signal?: AbortSignal;
  },
): Promise<TrustedDeviceStatusResult> {
  const base = `${cleanHubOrigin(deps.hubOrigin)}/api/account/trusted-devices/${encodeURIComponent(input.deviceId)}/status`;
  const url =
    input.afterActivationId !== undefined && input.afterActivationId !== null
      ? `${base}?afterActivationId=${encodeURIComponent(input.afterActivationId)}`
      : base;
  const { response, body } = await fetchJson(
    deps,
    url,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${input.idToken}` },
      signal: input.signal,
    },
    input.afterActivationId !== undefined ? STATUS_POLL_TIMEOUT_MS : deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (response.status === 404) {
    return {
      deviceId: input.deviceId,
      status: "revoked",
      puppyActivation: null,
      puppyModelSelection: null,
      serverTimeMs: null,
    };
  }
  if (!response.ok) {
    const { code, message } = extractErrorDetail(body);
    throw new RelayEnrollmentError(
      code || `DEVICE_STATUS_${response.status}`,
      message || "Could not check device status.",
      response.status,
    );
  }
  const record = (body ?? {}) as Record<string, unknown>;
  const rawHint = record.puppyActivation;
  const hint =
    rawHint &&
    typeof rawHint === "object" &&
    typeof (rawHint as Record<string, unknown>).id === "string"
      ? {
          id: String((rawHint as Record<string, unknown>).id),
          expiresAt: Number((rawHint as Record<string, unknown>).expiresAt ?? 0),
        }
      : null;
  const rawSelection = record.puppyModelSelection;
  return {
    deviceId: typeof record.device_id === "string" ? record.device_id : input.deviceId,
    status: typeof record.status === "string" ? record.status : "unknown",
    puppyActivation: hint,
    puppyModelSelection:
      rawSelection && typeof rawSelection === "object"
        ? (rawSelection as Record<string, unknown>)
        : null,
    serverTimeMs: typeof record.server_time_ms === "number" ? record.server_time_ms : null,
  };
}

export async function renewOrReAdmitSession(
  deps: EnrollmentDeps,
  pairing: StoredRelayPairing,
  getIdToken: () => Promise<string | null>,
): Promise<RelayPairInput> {
  let idToken: string | null;
  try {
    const renewed = await renewDevicePodSession(deps, pairing);
    return {
      podUrl: pairing.podUrl,
      podPublicKey: pairing.podPublicKey,
      podKeyId: pairing.podKeyId,
      hushhId: pairing.hushhId,
      deviceId: pairing.deviceId,
      sessionId: renewed.sessionId,
      sessionToken: renewed.sessionToken,
      epoch: renewed.epoch,
      sessionExpiresAtMs: renewed.expiresAtMs,
      bindingExpiresAtMs: pairing.bindingExpiresAtMs,
      bindingVersion: renewed.bindingVersion,
      devicePrivateKeyPkcs8B64: pairing.devicePrivateKeyPkcs8B64,
      devicePublicKeySpkiB64: pairing.devicePublicKeySpkiB64,
    };
  } catch (error) {
    if (error instanceof DeviceRevokedError) throw error;
    idToken = pairing.devicePrivateKeyPkcs8B64 ? await getIdToken() : null;
    if (!idToken || !pairing.devicePrivateKeyPkcs8B64) throw error;
  }

  // Fallback when the 12-hour pod session has already ended: re-exchange the
  // device's pod binding using the keyring-stored P-256 identity key.
  let envelope: PodBindingEnvelope;
  try {
    envelope = await fetchOrIssuePodBinding(deps, {
      deviceId: pairing.deviceId,
      idToken,
    });
  } catch (error) {
    if (error instanceof RelayEnrollmentError && error.code === "TRUSTED_DEVICE_NOT_ACTIVE") {
      throw new DeviceRevokedError(error.message);
    }
    throw error;
  }

  let admitted: AdmittedPodSession;
  try {
    admitted = await admitDevicePodSession(deps, {
      envelope,
      deviceId: pairing.deviceId,
      privateKeyPkcs8B64: pairing.devicePrivateKeyPkcs8B64,
    });
  } catch (error) {
    if (
      error instanceof RelayEnrollmentError &&
      (error.code === "stale_version" || error.code === "foreign_incarnation")
    ) {
      envelope = await fetchOrIssuePodBinding(deps, {
        deviceId: pairing.deviceId,
        idToken,
        refresh: true,
      });
      admitted = await admitDevicePodSession(deps, {
        envelope,
        deviceId: pairing.deviceId,
        privateKeyPkcs8B64: pairing.devicePrivateKeyPkcs8B64,
      });
    } else {
      throw error;
    }
  }

  const binding = envelope.binding;
  return {
    podUrl: validateRelayPodUrl(String(binding.url ?? pairing.podUrl)),
    podPublicKey: String(binding.pod_public_key ?? pairing.podPublicKey),
    podKeyId: String(binding.pod_key_id ?? pairing.podKeyId),
    hushhId: String(binding.hushh_id ?? pairing.hushhId),
    deviceId: pairing.deviceId,
    sessionId: admitted.sessionId,
    sessionToken: admitted.sessionToken,
    epoch: admitted.epoch,
    sessionExpiresAtMs: admitted.expiresAtMs,
    bindingExpiresAtMs:
      typeof binding.expires_at_ms === "number" ? binding.expires_at_ms : pairing.bindingExpiresAtMs,
    bindingVersion: admitted.bindingVersion,
    devicePrivateKeyPkcs8B64: pairing.devicePrivateKeyPkcs8B64,
    devicePublicKeySpkiB64: pairing.devicePublicKeySpkiB64,
  };
}

export async function enrollAndPairDevice(
  deps: EnrollmentDeps,
  input: {
    idToken: string;
    deviceId: string;
    vaultOwnerToken?: string;
    platform?: "macos" | "windows" | "linux";
    /** Its public half was registered when the person approved this computer. */
    keyPair: DeviceP256KeyPair;
  },
): Promise<RelayPairInput> {
  const platform = input.platform ?? "macos";
  const { keyPair } = input;
  if (input.vaultOwnerToken) {
    await enablePuppyAccess(deps, {
      deviceId: input.deviceId,
      vaultOwnerToken: input.vaultOwnerToken,
    });
  }
  const envelope = await fetchOrIssuePodBinding(deps, {
    deviceId: input.deviceId,
    idToken: input.idToken,
  });
  if (envelope.binding.subject_id !== input.deviceId ||
      envelope.binding.platform !== platform ||
      envelope.binding.subject_public_key !== keyPair.publicKeySpkiB64) {
    throw new RelayEnrollmentError("POD_BINDING_MISMATCH", "The binding belongs to a different computer.");
  }
  const admitted = await admitDevicePodSession(deps, {
    envelope,
    deviceId: input.deviceId,
    privateKeyPkcs8B64: keyPair.privateKeyPkcs8B64,
  });
  const binding = envelope.binding;
  return {
    podUrl: validateRelayPodUrl(String(binding.url ?? "")),
    podPublicKey: String(binding.pod_public_key ?? ""),
    podKeyId: String(binding.pod_key_id ?? ""),
    hushhId: String(binding.hushh_id ?? ""),
    deviceId: input.deviceId,
    sessionId: admitted.sessionId,
    sessionToken: admitted.sessionToken,
    epoch: admitted.epoch,
    sessionExpiresAtMs: admitted.expiresAtMs,
    bindingExpiresAtMs: typeof binding.expires_at_ms === "number" ? binding.expires_at_ms : undefined,
    bindingVersion: admitted.bindingVersion,
    devicePrivateKeyPkcs8B64: keyPair.privateKeyPkcs8B64,
    devicePublicKeySpkiB64: keyPair.publicKeySpkiB64,
  };
}

export async function deleteTrustedDevice(
  deps: EnrollmentDeps,
  input: { deviceId: string; idToken: string },
): Promise<void> {
  const url = `${cleanHubOrigin(deps.hubOrigin)}/api/account/trusted-devices/${encodeURIComponent(input.deviceId)}`;
  await fetchJson(deps, url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${input.idToken}` },
  }).catch(() => {});
}

/** Redeem the browser's approval in the main process. No account session enters the local page. */
export async function exchangePairApproval(
  deps: EnrollmentDeps,
  answer: { code: string; verifier: string; signal: AbortSignal },
  apiKey: string,
): Promise<{ deviceId: string; idToken: string; signIn: DeviceSignIn }> {
  const post = (url: string, data: object) => fetchJson(deps, url, {
    method: "POST", redirect: "error", credentials: "omit",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.any([answer.signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)]),
    body: JSON.stringify(data),
  });
  const grant = await post(`${cleanHubOrigin(deps.hubOrigin)}/api/account/trusted-device-authorizations/exchange`, {
    code: answer.code, code_verifier: answer.verifier,
  });
  const device = grant.body as { device_id?: string; firebase_custom_token?: string } | null;
  if (!grant.response.ok || !device?.device_id || !device.firebase_custom_token)
    throw new Error("Pairing expired. Start again from One.");
  const session = await post(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${encodeURIComponent(apiKey)}`,
    { token: device.firebase_custom_token, returnSecureToken: true },
  );
  const identity = session.body as { idToken?: string; refreshToken?: string } | null;
  if (!session.response.ok || !identity?.idToken || !identity.refreshToken)
    throw new Error("Could not verify this computer.");
  return {
    idToken: identity.idToken,
    deviceId: device.device_id,
    signIn: { refreshToken: identity.refreshToken, apiKey },
  };
}

/** One's server refuses this sign-in as soon as the computer is removed from Trusted devices. */
export async function refreshDeviceIdToken(
  deps: EnrollmentDeps,
  { refreshToken, apiKey }: DeviceSignIn,
): Promise<{ idToken: string; signIn: DeviceSignIn }> {
  const { response, body } = await fetchJson(
    deps,
    `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
    },
  );
  const fresh = body as { id_token?: string; refresh_token?: string } | null;
  if (!response.ok || !fresh?.id_token) throw new Error("Could not verify this computer.");
  return { idToken: fresh.id_token, signIn: { refreshToken: fresh.refresh_token || refreshToken, apiKey } };
}
