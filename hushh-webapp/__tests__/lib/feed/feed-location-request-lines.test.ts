import { describe, expect, it } from "vitest";

import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import { locationSharingFeedSummary } from "@/lib/feed/location-feed-presentation";
import type { FeedItem } from "@/lib/services/feed-service";

/**
 * Feed lines for the request lifecycle.
 *
 * Two things were missing. The AMOUNT: "Requested your location" said something
 * happened, not what, so a person asking to extend by three hours read
 * identically to one asking for fifteen minutes. And the OTHER SIDE: the fan-out
 * was owner-scoped, so the person who did the asking could read the exchange
 * nowhere at all -- not the ask, not the answer, only a toast that is gone the
 * moment it is dismissed.
 */

function item(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    id: "feed_1",
    source_domain: "location",
    event_type: "location_access_request",
    actor_label: null,
    metadata: { counterpart_label: "Ankit" },
    read: false,
    created_at: "2026-08-16T12:00:00.000Z",
    ...overrides,
  };
}

describe("the owner's side of the exchange", () => {
  it("names the extra time asked for", () => {
    const presented = presentFeedItem(
      item({
        metadata: {
          counterpart_label: "Ankit",
                    is_extension: true,
          requested_duration_hours: 3,
        },
      }),
    );
    expect(presented.label).toBe("Ankit asked for 3 more hours");
    expect(presented.description).toBe("");
  });

  it("names the duration on a fresh ask too", () => {
    const presented = presentFeedItem(
      item({
        metadata: {
          counterpart_label: "Ankit",
                    requested_duration_hours: 0.5,
        },
      }),
    );
    expect(presented.label).toBe("Ankit wants your location · 30 min");
  });

  it("says how much time it gave, not just that it approved", () => {
    // A row written before #6256: approving an extension replaced the live
    // share with exactly this amount, so the total WAS what was given and the
    // line stays true. The fallback exists so history does not go blank.
    const presented = presentFeedItem(
      item({
        event_type: "location_access_approved",
        metadata: {
          counterpart_label: "Ankit",
                    is_extension: true,
          duration_hours: 4,
        },
      }),
    );
    expect(presented.label).toBe("You extended location sharing");
    expect(presented.description).toBe("4 hours");
  });

  it("reports the time an extension ADDED, not the share's new total", () => {
    // Approving "30 min more" on a two-hour share now leaves 2h30m running
    // (#6256). Reading `duration_hours` here would report a thirty-minute
    // top-up as "You gave them 2 hours 30 min more".
    const presented = presentFeedItem(
      item({
        event_type: "location_access_approved",
        metadata: {
          counterpart_label: "Ankit",
          is_extension: true,
          duration_hours: 2.5,
          added_duration_hours: 0.5,
        },
      }),
    );
    expect(presented.label).toBe("You extended location sharing by 30 min");
    expect(presented.description).toBe("2 hours 30 min");
  });

  it("does not offer 'more' of a share that never ends", () => {
    // The push and the bell each grew a branch for this. Without one here the
    // `|| amount` fallback resolves to the phrase "as long as they need" and
    // the row reads "You gave them as long as they need more" -- permanently,
    // because a Feed row is a record rather than a popup.
    const owner = presentFeedItem(
      item({
        event_type: "location_access_approved",
        metadata: {
          counterpart_label: "Ankit",
          is_extension: true,
          duration_mode: "until_stopped",
        },
      }),
    );
    expect(owner.label).toBe("You’re sharing with Ankit until you stop");
    expect(owner.label).not.toContain("more");
  });

  it("leaves a fresh approval reporting the total it granted", () => {
    // Not an extension: there is nothing to have added to, and the total is
    // the whole of what was given.
    const presented = presentFeedItem(
      item({
        event_type: "location_access_approved",
        metadata: {
          counterpart_label: "Ankit",
          duration_hours: 2,
          added_duration_hours: 0.5,
        },
      }),
    );
    expect(presented.label).toBe("You shared your location with Ankit");
    expect(presented.description).toBe("2 hours");
  });

  it("distinguishes declining extra time from declining access outright", () => {
    expect(
      presentFeedItem(
        item({
          event_type: "location_access_denied",
          metadata: { counterpart_label: "Ankit", is_extension: true },
        }),
      ).label,
    ).toBe("You declined Ankit’s request for more time");
    expect(
      presentFeedItem(
        item({
          event_type: "location_access_denied",
          metadata: { counterpart_label: "Ankit" },
        }),
      ).label,
    ).toBe("You declined Ankit’s location request");
  });
});

