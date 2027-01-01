import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import type { OneLocationGrant, OneLocationState } from "@/lib/one-location/types";
import { apiJson } from "@/lib/services/api-client";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";

vi.mock("@/lib/services/api-client", async original => ({
  ...await original<typeof import("@/lib/services/api-client")>(), apiJson: vi.fn(),
}));

const grant = (id = "grant", extra = {}): OneLocationGrant => ({
  id, ownerUserId: "actor", recipientUserId: "peer", recipientKeyId: "key", status: "active",
  durationHours: 1, consentScope: "location.live", capabilityScopes: [], ...extra,
});
const state = (ownerGrants: OneLocationGrant[], receivedGrants: OneLocationGrant[] = []) =>
  ({ ownerGrants, receivedGrants } as OneLocationState);
const stopped = (row: OneLocationGrant) => ({
  ...row, status: "revoked", revokedAt: "2026-12-14T12:00:00Z", updatedAt: "2026-12-14T12:00:00Z",
});
const selection = {
  vaultOwnerToken: "synthetic-token", recipientUserId: "peer", recipientKeyId: "key",
  durationHours: 1, clientOperationId: "synthetic-operation", confirmedAt: "2026-12-14T12:00:00Z",
  envelope: {} as Parameters<typeof OneLocationService.createGrantWithEnvelope>[0]["envelope"],
};

beforeEach(() => {
  vi.mocked(apiJson).mockReset();
  OneLocationStateResource.discardAll();
  publishValidatedAuthSessionOwner("actor");
});
afterEach(() => {
  OneLocationStateResource.discardAll();
  publishValidatedAuthSessionOwner(null);
});

