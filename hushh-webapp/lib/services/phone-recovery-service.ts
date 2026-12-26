import type { User } from "firebase/auth";
import { apiJson } from "./api-client";
import { combineAbortSignals, createTimeoutSignal } from "@/lib/utils/abort-signal";
import { withDeadline } from "@/lib/utils/with-deadline";
import { phoneRecoveryId } from "@/lib/auth/phone-recovery-route";

export type PhoneRecoveryAction = "recover" | "delete" | "revoke";
export type PhoneRecoveryContinuation =
  | { continuation_id: string; state: "awaiting_previous_sign_in" | "expired" | "stale" }
  | { continuation_id: string; state: "ready"; action: PhoneRecoveryAction; expires_at: string; phone_hint: string };
export type DeviceRevocationPreparation = {
  operation_id: string; expires_at: string; phone_hint: string;
  transport: "sms" | "configured_test"; test_verification_id?: string; proof_wait_ms: number;
};
export type DeviceRevocationProof = { operation_id: string; confirmed: true } &
  ({ phone_id_token: string; test_code?: never } | { test_code: string; phone_id_token?: never });
export type DeviceRevocationStatus = {
  operation_id: string; state: "prepared" | "pending" | "completed" | "action_required" | "expired" | "stale" | "not_started";
  success?: boolean; device_id?: string; podBindingVersion?: number;
};
export type LinkedDeletionPreparation = {
  operation_id: string; state: "prepared"; expires_at: string; phone_hint: string; transport: "sms" | "configured_test";
};
export type LinkedDeletionReceipt = {
  operation_id: string; code?: string;
  state: "prepared" | "expired" | "cancelled" | "pending" | "admitted" | "refused" | "action_required";
};
export type LinkedDeletionProof = { test_code: string; phone_id_token?: never } | { phone_id_token: string; test_code?: never };
const LINKED_STATES = ["prepared", "expired", "cancelled", "pending", "admitted", "refused", "action_required"];
function linkedReceipt(value: LinkedDeletionReceipt, operation: string): LinkedDeletionReceipt {
  if (value?.operation_id !== operation || !LINKED_STATES.includes(value.state) ||
    (value.code !== undefined && !/^[A-Z][A-Z_]{2,63}$/.test(value.code))) throw new Error("Account deletion status is unavailable.");
  return value;
}

async function request<T>(user: User, current: () => boolean, path: string, body?: unknown, signal?: AbortSignal,
  authRefreshRetry?: "never"): Promise<T> {
  if (!current()) throw new Error("Your account changed. Sign in again.");
  const token = await withDeadline(user.getIdToken(), Date.now() + 8_000);
  if (!current()) throw new Error("Your account changed. Sign in again.");
  const timeout = createTimeoutSignal(30_000);
  const combined = combineAbortSignals([signal, timeout.signal]);
  try {
    return await apiJson<T>(path, { method: body === undefined ? "GET" : "POST", cache: "no-store", authRefreshRetry,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: combined.signal, isEffectCurrent: current });
  } finally {
    combined.cleanup();
    timeout.cleanup();
  }
}

const ROOT = "/api/account/phone/recovery/continuations";
const LINKED = "/api/account/phone/linked-account/deletions";
export const PhoneRecoveryService = {
  /** Opaque until proof: the response never reveals whether the number has an account. */
  async prepareLinkedDeletion(user: User, phone: string, current: () => boolean) {
    const value = await request<LinkedDeletionPreparation>(user, current, LINKED, { phone_number: phone });
    if (!phoneRecoveryId(value?.operation_id) || value.state !== "prepared" || typeof value.phone_hint !== "string" ||
      !["sms", "configured_test"].includes(value.transport) || !Number.isFinite(Date.parse(value.expires_at))) {
      throw new Error("Account deletion is unavailable. Try again.");
    }
    return value;
  },
  async confirmLinkedDeletion(user: User, operation: string, phone: string, proof: LinkedDeletionProof, current: () => boolean) {
    // The server counts every wrong code; a 401 token-refresh replay would spend a second attempt.
    return linkedReceipt(await request<LinkedDeletionReceipt>(user, current, `${LINKED}/confirm`,
      { operation_id: operation, phone_number: phone, confirmed: true, ...proof }, undefined, "never"), operation);
  },
  async linkedDeletionStatus(user: User, operation: string, current: () => boolean) {
    return linkedReceipt(await request<LinkedDeletionReceipt>(user, current, `${LINKED}/${encodeURIComponent(operation)}`), operation);
  },
  cancelLinkedDeletion(user: User, operation: string, current: () => boolean) {
    return request<LinkedDeletionReceipt>(user, current, `${LINKED}/${encodeURIComponent(operation)}/cancel`, {});
  },
  async create(user: User, action: PhoneRecoveryAction, phone: string, current: () => boolean) {
    const result = await request<{ continuation_id: string; state: string; expires_at: string }>(user, current, ROOT, { action, phone_number: phone });
    if (!phoneRecoveryId(result?.continuation_id) || result.state !== "awaiting_previous_sign_in") throw new Error("Account recovery is unavailable. Try again.");
    return result;
  },
  async read(user: User, id: string, current: () => boolean, signal?: AbortSignal): Promise<PhoneRecoveryContinuation> {
    if (!phoneRecoveryId(id)) throw new Error("This recovery link is unavailable.");
    const result = await request<PhoneRecoveryContinuation>(user, current, `${ROOT}/${id}`, undefined, signal);
    if (result?.continuation_id !== id || !["awaiting_previous_sign_in", "ready", "expired", "stale"].includes(result.state)) throw new Error("Account recovery is unavailable. Try again.");
    if (result.state === "ready" && (!["recover", "delete", "revoke"].includes(result.action) || !Number.isFinite(Date.parse(result.expires_at)) || typeof result.phone_hint !== "string")) throw new Error("Account recovery is unavailable. Try again.");
    return result.state === "ready" ? result : { continuation_id: id, state: result.state };
  },
  async prepareRevocation(user: User, device: string, current: () => boolean, continuationId?: string) {
    const value = await request<DeviceRevocationPreparation>(user, current, `/api/account/trusted-devices/${encodeURIComponent(device)}/revoke/prepare`, continuationId ? { continuation_id: continuationId } : {});
    if (!phoneRecoveryId(value?.operation_id) || typeof value.phone_hint !== "string" ||
      !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at) <= Date.now() ||
      !["sms", "configured_test"].includes(value.transport) ||
      (!Number.isInteger(value.proof_wait_ms) || value.proof_wait_ms < 0 || value.proof_wait_ms > 1000)) throw new Error("Device verification is unavailable.");
    return value;
  },
  cancelRevocation(user: User, operation: string, current: () => boolean) {
    return request<DeviceRevocationStatus>(user, current, `/api/account/trusted-devices/revocations/${encodeURIComponent(operation)}/cancel`, {});
  },
  async revocationStatus(user: User, operation: string, current: () => boolean) {
    const value = await request<DeviceRevocationStatus>(user, current, `/api/account/trusted-devices/revocations/${encodeURIComponent(operation)}`);
    if (value?.operation_id !== operation || !["prepared", "pending", "completed", "action_required", "expired", "stale", "not_started"].includes(value.state)) throw new Error("Device status is unavailable.");
    if (value.state === "completed" && (value.success !== true || typeof value.device_id !== "string" ||
      !Number.isInteger(value.podBindingVersion) || value.podBindingVersion! < 0)) throw new Error("Device status is unavailable.");
    return value;
  },
};
