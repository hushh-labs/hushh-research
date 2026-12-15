import { beforeEach, describe, expect, it } from "vitest";
import {
  clearSosIncident,
  extractStoppedSosGrantIds,
  isSosStateFreshEnough,
  loadSosIncident,
  mergeSosGrantIds,
  reconcileSosIncident,
  removeSosIncidentGrants,
  replaceSosIncident,
  saveSosIncident,
  sosAlertSentMessage,
  type SosIncident,
} from "@/lib/one-location/sos-incident";

const STORAGE_KEY = "one_location_sos_incident_v1";

beforeEach(() => {
  window.localStorage.clear();
});

describe("sos-incident store", () => {
  const incident: SosIncident = {
    grantIds: ["g1", "g2"],
    startedAt: "2026-07-03T10:57:00.000Z",
  };
  const owned: SosIncident = { ...incident, ownerUserId: "owner-1" };

  it("save then load round-trips (legacy, unscoped read)", () => {
    saveSosIncident(incident);
    expect(loadSosIncident()).toEqual(incident);
  });

  it("clear removes it", () => {
    saveSosIncident(incident);
    clearSosIncident();
    expect(loadSosIncident()).toBeNull();
  });

  it("load returns null on absent/corrupt data", () => {
    expect(loadSosIncident()).toBeNull();
    window.localStorage.setItem(STORAGE_KEY, "{not json");
    expect(loadSosIncident()).toBeNull();
  });

  it("stores the owner and returns the record only to that owner", () => {
    saveSosIncident(owned);
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toMatchObject({
      ownerUserId: "owner-1",
    });
    expect(loadSosIncident("owner-1")).toEqual(owned);
    expect(loadSosIncident("owner-2")).toBeNull();
  });

  it("an owner-scoped record is never handed to an unscoped (legacy) read", () => {
    saveSosIncident(owned);
    expect(loadSosIncident()).toBeNull();
    expect(loadSosIncident(null)).toBeNull();
    expect(loadSosIncident("")).toBeNull();
  });

  it("a legacy record without an owner is a mismatch for any owner-scoped read", () => {
    saveSosIncident(incident);
    expect(loadSosIncident("owner-1")).toBeNull();
    // The legacy read still sees it.
    expect(loadSosIncident()).toEqual(incident);
  });

  it("never persists coordinates or anything beyond ids, time and owner", () => {
    saveSosIncident({
      ...owned,
      ...({ latitude: 12.9, note: "help" } as Record<string, unknown>),
    } as SosIncident);
    const raw = window.localStorage.getItem(STORAGE_KEY)!;
    expect(raw).not.toContain("latitude");
    expect(raw).not.toContain("help");
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual([
      "grantIds",
      "ownerUserId",
      "startedAt",
    ]);
  });

  it("merges overlapping SOS grants for the same owner instead of overwriting earlier ones", () => {
    saveSosIncident({
      grantIds: ["g1", "g2"],
      startedAt: "2026-07-03T10:00:00.000Z",
      ownerUserId: "owner-1",
    });

    const merged = saveSosIncident({
      grantIds: ["g2", "g3"],
      startedAt: "2026-07-03T10:10:00.000Z",
      ownerUserId: "owner-1",
    });

    expect(merged).toEqual({
      grantIds: ["g1", "g2", "g3"],
      startedAt: "2026-07-03T10:10:00.000Z",
      ownerUserId: "owner-1",
    });
    expect(loadSosIncident("owner-1")).toEqual(merged);
    // A snapshot fetched between the two alerts must not prune the newly merged grant.
    const betweenMs = Date.parse("2026-07-03T10:05:00.000Z");
    expect(reconcileSosIncident(merged, ["g1", "g2"], betweenMs)).toBe(merged);
  });

  it("keeps the original startedAt when the same grant set is saved again", () => {
    const first = saveSosIncident({
      grantIds: ["g1", "g2"],
      startedAt: "2026-07-03T10:00:00.000Z",
      ownerUserId: "owner-1",
    });

    const replay = saveSosIncident({
      grantIds: ["g2", "g1"],
      startedAt: "2026-07-03T10:02:00.000Z",
      ownerUserId: "owner-1",
    });

    expect(replay).toEqual(first);
    expect(loadSosIncident("owner-1")).toEqual(first);
  });

  it("never merges grants across different owners or legacy/owner-scoped boundaries", () => {
    saveSosIncident({
      grantIds: ["g1"],
      startedAt: "2026-07-03T10:00:00.000Z",
      ownerUserId: "owner-1",
    });

    const secondOwner = saveSosIncident({
      grantIds: ["g2"],
      startedAt: "2026-07-03T10:05:00.000Z",
      ownerUserId: "owner-2",
    });
    expect(secondOwner).toEqual({
      grantIds: ["g2"],
      startedAt: "2026-07-03T10:05:00.000Z",
      ownerUserId: "owner-2",
    });
    expect(loadSosIncident("owner-2")).toEqual(secondOwner);
    expect(loadSosIncident("owner-1")).toBeNull();
  });

  it("replaceSosIncident narrows the stored record for partial stops and reconciliation", () => {
    saveSosIncident({
      grantIds: ["g1", "g2", "g3"],
      startedAt: "2026-07-03T10:00:00.000Z",
      ownerUserId: "owner-1",
    });

    const narrowed = replaceSosIncident({
      grantIds: ["g3"],
      startedAt: "2026-07-03T10:00:00.000Z",
      ownerUserId: "owner-1",
    });
    expect(narrowed.grantIds).toEqual(["g3"]);
    expect(loadSosIncident("owner-1")).toEqual(narrowed);
  });

  it("removeSosIncidentGrants drops only revoked ids and preserves newer shares", () => {
    saveSosIncident({
      grantIds: ["g-alice"],
      startedAt: "2026-07-03T10:00:00.000Z",
      ownerUserId: "owner-1",
    });
    saveSosIncident({
      grantIds: ["g-bob"],
      startedAt: "2026-07-03T10:05:00.000Z",
      ownerUserId: "owner-1",
    });

    const afterStopA = removeSosIncidentGrants("owner-1", ["g-alice"]);
    expect(afterStopA).toEqual({
      grantIds: ["g-bob"],
      startedAt: "2026-07-03T10:05:00.000Z",
      ownerUserId: "owner-1",
    });
    expect(loadSosIncident("owner-1")).toEqual(afterStopA);

    expect(removeSosIncidentGrants("owner-1", ["g-bob"])).toBeNull();
    expect(loadSosIncident("owner-1")).toBeNull();
  });

  it("reconcile keeps only still-active grant ids", () => {
    expect(reconcileSosIncident(incident, ["g1"])).toEqual({
      grantIds: ["g1"],
      startedAt: incident.startedAt,
    });
  });

  it("reconcile keeps the owner on a narrowed record", () => {
    expect(reconcileSosIncident(owned, ["g2"])).toEqual({
      grantIds: ["g2"],
      startedAt: owned.startedAt,
      ownerUserId: "owner-1",
    });
  });

  it("reconcile returns null when no grant ids remain active", () => {
    expect(reconcileSosIncident(incident, ["other"])).toBeNull();
    expect(reconcileSosIncident(null, ["g1"])).toBeNull();
  });

  it("reconcile returns the same reference when all ids remain active", () => {
    expect(reconcileSosIncident(incident, ["g1", "g2"])).toBe(incident);
  });

  describe("reconcile against a snapshot that predates the alert", () => {
    const startedAtMs = Date.parse(incident.startedAt);

    it("never prunes against a snapshot loaded before the incident was recorded", () => {
      // Location was visited earlier (state cached), then the alert was armed
      // by voice from Home: that snapshot cannot list the new grants.
      expect(reconcileSosIncident(incident, [], startedAtMs - 1)).toBe(incident);
      expect(reconcileSosIncident(incident, ["other"], startedAtMs - 60_000)).toBe(
        incident,
      );
    });

    it("never prunes against a memory-only presentation that outlived an invalidate (null)", () => {
      expect(reconcileSosIncident(incident, [], null)).toBe(incident);
      expect(reconcileSosIncident(incident, ["g1"], null)).toBe(incident);
      expect(reconcileSosIncident(incident, [], Number.NaN)).toBe(incident);
    });

    it("prunes normally against a snapshot loaded at or after the incident", () => {
      expect(reconcileSosIncident(incident, [], startedAtMs)).toBeNull();
      expect(reconcileSosIncident(incident, ["g2"], startedAtMs + 1)).toEqual({
        grantIds: ["g2"],
        startedAt: incident.startedAt,
      });
      expect(reconcileSosIncident(incident, ["g1", "g2"], startedAtMs + 5_000)).toBe(
        incident,
      );
    });

    it("takes the snapshot at face value when no freshness is given (legacy callers)", () => {
      expect(reconcileSosIncident(incident, [], undefined)).toBeNull();
    });

    it("exposes the pure freshness decision", () => {
      expect(isSosStateFreshEnough(incident, undefined)).toBe(true);
      expect(isSosStateFreshEnough(incident, null)).toBe(false);
      expect(isSosStateFreshEnough(incident, startedAtMs - 1)).toBe(false);
      expect(isSosStateFreshEnough(incident, startedAtMs)).toBe(true);
      // An unparseable startedAt cannot veto a real load.
      expect(
        isSosStateFreshEnough({ startedAt: "not a date" }, startedAtMs),
      ).toBe(true);
    });
  });
});

