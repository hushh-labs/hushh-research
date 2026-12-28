import { describe, expect, it } from "vitest";

import { attachmentDoubt, documentDoubt, greetingDoubt, unanswered, type MissingPerson } from "@/lib/mail/mail-send-doubts";

const to = "alex.example@example.com";
const file = { id: "a", name: "plan.pdf", mime: "application/pdf", size: 1, sha256: "b" };

describe("the person the greeting names", () => {
  it.each([
    ["Hi Alex,", {}],
    ["Dear Ms Example,\n\nHello", {}],
    ["Hi Alex and Lee,", { cc: ["lee@example.com"] }],
    ["Hi Sam,", { to: "samantha@example.com" }],
    ["Hi Samantha,", { to: "sam.r@example.com" }],
    ["Hi Jordan,", { to: "j.rivera@example.com" }],
    ["Hi Jordan,", { to: "info@example.com" }],
    ["Hi José,", { to: "jose@example.com" }],
    ["Hi all,", {}],
    ["Dear Sir or Madam,", {}],
    ["Hi, are you free on Friday?", {}],
    ["Hi there", {}],
    ["The small hall works.", {}],
  ])("%s fits", (body, more) => expect(greetingDoubt({ to, body, ...more })).toBe(""));

  it("is asked about when nobody on the email could be them", () => {
    expect(greetingDoubt({ to, body: "Hi Jordan," })).toBe("The greeting names Jordan, who is not in To or Cc.");
    expect(greetingDoubt({ to, body: "Hi Alex and Jordan Rivera,\n" })).toContain("Jordan Rivera");
  });

  it("is the owner on a note to themselves, and only there", () => {
    const owner = { name: "Jordan Rivera", address: "jr77@example.com" };
    expect(greetingDoubt({ to: "JR77@example.com", body: "Hi Jordan," }, owner)).toBe("");
    expect(greetingDoubt({ to, body: "Hi Jordan," }, owner)).toContain("Jordan");
    expect(greetingDoubt({ to: owner.address, body: "Hi Morgan," }, owner)).toContain("Morgan");
  });

  it("is asked about when they are only in Bcc", () => {
    expect(greetingDoubt({ to, bcc: ["jordan@example.com"], body: "Hello Jordan," })).toBe("The greeting names Jordan, who is only in Bcc.");
  });
});

describe("a question about a missing address", () => {
  const ask = (field: MissingPerson["field"], name: string): MissingPerson => ({ field, name, question: `${field} ${name}` });
  const left = (missing: MissingPerson[], on: Partial<Record<MissingPerson["field"], string[]>>) =>
    unanswered(missing, { to: [], cc: [], bcc: [], ...on }).map(({ question }) => question);

  it("stays while only another field has an address", () => {
    expect(left([ask("bcc", "Lee")], { to: ["lee@example.com"] })).toEqual(["bcc Lee"]);
    expect(left([ask("bcc", "")], { to: ["sam@example.com"] })).toEqual(["bcc "]);
    expect(left([ask("bcc", "Lee")], { to: ["sam@example.com"], bcc: ["lee@example.com"] })).toEqual([]);
  });

  it("is answered for one person at a time", () => {
    const both = [ask("to", "Lee Rivera"), ask("to", "Jordan Rivera")];
    expect(left(both, { to: ["jordan.rivera@example.com"] })).toEqual(["to Lee Rivera"]);
    expect(left(both, { to: ["jordan@example.com", "lee@example.com"] })).toEqual([]);
    expect(left([ask("to", ""), ask("to", "Lee")], { to: ["lee@example.com"] })).toEqual(["to "]);
  });

  it("stays when the address does not say it is theirs", () => {
    expect(left([ask("to", "Lee")], { to: ["sam@example.com"] })).toEqual(["to Lee"]);
    expect(left([ask("to", "Lee")], { to: ["info@example.com"] })).toEqual(["to Lee"]);
  });
});

describe("a file that is another kind of document than the subject", () => {
  const named = (...names: string[]) => names.map((name) => ({ ...file, name }));
  it.each([
    ["Invoice for December", ["Jane_Resume.pdf"]],
    ["My résumé", ["invoice-2024.pdf"]],
    ["Re: Employment contract", ["JaneDoePassport.jpg"]],
    ["Invoice 42", ["resume.pdf", "contract.docx"]],
    ["Onboarding for Monday", ["Finance_Q3.xlsx"]],
  ])("%s with %s", (subject, names) => expect(documentDoubt({ subject, attachments: named(...names) })).toMatch(/^The subject is about .+ but the files? looks? like /));
  it.each([
    ["Invoice for December", ["Invoice.pdf"]],
    ["Invoice for December", ["scan 001.pdf"]],
    ["Invoice for December", ["resume.pdf", "scan.pdf"]],
    ["Invoice for December", ["resume.pdf", "invoice.pdf"]],
    ["Invoice for resume writing", ["contract.pdf"]],
    ["Invoice", ["receipt.pdf"]],
    ["Resume the project on Monday", ["invoice.pdf"]],
    ["Hello", ["resume.pdf"]],
    ["Onboarding for Monday", ["contract.pdf"]],
    ["Onboarding for Monday", ["passport.jpg", "finance.xlsx"]],
    ["Finance team onboarding", ["finance.xlsx"]],
    ["Onboarding for Monday", ["Onboarding budget.xlsx"]],
    ["Invoice", []],
  ])("says nothing for %s with %s", (subject, names) => expect(documentDoubt({ subject, attachments: named(...names) })).toBe(""));
});

describe("a file the words promise", () => {
  it.each(["Please see attached.", "I have attached the plan.", "The invoice is enclosed."])("%s", (body) => {
    expect(attachmentDoubt({ to, body })).toContain("no file is attached");
    expect(attachmentDoubt({ to, body, attachments: [file] })).toBe("");
  });
  it.each(["Thanks for the plan you attached.", "Your attachment did not open.", "There is no attachment.", "See you on Friday."])("is not one in: %s", (body) =>
    expect(attachmentDoubt({ to, body })).toBe(""));
});
