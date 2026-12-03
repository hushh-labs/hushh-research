import { describe, expect, it } from "vitest";

import { readableEmailText } from "@/lib/mail/readable-email-text";

const TRACKING =
  "https://c.apple.com/r?v=2&a=1zldgxRYc2DtYV9mVx1rKVILY4S3XP4jfdSiAIA8JV%2F2maPsZmRai5pX06yMD58%2FWCLUwt7xApzOvDrLh09%2FAyiE5WB";

describe("an email as it is read", () => {
  it("drops a link that sits on a line of its own and keeps the words above it", () => {
    const shown = readableEmailText(`Give them a holiday they’ll love.\n\nShop gifts\n${TRACKING}\n\nGifts they’ll love.`);
    expect(shown).toBe("Give them a holiday they’ll love.\n\nShop gifts\n\nGifts they’ll love.");
    expect(shown).not.toContain("http");
  });

  it("keeps the label of a labelled link and shows only the site of a link inside a sentence", () => {
    const shown = readableEmailText(
      `[30 years on, UAE honours Rulers](https://url.khaleejtimes.com/v1/emailclick?q=YGEVZVtapueZHyVnl3.GAfrPvRzkLPNQM97)\nRead it at ${TRACKING}, then reply.`,
    );
    expect(shown).toBe("30 years on, UAE honours Rulers\nRead it at c.apple.com, then reply.");
  });

  it("leaves ordinary text, addresses and spacing the sender wrote alone", () => {
    const text = "Hi Maya,\n\nPlease confirm by 9 December.\nWrite to maya@example.test.\n\nThanks";
    expect(readableEmailText(text)).toBe(text);
  });

  it("collapses the blank runs a removed link leaves behind", () => {
    expect(readableEmailText(`One\n\n\n${TRACKING}\n\n\nTwo`)).toBe("One\n\nTwo");
  });
});
