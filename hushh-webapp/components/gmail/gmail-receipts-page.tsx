"use client";

import { MAX_MAIL_ACCOUNTS, useMailOnScreen, usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { MailFollowupsScreen, type MailDraftRequest } from "./mail-followups-screen";
import { PrivateMailConnectRefusal, PrivateMailState } from "./private-mail-state";
import { usePrivateMailboxConnect } from "./use-private-mailbox-connect";
import { disconnectPrivateMailAccount } from "@/lib/services/private-google-connections";
import { MailHero } from "./mail-hero";
import { PrivateMailOverview, type PrivateDraftRequest } from "./private-mail-overview";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { ownerUsesPrivateConnectorCustody, rememberPrivateConnectorCustody } from '@/lib/one/connector-custody';
import { connectGoogleConnector, connectRefusalMessage } from '@/lib/one/google-native-connect';
import { requestGoogleConnectorPhoneHandoff } from '@/lib/one/google-connector-intent';
import { useGoogleConnectorTransitionReview } from '@/components/connections/google-connector-transition-review';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Capacitor } from "@capacitor/core";
import { usePathname } from "next/navigation";
import { Loader2, Lock, RefreshCw } from "@/components/icons";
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
import { ReceiptHistory } from "@/components/gmail/receipt-history";
import { ReceiptSyncToolbar, receiptSyncStatus } from "@/components/gmail/receipt-sync-toolbar";
import { GmailRecentReceipts } from "@/components/gmail/gmail-recent-receipts";
import { ReceiptNoticeProvider } from "@/components/gmail/receipts/receipt-notice-context";
import { ReceiptTrackingProvider } from "@/components/gmail/receipts/receipt-tracking-context";
import { ReceiptsHeader, type ReceiptsView } from "@/components/gmail/receipts/receipts-chrome";
import { ReceiptsActivitySheet } from "@/components/gmail/receipts/receipts-activity";
import { RecurringView } from "@/components/gmail/receipts/recurring-view";
import { GmailReceiptMemorySave } from "@/components/gmail/gmail-receipt-memory-save";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { CacheService } from "@/lib/services/cache-service";
import { MailReceiptResourceService } from "@/lib/services/mail-receipt-resource-service";
import { receiptSnapshotRows, type ReceiptSnapshot } from "@/lib/mail/receipt-snapshot";
import { resolveSavedReceiptMerchantBrand } from "@/lib/mail/receipt-merchant-registry";
import { buildRecentReceiptRows } from "@/lib/profile/gmail-receipt-presentation";
import { loadReceiptSnapshot, receiptStoreVersion } from "@/lib/mail/receipt-store";
import { GmailVerificationOnboarding } from "@/components/gmail/gmail-verification-onboarding";
import {
  GmailWorkspaceNavigation,
  GmailWorkspacePanels,
  gmailWorkspaceTab,
  type GmailWorkspace,
} from "@/components/gmail/gmail-workspace-navigation";
import { MailConnectionStatus } from "@/components/gmail/mail-kyc-connect-entry";
import { useMailSignInMeasurement } from "@/components/gmail/use-mail-sign-in-measurement";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { NativeMailRoute, NativeMailReactOnly, type MailNativeSection } from "@/components/gmail/native-mail-workspace";
import { MailBriefPanel } from "@/components/gmail/mail-brief-panel";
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
import { SurfaceInset, SurfaceStack } from "@/components/app-ui/surfaces";
import { Skeleton } from "@/components/ui/skeleton";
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
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { subscribeDurableOwnerReset } from "@/lib/services/secure-durable-resource-service";
import { openMailComposeInChat, openMailReplyInChat } from "@/lib/mail/mail-compose-handoff";
import type { MailReplySource } from "@/lib/mail/mail-overview-client";
import { clearMailOverviewMemory } from "@/lib/mail/use-mail-overview";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import {
  resolveGmailStatusSummary,
  sanitizeGmailUserMessage,
} from "@/lib/profile/mail-flow";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import {
  clearCachedGmailReceipts,
  getCachedGmailReceipts,
  isCachedGmailReceiptScanResumable,
  mergeCachedReceiptItems,
  upsertCachedGmailReceipt,
} from "@/lib/profile/gmail-receipts-cache";
import {
  getGmailWorkspaceSession,
  setGmailWorkspaceSession,
} from "@/lib/profile/gmail-workspace-session";
import {
  GmailReceiptsService,
  isReceiptConnectionLostError,
  type ReceiptListItem,
} from "@/lib/services/gmail-receipts-service";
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
const RECEIPT_SCAN_MAX_PAGES = 50;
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

const RECEIPT_PLACEHOLDER_ROWS = 8;

