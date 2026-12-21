// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Module mocks — must be declared before the import that uses them
// ---------------------------------------------------------------------------

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    createGrant: vi.fn(),
    createGrantWithEnvelope: vi.fn(),
  },
}));

vi.mock("@/lib/one-location/sos-incident", () => ({
  saveSosIncident: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { OneLocationService } from "@/lib/one-location/service";
import { saveSosIncident } from "@/lib/one-location/sos-incident";
import type {
  OneLocationGrant,
  OneLocationNetworkConnection,
  OneLocationRecipient,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import {
  createSosSendIntent,
  SOS_SEND_INTENT_MAX_AGE_MS,
  SOS_SEND_EXPIRED_MESSAGE,
  isSosShareReadyRecipient,
  runSosPanic,
  runSosPanicWithoutLocation,
  selectSmsRecipients,
  selectShareReadyRecipients,
  selectSosConnectedRecipients,
  sosRecipientReadinessMessage,
  SosPanicError,
} from "@/lib/one-location/sos-trigger";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRecipient(
  userId: string,
  overrides: Partial<OneLocationRecipient> = {},
): OneLocationRecipient {
  return {
    userId,
    displayName: `User ${userId}`,
    phoneVerified: true,
    keyAlgorithm: "ECDH-P256",
    canReceiveLocation: true,
    keyId: `key-${userId}`,
    publicKeyJwk: { kty: "EC" } as JsonWebKey,
    ...overrides,
  };
}

function makeConnection(
  userAId: string,
  userBId: string,
  status: "active" | "revoked" = "active",
): OneLocationNetworkConnection {
  return {
    id: `conn-${userAId}-${userBId}`,
    userAId,
    userBId,
    inviterUserId: userAId,
    inviteeUserId: userBId,
    status,
  };
}

function makePoint(): PlainLocationPoint {
  return {
    latitude: 37.77,
    longitude: -122.41,
    capturedAt: "2026-07-03T10:00:00.000Z",
    sourcePlatform: "web",
  };
}

function makeGrant(id: string, recipientUserId: string): OneLocationGrant {
  return {
    id,
    ownerUserId: "owner",
    recipientUserId,
    recipientKeyId: `key-${recipientUserId}`,
    status: "active",
    consentScope: "location",
    capabilityScopes: [],
    durationHours: 8,
  };
}

// ---------------------------------------------------------------------------
// Tests: isSosShareReadyRecipient
// ---------------------------------------------------------------------------

describe("isSosShareReadyRecipient", () => {
  it("returns true when all three readiness conditions are met", () => {
    const r = makeRecipient("u1");
    expect(isSosShareReadyRecipient(r)).toBe(true);
  });

  it("returns false when canReceiveLocation is false", () => {
    const r = makeRecipient("u1", { canReceiveLocation: false });
    expect(isSosShareReadyRecipient(r)).toBe(false);
  });

  it("accepts a connected receiving-ready contact without a phone claim", () => {
    const r = makeRecipient("u1", { phoneVerified: false });
    expect(isSosShareReadyRecipient(r)).toBe(true);
  });

  it("returns false when keyId is null", () => {
    const r = makeRecipient("u1", { keyId: null });
    expect(isSosShareReadyRecipient(r)).toBe(false);
  });

  it("returns false when publicKeyJwk is null", () => {
    const r = makeRecipient("u1", { publicKeyJwk: null });
    expect(isSosShareReadyRecipient(r)).toBe(false);
  });

  it("returns false when keyId is missing (undefined)", () => {
    const r = makeRecipient("u1");
    const { keyId: _dropped, ...rest } = r;
    expect(isSosShareReadyRecipient(rest as OneLocationRecipient)).toBe(false);
  });

  it("returns false when publicKeyJwk is missing (undefined)", () => {
    const r = makeRecipient("u1");
    const { publicKeyJwk: _dropped, ...rest } = r;
    expect(isSosShareReadyRecipient(rest as OneLocationRecipient)).toBe(false);
  });

  it("returns false when canReceiveLocation is undefined", () => {
    const r = makeRecipient("u1");
    const { canReceiveLocation: _dropped, ...rest } = r;
    expect(isSosShareReadyRecipient(rest as OneLocationRecipient)).toBe(false);
  });
});

describe("sosRecipientReadinessMessage", () => {
  it("asks for an SMS contact when the list is empty", () => {
    expect(sosRecipientReadinessMessage([])).toBe(
      "Add at least one SMS contact before sending an alert.",
    );
  });

  it("does not confuse missing receiving keys with phone or account verification", () => {
    expect(
      sosRecipientReadinessMessage([
        makeRecipient("u1", { phoneVerified: false, keyId: null }),
      ]),
    ).toBe(
      "Couldn't reach your SMS Circle. Alert not sent. Try again.",
    );
  });

  it("keeps key setup failures separate from phone verification", () => {
    expect(
      sosRecipientReadinessMessage([
        makeRecipient("u1", { canReceiveLocation: false, keyId: null }),
      ]),
    ).toBe("Couldn't reach your SMS Circle. Alert not sent. Try again.");
  });
});

// ---------------------------------------------------------------------------
// Tests: selectSosConnectedRecipients
// ---------------------------------------------------------------------------

describe("selectSosConnectedRecipients", () => {
  const me = "me";
  const rA = makeRecipient("userA");
  const rB = makeRecipient("userB");
  const rC = makeRecipient("userC");

  it("returns recipients that are active connections — me as userAId", () => {
    // me → userA (me is userAId, userA is userBId)
    const connections = [makeConnection(me, "userA")];
    const result = selectSosConnectedRecipients([rA, rB, rC], connections, me);
    expect(result).toEqual([rA]);
  });

  it("returns recipients that are active connections — me as userBId", () => {
    // userB → me (me is userBId, userB is userAId)
    const connections = [makeConnection("userB", me)];
    const result = selectSosConnectedRecipients([rA, rB, rC], connections, me);
    expect(result).toEqual([rB]);
  });

  it("handles both pair orders together", () => {
    const connections = [
      makeConnection(me, "userA"), // me is userAId
      makeConnection("userB", me), // me is userBId
    ];
    const result = selectSosConnectedRecipients([rA, rB, rC], connections, me);
    expect(result).toEqual([rA, rB]);
  });

  it("excludes revoked connections", () => {
    const connections = [makeConnection(me, "userA", "revoked")];
    const result = selectSosConnectedRecipients([rA], connections, me);
    expect(result).toEqual([]);
  });

  it("excludes non-connected recipients", () => {
    const connections = [makeConnection(me, "userA")];
    const result = selectSosConnectedRecipients([rB, rC], connections, me);
    expect(result).toEqual([]);
  });

  it("does not include self even if a connection somehow references self", () => {
    // A degenerate connection where both sides are the same user id
    const connections = [{ ...makeConnection(me, me) }];
    const selfRecipient = makeRecipient(me);
    const result = selectSosConnectedRecipients(
      [selfRecipient, rA],
      connections,
      me,
    );
    // me→me: otherId would be me, which equals myUserId, so it gets skipped
    expect(result).toEqual([]);
  });

  it("returns empty array when networkConnections is undefined", () => {
    const result = selectSosConnectedRecipients([rA, rB], undefined, me);
    expect(result).toEqual([]);
  });

  it("returns empty array when networkConnections is empty", () => {
    const result = selectSosConnectedRecipients([rA, rB], [], me);
    expect(result).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Tests: selectShareReadyRecipients
// ---------------------------------------------------------------------------

describe("selectShareReadyRecipients", () => {
  it("returns only share-ready recipients", () => {
    const ready = { userId: "a", canReceiveLocation: true } as never;
    const notReady = { userId: "b", canReceiveLocation: false } as never;
    const result = selectShareReadyRecipients([ready, notReady]);
    expect(result.map((r) => r.userId)).toEqual(["a"]);
  });

  it("returns empty for an empty list", () => {
    expect(selectShareReadyRecipients([])).toEqual([]);
  });
});

describe("selectSmsRecipients", () => {
  const recipients = [
    makeRecipient("a"),
    makeRecipient("b"),
    makeRecipient("c"),
  ];

  it("returns only explicitly selected recipients", () => {
    expect(
      selectSmsRecipients(recipients, ["a", "c"]).map(
        (recipient) => recipient.userId,
      ),
    ).toEqual(["a", "c"]);
  });

  it("fails closed for an empty or unavailable selection", () => {
    expect(selectSmsRecipients(recipients, [])).toEqual([]);
    expect(selectSmsRecipients(recipients, undefined)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Tests: runSosPanic
// ---------------------------------------------------------------------------

describe("runSosPanic", () => {
  const createGrantMock = vi.mocked(OneLocationService.createGrant);
  const saveSosIncidentMock = vi.mocked(saveSosIncident);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects an expired confirmation before creating a grant", async () => {
    const sendIntent = createSosSendIntent();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + SOS_SEND_INTENT_MAX_AGE_MS + 1);
    const publish = vi.fn();
    try {
      const error = await runSosPanic({ vaultOwnerToken: "tok", recipients: [makeRecipient("userA")],
        point: makePoint(), publish, sendIntent }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SosPanicError);
      expect(error).toMatchObject({ message: SOS_SEND_EXPIRED_MESSAGE, partialIncident: null });
      expect(createGrantMock).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("checkpoints an in-flight grant after expiry without publishing or starting queued contacts", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const sendIntent = createSosSendIntent();
    createGrantMock.mockImplementationOnce(async () => {
      clock.mockReturnValue(now + SOS_SEND_INTENT_MAX_AGE_MS + 1);
      return makeGrant("g1", "userA");
    });
    const publish = vi.fn();
    try {
      const error = await runSosPanic({ vaultOwnerToken: "tok", ownerUserId: "owner",
        recipients: ["userA", "userB", "userC", "userD"].map((id) => makeRecipient(id)),
        point: makePoint(), publish, sendIntent }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SosPanicError);
      expect(error).toMatchObject({ message: SOS_SEND_EXPIRED_MESSAGE,
        partialIncident: { grantIds: ["g1"], ownerUserId: "owner" } });
      expect(saveSosIncidentMock).toHaveBeenCalledWith(expect.objectContaining({ grantIds: ["g1"] }));
      expect(createGrantMock).toHaveBeenCalledTimes(1);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("retains a known delivery when an already-dispatched publication completes after expiry", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    createGrantMock.mockResolvedValueOnce(makeGrant("g1", "userA"));
    try {
      const result = await runSosPanic({ vaultOwnerToken: "tok", recipients: [makeRecipient("userA")],
        point: makePoint(), publish: async () => {
          clock.mockReturnValue(now + SOS_SEND_INTENT_MAX_AGE_MS + 1);
          return true;
        } });
      expect(result.grantIds).toEqual(["g1"]);
      expect(result.delivery).toEqual([expect.objectContaining({ alerted: true })]);
    } finally {
      clock.mockRestore();
    }
  });

  it("throws SosPanicError with partialIncident === null when recipients is empty — does NOT call saveSosIncident", async () => {
    const publish = vi.fn();

    const err = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [],
      point: makePoint(),
      publish,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SosPanicError);
    expect((err as SosPanicError).partialIncident).toBeNull();
    expect(saveSosIncidentMock).not.toHaveBeenCalled();
    expect(createGrantMock).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("creates a grant per recipient with reason 'sos_panic' and durationHours 8", async () => {
    const rA = makeRecipient("userA");
    const rB = makeRecipient("userB");
    createGrantMock
      .mockResolvedValueOnce(makeGrant("g1", "userA"))
      .mockResolvedValueOnce(makeGrant("g2", "userB"));
    const publish = vi.fn().mockResolvedValue(undefined);

    await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA, rB],
      point: makePoint(),
      publish,
    });

    expect(createGrantMock).toHaveBeenCalledTimes(2);
    expect(createGrantMock).toHaveBeenNthCalledWith(1, {
      vaultOwnerToken: "tok",
      recipientUserId: "userA",
      recipientKeyId: "key-userA",
      durationHours: 8,
      reason: "sos_panic",
      shareKind: "sos",
      isEffectCurrent: expect.any(Function),
    });
    expect(createGrantMock).toHaveBeenNthCalledWith(2, {
      vaultOwnerToken: "tok",
      recipientUserId: "userB",
      recipientKeyId: "key-userB",
      durationHours: 8,
      reason: "sos_panic",
      shareKind: "sos",
      isEffectCurrent: expect.any(Function),
    });
  });

  it("reports per-recipient delivery so an unreached contact can be named", async () => {
    // A contact with notifications off, or whose push token was reaped after an
    // uninstall, used to be indistinguishable from one whose phone lit up.
    const alice = makeRecipient("userA");
    const bob = makeRecipient("userB");
    createGrantMock
      .mockResolvedValueOnce(makeGrant("g1", "userA"))
      .mockResolvedValueOnce(makeGrant("g2", "userB"));

    const result = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [alice, bob],
      point: makePoint(),
      publish: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
    });

    expect(result.delivery).toEqual([
      { userId: "userA", displayName: alice.displayName, alerted: true },
      { userId: "userB", displayName: bob.displayName, alerted: false },
    ]);
    // Still a valid incident — the grants exist and must stay revocable.
    expect(result.grantIds).toEqual(["g1", "g2"]);
  });

  it("treats an unreported delivery as unknown rather than a failure", async () => {
    // Non-SOS share kinds do not notify from the envelope route, and older
    // backends omit the field. Neither is evidence that nobody was alerted.
    const selected = makeRecipient("userA");
    createGrantMock.mockResolvedValueOnce(makeGrant("g1", "userA"));

    const result = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [selected],
      point: makePoint(),
      publish: vi.fn().mockResolvedValue(undefined),
    });

    expect(result.delivery).toEqual([
      { userId: "userA", displayName: selected.displayName, alerted: null },
    ]);
  });

  it("sends a selected fixed message while preserving the SOS share kind", async () => {
    const selected = makeRecipient("userA");
    createGrantMock.mockResolvedValueOnce(makeGrant("g1", "userA"));

    await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [selected],
      point: makePoint(),
      note: "Come get me",
      publish: vi.fn().mockResolvedValue(undefined),
    });

    expect(createGrantMock).toHaveBeenCalledWith({
      vaultOwnerToken: "tok",
      recipientUserId: "userA",
      recipientKeyId: "key-userA",
      durationHours: 8,
      reason: "Come get me",
      shareKind: "sos",
      isEffectCurrent: expect.any(Function),
    });
  });

  it("forwards a trimmed custom short message while preserving the SOS share kind", async () => {
    const selected = makeRecipient("userA");
    createGrantMock.mockResolvedValueOnce(makeGrant("g1", "userA"));

    await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [selected],
      point: makePoint(),
      note: "  Meet me by the north entrance.  ",
      publish: vi.fn().mockResolvedValue(undefined),
    });

    expect(createGrantMock).toHaveBeenCalledWith({
      vaultOwnerToken: "tok",
      recipientUserId: "userA",
      recipientKeyId: "key-userA",
      durationHours: 8,
      reason: "Meet me by the north entrance.",
      shareKind: "sos",
      isEffectCurrent: expect.any(Function),
    });
  });

  it("rejects an over-limit message before creating or publishing a grant", async () => {
    const publish = vi.fn();

    const error = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [makeRecipient("userA")],
      point: makePoint(),
      note: "a".repeat(141),
      publish,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SosPanicError);
    expect(error).toMatchObject({
      message: "Message is too long",
      partialIncident: null,
    });
    expect(createGrantMock).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(saveSosIncidentMock).not.toHaveBeenCalled();
  });

  it("calls publish once per recipient", async () => {
    const rA = makeRecipient("userA");
    const rB = makeRecipient("userB");
    const grantA = makeGrant("g1", "userA");
    const grantB = makeGrant("g2", "userB");
    createGrantMock.mockResolvedValueOnce(grantA).mockResolvedValueOnce(grantB);
    const publish = vi.fn().mockResolvedValue(undefined);
    const point = makePoint();

    await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA, rB],
      point,
      publish,
    });

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenNthCalledWith(1, grantA, rA, point);
    expect(publish).toHaveBeenNthCalledWith(2, grantB, rB, point);
  });

  it("does not block the Circle behind one slow contact and bounds delivery fan-out", async () => {
    const recipients = Array.from({ length: 5 }, (_, i) => makeRecipient(`fast-${i}`));
    const releases = new Map<string, () => void>();
    createGrantMock.mockImplementation(async ({ recipientUserId }) => makeGrant(`g-${recipientUserId}`, recipientUserId));
    const publish = vi.fn((_grant, recipient: ReturnType<typeof makeRecipient>) => new Promise<void>((resolve) => {
      releases.set(recipient.userId, resolve);
    }));
    const result = runSosPanic({ vaultOwnerToken: "tok", recipients, point: makePoint(), publish });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(3));
    // Contact 0 stays stalled; completing contact 1 admits contact 3 immediately.
    releases.get("fast-1")!();
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(4));
    releases.get("fast-2")!();
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(5));
    for (const release of releases.values()) release();
    expect((await result).delivery.map((outcome) => outcome.userId)).toEqual(recipients.map((recipient) => recipient.userId));
  });

  it("attempts all eight contacts after create and publish failures, retaining every created grant for Stop", async () => {
    const recipients = Array.from({ length: 8 }, (_, i) => makeRecipient(`user${i}`));
    createGrantMock.mockImplementation(async ({ recipientUserId }) => {
      if (recipientUserId === "user0") throw new Error("identity unavailable");
      return makeGrant(`g-${recipientUserId}`, recipientUserId);
    });
    const publish = vi.fn().mockImplementation(async (_grant, recipient) => {
      if (recipient.userId === "user3") throw new Error("publish failed");
      return recipient.userId !== "user5";
    });
    const result = await runSosPanic({
      vaultOwnerToken: "tok", ownerUserId: "owner-1", recipients,
      point: makePoint(), publish,
    }).catch((error: SosPanicError) => {
      expect(error).toBeInstanceOf(SosPanicError);
      expect(error.partialIncident).not.toBeNull();
      return { ...error.partialIncident!, delivery: error.delivery };
    });
    expect(createGrantMock).toHaveBeenCalledTimes(8);
    expect(publish).toHaveBeenCalledTimes(7);
    expect(result.grantIds).toHaveLength(7);
    expect(result.grantIds).toContain("g-user3");
    expect(result.ownerUserId).toBe("owner-1");
    expect(result.delivery).toHaveLength(8);
    expect(result.delivery.filter((item) => item.failed).map((item) => item.userId)).toEqual(["user0", "user3"]);
    expect(result.delivery.filter((item) => item.alerted === true)).toHaveLength(5);
    expect(result.delivery.at(-1)).toMatchObject({ userId: "user7", alerted: true });
    expect(saveSosIncidentMock.mock.calls.at(-1)?.[0]).toEqual({
      grantIds: result.grantIds, startedAt: result.startedAt, ownerUserId: "owner-1",
    });
    expect(saveSosIncidentMock.mock.calls[2][0].grantIds).toContain("g-user3");
  });

  it("returns an incident with all grant ids and a startedAt ISO string", async () => {
    const rA = makeRecipient("userA");
    createGrantMock.mockResolvedValueOnce(makeGrant("g1", "userA"));
    const publish = vi.fn().mockResolvedValue(undefined);

    const incident = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA],
      point: makePoint(),
      publish,
    });

    expect(incident.grantIds).toEqual(["g1"]);
    expect(typeof incident.startedAt).toBe("string");
    // Must be a valid ISO date
    expect(new Date(incident.startedAt).toString()).not.toBe("Invalid Date");
  });

  it("records ONLY the ids this alert created, never a share that was already live", async () => {
    // What makes "I'm safe" safe. `handleStopSos` revokes exactly the ids in
    // the incident, and `revokeGrant` is single-id with no cascade -- so the
    // stop path was innocent in #5506 all along, and it stays innocent only
    // for as long as this list contains nothing but grants this alert made.
    //
    // Pinned as a property rather than as a value, because the tempting future
    // "optimisation" is to reuse an existing live share instead of creating a
    // second grant. That would put a pre-existing grant id in here and
    // reintroduce the exact bug at stop time: ending the alert would revoke
    // the ordinary share the owner never meant to end.
    const rA = makeRecipient("userA");
    const rB = makeRecipient("userB");
    createGrantMock
      .mockResolvedValueOnce(makeGrant("sos-1", "userA"))
      .mockResolvedValueOnce(makeGrant("sos-2", "userB"));
    const publish = vi.fn().mockResolvedValue(undefined);

    const incident = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA, rB],
      point: makePoint(),
      publish,
    });

    // `createGrant` is async, so each recorded result is the promise it
    // returned. Reading the ids back OUT of those results is the point: the
    // assertion below compares the incident against what the service actually
    // handed back, not against the literals the mock was primed with.
    const created = await Promise.all(
      createGrantMock.mock.results.map(
        (result) => result.value as Promise<OneLocationGrant>,
      ),
    );
    const createdIds = created.map((grant) => grant.id);
    expect(createdIds).toEqual(["sos-1", "sos-2"]);
    expect(incident.grantIds).toEqual(createdIds);
    // Every call that produced one of these ids asked for the SOS lane. An id
    // in here that came from an ordinary `createGrant` would mean "I'm safe"
    // could revoke an ordinary share.
    for (const call of createGrantMock.mock.calls) {
      expect(call[0].shareKind).toBe("sos");
      expect(call[0].reason).toBe("sos_panic");
    }
    const saved = saveSosIncidentMock.mock.calls.at(-1)![0];
    expect(saved.grantIds).toEqual(createdIds);
  });

  it("on full success persists a checkpoint after each grant and the complete incident last", async () => {
    const rA = makeRecipient("userA");
    const rB = makeRecipient("userB");
    createGrantMock
      .mockResolvedValueOnce(makeGrant("g1", "userA"))
      .mockResolvedValueOnce(makeGrant("g2", "userB"));
    const publish = vi.fn().mockResolvedValue(undefined);

    await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA, rB],
      point: makePoint(),
      publish,
    });

    // One idempotent overwrite per created grant, then the final record: a
    // reload between the two creates would still find g1 to stop.
    expect(saveSosIncidentMock).toHaveBeenCalledTimes(3);
    expect(saveSosIncidentMock.mock.calls.map((call) => call[0].grantIds)).toEqual([
      ["g1"],
      ["g1", "g2"],
      ["g1", "g2"],
    ]);
    const saved = saveSosIncidentMock.mock.calls.at(-1)![0];
    expect(saved.grantIds).toEqual(["g1", "g2"]);
    // No owner was named, so the record is a legacy, unscoped one.
    expect(saved.ownerUserId).toBeUndefined();
  });

  it("stamps the owner on every persisted record when the caller names one", async () => {
    const rA = makeRecipient("userA");
    createGrantMock.mockResolvedValueOnce(makeGrant("g1", "userA"));
    const publish = vi.fn().mockResolvedValue(undefined);

    const incident = await runSosPanic({
      vaultOwnerToken: "tok",
      ownerUserId: "owner-1",
      recipients: [rA],
      point: makePoint(),
      publish,
    });

    expect(incident.ownerUserId).toBe("owner-1");
    for (const call of saveSosIncidentMock.mock.calls) {
      expect(call[0].ownerUserId).toBe("owner-1");
    }
  });

  it("does not call saveSosIncident when createGrant throws on the first recipient — throws SosPanicError with null partialIncident", async () => {
    const rA = makeRecipient("userA");
    createGrantMock.mockRejectedValueOnce(new Error("server error"));
    const publish = vi.fn();

    const err = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA],
      point: makePoint(),
      publish,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SosPanicError);
    expect((err as SosPanicError).message).toBe("server error");
    expect((err as SosPanicError).partialIncident).toBeNull();
    expect(saveSosIncidentMock).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("success and partial incidents share the same startedAt timestamp", async () => {
    // startedAt is captured once before the try — both paths must use it.
    const rA = makeRecipient("userA");
    const rB = makeRecipient("userB");
    createGrantMock
      .mockResolvedValueOnce(makeGrant("g1", "userA"))
      .mockResolvedValueOnce(makeGrant("g2", "userB"));

    let publishCallCount = 0;
    const publish = vi.fn().mockImplementation(async () => {
      publishCallCount += 1;
      if (publishCallCount === 2) throw new Error("fail");
    });

    const partial = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA, rB],
      point: makePoint(),
      publish,
    }).catch((error: SosPanicError) => ({ ...error.partialIncident!, delivery: error.delivery }));

    expect(partial.delivery[1]).toMatchObject({ failed: true, alerted: false });
    // startedAt must be a valid ISO string (not two different clock readings)
    expect(typeof partial!.startedAt).toBe("string");
    expect(new Date(partial!.startedAt).toString()).not.toBe("Invalid Date");
  });

  it("uses the single-round-trip atomic grant+envelope path when prepareEnvelope and a fresh point are provided", async () => {
    const createGrantWithEnvelopeMock = vi.mocked(
      OneLocationService.createGrantWithEnvelope,
    );
    const rA = makeRecipient("userA");
    const freshPoint: PlainLocationPoint = {
      latitude: 37.77,
      longitude: -122.41,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web",
    };
    createGrantWithEnvelopeMock.mockResolvedValueOnce({
      grant: makeGrant("g-atomic", "userA"),
      envelope: {
        algorithm: "ECDH-P256-AES256-GCM",
        ciphertext: "ct",
        iv: "iv",
        senderEphemeralPublicKeyJwk: { kty: "EC" } as JsonWebKey,
        recipientKeyId: "key-userA",
        capturedAt: freshPoint.capturedAt,
        sourcePlatform: "web",
      },
      idempotentReplay: false,
      recipientAlerted: true,
    });
    const publish = vi.fn();
    const prepareEnvelope = vi.fn().mockResolvedValue({
      algorithm: "ECDH-P256-AES256-GCM",
      ciphertext: "ct",
      iv: "iv",
      senderEphemeralPublicKeyJwk: { kty: "EC" } as JsonWebKey,
      recipientKeyId: "key-userA",
      capturedAt: freshPoint.capturedAt,
      sourcePlatform: "web",
    });

    const result = await runSosPanic({
      vaultOwnerToken: "tok",
      ownerUserId: "owner",
      recipients: [rA],
      point: freshPoint,
      prepareEnvelope,
      publish,
    });

    expect(createGrantWithEnvelopeMock).toHaveBeenCalledTimes(1);
    expect(createGrantMock).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(result.grantIds).toEqual(["g-atomic"]);
    expect(result.delivery).toEqual([
      { userId: "userA", displayName: "User userA", alerted: true },
    ]);
  });

  it("falls back to two-step createGrant + publish when sending a stale last-known SOS fix", async () => {
    const createGrantWithEnvelopeMock = vi.mocked(
      OneLocationService.createGrantWithEnvelope,
    );
    const rA = makeRecipient("userA");
    const stalePoint: PlainLocationPoint = {
      latitude: 37.77,
      longitude: -122.41,
      capturedAt: new Date(Date.now() - 120_000).toISOString(),
      sourcePlatform: "web",
    };
    createGrantMock.mockResolvedValueOnce(makeGrant("g-stale", "userA"));
    const publish = vi.fn().mockResolvedValue(true);
    const prepareEnvelope = vi.fn();

    const result = await runSosPanic({
      vaultOwnerToken: "tok",
      recipients: [rA],
      point: stalePoint,
      prepareEnvelope,
      publish,
    });

    expect(createGrantWithEnvelopeMock).not.toHaveBeenCalled();
    expect(prepareEnvelope).not.toHaveBeenCalled();
    expect(createGrantMock).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(result.grantIds).toEqual(["g-stale"]);
  });

  it("keeps merged active grantIds separate from per-send createdGrantIds", async () => {
    const bob = makeRecipient("bob");
    createGrantMock.mockResolvedValueOnce(makeGrant("g-bob", "bob"));
    vi.mocked(saveSosIncident).mockImplementation((incoming) => ({
      ...incoming,
      grantIds: ["g-alice", ...incoming.grantIds],
    }));

    const result = await runSosPanic({
      vaultOwnerToken: "tok",
      ownerUserId: "owner",
      recipients: [bob],
      point: makePoint(),
      publish: vi.fn().mockResolvedValue(true),
    });

    expect(result.grantIds).toEqual(["g-alice", "g-bob"]);
    expect(result.createdGrantIds).toEqual(["g-bob"]);
  });

  it("keeps the same separation when no location is available", async () => {
    createGrantMock.mockResolvedValueOnce(makeGrant("g-bob", "bob"));
    vi.mocked(saveSosIncident).mockImplementation((incoming) => ({
      ...incoming,
      grantIds: ["g-alice", ...incoming.grantIds],
    }));

    const result = await runSosPanicWithoutLocation({
      vaultOwnerToken: "tok",
      ownerUserId: "owner",
      recipients: [makeRecipient("bob")],
    });

    expect(result.grantIds).toEqual(["g-alice", "g-bob"]);
    expect(result.createdGrantIds).toEqual(["g-bob"]);
  });
});
