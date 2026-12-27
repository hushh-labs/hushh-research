import { DEFAULT_MINUTES, delegationEnabled, isDurationMinutes, type HistoryEntry } from "./contracts";

const ROOT = "/api/one/vault-delegation";

/** The host supplies authenticated same-origin transport. Reject non-success responses.
 * Scope IDs describe the grant only. The server derives the actor from the session. */
export type DelegationTransport = (
  path: `${typeof ROOT}/${string}`,
  init: { method: "POST"; body: object } | { method: "GET" },
) => Promise<unknown>;

export type DelegationScope = Readonly<{
  owner_id: string;
  requester_id: string;
  credential_id: string;
  connection_id: string;
  purpose: "sign_in" | "fill_form";
  origin: string;
  max_uses: number;
}>;
type Notice = { request_id: string };
type RequestBody = Notice & { scope: DelegationScope; duration_minutes?: number };
type Decision = { scope: DelegationScope } & (
  | { decision: "approve"; duration_minutes?: number }
  | { decision: "decline"; reason?: "not_now" | "wrong_scope" | "unknown_request" }
);
type Usage = { scope: DelegationScope; operation_id: string };

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid delegation data.");
}

// Accept only own, enumerable JSON fields. Never read getters or forward caller objects.
function fields(value: unknown, required: string[], optional: string[] = []) {
  check(value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
  const result: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    check(typeof key === "string" && (required.includes(key) || optional.includes(key)));
    const property = Object.getOwnPropertyDescriptor(value, key);
    check(property?.enumerable && "value" in property && property.value !== undefined);
    result[key] = property.value;
  }
  check(required.every((key) => Object.hasOwn(result, key)));
  return result;
}

function id(value: unknown): string {
  check(typeof value === "string" && value !== "00000000-0000-0000-0000-000000000000"
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value));
  return value;
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}

const time = (value: unknown) => integer(value, 1, 253402300799);
function minutes(value: unknown = DEFAULT_MINUTES) {
  check(isDurationMinutes(value));
  return value;
}

function purpose(value: unknown): DelegationScope["purpose"] {
  check(value === "sign_in" || value === "fill_form");
  return value;
}

function scope(value: unknown): DelegationScope {
  const data = fields(value, ["owner_id", "requester_id", "credential_id", "connection_id", "purpose", "origin", "max_uses"]);
  const { origin } = data;
  check(data.owner_id !== data.requester_id);
  check(typeof origin === "string" && origin.length <= 261 &&
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(origin));
  return {
    owner_id: id(data.owner_id), requester_id: id(data.requester_id),
    credential_id: id(data.credential_id), connection_id: id(data.connection_id),
    purpose: purpose(data.purpose), origin, max_uses: integer(data.max_uses, 1, 100),
  };
}

/** The only delegation payload for either chat or background push. */
export function delegationNotice(value: Notice): Notice {
  try {
    check(delegationEnabled());
    return { request_id: id(fields(value, ["request_id"]).request_id) };
  } catch {
    throw new Error("Delegation notice unavailable.");
  }
}

const events: readonly HistoryEntry["event"][] = [
  "requested", "approved", "declined", "revoked", "expired", "consumed", "refused", "emergency_revoked_all",
];

function auditRow(value: unknown) {
  const row = fields(value, ["event", "owner_id", "at", "revocation_epoch", "request_id",
    "requester_id", "credential_id", "purpose", "expires_at", "used_at", "used_count"]);
  const event = events.find((name) => name === row.event);
  check(event);
  const used_count = integer(row.used_count, 0, 100);
  check((used_count === 0) === (row.used_at === null));
  if (event === "consumed") check(used_count > 0 && row.used_at === row.at);
  if (event === "emergency_revoked_all") {
    check(used_count === 0 && [row.request_id, row.requester_id, row.credential_id, row.purpose,
      row.expires_at, row.used_at].every((field) => field === null));
  } else {
    check(row.request_id !== null && row.requester_id !== null && row.credential_id !== null
      && row.purpose !== null && row.requester_id !== row.owner_id);
    if (event === "requested" || event === "declined") check(used_count === 0 && row.expires_at === null);
    if (event !== "requested" && event !== "declined" && event !== "refused") check(row.expires_at !== null);
  }
  return {
    event, owner_id: id(row.owner_id), at: time(row.at), revocation_epoch: integer(row.revocation_epoch),
    request_id: row.request_id === null ? null : id(row.request_id),
    requester_id: row.requester_id === null ? null : id(row.requester_id),
    credential_id: row.credential_id === null ? null : id(row.credential_id),
    purpose: row.purpose === null ? null : purpose(row.purpose),
    expires_at: row.expires_at === null ? null : time(row.expires_at),
    used_at: row.used_at === null ? null : time(row.used_at),
    used_count,
  };
}

