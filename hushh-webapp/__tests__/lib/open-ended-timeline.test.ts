// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { describe, expect, it } from "vitest";

import {
  bucketOpenEndedTimelineItems,
  parseOpenEndedTimestampMs,
} from "@/lib/agent/open-ended-timeline";

describe("open-ended rolling chat timeline bucketing", () => {
  it("interleaves incoming and settled requests beside their true timestamps", () => {
    const messages = [
      { id: "m1", sentAtMs: Date.parse("2026-12-01T10:00:00Z") },
      { id: "m2", sentAtMs: Date.parse("2026-12-03T12:00:00Z") },
      { id: "m3", sentAtMs: Date.parse("2026-12-05T18:00:00Z") },
    ];
    const items = [
      { requestId: "req-newest", createdAt: "2026-12-05T19:00:00Z" },
      { requestId: "req-mid", createdAt: "2026-12-02T15:00:00Z" },
      { requestId: "req-early", createdAt: "2026-11-30T08:00:00Z" },
      { requestId: "req-mid-2", createdAt: "2026-12-04T09:00:00Z" },
    ];

    const buckets = bucketOpenEndedTimelineItems(items, messages);
    expect(buckets.itemsBeforeMessage.get("m1")?.map((r) => r.requestId)).toEqual(["req-early"]);
    expect(buckets.itemsBeforeMessage.get("m2")?.map((r) => r.requestId)).toEqual(["req-mid"]);
    expect(buckets.itemsBeforeMessage.get("m3")?.map((r) => r.requestId)).toEqual(["req-mid-2"]);
    expect(buckets.trailingItems.map((r) => r.requestId)).toEqual(["req-newest"]);
  });

  it("places requests without valid timestamps or in an empty thread into trailingItems", () => {
    expect(parseOpenEndedTimestampMs(null)).toBeNull();
    expect(parseOpenEndedTimestampMs("not-a-date")).toBeNull();

    const buckets = bucketOpenEndedTimelineItems(
      [
        { requestId: "r2", createdAt: null },
        { requestId: "r1", createdAt: "2026-12-05T10:00:00Z" },
      ],
      [],
    );
    expect(buckets.itemsBeforeMessage.size).toBe(0);
    expect(buckets.trailingItems.map((r) => r.requestId)).toEqual(["r1", "r2"]);
  });

  it("does not jump backward when an intermediate message lacks sentAtMs", () => {
    const messages = [
      { id: "m1", sentAtMs: Date.parse("2026-12-05T10:00:00Z") },
      { id: "m-untimed" },
      { id: "m2", sentAtMs: Date.parse("2026-12-05T12:00:00Z") },
    ];
    const buckets = bucketOpenEndedTimelineItems(
      [{ requestId: "req-11", createdAt: "2026-12-05T11:00:00Z" }],
      messages,
    );
    expect(buckets.itemsBeforeMessage.get("m2")?.map((r) => r.requestId)).toEqual(["req-11"]);
    expect(buckets.trailingItems).toEqual([]);
  });

  it("rolls active requests forward to timelineAt / updatedAt and leaves a compact scrollback receipt at createdAt", () => {
    const messages = [
      { id: "m1", sentAtMs: Date.parse("2026-12-05T10:00:00Z") },
      { id: "m2", sentAtMs: Date.parse("2026-12-05T10:05:00Z") },
      { id: "m3", sentAtMs: Date.parse("2026-12-05T10:10:00Z") },
    ];
    const buckets = bucketOpenEndedTimelineItems(
      [
        {
          requestId: "req-schwab",
          createdAt: "2026-12-05T10:01:00Z",
          timelineAt: "2026-12-05T10:12:00Z",
        },
      ],
      messages,
    );
    expect(buckets.itemsBeforeMessage.get("m2")).toBeUndefined();
    expect(buckets.rolledReceiptsBeforeMessage.get("m2")?.map((r) => r.requestId)).toEqual([
      "req-schwab",
    ]);
    expect(buckets.trailingItems.map((r) => r.requestId)).toEqual(["req-schwab"]);
  });
});
