"use client";

import { FeedAttentionView } from "./feed-attention-view";
import { FeedForYou } from "./feed-for-you";
import { FeedSections } from "./feed-sections";
import { defaultFeedTab, type FeedTab } from "@/lib/feed/for-you";
import { useFeedAttention } from "@/lib/feed/use-feed-attention";
import { foldFeedConnectorPrerequisites } from "@/lib/feed/connector-prerequisites";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import type { User } from "firebase/auth";

import {
  AppPageContentRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";

import { SectionLabel as AppSectionLabel } from "@/components/app-ui/typography";
import { Button as StockButton } from "@/components/ui/button";
import { Button } from "@hushh/morphy/ui/button";
import { useAuth } from "@/hooks/use-auth";
import {
  GmailAgentIcon,
  KycAgentIcon,
} from "@/components/icons/agents";
import { useLocalOnboardingActionHandler, type LocalOnboardingActionHandler, type LocalActionPreparer } from "@/lib/agent/local-onboarding-actions";
import { ConnectionsService } from "@/lib/services/connections-service";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { currentFeedInvalidationEpoch, currentFeedPresentationRevision } from "@/lib/cache/feed-invalidation-epoch";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { CACHE_KEYS } from "@/lib/services/cache-service";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import { consumeFeedSearchReturn, armFeedSearchReturn } from "@/lib/feed/feed-search-memory";
import { usePersonaState } from "@/lib/persona/persona-context";
import { openFeedResult, feedResultHref } from "@/lib/feed/result-navigation";
import { feedScopeLabel } from "@/lib/feed/agent-scopes";
import { FeedPushPrompt } from "@/components/feed/feed-push-prompt";
import { FeedActivitySearch } from "@/components/feed/feed-activity-search";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import { useVoiceSurfaceActive } from "@/lib/finance/actions/voice-surface-activity";
import { FeedActivityDetail } from "@/components/feed/feed-activity-detail";
import { isFeedPaymentMatch } from "@/lib/feed/payment-result-selection";
import { FeedRow } from "@/components/feed/feed-row";
import {
  feedClearedThroughStorageKey,
  feedLegacyClearedAtStorageKey,
  readFeedClearedThroughId,
  removeRetiredFeedSoundPreference,
} from "@/lib/feed/feed-clear-watermark";
import { FeedActionableRow } from "@/components/feed/feed-actionable-row";
import { FeedSharedFilesSheet } from "@/components/feed/feed-shared-files-sheet";
import { FeedPaymentReturnNotice } from "@/components/feed/feed-payment-return-notice";
import { OwnerConsentUnlockPrompt } from "@/components/consent/owner-consent-unlock-prompt";
import { DocumentRequestPriceSheet } from "@/components/consent/document-request-price-sheet";
import { DocumentBankPayoutStatusCard } from "@/components/consent/document-payout-account";
import { collapseConsentBundleRows } from "@/lib/feed/feed-consent-grouping";
import { collapseDriveLifecycleRows } from "@/lib/feed/feed-drive-grouping";
import {
  SettingsGroup,
  SettingsPresentationProvider,
} from "@/components/app-ui/settings-ui";
import {
  useFeedActionables,
  type DocumentPricePrompt,
  type FeedActionable,
} from "@/lib/feed/use-feed-actionables";
import { useFeedBriefing } from "@/lib/feed/use-feed-briefing";
import { useFeedLiveRefresh, type FeedRefreshScope } from "@/lib/feed/use-feed-live-refresh";
import { useFeedHistoryPresentation } from "@/lib/feed/use-feed-history-presentation";
import { feedItemPresentationTime } from "@/lib/feed/feed-pagination";
import { selectKycRequestFromFeed } from "@/lib/feed/kyc-selection";
import { useDocumentFeedStream } from "@/lib/feed/use-document-feed-stream";
import { ROUTES } from "@/lib/navigation/routes";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { getAppScrollRoot } from "@/lib/navigation/use-scroll-reset";
import { listKaiActionsForSurface } from "@/lib/finance/actions/finance-action-gateway";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { isFeedItemHidden } from "@/lib/feed/feed-visibility";
import { isLocalCrmBuildEnabled } from "@/lib/connected-systems/crm-product-availability";
import {
  FeedService,
  type FeedItem,
  type FeedListResponse,
} from "@/lib/services/feed-service";
import { feedDayLabel as dayLabel } from "@/lib/feed/feed-timestamp";
import {
  appendFeedPage,
  feedItemIdentity,
  createFeedPaginationState,
  isFeedIdAtOrBefore,
  latestFeedId,
} from "@/lib/feed/feed-pagination";
import { belongsToDismissedRow } from "@/lib/feed/dismissed-group";

/** A closed price step, for an actionables source that has none to offer. */
const CLOSED_DOCUMENT_PRICE_PROMPT: DocumentPricePrompt = {
  open: false,
  requesterLabel: "",
  paymentRequired: false,
  lockedAmountCents: null,
  purpose: null,
  recipientEmail: null,
  periodStart: null,
  periodEnd: null,
  detailsPending: true,
  busy: false,
  error: null,
  submit: () => undefined,
  cancel: () => undefined,
};

function eventInstant(value: { dateTime?: string; date?: string } | null): number {
  const raw = value?.dateTime ?? value?.date;
  if (!raw) return 0;
  const instant = new Date(raw).getTime();
  return Number.isFinite(instant) ? instant : 0;
}

/**
 * What voice can do while someone is standing on the Feed.
 *
 * Derived from the generated action gateway rather than hand-listed, the same
 * way Location's surfaces do it -- a new Feed action becomes reachable the
 * moment it is added to the contract, with no second list to remember.
 *
 * This screen published nothing at all until now, which mattered more here
 * than almost anywhere else: connect.accept_request and connect.reject_request
 * name `one_feed` as their home, so the one screen where "accept request"
 * is the obvious thing to say was the one screen that never offered it. Both
 * execute backend-direct, so they always *ran* if the model went looking --
 * they were simply never suggested.
 */
const FEED_VOICE_ACTIONS = listKaiActionsForSurface({ screen: "one_feed" })
  .filter(
    (action) =>
      action.execution_target.status === "wired" &&
      (action.execution_target.path === "local_handler" ||
        action.execution_target.path === "route" ||
        action.execution_target.path === "control") &&
      action.execution_policy !== "manual_only",
  )
  .map((action) => ({
    id: action.action_id,
    actionId: action.action_id,
    label: action.label,
    // First sentence only: contract `meaning` is multi-sentence prose written
    // for the model's semantic assessment, not a short one-liner.
    purpose: action.meaning.split(/(?<=[.!?])\s/)[0] || action.meaning,
  }));

function notifyItemKept() {
  // Keeping a swiped item snaps the row back into Feed without extra toast noise.
}

export function FeedPage({ attentionCaseId, onAttentionCaseClose }: {
  attentionCaseId?: string | null; onAttentionCaseClose?: () => void;
} = {}) {
  const { user, userId, loading, sessionVerificationRequired } = useAuth();
  const authLoading = loading || sessionVerificationRequired;
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, getAuthSessionGeneration);

  const unlock = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, snapshotVaultUnlockGeneration);
  const prepareConnectionRequest = (accept: boolean): LocalActionPreparer => async (slots, chosenResourceId) => {
    if (!user || !userId || authLoading) return { status: "blocked", gate: "permission", summary: "Sign in to review requests." };
    const person = typeof slots.person === "string" ? slots.person.trim() : "";
    const selected = Object.prototype.hasOwnProperty.call(slots, "requestId") ? slots.requestId : chosenResourceId;
    if (!person || (selected !== undefined && (typeof selected !== "string" || !selected.trim() || selected.length > 256))) {
      return { status: "blocked", gate: "input", summary: "Choose one request again." };
    }
    try {
      const idToken = await user.getIdToken();
      const incoming = await ConnectionsService.listRequests({ idToken, direction: "incoming" });
      const matches = incoming.filter((request) =>
        (selected === undefined || request.id === selected) &&
        request.counterpartDisplayName?.trim().toLocaleLowerCase() === person.toLocaleLowerCase());
      if (matches.length !== 1) return { status: "blocked", gate: "input", summary: "Choose one current request in your Feed." };
      const request = matches[0]!;
      if (accept && request.scopes?.length) return { status: "blocked", gate: "navigation", route: "/one/feed", waitForUser: true, summary: "Review the requested information in your Feed before accepting." };
      return { status: "ready", binding: { owner: userId, requestId: request.id, person: request.counterpartDisplayName, decision: accept ? "accept" : "reject", scopes: request.scopes ?? [] }, summary: `${accept ? "Accept" : "Decline"} ${request.counterpartDisplayName}'s connection request?` };
    } catch {
      return { status: "blocked", gate: "permission", summary: "Requests could not be checked. Try again." };
    }
  };

  const decideConnectionRequest = (accept: boolean): LocalOnboardingActionHandler => async (slots, context) => {
    if (context?.preparedBinding) slots = { ...slots, ...context.preparedBinding };
    if (!user || !userId || authLoading) return { status: "blocked", summary: "Sign in to review requests." };
    if (!context?.directiveId && !context?.humanConfirmationToken) {
      return { status: "blocked", summary: "Confirm this action in the app first." };
    }
    const person = typeof slots.person === "string" ? slots.person.trim() : "";
    const hasRequestId = Object.prototype.hasOwnProperty.call(slots, "requestId");
    const requestId = typeof slots.requestId === "string" ? slots.requestId.trim() : "";
    if (!person || (hasRequestId && (!requestId || requestId.length > 256))) {
      return { status: "blocked", summary: "Choose the request again." };
    }
    try {
      const idToken = await user.getIdToken();
      const incoming = await ConnectionsService.listRequests({ idToken, direction: "incoming" });
      // IDs select only from this owner's current incoming requests. A stale ID
      // or mismatched label never falls back to a same-name request.
      const matches = incoming.filter((request) =>
        (!hasRequestId || request.id === requestId) &&
        request.counterpartDisplayName?.trim().toLocaleLowerCase() === person.toLocaleLowerCase());
      if (matches.length !== 1) return { status: "blocked", summary: "Choose one current request in your Feed." };
      if (context.signal?.aborted) return { status: "blocked", summary: "The action was cancelled." };
      const request = matches[0]!;
      // Scope-bearing accepts still require the existing scope-review UI; the
      // API rejects an accept without those selections rather than guessing.
      if (accept) await ConnectionsService.accept({ idToken, requestId: request.id });
      else await ConnectionsService.reject({ idToken, requestId: request.id });
      if (accept) CacheSyncService.onConnectionGraphMutated(userId);
      else CacheSyncService.onConnectionCapabilityMutated(userId);
      return { status: "succeeded", summary: `${accept ? "Accepted" : "Declined"} ${request.counterpartDisplayName}'s connection request.` };
    } catch {
      return { status: "failed", summary: "The request could not be updated. Review it in your Feed." };
    }
  };
  useLocalOnboardingActionHandler("connect.accept_request", decideConnectionRequest(true), { prepare: prepareConnectionRequest(true) });
  useLocalOnboardingActionHandler("connect.reject_request", decideConnectionRequest(false), { prepare: prepareConnectionRequest(false) });

  // Every account owns an independent Feed session. Remounting on uid changes
  // scopes pagination, clear/read watermarks, actionables, and pending requests
  // together, so no state or late response from one account can reach another.
  return (
    <FeedPageSession
      key={`${userId ?? "signed-out"}:${generation}:${unlock}`}
      user={user}
      userId={userId}
      authLoading={authLoading}
      attentionCaseId={attentionCaseId}
      onAttentionCaseClose={onAttentionCaseClose}
    />
  );
}

