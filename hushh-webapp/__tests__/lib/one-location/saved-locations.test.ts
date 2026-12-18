// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const pkm = vi.hoisted(() => ({
  domainData: {} as Record<string, unknown>,
  lastPlan: null as Record<string, unknown> | null,
  getStaleFirst: vi.fn(),
  saveMergedDomain: vi.fn(),
}));

vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  PkmDomainResourceService: {
    getStaleFirst: pkm.getStaleFirst,
  },
}));

vi.mock("@/lib/services/pkm-write-coordinator", () => ({
  PkmWriteCoordinator: {
    saveMergedDomain: pkm.saveMergedDomain,
  },
}));

import {
  addSavedLocation,
  defaultLabelForCategory,
  DuplicateSavedLocationError,
  findDuplicateSavedLocation,
  favoriteSavedLocation,
  loadSavedLocations,
  LOCATION_PKM_DOMAIN,
  removeSavedLocation,
  SAVED_LOCATION_DUPLICATE_RADIUS_METERS,
  sortSavedLocationsForDisplay,
  updateSavedLocationAddress,
  updateSavedLocation,
} from "@/lib/one-location/saved-locations";

const CONTEXT = {
  userId: "user-123",
  vaultKey: "vault-key",
  vaultOwnerToken: "vault-owner-token",
};

beforeEach(() => {
  pkm.domainData = {};
  pkm.lastPlan = null;
  pkm.getStaleFirst.mockReset();
  pkm.saveMergedDomain.mockReset();
  pkm.getStaleFirst.mockImplementation(async () => ({
    data: pkm.domainData,
    audit: {
      source: "network",
    },
  }));
  pkm.saveMergedDomain.mockImplementation(
    async (rawParams: Record<string, unknown>) => {
      const build = rawParams.build as (context: {
        currentDomainData: Record<string, unknown>;
        currentManifest: null;
      }) => Record<string, unknown>;
      const plan = await build({
        currentDomainData: pkm.domainData,
        currentManifest: null,
      });
      pkm.lastPlan = plan;
      pkm.domainData = plan.domainData as Record<string, unknown>;
      return {
        success: true,
        saveState: "saved",
        fullBlob: { [LOCATION_PKM_DOMAIN]: pkm.domainData },
      };
    },
  );
});

