import { describe, expect, it } from "vitest";

import { profileMenuGroups } from "@/components/profile/profile-menu-model";
import { ONE_CAPABILITIES } from "@/lib/onboarding/one-capabilities";

describe("Access is one tap from Profile, with the Dashboard tile's name", () => {
  it("lists Access first in Profile's settings, named like the Dashboard tile", () => {
    const entries = profileMenuGroups(false).flatMap((group) => group.entries);
    const profileEntry = entries[0];
    const dashboardTile = ONE_CAPABILITIES.find((capability) => capability.id === "consent");

    expect(profileEntry).toMatchObject({ id: "consent", label: "Access" });
    expect(dashboardTile?.title).toBe(profileEntry?.label);
  });

  it("only shows a pending badge for outstanding requests", () => {
    const badge = (count: number | null) => profileMenuGroups(false, count)[0]?.entries[0]?.trailing;
    expect(badge(null)).toBeUndefined();
    expect(badge(3)).toBe("3 pending");
    expect(badge(0)).toBeUndefined();
  });
});
