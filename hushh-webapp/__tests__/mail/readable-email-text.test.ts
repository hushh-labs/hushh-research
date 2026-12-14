import { describe, expect, it } from "vitest";

import { readableEmailText } from "@/lib/mail/readable-email-text";

describe("an email as it is read", () => {
  it("keeps every link whole, so it can be shown as a short link that still opens the full address", () => {
    const text = `Shop gifts\nhttps://c.apple.test/r?v=2&a=${"Zq7".repeat(14)}\n[Read it](https://url.khaleejtimes.test/v1/emailclick?q=${"Yg3".repeat(6)})`;
    expect(readableEmailText(text)).toBe(text);
  });

  it("leaves ordinary text, addresses and spacing the sender wrote alone", () => {
    const text = "Hi Maya,\n\nPlease confirm by 9 December.\nWrite to maya@example.test.\n\nThanks";
    expect(readableEmailText(text)).toBe(text);
  });

  it("tidies line endings and trailing spaces, and collapses blank runs", () => {
    expect(readableEmailText("One  \r\n\r\n\r\n\r\nTwo \t\r\n")).toBe("One\n\nTwo");
  });
});
