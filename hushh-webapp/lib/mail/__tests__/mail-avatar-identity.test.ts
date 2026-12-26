import { describe, expect, it } from "vitest";
import { mailAvatarIdentity, mailReceiverIdentity } from "../mail-avatar-identity";

describe("Mail avatar identity", () => {
  it.each([
    ["'[Dana Shaw]'", "dana@example.test", "D"],
    ['"«Dee»"', "dee@example.test", "D"],
    ["(!!!)", "d'angelo.smith@example.test", "D"],
    ["neha.personal@example.test", null, "N"],
    ["<dana@example.test>", null, "D"],
    ["Élodie <sender@example.test>", null, "É"],
    ["शारदा", null, "शा"],
    ["ß", null, "S"],
    ["李", "li@example.test", "李"],
    ["", null, "?"],
  ])("uses one initial for %s", (name, email, expected) => {
    expect(mailAvatarIdentity(name, email).initials).toBe(expected);
  });

  it("uses the local part when the display value repeats the address in another case", () => {
    expect(mailAvatarIdentity("DANA@EXAMPLE.TEST", "dana@example.test")).toMatchObject({
      initials: "D",
      label: "dana · dana@example.test",
    });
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
    expect(mailReceiverIdentity(origin, first.address, first)).toMatchObject({ initials: "N", photoUrl: null });
    expect(mailReceiverIdentity({ ...origin, address: first.address }, first.address, first).photoUrl).toBeNull();
    expect(mailReceiverIdentity({ ...origin, address: "" }, first.address, first).photoUrl).toBeNull();
  });
});