describe("mergeSosGrantIds", () => {
  it("unions the incident's ids with the live SOS grants, incident first, without duplicates", () => {
    expect(
      mergeSosGrantIds({ grantIds: ["g1", "g2"] }, ["g2", "g3"]),
    ).toEqual(["g1", "g2", "g3"]);
  });

  it("works without an incident and drops blank ids", () => {
    expect(mergeSosGrantIds(null, ["g3", "", " g4 "])).toEqual(["g3", "g4"]);
    expect(mergeSosGrantIds(undefined, [])).toEqual([]);
    expect(mergeSosGrantIds({ grantIds: [] }, [])).toEqual([]);
  });

  it("keeps a grant only this device recorded even when the server no longer lists it", () => {
    // A stop must still try to revoke it; the server, not the client, decides
    // whether it is already ended.
    expect(mergeSosGrantIds({ grantIds: ["local-only"] }, ["g1"])).toEqual([
      "local-only",
      "g1",
    ]);
  });
});

describe("sosAlertSentMessage (#11252)", () => {
  it("names who was alerted", () => {
    expect(sosAlertSentMessage(["Maya"])).toBe("SMS alert sent to Maya.");
    expect(sosAlertSentMessage(["Maya", " Ravi "])).toBe("SMS alert sent to Maya and Ravi.");
    expect(sosAlertSentMessage(["Maya", "Ravi", "Ann"], { lastKnown: true }))
      .toBe("SMS alert sent to Maya, Ravi, and Ann with your last known location.");
  });

  it("never invents a name when none is known (negative control)", () => {
    expect(sosAlertSentMessage([])).toBe("SMS alert sent.");
    expect(sosAlertSentMessage(["", "  "], { lastKnown: true }))
      .toBe("SMS alert sent with your last known location.");
  });
});

describe("extractStoppedSosGrantIds", () => {
  it("extracts and deduplicates stopped grant ids across supported payload keys", () => {
    expect(
      extractStoppedSosGrantIds({
        revoked_grant_ids: [" g1 ", ""],
        stopped_grant_ids: ["g2", "g1"],
        stopped: [{ grant_id: "g3" }, { grant_id: "g2" }, null],
      }),
    ).toEqual(["g1", "g2", "g3"]);
    expect(extractStoppedSosGrantIds(null)).toEqual([]);
  });
});
