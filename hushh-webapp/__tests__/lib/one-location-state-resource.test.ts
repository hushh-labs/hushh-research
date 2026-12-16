import { afterEach, describe, expect, it, vi } from "vitest";

import type { OneLocationGrant, OneLocationState } from "@/lib/one-location/types";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { CacheService } from "@/lib/services/cache-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

describe("OneLocationStateResource", () => {
  it("publishes a replacement and its ended grant together while preserving unrelated lanes", async () => {
    const userId = "location-resource-owner";
    const grant = (id: string, extra = {}): OneLocationGrant => ({
      id, ownerUserId: userId, recipientUserId: "friend", recipientKeyId: "key",
      status: "active", durationHours: 1, consentScope: "location.live", capabilityScopes: [], ...extra,
    });
    const initial = { ownerGrants: [grant("old", { recipientDisplayName: "Friend" }),
      grant("sos", { shareKind: "sos" }), grant("scheduled"), grant("pin", { shareKind: "pin" })],
      receivedGrants: [] } as unknown as OneLocationState;
    OneLocationStateResource.write(userId, initial);
    const originalRevision = OneLocationStateResource.currentRevision(userId);
    let finish!: (value: OneLocationState) => void;
    const stale = OneLocationStateResource.load(userId, () => new Promise(resolve => { finish = resolve; }));
    const published: OneLocationState[] = [];
    const unsubscribe = CacheService.getInstance().subscribe(event => {
      if (event.type === "set" && event.key === OneLocationStateResource.key(userId)) {
        published.push(OneLocationStateResource.peek(userId)!.data);
      }
    });
    expect(OneLocationStateResource.applyCreatedOwnerGrant(userId, grant("new"), [{
      id: "old", status: "revoked", revokedAt: "2026-12-14T12:00:00Z", updatedAt: "2026-12-14T12:00:00Z",
    }])).toBe(true);
    unsubscribe();
    expect(published).toHaveLength(1);
    expect(published[0].ownerGrants.find(row => row.id === "old")).toMatchObject({ status: "revoked", recipientDisplayName: "Friend" });
    expect(published[0].ownerGrants.filter(row => row.status === "active").map(row => row.id)).toEqual(["new", "sos", "scheduled", "pin"]);
    finish(initial);
    await stale;
    expect(OneLocationStateResource.peek(userId)?.data).toBe(published[0]);
    // A delayed creation response must not revive the grant B already replaced.
    expect(OneLocationStateResource.applyCreatedOwnerGrant(userId, grant("old"), [])).toBe(true);
    expect(OneLocationStateResource.peek(userId)?.data.ownerGrants.find(row => row.id === "old")?.status).toBe("revoked");
    // Even an unloaded ID must reconcile after another mutation, rather than
    // inserting an older response whose replacement receipt was not in view.
    expect(OneLocationStateResource.applyCreatedOwnerGrant(userId, grant("late-unknown"), [], undefined, originalRevision)).toBe(false);
    expect(OneLocationStateResource.applyCreatedOwnerGrant("other-owner", grant("new"), [])).toBe(false);
  });
  it.each(["vault", "account"])("rejects a late read across a %s boundary and starts a fresh read", async (boundary) => {
    const userId = "location-resource-owner";
    publishValidatedAuthSessionOwner(userId);
    let resolve!: (state: OneLocationState) => void;
    const stale = OneLocationStateResource.load(userId, () => new Promise<OneLocationState>(done => { resolve = done; }));
    if (boundary === "vault") advanceVaultSessionEpoch();
    else publishValidatedAuthSessionOwner("another-owner");
    const fresh = { recipients: [] } as unknown as OneLocationState;
    const successor = OneLocationStateResource.load(userId, async () => fresh);
    expect(successor).not.toBe(stale);
    await successor;
    resolve({ recipients: [{ userId: "stale" }] } as unknown as OneLocationState);
    await stale;
    expect(OneLocationStateResource.peek(userId)?.data).toBe(fresh);
  });
  afterEach(() => {
    OneLocationStateResource.discardAll();
    CacheService.getInstance().clear();
  });

  it("single-flights concurrent loads and publishes one memory snapshot", async () => {
    const userId = "location-resource-owner";
    let resolve!: (state: OneLocationState) => void;
    const loader = vi.fn(
      () =>
        new Promise<OneLocationState>((done) => {
          resolve = done;
        }),
    );
    const state = { recipients: [] } as unknown as OneLocationState;

    const first = OneLocationStateResource.load(userId, loader);
    const second = OneLocationStateResource.load(userId, loader);
    expect(first).toBe(second);
    expect(loader).toHaveBeenCalledTimes(1);

    resolve(state);
    await expect(first).resolves.toBe(state);
    expect(OneLocationStateResource.peek(userId)?.data).toBe(state);
  });

  it("does not publish a load invalidated before settlement", async () => {
    const userId = "location-resource-owner";
    let resolve!: (state: OneLocationState) => void;
    const request = OneLocationStateResource.load(
      userId,
      () =>
        new Promise<OneLocationState>((done) => {
          resolve = done;
        }),
    );
    OneLocationStateResource.invalidate(userId);
    resolve({ recipients: [] } as unknown as OneLocationState);
    await request;
    expect(OneLocationStateResource.peek(userId)).toBeNull();
  });

  it("keeps a user-scoped memory snapshot available for same-session route re-entry", () => {
    const userId = "location-resource-owner";
    const snapshot = { recipients: [] } as OneLocationState;

    OneLocationStateResource.write(userId, snapshot);

    expect(OneLocationStateResource.peek(userId)?.data).toBe(snapshot);
    expect(OneLocationStateResource.peek("another-owner")).toBeNull();
  });

  it("keeps the last presentation visible while invalidated state revalidates", () => {
    const userId = "location-resource-owner";
    const snapshot = { recipients: [] } as OneLocationState;

    OneLocationStateResource.write(userId, snapshot);
    OneLocationStateResource.invalidate(userId);

    expect(OneLocationStateResource.peek(userId)).toBeNull();
    expect(OneLocationStateResource.readPresentation(userId)).toBe(snapshot);
  });

  it("immediately publishes the confirmed ask and fences an older state read", async () => {
    const userId = "asker";
    const expired = { id: "old", ownerUserId: "peer", requesterUserId: userId, status: "expired" };
    const initial = { requests: [expired] } as unknown as OneLocationState;
    OneLocationStateResource.write(userId, initial);
    let finish!: (state: OneLocationState) => void;
    const oldRead = OneLocationStateResource.load(userId, () => new Promise(done => { finish = done; }));
    const revision = OneLocationStateResource.currentRevision(userId);
    const created = { id: "new", ownerUserId: "peer", requesterUserId: userId,
      status: "pending", requestedAt: "2026-12-15T10:00:00Z",
      expiresAt: "2026-12-16T10:00:00Z" } as OneLocationState["requests"][number];
    expect(OneLocationStateResource.mergeCreatedRequest(userId, created, revision, "peer")).toBe(true);
    expect(OneLocationStateResource.readPresentation(userId)?.requests).toEqual([created, expired]);
    finish(initial);
    await oldRead;
    expect(OneLocationStateResource.readPresentation(userId)?.requests).toEqual([created, expired]);
  });

  it("does not publish a wrong-owner or stale creation receipt or revive a resolved request", () => {
    const userId = "asker";
    const resolved = { id: "same", ownerUserId: "peer", requesterUserId: userId,
      status: "cancelled", requestRevision: 2 };
    OneLocationStateResource.write(userId, { requests: [resolved] } as unknown as OneLocationState);
    const revision = OneLocationStateResource.currentRevision(userId);
    const pending = { ...resolved, status: "pending", requestRevision: 1 } as OneLocationState["requests"][number];
    expect(OneLocationStateResource.mergeCreatedRequest(userId, pending, revision, "peer")).toBe(false);
    expect(OneLocationStateResource.mergeCreatedRequest(userId, { ...pending, id: "other", requesterUserId: "stranger" }, revision, "peer")).toBe(false);
    expect(OneLocationStateResource.mergeCreatedRequest(userId, { ...pending, id: "other", ownerUserId: "wrong-peer" }, revision, "peer")).toBe(false);
    OneLocationStateResource.invalidate(userId);
    expect(OneLocationStateResource.mergeCreatedRequest(userId, { ...pending, id: "other" }, revision, "peer")).toBe(false);
    expect(OneLocationStateResource.readPresentation(userId)?.requests).toEqual([resolved]);
  });

  it.each(["cancelled", "expired"])("accepts a newer authoritative %s outcome", async (status) => {
    const userId = "asker";
    OneLocationStateResource.write(userId, { requests: [] } as unknown as OneLocationState);
    const receipt = { id: "request", ownerUserId: "peer", requesterUserId: userId,
      status: "pending" } as OneLocationState["requests"][number];
    expect(OneLocationStateResource.mergeCreatedRequest(
      userId, receipt, OneLocationStateResource.currentRevision(userId), "peer",
    )).toBe(true);
    const actual = { requests: [{ ...receipt, status }] } as OneLocationState;
    await OneLocationStateResource.load(userId, async () => actual);
    expect(OneLocationStateResource.readPresentation(userId)?.requests[0].status).toBe(status);
  });

  it("discards presentation state at an auth or vault privacy boundary", () => {
    const userId = "location-resource-owner";
    OneLocationStateResource.write(userId, {
      recipients: [],
    } as OneLocationState);

    OneLocationStateResource.discard(userId);

    expect(OneLocationStateResource.readPresentation(userId)).toBeNull();
  });

  it("publishes SMS membership immediately and rejects an older in-flight snapshot", async () => {
    const userId = "location-resource-owner";
    const initial = {
      recipients: [],
      smsContactUserIds: ["selected"],
    } as unknown as OneLocationState;
    OneLocationStateResource.write(userId, initial);

    let resolve!: (state: OneLocationState) => void;
    const staleLoad = OneLocationStateResource.load(
      userId,
      () =>
        new Promise<OneLocationState>((done) => {
          resolve = done;
        }),
    );

    expect(OneLocationStateResource.replaceSmsContactUserIds(userId, [])).toBe(
      true,
    );
    expect(
      OneLocationStateResource.peek(userId)?.data.smsContactUserIds,
    ).toEqual([]);

    resolve(initial);
    await staleLoad;
    expect(
      OneLocationStateResource.peek(userId)?.data.smsContactUserIds,
    ).toEqual([]);
  });

  it("publishes auto-approve immediately and rejects an older in-flight snapshot", async () => {
    const userId = "location-resource-owner";
    const initial = {
      recipients: [],
      autoApprovePreference: {
        enabled: false,
        scope: null,
        ruleVersion: 1,
        enabledAt: null,
        updatedAt: "2026-09-20T00:00:00.000Z",
      },
    } as unknown as OneLocationState;
    OneLocationStateResource.write(userId, initial);
    let resolveStale!: (state: OneLocationState) => void;
    const staleLoad = OneLocationStateResource.load(
      userId,
      () => new Promise<OneLocationState>((resolve) => {
        resolveStale = resolve;
      }),
    );

    expect(
      OneLocationStateResource.mergeAutoApprovePreference(userId, {
        enabled: true,
        scope: { kind: "all_contacts" },
        ruleVersion: 2,
        enabledAt: "2026-09-20T01:00:00.000Z",
        updatedAt: "2026-09-20T01:00:00.000Z",
      }),
    ).toBe(true);

    resolveStale(initial);
    await staleLoad;
    expect(
      OneLocationStateResource.readPresentation(userId)?.autoApprovePreference,
    ).toMatchObject({ enabled: true, ruleVersion: 2 });
  });

  it("merges a duration response without losing identity or accepting an older refresh", async () => {
    const userId = "location-resource-owner";
    const initial = {
      recipients: [],
      ownerGrants: [
        {
          id: "grant_1",
          ownerUserId: userId,
          ownerDisplayName: "Location Owner",
          ownerPhotoUrl: "https://example.test/owner.jpg",
          ownerMaskedPhone: "******0001",
          recipientUserId: "friend",
          recipientDisplayName: "Trusted Friend",
          recipientPhotoUrl: "https://example.test/friend.jpg",
          recipientMaskedPhone: "******0002",
          recipientKeyId: "key_friend",
          status: "active",
          consentScope: "cap.location.live.view",
          capabilityScopes: ["cap.location.live.view"],
          durationMode: "timed",
          durationHours: 1,
          expiresAt: "2026-09-01T09:00:00.000Z",
        },
      ],
    } as unknown as OneLocationState;
    OneLocationStateResource.write(userId, initial);

    let resolveStale!: (state: OneLocationState) => void;
    const staleLoad = OneLocationStateResource.load(
      userId,
      () =>
        new Promise<OneLocationState>((resolve) => {
          resolveStale = resolve;
        }),
    );

    expect(
      OneLocationStateResource.mergeOwnerGrant(userId, {
        id: "grant_1",
        status: "active",
        // This is the real duration-PATCH shape: the table mutation has no
        // identity joins, and the payload serializer emits null projections.
        ownerDisplayName: null,
        ownerPhotoUrl: null,
        ownerMaskedPhone: null,
        recipientDisplayName: null,
        recipientPhotoUrl: null,
        recipientMaskedPhone: null,
        durationMode: "until_stopped",
        durationHours: null,
        expiresAt: null,
      }),
    ).toBe(true);
    expect(
      OneLocationStateResource.peek(userId)?.data.ownerGrants[0],
    ).toMatchObject({
      id: "grant_1",
      ownerDisplayName: "Location Owner",
      ownerPhotoUrl: "https://example.test/owner.jpg",
      ownerMaskedPhone: "******0001",
      recipientUserId: "friend",
      recipientDisplayName: "Trusted Friend",
      recipientPhotoUrl: "https://example.test/friend.jpg",
      recipientMaskedPhone: "******0002",
      recipientKeyId: "key_friend",
      durationMode: "until_stopped",
      expiresAt: null,
    });

    resolveStale(initial);
    await staleLoad;
    expect(
      OneLocationStateResource.peek(userId)?.data.ownerGrants[0],
    ).toMatchObject({
      recipientDisplayName: "Trusted Friend",
      durationMode: "until_stopped",
      expiresAt: null,
    });
  });

  it("patches a request's status from a push payload without a full reload", async () => {
    const userId = "location-resource-requester";
    const initial = {
      recipients: [],
      requests: [
        {
          id: "req_1",
          ownerUserId: "friend",
          requesterUserId: userId,
          status: "pending",
        },
      ],
    } as unknown as OneLocationState;
    OneLocationStateResource.write(userId, initial);

    let resolveStale!: (state: OneLocationState) => void;
    const staleLoad = OneLocationStateResource.load(
      userId,
      () =>
        new Promise<OneLocationState>((resolve) => {
          resolveStale = resolve;
        }),
    );

    expect(
      OneLocationStateResource.mergeRequestStatus(userId, {
        id: "req_1",
        status: "denied",
        resolvedAt: "2026-09-04T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(OneLocationStateResource.peek(userId)?.data.requests[0]).toMatchObject({
      id: "req_1",
      ownerUserId: "friend",
      status: "denied",
      resolvedAt: "2026-09-04T00:00:00.000Z",
    });

    // A stale in-flight full reload from before the patch must not clobber it.
    resolveStale(initial);
    await staleLoad;
    expect(
      OneLocationStateResource.peek(userId)?.data.requests[0].status,
    ).toBe("denied");
  });

  it("does not patch a request id it has no cached row for", () => {
    const userId = "location-resource-requester";
    OneLocationStateResource.write(userId, {
      recipients: [],
      requests: [],
    } as unknown as OneLocationState);

    expect(
      OneLocationStateResource.mergeRequestStatus(userId, {
        id: "req_missing",
        status: "denied",
      }),
    ).toBe(false);
  });
});
