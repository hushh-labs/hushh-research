// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { describe, expect, it } from "vitest";
import {
  answerRequestReference,
  formatAnswerRequestInboxPreview,
  formatAnswerRequestReference,
  formatAnswerRequestStatusLabel,
  formatInfoRequestReference,
  formatLocationShareReference,
  infoRequestReference,
  isPeopleShareReference,
  locationShareReference,
  peopleSharePreview,
} from "@/lib/direct-messages/shared-content-contract";
import { connectionMessagePreview } from "@/lib/finance-sharing/message-preview";

const UUID_V4 = "11111111-2222-4333-8444-555555555555";
const UUID_V7 = "0194f1a2-7b3c-7def-8123-456789abcdef";
const UUID_V7_UPPER = "0194F1A2-7B3C-7DEF-A123-456789ABCDEF";

describe("People Messaging opaque share-content contract (#10600 Phase 1a)", () => {
  it("formats and parses answer-request, info-request, and location-share UUIDv4 tokens", () => {
    const answerToken = formatAnswerRequestReference(UUID_V4);
    const infoToken = formatInfoRequestReference(UUID_V4);
    const locToken = formatLocationShareReference(UUID_V4);

    expect(answerToken).toBe(`[answer-request:${UUID_V4}]`);
    expect(infoToken).toBe(`[info-request:${UUID_V4}]`);
    expect(locToken).toBe(`[location-share:${UUID_V4}]`);

    expect(answerRequestReference(answerToken)).toBe(UUID_V4);
    expect(infoRequestReference(infoToken)).toBe(UUID_V4);
    expect(locationShareReference(locToken)).toBe(UUID_V4);

    expect(isPeopleShareReference(answerToken)).toBe(true);
    expect(isPeopleShareReference(infoToken)).toBe(true);
    expect(isPeopleShareReference(locToken)).toBe(true);
  });

  it("accepts UUIDv7 and non-v1..v5 RFC-4122/9562 UUIDs without failing closed", () => {
    const answerV7 = formatAnswerRequestReference(UUID_V7);
    const infoV7 = formatInfoRequestReference(UUID_V7);
    const locV7 = formatLocationShareReference(UUID_V7_UPPER);

    expect(answerRequestReference(answerV7)).toBe(UUID_V7);
    expect(infoRequestReference(infoV7)).toBe(UUID_V7);
    expect(locationShareReference(locV7)).toBe(UUID_V7_UPPER);

    expect(isPeopleShareReference(answerV7)).toBe(true);
    expect(isPeopleShareReference(infoV7)).toBe(true);
    expect(isPeopleShareReference(locV7)).toBe(true);
  });

  it("rejects malformed IDs, invalid variant nibbles, mixed text, and ordinary messages", () => {
    expect(answerRequestReference("[answer-request:not-a-uuid]")).toBeNull();
    expect(
      infoRequestReference("[info-request:0194f1a2-7b3c-7def-0123-456789abcdef]"),
    ).toBeNull();
    expect(infoRequestReference(`hello [info-request:${UUID_V4}]`)).toBeNull();
    expect(locationShareReference("Plain message")).toBeNull();
    expect(isPeopleShareReference("Hey, let's meet at 5pm")).toBe(false);
    expect(() => formatAnswerRequestReference("invalid")).toThrow();
    expect(() => formatInfoRequestReference("12345")).toThrow();
    expect(() => formatLocationShareReference("")).toThrow();
  });

  it("produces human-readable previews without exposing raw opaque tokens", () => {
    expect(peopleSharePreview(formatAnswerRequestReference(UUID_V7))).toBe("Document request");
    expect(peopleSharePreview(formatInfoRequestReference(UUID_V7))).toBe("Information request");
    expect(peopleSharePreview(formatLocationShareReference(UUID_V7))).toBe("Shared location");

    expect(connectionMessagePreview(formatAnswerRequestReference(UUID_V7))).toBe("Document request");
    expect(connectionMessagePreview(formatInfoRequestReference(UUID_V7))).toBe("Information request");
    expect(connectionMessagePreview(formatLocationShareReference(UUID_V7))).toBe("Shared location");
  });

  it("shares AnswerRequestCard status labels and never mislabels non-pending states as Pending", () => {
    for (const pendingStatus of ["awaiting_owner_engagement", "pending_resolution", "awaiting_owner"]) {
      expect(formatAnswerRequestStatusLabel(pendingStatus)).toBe("Pending");
    }
    const cases: Array<[string, string]> = [
      ["revoked", "Revoked"],
      ["not_found", "Not found"],
      ["approved", "Approved"],
      ["answering", "Preparing"],
      ["answered", "Answered"],
      ["cancelled", "Cancelled"],
      ["declined", "Declined"],
      ["expired", "Expired"],
    ];
    for (const [status, expectedLabel] of cases) {
      expect(formatAnswerRequestStatusLabel(status)).toBe(expectedLabel);
      expect(
        formatAnswerRequestInboxPreview({
          formatPreference: "pdf",
          requestStatus: status,
          senderIsViewer: true,
        }),
      ).toBe(`You: Document request · ${expectedLabel}`);
      expect(
        formatAnswerRequestInboxPreview({
          formatPreference: "text",
          requestStatus: status,
          senderIsViewer: false,
        }),
      ).toBe(`Question request · ${expectedLabel}`);
    }
  });
});
