import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clearMessageDrafts: vi.fn(),
  clearPreVault: vi.fn(),
  clearPreVaultSensitive: vi.fn(),
  clearFinanceSetupDraft: vi.fn(),
  clearKaiNavTour: vi.fn(),
  clearRiaOnboardingDraft: vi.fn(),
  clearVaultMethodPrompt: vi.fn(),
  clearQuickUnlockTrust: vi.fn(),
  forgetLocationMemory: vi.fn(),
  forgetLocationRecipientKey: vi.fn(),
  clearDeviceVaultSecrets: vi.fn(),
  clearReleaseNotices: vi.fn(),
  clearLiveActivity: vi.fn(),
  clearLiveActivityNotice: vi.fn(),
}));

vi.mock("@/lib/services/messages-draft-service", () => ({
  MessagesDraftService: { clearForUser: mocks.clearMessageDrafts },
}));

vi.mock("@/lib/pkm/live-activity/live-activity-journal", () => ({
  clearLiveActivity: mocks.clearLiveActivity,
  clearLiveActivityNotice: mocks.clearLiveActivityNotice,
}));

vi.mock("@/lib/services/onboarding-local-service", () => ({
  OnboardingLocalService: { clearReleaseNotices: mocks.clearReleaseNotices },
}));

vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: { purgeUser: vi.fn().mockResolvedValue(undefined) },
  subscribeDurableOwnerReset: () => () => {},
}));

vi.mock("@/lib/one-location/encryption", () => ({
  forgetLocationRecipientKey: mocks.forgetLocationRecipientKey,
}));

vi.mock("@/lib/services/vault-bootstrap-service", () => ({
  VaultBootstrapService: {
    clearDeviceVaultSecretsForDeletedAccount: mocks.clearDeviceVaultSecrets,
  },
}));

// Mocked rather than exercised for real: location-grant-memory reaches
// encryption -> HushhKeychain, and this file mocks only @capacitor/core.
// location-grant-memory.test.ts owns the durable behaviour; this file owns the
// wiring. Both are needed — either alone passes while the other half is broken.
vi.mock("@/lib/one-location/location-grant-memory", () => ({
  forgetLocationMemory: mocks.forgetLocationMemory,
}));

vi.mock("@/lib/services/pre-vault-onboarding-service", () => ({
  PreVaultOnboardingService: { clear: mocks.clearPreVault },
}));

vi.mock("@/lib/services/pre-vault-sensitive-draft-service", () => ({
  PreVaultSensitiveDraftService: { clearForUser: mocks.clearPreVaultSensitive },
}));

vi.mock("@/lib/services/finance-setup-draft-service", () => ({
  FinanceSetupDraftService: { clear: mocks.clearFinanceSetupDraft },
}));

vi.mock("@/lib/services/finance-nav-tour-local-service", () => ({
  KaiNavTourLocalService: { clear: mocks.clearKaiNavTour },
}));

vi.mock("@/lib/services/ria-onboarding-draft-local-service", () => ({
  RiaOnboardingDraftLocalService: { clear: mocks.clearRiaOnboardingDraft },
}));

vi.mock("@/lib/services/vault-method-prompt-local-service", () => ({
  VaultMethodPromptLocalService: { clear: mocks.clearVaultMethodPrompt },
}));

vi.mock("@/lib/services/vault-quick-unlock-trust-local-service", () => ({
  VaultQuickUnlockTrustLocalService: { clear: mocks.clearQuickUnlockTrust },
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: vi.fn(() => ({})),
}));

import { isChatCardAnswered, markChatCardAnswered } from "@/lib/agent/chat-card-ledger";
import { UserLocalStateService } from "@/lib/services/user-local-state-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import { OneSetupCompletionHintService } from "@/lib/services/one-setup-completion-hint-service";

