import { describe, expect, it } from "vitest";

import { consentOverviewCopy } from "@/lib/consent/consent-owner-copy";

describe("consentOverviewCopy", () => {
  it("names who can see the information and how to stop it", () => {
    const copy = consentOverviewCopy({
      activeCount: 3,
      pendingCount: 1,
      activeNames: ["Agent One", "Sam", "Sam", "Riya"],
    });
    expect(copy.whoCanSee).toBe("Agent One, Sam and 1 more can see your information. Stop sharing on any row.");
    expect(copy.needsDecision).toBe("1 request needs your decision.");
  });

  it("says plainly when no one can see anything and nothing is waiting", () => {
    const copy = consentOverviewCopy({ activeCount: 0, pendingCount: 0, activeNames: [] });
    expect(copy.whoCanSee).toBe("No one can see your information right now.");
    expect(copy.needsDecision).toBe("Nothing needs your decision.");
  });

  it("falls back to the count before the Active list has loaded", () => {
    const copy = consentOverviewCopy({ activeCount: 2, pendingCount: 4, activeNames: [] });
    expect(copy.whoCanSee).toBe("2 shares are active. Open one to stop sharing.");
    expect(copy.needsDecision).toBe("4 requests need your decision.");
  });
});
