import { describe, expect, it } from "vitest";

import { profileMenuGroups } from "@/components/profile/profile-menu-model";
import { ONE_CAPABILITIES } from "@/lib/onboarding/one-capabilities";

describe("Consent is one tap from Profile, with the Dashboard tile's name", () => {
  it("lists Consent in Profile's settings, named like the Dashboard tile", () => {
    const entries = profileMenuGroups(false).flatMap((group) => group.entries);
    const profileEntry = entries.find((entry) => entry.id === "consent");
    const dashboardTile = ONE_CAPABILITIES.find((capability) => capability.id === "consent");

    expect(profileEntry?.label).toBe("Consent");
    expect(dashboardTile?.title).toBe(profileEntry?.label);
  });
});
