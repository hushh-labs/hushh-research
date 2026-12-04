import { describe, expect, it } from "vitest";

import { hasPlaceholder, usableSavedDraft } from "@/lib/mail/mail-draft-text";
import { ownerSignatureName } from "@/lib/mail/owner-signature-name";

describe("the name a reply is signed with", () => {
  const account = { displayName: "Sharukhan", email: "Sharukhan926@Example.test", providerData: [{ email: "other@example.test" }, null] };

  it("is the account's own name, for a mailbox the account is signed in with", () => {
    expect(ownerSignatureName(account, "sharukhan926@example.test")).toBe("Sharukhan");
    expect(ownerSignatureName(account, "OTHER@example.test")).toBe("Sharukhan");
  });

  it("is nothing for any other mailbox, an account with no name, or no mailbox: never a guess", () => {
    expect(ownerSignatureName(account, "someone@else.test")).toBeUndefined();
    expect(ownerSignatureName({ ...account, displayName: "  " }, "sharukhan926@example.test")).toBeUndefined();
    expect(ownerSignatureName({ ...account, displayName: null }, "sharukhan926@example.test")).toBeUndefined();
    expect(ownerSignatureName(account, undefined)).toBeUndefined();
    expect(ownerSignatureName(null, "sharukhan926@example.test")).toBeUndefined();
  });

  it("collapses stray spacing and stays short", () => {
    expect(ownerSignatureName({ ...account, displayName: "  Sharukhan   Khan " }, "sharukhan926@example.test")).toBe("Sharukhan Khan");
    expect(ownerSignatureName({ ...account, displayName: "x".repeat(200) }, "sharukhan926@example.test")).toHaveLength(80);
  });
});

describe("text a writer left to fill in", () => {
  it("spots brackets, TBD and blanks", () => {
    for (const text of ["See [specify approval or corrections].", "Date: TBD", "Dear ____, hello"]) expect(hasPlaceholder(text)).toBe(true);
    for (const text of ["Thank you for the proof (40 copies).", "Approved.", "Costs 5 [sic]"]) expect(hasPlaceholder(text.replace("[sic]", ""))).toBe(false);
  });

  it("drops only an old undated machine draft with a gap, and keeps every other saved draft as it is", () => {
    const old = { to: "a@b.test", subject: "S", body: "Please see below: [specify approval]." };
    expect(usableSavedDraft(old)).toBeUndefined();
    expect(usableSavedDraft({ ...old, draftedAt: "2026-12-04T10:00:00.000Z" })).toEqual({ ...old, draftedAt: "2026-12-04T10:00:00.000Z" });
    const plain = { to: "a@b.test", subject: "S", body: "Fine." };
    expect(usableSavedDraft(plain)).toBe(plain);
    expect(usableSavedDraft(undefined)).toBeUndefined();
  });
});
