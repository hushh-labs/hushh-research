"use client";

import { beginDeviceKeyRemoval, type DeviceKeyRemoval } from "@/lib/services/device-key-fence";
import { forgetChatCardLedger } from "@/lib/agent/chat-card-ledger";
import { forgetMailAttentionDismissals } from "@/lib/agent/mail-attention-dismissals";
import { forgetAttendingAll } from "@/lib/calendar/calendar-attend-both";
import { forgetKeptReminderChoices } from "@/lib/calendar/calendar-reminders";
import { forgetSends } from "@/lib/mail/mail-send-attempts";
import { MessagesDraftService } from "@/lib/services/messages-draft-service";
import { forgetFeedDeviceState } from "@/lib/feed/feed-clear-watermark";
import { forgetFeedPageBackfillState } from "@/lib/feed/feed-page-backfill";
import { forgetVaultLoginCards } from "@/lib/secrets/login-card-memory";
import { forgetLoginCardPrefills } from "@/lib/secrets/login-chat-offer";
import { forgetLocationOnboarding } from "@/lib/one-location/onboarding-storage";
import { forgetLocationMemory } from "@/lib/one-location/location-grant-memory";
import { KaiNavTourLocalService } from "@/lib/services/finance-nav-tour-local-service";
import { CapabilityTourService } from "@/lib/services/capability-tour-service";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";
import { OneSetupCompletionHintService } from "@/lib/services/one-setup-completion-hint-service";
import { deleteOwnerPodRecords } from "@/lib/services/owner-pod-storage";
import { PreVaultOnboardingService } from "@/lib/services/pre-vault-onboarding-service";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { FinanceSetupDraftService } from "@/lib/services/finance-setup-draft-service";
import { KycIdentityProfileDraftService } from "@/lib/services/kyc-identity-profile-pkm-service";
import { RiaOnboardingDraftLocalService } from "@/lib/services/ria-onboarding-draft-local-service";
import { RiaOnboardingStatusLocalService } from "@/lib/services/ria-onboarding-status-local-service";
import { VaultMethodPromptLocalService } from "@/lib/services/vault-method-prompt-local-service";
import { VaultQuickUnlockTrustLocalService } from "@/lib/services/vault-quick-unlock-trust-local-service";

/**
 * Centralized cleanup for user-scoped local state.
 *
 * Goal:
 * - Ensure deleted accounts leave no user-scoped onboarding/tour/prompt state
 *   in Capacitor Preferences/local fallbacks.
 * - Keep normal multi-account sign-in isolation by user-id scoping.
 */
export class UserLocalStateService {
  /**
   * Remove device-held key material that only a deleted or reset account may
   * lose: the One Location private key and the native vault quick-unlock secret.
   * Never called on sign-out, where both must survive for the next unlock. Never
   * throws, because the erasure it follows has already committed. Returns false
   * when something is still on the device.
   */
  static async clearDeviceSecretsForDeletedAccount(
    userId: string,
    removal: DeviceKeyRemoval = beginDeviceKeyRemoval(userId),
  ): Promise<boolean> {
    if (!userId) return true;
    const results = await Promise.allSettled([
      import("@/lib/one-location/sms-alarm-state").then(({ forgetSmsAlarms }) => forgetSmsAlarms(userId)),
      import("@capacitor/core").then(async ({ Capacitor }) => {
        if (!Capacitor.isNativePlatform()) return;
        const { HushhNotifications } = await import("@/lib/capacitor");
        await HushhNotifications.clearNotificationKey({ userId, deleteAlarmReceipts: true });
      }),
      import("@/lib/services/onboarding-local-service").then(({ OnboardingLocalService }) =>
        OnboardingLocalService.clearReleaseNotices(userId),
      ),
      import("@/lib/one-location/encryption").then(({ forgetLocationRecipientKey }) =>
        forgetLocationRecipientKey(userId, removal),
      ),
      import("@/lib/services/vault-bootstrap-service").then(({ VaultBootstrapService }) =>
        VaultBootstrapService.clearDeviceVaultSecretsForDeletedAccount(userId, removal),
      ),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        console.warn("[UserLocalStateService] Failed clearing deleted-account device secrets:", result.reason);
      }
    }
    return results.every((result) => result.status === "fulfilled");
  }