describe("authoritative location mutation publication", () => {
  it.each(["owner", "recipient"])("settles a Stop in the %s's own cached collection", async role => {
    const current = role === "owner" ? grant() : grant("grant", { ownerUserId: "peer", recipientUserId: "actor" });
    OneLocationStateResource.write("actor", role === "owner" ? state([current]) : state([], [current]));
    vi.mocked(apiJson).mockResolvedValueOnce({ grant: stopped(current) });
    const consentEvents: unknown[] = [];
    const onConsent = (event: Event) => consentEvents.push((event as CustomEvent).detail);
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onConsent);
    await OneLocationService.revokeGrant({ vaultOwnerToken: "synthetic-token", grantId: current.id });
    window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onConsent);
    const saved = OneLocationStateResource.readPresentation("actor")!;
    expect((role === "owner" ? saved.ownerGrants : saved.receivedGrants)[0].status).toBe("revoked");
    expect(OneLocationStateResource.readPresentation("peer")).toBeNull();
    expect(consentEvents).toEqual([{ reconcile: true, source: "location_stop" }]);
  });

  it.each([
    ["account", "Stop"], ["vault", "Stop"], ["account", "an emergency stop"], ["vault", "an emergency stop"],
  ])("does not repopulate a retired %s session after %s", async (boundary, action) => {
    const current = grant();
    OneLocationStateResource.write("actor", state([current]));
    let finish!: (value: unknown) => void;
    vi.mocked(apiJson).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending: Promise<unknown> = action === "Stop"
      ? OneLocationService.revokeGrant({ vaultOwnerToken: "synthetic-token", grantId: current.id })
      : OneLocationService.stopEmergencySos("synthetic-token");
    if (boundary === "account") publishValidatedAuthSessionOwner("next-actor");
    else advanceVaultSessionEpoch();
    OneLocationStateResource.discard("actor");
    finish({ grant: stopped(current), revokedGrantIds: [current.id] });
    await pending;
    expect(OneLocationStateResource.readPresentation("actor")).toBeNull();
    expect(OneLocationStateResource.readPresentation("next-actor")).toBeNull();
  });

  it("settles only the shares an emergency stop confirmed", async () => {
    OneLocationStateResource.write("actor", state([grant("sos"), grant("other")]));
    vi.mocked(apiJson).mockResolvedValueOnce({ revokedGrantIds: ["sos"] });
    const consentEvents: unknown[] = [];
    const onConsent = (event: Event) => consentEvents.push((event as CustomEvent).detail);
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onConsent);
    await OneLocationService.stopEmergencySos("synthetic-token");
    window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onConsent);
    expect(OneLocationStateResource.readPresentation("actor")!.ownerGrants.map(row => [row.id, row.status]))
      .toEqual([["sos", "revoked"], ["other", "active"]]);
    expect(consentEvents).toEqual([{ reconcile: true, source: "location_stop" }]);
  });

  it("settles revoked SMS grants and public links immediately after Stop all (revokeAllOwnerGrants)", async () => {
    OneLocationStateResource.write("actor", {
      ...state([grant("sos-1", { shareKind: "sos" }), grant("sos-2", { shareKind: "sos" })]),
      publicInvites: [{ id: "pub-1", status: "active" }],
    } as OneLocationState);
    vi.mocked(apiJson).mockResolvedValueOnce({
      revokedCount: 2,
      revokedGrantIds: ["sos-1", "sos-2"],
      revokedLinkIds: ["pub-1"],
    });
    const consentEvents: unknown[] = [];
    const onConsent = (event: Event) => consentEvents.push((event as CustomEvent).detail);
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onConsent);
    await OneLocationService.revokeAllOwnerGrants({
      vaultOwnerToken: "synthetic-token",
      includeSos: true,
      includePublicLinks: true,
    });
    window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onConsent);
    const saved = OneLocationStateResource.readPresentation("actor")!;
    expect(saved.ownerGrants.map(row => [row.id, row.status])).toEqual([
      ["sos-1", "revoked"],
      ["sos-2", "revoked"],
    ]);
    expect(saved.publicInvites.map(row => [row.id, row.status])).toEqual([
      ["pub-1", "revoked"],
    ]);
    expect(consentEvents).toEqual([{ reconcile: true, source: "location_stop" }]);
  });

  it.each(["account", "vault"])("does not repopulate a retired %s session after Stop all", async boundary => {
    OneLocationStateResource.write("actor", state([grant("sos-1", { shareKind: "sos" })]));
    let finish!: (value: unknown) => void;
    vi.mocked(apiJson).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = OneLocationService.revokeAllOwnerGrants({
      vaultOwnerToken: "synthetic-token",
      includeSos: true,
    });
    if (boundary === "account") publishValidatedAuthSessionOwner("next-actor");
    else advanceVaultSessionEpoch();
    OneLocationStateResource.discard("actor");
    finish({ revokedCount: 1, revokedGrantIds: ["sos-1"], revokedLinkIds: [] });
    await pending;
    expect(OneLocationStateResource.readPresentation("actor")).toBeNull();
    expect(OneLocationStateResource.readPresentation("next-actor")).toBeNull();
  });

  it.each(["account", "vault"])("does not repopulate a retired %s session after creating a share", async boundary => {
    OneLocationStateResource.write("actor", state([]));
    let finish!: (value: unknown) => void;
    vi.mocked(apiJson).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = OneLocationService.createGrantWithEnvelope(selection);
    if (boundary === "account") publishValidatedAuthSessionOwner("next-actor");
    else advanceVaultSessionEpoch();
    OneLocationStateResource.discard("actor");
    finish({ grant: grant(), replacedGrants: [] });
    await pending;
    expect(OneLocationStateResource.readPresentation("actor")).toBeNull();
  });

  it("reconciles a missing predecessor and refuses a delayed older create response", async () => {
    OneLocationStateResource.write("actor", state([grant("previous")]));
    let finishA!: (value: unknown) => void;
    vi.mocked(apiJson)
      .mockImplementationOnce(() => new Promise(resolve => { finishA = resolve; }))
      .mockResolvedValueOnce({ grant: grant("B"), replacedGrants: [{
        id: "A", status: "revoked", revokedAt: "2026-12-14T12:00:00Z", updatedAt: "2026-12-14T12:00:00Z",
      }] });
    const first = OneLocationService.createGrantWithEnvelope(selection);
    await OneLocationService.createGrantWithEnvelope({ ...selection, clientOperationId: "operation-B" });
    finishA({ grant: grant("A"), replacedGrants: [{
      id: "previous", status: "revoked", revokedAt: "2026-12-14T11:59:00Z", updatedAt: "2026-12-14T11:59:00Z",
    }] });
    await first;
    expect(OneLocationStateResource.peek("actor")).toBeNull();
    expect(OneLocationStateResource.readPresentation("actor")?.ownerGrants.map(row => row.id)).toEqual(["previous"]);
    // A normal canonical state load settles the gap; neither response invents an Active card.
    const latest = state([stopped(grant("previous")), stopped(grant("A")), grant("B")]);
    await OneLocationStateResource.load("actor", async () => latest);
    expect(OneLocationStateResource.peek("actor")?.data.ownerGrants.filter(row => row.status === "active").map(row => row.id)).toEqual(["B"]);
  });
});
