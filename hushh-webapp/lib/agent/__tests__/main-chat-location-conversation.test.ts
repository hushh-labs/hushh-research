import { describe, expect, it } from "vitest";
import {
  exactDirectSharePlans,
  formatLocationClockTime,
  locationChoiceFromReply,
  locationConfirmActionLabel,
  locationDurationReply,
  locationPlanSentence,
  locationReviewDecision,
  locationReviewText,
  normalizeCompoundLocationProposals,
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

  it("UAT-26: a share to someone who already has your live location is reported as an update, never a second share", () => {
    const target = [{ label: "Alex", personUserId: "u-alex", detail: "Connection" }];
    const replacing = {
      planId: "p-r",
      action: "share_live" as const,
      status: "pending" as const,
      personUserId: "u-alex",
      personDisplayLabel: "Alex",
      grantId: "g-active",
      currentExpiresAt: "2026-12-18T20:00:00.000Z",
      durationHours: 2,
      durationMode: "timed" as const,
    };
    expect(locationPlanSentence([replacing], target, false)).toBe(
      "You already share your live location with Alex. Replace it with a new share for 2 hours? Tap Share live location to confirm, or Cancel.",
    );
    expect(locationPlanSentence([{ ...replacing, status: "executed" as const }], target, true)).toBe(
      "Updated your live location share with Alex to 2 hours. They still have one share from you.",
    );
    // Negative controls: a first share, a one-time pin and a future trip are not replacements.
    const { grantId: _grant, currentExpiresAt: _end, ...first } = replacing;
    expect(locationPlanSentence([first], target, false)).toBe(
      "Share your live location with Alex for 2 hours? Tap Share live location to confirm, or Cancel.",
    );
    expect(locationPlanSentence([{ ...replacing, shareMode: "static_pin" as const }], target, true))
      .toBe("Sent your current location once to Alex. It does not update.");
    expect(locationPlanSentence([{ ...replacing, startsAt: "2026-12-20T09:00:00.000Z" }], target, true))
      .not.toContain("Updated");
    // A batch that mixes a replacement and a first share reads as two sentences.
    expect(locationReviewText([replacing, { ...first, planId: "p-b", personUserId: "u-bo", personDisplayLabel: "Bo" }],
      [...target, { label: "Bo", personUserId: "u-bo" }]).split("\n")).toHaveLength(3);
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

  it("formats set_duration end time with human-readable clock time instead of raw locale timestamps", () => {
    const nextEnd = new Date(Date.now() + 30 * 60_000).toISOString();
    const expectedClock = formatLocationClockTime(nextEnd);
    const sentence = locationPlanSentence(
      [
        {
          planId: "p-end-time",
          action: "set_duration",
          status: "executed",
          personUserId: "u-neelesh",
          personDisplayLabel: "Neelesh Meena",
          durationHours: 0.5,
          durationMode: "timed",
          nextExpiresAt: nextEnd,
        },
      ],
      [{ label: "Neelesh Meena", personUserId: "u-neelesh" }],
      true,
    );
    expect(sentence).toBe(
      `Changed the end time of your location share with Neelesh Meena until ${expectedClock}.`,
    );
    expect(sentence).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4},\s*\d{1,2}:\d{2}:\d{2}/);
  });

  it("normalizes out-of-order 3-action compound proposals and propagates share duration onto ask", () => {
    const normalized = normalizeCompoundLocationProposals([
      { id: "p-ask", action: "ask", people: ["Neelesh Meena"] },
      { id: "p-checkin", action: "nearby_check_in" },
      { id: "p-share", action: "share_live", people: ["Neelesh Meena"], durationHours: 0.25 },
    ]);
    expect(normalized.map((item) => item.action)).toEqual([
      "share_live",
      "ask",
      "nearby_check_in",
    ]);
    expect(normalized[1]?.durationHours).toBe(0.25);

    // Explicit ask duration is never overwritten by the share duration.
    const preserved = normalizeCompoundLocationProposals([
      { id: "p-ask", action: "ask", people: ["Neelesh Meena"], durationHours: 2 },
      { id: "p-share", action: "share_live", people: ["Neelesh Meena"], durationHours: 0.25 },
    ]);
    expect(preserved.map((item) => item.action)).toEqual(["share_live", "ask"]);
    expect(preserved[1]?.durationHours).toBe(2);
  });

  it.each([
    ["the same person", { people: ["Ankit"] }, {}, 1],
    ["no name on the request", {}, {}, 1],
    ["a Circle with the same name", { circles: ["Ankit"] }, {}, undefined],
    ["someone else", { people: ["Priya"] }, {}, undefined],
    ["a share that already has an end", { people: ["Ankit"] }, { endsAt: "2090-01-01T12:00:00Z" }, undefined],
    ["a share that runs until stopped", { people: ["Ankit"] }, { durationMode: "until_stopped" as const }, undefined],
  ])("gives the share the request's hour only for the same people: %s", (_case, asked, terms, hours) => {
    const [share] = normalizeCompoundLocationProposals([
      { id: "share", action: "share_live", people: ["Ankit"], ...terms },
      { id: "ask", action: "ask", durationHours: 1, ...asked },
    ]);
    expect(share?.durationHours).toBe(hours);
  });
});
