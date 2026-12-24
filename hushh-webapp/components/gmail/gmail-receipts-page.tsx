"use client";

import { MAX_MAIL_ACCOUNTS, useMailOnScreen, usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { MailFollowupsScreen, type MailDraftRequest } from "./mail-followups-screen";
import { PrivateMailConnectRefusal, PrivateMailState } from "./private-mail-state";
import { usePrivateMailboxConnect } from "./use-private-mailbox-connect";
import { disconnectPrivateMailAccount } from "@/lib/services/private-google-connections";
import { MailHero } from "./mail-hero";
import { PrivateMailOverview, type PrivateDraftRequest } from "./private-mail-overview";
import { ownerUsesPrivateConnectorCustody, rememberPrivateConnectorCustody } from '@/lib/one/connector-custody';
import { connectGoogleConnector, connectRefusalMessage } from '@/lib/one/google-native-connect';
import { requestGoogleConnectorPhoneHandoff } from '@/lib/one/google-connector-intent';
import { useGoogleConnectorTransitionReview } from '@/components/connections/google-connector-transition-review';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { usePathname } from "next/navigation";
import { Loader2 } from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { ownerSignatureName } from "@/lib/mail/owner-signature-name";
import { captureProductAttempt } from "@/lib/observability/product-activity-client";

import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { AgentHeaderIcon, PageHeader } from "@/components/app-ui/page-sections";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { KycAgentIcon } from "@/components/icons/agents";
import GmailInformationRequestsSection from "@/components/gmail/gmail-information-requests-section";
import { CacheService } from "@/lib/services/cache-service";
import { MailReceiptResourceService } from "@/lib/services/mail-receipt-resource-service";
import { receiptStoreVersion } from "@/lib/mail/receipt-store";
import { GmailVerificationOnboarding } from "@/components/gmail/gmail-verification-onboarding";
import {
  GmailWorkspaceNavigation,
  GmailWorkspacePanels,
  gmailWorkspaceTab,
  type GmailWorkspace,
} from "@/components/gmail/gmail-workspace-navigation";
import { MailConnectionStatus } from "@/components/gmail/mail-kyc-connect-entry";
import { useMailSignInMeasurement } from "@/components/gmail/use-mail-sign-in-measurement";
import { NativeMailRoute, NativeMailReactOnly, type MailNativeSection } from "@/components/gmail/native-mail-workspace";
import { MailBriefSections } from "@/components/gmail/mail-brief";
import { MailWhySheet, type WhyTarget } from "@/components/gmail/mail-brief-why";
import type { DraftRequest } from "@/components/gmail/mail-brief";
import { MailFollowupsEntry } from "@/components/gmail/mail-followups-entry";
import { MailFollowups } from "@/components/gmail/mail-followups";
import { MailHeader } from "@/components/gmail/mail-header";
import { MailManageMailboxes } from "@/components/gmail/mail-manage-mailboxes";
import briefStyles from "@/components/gmail/mail-brief.module.css";
import { MailOverviewError } from "@/lib/mail/mail-overview-client";
import { prepareMessageAhead } from "@/lib/mail/prepared-message";
import { prepareReply, prepareReplyAhead } from "@/lib/mail/prepared-reply";
import { mailReplyFailureCopy } from "@/lib/mail/mail-overview-copy";
import { useMailBrief } from "@/lib/mail/use-mail-brief";
import { SetupCompletionFooter } from "@/components/onboarding/setup/setup-completion-footer";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { SurfaceStack } from "@/components/app-ui/surfaces";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { MailActionButton as Button } from "./mail-action-button";
import mailStyles from "./mail-workspace.module.css";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { roleSolid } from "@hushh/morphy/tokens/semantic-roles";
import { withDeadline } from "@/lib/utils/with-deadline";
import { useAuth } from "@/hooks/use-auth";
import { useMailboxPortrait } from "@/lib/mail/use-mailbox-portrait";
import { subscribeDurableOwnerReset } from "@/lib/services/secure-durable-resource-service";
import { openMailComposeInChat, openMailReplyInChat } from "@/lib/mail/mail-compose-handoff";
import type { MailReplySource } from "@/lib/mail/mail-overview-client";
import { clearMailOverviewMemory } from "@/lib/mail/use-mail-overview";
import { ROUTES } from "@/lib/navigation/routes";
import {
  resolveGmailStatusSummary,
  sanitizeGmailUserMessage,
} from "@/lib/profile/mail-flow";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { clearCachedGmailReceipts } from "@/lib/profile/gmail-receipts-cache";
import {
  getGmailWorkspaceSession,
  setGmailWorkspaceSession,
} from "@/lib/profile/gmail-workspace-session";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import {
  clearOnboardingConnectorIntent,
  createOnboardingConnectorIntent,
  persistOnboardingConnectorIntent,
  persistOnboardingConnectorIntentInStorage,
  readOnboardingConnectorIntent,
} from "@/lib/onboarding/onboarding-connector-intent";
import {
  clearGmailConnectReturn,
  rememberGmailConnectReturn,
} from "@/lib/profile/gmail-connect-return";

const GMAIL_OAUTH_POPUP_TIMEOUT_MS = 2 * 60 * 1000;
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import {
  clearGmailOAuthPopupAttempt,
  consumeStoredGmailOAuthPopupSettlement,
  createGmailOAuthPopupAttempt,
  getGmailOAuthPopupSessionStorage,
  isGmailOAuthPopupSettlement,
  navigateGmailOAuthPopup,
  openGmailOAuthPopup,
  persistGmailOAuthPopupAttempt,
  readGmailOAuthPopupSettlementFallback,
  type GmailOAuthPopupAttempt,
} from "@/lib/profile/gmail-oauth-popup";
import { assignWindowLocation } from "@/lib/utils/browser-navigation";
import { useVault } from "@/lib/vault/vault-context";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import {
  usePublishVoiceSurfaceMetadata,
  useVoiceSurfaceControlTracking,
  type VoiceSurfacePublisherRole,
} from "@/lib/finance/actions/voice-surface-metadata";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { HushhAuth } from "@/lib/capacitor";

export type GmailReceiptsPageProps = {
  /**
   * The setup variant shares this feature surface while keeping task recovery
   * inside `/one/setup/gmail`. The normal workspace remains `/one/gmail`.
   */
  journeyVariant?: "workspace" | "onboarding";
  /** Reports the verified connector state to the setup route owner. */
  onConnectionStateChange?: (isConnected: boolean) => void;
  /** Settles the verified connector goal and records Gmail as complete. */
  onFinishSetup?: () => void;
  finishingSetup?: boolean;
  /** Leaves the setup workspace without marking Gmail complete. */
  onSkipSetup?: () => void;
  skippingSetup?: boolean;
  /** Static setup keeps route authority while this feature contributes controls. */
  voicePublisherRole?: VoiceSurfacePublisherRole;
  /** The normal Gmail route owns lightweight local workspace selection. */
  initialWorkspace?: GmailWorkspace;
  /** Explicit Feed navigation takes precedence over the last session tab. */
  forceWorkspace?: GmailWorkspace;
  /**
   * `kyc` is the KYC request-and-review screen. It reuses this page's Mail
   * connection, vault and send-permission handling, but it is not a Mail tab and
   * shows none of Mail's own tabs or brief.
   */
  surface?: "mail" | "kyc";
};

export default function GmailReceiptsPage(props: GmailReceiptsPageProps) {
  const mail = usePrivateMailSession();
  const stableModeKey =
    props.surface === "kyc"
      ? "kyc"
      : mail?.private
        ? "private"
        : "default";
  return <MailPageContent key={stableModeKey} {...props} />;
}

function MailPageContent({
  journeyVariant = "workspace",
  onConnectionStateChange,
  onFinishSetup,
  finishingSetup = false,
  onSkipSetup,
  skippingSetup = false,
  voicePublisherRole = "route",
  initialWorkspace = "overview",
  forceWorkspace,
  surface = "mail",
}: GmailReceiptsPageProps) {
  const standaloneKyc = surface === "kyc";
  const mailSession = usePrivateMailSession();
  const privateMail = !standaloneKyc && journeyVariant === "workspace" && mailSession?.private;
  const privateMailbox = privateMail ? mailSession.selected : null;
  useMailOnScreen(Boolean(privateMail));
  // This component is hosted on both /one/gmail and /one/setup/gmail, so the
  // origin handed to the agent has to be the live path, not a route constant.
  const pathname = usePathname();
  const nativeFrame = useRef<HTMLDivElement>(null);
  const { user, loading, userId } = useAuth();
  const { vaultKey, vaultOwnerToken, isVaultUnlocked } = useVault();
  const { confirmTransition, transitionDialog } = useGoogleConnectorTransitionReview(userId ?? undefined, snapshotVaultSessionEpoch());
  const [showVaultUnlock, setShowVaultUnlock] = useState(false);
  const [gmailActionBusy, setGmailActionBusy] = useState<
    "connect" | "disconnect" | null
  >(null);
  const [gmailPopupAttempt, setGmailPopupAttempt] =
    useState<GmailOAuthPopupAttempt | null>(null);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const settledGmailPopupAttemptRef = useRef<string | null>(null);
  const gmailPopupRef = useRef<Window | null>(null);
  const gmailOwnerIdRef = useRef<string | null>(userId);
  const vaultKeyRef = useRef(vaultKey);
  useLayoutEffect(() => {
    const previous = gmailOwnerIdRef.current;
    // Receipts saved before stay sealed on the device; what was opened of them is dropped when the vault locks or the owner changes.
    if (previous && (!isVaultUnlocked || previous !== userId || vaultKeyRef.current !== vaultKey)) MailReceiptResourceService.clear(previous);
    gmailOwnerIdRef.current = userId;
    vaultKeyRef.current = vaultKey;
  }, [userId, isVaultUnlocked, vaultKey]);
  useEffect(() => { setGmailActionBusy(null); }, [userId]);
  // Mail has two tabs; a stale or forwarded `kyc` never selects one of them.
  const resolvedInitialWorkspace: GmailWorkspace = standaloneKyc
    ? "kyc"
    : journeyVariant === "onboarding"
      ? "overview"
      : gmailWorkspaceTab(forceWorkspace ?? getGmailWorkspaceSession(userId, pathname, initialWorkspace));
  const [workspace, setWorkspaceState] = useState<GmailWorkspace>(
    resolvedInitialWorkspace,
  );

  const setWorkspace = useCallback(
    (nextWorkspace: GmailWorkspace) => {
      setWorkspaceState(nextWorkspace);
      if (journeyVariant !== "onboarding") {
        setGmailWorkspaceSession(userId, pathname, nextWorkspace);
      }
    },
    [journeyVariant, pathname, userId],
  );

  useEffect(() => {
    setWorkspaceState(
      standaloneKyc
        ? "kyc"
        : journeyVariant === "onboarding"
          ? "overview"
          : gmailWorkspaceTab(
              forceWorkspace ??
                getGmailWorkspaceSession(userId, pathname, initialWorkspace),
            ),
    );
  }, [forceWorkspace, initialWorkspace, journeyVariant, pathname, standaloneKyc, userId]);
  // This is intentionally memory-only. A KYC summary can be
  // sensitive, so workspace navigation must not write unfinished text to
  // browser storage just to preserve it.
  const [verificationIntake, setVerificationIntake] = useState<{
    ownerId: string | null; vaultKey: string | null; deferred: boolean; draft: string;
  } | null>(null);
  const verificationIntakeCurrent = verificationIntake?.ownerId === userId &&
    verificationIntake?.vaultKey === vaultKey;
  const verificationDeferred = verificationIntakeCurrent ? verificationIntake?.deferred ?? false : false;
  const verificationDraft = verificationIntakeCurrent ? verificationIntake?.draft ?? "" : "";
  const setVerificationDeferred = (deferred: boolean) => setVerificationIntake({
    ownerId: userId, vaultKey, deferred, draft: verificationDraft,
  });
  const setVerificationDraft = (draft: string) => setVerificationIntake({
    ownerId: userId, vaultKey, deferred: verificationDeferred, draft,
  });
  const idTokenProvider = useCallback(
    () => (user?.getIdToken ? user.getIdToken() : Promise.resolve("")),
    [user],
  );

  const primaryGmail = useGmailConnectorStatus({
    userId,
    enabled: Boolean(userId) && !loading && !privateMail && !mailSession?.resolving,
    idTokenProvider: user?.getIdToken ? idTokenProvider : null,
    routeHref: standaloneKyc
      ? ROUTES.ONE_KYC
      : journeyVariant === "onboarding" ? ROUTES.ONE_SETUP_GMAIL : ROUTES.GMAIL,
    refreshKey: userId || "",
  });
  const gmail = privateMail || mailSession?.resolving ? {
    ...primaryGmail,
    presentation: { ...primaryGmail.presentation, isConnected: Boolean(privateMailbox) },
    loadingStatus: Boolean(mailSession?.resolving),
    status: {
      configured: true, status: privateMailbox ? "connected" as const : "disconnected" as const,
      connected: Boolean(privateMailbox), google_sub: privateMailbox?.accountId, google_email: privateMailbox?.email,
      receipt_sync_available: privateMailbox?.receiptSyncAvailable === true, receipt_history_available: false,
      revoked: false, auto_sync_enabled: false, scope_csv: "", last_sync_status: "idle" as const,
    } as NonNullable<typeof primaryGmail.status>,
  } : primaryGmail;
  const disconnectGmail = gmail.disconnectGmail;
  const receiptAccountKey =
    gmail.status?.google_sub || gmail.status?.google_email || null;
  useEffect(() => subscribeDurableOwnerReset(owner => {
    if (owner !== userId) return;
    clearCachedGmailReceipts(owner);
    void import("@/lib/pkm/markdown-memory").then(memory => memory.clearMarkdownMemory(owner));
  }), [userId]);

  const isConnected = gmail.presentation.isConnected;
  const mailboxAddress = gmail.status?.google_email ?? null;
  // What needs the owner, what changed and what is confirmed done, for this one mailbox.
  const briefExpectedAccount = gmail.status?.google_sub ?? null;
  const mailBrief = useMailBrief({
    userId: userId ?? null,
    accountKey: receiptAccountKey,
    expectedAccount: briefExpectedAccount,
    vaultOwnerToken: vaultOwnerToken ?? null,
    connected: Boolean(isConnected && journeyVariant === "workspace"),
    active: !privateMail && !mailSession?.resolving && journeyVariant === "workspace" && Boolean(isConnected) && (workspace === "overview" || workspace === "followups"),
  });
  useEffect(() => {
    if (!userId || privateMail || !mailBrief.brief.data) return;
    CacheService.getInstance().set(
      `mail_attention_count_${userId}`,
      mailBrief.brief.data.attention.length,
      10 * 60_000,
    );
  }, [userId, privateMail, mailBrief.brief.data]);
  const mailboxPortrait = useMailboxPortrait({
    userId,
    account: briefExpectedAccount,
    address: mailboxAddress,
    revision: gmail.status?.mailbox_grant_revision,
    vaultOwnerToken,
    ready: !gmail.oauthCompletionPending && !privateMail && isVaultUnlocked && !mailSession?.resolving &&
      journeyVariant === "workspace" && !standaloneKyc && isConnected && Boolean(mailBrief.brief.data),
  });
  const [draftBusy, setDraftBusy] = useState<string | null>(null);
  const [draftFailure, setDraftFailure] = useState<{ key: string; message: string } | null>(null);
  const draftInFlight = useRef(false);
  const [whyTarget, setWhyTarget] = useState<WhyTarget | null>(null);
  // A different owner or mailbox never inherits the last one's open sheet or draft state.
  useEffect(() => { setWhyTarget(null); setDraftFailure(null); }, [userId, receiptAccountKey]);
  const loadingStatus = gmail.loadingStatus;
  const oauthCompletionPending = gmail.oauthCompletionPending;
  const connectorState = gmail.presentation.state;
  useMailSignInMeasurement(
    userId,
    gmail.status?.configured === true &&
      connectorState === "disconnected" &&
      !loadingStatus &&
      !oauthCompletionPending &&
      !gmail.statusError &&
      !showVaultUnlock &&
      !showDisconnectConfirm &&
      gmailActionBusy === null,
  );
  const isPassiveBackfillState =
    connectorState === "connected_backfill_running";

  const refreshGmailStatus = gmail.refreshStatus;

  useEffect(() => {
    if (!gmailPopupAttempt || !user?.uid || !userId) return;
    const attempt = gmailPopupAttempt;
    const isAttemptOwnerCurrent = () =>
      gmailOwnerIdRef.current === attempt.ownerId;
    const statusSatisfiesAttemptPurpose = (
      status: Awaited<ReturnType<typeof refreshGmailStatus>> | null,
    ) =>
      Boolean(
        status?.connected &&
          (attempt.purpose !== "send" ||
            status.send_permission_granted === true),
      );

    if (!isAttemptOwnerCurrent()) {
      gmailPopupRef.current?.close();
      clearGmailOAuthPopupAttempt();
      gmailPopupRef.current = null;
      setGmailPopupAttempt(null);
      setGmailActionBusy((current) => (current === "connect" ? null : current));
      return;
    }

    const clearAttempt = () => {
      clearGmailOAuthPopupAttempt();
      gmailPopupRef.current = null;
      setGmailPopupAttempt((current) =>
        current?.attemptId === attempt.attemptId ? null : current,
      );
      setGmailActionBusy((current) => (current === "connect" ? null : current));
    };

    const settleClosedPopup = async (
      message?: string,
      failureCode = "USER_CANCELLED",
    ) => {
      const intent = readOnboardingConnectorIntent();
      const callbackSettlement = consumeStoredGmailOAuthPopupSettlement(
        attempt.attemptId,
      );
      if (!isAttemptOwnerCurrent()) return;
      if (callbackSettlement && callbackSettlement.outcome !== "succeeded") {
        settledGmailPopupAttemptRef.current = attempt.attemptId;
        clearOnboardingConnectorIntent();
        toast.error(
          callbackSettlement.message ||
            (callbackSettlement.outcome === "cancelled"
              ? "Gmail connection was cancelled."
              : "Gmail connection could not be completed."),
        );
        return;
      }
      const status = await refreshGmailStatus({
        force: true,
        reconcile: false,
      }).catch(() => null);
      if (!isAttemptOwnerCurrent()) return;
      const journey = await PreVaultUserStateService.bootstrapState(userId, {
        force: true,
      }).catch(() => null);
      if (!isAttemptOwnerCurrent()) return;
      const matchesPendingSetupAttempt = Boolean(
        intent &&
        journey &&
        !PreVaultUserStateService.isSetupResolved(journey) &&
        journey.onboardingPhase === "external_connector" &&
        journey.onboardingActiveCapability === "gmail" &&
        journey.onboardingCallbackState === "pending" &&
        journey.onboardingCallbackAttemptId === intent.correlationId,
      );
      if (matchesPendingSetupAttempt && intent && journey) {
        await PreVaultUserStateService.syncOnboardingJourney({
          userId,
          phase: "capability_setup",
          activeCapability: "gmail",
          callbackState: statusSatisfiesAttemptPurpose(status)
            ? "succeeded"
            : "cancelled",
          expectedJourneyUpdatedAt: journey.onboardingJourneyUpdatedAt,
          expectedCallbackAttemptId: intent.correlationId,
        }).catch(() => undefined);
      }
      clearOnboardingConnectorIntent();
      const statusSatisfiesPurpose = statusSatisfiesAttemptPurpose(status);
      if (statusSatisfiesPurpose) {
        toast.success("Gmail connected. You can finish setup when ready.");
      } else {
        if (!callbackSettlement) {
          GmailReceiptsService.recordConsentFailure({
            code: failureCode,
          }, userId);
        }
        toast.message(
          message ||
            "The Mail window closed. You can try again whenever you are ready.",
        );
      }
    };

    const applySettlement = (settlement: {
      outcome: "succeeded" | "cancelled" | "failed";
      message?: string;
    }) => {
      if (settledGmailPopupAttemptRef.current === attempt.attemptId) return;
      if (!isAttemptOwnerCurrent()) return;
      consumeStoredGmailOAuthPopupSettlement(attempt.attemptId);
      settledGmailPopupAttemptRef.current = attempt.attemptId;
      const intent = readOnboardingConnectorIntent();
      clearAttempt();
      if (settlement.outcome === "succeeded") {
        void (async () => {
          const status = await refreshGmailStatus({
            force: true,
            reconcile: false,
          });
          if (!isAttemptOwnerCurrent()) return;
          if (journeyVariant === "onboarding" && intent) {
            const journey = await PreVaultUserStateService.bootstrapState(
              userId,
              { force: true },
            ).catch(() => null);
            if (!isAttemptOwnerCurrent()) return;
            const matchesPendingSetupAttempt = Boolean(
              journey &&
              !PreVaultUserStateService.isSetupResolved(journey) &&
              journey.onboardingPhase === "external_connector" &&
              journey.onboardingActiveCapability === "gmail" &&
              journey.onboardingCallbackState === "pending" &&
              journey.onboardingCallbackAttemptId === intent.correlationId,
            );
            if (matchesPendingSetupAttempt && journey) {
              await PreVaultUserStateService.syncOnboardingJourney({
                userId,
                phase: "capability_setup",
                activeCapability: "gmail",
                callbackState: statusSatisfiesAttemptPurpose(status)
                  ? "succeeded"
                  : "cancelled",
                expectedJourneyUpdatedAt: journey.onboardingJourneyUpdatedAt,
                expectedCallbackAttemptId: intent.correlationId,
              }).catch(() => undefined);
            }
          }
          clearOnboardingConnectorIntent();
          if (statusSatisfiesAttemptPurpose(status)) {
            toast.success("Gmail connected. You can finish setup when ready.");
          } else {
            toast.error(
              "Google authorization finished, but Mail is still connecting. Check again in a moment.",
            );
          }
        })();
        return;
      }
      clearOnboardingConnectorIntent();
      toast.error(
        settlement.message ||
          (settlement.outcome === "cancelled"
            ? "Gmail connection was cancelled."
            : "Gmail connection could not be completed."),
      );
    };

    const handlePopupSettlement = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== gmailPopupRef.current) return;
      if (!isGmailOAuthPopupSettlement(event.data)) return;
      if (event.data.attemptId !== attempt.attemptId) return;
      applySettlement(event.data);
    };

    // Fallback channel: if the popup's `window.opener` reference was lost,
    // postMessage never arrives. The popup also writes the same settlement
    // to localStorage, which fires a same-origin "storage" event here.
    const handleStorageSettlement = (event: StorageEvent) => {
      const settlement = readGmailOAuthPopupSettlementFallback(event);
      if (!settlement || settlement.attemptId !== attempt.attemptId) return;
      applySettlement(settlement);
    };

    window.addEventListener("message", handlePopupSettlement);
    window.addEventListener("storage", handleStorageSettlement);
    const closeWatcher = window.setInterval(() => {
      const popup = gmailPopupRef.current;
      if (popup?.closed) {
        clearAttempt();
        void settleClosedPopup();
        return;
      }
      if (Date.now() - attempt.startedAt < GMAIL_OAUTH_POPUP_TIMEOUT_MS) return;
      popup?.close();
      clearAttempt();
      void settleClosedPopup(
        "Mail is taking longer than expected. Check your connection and try again.",
        "POPUP_TIMEOUT",
      );
    }, 500);

    return () => {
      window.removeEventListener("message", handlePopupSettlement);
      window.removeEventListener("storage", handleStorageSettlement);
      window.clearInterval(closeWatcher);
    };
  }, [gmailPopupAttempt, journeyVariant, refreshGmailStatus, user?.uid, userId]);

  useEffect(() => {
    onConnectionStateChange?.(isConnected);
  }, [isConnected, onConnectionStateChange]);

  const preserveGmailModify = gmail.status?.modify_permission_granted === true;
  const handleConnectGmail = useCallback((purpose: "read" | "send" | "full" = "full"): Promise<boolean> => {
    const operationDeadline = Date.now() + GMAIL_OAUTH_POPUP_TIMEOUT_MS;
    if (!user || !userId || gmailActionBusy !== null) return Promise.resolve(false);
    const operationOwner = userId;
    const privateConnect = async (forcePrivate = false): Promise<boolean | null> => {
      const privateAgent =
        forcePrivate ||
        privateMail ||
        gmail.status?.private_agent_required === true ||
        (await ownerUsesPrivateConnectorCustody(operationOwner));
      if (gmailOwnerIdRef.current !== operationOwner) return false;
      if (!privateAgent) return null;
      if (!vaultKey || !vaultOwnerToken || !isVaultUnlocked) { toast.error('Unlock your vault to connect Google.'); return false; }
      const outcome = await connectGoogleConnector('gmail', {
        vaultOwnerCapability: vaultOwnerToken,
        confirmLegacyTransition: confirmTransition,
        isCurrent: () => gmailOwnerIdRef.current === operationOwner,
      });
      if (gmailOwnerIdRef.current !== operationOwner) return false;
      if (!outcome.ok && !(outcome.code === 'MAIL_ACCOUNT_ALREADY_CONNECTED' && outcome.accountId)) {
        if (outcome.code === 'PHONE_HANDOFF_REQUIRED') requestGoogleConnectorPhoneHandoff('gmail');
        else toast.error(connectRefusalMessage(outcome.code, 'Gmail'));
        return false;
      }
      if (outcome.accountId) mailSession?.choose(outcome.accountId);
      mailSession?.refresh();
      void refreshGmailStatus({ force: true }).catch(() => undefined);
      if (journeyVariant === "onboarding") {
        const journey = await withDeadline(
          PreVaultUserStateService.bootstrapState(operationOwner, { force: true }).catch(() => null),
          operationDeadline,
        );
        if (
          journey &&
          !PreVaultUserStateService.isSetupResolved(journey) &&
          journey.onboardingActiveCapability === "gmail"
        ) {
          await withDeadline(
            PreVaultUserStateService.syncOnboardingJourney({
              userId: operationOwner,
              phase: "capability_setup",
              activeCapability: "gmail",
              callbackState: "succeeded",
              expectedJourneyUpdatedAt: journey.onboardingJourneyUpdatedAt,
            }).catch(() => undefined),
            operationDeadline,
          );
        }
      }
      if (outcome.ok && outcome.legacyCleanup === "unconfirmed") {
        toast.info("Gmail connected. The previous Google connection still needs verification.");
      } else {
        toast.success("Gmail connected to your private agent.");
      }
      return true;
    };

    const isPrivateRequiredRefusal = (error: unknown): boolean =>
      Boolean(
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: unknown }).code === "google_private_agent_required",
      );


    if (Capacitor.isNativePlatform()) {
      setGmailActionBusy("connect");
      return (async () => {
        try {
          const privateOutcome = await privateConnect();
          if (privateOutcome !== null) return privateOutcome;
          // The normal Gmail workspace has no setup state to persist. Do not
          // leave its trusted popup on a placeholder while an unrelated
          // onboarding read waits on the database.
          const journey =
            journeyVariant === "onboarding"
              ? await withDeadline(PreVaultUserStateService.bootstrapState(userId, {
                  force: true,
                }).catch(() => null), operationDeadline)
              : null;
          const fromSetup = Boolean(
            journeyVariant === "onboarding" &&
            journey &&
            !PreVaultUserStateService.isSetupResolved(journey) &&
            journey.onboardingActiveCapability === "gmail",
          );
          const idToken = await withDeadline(user.getIdToken(), operationDeadline);
          const nativePurpose: "read" | "send" = purpose === "read" ? "read" : "send";
          const nativeStart = await withDeadline(GmailReceiptsService.startNativeConnect({
            idToken,
            userId,
            purpose: nativePurpose,
          }), operationDeadline);
          if (!nativeStart.configured || !nativeStart.server_client_id) {
            throw new Error(
              "Mail OAuth is not configured for this environment.",
            );
          }

          let serverAuthCode: string;
          try {
            ({ serverAuthCode } = await withDeadline(HushhAuth.connectGmail({
              serverClientId: nativeStart.server_client_id,
              purpose: nativeStart.purpose,
              preserveModify: preserveGmailModify,
            }), operationDeadline));
          } catch (error) {
            GmailReceiptsService.recordConsentFailure(error, userId);
            throw error;
          }
          if (!serverAuthCode?.trim()) {
            const error = new Error(
              "Google did not return a Mail authorization code.",
            );
            GmailReceiptsService.recordConsentFailure(error, userId);
            throw error;
          }

          await withDeadline(GmailReceiptsService.completeNativeConnect({
            idToken,
            userId,
            serverAuthCode,
            purpose: nativePurpose,
          }), operationDeadline);
          await withDeadline(refreshGmailStatus({ force: true }), operationDeadline);

          if (fromSetup && journey) {
            await withDeadline(PreVaultUserStateService.syncOnboardingJourney({
              userId,
              phase: "capability_setup",
              activeCapability: "gmail",
              callbackState: "succeeded",
              expectedJourneyUpdatedAt: journey.onboardingJourneyUpdatedAt,
            }).catch(() => undefined), operationDeadline);
          }

          toast.success("Gmail connected. You can read and send after reviewing each email.");
          return true;
        } catch (error) {
          if (isPrivateRequiredRefusal(error)) {
            rememberPrivateConnectorCustody(operationOwner);
            return (await privateConnect(true)) ?? false;
          }
          const message = sanitizeGmailUserMessage(error, {
            fallback:
              "We couldn't connect Gmail right now. Please try again in a moment.",
          });
          console.warn(
            "[ProfileReceiptsPage] Failed to connect Gmail from native:",
            error instanceof Error ? error.message : error,
          );
          toast.error(message);
          return false;
        } finally {
          setGmailActionBusy(null);
        }
      })();
    }

    if (privateMail || gmail.status?.private_agent_required === true) {
      setGmailActionBusy("connect");
      return (async () => {
        try {
          return (await privateConnect(true)) ?? false;
        } finally {
          if (gmailOwnerIdRef.current === operationOwner) setGmailActionBusy(null);
        }
      })();
    }

    const attempt = createGmailOAuthPopupAttempt(userId, purpose === "send" ? "send" : "read");
    const popup = openGmailOAuthPopup(attempt);
    if (popup) {
      gmailPopupRef.current = popup;
      setGmailPopupAttempt(attempt);
    } else if (!persistGmailOAuthPopupAttempt(window, attempt)) {
      toast.error(
        "Mail sign-in could not be started safely. Please allow popups or try again.",
      );
      return Promise.resolve(false);
    }

    setGmailActionBusy("connect");

    return (async () => {
      try {
        if (await ownerUsesPrivateConnectorCustody(operationOwner)) {
          popup?.close();
          gmailPopupRef.current = null; setGmailPopupAttempt(null);
          clearGmailOAuthPopupAttempt();
          try { return (await privateConnect(true)) ?? false; } finally { setGmailActionBusy(null); }
        }
        if (gmailOwnerIdRef.current !== operationOwner) { popup?.close(); setGmailActionBusy(null); return false; }
        const journey =
          journeyVariant === "onboarding"
            ? await withDeadline(PreVaultUserStateService.bootstrapState(userId, {
                force: true,
              }).catch(() => null), operationDeadline)
            : null;
        const fromSetup = Boolean(
          journeyVariant === "onboarding" &&
          journey &&
          !PreVaultUserStateService.isSetupResolved(journey) &&
          journey.onboardingActiveCapability === "gmail",
        );
        const idToken = await withDeadline(user.getIdToken(), operationDeadline);
        const isGoogleProvider =
          user.providerData?.some(
            (provider) => provider.providerId === "google.com",
          ) ?? false;

        const payload = await withDeadline(GmailReceiptsService.startConnect({
          idToken,
          userId,
          loginHint: isGoogleProvider ? user.email : null,
          includeGrantedScopes: purpose !== "read" || isGoogleProvider,
          purpose,
        }), operationDeadline);

        if (!payload.configured || !payload.authorize_url) {
          throw new Error(
            "Mail OAuth is not configured for this environment.",
          );
        }

        if (fromSetup) {
          const intent = createOnboardingConnectorIntent("gmail");
          await withDeadline(PreVaultUserStateService.syncOnboardingJourney({
            userId,
            phase: "external_connector",
            activeCapability: "gmail",
            callbackState: "pending",
            callbackAttemptId: intent.correlationId,
            expectedJourneyUpdatedAt: journey?.onboardingJourneyUpdatedAt,
          }), operationDeadline);
          // Write the browser correlation marker only after the durable journey
          // accepted the pending transition. A failed write must not cause an
          // unrelated callback to be mistaken for onboarding later.
          persistOnboardingConnectorIntent(intent);
          const popupIntentPersisted =
            !popup ||
            persistOnboardingConnectorIntentInStorage(
              getGmailOAuthPopupSessionStorage(popup),
              intent,
            );
          if (popup && !popupIntentPersisted) {
            console.warn(
              "[ProfileReceiptsPage] Gmail setup popup could not persist its browser correlation; the return route will recover from the durable journey.",
            );
          }
        }

        // A full-page sign-in comes back through the shared return page. The KYC screen
        // says where it started so that return lands on KYC; Mail and setup start with
        // nothing remembered, so they return exactly as before, and a stale mark is dropped.
        clearGmailConnectReturn();
        if (popup) {
          navigateGmailOAuthPopup(popup, payload.authorize_url);
        } else {
          if (standaloneKyc) rememberGmailConnectReturn(userId, ROUTES.ONE_KYC);
          assignWindowLocation(payload.authorize_url);
        }
        return true;
      } catch (error) {
        clearOnboardingConnectorIntent();
        clearGmailConnectReturn();
        if (popup) {
          clearGmailOAuthPopupAttempt(popup);
          popup.close();
        }
        gmailPopupRef.current = null;
        setGmailPopupAttempt(null);
        if (isPrivateRequiredRefusal(error)) {
          rememberPrivateConnectorCustody(operationOwner);
          try {
            return (await privateConnect(true)) ?? false;
          } finally {
            if (gmailOwnerIdRef.current === operationOwner) setGmailActionBusy(null);
          }
        }
        setGmailActionBusy(null);
        const message = sanitizeGmailUserMessage(error, {
          fallback:
            "We couldn't start Gmail connection right now. Please try again in a moment.",
        });
        console.warn(
          "[ProfileReceiptsPage] Failed to start Gmail OAuth:",
          error instanceof Error ? error.message : error,
        );
        toast.error(message);
        return false;
      }
    })();
  }, [confirmTransition, gmail.status?.private_agent_required, gmailActionBusy, journeyVariant, mailSession, preserveGmailModify, privateMail, refreshGmailStatus, standaloneKyc, user, userId, vaultKey, vaultOwnerToken, isVaultUnlocked]);

  const handleEnableGmailSend = useCallback(() => {
    return handleConnectGmail("send");
  }, [handleConnectGmail]);

  // A private mailbox is added or reconnected through the owner's own private runtime.
  const isMailOwnerCurrent = useCallback((owner: string) => gmailOwnerIdRef.current === owner, []);
  const setMailConnectBusy = useCallback((busy: boolean) => setGmailActionBusy(busy ? "connect" : null), []);
  const openVaultUnlock = useCallback(() => setShowVaultUnlock(true), []);
  const privateMailboxConnect = usePrivateMailboxConnect({
    ownerId: userId, vaultOwnerToken, busy: gmailActionBusy !== null, setBusy: setMailConnectBusy,
    isOwnerCurrent: isMailOwnerCurrent, confirmTransition, session: mailSession, onUnlock: openVaultUnlock,
  });
  const connectPrivateMailbox = privateMailboxConnect.connect;
  const addPrivateMailbox = useCallback(() => void connectPrivateMailbox({ mode: "add" }), [connectPrivateMailbox]);
  const upgradePrivateMailbox = useCallback(() => void connectPrivateMailbox({ mode: "upgrade" }), [connectPrivateMailbox]);
  const reconnectPrivateMailbox = useCallback((box: { accountId: string; credentialId: string } | null | undefined) => {
    if (box) void connectPrivateMailbox({ mode: "reconnect", accountId: box.accountId, credentialId: box.credentialId });
  }, [connectPrivateMailbox]);
  // Scope the review dialog to the owner, vault session and selected Gmail grant.
  const [draftRequest, setDraftRequest] = useState<(MailDraftRequest & { scope: string })>();
  const [draftSaving, setDraftSaving] = useState(false);
  const requestPrivateDraft = useCallback((request: PrivateDraftRequest) => {
    if (!privateMailbox || !userId || !vaultKey || !vaultOwnerToken) {
      setShowVaultUnlock(true);
      return;
    }
    // In All Mail a draft belongs to the mailbox its message is in. The screen moves to that mailbox
    // first, and the screen for that mailbox, and no other, opens the draft.
    if (request.account && request.account !== privateMailbox.accountId && mailSession) {
      mailSession.handoff.put(request.account, request);
      mailSession.focusMailbox(request.account);
      return;
    }
    setDraftRequest({ ...request, id: crypto.randomUUID(), scope: JSON.stringify([userId, privateMailbox.credentialId, snapshotVaultSessionEpoch()]) });
  }, [mailSession, privateMailbox, userId, vaultKey, vaultOwnerToken]);
  // A different mailbox never inherits the previous one's draft.
  useEffect(() => { setDraftRequest(undefined); }, [privateMailbox?.credentialId, userId]);
  // The draft that was asked for while All Mail was working in another mailbox opens here, in its own.
  useEffect(() => {
    const held = privateMailbox ? mailSession?.handoff.take(privateMailbox.accountId) : null;
    if (held) requestPrivateDraft(held as PrivateDraftRequest);
  }, [privateMailbox, mailSession, requestPrivateDraft]);

  // Compose and Reply enter One's existing reviewed draft card with the intent
  // and the mailbox this screen is showing. Neither can send.
  const handleComposeMail = useCallback(() => {
    if (!userId || !receiptAccountKey) return;
    openMailComposeInChat({
      ownerId: userId,
      accountKey: receiptAccountKey,
      accountEmail: gmail.status?.google_email ?? null,
      expectedAccount: gmail.status?.google_sub ?? null,
    });
  }, [gmail.status?.google_email, gmail.status?.google_sub, receiptAccountKey, userId]);

  const handleReplyToMail = useCallback(
    (reply: MailReplySource, sourceId: string, body?: string | null) => {
      if (!userId || !receiptAccountKey) return;
      openMailReplyInChat({
        ownerId: userId,
        accountKey: receiptAccountKey,
        accountEmail: gmail.status?.google_email ?? null,
        expectedAccount: gmail.status?.google_sub ?? null,
        reply,
        sourceId,
        body,
      });
    },
    [gmail.status?.google_email, gmail.status?.google_sub, receiptAccountKey, userId],
  );

  // "Draft reply", "Draft follow-up" and "Thank …" prepare a fresh reply reference for the exact
  // message, then open the existing reviewed draft card on that thread. Nothing here sends.
  const startDraft = useCallback(async (request: DraftRequest) => {
    if (draftInFlight.current) return;
    if (!vaultOwnerToken) { setShowVaultUnlock(true); return; }
    draftInFlight.current = true;
    setDraftBusy(request.key);
    setDraftFailure(null);
    try {
      const { reply } = await prepareReply({ ownerKey: userId ?? "", vaultOwnerToken, expectedAccount: gmail.status?.google_sub ?? null, sourceId: request.sourceId });
      handleReplyToMail(reply, request.sourceId, request.draft);
    } catch (raw) {
      const error = raw instanceof MailOverviewError ? raw : new MailOverviewError("unknown", { cause: raw });
      if (error.reason !== "aborted") setDraftFailure({ key: request.key, message: mailReplyFailureCopy(error).message });
    } finally {
      draftInFlight.current = false;
      setDraftBusy(null);
    }
  }, [gmail.status?.google_sub, handleReplyToMail, userId, vaultOwnerToken]);
  // The owner reaching for a Draft button gets its reply reference ready before the click lands.
  const prepareDraftAhead = useCallback((request: DraftRequest) => {
    if (!vaultOwnerToken || !userId) return;
    prepareReplyAhead({ ownerKey: userId, vaultOwnerToken, expectedAccount: gmail.status?.google_sub ?? null, sourceId: request.sourceId });
  }, [gmail.status?.google_sub, userId, vaultOwnerToken]);

  // The owner reaching for a card's email gets it read before the click lands.
  const prepareOpenAhead = useCallback((sourceId: string) => {
    if (!vaultOwnerToken) return;
    prepareMessageAhead({ vaultOwnerToken, expectedAccount: gmail.status?.google_sub ?? null, sourceId });
  }, [gmail.status?.google_sub, vaultOwnerToken]);

  useLocalOnboardingActionHandler("setup.connect_gmail", () => {
    if (journeyVariant !== "onboarding") {
      return {
        status: "blocked",
        summary: "Open Mail setup before connecting Gmail.",
      };
    }
    if (gmailActionBusy !== null) {
      return {
        status: "blocked",
        summary: "Gmail connection is already being prepared.",
      };
    }
    return handleConnectGmail().then((opened) => {
      if (!opened) {
        return {
          status: "blocked",
          summary:
            "Use the Connect Gmail button to open the secure Gmail connection window.",
        };
      }
      return {
        status: "started",
        summary:
          "Gmail connection is open in its secure window. Finish setup after it verifies.",
      };
    });
  });

  // `target` names one mailbox of several to disconnect; without it the selected mailbox is disconnected.
  const handleDisconnectGmail = useCallback(async (target?: { accountId: string; credentialId: string }): Promise<boolean> => {
    const operationDeadline = Date.now() + 120_000;
    if (!userId) return false;
    const box = target ?? privateMailbox;
    // Another mailbox going away leaves the one on screen alone.
    const affectsShown = !target || target.accountId === privateMailbox?.accountId;
    const owner = userId;
    const vaultEpoch = snapshotVaultSessionEpoch();
    const isCurrentOwner = () => gmailOwnerIdRef.current === owner && isVaultSessionEpochCurrent(vaultEpoch);
    const attempt = captureProductAttempt("profile.gmail.disconnect", owner);
    attempt.started();

    try {
      setGmailActionBusy("disconnect");
      await morphyToast
        .promise(
          (async () => {
            const next = box
              ? {connected: !(await withDeadline(disconnectPrivateMailAccount(box.accountId, box.credentialId), operationDeadline)).disconnected}
              : await withDeadline(disconnectGmail(), operationDeadline);
            if (!next || next.connected) {
              throw new Error("Mail could not be disconnected.");
            }
            if (isCurrentOwner()) attempt.settled("returned");
            // Read once the disconnect stopped every receipt sync: one still running could have saved receipts until then.
            return Boolean(receiptAccountKey && (await withDeadline(receiptStoreVersion(owner, receiptAccountKey).catch(() => null), operationDeadline))?.revision);
          })(),
          {
            loading: "Disconnecting Gmail...",
            success: (savedReceiptsRemain) => savedReceiptsRemain ? "Gmail disconnected. Saved receipts stay; reconnect to open the originals." : "Gmail disconnected.",
            error: (error) =>
              sanitizeGmailUserMessage(error, {
                fallback:
                  "We couldn't disconnect Gmail right now. Please try again in a moment.",
              }),
            variant: "destructive",
          },
        )
        .unwrap();
      if (!isCurrentOwner()) return false;
      if (affectsShown) {
        clearCachedGmailReceipts(userId);
        // The Overview unmounts on disconnect: forget its remembered mail here.
        clearMailOverviewMemory(userId);
      }
      setShowDisconnectConfirm(false);
      return true;
    } catch (error) {
      if (!isCurrentOwner()) return false;
      if (!(error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) attempt.settled("failed");
      console.warn("MAIL_DISCONNECT_FAILED");
      return false;
    } finally {
      if (isCurrentOwner()) setGmailActionBusy(null);
    }
  }, [privateMailbox, disconnectGmail, userId, receiptAccountKey]);

  // Disconnecting happens by name in Manage mailboxes, never from the menu that switches mailboxes.
  const manageableMailboxes = useMemo(
    () => privateMail
      ? (mailSession?.accounts ?? []).map((row) => ({ id: row.accountId, email: row.email || "Connected mailbox" }))
      : isConnected ? [{ id: "mailbox", email: gmail.status?.google_email || "Connected mailbox" }] : [],
    [privateMail, mailSession?.accounts, isConnected, gmail.status?.google_email],
  );
  const disconnectMailbox = useCallback(async (id: string) => {
    if (!privateMail) return handleDisconnectGmail();
    // Only the mailbox that was named: an unknown id never falls back to the selected one.
    const row = mailSession?.accounts.find((account) => account.accountId === id);
    return row ? handleDisconnectGmail({ accountId: row.accountId, credentialId: row.credentialId }) : false;
  }, [privateMail, mailSession?.accounts, handleDisconnectGmail]);

  const {
    activeControlId: activeVoiceControlId,
    lastInteractedControlId: lastVoiceControlId,
  } = useVoiceSurfaceControlTracking();
  const pageTitle = useMemo(
    () =>
      isConnected && gmail.status?.google_email
        ? `Connected to ${gmail.status.google_email}`
        : connectorState === "connected_initial_scan_running"
          ? "Connected to your Mail"
          : connectorState === "connected_backfill_running"
            ? "Connected to your Mail"
            : undefined,
    [
      connectorState,
      gmail.status?.google_email,
      isConnected,
    ],
  );
  const statusSummary = useMemo(
    () =>
      resolveGmailStatusSummary({
        status: gmail.status,
        loading: loadingStatus,
        errorText: gmail.statusError,
      }),
    [gmail.status, gmail.statusError, loadingStatus],
  );
  const primaryActionLabel = connectorState === "needs_reauthentication" || gmail.status?.revoked
      ? "Reconnect Gmail"
      : "Connect Gmail";
  const voiceSurfaceMetadata = useMemo(() => {
    if (journeyVariant !== "onboarding") {
      const controls = !isConnected
        ? [
            {
              id: "open_gmail_connector",
              label: primaryActionLabel,
              purpose:
                "starts Gmail connection or reconnection from this Mail workspace.",
              actionId: null,
              role: "button",
              voiceAliases: [
                "connect gmail",
                "open gmail connector",
                "open gmail",
              ],
            },
          ]
        : [];
      const title = workspace === "kyc" ? "KYC" : workspace === "followups" ? "Follow-ups" : "Mail overview";
      const purpose =
        workspace === "kyc"
          ? isConnected
            ? "This workspace helps you import KYC details, monitor new requests, and review every reply before sending."
            : "Connect Gmail here to find KYC requests and manage the identity details used in replies."
          : workspace === "followups"
            ? "This workspace lists everything that needs your reply or a follow-up, each with the email behind it and a draft you review before sending."
            : "This workspace shows what needs your attention, what changed and what you have sent, and lets you search mail, write, or reply with One.";
      const activeControl =
        controls.find((control) => control.id === activeVoiceControlId) ||
        controls.find((control) => control.id === lastVoiceControlId) ||
        null;
      return {
        surfaceDefinition: {
          screenId: "gmail",
          title,
          purpose,
          sections: [
            {
              id: workspace === "kyc" ? "kyc_requests" : "gmail_overview",
              title,
              purpose,
            },
          ],
          actions: controls.map((control) => ({
            id: control.id,
            label: control.label,
            purpose: control.purpose,
          })),
          controls,
          concepts: [],
          activeControlId: activeVoiceControlId,
          lastInteractedControlId: lastVoiceControlId,
        },
        activeSection: title,
        visibleModules: [title],
        focusedWidget: activeControl?.label || title,
        modalState: showVaultUnlock ? "vault_unlock" : null,
        availableActions: controls.map((control) => control.label),
        activeControlId: activeVoiceControlId,
        lastInteractedControlId: lastVoiceControlId,
        busyOperations: gmailActionBusy === "connect" ? ["gmail_connect"] : [],
        screenMetadata: {
          connector_state: connectorState,
          connector_badge_label: gmail.presentation.badgeLabel,
          connector_summary: statusSummary.detail,
          workspace,
        },
      };
    }
    const controls = [
      ...(isConnected
        ? [
            ...(!privateMail ? [{
              id: "disconnect_gmail",
              label: "Disconnect Gmail",
              purpose:
                "disconnects Mail from Hussh.",
              role: "button",
              voiceAliases: ["disconnect gmail", "turn off gmail sync"],
            }] : []),
          ]
        : [
            {
              id: "open_gmail_connector",
              label: primaryActionLabel,
              purpose:
                "starts Gmail connection or reconnection from Mail setup.",
              actionId: "setup.connect_gmail",
              role: "button",
              voiceAliases: [
                "connect gmail",
                "open gmail connector",
                "open gmail",
              ],
            },
          ]),
      ...(!isConnected && gmail.statusError
        ? [
            {
              id: "retry_gmail_status",
              label: "Retry Mail status",
              purpose:
                "rechecks the saved Gmail connection without opening Google consent.",
              role: "button",
              voiceAliases: [
                "retry gmail status",
                "retry gmail",
                "check gmail",
              ],
            },
          ]
        : []),
      ...(onFinishSetup && onSkipSetup
        ? isConnected
          ? [
              {
                id: "finish_gmail_setup",
                label: "Finish Mail setup",
                purpose:
                  "records the verified Gmail connection and returns to setup.",
                actionId: "setup.finish_gmail",
                role: "button",
                voiceAliases: ["finish gmail setup", "finish gmail"],
              },
            ]
          : gmailActionBusy === null
            ? [
                {
                  id: "skip_gmail_setup",
                  label: "Skip Mail setup",
                  purpose: "returns to setup without marking Mail as complete.",
                  actionId: "setup.skip_gmail",
                  role: "button",
                  voiceAliases: ["skip gmail setup", "skip gmail", "not now"],
                },
              ]
            : []
        : []),
    ];
    const availableActions = controls.map((control) => control.label);
    const surfaceDefinition = {
      screenId: "one_setup_gmail",
      title: "Mail setup",
      purpose: "Connect Gmail, then explicitly finish Mail setup.",
      sections: [
        { id: "mail_connection", title: "Mail connection", purpose: "Shows whether Mail is connected." },
      ],
      actions: availableActions.map((action) => ({
        id: action.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
        label: action,
        purpose: `${action} from Mail setup.`,
      })),
      controls,
      concepts: [],
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
    };
    const activeControl =
      controls.find((control) => control.id === activeVoiceControlId) ||
      controls.find((control) => control.id === lastVoiceControlId) ||
      null;

    return {
      surfaceDefinition,
      activeSection: "Mail connection",
      visibleModules: ["Mail connection"],
      focusedWidget: activeControl?.label || "Mail connection",
      modalState: showVaultUnlock ? "vault_unlock" : null,
      availableActions,
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
      busyOperations: [
        ...(gmailActionBusy === "connect" ? ["gmail_connect"] : []),
        ...(gmailActionBusy === "disconnect" ? ["gmail_disconnect"] : []),
      ],
      screenMetadata: {
        connector_state: connectorState,
        connector_badge_label: gmail.presentation.badgeLabel,
        connector_summary: statusSummary.detail,
      },
    };
  }, [
    connectorState,
    gmail.presentation.badgeLabel,
    gmail.statusError,
    gmailActionBusy,
    activeVoiceControlId,
    isConnected,
    lastVoiceControlId,
    primaryActionLabel,
    privateMail,
    statusSummary.detail,
    showVaultUnlock,
    journeyVariant,
    onFinishSetup,
    onSkipSetup,
    workspace,
  ]);

  const requestVaultUnlock = useCallback(() => {
    setShowVaultUnlock(true);
    toast.info("Set up or open your private vault to use your mail.");
  }, []);

  usePublishVoiceSurfaceMetadata(voiceSurfaceMetadata, {
    role: voicePublisherRole,
  });

  // Workspace status belongs inside the pager too: a disconnected or loading
  // pane must follow the same gesture and inactive-action boundary.
  const mailStatusPanel = (
    <MailConnectionStatus
      statusSummary={statusSummary}
      primaryActionLabel={primaryActionLabel}
      onConnect={() => void handleConnectGmail()}
      loadingStatus={loadingStatus}
      oauthCompletionPending={oauthCompletionPending}
      isConnected={isConnected}
      busy={gmailActionBusy !== null}
      isPassiveBackfillState={isPassiveBackfillState}
      onRetry={
        gmail.statusError
          ? () => void refreshGmailStatus({ force: true, reconcile: false })
          : undefined
      }
      connectActionId={journeyVariant === "onboarding" ? "setup.connect_gmail" : undefined}
    />
  );

  // What a tab shows when no private mailbox can be read: each cause has its own words and next step.
  const privateMailState = privateMail && mailSession ? (
    <PrivateMailState
      cause={mailSession.custodyUpgradeRequired ? "upgrade"
        : mailSession.inventoryFailed ? "failed"
        : mailSession.resolving ? "checking"
        : mailSession.reconnectMailbox ? "expired"
        : mailSession.accounts.some(row => row.capabilities.read) ? "choose" : "none"}
      email={mailSession.custodyUpgradeEmail ?? mailSession.reconnectMailbox?.email}
      busy={gmailActionBusy !== null}
      onReconnect={() =>
        mailSession.custodyUpgradeRequired
          ? upgradePrivateMailbox()
          : reconnectPrivateMailbox(mailSession.reconnectMailbox)
      }
      onAdd={addPrivateMailbox}
      onRetry={mailSession.refresh}
    />
  ) : null;
  const nativeRoot: MailNativeSection[] = [];
  if (!isConnected || journeyVariant === "onboarding") {
    nativeRoot.push({ key: "connection", rows: [
      { key: "status", label: loadingStatus ? oauthCompletionPending ? "Finishing Gmail connection" : "Checking your Gmail status" : statusSummary.title,
        detail: loadingStatus ? "Your Gmail connection details will appear here when ready." : [statusSummary.detail, statusSummary.helper].filter(Boolean).join("\n") || undefined, pending: loadingStatus },
      ...(!loadingStatus && !isConnected ? [{ key: "connect", label: primaryActionLabel, enabled: gmailActionBusy === null,
        web: true, run: () => handleConnectGmail() }] : []),
      ...(gmail.statusError ? [{ key: "retry-status", label: "Try again", enabled: !loadingStatus, run: () => refreshGmailStatus({ force: true, reconcile: false }) }] : []),
    ] });
  }
  if (isConnected && (workspace === "overview" || workspace === "followups")) {
    const items = mailBrief.brief.data?.attention ?? [];
    nativeRoot.push({ key: "account", rows: [
      { key: "connected", label: "Gmail connected", symbol: "checkmark.circle" },
      { key: "reconnect", label: "Reconnect", enabled: gmailActionBusy === null && !loadingStatus, web: true, run: () => handleConnectGmail() },
      { key: "disconnect-review", label: "Disconnect", enabled: gmailActionBusy === null && !loadingStatus, run: () => setShowDisconnectConfirm(true) },
    ] }, { key: "attention", title: workspace === "followups" ? "Follow-ups" : "Needs your attention", rows: [
      ...(mailBrief.brief.status === "loading" && !mailBrief.brief.data ? [{ key: "attention-loading", label: "Checking your recent mail…", pending: true }] : []),
      ...(mailBrief.brief.error && !mailBrief.brief.data ? [{ key: "attention-retry", label: "Couldn’t check your mail. Try again.", run: mailBrief.refresh }] : []),
      ...(mailBrief.brief.data && items.length === 0 ? [{ key: "attention-none", label: "Nothing needs you right now." }] : []),
      ...items.slice(0, workspace === "followups" ? items.length : 3).map((item) => ({
        key: `attention-${item.id}`, label: item.title, detail: item.person,
        enabled: draftBusy === null, run: () => void startDraft({ key: item.id, sourceId: item.action.sourceId, draft: item.action.draft }),
      })),
    ] }, { key: "tools", rows: [
      { key: "compose", label: "Write with One", run: handleComposeMail },
    ] });
  }
  if (journeyVariant === "onboarding" && onFinishSetup && onSkipSetup) nativeRoot.push({ key: "setup", rows: [{
    key: "setup", label: isConnected ? "Finish Mail setup" : "Skip Mail setup", enabled: gmailActionBusy === null && !finishingSetup && !skippingSetup,
    run: isConnected ? onFinishSetup : onSkipSetup,
  }] });
  const briefProps = {
    brief: mailBrief.brief,
    stage: mailBrief.stage,
    mailboxAddress,
    mailboxPortrait,
    draftBusy,
    draftFailure,
    onWhy: setWhyTarget,
    onDraft: (request: DraftRequest) => void startDraft(request),
    onDraftIntent: prepareDraftAhead,
    onOpenIntent: prepareOpenAhead,
    onOpenFollowups: () => setWorkspace("followups"),
    onRetry: mailBrief.refresh,
    onReconnect: () => void handleConnectGmail(),
    onUnlock: () => setShowVaultUnlock(true),
  };
  // The KYC screen: the existing request-and-review flow, unchanged. The panel
  // is keyed by owner and vault state so another person's drafts never carry over.
  const kycPanel = (
    <div className="space-y-4">
      {!isConnected ? mailStatusPanel : null}
      {isConnected ? (
        <div key={`${userId ?? "guest"}:${Boolean(vaultKey && vaultOwnerToken)}`}>
          <GmailVerificationOnboarding
            userId={userId}
            vaultKey={vaultKey}
            vaultOwnerToken={vaultOwnerToken}
            onRequestVaultUnlock={requestVaultUnlock}
            deferred={verificationDeferred}
            onDeferredChange={setVerificationDeferred}
            details={verificationDraft}
            onDetailsChange={setVerificationDraft}
          >
            <GmailInformationRequestsSection
              active
              accountKey={receiptAccountKey ?? undefined}
              mailboxGrantRevision={gmail.status?.mailbox_grant_revision ?? undefined}
              userId={userId}
              vaultKey={vaultKey}
              vaultOwnerToken={vaultOwnerToken}
              isConnected
              idTokenProvider={user?.getIdToken ? idTokenProvider : null}
              onRequestVaultUnlock={requestVaultUnlock}
              onEnableGmailSend={handleEnableGmailSend}
            />
          </GmailVerificationOnboarding>
        </div>
      ) : null}
    </div>
  );
  const content = (
    <AppPageShell ref={nativeFrame}
      as="div"
      width="agent"
      headerContentSpacing="compact"
      data-one-type-scale={standaloneKyc ? undefined : "16-14-12"}
      className={`${mailStyles.typography} ${journeyVariant === "workspace" && !standaloneKyc ? mailStyles.workspaceClearance : `${!standaloneKyc ? mailStyles.fullPageTitle : ""} pb-[calc(var(--app-bottom-fixed-ui,96px)+1.5rem)]`}`}
      nativeTest={{
        routeId: standaloneKyc
          ? ROUTES.ONE_KYC
          : journeyVariant === "workspace"
            ? ROUTES.GMAIL
            : ROUTES.ONE_SETUP_GMAIL,
        marker: standaloneKyc
          ? "native-route-one-kyc"
          : journeyVariant === "workspace"
            ? "native-route-gmail"
            : "native-route-one-setup-gmail",
        authState: user ? "authenticated" : loading ? "pending" : "anonymous",
        dataState: isConnected ? "loaded" : "unavailable-valid",
      }}
    >
      {transitionDialog}
      <AppPageHeaderRegion
        className={
          undefined
        }
      >
        {standaloneKyc ? (
          <SurfaceCard className="p-[18px] [--foundation-title1-size:var(--type-page-title-size)] [--foundation-title1-line:var(--type-page-title-line)]">
            <PageHeader
              title="KYC"
              description="Review information requests and approve each response."
              leading={
                <AgentHeaderIcon
                  icon={KycAgentIcon}
                  className="rounded-[10px] bg-[color:var(--app-accent-surface)] text-[color:var(--app-accent-deep)]"
                />
              }
            />
          </SurfaceCard>
        ) : (
        <PageHeader
          title="Mail"
          titleVisuallyHidden={journeyVariant === "workspace"}
          titleRole={journeyVariant === "workspace" ? "agent" : "page"}
          // The workspace names the mailbox in its top bar and manages connections through Manage mailboxes.
          description={privateMail || (journeyVariant === "workspace" && isConnected) ? undefined : pageTitle}
          actions={
            !privateMail && isConnected && journeyVariant === "onboarding" ? (
              <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
                <Button
                  variant="destructive"
                  effect="fade"
                  onClick={() => setShowDisconnectConfirm(true)}
                  disabled={gmailActionBusy !== null}
                  className="w-full sm:w-auto sm:min-w-[150px]"
                  data-voice-control-id="disconnect_gmail"
                  data-voice-label="Disconnect Gmail"
                  data-voice-purpose="disconnects Mail from Hussh."
                >
                  Disconnect
                </Button>
              </div>
            ) : null
          }
        />
        )}
      </AppPageHeaderRegion>

      <AppPageContentRegion
        className={
          undefined
        }
      >
        <SurfaceStack compact>
          {privateMail && mailSession ? (
            <MailHeader
              placement="top-bar"
              email={mailSession.viewAll ? "All Mail" : privateMailbox?.email ?? null}
              attentionCount={mailSession.viewAll
                ? Object.values(mailSession.attentionCounts).reduce((sum, count) => sum + count, 0)
                : (privateMailbox ? mailSession.attentionCounts[privateMailbox.accountId] : undefined) ?? mailSession.brief?.attention.length ?? 0}
              busy={gmailActionBusy !== null}
              // Every mailbox counts toward the cap, readable or not; choosing one that cannot be read signs it in again.
              accounts={mailSession.accounts.map(row => ({ id: row.accountId, email: row.email || "Connected mailbox", needsReconnect: !row.capabilities.read }))}
              selectedId={mailSession.viewAll ? "all" : privateMailbox?.accountId ?? null}
              allMail={mailSession.accounts.filter(row => row.status === "connected" && row.capabilities.read).length > 1
                ? { count: Object.values(mailSession.attentionCounts).reduce((sum, count) => sum + count, 0) }
                : undefined}
              onChoose={mailSession.choose}
              onAddAccount={addPrivateMailbox}
              onReconnectAccount={(id) => reconnectPrivateMailbox(mailSession.accounts.find(row => row.accountId === id))}
              maxAccounts={MAX_MAIL_ACCOUNTS}
              counts={mailSession.attentionCounts}
            />
          ) : null}
          {privateMail && mailSession && privateMailboxConnect.refusal ? (
            <PrivateMailConnectRefusal
              message={privateMailboxConnect.refusal}
              busy={gmailActionBusy !== null}
              onRetry={privateMailboxConnect.retry}
            />
          ) : null}
          {journeyVariant === "workspace" && !standaloneKyc && !privateMail && isConnected ? (
            <MailHeader
              placement="top-bar"
              email={gmail.status?.google_email ?? null}
              attentionCount={mailBrief.brief.data?.attention.length ?? 0}
              busy={gmailActionBusy !== null || loadingStatus}
            />
          ) : null}

          {journeyVariant === "workspace" && !standaloneKyc ? (
            <NativeMailReactOnly>
              <GmailWorkspaceNavigation
                value={workspace}
                onValueChange={setWorkspace}
              />
            </NativeMailReactOnly>
          ) : null}

          {journeyVariant === "onboarding" ? mailStatusPanel : null}

          {journeyVariant === "onboarding" && onFinishSetup && onSkipSetup ? (
            <SetupCompletionFooter
              label={isConnected ? "Finish Mail setup" : "Skip Mail setup"}
              onComplete={isConnected ? onFinishSetup : onSkipSetup}
              busy={isConnected ? finishingSetup : skippingSetup}
              disabled={gmailActionBusy !== null}
              controlId={
                isConnected ? "finish_gmail_setup" : "skip_gmail_setup"
              }
              actionId={isConnected ? "setup.finish_gmail" : "setup.skip_gmail"}
              purpose={
                isConnected
                  ? "records verified Gmail connection and returns to setup."
                  : "returns to setup without recording Mail as complete."
              }
              variant={isConnected ? "blue-gradient" : "none"}
              effect={isConnected ? "fill" : "fade"}
              supportingText={
                isConnected
                  ? undefined
                  : "You can connect Gmail from setup whenever you are ready."
              }
            />
          ) : null}

          {standaloneKyc ? kycPanel : journeyVariant === "workspace" ? (
            <GmailWorkspacePanels
              value={workspace}
              onValueChange={setWorkspace}
              panels={{
                overview: mailSession?.resolving ? <MailHero variant="overview"><h2>Your mail</h2></MailHero> : privateMail ? (privateMailbox ? <PrivateMailOverview key={privateMailbox.credentialId} mailbox={privateMailbox}
                    onDraft={requestPrivateDraft} onOpenFollowups={() => setWorkspace("followups")}
                    onReconnect={() => reconnectPrivateMailbox(privateMailbox)} onUnlock={() => setShowVaultUnlock(true)} /> : privateMailState) : (
                  <>
                    {!isConnected ? mailStatusPanel : null}
                    {isConnected ? (
                      <>
                        <MailBriefSections {...briefProps} banner={{name:user?.displayName, changeHistory:mailBrief.changeHistory}} onCompose={handleComposeMail}/>
                      </>
                    ) : null}
                  </>
                ),
                followups: mailSession?.resolving ? <MailHero variant="followups"><h2>Follow-ups</h2></MailHero> : privateMail ? (privateMailbox && userId && vaultKey && vaultOwnerToken ?
                  <MailFollowupsScreen
                    key={JSON.stringify([privateMailbox.credentialId, mailSession?.viewAll])}
                    savedTasks={mailSession?.viewAll ? mailSession.allMailTasks : mailSession?.savedTasks}
                    allMailAccounts={mailSession?.viewAll ? mailSession.accounts.map(row => ({
                      ...row, ownerName: ownerSignatureName(user, row.email),
                    })) : undefined}
                    account={privateMailbox.accountId}
                    connection={privateMailbox.credentialId}
                    verifiedAddress={privateMailbox.email ?? undefined}
                    ownerName={ownerSignatureName(user, privateMailbox.email)}
                    overviewAttentionCount={mailSession?.viewAll
                      ? Object.values(mailSession.attentionCounts).reduce((sum, count) => sum + count, 0)
                      : mailSession?.attentionCounts[privateMailbox.accountId] ?? 0}
                    onOpenOverview={() => setWorkspace("overview")}
                    session={{ userId, vaultKey, vaultOwnerToken }} /> :
                  privateMailbox ? <PrivateMailState cause="checking" onReconnect={() => {}} onAdd={addPrivateMailbox} onRetry={() => mailSession?.refresh()} /> : privateMailState) : (
                  <>
                    {!isConnected ? mailStatusPanel : null}
                    {isConnected ? (
                      userId && isVaultUnlocked && vaultKey && vaultOwnerToken ?
                        <MailFollowupsEntry key={JSON.stringify([userId,receiptAccountKey,snapshotVaultSessionEpoch()])}
                          session={{userId,vaultKey,vaultOwnerToken}}
                          fallback={<MailFollowups
                        brief={mailBrief.brief}
                        mailboxAddress={mailboxAddress}
                        mailboxPortrait={mailboxPortrait}
                        draftBusy={draftBusy}
                        draftFailure={draftFailure}
                        onWhy={setWhyTarget}
                        onDraft={briefProps.onDraft}
                        onDraftIntent={briefProps.onDraftIntent}
                        onOpenIntent={briefProps.onOpenIntent}
                        stage={briefProps.stage}
                        onRetry={mailBrief.refresh}
                        onReconnect={() => void handleConnectGmail()}
                        onUnlock={() => setShowVaultUnlock(true)}
                      />} /> :
                        <MailFollowups
                        brief={mailBrief.brief}
                        mailboxAddress={mailboxAddress}
                        mailboxPortrait={mailboxPortrait}
                        draftBusy={draftBusy}
                        draftFailure={draftFailure}
                        onWhy={setWhyTarget}
                        onDraft={briefProps.onDraft}
                        onDraftIntent={briefProps.onDraftIntent}
                        onOpenIntent={briefProps.onOpenIntent}
                        stage={briefProps.stage}
                        onRetry={mailBrief.refresh}
                        onReconnect={() => void handleConnectGmail()}
                        onUnlock={() => setShowVaultUnlock(true)}
                      />
                    ) : null}
                  </>
                ),
              }}
            />
          ) : null}
          {journeyVariant === "workspace" && !standaloneKyc && manageableMailboxes.length > 0 ? (
            <MailManageMailboxes mailboxes={manageableMailboxes} busy={gmailActionBusy !== null} onDisconnect={disconnectMailbox} />
          ) : null}
        </SurfaceStack>
      </AppPageContentRegion>

      {draftRequest && privateMailbox && userId && vaultKey && vaultOwnerToken &&
        draftRequest.scope === JSON.stringify([userId, privateMailbox.credentialId, snapshotVaultSessionEpoch()]) && (
          <AdaptiveDetailSurface open title="Review draft" eyebrow={draftRequest.title} headerTextOverflow="wrap"
            surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${briefStyles.composerSurface}`} desktopMaxWidthClassName="sm:!max-w-[600px]"
            mobilePresentation="sheet" showCloseButton={!draftSaving} onOpenChange={open => { if (!open && !draftSaving) setDraftRequest(undefined); }}>
            <MailFollowupsScreen key={draftRequest.id} account={privateMailbox.accountId} connection={privateMailbox.credentialId}
              verifiedAddress={privateMailbox.email ?? undefined} ownerName={ownerSignatureName(user, privateMailbox.email)} savedTasks={mailSession?.savedTasks}
              session={{ userId, vaultKey, vaultOwnerToken }} draftRequest={draftRequest}
              onDraftSavingChange={setDraftSaving}
              onDraftSaved={(message) => { setDraftRequest(undefined); toast.success(message, { position: "top-center" }); }} />
          </AdaptiveDetailSurface>
        )}
      <MailWhySheet
        target={whyTarget}
        vaultOwnerToken={vaultOwnerToken ?? null}
        expectedAccount={gmail.status?.google_sub ?? null}
        onClose={() => setWhyTarget(null)}
        onReconnect={() => void handleConnectGmail()}
        onUnlock={() => setShowVaultUnlock(true)}
      />
      {user ? (
        <VaultUnlockDialog
          user={user}
          open={showVaultUnlock}
          onOpenChange={setShowVaultUnlock}
          title="Set up your private vault"
          description="Set up your private vault to use your mail."
          onSuccess={() => {
            setShowVaultUnlock(false);
            toast.success("Private vault is ready.");
          }}
        />
      ) : null}
      <NativeMailReactOnly><AlertDialog
        open={showDisconnectConfirm}
        onOpenChange={setShowDisconnectConfirm}
      >
        <TaskAlertDialogContent taskSize="confirm" data-one-type-scale="16-14-12" className={`${mailStyles.typography} ${mailStyles.portal}`}>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Gmail?</AlertDialogTitle>
            <AlertDialogDescription>
              Stops Mail access, and deletes saved receipts and summaries from
              Hussh. Information saved to private memory stays.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-row">
            <AlertDialogCancel size="action" disabled={gmailActionBusy === "disconnect"}>
              Keep connected
            </AlertDialogCancel>
            <AlertDialogAction
              size="flow"
              variant="destructive"
              className={`${roleSolid("danger").fill} ${roleSolid("danger").fg} hover:bg-[color:var(--app-destructive)] hover:opacity-90`}
              disabled={gmailActionBusy === "disconnect"}
              onClick={(event) => {
                event.preventDefault();
                void handleDisconnectGmail();
              }}
            >
              {gmailActionBusy === "disconnect" ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : null}
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog></NativeMailReactOnly>
    </AppPageShell>
  );
  // The KYC screen has no native presentation of its own: with no owner the native layer stays off and the web screen shows.
  return <NativeMailRoute frame={nativeFrame} model={{ owner: standaloneKyc || privateMail ? null : userId, onboarding: journeyVariant === "onboarding", view: workspace,
    selectView: setWorkspace, connected: isConnected, rootOnly: showDisconnectConfirm || workspace === "overview" || workspace === "followups" || workspace === "kyc" && !isConnected, webChild: showVaultUnlock, root: nativeRoot,
    confirmation: showDisconnectConfirm ? { title: "Disconnect Gmail?", description: "Stops Mail access, and deletes saved receipts and summaries from Hussh. Information saved to private memory stays.",
      confirm: { key: "disconnect-confirm", label: "Disconnect", destructive: true, enabled: gmailActionBusy !== "disconnect", pending: gmailActionBusy === "disconnect", run: async () => { await handleDisconnectGmail(); } },
      cancelLabel: "Keep connected", cancel: () => setShowDisconnectConfirm(false) } : undefined }}>{content}</NativeMailRoute>;
}
