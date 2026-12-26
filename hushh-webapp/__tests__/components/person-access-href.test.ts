import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/people/p1",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import { personAccessHref } from "@/components/connections/person-profile-page";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";

describe("Manage access from a person", () => {
  it("opens Active access already searched for that person, with a way back", () => {
    const url = new URL(personAccessHref("Sam Lee", "/people/p1"), "https://app.test");
    expect(url.searchParams.get("q")).toBe("Sam Lee");
    expect(url.searchParams.get("tab")).toBe("active");
    expect(url.searchParams.get("from")).toBe("/people/p1");
  });

  it("adds no search when there is no name, and plain links stay unfiltered", () => {
    expect(new URL(personAccessHref("  ", null), "https://app.test").searchParams.has("q")).toBe(false);
    expect(new URL(buildConsentCenterHref("active"), "https://app.test").searchParams.has("q")).toBe(false);
  });
});