function FeedPageSession({
  user,
  userId,
  authLoading,
  attentionCaseId,
  onAttentionCaseClose,
}: {
  user: User | null;
  userId: string | null;
  authLoading: boolean;
  attentionCaseId?: string | null;
  onAttentionCaseClose?: () => void;
}) {
  const visible = useVoiceSurfaceActive() && !authLoading;
  const [ready, setReady] = useState(visible);
  // The parent deck starts its spring in a layout effect, after child layout effects.
  useEffect(() => {
    if (!visible) return;
    let cancel: (() => void) | undefined;
    const resume = () => {
      if (isMotionActive()) cancel = afterMotion(resume);
      else setReady(true);
    };
    resume();
    return () => {
      cancel?.();
      setReady(false);
    };
  }, [visible]);
  const surfaceActive = visible && ready;
  useDocumentFeedStream(surfaceActive ? user : null);
  useEffect(() => {
    if (userId) removeRetiredFeedSoundPreference(userId);
  }, [userId]);
  const sessionGeneration = getAuthSessionGeneration();
  const isSessionCurrent = useCallback(() => getAuthSessionGeneration() === sessionGeneration, [sessionGeneration]);
  const getSessionToken = useCallback(async () => {
    const token = await user!.getIdToken();
    if (!isSessionCurrent()) throw new DOMException("The Feed session changed.", "AbortError");
    return token;
  }, [user, isSessionCurrent]);
  const attention = useFeedAttention(userId, surfaceActive, getSessionToken, isSessionCurrent);
  const router = useRouter();
  const persona = usePersonaState().activePersona === "ria" ? "ria" : "investor";
  const [restoredSearch] = useState(() => userId ? consumeFeedSearchReturn(userId) : null);
  // A tab the owner picks wins; until then Feed opens where they are needed.
  const [pickedTab, setPickedTab] = useState<FeedTab | null>(null);
  // Activity on the hidden Notifications tab has not been seen.
  const notificationsShownRef = useRef(false);
  const [searchScope, setSearchScope] = useState<{ owner: string | null | undefined; generation: number | null; active: boolean } | null>(() => userId ? { owner: userId, generation: sessionGeneration, active: Boolean(restoredSearch?.open || restoredSearch?.submitted) } : null);
  const searchingActivity = Boolean(searchScope && searchScope.owner === userId && searchScope.generation === sessionGeneration && searchScope.active);
  const searchingActivityRef = useRef(searchingActivity);
  useLayoutEffect(() => { searchingActivityRef.current = searchingActivity; }, [searchingActivity]);
  const setSearchingActivity = useCallback((active: boolean) => { searchingActivityRef.current=active;setSearchScope({ owner: userId, generation: sessionGeneration, active }); }, [userId, sessionGeneration]);
  const [activityDetail, setActivityDetail] = useState<{ owner: string; generation: number | null; item: FeedItem } | null>(null);
  const {
    data,
    loading,
    error: resourceError,
    refresh,
  } = useStaleResource<FeedListResponse>({
    cacheKey: userId
      ? CACHE_KEYS.FEED_LIST(userId)
      : "feed_list_signed_out",
    enabled: surfaceActive && Boolean(userId),
    resourceLabel: "feed_list",
    requestScope: String(getAuthSessionGeneration()),
    getRequestVersion: () => currentFeedInvalidationEpoch(userId!),
    isRequestCurrent: isSessionCurrent,
    retainOnInvalidate: true,
    // `force` must reach FeedService: it keeps its own short-TTL cache in front
    // of the request, so dropping the flag here made a forced refresh return the
    // same page it already had and the list looked live without being live.
    load: async (options) => {
      const idToken = await getSessionToken();
      return FeedService.list({
        idToken,
        userId: userId!,
        limit: 20,
        force: options?.force,
        isEffectCurrent: isSessionCurrent,
      });
    },
  });
  const { page: visiblePage, pagination, setPagination, hasNew, showNew } = useFeedHistoryPresentation(userId ?? undefined, data);
  const [liveContinuation, setLiveContinuation] = useState<{ source: FeedListResponse; items: FeedItem[]; cursor: string | null } | null>(null);
  const [loadingLive, setLoadingLive] = useState(false);
  const [liveError, setLiveError] = useState(false);
  const livePage = liveContinuation?.source === data ? liveContinuation : null;
  const serverLive = useMemo(() => [...(data?.live_incidents?.items || []), ...(livePage?.items || [])], [data?.live_incidents, livePage]);
  const liveCursor = livePage ? livePage.cursor : data?.live_incidents?.next_cursor;
  const loadLive = async () => {
    if (!liveCursor || !data || loadingLive) return;
    setLoadingLive(true); setLiveError(false);
    try {
      const result = await FeedService.liveIncidents({ idToken: await getSessionToken(), cursor: liveCursor, isEffectCurrent: isSessionCurrent });
      if (isSessionCurrent()) setLiveContinuation(previous => ({ source: data,
        items: [...(previous?.source === data ? previous.items : []), ...result.items], cursor: result.next_cursor }));
    } catch { if (isSessionCurrent()) setLiveError(true); }
    finally { if (isSessionCurrent()) setLoadingLive(false); }
  };
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const loadMoreInFlightRef = useRef(false);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  const [automaticPaginationAvailable, setAutomaticPaginationAvailable] = useState(false);
  const [dismissedItemIds, setDismissedItemIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [removingItemId, setRemovingItemId] = useState<string | null>(null);
  const removalInFlightRef = useRef<Set<string>>(new Set());
  const dismissedGroupsRef = useRef<Map<string, string[]>>(new Map());
  const undoEpochRef = useRef(0);
  const undoToastIdsRef = useRef<Set<string | number>>(new Set());
  // The newest item id this visit has already reported as read. A live refresh
  // brings genuinely new rows in while the page is open, and those must clear
  // the tab badge too — a boolean latch marked read exactly once and then let
  // the badge count up over a list the user was looking straight at.
  const markedReadUpToRef = useRef<string | null>(null);
  // Ids that arrived unread at any point during this visit.
  //
  // The Feed marks itself read on open but deliberately keeps those rows styled
  // unread until the next visit (see the mark-read effect below). Now that the
  // list actually re-fetches, the server would return those same rows as read
  // and the accent tint would drain out from under the reader mid-scroll.
  // Remembering them preserves the intended behaviour through a live refresh.
  const visitUnreadIdsRef = useRef<Set<string>>(new Set());
  // A previous release kept Clear only on this device. Keep that old watermark
  // visible while transferring it to the owner-scoped backend; new removals and
  // clears are committed on the server before the list changes here.
  const clearedIdStorageKey = userId
    ? feedClearedThroughStorageKey(userId)
    : null;
  const legacyClearedStorageKey = userId
    ? feedLegacyClearedAtStorageKey(userId)
    : null;

  // The legacy watermark is read before the first client paint so previously
  // cleared history does not flash while its server migration is in flight.
  const readPersistedWatermark = () => readFeedClearedThroughId(userId);
  const [clearReceipt, setClearReceipt] = useState<{ owner: string; generation: number | null; version: string; watermark: string } | null>(null);
  useEffect(() => {
    if (clearReceipt && clearReceipt.owner === userId && clearReceipt.generation === sessionGeneration
      && visiblePage?.clear_version && isFeedIdAtOrBefore(clearReceipt.version, visiblePage.clear_version)) {
      setClearedThroughId(current => current === clearReceipt.watermark ? null : current);
      setClearReceipt(null);
    }
  }, [clearReceipt, visiblePage?.clear_version, userId, sessionGeneration]);
  const [clearedThroughId, setClearedThroughId] = useState<string | null>(
    readPersistedWatermark,
  );
  const [clearWatermarkHydrated, setClearWatermarkHydrated] = useState(
    () => !clearedIdStorageKey || typeof window !== "undefined",
  );
  const [clearing, setClearing] = useState(false);
  const [clearArmed, setClearArmed] = useState(false);
  const [hasBankPayout, setHasBankPayout] = useState(false);

  // Retire the legacy timestamp key on sight (it cannot be translated to an
  // id); a storage failure here changes nothing the initialiser decided.
  useEffect(() => {
    if (!clearedIdStorageKey || !legacyClearedStorageKey) {
      setClearWatermarkHydrated(true);
      return;
    }
    try {
      window.localStorage.removeItem(legacyClearedStorageKey);
    } catch {
      // Storage can be disabled; nothing to retire.
    }
    setClearWatermarkHydrated(true);
  }, [clearedIdStorageKey, legacyClearedStorageKey]);

  useEffect(() => {
    if (!clearArmed) return;
    const timeout = window.setTimeout(() => setClearArmed(false), 5_000);
    return () => window.clearTimeout(timeout);
  }, [clearArmed]);

  // An Undo belongs to the session that removed the row. Sign-out and account
  // switches remount this session (it is keyed by uid), and the toast outlives
  // it, so retire the Undo here: a late tap must not restore a row for an
  // account that is no longer signed in on this device.
  useEffect(() => {
    const undoEpoch = undoEpochRef;
    const undoToastIds = undoToastIdsRef.current;
    return () => {
      undoEpoch.current += 1;
      for (const toastId of undoToastIds) toast.dismiss?.(toastId);
      undoToastIds.clear();
    };
  }, []);

  const {
    actionables,
    loading: actionablesLoading,
    error: actionablesError,
    retry: retryActionables,
    hasClearableSmsEmergencies,
    clearSmsEmergencies,
    consentUnlockPrompt,
    documentPricePrompt = CLOSED_DOCUMENT_PRICE_PROMPT,
  } = useFeedActionables({ paused: !surfaceActive, navigationOrigin: "/one/feed" });
  const { pendingKycRequests, needsReplyCount } = useFeedBriefing({
    paused: !surfaceActive,
    includeCalendar: false,
  });
  const openKycRequest = useCallback((workflowId: string) => {
    if (!userId) return;
    selectKycRequestFromFeed(userId, workflowId);
    openFeedResult(router, ROUTES.ONE_KYC);
  }, [router, userId]);

  const briefingActionables = useMemo<FeedActionable[]>(() => {
    const items: FeedActionable[] = [];
    for (const request of pendingKycRequests ?? []) {
      const kycSortAt = eventInstant({ dateTime: request.receivedAt ?? request.createdAt ?? undefined });
      const openRequest = () => openKycRequest(request.workflowId);
      items.push({
        id: `kyc-request:${request.workflowId}`,
        operationKey: `kyc-workflow:${request.workflowId}`,
        scopeId: "kyc", icon: KycAgentIcon,
        iconTone: "capability",
        title: "Information request",
        description: "",
        onSelect: openRequest,
        chevron: true,
        actions: [
          {
            key: "review",
            label: "Review",
            tone: "primary",
            run: openRequest,
          },
        ],
        sortAt: kycSortAt,
        displayTimestamp: kycSortAt || null,
      });
    }

    if (needsReplyCount > 0) {
      items.push({
        id: "gmail-needs-reply",
        scopeId: "email", icon: GmailAgentIcon,
        iconTone: "capability",
        title:
          needsReplyCount === 1
            ? "A message needs your reply"
            : `${needsReplyCount} messages need your reply`,
        // No supporting line: the title says what is waiting and the button
        // already says where to go, so a third line would only repeat them.
        description: "",
        onSelect: () => openFeedResult(router, ROUTES.GMAIL),
        chevron: true,
        actions: [
          {
            key: "open-mail",
            label: "Open Mail",
            tone: "primary",
            run: () => openFeedResult(router, ROUTES.GMAIL),
          },
        ],
        sortAt: 0,
        displayTimestamp: null,
      });
    }

    return items.sort((a, b) => b.sortAt - a.sortAt);
  }, [needsReplyCount, openKycRequest, pendingKycRequests, router]);


  // Counts only -- never who, and never what any item says. The Feed is a list
  // of other people's names and activity; the only thing voice needs from it is
  // whether there is anything waiting, which is what makes "accept their
  // request" a sensible thing to offer here at all.
  // `connection:` is the id prefix use-feed-actionables gives an incoming
  // connection request; FeedActionable is a presentation shape and carries no
  // kind of its own, so the prefix is the only thing that distinguishes one.
  const pendingConnectionRequestCount = actionables.filter((entry) =>
    entry.id.startsWith("connection:"),
  ).length;

  usePublishVoiceSurfaceMetadata(
    user && !authLoading
      ? {
          screenId: "one_feed",
          title: "Feed",
          purpose:
            "Shows recent activity and anything waiting on you, including connection requests you can accept or decline.",
          spokenSubject: "Feed",
          actions: FEED_VOICE_ACTIONS,
          availableActions: FEED_VOICE_ACTIONS.map((action) => action.label),
          busyOperations: actionablesLoading ? ["feed_actionables_load"] : [],
          screenMetadata: {
            pending_connection_request_count: pendingConnectionRequestCount,
            actionable_count: actionables.length,
            data_state: actionablesLoading ? "loading" : "loaded",
          },
        }
      : null,
  );



  // Import the old per-device Clear once, then retire it. A failed request
  // leaves the old watermark in place for another attempt on the next visit.
  useEffect(() => {
    if (!surfaceActive || !userId || !clearedIdStorageKey || shouldSkipReviewerBackgroundWritesForAutomation()) return;
    const oldWatermark = readFeedClearedThroughId(userId);
    if (!oldWatermark) return;
    let active = true;
    void (async () => {
      try {
        const idToken = await getSessionToken();
        if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
        await FeedService.clear({ idToken, userId, upToId: oldWatermark, isEffectCurrent: isSessionCurrent });
        if (!active) return;
        try {
          window.localStorage.removeItem(clearedIdStorageKey);
        } catch {
          // Storage can be disabled; the server clear still succeeded.
        }
        setClearedThroughId((current) =>
          current === oldWatermark ? null : current,
        );
        dispatchFeedStateChanged("action");
        void refresh({ force: true });
      } catch {
        // The old device filter remains until a later visit can sync it.
      }
    })();
    return () => { active = false; };
  }, [surfaceActive, userId, clearedIdStorageKey, refresh, getSessionToken, isSessionCurrent]);

  // Keep the open list live. A direct authoritative read also detects an Undo
  // from another session after this session removed a row. The service seeds
  // the shared Feed cache, so the page and the profile preview update together.
  useFeedLiveRefresh(
    useCallback((scope?: FeedRefreshScope) => {
      if (scope === "connections") return;
      if (!userId || dismissedGroupsRef.current.size === 0) {
        void refresh({ force: true });
        return;
      }
      void (async () => {
        try {
          const idToken = await getSessionToken();
          const latest = await FeedService.list({
            idToken, userId, limit: 20, force: true, isEffectCurrent: isSessionCurrent,
          });
          const returnedIds = new Set(latest.items.map((item) => item.id));
          const restoredIds = new Set<string>();
          for (const [selectedId, groupIds] of dismissedGroupsRef.current) {
            if (!groupIds.some((id) => returnedIds.has(id))) continue;
            for (const id of groupIds) restoredIds.add(id);
            dismissedGroupsRef.current.delete(selectedId);
          }
          if (restoredIds.size > 0) {
            setDismissedItemIds((current) => {
              const next = new Set(current);
              for (const id of restoredIds) next.delete(id);
              return next;
            });
          }
        } catch {
          // Keep the server-acknowledged hide until a later read succeeds.
        }
      })();
    }, [refresh, userId, getSessionToken, isSessionCurrent]),
    surfaceActive && Boolean(userId),
  );

  // Stripe and request deadlines are server-owned. Schedule one local wake at
  // the next known deadline so an open Feed stops showing a live instruction
  // without a manual refresh, even when no webhook event is emitted at expiry.
  useEffect(() => {
    if (!surfaceActive || !userId) return;
    const now = Date.now();
    const deadlines = (data?.items ?? [])
      .filter((item) => item.event_type === "document_share_payment_ready")
      .flatMap((item) => [
        item.metadata?.current_checkout_expires_at,
        item.metadata?.current_request_expires_at,
      ])
      .map((value) => typeof value === "string" ? Date.parse(value) : NaN)
      .filter((value) => Number.isFinite(value) && value > now);
    if (deadlines.length === 0) return;
    const next = Math.min(...deadlines);
    const timer = window.setTimeout(() => {
      void refresh({ force: true });
    }, Math.min(next - now + 50, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [surfaceActive, data?.items, refresh, userId]);

  const latestIdRef = useRef<string | null>(null);
  const latestTimeRef = useRef<string | undefined>(undefined);
  const latestFingerprintRef = useRef<string | null>(null);
  const latestSnapshotKeyRef = useRef("");

  useEffect(() => {
    latestIdRef.current = visiblePage?.read_snapshot?.up_to_id || latestFeedId(visiblePage?.items ?? []);
    latestFingerprintRef.current = visiblePage?.read_snapshot?.fingerprint || null;
    latestSnapshotKeyRef.current = `${latestIdRef.current}:${latestFingerprintRef.current || ""}:${visiblePage?.items.map(item => `${item.id}:${item.activity_revision || ""}:${item.created_at}`).join("|")}`;
    latestTimeRef.current = visiblePage?.read_snapshot?.through_time || visiblePage?.items.map(item => item.created_at)
      .filter(value => Number.isFinite(Date.parse(value)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  }, [visiblePage]);

  const markSeen = useCallback(() => {
    if (!surfaceActive || isMotionActive()) return;
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
    // An opted-in capped view must never acknowledge its hidden legacy page.
    // Checking the switch first also prevents an initial mount race.
    if (attention.modeRef.current !== "legacy") return;
    if (!notificationsShownRef.current) return;
    const latestId = latestIdRef.current;
    const throughTime = latestTimeRef.current;
    const snapshotFingerprint = latestFingerprintRef.current;
    const snapshot = latestSnapshotKeyRef.current;
    if (searchingActivityRef.current || !userId || !latestId || markedReadUpToRef.current === snapshot) return;
    // Outcomes above the viewport remain unread until seen. Search never acknowledges hidden activity.
    if ((getAppScrollRoot()?.scrollTop ?? 0) > 100) return;
    markedReadUpToRef.current = snapshot;
    CacheSyncService.onFeedReadStarted(userId, latestId);
    dispatchFeedStateChanged("read");

    void (async () => {
      try {
        const idToken = await getSessionToken();
        if (
          shouldSkipReviewerBackgroundWritesForAutomation() ||
          searchingActivityRef.current ||
          attention.modeRef.current !== "legacy"
        ) {
          markedReadUpToRef.current = null;
          CacheSyncService.onFeedReadFailed(userId);
          dispatchFeedStateChanged("read");
          return;
        }
        await FeedService.markRead({ idToken, upToId: latestId, throughTime, snapshotFingerprint, isEffectCurrent: isSessionCurrent });
        CacheSyncService.onFeedReadSettled(userId);
        // Recount after success so a row that arrived above the posted
        // watermark remains unread instead of being swallowed by optimistic 0.
        dispatchFeedStateChanged("read");
      } catch (error) {
        markedReadUpToRef.current = null;
        CacheSyncService.onFeedReadFailed(userId);
        dispatchFeedStateChanged("read");
        console.warn("[FeedPage] Failed to mark notifications read:", error);
      }
    })();
  }, [surfaceActive, userId, getSessionToken, isSessionCurrent, attention.modeRef]);

  // Mark the current watermark when the Feed is visible, and again for a truly
  // newer live row. Keep the hidden/unmount calls as a final settlement path
  // for platforms that suspend network work while the page is active.
  useEffect(() => {
    const root = getAppScrollRoot();
    root?.addEventListener("scroll", markSeen, { passive: true });
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        markSeen();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      root?.removeEventListener("scroll", markSeen);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      markSeen();
    };
  }, [markSeen]);

  // Record every row that has been unread this visit, before the mark-read above
  // takes effect on the server. Covers paged-in rows too, which arrive unread on
  // their own request.
  useEffect(() => {
    for (const item of [
      ...(visiblePage?.items ?? []),
      ...pagination.additionalItems,
    ]) {
      if (!item.read) visitUnreadIdsRef.current.add(item.id);
    }
  }, [visiblePage, pagination.additionalItems]);

  useEffect(() => {
    if (!searchingActivity && visiblePage?.items[0]?.id) markSeen();
  }, [visiblePage?.items, visiblePage?.read_snapshot?.fingerprint, markSeen, searchingActivity, attention.mode]);

  // Keep unchanged rows stable, but include the presentation metadata: bundled
  // consent details and current counterpart photos can change under the same id.
  const previousItemsRef = useRef<Map<string, FeedItem>>(new Map());
  const items = useMemo(() => {
    // useStaleResource can synchronously expose a warm first page. Do not let
    // that cached history render for one frame before the device-local clear
    // watermark has been read.
    if (!clearWatermarkHydrated) return [];
    // The cached first page can revalidate and shift after "load more" has
    // appended later pages; de-dupe by id so a boundary item never renders
    // twice (duplicate React keys) if it reappears across the seam.
    const seen = new Set<string>();
    const merged: FeedItem[] = [];
    // Drop anything at or below the persisted append-only id watermark.
    for (const item of [
      ...(visiblePage?.items ?? []),
      ...pagination.additionalItems,
    ]) {
      if (isFeedItemHidden(item, isLocalCrmBuildEnabled())) continue;
      if (item.source_domain === "location" && item.metadata.share_kind === "sos"
        && typeof item.metadata.grant_id === "string"
        && actionables.some(action => action.id === `sms-emergency:${item.metadata.grant_id}`)) continue;
      if (seen.has(feedItemIdentity(item))) continue;
      if (dismissedItemIds.has(item.id)) continue;
      if (clearedThroughId && isFeedIdAtOrBefore(item.activity_revision ?? item.id, clearedThroughId)) {
        continue;
      }
      seen.add(feedItemIdentity(item));
      const previous = previousItemsRef.current.get(item.id);
      merged.push(
        previous &&
          previous.read === item.read &&
          previous.created_at === item.created_at &&
          previous.presentationCreatedAt === item.presentationCreatedAt &&
          previous.source_domain === item.source_domain &&
          previous.event_type === item.event_type &&
        previous.actor_label === item.actor_label &&
        previous.activity_group_id === item.activity_group_id &&
        previous.activity_revision === item.activity_revision &&
          JSON.stringify(previous.metadata) === JSON.stringify(item.metadata)
          ? previous
          : item,
      );
    }
    previousItemsRef.current = new Map(merged.map((item) => [item.id, item]));
    // One request is one row in history too: per-item consent rows that share
    // a bundle fold into the newest of them.
    return collapseDriveLifecycleRows(collapseConsentBundleRows(merged));
  }, [
    visiblePage,
    pagination.additionalItems,
    clearedThroughId,
    clearWatermarkHydrated,
    dismissedItemIds,
    actionables,
  ]);

  const retryFeed = useCallback(async () => {
    await Promise.all([refresh({ force: true }), retryActionables()]);
  }, [refresh, retryActionables]);

  const loadMore = useCallback(async () => {
    const requestedCursor = pagination.nextCursor;
    if (!userId || !requestedCursor || loadMoreInFlightRef.current) return;
    const presentationRevision = currentFeedPresentationRevision(userId);
    const isCurrent = () => isSessionCurrent()
      && currentFeedPresentationRevision(userId) === presentationRevision;
    // Intersection callbacks can repeat before React commits the busy state.
    loadMoreInFlightRef.current = true;
    setLoadMoreError(null);
    setLoadingMore(true);
    try {
      const idToken = await getSessionToken();
      if (!isCurrent()) return;
      const response = await FeedService.list({
        idToken,
        cursor: requestedCursor,
        limit: 20,
        isEffectCurrent: isCurrent,
      });
      if (!isCurrent()) return;
      if (typeof response.history_revision === "string"
        && response.history_revision !== visiblePage?.history_revision) {
        CacheSyncService.onFeedHistoryMutated(userId);
        void refresh({ force: true });
        return;
      }
      if (response.next_cursor === requestedCursor) {
        throw new Error("Feed cursor did not advance");
      }
      setPagination((current) =>
        isCurrent() ? appendFeedPage(current, response, requestedCursor) : current,
      );
    } catch {
      if (isCurrent()) setLoadMoreError("Couldn't load more.");
    } finally {
      loadMoreInFlightRef.current = false;
      setLoadingMore(false);
    }
  }, [userId, pagination.nextCursor, getSessionToken, isSessionCurrent, setPagination, visiblePage?.history_revision, refresh]);

  // The owner's "One sent N files" card opens its file list in place.
  const [sharedFiles, setSharedFiles] = useState<{
    requestId: string;
    recipientLabel: string | null;
    sharedCount: number;
  } | null>(null);

  const openItem = useCallback(
    (item: FeedItem) => {
      if (isFeedPaymentMatch(item) && userId) {
        setActivityDetail({ owner: userId, generation: sessionGeneration, item });
        return;
      }
      const requestId = item.metadata?.request_id;
      if (item.event_type === "document_share_files_sent" && typeof requestId === "string") {
        const label = item.metadata?.counterpart_label;
        const count = Number(item.metadata?.shared_count);
        setSharedFiles({
          requestId,
          recipientLabel: typeof label === "string" && label.trim() ? label : null,
          sharedCount: Number.isSafeInteger(count) && count > 0 ? count : 0,
        });
        return;
      }
      const destination=presentFeedItem(item);
      if(destination.exactDestination && destination.href) {
        if(searchingActivityRef.current)armFeedSearchReturn(feedResultHref(destination.href));
        router.push(searchingActivityRef.current ? feedResultHref(destination.href) : destination.href);return;
      }
      if (item.event_type === "location_circle_message") {
        const view = presentFeedItem(item);
        if (view.exactDestination === "conversation" && view.href) router.push(view.href);
        return;
      }
      if (userId) setActivityDetail({ owner: userId, generation: sessionGeneration, item });
    },
    [userId, sessionGeneration, router],
  );

  const restoreItem = useCallback(async (itemId: string, dismissalToken: string, sourceId = itemId) => {
    if (!userId) return;
    try {
      const idToken = await getSessionToken();
      const restored = await FeedService.restore({
        idToken, userId, itemId: sourceId, dismissalToken, isEffectCurrent: isSessionCurrent,
      });
      if (!restored) {
        toast.error("This item can no longer be restored.");
        return;
      }
      setDismissedItemIds((current) => {
        const next = new Set(current);
        for (const id of dismissedGroupsRef.current.get(itemId) ?? [itemId]) {
          next.delete(id);
        }
        return next;
      });
      dismissedGroupsRef.current.delete(itemId);
      dispatchFeedStateChanged("action");
      void refresh({ force: true });
    } catch {
      toast.error("Couldn't restore this item. Try again.");
    }
  }, [userId, refresh, getSessionToken, isSessionCurrent]);

  const removeItem = useCallback(async (item: FeedItem) => {
    if (!userId || removalInFlightRef.current.has(item.id)) return;
    const startingUndoEpoch = undoEpochRef.current;
    const sourceId = item.activity_revision ?? item.id;
    removalInFlightRef.current.add(item.id);
    setRemovingItemId(item.id);
    try {
      const idToken = await getSessionToken();
      const dismissal = await FeedService.dismiss({
        idToken, userId, itemId: sourceId, isEffectCurrent: isSessionCurrent,
      });
      if (startingUndoEpoch !== undoEpochRef.current) {
        void refresh({ force: true });
        return;
      }
      if (!dismissal) {
        // A 200 response can mean the row was already gone: the backend only
        // issues a token when it actually persisted this owner's dismissal.
        await refresh({ force: true });
        toast.error("Couldn't confirm removal. Try again.");
        return;
      }
      const dismissalToken = dismissal.token;
      // Hide exactly what the server hid, including Drive rows it was folding
      // behind this one, so nothing older surfaces before the refresh lands.
      const groupIds = dismissal.itemIds ?? [
        ...(data?.items ?? []),
        ...pagination.additionalItems,
      ].filter((candidate) => belongsToDismissedRow(candidate, item))
        .map((candidate) => candidate.id);
      if (!groupIds.includes(item.id)) groupIds.push(item.id);
      dismissedGroupsRef.current.set(item.id, groupIds);
      setDismissedItemIds((current) => {
        const next = new Set(current);
        for (const id of groupIds) next.add(id);
        return next;
      });
      dispatchFeedStateChanged("action");
      void refresh({ force: true });
      const undoEpoch = undoEpochRef.current;
      const toastId = toast.success("Removed from Feed", {
        action: { label: "Undo", onClick: () => {
          if (undoEpoch !== undoEpochRef.current) return;
          void restoreItem(item.id, dismissalToken, sourceId);
        } },
      });
      if (typeof toastId === "string" || typeof toastId === "number") {
        undoToastIdsRef.current.add(toastId);
      }
    } catch {
      toast.error("Couldn't remove this item. Try again.");
    } finally {
      removalInFlightRef.current.delete(item.id);
      setRemovingItemId((current) => current === item.id ? null : current);
    }
  }, [userId, refresh, restoreItem, data?.items, pagination.additionalItems, getSessionToken, isSessionCurrent]);

  const handleClearAll = useCallback(async () => {
    if (!userId || clearing) return;
    setClearArmed(false);
    setClearing(true);
    try {
      if (items.length > 0) {
        const idToken = await getSessionToken();
        const latestId = visiblePage?.read_snapshot?.up_to_id || latestFeedId(items);
        if (!latestId) throw new Error("Feed contains no valid row id");
        const clearVersion = await FeedService.clear({ idToken, userId, upToId: latestId, snapshotFingerprint: visiblePage?.read_snapshot?.fingerprint, ...(visiblePage?.read_snapshot?.through_time ? { throughTime: visiblePage.read_snapshot.through_time } : {}), isEffectCurrent: isSessionCurrent });
        undoEpochRef.current += 1;
        for (const toastId of undoToastIdsRef.current) toast.dismiss?.(toastId);
        undoToastIdsRef.current.clear();
        dispatchFeedStateChanged("action");
        markedReadUpToRef.current = latestId;
        setPagination(createFeedPaginationState());
        setClearedThroughId(latestId);
        if (clearVersion) setClearReceipt({ owner: userId, generation: sessionGeneration, version: clearVersion, watermark: latestId });
        if (clearedIdStorageKey && legacyClearedStorageKey) {
          try {
            window.localStorage.removeItem(clearedIdStorageKey);
            window.localStorage.removeItem(legacyClearedStorageKey);
          } catch {
            // The server still owns the clear when browser storage is disabled.
          }
        }
        void refresh({ force: true });
      }
      // Revoked/expired SOS cards have nothing left to act on. Their clear is
      // saved on the server for this account, after the history Clear, and
      // runs even when only SOS cards are showing. If the server cannot save
      // it, the clear is kept on this device and saved on a later visit.
      if (hasClearableSmsEmergencies) await clearSmsEmergencies();
      toast.success("Feed cleared");
    } catch {
      void refresh({ force: true });
      toast.error("Couldn't clear your feed.");
    } finally {
      setClearing(false);
    }
  }, [
    userId,
    clearing,
    items,
    visiblePage?.read_snapshot,
    sessionGeneration,
    clearedIdStorageKey,
    legacyClearedStorageKey,
    hasClearableSmsEmergencies,
    clearSmsEmergencies,
    refresh,
    getSessionToken,
    isSessionCurrent,
    setPagination,
  ]);

  // Present strictly newest-first by wall-clock time, then club into day
  // sections. The backend anchors its cursor to meaningful time and row ID.
  const currentActionables = useMemo(() => {
    // The confirmed send closes this exact workflow; cached review input can
    // settle immediately without applying that rule to partial consent bundles.
    const sentKyc = new Set(items.filter(item => item.event_type === "mail_message_sent"
      && item.activity_group_id?.startsWith("kyc-workflow:")).map(item => item.activity_group_id));
    const endedLocation = new Set(items.filter(item => item.source_domain === "location" &&
      (["location_share_revoked","location_share_expired"].includes(item.event_type) || ["revoked","expired"].includes(String(item.metadata.current_location_status))))
      .flatMap(item => item.activity_group_id ? [item.activity_group_id] : []));
    return foldFeedConnectorPrerequisites([...actionables, ...briefingActionables].filter(item => (!item.smsEmergency || !item.operationKey || !endedLocation.has(item.operationKey)) && item.feedVisibility !== "routine"
      && (!item.updateProgress || item.updateProgress.failed || item.updateProgress.presentationState === "blocked")
      && (!item.operationKey || !sentKyc.has(item.operationKey))))
      .map(item=>({...item,sourceLabel:feedScopeLabel(item.scopeId||"one")})).sort((a, b) => b.sortAt - a.sortAt);
  }, [items, actionables, briefingActionables]);
  const actionableOperations = useMemo(() => new Set(
    currentActionables.flatMap(item => item.operationKey && (!item.smsEmergency || item.emphasis === "emergency") ? [item.operationKey, ...(item.operationKeys ?? [])] : []),
  ), [currentActionables]);
  const historyItems = useMemo(() => items.filter(item =>
    !serverLive.some(live => (live.activity_group_id || live.id) === (item.activity_group_id || item.id)) && (!item.activity_group_id || !actionableOperations.has(item.activity_group_id))
  ), [items, actionableOperations, serverLive]);
  // Each live incident remains separate; ended incidents use dated source receipts.
  const allActionables = currentActionables;
  const serverLiveKeys = new Set(serverLive.map(item => item.activity_group_id || item.id));
  const liveActionables = allActionables.filter(item => item.emphasis === "emergency" && !serverLiveKeys.has(item.operationKey || item.id)).filter(
    (item, index, entries) => entries.findIndex(candidate => (candidate.operationKey || candidate.id) === (item.operationKey || item.id)) === index,
  );
  const liveOperations = new Set([...serverLiveKeys, ...liveActionables.map(item => item.operationKey || item.id)]);
  const regularActionables = useMemo(
    () =>
      allActionables
        .filter((item) => item.emphasis !== "emergency" && !item.smsEmergency)
        .filter(
          (item, index, entries) =>
            entries.findIndex((candidate) => (candidate.operationKey || candidate.id) === (item.operationKey || item.id)) === index,
        ),
    [allActionables],
  );
  const dayGroups = useMemo(() => {
    const timeline = [
      ...historyItems.map(item=>({kind:"history" as const,item,created_at:feedItemPresentationTime(item)})),
      ...regularActionables.map(item=>({kind:"action" as const,item,created_at:item.displayTimestamp ? new Date(item.displayTimestamp).toISOString() : ""})),
    ].sort((a,b)=>{
      const aPending = a.kind === "action" && !a.created_at;
      const bPending = b.kind === "action" && !b.created_at;
      if (aPending !== bPending) return aPending ? -1 : 1;
      if (aPending && bPending) return b.item.sortAt - a.item.sortAt;
      return (Date.parse(b.created_at)||0)-(Date.parse(a.created_at)||0);
    });
    const groups:Array<{label:string;items:typeof timeline}>=[];
    for(const row of timeline){const label=dayLabel(row.created_at)||"Pending";const last=groups[groups.length-1];if(last?.label===label)last.items.push(row);else groups.push({label,items:[row]});}
    return groups;
  }, [historyItems,regularActionables]);
  const hasLiveActionables = liveActionables.length > 0 || serverLive.length > 0;
  const waiting = regularActionables.length;
  const tab: FeedTab = pickedTab ?? defaultFeedTab({
    waiting, live: hasLiveActionables, linkedCase: Boolean(attentionCaseId),
    searching: searchingActivity || Boolean(restoredSearch),
  });
  // Settle the opening tab once requests have answered, so it does not flip while the owner reads.
  useEffect(() => {
    // Functional: a tab the owner picked in this same commit must win.
    if (surfaceActive && pickedTab === null && !actionablesLoading) setPickedTab(current => current ?? tab);
  }, [surfaceActive, pickedTab, actionablesLoading, tab]);
  // A linked case and an activity search always land on Notifications.
  useEffect(() => {
    if (attentionCaseId || searchingActivity) setPickedTab("notifications");
  }, [attentionCaseId, searchingActivity]);
  useLayoutEffect(() => {
    notificationsShownRef.current = tab === "notifications";
  }, [tab]);
  useEffect(() => {
    if (tab === "notifications") markSeen();
  }, [tab, markSeen]);
  const hasRegularActionables = regularActionables.length > 0;
  const hasActionables = hasLiveActionables || hasRegularActionables;
  // Once cleared this session, the loaded history rows are hidden even though
  // `items` still holds them (no backend delete yet), so the empty state shows.
  const hasHistory = historyItems.length > 0;
  const contentLoading =
    !clearWatermarkHydrated || loading || actionablesLoading;
  const hasRefreshError = Boolean(resourceError || actionablesError);
  const showEmpty =
    !contentLoading && !hasActionables && !hasHistory && !hasBankPayout && !hasRefreshError;
  const showColdError =
    !contentLoading && !hasActionables && !hasHistory && !hasBankPayout && hasRefreshError;
  const showStaleWarning = hasRefreshError && (hasActionables || hasHistory);
  // The Clear affordance only makes sense when there is dismissable history
  // showing. Actionables ("Needs you") are otherwise deliberately NOT
  // cleared — they're pending tasks the user must still act on — except a
  // revoked SOS card, which has nothing left to act on and is the one
  // actionable type Clear also removes.
  const canClear = hasHistory || hasClearableSmsEmergencies;
  useEffect(() => {
    const available = typeof IntersectionObserver !== "undefined";
    setAutomaticPaginationAvailable(available);
    const sentinel = loadMoreSentinelRef.current;
    if (!surfaceActive || attention.mode !== "legacy" || searchingActivity || !available || !sentinel || !pagination.nextCursor || loadingMore ||
        loadMoreError || !clearWatermarkHydrated || !visiblePage || clearing) return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!active || !entries.some((entry) => entry.isIntersecting)) return;
      active = false;
      observer.disconnect();
      void loadMore();
    }, { root: getAppScrollRoot(), rootMargin: "240px 0px" });
    observer.observe(sentinel);
    // Reobserve after each page: short/grouped pages may leave the end visible.
    // Errors deliberately stop automatic reads until the person chooses Retry.
    return () => { active = false; observer.disconnect(); };
  }, [surfaceActive, attention.mode, searchingActivity, pagination.nextCursor, loadingMore, loadMoreError, clearWatermarkHydrated, visiblePage, clearing, loadMore]);
  const hasUsableContent = hasActionables || hasHistory || hasBankPayout;
  const beaconDataState = hasUsableContent ? "loaded" : contentLoading
    ? "loading"
    : showColdError
      ? "error"
      : hasActionables || hasHistory || hasBankPayout
        ? "loaded"
        : "empty-valid";

  return (
    <AppPageShell
      as="main"
      width="agent"
      data-profile-type-scale="page"
      data-feed-page=""
      className="pb-[calc(var(--app-screen-footer-pad)+16px)]"
    >
      <NativeTestBeacon
        routeId="/one/feed"
        marker="native-route-feed"
        authState={
          authLoading ? "pending" : user ? "authenticated" : "anonymous"
        }
        dataState={beaconDataState}
        errorCode={showColdError ? "FEED_LOAD_FAILED" : null}
        errorMessage={showColdError ? "Feed activity could not load." : null}
      />
      <div className="w-full">
        {/* No in-body header: the shared top bar owns the single Feed title. */}
        <SettingsPresentationProvider density="compact">
          <AppPageContentRegion>
            <FeedPaymentReturnNotice />
            <FeedSections
              tab={tab}
              onTabChange={setPickedTab}
              waiting={waiting}
              forYou={<FeedForYou active={surfaceActive} />}
              notifications={<>
            {surfaceActive && tab === "notifications" ? <FeedPushPrompt /> : null}
            <FeedActivitySearch key={`${userId}:${sessionGeneration}`} ownerId={userId || "signed-out"} getToken={getSessionToken} isCurrent={isSessionCurrent} onOpen={openItem} onModeChange={setSearchingActivity} pinnedOperations={liveOperations} initial={restoredSearch} actionables={regularActionables} persona={persona} attentionProof={attention.mode === "attention"} onAttentionDisabled={attention.disable} />
            {hasLiveActionables ? (
              <section aria-label="Live">
                <SectionLabel>Live</SectionLabel>
                <SettingsGroup
                  separatorInset
                  testId="feed-live-group"
                  shellClassName="!bg-accent/[0.04] shadow-none ring-1 ring-inset ring-accent/10"
                >
                  {serverLive.map(item => <FeedRow key={`live:${item.id}`} item={item} openable onOpen={openItem} />)}
                  {liveActionables.map((item) => (
                    <FeedActionableRow key={item.id} item={item} />
                  ))}
                </SettingsGroup>
                {liveCursor ? <Button variant="none" disabled={loadingLive} onClick={() => void loadLive()}>{loadingLive ? <span role="status">Loading</span> : liveError ? "Retry live alerts" : "More live alerts"}</Button> : null}
              </section>
            ) : null}

            {!searchingActivity && attention.mode === "attention" && userId ? <FeedAttentionView owner={userId} active={surfaceActive && tab === "notifications"} getToken={getSessionToken} isCurrent={isSessionCurrent} actions={regularActionables} onOpen={openItem} onDisabled={attention.disable} caseId={attentionCaseId} onCaseClose={onAttentionCaseClose} /> : null}
            {!searchingActivity && attention.mode === "checking" && !hasUsableContent ? <>
              {!hasUsableContent && contentLoading && hasRefreshError ? <div role="status" className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>Some activity could not load. Other updates are still loading.</span>
                <Button type="button" variant="none" className="min-h-11 px-4" onClick={() => void retryFeed()}>Retry</Button>
              </div> : null}
              <FeedRowsSkeleton />
            </> : null}
            {!searchingActivity && (attention.mode === "legacy" || (attention.mode === "checking" && hasUsableContent)) ? <>
            {hasUsableContent ? <>
              <FeedLaneStatus label="Needs you" loading={actionablesLoading && !hasActionables} error={actionablesError} retry={retryActionables} />
              <FeedLaneStatus label="Recent activity" loading={loading && !hasHistory} error={resourceError} retry={() => refresh({ force: true })} />
            </> : null}
            {!hasUsableContent && contentLoading && hasRefreshError ? <div role="status" className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
              <span>Some activity could not load. Other updates are still loading.</span>
              <Button type="button" variant="none" className="min-h-11 px-4" onClick={() => void retryFeed()}>Retry</Button>
            </div> : null}

            {contentLoading && !hasHistory && !hasActionables ? (
              <FeedRowsSkeleton />
            ) : null}

            {showColdError ? (
              <div
                role="alert"
                className="flex min-h-[100px] flex-col items-center justify-center gap-2.5 rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-4 py-6 text-center"
              >
                <p data-profile-role="name" className="text-[color:var(--app-label)]">
                  Activity unavailable
                </p>
                <Button
                  data-profile-role="action"
                  type="button"
                  variant="none"
                  effect="fade"
                  className="min-h-11 px-4"
                  onClick={() => void retryFeed()}
                >
                  Retry
                </Button>
              </div>
            ) : null}

            {showStaleWarning ? (
              <div
                role="status"
                className="mt-2 flex items-center justify-between gap-3 rounded-xl bg-foreground/[0.04] px-3 py-2 text-xs text-muted-foreground"
              >
                <span data-profile-role="description">
                  Showing saved activity. Some updates couldn't refresh.
                </span>
                <Button
                  data-profile-role="action"
                  type="button"
                  variant="none"
                  effect="fade"
                  className="min-h-11 px-4"
                  onClick={() => void retryFeed()}
                >
                  Retry
                </Button>
              </div>
            ) : null}

            {!searchingActivity && showEmpty ? (
              <div
                role="status"
                className="flex min-h-[100px] flex-col items-center justify-center gap-1 rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-4 py-6 text-center"
              >
                <p data-profile-role="name" className="text-[color:var(--app-label)]">
                  No activity yet
                </p>
              </div>
            ) : null}

            {hasNew ? <div role="status"><Button type="button" variant="none" onClick={showNew}>New activity</Button></div> : null}
            {!searchingActivity && dayGroups.length > 0
              ? dayGroups.map((group) => (
                  <section key={group.label} aria-label={group.label}>
                    <SectionLabel>{group.label}</SectionLabel>
                    <SettingsGroup separatorInset>
                      {group.items.map(({kind,item}) => kind === "action" ? <FeedActionableRow key={item.id} item={item} /> : (
                        <FeedRow
                          key={feedItemIdentity(item)}
                          item={item}
                          openable
                          unread={
                            !item.read || visitUnreadIdsRef.current.has(item.id)
                          }
                          onOpen={openItem}
                          onRemove={removeItem}
                          onKeep={notifyItemKept}
                          removing={removingItemId === item.id}
                        />
                      ))}
                    </SettingsGroup>
                  </section>
                ))
              : null}

            {pagination.nextCursor ? (
              <div
                ref={loadMoreSentinelRef}
                className={
                  !automaticPaginationAvailable || loadMoreError
                    ? "flex flex-col items-center justify-center gap-1 pt-2"
                    : "h-2 w-full"
                }
              >
                {loadMoreError ? (
                  <p data-profile-role="description" role="alert" className="text-muted-foreground">
                    {loadMoreError} Try again.
                  </p>
                ) : null}
                {!automaticPaginationAvailable || loadMoreError ? <Button
                  data-profile-role="action"
                  type="button"
                  variant="none"
                  effect="fade"
                  className="min-h-11 px-4"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                >
                  {loadingMore
                    ? <span role="status">Loading</span>
                    : loadMoreError
                      ? "Retry"
                      : "Load more"}
                </Button> : null}
              </div>
            ) : null}

            <DocumentBankPayoutStatusCard compact refreshOnFeedChange onVisibleChange={setHasBankPayout} />
            {/* Clearing is housekeeping, not a task: it sits quietly after the
                history, never under a "Needs you" row where it read as a
                reply to that request. It turns destructive only once armed. */}
            {canClear ? (
              <div className="flex w-full justify-center pt-1" aria-live="polite">
                <StockButton
                  data-profile-role="action"
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    if (!clearArmed) {
                      setClearArmed(true);
                      return;
                    }
                    void handleClearAll();
                  }}
                  disabled={clearing}
                  aria-label={
                    clearArmed
                      ? "Confirm clear feed notifications"
                      : "Clear feed notifications"
                  }
                  data-testid="feed-clear"
                  className={
                    clearArmed
                      ? "h-11 min-h-11 w-auto max-w-full whitespace-nowrap bg-destructive/10 px-4 text-destructive hover:bg-destructive/15"
                      : "h-11 min-h-11 w-auto max-w-full whitespace-nowrap bg-transparent px-4 text-[color:var(--app-secondary-label)] hover:bg-foreground/[0.04]"
                  }
                >
                  {clearing
                    ? "Clearing"
                    : clearArmed
                      ? "Confirm clear"
                      : "Clear Feed"}
                </StockButton>
              </div>
            ) : null}
            </> : null}
              </>}
            />
          </AppPageContentRegion>
        </SettingsPresentationProvider>
      </div>
      <OwnerConsentUnlockPrompt prompt={consentUnlockPrompt} />
      {/* Mounted only while open: it reads the vault for owner-only calls. */}
      {activityDetail && activityDetail.owner === userId && activityDetail.generation === sessionGeneration ? <FeedActivityDetail key={`${userId}:${activityDetail.item.id}`} item={activityDetail.item} getToken={getSessionToken} isCurrent={isSessionCurrent} onClose={() => setActivityDetail(null)} /> : null}
      {sharedFiles ? (
        <FeedSharedFilesSheet
          open
          onOpenChange={(open) => {
            if (!open) setSharedFiles(null);
          }}
          requestId={sharedFiles.requestId}
          recipientLabel={sharedFiles.recipientLabel}
          sharedCount={sharedFiles.sharedCount}
        />
      ) : null}
      {/* One price step for every document request row; Allow only opens it. */}
      <DocumentRequestPriceSheet
        moneyPolicy={documentPricePrompt.moneyPolicy ?? "drive_cents"}
        open={documentPricePrompt.open}
        requesterLabel={documentPricePrompt.requesterLabel}
        purpose={documentPricePrompt.purpose}
        recipientEmail={documentPricePrompt.recipientEmail}
        periodStart={documentPricePrompt.periodStart}
        periodEnd={documentPricePrompt.periodEnd}
        periodNote={documentPricePrompt.periodNote}
        detailsPending={documentPricePrompt.detailsPending}
        paymentRequired={documentPricePrompt.paymentRequired}
        estimateCents={documentPricePrompt.estimateCents ?? null}
        initialAmountCents={documentPricePrompt.initialAmountCents}
        priceOnly={documentPricePrompt.priceOnly}
        oneCopyRequested={documentPricePrompt.oneCopyRequested}
        busy={documentPricePrompt.busy}
        error={documentPricePrompt.error}
        onSubmit={documentPricePrompt.submit}
        onCancel={documentPricePrompt.cancel}
      />
    </AppPageShell>
  );
}

