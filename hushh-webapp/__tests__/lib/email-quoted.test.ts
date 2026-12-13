import { describe, expect, it } from "vitest";

import { isLongMail, splitQuotedHistory } from "@/lib/mail/email-quoted";

describe("quoted history in an email", () => {
  it("folds an attribution line and the quoted lines under it", () => {
    const { fresh, quoted } = splitQuotedHistory(
      [
        "Thanks, I will send the invoice today.",
        "",
        "On Thu, 6 Nov 2026 at 10:00, Akshat <akshat@example.com> wrote:",
        "> Please send the October invoice.",
        "> Also the timesheet.",
      ].join("\n"),
    );
    expect(fresh).toBe("Thanks, I will send the invoice today.");
    expect(quoted).toBe("Please send the October invoice.\nAlso the timesheet.");
  });

  it("reads an attribution that wraps onto a second line", () => {
    const { fresh, quoted } = splitQuotedHistory(
      ["Done.", "", "On Thu, 6 Nov 2026 at 10:00, Akshat Kumar <akshat@example.com>", "wrote:", "> Is it done?"].join("\n"),
    );
    expect(fresh).toBe("Done.");
    expect(quoted).toBe("Is it done?");
  });

  it("never hides an inline reply written between the quoted lines", () => {
    const text = ["On Thu, Akshat wrote:", "> Is the invoice ready?", "Yes, it is ready.", "> And the timesheet?", "Attached."].join("\n");
    expect(splitQuotedHistory(text)).toEqual({ fresh: text, quoted: null });
  });

  it("folds a forwarded or original-message block", () => {
    const { fresh, quoted } = splitQuotedHistory(
      ["See below.", "", "-----Original Message-----", "From: Dana", "Sent: Monday", "Please call me."].join("\n"),
    );
    expect(fresh).toBe("See below.");
    expect(quoted).toContain("Please call me.");
  });

  it("folds an Outlook header block", () => {
    const { fresh, quoted } = splitQuotedHistory(
      ["Got it.", "", "From: Dana <d@example.com>", "Sent: Monday, 7 December 2026 9:00", "To: me", "Subject: Call", "", "Ring me."].join("\n"),
    );
    expect(fresh).toBe("Got it.");
    expect(quoted).toContain("Ring me.");
  });

  it("folds a quoted block that has no attribution line", () => {
    const { fresh, quoted } = splitQuotedHistory(["Agreed.", "> Shall we go ahead?"].join("\n"));
    expect(fresh).toBe("Agreed.");
    expect(quoted).toBe("Shall we go ahead?");
  });

  it("leaves a mail with no history alone", () => {
    const text = "Hello,\n\nPlease see https://example.com/a and reply.\n\nThanks";
    expect(splitQuotedHistory(text)).toEqual({ fresh: text, quoted: null });
  });

  it("does not split a mail that is only history", () => {
    const text = "> only quoted\n> lines";
    expect(splitQuotedHistory(text)).toEqual({ fresh: text, quoted: null });
  });

  it("calls a mail long by its length or its lines", () => {
    expect(isLongMail("short")).toBe(false);
    expect(isLongMail("x".repeat(901))).toBe(true);
    expect(isLongMail(Array.from({ length: 20 }, (_, n) => `line ${n}`).join("\n"))).toBe(true);
  });
});
