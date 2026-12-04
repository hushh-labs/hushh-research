import { describe, expect, it } from "vitest";

import { readerWording } from "@/lib/mail/mail-card-text";

describe("card wording is addressed to the reader", () => {
  it("says you where a card said the owner", () => {
    expect(readerWording("Sharukhan asked the owner to send the revised checklist.")).toBe("Sharukhan asked you to send the revised checklist.");
    expect(readerWording("The vendor needs the owner to approve the quote.")).toBe("The vendor needs you to approve the quote.");
    expect(readerWording("A reply from the owner is due Friday.")).toBe("A reply from you is due Friday.");
    expect(readerWording("Send it to the owner's inbox.")).toBe("Send it to your inbox.");
    expect(readerWording("The owner promised the file. The owner's draft is ready.")).toBe("You promised the file. Your draft is ready.");
  });

  it("changes nothing else and tidies spacing", () => {
    expect(readerWording("  Maya promised   the logo.  ")).toBe("Maya promised the logo.");
    expect(readerWording("The ownership transfer is pending.")).toBe("The ownership transfer is pending.");
    expect(readerWording("")).toBe("");
  });
});
