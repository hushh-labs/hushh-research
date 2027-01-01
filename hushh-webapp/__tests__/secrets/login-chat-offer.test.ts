import { describe, expect, it, vi } from "vitest";

import { planSecretCaptures } from "@/lib/pkm/secret-span-guard";

import {
  forgetLoginCardPrefill,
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

  it("leaves a message with two passwords to the guard that omits every secret", () => {
    const text = ["my netflix password is ", "Fake-pass-42", " and my spotify password is ", "Other-pass-77"].join("");
    expect(loginOfferFromTypedText(text)).toBeNull();
    // The existing guard still sees both, so neither reaches One.
    expect(planSecretCaptures([text]).captures.map((capture) => capture.value)).toEqual(["Fake-pass-42", "Other-pass-77"]);
  });
});

describe("the ways people type a password into chat", () => {
  // Built from parts so no literal reads as a real credential.
  const pw = ["Fake", "-pass-", "42"].join("");
  const digits = ["123", "45"].join("");
  it.each([
    [`my instagram password is ${pw}`, pw, "instagram", ""],
    [`password for spotify is ${pw}`, pw, "spotify", ""],
    // The message in Akshat's screenshot.
    [`Hi I want to store my password for lenr.com as ${digits}`, digits, "lenr.com", ""],
    [`Hi I want to store my password for lenr.com as ${pw}`, pw, "lenr.com", ""],
    [`password for lenr.com: ${pw}`, pw, "lenr.com", ""],
    [`save my password as ${pw}`, pw, "", ""],
    [`save my netflix.com login, email maya@example.com, password: ${pw}`, pw, "netflix.com", "maya@example.com"],
    [`my netflix password was ${pw}`, pw, "netflix", ""],
  ])("keeps %j off chat and opens the card", (text, password, website, username) => {
    const offer = loginOfferFromTypedText(text);
    expect(offer).toMatchObject({ password, website, username });
    expect(offer!.shownText).not.toContain(password);
  });

  it.each([
    "I want to save my instagram password",
    "change the password as soon as you can",
    "what is a good password manager",
    "the password for the wifi is on the fridge",
    "how do I reset my password for lenr.com?",
  ])("leaves %j to One, since it holds no password", (text) => {
    expect(loginOfferFromTypedText(text)).toBeNull();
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

  it("is dropped when its card leaves", () => {
    stageLoginCardPrefill("offer-left", { ownerUserId: "uid-1", username: "", password: "pw-left-1" });
    forgetLoginCardPrefill("offer-left");
    expect(takeLoginCardPrefill("offer-left", "uid-1")).toBeNull();
  });

  it("prunes expired prefills whenever another is staged", () => {
    vi.useFakeTimers();
    try {
      stageLoginCardPrefill("offer-old", { ownerUserId: "uid-1", username: "", password: "pw-old-1" });
      vi.advanceTimersByTime(11 * 60 * 1_000);
      stageLoginCardPrefill("offer-new", { ownerUserId: "uid-1", username: "", password: "pw-new-1" });
      expect(takeLoginCardPrefill("offer-old", "uid-1")).toBeNull();
      expect(takeLoginCardPrefill("offer-new", "uid-1")?.password).toBe("pw-new-1");
    } finally {
      vi.useRealTimers();
    }
  });
});
