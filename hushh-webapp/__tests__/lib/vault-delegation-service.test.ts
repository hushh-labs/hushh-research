import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createVaultDelegationService, delegationNotice,
  type DelegationScope, type DelegationTransport,
} from "@/lib/vault-delegation/vault-delegation-service";

const root = "/api/one/vault-delegation";
const request_id = crypto.randomUUID();
const lease_id = crypto.randomUUID();
const operation_id = crypto.randomUUID();
const scope: DelegationScope = {
  owner_id: crypto.randomUUID(), requester_id: crypto.randomUUID(),
  credential_id: crypto.randomUUID(), connection_id: crypto.randomUUID(),
  purpose: "sign_in", origin: "https://airline.example", max_uses: 2,
};
const request = { request_id, scope };
const approve = { decision: "approve", scope } as const;
const decline = { decision: "decline", scope, reason: "wrong_scope" } as const;
const approved = { request_id, state: "approved", lease_id, expires_at: 2000000900 };
const declined = { request_id, state: "declined", lease_id: null, expires_at: null };
const revoked = { lease_id, state: "revoked" };
const usage = { scope, operation_id };
const used = { lease_id, operation_id, used_at: 2000000001, used_count: 1 };
const row = {
  event: "consumed", owner_id: scope.owner_id, at: used.used_at, revocation_epoch: 0,
  request_id, requester_id: scope.requester_id, credential_id: scope.credential_id,
  purpose: scope.purpose, expires_at: approved.expires_at, used_at: used.used_at, used_count: 1,
};
const emergency = {
  event: "emergency_revoked_all", owner_id: scope.owner_id, at: used.used_at + 1,
  revocation_epoch: 1, request_id: null, requester_id: null, credential_id: null,
  purpose: null, expires_at: null, used_at: null, used_count: 0,
};
const transport = vi.fn<DelegationTransport>();
const service = createVaultDelegationService(transport);
const unavailable = "Delegation action unavailable.";

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
  vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  transport.mockReset();
});

it("binds every method to its fixed same-origin route and exact wire payload", async () => {
  const history = { events: [row, emergency] };
  const bumped = { delegation_revocation_epoch: 1 };
  for (const result of [{ request_id }, approved, used, revoked, bumped, history]) {
    transport.mockResolvedValueOnce(result);
  }
  await expect(service.request(request)).resolves.toEqual({ request_id });
  await expect(service.decide(request_id, approve)).resolves.toEqual(approved);
  await expect(service.authorizeUse(lease_id, usage)).resolves.toEqual(used);
  await expect(service.revoke(lease_id)).resolves.toEqual(revoked);
  await expect(service.emergencyRevokeAll()).resolves.toEqual(bumped);
  await expect(service.history()).resolves.toEqual(history);
  const post = (path: string, body: object) => [root + path, { method: "POST", body }];
  expect(transport.mock.calls).toEqual([
    post("/requests", { ...request, duration_minutes: 15 }),
    post(`/requests/${request_id}/decision`, { ...approve, duration_minutes: 15 }),
    post(`/leases/${lease_id}/authorize-use`, usage),
    post(`/leases/${lease_id}/revoke`, {}),
    post("/emergency-revoke-all", {}),
    [root + "/history", { method: "GET" }],
  ]);
});

it("sends only an allowed decline reason, respects the duration bounds and accepts prior expiry", async () => {
  transport.mockResolvedValueOnce(declined).mockResolvedValueOnce(approved)
    .mockResolvedValueOnce({ request_id }).mockResolvedValueOnce({ lease_id, state: "expired" });
  await expect(service.decide(request_id, decline)).resolves.toEqual(declined);
  await service.decide(request_id, { ...approve, duration_minutes: 1440 });
  await service.request({ ...request, duration_minutes: 1 });
  await expect(service.revoke(lease_id)).resolves.toEqual({ lease_id, state: "expired" });
  expect(transport.mock.calls.map(([, init]) => "body" in init && init.body)).toEqual([
    decline, { ...approve, duration_minutes: 1440 }, { ...request, duration_minutes: 1 }, {},
  ]);
});

it("checks the dev switch on every operation, including delivery after a flag change", async () => {
  transport.mockResolvedValueOnce({ request_id });
  const pending = service.request(request);
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
  await expect(pending).rejects.toThrow(unavailable);
  transport.mockClear();
  for (const call of [
    () => service.request(request), () => service.decide(request_id, approve),
    () => service.authorizeUse(lease_id, usage), () => service.history(),
  ]) await expect(call()).rejects.toThrow(unavailable);
  expect(() => delegationNotice({ request_id })).toThrow();
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
  vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", undefined);
  await expect(service.history()).rejects.toThrow(unavailable);
  expect(transport).not.toHaveBeenCalled();
});

it("still stops access after the switch is off, with the same strict and opaque results", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", undefined);
  const bumped = { delegation_revocation_epoch: 2 };
  transport.mockResolvedValueOnce(revoked).mockResolvedValueOnce(bumped);
  await expect(service.revoke(lease_id)).resolves.toEqual(revoked);
  await expect(service.emergencyRevokeAll()).resolves.toEqual(bumped);
  transport.mockResolvedValueOnce({ ...revoked, password: "private-marker" })
    .mockRejectedValueOnce(new Error("private-marker"));
  await expect(service.revoke(lease_id)).rejects.toThrow(unavailable);
  await expect(service.emergencyRevokeAll()).rejects.toThrow(unavailable);
  await expect(service.revoke("../history")).rejects.toThrow(unavailable);
  expect(transport).toHaveBeenCalledTimes(4);
});

