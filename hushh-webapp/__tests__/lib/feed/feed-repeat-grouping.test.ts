import { describe, expect, it } from "vitest";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import { groupRepeatedFeedItems } from "@/lib/feed/feed-repeat-grouping";
import type { FeedItem } from "@/lib/services/feed-service";

const item = (id: string, overrides: Partial<FeedItem> = {}): FeedItem => ({
  id, source_domain: "location", event_type: "location_share_revoked", actor_label: null, read: true,
  created_at: "2026-12-28T10:00:00.000Z",
  metadata: { feed_audience: "recipient", counterpart_label: "Asha Verma", reason: "owner_revoke", ...overrides.metadata },
  ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== "metadata")),
});
const ids = (items: FeedItem[]) => groupRepeatedFeedItems(items).map((entry) => entry.items.map((member) => member.id));

describe("groupRepeatedFeedItems", () => {
  it("gathers identical updates under the newest, across other rows, and keeps every one", () => {
    expect(ids([item("4"), item("3"), item("2", { metadata: { counterpart_label: "Rohan Mehta" } }), item("1")]))
      .toEqual([["4", "3", "1"], ["2"]]);
  });

  it("never joins two people who share a name, or rows with no named person", () => {
    expect(ids([item("2", { metadata: { counterpart_person_ref: "a" } }), item("1", { metadata: { counterpart_person_ref: "b" } })]))
      .toEqual([["2"], ["1"]]);
    expect(ids([item("2", { metadata: { counterpart_label: "" } }), item("1", { metadata: { counterpart_label: "" } })]))
      .toEqual([["2"], ["1"]]);
  });

  it("keeps emergencies and every other source on rows of their own", () => {
    expect(ids([item("2", { metadata: { share_kind: "sos" } }), item("1", { metadata: { share_kind: "sos" } })])).toEqual([["2"], ["1"]]);
    const received = { source_domain: "connected_systems" as const, event_type: "document_share_outcome" };
    expect(ids([item("2", received), item("1", received)])).toEqual([["2"], ["1"]]);
  });
});

describe("whole-memory consent wording", () => {
  it("does not read 'your Everything in your memory'", () => {
    const consent = (event_type: string) => presentFeedItem(item("1", { source_domain: "consent", event_type, metadata: { scope: "pkm.read" } })).description;
    expect(consent("consent_granted")).toBe("You shared everything in your memory");
    expect(consent("consent_revoked")).toBe("You stopped sharing everything in your memory");
  });
});
