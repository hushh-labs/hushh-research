import { describe, expect, it } from "vitest";

import { consentListEmptyMessage } from "@/lib/consent/consent-owner-copy";

describe("consentListEmptyMessage", () => {
  it("names the search words when a search finds nothing, with correct grammar", () => {
    expect(consentListEmptyMessage({ surface: "requests", query: "Sam" })).toBe(
      "No requests match “Sam”.",
    );
    expect(consentListEmptyMessage({ surface: "active", query: "Sam" })).toBe(
      "No active access matches “Sam”.",
    );
  });

  it("never says History is empty while a search is filtering it", () => {
    const message = consentListEmptyMessage({ surface: "history", query: " Sam " });
    expect(message).toBe("No history matches “Sam”.");
    expect(message).not.toMatch(/recorded yet/);
  });

  it("keeps the nothing-yet sentence only when there is no search", () => {
    expect(consentListEmptyMessage({ surface: "history", query: "" })).toBe(
      "No consent activity has been recorded yet.",
    );
    expect(
      consentListEmptyMessage({ surface: "requests", query: "", sentDocumentRequests: true }),
    ).toBe("No document requests are waiting for a response.");
  });
});