  static async clearForUser(userId: string, options: { deleteDurableReceipts?: boolean } = {}): Promise<void> {
    if (!userId) return;
    // The encrypted chat keeps the record, so the next sign-in still knows.
    forgetChatCardLedger(userId);
    forgetFeedPageBackfillState(userId);
    // Login chat cards keep outcomes only, and even those leave with the account.
    forgetVaultLoginCards(userId);
    forgetLoginCardPrefills();
    forgetSends(userId, { deleted: options.deleteDurableReceipts });
    const messageDraftCleanup = MessagesDraftService.clearForUser(userId);
    void messageDraftCleanup.catch(() => undefined);

    // Confirmed Reset/delete only; ordinary sign-out/disconnect retains saved
    // receipts. Purge also fences old writes and removes pending PKM jobs.
    const { clearMarkdownMemory } = await import("@/lib/pkm/markdown-memory");
    const { clearCachedGmailReceipts } = await import("@/lib/profile/gmail-receipts-cache");
    const { clearLiveActivity, clearLiveActivityNotice } = await import("@/lib/pkm/live-activity/live-activity-journal");
    const { clearAgentActionLog } = await import("@/lib/agent/agent-action-log-store");
    const { clearAgentChatHistoryCache } = await import("@/lib/agent/agent-chat-history-cache");
    const { clearFilesCache } = await import("@/lib/files/files-cache");
    const { purgeEncryptedOwnerUiRecords } = await import("@/lib/storage/encrypted-owner-ui-cache");
    clearMarkdownMemory(userId);
    clearCachedGmailReceipts(userId);
    clearLiveActivity(userId);
    clearAgentActionLog(userId);
    clearAgentChatHistoryCache(userId, { includeDevice: true });
    clearFilesCache(userId, { includeDevice: true });
    const { SecureDurableResourceService } = await import("./secure-durable-resource-service");
    let receiptPurgeError: unknown;
    if (options.deleteDurableReceipts) {
      try { await SecureDurableResourceService.purgeUser(userId); } catch (error) { receiptPurgeError = error; }
      // The account's Feed is gone on the server too. Sign-out keeps the sound
      // choice and any device-only clear not yet copied to the server.
      forgetFeedDeviceState(userId);
      // Chat Mail nudge choices are opaque keys and times; like Feed's, they
      // survive sign-out and leave with Reset or deletion.
      forgetMailAttentionDismissals(userId);
      forgetKeptReminderChoices(userId);
      forgetAttendingAll(userId);
      // The deleted owner's id must not stay on the device; sign-out keeps the seen notice.
      clearLiveActivityNotice(userId);
      // Sign-out keeps the seen introduction; a fresh account starts with it.
      forgetLocationOnboarding(userId);
    }

    OneSetupCompletionHintService.clear(userId);
    PreVaultSensitiveDraftService.clearForUser(userId);
    KycIdentityProfileDraftService.clear(userId);
    // The sealed last-known coordinate (24h retention) and the remembered
    // grant (90d) are the only user-scoped records here that describe where a
    // person physically was, so they are the ones that most need to leave with
    // them. Synchronous, and deliberately not in the settled batch below: this
    // is two `removeItem` calls that already swallow their own failures, and an
    // unrelated rejection must not be able to skip it.
    forgetLocationMemory(userId);

    const tasks: [Promise<unknown>, ...Promise<unknown>[]] = [
      messageDraftCleanup,
      purgeEncryptedOwnerUiRecords(userId),
      DeviceResourceCacheService.invalidateResourcePrefix(userId, ""),
      deleteOwnerPodRecords(userId),
      PreVaultOnboardingService.clear(userId),
      FinanceSetupDraftService.clear(userId),
      CapabilityTourService.clear(userId),
      KaiNavTourLocalService.clear(userId),
      RiaOnboardingDraftLocalService.clear(userId),
      RiaOnboardingStatusLocalService.clear(userId),
      VaultMethodPromptLocalService.clear(userId),
      VaultQuickUnlockTrustLocalService.clear(userId),
    ];

    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === "rejected") {
        console.warn("[UserLocalStateService] Failed clearing user-scoped local state:", result.reason);
      }
    }
    if (receiptPurgeError) throw new Error("Account reset completed, but encrypted device receipts couldn't be removed. Clear this device's app storage before using it again.");
    if (options.deleteDurableReceipts && results[0].status === "rejected") {
      throw new Error("Your message drafts couldn't be removed. Try again before starting fresh.");
    }
  }
}
