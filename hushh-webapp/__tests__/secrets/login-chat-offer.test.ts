import { describe, expect, it } from "vitest";

import {
  forgetLoginCardPrefills,
  loginOfferFromTypedText,
  stageLoginCardPrefill,
  takeLoginCardPrefill,
} from "@/lib/secrets/login-chat-offer";

describe("a password typed into chat", () => {
  it("becomes a save card offer and never stays in the shown text", () => {
    const offer = loginOfferFromTypedText("my instagram password is Hunter22!");
    // Closing punctuation is not part of a password stated in prose (shared pattern rule).
    expect(offer).toMatchObject({ website: "instagram", password: "Hunter22", username: "" });
    expect(offer!.shownText).not.toContain("Hunter22");
  });

  it("reads the site and username from the rest of the message", () => {
    const offer = loginOfferFromTypedText("save my netflix.com login, email manish@example.com password: aaaa1111");
    expect(offer).toMatchObject({ website: "netflix.com", username: "manish@example.com", password: "aaaa1111" });
    expect(offer!.shownText).not.toContain("aaaa1111");
  });

  it("names the site from 'password for X'", () => {
    expect(loginOfferFromTypedText("password for spotify is Hunter22!")?.website).toBe("spotify");
  });

  it("leaves messages without a typed password to the normal guard", () => {
    expect(loginOfferFromTypedText("I want to save my Instagram password")).toBeNull();
    expect(loginOfferFromTypedText("what is a good password manager")).toBeNull();
  });
});

describe("the prefill hand-off", () => {
  it("is read once, by the same owner only", () => {
    stageLoginCardPrefill("offer-a", { ownerUserId: "uid-1", username: "u", password: "p" });
    expect(takeLoginCardPrefill("offer-a", "uid-2")).toBeNull();
    stageLoginCardPrefill("offer-b", { ownerUserId: "uid-1", username: "u", password: "p" });
    expect(takeLoginCardPrefill("offer-b", "uid-1")).toEqual({ username: "u", password: "p" });
    expect(takeLoginCardPrefill("offer-b", "uid-1")).toBeNull();
  });

  it("is dropped on sign-out", () => {
    stageLoginCardPrefill("offer-c", { ownerUserId: "uid-1", username: "u", password: "p" });
    forgetLoginCardPrefills();
    expect(takeLoginCardPrefill("offer-c", "uid-1")).toBeNull();
  });
});