function ReceiptListSkeleton() {
  return (
    <SurfaceInset
      aria-busy="true"
      aria-label="Loading receipts"
      aria-live="polite"
      className="space-y-3 px-3 py-3 sm:px-4 sm:py-4"
    >
      <p className="sr-only">
        Loading your receipts. Mail remains available while the list is
        prepared.
      </p>
      <Skeleton className="h-9 w-full" />
      <div className="divide-y divide-border/70 overflow-hidden rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]">
        {Array.from({ length: RECEIPT_PLACEHOLDER_ROWS }, (_, index) => (
          <div
            className="flex items-center justify-between gap-3 px-3 py-2.5"
            key={index}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Skeleton className="size-9 shrink-0 rounded-[10px]" />
              <Skeleton className="h-4 w-full max-w-40" />
            </div>
            <Skeleton className="h-4 w-24 shrink-0" />
          </div>
        ))}
      </div>
    </SurfaceInset>
  );
}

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
   * shows none of Mail's own tabs, brief or receipts.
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
  const [receipts, setReceipts] = useState<ReceiptListItem[]>([]);
  const [savedReceiptSnapshot, setSavedReceiptSnapshot] = useState<{ scope: string | null; value: ReceiptSnapshot } | null>(null);
  const savedReceiptSnapshotRef = useRef(savedReceiptSnapshot);
  savedReceiptSnapshotRef.current = savedReceiptSnapshot;
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [loadingReceipts, setLoadingReceipts] = useState(false);
  const [receiptListReady, setReceiptListReady] = useState(false);
  const [receiptListError, setReceiptListError] = useState<string | null>(null);
  const [receiptRestoreFailed, setReceiptRestoreFailed] = useState(false);
  const [receiptRestorePending, setReceiptRestorePending] = useState(false);
  const receiptListRetryPage = 1;
  // Mail rejected the saved login (expired or revoked). Another read cannot
  // succeed, so the page asks for a reconnect instead of offering Try again.
  const [receiptConnectionLost, setReceiptConnectionLost] = useState(false);
  // Counts finished syncs. The memory save control saves each one once; the ref
  // records which are already covered, across the control's own remounts.
  const [receiptCompletion, setReceiptCompletion] = useState<{ scope: string; count: number; generation?: number; revision?: number } | null>(null);
  const [receiptSourceAliases, setReceiptSourceAliases] = useState<Record<string, string>>({});
  const receiptMemorySavedCompletionRef = useRef(0);
  const [receiptScanReachedLimit, setReceiptScanReachedLimit] = useState(false);
  const [receiptScanInProgress, setReceiptScanInProgress] = useState(false);
  const [_receiptScanProgress, setReceiptScanProgress] = useState<{
    page: number;
    maxPages: number;
    waitingForActiveScan: boolean;
  } | null>(null);
  const [showVaultUnlock, setShowVaultUnlock] = useState(false);
  const [_receiptSyncFeedback, setReceiptSyncFeedback] = useState<{
    message: string;
    tone: "neutral" | "success" | "error";
  } | null>(null);
  const [gmailActionBusy, setGmailActionBusy] = useState<
    "connect" | "disconnect" | null
  >(null);
  const [gmailPopupAttempt, setGmailPopupAttempt] =
    useState<GmailOAuthPopupAttempt | null>(null);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [nativeReceiptDetails, setNativeReceiptDetails] = useState(false);
  const [nativeHistory, setNativeHistory] = useState(false);
  const [receiptsView, setReceiptsView] = useState<ReceiptsView>("all");
  const [activityOpen, setActivityOpen] = useState(false);
  useBackLayer(normalizeStaticExportPathname(pathname), nativeHistory ? 2 : 0, () => { setNativeHistory(false); return true; });

  const receiptsRef = useRef<ReceiptListItem[]>([]);
  const receiptEvidenceRef = useRef<ReceiptListItem[]>([]);
  const receiptReadsClosedRef = useRef(false);
  const receiptLoadSequenceRef = useRef(0);
  const receiptScanAbortRef = useRef<AbortController | null>(null);
  const receiptConnectionLostRef = useRef(false);
  const receiptPersistenceFailedRef = useRef(false);
  const receiptConnectionLostAtRef = useRef<string | null>(null);
  const refreshGmailStatusRef = useRef<
    ((options?: { force?: boolean }) => Promise<unknown>) | null
  >(null);
  const receiptScanPromiseRef = useRef<Promise<boolean | null> | null>(null);
  const receiptAccountKeyRef = useRef<string | null>(null);
  const displayedReceiptScopeRef = useRef<string | null>(null);
  const settledGmailPopupAttemptRef = useRef<string | null>(null);
  const gmailPopupRef = useRef<Window | null>(null);
  const gmailOwnerIdRef = useRef<string | null>(userId);
  const sealedReceiptAccessRef = useRef({
    isUnlocked: isVaultUnlocked,
    ownerToken: vaultOwnerToken,
    key: vaultKey,
  });
  useLayoutEffect(() => {
    const owner = userId;
    const previousAccess = sealedReceiptAccessRef.current;
    if (gmailOwnerIdRef.current !== owner || previousAccess.ownerToken !== vaultOwnerToken || previousAccess.isUnlocked !== isVaultUnlocked) {
      receiptLoadSequenceRef.current += 1;
      receiptScanAbortRef.current?.abort();
      receiptScanAbortRef.current = null;
      receiptScanPromiseRef.current = null;
      if (gmailOwnerIdRef.current !== owner) receiptReadsClosedRef.current = false;
    }
    if (!isVaultUnlocked || gmailOwnerIdRef.current !== owner || previousAccess.key !== vaultKey) {
      if (gmailOwnerIdRef.current) MailReceiptResourceService.clear(gmailOwnerIdRef.current);
      receiptsRef.current = []; receiptEvidenceRef.current = []; savedReceiptSnapshotRef.current = null;
      setReceipts([]); setSavedReceiptSnapshot(null); setReceiptSourceAliases({});
      setReceiptRestoreFailed(false); setReceiptRestorePending(false);
      setReceiptCompletion(null); setTotal(0); setReceiptListReady(false);
    }
    gmailOwnerIdRef.current = owner;
    sealedReceiptAccessRef.current = { isUnlocked: isVaultUnlocked, ownerToken: vaultOwnerToken, key: vaultKey };
    if (owner) MailReceiptResourceService.retireObsolete(owner);
  }, [userId, vaultOwnerToken, isVaultUnlocked, vaultKey]);
  useEffect(() => {
    setLoadingReceipts(false);
    setReceiptScanInProgress(false);
    setReceiptScanProgress(null);
  }, [userId, vaultOwnerToken, isVaultUnlocked, vaultKey]);
  useEffect(() => { setGmailActionBusy(null); }, [userId]);
  // Mail has three tabs; a stale or forwarded `kyc` never selects one of them.
  const resolvedInitialWorkspace: GmailWorkspace = standaloneKyc
    ? "kyc"
    : journeyVariant === "onboarding"
      ? "receipts"
      : gmailWorkspaceTab(forceWorkspace ?? getGmailWorkspaceSession(userId, pathname, initialWorkspace));
  const [workspace, setWorkspaceState] = useState<GmailWorkspace>(
    resolvedInitialWorkspace,
  );
  useEffect(() => { setNativeHistory(false); }, [workspace, userId]);
  useEffect(() => { setNativeReceiptDetails(false); }, [userId]);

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
          ? "receipts"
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
  const receiptsWorkspaceActive =
    journeyVariant === "onboarding" || workspace === "receipts";
  // Opening Mail with the vault unlocked brings every tab up to date in the background, whichever
  // tab is showing: the saved receipts appear at once and One reads new mail behind them.
  const mailSyncActive = receiptsWorkspaceActive || (journeyVariant === "workspace" && !standaloneKyc);

  useEffect(() => {
    receiptsRef.current = receipts;
  }, [receipts]);

  const hasSealedReceiptAccess = Boolean(vaultOwnerToken && isVaultUnlocked);
  const receiptSyncAllowedRef = useRef(true);

  const runReceiptScan = useCallback(async (_nextPage: number, manual = false): Promise<boolean | null> => {
    const owner = userId; const account = receiptAccountKeyRef.current;
    if (!user || !owner || !account || !vaultKey || !vaultOwnerToken || !isVaultUnlocked || receiptReadsClosedRef.current || !receiptSyncAllowedRef.current) return null;
    const controller = new AbortController(); receiptScanAbortRef.current = controller;
    const sequence = ++receiptLoadSequenceRef.current;
    const isCurrent = () => !controller.signal.aborted && gmailOwnerIdRef.current === owner &&
      receiptAccountKeyRef.current === account && receiptLoadSequenceRef.current === sequence &&
      sealedReceiptAccessRef.current.isUnlocked && !receiptReadsClosedRef.current;
    // Automatic entry/focus scans are not new owner attempts. Retain the
    // original admission only for an explicit retry of this scan.
    const attempt = manual ? captureProductAttempt("profile.gmail.sync_now", owner) : null;
    attempt?.started();
    setLoadingReceipts(true); receiptPersistenceFailedRef.current = false;
    try {
      const result = await MailReceiptResourceService.refresh({ userId: owner, vaultKey, vaultOwnerToken,
        isCurrent: () => gmailOwnerIdRef.current === owner && receiptAccountKeyRef.current === account &&
          sealedReceiptAccessRef.current.key === vaultKey && sealedReceiptAccessRef.current.ownerToken === vaultOwnerToken &&
          sealedReceiptAccessRef.current.isUnlocked && !receiptReadsClosedRef.current && receiptSyncAllowedRef.current }, account,
        () => user.getIdToken(), { privateMailbox: privateMailbox ?? undefined, force: manual, onPage: (_items, page) => {
          if (isCurrent()) {
            receiptsRef.current = _items; receiptEvidenceRef.current = _items;
            setReceiptSourceAliases(previous => ({ ...previous, ...Object.fromEntries(_items.flatMap(item => item.event_id && item.source_id ? [[item.event_id, item.source_id]] : [])) }));
            setReceiptScanProgress({ page, maxPages: RECEIPT_SCAN_MAX_PAGES, waitingForActiveScan: false });
          }
        } });
      if (!isCurrent()) return null;
      setReceipts([]);
      setSavedReceiptSnapshot({ scope: `${owner}\u0000${account}`, value: result.snapshot });
      setReceiptListReady(true); setReceiptListError(null); setHasMore(false);
      setTotal(result.snapshot.coverage.source_count); setReceiptScanReachedLimit(!result.complete);
      if (result.complete) setReceiptCompletion(previous => ({ scope: `${owner}\u0000${account}`, count: (previous?.count ?? 0) + 1,
        generation: result.generation, revision: result.revision }));
      if (result.complete) attempt?.settled("returned");
      return result.complete;
    } catch (error) {
      if (!isCurrent()) return null;
      // A retired session, deadline or incomplete scan supplies no terminal
      // result. Never turn its absence into a failure email.
      if (!(error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) attempt?.settled("failed");
      if ((error as { code?: string }).code === "GMAIL_RECEIPT_ACCOUNT_CHANGED") {
        void refreshGmailStatusRef.current?.({ force: true });
      }
      if (isReceiptConnectionLostError(error)) {
        receiptConnectionLostRef.current = true; setReceiptConnectionLost(true);
        void refreshGmailStatusRef.current?.({ force: true });
      }
      setReceiptListError("Mail couldn’t update. Your saved receipts are safe.");
      return false;
    } finally {
      if (receiptScanAbortRef.current === controller) {
        receiptScanAbortRef.current = null; receiptScanPromiseRef.current = null;
        setLoadingReceipts(false); setReceiptScanProgress(null);
      }
    }
  }, [isVaultUnlocked, privateMailbox, user, userId, vaultOwnerToken, vaultKey]);

  // Connected Mail starts automatically; saved collections catch up when stale.
  // A shared scan keeps running
  // across Mail tabs, and a repeated action joins the running scan instead of
  // aborting it or starting another provider scan.
  const loadReceipts = useCallback(
    (nextPage: number, manual = false): Promise<boolean | null> => {
      if (receiptScanAbortRef.current && receiptScanPromiseRef.current) {
        return receiptScanPromiseRef.current;
      }
      const scan = runReceiptScan(nextPage, manual);
      if (receiptScanAbortRef.current) receiptScanPromiseRef.current = scan;
      return scan;
    },
    [runReceiptScan],
  );

  useEffect(
    () => () => {
      receiptLoadSequenceRef.current += 1;
      receiptScanAbortRef.current?.abort();
      receiptScanAbortRef.current = null;
    },
    [],
  );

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
  receiptSyncAllowedRef.current = gmail.status?.receipt_sync_available !== false;
  receiptAccountKeyRef.current = receiptAccountKey;
  useEffect(() => {
    if (userId) MailReceiptResourceService.retireObsolete(userId);
  }, [userId, gmail.status?.receipt_sync_available]);
  const historySession = useMemo(() => userId && vaultKey && vaultOwnerToken && isVaultUnlocked ? {
    userId, vaultKey, vaultOwnerToken,
    isCurrent: () => gmailOwnerIdRef.current === userId && sealedReceiptAccessRef.current.isUnlocked &&
      sealedReceiptAccessRef.current.key === vaultKey && sealedReceiptAccessRef.current.ownerToken === vaultOwnerToken,
  } : null, [userId, vaultKey, vaultOwnerToken, isVaultUnlocked]);
  const prefsSession = useMemo(
    () =>
      isVaultUnlocked && userId && vaultKey && vaultOwnerToken
        ? {
            userId,
            vaultKey,
            vaultOwnerToken,
            privateMailbox: privateMailbox ?? undefined,
            isCurrent: () =>
              gmailOwnerIdRef.current === userId &&
              sealedReceiptAccessRef.current.isUnlocked &&
              sealedReceiptAccessRef.current.key === vaultKey &&
              sealedReceiptAccessRef.current.ownerToken === vaultOwnerToken,
          }
        : null,
    [isVaultUnlocked, userId, vaultKey, vaultOwnerToken, privateMailbox],
  );
  const receiptDisplayScope = userId
    ? `${userId}\u0000${String(receiptAccountKey || "")}`
    : null;
  const receiptResource = useSyncExternalStore(MailReceiptResourceService.subscribe,
    () => MailReceiptResourceService.peek(userId ?? "", receiptAccountKey ?? ""),
    () => MailReceiptResourceService.peek("", ""));
  const currentSavedSnapshot = hasSealedReceiptAccess && sealedReceiptAccessRef.current.key === vaultKey ? receiptResource.snapshot ?? (savedReceiptSnapshot?.scope === receiptDisplayScope
    ? savedReceiptSnapshot.value : null) : null;
  const hasVerifiedReceiptSnapshot = Boolean(currentSavedSnapshot && hasSealedReceiptAccess);
  const receiptSyncCompletion = receiptCompletion?.scope === receiptDisplayScope ? receiptCompletion?.count ?? 0 : 0;
  // Effects clear the previous account's state after paint. Gate every
  // receipt projection during the first render of a different owner/account.
  const receiptDisplayScopeCurrent =
    displayedReceiptScopeRef.current === receiptDisplayScope;
  const visibleReceipts = useMemo(() => receiptDisplayScopeCurrent ? receipts : [], [receiptDisplayScopeCurrent, receipts]);
  const visibleSavedRows = useMemo(() => {
    if (!currentSavedSnapshot || !hasSealedReceiptAccess) return undefined;
    const savedRows = receiptSnapshotRows(currentSavedSnapshot);
    const savedIds = new Set(savedRows.map(row => row.id));
    const savedSources = new Set(savedRows.flatMap(row => row.sourceReceiptKeys.map(key => receiptSourceAliases[key]).filter(Boolean)));
    const normalizedIdentifier = (value: string) => value.trim().toUpperCase().replace(/\s+/g, " ");
    // Preserve already-decided saved groups until the complete pass is verified.
    // Source hashes also catch a single event whose display group ID later changes.
    const freshRows = buildRecentReceiptRows(visibleReceipts, receiptAccountKey).filter(row =>
      !savedIds.has(row.id) && !row.sourceReceiptKeys.some(key => savedSources.has(key)) &&
      // Defer a possible new event for a saved transaction until the complete
      // pass can use the unchanged canonical grouping rules.
      (row.eventTimeline.some(event => event.eventKind === "refund" || event.eventKind === "cancellation") ||
        savedRows.filter(saved => saved.displayKind === "merchant" && row.displayKind === "merchant" &&
          (saved.brandKey ? saved.brandKey === row.brandKey : saved.merchantName === row.merchantName && saved.logoDomain === row.logoDomain) &&
          !saved.eventTimeline.some(event => event.eventKind === "refund" || event.eventKind === "cancellation") &&
          row.identifiers.some(identifier => ["order", "invoice", "receipt", "pnr"].includes(identifier.kind) &&
            saved.identifiers.some(other => other.kind === identifier.kind && normalizedIdentifier(other.value) === normalizedIdentifier(identifier.value))) &&
          !row.identifiers.some(identifier => saved.identifiers.some(other => other.kind === identifier.kind &&
            normalizedIdentifier(other.value) !== normalizedIdentifier(identifier.value))))
          .length !== 1));
    return [...freshRows, ...savedRows];
  }, [currentSavedSnapshot, hasSealedReceiptAccess, visibleReceipts, receiptAccountKey, receiptSourceAliases]);
  // Each saved receipt's sealed routing key, so One's mailbox check reads the same emails the list shows.
  const noticeLocators = useMemo(() => ({
    ...receiptSourceAliases,
    ...Object.fromEntries((currentSavedSnapshot?.rows ?? []).flatMap(row => row.events.flatMap(event => event.locator ? [[event.ref, event.locator] as const] : []))),
  }), [currentSavedSnapshot, receiptSourceAliases]);
  const [openReceiptRequest, setOpenReceiptRequest] = useState<{ key: string; nonce: number } | null>(null);
  const receiptRowsForRecurring = useMemo(
    () => visibleSavedRows ?? buildRecentReceiptRows(visibleReceipts, gmail.status?.google_sub || gmail.status?.google_email || null),
    [visibleSavedRows, visibleReceipts, gmail.status?.google_sub, gmail.status?.google_email],
  );
  const visibleTotal = currentSavedSnapshot?.coverage.source_count ?? (receiptDisplayScopeCurrent ? total : 0);
  const visibleHasMore = receiptDisplayScopeCurrent && hasMore;
  const hasStoredReceipts = visibleReceipts.length > 0 || Boolean(visibleSavedRows?.length);

  useEffect(() => {
    if (displayedReceiptScopeRef.current === receiptDisplayScope) return;
    displayedReceiptScopeRef.current = receiptDisplayScope;
    setReceiptRestoreFailed(false); setReceiptRestorePending(false);
    receiptLoadSequenceRef.current += 1;
    receiptScanAbortRef.current?.abort();
    receiptScanAbortRef.current = null;
    receiptScanPromiseRef.current = null;
    receiptsRef.current = []; receiptEvidenceRef.current = [];
    setReceipts([]);
    setSavedReceiptSnapshot(null);
    setReceiptSourceAliases({});
    setPage(1);
    setHasMore(false);
    setTotal(0);
    setReceiptScanReachedLimit(false);
    setLoadingReceipts(false);
    setReceiptScanInProgress(false);
    setReceiptScanProgress(null);
    setReceiptListReady(false);
    setReceiptListError(null);
    receiptConnectionLostRef.current = false;
    setReceiptConnectionLost(false);
    setReceiptSyncFeedback(null);
  }, [receiptDisplayScope]);

  const loadReceiptDetail = useCallback(
    async (sourceId: string, signal: AbortSignal, invoiceIndex?: number) => {
      if (!user || !userId || !vaultOwnerToken || !isVaultUnlocked) {
        throw new Error("Open your private vault to view this receipt.");
      }
      const detailOwnerId = userId;
      const detailAccountKey = receiptAccountKey;
      const detailOwnerToken = vaultOwnerToken;
      const detailVaultEpoch = snapshotVaultSessionEpoch();
      const ensureCurrent = () => {
        const access = sealedReceiptAccessRef.current;
        if (
          signal.aborted ||
          gmailOwnerIdRef.current !== detailOwnerId ||
          receiptAccountKeyRef.current !== detailAccountKey ||
          !access.isUnlocked ||
          access.ownerToken !== detailOwnerToken ||
          !isVaultSessionEpochCurrent(detailVaultEpoch)
        ) {
          throw new DOMException(
            "Receipt detail request was cancelled.",
            "AbortError",
          );
        }
      };
      // A scanned row already carries this owner/account's validated
      // extraction and its source passages, so opening it reuses that answer
      // instead of re-reading and re-classifying the message.
      ensureCurrent();
      const detailScope = `${detailOwnerId}\u0000${detailAccountKey ?? ""}`;
      const evidence = displayedReceiptScopeRef.current === detailScope ? receiptEvidenceRef.current : [];
      const scanned = evidence.find(
        (receipt) => (String(receipt.source_id || "").trim() === sourceId || receipt.event_id === sourceId),
      );
      if (invoiceIndex === undefined && scanned && Array.isArray(scanned.source_evidence)) {
        ensureCurrent();
        return {
          item: scanned,
          email_excerpt: null,
          source_evidence: scanned.source_evidence,
        };
      }
      const restored = savedReceiptSnapshotRef.current;
      const detailSnapshot = (detailAccountKey ? MailReceiptResourceService.peek(detailOwnerId, detailAccountKey).snapshot : null)
        ?? (restored?.scope === detailScope ? restored.value : null);
      const saved = detailSnapshot?.rows.find(r => r.events.some(e => e.ref === sourceId));
      const event = saved?.events.find(e => e.ref === sourceId);
      const locator = event?.locator;
      const savedDetail = () => ({ item: {
        id: 0, gmail_message_id: "", merchant_name: saved!.merchant, category: saved!.category,
        amount: saved!.amount === null ? null : Number(saved!.amount), amount_decimal: saved!.amount, currency: saved!.currency,
        line_items: saved!.line_items, extraction_tier: saved!.extraction_tier ?? null, amount_provenance: saved!.amount_provenance ?? null,
        resolvable_signals: saved!.resolvable_signals, enrichment_state: saved!.enrichment_state,
        status: saved!.status, recurrence: saved!.recurrence, identifiers: saved!.identifiers.map(i => ({ ...i })),
        transaction_date: saved!.transaction_date, document_kind: saved!.document_kind,
        classification_confidence: saved!.confidence, category_confidence: saved!.category ? 1 : null,
        merchant_domain: resolveSavedReceiptMerchantBrand(saved!.brand, saved!.merchant)?.logoDomain ?? null,
      } satisfies ReceiptListItem, source_evidence: [], email_excerpt: null,
      live_unavailable: "Saved receipt details are available. Reconnect Gmail or sync again to load the original email and source evidence." });
      if (saved && (detailSnapshot?.sync?.unavailable.includes(sourceId) || !locator || !gmail.presentation.isConnected || (!isNetworkOnline()))) {
        ensureCurrent(); return savedDetail();
      }
      const idToken = await user.getIdToken();
      ensureCurrent();
      const detail = await GmailReceiptsService.getReceiptDetail({
        idToken,
        vaultOwnerToken: detailOwnerToken,
        userId: detailOwnerId,
        privateMailbox: privateMailbox ?? undefined,
        sourceId: locator ?? sourceId,
        ...(invoiceIndex === undefined ? {} : { invoiceIndex }),
        signal,
      }).catch(error => { ensureCurrent(); if (saved && !signal?.aborted) return savedDetail(); throw error; });
      ensureCurrent();
      if ("live_unavailable" in detail) return detail;
      if (String(detail.item.source_id || "").trim() !== (locator ?? sourceId)) {
        throw new Error("Mail returned details for a different receipt.");
      }
      return detail;
    },
    [isVaultUnlocked, privateMailbox, receiptAccountKey, user, userId, vaultOwnerToken, gmail.presentation.isConnected],
  );

  const handleReceiptDetailLoaded = useCallback(
    (item: ReceiptListItem) => {
      const ownerId = userId;
      const sourceId = String(item.source_id || "").trim();
      if (!ownerId || !sourceId) return;
      // A detail opened from the scanned row is that row; nothing to merge.
      if (receiptsRef.current.includes(item)) return;
      if (
        !receiptsRef.current.some(
          (receipt) => String(receipt.source_id || "").trim() === sourceId,
        )
      ) return;
      const nextReceipts = mergeCachedReceiptItems({
        existing: receiptsRef.current,
        incoming: [item],
        mode: "append",
      });
      receiptsRef.current = nextReceipts;
      setReceipts(nextReceipts);
      if (!savedReceiptSnapshotRef.current) upsertCachedGmailReceipt({
        userId: ownerId,
        accountKey: receiptAccountKey,
        item,
      });
    },
    [receiptAccountKey, userId],
  );

  const handleResolveReceipt = useCallback(
    async (
      sourceId: string,
      options?: { signal?: AbortSignal; timeoutMs?: number },
    ) => {
      const owner = userId;
      const account = receiptAccountKeyRef.current;
      if (
        !user ||
        !owner ||
        !account ||
        !vaultKey ||
        !vaultOwnerToken ||
        !isVaultUnlocked ||
        receiptReadsClosedRef.current
      ) {
        throw new Error("Open your private vault to check receipt details.");
      }
      const locator = noticeLocators[sourceId] ?? null;
      const isCurrent = () =>
        gmailOwnerIdRef.current === owner &&
        receiptAccountKeyRef.current === account &&
        sealedReceiptAccessRef.current.key === vaultKey &&
        sealedReceiptAccessRef.current.ownerToken === vaultOwnerToken &&
        sealedReceiptAccessRef.current.isUnlocked &&
        !receiptReadsClosedRef.current;
      const result = await MailReceiptResourceService.resolveReceipt(
        {
          userId: owner,
          vaultKey,
          vaultOwnerToken,
          isCurrent,
        },
        account,
        sourceId,
        () => user.getIdToken(),
        {
          privateMailbox: privateMailbox ?? undefined,
          locator,
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        },
      );
      if (!isCurrent()) {
        throw new DOMException("Receipt resolution cancelled.", "AbortError");
      }
      if (result.snapshot) {
        setSavedReceiptSnapshot({
          scope: `${owner}\u0000${account}`,
          value: result.snapshot,
        });
      }
      return { status: result.status, item: result.item };
    },
    [
      isVaultUnlocked,
      noticeLocators,
      privateMailbox,
      user,
      userId,
      vaultKey,
      vaultOwnerToken,
    ],
  );

  useEffect(() => {
    if (loading || !userId || !vaultKey || !vaultOwnerToken || !hasSealedReceiptAccess || !mailSyncActive) return;
    const owner = userId;
    let active = true;
    const restore = async () => {
      if (!receiptAccountKey) {
        if (!privateMail && !mailSession?.resolving && !gmail.loadingStatus && (!gmail.presentation.isConnected || gmail.status?.receipt_sync_available === false)) {
          const saved = await loadReceiptSnapshot({ userId: owner, vaultKey, vaultOwnerToken,
            isCurrent: () => active }, null);
          if (active && saved) { setSavedReceiptSnapshot({ scope: receiptDisplayScope, value: saved.value }); setReceiptListReady(true); }
        }
        return;
      }
      const saved = await MailReceiptResourceService.hydrate(
        { userId: owner, vaultKey, vaultOwnerToken, isCurrent: () => active },
        receiptAccountKey,
      );
      if (!active) return;
      setReceiptListReady(true); setReceiptRestoreFailed(false);
      if (saved) { setSavedReceiptSnapshot({ scope: receiptDisplayScope, value: saved }); setTotal(saved.coverage.source_count); }
      // A connected, unlocked Mail account updates automatically after a successful
      // local restore. Failed hydration stays unknown and never starts a scan.
      if (gmail.presentation.isConnected && gmail.status?.receipt_sync_available !== false && !receiptScanAbortRef.current &&
          MailReceiptResourceService.isStale(owner, receiptAccountKey))
        void loadReceipts(1);
    };
    void restore().catch(() => { if (active) { setReceiptRestoreFailed(true); setReceiptListError("Saved receipts couldn’t be opened. Try again."); } });
    const wake = () => {
      if (document.visibilityState === "hidden" || !isNetworkOnline() || !receiptAccountKey || !gmail.presentation.isConnected || gmail.status?.receipt_sync_available === false) return;
      if (MailReceiptResourceService.isStale(owner, receiptAccountKey)) void restore().catch(() => {});
    };
    const unsubscribeLifecycle = appInteractionCoordinator.subscribeLifecycle(wake);
    window.addEventListener("online", wake); document.addEventListener("visibilitychange", wake);
    return () => { active = false; unsubscribeLifecycle(); window.removeEventListener("online", wake); document.removeEventListener("visibilitychange", wake); };
  }, [loading, userId, vaultKey, vaultOwnerToken, hasSealedReceiptAccess, mailSyncActive,
    receiptAccountKey, receiptDisplayScope, privateMail, mailSession?.resolving, gmail.loadingStatus, gmail.presentation.isConnected, gmail.status?.receipt_sync_available, journeyVariant, loadReceipts]);

  const retryReceiptRestore = useCallback(async () => {
    if (!historySession || !receiptAccountKey) return;
    const sequence = receiptLoadSequenceRef.current;
    const vaultEpoch = snapshotVaultSessionEpoch();
    const current = () => historySession.isCurrent() && receiptAccountKeyRef.current === receiptAccountKey &&
      receiptLoadSequenceRef.current === sequence;
    if (!current()) return;
    const attempt = captureProductAttempt("profile.gmail.restore_saved_receipts", historySession.userId);
    attempt.started();
    setReceiptRestorePending(true);
    let restored = false;
    try {
      const saved = await MailReceiptResourceService.hydrate({ ...historySession, isCurrent: current }, receiptAccountKey);
      if (!current()) return;
      setSavedReceiptSnapshot(saved ? { scope: receiptDisplayScope, value: saved } : null);
      setReceiptListReady(true); setReceiptRestoreFailed(false); setReceiptListError(null); restored = true;
      if (saved && isVaultSessionEpochCurrent(vaultEpoch)) attempt.settled("returned");
    } catch (error) {
      if (current()) {
        setReceiptRestoreFailed(true); setReceiptListError("Saved receipts couldn’t be opened. Try again.");
        // Only definite local read failures supply a terminal result. A
        // deadline, retired authority or missing snapshot does not.
        if (isVaultSessionEpochCurrent(vaultEpoch) && error instanceof DurableResourceError &&
          (error.code === "storage_unavailable" || error.code === "binding_invalid")) attempt.settled("failed");
      }
    } finally { if (current()) setReceiptRestorePending(false); }
    if (current() && restored && receiptSyncAllowedRef.current) void loadReceipts(1);
  }, [historySession, receiptAccountKey, receiptDisplayScope, loadReceipts]);

  useEffect(() => subscribeDurableOwnerReset(owner => {
    if (owner !== userId) return;
    receiptScanAbortRef.current?.abort();
    receiptsRef.current = []; receiptEvidenceRef.current = []; savedReceiptSnapshotRef.current = null;
    clearCachedGmailReceipts(owner);
    setReceipts([]); setSavedReceiptSnapshot(null); setReceiptSourceAliases({}); setTotal(0); setHasMore(false);
    setReceiptCompletion(null); setReceiptListReady(true); receiptMemorySavedCompletionRef.current = 0;
    void import("@/lib/pkm/markdown-memory").then(memory => memory.clearMarkdownMemory(owner));
  }), [userId]);

  const isConnected = gmail.presentation.isConnected;
  const mailboxAddress = gmail.status?.google_email ?? null;
  // Back from Recurring returns to All receipts before it leaves the workspace.
  useBackLayer(normalizeStaticExportPathname(pathname), receiptsWorkspaceActive && isConnected && receiptsView !== "all" ? 1 : 0, () => { setReceiptsView("all"); return true; });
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
  const [findingRequest, setFindingRequest] = useState<{ id: string; nonce: number } | null>(null);
  // A different owner or mailbox never inherits the last one's open sheet or draft state.
  useEffect(() => { setWhyTarget(null); setDraftFailure(null); }, [userId, receiptAccountKey]);
  useEffect(() => {
    if (isConnected) receiptReadsClosedRef.current = false;
  }, [isConnected, userId]);
  const loadingStatus = gmail.loadingStatus;
  const receiptStorageReadOnly =
    gmail.status?.receipt_storage_mode === "legacy_read_only";
  const receiptSyncAvailable = Boolean(isConnected && hasSealedReceiptAccess && receiptAccountKey && gmail.status?.receipt_sync_available !== false);
  const oauthCompletionPending = gmail.oauthCompletionPending;
  // Known rows are never covered: the skeleton appears only while a scan is
  // actually reading with nothing to show yet (or setup's first read).
  const showReceiptPlaceholders =
    !hasVerifiedReceiptSnapshot &&
    isConnected &&
    hasSealedReceiptAccess &&
    !loadingStatus &&
    !hasStoredReceipts &&
    (loadingReceipts ||
      (!receiptListReady && journeyVariant === "onboarding"));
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
  const latestSyncText = gmail.presentation.latestSyncText;
  const latestSyncBadge = gmail.presentation.latestSyncBadge;
  const isPassiveBackfillState =
    connectorState === "connected_backfill_running";

  const refreshGmailStatus = gmail.refreshStatus;
  refreshGmailStatusRef.current = gmail.refreshStatus;

  // A new connection (a different connected_at) replaces the rejected one.
  useEffect(() => {
    if (!receiptConnectionLost) {
      receiptConnectionLostAtRef.current = null;
      return;
    }
    const connectedAt = String(gmail.status?.connected_at ?? "");
    if (receiptConnectionLostAtRef.current === null) {
      receiptConnectionLostAtRef.current = connectedAt;
      return;
    }
    if (isConnected && connectedAt !== receiptConnectionLostAtRef.current) {
      receiptConnectionLostRef.current = false;
      setReceiptConnectionLost(false);
    }
  }, [gmail.status?.connected_at, isConnected, receiptConnectionLost]);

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

  const openReceiptFinding = useCallback((id: string) => {
    setReceiptsView("all");
    setFindingRequest({ id, nonce: Date.now() });
    setWorkspace("receipts");
  }, [setWorkspace]);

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
    // Another mailbox going away leaves the one on screen, its receipts and its reads alone.
    const affectsShown = !target || target.accountId === privateMailbox?.accountId;
    if (affectsShown) {
      // Revoke local read admission before starting disconnect, not after an
      // old read has had a chance to repopulate the cleared collection.
      receiptLoadSequenceRef.current += 1;
      receiptScanAbortRef.current?.abort();
      receiptScanAbortRef.current = null;
      receiptReadsClosedRef.current = true;
      setLoadingReceipts(false);
      setReceiptScanInProgress(false);
      setReceiptScanProgress(null);
    }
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
            success: (savedReceiptsRemain) => savedReceiptsRemain ? "Gmail disconnected. Saved receipts stay; reconnect to open the originals." : "Gmail disconnected. Receipts deleted.",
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
        receiptLoadSequenceRef.current += 1;
        clearCachedGmailReceipts(userId);
        // The Overview unmounts on disconnect: forget its remembered mail here.
        clearMailOverviewMemory(userId);
        receiptsRef.current = []; receiptEvidenceRef.current = [];
        setReceipts([]);
        setPage(1);
        setHasMore(false);
        setTotal(0);
        setReceiptScanReachedLimit(false);
      }
      setShowDisconnectConfirm(false);
      return true;
    } catch (error) {
      if (!isCurrentOwner()) return false;
      if (!(error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) attempt.settled("failed");
      if (affectsShown) receiptReadsClosedRef.current = false;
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

  const handleSyncNow = useCallback(async () => {
    if (!userId || !receiptSyncAvailable || receiptReadsClosedRef.current) return;
    // The ref closes the double-click window before React re-renders.
    if (!isConnected || receiptScanInProgress || loadingReceipts || receiptScanAbortRef.current) return;
    const owner = userId;
    const accountKey = receiptAccountKeyRef.current;
    const ownerToken = vaultOwnerToken;
    const vaultEpoch = snapshotVaultSessionEpoch();
    const sequence = receiptLoadSequenceRef.current + 1;
    const isCurrent = () => gmailOwnerIdRef.current === owner && receiptAccountKeyRef.current === accountKey &&
      sealedReceiptAccessRef.current.ownerToken === ownerToken && sealedReceiptAccessRef.current.isUnlocked &&
      receiptLoadSequenceRef.current === sequence && !receiptReadsClosedRef.current && isVaultSessionEpochCurrent(vaultEpoch);
    try {
      // The ref closes the double-click window before React re-renders.
      if (
        !isConnected ||
        receiptScanInProgress ||
        loadingReceipts ||
        receiptScanAbortRef.current
      ) {
        return;
      }
      if (!receiptSyncAvailable) {
        return;
      }
      if (receiptConnectionLostRef.current) {
        // Syncing cannot work until Mail is reconnected, so start that.
        setReceiptSyncFeedback({
          message: "Reconnect Gmail to continue syncing your receipts.",
          tone: "error",
        });
        void handleConnectGmail();
        return;
      }
      setReceiptScanInProgress(true);
      setReceiptSyncFeedback({
        message: "Looking through your recent purchases…",
        tone: "neutral",
      });
      // An interrupted pass continues from its signed cursor instead of
      // re-reading the pages it already finished; otherwise a new pass starts.
      const cached = getCachedGmailReceipts(userId, receiptAccountKey);
      const loaded = await loadReceipts(
        isCachedGmailReceiptScanResumable(cached) &&
          cached.page < RECEIPT_SCAN_MAX_PAGES
          ? cached.page + 1
          : 1,
        true,
      );
      if (loaded === null || !isCurrent()) return;
      if (!loaded && receiptConnectionLostRef.current) {
        setReceiptSyncFeedback({ message: "Reconnect Gmail to continue syncing your receipts.", tone: "error" });
        return;
      }
      if (!loaded) {
        if (receiptPersistenceFailedRef.current) return;
        // The scan already retained its sanitized error and retry cursor.
        // An unsuccessful result is not a second, synthetic exception.
        setReceiptSyncFeedback({
          message: "Couldn’t finish scanning your receipts.",
          tone: "error",
        });
        return;
      }
      setReceiptSyncFeedback(previous => previous?.tone === "error" ? previous : {
        message: "Receipts updated.",
        tone: "success",
      });
      if (!receiptPersistenceFailedRef.current) toast.success("Receipts updated");
    } catch {
      if (!isCurrent()) return;
      console.warn("MAIL_RECEIPT_SCAN_FAILED");
      const message = "Couldn’t finish scanning your receipts.";
      setReceiptSyncFeedback({ message, tone: "error" });
    } finally {
      if (isCurrent()) setReceiptScanInProgress(false);
    }
  }, [
    handleConnectGmail,
    isConnected,
    loadReceipts,
    loadingReceipts,
    receiptAccountKey,
    receiptScanInProgress,
    receiptSyncAvailable,
    userId,
    vaultOwnerToken,
  ]);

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
            : hasStoredReceipts
              ? "Saved receipts are still available here."
              : undefined,
    [
      connectorState,
      gmail.status?.google_email,
      hasStoredReceipts,
      isConnected,
    ],
  );
  const receiptSyncInProgress =
    receiptSyncAvailable && (receiptScanInProgress || loadingReceipts);
  const hasStaleBackgroundSync = gmail.isStale && receiptSyncInProgress;
  // A disconnected account cannot expose the old receipt count while the
  // local projection is being cleared.
  const shouldShowReceiptCount = isConnected && receiptDisplayScopeCurrent;
  const statusSummary = useMemo(
    () =>
      resolveGmailStatusSummary({
        status: gmail.status,
        loading: loadingStatus,
        errorText: gmail.statusError,
      }),
    [gmail.status, gmail.statusError, loadingStatus],
  );
  const primaryActionLabel = isConnected
    ? receiptSyncAvailable
      ? receiptSyncInProgress
        ? "Syncing receipts…"
        : "Sync receipts"
      : "Sync unavailable"
    : connectorState === "needs_reauthentication" || gmail.status?.revoked
      ? "Reconnect Gmail"
      : "Connect Gmail";
  const receiptsVoiceSurfaceMetadata = useMemo(() => {
    const receiptsWorkspaceForVoice =
      journeyVariant === "onboarding" ||
      (isConnected && workspace === "receipts");
    if (!receiptsWorkspaceForVoice) {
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
    const visibleModules = ["Receipt sync", "Recent receipts"];

    const controls = [
      ...(isConnected
        ? [
            ...(receiptSyncAvailable && (journeyVariant === "onboarding" || Boolean(receiptResource.error && !receiptConnectionLost))
              ? [
                  {
                    id: "sync_gmail_receipts",
                    label: journeyVariant === "onboarding" ? "Sync receipts" : "Try again",
                    purpose: "retries an interrupted Mail receipt update.",
                    actionId: "profile.gmail.sync_now",
                    role: "button",
                    voiceAliases: ["sync gmail", "sync receipts"],
                  },
                ]
              : []),
            ...(journeyVariant === "onboarding" && !privateMail ? [{
              id: "disconnect_gmail",
              label: "Disconnect Gmail",
              purpose:
                "disconnects Mail sync while keeping already saved receipts available.",
              role: "button",
              voiceAliases: ["disconnect gmail", "turn off gmail sync"],
            }] : []),
          ]
        : [
            {
              id: "open_gmail_connector",
              label: primaryActionLabel,
              purpose:
                "starts Gmail connection or reconnection from this receipts page.",
              actionId:
                journeyVariant === "onboarding" ? "setup.connect_gmail" : null,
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
      ...(journeyVariant === "onboarding" && onFinishSetup && onSkipSetup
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
      ...(visibleHasMore
        ? [
            {
              id: "load_older_receipts",
              label: "Load older receipts",
              purpose:
                "loads older stored receipt records from the receipts list.",
              role: "button",
              voiceAliases: ["load older receipts"],
            },
          ]
        : []),
    ];
    const availableActions = controls.map((control) => control.label);
    const surfaceDefinition = {
      screenId: journeyVariant === "onboarding" ? "one_setup_gmail" : "gmail",
      title: "Receipts",
      purpose:
        journeyVariant === "onboarding"
          ? "Connect Gmail, review receipt-based purchase signals, then explicitly finish Mail setup."
          : "This page keeps receipt sync and recent Mail receipts together in one view.",
      sections: [
        {
          id: "receipt_sync",
          title: "Receipt sync",
          purpose:
            "Shows saved receipts, current availability and any active Mail receipt check.",
        },
        {
          id: "stored_receipts",
          title: "Recent receipts",
          purpose: "This section lists the receipts we already found in Mail.",
        },
      ],
      actions: availableActions.map((action) => ({
        id: action.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
        label: action,
        purpose: `${action} from this receipts workspace.`,
      })),
      controls,
      concepts: [
        {
          id: "gmail_receipts",
          label: "Mail receipts",
          explanation:
            "Mail receipts brings receipt records into one place while keeping access behind the private vault.",
          aliases: ["gmail receipts", "receipt sync"],
        },
      ],
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
    };
    const activeControl =
      controls.find((control) => control.id === activeVoiceControlId) ||
      controls.find((control) => control.id === lastVoiceControlId) ||
      null;

    return {
      surfaceDefinition,
      activeSection: receiptSyncInProgress ? "Receipt sync" : "Recent receipts",
      visibleModules,
      focusedWidget: activeControl?.label || "Receipts list",
      modalState: showVaultUnlock ? "vault_unlock" : null,
      availableActions,
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
      busyOperations: [
        ...(receiptSyncInProgress ? ["gmail_sync"] : []),
        ...(gmailActionBusy === "connect" ? ["gmail_connect"] : []),
        ...(gmailActionBusy === "disconnect" ? ["gmail_disconnect"] : []),
        ...(loadingReceipts ? ["receipts_list_refresh"] : []),
      ],
      screenMetadata: {
        connector_state: connectorState,
        connector_badge_label: gmail.presentation.badgeLabel,
        connector_summary: statusSummary.detail,
        latest_sync_text: latestSyncText,
        latest_sync_badge: latestSyncBadge,
        receipt_count: visibleTotal,
        has_more_receipts: visibleHasMore,
        sync_run_status: gmail.syncRun?.status || null,
        sync_error:
          gmail.syncRun?.error_message || gmail.status?.last_sync_error
            ? sanitizeGmailUserMessage(
                gmail.syncRun?.error_message || gmail.status?.last_sync_error,
                {
                  fallback:
                    "We couldn't update your receipts right now. Please try again in a moment.",
                  authFallback:
                    "Reconnect Gmail to continue syncing your receipts.",
                },
              )
            : null,
      },
    };
  }, [
    connectorState,
    gmail.presentation.badgeLabel,
    gmail.statusError,
    gmail.status?.last_sync_error,
    gmail.syncRun,
    gmailActionBusy,
    visibleHasMore,
    activeVoiceControlId,
    isConnected,
    receiptSyncInProgress,
    lastVoiceControlId,
    latestSyncBadge,
    latestSyncText,
    loadingReceipts,
    primaryActionLabel,
    privateMail,
    receiptSyncAvailable,
    receiptResource.error,
    receiptConnectionLost,
    statusSummary.detail,
    showVaultUnlock,
    visibleTotal,
    journeyVariant,
    onFinishSetup,
    onSkipSetup,
    workspace,
  ]);

  const requestVaultUnlock = useCallback(() => {
    setShowVaultUnlock(true);
    toast.info("Set up or open your private vault to view synced receipts.");
  }, []);

  usePublishVoiceSurfaceMetadata(receiptsVoiceSurfaceMetadata, {
    role: voicePublisherRole,
  });

  const handleLoadMore = useCallback(async () => {
    const loaded = await loadReceipts(page + 1);
    if (loaded === false) {
      toast.error(
        "We couldn't load older receipts right now. Please try again.",
      );
    }
  }, [loadReceipts, page]);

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
      receiptCount={shouldShowReceiptCount ? visibleTotal : undefined}
      receiptSyncInProgress={receiptSyncInProgress}
      isPassiveBackfillState={isPassiveBackfillState}
      hasStaleBackgroundSync={hasStaleBackgroundSync}
      onRetry={
        gmail.statusError
          ? () => void refreshGmailStatus({ force: true, reconcile: false })
          : undefined
      }
      connectActionId={journeyVariant === "onboarding" ? "setup.connect_gmail" : undefined}
    />
  );

  // Saved findings are read, never fetched, so the Overview can show a price rise and open its
  // finding. The mailbox check itself (a model call) still runs only while Receipts is open.
  const withTracking = (children: ReactNode) => (
    <ReceiptTrackingProvider
      privateMailbox={privateMailbox ?? undefined}
      userId={userId}
      vaultKey={vaultKey ?? null}
      vaultOwnerToken={vaultOwnerToken ?? null}
      accountKey={receiptAccountKey}
      enabled={Boolean(isConnected && hasSealedReceiptAccess && (receiptsWorkspaceActive || (journeyVariant === "workspace" && gmailWorkspaceTab(workspace) !== "receipts")))}
    >
      {children}
    </ReceiptTrackingProvider>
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
  const receiptsPanel = (
    <ReceiptNoticeProvider
      userId={userId}
      vaultOwnerToken={vaultOwnerToken ?? null}
      accountKey={receiptAccountKey}
      getIdToken={user?.getIdToken ? idTokenProvider : null}
      rows={receiptRowsForRecurring}
      locators={noticeLocators}
      enabled={Boolean(isConnected && hasSealedReceiptAccess && mailSyncActive && !loadingReceipts && !receiptResource.refreshing && !receiptRestorePending)}
    >
    <div className="space-y-4">
      <div hidden={nativeHistory} className="space-y-4">
      {journeyVariant === "workspace" && !isConnected ? (privateMail ? privateMailState : mailStatusPanel) : null}
      {mailSession?.resolving ? <MailHero variant="receipts"><h2>Receipts</h2></MailHero> : isConnected && hasSealedReceiptAccess ? (
        <ReceiptsHeader
          headingId="recent-receipts-title"
          view={receiptsView}
          onViewChange={setReceiptsView}
          snapshot={currentSavedSnapshot}
          trailingLabel="Activity"
          onTrailing={() => setActivityOpen(true)}
          dockTabsInTopBar={journeyVariant !== "workspace" || standaloneKyc}
        />
      ) : null}
      {isConnected && hasSealedReceiptAccess && receiptsView === "all" ? (
        <ReceiptSyncToolbar compact quiet={journeyVariant === "workspace"} detailsOpen={nativeReceiptDetails} onDetailsOpenChange={setNativeReceiptDetails} key={`${userId}:${snapshotVaultSessionEpoch()}`} snapshot={currentSavedSnapshot} refreshing={loadingReceipts || receiptResource.refreshing}
          progress={receiptResource.progress} restoring={receiptRestorePending} migration={receiptStorageReadOnly} active={receiptsWorkspaceActive}
          error={receiptResource.error ?? receiptListError} disabled={!receiptSyncAvailable}
          onRestore={receiptRestoreFailed && receiptAccountKey ? () => void retryReceiptRestore() : undefined}
          onRefresh={receiptSyncAvailable && receiptResource.error && !receiptConnectionLost ? () => void handleSyncNow() : undefined} />
      ) : null}

      {isConnected && hasSealedReceiptAccess && receiptsView === "recurring" ? (
        <RecurringView
          rows={receiptRowsForRecurring}
          onOpenReceipt={(key) => { setReceiptsView("all"); setOpenReceiptRequest({ key, nonce: Date.now() }); }}
        />
      ) : null}

      {(receiptsWorkspaceActive && isConnected) || (receiptsWorkspaceActive && Boolean(visibleSavedRows?.length)) ? (
        <section
          aria-labelledby="recent-receipts-title"
          className="space-y-3"
          data-testid="recent-receipts"
          hidden={receiptsView !== "all" && isConnected && hasSealedReceiptAccess}
        >
          {isConnected && !hasSealedReceiptAccess && !loadingStatus ? (
            <SurfaceInset className="flex flex-col items-start gap-3 px-4 py-4 text-sm text-muted-foreground">
              <div className="flex items-center gap-2 text-foreground">
                <Lock className="h-4 w-4" />
                Set up or open your private vault to view synced receipts.
              </div>
              <Button onClick={requestVaultUnlock}>Set up vault</Button>
            </SurfaceInset>
          ) : null}

          {showReceiptPlaceholders ? <ReceiptListSkeleton /> : null}

          {isConnected && hasSealedReceiptAccess && receiptConnectionLost ? (
            <SurfaceInset className="flex flex-col items-start gap-3 px-4 py-4 text-sm">
              <p className="text-muted-foreground">
                Mail needs to be reconnected before it can sync your receipts.
              </p>
              <Button
                variant="none"
                effect="fade"
                onClick={() => void handleConnectGmail()}
              >
                Reconnect Gmail
              </Button>
            </SurfaceInset>
          ) : null}

          {isConnected &&
          hasSealedReceiptAccess &&
          receiptListError &&
          !receiptRestoreFailed &&
          !receiptConnectionLost &&
          !hasVerifiedReceiptSnapshot &&
          !hasStoredReceipts &&
          !loadingReceipts ? (
            <SurfaceInset className="flex flex-col items-start gap-3 px-4 py-4 text-sm">
              <p className="text-muted-foreground">
                Couldn’t finish scanning your receipts.
              </p>
              <Button
                variant="none"
                effect="fade"
                onClick={() => void loadReceipts(receiptListRetryPage)}
              >
                Try again
              </Button>
            </SurfaceInset>
          ) : null}

          {isConnected && hasSealedReceiptAccess && !loadingReceipts && !showReceiptPlaceholders &&
          !receiptListError && !hasStoredReceipts && receiptResource.hydrated && !loadingStatus ? (
            <SurfaceInset className="px-4 py-4 text-sm text-muted-foreground">
              {hasVerifiedReceiptSnapshot ? "No receipts were found in the Mail checked." : "No current-account receipts are saved on this device yet."}
            </SurfaceInset>
          ) : null}

          {isConnected &&
          hasSealedReceiptAccess &&
          receiptListError &&
          !receiptRestoreFailed &&
          !hasVerifiedReceiptSnapshot &&
          !receiptConnectionLost &&
          hasStoredReceipts &&
          !loadingReceipts ? (
            <SurfaceInset className="flex items-center justify-between gap-3 px-4 py-3 text-xs">
              <p className="text-muted-foreground">
                Couldn’t finish scanning your receipts.
              </p>
              <Button
                variant="none"
                effect="fade"
                size="sm"
                onClick={() => void loadReceipts(receiptListRetryPage)}
              >
                Try again
              </Button>
            </SurfaceInset>
          ) : null}

          {hasSealedReceiptAccess && (hasVerifiedReceiptSnapshot || visibleReceipts.length > 0 || Boolean(visibleSavedRows?.length)) ? (
            <GmailRecentReceipts
              mailboxEmail={mailboxAddress}
              key={JSON.stringify([userId, receiptAccountKey, privateMailbox?.credentialId, snapshotVaultSessionEpoch()])}
              openRequest={openReceiptRequest}
              reviewRequest={findingRequest}
              accountKey={
                gmail.status?.google_sub || gmail.status?.google_email || null
              }
              prefsSession={prefsSession}
              loadReceiptDetail={loadReceiptDetail}
              onReceiptDetailLoaded={handleReceiptDetailLoaded}
              resolvingKeys={receiptResource.resolvingRefs}
              onResolveReceipt={
                isConnected && hasSealedReceiptAccess && receiptAccountKey
                  ? handleResolveReceipt
                  : undefined
              }
              isScanning={loadingReceipts || receiptResource.refreshing}
              autoEnrichActive={
                receiptsWorkspaceActive &&
                receiptsView === "all" &&
                isConnected &&
                hasSealedReceiptAccess
              }
              receipts={visibleReceipts}
              savedRows={visibleSavedRows}
              sourceKeyAliases={receiptSourceAliases}
            />
          ) : null}

          {isConnected && hasSealedReceiptAccess && visibleHasMore ? (
            <div className="flex justify-center pt-2">
              <Button
                variant="none"
                effect="fade"
                onClick={() => void handleLoadMore()}
                disabled={loadingReceipts}
                data-voice-control-id="load_older_receipts"
                data-voice-label={
                  visibleReceipts.length > 0
                    ? "Load older receipts"
                    : "Check older Mail"
                }
                data-voice-purpose="checks the next bounded Mail receipt page."
              >
                {visibleReceipts.length > 0
                  ? "Load older receipts"
                  : "Check older Mail"}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
      </div>
      {historySession ? <ReceiptHistory showEmpty={nativeHistory} session={historySession} getIdToken={idTokenProvider}
        allowRead={gmail.status?.receipt_history_available === true} active={receiptsWorkspaceActive && !gmail.loadingStatus} /> : null}
    </div>
    <ReceiptsActivitySheet
      open={activityOpen}
      onOpenChange={setActivityOpen}
      mode="activity"
      syncLine={receiptSyncStatus({ snapshot: currentSavedSnapshot, refreshing: loadingReceipts || receiptResource.refreshing, progress: receiptResource.progress,
        restoring: receiptRestorePending, error: receiptResource.error ?? receiptListError, disabled: !receiptSyncAvailable })}
    />
    </ReceiptNoticeProvider>
  );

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
  if (workspace === "receipts") {
    if (isConnected) nativeRoot.push({ key: "receipt-operations", rows: [
      ...(journeyVariant === "onboarding" ? [
        { key: "sync", label: primaryActionLabel, enabled: !receiptSyncInProgress && receiptSyncAvailable && gmailActionBusy === null, run: handleSyncNow },
      ] : []),
      { key: "disconnect-review", label: "Disconnect", enabled: gmailActionBusy === null, run: () => setShowDisconnectConfirm(true) },
    ] });
    if (isConnected && hasSealedReceiptAccess) {
      nativeRoot.push({ key: "receipt-status", rows: [
        { key: "receipt-status", label: currentSavedSnapshot ? "Saved receipts" : "Your receipts",
          detail: receiptSyncStatus({ snapshot: currentSavedSnapshot, refreshing: loadingReceipts || receiptResource.refreshing, progress: receiptResource.progress,
            restoring: receiptRestorePending, error: receiptResource.error ?? receiptListError, disabled: !receiptSyncAvailable }),
          pending: loadingReceipts || receiptResource.refreshing || receiptRestorePending },
        ...(receiptStorageReadOnly || !receiptSyncAvailable ? [{ key: "receipt-details", label: "View details", web: true, run: () => setNativeReceiptDetails(true) }] : []),
        ...(receiptRestoreFailed && receiptAccountKey ? [{ key: "restore", label: "Try again", enabled: !loadingReceipts && !receiptRestorePending, run: retryReceiptRestore }]
          : receiptSyncAvailable && receiptResource.error && !receiptConnectionLost ? [{ key: "retry-sync", label: "Try again", enabled: !loadingReceipts && !receiptRestorePending, run: handleSyncNow }] : []),
      ] });
    }
    if (isConnected && !hasSealedReceiptAccess && !loadingStatus) nativeRoot.push({ key: "receipt-unlock", rows: [
      { key: "unlock-copy", label: "Set up or open your private vault to view synced receipts." },
      { key: "unlock", label: "Set up vault", web: true, run: requestVaultUnlock },
    ] });
    if (showReceiptPlaceholders) nativeRoot.push({ key: "receipt-loading", rows: [{ key: "loading", label: "Loading receipts…", pending: true }] });
    if (isConnected && hasSealedReceiptAccess && receiptConnectionLost) nativeRoot.push({ key: "receipt-reconnect", rows: [
      { key: "reconnect-copy", label: "Mail needs to be reconnected before it can sync your receipts." },
      { key: "reconnect", label: "Reconnect Gmail", web: true, run: () => handleConnectGmail() },
    ] });
    if (isConnected && hasSealedReceiptAccess && receiptListError && !receiptRestoreFailed && !receiptConnectionLost && !hasVerifiedReceiptSnapshot && !loadingReceipts)
      nativeRoot.push({ key: "receipt-list-error", rows: [
        { key: "list-error", label: "Couldn’t finish scanning your receipts." },
        { key: "list-retry", label: "Try again", run: () => loadReceipts(receiptListRetryPage) },
      ] });
    if (isConnected && hasSealedReceiptAccess && !loadingReceipts && !showReceiptPlaceholders && !receiptListError && !hasStoredReceipts && receiptResource.hydrated && !loadingStatus)
      nativeRoot.push({ key: "receipt-empty", rows: [{ key: "empty", label: hasVerifiedReceiptSnapshot ? "No receipts were found in the Mail checked." : "No current-account receipts are saved on this device yet." }] });
    if (isConnected && hasSealedReceiptAccess && visibleHasMore) nativeRoot.push({ key: "receipt-older", rows: [{
      key: "older", label: visibleReceipts.length > 0 ? "Load older receipts" : "Check older Mail", enabled: !loadingReceipts, run: handleLoadMore,
    }] });
    if (historySession) nativeRoot.push({ key: "receipt-history", rows: [{ key: "history", label: "Earlier saved receipts", web: true, run: () => setNativeHistory(true) }] });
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
    onOpenReceipt: openReceiptFinding,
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
        dataState: loadingReceipts
          ? "loading"
          : receiptListError
            ? "error"
            : !isConnected
              ? "unavailable-valid"
              : visibleReceipts.length > 0
                ? "loaded"
                : "empty-valid",
        errorCode: receiptListError ? "gmail_receipts_load_failed" : null,
        errorMessage: receiptListError,
      }}
    >
      {transitionDialog}
      {nativeHistory ? <Button variant="ghost" onClick={() => setNativeHistory(false)}>Back to receipts</Button> : null}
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
                  onClick={() => void handleSyncNow()}
                  disabled={
                    receiptSyncInProgress ||
                    !receiptSyncAvailable ||
                    gmailActionBusy !== null
                  }
                  className={`${mailStyles.wideAction} w-full sm:w-auto sm:min-w-[150px]`}
                  data-voice-control-id="sync_gmail_receipts"
                  data-voice-action-id="profile.gmail.sync_now"
                  data-voice-label={primaryActionLabel}
                  data-voice-purpose="starts or refreshes Mail receipt sync."
                >
                  {receiptSyncInProgress ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <RefreshCw className="mr-2 h-4 w-4" />
                  )}
                  {primaryActionLabel}
                </Button>
                <Button
                  variant="destructive"
                  effect="fade"
                  onClick={() => setShowDisconnectConfirm(true)}
                  disabled={receiptSyncInProgress || gmailActionBusy !== null}
                  className="w-full sm:w-auto sm:min-w-[150px]"
                  data-voice-control-id="disconnect_gmail"
                  data-voice-label="Disconnect Gmail"
                  data-voice-purpose="disconnects Mail sync while keeping stored receipts available."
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

          {standaloneKyc ? kycPanel : journeyVariant === "workspace" ? withTracking(
            <GmailWorkspacePanels
              value={workspace}
              onValueChange={setWorkspace}
              panels={{
                overview: mailSession?.resolving ? <MailHero variant="overview"><h2>Your mail</h2></MailHero> : privateMail ? (privateMailbox ? <PrivateMailOverview key={privateMailbox.credentialId} mailbox={privateMailbox}
                    onDraft={requestPrivateDraft} onOpenFollowups={() => setWorkspace("followups")} onOpenReceipt={openReceiptFinding}
                    onReconnect={() => reconnectPrivateMailbox(privateMailbox)} onUnlock={() => setShowVaultUnlock(true)} /> : privateMailState) : (
                  <>
                    {!isConnected ? mailStatusPanel : null}
                    {isConnected ? (
                      <>
                        <MailBriefPanel {...briefProps} banner={{name:user?.displayName, changeHistory:mailBrief.changeHistory}} onCompose={handleComposeMail}/>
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
                receipts: receiptsPanel,
              }}
            />,
          ) : withTracking(receiptsPanel)}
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
          description="Set up your private vault to view synced receipt records."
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
              Stops Mail access and receipt sync, and deletes Mail receipts and
              summaries from Hussh. Information saved to private memory stays.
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
      {/* No control: a finished sync saves itself to private memory, so Chat
          with One can answer from it. */}
      {!privateMail && !mailSession?.resolving && isConnected && hasSealedReceiptAccess ? (
        <GmailReceiptMemorySave
          accountKey={
            gmail.status?.google_sub || gmail.status?.google_email || null
          }
          receipts={visibleReceipts}
          partialScan={visibleHasMore || receiptScanReachedLimit}
          syncCompletion={receiptSyncCompletion}
          savedCompletionRef={receiptMemorySavedCompletionRef}
          ownerGeneration={receiptCompletion?.generation}
          snapshotRevision={receiptCompletion?.revision}
          autoSave={journeyVariant !== "onboarding" && !standaloneKyc}
        />
      ) : null}
    </AppPageShell>
  );
  // The KYC screen has no native presentation of its own: with no owner the native layer stays off and the web screen shows.
  return <NativeMailRoute frame={nativeFrame} model={{ owner: standaloneKyc || privateMail ? null : userId, onboarding: journeyVariant === "onboarding", view: workspace,
    selectView: setWorkspace, connected: isConnected, rootOnly: showDisconnectConfirm || workspace === "overview" || workspace === "followups" || workspace === "kyc" && !isConnected || workspace === "receipts" && !(hasSealedReceiptAccess && (hasVerifiedReceiptSnapshot || visibleReceipts.length > 0 || Boolean(visibleSavedRows?.length))), webChild: showVaultUnlock || nativeReceiptDetails || nativeHistory, root: nativeRoot,
    confirmation: showDisconnectConfirm ? { title: "Disconnect Gmail?", description: "Stops Mail access and receipt sync, and deletes Mail receipts and summaries from Hussh. Information saved to private memory stays.",
      confirm: { key: "disconnect-confirm", label: "Disconnect", destructive: true, enabled: gmailActionBusy !== "disconnect", pending: gmailActionBusy === "disconnect", run: async () => { await handleDisconnectGmail(); } },
      cancelLabel: "Keep connected", cancel: () => setShowDisconnectConfirm(false) } : undefined }}>{content}</NativeMailRoute>;
}
