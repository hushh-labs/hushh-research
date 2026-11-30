import { describe, expect, it } from "vitest";
import {
  locationChoiceFromReply,
  locationDurationReply,
  locationReviewDecision,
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
});
