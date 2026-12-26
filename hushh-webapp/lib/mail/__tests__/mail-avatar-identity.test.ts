import { describe, expect, it } from "vitest";
import { mailAvatarIdentity, mailReceiverIdentity } from "../mail-avatar-identity";

describe("Mail avatar identity", () => {
  it.each([
    ["'[Dana Shaw]'", "dana@example.test", "DS"],
    ['"«Dee»"', "dee@example.test", "DE"],
    ["(!!!)", "d'angelo.smith@example.test", "DS"],
    ["neha.personal@example.test", null, "NP"],
    ["<dana@example.test>", null, "DA"],
    ["李", "li@example.test", "李"],
    ["", null, "?"],
  ])("cleans initials for %s", (name, email, expected) => {
    expect(mailAvatarIdentity(name, email).initials).toBe(expected);
  });

  it("binds the colour to the normalized address across sender and mailbox identities", () => {
    const email = "dana@example.test";
    const sender = mailAvatarIdentity("Dana Shaw", " DANA@EXAMPLE.TEST ");
    expect(sender.hue).toBe(mailAvatarIdentity("Dana", email).hue);
    expect(sender.hue).toBe(mailReceiverIdentity(undefined, email).hue);
    expect(sender.label).toContain("DANA@EXAMPLE.TEST");
    expect(sender.hue).not.toBe(mailReceiverIdentity(undefined, "neha.personal@example.com").hue);
  });

  it("selects the card's exact mailbox before the selected mailbox and never borrows its photo", () => {
    const first = { account: "one", address: "neha@hushh.ai", name: "Neha Shah", photoUrl: "https://lh3.googleusercontent.com/a/one" };
    const second = { account: "two", address: "neha.personal@example.com", name: null, photoUrl: "https://lh3.googleusercontent.com/a/two" };
    const origin = { account: "two", connection: "two-grant", address: second.address };
    expect(mailReceiverIdentity(undefined, first.address, first).photoUrl).toBe(first.photoUrl);
    expect(mailReceiverIdentity(origin, first.address, second).photoUrl).toBe(second.photoUrl);
    expect(mailReceiverIdentity(origin, first.address, first)).toMatchObject({ initials: "NP", photoUrl: null });
    expect(mailReceiverIdentity({ ...origin, address: first.address }, first.address, first).photoUrl).toBeNull();
    expect(mailReceiverIdentity({ ...origin, address: "" }, first.address, first).photoUrl).toBeNull();
  });
});
