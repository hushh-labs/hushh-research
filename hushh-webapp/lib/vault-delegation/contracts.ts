/**
 * Owner-only presentation metadata. Hydrate labels from an unlocked, trusted
 * directory, never from a chat, push envelope, credential value or agent output.
 * These guards validate shape. Only the server can verify a connection or grant.
 */
export const DEFAULT_MINUTES = 15;
export const MAX_MINUTES = 24 * 60;

export function delegationEnabled(): boolean {
  return process.env.NEXT_PUBLIC_APP_ENV === "dev"
    && process.env.NEXT_PUBLIC_VAULT_DELEGATION_ENABLED === "true";
}

export type DelegationRequest = Readonly<{
  requestId: string;
  ownerId: string;
  requesterId: string;
  verifiedHandle: string;
  credentialId: string;
  credentialName: string;
  connectionId: string;
  purpose: "sign_in" | "fill_form";
  origin: string;
  maxUses: number;
}>;

export type ActiveLease = DelegationRequest & Readonly<{
  leaseId: string;
  expiresAt: number;
  usedCount: number;
}>;

const events = ["requested", "approved", "declined", "expired", "revoked", "consumed", "refused", "emergency_revoked_all"] as const;
export type HistoryEntry = Readonly<{
  id: string;
  ownerId: string;
  event: typeof events[number];
  at: number;
  usedCount: number;
  request?: DelegationRequest;
}>;

function bounded(value: unknown, max: number, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function isDurationMinutes(value: unknown): value is number {
  return bounded(value, MAX_MINUTES, 1);
}

const requestKeys = ["requestId", "ownerId", "requesterId", "verifiedHandle", "credentialId",
  "credentialName", "connectionId", "purpose", "origin", "maxUses"];
const leaseKeys = [...requestKeys, "leaseId", "expiresAt", "usedCount"];
const historyKeys = ["id", "ownerId", "event", "at", "usedCount"];

// Refuse extra properties (including hidden fields) before rendering or forwarding a decision.
function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length
    && keys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable && "value" in descriptor;
    });
}

function id(value: unknown): value is string {
  return typeof value === "string" && value !== "00000000-0000-0000-0000-000000000000"
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

function exactOrigin(value: unknown): boolean {
  if (typeof value !== "string" || !value.startsWith("https://") || value.length > 261) return false;
  const labels = value.slice(8).split(".");
  return labels.length >= 2 && /^[a-z]{2,63}$/.test(labels.at(-1)!)
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function requestFields(value: Record<string, unknown>): boolean {
  return [value.requestId, value.ownerId, value.requesterId, value.credentialId, value.connectionId].every(id)
    && value.ownerId !== value.requesterId
    && typeof value.verifiedHandle === "string" && /^@[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/.test(value.verifiedHandle)
    && typeof value.credentialName === "string" && value.credentialName.trim() === value.credentialName
    && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .&'’()_-]{0,79}$/u.test(value.credentialName)
    && (value.purpose === "sign_in" || value.purpose === "fill_form")
    && exactOrigin(value.origin) && bounded(value.maxUses, 100, 1);
}

export function isDelegationRequest(value: unknown): value is DelegationRequest {
  return closed(value, requestKeys) && requestFields(value);
}

function unixSeconds(value: unknown): boolean {
  return bounded(value, 253402300799, 1);
}

export function isActiveLease(value: unknown): value is ActiveLease {
  return closed(value, leaseKeys) && requestFields(value) && id(value.leaseId) && unixSeconds(value.expiresAt)
    && typeof value.maxUses === "number" && bounded(value.usedCount, value.maxUses);
}

export function isHistoryEntry(value: unknown): value is HistoryEntry {
  if (!closed(value, historyKeys) && !closed(value, [...historyKeys, "request"])) return false;
  if (!id(value.id) || !id(value.ownerId) || !unixSeconds(value.at) || !events.some(event => event === value.event)) return false;
  if (value.event === "emergency_revoked_all") return !("request" in value) && value.usedCount === 0;
  return isDelegationRequest(value.request) && value.request.ownerId === value.ownerId
    && bounded(value.usedCount, value.request.maxUses, value.event === "consumed" ? 1 : 0);
}
