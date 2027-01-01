// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

// The device-key wrap is covered by the One Location tests; here it passes the AES key through.
vi.mock("@/lib/one-location/encryption", () => {
  class RecipientPayloadKeyUnavailableError extends Error {}
  return {
    RecipientPayloadKeyUnavailableError,
    sealRecipientPayload: vi.fn(async ({ bytes, context, recipientKeyId }) => ({
      algorithm: "ECDH-P256-AES256-GCM",
      recipientKeyId,
      ciphertext: Buffer.from(bytes).toString("base64"),
      iv: "", senderEphemeralPublicKeyJwk: {}, context,
    })),
    openRecipientPayload: vi.fn(async ({ envelope, context }) => {
      if (envelope.context !== context) throw new Error("context mismatch");
      return new Uint8Array(Buffer.from(envelope.ciphertext, "base64")).buffer;
    }),
  };
});

import {
  isLoginShareNotice,
  loginShareNotice,
  loginSharePreview,
  newLoginShareId,
  openLoginShare,
  parseLoginShareNotice,
  sealLoginShare,
  sharedLoginFields,
  timeLeftLabel,
  websiteName,
  websiteOriginFrom,
  type SealedLoginShareRecord,
} from "@/lib/secrets/login-share";

const recipient = { userId: "chris", keyId: "olrk_1", publicKeyJwk: { kty: "EC", crv: "P-256", x: "a", y: "b" } };
const fields = { label: "Netflix", username: "manish@example.com", password: "hunter2!", website: "https://netflix.com" };

async function sealed(minutes = 10) {
  const shareId = newLoginShareId();
  const upload = await sealLoginShare({
    shareId, secretId: "sec_00000000000000a1", ownerUserId: "manish", recipient, fields, labelHint: "Netflix", minutes,
  });
  const record: SealedLoginShareRecord = { ...upload, owner_user_id: "manish" } as unknown as SealedLoginShareRecord;
  return { upload, record };
}

describe("login share sealing", () => {
  it("uploads only ciphertext, one view and the chosen timer", async () => {
    const { upload } = await sealed(30);
    const wire = JSON.stringify(upload);
    expect(wire).not.toContain("hunter2!");
    expect(wire).not.toContain("manish@example.com");
    expect(upload).toMatchObject({ share_mode: "named_connection", recipient_user_id: "chris", max_views: 1, expires_in_minutes: 30 });
  });

  it("opens for the named recipient", async () => {
    const { record } = await sealed();
    await expect(openLoginShare({ userId: "chris", record })).resolves.toMatchObject({ username: fields.username, password: fields.password });
  });

  it("refuses anyone else and any tampering", async () => {
    const { record } = await sealed();
    await expect(openLoginShare({ userId: "mallory", record })).rejects.toThrow();
    const flipped = Buffer.from(record.ciphertext_b64!, "base64");
    flipped[0] ^= 1;
    await expect(openLoginShare({ userId: "chris", record: { ...record, ciphertext_b64: flipped.toString("base64") } }))
      .rejects.toMatchObject({ code: "LOGIN_SHARE_TAMPERED" });
    await expect(openLoginShare({ userId: "chris", record: { ...record, owner_user_id: "eve" } }))
      .rejects.toMatchObject({ code: "LOGIN_SHARE_TAMPERED" });
  });

  it("never sends a login's notes or authenticator key", async () => {
    const login = {
      label: "Netflix", username: "manish@example.com", password: "hunter2!", boundOrigins: ["https://netflix.com"],
      notes: "recovery answer: blue whale", totpSecret: "A".repeat(16), staySignedInEnabled: false,
    };
    const picked = sharedLoginFields("Netflix", login);
    expect(Object.keys(picked).sort()).toEqual(["label", "password", "username", "website"]);
    const upload = await sealLoginShare({
      shareId: newLoginShareId(), secretId: "sec_00000000000000a1", ownerUserId: "manish", recipient, fields: picked, labelHint: "Netflix", minutes: 10,
    });
    const record = { ...upload, owner_user_id: "manish" } as unknown as SealedLoginShareRecord;
    const opened = await openLoginShare({ userId: "chris", record });
    expect(JSON.stringify(opened)).not.toContain("blue whale");
    expect(JSON.stringify(opened)).not.toContain("A".repeat(16));
    expect(opened).not.toHaveProperty("notes");
  });

  it("will not share to yourself", async () => {
    await expect(sealLoginShare({
      shareId: newLoginShareId(), secretId: "sec_00000000000000a1", ownerUserId: "chris", recipient, fields, labelHint: "x", minutes: 10,
    })).rejects.toMatchObject({ code: "LOGIN_SHARE_SELF" });
  });
});

