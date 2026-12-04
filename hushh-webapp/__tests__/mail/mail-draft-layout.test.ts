import { describe, expect, it } from "vitest";

import { layoutFlatReply, usableSavedDraft } from "@/lib/mail/mail-draft-text";

const words = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");

describe("a reply saved as one unbroken line", () => {
  it("is laid out as greeting, body and sign-off, the way the same reply reads when it is written today", () => {
    const flat = "Hi, Please find the revised accessibility checklist for the Willow prototype attached. Let me know if you need anything else. Best,";
    expect(layoutFlatReply(flat)).toBe(
      "Hi,\n\nPlease find the revised accessibility checklist for the Willow prototype attached. Let me know if you need anything else.\n\nBest,",
    );
  });

  it("separates a greeting with a name, and a sign-off with a name under it", () => {
    expect(layoutFlatReply("Hi Sharukhan, Thanks for the proof. Best regards, Sharu Khan")).toBe(
      "Hi Sharukhan,\n\nThanks for the proof.\n\nBest regards,\nSharu Khan",
    );
    expect(layoutFlatReply("Dear Mr. Khan, We confirm 40 copies. Kind regards,")).toBe("Dear Mr. Khan,\n\nWe confirm 40 copies.\n\nKind regards,");
  });

  it("lays out a greeting alone or a sign-off alone", () => {
    expect(layoutFlatReply("Hello team, The checklist is attached.")).toBe("Hello team,\n\nThe checklist is attached.");
    expect(layoutFlatReply("The checklist is attached. Thanks")).toBe("The checklist is attached.\n\nThanks");
  });

  it("changes only the spaces between the parts, never a word", () => {
    for (const flat of [
      "Hi, Please find it attached. Let me know if you need anything else. Best,",
      "Hi Sam, 45 days works. Regards, Sharu Khan",
      "Good morning, Noted! Cheers",
      "Hello there, Done. Thank you,",
    ]) expect(words(layoutFlatReply(flat))).toBe(words(flat));
  });

  it("leaves alone anything that already has a line break, or has no greeting or sign-off to separate", () => {
    for (const text of [
      "Hi,\nPlease find it attached. Best,",
      "Hi,\r\n\r\nThanks.",
      "Thirty days works for us.",
      "Hi please find the file, thanks.",
      "Thanks Sam for the file.",
      "",
    ]) expect(layoutFlatReply(text)).toBe(text);
  });
});

describe("a saved draft is laid out only when it was written before layout was enforced", () => {
  const flat = "Hi, Please find the checklist attached. Best,";
  const base = { to: "a@b.test", subject: "Re: S", cc: ["c@d.test"], replyAll: true };

  it("lays out an undated one-line draft and keeps everything else about it", () => {
    expect(usableSavedDraft({ ...base, body: flat })).toEqual({ ...base, body: "Hi,\n\nPlease find the checklist attached.\n\nBest," });
  });

  it("keeps a dated draft exactly as it is, even when it is one line", () => {
    const dated = { ...base, body: flat, draftedAt: "2026-12-04T10:00:00.000Z" };
    expect(usableSavedDraft(dated)).toBe(dated);
  });

  it("returns the same draft when there is nothing to lay out", () => {
    const paragraphs = { ...base, body: "Hi,\n\nThanks.\n\nBest," };
    const short = { ...base, body: "Fine." };
    expect(usableSavedDraft(paragraphs)).toBe(paragraphs);
    expect(usableSavedDraft(short)).toBe(short);
  });
});