describe("UserLocalStateService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.clearMessageDrafts.mockResolvedValue(undefined);
    mocks.clearPreVault.mockResolvedValue(undefined);
    mocks.clearPreVaultSensitive.mockReturnValue(undefined);
    mocks.clearFinanceSetupDraft.mockResolvedValue(undefined);
    mocks.clearKaiNavTour.mockResolvedValue(undefined);
    mocks.clearRiaOnboardingDraft.mockResolvedValue(undefined);
    mocks.clearVaultMethodPrompt.mockResolvedValue(undefined);
    mocks.clearQuickUnlockTrust.mockResolvedValue(undefined);
  });

  it("clears all user-scoped local state, including RIA onboarding drafts", async () => {
    await UserLocalStateService.clearForUser("uid-1");

    expect(mocks.clearMessageDrafts).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearPreVault).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearPreVaultSensitive).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearFinanceSetupDraft).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearKaiNavTour).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearRiaOnboardingDraft).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearVaultMethodPrompt).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearQuickUnlockTrust).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearLiveActivity).toHaveBeenCalledWith("uid-1");
  });

  it("forgets sends on sign-out, and that an email stayed in Drafts only with the account", async () => {
    window.sessionStorage.setItem("mail_held_send:a", "{}");
    window.sessionStorage.setItem("mail_send_attempt:a", "{}");
    window.sessionStorage.setItem("other", "kept");
    window.localStorage.setItem("mail_waiting_send:1", JSON.stringify({ owner: "uid-1", due: 1 }));
    window.localStorage.setItem("mail_waiting_send:2", JSON.stringify({ owner: "uid-2", due: 1 }));
    await UserLocalStateService.clearForUser("uid-1");
    expect(Object.keys(window.sessionStorage)).toEqual(["other"]);
    expect(window.localStorage.getItem("mail_waiting_send:1")).not.toBeNull();
    await UserLocalStateService.clearForUser("uid-1", { deleteDurableReceipts: true });
    expect(window.localStorage.getItem("mail_waiting_send:1")).toBeNull();
    expect(window.localStorage.getItem("mail_waiting_send:2")).not.toBeNull();
    window.sessionStorage.clear();
  });

  it.each([["sign-out", undefined], ["Reset and deletion", { deleteDurableReceipts: true }]])(
    "clears the Feed page backfill marker on %s without affecting another user",
    async (_when, options) => {
      window.localStorage.setItem("hussh.feed.page.tried:uid-1", "2026-12-30");
      window.localStorage.setItem("hussh.feed.page.tried:uid-2", "2026-12-30");
      await UserLocalStateService.clearForUser("uid-1", options);
      expect(window.localStorage.getItem("hussh.feed.page.tried:uid-1")).toBeNull();
      expect(window.localStorage.getItem("hussh.feed.page.tried:uid-2")).toBe("2026-12-30");
    },
  );

  it("leaves no login chat card data in browser storage after sign-out", async () => {
    const { cardMemory } = await import("@/lib/secrets/login-card-memory");
    cardMemory("uid-1", "offer-save").write({ state: "saved", secretId: "sec_00000000000000a1", revision: 3 });
    cardMemory("uid-1", "offer-send").write({ state: "sent", shareId: "lsh_1", recipientId: "uid-ana", loginId: "sec_00000000000000a1", expiresAt: "", notified: true });
    window.localStorage.setItem("hussh:vault-login-card:uid-1:legacy-offer", JSON.stringify({ state: "saved" }));
    cardMemory("uid-2", "offer-save").write({ state: "saved", secretId: "sec_00000000000000a2", revision: 1 });

    await UserLocalStateService.clearForUser("uid-1");

    const left = Object.keys(window.localStorage).filter((key) => key.startsWith("hussh:vault-login-card"));
    expect(left).toEqual(["hussh:vault-login-cards:uid-2"]);
    window.localStorage.removeItem("hussh:vault-login-cards:uid-2");
  });

  it("forgets the remembered location grant and the sealed last-known fix", async () => {
    // These two records are the only user-scoped local state that describes
    // where a person physically was: a sealed coordinate kept for 24h and a
    // grant kept for 90d. Both were shipped with no caller for the function
    // that deletes them, so they outlived sign-out on a shared device.
    await UserLocalStateService.clearForUser("uid-1");

    expect(mocks.forgetLocationMemory).toHaveBeenCalledWith("uid-1");
  });

  it.each([["sign-out", undefined], ["Reset and deletion", { deleteDurableReceipts: true }]])(
    "forgets which chat cards were answered on %s", async (_when, options) => {
      markChatCardAnswered("uid-1", "card-1");
      markChatCardAnswered("uid-2", "card-1");
      await UserLocalStateService.clearForUser("uid-1", options);
      expect(isChatCardAnswered("uid-1", "card-1")).toBe(false);
      expect(Object.keys({ ...window.localStorage }).filter(key => key.includes("uid-1"))).toEqual([]);
      expect(isChatCardAnswered("uid-2", "card-1")).toBe(true);
    });

  it("still forgets location even when another cleanup rejects", async () => {
    // The settled batch swallows rejections, but only for work queued after
    // this point. Location teardown runs synchronously and ahead of it for
    // exactly this reason: an unrelated failure must not be able to leave a
    // coordinate behind.
    mocks.clearRiaOnboardingDraft.mockRejectedValue(new Error("storage full"));

    await UserLocalStateService.clearForUser("uid-1");

    expect(mocks.forgetLocationMemory).toHaveBeenCalledWith("uid-1");
  });

  it("clears the setup completion latch so onboarding can re-arm", async () => {
    // The completion latch is a sticky "onboarding dismissed" signal that is
    // NEVER cleared by a routine backend read — only by an explicit sign-out /
    // account reset through here. If this regresses, a reset user is wrongly
    // admitted and can never re-run onboarding on this device.
    OneSetupCompletionHintService.markResolved("uid-rearm");
    expect(OneSetupCompletionHintService.isResolved("uid-rearm")).toBe(true);

    await UserLocalStateService.clearForUser("uid-rearm");

    expect(OneSetupCompletionHintService.isResolved("uid-rearm")).toBe(false);
  });

  it("keeps device key material on sign-out cleanup", async () => {
    // clearForUser runs on every sign-out. The location private key and the
    // quick-unlock secret must survive it or the next unlock and in-flight
    // location grants break.
    await UserLocalStateService.clearForUser("uid-1");

    expect(mocks.forgetLocationRecipientKey).not.toHaveBeenCalled();
    expect(mocks.clearDeviceVaultSecrets).not.toHaveBeenCalled();
    expect(mocks.clearReleaseNotices).not.toHaveBeenCalled();
    expect(mocks.clearLiveActivityNotice).not.toHaveBeenCalled();
    expect(SecureDurableResourceService.purgeUser).not.toHaveBeenCalled();
  });

  it("removes durable receipt ciphertext only for confirmed Reset/delete and surfaces failed removal", async () => {
    await UserLocalStateService.clearForUser("uid-1", { deleteDurableReceipts: true });
    expect(SecureDurableResourceService.purgeUser).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearLiveActivityNotice).toHaveBeenCalledExactlyOnceWith("uid-1");
    vi.mocked(SecureDurableResourceService.purgeUser).mockRejectedValueOnce(new Error("device storage blocked"));
    await expect(UserLocalStateService.clearForUser("uid-1", { deleteDurableReceipts: true })).rejects.toThrow("encrypted device receipts");
    expect(mocks.forgetLocationMemory).toHaveBeenCalledTimes(2);
  });

  it("keeps account departure retryable when encrypted draft removal fails", async () => {
    mocks.clearMessageDrafts.mockRejectedValueOnce(new Error("draft storage blocked"));
    await expect(UserLocalStateService.clearForUser("uid-1", { deleteDurableReceipts: true }))
      .rejects.toThrow("message drafts");
    expect(SecureDurableResourceService.purgeUser).toHaveBeenCalledWith("uid-1");
    expect(mocks.clearQuickUnlockTrust).toHaveBeenCalledWith("uid-1");
    await expect(UserLocalStateService.clearForUser("uid-1", { deleteDurableReceipts: true }))
      .resolves.toBeUndefined();
    expect(mocks.clearMessageDrafts).toHaveBeenCalledTimes(2);
  });

  it("lets ordinary sign-out finish when draft cleanup must retry", async () => {
    mocks.clearMessageDrafts.mockRejectedValueOnce(new Error("draft storage blocked"));
    await expect(UserLocalStateService.clearForUser("uid-1")).resolves.toBeUndefined();
    expect(mocks.clearQuickUnlockTrust).toHaveBeenCalledWith("uid-1");
    expect(SecureDurableResourceService.purgeUser).not.toHaveBeenCalled();
  });

  it("removes the deleted account's Feed and Mail nudge keys only, and keeps them on sign-out", async () => {
    const feedKeys = (uid: string) => [
      `hushh:feed-sms-dismissed:${uid}`,
      `hushh:feed-cleared-through-id:${uid}`,
      `hushh:feed-cleared-at:${uid}`,
      `hushh:feed-sound-enabled:${uid}`,
      `hushh.mail_attention.v1.${uid}`,
    ];
    for (const key of [...feedKeys("uid-a"), ...feedKeys("uid-b")]) {
      window.localStorage.setItem(key, "1");
    }

    // Sign-out keeps the sound choice and device-only clears not yet on the server.
    await UserLocalStateService.clearForUser("uid-a");
    for (const key of feedKeys("uid-a")) expect(window.localStorage.getItem(key)).toBe("1");

    await UserLocalStateService.clearForUser("uid-a", { deleteDurableReceipts: true });
    for (const key of feedKeys("uid-a")) expect(window.localStorage.getItem(key)).toBeNull();
    for (const key of feedKeys("uid-b")) expect(window.localStorage.getItem(key)).toBe("1");
  });

  it("shows the Location introduction again after Reset or deletion, not after sign-out", async () => {
    const keys = ["one_location_onboarding_v2:user_1", "one_location_first_run_guide_v1:user_1"];
    for (const key of [...keys, "one_location_onboarding_v2:user_2"]) localStorage.setItem(key, "1");

    await UserLocalStateService.clearForUser("user_1");
    expect(keys.map((key) => localStorage.getItem(key))).toEqual(["1", "1"]);

    await UserLocalStateService.clearForUser("user_1", { deleteDurableReceipts: true });
    expect(keys.map((key) => localStorage.getItem(key))).toEqual([null, null]);
    expect(localStorage.getItem("one_location_onboarding_v2:user_2")).toBe("1");
  });

  it("removes the rest of the device key material when one store fails, and says so", async () => {
    mocks.forgetLocationRecipientKey.mockRejectedValue(new Error("idb blocked"));
    mocks.clearDeviceVaultSecrets.mockResolvedValue(undefined);

    await expect(
      UserLocalStateService.clearDeviceSecretsForDeletedAccount("uid-1"),
    ).resolves.toBe(false);

    expect(mocks.forgetLocationRecipientKey).toHaveBeenCalledWith("uid-1", expect.anything());
    expect(mocks.clearDeviceVaultSecrets).toHaveBeenCalledWith("uid-1", expect.anything());
    expect(mocks.clearReleaseNotices).toHaveBeenCalledWith("uid-1");
  });
});