function FeedLaneStatus({ label, loading, error, retry }: { label: string; loading: boolean; error: string | null; retry: () => Promise<unknown> }) {
  if (!loading && !error) return null;
  return <section aria-label={`${label} status`} aria-busy={loading} className="space-y-1.5">
    <SectionLabel>{label}</SectionLabel>
    {loading ? <FeedSkeletonGroup rows={2} /> : null}
    {error ? <div role="status" className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
      <span>{label} could not refresh.</span>
      <Button type="button" variant="none" className="min-h-11 px-4" onClick={() => void retry()}>Retry</Button>
    </div> : null}
  </section>;
}

/** Day / section divider that follows the shared readable label scale. */
function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <AppSectionLabel
      as="h2"
      compact
      data-profile-role="group-label"
      className="px-1 pb-1.5 pt-5 text-[color:var(--app-section-label)]"
    >
      {children}
    </AppSectionLabel>
  );
}

/**
 * A FeedRow in waiting: the same 64px row, 30px icon well with a 26px circle,
 * text column, time and 14px chevron well, in the same inset group. The rows
 * that arrive take its place without moving anything around them.
 */
function FeedSkeletonGroup({ rows }: { rows: number }) {
  return (
    <SettingsGroup separatorInset>
      {Array.from({ length: rows }).map((_, index) => (
        <div
          key={index}
          data-feed-row-skeleton=""
          aria-hidden="true"
          className="grid min-h-[64px] w-full grid-cols-[30px_minmax(0,1fr)_auto_14px] items-center gap-x-2 px-3 py-2.5 max-[360px]:gap-x-[7px] max-[360px]:px-[9px]"
        >
          <span className="grid w-[30px] place-items-center">
            <span className="size-[26px] rounded-full bg-foreground/[0.07] motion-safe:animate-pulse" />
          </span>
          <span className="min-w-0 space-y-1.5">
            <span className="block h-3 w-1/4 rounded-full bg-foreground/[0.055] motion-safe:animate-pulse" />
            <span className="block h-3.5 w-2/3 rounded-full bg-foreground/[0.07] motion-safe:animate-pulse" />
          </span>
          <span className="h-3 w-9 rounded-full bg-foreground/[0.055] motion-safe:animate-pulse" />
          <span className="size-[14px]" />
        </div>
      ))}
    </SettingsGroup>
  );
}

function FeedRowsSkeleton() {
  // The settled list opens with a day label over its group; the placeholder holds the same label height.
  return (
    <div role="status" aria-label="Loading feed">
      <div aria-hidden="true">
        <SectionLabel><span className="rounded-full bg-foreground/[0.055] text-transparent">Today</span></SectionLabel>
      </div>
      <FeedSkeletonGroup rows={4} />
    </div>
  );
}