describe("encrypted saved-locations PKM store", () => {
  it("moves a check-in to favorites without losing its visit or duplicating its pin", async () => {
    const [saved] = await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "other",
        savedFrom: "check_in",
        label: "Dezzerto",
        placeName: "Dezzerto",
        placeId: "venue-1",
        placeCategory: "cafes",
        address: "Shop 9, Tower 1, Pune",
        checkedInAt: "2026-10-21T19:30:00.000Z",
        latitude: 18.57,
        longitude: 73.77,
      },
    });
    await favoriteSavedLocation({ context: CONTEXT, id: saved.id });
    await favoriteSavedLocation({ context: CONTEXT, id: saved.id });
    expect(pkm.saveMergedDomain).toHaveBeenLastCalledWith(expect.objectContaining({
      confirmation: {
        confirmedByUser: true,
        surface: "web",
        source: "one_location_saved_place_edit_confirm",
      },
    }));
    const locations = await loadSavedLocations(CONTEXT);
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({ ...saved, savedFrom: undefined });
    await expect(favoriteSavedLocation({ context: CONTEXT, id: "deleted" })).rejects.toThrow("no longer available");
    await expect(favoriteSavedLocation({ context: { ...CONTEXT, vaultKey: null }, id: saved.id })).rejects.toThrow("Unlock your vault");
  });

  it("keeps a checked-in place in its collection through reload and edit", async () => {
    const [saved] = await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "other",
        savedFrom: "check_in",
        label: "Coffee shop",
        placeCategory: "cafes",
        latitude: 28.6139,
        longitude: 77.209,
      },
    });
    expect((await loadSavedLocations(CONTEXT))[0]?.savedFrom).toBe("check_in");
    await updateSavedLocation({
      context: CONTEXT,
      id: saved.id,
      input: {
        category: "other",
        label: "Favorite coffee shop",
        latitude: 28.6139,
        longitude: 77.209,
      },
    });
    expect((await loadSavedLocations(CONTEXT))[0]).toMatchObject({
      id: saved.id,
      savedFrom: "check_in",
      label: "Favorite coffee shop",
      placeCategory: "cafes",
    });
  });

  it("preserves a favorite's full venue name and visit time when its address changes", async () => {
    const name = "Blue Bottle Coffee at the Stanford Shopping Center";
    const [saved] = await addSavedLocation({ context: CONTEXT, input: {
      category: "other", savedFrom: "check_in", label: name, placeName: name,
      checkedInAt: "2026-10-21T12:00:00.000Z", latitude: 37.42, longitude: -122.16,
    } });
    await favoriteSavedLocation({ context: CONTEXT, id: saved.id });
    await updateSavedLocation({ context: CONTEXT, id: saved.id, input: {
      category: "other", label: name, latitude: saved.latitude, longitude: saved.longitude, address: "Updated street address",
    } });
    expect((await loadSavedLocations(CONTEXT))[0]).toMatchObject({
      placeName: name, checkedInAt: saved.checkedInAt, address: "Updated street address", savedFrom: undefined,
    });
  });

  it("reads an empty encrypted Location domain", async () => {
    expect(await loadSavedLocations(CONTEXT)).toEqual([]);
    expect(pkm.getStaleFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: CONTEXT.userId,
        domain: LOCATION_PKM_DOMAIN,
        vaultKey: CONTEXT.vaultKey,
        vaultOwnerToken: CONTEXT.vaultOwnerToken,
        backgroundRefresh: false,
      }),
    );
  });

  it("saves Home to encrypted PKM without writing raw data to localStorage", async () => {
    const localStorageWrite = vi.spyOn(Storage.prototype, "setItem");

    const locations = await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "home",
        latitude: 28.6139,
        longitude: 77.209,
        address: "New Delhi",
      },
    });

    expect(locations[0]).toMatchObject({
      id: "home",
      category: "home",
      label: "Home",
      latitude: 28.6139,
      longitude: 77.209,
      address: "New Delhi",
    });
    expect(pkm.saveMergedDomain).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: CONTEXT.userId,
        domain: LOCATION_PKM_DOMAIN,
        vaultKey: CONTEXT.vaultKey,
        vaultOwnerToken: CONTEXT.vaultOwnerToken,
        confirmation: expect.objectContaining({
          confirmedByUser: true,
          source: "one_location_saved_place_confirm",
        }),
      }),
    );
    expect(localStorageWrite).not.toHaveBeenCalled();
    localStorageWrite.mockRestore();
  });

  it("preserves existing Location-domain information while adding saved places", async () => {
    pkm.domainData = {
      mobility_preferences: {
        presence_mode: "precise",
      },
    };

    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "work",
        latitude: 12.9716,
        longitude: 77.5946,
      },
    });

    expect(pkm.domainData.mobility_preferences).toEqual({
      presence_mode: "precise",
    });
    expect(pkm.lastPlan).toMatchObject({
      scopePath: "saved_places",
      summary: {
        saved_places_configured: true,
        saved_places_count: 1,
      },
    });
    expect(JSON.stringify(pkm.lastPlan?.summary)).not.toContain("12.9716");
  });

  it("treats Home and Work as singletons", async () => {
    await addSavedLocation({
      context: CONTEXT,
      input: { category: "home", latitude: 1, longitude: 1 },
    });
    const locations = await addSavedLocation({
      context: CONTEXT,
      input: { category: "home", latitude: 2, longitude: 2 },
    });

    expect(
      locations.filter((location) => location.category === "home"),
    ).toHaveLength(1);
    expect(locations[0]?.latitude).toBe(2);
  });

  it("keeps distinct Other places and rejects a repeated physical place", async () => {
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "other",
        label: "Gym",
        latitude: 10,
        longitude: 10,
      },
    });
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "other",
        label: "Cafe",
        latitude: 20,
        longitude: 20,
      },
    });
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "other",
        label: "Gym",
        latitude: 30,
        longitude: 30,
      },
    });
    await expect(
      addSavedLocation({
        context: CONTEXT,
        input: {
          category: "other",
          label: "Library",
          latitude: 10,
          longitude: 10,
        },
      }),
    ).rejects.toMatchObject({
      name: "DuplicateSavedLocationError",
      code: "duplicate_saved_location",
      existingCategory: "other",
      existingLabel: "Gym (Other)",
    });

    const locations = await loadSavedLocations(CONTEXT);
    expect(
      locations.filter((location) => location.category === "other"),
    ).toHaveLength(3);
    expect(locations.map((location) => location.label).sort()).toEqual([
      "Cafe",
      "Gym",
      "Gym",
    ]);
  });

  it("rejects the same physical place across Home, Work, and Other", async () => {
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "home",
        latitude: 12.9763,
        longitude: 77.5929,
      },
    });

    await expect(
      addSavedLocation({
        context: CONTEXT,
        input: {
          category: "work",
          latitude: 12.9764,
          longitude: 77.593,
        },
      }),
    ).rejects.toThrow(
      "This place is already saved as Home. Choose a different place or remove it first.",
    );
    await expect(
      addSavedLocation({
        context: CONTEXT,
        input: {
          category: "other",
          label: "Parents",
          latitude: 12.9763,
          longitude: 77.5929,
        },
      }),
    ).rejects.toBeInstanceOf(DuplicateSavedLocationError);

    expect(await loadSavedLocations(CONTEXT)).toEqual([
      expect.objectContaining({ category: "home" }),
    ]);
  });

  it("allows distinct places beyond the duplicate radius", async () => {
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "home",
        latitude: 0,
        longitude: 0,
        address: "Same display address",
      },
    });
    const locations = await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "work",
        latitude: 0.0003,
        longitude: 0,
        address: "Same display address",
      },
    });

    expect(locations.map((location) => location.category).sort()).toEqual([
      "home",
      "work",
    ]);
  });

  it("uses the physical-distance threshold at its boundary", () => {
    const existing = [
      {
        id: "home",
        category: "home" as const,
        label: "Home",
        latitude: 0,
        longitude: 0,
        savedAt: "2026-07-31T00:00:00.000Z",
      },
    ];
    const latitudeDegreesPerMetre = 180 / (Math.PI * 6_371_000);

    expect(
      findDuplicateSavedLocation(existing, {
        latitude:
          (SAVED_LOCATION_DUPLICATE_RADIUS_METERS - 0.01) *
          latitudeDegreesPerMetre,
        longitude: 0,
      }),
    ).toBe(existing[0]);
    expect(
      findDuplicateSavedLocation(existing, {
        latitude:
          (SAVED_LOCATION_DUPLICATE_RADIUS_METERS + 0.01) *
          latitudeDegreesPerMetre,
        longitude: 0,
      }),
    ).toBeNull();
  });

  it("recognizes the same place across the antimeridian", () => {
    const existing = [
      {
        id: "home",
        category: "home" as const,
        label: "Home",
        latitude: 0,
        longitude: 179.99995,
        savedAt: "2026-07-31T00:00:00.000Z",
      },
    ];

    expect(
      findDuplicateSavedLocation(existing, {
        latitude: 0,
        longitude: -179.99995,
      }),
    ).toBe(existing[0]);
  });

  it("does not rewrite an existing record when the same category is resaved", async () => {
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "home",
        latitude: 12.9763,
        longitude: 77.5929,
        address: "Original address",
      },
    });
    const before = await loadSavedLocations(CONTEXT);

    await expect(
      addSavedLocation({
        context: CONTEXT,
        input: {
          category: "home",
          latitude: 12.9763,
          longitude: 77.5929,
          address: "Replacement address",
        },
      }),
    ).rejects.toMatchObject({ code: "duplicate_saved_location" });

    expect(await loadSavedLocations(CONTEXT)).toEqual(before);
  });

  it("reports a deterministic category for legacy duplicate records", () => {
    const samePoint = { latitude: 12.9763, longitude: 77.5929 };
    const legacyDuplicates = [
      {
        id: "other-gym",
        category: "other" as const,
        label: "Gym",
        ...samePoint,
        savedAt: "2026-07-31T00:00:00.000Z",
      },
      {
        id: "work",
        category: "work" as const,
        label: "Work",
        ...samePoint,
        savedAt: "2026-07-31T00:00:00.000Z",
      },
      {
        id: "home",
        category: "home" as const,
        label: "Home",
        ...samePoint,
        savedAt: "2026-07-31T00:00:00.000Z",
      },
    ];

    expect(findDuplicateSavedLocation(legacyDuplicates, samePoint)?.category).toBe(
      "home",
    );
    expect(legacyDuplicates.map((location) => location.category)).toEqual([
      "other",
      "work",
      "home",
    ]);
  });

  it("rechecks the latest encrypted state after a concurrent write", async () => {
    const concurrentlySavedHome = {
      id: "home",
      category: "home" as const,
      label: "Home",
      latitude: 12.9763,
      longitude: 77.5929,
      savedAt: "2026-07-31T00:00:00.000Z",
    };
    pkm.saveMergedDomain.mockImplementationOnce(
      async (rawParams: Record<string, unknown>) => {
        const build = rawParams.build as (context: {
          currentDomainData: Record<string, unknown>;
          currentManifest: null;
        }) => Record<string, unknown>;
        await build({ currentDomainData: {}, currentManifest: null });
        const currentDomainData = {
          saved_places: {
            schema_version: 1,
            locations: [concurrentlySavedHome],
            updated_at: "2026-07-31T00:00:00.000Z",
          },
        };
        const plan = await build({ currentDomainData, currentManifest: null });
        pkm.domainData = plan.domainData as Record<string, unknown>;
        return {
          success: true,
          saveState: "saved",
          fullBlob: { [LOCATION_PKM_DOMAIN]: pkm.domainData },
        };
      },
    );

    await expect(
      addSavedLocation({
        context: CONTEXT,
        input: {
          category: "work",
          latitude: 12.9763,
          longitude: 77.5929,
        },
      }),
    ).rejects.toMatchObject({
      code: "duplicate_saved_location",
      existingCategory: "home",
    });
    // Read normalizes the v2 fields onto a v1 entry, so it loads with the
    // parts explicitly absent rather than undefined.
    expect(await loadSavedLocations(CONTEXT)).toEqual([
      { ...concurrentlySavedHome, addressBase: null, addressDetails: null, placeName: null, placeId: null, placeCategory: null, checkedInAt: null },
    ]);
  });

  it("uses the final retry when a concurrent duplicate is removed", async () => {
    const concurrentlyRemovedHome = {
      id: "home",
      category: "home" as const,
      label: "Home",
      latitude: 12.9763,
      longitude: 77.5929,
      savedAt: "2026-07-31T00:00:00.000Z",
    };
    pkm.saveMergedDomain.mockImplementationOnce(
      async (rawParams: Record<string, unknown>) => {
        const build = rawParams.build as (context: {
          currentDomainData: Record<string, unknown>;
          currentManifest: null;
        }) => Record<string, unknown>;
        await build({
          currentDomainData: {
            saved_places: {
              schema_version: 1,
              locations: [concurrentlyRemovedHome],
              updated_at: "2026-07-31T00:00:00.000Z",
            },
          },
          currentManifest: null,
        });
        const plan = await build({ currentDomainData: {}, currentManifest: null });
        pkm.domainData = plan.domainData as Record<string, unknown>;
        return {
          success: true,
          saveState: "saved",
          fullBlob: { [LOCATION_PKM_DOMAIN]: pkm.domainData },
        };
      },
    );

    const locations = await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "work",
        latitude: 12.9763,
        longitude: 77.5929,
      },
    });
    expect(locations).toEqual([expect.objectContaining({ category: "work" })]);
  });

  it("rejects invalid coordinates before any PKM write", async () => {
    await expect(
      addSavedLocation({
        context: CONTEXT,
        input: {
          category: "home",
          latitude: Number.NaN,
          longitude: 5,
        },
      }),
    ).rejects.toThrow(/invalid/i);
    expect(pkm.saveMergedDomain).not.toHaveBeenCalled();
  });

  it("fails closed when the vault is locked", async () => {
    await expect(
      loadSavedLocations({
        ...CONTEXT,
        vaultKey: null,
        vaultOwnerToken: null,
      }),
    ).rejects.toThrow(/unlock your vault/i);
    expect(pkm.getStaleFirst).not.toHaveBeenCalled();
  });

  it("removes a place and repairs its address through confirmed PKM writes", async () => {
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "home",
        latitude: 12.9763,
        longitude: 77.5929,
      },
    });
    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "work",
        latitude: 12.9352,
        longitude: 77.6245,
      },
    });

    const repaired = await updateSavedLocationAddress({
      context: CONTEXT,
      id: "home",
      address: "Kasturba Road, Bengaluru, Karnataka 560001, India",
    });
    expect(repaired.find((location) => location.id === "home")?.address).toBe(
      "Kasturba Road, Bengaluru, Karnataka 560001, India",
    );

    const remaining = await removeSavedLocation({
      context: CONTEXT,
      id: "home",
    });
    expect(remaining.map((location) => location.id)).toEqual(["work"]);
  });

  it("sorts Home, Work, then recent Other places", () => {
    const sorted = sortSavedLocationsForDisplay([
      {
        id: "other-1",
        category: "other",
        label: "Gym",
        latitude: 0,
        longitude: 0,
        savedAt: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "work",
        category: "work",
        label: "Work",
        latitude: 0,
        longitude: 0,
        savedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "home",
        category: "home",
        label: "Home",
        latitude: 0,
        longitude: 0,
        savedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    expect(sorted.map((location) => location.category)).toEqual([
      "home",
      "work",
      "other",
    ]);
  });

  it("exposes safe default labels", () => {
    expect(defaultLabelForCategory("home")).toBe("Home");
    expect(defaultLabelForCategory("work")).toBe("Work");
    expect(defaultLabelForCategory("other")).toBe("Other");
  });

  it("keeps source_receipts opaque and attaches structure_decision on save", async () => {
    const receipts: Record<string, unknown> = {};
    for (let i = 0; i < 200; i += 1) {
      receipts[`other-historical-${i}`] = {
        id: `other-historical-${i}`,
        first_seen_at: "2026-01-01T00:00:00.000Z",
        last_seen_at: "2026-01-02T00:00:00.000Z",
        state: "removed",
      };
    }
    pkm.domainData = {
      saved_places: {
        schema_version: 1,
        locations: [],
        source_receipts: receipts,
        updated_at: "2026-01-02T00:00:00.000Z",
      },
    };

    await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "work",
        label: "Office",
        latitude: 18.58,
        longitude: 73.73,
        address: "Godrej Green Cove, Pune",
      },
    });

    const manifest = pkm.lastPlan?.manifest as {
      paths?: Array<{ json_path: string }>;
      structure_decision?: { json_paths?: string[] };
    };
    expect(manifest?.structure_decision).toBeTruthy();
    const receiptPaths = (manifest?.paths || []).filter((p) =>
      p.json_path.includes("source_receipts"),
    );
    expect(receiptPaths.map((p) => p.json_path)).toEqual([
      "saved_places.source_receipts",
    ]);
    expect((manifest?.structure_decision?.json_paths || []).length).toBeLessThan(
      100,
    );
  });

  it("normalizes benign legacy stored places instead of deadlocking writes", async () => {
    pkm.domainData = {
      saved_places: {
        schema_version: 1,
        locations: [
          {
            id: "home",
            category: "HOME",
            label: "Home",
            latitude: "18.5700",
            longitude: "73.7200",
            address: "Legacy Home",
          },
        ],
      },
    };

    const next = await addSavedLocation({
      context: CONTEXT,
      input: {
        category: "work",
        label: "Office",
        latitude: 18.59,
        longitude: 73.75,
        address: "Office Road",
      },
    });

    expect(next).toHaveLength(2);
    expect(next.find((loc) => loc.category === "work")?.label).toBe("Office");
    expect(next.find((loc) => loc.category === "home")?.latitude).toBe(18.57);
  });
});
