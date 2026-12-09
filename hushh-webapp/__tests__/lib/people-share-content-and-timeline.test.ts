// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { describe, expect, it } from "vitest";
import {
  answerRequestReference,
  formatAnswerRequestReference,
  formatInfoRequestReference,
  formatLocationShareReference,
  infoRequestReference,
  isPeopleShareReference,
  locationShareReference,
  peopleSharePreview,
} from "@/lib/direct-messages/shared-content-contract";
import { connectionMessagePreview } from "@/lib/finance-sharing/message-preview";
import {
  bucketPeopleShareTimelineItems,
  projectConsentEntriesToPeopleTimeline,
  projectLocationGrantsToPeopleTimeline,
} from "@/lib/agent/people-share-timeline";
import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";
import type { OneLocationGrant } from "@/lib/one-location/types";

const SAMPLE_UUID = "11111111-2222-4333-8444-555555555555";
const SECOND_UUID = "aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee";

describe("People Messaging opaque share-content contract (#10600 Phase 1)", () => {
  it("formats and parses answer-request, info-request, and location-share UUID tokens", () => {
    const answerToken = formatAnswerRequestReference(SAMPLE_UUID);
    const infoToken = formatInfoRequestReference(SAMPLE_UUID);
    const locToken = formatLocationShareReference(SAMPLE_UUID);

    expect(answerToken).toBe(`[answer-request:${SAMPLE_UUID}]`);
    expect(infoToken).toBe(`[info-request:${SAMPLE_UUID}]`);
    expect(locToken).toBe(`[location-share:${SAMPLE_UUID}]`);

    expect(answerRequestReference(answerToken)).toBe(SAMPLE_UUID);
    expect(infoRequestReference(infoToken)).toBe(SAMPLE_UUID);
    expect(locationShareReference(locToken)).toBe(SAMPLE_UUID);

    expect(isPeopleShareReference(answerToken)).toBe(true);
    expect(isPeopleShareReference(infoToken)).toBe(true);
    expect(isPeopleShareReference(locToken)).toBe(true);
  });

  it("rejects malformed IDs, mixed text, and ordinary messages", () => {
    expect(answerRequestReference("[answer-request:not-a-uuid]")).toBeNull();
    expect(infoRequestReference(`hello [info-request:${SAMPLE_UUID}]`)).toBeNull();
    expect(locationShareReference("Plain message")).toBeNull();
    expect(isPeopleShareReference("Hey, let's meet at 5pm")).toBe(false);
    expect(() => formatAnswerRequestReference("invalid")).toThrow();
  });

  it("produces human-readable previews without exposing raw opaque tokens", () => {
    expect(peopleSharePreview(formatAnswerRequestReference(SAMPLE_UUID))).toBe("Scoped request");
    expect(peopleSharePreview(formatInfoRequestReference(SAMPLE_UUID))).toBe("Information request");
    expect(peopleSharePreview(formatLocationShareReference(SAMPLE_UUID))).toBe("Shared location");

    expect(connectionMessagePreview(formatAnswerRequestReference(SAMPLE_UUID))).toBe("Scoped request");
    expect(connectionMessagePreview(formatInfoRequestReference(SAMPLE_UUID))).toBe("Information request");
    expect(connectionMessagePreview(formatLocationShareReference(SAMPLE_UUID))).toBe("Shared location");
  });
});

describe("Main One Chat read-only People Share timeline bridge (#10600 Phase 1)", () => {
  it("projects person consent entries, deduplicates answer_request rows, and reflects revocation immediately", () => {
    const entries: ConsentCenterEntry[] = [
      {
        id: "e1",
        kind: "outgoing_request",
        status: "revoked",
        action: "request",
        counterpart_type: "person",
        counterpart_label: "Bob",
        bundle_id: SAMPLE_UUID,
        bundle_label: "Tax residency & address",
        issued_at: "2026-12-09T10:00:00Z",
      },
      {
        id: "e2",
        kind: "incoming_request",
        status: "pending",
        action: "request",
        counterpart_type: "person",
        counterpart_label: "Alice",
        request_id: `answer_request:${SECOND_UUID}`,
        issued_at: "2026-12-09T10:05:00Z",
      },
      {
        id: "e3",
        kind: "outgoing_request",
        status: "pending",
        action: "request",
        counterpart_type: "ria",
        counterpart_label: "Advisor Corp",
        bundle_id: SECOND_UUID,
        issued_at: "2026-12-09T10:10:00Z",
      },
    ];

    const projected = projectConsentEntriesToPeopleTimeline(entries, "outgoing");
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      kind: "info_request",
      direction: "outgoing",
      resourceId: SAMPLE_UUID,
      peerName: "Bob",
      status: "revoked",
      title: "Information request to Bob",
      summary: "Tax residency & address",
    });
  });

  it("projects location grants and marks revoked/expired shares cleanly", () => {
    const grants: OneLocationGrant[] = [
      {
        id: SAMPLE_UUID,
        ownerUserId: "u1",
        recipientUserId: "u2",
        recipientDisplayName: "Bob",
        recipientKeyId: "k1",
        status: "active",
        consentScope: "location.live",
        capabilityScopes: [],
        durationMode: "timed",
        durationHours: 4,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        createdAt: "2026-12-09T09:00:00Z",
      },
      {
        id: SECOND_UUID,
        ownerUserId: "u1",
        recipientUserId: "u3",
        recipientDisplayName: "Carol",
        recipientKeyId: "k2",
        status: "revoked",
        consentScope: "location.live",
        capabilityScopes: [],
        durationMode: "until_stopped",
        durationHours: null,
        createdAt: "2026-12-09T08:00:00Z",
      },
    ];

    const projected = projectLocationGrantsToPeopleTimeline(grants, "outgoing");
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      resourceId: SAMPLE_UUID,
      status: "active",
      summary: "4 hours",
    });
    expect(projected[1]).toMatchObject({
      resourceId: SECOND_UUID,
      status: "revoked",
      summary: "Until stopped",
    });
  });

  it("chronologically buckets People share cards alongside Main Chat message timestamps", () => {
    const items = projectLocationGrantsToPeopleTimeline(
      [
        {
          id: SAMPLE_UUID,
          ownerUserId: "u1",
          recipientUserId: "u2",
          recipientDisplayName: "Bob",
          recipientKeyId: "k1",
          status: "active",
          consentScope: "location.live",
          capabilityScopes: [],
          durationHours: 1,
          createdAt: "2026-12-09T09:30:00Z",
        },
        {
          id: SECOND_UUID,
          ownerUserId: "u1",
          recipientUserId: "u3",
          recipientDisplayName: "Carol",
          recipientKeyId: "k2",
          status: "revoked",
          consentScope: "location.live",
          capabilityScopes: [],
          durationHours: 1,
          createdAt: "2026-12-09T11:30:00Z",
        },
      ],
      "outgoing",
    );

    const buckets = bucketPeopleShareTimelineItems(items, [
      { id: "m1", sentAtMs: Date.parse("2026-12-09T09:00:00Z") },
      { id: "m2", sentAtMs: Date.parse("2026-12-09T10:00:00Z") },
    ]);

    expect(buckets.itemsBeforeMessage.get("m2")?.map((i) => i.resourceId)).toEqual([
      SAMPLE_UUID,
    ]);
    expect(buckets.trailingItems.map((i) => i.resourceId)).toEqual([SECOND_UUID]);
  });
});