describe("login share notice", () => {
  it("round-trips a pointer and never the login", () => {
    const shareId = newLoginShareId();
    const text = loginShareNotice({ shareId, label: "Netflix", expiresAt: "2026-12-29T10:00:00.000Z" });
    expect(isLoginShareNotice(text)).toBe(true);
    expect(parseLoginShareNotice(text)).toEqual({ shareId, label: "Netflix", expiresAt: "2026-12-29T10:00:00.000Z" });
    expect(loginSharePreview(text)).toBe("Shared login");
    expect(parseLoginShareNotice('hushh-login-share:v1:{"shareId":"nope","label":"x","expiresAt":"2026-12-29"}')).toBeNull();
    expect(loginSharePreview("hello")).toBeNull();
  });
});

describe("formatting", () => {
  it("time left", () => {
    const now = Date.parse("2026-12-29T10:00:00Z");
    expect(timeLeftLabel("2026-12-29T10:09:10Z", now)).toBe("10 min left");
    expect(timeLeftLabel("2026-12-30T10:00:00Z", now)).toBe("24 hr left");
    expect(timeLeftLabel("2026-12-29T09:59:00Z", now)).toBe("Expired");
  });

  it("website origin", () => {
    expect(websiteOriginFrom("netflix.com")).toBe("https://netflix.com");
    expect(websiteOriginFrom("http://netflix.com")).toBeNull();
    expect(websiteOriginFrom("https://user:pw@netflix.com")).toBeNull();
    expect(websiteOriginFrom("not a site")).toBeNull();
    expect(websiteName("https://www.netflix.com")).toBe("netflix.com");
  });
});

describe("the save card's website", () => {
  it("turns a bare site name into a real address, and keeps a full address", async () => {
    const { suggestedWebsite } = await import("@/lib/secrets/login-share");
    expect(suggestedWebsite("instagram")).toBe("instagram.com");
    expect(suggestedWebsite("Instagram")).toBe("instagram.com");
    expect(suggestedWebsite("netflix.com")).toBe("netflix.com");
    expect(suggestedWebsite("https://accounts.google.com")).toBe("https://accounts.google.com");
    expect(suggestedWebsite("my bank")).toBe("my bank");
    expect(suggestedWebsite("")).toBe("");
  });

  it("says why a login can't be saved yet, and what to do", async () => {
    const { loginSaveBlocker } = await import("@/lib/secrets/login-share");
    const ok = { website: "instagram.com", username: "", password: "pw-1234" };
    expect(loginSaveBlocker(ok)).toBeNull();
    expect(loginSaveBlocker({ ...ok, website: "" })).toBe("Add the website, like netflix.com.");
    expect(loginSaveBlocker({ ...ok, website: "instagram" })).toBe("Use the full website, like instagram.com.");
    expect(loginSaveBlocker({ ...ok, website: "my bank" })).toBe("Use the full website, like netflix.com.");
    expect(loginSaveBlocker({ ...ok, website: "http://instagram.com" })).toBe("Use the secure https:// address.");
    expect(loginSaveBlocker({ ...ok, password: "" })).toBe("Add the password.");
  });
});