describe("the requester's side of the same exchange", () => {
  it("reads as their own action, not as something done to them", () => {
    const presented = presentFeedItem(
      item({
        metadata: {
          counterpart_label: "Neelesh",
          feed_audience: "requester",
          is_extension: true,
          requested_duration_hours: 3,
        },
      }),
    );
    // The fan-out swaps counterpart_label to the OTHER person, so neither side
    // reads its own name back as the actor. The marker is `feed_audience`,
    // shared with migration 152 rather than a second parallel convention.
    expect(presented.label).toBe("You asked Neelesh to share their location");
    expect(presented.href).toBeNull();
  });

  it("tells them how much they were actually given, on the share row", () => {
    // The approval itself is NOT fanned out to the requester -- 152 already
    // writes them the share row it produced, and adding a second would give
    // one person two rows for one tap. That surviving row names the amount.
    const presented = presentFeedItem(
      item({
        event_type: "location_share_created",
        metadata: {
          counterpart_label: "Neelesh",
          feed_audience: "recipient",
          duration_hours: 4,
        },
      }),
    );
    expect(presented.label).toBe("Neelesh shared their location with you");
    expect(presented.description).toBe("4 hours");
  });

  it("makes owner-side share rows clear", () => {
    const presented = presentFeedItem(
      item({
        event_type: "location_share_created",
        metadata: {
          counterpart_label: "Abdul Rashid",
        },
      }),
    );
    expect(presented.label).toBe("You shared your location with Abdul Rashid");
  });

  it("says a refused extension leaves current access alone", () => {
    const presented = presentFeedItem(
      item({
        event_type: "location_access_denied",
        metadata: {
          counterpart_label: "Neelesh",
          feed_audience: "requester",
          is_extension: true,
        },
      }),
    );
    // Read as a bare "declined", it looks like everything just stopped.
    expect(presented.label).toBe("Neelesh declined your request for more time");
  });
});

describe("rows written before any of this existed", () => {
  it("keeps the owner wording they were written for", () => {
    // No feed_audience marker and no duration: the old copy is still the true copy.
    expect(presentFeedItem(item()).label).toBe("Ankit wants your location");
    // Migration 151 stopped forwarding the approval-born share row, so this
    // line is now the only report of that whole tap and has to say the share
    // started -- not merely that a request was answered.
    expect(
      presentFeedItem(item({ event_type: "location_access_approved" }))
        .label,
    ).toBe("You shared your location with Ankit");
  });
});

describe("live sharing projection", () => {
  it("keeps public links separate from people and gives each its useful destination", () => {
    expect(locationSharingFeedSummary({ sharingPeopleCount: 2, publicLinkCount: 1, pendingRequestCount: 0, nextChangeAt: null })).toEqual({
      title: "Sharing with 2 people", description: "1 active link", href: "/one/location?action=active-shares", linksHref: "/one/location?view=links",
    });
    expect(locationSharingFeedSummary({ sharingPeopleCount: 0, publicLinkCount: 1, pendingRequestCount: 0, nextChangeAt: null })?.href).toBe("/one/location?view=links");
    expect(locationSharingFeedSummary({ sharingPeopleCount: 0, publicLinkCount: 0, pendingRequestCount: 0, nextChangeAt: null })).toBeNull();
  });
});

describe("shortening", () => {
  it("has a line at all now that the event can be recorded", () => {
    // shorten_grant has always inserted location_share_shortened, but the event
    // type was missing from the table's CHECK, so every insert failed and was
    // swallowed as a warning. With the row insertable, the feed needs a line
    // for it rather than the generic "Something happened in your account."
    expect(
      presentFeedItem(
        item({
          event_type: "location_share_shortened",
          metadata: { counterpart_label: "Ankit", reason: "owner_shorten" },
        }),
      ).label,
    ).toBe("You shortened location sharing");
    expect(
      presentFeedItem(
        item({
          event_type: "location_share_shortened",
          metadata: { counterpart_label: "Ankit", reason: "recipient_shorten" },
        }),
      ).label,
    ).toBe("Ankit shortened location sharing");
  });
});