async function guarded<T>(operation: () => Promise<T>) {
  return opaque(async () => {
    check(delegationEnabled());
    const result = await operation();
    check(delegationEnabled());
    return result;
  });
}

/** Stopping access works even after the feature is switched off, so it skips that check. */
async function opaque<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    // Network and parser errors can carry the original request or response.
    throw new Error("Delegation action unavailable.");
  }
}

export function createVaultDelegationService(transport: DelegationTransport) {
  const post = (path: `/${string}`, body: object) => transport(`${ROOT}${path}`, { method: "POST", body });
  return {
    request: (input: RequestBody) => guarded(async () => {
      const data = fields(input, ["request_id", "scope"], ["duration_minutes"]);
      const request_id = id(data.request_id);
      const result = fields(await post("/requests", {
        request_id, scope: scope(data.scope), duration_minutes: minutes(data.duration_minutes),
      }), ["request_id"]);
      check(result.request_id === request_id);
      return { request_id };
    }),

    decide: (requestId: string, input: Decision) => guarded(async () => {
      const request_id = id(requestId);
      const data = fields(input, ["decision", "scope"], ["duration_minutes", "reason"]);
      const { decision, reason } = data;
      const reviewed = scope(data.scope);
      check(decision === "approve" || decision === "decline");
      if (decision === "approve") check(reason === undefined);
      else {
        check(data.duration_minutes === undefined);
        check(reason === undefined || reason === "not_now" || reason === "wrong_scope" || reason === "unknown_request");
      }
      const body = decision === "approve"
        ? { decision, scope: reviewed, duration_minutes: minutes(data.duration_minutes) }
        : { decision, scope: reviewed, ...(reason === undefined ? {} : { reason }) };
      const result = fields(await post(`/requests/${request_id}/decision`, body),
        ["request_id", "state", "lease_id", "expires_at"]);
      check(result.request_id === request_id);
      if (decision === "approve") {
        check(result.state === "approved");
        return { request_id, state: "approved", lease_id: id(result.lease_id), expires_at: time(result.expires_at) } as const;
      }
      check(result.state === "declined" && result.lease_id === null && result.expires_at === null);
      return { request_id, state: "declined", lease_id: null, expires_at: null } as const;
    }),

    revoke: (leaseId: string) => opaque(async () => {
      const lease_id = id(leaseId);
      const result = fields(await post(`/leases/${lease_id}/revoke`, {}), ["lease_id", "state"]);
      const { state } = result;
      check(result.lease_id === lease_id && (state === "revoked" || state === "expired"));
      return { lease_id, state } as const;
    }),

    emergencyRevokeAll: () => opaque(async () => {
      const result = fields(await post("/emergency-revoke-all", {}), ["delegation_revocation_epoch"]);
      return { delegation_revocation_epoch: integer(result.delegation_revocation_epoch, 1) };
    }),

    authorizeUse: (leaseId: string, input: Usage) => guarded(async () => {
      const lease_id = id(leaseId);
      const data = fields(input, ["scope", "operation_id"]);
      const operation_id = id(data.operation_id);
      const reviewed = scope(data.scope);
      const result = fields(await post(`/leases/${lease_id}/authorize-use`, { scope: reviewed, operation_id }),
        ["lease_id", "operation_id", "used_at", "used_count"]);
      check(result.lease_id === lease_id && result.operation_id === operation_id);
      return { lease_id, operation_id, used_at: time(result.used_at), used_count: integer(result.used_count, 1, reviewed.max_uses) };
    }),

    history: () => guarded(async () => {
      const result = fields(await transport(`${ROOT}/history`, { method: "GET" }), ["events"]);
      const { events } = result;
      check(Array.isArray(events) && Object.getPrototypeOf(events) === Array.prototype);
      check(Reflect.ownKeys(events).length === events.length + 1);
      const rows: ReturnType<typeof auditRow>[] = [];
      for (let i = 0; i < events.length; i++) {
        const item = Object.getOwnPropertyDescriptor(events, i);
        check(item?.enumerable && "value" in item);
        const row = auditRow(item.value);
        check(i === 0 || row.owner_id === rows[0]?.owner_id);
        rows.push(row);
      }
      return { events: rows };
    }),
  };
}