it("allows only an opaque request pointer into chat or push, without invoking getters", () => {
  expect(delegationNotice({ request_id })).toStrictEqual({ request_id });
  const read = vi.fn();
  for (const value of [
    { request_id, password: "private-marker" }, { request_id, secret: "private-marker" },
    { request_id: "private-marker" }, request,
    Object.defineProperty({ request_id }, "value", { get: read }),
    Object.defineProperty({ request_id }, "request_id", { get: read }),
    { request_id, [Symbol("hidden")]: "private-marker" },
  ]) {
    expect(() => delegationNotice(value)).toThrow(/^Delegation notice unavailable\.$/);
  }
  expect(read).not.toHaveBeenCalled();
});

it("rejects invalid scopes, paths, actor claims and incompatible decision fields before dispatch", async () => {
  const read = vi.fn();
  for (const invalid of [
    { owner_id: scope.requester_id }, { requester_id: "alex" }, { credential_id: "" },
    { connection_id: "00000000-0000-0000-0000-000000000000" }, { purpose: "other" },
    { max_uses: 101 }, { max_uses: 0 }, { max_uses: 1.5 }, { secret: "private-marker" },
    ...["http://airline.example", "https://*.example", "https://airline.example/",
      "https://actor@airline.example", "https://airline.example:443"].map((origin) => ({ origin })),
  ]) {
    const badScope = { ...scope, ...invalid } as DelegationScope;
    await expect(service.request({ request_id, scope: badScope })).rejects.toThrow(unavailable);
  }
  for (const duration_minutes of [0, -1, 1441, 1.5, Infinity, NaN]) {
    await expect(service.request({ ...request, duration_minutes })).rejects.toThrow(unavailable);
    await expect(service.decide(request_id, { ...approve, duration_minutes })).rejects.toThrow(unavailable);
  }
  const actor = { ...request, actor_id: scope.owner_id };
  const hidden = Object.defineProperty({ ...usage }, "password", { get: read });
  const invalidDecline = { ...decline, duration_minutes: 60 };
  const invalidApproval = { ...approve, reason: "not_now" };
  const invalidReason = { ...decline, reason: "private-marker" } as unknown as typeof decline;
  await expect(service.request(actor)).rejects.toThrow(unavailable);
  await expect(service.decide("../history", approve)).rejects.toThrow(unavailable);
  await expect(service.decide(request_id, invalidDecline)).rejects.toThrow(unavailable);
  await expect(service.decide(request_id, invalidApproval)).rejects.toThrow(unavailable);
  await expect(service.decide(request_id, invalidReason)).rejects.toThrow(unavailable);
  await expect(service.authorizeUse(lease_id, hidden)).rejects.toThrow(unavailable);
  await expect(service.authorizeUse(lease_id, { ...usage, operation_id: "" })).rejects.toThrow(unavailable);
  await expect(service.revoke(lease_id + "?x")).rejects.toThrow(unavailable);
  expect(read).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it("refuses mismatched acknowledgements, invalid state and untrusted response fields", async () => {
  const reject = async (result: unknown, run: () => Promise<unknown>) => {
    transport.mockResolvedValueOnce(result);
    await expect(run()).rejects.toThrow(/^Delegation action unavailable\.$/);
  };
  await reject({ request_id: lease_id }, () => service.request(request));
  await reject({ request_id, secret: "private-marker" }, () => service.request(request));
  await reject(declined, () => service.decide(request_id, approve));
  await reject({ ...declined, lease_id }, () => service.decide(request_id, decline));
  await reject({ ...approved, expires_at: null }, () => service.decide(request_id, approve));
  await reject({ ...revoked, lease_id: operation_id }, () => service.revoke(lease_id));
  await reject({ delegation_revocation_epoch: -1 }, () => service.emergencyRevokeAll());
  for (const bad of [{ operation_id: lease_id }, { lease_id: request_id }, { used_count: 3 }, { used_at: 0 }]) {
    await reject({ ...used, ...bad }, () => service.authorizeUse(lease_id, usage));
  }
  for (const bad of [
    { owner_id: scope.requester_id }, { event: "custom" }, { password: "private-marker" },
    { used_at: null }, { used_count: 0 }, { at: NaN }, { used_at: row.at + 1 }, { expires_at: null },
    { requester_id: scope.owner_id }, { request_id: null }, { credential_id: null }, { purpose: null },
    { event: "requested" }, { event: "declined" }, { event: "emergency_revoked_all" },
  ]) await reject({ events: [row, { ...row, ...bad }] }, service.history);
  const read = vi.fn();
  await reject({ events: Object.defineProperty([row], "0", { get: read }) }, service.history);
  await reject({ events: Object.assign([row], { secret: "private-marker" }) }, service.history);
  expect(read).not.toHaveBeenCalled();
  transport.mockRejectedValueOnce(new Error("private-marker"));
  await expect(service.history()).rejects.toThrow(/^Delegation action unavailable\.$/);
});
