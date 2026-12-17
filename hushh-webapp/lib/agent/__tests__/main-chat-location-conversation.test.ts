import { describe, expect, it } from "vitest";
import {
  exactDirectSharePlans,
  locationChoiceFromReply,
  locationConfirmActionLabel,
  locationDurationReply,
  locationPlanSentence,
  locationReviewDecision,
  locationReviewText,
  stripUniqueMaskedPhone,
} from "../main-chat-location-conversation";

describe("main-chat-location-conversation natural phrase parsing", () => {
  it("parses natural duration phrases alongside numeric durations", () => {
    expect(locationDurationReply("half an hour")).toBe(0.5);
    expect(locationDurationReply("for half an hour")).toBe(0.5);
    expect(locationDurationReply("30 mins")).toBe(0.5);
    expect(locationDurationReply("an hour")).toBe(1);
    expect(locationDurationReply("one hour")).toBe(1);
    expect(locationDurationReply("a couple hours")).toBe(2);
    expect(locationDurationReply("two hours")).toBe(2);
    expect(locationDurationReply("a day")).toBe(24);
    expect(locationDurationReply("45 minutes")).toBe(0.75);
    expect(locationDurationReply("share forever")).toBeUndefined();
  });

  it("parses natural confirmation and cancellation replies without matching ambiguous questions", () => {
    expect(locationReviewDecision("sounds good")).toBe("confirm");
    expect(locationReviewDecision("yup")).toBe("confirm");
    expect(locationReviewDecision("do it")).toBe("confirm");
    expect(locationReviewDecision("go for it!")).toBe("confirm");
    expect(locationReviewDecision("never mind")).toBe("cancel");
    expect(locationReviewDecision("forget it")).toBe("cancel");
    expect(locationReviewDecision("sounds good or should we wait?")).toBeNull();
  });

  it("selects disambiguation options from ordinal words as well as numbers and labels", () => {
    const options = [{ label: "Alex Morgan" }, { label: "Alex Rivera" }, { label: "Alex Chen" }];
    expect(locationChoiceFromReply("the first one", options)).toEqual(options[0]);
    expect(locationChoiceFromReply("first", options)).toEqual(options[0]);
    expect(locationChoiceFromReply("second one", options)).toEqual(options[1]);
    expect(locationChoiceFromReply("the third option", options)).toEqual(options[2]);
    expect(locationChoiceFromReply("the fourth one", options)).toBeUndefined();
  });

  it("F17: strips masked phone digits for unique contacts while preserving them for duplicate names", () => {
    expect(
      stripUniqueMaskedPhone("Ankit Kumar Singh - **********9407", [
        "Ankit Kumar Singh - **********9407",
      ]),
    ).toBe("Ankit Kumar Singh");
    expect(
      stripUniqueMaskedPhone("Ankit Kumar Singh - **********9407", [
        "Ankit Kumar Singh - **********9407",
        "Ankit Kumar Singh - **********1234",
      ]),
    ).toBe("Ankit Kumar Singh - **********9407");
    expect(
      stripUniqueMaskedPhone("Mary-Jane - Designer", ["Mary-Jane - Designer"]),
    ).toBe("Mary-Jane - Designer");
  });

  it("F17: aligns confirmation wording with button labels and strips unique masked phone tails", () => {
    const uniquePlan = {
      planId: "p-1",
      action: "share_live" as const,
      status: "pending" as const,
      personUserId: "u-ankit",
      personDisplayLabel: "Ankit Kumar Singh - **********9407",
      durationHours: 1,
      durationMode: "timed" as const,
    };
    const sentence = locationPlanSentence(
      [uniquePlan],
      [{ label: "Ankit Kumar Singh", personUserId: "u-ankit", detail: "Connection" }],
      false,
    );
    expect(sentence).toBe(
      "Share your live location with Ankit Kumar Singh for 1 hour? Tap Share live location to confirm, or Cancel.",
    );
    expect(sentence).not.toContain("9407");
    expect(sentence).not.toContain("Reply yes to share");
    expect(locationConfirmActionLabel({ action: "share_live" })).toBe("Share live location");
    expect(locationConfirmActionLabel({ action: "ask" })).toBe("Send location request");
    expect(locationConfirmActionLabel({ action: "stop" })).toBe("Stop sharing");

    const duplicatePlans = [
      uniquePlan,
      {
        ...uniquePlan,
        planId: "p-2",
        personUserId: "u-ankit-2",
        personDisplayLabel: "Ankit Kumar Singh - **********1234",
      },
    ];
    const duplicateReview = locationReviewText(duplicatePlans, [
      { label: "Ankit Kumar Singh", personUserId: "u-ankit" },
      { label: "Ankit Kumar Singh", personUserId: "u-ankit-2" },
    ]);
    expect(duplicateReview).toContain("**********9407");
    expect(duplicateReview).toContain("**********1234");
  });

  it("F17: exactDirectSharePlans matches server personDisplayLabel with trailing masked phone", () => {
    const now = Date.now();
    const ok = exactDirectSharePlans(
      {
        audience: [{ label: "ankit kumar singh", circle: false, proposedCircle: false }],
        durationHours: 1,
        current: () => true,
      },
      [{ label: "Ankit Kumar Singh", personUserId: "u-ankit" }],
      [
        {
          planId: "p-direct",
          action: "share_live",
          status: "pending",
          personUserId: "u-ankit",
          personDisplayLabel: "Ankit Kumar Singh - **********9407",
          durationMode: "timed",
          durationHours: 1,
          expiresAt: new Date(now + 5 * 60_000).toISOString(),
          nextExpiresAt: new Date(now + 60 * 60_000).toISOString(),
          recipientKey: { keyId: "k1", publicKeyJwk: { kty: "EC" } },
        },
      ],
    );
    expect(ok).toBe(true);
  });
});
