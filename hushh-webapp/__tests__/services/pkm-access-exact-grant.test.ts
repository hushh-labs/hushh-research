import { describe, expect, it } from "vitest";

import { historyTrailRequestId } from "@/components/consent/consent-center-page";
import { buildPkmDomainPresentation } from "@/lib/profile/pkm-profile-presentation";
import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";

const domain = {
  key: "financial",
  displayName: "Financial",
  icon: "wallet",
  color: "#000",
  attributeCount: 3,
  summary: {},
  availableScopes: [],
  lastUpdated: "2026-12-01T00:00:00Z",
} as unknown as Parameters<typeof buildPkmDomainPresentation>[0]["domain"];

function grant(overrides: Partial<ConsentCenterEntry>): ConsentCenterEntry {
  return {
    id: "g1",
    kind: "active_grant",
    status: "active",
    scope: "attr.financial.*",
    counterpart_type: "person",
    counterpart_label: "Sam",
    ...overrides,
  } as ConsentCenterEntry;
}

describe("stopping targets one person's exact grant", () => {
  it("Profile access entries carry the grant's request id and paid flag", () => {
    const presentation = buildPkmDomainPresentation({
      domain,
      activeGrants: [
        grant({ id: "g1", request_id: "req_sam", counterpart_id: "sam", metadata: { commercial_required: true } }),
        grant({ id: "g2", request_id: "req_riya", counterpart_id: "riya", counterpart_label: "Riya" }),
      ],
    });
    const byPerson = Object.fromEntries(
      presentation.accessEntries.map((entry) => [entry.counterpartUserId, entry]),
    );
    expect(byPerson.sam?.requestId).toBe("req_sam");
    expect(byPerson.sam?.isPaid).toBe(true);
    expect(byPerson.riya?.requestId).toBe("req_riya");
    expect(byPerson.riya?.isPaid).toBe(false);
  });

  it("History stops aim at the trail's latest request, never a bare scope", () => {
    const entry = grant({
      kind: "history",
      request_id: "req_entry",
      consent_trails: [
        { scope: "attr.food.*", latest_request_id: "req_food" },
        { scope: "attr.financial.*", latest_request_id: "req_fin_latest" },
      ],
    } as Partial<ConsentCenterEntry>);
    expect(historyTrailRequestId(entry, "attr.financial.*")).toBe("req_fin_latest");
    expect(historyTrailRequestId(entry, "attr.travel.*")).toBeNull();
  });
});
