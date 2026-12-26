import { describe, expect, it } from "vitest";

import {
  draftCategoryForLabel,
  saveLocationFailureMessage,
} from "@/components/one-location/saved-locations-section";
import { DuplicateSavedLocationError } from "@/lib/one-location/saved-locations";

describe("saved location draft helpers", () => {
  it("preserves Office as a custom Other label instead of overwriting Work", () => {
    expect(draftCategoryForLabel("Office")).toEqual({
      category: "other",
      label: "Office",
    });
    expect(draftCategoryForLabel("Home")).toEqual({
      category: "home",
      label: "Home",
    });
    expect(draftCategoryForLabel("Work")).toEqual({
      category: "work",
      label: "Work",
    });
  });

  it("surfaces actionable vault and network reasons when saving fails", () => {
    expect(saveLocationFailureMessage(new Error("Vault is locked"))).toBe(
      "Unlock your vault to save this place.",
    );
    expect(saveLocationFailureMessage(new Error("Network fetch timeout"))).toBe(
      "Could not reach your vault to save this place. Check your connection and try again.",
    );
    expect(saveLocationFailureMessage(new Error("Enter a valid address"))).toBe(
      "Enter a valid address",
    );
    const duplicate = new DuplicateSavedLocationError({
      id: "loc-1",
      category: "work",
      label: "Work",
      address: "1 Main St",
      latitude: 37.7,
      longitude: -122.4,
      savedAt: "2026-12-18T00:00:00.000Z",
    });
    expect(saveLocationFailureMessage(duplicate)).toBe(duplicate.message);
  });
});
